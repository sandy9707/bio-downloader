//! Thin Tauri desktop IPC adapter (`#[cfg(feature = "desktop")]`).
//! All business logic lives in the pure-Rust service modules; this file only
//! binds Tauri state/handles and OS-dialog helpers to those shared functions.

use crate::commands::{AccountState, OfficialDownloadRequest, SessionPersistence, SourceAuthorizationRequest};
use crate::host::{build_runtime_info, EventSink, RuntimeInfo};
use crate::transfers::{SubmitRequest, TaskKeyDto, TaskSnapshotDto, TransferService, TransferSnapshotDto};
use std::sync::Arc;
use tauri::{Emitter, Manager, State};

type Service<'a> = State<'a, Arc<TransferService>>;
type Migration<'a> = State<'a, Arc<crate::migration::MigrationService>>;

pub struct TauriEventSink(pub tauri::AppHandle);

impl EventSink for TauriEventSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) {
        let _ = self.0.emit(event, payload);
    }
}

#[tauri::command]
pub fn runtime_info() -> RuntimeInfo {
    build_runtime_info("desktop", true)
}

#[tauri::command]
pub fn transfer_summary(service: Service<'_>) -> serde_json::Value {
    service.summary()
}

// --- External Engine & Plugins ---
#[tauri::command]
pub async fn external_choose_tool(window: tauri::Window, kind: String) -> Result<Option<String>, String> {
    crate::external_engine::external_choose_tool_desktop(window, kind).await
}

#[tauri::command]
pub fn external_tool_paths(app: tauri::AppHandle) -> Result<std::collections::BTreeMap<String, String>, String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    crate::external_engine::external_tool_paths_core(&data_dir)
}

#[tauri::command]
pub fn external_engine_assignments(app: tauri::AppHandle) -> Result<std::collections::BTreeMap<String, String>, String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    crate::external_engine::external_engine_assignments_core(&data_dir)
}

#[tauri::command]
pub fn external_set_engine_assignment(
    app: tauri::AppHandle,
    slot: String,
    engine: String,
) -> Result<(), String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    crate::external_engine::external_set_engine_assignment_core(&data_dir, slot, engine)
}

#[tauri::command]
pub async fn external_direct(
    app: tauri::AppHandle,
    transfers: Service<'_>,
    kind: String,
    request: SubmitRequest,
    proxy_url: Option<String>,
) -> Result<u64, String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    let resource_dir = app.path().resource_dir().ok();
    crate::external_engine::external_direct_core(
        &data_dir,
        resource_dir.as_deref(),
        transfers.inner(),
        kind,
        request,
        proxy_url,
    )
    .await
}

#[tauri::command]
pub async fn external_inspect_tools(app: tauri::AppHandle) -> Result<Vec<crate::external_engine::EngineToolStatus>, String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    let resource_dir = app.path().resource_dir().ok();
    crate::external_engine::external_inspect_tools_core(data_dir, resource_dir).await
}

#[tauri::command]
pub async fn external_plugin_download_spec(
    app: tauri::AppHandle,
    kind: String,
) -> Result<crate::external_engine::PluginDownloadSpec, String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    crate::external_engine::external_plugin_download_spec_core(&data_dir, kind).await
}

#[tauri::command]
pub async fn external_install_downloaded_plugin(
    app: tauri::AppHandle,
    kind: String,
    archive_path: String,
) -> Result<String, String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    crate::external_engine::external_install_downloaded_plugin_core(data_dir, kind, archive_path).await
}

#[tauri::command]
pub async fn launch_extraction_browser(
    app: tauri::AppHandle,
    transfers: Service<'_>,
    theme: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::external_engine::launch_extraction_browser_desktop(app, transfers.inner(), theme).await
}

#[tauri::command]
pub async fn external_open_download(kind: String) -> Result<String, String> {
    crate::external_engine::external_open_download_desktop(kind).await
}

#[tauri::command]
pub fn external_stop() {
    crate::external_engine::external_stop_core();
}

// --- Directory & Legacy Settings / Migration / Aria2 ---
#[tauri::command]
pub async fn choose_download_directory(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    crate::directory::choose(window).await
}

#[tauri::command]
pub async fn choose_legacy_import_preview(
    window: tauri::WebviewWindow,
    service: Migration<'_>,
    request: crate::migration::ChooseRequest,
) -> Result<Option<crate::migration::PreviewDto>, String> {
    let nonce = service.begin_selection()?;
    let path = crate::directory::choose_legacy_root(window).await?;
    let service = service.inner().clone();
    tokio::task::spawn_blocking(move || {
        service.finish_selection(nonce, path.map(std::path::PathBuf::from), request.policy)
    })
    .await
    .map_err(|_| "旧历史预览未完成".to_string())?
}

