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
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};
type Answer<T> = Result<T, String>;
static CHILD: Mutex<Option<Child>> = Mutex::new(None);
static CANCEL_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static EXITING: AtomicBool = AtomicBool::new(false);
static BUSY: Mutex<()> = Mutex::new(());
fn database(app: &tauri::AppHandle) -> Answer<Connection> {
    let root = app.path().app_data_dir().map_err(|_| "应用目录不可用")?;
    fs::create_dir_all(&root).map_err(|_| "无法创建应用目录")?;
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
        _ => Err("未知的下载引擎".into()),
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
#[tauri::command]
pub async fn external_choose_tool(window: tauri::Window, kind: String) -> Answer<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || {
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
        authorize(&database(window.app_handle())?, &kind, &path)?;
        Ok(Some(path.display().to_string()))
    })
    .await
    .map_err(|_| "选择程序中断")?
}
#[tauri::command]
pub fn external_tool_paths(
    app: tauri::AppHandle,
) -> Answer<std::collections::BTreeMap<String, String>> {
    let db = database(&app)?;
    let mut stmt = db
        .prepare("SELECT kind,path FROM tools")
        .map_err(|_| "无法读取程序路径")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|_| "读取失败")?;
    rows.collect::<Result<_, _>>()
        .map_err(|_| "读取程序路径失败".into())
}
#[tauri::command]
pub fn external_engine_assignments(
    app: tauri::AppHandle,
) -> Answer<std::collections::BTreeMap<String, String>> {
    let db = database(&app)?;
    let mut stmt = db
        .prepare("SELECT slot,engine FROM assignments")
        .map_err(|_| "无法读取引擎分配")?;
    let rows = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|_| "读取引擎分配失败")?;
    rows.collect::<Result<_, _>>()
        .map_err(|_| "读取引擎分配失败".into())
}
#[tauri::command]
pub fn external_set_engine_assignment(
    app: tauri::AppHandle,
    slot: String,
    engine: String,
) -> Answer<()> {
    let valid = match slot.as_str() {
        "http" => matches!(engine.as_str(), "native" | "aria2" | "axel" | "curl"),
        "bio" => matches!(
            engine.as_str(),
            "inherit" | "native" | "aria2" | "axel" | "curl"
        ),
        _ => false,
    };
    if !valid {
        return Err("无效的下载类型或引擎选项".into());
    }
    let db = database(&app)?;
    db.execute(
        "INSERT OR REPLACE INTO assignments(slot,engine) VALUES(?,?)",
        params![slot, engine],
    )
    .map_err(|_| "无法保存引擎分配")?;
    Ok(())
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
struct Stage(PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn run(
    db: &Connection,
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
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("外部直连支持公开 HTTP(S) 静态文件，带签名或授权的链接请使用原生引擎".into());
    }
    let bin = binary(db, kind)?;
    if destination.try_exists().map_err(|_| "目标不可用")? {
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
                "--enable-rpc=false",
                "--follow-torrent=false",
                "--follow-metalink=false",
                "--check-certificate=true",
                "--allow-overwrite=false",
                "--auto-file-renaming=false",
                "--max-tries=2",
                "--timeout=30",
                "--split=8",
                "--max-connection-per-server=8",
            ]);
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
            if let Some(proxy) = effective_proxy {
                cmd.args(["--proxy", proxy]);
            } else {
                cmd.args(["--noproxy", "*"]);
            }
            cmd.args(["--output", "payload", "--", url.as_str()]);
        }
        "biodl-fetch" => {
            cmd.args(["download", url.as_str(), "-o", "payload", "--segments", "6", "--json"]);
            if let Some(proxy) = effective_proxy {
                cmd.args(["--proxy", proxy]);
            }
        }
        "axel" => {
            cmd.args([
                "-N",
                "-n",
                "2",
                "-T",
                "30",
                "-o",
                "payload",
                "--",
                url.as_str(),
            ]);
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
    fs::hard_link(&payload, destination)
        .map_err(|_| "保存失败，目标已存在或文件系统不支持独占发布")?;
    Ok(meta.len())
}
#[tauri::command]
pub async fn external_direct(
    app: tauri::AppHandle,
    kind: String,
    request: SubmitRequest,
    proxy_url: Option<String>,
) -> Answer<u64> {
    let generation = CANCEL_GENERATION.load(Ordering::SeqCst);
    let file = crate::transfers::validate(&request)?;
    if matches!(request.network_mode, NetworkMode::Accelerated)
        && proxy_url.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none()
    {
        return Err("加速模式需要提供统一代理地址".into());
    }
    crate::transfers::prepare_directory(&request).await?;
    tauri::async_runtime::spawn_blocking(move || {
        run(
            &database(&app)?,
            &kind,
            &request,
            Path::new(&file.destination),
            generation,
            proxy_url.as_deref(),
        )
    })
    .await
    .map_err(|_| "下载进程中断")?
}
pub fn shutdown() {
    EXITING.store(true, Ordering::SeqCst);
    stop();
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
#[tauri::command]
pub fn external_stop() {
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
            };
            let dest = dir.join(&request.name);
            assert_eq!(run(&db, kind, &request, &dest, 0, None).unwrap(), 262144);
            assert!(run(&db, kind, &request, &dest, 0, None).is_err());
        }
    }
}
