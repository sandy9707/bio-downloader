//! Fixed external account portal; never receives URLs or account credentials.
use sha2::{Digest, Sha256};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

const PORTAL_URL: &str = "https://biodown.ye.aimeals.cn/user/orders";
const CLOUD_URL: &str = "https://biodown.ye.aimeals.cn/user/cloud";
const OPEN_FAILED: &str = "无法打开系统浏览器，请检查默认浏览器设置后重试。";
const OPEN_BUSY: &str = "正在请求打开浏览器，请稍候再试。";
static OPEN_GATE: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(serde::Deserialize)]
#[serde(try_from = "serde_json::Value")]
pub struct OpenRequest {}

impl TryFrom<serde_json::Value> for OpenRequest {
    type Error = &'static str;
    fn try_from(value: serde_json::Value) -> Result<Self, Self::Error> {
        match value {
            serde_json::Value::Object(fields) if fields.is_empty() => Ok(Self {}),
            _ => Err("官网入口不接受外部参数"),
        }
    }
}

fn fixed_command(os: &str, destination: &str) -> Result<Command, &'static str> {
    let program = match os {
        "macos" => "/usr/bin/open",
        "windows" => "explorer.exe",
        "linux" => "xdg-open",
        _ => return Err(OPEN_FAILED),
    };
    #[cfg(target_os = "windows")]
    let program = if os == "windows" {
        windows_explorer()?
    } else {
        program.into()
    };
    let mut command = Command::new(program);
    command.arg(destination);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(command)
}

fn guarded_open(
    gate: &Mutex<Option<Instant>>,
    destination: &str,
    launch: impl FnOnce(Command) -> Result<(), ()>,
) -> Result<(), &'static str> {
    // Hold through spawn acknowledgement; throttle rapid sequential clicks too.
    let mut last = gate.try_lock().map_err(|_| OPEN_BUSY)?;
    if last.is_some_and(|time| time.elapsed() < Duration::from_secs(2)) {
        return Err(OPEN_BUSY);
    }
    *last = Some(Instant::now());
    launch(fixed_command(std::env::consts::OS, destination)?).map_err(|_| OPEN_FAILED)
}

#[cfg(target_os = "windows")]
pub(crate) fn windows_explorer() -> Result<std::path::PathBuf, &'static str> {
    use std::os::windows::ffi::OsStringExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetWindowsDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }
    let mut buffer = vec![0u16; 32768];
    // SAFETY: writable UTF-16 buffer with the exact capacity passed to WinAPI.
    let length = unsafe { GetWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(OPEN_FAILED);
    }
    let directory = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]));
    if !directory.is_absolute() {
        return Err(OPEN_FAILED);
    }
    Ok(directory.join("explorer.exe"))
}

fn launch_with<C: Send + 'static>(
    spawn: impl FnOnce() -> Result<C, ()> + Send + 'static,
    reap: impl FnOnce(C) + Send + 'static,
) -> Result<(), ()> {
    let (sent, received) = std::sync::mpsc::sync_channel(1);
    // Create the owner thread BEFORE the child: thread failure cannot orphan it.
    std::thread::Builder::new()
        .name("account-portal-reaper".into())
        .spawn(move || {
            match spawn() {
                Ok(child) => {
                    let _ = sent.send(Ok(()));
                    // Only this owner waits. Never kill a launcher that may become a browser.
                    reap(child);
                }
                Err(()) => {
                    let _ = sent.send(Err(()));
                }
            }
        })
        .map_err(|_| ())?;
    // Wait only for spawn acknowledgement, not child exit/page load.
    received.recv().map_err(|_| ())?
}

pub(crate) fn launch(mut command: Command) -> Result<(), ()> {
    launch_with(
        move || command.spawn().map_err(|_| ()),
        |mut child| {
            let _ = child.wait();
        },
    )
}