#[tauri::command]
pub async fn choose_legacy_compatibility_preview(
    window: tauri::WebviewWindow,
    service: Migration<'_>,
    request: crate::migration::CompatibilityChooseRequest,
) -> Result<Option<crate::migration::CompatibilityPreviewDto>, String> {
    let nonce = service.begin_selection()?;
    let path = crate::directory::choose_legacy_root(window).await?;
    let service = service.inner().clone();
    tokio::task::spawn_blocking(move || {
        service.finish_compatibility_selection(nonce, path.map(std::path::PathBuf::from), request)
    })
    .await
    .map_err(|_| "有限兼容预览未完成".to_string())?
}

#[tauri::command]
pub async fn get_legacy_preview_page(
    service: Migration<'_>,
    request: crate::migration::PageRequest,
) -> Result<crate::migration::Page, String> {
    crate::commands::get_legacy_preview_page(service.inner(), request).await
}

#[tauri::command]
pub async fn commit_legacy_import(
    service: Migration<'_>,
    request: crate::migration::CommitRequest,
) -> Result<crate::migration::Receipt, String> {
    crate::commands::commit_legacy_import(service.inner(), request).await
}

#[tauri::command]
pub async fn cancel_legacy_import(service: Migration<'_>, preview_id: String) -> Result<(), String> {
    crate::commands::cancel_legacy_import(service.inner(), preview_id).await
}

#[tauri::command]
pub async fn get_imported_history(
    service: Migration<'_>,
    request: crate::migration::HistoryRequest,
) -> Result<crate::migration::HistoryDto, String> {
    crate::commands::get_imported_history(service.inner(), request).await
}

#[tauri::command]
pub async fn choose_legacy_compatibility_commit_preview(
    window: tauri::WebviewWindow,
    service: Migration<'_>,
    request: crate::migration::CompatibilityCommitChooseRequest,
) -> Result<Option<crate::migration::CommitPreviewDto>, String> {
    let nonce = service.begin_compatibility_commit_selection()?;
    let path = crate::directory::choose_legacy_root(window).await?;
    let service = service.inner().clone();
    tokio::task::spawn_blocking(move || {
        service.finish_compatibility_commit_selection(
            nonce,
            path.map(std::path::PathBuf::from),
            request,
        )
    })
    .await
    .map_err(|_| "兼容预览未完成".to_string())?
}

#[tauri::command]
pub async fn confirm_legacy_compatibility_import(
    service: Migration<'_>,
    request: crate::migration::CompatibilityCommitRequest,
) -> Result<crate::migration::ConfirmationDto, String> {
    crate::commands::confirm_legacy_compatibility_import(service.inner(), request).await
}

#[tauri::command]
pub async fn commit_legacy_compatibility_import(
    service: Migration<'_>,
    request: crate::migration::CompatibilityCommitRequest,
) -> Result<crate::migration::CommitOutcomeDto, String> {
    crate::commands::commit_legacy_compatibility_import(service.inner(), request).await
}

#[tauri::command]
pub async fn get_compatibility_imported_history(
    service: Migration<'_>,
    request: crate::migration::CompatibilityHistoryRequest,
) -> Result<crate::migration::CompatibilityHistoryDto, String> {
    crate::commands::get_compatibility_imported_history(service.inner(), request).await
}

#[tauri::command]
pub async fn get_legacy_compatibility_commit_status(
    service: Migration<'_>,
    request: crate::migration::CommitStatusRequest,
) -> Result<crate::migration::CommitStatusDto, String> {
    crate::commands::get_legacy_compatibility_commit_status(service.inner(), request).await
}

#[tauri::command]
pub fn legacy_aria2_status(owner: State<'_, Arc<crate::legacy_aria2::Owner>>) -> crate::legacy_aria2::Status {
    crate::legacy_aria2::legacy_aria2_status_core(owner.inner())
}

#[tauri::command]
pub fn cancel_legacy_aria2(owner: State<'_, Arc<crate::legacy_aria2::Owner>>, id: String) -> Result<(), String> {
    crate::legacy_aria2::cancel_legacy_aria2_core(owner.inner(), id)
}

#[tauri::command]
pub async fn choose_legacy_aria2(
    window: tauri::WebviewWindow,
    owner: State<'_, Arc<crate::legacy_aria2::Owner>>,
) -> Result<Option<crate::legacy_aria2::Preview>, String> {
    crate::legacy_aria2::choose_legacy_aria2_desktop(window, owner.inner().clone()).await
}

