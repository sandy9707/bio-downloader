//! Fixed external account portal; never receives URLs or account credentials.
#[cfg(feature = "desktop")]
use sha2::{Digest, Sha256};
#[cfg(feature = "desktop")]
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::{Duration, Instant};
#[cfg(feature = "desktop")]
use tauri::{Emitter, Manager};

pub(crate) const PORTAL_URL: &str = "https://biodown.ye.aimeals.cn/user/orders";
pub(crate) const CLOUD_URL: &str = "https://biodown.ye.aimeals.cn/user/cloud";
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

#[cfg(target_os = "windows")]
fn open_url_shell_execute(url: &str) -> Result<(), ()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut std::ffi::c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }
    const SW_SHOWNORMAL: i32 = 1;
    let op: Vec<u16> = OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let target: Vec<u16> = OsStr::new(url)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: null-terminated UTF-16 pointers live across the synchronous ShellExecuteW call.
    let rc = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if rc > 32 {
        Ok(())
    } else {
        Err(())
    }
}

/// Launch an HTTP(S) URL in the OS default browser.
/// On Windows, calls Win32 `ShellExecuteW(..., "open", url, ...)` directly instead of
/// `explorer.exe <url>`, which opens File Explorer ("This PC") on Windows 11.
fn launch_browser_url(destination: &str) -> Result<(), &'static str> {
    #[cfg(target_os = "windows")]
    {
        if destination.starts_with("https://") || destination.starts_with("http://") {
            return open_url_shell_execute(destination).map_err(|_| OPEN_FAILED);
        }
    }
    launch(fixed_command(std::env::consts::OS, destination)?).map_err(|_| OPEN_FAILED)
}

fn guarded_open_url(
    gate: &Mutex<Option<Instant>>,
    destination: &str,
) -> Result<(), &'static str> {
    let mut last = gate.try_lock().map_err(|_| OPEN_BUSY)?;
    if last.is_some_and(|time| time.elapsed() < Duration::from_secs(1)) {
        return Err(OPEN_BUSY);
    }
    *last = Some(Instant::now());
    launch_browser_url(destination)
}

pub(crate) fn open_validated_url(destination: &str) -> Result<(), String> {
    guarded_open_url(&OPEN_GATE, destination).map_err(str::to_string)
}

#[cfg(feature = "desktop")]
pub(crate) async fn open_account_portal_desktop(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tokio::task::spawn_blocking(|| guarded_open_url(&OPEN_GATE, PORTAL_URL))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

#[cfg(feature = "desktop")]
pub(crate) async fn open_cloud_workspace_desktop(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tokio::task::spawn_blocking(|| guarded_open_url(&OPEN_GATE, CLOUD_URL))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

// The UI supplies an order number only. Fetch the payable URL from the current account.
pub(crate) async fn resolve_order_cashier_url(
    account: &super::commands::AccountState,
    order_id: String,
) -> Result<String, String> {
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
    Ok(url.to_string())
}

#[cfg(feature = "desktop")]
pub(crate) async fn open_order_cashier_desktop(
    account: &super::commands::AccountState,
    order_id: String,
) -> Result<(), String> {
    let url = resolve_order_cashier_url(account, order_id).await?;
    tokio::task::spawn_blocking(move || guarded_open_url(&OPEN_GATE, url.as_str()))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

pub(crate) const DOWNLOAD_PAGE: &str = "https://biodown-pro.ye.aimeals.cn/download";
const MAIN_CHANGELOG_API: &str = "https://biodown.ye.aimeals.cn/api/changelog";
const GH_PROXY_RELEASES_API: &str =
    "https://gh-proxy.org/https://api.github.com/repos/sandy9707/bio-downloader/releases?per_page=15";
const GITHUB_RELEASES_API: &str =
    "https://api.github.com/repos/sandy9707/bio-downloader/releases?per_page=15";
const OFFICIAL_PRO_DOWNLOAD_BASE: &str = "https://biodown.ye.aimeals.cn/downloads/pro3";
const GH_PROXY_RELEASE_DOWNLOAD_BASE: &str =
    "https://gh-proxy.org/https://github.com/sandy9707/bio-downloader/releases/download";
const GITHUB_RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/sandy9707/bio-downloader/releases/download";

#[cfg(feature = "desktop")]
pub(crate) async fn open_pro_downloads_desktop(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tokio::task::spawn_blocking(|| guarded_open_url(&OPEN_GATE, DOWNLOAD_PAGE))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NetAccessMode {
    Normal,
    NoProxy,
}

impl NetAccessMode {
    fn label(self) -> &'static str {
        match self {
            Self::Normal => "正常访问",
            Self::NoProxy => "无代理直连",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReleaseSourceKind {
    ProDownloadPage,
    MainChangelog,
    GhProxyApi,
    GitHubApi,
}

impl ReleaseSourceKind {
    const ALL: [Self; 4] = [
        Self::ProDownloadPage,
        Self::MainChangelog,
        Self::GhProxyApi,
        Self::GitHubApi,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::ProDownloadPage => "Pro 官网下载页",
            Self::MainChangelog => "官网主站更新接口",
            Self::GhProxyApi => "GitHub 加速镜像",
            Self::GitHubApi => "GitHub 官方接口",
        }
    }

    fn url(self) -> &'static str {
        match self {
            Self::ProDownloadPage => DOWNLOAD_PAGE,
            Self::MainChangelog => MAIN_CHANGELOG_API,
            Self::GhProxyApi => GH_PROXY_RELEASES_API,
            Self::GitHubApi => GITHUB_RELEASES_API,
        }
    }

    fn is_github_api(self) -> bool {
        matches!(self, Self::GhProxyApi | Self::GitHubApi)
    }

    fn preferred_asset_channel(self) -> AssetChannel {
        match self {
            Self::ProDownloadPage | Self::MainChangelog => AssetChannel::Official,
            Self::GhProxyApi => AssetChannel::GhProxy,
            Self::GitHubApi => AssetChannel::GitHub,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AssetChannel {
    Official,
    GhProxy,
    GitHub,
}

impl AssetChannel {
    fn label(self) -> &'static str {
        match self {
            Self::Official => "官网主站",
            Self::GhProxy => "GitHub 加速镜像",
            Self::GitHub => "GitHub 官方",
        }
    }

    fn installer_url(self, version: &str, file_name: &str) -> String {
        match self {
            Self::Official => format!("{OFFICIAL_PRO_DOWNLOAD_BASE}/{version}/{file_name}"),
            Self::GhProxy => {
                format!("{GH_PROXY_RELEASE_DOWNLOAD_BASE}/v{version}/{file_name}")
            }
            Self::GitHub => format!("{GITHUB_RELEASE_DOWNLOAD_BASE}/v{version}/{file_name}"),
        }
    }

    fn sha256_url(self, version: &str) -> String {
        match self {
            Self::Official => format!("{OFFICIAL_PRO_DOWNLOAD_BASE}/{version}/SHA256SUMS.txt"),
            Self::GhProxy => {
                format!("{GH_PROXY_RELEASE_DOWNLOAD_BASE}/v{version}/SHA256SUMS.txt")
            }
            Self::GitHub => format!("{GITHUB_RELEASE_DOWNLOAD_BASE}/v{version}/SHA256SUMS.txt"),
        }
    }
}

fn ordered_asset_channels(preferred: AssetChannel) -> [AssetChannel; 3] {
    match preferred {
        AssetChannel::Official => [
            AssetChannel::Official,
            AssetChannel::GhProxy,
            AssetChannel::GitHub,
        ],
        AssetChannel::GhProxy => [
            AssetChannel::GhProxy,
            AssetChannel::Official,
            AssetChannel::GitHub,
        ],
        AssetChannel::GitHub => [
            AssetChannel::GitHub,
            AssetChannel::GhProxy,
            AssetChannel::Official,
        ],
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ProxyEnvironment {
    env_proxy: bool,
    os_http_proxy: Option<String>,
}

impl ProxyEnvironment {
    fn has_any(&self) -> bool {
        self.env_proxy || self.os_http_proxy.is_some()
    }
}

fn has_env_proxy() -> bool {
    const KEYS: [&str; 6] = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ];
    KEYS.iter()
        .any(|k| std::env::var(k).ok().is_some_and(|v| !v.trim().is_empty()))
}

fn normalize_http_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("http://{trimmed}")
    };
    let parsed = reqwest::Url::parse(&candidate).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return None;
    }
    Some(candidate)
}

#[allow(dead_code)]
fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.contains('=') {
        return normalize_http_proxy_url(trimmed);
    }
    let mut https_candidate = None;
    let mut http_candidate = None;
    for part in trimmed.split(';') {
        let Some((scheme, addr)) = part.trim().split_once('=') else {
            continue;
        };
        let key = scheme.trim().to_ascii_lowercase();
        let val = addr.trim();
        if val.is_empty() {
            continue;
        }
        if key == "https" && https_candidate.is_none() {
            https_candidate = normalize_http_proxy_url(val);
        } else if key == "http" && http_candidate.is_none() {
            http_candidate = normalize_http_proxy_url(val);
        }
    }
    https_candidate.or(http_candidate)
}

#[allow(dead_code)]
fn parse_macos_scutil_proxy(output: &str) -> Option<String> {
    let mut values = std::collections::HashMap::new();
    for line in output.lines() {
        if let Some((key, val)) = line.split_once(':') {
            values.insert(key.trim(), val.trim());
        }
    }
    for (enable_k, host_k, port_k) in [
        ("HTTPSEnable", "HTTPSProxy", "HTTPSPort"),
        ("HTTPEnable", "HTTPProxy", "HTTPPort"),
    ] {
        if values.get(enable_k).copied() == Some("1") {
            if let (Some(host), Some(port)) = (values.get(host_k), values.get(port_k)) {
                if !host.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) && !port.is_empty()
                {
                    if let Some(url) = normalize_http_proxy_url(&format!("{host}:{port}")) {
                        return Some(url);
                    }
                }
            }
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn detect_os_http_proxy() -> Option<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut std::ffi::c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }
    // Win32 HKEY_CURRENT_USER = (HKEY)(ULONG_PTR)(LONG)0x80000001 (sign-extended on x64).
    const HKEY_CURRENT_USER: isize = -2_147_483_647i32 as isize;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    let wide = |s: &str| -> Vec<u16> { OsStr::new(s).encode_wide().chain(Some(0)).collect() };
    let subkey = wide(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings");
    let enable_name = wide("ProxyEnable");
    let mut enabled: u32 = 0;
    let mut enabled_len = std::mem::size_of::<u32>() as u32;
    // SAFETY: valid UTF-16 key/value names and exact byte size of `enabled`.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            enable_name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut enabled as *mut u32).cast(),
            &mut enabled_len,
        )
    };
    if status != 0 || enabled == 0 {
        return None;
    }
    let server_name = wide("ProxyServer");
    let mut buf_bytes: u32 = 0;
    // SAFETY: querying required byte length with null data buffer.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            server_name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut buf_bytes,
        )
    };
    if status != 0 || buf_bytes == 0 || buf_bytes > 16_384 {
        return None;
    }
    let mut buf = vec![0u16; (buf_bytes as usize).div_ceil(2) + 1];
    let mut out_bytes = (buf.len() * 2) as u32;
    // SAFETY: writable UTF-16 buffer sized to at least `buf_bytes`.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            server_name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut out_bytes,
        )
    };
    if status != 0 {
        return None;
    }
    let nul = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let raw = String::from_utf16_lossy(&buf[..nul]);
    parse_windows_proxy_server(&raw)
}

