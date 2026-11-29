//! Narrow picker boundary: no directory creation, enumeration, opening or persistence.
use std::path::{Path, PathBuf};
use tauri_plugin_dialog::{DialogExt, FilePath};

fn validate_selection(
    selected: Option<PathBuf>,
    is_directory: impl FnOnce(&Path) -> std::io::Result<bool>,
) -> Result<Option<String>, String> {
    let Some(path) = selected else {
        return Ok(None);
    };
    if !path.is_absolute() {
        return Err("请选择已存在的绝对目录".into());
    }
    let text = path
        .to_str()
        .ok_or("所选目录包含非 UTF-8 字符，无法安全传给界面；请另选目录")?;
    if !is_directory(&path).map_err(|_| "无法确认所选目录存在或可访问")? {
        return Err("所选位置不是已存在的目录".into());
    }
    Ok(Some(text.to_owned()))
}

fn check_window(label: &str) -> Result<(), String> {
    if label != "main" {
        return Err("仅主窗口可以选择下载目录".into());
    }
    Ok(())
}

pub async fn choose(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    choose_with_title(window, "选择已存在的下载目录").await
}

pub async fn choose_legacy_root(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    choose_with_title(window, "选择旧版应用数据根目录（不是下载目录）").await
}

async fn choose_with_title(
    window: tauri::WebviewWindow,
    title: &'static str,
) -> Result<Option<String>, String> {
    check_window(window.label())?;
    // The plugin dispatches platform UI work; the blocking wait and metadata must
    // not occupy the WebView/UI thread (nor an async-runtime worker).
    tauri::async_runtime::spawn_blocking(move || {
        let selected = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(title)
            // Official option is macOS-only; other native pickers retain OS UI.
            .set_can_create_directories(false)
            .blocking_pick_folder();
        let path = match selected {
            None => None,
            Some(FilePath::Path(path)) => Some(path),
            Some(FilePath::Url(_)) => return Err("仅支持本机绝对目录，不支持目录 URL".into()),
        };
        validate_selection(path, |path| std::fs::metadata(path).map(|m| m.is_dir()))
    })
    .await
    .map_err(|_| "原生目录选择器未正常返回".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn absolute() -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(r"C:\synthetic\目录")
        } else {
            PathBuf::from("/synthetic/目录")
        }
    }
    #[test]
    fn cancel_does_not_access_filesystem() {
        assert_eq!(validate_selection(None, |_| panic!("no access")), Ok(None));
    }
    #[test]
    fn existing_absolute_directory_returns_exact_utf8_path() {
        let path = absolute();
        assert_eq!(
            validate_selection(Some(path.clone()), |p| {
                assert_eq!(p, path);
                Ok(true)
            }),
            Ok(Some(path.to_str().unwrap().into()))
        );
    }
    #[test]
    fn relative_path_rejected_before_filesystem_access() {
        assert!(
            validate_selection(Some(PathBuf::from("relative")), |_| panic!("no access")).is_err()
        );
    }
    #[test]
    fn missing_file_and_access_failure_are_rejected() {
        assert!(validate_selection(Some(absolute()), |_| Ok(false)).is_err());
        for kind in [
            std::io::ErrorKind::NotFound,
            std::io::ErrorKind::PermissionDenied,
        ] {
            assert!(validate_selection(Some(absolute()), |_| Err(kind.into())).is_err());
        }
    }
    #[cfg(unix)]
    #[test]
    fn non_utf8_rejected_before_filesystem_access() {
        use std::os::unix::ffi::OsStringExt;
        let path = PathBuf::from(std::ffi::OsString::from_vec(b"/synthetic/\xff".to_vec()));
        let error = validate_selection(Some(path), |_| panic!("no access")).unwrap_err();
        assert!(error.contains("UTF-8"));
    }
    #[test]
    fn only_main_window_allowed() {
        assert!(check_window("main").is_ok());
        assert!(check_window("other").is_err());
    }
}
