//! Bounded recovery & unified integrity repair of a completed download.
use crate::transfers::{TaskKeyDto, TransferService};
use flate2::{Decompress, FlushDecompress, Status};
use md5::{Digest, Md5};
use reqwest::{header, Client};
use sha2::Sha256;
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
const BLOCK: u64 = 4 * 1024 * 1024;
const BUF: usize = 64 * 1024;
const HEADER_LIMIT: usize = 128 * 1024;
pub(crate) struct Input {
    pub path: PathBuf,
    pub url: Option<String>,
    pub proxy_url: Option<String>,
    pub size: Option<u64>,
    pub md5: Option<String>,
    pub tag_hash: Option<String>,
}
#[derive(Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub busy: bool,
    pub ok: bool,
    pub repaired: bool,
    pub error: Option<String>,
    pub task: String,
    pub phase: String,
    pub scanned: u64,
    pub total: u64,
    pub fetched: u64,
    pub patched: u32,
    pub output: Option<PathBuf>,
    pub verified_md5: bool,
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
pub fn is_gzip_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.ends_with(".fq.gz")
        || n.ends_with(".fastq.gz")
        || n.ends_with(".gz")
        || n.ends_with(".bgz")
        || n.ends_with(".bam")
}
pub fn is_sra_name(name: &str) -> bool {
    name.to_ascii_lowercase().ends_with(".sra")
}
pub fn supported(name: &str) -> bool {
    !name.trim().is_empty()
}
fn check_sra_header(file: &mut File) -> Result<(), String> {
    file.rewind().map_err(ioerr)?;
    let mut magic = [0u8; 8];
    file.read_exact(&mut magic)
        .map_err(|_| "SRA 文件头部不完整")?;
    if &magic == b"NCBI.sra" || &magic == b"NCBInssr" {
        Ok(())
    } else {
        Err("SRA 文件头魔数校验失败（疑似损坏或 HTML 错误页）".into())
    }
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
    file: Option<File>,
    path: PathBuf,
    keep: bool,
}
impl Drop for Stage {
    fn drop(&mut self) {
        self.file = None;
        if !self.keep {
            let _ = fs::remove_file(&self.path);
        }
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
fn build_http_client(proxy_url: Option<&str>, allow_redirect: bool) -> Result<Client, String> {
    let mut builder = Client::builder()
        .redirect(if allow_redirect {
            reqwest::redirect::Policy::limited(5)
        } else {
            reqwest::redirect::Policy::none()
        })
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60));
    if !allow_redirect {
        builder = builder.timeout(Duration::from_secs(90));
    }
    if let Some(proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| "加速代理地址无效")?);
    } else {
        builder = builder.no_proxy();
    }
    builder.build().map_err(|_| "来源客户端不可用".into())
}

fn replace_in_place(staged_path: &Path, target_path: &Path) -> Result<(), String> {
    let backup_path = target_path.with_file_name(format!(
        ".{}.biodl-repair-bak-{}",
        target_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file"),
        uuid::Uuid::new_v4()
    ));
    let had_target = target_path.exists();
    if had_target {
        fs::rename(target_path, &backup_path).map_err(|_| "无法建立原地回滚点，请确认文件未被其他程序占用")?;
    }
    let publish = fs::rename(staged_path, target_path).or_else(|_| {
        fs::copy(staged_path, target_path).map(|_| {
            let _ = fs::remove_file(staged_path);
        })
    });
    match publish {
        Ok(()) => {
            if had_target {
                let _ = fs::remove_file(&backup_path);
            }
            Ok(())
        }
        Err(_) => {
            if had_target && backup_path.exists() {
                let _ = fs::rename(&backup_path, target_path);
            }
            Err("原地替换目标文件失败，已自动恢复原文件".into())
        }
    }
}

fn verify_candidate(
    file: &mut File,
    name: &str,
    expected_size: Option<u64>,
    expected_md5: Option<&str>,
    owner: &Owner,
) -> Result<(bool, Option<u64>, Option<String>), String> {
    let actual_len = file.metadata().map_err(ioerr)?.len();
    if expected_size.is_some_and(|exp| exp > 0 && exp != actual_len) {
        return Ok((
            false,
            None,
            Some(format!(
                "文件长度不符（本地 {} B，参考 {} B）",
                actual_len,
                expected_size.unwrap()
            )),
        ));
    }
    if is_gzip_name(name) {
        owner.update(|r| {
            r.phase = "正在校验 gzip/BGZF 压缩分块".into();
            r.scanned = 0;
        });
        let mut mark = 0;
        match scan(file, |n| {
            if n >= mark + 1024 * 1024 || n == actual_len {
                owner.update(|r| r.scanned = n);
                mark = n;
            }
        }) {
            Ok(None) => {}
            Ok(Some(offset)) => {
                return Ok((
                    false,
                    Some(offset),
                    Some(format!("检测到压缩流坏块（偏移 {offset} B）")),
                ));
            }
            Err(e) => return Ok((false, None, Some(e))),
        }
    } else if is_sra_name(name) {
        owner.update(|r| r.phase = "正在校验 SRA 文件头".into());
        if let Err(e) = check_sra_header(file) {
            return Ok((false, None, Some(e)));
        }
    }
    if let Some(md5) = expected_md5 {
        owner.update(|r| r.phase = "正在核对整文件参考 MD5".into());
        match md5_check(file, Some(md5)) {
            Ok(_) => return Ok((true, None, None)),
            Err(e) => return Ok((false, None, Some(e))),
        }
    }
    Ok((false, None, None))
}