#[cfg(target_os = "macos")]
fn detect_os_http_proxy() -> Option<String> {
    let output = Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_macos_scutil_proxy(&text)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn detect_os_http_proxy() -> Option<String> {
    None
}

fn detect_proxy_environment() -> ProxyEnvironment {
    let env_proxy = has_env_proxy();
    let os_http_proxy = if env_proxy {
        None
    } else {
        detect_os_http_proxy()
    };
    ProxyEnvironment {
        env_proxy,
        os_http_proxy,
    }
}

fn modes_for_source(is_primary: bool, proxy_env: &ProxyEnvironment) -> Vec<NetAccessMode> {
    // Step 1 is always Normal access; Step 2 is NoProxy fallback whenever a proxy is active
    // or on the primary source (ensures normal -> no-proxy -> multi-source order).
    if is_primary || proxy_env.has_any() {
        vec![NetAccessMode::Normal, NetAccessMode::NoProxy]
    } else {
        vec![NetAccessMode::Normal]
    }
}

fn build_update_client(
    mode: NetAccessMode,
    proxy_env: &ProxyEnvironment,
    user_agent: &str,
    connect_timeout: Duration,
    total_timeout: Duration,
    max_redirects: usize,
) -> Result<reqwest::Client, String> {
    let redirect_policy = if max_redirects == 0 {
        reqwest::redirect::Policy::none()
    } else {
        reqwest::redirect::Policy::limited(max_redirects)
    };
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .user_agent(user_agent)
        .connect_timeout(connect_timeout)
        .timeout(total_timeout)
        .redirect(redirect_policy);
    match mode {
        NetAccessMode::Normal => {
            if !proxy_env.env_proxy {
                if let Some(sys_proxy) = proxy_env.os_http_proxy.as_deref() {
                    if let Ok(proxy) = reqwest::Proxy::all(sys_proxy) {
                        builder = builder.proxy(proxy);
                    }
                }
            }
        }
        NetAccessMode::NoProxy => {
            builder = builder.no_proxy();
        }
    }
    builder.build().map_err(|_| "更新检查客户端初始化失败".into())
}

fn classify_reqwest_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return "连接超时".into();
    }
    if let Some(status) = err.status() {
        return format!("HTTP {}", status.as_u16());
    }
    let mut chain = err.to_string();
    let mut source = std::error::Error::source(err);
    while let Some(next) = source {
        chain.push(' ');
        chain.push_str(&next.to_string());
        source = next.source();
    }
    let lower = chain.to_ascii_lowercase();
    if lower.contains("dns")
        || lower.contains("failed to lookup")
        || lower.contains("no such host")
        || lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
    {
        return "域名解析失败".into();
    }
    if lower.contains("proxy") || lower.contains("407") {
        return "代理连接失败".into();
    }
    if lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("certificate")
        || lower.contains("handshake")
        || lower.contains("invalid peer")
    {
        return "TLS 握手失败".into();
    }
    if lower.contains("connection refused") || lower.contains("actively refused") {
        return "连接被拒绝".into();
    }
    if lower.contains("reset by peer") || lower.contains("forcibly closed") {
        return "连接被重置".into();
    }
    if err.is_connect() {
        return "无法建立连接".into();
    }
    if err.is_body() || err.is_decode() {
        return "响应读取中断".into();
    }
    "网络请求失败".into()
}

fn parse_semver_triple(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.trim().split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    parts.next().is_none().then_some((major, minor, patch))
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let cleaned = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = cleaned.chars();
    let taken: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{taken}…")
    } else {
        taken
    }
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
            parse_semver_triple(version)
        })
        .max()
}

fn release_version_from_changelog(body: &str) -> Option<((u64, u64, u64), Option<String>)> {
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let items = value
        .get("items")
        .and_then(|v| v.as_array())
        .or_else(|| value.as_array())?;
    items
        .iter()
        .filter_map(|item| {
            let version_str = item.get("version")?.as_str()?.trim();
            let triple = parse_semver_triple(version_str)?;
            if triple.0 < 3 {
                return None;
            }
            let tag = item
                .get("tag")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let first_note = item
                .get("notes")
                .and_then(|v| v.as_array())
                .and_then(|arr| arr.first())
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let summary = match (tag, first_note) {
                (Some(t), Some(n)) => Some(truncate_chars(&format!("{t}：{n}"), 110)),
                (Some(t), None) => Some(truncate_chars(t, 110)),
                (None, Some(n)) => Some(truncate_chars(n, 110)),
                (None, None) => None,
            };
            Some((triple, summary))
        })
        .max_by_key(|(triple, _)| *triple)
}

fn parse_pro_version(version: &str) -> Option<(u64, u64, u64, bool, u64)> {
    let trimmed = version.trim();
    if let Some((base, rest)) = trimmed.split_once("-preview.") {
        let (maj, min, pat) = parse_semver_triple(base)?;
        let pre: u64 = rest.parse().ok()?;
        return Some((maj, min, pat, false, pre));
    }
    if let Some((base, rest)) = trimmed.split_once("-rc.") {
        let (maj, min, pat) = parse_semver_triple(base)?;
        let pre: u64 = rest.parse().ok()?;
        return Some((maj, min, pat, false, pre));
    }
    let (maj, min, pat) = parse_semver_triple(trimmed)?;
    Some((maj, min, pat, true, 0))
}

fn format_pro_version(v: (u64, u64, u64, bool, u64)) -> String {
    if v.3 {
        format!("{}.{}.{}", v.0, v.1, v.2)
    } else {
        format!("{}.{}.{}-preview.{}", v.0, v.1, v.2, v.4)
    }
}

fn release_version_from_github_releases_with_channel(
    body: &str,
    suffix: &str,
    include_preview: bool,
) -> Option<((u64, u64, u64, bool, u64), Option<String>, Option<String>, Option<String>)> {
    let releases: serde_json::Value = serde_json::from_str(body).ok()?;
    let list = releases.as_array()?;
    list.iter()
        .filter_map(|rel| {
            if rel.get("draft").and_then(|v| v.as_bool()) == Some(true) {
                return None;
            }
            let is_pre = rel.get("prerelease").and_then(|v| v.as_bool()) == Some(true);
            if is_pre && !include_preview {
                return None;
            }
            let tag = rel.get("tag_name")?.as_str()?.trim();
            let version = tag
                .strip_prefix("pro-v")
                .or_else(|| tag.strip_prefix('v'))?;
            let parsed = parse_pro_version(version)?;
            if parsed.0 < 3 || (!parsed.3 && !include_preview) {
                return None;
            }
            let expected_installer = format!("BioDownloader-Pro-{version}-{suffix}");
            let assets = rel.get("assets")?.as_array()?;
            let mut has_installer = false;
            let mut has_sha = false;
            let mut installer_url = None;
            let mut sha_url = None;
            for asset in assets {
                if let Some(name) = asset.get("name").and_then(|v| v.as_str()) {
                    let dl = asset
                        .get("browser_download_url")
                        .and_then(|v| v.as_str())
                        .map(str::to_owned);
                    if name == expected_installer {
                        has_installer = true;
                        installer_url = dl;
                    } else if name == "SHA256SUMS.txt" {
                        has_sha = true;
                        sha_url = dl;
                    }
                }
            }
            if !has_installer || !has_sha {
                return None;
            }
            let summary = rel
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| truncate_chars(s, 110))
                .or_else(|| {
                    rel.get("body")
                        .and_then(|v| v.as_str())
                        .and_then(|text| {
                            text.lines()
                                .map(|l| l.trim().trim_start_matches(['#', '-', '*', ' ']).trim())
                                .find(|l| !l.is_empty())
                        })
                        .map(|s| truncate_chars(s, 110))
                });
            Some((parsed, summary, installer_url, sha_url))
        })
        .max_by_key(|(v, _, _, _)| *v)
}

