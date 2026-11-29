//! Explicit, pure compatibility for the three fields emitted by the old saver.
//! No storage capability, raw engine choices, or implicit caller opt-in.
use crate::{DisplayPolicy, ImportError, LegacyBytes, Limits, SafeProjection};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum SettingsCompatibility {
    #[default]
    Strict,
    PersistedEngineEnvelopeV1,
}
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SettingsWarningCategory {
    LegacyEngineSettingsNotMigrated,
}
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SettingsWarning {
    pub category: SettingsWarningCategory,
    pub dropped_top_level_fields: u8,
    pub validated_engine_entries: u8,
}
impl SettingsWarning {
    pub fn message(&self) -> &'static str {
        "已识别并省略旧下载引擎设置。旧选择仍保留在原配置中，新应用不会自动采用或翻译这些选择；旧断点不恢复。本次仅导入只读历史展示，不会启动下载。"
    }
}
/// Read-only result; deliberately not a preview or a commit capability.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CompatibleLegacy {
    compatibility_version: u32,
    projection: SafeProjection,
    warnings: Vec<SettingsWarning>,
}
impl CompatibleLegacy {
    pub fn compatibility_version(&self) -> u32 {
        self.compatibility_version
    }
    pub fn projection(&self) -> &SafeProjection {
        &self.projection
    }
    pub fn warnings(&self) -> &[SettingsWarning] {
        &self.warnings
    }
}
pub fn parse_legacy_with_compatibility(
    bytes: LegacyBytes<'_>,
    limits: Limits,
    display: DisplayPolicy,
    compatibility: SettingsCompatibility,
) -> Result<CompatibleLegacy, ImportError> {
    let (validated, envelope) =
        crate::parse::parse_with_settings_compatibility(bytes, limits, display, compatibility)?;
    Ok(CompatibleLegacy {
        compatibility_version: 1,
        projection: validated.projection,
        warnings: if envelope {
            vec![SettingsWarning {
                category: SettingsWarningCategory::LegacyEngineSettingsNotMigrated,
                dropped_top_level_fields: 3,
                validated_engine_entries: 10,
            }]
        } else {
            Vec::new()
        },
    })
}
pub(crate) const ENGINE_KEYS: &[&str] = &[
    "downloadEngineSchema",
    "downloadEngines",
    "nativeDownloadEngines",
];
const PROTOCOLS: &[&str] = &["http", "bio", "ftp", "sftp", "ftps"];
const INVALID: ImportError = ImportError::InvalidField("settings.engine_envelope");

// Called only after strict recursive duplicate/byte/line/depth validation.
// Neither clones nor removes raw fields. All borrowed maps die before return.
pub(crate) fn validate_envelope(s: &Map<String, Value>) -> Result<bool, ImportError> {
    let count = ENGINE_KEYS
        .iter()
        .filter(|key| s.contains_key(**key))
        .count();
    if count == 0 {
        return Ok(false);
    }
    if count != 3 {
        return Err(INVALID);
    }
    match s["downloadEngineSchema"].as_u64() {
        Some(2) => {}
        Some(_) => return Err(ImportError::UnsupportedSchema),
        None => return Err(INVALID),
    }
    let legacy = engine_map(&s["downloadEngines"])?;
    let native = engine_map(&s["nativeDownloadEngines"])?;
    for key in PROTOCOLS {
        let n = native[*key].as_str().ok_or(INVALID)?;
        let old = legacy[*key].as_str().ok_or(INVALID)?;
        let allowed = match *key {
            "http" => matches!(n, "native" | "aria2" | "axel"),
            "bio" => matches!(n, "inherit" | "native" | "aria2" | "axel"),
            "ftp" | "sftp" => matches!(n, "aria2" | "curl"),
            "ftps" => n == "curl",
            _ => unreachable!(),
        };
        let expected = match (*key, n) {
            ("http", "native") => "aria2",
            ("bio", "native") => "inherit",
            _ => n,
        };
        if !allowed || old != expected {
            return Err(INVALID);
        }
    }
    Ok(true)
}
fn engine_map(value: &Value) -> Result<&Map<String, Value>, ImportError> {
    let m = value.as_object().ok_or(INVALID)?;
    if m.keys().any(|key| !PROTOCOLS.contains(&key.as_str())) {
        return Err(ImportError::UnknownField(
            "settings.engine_map.unknown_field",
        ));
    }
    if m.len() != PROTOCOLS.len() {
        return Err(INVALID);
    }
    Ok(m)
}