#[tauri::command]
pub fn start_legacy_aria2(
    owner: State<'_, Arc<crate::legacy_aria2::Owner>>,
    request: crate::legacy_aria2::Start,
) -> Result<String, String> {
    crate::legacy_aria2::start_legacy_aria2_core(owner.inner(), request)
}

// --- Preferences & Logs ---
#[tauri::command]
pub async fn inspect_storage_location(
    path: String,
    compare_to: Option<String>,
) -> Result<crate::storage::StorageInspection, String> {
    crate::commands::inspect_storage_location(path, compare_to).await
}

#[tauri::command]
pub async fn get_preferences(
    service: State<'_, Arc<crate::preferences::PreferencesService>>,
) -> Result<crate::preferences::Snapshot, String> {
    crate::commands::get_preferences(service.inner()).await
}

#[tauri::command]
pub async fn update_preferences(
    transfers: Service<'_>,
    service: State<'_, Arc<crate::preferences::PreferencesService>>,
    request: crate::preferences::UpdateRequest,
) -> Result<crate::preferences::Snapshot, String> {
    crate::commands::update_preferences(transfers.inner(), service.inner(), request).await
}

#[tauri::command]
pub async fn reset_local_settings(
    app: tauri::AppHandle,
    account: State<'_, AccountState>,
    session: State<'_, Arc<SessionPersistence>>,
    transfers: Service<'_>,
    prefs: State<'_, Arc<crate::preferences::PreferencesService>>,
) -> Result<crate::preferences::Snapshot, String> {
    let data_dir = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    crate::commands::reset_local_settings(
        &data_dir,
        account.inner(),
        session.inner(),
        transfers.inner(),
        prefs.inner(),
    )
    .await
}

#[tauri::command]
pub async fn get_logs_list() -> Result<Vec<crate::diagnostics_log::LogEntryDto>, String> {
    crate::diagnostics_log::get_logs_list_core().await
}

#[tauri::command]
pub async fn read_log_content(filename: String) -> Result<String, String> {
    crate::diagnostics_log::read_log_content_core(filename).await
}

#[tauri::command]
pub async fn delete_log(filename: String) -> Result<bool, String> {
    crate::diagnostics_log::delete_log_core(filename).await
}

#[tauri::command]
pub async fn upload_log_content(
    session: State<'_, Arc<SessionPersistence>>,
    filename: String,
    content: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::diagnostics_log::upload_log_content_core(session.inner(), filename, content).await
}

// --- Account, Acceleration, Speedtest, Cloud & Portal ---
#[tauri::command]
pub async fn account_action(
    account: State<'_, AccountState>,
    session: State<'_, Arc<SessionPersistence>>,
    service: Service<'_>,
    action: account_client::ApiAction,
) -> Result<account_client::UiResponse, String> {
    crate::commands::account_action(account.inner(), session.inner(), service.inner(), action).await
}

#[tauri::command]
pub async fn account_logout(
    account: State<'_, AccountState>,
    session: State<'_, Arc<SessionPersistence>>,
    service: Service<'_>,
) -> Result<(), String> {
    crate::commands::account_logout(account.inner(), session.inner(), service.inner()).await
}

#[tauri::command]
pub async fn acceleration_status(service: Service<'_>) -> Result<serde_json::Value, String> {
    crate::commands::acceleration_status(service.inner()).await
}

#[tauri::command]
pub async fn enable_acceleration(
    account: State<'_, AccountState>,
    service: Service<'_>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let parent = app
        .path()
        .app_cache_dir()
        .map_err(|_| "加速缓存位置不可用".to_owned())?;
    let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink(app));
    crate::commands::enable_acceleration(account.inner(), service.inner(), &parent, sink).await
}

#[tauri::command]
pub async fn optimize_acceleration(
    service: Service<'_>,
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    let sink: Arc<dyn EventSink> = Arc::new(TauriEventSink(app));
    crate::commands::optimize_acceleration(service.inner(), sink).await
}

#[tauri::command]
pub async fn disable_acceleration(service: Service<'_>) -> Result<(), String> {
    crate::commands::disable_acceleration(service.inner()).await
}

#[tauri::command]
pub async fn inspect_engine_resources(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let root = app.path().resource_dir().ok();
    crate::managed_mihomo::inspect_engine_resources_core(root).await
}

#[tauri::command]
pub async fn measure_direct_speed(
    transfers: Service<'_>,
    target: crate::speedtest::Target,
) -> Result<crate::speedtest::Sample, String> {
    crate::speedtest::measure_direct_speed_core(transfers.inner(), target).await
}