fn release_version_from_github_releases(
    body: &str,
    suffix: &str,
) -> Option<((u64, u64, u64), Option<String>)> {
    release_version_from_github_releases_with_channel(body, suffix, false)
        .map(|(v, notes, _, _)| ((v.0, v.1, v.2), notes))
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAttemptLog {
    source: String,
    mode: String,
    ok: bool,
    reason: String,
}

fn format_failure_summary(stage_title: &str, attempts: &[UpdateAttemptLog]) -> String {
    let mut grouped: Vec<(&str, Vec<String>)> = Vec::new();
    for item in attempts {
        let entry = format!("{}：{}", item.mode, item.reason);
        if let Some((_, list)) = grouped.iter_mut().find(|(src, _)| *src == item.source.as_str()) {
            list.push(entry);
        } else {
            grouped.push((item.source.as_str(), vec![entry]));
        }
    }
    let summary = grouped
        .into_iter()
        .map(|(src, list)| format!("{src}（{}）", list.join("；")))
        .collect::<Vec<_>>()
        .join(" → ");
    format!("{stage_title}：{summary}。请检查网络或点击「前往官网下载页」手动获取。")
}

struct ReleaseMeta {
    current: String,
    latest: String,
    channel: &'static str,
    available: bool,
    file_name: String,
    download_url: String,
    mirror_url: String,
    sha256_url: String,
    source_label: String,
    access_mode: String,
    used_fallback: bool,
    preferred_channel: AssetChannel,
    notes: Option<String>,
    attempts: Vec<UpdateAttemptLog>,
}

async fn fetch_text_limited(
    client: &reqwest::Client,
    url: &str,
    github_api: bool,
    max_bytes: usize,
) -> Result<String, String> {
    let mut req = client.get(url);
    if github_api {
        req = req.header("Accept", "application/vnd.github+json");
    }
    let mut response = req
        .send()
        .await
        .map_err(|e| classify_reqwest_error(&e))?
        .error_for_status()
        .map_err(|e| classify_reqwest_error(&e))?;
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| classify_reqwest_error(&e))?
    {
        if body.len() + chunk.len() > max_bytes {
            return Err("响应体超出安全限制".into());
        }
        body.extend_from_slice(&chunk);
    }
    String::from_utf8(body).map_err(|_| "响应内容编码无效".into())
}

fn preview_channel_enabled_core(
    preferences: &crate::preferences::PreferencesService,
    override_flag: Option<bool>,
) -> bool {
    if let Some(flag) = override_flag {
        return flag;
    }
    preferences
        .get()
        .ok()
        .is_some_and(|snap| snap.preferences.preview_channel_enabled)
}

#[cfg(feature = "desktop")]
fn preview_channel_enabled(app: &tauri::AppHandle, override_flag: Option<bool>) -> bool {
    if let Some(flag) = override_flag {
        return flag;
    }
    app.try_state::<std::sync::Arc<crate::preferences::PreferencesService>>()
        .and_then(|svc| svc.get().ok())
        .is_some_and(|snap| snap.preferences.preview_channel_enabled)
}

async fn fetch_latest_release_core(
    current: &str,
    silent: bool,
    include_preview: bool,
    events: Option<&dyn crate::host::EventSink>,
) -> Result<ReleaseMeta, String> {
    let suffix = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "macos-arm64.dmg",
        ("windows", "x86_64") => "windows-x64-setup.exe",
        ("linux", "x86_64") => "linux-amd64.deb",
        _ => return Err("请在官网确认当前平台支持情况".into()),
    };
    let current_ver = parse_pro_version(current).unwrap_or((3, 0, 0, true, 0));
    let user_agent = format!("BioDownloader-Pro/{current}");
    let proxy_env = detect_proxy_environment();
    let mut attempts: Vec<UpdateAttemptLog> = Vec::new();
    let mut last_failure: Option<String> = None;
    let mut best_stable: Option<ReleaseMeta> = None;
    let sources: &[ReleaseSourceKind] = if include_preview {
        // When preview channel is enabled, check GitHub Releases first so prereleases are found,
        // and still compare with official stable page.
        &[
            ReleaseSourceKind::GhProxyApi,
            ReleaseSourceKind::GitHubApi,
            ReleaseSourceKind::ProDownloadPage,
            ReleaseSourceKind::MainChangelog,
        ]
    } else {
        &ReleaseSourceKind::ALL
    };

    for (source_idx, source) in sources.iter().copied().enumerate() {
        let is_primary = source_idx == 0;
        let modes = modes_for_source(is_primary, &proxy_env);
        for mode in modes {
            let used_fallback = !(is_primary && mode == NetAccessMode::Normal);
            if !silent {
                let role = if is_primary {
                    "首选源"
                } else {
                    "备选源"
                };
                let detail = match &last_failure {
                    Some(prev) if used_fallback => format!(
                        "{prev}，正在回退至{role}（{}/{}）：{}（{}）…",
                        source_idx + 1,
                        sources.len(),
                        source.label(),
                        mode.label()
                    ),
                    _ => format!(
                        "正在检查{}更新（{role} {}/{}）：{}（{}）…",
                        if include_preview { "正式版/预览版" } else { "正式版" },
                        source_idx + 1,
                        sources.len(),
                        source.label(),
                        mode.label()
                    ),
                };
                if let Some(sink) = events {
                    sink.emit_json(
                        "pro-update-progress",
                        serde_json::json!({
                            "stage": "checking",
                            "source": source.label(),
                            "mode": mode.label(),
                            "fallback": used_fallback,
                            "step": source_idx + 1,
                            "totalSteps": sources.len(),
                            "detail": detail,
                        }),
                    );
                }
            }

            let client = match build_update_client(
                mode,
                &proxy_env,
                &user_agent,
                Duration::from_secs(4),
                Duration::from_secs(7),
                3,
            ) {
                Ok(c) => c,
                Err(reason) => {
                    attempts.push(UpdateAttemptLog {
                        source: source.label().into(),
                        mode: mode.label().into(),
                        ok: false,
                        reason: reason.clone(),
                    });
                    last_failure = Some(format!("{}（{}）{reason}", source.label(), mode.label()));
                    continue;
                }
            };

            let fetched =
                fetch_text_limited(&client, source.url(), source.is_github_api(), 1024 * 1024)
                    .await;
            let body = match fetched {
                Ok(text) => text,
                Err(reason) => {
                    attempts.push(UpdateAttemptLog {
                        source: source.label().into(),
                        mode: mode.label().into(),
                        ok: false,
                        reason: reason.clone(),
                    });
                    last_failure = Some(format!("{}（{}）{reason}", source.label(), mode.label()));
                    continue;
                }
            };

            let parsed: Option<((u64, u64, u64, bool, u64), Option<String>, Option<String>, Option<String>)> = match source {
                ReleaseSourceKind::ProDownloadPage => {
                    release_version(&body, suffix).map(|v| ((v.0, v.1, v.2, true, 0), None, None, None))
                }
                ReleaseSourceKind::MainChangelog => {
                    release_version_from_changelog(&body).map(|(v, n)| ((v.0, v.1, v.2, true, 0), n, None, None))
                }
                ReleaseSourceKind::GhProxyApi | ReleaseSourceKind::GitHubApi => {
                    release_version_from_github_releases_with_channel(&body, suffix, include_preview)
                }
            };

            let Some((latest, notes, gh_installer, gh_sha)) = parsed else {
                let reason = "未解析到本平台安装包".to_string();
                attempts.push(UpdateAttemptLog {
                    source: source.label().into(),
                    mode: mode.label().into(),
                    ok: false,
                    reason: reason.clone(),
                });
                last_failure = Some(format!("{}（{}）{reason}", source.label(), mode.label()));
                continue;
            };

            attempts.push(UpdateAttemptLog {
                source: source.label().into(),
                mode: mode.label().into(),
                ok: true,
                reason: "ok".into(),
            });
            let latest_str = format_pro_version(latest);
            let file_name = format!("BioDownloader-Pro-{latest_str}-{suffix}");
            let is_preview = !latest.3;
            let (download_url, mirror_url, sha256_url) = if is_preview {
                let raw_dl = gh_installer.unwrap_or_else(|| AssetChannel::GitHub.installer_url(&latest_str, &file_name));
                let raw_sha = gh_sha.unwrap_or_else(|| AssetChannel::GitHub.sha256_url(&latest_str));
                let proxy_dl = format!("https://gh-proxy.org/{raw_dl}");
                (raw_dl, proxy_dl, raw_sha)
            } else {
                (
                    AssetChannel::Official.installer_url(&latest_str, &file_name),
                    AssetChannel::GhProxy.installer_url(&latest_str, &file_name),
                    AssetChannel::Official.sha256_url(&latest_str),
                )
            };
            let meta = ReleaseMeta {
                current: current.to_string(),
                channel: if is_preview { "preview" } else { "stable" },
                available: latest > current_ver,
                download_url,
                mirror_url,
                sha256_url,
                latest: latest_str,
                file_name,
                source_label: source.label().into(),
                access_mode: mode.label().into(),
                used_fallback,
                preferred_channel: if is_preview { AssetChannel::GhProxy } else { source.preferred_asset_channel() },
                notes,
                attempts: attempts.clone(),
            };
            if !include_preview || is_preview || meta.available {
                return Ok(meta);
            }
            best_stable = Some(meta);
            break;
        }
    }

    if let Some(meta) = best_stable {
        return Ok(meta);
    }

    Err(format_failure_summary("所有更新源均连接失败", &attempts))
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

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct UpdateGuard;
impl UpdateGuard {
    fn acquire() -> Result<Self, String> {
        if UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("后台更新任务正在进行中，请稍候…".into());
        }
        Ok(Self)
    }
}
impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

