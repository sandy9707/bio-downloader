use crate::transfers::NetworkMode;
use crate::transfers::SubmitRequest;
use md5::Md5;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
#[cfg(feature = "desktop")]
use std::{io::Write, net::TcpListener, sync::OnceLock};
#[cfg(feature = "desktop")]
use tauri::{Emitter, Manager};
#[cfg(feature = "desktop")]
use tauri_plugin_dialog::{DialogExt, FilePath};
type Answer<T> = Result<T, String>;
static CHILD: Mutex<Option<Child>> = Mutex::new(None);
#[cfg(feature = "desktop")]
static BROWSER_CHILD: Mutex<Option<Child>> = Mutex::new(None);
#[cfg(feature = "desktop")]
static BROWSER_BRIDGE: OnceLock<(u16, String)> = OnceLock::new();
static CANCEL_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static EXITING: AtomicBool = AtomicBool::new(false);
static BUSY: Mutex<()> = Mutex::new(());
fn database_at(root: &Path) -> Answer<Connection> {
    fs::create_dir_all(root).map_err(|_| "无法创建应用目录")?;
    let db =
        Connection::open(root.join("external-engines.sqlite")).map_err(|_| "无法打开引擎设置")?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS tools(kind TEXT PRIMARY KEY,path TEXT NOT NULL,digest TEXT NOT NULL); CREATE TABLE IF NOT EXISTS assignments(slot TEXT PRIMARY KEY,engine TEXT NOT NULL);").map_err(|_|"无法读取引擎设置")?;
    Ok(db)
}
fn tool_name(kind: &str) -> Answer<&str> {
    match kind {
        "aria2" => Ok("aria2c"),
        "axel" => Ok("axel"),
        "curl" => Ok("curl"),
        "biodl-fetch" => Ok("biodl-fetch"),
        "biodl-browser" => Ok("biodl-browser"),
        _ => Err("未知的下载引擎或插件".into()),
    }
}
fn digest<D: Digest>(p: &Path) -> Answer<Vec<u8>> {
    let mut f = fs::File::open(p).map_err(|_| "无法读取文件")?;
    let mut d = D::new();
    let mut buf = [0; 65536];
    loop {
        let n = f.read(&mut buf).map_err(|_| "读取文件失败")?;
        if n == 0 {
            break;
        }
        d.update(&buf[..n]);
    }
    Ok(d.finalize().to_vec())
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|v| format!("{v:02x}")).collect()
}
fn authorize(db: &Connection, kind: &str, choice: &Path) -> Answer<()> {
    let name = tool_name(kind)?;
    let path = choice.canonicalize().map_err(|_| "无法读取已选程序")?;
    let basename = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    if !basename.eq_ignore_ascii_case(name)
        && !(cfg!(windows) && basename.eq_ignore_ascii_case(&format!("{name}.exe")))
    {
        return Err(format!("请选择 {name} 程序"));
    }
    let m = path.metadata().map_err(|_| "无法读取程序信息")?;
    if !m.is_file() || m.len() > 256 * 1024 * 1024 {
        return Err("程序文件无效".into());
    }
    let hash = hex(&digest::<Sha256>(&path)?);
    db.execute(
        "INSERT OR REPLACE INTO tools VALUES(?,?,?)",
        params![kind, path.to_str().ok_or("不支持该路径编码")?, hash],
    )
    .map_err(|_| "无法保存授权路径")?;
    Ok(())
}
pub(crate) fn authorize_tool_path(data_dir: &Path, kind: &str, choice: &Path) -> Answer<String> {
    let db = database_at(data_dir)?;
    authorize(&db, kind, choice)?;
    let canon = choice.canonicalize().map_err(|_| "无法读取已选程序")?;
    Ok(canon.display().to_string())
}

#[cfg(feature = "desktop")]
pub(crate) async fn external_choose_tool_desktop(
    window: tauri::Window,
    kind: String,
) -> Answer<Option<String>> {
    tokio::task::spawn_blocking(move || {
        let name = tool_name(&kind)?;
        let selected = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title(format!("选择并授权运行 {name}"))
            .blocking_pick_file();
        let Some(FilePath::Path(path)) = selected else {
            return Ok(None);
        };
        let data_dir = window
            .app_handle()
            .path()
            .app_data_dir()
            .map_err(|_| "应用目录不可用")?;
        authorize(&database_at(&data_dir)?, &kind, &path)?;
        Ok(Some(path.display().to_string()))
    })
    .await
    .map_err(|_| "选择程序中断")?
}

