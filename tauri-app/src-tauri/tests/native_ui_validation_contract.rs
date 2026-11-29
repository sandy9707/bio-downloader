//! Source regression guard only; does not start an App or prove native WK behavior.
const LIB: &str = include_str!("../src/lib.rs");
const VALIDATION: &str = include_str!("../src/native_ui_validation.rs");
const CARGO: &str = include_str!("../Cargo.toml");
const CONFIG: &str = include_str!("../tauri.conf.json");

#[test]
fn feature_is_opt_in_and_invalid_platforms_fail_closed() {
    assert!(CARGO.contains("default = []\nnative-ui-validation = []"));
    assert!(LIB.contains("not(all(debug_assertions, target_os = \"macos\"))"));
    assert!(LIB.contains("compile_error!(\"native-ui-validation requires macOS debug; release and non-macOS are forbidden\")"));
    assert!(LIB.contains("#[cfg(not(feature = \"native-ui-validation\"))]\npub fn run()"));
    let compact: String = LIB.chars().filter(|c| !c.is_whitespace()).collect();
    assert!(compact.contains("#[cfg(all(feature=\"native-ui-validation\",debug_assertions,target_os=\"macos\"))]modnative_ui_validation;"));
}

#[test]
fn config_bytes_remain_original() {
    use sha2::{Digest, Sha256};
    assert_eq!(
        format!("{:x}", Sha256::digest(CONFIG.as_bytes())),
        "070087996914ab29806f7c4b1d58a913b1026ef35219a5b9b9ae564eadb533cb"
    );
}

#[test]
fn validation_ipc_is_exact_and_normal_handler_unchanged() {
    let handler = VALIDATION
        .split(".invoke_handler(tauri::generate_handler![")
        .nth(1)
        .unwrap()
        .split("])")
        .next()
        .unwrap();
    let commands: Vec<_> = handler
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    assert_eq!(
        commands,
        [
            "crate::runtime_info",
            "crate::commands::get_preferences",
            "crate::commands::list_transfer_snapshot",
            "crate::transfer_summary"
        ]
    );
    let normal = LIB
        .split(".invoke_handler(tauri::generate_handler![")
        .nth(1)
        .unwrap()
        .split("])")
        .next()
        .unwrap();
    let commands: Vec<_> = normal
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    assert_eq!(
        commands,
        [
            "runtime_info",
            "transfer_summary",
            "commands::choose_download_directory",
            "commands::get_preferences",
            "commands::choose_legacy_import_preview",
            "commands::choose_legacy_compatibility_preview",
            "commands::get_legacy_preview_page",
            "commands::commit_legacy_import",
            "commands::cancel_legacy_import",
            "commands::get_imported_history",
            "commands::choose_legacy_compatibility_commit_preview",
            "commands::confirm_legacy_compatibility_import",
            "commands::commit_legacy_compatibility_import",
            "commands::get_compatibility_imported_history",
            "commands::get_legacy_compatibility_commit_status",
            "commands::update_preferences",
            "commands::resolve_accession",
            "commands::probe_source",
            "commands::account_action",
            "commands::account_logout",
            "commands::submit_transfers",
            "commands::list_transfers",
            "commands::list_transfer_snapshot",
            "commands::pause_transfer",
            "commands::resume_transfer",
            "commands::cancel_transfer",
            "commands::retry_transfer",
            "commands::retry_transfer_persistence",
            "commands::authorize_transfer"
        ]
    );
}

#[test]
fn construction_order_and_no_alternate_webview_or_business_surface() {
    // Lexical only: never probe a real executable/profile or create a directory.
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let expected = manifest
        .ancestors()
        .nth(3)
        .unwrap()
        .join("pro-tauri-3.0.0-20261121/target-tauri-native-validation/debug");
    assert_eq!(expected, std::path::Path::new("/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/pro-tauri-3.0.0-20261121/target-tauri-native-validation/debug"));
    assert!(VALIDATION.contains(".ancestors()\n        .nth(3)\n        .ok_or_else(rejected)?"));
    let entry = VALIDATION
        .split("pub(super) fn run()")
        .nth(1)
        .unwrap()
        .split("#[cfg(test)]")
        .next()
        .unwrap();
    let at = |needle| entry.find(needle).unwrap();
    assert!(at("prepare_window(context.config_mut())?") < at("tauri::Builder::default()"));
    assert!(at("create_profile(") < at("TransferService::open"));
    assert!(at("TransferService::open") < at("PreferencesService::new"));
    assert!(at("PreferencesService::new") < at("WebviewWindowBuilder::from_config"));
    assert_eq!(entry.matches("WebviewWindowBuilder::").count(), 1);
    assert!(entry.contains(".incognito(true)"));
    assert!(entry.contains(".run(context)?"));
    for forbidden in [
        "AccountClient",
        "MigrationService",
        ".plugin(",
        "with_webview_configuration",
        "eval(",
        "devtools",
        "TcpListener",
        "app_data_dir",
        "create_dir_all",
    ] {
        assert!(!entry.contains(forbidden), "forbidden entry: {forbidden}");
    }
    assert!(VALIDATION.contains("config.app.windows.len() != 1"));
    assert!(VALIDATION.contains("WebviewUrl::App(path) if path.as_os_str() == \"index.html\""));
    assert!(VALIDATION.contains("window.create = false"));
    assert!(VALIDATION.contains("metadata.mode() & 0o7777 != 0o700 || metadata.uid() != uid"));
}

#[test]
fn stage2_feature_passthrough_and_runtime_capability() {
    assert!(CARGO.contains("experimental-compatibility-migration = [\"legacy-import/compatibility-commit-experiment\"]"));
    assert!(LIB.contains("migration_capabilities: migration::migration_capabilities()"));
    assert!(CARGO.contains("legacy-import = { path = \"../crates/legacy-import\" }"));
}