#[cfg(feature = "desktop")]
fn emit_update_progress(app: &tauri::AppHandle, payload: serde_json::Value) {
    let _ = app.emit("pro-update-progress", payload);
}

#[allow(dead_code)]
fn strip_windows_verbatim_prefix(path: &std::path::Path) -> std::path::PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        std::path::PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        std::path::PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

#[allow(dead_code)]
fn resolve_macos_target_app(exe_path: Option<&std::path::Path>) -> std::path::PathBuf {
    if let Some(exe) = exe_path {
        for ancestor in exe.ancestors() {
            if ancestor.extension().and_then(|e| e.to_str()) == Some("app") {
                let raw = ancestor.to_string_lossy();
                if !raw.starts_with("/Volumes/") {
                    return ancestor.to_path_buf();
                }
            }
        }
    }
    std::path::PathBuf::from("/Applications/BioDownloader Pro.app")
}

#[allow(dead_code)]
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[allow(dead_code)]
const WINDOWS_CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
// Win32 CreateProcessW forbids combining CREATE_NO_WINDOW with DETACHED_PROCESS (0x0000_0008):
// combining them causes powershell.exe to exit 0 immediately without executing -File.
#[allow(dead_code)]
const WINDOWS_HELPER_CREATION_FLAGS: u32 =
    WINDOWS_CREATE_NO_WINDOW | WINDOWS_CREATE_NEW_PROCESS_GROUP;

#[allow(dead_code)]
fn normalize_windows_install_dir(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim_end_matches('\\');
    if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' {
        format!("{trimmed}\\")
    } else {
        trimmed.to_string()
    }
}

#[allow(dead_code)]
fn build_windows_update_job_json(
    old_pid: u32,
    installer: &std::path::Path,
    install_dir: &str,
    exe_path: &std::path::Path,
    target_version: &str,
    old_sha256: Option<&str>,
    log_path: &std::path::Path,
) -> serde_json::Value {
    serde_json::json!({
        "oldPid": old_pid,
        "installer": installer.to_string_lossy(),
        "installDir": install_dir,
        "exePath": exe_path.to_string_lossy(),
        "targetVersion": target_version,
        "oldSha256": old_sha256.unwrap_or(""),
        "logPath": log_path.to_string_lossy(),
    })
}

#[allow(dead_code)]
fn windows_updater_script() -> &'static str {
    concat!(
        "\u{FEFF}",
        "param(\r\n",
        "  [string]$JobFile = ''\r\n",
        ")\r\n",
        "$ErrorActionPreference = 'Continue'\r\n",
        "if ([string]::IsNullOrWhiteSpace($JobFile)) {\r\n",
        "  $JobFile = Join-Path $PSScriptRoot 'update-job.json'\r\n",
        "}\r\n",
        "$jobRaw = [System.IO.File]::ReadAllText($JobFile, [System.Text.Encoding]::UTF8)\r\n",
        "$job = $jobRaw | ConvertFrom-Json\r\n",
        "$OldPid = [int]$job.oldPid\r\n",
        "$Installer = [string]$job.installer\r\n",
        "$InstallDir = ([string]$job.installDir).TrimEnd('\\')\r\n",
        "if ($InstallDir -match '^[A-Za-z]:$') { $InstallDir = \"$InstallDir\\\" }\r\n",
        "$ExePath = [string]$job.exePath\r\n",
        "$TargetVersion = ([string]$job.targetVersion).Trim()\r\n",
        "$OldSha256 = ([string]$job.oldSha256).Trim().ToLowerInvariant()\r\n",
        "$LogPath = [string]$job.logPath\r\n",
        "function Write-Log([string]$msg) {\r\n",
        "  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $msg\r\n",
        "  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue\r\n",
        "}\r\n",
        "function Get-FileSha256Hex([string]$path) {\r\n",
        "  if (-not (Test-Path -LiteralPath $path)) { return '' }\r\n",
        "  $sha = [System.Security.Cryptography.SHA256]::Create()\r\n",
        "  $stream = $null\r\n",
        "  try {\r\n",
        "    $stream = [System.IO.File]::OpenRead($path)\r\n",
        "    $bytes = $sha.ComputeHash($stream)\r\n",
        "    return ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()\r\n",
        "  } catch {\r\n",
        "    return ''\r\n",
        "  } finally {\r\n",
        "    if ($null -ne $stream) { $stream.Dispose() }\r\n",
        "    $sha.Dispose()\r\n",
        "  }\r\n",
        "}\r\n",
        "function Get-ExeVersion([string]$path) {\r\n",
        "  if (-not (Test-Path -LiteralPath $path)) { return '' }\r\n",
        "  try {\r\n",
        "    $vi = (Get-Item -LiteralPath $path).VersionInfo\r\n",
        "    $pv = if ($null -ne $vi.ProductVersion) { $vi.ProductVersion.Trim() } else { '' }\r\n",
        "    if (-not [string]::IsNullOrWhiteSpace($pv)) { return $pv }\r\n",
        "    $fv = if ($null -ne $vi.FileVersion) { $vi.FileVersion.Trim() } else { '' }\r\n",
        "    return $fv\r\n",
        "  } catch {\r\n",
        "    return ''\r\n",
        "  }\r\n",
        "}\r\n",
        "function Test-TargetInstalled([string]$path, [string]$targetVer, [string]$prevSha) {\r\n",
        "  if (-not (Test-Path -LiteralPath $path)) { return $false }\r\n",
        "  $ver = Get-ExeVersion $path\r\n",
        "  if (-not [string]::IsNullOrWhiteSpace($targetVer) -and -not [string]::IsNullOrWhiteSpace($ver)) {\r\n",
        "    if ($ver -eq $targetVer -or $ver.StartsWith(\"$targetVer.\") -or $ver.StartsWith(\"$targetVer-\")) {\r\n",
        "      return $true\r\n",
        "    }\r\n",
        "    return $false\r\n",
        "  }\r\n",
        "  if (-not [string]::IsNullOrWhiteSpace($prevSha)) {\r\n",
        "    $curSha = Get-FileSha256Hex $path\r\n",
        "    if (-not [string]::IsNullOrWhiteSpace($curSha) -and $curSha -ne $prevSha) {\r\n",
        "      return $true\r\n",
        "    }\r\n",
        "  }\r\n",
        "  return $false\r\n",
        "}\r\n",
        "function Wait-FileUnlocked([string]$path, [int]$maxChecks) {\r\n",
        "  for ($i = 0; $i -lt $maxChecks; $i++) {\r\n",
        "    if (-not (Test-Path -LiteralPath $path)) { return $true }\r\n",
        "    try {\r\n",
        "      $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)\r\n",
        "      $fs.Close()\r\n",
        "      return $true\r\n",
        "    } catch {\r\n",
        "      Start-Sleep -Milliseconds 250\r\n",
        "    }\r\n",
        "  }\r\n",
        "  return $false\r\n",
        "}\r\n",
        "function Start-UpdatedApp([string]$exe) {\r\n",
        "  $launchDir = Split-Path -Parent $exe\r\n",
        "  Write-Log \"Launching updated application: $exe (cwd=$launchDir)\"\r\n",
        "  try {\r\n",
        "    $launched = Start-Process -FilePath $exe -WorkingDirectory $launchDir -WindowStyle Normal -PassThru -ErrorAction Stop\r\n",
        "    Start-Sleep -Milliseconds 1200\r\n",
        "    if ($null -ne $launched) {\r\n",
        "      try {\r\n",
        "        if (-not $launched.HasExited) {\r\n",
        "          Write-Log \"Launch confirmed (PID=$($launched.Id) running)\"\r\n",
        "          return $true\r\n",
        "        }\r\n",
        "        Write-Log \"Launched PID=$($launched.Id) exited quickly with code $($launched.ExitCode)\"\r\n",
        "      } catch {\r\n",
        "        Write-Log \"Launch started (PID=$($launched.Id))\"\r\n",
        "        return $true\r\n",
        "      }\r\n",
        "    }\r\n",
        "  } catch {\r\n",
        "    Write-Log \"Start-Process launch failed: $($_.Exception.Message)\"\r\n",
        "  }\r\n",
        "  try {\r\n",
        "    $existing = Get-Process -Name 'biodownloader-pro' -ErrorAction SilentlyContinue\r\n",
        "    if ($existing) {\r\n",
        "      Write-Log 'Updated application process already running'\r\n",
        "      return $true\r\n",
        "    }\r\n",
        "  } catch {}\r\n",
        "  try {\r\n",
        "    Write-Log \"Fallback launch via explorer.exe: $exe\"\r\n",
        "    Start-Process -FilePath \"$env:SystemRoot\\explorer.exe\" -ArgumentList ('\"' + $exe + '\"') -WindowStyle Normal\r\n",
        "    Write-Log 'Fallback explorer launch requested'\r\n",
        "    return $true\r\n",
        "  } catch {\r\n",
        "    Write-Log \"ERROR: Fallback explorer launch failed: $($_.Exception.Message)\"\r\n",
        "    return $false\r\n",
        "  }\r\n",
        "}\r\n",
        "Write-Log \"Helper started: OldPid=$OldPid Target=$TargetVersion Installer=$Installer InstallDir=$InstallDir ExePath=$ExePath\"\r\n",
        "if ($OldPid -gt 0) {\r\n",
        "  $deadline = (Get-Date).AddSeconds(30)\r\n",
        "  while ((Get-Date) -lt $deadline) {\r\n",
        "    if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) { break }\r\n",
        "    Start-Sleep -Milliseconds 200\r\n",
        "  }\r\n",
        "  if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {\r\n",
        "    Write-Log \"OldPid=$OldPid still running after 30s; stopping forcefully\"\r\n",
        "    Stop-Process -Id $OldPid -Force -ErrorAction SilentlyContinue\r\n",
        "    Start-Sleep -Milliseconds 600\r\n",
        "  }\r\n",
        "}\r\n",
        "try {\r\n",
        "  $normDir = $InstallDir.TrimEnd('\\') + '\\'\r\n",
        "  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue\r\n",
        "  if (-not $procs) {\r\n",
        "    $procs = Get-WmiObject Win32_Process -ErrorAction SilentlyContinue\r\n",
        "  }\r\n",
        "  if ($procs) {\r\n",
        "    $procs | Where-Object {\r\n",
        "      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($normDir, [StringComparison]::OrdinalIgnoreCase)\r\n",
        "    } | ForEach-Object {\r\n",
        "      Write-Log \"Stopping lingering bundled child PID=$($_.ProcessId) ($($_.Name))\"\r\n",
        "      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue\r\n",
        "    }\r\n",
        "  }\r\n",
        "} catch {}\r\n",
        "$unlockedExe = Wait-FileUnlocked $ExePath 40\r\n",
        "Write-Log \"Main binary unlock check: $unlockedExe\"\r\n",
        "foreach ($rel in @('managed-mihomo\\mihomo-windows-amd64.exe', 'legacy-aria2\\aria2c.exe')) {\r\n",
        "  $sub = Join-Path $InstallDir $rel\r\n",
        "  if (Test-Path -LiteralPath $sub) {\r\n",
        "    $null = Wait-FileUnlocked $sub 16\r\n",
        "  }\r\n",
        "}\r\n",
        "$nsisArgs = \"/S /UPDATE /D=$InstallDir\"\r\n",
        "$exitCode = -1\r\n",
        "$upgraded = $false\r\n",
        "$launchExe = $ExePath\r\n",
        "$fallbackExe = Join-Path $env:LOCALAPPDATA 'BioDownloader Pro\\biodownloader-pro.exe'\r\n",
        "for ($attempt = 1; $attempt -le 2; $attempt++) {\r\n",
        "  Write-Log \"Running NSIS attempt $attempt : $Installer $nsisArgs\"\r\n",
        "  try {\r\n",
        "    $psi = New-Object System.Diagnostics.ProcessStartInfo\r\n",
        "    $psi.FileName = $Installer\r\n",
        "    $psi.Arguments = $nsisArgs\r\n",
        "    $psi.WorkingDirectory = Split-Path -Parent $Installer\r\n",
        "    $psi.UseShellExecute = $false\r\n",
        "    $psi.CreateNoWindow = $true\r\n",
        "    $proc = [System.Diagnostics.Process]::Start($psi)\r\n",
        "    if ($null -eq $proc) {\r\n",
        "      Write-Log \"NSIS attempt $attempt failed to start process\"\r\n",
        "    } else {\r\n",
        "      $finished = $proc.WaitForExit(180000)\r\n",
        "      if (-not $finished) {\r\n",
        "        Write-Log \"NSIS attempt $attempt timed out after 180s; terminating\"\r\n",
        "        try { $proc.Kill() } catch {}\r\n",
        "        $exitCode = -2\r\n",
        "      } else {\r\n",
        "        $exitCode = $proc.ExitCode\r\n",
        "        Write-Log \"NSIS attempt $attempt exited with code $exitCode\"\r\n",
        "      }\r\n",
        "      $proc.Dispose()\r\n",
        "    }\r\n",
        "  } catch {\r\n",
        "    Write-Log \"NSIS attempt $attempt threw: $($_.Exception.Message)\"\r\n",
        "  }\r\n",
        "  Start-Sleep -Milliseconds 600\r\n",
        "  if (Test-TargetInstalled $ExePath $TargetVersion $OldSha256) {\r\n",
        "    $launchExe = $ExePath\r\n",
        "    $upgraded = $true\r\n",
        "    break\r\n",
        "  }\r\n",
        "  if ((Test-Path -LiteralPath $fallbackExe) -and (Test-TargetInstalled $fallbackExe $TargetVersion $OldSha256)) {\r\n",
        "    $launchExe = $fallbackExe\r\n",
        "    $upgraded = $true\r\n",
        "    break\r\n",
        "  }\r\n",
        "  Write-Log \"Post-attempt $attempt version check not yet target ($TargetVersion): current=$(Get-ExeVersion $ExePath)\"\r\n",
        "  Start-Sleep -Seconds 2\r\n",
        "}\r\n",
        "if ($upgraded) {\r\n",
        "  Write-Log \"Verified upgraded binary: $launchExe (version=$(Get-ExeVersion $launchExe))\"\r\n",
        "  $null = Start-UpdatedApp $launchExe\r\n",
        "} else {\r\n",
        "  Write-Log \"WARN: Silent install did not reach target $TargetVersion (exit=$exitCode, current=$(Get-ExeVersion $ExePath)); falling back to interactive passive installer\"\r\n",
        "  try {\r\n",
        "    Start-Process -FilePath $Installer -ArgumentList \"/P /UPDATE /R /D=$InstallDir\" -WorkingDirectory (Split-Path -Parent $Installer) -WindowStyle Normal\r\n",
        "    Write-Log 'Fallback passive installer (/P /UPDATE /R) launched'\r\n",
        "  } catch {\r\n",
        "    Write-Log \"Fallback passive installer failed: $($_.Exception.Message); launching plain installer\"\r\n",
        "    try {\r\n",
        "      Start-Process -FilePath $Installer -WindowStyle Normal\r\n",
        "    } catch {\r\n",
        "      Write-Log \"ERROR: Plain installer launch failed: $($_.Exception.Message)\"\r\n",
        "    }\r\n",
        "  }\r\n",
        "}\r\n"
    )
}