#[tauri::command]
pub async fn read_guided_public_page(url: String) -> Result<String, String> {
    crate::guided_page::read_guided_public_page_core(url).await
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    crate::commands::open_external_url_desktop(url).await
}

#[tauri::command]
pub async fn open_account_portal(request: crate::account_portal::OpenRequest) -> Result<(), String> {
    crate::account_portal::open_account_portal_desktop(request).await
}

#[tauri::command]
pub async fn open_cloud_workspace(request: crate::account_portal::OpenRequest) -> Result<(), String> {
    crate::account_portal::open_cloud_workspace_desktop(request).await
}

#[tauri::command]
pub async fn open_order_cashier(account: State<'_, AccountState>, order_id: String) -> Result<(), String> {
    crate::account_portal::open_order_cashier_desktop(account.inner(), order_id).await
}

#[tauri::command]
pub async fn open_pro_downloads(request: crate::account_portal::OpenRequest) -> Result<(), String> {
    crate::account_portal::open_pro_downloads_desktop(request).await
}

#[tauri::command]
pub async fn check_pro_release(
    app: tauri::AppHandle,
    prefs: State<'_, Arc<crate::preferences::PreferencesService>>,
    silent: Option<bool>,
    include_preview: Option<bool>,
) -> Result<serde_json::Value, String> {
    let sink = TauriEventSink(app);
    crate::account_portal::check_pro_release_core(prefs.inner(), Some(&sink), silent, include_preview).await
}

#[tauri::command]
pub async fn prepare_pro_release(
    app: tauri::AppHandle,
    include_preview: Option<bool>,
) -> Result<serde_json::Value, String> {
    crate::account_portal::prepare_pro_release_desktop(app, include_preview).await
}

#[tauri::command]
pub async fn install_pro_release(
    app: tauri::AppHandle,
    include_preview: Option<bool>,
) -> Result<serde_json::Value, String> {
    crate::account_portal::install_pro_release_desktop(app, include_preview).await
}

#[tauri::command]
pub async fn cloud_download_action(
    account: State<'_, AccountState>,
    request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    crate::cloud_download::cloud_download_action_core(account.inner(), request).await
}

#[tauri::command]
pub async fn open_cloud_external_url(
    account: State<'_, AccountState>,
    url: String,
) -> Result<(), String> {
    crate::cloud_download::open_cloud_external_url_desktop(account.inner(), url).await
}

// --- Source Resolution & Transfers & Repair ---
#[tauri::command]
pub async fn resolve_accession(
    route_owner: State<'_, Arc<crate::managed_mihomo::RouteOwner>>,
    accession: String,
) -> Result<source_resolver::Manifest, String> {
    crate::commands::resolve_accession(route_owner.inner(), accession).await
}

#[tauri::command]
pub async fn resolve_project_index(
    route_owner: State<'_, Arc<crate::managed_mihomo::RouteOwner>>,
    accession: String,
    mode: Option<String>,
) -> Result<source_resolver::Manifest, String> {
    crate::commands::resolve_project_index(route_owner.inner(), accession, mode).await
}

#[tauri::command]
pub async fn check_run_source(
    route_owner: State<'_, Arc<crate::managed_mihomo::RouteOwner>>,
    run: String,
    source_col: String,
    format_mode: String,
    project_accession: Option<String>,
) -> Result<source_resolver::RunSourceCheckResult, String> {
    crate::commands::check_run_source(route_owner.inner(), run, source_col, format_mode, project_accession).await
}

#[tauri::command]
pub async fn fetch_hra_md5(
    route_owner: State<'_, Arc<crate::managed_mihomo::RouteOwner>>,
    accession: String,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    crate::commands::fetch_hra_md5(route_owner.inner(), accession).await
}

#[tauri::command]
pub async fn probe_source(
    route_owner: State<'_, Arc<crate::managed_mihomo::RouteOwner>>,
    request: source_resolver::ProbeRequest,
) -> Result<source_resolver::ProbeResult, String> {
    crate::commands::probe_source(route_owner.inner(), request).await
}

#[tauri::command]
pub async fn start_fastq_repair(
    service: Service<'_>,
    owner: State<'_, Arc<crate::fastq_repair::Owner>>,
    key: TaskKeyDto,
) -> Result<(), String> {
    crate::fastq_repair::start_fastq_repair_core(service.inner(), owner.inner(), key).await
}

#[tauri::command]
pub fn fastq_repair_status(owner: State<'_, Arc<crate::fastq_repair::Owner>>) -> crate::fastq_repair::Report {
    crate::fastq_repair::fastq_repair_status_core(owner.inner())
}