fn full_redownload_repair(
    rt: &tokio::runtime::Runtime,
    client: &Client,
    url: &str,
    name: &str,
    parent: &Path,
    expected_size: Option<u64>,
    expected_md5: Option<&str>,
    owner: &Owner,
) -> Result<(PathBuf, bool), String> {
    let tmp_path = parent.join(format!(".biodl-repair-full-{}.part", uuid::Uuid::new_v4()));
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path).map_err(ioerr)?;
    let result = (|| -> Result<bool, String> {
        owner.update(|r| {
            r.phase = "坏块范围较大或文件不完整，正在通过内置下载器完整重下修复".into();
        });
        let downloaded = rt.block_on(async {
            let mut res = client
                .get(url)
                .header(header::ACCEPT_ENCODING, "identity")
                .send()
                .await
                .map_err(|e| {
                    let detail = e.to_string().to_ascii_lowercase();
                    if detail.contains("10013") || detail.contains("refused") || detail.contains("proxy") {
                        "修补连接失败（若开启了代理软件 TUN 模式请关闭后重试）".to_owned()
                    } else {
                        "无法连接原始数据源进行修补，请检查网络或开启加速后重试".to_owned()
                    }
                })?;
            if !res.status().is_success() {
                return Err(format!("数据源返回 HTTP {}，无法修补", res.status().as_u16()));
            }
            let content_len = res.content_length().or(expected_size).unwrap_or(0);
            if content_len > 0 {
                owner.update(|r| r.total = content_len);
            }
            let mut got = 0u64;
            let mut last_mark = 0u64;
            while let Some(chunk) = res.chunk().await.map_err(|_| "修补拉取中断，请重试")? {
                file.write_all(&chunk).map_err(ioerr)?;
                got += chunk.len() as u64;
                if got >= last_mark + 512 * 1024 {
                    owner.update(|r| {
                        r.fetched = got;
                        r.scanned = got;
                    });
                    last_mark = got;
                }
            }
            owner.update(|r| {
                r.fetched = got;
                r.scanned = got;
            });
            file.sync_all().map_err(ioerr)?;
            Ok::<u64, String>(got)
        })?;
        if downloaded == 0 {
            return Err("修补下载返回空文件".into());
        }
        let (verified_md5, _, err) =
            verify_candidate(&mut file, name, expected_size, expected_md5, owner)?;
        if let Some(reason) = err {
            return Err(format!("重新拉取后校验仍未通过：{reason}"));
        }
        Ok(verified_md5)
    })();
    match result {
        Ok(verified_md5) => Ok((tmp_path, verified_md5)),
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            Err(e)
        }
    }
}

