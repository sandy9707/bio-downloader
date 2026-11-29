//! Default-off, controlled stable-root experiment. Path checks are not directory
//! pinning, authentication, or an atomic two-file source snapshot. Never applies settings.
use super::*;
use crate::compatibility_preview::{encode_binding, BindingMetadata};
const COMPAT_STORE: &str = "legacy-compat-imports";
const MANIFEST_CAP: usize = 32 * 1024;
const SETTINGS_CAP: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompatibilityCommitOptions {
    pub limits: Limits,
    pub display: DisplayPolicy,
    pub compatibility: SettingsCompatibility,
}
#[derive(Clone)]
pub struct CompatibilityAcknowledgements {
    pub plan_digest: String,
    pub acknowledge_history_only: bool,
    pub acknowledge_no_auto_resume: bool,
    pub acknowledge_relogin: bool,
    pub acknowledge_settings_display_only: bool,
    pub source_application_stopped: bool,
    pub acknowledge_engine_settings_not_migrated: bool,
    pub ack_local_labels: bool,
}
/// An immutable attestation, not identity authentication or filesystem provenance.
#[derive(Clone)]
pub struct ConfirmedCompatibilityPlan {
    plan: CompatibilityPreview,
    acknowledgements: CompatibilityAcknowledgements,
}
impl std::fmt::Debug for ConfirmedCompatibilityPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ConfirmedCompatibilityPlan([private])")
    }
}
impl ConfirmedCompatibilityPlan {
    pub fn plan_digest(&self) -> &str {
        self.plan.plan_digest()
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompatibilityCommitError {
    NotPublished(ImportError),
    PublishedDurabilityUnconfirmed { import_id: String },
}
impl From<ImportError> for CompatibilityCommitError {
    fn from(e: ImportError) -> Self {
        Self::NotPublished(e)
    }
}
impl From<std::io::Error> for CompatibilityCommitError {
    fn from(_: std::io::Error) -> Self {
        Self::NotPublished(ImportError::Io)
    }
}
impl std::fmt::Display for CompatibilityCommitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for CompatibilityCommitError {}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompatibilityPublicationOutcome {
    DirectorySyncCompleted,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompatibilityImportReceipt {
    pub import_id: String,
    pub already_imported: bool,
    pub publication_outcome: CompatibilityPublicationOutcome,
}
/// Read-only display data; cannot be supplied to either commit API.
pub struct CompatibilitySnapshot {
    manifest: CompatManifest,
    projection: SafeProjection,
    warnings: Vec<SettingsWarning>,
}
impl std::fmt::Debug for CompatibilitySnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CompatibilitySnapshot([private])")
    }
}
impl CompatibilitySnapshot {
    pub fn import_id(&self) -> &str {
        &self.manifest.import_id
    }
    pub fn projection(&self) -> &SafeProjection {
        &self.projection
    }
    pub fn warnings(&self) -> &[SettingsWarning] {
        &self.warnings
    }
    pub fn source_stamps(&self) -> &[SourceStamp] {
        &self.manifest.source_files
    }
    pub fn limits(&self) -> Limits {
        (&self.manifest.limits).into()
    }
    pub fn settings_compatibility(&self) -> SettingsCompatibility {
        self.manifest.mode().expect("validated snapshot")
    }
}
fn acknowledge(
    p: &CompatibilityPreview,
    a: &CompatibilityAcknowledgements,
) -> Result<(), ImportError> {
    if a.plan_digest != p.plan_digest()
        || !a.acknowledge_history_only
        || !a.acknowledge_no_auto_resume
        || !a.acknowledge_relogin
        || !a.acknowledge_settings_display_only
        || !a.source_application_stopped
        || !a.acknowledge_engine_settings_not_migrated
        || (p.display_policy() == DisplayPolicy::LocalHistoryLabels && !a.ack_local_labels)
    {
        return Err(ImportError::ConfirmationMismatch);
    }
    Ok(())
}
pub fn confirm_compatibility_plan(
    p: &CompatibilityPreview,
    a: CompatibilityAcknowledgements,
) -> Result<ConfirmedCompatibilityPlan, CompatibilityCommitError> {
    acknowledge(p, &a)?;
    Ok(ConfirmedCompatibilityPlan {
        plan: p.clone(),
        acknowledgements: a,
    })
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct WarningDto {
    category: String,
    dropped_top_level_fields: u8,
    validated_engine_entries: u8,
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct CompatManifest {
    manifest_version: u32,
    importer_version: String,
    plan_domain: String,
    plan_protocol_version: u32,
    projection_schema: u32,
    compatibility_version: u32,
    display_policy: DisplayPolicy,
    settings_compatibility: String,
    import_id: String,
    context_binding: String,
    source_identity: [u8; 32],
    destination_identity: [u8; 32],
    source_files: [SourceStamp; 2],
    limits: StoredLimits,
    original_text_categories: Vec<String>,
    warnings: Vec<WarningDto>,
    history_sha256: String,
    settings_sha256: String,
    snapshot_only: bool,
    auto_start: bool,
    resume_supported: bool,
}
fn mode_tag(m: SettingsCompatibility) -> &'static str {
    match m {
        SettingsCompatibility::Strict => "strict",
        SettingsCompatibility::PersistedEngineEnvelopeV1 => "persisted_engine_envelope_v1",
    }
}
impl CompatManifest {
    fn mode(&self) -> Result<SettingsCompatibility, ImportError> {
        match self.settings_compatibility.as_str() {
            "strict" => Ok(SettingsCompatibility::Strict),
            "persisted_engine_envelope_v1" => Ok(SettingsCompatibility::PersistedEngineEnvelopeV1),
            _ => Err(ImportError::BundleConflict),
        }
    }
    fn metadata(&self) -> Result<BindingMetadata, ImportError> {
        Ok(BindingMetadata {
            protocol_version: self.plan_protocol_version,
            context: CompatibilityContextClaims {
                source_identity: self.source_identity,
                destination_identity: self.destination_identity,
            },
            stamps: self.source_files.clone(),
            limits: (&self.limits).into(),
            display: self.display_policy,
            compatibility: self.mode()?,
        })
    }
}
fn make_manifest(p: &CompatibilityPreview, h: &[u8], s: &[u8]) -> CompatManifest {
    let b = BindingMetadata::from(p);
    CompatManifest {
        manifest_version: 3,
        importer_version: "legacy-display-compatibility-v3".into(),
        plan_domain: "legacy-display-compatibility-plan-v3".into(),
        plan_protocol_version: p.plan_protocol_version(),
        projection_schema: 2,
        compatibility_version: p.compatibility_version(),
        display_policy: p.display_policy(),
        settings_compatibility: mode_tag(p.settings_compatibility()).into(),
        import_id: p.plan_digest().into(),
        context_binding: "caller_supplied_context_v1".into(),
        source_identity: b.context.source_identity,
        destination_identity: b.context.destination_identity,
        source_files: b.stamps,
        limits: p.limits().into(),
        original_text_categories: p.projection().original_text_categories.clone(),
        warnings: p
            .warnings()
            .iter()
            .map(|w| WarningDto {
                category: "legacy_engine_settings_not_migrated".into(),
                dropped_top_level_fields: w.dropped_top_level_fields,
                validated_engine_entries: w.validated_engine_entries,
            })
            .collect(),
        history_sha256: hash(h),
        settings_sha256: hash(s),
        snapshot_only: true,
        auto_start: false,
        resume_supported: false,
    }
}
fn platform() -> Result<(), ImportError> {
    if cfg!(any(target_os = "macos", target_os = "linux")) {
        Ok(())
    } else {
        Err(ImportError::UnsupportedPlatform)
    }
}
fn private_store(path: &Path) -> Result<(), ImportError> {
    safe_path(path)?;
    if !fs::metadata(path)?.is_dir() {
        return Err(ImportError::UnsafePath);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if fs::metadata(path)?.permissions().mode() & 0o077 != 0 {
            return Err(ImportError::UnsafePath);
        }
    }
    Ok(())
}
fn read_compat_bundle(path: &Path) -> Result<CompatibilitySnapshot, ImportError> {
    safe_path(path)?;
    if !path.is_dir() {
        return Err(ImportError::BundleConflict);
    }
    let mut names = fs::read_dir(path)?
        .map(|e| e.map(|e| e.file_name()))
        .collect::<Result<Vec<_>, _>>()?;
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
    let raw = crate::parse::strict(
        &bounded(&path.join("manifest.json"), MANIFEST_CAP)?,
        MANIFEST_CAP,
        Limits::default(),
    )?;
    if raw
        .get("manifest_version")
        .and_then(serde_json::Value::as_u64)
        != Some(3)
    {
        return Err(ImportError::UnsupportedSchema);
    }
    let m: CompatManifest = serde_json::from_value(raw).map_err(|_| ImportError::BundleConflict)?;
    if m.projection_schema != 2 || m.compatibility_version != 1 || m.plan_protocol_version != 1 {
        return Err(ImportError::UnsupportedSchema);
    }
    if m.importer_version != "legacy-display-compatibility-v3"
        || m.plan_domain != "legacy-display-compatibility-plan-v3"
        || m.context_binding != "caller_supplied_context_v1"
        || !m.snapshot_only
        || m.auto_start
        || m.resume_supported
        || !hex(&m.import_id)
        || !hex(&m.history_sha256)
        || !hex(&m.settings_sha256)
        || m.source_files[0].role != "settings"
        || m.source_files[1].role != "history"
        || m.source_files.iter().any(|s| !hex(&s.sha256))
        || m.source_files[0].bytes > m.limits.settings_bytes
        || m.source_files[1].bytes > m.limits.history_bytes
    {
        return Err(ImportError::BundleConflict);
    }
    let mode = m.mode()?;
    let mut warnings = Vec::new();
    if !m.warnings.is_empty() {
        if mode == SettingsCompatibility::Strict || m.warnings.len() != 1 {
            return Err(ImportError::BundleConflict);
        }
        let w = &m.warnings[0];
        if w.category != "legacy_engine_settings_not_migrated"
            || w.dropped_top_level_fields != 3
            || w.validated_engine_entries != 10
        {
            return Err(ImportError::BundleConflict);
        }
        warnings.push(SettingsWarning {
            category: SettingsWarningCategory::LegacyEngineSettingsNotMigrated,
            dropped_top_level_fields: 3,
            validated_engine_entries: 10,
        });
    }
    let h = bounded(&path.join("history-display.json"), MAX_BUNDLE)?;
    let s = bounded(&path.join("settings-projection.json"), SETTINGS_CAP)?;
    if hash(&h) != m.history_sha256 || hash(&s) != m.settings_sha256 {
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
        || p.records.len() > m.limits.records
        || p.records.iter().any(|r| {
            !r.stopped || !r.requires_human_confirmation || r.resume_capability != "unsupported"
        })
        || hash(&encode_binding(
            &m.metadata()?,
            m.compatibility_version,
            &p,
            &warnings,
        )?) != m.import_id
        || path.file_name().and_then(|n| n.to_str()) != Some(&m.import_id)
    {
        return Err(ImportError::BundleConflict);
    }
    Ok(CompatibilitySnapshot {
        manifest: m,
        projection: p,
        warnings,
    })
}
pub fn list_compatibility_imported_history(
    d: &DestinationRoot,
) -> Result<Vec<CompatibilitySnapshot>, CompatibilityCommitError> {
    platform()?;
    let store = safe_path(&d.0)?.join(COMPAT_STORE);
    match fs::symlink_metadata(&store) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
        Ok(_) => {}
    }
    private_store(&store)?;
    let mut paths = Vec::new();
    for e in fs::read_dir(store)? {
        let e = e?;
        let name = e.file_name();
        let name = name.to_str().ok_or(ImportError::BundleConflict)?;
        if let Some(u) = name.strip_prefix(".staging-") {
            if uuid::Uuid::parse_str(u).is_ok_and(|id| id.hyphenated().to_string() == u) {
                safe_path(&e.path())?;
                if !fs::symlink_metadata(e.path())?.is_dir() {
                    return Err(ImportError::BundleConflict.into());
                }
                continue;
            }
        }
        if !hex(name) {
            return Err(ImportError::BundleConflict.into());
        }
        paths.push(e.path());
    }
    paths.sort();
    paths
        .iter()
        .map(|p| read_compat_bundle(p).map_err(Into::into))
        .collect()
}
fn fresh(
    p: &CompatibilityPreview,
    s: &ExplicitSource,
    d: &DestinationRoot,
    o: CompatibilityCommitOptions,
) -> Result<(), ImportError> {
    let q = preview_compatibility_from_files(s, d, o.limits, o.display, o.compatibility)
        .map_err(|_| ImportError::SourceChanged)?;
    if q.plan_digest() != p.plan_digest() {
        return Err(ImportError::SourceChanged);
    }
    Ok(())
}
fn exact(path: &Path, m: &CompatManifest, p: &CompatibilityPreview) -> Result<(), ImportError> {
    let q = read_compat_bundle(path)?;
    if q.manifest != *m || q.projection != *p.projection() || q.warnings != p.warnings() {
        return Err(ImportError::BundleConflict);
    }
    Ok(())
}
fn finish(
    store: &Path,
    destination: &Path,
    id: &str,
    existing: bool,
) -> Result<CompatibilityImportReceipt, CompatibilityCommitError> {
    let sync = || -> Result<(), ImportError> {
        #[cfg(test)]
        checkpoint(Checkpoint::Published)?;
        sync_dir(store)?;
        sync_dir(destination)
    };
    sync().map_err(
        |_| CompatibilityCommitError::PublishedDurabilityUnconfirmed {
            import_id: id.into(),
        },
    )?;
    Ok(CompatibilityImportReceipt {
        import_id: id.into(),
        already_imported: existing,
        publication_outcome: CompatibilityPublicationOutcome::DirectorySyncCompleted,
    })
}
pub fn commit_compatibility_copy_only(
    c: &ConfirmedCompatibilityPlan,
    s: &ExplicitSource,
    d: &DestinationRoot,
    o: CompatibilityCommitOptions,
) -> Result<CompatibilityImportReceipt, CompatibilityCommitError> {
    platform()?;
    let p = &c.plan;
    acknowledge(p, &c.acknowledgements)?;
    if o.limits != p.limits()
        || o.display != p.display_policy()
        || o.compatibility != p.settings_compatibility()
    {
        return Err(ImportError::ConfirmationMismatch.into());
    }
    let (_, destination) = roots(s, d)?;
    fresh(p, s, d, o)?;
    let h = encode(p.projection())?;
    let settings = encode(&p.projection().settings)?;
    let m = make_manifest(p, &h, &settings);
    let mb = encode(&m)?;
    if h.len() > MAX_BUNDLE || settings.len() > SETTINGS_CAP || mb.len() > MANIFEST_CAP {
        return Err(ImportError::LimitExceeded.into());
    }
    let store = destination.join(COMPAT_STORE);
    if let Err(e) = private_dir(&store) {
        if !store.try_exists()? {
            return Err(e.into());
        }
    }
    private_store(&store)?;
    let target = store.join(p.plan_digest());
    if fs::symlink_metadata(&target).is_ok() {
        exact(&target, &m, p)?;
        fresh(p, s, d, o)?;
        private_store(&store)?;
        return finish(&store, &destination, p.plan_digest(), true);
    }
    let staging = store.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    private_dir(&staging)?;
    new_file(&staging.join("history-display.json"), &h)?;
    #[cfg(test)]
    checkpoint(Checkpoint::Partial)?;
    new_file(&staging.join("settings-projection.json"), &settings)?;
    new_file(&staging.join("manifest.json"), &mb)?;
    sync_dir(&staging)?;
    #[cfg(test)]
    checkpoint(Checkpoint::Staged)?;
    fresh(p, s, d, o)?;
    private_store(&store)?;
    #[cfg(test)]
    checkpoint(Checkpoint::BeforePublish)?;
    match no_replace(&staging, &target) {
        Ok(()) => finish(&store, &destination, p.plan_digest(), false),
        Err(e) => {
            if fs::symlink_metadata(&target).is_ok() {
                exact(&target, &m, p)?;
                finish(&store, &destination, p.plan_digest(), true)
            } else {
                Err(e.into())
            }
        }
    }
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Checkpoint {
    Partial,
    Staged,
    BeforePublish,
    Published,
}
#[cfg(test)]
type TestHook = Box<dyn FnMut(Checkpoint) -> Result<(), ImportError>>;
#[cfg(test)]
thread_local! { static HOOK: std::cell::RefCell<Option<TestHook>> = std::cell::RefCell::new(None); }
#[cfg(test)]
fn checkpoint(c: Checkpoint) -> Result<(), ImportError> {
    HOOK.with(|h| match h.borrow_mut().as_mut() {
        Some(f) => f(c),
        None => Ok(()),
    })
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
#[path = "compatibility_adversarial_tests.rs"]
mod adversarial_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stage_a_injected_partial_fresh2_and_post_publication_sync() {
        let parent =
            fs::canonicalize(std::env::var_os("COMPATIBILITY_SYNTHETIC_ROOT").unwrap()).unwrap();
        assert!(
            parent.ends_with("pro-tauri-3.0.0-20261121/compatibility-commit-evidence/synthetic")
        );
        for point in [
            Checkpoint::Partial,
            Checkpoint::Staged,
            Checkpoint::Published,
        ] {
            let root = parent.join(format!("case-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let sp = root.join("source");
            let dp = root.join("destination");
            private_dir(&sp).unwrap();
            private_dir(&dp).unwrap();
            let engines = |ftp: &str| {
                serde_json::to_vec(&serde_json::json!({"downloadEngineSchema":2,"downloadEngines":{"http":"aria2","bio":"inherit","ftp":ftp,"sftp":"aria2","ftps":"curl"},"nativeDownloadEngines":{"http":"native","bio":"native","ftp":ftp,"sftp":"aria2","ftps":"curl"}})).unwrap()
            };
            fs::write(sp.join("settings.json"), engines("aria2")).unwrap();
            fs::write(
                sp.join("transfers.json"),
                br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#,
            )
            .unwrap();
            let s = ExplicitSource::new(sp.clone());
            let d = DestinationRoot::new(dp.clone());
            let o = CompatibilityCommitOptions {
                limits: Limits::default(),
                display: DisplayPolicy::MinimalRedacted,
                compatibility: SettingsCompatibility::PersistedEngineEnvelopeV1,
            };
            let p = preview_compatibility_from_files(&s, &d, o.limits, o.display, o.compatibility)
                .unwrap();
            let c = confirm_compatibility_plan(
                &p,
                CompatibilityAcknowledgements {
                    plan_digest: p.plan_digest().into(),
                    acknowledge_history_only: true,
                    acknowledge_no_auto_resume: true,
                    acknowledge_relogin: true,
                    acknowledge_settings_display_only: true,
                    source_application_stopped: true,
                    acknowledge_engine_settings_not_migrated: true,
                    ack_local_labels: false,
                },
            )
            .unwrap();
            HOOK.with(|h| {
                *h.borrow_mut() = Some(Box::new(move |at| {
                    if at == point {
                        if at == Checkpoint::Staged {
                            fs::write(sp.join("settings.json"), engines("curl")).unwrap();
                        } else {
                            return Err(ImportError::Io);
                        }
                    }
                    Ok(())
                }))
            });
            let result = commit_compatibility_copy_only(&c, &s, &d, o);
            HOOK.with(|h| *h.borrow_mut() = None);
            let target = dp.join(COMPAT_STORE).join(p.plan_digest());
            if point == Checkpoint::Published {
                assert_eq!(
                    result,
                    Err(CompatibilityCommitError::PublishedDurabilityUnconfirmed {
                        import_id: p.plan_digest().into()
                    })
                );
                assert!(target.is_dir());
                assert_eq!(list_compatibility_imported_history(&d).unwrap().len(), 1);
                HOOK.with(|h| {
                    *h.borrow_mut() = Some(Box::new(|at| {
                        if at == Checkpoint::Published {
                            Err(ImportError::Io)
                        } else {
                            Ok(())
                        }
                    }))
                });
                assert_eq!(
                    commit_compatibility_copy_only(&c, &s, &d, o),
                    Err(CompatibilityCommitError::PublishedDurabilityUnconfirmed {
                        import_id: p.plan_digest().into()
                    })
                );
                HOOK.with(|h| *h.borrow_mut() = None);
                let receipt = commit_compatibility_copy_only(&c, &s, &d, o).unwrap();
                assert!(receipt.already_imported);
                assert_eq!(
                    receipt.publication_outcome,
                    CompatibilityPublicationOutcome::DirectorySyncCompleted
                );
            } else {
                assert_eq!(
                    result,
                    Err(CompatibilityCommitError::NotPublished(
                        if point == Checkpoint::Staged {
                            ImportError::SourceChanged
                        } else {
                            ImportError::Io
                        }
                    ))
                );
                assert!(!target.exists());
                assert!(list_compatibility_imported_history(&d).unwrap().is_empty());
                assert_eq!(fs::read_dir(dp.join(COMPAT_STORE)).unwrap().count(), 1);
            }
        }
    }
    #[test]
    fn actual_exclusive_primitive_never_replaces_existing_empty_directory() {
        let parent =
            fs::canonicalize(std::env::var_os("COMPATIBILITY_SYNTHETIC_ROOT").unwrap()).unwrap();
        assert!(
            parent.ends_with("pro-tauri-3.0.0-20261121/compatibility-commit-evidence/synthetic")
        );
        let root = parent.join(format!("case-{}", uuid::Uuid::new_v4()));
        private_dir(&root).unwrap();
        let a = root.join("a");
        let b = root.join("b");
        private_dir(&a).unwrap();
        private_dir(&b).unwrap();
        new_file(&a.join("sentinel"), b"KEEP").unwrap();
        assert_eq!(no_replace(&a, &b), Err(ImportError::Io));
        assert!(a.join("sentinel").exists());
        assert_eq!(fs::read_dir(b).unwrap().count(), 0);
    }
}
