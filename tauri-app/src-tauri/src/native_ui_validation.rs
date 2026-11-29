//! Opt-in test infrastructure, not native acceptance or a release entry.
//! No host-profile lookup. Supervisor must exclusively own the pre-created parent.
//! Identity checks reject accidental aliases, not hostile same-UID ancestor swaps.
use std::{
    ffi::OsStr,
    fs, io,
    os::unix::{ffi::OsStrExt, fs::DirBuilderExt, fs::MetadataExt},
    path::{Component, Path, PathBuf},
    sync::Arc,
};
use tauri::{utils::config::WindowConfig, Emitter, Manager, WebviewUrl};

const ERROR: &str = "native UI validation isolation rejected";
const PROFILE_PARENT: &str = "native-ui-validation-profiles";

fn rejected() -> io::Error {
    io::Error::other(ERROR)
}

fn prepare_window(config: &mut tauri::Config) -> io::Result<WindowConfig> {
    if config.build.dev_url.is_some()
        || !matches!(&config.build.frontend_dist, Some(tauri::utils::config::FrontendDist::Directory(path)) if path.as_os_str() == "../ui")
        || config.app.windows.len() != 1
    {
        return Err(rejected());
    }
    let window = config.app.windows.first_mut().ok_or_else(rejected)?;
    if window.label != "main"
        || window.data_directory.is_some()
        || window.proxy_url.is_some()
        || window.devtools == Some(true)
        || !matches!(&window.url, WebviewUrl::App(path) if path.as_os_str() == "index.html")
    {
        return Err(rejected());
    }
    window.create = false;
    window.incognito = true;
    Ok(window.clone())
}

// Path::components normalizes /./ and duplicate separators: compare original bytes too.
fn strict_absolute(path: &Path) -> io::Result<()> {
    let reconstructed: PathBuf = path.components().collect();
    if !path.is_absolute()
        || reconstructed.as_os_str().as_bytes() != path.as_os_str().as_bytes()
        || path
            .components()
            .any(|c| !matches!(c, Component::RootDir | Component::Normal(_)))
    {
        return Err(rejected());
    }
    Ok(())
}

fn forbidden_tree(path: &Path) -> bool {
    path.components().any(|c| {
        let name = c.as_os_str().to_string_lossy().to_lowercase();
        matches!(
            name.as_str(),
            "applications"
                | "application support"
                | "pro3-isolated-v2"
                | "cn.aimeals.biodownloader.pro"
        )
    })
}

fn directory_identity(path: &Path) -> io::Result<(u64, u64)> {
    strict_absolute(path)?;
    if forbidden_tree(path) {
        return Err(rejected());
    }
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(rejected());
        }
    }
    // Reject case-folded / Unicode / volume aliases rather than trusting string prefixes.
    if fs::canonicalize(path)?.as_os_str().as_bytes() != path.as_os_str().as_bytes() {
        return Err(rejected());
    }
    let metadata = fs::symlink_metadata(path)?;
    Ok((metadata.dev(), metadata.ino()))
}

fn create_profile(value: Option<&OsStr>, executable_parent: &Path) -> io::Result<PathBuf> {
    let root = PathBuf::from(value.filter(|v| !v.is_empty()).ok_or_else(rejected)?);
    strict_absolute(&root)?;
    if forbidden_tree(&root) {
        return Err(rejected());
    }
    let expected = executable_parent.join(PROFILE_PARENT);
    let parent = root.parent().ok_or_else(rejected)?;
    if parent.as_os_str().as_bytes() != expected.as_os_str().as_bytes()
        || !matches!(root.components().next_back(), Some(Component::Normal(_)))
    {
        return Err(rejected());
    }
    let executable_identity = directory_identity(executable_parent)?;
    let parent_identity = directory_identity(&expected)?;
    let metadata = fs::symlink_metadata(&expected)?;
    // SAFETY: geteuid takes no pointers and has no side effects.
    let uid = unsafe { libc::geteuid() };
    if metadata.mode() & 0o7777 != 0o700 || metadata.uid() != uid {
        return Err(rejected());
    }
    match fs::symlink_metadata(&root) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        _ => return Err(rejected()),
    }
    // Atomic leaf reservation; no create_dir_all, reuse or cleanup-on-error.
    fs::DirBuilder::new().mode(0o700).create(&root)?;
    let root_identity = directory_identity(&root)?;
    let created = fs::symlink_metadata(&root)?;
    if directory_identity(executable_parent)? != executable_identity
        || directory_identity(&expected)? != parent_identity
        || directory_identity(&root)? != root_identity
        || created.uid() != uid
        || created.mode() & 0o7777 != 0o700
    {
        return Err(rejected());
    }
    Ok(root)
}

