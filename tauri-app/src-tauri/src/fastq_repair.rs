//! Bounded recovery of a completed download. Only task-owned metadata enters this module.
use crate::transfers::{TaskKeyDto, TransferService};
use flate2::{Decompress, FlushDecompress, Status};
use md5::{Digest, Md5};
use reqwest::{header, Client};
use sha2::Sha256;
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
const BLOCK: u64 = 4 * 1024 * 1024;
const BUDGET: u64 = 32 * 1024 * 1024;
const BUF: usize = 64 * 1024;
const HEADER_LIMIT: usize = 128 * 1024;
pub(crate) struct Input {
    pub path: PathBuf,
    pub url: Option<String>,
    pub size: Option<u64>,
    pub md5: Option<String>,
    pub tag_hash: Option<String>,
}
#[derive(Clone, Default, serde::Serialize)]
pub struct Report {
    busy: bool,
    task: String,
    phase: String,
    scanned: u64,
    total: u64,
    fetched: u64,
    patched: u32,
    output: Option<PathBuf>,
    verified_md5: bool,
}
#[derive(Default)]
pub struct Owner(Mutex<Report>);
impl Owner {
    fn update(&self, f: impl FnOnce(&mut Report)) {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()));
    }
}
fn ioerr<T>(_: T) -> String {
    "文件读写失败，请检查文件及磁盘空间".into()
}
pub fn supported(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.ends_with(".fq.gz") || n.ends_with(".fastq.gz")
}
fn scan(file: &mut File, mut progress: impl FnMut(u64)) -> Result<Option<u64>, String> {
    file.rewind().map_err(ioerr)?;
    let mut reader = BufReader::with_capacity(BUF, file);
    let mut pos = 0u64;
    let mut out = [0u8; BUF];
    loop {
        // Cap all optional header fields, including zero-terminated name/comment.
        let mut header = Vec::new();
        let mut fixed = [0; 10];
        reader
            .read_exact(&mut fixed)
            .map_err(|_| "gzip 头部不完整，无法可靠定位")?;
        if fixed[..3] != [31, 139, 8] || fixed[3] & 0xe0 != 0 {
            return Err("gzip 头部无效，无法可靠定位".into());
        }
        header.extend(fixed);
        let flags = fixed[3];
        if flags & 4 != 0 {
            let mut size = [0; 2];
            reader.read_exact(&mut size).map_err(ioerr)?;
            header.extend(size);
            let len = header.len();
            header.resize(len + u16::from_le_bytes(size) as usize, 0);
            reader.read_exact(&mut header[len..]).map_err(ioerr)?;
        }
        for bit in [8, 16] {
            if flags & bit != 0 {
                loop {
                    if header.len() >= HEADER_LIMIT {
                        return Err("gzip 头部过长".into());
                    }
                    let mut b = [0];
                    reader.read_exact(&mut b).map_err(|_| "gzip 头部截断")?;
                    header.push(b[0]);
                    if b[0] == 0 {
                        break;
                    }
                }
            }
        }
        pos += header.len() as u64;
        if flags & 2 != 0 {
            let mut crc = [0; 2];
            reader.read_exact(&mut crc).map_err(ioerr)?;
            if crc32fast::hash(&header) as u16 != u16::from_le_bytes(crc) {
                return Err("gzip 头部校验失败，无法可靠定位".into());
            }
            pos += 2;
        }
        let mut deflate = Decompress::new(false);
        let mut crc = crc32fast::Hasher::new();
        loop {
            let input = reader.fill_buf().map_err(ioerr)?;
            let eof = input.is_empty();
            let a = deflate.total_in();
            let b = deflate.total_out();
            let status = deflate.decompress(input, &mut out, FlushDecompress::None);
            let used = (deflate.total_in() - a) as usize;
            let made = (deflate.total_out() - b) as usize;
            reader.consume(used);
            pos += used as u64;
            progress(pos);
            if status.is_err() {
                return if eof {
                    Err("gzip 提前结束，无法可靠定位".into())
                } else {
                    Ok(Some(pos.saturating_sub(1)))
                };
            }
            crc.update(&out[..made]);
            if matches!(status, Ok(Status::StreamEnd)) {
                break;
            }
            if used == 0 && made == 0 {
                return Err("gzip 提前结束，无法可靠定位".into());
            }
        }
        let mut trailer = [0; 8];
        reader
            .read_exact(&mut trailer)
            .map_err(|_| "gzip 尾部截断，无法可靠定位")?;
        pos += 8;
        if trailer[..4] != crc.finalize().to_le_bytes()
            || trailer[4..] != (deflate.total_out() as u32).to_le_bytes()
        {
            return Err("gzip CRC 或长度不符，无法可靠定位坏块".into());
        }
        if reader.fill_buf().map_err(ioerr)?.is_empty() {
            progress(pos);
            return Ok(None);
        }
    }
}
fn unique<'a>(h: &'a header::HeaderMap, k: header::HeaderName) -> Result<&'a str, String> {
    let mut vals = h.get_all(k).iter();
    let v = vals
        .next()
        .ok_or("来源缺少范围或版本信息")?
        .to_str()
        .map_err(|_| "来源响应头无效")?;
    if vals.next().is_some() {
        return Err("来源响应头重复".into());
    }
    Ok(v)
}
fn strong(tag: &str) -> bool {
    let b = tag.as_bytes();
    b.len() >= 2
        && b.len() <= 1024
        && b[0] == 34
        && b[b.len() - 1] == 34
        && b[1..b.len() - 1]
            .iter()
            .all(|&x| x == 33 || (35..=126).contains(&x))
}
pub fn digest_tag(tag: &str) -> Option<String> {
    strong(tag).then(|| format!("{:x}", Sha256::digest(tag.as_bytes())))
}
async fn range(
    client: &Client,
    url: &str,
    start: u64,
    end: u64,
    total: u64,
    pinned: Option<&str>,
) -> Result<(String, Vec<u8>), String> {
    let mut req = client
        .get(url)
        .header(header::RANGE, format!("bytes={start}-{end}"))
        .header(header::ACCEPT_ENCODING, "identity");
    if let Some(t) = pinned {
        req = req.header(header::IF_RANGE, t);
    }
    let mut res = req.send().await.map_err(|_| "原来源连接失败")?;
    if res.status().as_u16() != 206 {
        return Err(format!(
            "来源返回 HTTP {}，要求精确 206",
            res.status().as_u16()
        ));
    }
    let h = res.headers();
    let tag = unique(h, header::ETAG)?.to_owned();
    let bytes = end - start + 1;
    if !strong(&tag)
        || pinned.is_some_and(|v| v != tag)
        || unique(h, header::CONTENT_RANGE)? != format!("bytes {start}-{end}/{total}")
        || unique(h, header::CONTENT_LENGTH)?.parse::<u64>().ok() != Some(bytes)
        || h.contains_key(header::CONTENT_ENCODING)
            && !unique(h, header::CONTENT_ENCODING)?.eq_ignore_ascii_case("identity")
    {
        return Err("来源版本、范围、编码或总长度不匹配".into());
    }
    let mut data = Vec::with_capacity(bytes as usize);
    while let Some(chunk) = res.chunk().await.map_err(|_| "分段传输不完整")? {
        if chunk.len() > bytes as usize - data.len() {
            return Err("分段超出范围".into());
        }
        data.extend_from_slice(&chunk);
    }
    if data.len() != bytes as usize {
        return Err("分段长度不完整".into());
    }
    Ok((tag, data))
}
struct Stage {
    file: File,
    path: PathBuf,
}
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
fn md5_check(file: &mut File, expected: Option<&str>) -> Result<bool, String> {
    let Some(expected) = expected else {
        return Ok(false);
    };
    file.rewind().map_err(ioerr)?;
    let mut digest = Md5::new();
    io::copy(file, &mut digest).map_err(ioerr)?;
    if !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(expected) {
        return Err("整文件参考 MD5 不符，无法可靠定位剩余差异".into());
    }
    Ok(true)
}
fn run(input: Input, owner: &Owner) -> Result<(), String> {
    let parent = input.path.parent().ok_or("目录无效")?;
    let name = input
        .path
        .file_name()
        .and_then(|p| p.to_str())
        .filter(|n| supported(n))
        .ok_or("请选择 FASTQ gzip 文件")?;
    if !fs::symlink_metadata(&input.path).map_err(ioerr)?.is_file() {
        return Err("原件不是普通文件".into());
    }
    let mut original = File::open(&input.path).map_err(ioerr)?;
    let before = original.metadata().map_err(ioerr)?;
    let total = before.len();
    if input.size.is_some_and(|n| n != total) {
        return Err("原件长度不符，无法可靠定位".into());
    }
    owner.update(|r| r.total = total);
    let mut stage: Option<Stage> = None;
    let mut seen = HashSet::new();
    let mut fetched = 0;
    let mut tag = None;
    let mut net = None;
    loop {
        let current = stage.as_mut().map(|s| &mut s.file).unwrap_or(&mut original);
        owner.update(|r| {
            r.phase = "正在从头校验全部 gzip 成员".into();
            r.scanned = 0;
        });
        let mut mark = 0;
        let error = scan(current, |n| {
            if n >= mark + 1024 * 1024 || n == total {
                owner.update(|r| r.scanned = n);
                mark = n;
            }
        })?;
        let Some(offset) = error else {
            let verified = md5_check(current, input.md5.as_deref())?;
            let now = original.metadata().map_err(ioerr)?;
            if now.len() != total || before.modified().ok() != now.modified().ok() {
                return Err("校验期间原件发生变更".into());
            }
            if let Some(s) = &stage {
                s.file.sync_all().map_err(ioerr)?;
                let dst = parent.join(format!("repaired-{}-{name}", uuid::Uuid::new_v4()));
                fs::hard_link(&s.path, &dst).map_err(ioerr)?;
                owner.update(|r| {
                    r.output = Some(dst);
                    r.phase = "已生成通过校验的修复副本".into();
                });
            } else {
                owner.update(|r| r.phase = "原文件 gzip 校验通过".into());
            }
            owner.update(|r| r.verified_md5 = verified);
            return Ok(());
        };
        let url = input
            .url
            .as_deref()
            .ok_or("该任务缺少有效直连授权，或为加速任务；已停止网络修补")?;
        if input.tag_hash.is_none() && input.md5.is_none() {
            return Err("旧任务没有下载时的强版本标识或参考 MD5，无法安全补块".into());
        }
        if net.is_none() {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(ioerr)?;
            let client = Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .timeout(Duration::from_secs(45))
                .build()
                .map_err(|_| "来源客户端不可用")?;
            net = Some((rt, client));
        }
        let (rt, client) = net.as_ref().unwrap();
        if tag.is_none() {
            let (t, _) = rt.block_on(range(client, url, 0, 0, total, None))?;
            if input
                .tag_hash
                .as_ref()
                .is_some_and(|v| digest_tag(&t).as_ref() != Some(v))
            {
                return Err("来源已变更".into());
            }
            tag = Some(t);
            fetched += 1;
            owner.update(|r| r.fetched = fetched);
        }
        let block = offset.min(total.saturating_sub(1)) / BLOCK;
        let mut patched = false;
        for idx in [Some(block), block.checked_sub(1), block.checked_add(1)]
            .into_iter()
            .flatten()
        {
            let start = idx * BLOCK;
            if start >= total || !seen.insert(idx) {
                continue;
            }
            let end = (start + BLOCK).min(total) - 1;
            let len = end - start + 1;
            if fetched + len > BUDGET.min(total.saturating_sub(1)) {
                return Err("已达局部修补流量上限".into());
            }
            owner.update(|r| r.phase = format!("正在比对压缩偏移 {start}–{end}"));
            let (_, bytes) = rt.block_on(range(client, url, start, end, total, tag.as_deref()))?;
            fetched += len;
            owner.update(|r| r.fetched = fetched);
            original.seek(SeekFrom::Start(start)).map_err(ioerr)?;
            let mut local = vec![0; len as usize];
            original.read_exact(&mut local).map_err(ioerr)?;
            if local == bytes {
                continue;
            }
            if stage.is_none() {
                let path = parent.join(format!(".biodl-repair-{}.part", uuid::Uuid::new_v4()));
                let mut opts = OpenOptions::new();
                opts.read(true).write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                let file = opts.open(&path).map_err(ioerr)?;
                let mut s = Stage { file, path };
                owner.update(|r| r.phase = "正在建立独立修复副本".into());
                original.rewind().map_err(ioerr)?;
                if io::copy(&mut (&mut original).take(total), &mut s.file).map_err(ioerr)? != total
                {
                    return Err("复制时原件长度改变".into());
                }
                stage = Some(s);
            }
            let f = &mut stage.as_mut().unwrap().file;
            f.seek(SeekFrom::Start(start)).map_err(ioerr)?;
            f.write_all(&bytes).map_err(ioerr)?;
            owner.update(|r| r.patched += 1);
            patched = true;
            break;
        }
        if !patched {
            return Err("相邻分块与原来源一致，无法可靠定位损坏".into());
        }
    }
}
#[tauri::command]
pub fn fastq_repair_status(owner: tauri::State<'_, Arc<Owner>>) -> Report {
    owner.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
}
#[tauri::command]
pub async fn start_fastq_repair(
    service: tauri::State<'_, Arc<TransferService>>,
    owner: tauri::State<'_, Arc<Owner>>,
    key: TaskKeyDto,
) -> Result<(), String> {
    let input = service.repair_input(&key)?;
    let owner = owner.inner().clone();
    {
        let mut r = owner.0.lock().unwrap_or_else(|e| e.into_inner());
        if r.busy {
            return Err("已有文件正在校验修复".into());
        }
        *r = Report {
            busy: true,
            task: key.id,
            phase: "正在打开文件".into(),
            ..Default::default()
        };
    }
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(input, &owner)))
            .unwrap_or(Err("修复执行中断".into()));
        owner.update(|r| {
            if let Err(e) = result {
                r.phase = e;
            }
            r.busy = false;
        });
    });
    Ok(())
}

#[cfg(test)]
#[path = "fastq_repair_tests.rs"]
mod tests;
