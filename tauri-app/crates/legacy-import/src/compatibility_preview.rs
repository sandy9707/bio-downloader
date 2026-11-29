//! Pure, owned compatibility binding; no filesystem, persistence, or commit capability.
use crate::{
    encode, hash, parse_legacy_with_compatibility, CompatibleLegacy, DisplayPolicy, ImportError,
    LegacyBytes, Limits, SafeProjection, SettingsCompatibility, SettingsWarning, SourceStamp,
};

const DOMAIN: &str = "legacy-display-compatibility-plan-v3";
const PLAN_PROTOCOL_VERSION: u32 = 1;

/// Opaque caller-supplied identities, NOT verified filesystem provenance.
/// All-zero, reused, or invented claims are allowed. These establish no trust or authority.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct CompatibilityContextClaims {
    pub source_identity: [u8; 32],
    pub destination_identity: [u8; 32],
}

/// Immutable, in-memory binding, constructible only by parsing explicit source bytes.
/// Its unkeyed digest is change detection, not authentication or consent. The v3
/// domain alone grants no persistence capability. Persistent schema 3 is provided separately
/// by the default-off `compatibility-commit-experiment` feature. Local labels may contain private text.
/// No conversion into the old import/confirmation capability is provided.
///
/// Legal pure construction and read-only access:
/// ```
/// use legacy_import::*;
/// let p = preview_compatibility_from_bytes(
///     LegacyBytes { settings: b"{}", history: br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"# },
///     Limits::default(), DisplayPolicy::MinimalRedacted, SettingsCompatibility::default(),
///     CompatibilityContextClaims { source_identity: [0;32], destination_identity: [0;32] },
/// ).unwrap();
/// assert_eq!(p.plan_protocol_version(), 1);
/// assert_eq!(p.projection().projection_schema, 2);
/// ```
///
/// Private fields cannot be constructed or updated, even with a valid base:
/// ```compile_fail,E0451
/// use legacy_import::CompatibilityPreview;
/// fn forge(p: CompatibilityPreview) -> CompatibilityPreview {
///     CompatibilityPreview { digest: String::new(), ..p }
/// }
/// ```
/// ```compile_fail,E0616
/// use legacy_import::CompatibilityPreview;
/// fn alter(p: &mut CompatibilityPreview) { p.digest.clear(); }
/// ```
/// ```compile_fail,E0594
/// use legacy_import::CompatibilityPreview;
/// fn alter(p: &mut CompatibilityPreview) { p.projection().auto_start = true; }
/// ```
/// ```compile_fail,E0277
/// use legacy_import::CompatibilityPreview;
/// fn decode() { let _: CompatibilityPreview = serde_json::from_str("{}").unwrap(); }
/// ```
/// ```compile_fail,E0308
/// use legacy_import::{CompatibilityPreview, ExplicitConfirmation, ExplicitSource, DestinationRoot, commit_copy_only};
/// fn commit(p: &CompatibilityPreview, c: ExplicitConfirmation, s: &ExplicitSource, d: &DestinationRoot) { let _ = commit_copy_only(p, c, s, d); }
/// ```
#[derive(Clone)]
pub struct CompatibilityPreview {
    protocol_version: u32,
    context: CompatibilityContextClaims,
    stamps: [SourceStamp; 2],
    limits: Limits,
    display: DisplayPolicy,
    compatibility: SettingsCompatibility,
    compatible: CompatibleLegacy,
    digest: String,
}
impl std::fmt::Debug for CompatibilityPreview {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompatibilityPreview")
            .field("plan_protocol_version", &self.protocol_version)
            .finish_non_exhaustive()
    }
}
impl CompatibilityPreview {
    pub fn plan_digest(&self) -> &str {
        &self.digest
    }
    pub fn plan_protocol_version(&self) -> u32 {
        self.protocol_version
    }
    pub fn source_stamps(&self) -> &[SourceStamp] {
        &self.stamps
    }
    pub fn limits(&self) -> Limits {
        self.limits
    }
    pub fn display_policy(&self) -> DisplayPolicy {
        self.display
    }
    pub fn settings_compatibility(&self) -> SettingsCompatibility {
        self.compatibility
    }
    pub fn projection(&self) -> &SafeProjection {
        self.compatible.projection()
    }
    pub fn warnings(&self) -> &[SettingsWarning] {
        self.compatible.warnings()
    }
    pub fn compatibility_version(&self) -> u32 {
        self.compatible.compatibility_version()
    }
}

