use crate::*;
use serde::de::{MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::fmt;

struct Unique(Value);
impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Unique;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("strict JSON")
            }
            fn visit_bool<E: serde::de::Error>(self, v: bool) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Unique, E> {
                serde_json::Number::from_f64(v)
                    .map(|n| Unique(Value::Number(n)))
                    .ok_or_else(|| E::custom("number"))
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_string<E: serde::de::Error>(self, v: String) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Unique, E> {
                Ok(Unique(Value::Null))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
                let mut out = Vec::new();
                while let Some(v) = a.next_element::<Unique>()? {
                    out.push(v.0)
                }
                Ok(Unique(Value::Array(out)))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Unique, A::Error> {
                let mut out = Map::new();
                while let Some(k) = a.next_key::<String>()? {
                    if out.contains_key(&k) {
                        return Err(serde::de::Error::custom("duplicate field"));
                    }
                    let v = a.next_value::<Unique>()?;
                    out.insert(k, v.0);
                }
                Ok(Unique(Value::Object(out)))
            }
        }
        d.deserialize_any(V)
    }
}
pub(crate) fn strict(bytes: &[u8], max: usize, l: Limits) -> Result<Value, ImportError> {
    if bytes.len() > max
        || bytes
            .iter()
            .filter(|&&c| c == b'\n')
            .count()
            .saturating_add(1)
            > l.lines
    {
        return Err(ImportError::LimitExceeded);
    }
    let mut depth = 0usize;
    let mut string = false;
    let mut escape = false;
    for &b in bytes {
        if string {
            if escape {
                escape = false;
            } else if b == b'\\' {
                escape = true;
            } else if b == b'"' {
                string = false;
            }
        } else {
            match b {
                b'"' => string = true,
                b'{' | b'[' => {
                    depth += 1;
                    if depth > l.depth.min(64) {
                        return Err(ImportError::LimitExceeded);
                    }
                }
                b'}' | b']' => depth = depth.saturating_sub(1),
                _ => {}
            }
        }
    }
    let mut d = serde_json::Deserializer::from_slice(bytes);
    let v = Unique::deserialize(&mut d).map_err(|_| ImportError::InvalidJson)?;
    d.end().map_err(|_| ImportError::InvalidJson)?;
    Ok(v.0)
}
fn object<'a>(v: &'a Value, path: &'static str) -> Result<&'a Map<String, Value>, ImportError> {
    v.as_object().ok_or(ImportError::InvalidField(path))
}
fn keys(m: &Map<String, Value>, allowed: &[&str], path: &'static str) -> Result<(), ImportError> {
    if m.keys().any(|k| !allowed.contains(&k.as_str())) {
        Err(ImportError::UnknownField(path))
    } else {
        Ok(())
    }
}
fn text(v: &Value, path: &'static str) -> Result<(), ImportError> {
    let s = v.as_str().ok_or(ImportError::InvalidField(path))?;
    if s.len() > 4096 || s.chars().any(char::is_control) {
        return Err(ImportError::InvalidField(path));
    }
    Ok(())
}
fn integer(v: &Value, path: &'static str) -> Result<u64, ImportError> {
    v.as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or(ImportError::InvalidField(path))
}
const ROW_KEYS: &[&str] = &[
    "name",
    "sourceName",
    "run",
    "project",
    "format",
    "transport",
    "url",
    "size",
    "savePath",
    "completedAt",
    "skip",
    "folder",
    "type",
    "md5",
    "verification",
    "engine",
    "backupPath",
    "fileObj",
    "failedReason",
    "failedAt",
    "originalIndex",
    "targetDir",
    "redownloadMismatch",
    "networkMode",
    "downloadEngine",
    "status",
    "phase",
    "speed",
    "percentage",
    "runtimeInstanceId",
    "saveDir",
];
fn validate_row(m: &Map<String, Value>, nested: bool) -> Result<(), ImportError> {
    keys(
        m,
        ROW_KEYS,
        if nested {
            "history[].fileObj.unknown_field"
        } else {
            "history[].unknown_field"
        },
    )?;
    for (k, v) in m {
        match k.as_str() {
            "fileObj" => {
                if nested {
                    return Err(ImportError::InvalidField("history[].fileObj"));
                }
                validate_row(object(v, "history[].fileObj")?, true)?;
            }
            "size" | "originalIndex" => {
                integer(v, "history[].integer")?;
            }
            "skip" | "redownloadMismatch" => {
                if !v.is_boolean() {
                    return Err(ImportError::InvalidField("history[].boolean"));
                }
            }
            "speed" | "percentage" => {
                if !v.is_number() {
                    return Err(ImportError::InvalidField("history[].runtime_number"));
                }
            }
            "md5" => {
                let s = v
                    .as_str()
                    .ok_or(ImportError::InvalidField("history[].md5"))?;
                if s.len() != 32 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(ImportError::InvalidField("history[].md5"));
                }
            }
            "networkMode" => {
                if !matches!(v.as_str(), Some("direct" | "accelerated")) {
                    return Err(ImportError::InvalidField("history[].networkMode"));
                }
            }
            "verification" => {
                if !matches!(
                    v.as_str(),
                    Some("verified" | "mismatch" | "unchecked" | "unknown")
                ) {
                    return Err(ImportError::InvalidField("history[].verification"));
                }
            }
            _ => text(v, "history[].text")?,
        }
    }
    Ok(())
}
pub fn parse_legacy(bytes: LegacyBytes<'_>, l: Limits) -> Result<ValidatedLegacy, ImportError> {
    parse_legacy_with_policy(bytes, l, DisplayPolicy::MinimalRedacted)
}
pub fn parse_legacy_with_policy(
    bytes: LegacyBytes<'_>,
    l: Limits,
    policy: DisplayPolicy,
) -> Result<ValidatedLegacy, ImportError> {
    parse_with_settings_compatibility(bytes, l, policy, SettingsCompatibility::Strict)
        .map(|(validated, _)| validated)
}
pub(crate) fn parse_with_settings_compatibility(
    bytes: LegacyBytes<'_>,
    l: Limits,
    policy: DisplayPolicy,
    compatibility: SettingsCompatibility,
) -> Result<(ValidatedLegacy, bool), ImportError> {
    let settings = strict(bytes.settings, l.settings_bytes, l)?;
    let history = strict(bytes.history, l.history_bytes, l)?;
    let s = object(&settings, "settings")?;
    let h = object(&history, "history")?;
    let allowed_settings = &[
        "defaultDir",
        "deepIntegrityCheck",
        "maxConcurrent",
        "advancedModeEnabled",
        "loggingEnabled",
        "lowPowerMode",
        "stableMode",
        "token",
        "Cookie",
        "cookie",
        "password",
        "ssh",
        "pluginPath",
    ];
    let envelope = match compatibility {
        SettingsCompatibility::Strict => {
            keys(s, allowed_settings, "settings.unknown_field")?;
            false
        }
        SettingsCompatibility::PersistedEngineEnvelopeV1 => {
            if s.keys().any(|key| {
                !allowed_settings.contains(&key.as_str())
                    && !settings_compatibility::ENGINE_KEYS.contains(&key.as_str())
            }) {
                return Err(ImportError::UnknownField("settings.unknown_field"));
            }
            settings_compatibility::validate_envelope(s)?
        }
    };
    for (k, v) in s {
        match k.as_str() {
            "defaultDir" => text(v, "settings.defaultDir")?,
            "maxConcurrent" => {
                integer(v, "settings.maxConcurrent")?;
            }
            "deepIntegrityCheck"
            | "advancedModeEnabled"
            | "loggingEnabled"
            | "lowPowerMode"
            | "stableMode"
                if !v.is_boolean() =>
            {
                return Err(ImportError::InvalidField("settings.boolean"));
            }
            _ => {}
        }
    }
    keys(
        h,
        &[
            "version",
            "revision",
            "completed",
            "failed",
            "active",
            "extraction",
        ],
        "history.unknown_field",
    )?;
    if h.get("version").and_then(Value::as_u64) != Some(2) {
        return Err(ImportError::UnsupportedSchema);
    }
    let revision = match h.get("revision") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let u = uuid::Uuid::parse_str(s)
                .map_err(|_| ImportError::InvalidField("history.revision"))?;
            if u.get_version_num() != 4
                || u.get_variant() != uuid::Variant::RFC4122
                || s.len() != 36
            {
                return Err(ImportError::InvalidField("history.revision"));
            }
            Some(u.to_string())
        }
        _ => return Err(ImportError::InvalidField("history.revision")),
    };
    let namespace = hash(bytes.history);
    let mut records = Vec::new();
    let mut originals = std::collections::BTreeSet::new();
    for category in ["completed", "failed", "active", "extraction"] {
        let rows = h
            .get(category)
            .and_then(Value::as_array)
            .ok_or(ImportError::InvalidField("history.category"))?;
        if rows.len().saturating_add(records.len()) > l.records {
            return Err(ImportError::LimitExceeded);
        }
        for (i, row) in rows.iter().enumerate() {
            let m = object(row, "history[]")?;
            validate_row(m, false)?;
            text(
                m.get("name")
                    .ok_or(ImportError::InvalidField("history[].name"))?,
                "history[].name",
            )?;
            let nested = m.get("fileObj").and_then(Value::as_object);
            let inner = nested
                .and_then(|f| f.get("networkMode"))
                .and_then(Value::as_str);
            let outer = m.get("networkMode").and_then(Value::as_str);
            if outer.is_some() && inner.is_some() && outer != inner {
                return Err(ImportError::ModeConflict);
            }
            let mode = match outer.or(inner) {
                Some("direct") => "direct_no_accelerated_charge",
                Some("accelerated") => "accelerated_not_executable",
                _ => "unknown_not_executable",
            };
            let verification = match m.get("verification").and_then(Value::as_str) {
                Some("verified") => "legacy_verified_current_unchecked",
                Some("mismatch") => "legacy_mismatch_current_unchecked",
                _ => "legacy_unchecked_current_unchecked",
            };
            let engine = match m
                .get("engine")
                .or_else(|| m.get("downloadEngine"))
                .and_then(Value::as_str)
            {
                Some("aria2") => "legacy_aria2",
                Some("axel") => "legacy_axel",
                Some("native") => "legacy_native",
                _ => "legacy_unknown",
            };
            let status = if category == "completed" {
                "legacy_declared_completed_current_unchecked"
            } else if category == "failed" {
                "legacy_failed_error_omitted"
            } else {
                "legacy_stopped"
            };
            let labels = local_labels(m, policy);
            let file_labels = nested.map(|m| local_labels(m, policy)).unwrap_or_default();
            record_categories(&labels, "history[]", &mut originals);
            record_categories(&file_labels, "history[].fileObj", &mut originals);
            records.push(DisplayRecord {
                row_id: format!("{namespace}:{category}:{i}"),
                legacy_category: category.into(),
                legacy_status: status.into(),
                name: labels
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("legacy_item_{}", i + 1)),
                source_name: labels
                    .source_name
                    .clone()
                    .or_else(|| file_labels.source_name.clone())
                    .unwrap_or_else(|| "omitted_for_privacy".into()),
                size: m.get("size").and_then(Value::as_u64),
                verification_label: verification.into(),
                engine_label: engine.into(),
                network_mode_label: mode.into(),
                source_display: "requires_reauthorization_url_omitted".into(),
                destination_display: labels
                    .save_path
                    .clone()
                    .or_else(|| labels.target_dir.clone())
                    .or_else(|| labels.save_dir.clone())
                    .unwrap_or_else(|| "omitted_requires_confirmation".into()),
                local_labels: labels,
                file_obj_labels: file_labels,
                stopped: true,
                requires_human_confirmation: true,
                resume_capability: "unsupported".into(),
            });
        }
    }
    let default_directory_display = label(s.get("defaultDir"), policy);
    if default_directory_display.is_some() {
        originals.insert("settings.defaultDir".into());
    }
    Ok((
        ValidatedLegacy {
            projection: SafeProjection {
                projection_schema: 2,
                display_policy: policy,
                original_text_categories: originals.into_iter().collect(),
                source_revision: revision,
                settings: SafeSettings {
                    deep_integrity_check: s.get("deepIntegrityCheck").and_then(Value::as_bool),
                    max_concurrent: s.get("maxConcurrent").and_then(Value::as_u64),
                    default_directory_omitted: s.contains_key("defaultDir")
                        && default_directory_display.is_none(),
                    default_directory_display,
                    preferences_display_only: true,
                },
                records,
                omitted_categories: vec![
                    "accounts_secrets".into(),
                    match policy {
                        DisplayPolicy::MinimalRedacted => "raw_strings_names_paths_urls_errors",
                        DisplayPolicy::LocalHistoryLabels => {
                            "urls_errors_timestamps_non_allowlisted_or_rejected_labels"
                        }
                    }
                    .into(),
                    "unsupported_settings".into(),
                    "browser_local_storage".into(),
                    "engine_checkpoints".into(),
                    "backup_recovery".into(),
                ],
                auto_start: false,
                resume_supported: false,
            },
        },
        envelope,
    ))
}
pub fn project_display(v: &ValidatedLegacy) -> SafeProjection {
    v.projection.clone()
}