fn approved_executable_parent() -> io::Result<PathBuf> {
    // Fixed build-tree binding, never derived from an environment override.
    let expected = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .ok_or_else(rejected)?
        .join("pro-tauri-3.0.0-20261121/target-tauri-native-validation/debug");
    directory_identity(&expected)?;
    let executable = std::env::current_exe()?;
    strict_absolute(&executable)?;
    let metadata = fs::symlink_metadata(&executable)?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || executable.file_name() != Some(OsStr::new("biodownloader-pro"))
        || executable.parent() != Some(expected.as_path())
        || fs::canonicalize(&executable)? != executable
    {
        return Err(rejected());
    }
    Ok(expected)
}

pub(super) fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut context = tauri::generate_context!();
    let window = prepare_window(context.config_mut())?;
    tauri::Builder::default()
        .setup(move |app| {
            if !app.webview_windows().is_empty() {
                return Err(rejected().into());
            }
            let executable_parent = approved_executable_parent()?;
            let directory = create_profile(
                std::env::var_os("BIODL_DATA_DIR").as_deref(),
                &executable_parent,
            )?;
            let handle = app.handle().clone();
            let sink = Arc::new(move |snapshot: crate::transfers::TaskSnapshotDto| {
                let _ = handle.emit("transfer-snapshot", snapshot);
            });
            app.manage(
                crate::transfers::TransferService::open(&directory, sink)
                    .map_err(io::Error::other)?,
            );
            app.manage(Arc::new(crate::preferences::PreferencesService::new(
                &directory,
            )));
            if !app.webview_windows().is_empty() {
                return Err(rejected().into());
            }
            tauri::WebviewWindowBuilder::from_config(app.handle(), &window)?
                .incognito(true)
                .build()?;
            if app.webview_windows().len() != 1 || app.get_webview_window("main").is_none() {
                return Err(rejected().into());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            crate::runtime_info,
            crate::commands::get_preferences,
            crate::commands::list_transfer_snapshot,
            crate::transfer_summary
        ])
        .run(context)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn config() -> tauri::Config {
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap()
    }
    // Only synthetic owned fixtures. Never current_exe, app_data_dir or host profiles.
    fn fixture() -> PathBuf {
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("biodl-native-guard-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&base).unwrap();
        fs::DirBuilder::new()
            .mode(0o700)
            .create(base.join(PROFILE_PARENT))
            .unwrap();
        base
    }

    #[test]
    fn native_ui_validation_window_contract() {
        let mut cfg = config();
        let original = cfg.app.windows[0].clone();
        let window = prepare_window(&mut cfg).unwrap();
        assert!(!window.create && window.incognito);
        assert!(!cfg.app.windows[0].create && cfg.app.windows[0].incognito);
        assert_eq!(window.title, original.title);
        assert_eq!(window.width, original.width);
        for count in [0, 2] {
            let mut cfg = config();
            cfg.app.windows = vec![original.clone(); count];
            assert!(prepare_window(&mut cfg).is_err());
        }
        let mut cfg = config();
        cfg.app.windows[0].label = "other".into();
        assert!(prepare_window(&mut cfg).is_err());
        for url in [
            WebviewUrl::External("https://example.invalid".parse().unwrap()),
            WebviewUrl::App("other.html".into()),
        ] {
            let mut cfg = config();
            cfg.app.windows[0].url = url;
            assert!(prepare_window(&mut cfg).is_err());
        }
        let mut cfg = config();
        cfg.build.dev_url = Some("http://localhost:1234".parse().unwrap());
        assert!(prepare_window(&mut cfg).is_err());
    }

    #[test]
    fn native_ui_validation_new_leaf_only_and_second_call_rejected() {
        let base = fixture();
        let root = base.join(PROFILE_PARENT).join("fresh");
        assert_eq!(create_profile(Some(root.as_os_str()), &base).unwrap(), root);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        assert_eq!(fs::metadata(&root).unwrap().mode() & 0o777, 0o700);
        assert!(create_profile(Some(root.as_os_str()), &base).is_err());
        assert_eq!(fs::read_dir(base.join(PROFILE_PARENT)).unwrap().count(), 1);
    }

    #[test]
    fn native_ui_validation_rejects_inputs_without_business_files() {
        let base = fixture();
        let parent = base.join(PROFILE_PARENT);
        assert!(create_profile(None, &base).is_err());
        for value in ["", "relative", "/", "/tmp/not-approved"] {
            assert!(create_profile(Some(OsStr::new(value)), &base).is_err());
        }
        for root in [
            parent.clone(),
            parent.join("../outside"),
            parent.join("./dot"),
            parent.join("deep/leaf"),
            parent.join("pro3-isolated-v2/child"),
            PathBuf::from(format!("{}//alias", parent.display())),
        ] {
            assert!(create_profile(Some(root.as_os_str()), &base).is_err());
        }
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 0);
    }

    #[test]
    fn native_ui_validation_rejects_existing_file_directory_and_links() {
        let base = fixture();
        let parent = base.join(PROFILE_PARENT);
        fs::create_dir(parent.join("directory")).unwrap();
        fs::write(parent.join("file"), b"synthetic").unwrap();
        symlink(parent.join("directory"), parent.join("link")).unwrap();
        symlink(parent.join("missing"), parent.join("dangling")).unwrap();
        for name in ["directory", "file", "link", "dangling"] {
            assert!(create_profile(Some(parent.join(name).as_os_str()), &base).is_err());
        }
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 4);
    }

    #[test]
    fn native_ui_validation_rejects_parent_alias_permissions_and_profile_tree() {
        let base = fixture();
        let parent = base.join(PROFILE_PARENT);
        let root = parent.join("fresh");
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(create_profile(Some(root.as_os_str()), &base).is_err());
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        let alias = base.join("alias");
        symlink(&parent, &alias).unwrap();
        assert!(create_profile(Some(alias.join("fresh").as_os_str()), &base).is_err());
        let wrong_case = base.join("NATIVE-UI-VALIDATION-PROFILES/fresh");
        assert!(create_profile(Some(wrong_case.as_os_str()), &base).is_err());
        for name in [
            "pro3-isolated-v2",
            "Application Support",
            "Applications",
            "CN.AIMEALS.BIODOWNLOADER.PRO",
        ] {
            let forbidden = base.join(name);
            fs::create_dir(&forbidden).unwrap();
            fs::DirBuilder::new()
                .mode(0o700)
                .create(forbidden.join(PROFILE_PARENT))
                .unwrap();
            let root = forbidden.join(PROFILE_PARENT).join("fresh");
            assert!(create_profile(Some(root.as_os_str()), &forbidden).is_err());
            assert!(!root.exists());
        }
        assert_eq!(fs::read_dir(&parent).unwrap().count(), 0);
    }

    #[test]
    fn native_ui_validation_rejects_symlink_executable_ancestor_and_missing_parent() {
        let base = fixture();
        let alias = base.join("exe-alias");
        symlink(&base, &alias).unwrap();
        let root = alias.join(PROFILE_PARENT).join("fresh");
        assert!(create_profile(Some(root.as_os_str()), &alias).is_err());
        let missing = base.join("missing-exe");
        assert!(create_profile(
            Some(missing.join(PROFILE_PARENT).join("fresh").as_os_str()),
            &missing
        )
        .is_err());
        assert_eq!(fs::read_dir(base.join(PROFILE_PARENT)).unwrap().count(), 0);
    }
}