/// Parse exactly once with the explicitly selected mode (whose default is Strict).
/// Hash complete original bytes only after both length checks and successful parsing.
/// The old parser additionally hashes history for row identities; no total-chain
/// single-hash claim is made. Neither slices nor paths are retained.
pub fn preview_compatibility_from_bytes(
    bytes: LegacyBytes<'_>,
    limits: Limits,
    display: DisplayPolicy,
    compatibility: SettingsCompatibility,
    context: CompatibilityContextClaims,
) -> Result<CompatibilityPreview, ImportError> {
    if bytes.settings.len() > limits.settings_bytes || bytes.history.len() > limits.history_bytes {
        return Err(ImportError::LimitExceeded);
    }
    let compatible = parse_legacy_with_compatibility(
        LegacyBytes {
            settings: bytes.settings,
            history: bytes.history,
        },
        limits,
        display,
        compatibility,
    )?;
    supported_versions(
        compatible.compatibility_version(),
        compatible.projection().projection_schema,
    )?;
    let stamps = [
        SourceStamp {
            role: "settings".into(),
            bytes: bytes.settings.len(),
            sha256: hash(bytes.settings),
        },
        SourceStamp {
            role: "history".into(),
            bytes: bytes.history.len(),
            sha256: hash(bytes.history),
        },
    ];
    let mut plan = CompatibilityPreview {
        protocol_version: PLAN_PROTOCOL_VERSION,
        context,
        stamps,
        limits,
        display,
        compatibility,
        compatible,
        digest: String::new(),
    };
    plan.digest = hash(&binding_encoding(&plan)?);
    Ok(plan)
}
fn supported_versions(compatibility: u32, projection: u32) -> Result<(), ImportError> {
    if compatibility != 1 || projection != 2 {
        return Err(ImportError::UnsupportedSchema);
    }
    Ok(())
}
fn display_tag(policy: DisplayPolicy) -> &'static str {
    match policy {
        DisplayPolicy::MinimalRedacted => "minimal_redacted",
        DisplayPolicy::LocalHistoryLabels => "local_history_labels",
    }
}
fn compatibility_tag(mode: SettingsCompatibility) -> &'static str {
    match mode {
        SettingsCompatibility::Strict => "strict",
        SettingsCompatibility::PersistedEngineEnvelopeV1 => "persisted_engine_envelope_v1",
    }
}
// Tuple positions and fixed struct field order are protocol, not RFC canonical JSON.
// No Debug strings, unordered maps, raw inputs, or UI warning messages enter encoding.
fn binding_encoding(p: &CompatibilityPreview) -> Result<Vec<u8>, ImportError> {
    binding_parts(p, p.compatibility_version(), p.projection(), p.warnings())
}
fn binding_parts(
    p: &CompatibilityPreview,
    compatibility_version: u32,
    projection: &SafeProjection,
    warnings: &[SettingsWarning],
) -> Result<Vec<u8>, ImportError> {
    encode_binding(
        &BindingMetadata::from(p),
        compatibility_version,
        projection,
        warnings,
    )
}