pub(crate) fn external_tool_paths_core(
    data_dir: &Path,
) -> Answer<std::collections::BTreeMap<String, String>> {
    let db = database_at(data_dir)?;
    let mut stmt = db
        .prepare("SELECT kind,path FROM tools")
        .map_err(|_| "无法读取程序路径")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|_| "读取失败")?;
    rows.collect::<Result<_, _>>()
        .map_err(|_| "读取程序路径失败".into())
}

pub(crate) fn external_engine_assignments_core(
    data_dir: &Path,
) -> Answer<std::collections::BTreeMap<String, String>> {
    let db = database_at(data_dir)?;
    let mut stmt = db
        .prepare("SELECT slot,engine FROM assignments")
        .map_err(|_| "无法读取引擎分配")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|_| "读取引擎分配失败")?;
    rows.collect::<Result<_, _>>()
        .map_err(|_| "读取引擎分配失败".into())
}

pub(crate) fn external_set_engine_assignment_core(
    data_dir: &Path,
    slot: String,
    engine: String,
) -> Answer<()> {
    let valid = match slot.as_str() {
        "http" => matches!(
            engine.as_str(),
            "native" | "biodl-fetch" | "aria2" | "axel" | "curl"
        ),
        "bio" => matches!(
            engine.as_str(),
            "inherit" | "native" | "biodl-fetch" | "aria2" | "axel" | "curl"
        ),
        _ => false,
    };
    if !valid {
        return Err("无效的下载类型或引擎选项".into());
    }
    let db = database_at(data_dir)?;
    db.execute(
        "INSERT OR REPLACE INTO assignments(slot,engine) VALUES(?,?)",
        params![slot, engine],
    )
    .map_err(|_| "无法保存引擎分配")?;
    Ok(())
}

pub(crate) fn reset_assignments_core(data_dir: &Path) {
    if let Ok(db) = database_at(data_dir) {
        let _ = db.execute("DELETE FROM assignments", []);
    }
}

pub(crate) fn bundled_linux_binary(resource_dir: &Path, kind: &str) -> Option<PathBuf> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let candidate = match kind {
        "aria2" => resource_dir.join("bin/linux/aria2/aria2c"),
        "axel" => resource_dir.join("bin/linux/axel"),
        _ => return None,
    };
    candidate.is_file().then_some(candidate)
}

pub(crate) fn has_bundled_linux_aria2(resource_dir: &Path) -> bool {
    bundled_linux_binary(resource_dir, "aria2").is_some()
}