#[allow(dead_code)]
fn macos_updater_script() -> &'static str {
    concat!(
        "#!/bin/sh\n",
        "set -u\n",
        "OLD_PID=\"$1\"\n",
        "DMG_PATH=\"$2\"\n",
        "TARGET_APP=\"$3\"\n",
        "MOUNT_DIR=\"$4\"\n",
        "log() { printf '[%s] %s\\n' \"$(date '+%Y-%m-%d %H:%M:%S')\" \"$1\"; }\n",
        "log \"Helper started: OLD_PID=$OLD_PID DMG=$DMG_PATH TARGET=$TARGET_APP\"\n",
        "i=0\n",
        "while kill -0 \"$OLD_PID\" 2>/dev/null && [ \"$i\" -lt 120 ]; do\n",
        "  sleep 0.25\n",
        "  i=$((i + 1))\n",
        "done\n",
        "if kill -0 \"$OLD_PID\" 2>/dev/null; then\n",
        "  log \"OLD_PID=$OLD_PID still running after 30s; sending TERM\"\n",
        "  kill -TERM \"$OLD_PID\" 2>/dev/null || true\n",
        "  sleep 1\n",
        "fi\n",
        "mkdir -p \"$MOUNT_DIR\"\n",
        "/usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "if ! /usr/bin/hdiutil attach -nobrowse -readonly -mountpoint \"$MOUNT_DIR\" \"$DMG_PATH\" >/dev/null; then\n",
        "  log 'ERROR: hdiutil attach failed; reopening existing app'\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "SRC_APP=\"$MOUNT_DIR/BioDownloader Pro.app\"\n",
        "PARENT_DIR=\"$(dirname \"$TARGET_APP\")\"\n",
        "STAGE_APP=\"$PARENT_DIR/.BioDownloader-Pro-update-$$.app\"\n",
        "BACKUP_APP=\"$PARENT_DIR/.BioDownloader-Pro-backup-$$.app\"\n",
        "rm -rf \"$STAGE_APP\" \"$BACKUP_APP\"\n",
        "if [ ! -d \"$SRC_APP\" ]; then\n",
        "  log 'ERROR: BioDownloader Pro.app missing inside DMG'\n",
        "  /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "if ! /usr/bin/ditto \"$SRC_APP\" \"$STAGE_APP\"; then\n",
        "  log 'ERROR: ditto staging failed; cleaning up'\n",
        "  rm -rf \"$STAGE_APP\"\n",
        "  /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "if [ -d \"$TARGET_APP\" ]; then\n",
        "  if ! mv \"$TARGET_APP\" \"$BACKUP_APP\"; then\n",
        "    log 'ERROR: failed moving existing app to backup'\n",
        "    rm -rf \"$STAGE_APP\"\n",
        "    /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "    /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "    exit 1\n",
        "  fi\n",
        "fi\n",
        "if ! mv \"$STAGE_APP\" \"$TARGET_APP\"; then\n",
        "  log 'ERROR: failed activating staged app; rolling back'\n",
        "  if [ -d \"$BACKUP_APP\" ]; then mv \"$BACKUP_APP\" \"$TARGET_APP\" || true; fi\n",
        "  rm -rf \"$STAGE_APP\"\n",
        "  /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "rm -rf \"$BACKUP_APP\"\n",
        "/usr/bin/xattr -dr com.apple.quarantine \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "/usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "rmdir \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "log \"Update swap complete; launching $TARGET_APP\"\n",
        "sleep 0.5\n",
        "/usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || /usr/bin/open \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "log 'Launch invoked successfully'\n"
    )
}