#[tauri::command]
pub async fn submit_transfers(
    service: Service<'_>,
    requests: Vec<SubmitRequest>,
    repair_md5: Option<Vec<Option<String>>>,
) -> Result<Vec<TaskSnapshotDto>, String> {
    crate::commands::submit_transfers(service.inner(), requests, repair_md5).await
}

#[tauri::command]
pub async fn submit_official_download(
    app: tauri::AppHandle,
    service: Service<'_>,
    prefs: State<'_, Arc<crate::preferences::PreferencesService>>,
    request: OfficialDownloadRequest,
) -> Result<TaskSnapshotDto, String> {
    let fallback = app
        .path()
        .download_dir()
        .or_else(|_| app.path().app_cache_dir().map(|d| d.join("downloads")))
        .ok();
    crate::commands::submit_official_download(fallback, service.inner(), prefs.inner(), request).await
}

#[tauri::command]
pub async fn list_transfers(service: Service<'_>) -> Result<Vec<TaskSnapshotDto>, String> {
    crate::commands::list_transfers(service.inner()).await
}

#[tauri::command]
pub async fn list_transfer_snapshot(service: Service<'_>) -> Result<TransferSnapshotDto, String> {
    crate::commands::list_transfer_snapshot(service.inner()).await
}

#[tauri::command]
pub async fn verify_transfer_md5(
    service: Service<'_>,
    epoch: String,
    key: TaskKeyDto,
    token: Option<String>,
) -> Result<&'static str, String> {
    crate::commands::verify_transfer_md5(service.inner(), epoch, key, token).await
}

#[tauri::command]
pub fn begin_history_md5() -> String {
    crate::commands::begin_history_md5()
}

#[tauri::command]
pub fn stop_history_md5(token: String) {
    crate::commands::stop_history_md5(token);
}

#[tauri::command]
pub async fn redownload_mismatch(
    service: Service<'_>,
    epoch: String,
    key: TaskKeyDto,
) -> Result<TaskSnapshotDto, String> {
    crate::commands::redownload_mismatch(service.inner(), epoch, key).await
}

#[tauri::command]
pub async fn forget_transfer_history(
    service: Service<'_>,
    epoch: String,
    keys: Vec<TaskKeyDto>,
) -> Result<(), String> {
    crate::commands::forget_transfer_history(service.inner(), epoch, keys).await
}

#[tauri::command]
pub async fn forget_transfer_history_and_files(
    service: Service<'_>,
    epoch: String,
    keys: Vec<TaskKeyDto>,
) -> Result<crate::transfers::ForgetHistoryFilesDto, String> {
    crate::commands::forget_transfer_history_and_files(service.inner(), epoch, keys).await
}

#[tauri::command]
pub async fn open_transfer_directory(
    service: Service<'_>,
    key: TaskKeyDto,
    epoch: String,
) -> Result<(), String> {
    crate::commands::open_transfer_directory_desktop(service.inner(), key, epoch).await
}

#[tauri::command]
pub async fn open_directory_path(path: String) -> Result<(), String> {
    crate::commands::open_directory_path_desktop(path).await
}

#[tauri::command]
pub async fn pause_transfer(service: Service<'_>, key: TaskKeyDto) -> Result<TaskSnapshotDto, String> {
    crate::commands::pause_transfer(service.inner(), key).await
}

#[tauri::command]
pub async fn resume_transfer(service: Service<'_>, key: TaskKeyDto) -> Result<TaskSnapshotDto, String> {
    crate::commands::resume_transfer(service.inner(), key).await
}

#[tauri::command]
pub async fn cancel_transfer(service: Service<'_>, key: TaskKeyDto) -> Result<TaskSnapshotDto, String> {
    crate::commands::cancel_transfer(service.inner(), key).await
}

#[tauri::command]
pub async fn retry_transfer(service: Service<'_>, key: TaskKeyDto) -> Result<TaskSnapshotDto, String> {
    crate::commands::retry_transfer(service.inner(), key).await
}

#[tauri::command]
pub async fn retry_transfer_persistence(service: Service<'_>) -> Result<(), String> {
    crate::commands::retry_transfer_persistence(service.inner()).await
}

#[tauri::command]
pub async fn authorize_transfer(
    service: Service<'_>,
    key: TaskKeyDto,
    request: SubmitRequest,
) -> Result<(), String> {
    crate::commands::authorize_transfer(service.inner(), key, request).await
}

#[tauri::command]
pub async fn reauthorize_transfer_source(
    service: Service<'_>,
    request: SourceAuthorizationRequest,
) -> Result<(), String> {
    crate::commands::reauthorize_transfer_source(service.inner(), request).await
}
