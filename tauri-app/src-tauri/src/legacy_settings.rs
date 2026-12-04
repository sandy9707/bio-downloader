//! Explicit settings-file picker. No profile discovery, history, token or engine execution.
use legacy_import::settings_preferences::{parse_settings_preferences, SettingsPreferences};
use std::{io::Read, path::Path};
use tauri_plugin_dialog::{DialogExt, FilePath};
const ERROR: &str =
    "无法读取旧版设置：请选择受支持的 settings.json；文件、格式或下载目录无效，原设置未改动";

fn read_selection(path: Option<&Path>) -> Result<Option<SettingsPreferences>, String> {
    let Some(path) = path else { return Ok(None) };
    let read = || -> Result<SettingsPreferences, ()> {
        if !path.is_absolute() || path.file_name().and_then(|s| s.to_str()) != Some("settings.json")
        {
            return Err(());
        }
        let meta = std::fs::symlink_metadata(path).map_err(|_| ())?;
        let limit = legacy_import::Limits::default().settings_bytes;
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > limit as u64 {
            return Err(());
        }
        let file = std::fs::File::open(path).map_err(|_| ())?;
        if !file.metadata().map_err(|_| ())?.is_file() {
            return Err(());
        }
        let mut bytes = Vec::new();
        file.take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| ())?;
        let preview = parse_settings_preferences(&bytes).map_err(|_| ())?;
        if let Some(directory) = &preview.default_directory {
            let p = Path::new(directory);
            if !p.is_absolute() || !std::fs::metadata(p).is_ok_and(|m| m.is_dir()) {
                return Err(());
            }
        }
        Ok(preview)
    };
    read().map(Some).map_err(|_| ERROR.to_string())
}

#[tauri::command]
pub async fn choose_legacy_settings(
    window: tauri::WebviewWindow,
) -> Result<Option<SettingsPreferences>, String> {
    if window.label() != "main" {
        return Err(ERROR.into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let selection = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择旧版 settings.json（只读）")
            .add_filter("旧版设置", &["json"])
            .blocking_pick_file();
        match selection {
            None => read_selection(None),
            Some(FilePath::Path(path)) => read_selection(Some(&path)),
            Some(FilePath::Url(_)) => Err(ERROR.into()),
        }
    })
    .await
    .map_err(|_| ERROR.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preferences::{Preferences, PreferencesService, Theme, UpdateRequest};
    use sha2::{Digest, Sha256};
    #[test]
    fn legacy_settings_read_apply_reopen_source_unchanged() {
        let root =
            std::env::temp_dir().join(format!("biodl-settings-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let source = root.join("settings.json");
        let content = serde_json::to_vec(&serde_json::json!({"defaultDir":root.to_str().unwrap(), "deepIntegrityCheck":true, "token":"synthetic-unused"})).unwrap();
        std::fs::write(&source, &content).unwrap();
        let digest = Sha256::digest(&content);
        let service = PreferencesService::new(&root);
        let baseline = service.get().unwrap();
        assert_eq!(read_selection(None).unwrap(), None);
        let p = read_selection(Some(&source)).unwrap().unwrap();
        assert_eq!(service.get().unwrap(), baseline); // preview is read-only
        let saved = service
            .update(UpdateRequest {
                expected_revision: baseline.revision,
                preferences: Preferences {
                    theme: Theme::System,
                    max_concurrent_files: baseline.preferences.max_concurrent_files,
                    default_download_directory: p.default_directory,
                    verify_md5_default: p
                        .verify_md5
                        .unwrap_or(baseline.preferences.verify_md5_default),
                    show_advanced_download_options: baseline
                        .preferences
                        .show_advanced_download_options,
                    ..Preferences::default()
                },
            })
            .unwrap();
        assert_eq!(PreferencesService::new(&root).get().unwrap(), saved);
        assert!(saved.preferences.verify_md5_default);
        assert_eq!(Sha256::digest(std::fs::read(&source).unwrap()), digest);
        for content in [
            r#"{"defaultDir":"relative","deepIntegrityCheck":false}"#,
            r#"{"deepIntegrityCheck":"false"}"#,
            r#"{"unknown":true}"#,
        ] {
            std::fs::write(&source, content).unwrap();
            assert_eq!(read_selection(Some(&source)).unwrap_err(), ERROR);
            assert_eq!(service.get().unwrap(), saved);
            assert_eq!(std::fs::read_to_string(&source).unwrap(), content);
        }
        // Only this test-created UUID directory is removed.
        assert!(
            root.is_absolute()
                && root
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("biodl-settings-test-")
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
