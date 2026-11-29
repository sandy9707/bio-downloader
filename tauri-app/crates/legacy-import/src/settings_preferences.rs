//! Settings-only projection. Never returns credentials, raw objects or executable paths.
use crate::{ImportError, Limits};
use serde::Serialize;

#[derive(Clone, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPreferences {
    pub default_directory: Option<String>,
    pub verify_md5: Option<bool>,
    pub engines: Vec<EngineChoice>,
}
#[derive(Clone, Serialize, PartialEq, Eq, Debug)]
pub struct EngineChoice {
    pub protocol: String,
    pub engine: String,
}

pub fn parse_settings_preferences(bytes: &[u8]) -> Result<SettingsPreferences, ImportError> {
    let limits = Limits::default();
    let value = crate::parse::strict(bytes, limits.settings_bytes, limits)?;
    let map = value.as_object().ok_or(ImportError::UnsupportedSchema)?;
    // The 2.3.3 saver has no top-level version. Only its engine envelope is versioned.
    // Known unrelated keys are discarded, never copied to the UI or new settings.
    const KNOWN: &[&str] = &[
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
        "usageChoice",
        "sshHostKeys",
        "sshPluginEnabled",
        "aria2Path",
        "axelPath",
        "curlPath",
        "clashOutboundInterface",
        "stagingEnabled",
        "stagingDir",
        "desktopRemoteEnabled",
        "downloadEngineSchema",
        "downloadEngines",
        "nativeDownloadEngines",
    ];
    if map.keys().any(|k| !KNOWN.contains(&k.as_str())) {
        return Err(ImportError::UnsupportedSchema);
    }
    let envelope = crate::settings_compatibility::validate_envelope(map)?;
    let default_directory = match map.get("defaultDir") {
        None | Some(serde_json::Value::Null) => None,
        Some(serde_json::Value::String(s)) if s.is_empty() => None,
        Some(serde_json::Value::String(s))
            if s.len() <= 4096 && !s.chars().any(char::is_control) =>
        {
            Some(s.clone())
        }
        _ => return Err(ImportError::InvalidField("settings.defaultDir")),
    };
    let verify_md5 = match map.get("deepIntegrityCheck") {
        None => None,
        Some(serde_json::Value::Bool(b)) => Some(*b),
        _ => return Err(ImportError::InvalidField("settings.deepIntegrityCheck")),
    };
    let engines = if envelope {
        ["http", "bio", "ftp", "sftp", "ftps"]
            .into_iter()
            .map(|p| EngineChoice {
                protocol: p.into(),
                engine: map["nativeDownloadEngines"][p].as_str().unwrap().into(),
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(SettingsPreferences {
        default_directory,
        verify_md5,
        engines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_settings_preferences_projection_and_rejections() {
        let p = parse_settings_preferences(br#"{"defaultDir":"/example","deepIntegrityCheck":true,"token":"synthetic-not-returned"}"#).unwrap();
        assert_eq!(p.default_directory.as_deref(), Some("/example"));
        assert_eq!(p.verify_md5, Some(true));
        assert!(!serde_json::to_string(&p).unwrap().contains("synthetic"));
        assert_eq!(parse_settings_preferences(b"{}").unwrap().verify_md5, None);
        let engines = br#"{"downloadEngineSchema":2,"downloadEngines":{"http":"aria2","bio":"inherit","ftp":"aria2","sftp":"aria2","ftps":"curl"},"nativeDownloadEngines":{"http":"native","bio":"native","ftp":"aria2","sftp":"aria2","ftps":"curl"}}"#;
        let p = parse_settings_preferences(engines).unwrap();
        assert_eq!(p.engines.len(), 5);
        assert_eq!(p.engines[0].engine, "native");
        assert_eq!(p.verify_md5, None);
        for b in [
            br#"{"version":3}"#.as_slice(),
            br#"{"__proto__":{}}"#,
            br#"{"deepIntegrityCheck":true,"deepIntegrityCheck":false}"#,
            br#"{"deepIntegrityCheck":"true"}"#,
            br#"{"downloadEngineSchema":99}"#,
        ] {
            assert!(parse_settings_preferences(b).is_err());
        }
        assert!(parse_settings_preferences(&vec![b' '; 2 * 1024 * 1024 + 1]).is_err());
        let deep = format!("{{\"token\":{}0{}}}", "[".repeat(33), "]".repeat(33));
        assert!(parse_settings_preferences(deep.as_bytes()).is_err());
    }
}
