#[cfg(all(
    feature = "native-ui-validation",
    not(all(debug_assertions, target_os = "macos"))
))]
compile_error!("native-ui-validation requires macOS debug; release and non-macOS are forbidden");

#[cfg(all(
    feature = "native-ui-validation",
    debug_assertions,
    target_os = "macos"
))]
mod native_ui_validation;

// Validation deliberately leaves write/network IPC unregistered; keep business
// modules compiled unchanged, including for the explicit invalid-build gate.
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod external_engine;
mod account_portal;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod cloud_download;
mod linux_web;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod commands;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod diagnostics_log;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod directory;
mod legacy_aria2;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod legacy_settings;
mod managed_mihomo;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod migration;
mod persistence;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod preferences;
#[cfg(all(unix, feature = "experimental-publication-unix"))]
mod publication_adapter;
mod file_protocol;
mod fastq_repair;
#[cfg(not(feature = "native-ui-validation"))]
mod guided_page;
#[cfg(all(target_os = "macos", not(feature = "native-ui-validation")))]
mod macos_smoke;
mod speedtest;
mod rate_sampler;
mod retries;
pub mod transfers;

use std::sync::Arc;
#[cfg(not(feature = "native-ui-validation"))]
use tauri::{Emitter, Manager};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    version: &'static str,
    runtime: &'static str,
    os: &'static str,
    arch: &'static str,
    release_ready: bool,
    has_account_session: bool,
    default_download_directory: Option<String>,
    migration_capabilities: migration::MigrationCapabilities,
}

fn os_default_download_directory() -> Option<String> {
    #[cfg(target_os = "windows")]
    let candidate = std::env::var_os("USERPROFILE").map(|h| std::path::PathBuf::from(h).join("Desktop"));
    #[cfg(not(target_os = "windows"))]
    let candidate = std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join("Downloads"));
    candidate
        .filter(|p| p.is_dir())
        .and_then(|p| p.to_str().map(str::to_owned))
}

#[tauri::command]
fn runtime_info() -> RuntimeInfo {
    RuntimeInfo {
        version: env!("CARGO_PKG_VERSION"),
        runtime: "tauri-rust",
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        release_ready: false,
        has_account_session: commands::HAS_ACCOUNT_SESSION
            .load(std::sync::atomic::Ordering::SeqCst),
        default_download_directory: os_default_download_directory(),
        migration_capabilities: migration::migration_capabilities(),
    }
}

#[tauri::command]
fn transfer_summary(
    service: tauri::State<'_, Arc<transfers::TransferService>>,
) -> serde_json::Value {
    service.summary()
}

#[cfg(all(
    feature = "native-ui-validation",
    debug_assertions,
    target_os = "macos"
))]
pub fn run() {
    native_ui_validation::run().expect("native UI validation failed closed");
}

#[cfg(all(windows, not(feature = "native-ui-validation")))]
mod windows_single_instance {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    type Hwnd = *mut core::ffi::c_void;
    type Bool = i32;
    type Lparam = isize;

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(lp_enum_func: unsafe extern "system" fn(Hwnd, Lparam) -> Bool, l_param: Lparam) -> Bool;
        fn IsWindowVisible(hwnd: Hwnd) -> Bool;
        fn IsIconic(hwnd: Hwnd) -> Bool;
        fn GetWindowTextW(hwnd: Hwnd, lp_string: *mut u16, n_max_count: i32) -> i32;
        fn ShowWindow(hwnd: Hwnd, n_cmd_show: i32) -> Bool;
        fn SetForegroundWindow(hwnd: Hwnd) -> Bool;
        fn MessageBoxW(hwnd: Hwnd, lp_text: *const u16, lp_caption: *const u16, u_type: u32) -> i32;
    }

    unsafe extern "system" fn enum_proc(hwnd: Hwnd, l_param: Lparam) -> Bool {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len > 0 {
            let title = String::from_utf16_lossy(&buf[..len as usize]);
            if title.starts_with("BioDownloader Pro") {
                if IsIconic(hwnd) != 0 {
                    let _ = ShowWindow(hwnd, 9); // SW_RESTORE
                } else {
                    let _ = ShowWindow(hwnd, 5); // SW_SHOW
                }
                let _ = SetForegroundWindow(hwnd);
                let found = l_param as *mut bool;
                if !found.is_null() {
                    *found = true;
                }
                return 0;
            }
        }
        1
    }

    pub fn focus_existing_window() -> bool {
        let mut found = false;
        unsafe {
            let _ = EnumWindows(enum_proc, (&mut found as *mut bool) as Lparam);
        }
        found
    }

    pub fn show_startup_error(message: &str) {
        let caption: Vec<u16> = OsStr::new("BioDownloader Pro 启动提示")
            .encode_wide()
            .chain(core::iter::once(0))
            .collect();
        let text: Vec<u16> = OsStr::new(message)
            .encode_wide()
            .chain(core::iter::once(0))
            .collect();
        unsafe {
            let _ = MessageBoxW(
                core::ptr::null_mut(),
                text.as_ptr(),
                caption.as_ptr(),
                0x0000_0030, // MB_ICONWARNING | MB_OK
            );
        }
    }
}