fn binary(db: &Connection, kind: &str) -> Answer<PathBuf> {
    let (path, hash): (String, String) = db
        .query_row("SELECT path,digest FROM tools WHERE kind=?", [kind], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()
        .map_err(|_| "读取程序授权失败")?
        .ok_or("请先到扩展插件选择并授权此下载程序")?;
    let p = PathBuf::from(path);
    if hex(&digest::<Sha256>(&p)?) != hash {
        return Err("程序已更新，请重新选择并授权".into());
    }
    Ok(p)
}
fn resolve_binary(
    data_dir: &Path,
    resource_dir: Option<&Path>,
    db: &Connection,
    kind: &str,
) -> Answer<PathBuf> {
    if let Ok(p) = binary(db, kind) {
        return Ok(p);
    }
    let exe = tool_name(kind)?;
    let plugins_root = data_dir.join("plugins");
    if let Some(installed) = find_installed_plugin_binary(&plugins_root, kind, exe) {
        return Ok(installed);
    }
    if let Some(res_dir) = resource_dir {
        if let Some(bundled) = bundled_linux_binary(res_dir, kind) {
            return Ok(bundled);
        }
        if kind == "aria2" && crate::legacy_aria2::verify_bundled_binary(res_dir) {
            let bundled = res_dir.join("legacy-aria2").join(if cfg!(windows) {
                "aria2c.exe"
            } else {
                "bin/aria2c"
            });
            if bundled.is_file() {
                return Ok(bundled);
            }
        }
    }
    if let Some(found) = find_in_path(exe) {
        return Ok(found);
    }
    Err(format!("未检测到可用的 {exe}，请先到「扩展插件」下载或指定路径"))
}
fn publish_exclusive(payload: &Path, destination: &Path) -> Answer<()> {
    if destination.try_exists().map_err(|_| "目标不可用")? {
        return Err("目标文件已存在".into());
    }
    if fs::hard_link(payload, destination).is_ok() {
        return Ok(());
    }
    // Fallback for filesystems without hard links (FAT32 / exFAT) or cross-device staging.
    if fs::rename(payload, destination).is_ok() {
        return Ok(());
    }
    fs::copy(payload, destination).map_err(|_| "保存失败，请检查目标目录写入权限与磁盘空间")?;
    Ok(())
}
struct Stage(PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn run(
    bin: &Path,
    kind: &str,
    r: &SubmitRequest,
    destination: &Path,
    generation: u64,
    proxy_url: Option<&str>,
) -> Answer<u64> {
    let _owner = BUSY.try_lock().map_err(|_| "已有独立下载任务正在执行")?;
    let effective_proxy = proxy_url.map(str::trim).filter(|s| !s.is_empty());
    if matches!(r.network_mode, NetworkMode::Accelerated) && effective_proxy.is_none() {
        return Err("加速模式必须提供统一代理地址，禁止无代理回退直连".into());
    }
    let url = url::Url::parse(&r.url).map_err(|_| "链接无效")?;
    if !matches!(url.scheme(), "https" | "http")
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || r.url.chars().any(char::is_control)
    {
        return Err("外部引擎仅支持标准 HTTP(S) 链接，含账号密码或控制字符的链接无法执行".into());
    }
    if destination.try_exists().map_err(|_| "目标不可用")? {
        if r.size.is_some_and(|expected| {
            expected > 0
                && fs::symlink_metadata(destination)
                    .map(|m| m.is_file() && m.len() == expected)
                    .unwrap_or(false)
        }) {
            return Ok(r.size.unwrap());
        }
        return Err("目标文件已存在".into());
    }
    let parent = destination.parent().ok_or("无效目标")?;
    let dir = parent.join(format!(".biodl-external-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir).map_err(|_| "无法创建独立下载目录")?;
    let stage = Stage(dir);
    let mut cmd = Command::new(bin);
    cmd.current_dir(&stage.0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    for (k, _) in std::env::vars_os() {
        let n = k.to_string_lossy().to_ascii_lowercase();
        if n.ends_with("proxy") || n == "curl_ca_bundle" || n == "ssl_cert_file" {
            cmd.env_remove(k);
        }
    }
    match kind {
        "aria2" => {
            cmd.args([
                "--no-conf=true",
                "--no-netrc=true",
                "--disable-ipv6=true",
                "--enable-rpc=false",
                "--follow-torrent=false",
                "--follow-metalink=false",
                "--check-certificate=true",
                "--allow-overwrite=false",
                "--auto-file-renaming=false",
                "--max-tries=3",
                "--timeout=30",
                "--split=16",
                "--max-connection-per-server=16",
            ]);
            if let Some(ca) = bin
                .parent()
                .map(|d| d.join("ca-certificates.crt"))
                .filter(|p| p.is_file())
            {
                cmd.arg(format!("--ca-certificate={}", ca.display()));
            }
            if let Some(proxy) = effective_proxy {
                cmd.args([
                    format!("--all-proxy={proxy}"),
                    format!("--http-proxy={proxy}"),
                    format!("--https-proxy={proxy}"),
                ]);
            }
            cmd.args(["--out=payload", "--", url.as_str()]);
        }
        "curl" => {
            cmd.args([
                "-q",
                "--http1.1",
                "--globoff",
                "--proto",
                "=http,https",
                "--proto-redir",
                "=http,https",
                "--location",
                "--fail",
                "--connect-timeout",
                "15",
                "--speed-time",
                "60",
                "--speed-limit",
                "1",
            ]);
            if let Some(ca) = bin
                .parent()
                .map(|d| d.join("ca-certificates.crt"))
                .filter(|p| p.is_file())
            {
                cmd.arg(format!("--ca-certificate={}", ca.display()));
            }
            if let Some(proxy) = effective_proxy {
                cmd.args(["--proxy", proxy]);
            } else {
                cmd.args(["--noproxy", "*"]);
            }
            cmd.args(["--output", "payload", "--", url.as_str()]);
        }
        "biodl-fetch" => {
            cmd.args(["download", url.as_str(), "-o", "payload", "--segments", "6", "--json"]);
            if let Some(ca) = bin
                .parent()
                .map(|d| d.join("ca-certificates.crt"))
                .filter(|p| p.is_file())
            {
                cmd.arg(format!("--ca-certificate={}", ca.display()));
            }
            if let Some(proxy) = effective_proxy {
                cmd.args(["--proxy", proxy]);
            }
        }
        "axel" => {
            if let Some(ca) = bin
                .parent()
                .map(|d| d.join("ca-certificates.crt"))
                .filter(|p| p.is_file())
            {
                cmd.arg(format!("--ca-certificate={}", ca.display()));
            }
            if let Some(proxy) = effective_proxy {
                cmd.env("http_proxy", proxy)
                    .env("https_proxy", proxy)
                    .env("HTTP_PROXY", proxy)
                    .env("HTTPS_PROXY", proxy);
                cmd.args(["-n", "6", "-T", "30", "-o", "payload", "--", url.as_str()]);
            } else {
                cmd.args(["-N", "-n", "6", "-T", "30", "-o", "payload", "--", url.as_str()]);
            }
        }
        _ => return Err("未知引擎".into()),
    }
    {
        let mut c = CHILD.lock().map_err(|_| "任务状态不可用")?;
        if EXITING.load(Ordering::SeqCst) || CANCEL_GENERATION.load(Ordering::SeqCst) != generation
        {
            return Err("独立下载已停止".into());
        }
        *c = Some(
            cmd.spawn()
                .map_err(|_| "所选程序无法启动，请检查执行权限和依赖")?,
        );
    }
    loop {
        let done = {
            let mut guard = CHILD.lock().map_err(|_| "任务状态不可用")?;
            let c = guard.as_mut().ok_or("独立下载已停止")?;
            match c.try_wait() {
                Ok(Some(status)) => {
                    *guard = None;
                    Some(status.success())
                }
                Ok(None) => None,
                Err(_) => {
                    let _ = c.kill();
                    let _ = c.wait();
                    *guard = None;
                    Some(false)
                }
            }
        };
        match done {
            Some(true) => break,
            Some(false) => return Err("外部程序下载失败，请检查网络或程序配置".into()),
            None => std::thread::sleep(Duration::from_millis(150)),
        }
    }
    let payload = stage.0.join("payload");
    let meta = fs::symlink_metadata(&payload).map_err(|_| "程序未生成输出文件")?;
    if !meta.is_file() || r.size.is_some_and(|size| size != meta.len()) {
        return Err("输出大小不符合参考值".into());
    }
    if let Some(expected) = &r.md5 {
        if !hex(&digest::<Md5>(&payload)?).eq_ignore_ascii_case(expected) {
            return Err("参考 MD5 不匹配".into());
        }
    }
    let _guard = CHILD.lock().map_err(|_| "任务状态不可用")?;
    if CANCEL_GENERATION.load(Ordering::SeqCst) != generation {
        return Err("独立下载已停止".into());
    }
    publish_exclusive(&payload, destination)?;
    Ok(meta.len())
}
pub(crate) async fn external_direct_core(
    data_dir: &Path,
    resource_dir: Option<&Path>,
    transfers: &std::sync::Arc<crate::transfers::TransferService>,
    kind: String,
    request: SubmitRequest,
    proxy_url: Option<String>,
) -> Answer<u64> {
    let generation = CANCEL_GENERATION.load(Ordering::SeqCst);
    let file = crate::transfers::validate(&request)?;
    let resolved_proxy = match request.network_mode {
        NetworkMode::Accelerated => {
            let active = proxy_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| transfers.route_owner().active_proxy_url());
            if active.is_none() {
                return Err("加速模式未就绪，请先开启加速通道后再使用外部引擎下载".into());
            }
            active
        }
        NetworkMode::Proxy { ref url } => Some(url.clone()),
        NetworkMode::Direct => None,
    };
    crate::transfers::prepare_directory(&request).await?;
    let db = database_at(data_dir)?;
    let bin = resolve_binary(data_dir, resource_dir, &db, &kind)?;
    tokio::task::spawn_blocking(move || {
        run(
            &bin,
            &kind,
            &request,
            Path::new(&file.destination),
            generation,
            resolved_proxy.as_deref(),
        )
    })
    .await
    .map_err(|_| "下载进程中断")?
}
pub fn shutdown() {
    EXITING.store(true, Ordering::SeqCst);
    stop();
    #[cfg(feature = "desktop")]
    if let Ok(mut g) = BROWSER_CHILD.lock() {
        if let Some(mut ch) = g.take() {
            let _ = ch.kill();
            let _ = ch.wait();
        }
    }
}
fn stop() {
    if let Ok(mut g) = CHILD.lock() {
        CANCEL_GENERATION.fetch_add(1, Ordering::SeqCst);
        if let Some(mut ch) = g.take() {
            let _ = ch.kill();
            let _ = ch.wait();
        }
    }
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineToolStatus {
    pub kind: String,
    pub available: bool,
    pub source: String,
    pub version: Option<String>,
    pub path: Option<String>,
    pub detail: String,
}

fn probe_binary_version(path: &Path, kind: &str) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    let mut cmd = Command::new(path);
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let first = text.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    if first.is_empty() {
        return Some(format!("{kind} 就绪"));
    }
    Some(first.chars().take(64).collect())
}

fn find_in_path(exe: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let candidates: Vec<String> = if cfg!(windows) {
        vec![format!("{exe}.exe"), exe.to_owned()]
    } else {
        vec![exe.to_owned()]
    };
    for dir in std::env::split_paths(&path_var) {
        for name in &candidates {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

pub async fn external_inspect_tools_core(
    data_dir: PathBuf,
    resource_dir: Option<PathBuf>,
) -> Answer<Vec<EngineToolStatus>> {
    tokio::task::spawn_blocking(move || {
        let saved: std::collections::BTreeMap<String, String> = database_at(&data_dir)
            .and_then(|db| {
                let mut stmt = db
                    .prepare("SELECT kind,path FROM tools")
                    .map_err(|_| "无法读取程序路径".to_string())?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(|_| "读取失败".to_string())?;
                rows.collect::<Result<_, _>>()
                    .map_err(|_| "读取程序路径失败".to_string())
            })
            .unwrap_or_default();
        let mut out = Vec::new();
        let plugins_root = Some(data_dir.join("plugins"));
        for (kind, exe) in [
            ("biodl-browser", "biodl-browser"),
            ("biodl-fetch", "biodl-fetch"),
            ("aria2", "aria2c"),
            ("axel", "axel"),
            ("curl", "curl"),
        ] {
            if let Some(custom) = saved.get(kind) {
                let p = PathBuf::from(custom);
                if p.is_file() {
                    let ver = if kind == "biodl-browser" {
                        Some("已安装（独立浏览器插件）".into())
                    } else {
                        probe_binary_version(&p, kind)
                    };
                    if let Some(ver) = ver {
                        out.push(EngineToolStatus {
                            kind: kind.into(),
                            available: true,
                            source: "custom".into(),
                            version: Some(ver.clone()),
                            path: Some(custom.clone()),
                            detail: format!("已安装插件 · {ver}"),
                        });
                        continue;
                    }
                }
            }
            if let Some(root) = plugins_root.as_deref() {
                if let Some(installed) = find_installed_plugin_binary(root, kind, exe) {
                    let ver = if kind == "biodl-browser" {
                        Some("v1.0.0（插件中心已安装）".into())
                    } else {
                        probe_binary_version(&installed, kind).or_else(|| Some("插件中心已安装".into()))
                    };
                    if let Some(ver) = ver {
                        out.push(EngineToolStatus {
                            kind: kind.into(),
                            available: true,
                            source: "plugin".into(),
                            version: Some(ver.clone()),
                            path: Some(installed.display().to_string()),
                            detail: format!("已从插件中心安装 · {ver}"),
                        });
                        continue;
                    }
                }
            }
            if let Some(root) = resource_dir.as_deref() {
                if let Some(bundled) = bundled_linux_binary(root, kind) {
                    let ver = probe_binary_version(&bundled, kind)
                        .unwrap_or_else(|| format!("随包内置 {exe}"));
                    out.push(EngineToolStatus {
                        kind: kind.into(),
                        available: true,
                        source: "bundled".into(),
                        version: Some(ver.clone()),
                        path: Some(bundled.display().to_string()),
                        detail: format!("软件随包内置 · {ver}"),
                    });
                    continue;
                }
                if kind == "aria2" && crate::legacy_aria2::verify_bundled_binary(root) {
                    let bundled = root.join("legacy-aria2").join(if cfg!(windows) {
                        "aria2c.exe"
                    } else {
                        "bin/aria2c"
                    });
                    let ver = probe_binary_version(&bundled, kind)
                        .unwrap_or_else(|| "随包内置 aria2c".into());
                    out.push(EngineToolStatus {
                        kind: kind.into(),
                        available: true,
                        source: "bundled".into(),
                        version: Some(ver.clone()),
                        path: Some(bundled.display().to_string()),
                        detail: format!("软件随包内置 · {ver}"),
                    });
                    continue;
                }
            }
            if let Some(found) = find_in_path(exe) {
                if let Some(ver) = probe_binary_version(&found, kind) {
                    out.push(EngineToolStatus {
                        kind: kind.into(),
                        available: true,
                        source: "system".into(),
                        version: Some(ver.clone()),
                        path: Some(found.display().to_string()),
                        detail: format!("系统环境已就绪 · {ver}"),
                    });
                    continue;
                }
            }
            if kind == "biodl-fetch" {
                out.push(EngineToolStatus {
                    kind: kind.into(),
                    available: true,
                    source: "builtin".into(),
                    version: Some("v0.1.0 (内置)".into()),
                    path: None,
                    detail: "软件已内置高速多分段传输与局部坏块修复能力，亦可下载/指定独立 biodl-fetch".into(),
                });
                continue;
            }
            if kind == "biodl-browser" {
                out.push(EngineToolStatus {
                    kind: kind.into(),
                    available: false,
                    source: "missing".into(),
                    version: None,
                    path: None,
                    detail: "可选独立真实浏览器插件（不占安装包体积），点击右侧「下载」经软件内免流量高速下载并安装".into(),
                });
                continue;
            }
            out.push(EngineToolStatus {
                kind: kind.into(),
                available: false,
                source: "missing".into(),
                version: None,
                path: None,
                detail: format!("未检测到本机 {exe}，可点击右侧「下载」获取或「选择」指定路径"),
            });
        }
        Ok(out)
    })
    .await
    .map_err(|_| "组件状态检测中断".to_string())?
}

fn find_installed_plugin_binary(plugins_root: &Path, kind: &str, exe: &str) -> Option<PathBuf> {
    let dir = plugins_root.join(kind);
    if !dir.is_dir() {
        return None;
    }
    let names: Vec<String> = if cfg!(windows) {
        vec![format!("{exe}.exe"), exe.to_owned()]
    } else {
        vec![exe.to_owned()]
    };
    let mut stack = vec![dir];
    let mut visited = 0usize;
    while let Some(cur) = stack.pop() {
        visited += 1;
        if visited > 128 {
            break;
        }
        let Ok(entries) = fs::read_dir(&cur) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() {
                if let Some(fname) = path.file_name().and_then(|s| s.to_str()) {
                    if names.iter().any(|n| fname.eq_ignore_ascii_case(n)) {
                        return Some(path);
                    }
                }
            }
        }
    }
    None
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDownloadSpec {
    pub kind: String,
    pub file_name: String,
    pub url: String,
    pub mirror_url: String,
    pub download_dir: String,
    pub auto_install: bool,
}

pub(crate) async fn external_plugin_download_spec_core(
    data_dir: &Path,
    kind: String,
) -> Answer<PluginDownloadSpec> {
    let download_dir = data_dir.join("plugin-downloads");
    fs::create_dir_all(&download_dir).map_err(|_| "无法创建插件下载目录".to_string())?;
    let is_win = cfg!(windows);
    let is_mac_arm64 = cfg!(all(target_os = "macos", target_arch = "aarch64"));
    if !is_win && !is_mac_arm64 && kind != "biodl-fetch" {
        return Err("当前系统架构暂无预编译插件包，请使用「选择」按钮指定系统已安装的程序路径".into());
    }
    let (file_name, url, mirror_url, auto_install) = match (kind.as_str(), is_win) {
        ("biodl-browser", true) => (
            "biodl-browser-v1.0.0-windows-x64.zip",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/biodl-browser-v1.0.0-windows-x64.zip",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/biodl-browser-v1.0.0-windows-x64.zip",
            true,
        ),
        ("biodl-browser", false) => (
            "biodl-browser-v1.0.0-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/biodl-browser-v1.0.0-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/biodl-browser-v1.0.0-macos-arm64.tar.gz",
            true,
        ),
        ("aria2", true) => (
            "aria2-1.37.0-win-64bit-build1.zip",
            "https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip",
            "https://gh-proxy.org/https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip",
            true,
        ),
        ("aria2", false) => (
            "aria2-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/aria2-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/aria2-macos-arm64.tar.gz",
            true,
        ),
        ("axel", true) => (
            "axel-windows-x64.zip",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-windows-x64.zip",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-windows-x64.zip",
            true,
        ),
        ("axel", false) => (
            "axel-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-macos-arm64.tar.gz",
            true,
        ),
        ("biodl-fetch", _) => (
            "biodl-engine-0.1.0.tgz",
            "https://github.com/sandy9707/BioDownloader-Engine/releases/download/v0.1.0/biodl-engine-0.1.0.tgz",
            "https://gh-proxy.org/https://github.com/sandy9707/BioDownloader-Engine/releases/download/v0.1.0/biodl-engine-0.1.0.tgz",
            true,
        ),
        ("curl", true) => (
            "curl-win64-mingw.zip",
            "https://curl.se/windows/latest.cgi?p=win64-mingw.zip",
            "https://curl.se/windows/latest.cgi?p=win64-mingw.zip",
            true,
        ),
        ("curl", false) => (
            "curl-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/curl-macos-arm64.tar.gz",
            "https://biodown-pro.ye.aimeals.cn/downloads/plugins/curl-macos-arm64.tar.gz",
            false,
        ),
        _ => return Err("未知的插件类型".into()),
    };
    Ok(PluginDownloadSpec {
        kind,
        file_name: file_name.into(),
        url: url.into(),
        mirror_url: mirror_url.into(),
        download_dir: download_dir.display().to_string(),
        auto_install,
    })
}

pub(crate) async fn external_install_downloaded_plugin_core(
    data_dir: PathBuf,
    kind: String,
    archive_path: String,
) -> Answer<String> {
    let exe_name = tool_name(&kind)?.to_owned();
    tokio::task::spawn_blocking(move || {
        let src = PathBuf::from(&archive_path);
        if !src.is_file() {
            return Err("下载的插件文件不存在".into());
        }
        let plugins_root = data_dir.join("plugins");
        let target_dir = plugins_root.join(&kind);
        if target_dir.exists() {
            let _ = fs::remove_dir_all(&target_dir);
        }
        fs::create_dir_all(&target_dir).map_err(|_| "无法创建插件安装目录".to_string())?;
        let lower = archive_path.to_ascii_lowercase();
        if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") || lower.ends_with(".tar.bz2") {
            let mut cmd = Command::new("tar");
            cmd.args(["-xf", &archive_path, "-C"])
                .arg(&target_dir)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000);
            }
            let out = cmd.output().map_err(|e| format!("解压插件包失败：{e}"))?;
            if !out.status.success() {
                return Err(format!(
                    "解压插件包失败：{}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
        } else if lower.ends_with(".zip") {
            #[cfg(windows)]
            let status = {
                use std::os::windows::process::CommandExt;
                Command::new("tar")
                    .args(["-xf", &archive_path, "-C"])
                    .arg(&target_dir)
                    .creation_flags(0x0800_0000)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .output()
            };
            #[cfg(not(windows))]
            let status = Command::new("unzip")
                .args(["-o", &archive_path, "-d"])
                .arg(&target_dir)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .output();
            let out = status.map_err(|e| format!("解压 ZIP 插件包失败：{e}"))?;
            if !out.status.success() {
                return Err(format!(
                    "解压 ZIP 插件包失败：{}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ));
            }
        } else {
            let dst = target_dir.join(if cfg!(windows) {
                format!("{exe_name}.exe")
            } else {
                exe_name.clone()
            });
            fs::copy(&src, &dst).map_err(|e| format!("复制插件文件失败：{e}"))?;
        }
        let bin = find_installed_plugin_binary(&plugins_root, &kind, &exe_name)
            .ok_or_else(|| format!("插件包中未找到 {exe_name} 可执行文件"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = fs::metadata(&bin) {
                let mut perm = meta.permissions();
                perm.set_mode(perm.mode() | 0o755);
                let _ = fs::set_permissions(&bin, perm);
            }
        }
        authorize(&database_at(&data_dir)?, &kind, &bin)?;
        Ok(bin.display().to_string())
    })
    .await
    .map_err(|_| "插件安装过程被中断".to_string())?
}

#[cfg(feature = "desktop")]
fn ensure_browser_bridge(app: &tauri::AppHandle) -> Answer<(u16, String)> {
    if let Some(pair) = BROWSER_BRIDGE.get() {
        return Ok(pair.clone());
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("无法启动浏览器回调桥接端口：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取桥接端口失败：{e}"))?
        .port();
    let token = uuid::Uuid::new_v4().to_string();
    let expected = token.clone();
    let handle = app.clone();
    std::thread::Builder::new()
        .name("biodl-browser-bridge".into())
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                while raw.len() < 256 * 1024 {
                    match stream.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            raw.extend_from_slice(&buf[..n]);
                            if let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head = String::from_utf8_lossy(&raw[..split]);
                                let content_len = head
                                    .lines()
                                    .find_map(|l| {
                                        let (k, v) = l.split_once(':')?;
                                        k.trim()
                                            .eq_ignore_ascii_case("content-length")
                                            .then(|| v.trim().parse::<usize>().ok())
                                            .flatten()
                                    })
                                    .unwrap_or(0);
                                if raw.len() >= split + 4 + content_len {
                                    break;
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
                let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
                    let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
                    continue;
                };
                let head = String::from_utf8_lossy(&raw[..split]);
                let auth_ok = head.lines().any(|l| {
                    l.split_once(':').is_some_and(|(k, v)| {
                        k.trim().eq_ignore_ascii_case("x-biodl-token") && v.trim() == expected
                    })
                });
                if !auth_ok {
                    let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
                    continue;
                }
                let body = &raw[split + 4..];
                if let Ok(payload) = serde_json::from_slice::<serde_json::Value>(body) {
                    let _ = handle.emit("browser-enqueue", payload);
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}",
                    );
                } else {
                    let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
                }
            }
        })
        .map_err(|_| "无法创建浏览器桥接线程".to_string())?;
    let _ = BROWSER_BRIDGE.set((port, token.clone()));
    Ok((port, token))
}

#[cfg(feature = "desktop")]
pub(crate) async fn launch_extraction_browser_desktop(
    app: tauri::AppHandle,
    transfers: &std::sync::Arc<crate::transfers::TransferService>,
    theme: Option<String>,
) -> Answer<serde_json::Value> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "应用目录不可用".to_string())?;
    let plugins_root = data_dir.join("plugins");
    let bin = database_at(&data_dir)
        .ok()
        .and_then(|db| binary(&db, "biodl-browser").ok())
        .or_else(|| find_installed_plugin_binary(&plugins_root, "biodl-browser", "biodl-browser"));
    let Some(bin) = bin else {
        return Ok(serde_json::json!({
            "installed": false,
            "message": "「内置浏览器（引导式提取）」为可选扩展插件，请先在插件中心下载安装（加速下载免流量）"
        }));
    };
    let (port, token) = ensure_browser_bridge(&app)?;
    let profile_dir = data_dir.join("browser-profile");
    let _ = fs::create_dir_all(&profile_dir);
    let proxy_url = transfers.route_owner().active_proxy_url();
    let mut cmd = Command::new(&bin);
    cmd.args([
        "--bridge",
        &format!("http://127.0.0.1:{port}/enqueue"),
        "--token",
        &token,
        "--profile",
        &profile_dir.display().to_string(),
        "--theme",
        theme.as_deref().unwrap_or("light"),
    ]);
    if let Some(proxy) = proxy_url.as_deref().filter(|s| !s.is_empty()) {
        cmd.args(["--proxy", proxy]);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(mut guard) = BROWSER_CHILD.lock() {
        if let Some(mut prev) = guard.take() {
            if prev.try_wait().ok().flatten().is_none() {
                let _ = prev.kill();
                let _ = prev.wait();
            }
        }
        let child = cmd
            .spawn()
            .map_err(|e| format!("启动内置浏览器插件失败：{e}"))?;
        *guard = Some(child);
    }
    Ok(serde_json::json!({
        "installed": true,
        "launched": true,
        "proxyActive": proxy_url.is_some(),
        "path": bin.display().to_string(),
    }))
}

pub(crate) fn external_download_url(kind: &str) -> Answer<&'static str> {
    match kind {
        "biodl-browser" => Ok("https://biodown-pro.ye.aimeals.cn/downloads/plugins/"),
        "biodl-fetch" => Ok("https://github.com/sandy9707/BioDownloader-Engine/releases"),
        "aria2" => Ok("https://github.com/aria2/aria2/releases"),
        "axel" => Ok("https://github.com/axel-download-accelerator/axel/releases"),
        "curl" => Ok("https://curl.se/download.html"),
        _ => Err("未知的下载引擎".into()),
    }
}

#[cfg(feature = "desktop")]
pub(crate) async fn external_open_download_desktop(kind: String) -> Answer<String> {
    let url = external_download_url(&kind)?;
    let href = url.to_owned();
    tokio::task::spawn_blocking(move || crate::account_portal::open_validated_url(&href))
        .await
        .map_err(|_| "无法打开下载页".to_string())??;
    Ok(url.into())
}

pub(crate) fn external_stop_core() {
    stop()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires fixture URL and explicitly provided installed executable paths"]
    fn independent_downloads() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE tools(kind TEXT PRIMARY KEY,path TEXT,digest TEXT)")
            .unwrap();
        let dir = PathBuf::from(std::env::var_os("ENGINE_FIXTURE_DIR").unwrap());
        for kind in ["aria2", "axel", "curl"] {
            let bin = std::env::var_os(format!("ENGINE_{}", kind.to_uppercase())).unwrap();
            authorize(&db, kind, Path::new(&bin)).unwrap();
            let request = SubmitRequest {
                url: std::env::var("ENGINE_FIXTURE_URL").unwrap(),
                directory: dir.clone(),
                folder: None,
                name: format!("{kind}.result"),
                size: Some(262144),
                md5: Some(std::env::var("ENGINE_FIXTURE_MD5").unwrap()),
                network_mode: NetworkMode::Direct,
                billing_exempt: false,
            };
            let dest = dir.join(&request.name);
            assert_eq!(run(Path::new(&bin), kind, &request, &dest, 0, None).unwrap(), 262144);
            assert!(run(Path::new(&bin), kind, &request, &dest, 0, None).is_err());
        }
    }
}