pub(crate) struct BindingMetadata {
    pub protocol_version: u32,
    pub context: CompatibilityContextClaims,
    pub stamps: [SourceStamp; 2],
    pub limits: Limits,
    pub display: DisplayPolicy,
    pub compatibility: SettingsCompatibility,
}
impl From<&CompatibilityPreview> for BindingMetadata {
    fn from(p: &CompatibilityPreview) -> Self {
        Self {
            protocol_version: p.protocol_version,
            context: p.context,
            stamps: p.stamps.clone(),
            limits: p.limits,
            display: p.display,
            compatibility: p.compatibility,
        }
    }
}
pub(crate) fn encode_binding(
    p: &BindingMetadata,
    compatibility_version: u32,
    projection: &SafeProjection,
    warnings: &[SettingsWarning],
) -> Result<Vec<u8>, ImportError> {
    encode(&(
        DOMAIN,
        p.protocol_version,
        (
            "caller_supplied_context_v1",
            p.context.source_identity,
            p.context.destination_identity,
        ),
        p.stamps
            .each_ref()
            .map(|s| (s.role.as_str(), s.bytes, s.sha256.as_str())),
        (
            p.limits.settings_bytes,
            p.limits.history_bytes,
            p.limits.lines,
            p.limits.depth,
            p.limits.records,
        ),
        display_tag(p.display),
        compatibility_tag(p.compatibility),
        compatibility_version,
        projection.projection_schema,
        projection,
        warnings,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    const HISTORY: &[u8] =
        br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;
    fn plan() -> CompatibilityPreview {
        preview_compatibility_from_bytes(
            LegacyBytes {
                settings: b"{}",
                history: HISTORY,
            },
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            SettingsCompatibility::Strict,
            CompatibilityContextClaims {
                source_identity: [0; 32],
                destination_identity: [1; 32],
            },
        )
        .unwrap()
    }
    #[test]
    fn golden_encoding_and_independent_sha256() {
        // Independently assembled from the frozen protocol and parser schema using
        // Python json.dumps(separators=(',', ':')) + hashlib.sha256, BEFORE Rust tests.
        // Never captured from binding_encoding or a failing actual-value assertion.
        const GOLDEN: &str = r#"["legacy-display-compatibility-plan-v3",1,["caller_supplied_context_v1",[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],[1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1]],[["settings",2,"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"],["history",68,"9b98c1d801a2e2579dbaf305214013362e1a0dc3856974c33f1db4112a3176e1"]],[2097152,67108864,100000,32,100000],"minimal_redacted","strict",1,2,{"projection_schema":2,"display_policy":"minimal_redacted","original_text_categories":[],"source_revision":null,"settings":{"deep_integrity_check":null,"max_concurrent":null,"default_directory_omitted":false,"default_directory_display":null,"preferences_display_only":true},"records":[],"omitted_categories":["accounts_secrets","raw_strings_names_paths_urls_errors","unsupported_settings","browser_local_storage","engine_checkpoints","backup_recovery"],"auto_start":false,"resume_supported":false},[]]"#;
        const SHA256: &str = "bbb74a083451c6ac98544fc7a125dec715ed50b4f88f44405012f22618c30de1";
        let p = plan();
        assert_eq!(binding_encoding(&p).unwrap(), GOLDEN.as_bytes());
        assert_eq!(hash(GOLDEN.as_bytes()), SHA256);
        assert_eq!(p.plan_digest(), SHA256);
    }
    #[test]
    fn schema_guards_and_binding_mutations() {
        assert_eq!(supported_versions(1, 2), Ok(()));
        for (c, p) in [(0, 2), (2, 2), (1, 1), (1, 3)] {
            assert_eq!(
                supported_versions(c, p),
                Err(ImportError::UnsupportedSchema)
            );
        }
        let p = plan();
        let base = binding_encoding(&p).unwrap();
        let different = |bytes: Vec<u8>| {
            assert_ne!(bytes, base);
            assert_ne!(hash(&bytes), hash(&base));
        };
        let mut version = p.clone();
        version.protocol_version = 2;
        different(binding_encoding(&version).unwrap());
        let mut display = p.clone();
        display.display = DisplayPolicy::LocalHistoryLabels;
        different(binding_encoding(&display).unwrap());
        let mut mode = p.clone();
        mode.compatibility = SettingsCompatibility::PersistedEngineEnvelopeV1;
        different(binding_encoding(&mode).unwrap());
        different(binding_parts(&p, 2, p.projection(), p.warnings()).unwrap());
        let mut projection = p.projection().clone();
        projection.projection_schema = 3;
        different(binding_parts(&p, 1, &projection, p.warnings()).unwrap());
        projection = p.projection().clone();
        projection.auto_start = true;
        different(binding_parts(&p, 1, &projection, p.warnings()).unwrap());
        projection = p.projection().clone();
        projection.settings.deep_integrity_check = Some(false);
        different(binding_parts(&p, 1, &projection, p.warnings()).unwrap());
        let warning = SettingsWarning {
            category: crate::SettingsWarningCategory::LegacyEngineSettingsNotMigrated,
            dropped_top_level_fields: 3,
            validated_engine_entries: 10,
        };
        let with_warning =
            binding_parts(&p, 1, p.projection(), std::slice::from_ref(&warning)).unwrap();
        different(with_warning.clone());
        for w in [
            SettingsWarning {
                dropped_top_level_fields: 2,
                ..warning.clone()
            },
            SettingsWarning {
                validated_engine_entries: 9,
                ..warning.clone()
            },
        ] {
            let bytes = binding_parts(&p, 1, p.projection(), &[w]).unwrap();
            assert_ne!(bytes, with_warning);
            assert_ne!(hash(&bytes), hash(&with_warning));
        }
        // Only one category is representable today. Verify its exact serialized tag,
        // then mutate that wire tag in a synthetic encoding, without inventing a
        // public enum variant or allowing forged warnings into the builder.
        let text = String::from_utf8(with_warning.clone()).unwrap();
        assert!(text.contains("\"category\":\"legacy_engine_settings_not_migrated\""));
        let changed = text
            .replace(
                "legacy_engine_settings_not_migrated",
                "future_test_category",
            )
            .into_bytes();
        assert_ne!(changed, with_warning);
        assert_ne!(hash(&changed), hash(&with_warning));
        // Each top-level projection field changes the real binding encoder output.
        for field in 0..9 {
            let mut changed = p.projection().clone();
            match field {
                0 => changed.projection_schema = 3,
                1 => changed.display_policy = DisplayPolicy::LocalHistoryLabels,
                2 => changed.original_text_categories.push("synthetic".into()),
                3 => changed.source_revision = Some("synthetic".into()),
                4 => changed.settings.max_concurrent = Some(7),
                5 => {
                    let populated = preview_compatibility_from_bytes(
                        LegacyBytes { settings: b"{}", history: br#"{"version":2,"completed":[{"name":"synthetic"}],"failed":[],"active":[],"extraction":[]}"# },
                        p.limits, p.display, p.compatibility, p.context,
                    ).unwrap();
                    changed.records = populated.projection().records.clone();
                }
                6 => changed.omitted_categories.clear(),
                7 => changed.auto_start = true,
                8 => changed.resume_supported = true,
                _ => unreachable!(),
            }
            different(binding_parts(&p, 1, &changed, p.warnings()).unwrap());
        }
    }
}
