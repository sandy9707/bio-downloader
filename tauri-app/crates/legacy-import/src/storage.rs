#[cfg(feature = "compatibility-commit-experiment")]
#[path = "compatibility_storage.rs"]
mod compatibility_storage;
#[cfg(feature = "compatibility-commit-experiment")]
pub use compatibility_storage::*;

use crate::*;
#[cfg(not(windows))]
use std::fs::File;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path};

const STORE: &str = "legacy-imports";
const MAX_BUNDLE: usize = 128 * 1024 * 1024;
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Manifest {
    manifest_version: u32,
    projection_schema: u32,
    display_policy: DisplayPolicy,
    original_text_categories: Vec<String>,
    importer_version: String,
    import_id: String,
    context_hash: String,
    source_files: Vec<SourceStamp>,
    limits: StoredLimits,
    history_sha256: String,
    settings_sha256: String,
    snapshot_only: bool,
    auto_start: bool,
    resume_supported: bool,
}
#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct StoredLimits {
    settings_bytes: usize,
    history_bytes: usize,
    lines: usize,
    depth: usize,
    records: usize,
}
impl From<Limits> for StoredLimits {
    fn from(l: Limits) -> Self {
        Self {
            settings_bytes: l.settings_bytes,
            history_bytes: l.history_bytes,
            lines: l.lines,
            depth: l.depth,
            records: l.records,
        }
    }
}
impl From<&StoredLimits> for Limits {
    fn from(l: &StoredLimits) -> Self {
        Self {
            settings_bytes: l.settings_bytes,
            history_bytes: l.history_bytes,
            lines: l.lines,
            depth: l.depth,
            records: l.records,
        }
    }
}
fn is_link(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        crate::win_storage::reparse(m)
    }
    #[cfg(not(windows))]
    {
        m.file_type().is_symlink()
    }
}
fn safe_path(path: &Path) -> Result<PathBuf, ImportError> {
    if !path.is_absolute() {
        return Err(ImportError::UnsafePath);
    }
    let mut prefix = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir | Component::CurDir => return Err(ImportError::UnsafePath),
            #[cfg(windows)]
            Component::Prefix(_) => {
                prefix.push(c.as_os_str());
                // A drive prefix alone is not a filesystem component (C: is
                // drive-relative); inspect only once RootDir has been appended.
                continue;
            }
            _ => prefix.push(c.as_os_str()),
        };
        let m = fs::symlink_metadata(&prefix).map_err(|_| ImportError::UnsafePath)?;
        if is_link(&m) {
            return Err(ImportError::UnsafePath);
        }
    }
    fs::canonicalize(path).map_err(|_| ImportError::UnsafePath)
}
fn roots(s: &ExplicitSource, d: &DestinationRoot) -> Result<(PathBuf, PathBuf), ImportError> {
    let a = safe_path(&s.0)?;
    let b = safe_path(&d.0)?;
    if a.starts_with(&b) || b.starts_with(&a) || !a.is_dir() || !b.is_dir() {
        return Err(ImportError::UnsafePath);
    }
    #[cfg(windows)]
    if !crate::win_storage::disjoint(&a, &b) {
        return Err(ImportError::UnsafePath);
    }
    Ok((a, b))
}
fn bounded(path: &Path, max: usize) -> Result<Vec<u8>, ImportError> {
    safe_path(path)?;
    let before = fs::symlink_metadata(path)?;
    if !before.is_file() {
        return Err(ImportError::UnsafePath);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let f = options.open(path)?;
    #[cfg(windows)]
    let identity = {
        if is_link(&before) {
            return Err(ImportError::UnsafePath);
        }
        let id = crate::win_storage::identity(&f)?;
        if id != crate::win_storage::identity(&crate::win_storage::open_read(path)?)? {
            return Err(ImportError::SourceChanged);
        }
        id
    };
    let opened = f.metadata()?;
    if !opened.is_file() || opened.len() > max as u64 {
        return Err(ImportError::LimitExceeded);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != opened.dev() || before.ino() != opened.ino() || opened.nlink() != 1 {
            return Err(ImportError::UnsafePath);
        }
    }
    let mut data = Vec::new();
    (&f).take((max as u64).saturating_add(1))
        .read_to_end(&mut data)?;
    if data.len() > max {
        return Err(ImportError::LimitExceeded);
    }
    let after = f.metadata()?;
    let current = fs::symlink_metadata(path)?;
    if after.len() != opened.len()
        || after.modified().ok() != opened.modified().ok()
        || is_link(&current)
    {
        return Err(ImportError::SourceChanged);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if current.dev() != opened.dev()
            || current.ino() != opened.ino()
            || after.ctime() != opened.ctime()
            || after.ctime_nsec() != opened.ctime_nsec()
        {
            return Err(ImportError::SourceChanged);
        }
    }
    #[cfg(windows)]
    if identity != crate::win_storage::identity(&f)?
        || identity != crate::win_storage::identity(&crate::win_storage::open_read(path)?)?
    {
        return Err(ImportError::SourceChanged);
    }
    Ok(data)
}
fn context(s: &Path, d: &Path) -> Result<String, ImportError> {
    // Path bytes are hashed only as a local binding; never serialized or formatted in errors.
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        Ok(hash(&encode(&(
            s.as_os_str().as_bytes(),
            d.as_os_str().as_bytes(),
        ))?))
    }
    #[cfg(not(unix))]
    {
        Ok(hash(&encode(&(
            s.to_str().ok_or(ImportError::UnsafePath)?,
            d.to_str().ok_or(ImportError::UnsafePath)?,
        ))?))
    }
}
fn digest(
    context: &str,
    stamps: &[SourceStamp],
    l: Limits,
    p: &SafeProjection,
) -> Result<String, ImportError> {
    Ok(hash(&encode(&(
        "legacy-display-v2",
        context,
        stamps,
        l,
        p,
    ))?))
}
// Private callback: production callers only parse/project the first bounded buffers.
// Parse errors precede rereads; settings differences short-circuit history rereads.
fn read_project_recheck<T>(
    source: &Path,
    l: Limits,
    project: impl FnOnce(LegacyBytes<'_>) -> Result<T, ImportError>,
) -> Result<(T, Vec<u8>, Vec<u8>), ImportError> {
    let s = bounded(&source.join("settings.json"), l.settings_bytes)?;
    let h = bounded(&source.join("transfers.json"), l.history_bytes)?;
    let projected = project(LegacyBytes {
        settings: &s,
        history: &h,
    })?;
    if bounded(&source.join("settings.json"), l.settings_bytes)? != s
        || bounded(&source.join("transfers.json"), l.history_bytes)? != h
    {
        return Err(ImportError::SourceChanged);
    }
    Ok((projected, s, h))
}
fn filesystem_context(
    source: &Path,
    destination: &Path,
) -> Result<CompatibilityContextClaims, ImportError> {
    use sha2::{Digest, Sha256};
    let identity = |role, path: &Path| -> Result<[u8; 32], ImportError> {
        Ok(Sha256::digest(encode(&(
            "legacy-filesystem-context-v1",
            role,
            context(path, path)?,
        ))?)
        .into())
    };
    Ok(CompatibilityContextClaims {
        source_identity: identity("source", source)?,
        destination_identity: identity("destination", destination)?,
    })
}
pub fn preview_compatibility_from_files(
    src: &ExplicitSource,
    dst: &DestinationRoot,
    limits: Limits,
    display: DisplayPolicy,
    compatibility: SettingsCompatibility,
) -> Result<CompatibilityPreview, ImportError> {
    let (source, destination) = roots(src, dst)?;
    let (plan, _, _) = read_project_recheck(&source, limits, |bytes| {
        preview_compatibility_from_bytes(
            bytes,
            limits,
            display,
            compatibility,
            filesystem_context(&source, &destination)?,
        )
    })?;
    Ok(plan)
}
pub fn preview_import(
    src: &ExplicitSource,
    dst: &DestinationRoot,
    l: Limits,
) -> Result<ImportPreview, ImportError> {
    preview_import_with_policy(src, dst, l, DisplayPolicy::MinimalRedacted)
}
pub fn preview_import_with_policy(
    src: &ExplicitSource,
    dst: &DestinationRoot,
    l: Limits,
    policy: DisplayPolicy,
) -> Result<ImportPreview, ImportError> {
    let (source, destination) = roots(src, dst)?;
    let (projection, s, h) = read_project_recheck(&source, l, |bytes| {
        Ok(project_display(&parse_legacy_with_policy(
            bytes, l, policy,
        )?))
    })?;
    let stamps = vec![
        SourceStamp {
            role: "settings".into(),
            bytes: s.len(),
            sha256: hash(&s),
        },
        SourceStamp {
            role: "history".into(),
            bytes: h.len(),
            sha256: hash(&h),
        },
    ];
    let digest = digest(&context(&source, &destination)?, &stamps, l, &projection)?;
    Ok(ImportPreview {
        digest,
        source,
        destination,
        stamps,
        limits: l,
        projection,
    })
}
fn private_dir(path: &Path) -> Result<(), ImportError> {
    let mut b = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(path)?;
    Ok(())
}
fn sync_dir(path: &Path) -> Result<(), ImportError> {
    #[cfg(not(windows))]
    File::open(path)?.sync_all()?;
    #[cfg(windows)]
    let _ = path; // Intentionally unavailable: preview + consent + receipt disclose this.
    Ok(())
}
fn new_file(path: &Path, bytes: &[u8]) -> Result<(), ImportError> {
    let mut o = OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut f = o.open(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}
fn no_replace(from: &Path, to: &Path) -> Result<(), ImportError> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::ffi::OsStrExt;
        let a = std::ffi::CString::new(from.as_os_str().as_bytes())
            .map_err(|_| ImportError::UnsafePath)?;
        let b = std::ffi::CString::new(to.as_os_str().as_bytes())
            .map_err(|_| ImportError::UnsafePath)?;
        #[cfg(target_os = "macos")]
        // SAFETY: both C strings are owned, NUL-terminated and remain live for the call.
        let rc = unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_EXCL) };
        #[cfg(target_os = "linux")]
        // SAFETY: both C strings are owned, NUL-terminated and remain live for the call.
        let rc = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                a.as_ptr(),
                libc::AT_FDCWD,
                b.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(ImportError::Io)
        }
    }
    #[cfg(windows)]
    {
        crate::win_storage::no_replace(from, to)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (from, to);
        Err(ImportError::UnsupportedPlatform)
    }
}
fn manifest(p: &ImportPreview, history: &[u8], settings: &[u8]) -> Result<Manifest, ImportError> {
    Ok(Manifest {
        manifest_version: 2,
        projection_schema: p.projection.projection_schema,
        display_policy: p.projection.display_policy,
        original_text_categories: p.projection.original_text_categories.clone(),
        importer_version: "legacy-display-v2".into(),
        import_id: p.digest.clone(),
        context_hash: context(&p.source, &p.destination)?,
        source_files: p.stamps.clone(),
        limits: p.limits.into(),
        history_sha256: hash(history),
        settings_sha256: hash(settings),
        snapshot_only: true,
        auto_start: false,
        resume_supported: false,
    })
}
fn hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn read_bundle(path: &Path) -> Result<(Manifest, SafeProjection), ImportError> {
    safe_path(path)?;
    if !path.is_dir() {
        return Err(ImportError::BundleConflict);
    }
    let mut names = Vec::new();
    for item in fs::read_dir(path)? {
        names.push(item?.file_name());
    }
    names.sort();
    if names
        != [
            "history-display.json",
            "manifest.json",
            "settings-projection.json",
        ]
        .map(std::ffi::OsString::from)
    {
        return Err(ImportError::BundleConflict);
    }
    let mbytes = bounded(&path.join("manifest.json"), 32 * 1024)?;
    let raw = crate::parse::strict(&mbytes, 32 * 1024, Limits::default())?;
    if raw
        .get("manifest_version")
        .and_then(serde_json::Value::as_u64)
        != Some(2)
    {
        return Err(ImportError::UnsupportedSchema);
    }
    let m: Manifest = serde_json::from_value(raw).map_err(|_| ImportError::BundleConflict)?;
    let h = bounded(&path.join("history-display.json"), MAX_BUNDLE)?;
    let s = bounded(&path.join("settings-projection.json"), 1024 * 1024)?;
    if hash(&h) != m.history_sha256
        || hash(&s) != m.settings_sha256
        || m.manifest_version != 2
        || m.projection_schema != 2
        || m.importer_version != "legacy-display-v2"
        || !m.snapshot_only
        || m.auto_start
        || m.resume_supported
        || !hex(&m.import_id)
        || !hex(&m.context_hash)
    {
        return Err(ImportError::BundleConflict);
    }
    let p: SafeProjection = serde_json::from_value(crate::parse::strict(
        &h,
        MAX_BUNDLE,
        Limits {
            lines: 1_000_000,
            ..Limits::default()
        },
    )?)
    .map_err(|_| ImportError::BundleConflict)?;
    if encode(&p.settings)? != s
        || p.projection_schema != 2
        || p.display_policy != m.display_policy
        || p.original_text_categories != m.original_text_categories
        || p.original_text_categories != crate::parse::original_categories(&p)
        || (p.display_policy == DisplayPolicy::MinimalRedacted
            && !p.original_text_categories.is_empty())
        || p.auto_start
        || p.resume_supported
        || !p.settings.preferences_display_only
        || p.records.iter().any(|r| {
            !r.stopped || !r.requires_human_confirmation || r.resume_capability != "unsupported"
        })
        || digest(&m.context_hash, &m.source_files, (&m.limits).into(), &p)? != m.import_id
        || path.file_name().and_then(|n| n.to_str()) != Some(&m.import_id)
    {
        return Err(ImportError::BundleConflict);
    }
    Ok((m, p))
}
fn receipt(p: &ImportPreview, existing: bool) -> ImportReceipt {
    ImportReceipt {
        import_id: p.digest.clone(),
        history_records: p.projection.records.len(),
        settings_preferences: usize::from(p.projection.settings.deep_integrity_check.is_some())
            + usize::from(p.projection.settings.max_concurrent.is_some())
            + usize::from(p.projection.settings.default_directory_display.is_some()),
        already_imported: existing,
        snapshot_only: true,
        auto_start: false,
        resume_supported: false,
        relogin_required: true,
        limitations: p.projection.omitted_categories.clone(),
        publication_durability: if cfg!(windows) {
            PublicationDurability::WindowsDirectoryDurabilityNotGuaranteed
        } else {
            PublicationDurability::DirectorySyncCompleted
        },
    }
}
pub fn commit_copy_only(
    p: &ImportPreview,
    c: ExplicitConfirmation,
    src: &ExplicitSource,
    dst: &DestinationRoot,
) -> Result<ImportReceipt, ImportError> {
    if c.plan_digest != p.digest
        || !c.acknowledge_history_only
        || !c.acknowledge_no_auto_resume
        || !c.acknowledge_relogin
        || !c.acknowledge_settings_display_only
        || !c.source_application_stopped
        || (p.projection.display_policy == DisplayPolicy::LocalHistoryLabels && !c.ack_local_labels)
    {
        return Err(ImportError::ConfirmationMismatch);
    }
    if !cfg!(any(target_os = "macos", target_os = "linux", windows)) {
        return Err(ImportError::UnsupportedPlatform);
    }
    // Read on all platforms to keep the explicit attestation field non-dead; only
    // Windows uses it. No directory writes occur before these checks.
    let _trusted = dst.1;
    #[cfg(windows)]
    {
        if !_trusted {
            return Err(ImportError::UnsupportedPlatform);
        }
        if !c.ack_windows_directory_durability {
            return Err(ImportError::ConfirmationMismatch);
        }
        let (a, b) = roots(src, dst)?;
        crate::win_storage::supported(&a)?;
        crate::win_storage::supported(&b)?;
    }
    let fresh = preview_import_with_policy(src, dst, p.limits, p.projection.display_policy)
        .map_err(|_| ImportError::SourceChanged)?;
    if fresh.digest != p.digest || fresh.source != p.source || fresh.destination != p.destination {
        return Err(ImportError::SourceChanged);
    }
    let history = encode(&p.projection)?;
    let settings = encode(&p.projection.settings)?;
    if history.len() > MAX_BUNDLE {
        return Err(ImportError::LimitExceeded);
    }
    let m = manifest(p, &history, &settings)?;
    let store = p.destination.join(STORE);
    if let Err(e) = private_dir(&store) {
        if !store.try_exists()? {
            return Err(e);
        }
    }
    safe_path(&store)?;
    if !store.is_dir() {
        return Err(ImportError::UnsafePath);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::metadata(&store)?.permissions().mode() & 0o077 != 0 {
            return Err(ImportError::UnsafePath);
        }
    }
    let target = store.join(&p.digest);
    if fs::symlink_metadata(&target).is_ok() {
        let (existing, projection) = read_bundle(&target)?;
        if existing != m || projection != p.projection {
            return Err(ImportError::BundleConflict);
        }
        return Ok(receipt(p, true));
    }
    let staging = store.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    private_dir(&staging)?;
    new_file(&staging.join("history-display.json"), &history)?;
    new_file(&staging.join("settings-projection.json"), &settings)?;
    new_file(&staging.join("manifest.json"), &encode(&m)?)?;
    sync_dir(&staging)?;
    // Recheck immediately before publication. This is a read snapshot, not a lock on the legacy app.
    if preview_import_with_policy(src, dst, p.limits, p.projection.display_policy)
        .map_err(|_| ImportError::SourceChanged)?
        .digest
        != p.digest
    {
        return Err(ImportError::SourceChanged);
    }
    safe_path(&store)?;
    match no_replace(&staging, &target) {
        Ok(()) => {
            sync_dir(&store)?;
            sync_dir(&p.destination)?;
            Ok(receipt(p, false))
        }
        Err(e) => {
            if fs::symlink_metadata(&target).is_ok() {
                let (existing, projection) = read_bundle(&target)?;
                if existing == m && projection == p.projection {
                    return Ok(receipt(p, true));
                }
                return Err(ImportError::BundleConflict);
            }
            Err(e)
        }
    }
}
/// Identity and projection originate from the same validated bundle read.
pub struct ImportedHistorySnapshot {
    import_id: String,
    projection: SafeProjection,
}
impl ImportedHistorySnapshot {
    pub fn import_id(&self) -> &str {
        &self.import_id
    }
    pub fn projection(&self) -> &SafeProjection {
        &self.projection
    }
}
pub fn list_imported_history(dst: &DestinationRoot) -> Result<Vec<SafeProjection>, ImportError> {
    Ok(read_history_tuples(dst)?
        .into_iter()
        .map(|(_, p)| p)
        .collect())
}
pub fn list_imported_history_identified(
    dst: &DestinationRoot,
) -> Result<Vec<ImportedHistorySnapshot>, ImportError> {
    Ok(read_history_tuples(dst)?
        .into_iter()
        .map(|(m, projection)| ImportedHistorySnapshot {
            import_id: m.import_id,
            projection,
        })
        .collect())
}
fn read_history_tuples(
    dst: &DestinationRoot,
) -> Result<Vec<(Manifest, SafeProjection)>, ImportError> {
    let root = safe_path(&dst.0)?;
    let store = root.join(STORE);
    match fs::symlink_metadata(&store) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(ImportError::Io),
        Ok(m) if is_link(&m) => return Err(ImportError::UnsafePath),
        Ok(_) => {}
    }
    safe_path(&store)?;
    let mut paths = Vec::new();
    for entry in fs::read_dir(&store)? {
        let entry = entry?;
        let name = entry.file_name();
        let n = name.to_str().ok_or(ImportError::BundleConflict)?;
        if let Some(suffix) = n.strip_prefix(".staging-") {
            if uuid::Uuid::parse_str(suffix).is_ok() {
                if is_link(&fs::symlink_metadata(entry.path())?) {
                    return Err(ImportError::UnsafePath);
                }
                continue;
            }
        }
        if !hex(n) {
            return Err(ImportError::BundleConflict);
        }
        paths.push(entry.path());
    }
    paths.sort();
    paths.into_iter().map(|p| read_bundle(&p)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage2_identified_reader_same_order_projection_and_errors() {
        let t = fixture();
        let root = t.path().canonicalize().unwrap();
        let old = root.join("old");
        let new = root.join("new");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&new).unwrap();
        fs::write(old.join("settings.json"), b"{}").unwrap();
        fs::write(old.join("transfers.json"), H).unwrap();
        let src = ExplicitSource::new(old);
        let dst = DestinationRoot::new(new.clone());
        for policy in [
            DisplayPolicy::MinimalRedacted,
            DisplayPolicy::LocalHistoryLabels,
        ] {
            let p = preview_import_with_policy(&src, &dst, Limits::default(), policy).unwrap();
            commit_copy_only(
                &p,
                ExplicitConfirmation {
                    plan_digest: p.plan_digest(),
                    acknowledge_history_only: true,
                    acknowledge_no_auto_resume: true,
                    acknowledge_relogin: true,
                    acknowledge_settings_display_only: true,
                    source_application_stopped: true,
                    ack_local_labels: true,
                    ack_windows_directory_durability: false,
                },
                &src,
                &dst,
            )
            .unwrap();
        }
        let old = list_imported_history(&dst).unwrap();
        let identified = list_imported_history_identified(&dst).unwrap();
        assert_eq!(old.len(), 2);
        assert_eq!(
            old,
            identified
                .iter()
                .map(|s| s.projection().clone())
                .collect::<Vec<_>>()
        );
        assert!(identified[0].import_id() < identified[1].import_id());
        let bad = new
            .join(STORE)
            .join(identified[0].import_id())
            .join("manifest.json");
        fs::write(bad, b"{}").unwrap();
        let a = list_imported_history(&dst).err().unwrap();
        let b = list_imported_history_identified(&dst).err().unwrap();
        assert_eq!(a, b);
    }

    const H: &[u8] = br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;
    fn fixture() -> tempfile::TempDir {
        let parent = fs::canonicalize(
            std::env::var_os("COMPATIBILITY_SYNTHETIC_ROOT")
                .expect("isolated synthetic root required"),
        )
        .unwrap();
        tempfile::tempdir_in(parent).unwrap()
    }
    #[test]
    fn f03_callback_recheck_priority_and_short_circuit() {
        let t = fixture();
        let root = t.path();
        let s = root.join("settings.json");
        let h = root.join("transfers.json");
        let limits = Limits::default();
        // Each callback is a local cfg(test) checkpoint, never a production hook.
        for case in 0..7 {
            fs::write(&s, b"{} ").unwrap();
            fs::write(&h, [H, b" "].concat()).unwrap();
            if case == 3 {
                fs::write(&s, b"!  ").unwrap();
            }
            let result = read_project_recheck(root, limits, |bytes| {
                let parsed =
                    parse_legacy_with_policy(bytes, limits, DisplayPolicy::MinimalRedacted);
                match case {
                    0 => fs::write(&s, b" {}"), // legal equal length, different bytes
                    1 => fs::write(&h, [b" ", H].concat()), // legal equal-length history whitespace
                    2 => {
                        fs::write(&s, b" {}").unwrap();
                        fs::remove_file(&h)
                    }
                    3 => {
                        fs::write(&s, b" {}").unwrap();
                        fs::remove_file(&h)
                    }
                    4 => fs::remove_file(&s),
                    5 => fs::write(&s, vec![b' '; limits.settings_bytes + 1]),
                    6 => fs::remove_file(&h),
                    _ => unreachable!(),
                }
                .unwrap();
                parsed.map(|p| project_display(&p))
            });
            let expected = match case {
                0..=2 => ImportError::SourceChanged,
                3 => ImportError::InvalidJson,
                4 | 6 => ImportError::UnsafePath,
                5 => ImportError::LimitExceeded,
                _ => unreachable!(),
            };
            assert_eq!(result.unwrap_err(), expected);
        }
        // Source first-read priority and no callback on failed bounded input.
        fs::write(&s, b"!").unwrap();
        fs::write(&h, H).unwrap();
        let r = read_project_recheck(
            root,
            Limits {
                history_bytes: 1,
                ..limits
            },
            |_| -> Result<(), ImportError> { panic!("parse must not run") },
        );
        assert_eq!(r.unwrap_err(), ImportError::LimitExceeded);
        fs::write(&s, b"{}").unwrap();
        let r = read_project_recheck(
            root,
            Limits {
                settings_bytes: 1,
                history_bytes: 1,
                ..limits
            },
            |_| -> Result<(), ImportError> { panic!("parse must not run") },
        );
        assert_eq!(r.unwrap_err(), ImportError::LimitExceeded);
    }
    #[test]
    fn f08_literal_legacy_golden_runtime_paths_and_mapping() {
        // Independently written Python schema, persisted in evidence/golden.py.
        const GOLDEN: &str = r#"["legacy-display-v2","fixed-context",[{"role":"settings","bytes":2,"sha256":"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"},{"role":"history","bytes":68,"sha256":"9b98c1d801a2e2579dbaf305214013362e1a0dc3856974c33f1db4112a3176e1"}],{"settings_bytes":2097152,"history_bytes":67108864,"lines":100000,"depth":32,"records":100000},{"projection_schema":2,"display_policy":"minimal_redacted","original_text_categories":[],"source_revision":null,"settings":{"deep_integrity_check":null,"max_concurrent":null,"default_directory_omitted":false,"default_directory_display":null,"preferences_display_only":true},"records":[],"omitted_categories":["accounts_secrets","raw_strings_names_paths_urls_errors","unsupported_settings","browser_local_storage","engine_checkpoints","backup_recovery"],"auto_start":false,"resume_supported":false}]"#;
        const SHA: &str = "8b19ff01934dada29ff868b4608265e8c7d4dfc33102fd5391bae1fb427df7a2";
        let t = fixture();
        let s = t.path().join("source");
        let d = t.path().join("destination");
        fs::create_dir(&s).unwrap();
        fs::create_dir(&d).unwrap();
        fs::write(s.join("settings.json"), b"{}").unwrap();
        fs::write(s.join("transfers.json"), H).unwrap();
        let p = preview_import(
            &ExplicitSource::new(s.clone()),
            &DestinationRoot::new(d.clone()),
            Limits::default(),
        )
        .unwrap();
        assert_eq!(
            encode(&(
                "legacy-display-v2",
                "fixed-context",
                &p.stamps,
                p.limits,
                &p.projection
            ))
            .unwrap(),
            GOLDEN.as_bytes()
        );
        assert_eq!(
            digest("fixed-context", &p.stamps, p.limits, &p.projection).unwrap(),
            SHA
        );
        use sha2::{Digest, Sha256};
        #[cfg(unix)]
        let path_bytes = {
            use std::os::unix::ffi::OsStrExt;
            serde_json::to_vec(&(s.as_os_str().as_bytes(), d.as_os_str().as_bytes())).unwrap()
        };
        #[cfg(not(unix))]
        let path_bytes = serde_json::to_vec(&(s.to_str().unwrap(), d.to_str().unwrap())).unwrap();
        let independent_context = format!("{:x}", Sha256::digest(path_bytes));
        // Replace only literal context in frozen full wire bytes, not any helper output.
        let expected = GOLDEN.replace("fixed-context", &independent_context);
        assert_eq!(
            p.plan_digest(),
            format!("{:x}", Sha256::digest(expected.as_bytes()))
        );
        assert_eq!(fs::read(s.join("settings.json")).unwrap(), b"{}");
        assert_eq!(fs::read(s.join("transfers.json")).unwrap(), H);
        assert_eq!(fs::read_dir(&d).unwrap().count(), 0);
        #[cfg(unix)]
        {
            let claims = filesystem_context(
                Path::new("/synthetic/source"),
                Path::new("/synthetic/destination"),
            )
            .unwrap();
            let hex = |b: [u8; 32]| b.iter().map(|b| format!("{b:02x}")).collect::<String>();
            assert_eq!(
                hex(claims.source_identity),
                "e364c2a644a7d01073a45e80e22233ad600431fc594bf1019ed545245fd99fc2"
            );
            assert_eq!(
                hex(claims.destination_identity),
                "3968f553b71ba79e090f71a7a79a8d261cbfd900ef901dedc6c880f5ea5cdc12"
            );
        }
    }
}
