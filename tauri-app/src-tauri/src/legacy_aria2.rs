//! Explicit single-active aria2 recovery copies. Never a scheduler or a Rust-part importer.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime},
};
use tauri_plugin_dialog::{DialogExt, FilePath};
#[cfg(windows)]
#[path = "legacy_aria2_windows.rs"]
mod windows_backend;
#[cfg(windows)]
use windows_backend::MANIFEST as RESOURCE_MANIFEST;
// Pinned post-relocation, ad-hoc-signed artifacts; never derive trust from a bundled manifest.
#[cfg(not(windows))]
const RESOURCE_MANIFEST: [(&str, u64, &str); 7] = [
    (
        "bin/aria2c",
        3518656,
        "12ac1c99132168a7a9a5a7c966204b28cdb2b5a4897b8fd9e12dd82926ddc2a9",
    ),
    (
        "lib/libcares.2.dylib",
        245216,
        "c55629c4fa12da190d8ce354916982723bf278a28b17d88406ef97ec5482dca8",
    ),
    (
        "lib/libcrypto.3.dylib",
        4853152,
        "9cb7b4d1af51352afe51c4fc717082fbfe15c9ba3375a0df7f9f31c409abf888",
    ),
    (
        "lib/libintl.8.dylib",
        230176,
        "f8ce412cafe550c3a8c598cf70006b4bcbee4a8209801d35ba7458ef2a3e1b2e",
    ),
    (
        "lib/libsqlite3.dylib",
        1294752,
        "e2a2b376f1ddef32aef1c81230d8b396fb83fb58350f8ecf932e40bddd1b79a4",
    ),
    (
        "lib/libssh2.1.dylib",
        284880,
        "5aaf90b41041987765e3a7108aee1d64f91eb5c82964114eab9fc196fcc372ac",
    ),
    (
        "lib/libssl.3.dylib",
        901072,
        "03a7b0e151b03d6914553e0ee21ba64247a83d72c754d75a0d111a2e95641903",
    ),
];
const RESOURCE_UNAVAILABLE: &str =
    "缺少或损坏当前平台固定 aria2 资源；旧任务恢复已停用，原文件和断点保留，其他功能不变";
const OS_UNAVAILABLE: &str = "旧任务恢复需要 macOS 14 或更新版本；当前版本低于 14 或无法可靠识别，已停用此入口。原文件和断点保留，其他功能不变";

fn parse_macos_major(version: &str) -> Option<u32> {
    let parts: Vec<_> = version.trim().split('.').collect();
    if !(2..=3).contains(&parts.len())
        || parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let numbers = parts
        .iter()
        .map(|p| p.parse::<u32>())
        .collect::<std::result::Result<Vec<_>, _>>()
        .ok()?;
    Some(numbers[0])
}
fn system_macos_major() -> Option<u32> {
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return None;
    }
    // Fixed system command/argument, no shell, no caller-controlled version or loader environment.
    let output = Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .env_clear()
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_macos_major(std::str::from_utf8(&output.stdout).ok()?)
}
fn valid_resources(root: &Path) -> bool {
    RESOURCE_MANIFEST.iter().all(|(relative, size, sha)| {
        let path = root.join(relative);
        // Check every component, not only the leaf (including paths whose links resolve in place).
        #[cfg(windows)]
        if windows_backend::path(&path).is_err() {
            return false;
        }
        #[cfg(not(windows))]
        if !path.is_absolute()
            || path
                .ancestors()
                .any(|p| fs::symlink_metadata(p).map_or(true, |m| m.file_type().is_symlink()))
        {
            return false;
        }
        let Ok(mut file) = open_regular(&path) else {
            return false;
        };
        let Ok(before) = stamp(&file) else {
            return false;
        };
        if before.len != *size {
            return false;
        }
        let mut hash = Sha256::new();
        let mut buffer = [0; 65536];
        let mut read = 0u64;
        loop {
            let Ok(n) = file.read(&mut buffer) else {
                return false;
            };
            if n == 0 {
                break;
            }
            read += n as u64;
            if read > *size {
                return false;
            }
            hash.update(&buffer[..n]);
        }
        if read != *size {
            return false;
        }
        format!("{:x}", hash.finalize()) == *sha
            && stamp(&file).is_ok_and(|after| after == before)
            && open_regular(&path)
                .and_then(|f| stamp(&f))
                .is_ok_and(|after| after == before)
    })
}
pub(crate) fn verify_bundled_binary(root: &Path) -> bool {
    recovery_binary(Some(root), system_macos_major()).is_ok()
}

