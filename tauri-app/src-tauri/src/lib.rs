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
pub mod external_engine;
pub mod account_portal;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
pub mod cloud_download;
#[cfg(feature = "desktop")]
mod linux_web;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
pub mod commands;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
pub mod diagnostics_log;
#[cfg(feature = "desktop")]
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod directory;
pub mod host;
pub mod legacy_aria2;
#[cfg(feature = "desktop")]
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
mod legacy_settings;
pub mod managed_mihomo;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
pub mod migration;
mod persistence;
#[cfg_attr(feature = "native-ui-validation", allow(dead_code))]
pub mod preferences;
#[cfg(all(unix, feature = "experimental-publication-unix"))]
mod publication_adapter;
mod file_protocol;
pub mod fastq_repair;
#[cfg(not(feature = "native-ui-validation"))]
pub mod guided_page;
#[cfg(all(feature = "desktop", target_os = "macos", not(feature = "native-ui-validation")))]
mod macos_smoke;
pub mod speedtest;
pub mod storage;
mod rate_sampler;
mod retries;
#[cfg(feature = "desktop")]
mod tauri_adapter;
#[cfg(feature = "headless-web")]
pub mod headless_dispatch;
#[cfg(feature = "headless-web")]
pub mod headless_server;
pub mod transfers;

#[cfg(feature = "desktop")]
use std::sync::Arc;
#[cfg(all(feature = "desktop", not(feature = "native-ui-validation")))]
use tauri::{Emitter, Manager};

#[cfg(all(
    feature = "desktop",
    feature = "native-ui-validation",
    debug_assertions,
    target_os = "macos"
))]
pub fn run() {
    native_ui_validation::run().expect("native UI validation failed closed");
}

#[cfg(all(feature = "desktop", windows, not(feature = "native-ui-validation")))]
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

#[cfg(all(feature = "desktop", not(feature = "native-ui-validation")))]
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
            tauri_adapter::runtime_info,
            tauri_adapter::transfer_summary,
            tauri_adapter::external_choose_tool,
            tauri_adapter::external_tool_paths,
            tauri_adapter::external_inspect_tools,
            tauri_adapter::external_open_download,
            tauri_adapter::external_plugin_download_spec,
            tauri_adapter::external_install_downloaded_plugin,
            tauri_adapter::launch_extraction_browser,
            tauri_adapter::external_engine_assignments,
            tauri_adapter::external_set_engine_assignment,
            tauri_adapter::external_direct,
            tauri_adapter::external_stop,
            tauri_adapter::choose_download_directory,
            tauri_adapter::inspect_storage_location,
            tauri_adapter::get_preferences,
            legacy_settings::choose_legacy_settings,
            tauri_adapter::legacy_aria2_status,
            tauri_adapter::choose_legacy_aria2,
            tauri_adapter::start_legacy_aria2,
            tauri_adapter::cancel_legacy_aria2,
            tauri_adapter::choose_legacy_import_preview,
            tauri_adapter::choose_legacy_compatibility_preview,
            tauri_adapter::get_legacy_preview_page,
            tauri_adapter::commit_legacy_import,
            tauri_adapter::cancel_legacy_import,
            tauri_adapter::get_imported_history,
            tauri_adapter::choose_legacy_compatibility_commit_preview,
            tauri_adapter::confirm_legacy_compatibility_import,
            tauri_adapter::commit_legacy_compatibility_import,
            tauri_adapter::get_compatibility_imported_history,
            tauri_adapter::get_legacy_compatibility_commit_status,
            tauri_adapter::update_preferences,
            tauri_adapter::reset_local_settings,
            tauri_adapter::submit_official_download,
            tauri_adapter::get_logs_list,
            tauri_adapter::read_log_content,
            tauri_adapter::delete_log,
            tauri_adapter::upload_log_content,
            tauri_adapter::open_external_url,
            tauri_adapter::resolve_accession,
            tauri_adapter::resolve_project_index,
            tauri_adapter::check_run_source,
            tauri_adapter::fetch_hra_md5,
            tauri_adapter::probe_source,
            tauri_adapter::account_action,
            tauri_adapter::account_logout,
            tauri_adapter::acceleration_status,
            tauri_adapter::enable_acceleration,
            tauri_adapter::optimize_acceleration,
            tauri_adapter::disable_acceleration,
            tauri_adapter::read_guided_public_page,
            tauri_adapter::measure_direct_speed,
            tauri_adapter::open_account_portal,
            tauri_adapter::open_order_cashier,
            tauri_adapter::check_pro_release,
            tauri_adapter::prepare_pro_release,
            tauri_adapter::install_pro_release,
            tauri_adapter::open_pro_downloads,
            tauri_adapter::open_cloud_workspace,
            tauri_adapter::cloud_download_action,
            tauri_adapter::open_cloud_external_url,
            linux_web::linux_web_scan,
            linux_web::linux_web_connect,
            linux_web::linux_web_disconnect,
            linux_web::linux_web_status,
            linux_web::linux_web_open,
            tauri_adapter::inspect_engine_resources,
            tauri_adapter::start_fastq_repair,
            tauri_adapter::fastq_repair_status,
            tauri_adapter::submit_transfers,
            tauri_adapter::list_transfers,
            tauri_adapter::list_transfer_snapshot,
            tauri_adapter::verify_transfer_md5,
            tauri_adapter::begin_history_md5,
            tauri_adapter::stop_history_md5,
            tauri_adapter::redownload_mismatch,
            tauri_adapter::forget_transfer_history,
            tauri_adapter::forget_transfer_history_and_files,
            tauri_adapter::open_transfer_directory,
            tauri_adapter::open_directory_path,
            tauri_adapter::pause_transfer,
            tauri_adapter::resume_transfer,
            tauri_adapter::cancel_transfer,
            tauri_adapter::retry_transfer,
            tauri_adapter::retry_transfer_persistence,
            tauri_adapter::authorize_transfer,
            tauri_adapter::reauthorize_transfer_source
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
        let info = super::host::build_runtime_info("desktop", true);
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.runtime, "tauri-rust");
        assert!(!info.release_ready);
    }
}
