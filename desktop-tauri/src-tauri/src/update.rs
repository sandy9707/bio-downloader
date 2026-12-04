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
#[derive(Clone, Serialize)]
struct CheckStatus { detail: String, fallback: bool }
#[derive(Serialize)]
pub struct Offer { version: String, notes: String, channel: Channel, source: String, mode: String, used_fallback: bool, download_url: String, file_name: String }

const BACKUP_ROOT: &str = "https://biodown-pro.ye.aimeals.cn/downloads/lite/tauri";

struct FetchedUpdate {
    update: Update,
    source: &'static str,
    mode: &'static str,
    used_fallback: bool,
}

fn channel_endpoints(channel: Channel) -> [(&'static str, String); 2] {
    let primary = channel.endpoint();
    let suffix = match channel {
        Channel::Stable => "stable/latest.json",
        Channel::Preview => "preview/latest.json",
    };
    [
        ("官方更新源", primary),
        ("备选更新源", format!("{BACKUP_ROOT}/{suffix}")),
    ]
}

fn summarize_updater_error(err: &tauri_plugin_updater::Error) -> &'static str {
    let lower = err.to_string().to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        "连接超时"
    } else if lower.contains("dns") || lower.contains("failed to lookup") || lower.contains("no such host") {
        "域名解析失败"
    } else if lower.contains("proxy") || lower.contains("407") {
        "代理连接失败"
    } else if lower.contains("tls") || lower.contains("ssl") || lower.contains("certificate") {
        "TLS 握手失败"
    } else if lower.contains("signature") {
        "签名校验失败"
    } else {
        "连接失败"
    }
}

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

async fn fetch(app: &AppHandle, window: &WebviewWindow, channel: Channel) -> Result<Option<Candidate<FetchedUpdate>>, String> {
    let configured = app.config().plugins.0.get("updater");
    if configured.and_then(|v| v["requireSignedVersion"].as_bool()) != Some(true) {
        return Err("更新通道缺少签名版本校验配置".into());
    }
    let endpoints = channel_endpoints(channel);
    let mut failures: Vec<String> = Vec::new();
    let mut last_fail: Option<String> = None;

    for (idx, (source_label, endpoint_str)) in endpoints.iter().enumerate() {
        let url: tauri::Url = endpoint_str.parse().map_err(|_| "无效的官方通道地址")?;
        for (no_proxy, mode_label) in [(false, "正常访问"), (true, "无代理直连")] {
            let used_fallback = !(idx == 0 && !no_proxy);
            let detail = match &last_fail {
                Some(prev) if used_fallback => format!("{prev}，正在回退：{source_label}（{mode_label}）…"),
                _ => format!("正在检查更新：{source_label}（{mode_label}）…"),
            };
            let _ = window.emit("stable-update-check-status", CheckStatus { detail, fallback: used_fallback });
            let updater = app.updater_builder()
                .pubkey(include_str!("../../updater/stable.pub").trim())
                .endpoints(vec![url.clone()]).map_err(|_| "无效的更新通道")?
                .version_comparator(move |installed, release| channel.accepts(&release.version) && release.version.cmp_precedence(&installed).is_gt())
                .timeout(Duration::from_secs(90))
                .configure_client(move |client| {
                    let b = client
                        .connect_timeout(Duration::from_secs(5))
                        .redirect(reqwest::redirect::Policy::none());
                    if no_proxy { b.no_proxy() } else { b }
                })
                .build().map_err(|_| "更新通道尚未配置")?;
            match updater.check().await {
                Ok(None) => return Ok(None),
                Ok(Some(update)) => {
                    let version = update.version.parse().map_err(|_| "无效的更新版本号")?;
                    if !channel.accepts_asset(&update.download_url, &version) {
                        return Err("更新包不在对应的官方版本目录".into());
                    }
                    return Ok(Some(Candidate {
                        channel,
                        version,
                        value: FetchedUpdate { update, source: source_label, mode: mode_label, used_fallback },
                    }));
                }
                Err(err) => {
                    let reason = summarize_updater_error(&err);
                    failures.push(format!("{source_label}（{mode_label}：{reason}）"));
                    last_fail = Some(format!("{source_label}（{mode_label}）{reason}"));
                }
            }
        }
    }
    let kind = match channel { Channel::Stable => "正式版", Channel::Preview => "预览版" };
    Err(format!("所有{kind}更新源均连接失败：{}", failures.join(" → ")))
}

#[tauri::command]
pub async fn check_stable_update(app: AppHandle, window: WebviewWindow, revision: u64) -> Result<Option<Offer>, String> {
    trusted(&window)?;
    let mut lease = policy(&app)?.lease(revision)?;
    let result = newest(lease.mode.advanced, |channel| fetch(&app, &window, channel));
    let candidate = lease.until_changed(result).await?;
    lease.commit(|| Ok(candidate.map(|c| {
        let download_url = c.value.update.download_url.to_string();
        let file_name = c.value.update.download_url
            .path_segments()
            .and_then(|s| s.last())
            .filter(|s| !s.is_empty())
            .unwrap_or("BioDownloader-Lite-Update")
            .to_string();
        Offer {
            version: c.value.update.version,
            notes: c.value.update.body.unwrap_or_default(),
            channel: c.channel,
            source: c.value.source.into(),
            mode: c.value.mode.into(),
            used_fallback: c.value.used_fallback,
            download_url,
            file_name,
        }
    })))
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
    let selection = newest(lease.mode.advanced, |ch| fetch(&app, &window, ch));
    let update = lease.until_changed(selection).await?.filter(|c| c.channel == channel && c.value.update.version == version)
        .ok_or("版本已变化，请重新检查更新")?.value.update;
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