#[cfg(target_os = "windows")]
fn windows_powershell() -> std::path::PathBuf {
    use std::os::windows::ffi::OsStringExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetWindowsDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }
    let mut buffer = vec![0u16; 32768];
    let length = unsafe { GetWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length > 0 && length < buffer.len() {
        let candidate = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]))
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    std::path::PathBuf::from("powershell.exe")
}

#[cfg(feature = "desktop")]
async fn download_verified_installer(
    app: &tauri::AppHandle,
    version: &str,
    source_label: &str,
    mode_label: &str,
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
        .map_err(|e| classify_reqwest_error(&e))?
        .error_for_status()
        .map_err(|e| classify_reqwest_error(&e))?;
    let total = resp.content_length().unwrap_or(0);
    let mut file = std::fs::File::create(&part).map_err(|_| "无法创建本地更新缓存文件")?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    emit_update_progress(
        app,
        serde_json::json!({
            "stage": "downloading",
            "version": version,
            "source": source_label,
            "mode": mode_label,
            "downloaded": 0,
            "total": total,
            "percent": 0,
        }),
    );
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("下载中断（{}）", classify_reqwest_error(&e)))?
    {
        file.write_all(&chunk).map_err(|_| "写入本地更新包失败")?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(200) {
            last_emit = Instant::now();
            let percent = if total > 0 {
                ((downloaded.saturating_mul(100)) / total).min(100)
            } else {
                0
            };
            emit_update_progress(
                app,
                serde_json::json!({
                    "stage": "downloading",
                    "version": version,
                    "source": source_label,
                    "mode": mode_label,
                    "downloaded": downloaded,
                    "total": total,
                    "percent": percent,
                }),
            );
        }
    }
    file.sync_all().map_err(|_| "刷新更新包磁盘缓存失败")?;
    drop(file);
    emit_update_progress(
        app,
        serde_json::json!({
            "stage": "verifying",
            "version": version,
            "source": source_label,
            "mode": mode_label,
            "downloaded": downloaded,
            "total": total.max(downloaded),
            "percent": 100,
        }),
    );
    let actual: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if actual != expected_sha256 {
        let _ = std::fs::remove_file(&part);
        return Err(format!(
            "SHA-256 校验失败（期望 {expected_sha256}，实际 {actual}）"
        ));
    }
    if dest.exists() {
        let _ = std::fs::remove_file(dest);
    }
    std::fs::rename(&part, dest).map_err(|_| "保存已校验更新包失败")?;
    Ok(())
}

#[cfg(feature = "desktop")]
async fn fetch_expected_sha256(
    app: &tauri::AppHandle,
    meta: &ReleaseMeta,
    proxy_env: &ProxyEnvironment,
    user_agent: &str,
    silent: bool,
) -> Result<(String, &'static str, &'static str), String> {
    let channels = ordered_asset_channels(meta.preferred_channel);
    let mut attempts = Vec::new();
    let mut last_failure: Option<String> = None;

    for (idx, channel) in channels.iter().copied().enumerate() {
        let is_primary = idx == 0;
        let url = channel.sha256_url(&meta.latest);
        for mode in modes_for_source(is_primary, proxy_env) {
            let fallback = !(is_primary && mode == NetAccessMode::Normal);
            if !silent {
                let detail = match &last_failure {
                    Some(prev) if fallback => format!(
                        "{prev}，正在切换校验源：{}（{}）…",
                        channel.label(),
                        mode.label()
                    ),
                    _ => format!(
                        "正在获取 SHA-256 校验文件：{}（{}）…",
                        channel.label(),
                        mode.label()
                    ),
                };
                emit_update_progress(
                    app,
                    serde_json::json!({
                        "stage": "checksum",
                        "version": meta.latest,
                        "source": channel.label(),
                        "mode": mode.label(),
                        "fallback": fallback,
                        "detail": detail,
                    }),
                );
            }
            let client = match build_update_client(
                mode,
                proxy_env,
                user_agent,
                Duration::from_secs(5),
                Duration::from_secs(12),
                5,
            ) {
                Ok(c) => c,
                Err(reason) => {
                    attempts.push(UpdateAttemptLog {
                        source: channel.label().into(),
                        mode: mode.label().into(),
                        ok: false,
                        reason: reason.clone(),
                    });
                    last_failure = Some(format!("{}（{}）{reason}", channel.label(), mode.label()));
                    continue;
                }
            };
            match fetch_text_limited(&client, &url, false, 128 * 1024).await {
                Ok(text) => {
                    if let Some(sha) = parse_sha256_sums(&text, &meta.file_name) {
                        return Ok((sha, channel.label(), mode.label()));
                    }
                    let reason = "缺少当前平台安装包摘要".to_string();
                    attempts.push(UpdateAttemptLog {
                        source: channel.label().into(),
                        mode: mode.label().into(),
                        ok: false,
                        reason: reason.clone(),
                    });
                    last_failure = Some(format!("{}（{}）{reason}", channel.label(), mode.label()));
                }
                Err(reason) => {
                    attempts.push(UpdateAttemptLog {
                        source: channel.label().into(),
                        mode: mode.label().into(),
                        ok: false,
                        reason: reason.clone(),
                    });
                    last_failure = Some(format!("{}（{}）{reason}", channel.label(), mode.label()));
                }
            }
        }
    }

    Err(format_failure_summary(
        "无法获取更新包 SHA-256 校验文件",
        &attempts,
    ))
}

#[cfg(feature = "desktop")]
async fn ensure_verified_release(
    app: &tauri::AppHandle,
    silent_check: bool,
    include_preview: bool,
) -> Result<(ReleaseMeta, std::path::PathBuf, std::path::PathBuf, bool), String> {
    let current = app.package_info().version.to_string();
    let sink = crate::tauri_adapter::TauriEventSink(app.clone());
    let meta = fetch_latest_release_core(&current, silent_check, include_preview, Some(&sink)).await?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法获取应用缓存目录")?
        .join("updates");
    if !meta.available {
        return Ok((meta, cache_dir, std::path::PathBuf::new(), false));
    }

    let user_agent = format!("BioDownloader-Pro/{}", meta.current);
    let proxy_env = detect_proxy_environment();
    let (expected_sha, _sha_src, _sha_mode) =
        fetch_expected_sha256(app, &meta, &proxy_env, &user_agent, silent_check).await?;

    std::fs::create_dir_all(&cache_dir).map_err(|_| "无法创建更新缓存目录")?;
    let installer_path = cache_dir.join(&meta.file_name);

    let cached = match std::fs::read(&installer_path) {
        Ok(bytes) => {
            let actual: String = Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            actual == expected_sha
        }
        Err(_) => false,
    };

    let mut download_source = meta.source_label.clone();
    let mut download_mode = meta.access_mode.clone();
    if !cached {
        let mut succeeded = false;
        // Fast-path: if Pro accelerator is active, download the official installer via accelerator (zero billing!).
        if let Some(accel_proxy) = app
            .try_state::<std::sync::Arc<crate::managed_mihomo::RouteOwner>>()
            .and_then(|owner| owner.active_proxy_url())
        {
            if let Ok(proxy) = reqwest::Proxy::all(&accel_proxy) {
                if let Ok(client) = reqwest::Client::builder()
                    .proxy(proxy)
                    .user_agent(&user_agent)
                    .connect_timeout(Duration::from_secs(8))
                    .timeout(Duration::from_secs(240))
                    .build()
                {
                    if download_verified_installer(
                        app,
                        &meta.latest,
                        "软件内加速器（免流量）",
                        "加速下载",
                        &client,
                        &meta.download_url,
                        &installer_path,
                        &expected_sha,
                    )
                    .await
                    .is_ok()
                    {
                        download_source = "软件内加速器（免流量）".into();
                        download_mode = "加速下载".into();
                        succeeded = true;
                    }
                }
            }
        }
        if !succeeded {
        let channels = ordered_asset_channels(meta.preferred_channel);
        let mut attempts = Vec::new();
        let mut last_failure: Option<String> = None;

        'download: for (idx, channel) in channels.iter().copied().enumerate() {
            let is_primary = idx == 0;
            let url = channel.installer_url(&meta.latest, &meta.file_name);
            for mode in modes_for_source(is_primary, &proxy_env) {
                let fallback = !(is_primary && mode == NetAccessMode::Normal);
                if let Some(prev) = &last_failure {
                    emit_update_progress(
                        app,
                        serde_json::json!({
                            "stage": "fallback",
                            "version": meta.latest,
                            "source": channel.label(),
                            "mode": mode.label(),
                            "fallback": fallback,
                            "detail": format!(
                                "{prev}，正在切换下载源：{}（{}）…",
                                channel.label(),
                                mode.label()
                            ),
                        }),
                    );
                }
                let client = match build_update_client(
                    mode,
                    &proxy_env,
                    &user_agent,
                    Duration::from_secs(8),
                    Duration::from_secs(240),
                    5,
                ) {
                    Ok(c) => c,
                    Err(reason) => {
                        attempts.push(UpdateAttemptLog {
                            source: channel.label().into(),
                            mode: mode.label().into(),
                            ok: false,
                            reason: reason.clone(),
                        });
                        last_failure =
                            Some(format!("{}（{}）{reason}", channel.label(), mode.label()));
                        continue;
                    }
                };
                match download_verified_installer(
                    app,
                    &meta.latest,
                    channel.label(),
                    mode.label(),
                    &client,
                    &url,
                    &installer_path,
                    &expected_sha,
                )
                .await
                {
                    Ok(()) => {
                        download_source = channel.label().into();
                        download_mode = mode.label().into();
                        succeeded = true;
                        break 'download;
                    }
                    Err(reason) => {
                        attempts.push(UpdateAttemptLog {
                            source: channel.label().into(),
                            mode: mode.label().into(),
                            ok: false,
                            reason: reason.clone(),
                        });
                        last_failure =
                            Some(format!("{}（{}）{reason}", channel.label(), mode.label()));
                    }
                }
            }
        }
        if !succeeded {
            return Err(format_failure_summary("所有下载源均失败", &attempts));
        }
        }
    }

    emit_update_progress(
        app,
        serde_json::json!({
            "stage": "ready",
            "version": meta.latest,
            "source": download_source,
            "mode": download_mode,
            "percent": 100,
            "cached": cached,
        }),
    );
    Ok((meta, cache_dir, installer_path, cached))
}