fn run(input: Input, owner: &Owner) -> Result<(), String> {
    let parent = input.path.parent().ok_or("目录无效")?;
    let name = input
        .path
        .file_name()
        .and_then(|p| p.to_str())
        .filter(|n| supported(n))
        .ok_or("文件名无效")?;
    if !fs::symlink_metadata(&input.path).map_err(ioerr)?.is_file() {
        return Err("原件不是普通文件".into());
    }
    let mut original = File::open(&input.path).map_err(ioerr)?;
    let before = original.metadata().map_err(ioerr)?;
    let total = before.len();
    owner.update(|r| r.total = input.size.unwrap_or(total).max(total));

    let (verified_md5, first_offset, issue) = verify_candidate(
        &mut original,
        name,
        input.size,
        input.md5.as_deref(),
        owner,
    )?;
    if issue.is_none() {
        owner.update(|r| {
            r.ok = true;
            r.repaired = false;
            r.verified_md5 = verified_md5;
            r.phase = if verified_md5 {
                "校验通过（完整无损 · MD5 一致）".into()
            } else {
                "校验通过（文件完整无损）".into()
            };
        });
        return Ok(());
    }
    let initial_reason = issue.unwrap();
    let Some(url) = input.url.as_deref().filter(|u| !u.trim().is_empty()) else {
        return Err(initial_reason);
    };

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(ioerr)?;

    // Fast path: localized gzip corruption with matching length -> try targeted 4 MiB block patch first.
    let can_try_patch = is_gzip_name(name)
        && first_offset.is_some()
        && input.size.is_none_or(|exp| exp == 0 || exp == total)
        && total > 0;
    if can_try_patch {
        if let Ok(patch_client) = build_http_client(input.proxy_url.as_deref(), false) {
            let mut stage: Option<Stage> = None;
            let mut seen = HashSet::new();
            let mut fetched = 0u64;
            let mut tag: Option<String> = None;
            let mut cur_offset = first_offset;
            let patch_budget = (total / 2).max(BLOCK * 2);
            let mut patch_ok = false;
            let mut patch_verified_md5 = false;
            while let Some(offset) = cur_offset {
                if tag.is_none() {
                    match rt.block_on(range(&patch_client, url, 0, 0, total, None)) {
                        Ok((t, _)) => {
                            if input
                                .tag_hash
                                .as_ref()
                                .is_some_and(|v| digest_tag(&t).as_ref() != Some(v))
                            {
                                break;
                            }
                            tag = Some(t);
                            fetched += 1;
                            owner.update(|r| r.fetched = fetched);
                        }
                        Err(_) => break,
                    }
                }
                let block = offset.min(total.saturating_sub(1)) / BLOCK;
                let mut patched_round = false;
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
                    if fetched + len > patch_budget {
                        break;
                    }
                    owner.update(|r| r.phase = format!("正在局部补取坏块 {start}–{end}"));
                    let Ok((_, bytes)) = rt.block_on(range(
                        &patch_client,
                        url,
                        start,
                        end,
                        total,
                        tag.as_deref(),
                    )) else {
                        break;
                    };
                    fetched += len;
                    owner.update(|r| r.fetched = fetched);
                    let mut local = vec![0; len as usize];
                    if original.seek(SeekFrom::Start(start)).is_err()
                        || original.read_exact(&mut local).is_err()
                    {
                        break;
                    }
                    if local == bytes {
                        continue;
                    }
                    if stage.is_none() {
                        let path =
                            parent.join(format!(".biodl-repair-{}.part", uuid::Uuid::new_v4()));
                        let mut opts = OpenOptions::new();
                        opts.read(true).write(true).create_new(true);
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::OpenOptionsExt;
                            opts.mode(0o600);
                        }
                        let Ok(file) = opts.open(&path) else { break };
                        let mut s = Stage { file: Some(file), path, keep: false };
                        owner.update(|r| r.phase = "正在建立临时修补副本".into());
                        if original.rewind().is_err()
                            || io::copy(
                                &mut (&mut original).take(total),
                                s.file.as_mut().unwrap(),
                            )
                            .unwrap_or(0)
                                != total
                        {
                            break;
                        }
                        stage = Some(s);
                    }
                    let f = stage.as_mut().unwrap().file.as_mut().unwrap();
                    if f.seek(SeekFrom::Start(start)).is_err() || f.write_all(&bytes).is_err() {
                        break;
                    }
                    owner.update(|r| r.patched += 1);
                    patched_round = true;
                    break;
                }
                if !patched_round {
                    break;
                }
                let staged_file = stage.as_mut().unwrap().file.as_mut().unwrap();
                match verify_candidate(staged_file, name, input.size, input.md5.as_deref(), owner) {
                    Ok((vmd5, None, None)) => {
                        patch_ok = true;
                        patch_verified_md5 = vmd5;
                        break;
                    }
                    Ok((_, next_off, _)) if next_off.is_some() => {
                        cur_offset = next_off;
                    }
                    _ => break,
                }
            }
            if patch_ok {
                if let Some(mut s) = stage {
                    let staged_path = s.path.clone();
                    if let Some(f) = s.file.take() {
                        f.sync_all().map_err(ioerr)?;
                        drop(f);
                    }
                    s.keep = true;
                    drop(s);
                    drop(original);
                    replace_in_place(&staged_path, &input.path)?;
                    owner.update(|r| {
                        r.ok = true;
                        r.repaired = true;
                        r.verified_md5 = patch_verified_md5;
                        r.output = Some(input.path.clone());
                        r.phase = "已完成局部坏块修补并原地更新".into();
                    });
                    return Ok(());
                }
            }
        }
    }

    // Universal fallback: regardless of whether 10% or 90% is corrupt/truncated/MD5-mismatched,
    // re-fetch cleanly via our built-in HTTP client (using active proxy if accelerated) and replace in-place.
    let full_client = build_http_client(input.proxy_url.as_deref(), true)?;
    let (tmp_path, verified_md5) = full_redownload_repair(
        &rt,
        &full_client,
        url,
        name,
        parent,
        input.size,
        input.md5.as_deref(),
        owner,
    )?;
    drop(original);
    replace_in_place(&tmp_path, &input.path)?;
    owner.update(|r| {
        r.ok = true;
        r.repaired = true;
        r.patched = r.patched.max(1);
        r.verified_md5 = verified_md5;
        r.output = Some(input.path.clone());
        r.phase = if verified_md5 {
            "已原地修复完成并复核 MD5 一致".into()
        } else {
            "已通过内置下载器原地修复完成".into()
        };
    });
    Ok(())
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
            ok: false,
            repaired: false,
            error: None,
            task: key.id,
            phase: "正在打开文件并校验完整性".into(),
            ..Default::default()
        };
    }
    tauri::async_runtime::spawn_blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(input, &owner)))
            .unwrap_or(Err("修复执行中断".into()));
        owner.update(|r| {
            if let Err(e) = result {
                r.ok = false;
                r.error = Some(e.clone());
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
