//! Shared runtime context and event sink decoupled from any GUI framework.
//! Both the Tauri desktop host (`feature = "desktop"`) and the pure-Rust Linux
//! headless web/CLI host (`feature = "headless-web"`) construct a `HostContext`
//! and delegate every business operation to the exact same pure-Rust services.

use std::path::{Path, PathBuf};
use std::sync::Arc;

pub trait EventSink: Send + Sync + 'static {
    fn emit_json(&self, event: &str, payload: serde_json::Value);
}

pub struct NoopEventSink;

impl EventSink for NoopEventSink {
    fn emit_json(&self, _event: &str, _payload: serde_json::Value) {}
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCapabilities {
    pub external_engines: bool,
    pub events: bool,
    pub native_dialog: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub version: &'static str,
    pub runtime: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
    pub host_mode: &'static str,
    pub capabilities: RuntimeCapabilities,
    pub release_ready: bool,
    pub has_account_session: bool,
    pub default_download_directory: Option<String>,
    pub migration_capabilities: crate::migration::MigrationCapabilities,
}

pub fn os_default_download_directory() -> Option<String> {
    #[cfg(target_os = "windows")]
    let candidate = std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join("Desktop"));
    #[cfg(not(target_os = "windows"))]
    let candidate = std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Downloads"));
    candidate
        .filter(|p| p.is_dir())
        .map(|p| std::fs::canonicalize(&p).unwrap_or(p))
        .and_then(|p| p.to_str().map(str::to_owned))
}

pub fn build_runtime_info(host_mode: &'static str, native_dialog: bool) -> RuntimeInfo {
    RuntimeInfo {
        version: env!("CARGO_PKG_VERSION"),
        runtime: "tauri-rust",
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        host_mode,
        capabilities: RuntimeCapabilities {
            external_engines: true,
            events: true,
            native_dialog,
        },
        release_ready: false,
        has_account_session: crate::commands::HAS_ACCOUNT_SESSION
            .load(std::sync::atomic::Ordering::SeqCst),
        default_download_directory: os_default_download_directory(),
        migration_capabilities: crate::migration::migration_capabilities(),
    }
}

pub struct HostContext {
    pub data_dir: PathBuf,
    pub resource_dir: Option<PathBuf>,
    pub ui_dir: Option<PathBuf>,
    pub browse_roots: Vec<PathBuf>,
    pub host_mode: &'static str,
    pub native_dialog: bool,
    pub events: Arc<dyn EventSink>,
    pub transfers: Arc<crate::transfers::TransferService>,
    pub route_owner: Arc<crate::managed_mihomo::RouteOwner>,
    pub preferences: Arc<crate::preferences::PreferencesService>,
    pub migration: Arc<crate::migration::MigrationService>,
    pub fastq_repair: Arc<crate::fastq_repair::Owner>,
    pub legacy_aria2: Arc<crate::legacy_aria2::Owner>,
    pub session: Arc<crate::commands::SessionPersistence>,
    pub account: Arc<crate::commands::AccountState>,
}

impl HostContext {
    pub fn open(
        data_dir: PathBuf,
        resource_dir: Option<PathBuf>,
        ui_dir: Option<PathBuf>,
        browse_roots: Vec<PathBuf>,
        host_mode: &'static str,
        native_dialog: bool,
        events: Arc<dyn EventSink>,
    ) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(&data_dir).map_err(|e| format!("无法创建数据目录：{e}"))?;
        let data_dir = std::fs::canonicalize(&data_dir).unwrap_or(data_dir);
        let sink_events = Arc::clone(&events);
        let transfers = crate::transfers::TransferService::open(
            &data_dir,
            Arc::new(move |snapshot: crate::transfers::TaskSnapshotDto| {
                if let Ok(value) = serde_json::to_value(snapshot) {
                    sink_events.emit_json("transfer-snapshot", value);
                }
            }),
        )?;
        let route_owner = transfers.route_owner();
        route_owner.initialize_resource(resource_dir.as_deref());
        let preferences = Arc::new(crate::preferences::PreferencesService::new(&data_dir));
        if let Ok(saved) = preferences.get() {
            let maximum = saved.preferences.max_concurrent_files;
            if maximum != 5 {
                transfers.set_max_running(maximum)?;
            }
            crate::diagnostics_log::init(&data_dir, saved.preferences.logging_enabled);
            if saved.preferences.staging_enabled {
                transfers.set_staging_dir(
                    saved
                        .preferences
                        .staging_dir
                        .as_deref()
                        .map(PathBuf::from),
                );
            }
        } else {
            crate::diagnostics_log::init(&data_dir, false);
        }
        let fastq_repair = Arc::new(crate::fastq_repair::Owner::default());
        let legacy_aria2 = crate::legacy_aria2::Owner::open(&data_dir, resource_dir.as_deref())?;
        let migration = Arc::new(crate::migration::MigrationService::new(&data_dir));
        crate::migration::MigrationService::start_expiry(&migration);
        let mut account_client = account_client::AccountClient::new()
            .map_err(|e| format!("账号客户端初始化失败：{e}"))?;
        if let Some(saved_token) = crate::commands::SessionPersistence::load_token(&data_dir) {
            account_client.restore_session_token(saved_token);
        }
        crate::commands::HAS_ACCOUNT_SESSION.store(
            account_client.is_authenticated(),
            std::sync::atomic::Ordering::SeqCst,
        );
        let session = Arc::new(crate::commands::SessionPersistence {
            path: data_dir.join("account-session.json"),
        });
        let account = Arc::new(crate::commands::AccountState::new(account_client));
        Ok(Arc::new(Self {
            data_dir,
            resource_dir,
            ui_dir,
            browse_roots,
            host_mode,
            native_dialog,
            events,
            transfers,
            route_owner,
            preferences,
            migration,
            fastq_repair,
            legacy_aria2,
            session,
            account,
        }))
    }

    pub fn runtime_info(&self) -> RuntimeInfo {
        build_runtime_info(self.host_mode, self.native_dialog)
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn resource_dir(&self) -> Option<&Path> {
        self.resource_dir.as_deref()
    }

    pub fn shutdown(&self) {
        crate::external_engine::shutdown();
        #[cfg(feature = "desktop")]
        crate::linux_web::shutdown();
        self.legacy_aria2.shutdown();
        self.route_owner.shutdown();
    }
}