#[cfg(feature = "desktop")]
fn teardown_children_before_update(app: &tauri::AppHandle) {
    crate::external_engine::shutdown();
    crate::linux_web::shutdown();
    if let Some(owner) = app.try_state::<std::sync::Arc<crate::legacy_aria2::Owner>>() {
        owner.shutdown();
    }
    if let Some(owner) = app.try_state::<std::sync::Arc<crate::managed_mihomo::RouteOwner>>() {
        owner.shutdown();
    }
}

pub(crate) async fn check_pro_release_core(
    preferences: &crate::preferences::PreferencesService,
    events: Option<&dyn crate::host::EventSink>,
    silent: Option<bool>,
    include_preview: Option<bool>,
) -> Result<serde_json::Value, String> {
    let preview = preview_channel_enabled_core(preferences, include_preview);
    let meta = fetch_latest_release_core(
        env!("CARGO_PKG_VERSION"),
        silent.unwrap_or(false),
        preview,
        events,
    )
    .await?;
    Ok(serde_json::json!({
        "current": meta.current,
        "latest": meta.latest,
        "channel": meta.channel,
        "available": meta.available,
        "fileName": meta.file_name,
        "downloadUrl": meta.download_url,
        "mirrorUrl": meta.mirror_url,
        "sha256Url": meta.sha256_url,
        "sourceLabel": meta.source_label,
        "accessMode": meta.access_mode,
        "usedFallback": meta.used_fallback,
        "notes": meta.notes,
        "attempts": meta.attempts,
    }))
}

#[cfg(feature = "desktop")]
pub(crate) async fn prepare_pro_release_desktop(
    app: tauri::AppHandle,
    include_preview: Option<bool>,
) -> Result<serde_json::Value, String> {
    let _guard = UpdateGuard::acquire()?;
    let preview = preview_channel_enabled(&app, include_preview);
    let (meta, _cache_dir, installer_path, cached) =
        ensure_verified_release(&app, true, preview).await?;
    if !meta.available {
        return Ok(serde_json::json!({
            "ok": true,
            "available": false,
            "ready": false,
            "current": meta.current,
            "latest": meta.latest,
            "channel": meta.channel,
            "sourceLabel": meta.source_label,
            "accessMode": meta.access_mode,
            "usedFallback": meta.used_fallback,
        }));
    }
    Ok(serde_json::json!({
        "ok": true,
        "available": true,
        "ready": true,
        "cached": cached,
        "current": meta.current,
        "latest": meta.latest,
        "channel": meta.channel,
        "fileName": meta.file_name,
        "downloadUrl": meta.download_url,
        "sourceLabel": meta.source_label,
        "accessMode": meta.access_mode,
        "usedFallback": meta.used_fallback,
        "notes": meta.notes,
        "path": installer_path.display().to_string(),
    }))
}

