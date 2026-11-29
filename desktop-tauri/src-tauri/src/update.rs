#[path = "update_policy.rs"]
mod policy;
use policy::{newest, Candidate, Channel, Mode, Policy};
use serde::Serialize;
use std::{path::PathBuf, sync::{atomic::{AtomicBool, Ordering}, OnceLock}, time::Duration};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::RwLock;

// A transfer/verification sidecar call holds a read lease until it finishes.
pub static TRANSFERS: RwLock<()> = RwLock::const_new(());
static INSTALLING: AtomicBool = AtomicBool::new(false);
static POLICY: OnceLock<Policy> = OnceLock::new();
struct InstallGuard;
impl Drop for InstallGuard {
    fn drop(&mut self) { INSTALLING.store(false, Ordering::Release); }
}

#[derive(Clone, Serialize)]
struct Progress<'a> { revision: u64, version: &'a str, channel: Channel, phase: &'static str, received: usize, total: Option<u64> }
#[derive(Serialize)]
pub struct Offer { version: String, notes: String, channel: Channel }

fn trusted(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "无法验证窗口来源")?;
    let local = matches!((url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost")));
    if window.label() != "main" || !local || url.port().is_some() {
        return Err("请从软件设置检查更新".into());
    }
    Ok(())
}

fn policy(app: &AppHandle) -> Result<&'static Policy, String> {
    let directory = match std::env::var_os("BIODL_LITE_DATA_DIR").filter(|v| !v.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => app.path().app_config_dir().map_err(|_| "无法读取更新设置目录")?,
    };
    Ok(POLICY.get_or_init(|| Policy::load(directory.join("updater-preview.opt-in"))))
}

#[tauri::command]
pub async fn update_mode(app: AppHandle, window: WebviewWindow, advanced: Option<bool>, revision: Option<u64>) -> Result<Mode, String> {
    trusted(&window)?;
    let policy = policy(&app)?;
    match advanced {
        None => Ok(policy.mode()),
        Some(value) => policy.set(value, revision.ok_or(policy::CHANGED)?),
    }
}

async fn fetch(app: &AppHandle, channel: Channel) -> Result<Option<Candidate<Update>>, String> {
    let configured = app.config().plugins.0.get("updater");
    if configured.and_then(|v| v["requireSignedVersion"].as_bool()) != Some(true) {
        return Err("更新通道缺少签名版本校验配置".into());
    }
    let url = channel.endpoint().parse().map_err(|_| "无效的官方通道地址")?;
    let updater = app.updater_builder()
        .pubkey(include_str!("../../updater/stable.pub").trim())
        .endpoints(vec![url]).map_err(|_| "无效的更新通道")?
        .version_comparator(move |installed, release| channel.accepts(&release.version) && release.version.cmp_precedence(&installed).is_gt())
        .timeout(Duration::from_secs(90))
        .configure_client(|client| client.redirect(reqwest::redirect::Policy::none()))
        .build().map_err(|_| "更新通道尚未配置")?;
    let update = updater.check().await.map_err(|_| match channel {
        Channel::Stable => "暂时无法读取正式版更新，请稍后再试",
        Channel::Preview => "暂时无法读取预览版更新，请稍后再试",
    })?;
    let Some(update) = update else { return Ok(None); };
    let version = update.version.parse().map_err(|_| "无效的更新版本号")?;
    if !channel.accepts_asset(&update.download_url, &version) { return Err("更新包不在对应的官方版本目录".into()); }
    Ok(Some(Candidate { channel, version, value: update }))
}

#[tauri::command]
pub async fn check_stable_update(app: AppHandle, window: WebviewWindow, revision: u64) -> Result<Option<Offer>, String> {
    trusted(&window)?;
    let mut lease = policy(&app)?.lease(revision)?;
    let result = newest(lease.mode.advanced, |channel| fetch(&app, channel));
    let candidate = lease.until_changed(result).await?;
    lease.commit(|| Ok(candidate.map(|c| Offer { version: c.value.version, notes: c.value.body.unwrap_or_default(), channel: c.channel })))
}

#[tauri::command]
pub async fn install_stable_update(app: AppHandle, window: WebviewWindow, revision: u64, version: String, channel: Channel) -> Result<(), String> {
    trusted(&window)?;
    let mut lease = policy(&app)?.lease(revision)?;
    if channel == Channel::Preview && !lease.mode.advanced { return Err("请先在设置中开启高级模式".into()); }
    INSTALLING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).map_err(|_| "正在安装更新")?;
    let _guard = InstallGuard;
    // Pausing does not end the sidecar call/read lease. Never bypass it to install.
    let _exclusive = TRANSFERS.try_write().map_err(|_| "下载、校验或测速任务仍未结束；已暂停的任务也可能仍占用安全锁。请暂停任务后正常退出并重新打开，再更新。")?;
    let selection = newest(lease.mode.advanced, |ch| fetch(&app, ch));
    let update = lease.until_changed(selection).await?.filter(|c| c.channel == channel && c.value.version == version)
        .ok_or("版本已变化，请重新检查更新")?.value;
    let emit = |phase, received, total| {
        let _ = window.emit("stable-update-progress", Progress { revision, version: &version, channel, phase, received, total });
    };
    let mut received = 0;
    let mut last_emit = std::time::Instant::now();
    let download = async {
        update.download(|chunk, total| {
            received += chunk;
            if received == chunk || last_emit.elapsed().as_millis() >= 150 || total == Some(received as u64) {
                emit("downloading", received, total);
                last_emit = std::time::Instant::now();
            }
        }, || {}).await.map_err(|_| "更新包下载或签名验证失败，可重试下载".into())
    };
    let bytes = lease.until_changed(download).await?;
    lease.commit(|| {
        emit("installing", bytes.len(), Some(bytes.len() as u64));
        update.install(bytes).map_err(|_| "更新安装失败，请关闭占用程序后重试".into())
    })?;
    app.restart();
}
