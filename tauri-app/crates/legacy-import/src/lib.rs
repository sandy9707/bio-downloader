//! Strict, offline import of legacy snapshots into an isolated display-only store.
mod compatibility_preview;
pub use compatibility_preview::{
    preview_compatibility_from_bytes, CompatibilityContextClaims, CompatibilityPreview,
};
mod parse;
pub mod preferences_mapping;
pub mod settings_preferences;
mod settings_compatibility;
pub use settings_compatibility::{
    parse_legacy_with_compatibility, CompatibleLegacy, SettingsCompatibility, SettingsWarning,
    SettingsWarningCategory,
};
mod storage;
#[cfg(feature = "compatibility-commit-experiment")]
pub use storage::{
    commit_compatibility_copy_only, confirm_compatibility_plan,
    list_compatibility_imported_history, CompatibilityAcknowledgements, CompatibilityCommitError,
    CompatibilityCommitOptions, CompatibilityImportReceipt, CompatibilityPublicationOutcome,
    CompatibilitySnapshot, ConfirmedCompatibilityPlan,
};
#[cfg(windows)]
mod win_storage;
pub use parse::{parse_legacy, parse_legacy_with_policy, project_display};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
/// Read only fixed settings/history files under explicit, disjoint existing roots.
/// Does not create the destination, write, grant authority, or enable old commit.
/// Canonical-path binding is not inode provenance or filesystem attestation: the
/// same return type is also constructible by the pure byte builder with invented
/// claims. Sequential bounded reads/rechecks are not an atomic two-file snapshot,
/// a directory pin, or a guarantee that the source remains unchanged afterwards.
/// LocalHistoryLabels may retain private text in the projection (not in Debug).
///
/// Legal API use (not executed):
/// ```no_run
/// use legacy_import::*;
/// fn preview(s: &ExplicitSource, d: &DestinationRoot) -> Result<CompatibilityPreview, ImportError> {
///     preview_compatibility_from_files(s, d, Limits::default(),
///         DisplayPolicy::MinimalRedacted, SettingsCompatibility::Strict)
/// }
/// ```
/// The filesystem result cannot be passed to old commit:
/// ```compile_fail,E0308
/// use legacy_import::*;
/// fn rejected(s: &ExplicitSource, d: &DestinationRoot, c: ExplicitConfirmation) {
///     let p = preview_compatibility_from_files(s, d, Limits::default(),
///         DisplayPolicy::MinimalRedacted, SettingsCompatibility::Strict).unwrap();
///     let _ = commit_copy_only(&p, c, s, d);
/// }
/// ```
pub use storage::preview_compatibility_from_files;
pub use storage::{
    commit_copy_only, list_imported_history, list_imported_history_identified, preview_import,
    preview_import_with_policy, ImportedHistorySnapshot,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportError {
    InvalidJson,
    LimitExceeded,
    UnsupportedSchema,
    InvalidField(&'static str),
    UnknownField(&'static str),
    ModeConflict,
    UnsafePath,
    Io,
    SourceChanged,
    ConfirmationMismatch,
    BundleConflict,
    UnsupportedPlatform,
}
impl std::fmt::Display for ImportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for ImportError {}
impl From<std::io::Error> for ImportError {
    fn from(_: std::io::Error) -> Self {
        Self::Io
    }
}
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct Limits {
    pub settings_bytes: usize,
    pub history_bytes: usize,
    pub lines: usize,
    pub depth: usize,
    pub records: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            settings_bytes: 2 * 1024 * 1024,
            history_bytes: 64 * 1024 * 1024,
            lines: 100_000,
            depth: 32,
            records: 100_000,
        }
    }
}
pub struct LegacyBytes<'a> {
    pub settings: &'a [u8],
    pub history: &'a [u8],
}
/// Explicit local privacy choice. This is not permission to commit or execute anything.
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DisplayPolicy {
    #[default]
    MinimalRedacted,
    LocalHistoryLabels,
}
/// Inert original labels only, never filesystem capabilities or task destinations.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct LocalLabels {
    pub name: Option<String>,
    pub source_name: Option<String>,
    pub save_path: Option<String>,
    pub target_dir: Option<String>,
    pub save_dir: Option<String>,
}
/// Contains only the selected projection; opted-in labels may contain private user text.
#[derive(Debug, Clone)]
pub struct ValidatedLegacy {
    pub(crate) projection: SafeProjection,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SafeSettings {
    pub deep_integrity_check: Option<bool>,
    pub max_concurrent: Option<u64>,
    pub default_directory_omitted: bool,
    pub default_directory_display: Option<String>,
    pub preferences_display_only: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct DisplayRecord {
    pub row_id: String,
    pub legacy_category: String,
    pub legacy_status: String,
    pub name: String,
    pub source_name: String,
    pub size: Option<u64>,
    pub verification_label: String,
    pub engine_label: String,
    pub network_mode_label: String,
    pub source_display: String,
    pub destination_display: String,
    pub local_labels: LocalLabels,
    pub file_obj_labels: LocalLabels,
    pub stopped: bool,
    pub requires_human_confirmation: bool,
    pub resume_capability: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SafeProjection {
    pub projection_schema: u32,
    pub display_policy: DisplayPolicy,
    pub original_text_categories: Vec<String>,
    pub source_revision: Option<String>,
    pub settings: SafeSettings,
    pub records: Vec<DisplayRecord>,
    pub omitted_categories: Vec<String>,
    pub auto_start: bool,
    pub resume_supported: bool,
}
/// Explicit root; Debug intentionally hides potentially private paths.
#[derive(Clone)]
pub struct ExplicitSource(pub(crate) PathBuf);
impl ExplicitSource {
    pub fn new(root: PathBuf) -> Self {
        Self(root)
    }
}
#[derive(Clone)]
pub struct DestinationRoot(pub(crate) PathBuf, pub(crate) bool);
impl DestinationRoot {
    pub fn new(root: PathBuf) -> Self {
        Self(root, false)
    }
    /// Caller attests BOTH roots/ancestors are stable, trusted local directories and
    /// destination ACLs restrict access to the user, SYSTEM and administrators, with
    /// suitable inheritance for newly created children. This does NOT inspect ACLs.
    /// Never infer this attestation from an AppData path or auto-select it in a UI.
    pub fn assume_trusted_local_ntfs_roots(root: PathBuf) -> Self {
        Self(root, true)
    }
}
/// Publication visibility is distinct from power-loss durability.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicationDurability {
    DirectorySyncCompleted,
    /// File contents flushed; directory metadata persistence is NOT guaranteed.
    WindowsDirectoryDurabilityNotGuaranteed,
}
macro_rules! hidden_debug {
    ($t:ty, $name:literal) => {
        impl std::fmt::Debug for $t {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str($name)
            }
        }
    };
}
hidden_debug!(ExplicitSource, "ExplicitSource([private])");
hidden_debug!(DestinationRoot, "DestinationRoot([private])");
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SourceStamp {
    pub role: String,
    pub bytes: usize,
    pub sha256: String,
}
#[derive(Clone)]
pub struct ImportPreview {
    pub(crate) digest: String,
    pub(crate) source: PathBuf,
    pub(crate) destination: PathBuf,
    pub(crate) stamps: Vec<SourceStamp>,
    pub(crate) limits: Limits,
    pub(crate) projection: SafeProjection,
}
impl std::fmt::Debug for ImportPreview {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ImportPreview")
            .field("plan_digest", &self.digest)
            .field("projection", &self.projection)
            .finish_non_exhaustive()
    }
}
impl ImportPreview {
    pub fn plan_digest(&self) -> String {
        self.digest.clone()
    }
    pub fn import_id(&self) -> &str {
        &self.digest
    }
    pub fn projection(&self) -> &SafeProjection {
        &self.projection
    }
    /// Show this limitation BEFORE collecting commit confirmation on Windows.
    pub fn directory_durability_not_guaranteed(&self) -> bool {
        cfg!(windows)
    }
    pub fn source_stamps(&self) -> &[SourceStamp] {
        &self.stamps
    }
}
#[derive(Debug, Clone)]
pub struct ExplicitConfirmation {
    pub plan_digest: String,
    pub acknowledge_history_only: bool,
    pub acknowledge_no_auto_resume: bool,
    pub acknowledge_relogin: bool,
    pub acknowledge_settings_display_only: bool,
    pub source_application_stopped: bool,
    /// Independent user acknowledgement of private original labels; never inferred.
    pub ack_local_labels: bool,
    /// Independent acknowledgement AFTER preview: a Windows publication may be lost
    /// across power loss; no directory-fsync guarantee is provided.
    pub ack_windows_directory_durability: bool,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportReceipt {
    pub import_id: String,
    pub history_records: usize,
    pub settings_preferences: usize,
    pub already_imported: bool,
    pub snapshot_only: bool,
    pub auto_start: bool,
    pub resume_supported: bool,
    pub relogin_required: bool,
    pub limitations: Vec<String>,
    pub publication_durability: PublicationDurability,
}
fn hash(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}
fn encode<T: Serialize>(v: &T) -> Result<Vec<u8>, ImportError> {
    serde_json::to_vec(v).map_err(|_| ImportError::InvalidJson)
}