#[tauri::command]
pub async fn open_account_portal(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tauri::async_runtime::spawn_blocking(|| guarded_open(&OPEN_GATE, PORTAL_URL, launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

#[tauri::command]
pub async fn open_cloud_workspace(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tauri::async_runtime::spawn_blocking(|| guarded_open(&OPEN_GATE, CLOUD_URL, launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

// The UI supplies an order number only. Fetch the payable URL from the current account.
#[tauri::command]
pub async fn open_order_cashier(
    account: tauri::State<'_, super::commands::AccountState>,
    order_id: String,
) -> Result<(), String> {
    if order_id.len() > 80
        || !order_id.starts_with("ORD_")
        || !order_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err("订单号无效".into());
    }
    let list = account
        .lock()
        .await
        .execute(account_client::ApiAction::Orders {})
        .await
        .map_err(|_| "无法读取当前账号的订单")?;
    let order = list.data()["orders"]
        .as_array()
        .and_then(|orders| {
            orders
                .iter()
                .find(|o| o["orderId"].as_str() == Some(&order_id) && o["status"] == "pending")
        })
        .ok_or("未找到待付款订单，请刷新订单记录")?;
    let url = reqwest::Url::parse(order["checkoutUrl"].as_str().unwrap_or(""))
        .map_err(|_| "收银台地址无效")?;
    if url.origin().ascii_serialization() != "https://zpayz.cn"
        || url.path() != "/submit.php"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !url
            .query_pairs()
            .any(|(k, v)| k == "out_trade_no" && v == order_id.as_str())
    {
        return Err("收银台地址未确认，请通过官网钱包查看订单".into());
    }
    tauri::async_runtime::spawn_blocking(move || guarded_open(&OPEN_GATE, url.as_str(), launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

const DOWNLOAD_PAGE: &str = "https://biodown-pro.ye.aimeals.cn/download";

#[tauri::command]
pub async fn open_pro_downloads(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tauri::async_runtime::spawn_blocking(|| guarded_open(&OPEN_GATE, DOWNLOAD_PAGE, launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

fn release_version(page: &str, suffix: &str) -> Option<(u64, u64, u64)> {
    const PREFIX: &str = "https://biodown.ye.aimeals.cn/downloads/pro3/";
    page.split("href=\"")
        .skip(1)
        .filter_map(|rest| {
            let href = rest.split_once('"')?.0.strip_prefix(PREFIX)?;
            let (version, file) = href.split_once('/')?;
            if file != format!("BioDownloader-Pro-{version}-{suffix}") {
                return None;
            }
            let mut parts = version.split('.');
            let tuple = (
                parts.next()?.parse().ok()?,
                parts.next()?.parse().ok()?,
                parts.next()?.parse().ok()?,
            );
            parts.next().is_none().then_some(tuple)
        })
        .max()
}

struct ReleaseMeta {
    current: String,
    latest: String,
    available: bool,
    file_name: String,
    download_url: String,
    mirror_url: String,
    sha256_url: String,
}

async fn fetch_latest_release(app: &tauri::AppHandle) -> Result<ReleaseMeta, String> {
    let suffix = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "macos-arm64.dmg",
        ("windows", "x86_64") => "windows-x64-setup.exe",
        _ => return Err("请在官网确认当前平台支持情况".into()),
    };
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| "更新检查初始化失败")?;
    let mut response = client
        .get(DOWNLOAD_PAGE)
        .send()
        .await
        .map_err(|_| "无法连接 Pro 官网")?
        .error_for_status()
        .map_err(|_| "下载页暂时不可用")?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "下载页读取中断")? {
        if body.len() + chunk.len() > 512 * 1024 {
            return Err("下载页超出预期大小".into());
        }
        body.extend_from_slice(&chunk);
    }
    let latest = release_version(
        std::str::from_utf8(&body).map_err(|_| "下载页格式无效")?,
        suffix,
    )
    .ok_or("未找到本平台的正式安装包，请前往官网下载页")?;
    let current = &app.package_info().version;
    let latest_str = format!("{}.{}.{}", latest.0, latest.1, latest.2);
    let file_name = format!("BioDownloader-Pro-{latest_str}-{suffix}");
    Ok(ReleaseMeta {
        current: current.to_string(),
        available: latest > (current.major, current.minor, current.patch),
        download_url: format!("https://biodown.ye.aimeals.cn/downloads/pro3/{latest_str}/{file_name}"),
        mirror_url: format!(
            "https://gh-proxy.org/https://github.com/sandy9707/bio-downloader/releases/download/v{latest_str}/{file_name}"
        ),
        sha256_url: format!("https://biodown.ye.aimeals.cn/downloads/pro3/{latest_str}/SHA256SUMS.txt"),
        latest: latest_str,
        file_name,
    })
}

fn parse_sha256_sums(body: &str, file_name: &str) -> Option<String> {
    body.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?.trim();
        let name = parts.next()?.trim().trim_start_matches('*');
        if name == file_name && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            Some(hash.to_ascii_lowercase())
        } else {
            None
        }
    })
}

async fn download_verified_installer(
    client: &reqwest::Client,
    url: &str,
    dest: &std::path::Path,
    expected_sha256: &str,
) -> Result<(), String> {
    let part = dest.with_extension("part");
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("更新包服务器返回错误: {e}"))?;
    let mut file = std::fs::File::create(&part).map_err(|_| "无法创建本地更新缓存文件")?;
    let mut hasher = Sha256::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| "更新包下载中断")? {
        file.write_all(&chunk).map_err(|_| "写入本地更新包失败")?;
        hasher.update(&chunk);
    }
    file.sync_all().map_err(|_| "刷新更新包磁盘缓存失败")?;
    drop(file);
    let actual: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if actual != expected_sha256 {
        let _ = std::fs::remove_file(&part);
        return Err(format!("安装包 SHA-256 校验失败（期望 {expected_sha256}，实际 {actual}）"));
    }
    std::fs::rename(&part, dest).map_err(|_| "保存已校验更新包失败")?;
    Ok(())
}

#[tauri::command]
pub async fn check_pro_release(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let meta = fetch_latest_release(&app).await?;
    Ok(serde_json::json!({
        "current": meta.current,
        "latest": meta.latest,
        "available": meta.available,
        "downloadUrl": meta.download_url,
    }))
}

#[tauri::command]
pub async fn install_pro_release(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let meta = fetch_latest_release(&app).await?;
    if !meta.available {
        return Ok(serde_json::json!({
            "ok": true,
            "upToDate": true,
            "current": meta.current,
            "latest": meta.latest,
        }));
    }
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|_| "更新下载器初始化失败")?;
    let sums_text = client
        .get(&meta.sha256_url)
        .send()
        .await
        .map_err(|_| "无法获取更新包 SHA-256 校验文件")?
        .error_for_status()
        .map_err(|_| "校验文件暂不可用")?
        .text()
        .await
        .map_err(|_| "读取校验文件失败")?;
    let expected_sha = parse_sha256_sums(&sums_text, &meta.file_name)
        .ok_or("校验文件中缺少当前平台安装包的 SHA-256 摘要")?;

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法获取应用缓存目录")?
        .join("updates");
    std::fs::create_dir_all(&cache_dir).map_err(|_| "无法创建更新缓存目录")?;
    let installer_path = cache_dir.join(&meta.file_name);

    let need_download = match std::fs::read(&installer_path) {
        Ok(bytes) => {
            let actual: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
            actual != expected_sha
        }
        Err(_) => true,
    };
    if need_download {
        if let Err(primary_err) =
            download_verified_installer(&client, &meta.download_url, &installer_path, &expected_sha)
                .await
        {
            download_verified_installer(&client, &meta.mirror_url, &installer_path, &expected_sha)
                .await
                .map_err(|mirror_err| format!("{primary_err}；镜像亦失败：{mirror_err}"))?;
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let current_exe = std::env::current_exe().ok();
        let installer_str = installer_path.to_string_lossy().replace('"', "");
        let cmd_script = match current_exe {
            Some(exe) => format!(
                "ping 127.0.0.1 -n 2 > nul && \"{}\" /S && start \"\" \"{}\"",
                installer_str,
                exe.to_string_lossy().replace('"', "")
            ),
            None => format!("ping 127.0.0.1 -n 2 > nul && \"{}\" /S", installer_str),
        };
        Command::new("cmd.exe")
            .args(["/C", &cmd_script])
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动静默更新安装: {e}"))?;
        let app_handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            app_handle.exit(0);
        });
        return Ok(serde_json::json!({
            "ok": true,
            "version": meta.latest,
            "action": "launched_installer",
            "restarting": true,
            "path": installer_path.display().to_string(),
        }));
    }

    #[cfg(target_os = "macos")]
    {
        let mount_dir = cache_dir.join(format!("mnt-{}", meta.latest));
        let _ = std::fs::create_dir_all(&mount_dir);
        let attach = Command::new("/usr/bin/hdiutil")
            .args([
                "attach",
                "-nobrowse",
                "-readonly",
                "-mountpoint",
                &mount_dir.to_string_lossy(),
                &installer_path.to_string_lossy(),
            ])
            .output()
            .map_err(|e| format!("挂载更新镜像失败: {e}"))?;
        if attach.status.success() {
            let src_app = mount_dir.join("BioDownloader Pro.app");
            let dst_app = std::path::Path::new("/Applications/BioDownloader Pro.app");
            if src_app.exists() {
                let copy_ok = Command::new("/usr/bin/ditto")
                    .arg(&src_app)
                    .arg(dst_app)
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                let _ = Command::new("/usr/bin/hdiutil")
                    .args(["detach", "-force", &mount_dir.to_string_lossy()])
                    .status();
                if copy_ok {
                    let _ = Command::new("/bin/sh")
                        .args(["-c", "sleep 1 && open '/Applications/BioDownloader Pro.app'"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn();
                    let app_handle = app.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(600));
                        app_handle.exit(0);
                    });
                    return Ok(serde_json::json!({
                        "ok": true,
                        "version": meta.latest,
                        "action": "replaced_and_relaunching",
                        "restarting": true,
                    }));
                }
            } else {
                let _ = Command::new("/usr/bin/hdiutil")
                    .args(["detach", "-force", &mount_dir.to_string_lossy()])
                    .status();
            }
        }
        Command::new("/usr/bin/open")
            .arg(&installer_path)
            .spawn()
            .map_err(|e| format!("无法打开更新镜像: {e}"))?;
        return Ok(serde_json::json!({
            "ok": true,
            "version": meta.latest,
            "action": "opened_dmg",
            "restarting": false,
            "path": installer_path.display().to_string(),
        }));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Ok(serde_json::json!({
            "ok": true,
            "version": meta.latest,
            "action": "downloaded",
            "restarting": false,
            "path": installer_path.display().to_string(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_command_and_request_reject_external_parameters() {
        for (os, program) in [
            ("macos", "/usr/bin/open"),
            ("windows", "explorer.exe"),
            ("linux", "xdg-open"),
        ] {
            let command = fixed_command(os, PORTAL_URL).unwrap();
            #[cfg(not(target_os = "windows"))]
            assert_eq!(command.get_program(), program);
            #[cfg(target_os = "windows")]
            if os == "windows" {
                assert_eq!(command.get_program(), windows_explorer().unwrap());
            } else {
                assert_eq!(command.get_program(), program);
            }
            assert_eq!(command.get_args().collect::<Vec<_>>(), vec![PORTAL_URL]);
        }
        assert!(fixed_command("other", PORTAL_URL).is_err());
        assert!(serde_json::from_str::<OpenRequest>("{}").is_ok());
        for value in [
            r#"{"url":"https://evil.invalid"}"#,
            r#"{"token":"secret"}"#,
            r#"{"query":"x"}"#,
            r#"{"autologin":true}"#,
            "null",
            "[]",
        ] {
            assert!(
                serde_json::from_str::<OpenRequest>(value).is_err(),
                "{value}"
            );
        }
    }

    #[test]
    fn mock_worker_reports_spawn_and_reaps_without_blocking_ack() {
        let (finish, wait) = std::sync::mpsc::channel();
        let (reaped, done) = std::sync::mpsc::channel();
        assert_eq!(
            launch_with(
                || Ok(7),
                move |child| {
                    assert_eq!(child, 7);
                    wait.recv().unwrap();
                    reaped.send(()).unwrap();
                }
            ),
            Ok(())
        );
        // Ack has returned while the synthetic child has not exited.
        assert!(done.try_recv().is_err());
        finish.send(()).unwrap();
        done.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(
            launch_with(|| Err::<(), _>(()), |_| panic!("no child to reap")),
            Err(())
        );
    }

    #[test]
    fn mock_open_is_single_flight_throttled_and_errors_are_safe() {
        let gate = Mutex::new(None);
        assert_eq!(
            guarded_open(&gate, PORTAL_URL, |_| {
                assert_eq!(
                    guarded_open(&gate, PORTAL_URL, |_| panic!("duplicate launch")),
                    Err(OPEN_BUSY)
                );
                Ok(())
            }),
            Ok(())
        );
        assert_eq!(
            guarded_open(&gate, PORTAL_URL, |_| panic!("rapid duplicate")),
            Err(OPEN_BUSY)
        );
        let gate = Mutex::new(None);
        assert_eq!(
            guarded_open(&gate, PORTAL_URL, |_| Err(())),
            Err(OPEN_FAILED)
        );
        // A failed launch is throttled too, then can be explicitly retried.
        *gate.lock().unwrap() = Some(Instant::now() - Duration::from_secs(3));
        assert_eq!(guarded_open(&gate, PORTAL_URL, |_| Ok(())), Ok(()));
    }
}

pub(crate) fn open_loopback(port: u16) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{port}/");
    launch(fixed_command(std::env::consts::OS, &url)?).map_err(|_| OPEN_FAILED.to_owned())
}