fn recovery_binary(
    resources: Option<&Path>,
    major: Option<u32>,
) -> std::result::Result<PathBuf, &'static str> {
    // Windows x64/MSVC localhost copy/cancel/resume passed; resources still fail closed.
    let supported = cfg!(all(
        target_os = "windows",
        target_arch = "x86_64",
        target_env = "msvc"
    )) || (cfg!(all(target_os = "macos", target_arch = "aarch64"))
        && major.is_some_and(|v| v >= 14));
    if !supported {
        return Err(OS_UNAVAILABLE);
    }
    let root = resources.ok_or(RESOURCE_UNAVAILABLE)?.join("legacy-aria2");
    if !valid_resources(&root) {
        return Err(RESOURCE_UNAVAILABLE);
    }
    Ok(root.join(if cfg!(windows) {
        "aria2c.exe"
    } else {
        "bin/aria2c"
    }))
}
fn clear_child_injection(cmd: &mut Command) {
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_lowercase();
        if name.starts_with("dyld_")
            || [
                "http_proxy",
                "https_proxy",
                "ftp_proxy",
                "all_proxy",
                "no_proxy",
            ]
            .contains(&name.as_str())
        {
            cmd.env_remove(key);
        }
    }
}
const LIMIT: u64 = 1024 * 1024;
type Result<T> = std::result::Result<T, String>;
fn error() -> String {
    "旧任务不满足安全恢复条件；原文件和断点未修改。仅支持有强 ETag 的 guarded aria2 HTTP(S) 任务"
        .into()
}
fn digest(b: &[u8]) -> String {
    format!("{:x}", Sha256::digest(b))
}
fn side(p: &Path, suffix: &str) -> PathBuf {
    PathBuf::from(format!("{}{suffix}", p.to_string_lossy()))
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Identity {
    etag: Option<String>,
    modified: Option<String>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sample {
    length: u64,
    sha256: String,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    data: String,
    sha256: String,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Guard {
    version: u32,
    engine: String,
    source_key: String,
    completed: bool,
    size: u64,
    identity: Identity,
    samples: BTreeMap<String, Sample>,
    resume: Option<Backup>,
    verification: Option<serde_json::Value>,
}
#[derive(Clone, Debug, PartialEq)]
struct Stamp {
    len: u64,
    modified: SystemTime,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    file_id: (u32, u32, u32),
}
fn stamp(f: &File) -> Result<Stamp> {
    let m = f.metadata().map_err(|_| error())?;
    if !m.is_file() {
        return Err(error());
    }
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    Ok(Stamp {
        len: m.len(),
        modified: m.modified().map_err(|_| error())?,
        #[cfg(unix)]
        dev: m.dev(),
        #[cfg(unix)]
        ino: m.ino(),
        #[cfg(windows)]
        file_id: windows_backend::identity(f)?,
    })
}
#[cfg(windows)]
fn open_regular(p: &Path) -> Result<File> {
    windows_backend::read(p, false)
}
#[cfg(not(windows))]
fn open_regular(p: &Path) -> Result<File> {
    if !p.is_absolute() || p.canonicalize().map_err(|_| error())? != p {
        return Err(error());
    }
    let mut o = OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        o.custom_flags(libc::O_NOFOLLOW);
    }
    let f = o.open(p).map_err(|_| error())?;
    stamp(&f)?;
    Ok(f)
}
fn small(p: &Path) -> Result<Vec<u8>> {
    let f = open_regular(p)?;
    if stamp(&f)?.len > LIMIT {
        return Err(error());
    }
    let mut b = Vec::new();
    f.take(LIMIT + 1).read_to_end(&mut b).map_err(|_| error())?;
    if b.len() as u64 > LIMIT {
        return Err(error());
    }
    Ok(b)
}
// Same native aria2 1.x control layout as the old JS guard. No path/gid fields.
fn checkpoint(b: &[u8], size: u64) -> Result<(u64, Vec<(u64, u64)>)> {
    fn take<'a>(b: &'a [u8], o: &mut usize, n: usize) -> Result<&'a [u8]> {
        let end = o.checked_add(n).ok_or_else(error)?;
        let s = b.get(*o..end).ok_or_else(error)?;
        *o = end;
        Ok(s)
    }
    fn u32(b: &[u8], o: &mut usize) -> Result<u32> {
        Ok(u32::from_be_bytes(take(b, o, 4)?.try_into().unwrap()))
    }
    let mut o = 0;
    if take(b, &mut o, 2)? != [0, 1] || u32(b, &mut o)? != 0 || u32(b, &mut o)? != 0 {
        return Err(error());
    }
    let piece = u32(b, &mut o)? as u64;
    let total = u64::from_be_bytes(take(b, &mut o, 8)?.try_into().unwrap());
    take(b, &mut o, 8)?;
    if piece == 0 || total != size || size == 0 {
        return Err(error());
    }
    let count = size.div_ceil(piece);
    let n = u32(b, &mut o)? as usize;
    if n as u64 != count.div_ceil(8) || n > LIMIT as usize {
        return Err(error());
    }
    let bits = take(b, &mut o, n)?;
    let mut ranges = Vec::new();
    let mut done = 0;
    for i in 0..count {
        if bits[(i / 8) as usize] & (0x80 >> (i % 8)) != 0 {
            let end = ((i + 1) * piece).min(size);
            ranges.push((i * piece, end));
            done += end - i * piece;
        }
    }
    let inflight = u32(b, &mut o)? as u64;
    if inflight > count {
        return Err(error());
    }
    let mut seen = std::collections::HashSet::new();
    for _ in 0..inflight {
        let i = u32(b, &mut o)? as u64;
        let len = u32(b, &mut o)? as u64;
        let n = u32(b, &mut o)? as u64;
        if i >= count
            || !seen.insert(i)
            || len != piece.min(size - i * piece)
            || n != len.div_ceil(16384).div_ceil(8)
        {
            return Err(error());
        }
        take(b, &mut o, n as usize)?;
    }
    if o != b.len() {
        return Err(error());
    }
    Ok((done, ranges))
}
fn read_guard(p: &Path) -> Result<Guard> {
    let g: Guard = serde_json::from_slice(&small(p)?).map_err(|_| error())?;
    if g.version != 1
        || g.engine != "aria2"
        || g.completed
        || g.size == 0
        || g.size > 9_007_199_254_740_991
        || g.source_key.len() != 64
        || g.samples.len() > 96
    {
        return Err(error());
    }
    let etag = g.identity.etag.as_deref().ok_or_else(error)?;
    if !etag.starts_with('"')
        || !etag.ends_with('"')
        || etag.len() > 1024
        || etag.chars().any(char::is_control)
    {
        return Err(error());
    }
    // Backup is not used to fabricate a missing native checkpoint.
    if let Some(b) = &g.resume {
        if b.data.len() > LIMIT as usize || b.sha256.len() != 64 {
            return Err(error());
        }
    }
    let _ = &g.verification;
    Ok(g)
}
fn source(g: &Guard, url: &str) -> Result<()> {
    let u = url::Url::parse(url).map_err(|_| error())?;
    if !["http", "https"].contains(&u.scheme())
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || url.len() > 16384
        || digest(url.as_bytes()) != g.source_key
    {
        return Err("原 URL 与旧任务 sourceKey 不一致；未开始下载".into());
    }
    Ok(())
}
#[derive(Clone)]
struct Selection {
    id: String,
    data: PathBuf,
    target: PathBuf,
    guard: Guard,
    stamps: Vec<Stamp>,
    metadata: Vec<u8>,
    control: Vec<u8>,
}
fn inspect(metadata: &Path, target: &Path) -> Result<Selection> {
    let raw = metadata
        .to_str()
        .and_then(|s| s.strip_suffix(".biodl.json"))
        .ok_or_else(error)?;
    let data = PathBuf::from(raw);
    let g = read_guard(metadata)?;
    if [".st", ".biodl-part", ".biodl-journal"]
        .iter()
        .any(|s| side(&data, s).exists())
    {
        return Err(error());
    }
    #[cfg(windows)]
    windows_backend::path(target)?;
    #[cfg(not(windows))]
    if target.canonicalize().map_err(|_| error())? != target {
        return Err(error());
    }
    if !target.is_dir() {
        return Err(error());
    }
    let control = small(&side(&data, ".aria2"))?;
    checkpoint(&control, g.size)?;
    let stamps = [data.clone(), side(&data, ".aria2"), metadata.to_path_buf()]
        .iter()
        .map(|p| stamp(&open_regular(p)?))
        .collect::<Result<Vec<_>>>()?;
    if stamps[0].len > g.size || stamps[0].len == 0 {
        return Err(error());
    }
    Ok(Selection {
        id: uuid::Uuid::new_v4().to_string(),
        data,
        target: target.to_path_buf(),
        guard: g,
        stamps,
        metadata: small(metadata)?,
        control,
    })
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Row {
    id: String,
    name: String,
    destination: PathBuf,
    state: String,
    bytes: u64,
    total: u64,
    message: String,
    #[serde(default)]
    can_resume: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    selection_id: String,
    name: String,
    size: u64,
    required_space: u64,
    target: PathBuf,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    available: bool,
    reason: String,
    active: bool,
    rows: Vec<Row>,
}
struct State {
    selection: Option<Selection>,
    rows: Vec<Row>,
    active: Option<(String, Arc<AtomicBool>)>,
    fault: bool,
}
pub struct Owner {
    root: PathBuf,
    binary: Option<PathBuf>,
    unavailable_reason: &'static str,
    state: Mutex<State>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    #[cfg(windows)]
    runtime: Mutex<Option<windows_backend::Runtime>>,
}
// Own the actual Child handle through every return/unwind; never kill by process name.
struct OwnedChild(std::process::Child);
impl Drop for OwnedChild {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}
fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = side(path, &format!(".{}.tmp", uuid::Uuid::new_v4()));
    #[cfg(windows)]
    let mut f = windows_backend::create_file(&tmp)?;
    #[cfg(not(windows))]
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|_| error())?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|_| error())?;
    fs::rename(tmp, path).map_err(|_| error())?;
    #[cfg(unix)]
    File::open(path.parent().unwrap())
        .and_then(|f| f.sync_all())
        .map_err(|_| error())?;
    Ok(())
}
impl Owner {
    pub fn open(root: &Path, resources: Option<&Path>) -> Result<Arc<Self>> {
        Self::open_with_major(root, resources, system_macos_major())
    }
    // Internal seam for deterministic OS rejection tests, never exposed via IPC/environment.
    fn open_with_major(
        root: &Path,
        resources: Option<&Path>,
        major: Option<u32>,
    ) -> Result<Arc<Self>> {
        let dir = root.join("legacy-aria2-copies");
        #[cfg(windows)]
        windows_backend::private(&dir)?;
        #[cfg(not(windows))]
        fs::create_dir_all(&dir).map_err(|_| error())?;
        let checked = recovery_binary(resources, major);
        let unavailable_reason = checked
            .as_ref()
            .err()
            .copied()
            .unwrap_or(RESOURCE_UNAVAILABLE);
        let binary = checked.ok();
        let records = dir.join("records.json");
        let mut rows: Vec<Row> = if records.exists() {
            serde_json::from_slice(&small(&records)?).map_err(|_| error())?
        } else {
            vec![]
        };
        for r in &mut rows {
            if ["copying", "running", "checking"].contains(&r.state.as_str()) {
                r.state = "paused".into();
                r.message = "应用已重启；需重供原 URL 并明确继续，不自动启动".into();
            }
        }
        let owner = Arc::new(Self {
            root: dir,
            binary,
            unavailable_reason,
            state: Mutex::new(State {
                selection: None,
                rows,
                active: None,
                fault: false,
            }),
            worker: Mutex::new(None),
            #[cfg(windows)]
            runtime: Mutex::new(None),
        });
        {
            let s = owner.state.lock().unwrap();
            owner.save(&s)?;
        }
        Ok(owner)
    }
    fn valid_binary(p: &Path) -> bool {
        #[cfg(windows)]
        let resources = p.parent().and_then(Path::parent);
        #[cfg(not(windows))]
        let resources = p.parent().and_then(Path::parent).and_then(Path::parent);
        recovery_binary(resources, system_macos_major()).is_ok_and(|binary| binary == p)
    }
    fn save(&self, s: &State) -> Result<()> {
        atomic(
            &self.root.join("records.json"),
            &serde_json::to_vec(&s.rows).map_err(|_| error())?,
        )
    }
    pub fn shutdown(&self) {
        let cancel = self
            .state
            .lock()
            .unwrap()
            .active
            .as_ref()
            .map(|(_, c)| c.clone());
        if let Some(c) = cancel {
            c.store(true, Ordering::SeqCst);
        }
        if let Some(w) = self.worker.lock().unwrap().take() {
            let _ = w.join();
        }
        #[cfg(windows)]
        {
            self.runtime.lock().unwrap().take();
        }
    }
    fn status(&self) -> Status {
        let s = self.state.lock().unwrap();
        Status {
            available: self.binary.is_some() && !s.fault,
            reason: if s.fault {
                "恢复记录保存失败；已停止新操作"
            } else if self.binary.is_none() {
                self.unavailable_reason
            } else {
                "只恢复 guarded aria2 HTTP(S) 副本；直连不使用应用代理，不扣流量"
            }
            .into(),
            active: s.active.is_some(),
            rows: s.rows.clone(),
        }
    }
    fn update(&self, id: &str, state: &str, bytes: u64, message: &str) -> Result<()> {
        let mut s = self.state.lock().unwrap();
        let r = s.rows.iter_mut().find(|r| r.id == id).ok_or_else(error)?;
        r.state = state.into();
        r.bytes = bytes;
        r.message = message.into();
        r.can_resume = small(&side(&r.destination, ".copy-verified"))
            .is_ok_and(|b| b == b"verified-copy-v1")
            && side(&r.destination, ".aria2").is_file()
            && state != "completed";
        if let Err(e) = self.save(&s) {
            s.fault = true;
            return Err(e);
        }
        Ok(())
    }
    fn cancel(&self, id: &str) -> Result<()> {
        let s = self.state.lock().unwrap();
        if let Some((active, c)) = &s.active {
            if active == id {
                c.store(true, Ordering::SeqCst);
                return Ok(());
            }
        }
        Err("任务当前未运行".into())
    }
}
fn small_binary_hash(p: &Path) -> Option<String> {
    let mut f = open_regular(p).ok()?;
    let mut h = Sha256::new();
    let mut b = [0; 65536];
    loop {
        let n = f.read(&mut b).ok()?;
        if n == 0 {
            break;
        }
        h.update(&b[..n]);
    }
    Some(format!("{:x}", h.finalize()))
}
fn cancelled(c: &AtomicBool) -> Result<()> {
    if c.load(Ordering::SeqCst) {
        Err("已停止；原件与恢复副本保留".into())
    } else {
        Ok(())
    }
}
#[tauri::command]
pub fn legacy_aria2_status(owner: tauri::State<'_, Arc<Owner>>) -> Status {
    owner.status()
}
#[tauri::command]
pub fn cancel_legacy_aria2(owner: tauri::State<'_, Arc<Owner>>, id: String) -> Result<()> {
    owner.cancel(&id)
}
#[tauri::command]
pub async fn choose_legacy_aria2(
    window: tauri::WebviewWindow,
    owner: tauri::State<'_, Arc<Owner>>,
) -> Result<Option<Preview>> {
    if window.label() != "main" || !owner.status().available || owner.status().active {
        return Err(error());
    }
    let owner = owner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(FilePath::Path(p)) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择单个旧任务 .biodl.json（原件只读）")
            .add_filter("旧任务 metadata", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let Some(FilePath::Path(target)) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("选择恢复副本的新目标目录")
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let selection = inspect(&p, &target)?;
        let preview = Preview {
            selection_id: selection.id.clone(),
            name: selection.data.file_name().unwrap().to_string_lossy().into(),
            size: selection.guard.size,
            required_space: selection.guard.size.saturating_add(2 * LIMIT),
            target,
        };
        let mut s = owner.state.lock().unwrap();
        if s.active.is_some() {
            return Err(error());
        }
        s.selection = Some(selection);
        Ok(Some(preview))
    })
    .await
    .map_err(|_| error())?
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Start {
    selection_id: Option<String>,
    resume_id: Option<String>,
    url: String,
    acknowledge_copy: bool,
    old_application_stopped: bool,
}
#[tauri::command]
pub fn start_legacy_aria2(owner: tauri::State<'_, Arc<Owner>>, request: Start) -> Result<String> {
    owner.start(request)
}
impl Owner {
    fn start(self: &Arc<Self>, request: Start) -> Result<String> {
        if !request.acknowledge_copy
            || !request.old_application_stopped
            || self.binary.as_ref().is_none_or(|p| !Self::valid_binary(p))
        {
            return Err(error());
        }
        let mut s = self.state.lock().unwrap();
        if s.active.is_some() || s.fault {
            return Err("已有一个恢复副本正在处理，或记录存储故障".into());
        }
        let (selection, row, is_copy) = if let Some(id) = request.resume_id {
            if request.selection_id.is_some() {
                return Err(error());
            }
            let row = s
                .rows
                .iter()
                .find(|r| r.id == id && ["paused", "failed"].contains(&r.state.as_str()))
                .cloned()
                .ok_or_else(error)?;
            if small(&side(&row.destination, ".copy-verified"))? != b"verified-copy-v1" {
                return Err("复制尚未完整验证；请重新选择原任务建立新副本，当前副本保留".into());
            }
            let selection = inspect(
                &side(&row.destination, ".biodl.json"),
                row.destination.parent().ok_or_else(error)?,
            )?;
            (selection, row, false)
        } else {
            let selection = s
                .selection
                .take()
                .filter(|p| Some(&p.id) == request.selection_id.as_ref())
                .ok_or_else(error)?;
            let id = uuid::Uuid::new_v4().to_string();
            let name = selection
                .data
                .file_name()
                .unwrap()
                .to_string_lossy()
                .to_string();
            let destination = selection
                .target
                .join(format!("biodl-recovery-{id}"))
                .join(&name);
            let row = Row {
                id,
                name,
                destination,
                state: "copying".into(),
                bytes: 0,
                total: selection.guard.size,
                message: "正在验证并复制原任务；可取消，原件保留".into(),
                can_resume: false,
            };
            (selection, row, true)
        };
        source(&selection.guard, &request.url)?;
        if is_copy
            && fs2::available_space(&selection.target).map_err(|_| error())?
                < selection.guard.size.saturating_add(2 * LIMIT)
        {
            return Err("目标可用空间不足；尚未复制".into());
        }
        let id = row.id.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        if is_copy {
            s.rows.push(row.clone());
        }
        s.active = Some((id.clone(), cancel.clone()));
        if let Err(e) = self.save(&s) {
            s.active = None;
            s.fault = true;
            return Err(e);
        }
        drop(s);
        let this = self.clone();
        let worker = std::thread::spawn(move || {
            let result = this.execute(&selection, &row, &request.url, is_copy, &cancel);
            if let Err(e) = result {
                let state = if cancel.load(Ordering::SeqCst) {
                    "paused"
                } else {
                    "failed"
                };
                let _ = this.update(&row.id, state, 0, &e);
            }
            this.state.lock().unwrap().active = None;
        });
        if let Some(old) = self.worker.lock().unwrap().replace(worker) {
            let _ = old.join();
        }
        Ok(id)
    }
    fn execute(
        &self,
        selection: &Selection,
        row: &Row,
        url: &str,
        is_copy: bool,
        cancel: &AtomicBool,
    ) -> Result<()> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| error())?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(20))
            .build()
            .map_err(|_| error())?;
        let g = &selection.guard;
        // Validate source before copying gigabytes; no GET without explicit Start.
        rt.block_on(remote(&client, url, g, 0, 0))?;
        cancelled(cancel)?;
        validate_samples(
            &rt,
            &client,
            url,
            g,
            &selection.data,
            &selection.control,
            cancel,
        )?;
        if is_copy {
            copy_selection(selection, &row.destination, cancel)
                .map_err(|e| format!("复制验证：{e}"))?;
        }
        cancelled(cancel)?;
        validate_samples(
            &rt,
            &client,
            url,
            g,
            &row.destination,
            &selection.control,
            cancel,
        )
        .map_err(|e| format!("副本验证：{e}"))?;
        if is_copy {
            atomic(
                &side(&row.destination, ".copy-verified"),
                b"verified-copy-v1",
            )?;
        }
        self.update(
            &row.id,
            "running",
            checkpoint(&selection.control, g.size)?.0,
            "原 aria2 正在续传恢复副本；原件保留",
        )?;
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|_| error())?;
        listener.set_nonblocking(true).map_err(|_| error())?;
        let route = format!("/{}/data", uuid::Uuid::new_v4());
        let endpoint = format!(
            "http://127.0.0.1:{}{route}",
            listener.local_addr().map_err(|_| error())?.port()
        );
        let source_binary = self.binary.as_ref().ok_or_else(error)?;
        if !Self::valid_binary(source_binary) {
            return Err(RESOURCE_UNAVAILABLE.into());
        }
        #[cfg(windows)]
        let runtime = {
            let mut guard = self.runtime.lock().map_err(|_| error())?;
            if guard.is_none() {
                let bytes: u64 = RESOURCE_MANIFEST.iter().map(|(_, n, _)| *n).sum();
                if fs2::available_space(&self.root).map_err(|_| error())? < bytes + 2 * LIMIT {
                    return Err("运行资源副本空间不足".into());
                }
                *guard = Some(windows_backend::Runtime::prepare(
                    &self.root,
                    source_binary.parent().ok_or_else(error)?,
                )?);
            }
            guard
        };
        #[cfg(windows)]
        let binary = &runtime.as_ref().ok_or_else(error)?.binary;
        #[cfg(not(windows))]
        let binary = source_binary;
        let mut cmd = Command::new(binary);
        cmd.args([
            "--no-conf=true",
            "--no-netrc=true",
            "--disable-ipv6=true",
            "--continue=true",
            "--always-resume=true",
            "--auto-save-interval=1",
            "--auto-file-renaming=false",
            "--allow-overwrite=false",
            "--file-allocation=none",
            "--follow-torrent=false",
            "--follow-metalink=false",
            "--enable-rpc=false",
            "--max-tries=1",
            "--split=1",
            "--max-connection-per-server=1",
            "--connect-timeout=10",
            "--timeout=25",
            "--all-proxy=",
            "--http-proxy=",
            "--https-proxy=",
            "--ftp-proxy=",
            "--no-proxy=",
            "--check-integrity=false",
            "--console-log-level=error",
            "--download-result=hide",
        ])
        .arg(format!(
            "--dir={}",
            row.destination.parent().unwrap().display()
        ))
        .arg(format!("--out={}", row.name))
        .arg(endpoint)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        #[cfg(windows)]
        windows_backend::configure(&mut cmd, binary)?;
        #[cfg(not(windows))]
        clear_child_injection(&mut cmd);
        // Recheck the entire loader closure immediately before the only aria2 spawn.
        #[cfg(windows)]
        if !runtime.as_ref().ok_or_else(error)?.valid() {
            return Err(RESOURCE_UNAVAILABLE.into());
        }
        #[cfg(not(windows))]
        if !Self::valid_binary(binary) {
            return Err(RESOURCE_UNAVAILABLE.into());
        }
        let mut owned_child = OwnedChild(
            cmd.spawn()
                .map_err(|_| "已核验 aria2 无法启动；恢复副本保留".to_string())?,
        );
        let child = &mut owned_child.0;
        #[cfg(all(windows, test))]
        windows_backend::test_child_modules(child, binary)?;
        let mut requests = 0u32;
        let outcome = (|| -> Result<()> {
            loop {
                cancelled(cancel)?;
                if let Some(status) = child.try_wait().map_err(|_| error())? {
                    if !status.success() {
                        return Err("aria2 未成功完成；恢复副本和断点保留".into());
                    }
                    break;
                }
                match listener.accept() {
                    Ok((stream, _)) => {
                        requests += 1;
                        if requests > 256 {
                            return Err("aria2 请求次数超过本次恢复上限；副本保留".into());
                        }
                        serve(stream, &route, &rt, &client, url, g, cancel, || {
                            if let Ok(b) = small(&side(&row.destination, ".aria2")) {
                                if let Ok((done, _)) = checkpoint(&b, g.size) {
                                    self.update(
                                        &row.id,
                                        "running",
                                        done,
                                        "原 aria2 正在续传恢复副本（完整分片进度）",
                                    )?;
                                }
                            }
                            Ok(())
                        })
                        .map_err(|e| format!("分段网关：{e}"))?;
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(50))
                    }
                    Err(_) => return Err(error()),
                }
                if let Ok(b) = small(&side(&row.destination, ".aria2")) {
                    if let Ok((done, _)) = checkpoint(&b, g.size) {
                        self.update(
                            &row.id,
                            "running",
                            done,
                            "原 aria2 正在续传恢复副本（仅完整分片进度）",
                        )?;
                    }
                }
            }
            Ok(())
        })();
        if outcome.is_err() {
            let _ = child.kill();
        }
        let _ = child.wait();
        outcome?;
        self.update(
            &row.id,
            "checking",
            g.size,
            "正在检查长度、源版本和文件抽样；不冒称全文核验",
        )?;
        if side(&row.destination, ".aria2").exists()
            || stamp(&open_regular(&row.destination)?)?.len != g.size
        {
            return Err(error());
        }
        rt.block_on(remote(&client, url, g, 0, 0))?;
        let mut f = open_regular(&row.destination)?;
        for (start, len) in windows(g.size) {
            cancelled(cancel)?;
            let expected = rt.block_on(remote(&client, url, g, start, start + len - 1))?;
            let mut bytes = vec![0; len as usize];
            f.seek(SeekFrom::Start(start))
                .and_then(|_| f.read_exact(&mut bytes))
                .map_err(|_| error())?;
            if expected != bytes {
                return Err(error());
            }
        }
        self.update(
            &row.id,
            "completed",
            g.size,
            "恢复副本已完成，长度及源版本/抽样通过；未做参考 MD5 全文核验。原件保留",
        )
    }
}
fn copy_selection(s: &Selection, dest: &Path, cancel: &AtomicBool) -> Result<()> {
    let paths = [
        s.data.clone(),
        side(&s.data, ".aria2"),
        side(&s.data, ".biodl.json"),
    ];
    let mut files = paths
        .iter()
        .map(|p| {
            #[cfg(windows)]
            {
                windows_backend::read(p, true)
            }
            #[cfg(not(windows))]
            {
                open_regular(p)
            }
        })
        .collect::<Result<Vec<_>>>()?;
    for (f, old) in files.iter().zip(&s.stamps) {
        if stamp(f)? != *old {
            return Err("旧任务仍在写入或已变化；请退出旧应用后重新选择".into());
        }
    }
    if small(&paths[1])? != s.control || small(&paths[2])? != s.metadata {
        return Err(error());
    }
    #[cfg(windows)]
    windows_backend::new_private(dest.parent().ok_or_else(error)?)?;
    #[cfg(not(windows))]
    fs::create_dir(dest.parent().unwrap()).map_err(|_| error())?;
    for (i, f) in files.iter_mut().enumerate() {
        let p = match i {
            0 => dest.to_path_buf(),
            1 => side(dest, ".aria2"),
            _ => side(dest, ".biodl.json"),
        };
        #[cfg(windows)]
        let mut out = windows_backend::create_file(&p)?;
        #[cfg(not(windows))]
        let mut out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(p)
            .map_err(|_| error())?;
        let mut hash = Sha256::new();
        let mut b = [0; 1024 * 1024];
        loop {
            cancelled(cancel)?;
            let n = f.read(&mut b).map_err(|_| error())?;
            if n == 0 {
                break;
            }
            hash.update(&b[..n]);
            out.write_all(&b[..n]).map_err(|_| error())?;
        }
        out.sync_all().map_err(|_| error())?;
        let copied = match i {
            0 => dest.to_path_buf(),
            1 => side(dest, ".aria2"),
            _ => side(dest, ".biodl.json"),
        };
        let mut verify = open_regular(&copied)?;
        let mut check = Sha256::new();
        loop {
            cancelled(cancel)?;
            let n = verify.read(&mut b).map_err(|_| error())?;
            if n == 0 {
                break;
            }
            check.update(&b[..n]);
        }
        if hash.finalize() != check.finalize() {
            return Err("恢复副本逐字节摘要不一致；副本保留但不可续传".into());
        }
    }
    for ((f, p), old) in files.iter().zip(&paths).zip(&s.stamps) {
        if stamp(f)? != *old || stamp(&open_regular(p)?)? != *old {
            return Err("复制期间旧任务发生变化；不会启动恢复，原件与未验证副本保留".into());
        }
    }
    if small(&paths[1])? != s.control || small(&paths[2])? != s.metadata {
        return Err("复制后原控制文件或 metadata 改变".into());
    }
    Ok(())
}
fn windows(size: u64) -> Vec<(u64, u64)> {
    if size <= 4096 * 32 {
        return vec![(0, size)];
    }
    (0..32).map(|i| ((size - 4096) * i / 31, 4096)).collect()
}
fn validate_samples(
    rt: &tokio::runtime::Runtime,
    client: &reqwest::Client,
    url: &str,
    g: &Guard,
    data: &Path,
    control: &[u8],
    cancel: &AtomicBool,
) -> Result<()> {
    let (_, complete) = checkpoint(control, g.size)?;
    let mut f = open_regular(data)?;
    let before = stamp(&f)?;
    let mut samples = windows(g.size);
    for &(start, end) in complete.iter().take(32) {
        samples.push((start, (end - start).min(4096)));
    }
    for (offset, s) in &g.samples {
        let start = offset.parse::<u64>().map_err(|_| error())?;
        if s.length == 0
            || s.length > 131072
            || start.checked_add(s.length).is_none_or(|v| v > g.size)
            || s.sha256.len() != 64
        {
            return Err(error());
        }
        let mut b = vec![0; s.length as usize];
        f.seek(SeekFrom::Start(start))
            .and_then(|_| f.read_exact(&mut b))
            .map_err(|_| error())?;
        if digest(&b) != s.sha256 {
            return Err("旧 guard 抽样与原数据不一致；未启动恢复".into());
        }
    }
    let mut checked = 0;
    for (start, len) in samples {
        if !complete
            .iter()
            .any(|&(a, b)| start >= a && start + len <= b)
        {
            continue;
        }
        cancelled(cancel)?;
        let expected = rt.block_on(remote(client, url, g, start, start + len - 1))?;
        let mut b = vec![0; len as usize];
        f.seek(SeekFrom::Start(start))
            .and_then(|_| f.read_exact(&mut b))
            .map_err(|_| error())?;
        if b != expected {
            return Err("原已完成分片与源文件不一致；未启动恢复".into());
        }
        checked += 1;
    }
    if checked == 0 || stamp(&f)? != before {
        return Err("没有可验证的完整 aria2 分片，或数据仍在变化；不能安全恢复".into());
    }
    Ok(())
}
// Never format reqwest's Display/source: it may carry the caller's full URL.
fn request_error(e: &reqwest::Error, stage: &str, start: u64, end: u64, received: u64) -> String {
    format!("原来源请求失败；未改用其他来源 [stage={stage} connect={} timeout={} request={} body={} decode={} status={} range_bytes={} received={received}]",
        e.is_connect(), e.is_timeout(), e.is_request(), e.is_body(), e.is_decode(),
        e.status().map(|s| s.as_u16()).unwrap_or(0), end.saturating_sub(start).saturating_add(1))
}
async fn response(
    client: &reqwest::Client,
    url: &str,
    g: &Guard,
    start: u64,
    end: u64,
) -> Result<reqwest::Response> {
    let r = client
        .get(url)
        .header("Range", format!("bytes={start}-{end}"))
        .header("Accept-Encoding", "identity")
        .header("If-Range", g.identity.etag.as_ref().unwrap())
        .send()
        .await
        .map_err(|e| request_error(&e, "send", start, end, 0))?;
    let h = r.headers();
    let get = |key: &str| h.get(key).and_then(|v| v.to_str().ok());
    let range = format!("bytes {start}-{end}/{}", g.size);
    if r.status() != 206
        || get("content-range") != Some(range.as_str())
        || get("etag") != g.identity.etag.as_deref()
        || g.identity
            .modified
            .as_deref()
            .is_some_and(|m| get("last-modified") != Some(m))
        || get("content-encoding").is_some_and(|v| v != "identity")
        || get("content-length").is_some_and(|v| v.parse::<u64>().ok() != Some(end - start + 1))
    {
        return Err("源版本或 Range 响应不符；禁止混合续传".into());
    }
    Ok(r)
}
async fn remote(
    client: &reqwest::Client,
    url: &str,
    g: &Guard,
    start: u64,
    end: u64,
) -> Result<Vec<u8>> {
    let mut r = response(client, url, g, start, end).await?;
    let mut out = Vec::new();
    while let Some(b) = r
        .chunk()
        .await
        .map_err(|e| request_error(&e, "body", start, end, out.len() as u64))?
    {
        if out.len() as u64 + b.len() as u64 > end - start + 1 {
            return Err(error());
        }
        out.extend_from_slice(&b);
    }
    if out.len() as u64 != end - start + 1 {
        return Err(error());
    }
    Ok(out)
}
fn serve(
    mut stream: TcpStream,
    route: &str,
    rt: &tokio::runtime::Runtime,
    client: &reqwest::Client,
    url: &str,
    g: &Guard,
    cancel: &AtomicBool,
    mut progress: impl FnMut() -> Result<()>,
) -> Result<()> {
    // The accept loop is nonblocking, but this bounded request handler is synchronous.
    stream.set_nonblocking(false).map_err(|_| error())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|_| error())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|_| error())?;
    let mut header = Vec::new();
    let mut b = [0; 1];
    while !header.ends_with(b"\r\n\r\n") {
        cancelled(cancel)?;
        if header.len() >= 16384 {
            return Err(error());
        }
        stream.read_exact(&mut b).map_err(|_| error())?;
        header.push(b[0]);
    }
    let text = std::str::from_utf8(&header).map_err(|_| error())?;
    #[cfg(test)]
    eprintln!(
        "aria2 loopback request method={}, range={:?}",
        text.split_whitespace().next().unwrap_or("?"),
        text.lines()
            .find(|l| l.to_lowercase().starts_with("range:"))
    );
    let mut lines = text.split("\r\n");
    let first = lines.next().unwrap_or("");
    let parts = first.split_whitespace().collect::<Vec<_>>();
    if parts.len() != 3 || parts[1] != route || !["GET", "HEAD"].contains(&parts[0]) {
        return Err(error());
    }
    let mut start = 0;
    let mut end = g.size - 1;
    let mut ranged = false;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("range") {
                if ranged {
                    return Err(error());
                }
                ranged = true;
                let (a, b) = v
                    .trim()
                    .strip_prefix("bytes=")
                    .and_then(|s| s.split_once('-'))
                    .ok_or_else(error)?;
                start = a.parse().map_err(|_| error())?;
                if !b.is_empty() {
                    end = b.parse().map_err(|_| error())?;
                }
            }
        }
    }
    if start > end || end >= g.size {
        return Err(error());
    }
    if parts[0] == "HEAD" {
        write!(stream,"HTTP/1.1 200 OK\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",g.size).map_err(|_|error())?;
        return Ok(());
    }
    rt.block_on(async {let mut r=response(client,url,g,start,end).await?;
        write!(stream,"HTTP/1.1 {}\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",if ranged{"206 Partial Content"}else{"200 OK"},end-start+1,g.size).map_err(|_|error())?;
        let mut last=std::time::Instant::now();let mut n=0u64;while let Some(b)=r.chunk().await.map_err(|_|error())?{cancelled(cancel)?;if last.elapsed()>=Duration::from_secs(1){progress()?;last=std::time::Instant::now();}n+=b.len() as u64;if n>end-start+1{return Err(error());}if let Err(e)=stream.write_all(&b){if matches!(e.kind(),std::io::ErrorKind::BrokenPipe|std::io::ErrorKind::ConnectionReset|std::io::ErrorKind::ConnectionAborted){return Ok(());}return Err(error());}}if n!=end-start+1{return Err(error());}Ok(())})
}
#[cfg(test)]
#[path = "legacy_aria2_tests.rs"]
mod tests;