#[cfg(not(feature = "native-ui-validation"))]
pub fn run() {
    let built = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let sink = Arc::new(move |snapshot: transfers::TaskSnapshotDto| {
                let _ = handle.emit("transfer-snapshot", snapshot);
            });
            let directory = match std::env::var_os("BIODL_DATA_DIR") {
                Some(path) => std::path::PathBuf::from(path),
                None => app.path().app_data_dir()?.join("pro3-isolated-v2"),
            };
            let transfers = match transfers::TransferService::open(&directory, sink) {
                Ok(t) => t,
                Err(err) => {
                    #[cfg(windows)]
                    if err.contains("OwnerBusy") {
                        if windows_single_instance::focus_existing_window() {
                            std::process::exit(0);
                        }
                        windows_single_instance::show_startup_error(
                            "BioDownloader Pro 已在后台运行，请检查任务栏或关闭已有进程后再启动。",
                        );
                        std::process::exit(0);
                    }
                    return Err(std::io::Error::other(err).into());
                }
            };
            let route_owner = transfers.route_owner();
            // Verification only: no account HTTP, process start, or route grant.
            let resources = app.path().resource_dir().ok();
            route_owner.initialize_resource(resources.as_deref());
            app.manage(route_owner);
            let preferences = Arc::new(preferences::PreferencesService::new(&directory));
            if let Ok(saved) = preferences.get() {
                let maximum = saved.preferences.max_concurrent_files;
                if maximum != 5 { transfers.set_max_running(maximum).map_err(std::io::Error::other)?; }
                diagnostics_log::init(&directory, saved.preferences.logging_enabled);
                if saved.preferences.staging_enabled {
                    transfers.set_staging_dir(
                        saved
                            .preferences
                            .staging_dir
                            .as_deref()
                            .map(std::path::PathBuf::from),
                    );
                }
            } else {
                diagnostics_log::init(&directory, false);
            }
            app.manage(transfers);
            app.manage(Arc::new(fastq_repair::Owner::default()));
            app.manage(
                legacy_aria2::Owner::open(&directory, resources.as_deref())
                    .map_err(std::io::Error::other)?,
            );
            // Transfer service owns the profile lock before preferences become available.
            app.manage(preferences);
            let migration = Arc::new(migration::MigrationService::new(&directory));
            migration::MigrationService::start_expiry(&migration);
            app.manage(migration);
            let mut account_client = account_client::AccountClient::new()?;
            if let Some(saved_token) = commands::SessionPersistence::load_token(&directory) {
                account_client.restore_session_token(saved_token);
            }
            commands::HAS_ACCOUNT_SESSION.store(
                account_client.is_authenticated(),
                std::sync::atomic::Ordering::SeqCst,
            );
            app.manage(Arc::new(commands::SessionPersistence {
                path: directory.join("account-session.json"),
            }));
            app.manage(commands::AccountState::new(account_client));
            #[cfg(target_os = "macos")]
            macos_smoke::maybe_spawn(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            runtime_info,
            transfer_summary,
            external_engine::external_choose_tool,
            external_engine::external_tool_paths,
            external_engine::external_inspect_tools,
            external_engine::external_open_download,
            external_engine::external_plugin_download_spec,
            external_engine::external_install_downloaded_plugin,
            external_engine::launch_extraction_browser,
            external_engine::external_engine_assignments,
            external_engine::external_set_engine_assignment,
            external_engine::external_direct,
            external_engine::external_stop,
            commands::choose_download_directory,
            commands::get_preferences,
            legacy_settings::choose_legacy_settings,
            legacy_aria2::legacy_aria2_status,
            legacy_aria2::choose_legacy_aria2,
            legacy_aria2::start_legacy_aria2,
            legacy_aria2::cancel_legacy_aria2,
            commands::choose_legacy_import_preview,
            commands::choose_legacy_compatibility_preview,
            commands::get_legacy_preview_page,
            commands::commit_legacy_import,
            commands::cancel_legacy_import,
            commands::get_imported_history,
            commands::choose_legacy_compatibility_commit_preview,
            commands::confirm_legacy_compatibility_import,
            commands::commit_legacy_compatibility_import,
            commands::get_compatibility_imported_history,
            commands::get_legacy_compatibility_commit_status,
            commands::update_preferences,
            commands::reset_local_settings,
            commands::submit_official_download,
            diagnostics_log::get_logs_list,
            diagnostics_log::read_log_content,
            diagnostics_log::delete_log,
            diagnostics_log::upload_log_content,
            commands::open_external_url,
            commands::resolve_accession,
            commands::resolve_project_index,
            commands::check_run_source,
            commands::fetch_hra_md5,
            commands::probe_source,
            commands::account_action,
            commands::account_logout,
            commands::acceleration_status,
            commands::enable_acceleration,
            commands::optimize_acceleration,
            commands::disable_acceleration,
            guided_page::read_guided_public_page,
            speedtest::measure_direct_speed,
            account_portal::open_account_portal,
            account_portal::open_order_cashier,
            account_portal::check_pro_release,
            account_portal::prepare_pro_release,
            account_portal::install_pro_release,
            account_portal::open_pro_downloads,
            account_portal::open_cloud_workspace,
            cloud_download::cloud_download_action,
            cloud_download::open_cloud_external_url,
            linux_web::linux_web_scan,
            linux_web::linux_web_connect,
            linux_web::linux_web_disconnect,
            linux_web::linux_web_status,
            linux_web::linux_web_open,
            managed_mihomo::inspect_engine_resources,
            fastq_repair::start_fastq_repair,
            fastq_repair::fastq_repair_status,
            commands::submit_transfers,
            commands::list_transfers,
            commands::list_transfer_snapshot,
            commands::verify_transfer_md5,
            commands::begin_history_md5,
            commands::stop_history_md5,
            commands::redownload_mismatch,
            commands::forget_transfer_history,
            commands::forget_transfer_history_and_files,
            commands::open_transfer_directory,
            commands::open_directory_path,
            commands::pause_transfer,
            commands::resume_transfer,
            commands::cancel_transfer,
            commands::retry_transfer,
            commands::retry_transfer_persistence,
            commands::authorize_transfer,
            commands::reauthorize_transfer_source
        ])
        .build(tauri::generate_context!());
    let app = match built {
        Ok(app) => app,
        Err(error) => {
            #[cfg(windows)]
            windows_single_instance::show_startup_error(&format!(
                "BioDownloader Pro 启动失败：{error}"
            ));
            panic!("failed to build BioDownloader Pro native application: {error}");
        }
    };
    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        // ExitRequested can be cancelled: do not disturb active tasks then.
        if matches!(event, tauri::RunEvent::Exit) {
            external_engine::shutdown();
            linux_web::shutdown();
            if let Some(owner) = app.try_state::<Arc<legacy_aria2::Owner>>() {
                owner.shutdown();
            }
            if let Some(owner) = app.try_state::<Arc<managed_mihomo::RouteOwner>>() {
                owner.shutdown();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn development_build_does_not_claim_release_acceptance() {
        let info = super::runtime_info();
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.runtime, "tauri-rust");
        assert!(!info.release_ready);
    }
}
