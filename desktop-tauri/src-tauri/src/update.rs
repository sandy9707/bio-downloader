use serde::Serialize;
use std::{sync::atomic::{AtomicBool, Ordering}, time::Duration};
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

static INSTALLING: AtomicBool = AtomicBool::new(false);
struct InstallGuard;
impl Drop for InstallGuard {
    fn drop(&mut self) { INSTALLING.store(false, Ordering::Release); }
}

#[derive(Serialize)]
pub struct Offer { version: String, notes: String }

fn trusted(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "无法验证窗口来源")?;
    let local = matches!((url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost")));
    if window.label() != "main" || !local || url.port().is_some() {
        return Err("请从软件设置检查更新".into());
    }
    Ok(())
}

async fn available(app: &AppHandle) -> Result<Option<Update>, String> {
    let updater = app.updater_builder().timeout(Duration::from_secs(90)).build()
        .map_err(|_| "更新通道尚未配置")?;
    let offer = updater.check().await.map_err(|_| "暂时无法读取稳定更新，请稍后再试")?;
    if let Some(update) = &offer {
        if update.download_url.scheme() != "https" || !update.download_url.username().is_empty() || update.download_url.password().is_some() {
            return Err("无效的更新下载地址".into());
        }
    }
    Ok(offer)
}

#[tauri::command]
pub async fn check_stable_update(app: AppHandle, window: WebviewWindow) -> Result<Option<Offer>, String> {
    trusted(&window)?;
    Ok(available(&app).await?.map(|update| Offer {
        version: update.version, notes: update.body.unwrap_or_default(),
    }))
}

#[tauri::command]
pub async fn install_stable_update(app: AppHandle, window: WebviewWindow, version: String) -> Result<(), String> {
    trusted(&window)?;
    INSTALLING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map_err(|_| "正在安装更新")?;
    let _guard = InstallGuard;
    let update = available(&app).await?.filter(|update| update.version == version)
        .ok_or_else(|| "版本已变化，请重新检查更新".to_string())?;
    update.download_and_install(|_, _| {}, || {}).await
        .map_err(|_| "更新包下载、签名验证或安装失败，当前版本可继续使用")?;
    app.restart();
}