// Conservative URL/query-shaped label rejection, NOT a general secret detector.
fn label(v: Option<&Value>, policy: DisplayPolicy) -> Option<String> {
    if policy != DisplayPolicy::LocalHistoryLabels {
        return None;
    }
    let s = v?.as_str()?;
    let lower = s.to_ascii_lowercase();
    if s.len() > 4096
        || s.chars().any(char::is_control)
        || s.contains("://")
        || s.contains('?')
        || s.contains('#')
        || s.contains('=')
        || lower.contains("www.")
        || lower.contains("mailto:")
        || lower.contains("data:")
        || lower.contains("javascript:")
        || lower.contains("file:")
        || s.starts_with("//")
    {
        return None;
    }
    // Reject other URI schemes while allowing Windows drive letters (inert text).
    if s.split_whitespace().any(|word| {
        word.split_once(':').is_some_and(|(scheme, _)| {
            scheme.len() > 1
                && scheme.as_bytes()[0].is_ascii_alphabetic()
                && scheme
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"+-.".contains(&b))
        })
    }) {
        return None;
    }
    Some(s.to_owned())
}
fn local_labels(m: &Map<String, Value>, policy: DisplayPolicy) -> LocalLabels {
    LocalLabels {
        name: label(m.get("name"), policy),
        source_name: label(m.get("sourceName"), policy),
        save_path: label(m.get("savePath"), policy),
        target_dir: label(m.get("targetDir"), policy),
        save_dir: label(m.get("saveDir"), policy),
    }
}
fn record_categories(
    labels: &LocalLabels,
    prefix: &str,
    out: &mut std::collections::BTreeSet<String>,
) {
    for (key, value) in [
        ("name", &labels.name),
        ("sourceName", &labels.source_name),
        ("savePath", &labels.save_path),
        ("targetDir", &labels.target_dir),
        ("saveDir", &labels.save_dir),
    ] {
        if value.is_some() {
            out.insert(format!("{prefix}.{key}"));
        }
    }
}
/// Reconstruct exact categories from projection fields; no unknown raw fields are allowed.
pub(crate) fn original_categories(p: &SafeProjection) -> Vec<String> {
    let mut out = std::collections::BTreeSet::new();
    if p.settings.default_directory_display.is_some() {
        out.insert("settings.defaultDir".into());
    }
    for r in &p.records {
        record_categories(&r.local_labels, "history[]", &mut out);
        record_categories(&r.file_obj_labels, "history[].fileObj", &mut out);
    }
    out.into_iter().collect()
}