#[cfg(feature = "desktop")]
pub(crate) async fn install_pro_release_desktop(
    app: tauri::AppHandle,
    include_preview: Option<bool>,
) -> Result<serde_json::Value, String> {
    let _guard = UpdateGuard::acquire()?;
    let preview = preview_channel_enabled(&app, include_preview);
    let (meta, cache_dir, installer_path, _cached) =
        ensure_verified_release(&app, false, preview).await?;
    if !meta.available {
        return Ok(serde_json::json!({
            "ok": true,
            "upToDate": true,
            "current": meta.current,
            "latest": meta.latest,
        }));
    }

    emit_update_progress(
        &app,
        serde_json::json!({
            "stage": "applying",
            "version": meta.latest,
        }),
    );

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        let exe_path = std::env::current_exe()
            .map(|p| strip_windows_verbatim_prefix(&p))
            .map_err(|_| "无法定位当前运行程序路径")?;
        let install_dir_path = exe_path
            .parent()
            .ok_or("无法定位当前安装目录")?
            .to_path_buf();
        let install_dir_str = normalize_windows_install_dir(&install_dir_path);
        let installer_clean = strip_windows_verbatim_prefix(&installer_path);
        let cache_clean = strip_windows_verbatim_prefix(&cache_dir);
        let script_path = cache_clean.join("apply-update.ps1");
        let job_path = cache_clean.join("update-job.json");
        let log_path = cache_clean.join("update-helper.log");
        let boot_log_path = cache_clean.join("update-helper-bootstrap.log");

        let old_sha256 = std::fs::read(&exe_path).ok().map(|bytes| {
            Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        });
        let job_json = build_windows_update_job_json(
            std::process::id(),
            &installer_clean,
            &install_dir_str,
            &exe_path,
            &meta.latest,
            old_sha256.as_deref(),
            &log_path,
        );
        let job_bytes = serde_json::to_vec_pretty(&job_json)
            .map_err(|e| format!("无法序列化静默更新参数: {e}"))?;
        std::fs::write(&job_path, job_bytes)
            .map_err(|e| format!("无法写入静默更新参数文件: {e}"))?;
        std::fs::write(&script_path, windows_updater_script())
            .map_err(|e| format!("无法写入静默更新脚本: {e}"))?;
        let _ = std::fs::remove_file(&log_path);

        let (boot_stdout, boot_stderr) = match std::fs::File::create(&boot_log_path) {
            Ok(f) => match f.try_clone() {
                Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
                Err(_) => (Stdio::null(), Stdio::from(f)),
            },
            Err(_) => (Stdio::null(), Stdio::null()),
        };

        let helper_spawn = Command::new(windows_powershell())
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&script_path)
            .creation_flags(WINDOWS_HELPER_CREATION_FLAGS)
            .stdin(Stdio::null())
            .stdout(boot_stdout)
            .stderr(boot_stderr)
            .spawn();

        let mut launched_via_helper = false;
        if let Ok(mut child) = helper_spawn {
            let deadline = Instant::now() + Duration::from_millis(1500);
            loop {
                match child.try_wait() {
                    Ok(Some(_status)) => {
                        // A healthy helper waits for OldPid (this running process) before exiting;
                        // an immediate exit means powershell.exe failed to run apply-update.ps1.
                        launched_via_helper = false;
                        break;
                    }
                    Ok(None) => {
                        let log_ready = std::fs::metadata(&log_path)
                            .map(|m| m.len() > 0)
                            .unwrap_or(false);
                        if log_ready || Instant::now() >= deadline {
                            launched_via_helper = true;
                            break;
                        }
                    }
                    Err(_) => {
                        launched_via_helper = true;
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        if !launched_via_helper {
            teardown_children_before_update(&app);
            // Direct NSIS native passive update + auto-relaunch fallback.
            // NSIS requires /D= to be last and unquoted even when the path contains spaces.
            let mut fallback = Command::new(&installer_clean);
            fallback
                .args(["/P", "/UPDATE", "/R"])
                .raw_arg(format!("/D={install_dir_str}"))
                .creation_flags(WINDOWS_CREATE_NEW_PROCESS_GROUP)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            fallback
                .spawn()
                .map_err(|e| format!("无法启动后台更新进程与安装程序: {e}"))?;
        } else {
            teardown_children_before_update(&app);
        }

        let app_handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(350));
            app_handle.exit(0);
        });
        return Ok(serde_json::json!({
            "ok": true,
            "version": meta.latest,
            "action": "launched_installer",
            "restarting": true,
            "mode": if launched_via_helper { "silent_helper" } else { "passive_fallback" },
            "path": installer_clean.display().to_string(),
            "logPath": log_path.display().to_string(),
        }));
    }

    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        let current_exe = std::env::current_exe().ok();
        let target_app = resolve_macos_target_app(current_exe.as_deref());
        let parent_dir = target_app
            .parent()
            .unwrap_or_else(|| std::path::Path::new("/Applications"));
        let probe_file = parent_dir.join(format!(".biodl-update-probe-{}", std::process::id()));
        let can_write_target = std::fs::File::create(&probe_file)
            .map(|_| {
                let _ = std::fs::remove_file(&probe_file);
                true
            })
            .unwrap_or(false);

        if can_write_target {
            let script_path = cache_dir.join("apply-update.sh");
            let log_path = cache_dir.join("update-helper.log");
            let mount_dir = cache_dir.join(format!("mnt-{}-{}", meta.latest, std::process::id()));
            std::fs::write(&script_path, macos_updater_script())
                .map_err(|e| format!("无法写入静默更新脚本: {e}"))?;
            let _ = std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700));

            teardown_children_before_update(&app);

            let pid_str = std::process::id().to_string();
            Command::new("/bin/sh")
                .args([
                    "-c",
                    "nohup /bin/sh \"$1\" \"$2\" \"$3\" \"$4\" \"$5\" </dev/null >>\"$6\" 2>&1 &",
                    "--",
                    &script_path.to_string_lossy(),
                    &pid_str,
                    &installer_path.to_string_lossy(),
                    &target_app.to_string_lossy(),
                    &mount_dir.to_string_lossy(),
                    &log_path.to_string_lossy(),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("无法启动后台静默更新进程: {e}"))?;

            let app_handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(450));
                app_handle.exit(0);
            });
            return Ok(serde_json::json!({
                "ok": true,
                "version": meta.latest,
                "action": "replaced_and_relaunching",
                "restarting": true,
                "logPath": log_path.display().to_string(),
            }));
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

    #[test]
    fn updater_helpers_preserve_paths_and_scripts() {
        assert_eq!(
            strip_windows_verbatim_prefix(std::path::Path::new(r"\\?\C:\Users\we\BioDownloader Pro")),
            std::path::PathBuf::from(r"C:\Users\we\BioDownloader Pro")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(std::path::Path::new(r"\\?\UNC\srv\share\dir")),
            std::path::PathBuf::from(r"\\srv\share\dir")
        );
        assert_eq!(
            resolve_macos_target_app(Some(std::path::Path::new(
                "/Applications/BioDownloader Pro.app/Contents/MacOS/biodownloader-pro"
            ))),
            std::path::PathBuf::from("/Applications/BioDownloader Pro.app")
        );
        assert_eq!(
            resolve_macos_target_app(Some(std::path::Path::new(
                "/Volumes/BioDownloader Pro/BioDownloader Pro.app/Contents/MacOS/biodownloader-pro"
            ))),
            std::path::PathBuf::from("/Applications/BioDownloader Pro.app")
        );
        let win_script = windows_updater_script();
        assert!(win_script.starts_with('\u{FEFF}'));
        assert!(win_script.contains("update-job.json"));
        assert!(win_script.contains("Get-Process -Id $OldPid"));
        assert!(win_script.contains("/S /UPDATE /D=$InstallDir"));
        assert!(win_script.contains("/P /UPDATE /R /D=$InstallDir"));
        assert!(win_script.contains("Test-TargetInstalled"));
        assert!(win_script.contains("Start-Process -FilePath $exe -WorkingDirectory $launchDir -WindowStyle Normal"));
        // Guard against regressing into mutually exclusive Win32 flags (DETACHED_PROCESS = 0x8).
        assert_eq!(WINDOWS_HELPER_CREATION_FLAGS & 0x0000_0008, 0);
        assert_eq!(WINDOWS_HELPER_CREATION_FLAGS, 0x0800_0200);
        assert_eq!(
            normalize_windows_install_dir(std::path::Path::new(r"C:\Users\we\BioDownloader Pro\")),
            r"C:\Users\we\BioDownloader Pro"
        );
        assert_eq!(
            normalize_windows_install_dir(std::path::Path::new(r"C:\")),
            r"C:\"
        );
        let job = build_windows_update_job_json(
            4242,
            std::path::Path::new(r"C:\tmp\setup.exe"),
            r"C:\Users\测试\BioDownloader Pro",
            std::path::Path::new(r"C:\Users\测试\BioDownloader Pro\biodownloader-pro.exe"),
            "3.0.18",
            Some("deadbeef"),
            std::path::Path::new(r"C:\tmp\update-helper.log"),
        );
        assert_eq!(job["oldPid"], 4242);
        assert_eq!(job["targetVersion"], "3.0.18");
        assert_eq!(job["installDir"], r"C:\Users\测试\BioDownloader Pro");
        let mac_script = macos_updater_script();
        assert!(mac_script.contains("kill -0 \"$OLD_PID\""));
        assert!(mac_script.contains("/usr/bin/ditto \"$SRC_APP\" \"$STAGE_APP\""));
        assert!(mac_script.contains("/usr/bin/open -n -a \"$TARGET_APP\""));
        assert_eq!(
            release_version(
                r#"<a href="https://biodown.ye.aimeals.cn/downloads/pro3/3.0.16/BioDownloader-Pro-3.0.16-windows-x64-setup.exe">dl</a>"#,
                "windows-x64-setup.exe"
            ),
            Some((3, 0, 16))
        );
    }

    #[test]
    fn multi_source_parsers_and_fallback_helpers_work() {
        // Changelog JSON parser: picks highest Pro 3.x formal version, ignores 2.x / prerelease.
        let changelog_json = r#"{
            "source": "changelog",
            "items": [
                {"version": "2.9.9", "tag": "旧版", "notes": ["ignore"]},
                {"version": "3.0.19-beta.1", "tag": "测试版", "notes": ["ignore"]},
                {"version": "3.0.17", "tag": "Pro 正式版", "notes": ["older"]},
                {"version": "3.0.18", "tag": "Pro 正式版", "notes": ["修复检查更新多源回退"]}
            ]
        }"#;
        let parsed_cl = release_version_from_changelog(changelog_json).unwrap();
        assert_eq!(parsed_cl.0, (3, 0, 18));
        assert!(parsed_cl.1.unwrap().contains("修复检查更新多源回退"));

        // GitHub Releases JSON parser: ignores lite-v*, drafts, prereleases, and incomplete asset sets.
        let gh_json = r#"[
            {
                "tag_name": "lite-v0.2.7",
                "draft": false,
                "prerelease": false,
                "name": "Lite 0.2.7",
                "assets": [{"name": "SHA256SUMS.txt"}]
            },
            {
                "tag_name": "v3.0.20",
                "draft": true,
                "prerelease": false,
                "name": "Draft",
                "assets": [
                    {"name": "BioDownloader-Pro-3.0.20-windows-x64-setup.exe"},
                    {"name": "SHA256SUMS.txt"}
                ]
            },
            {
                "tag_name": "v3.0.19",
                "draft": false,
                "prerelease": false,
                "name": "Missing SHA",
                "assets": [
                    {"name": "BioDownloader-Pro-3.0.19-windows-x64-setup.exe"}
                ]
            },
            {
                "tag_name": "v3.0.18",
                "draft": false,
                "prerelease": false,
                "name": "BioDownloader Pro 3.0.18",
                "assets": [
                    {"name": "BioDownloader-Pro-3.0.18-windows-x64-setup.exe"},
                    {"name": "BioDownloader-Pro-3.0.18-macos-arm64.dmg"},
                    {"name": "SHA256SUMS.txt"}
                ]
            }
        ]"#;
        let parsed_gh =
            release_version_from_github_releases(gh_json, "windows-x64-setup.exe").unwrap();
        assert_eq!(parsed_gh.0, (3, 0, 18));
        assert_eq!(parsed_gh.1.as_deref(), Some("BioDownloader Pro 3.0.18"));

        // Proxy server parsers (Windows & macOS)
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7897").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892").as_deref(),
            Some("http://127.0.0.1:7891")
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:7892"),
            None
        );
        let scutil = "\
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}";
        assert_eq!(
            parse_macos_scutil_proxy(scutil).as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(parse_macos_scutil_proxy("HTTPSEnable : 0\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897"), None);

        // Mode sequence: primary always normal -> no-proxy; secondary includes no-proxy when proxy exists.
        let no_proxy_env = ProxyEnvironment { env_proxy: false, os_http_proxy: None };
        assert_eq!(
            modes_for_source(true, &no_proxy_env),
            vec![NetAccessMode::Normal, NetAccessMode::NoProxy]
        );
        assert_eq!(
            modes_for_source(false, &no_proxy_env),
            vec![NetAccessMode::Normal]
        );
        let with_proxy_env = ProxyEnvironment {
            env_proxy: false,
            os_http_proxy: Some("http://127.0.0.1:7897".into()),
        };
        assert_eq!(
            modes_for_source(false, &with_proxy_env),
            vec![NetAccessMode::Normal, NetAccessMode::NoProxy]
        );

        // Asset channel fallback ordering
        assert_eq!(
            ordered_asset_channels(AssetChannel::Official),
            [AssetChannel::Official, AssetChannel::GhProxy, AssetChannel::GitHub]
        );
        assert_eq!(
            ordered_asset_channels(AssetChannel::GhProxy),
            [AssetChannel::GhProxy, AssetChannel::Official, AssetChannel::GitHub]
        );

        // Exercise real OS proxy detection safely on the current platform (never panics).
        let detected = detect_proxy_environment();
        if let Some(proxy_url) = detected.os_http_proxy.as_deref() {
            assert!(proxy_url.starts_with("http://") || proxy_url.starts_with("https://"));
        }

        // Failure summary formatting
        let summary = format_failure_summary(
            "所有更新源均连接失败",
            &[
                UpdateAttemptLog {
                    source: "Pro 官网下载页".into(),
                    mode: "正常访问".into(),
                    ok: false,
                    reason: "连接超时".into(),
                },
                UpdateAttemptLog {
                    source: "Pro 官网下载页".into(),
                    mode: "无代理直连".into(),
                    ok: false,
                    reason: "连接超时".into(),
                },
                UpdateAttemptLog {
                    source: "GitHub 加速镜像".into(),
                    mode: "正常访问".into(),
                    ok: false,
                    reason: "域名解析失败".into(),
                },
            ],
        );
        assert!(summary.contains("Pro 官网下载页（正常访问：连接超时；无代理直连：连接超时）"));
        assert!(summary.contains("GitHub 加速镜像（正常访问：域名解析失败）"));
    }
}

pub(crate) fn open_loopback(port: u16) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{port}/");
    launch_browser_url(&url).map_err(str::to_string)
}
