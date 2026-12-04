//! Parallel multi-range downloader for large Range-capable files.
//!
//! Uses a connection-per-chunk HTTP client (`pool_max_idle_per_host(0)`) so each
//! 4 MiB chunk gets a fresh socket through mihomo's round-robin load-balancer,
//! allowing a single file to utilize 8-10 proxy nodes simultaneously while
//! retrying individual stalled chunks on fresh nodes.

use crate::{
    cancelled, parse_range, rejected, strong_etag, suffix, CancellationToken, DownloadRequest,
    Downloader, Error, Progress, RetryAfter,
};
use futures_util::StreamExt;
use reqwest::header::{
    ACCEPT_ENCODING, ACCEPT_RANGES, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, IF_RANGE,
    RANGE, RETRY_AFTER,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

pub(crate) const PARALLEL_MIN_SIZE: u64 = 4 * 1024 * 1024;
const CHUNK_SIZE: u64 = 4 * 1024 * 1024;
const WORKERS_DIRECT: usize = 6;
const WORKERS_PROXY: usize = 10;
const CHUNK_MAX_ATTEMPTS_DIRECT: usize = 4;
const CHUNK_MAX_ATTEMPTS_PROXY: usize = 20;
const HEAD_MAX_ATTEMPTS_PROXY: usize = 20;

#[derive(Clone, Serialize, Deserialize)]
struct SegMeta {
    version: u32,
    source_identity: String,
    total: u64,
    chunk_size: u64,
    strong_etag: Option<String>,
    md5: Option<String>,
    done_chunks: Vec<usize>,
}

pub(crate) fn seg_sidecar_paths(destination: &Path) -> (PathBuf, PathBuf) {
    (
        suffix(destination, ".http-transfer.segpart"),
        suffix(destination, ".http-transfer.seg.json"),
    )
}

pub(crate) enum ParallelOutcome {
    /// Server does not qualify (small file, no Accept-Ranges, etc.); fall back to single-stream.
    NotEligible,
    /// All chunks downloaded and verified into `(seg_part, seg_meta, total, strong_etag)`.
    Completed {
        part_path: PathBuf,
        meta_path: PathBuf,
        total: u64,
        strong_etag: Option<String>,
    },
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<RetryAfter> {
    headers.get(RETRY_AFTER).map(|v| {
        let raw = String::from_utf8_lossy(v.as_bytes()).into_owned();
        if let Ok(n) = raw.parse() {
            RetryAfter::Seconds(n)
        } else if let Ok(t) = httpdate::parse_http_date(&raw) {
            RetryAfter::Date(t)
        } else {
            RetryAfter::Invalid(raw)
        }
    })
}

fn persist_seg_meta(path: &Path, meta: &SegMeta) {
    if let Ok(bytes) = serde_json::to_vec(meta) {
        let tmp = suffix(path, ".tmp");
        if std::fs::write(&tmp, &bytes).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

impl Downloader {
    pub(crate) async fn try_parallel_range_download<F>(
        &self,
        request: &DownloadRequest,
        url: &reqwest::Url,
        token: &CancellationToken,
        progress: &F,
    ) -> Result<ParallelOutcome, Error>
    where
        F: Fn(Progress) + Send + Sync,
    {
        let (seg_part, seg_meta_path) = seg_sidecar_paths(&request.destination);
        let has_seg_meta = tokio::fs::symlink_metadata(&seg_meta_path)
            .await
            .is_ok_and(|m| m.is_file());
        // Avoid an extra HEAD round-trip for small known-size files (< 4 MiB);
        // always probe when size >= 4 MiB, resuming a segmented partial, or proxied with unknown size.
        let eligible_to_probe = has_seg_meta
            || request.size.is_some_and(|s| s >= PARALLEL_MIN_SIZE)
            || (self.is_proxied && request.size.is_none());
        if !eligible_to_probe {
            return Ok(ParallelOutcome::NotEligible);
        }
        let source_identity = format!("{:x}", Sha256::digest(request.url.as_bytes()));

        let is_cncb_dl = matches!(
            url.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
            Some("download.cncb.ac.cn" | "download2.cncb.ac.cn")
        );
        // Probe HEAD to check Accept-Ranges + exact Content-Length.
        // Over a round-robin proxy pool, retry across fresh sockets so a single flaky or
        // warming-up node never causes a premature fallback or 0-byte failure.
        let head_attempts = if self.is_proxied { HEAD_MAX_ATTEMPTS_PROXY } else if is_cncb_dl { 4 } else { 1 };
        let head_client = if self.is_proxied { &self.chunk_client } else { &self.client };
        let mut head_opt = None;
        for attempt in 0..head_attempts {
            let head_res = tokio::select! {
                biased;
                _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                res = head_client
                    .head(url.clone())
                    .header(ACCEPT_ENCODING, "identity")
                    .timeout(Duration::from_secs(12))
                    .send() => res,
            };
            match head_res {
                Ok(r) if r.status().as_u16() == 200 => {
                    head_opt = Some(r);
                    break;
                }
                Ok(r) if (matches!(r.status().as_u16(), 408 | 429 | 500..=599)
                    || (is_cncb_dl && r.status().as_u16() == 404))
                    && attempt + 1 < head_attempts =>
                {
                    let pause = if is_cncb_dl && r.status().as_u16() == 404 { 300 } else { 120 };
                    tokio::select! {
                        biased;
                        _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                        _ = tokio::time::sleep(Duration::from_millis(pause)) => {}
                    }
                }
                Ok(_) => return Ok(ParallelOutcome::NotEligible),
                Err(_) if attempt + 1 < head_attempts => {
                    tokio::select! {
                        biased;
                        _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                        _ = tokio::time::sleep(Duration::from_millis(60)) => {}
                    }
                }
                Err(_) => return Ok(ParallelOutcome::NotEligible),
            }
        }
        let Some(head) = head_opt else {
            return Ok(ParallelOutcome::NotEligible);
        };
        if head
            .headers()
            .get(CONTENT_ENCODING)
            .is_some_and(|v| v != "identity")
        {
            return Ok(ParallelOutcome::NotEligible);
        }
        let accepts_bytes = head
            .headers()
            .get(ACCEPT_RANGES)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("bytes"));
        if !accepts_bytes {
            return Ok(ParallelOutcome::NotEligible);
        }
        let Some(total) = head
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<u64>().ok())
        else {
            return Ok(ParallelOutcome::NotEligible);
        };
        if total < PARALLEL_MIN_SIZE {
            return Ok(ParallelOutcome::NotEligible);
        }
        if let Some(expected) = request.size {
            if expected != total {
                return Err(Error::SizeMismatch {
                    expected,
                    actual: total,
                });
            }
        }
        let etag = strong_etag(head.headers());

        // Check if we can resume an existing multi-segment partial (requires matching strong ETag).
        let mut meta = SegMeta {
            version: 1,
            source_identity: source_identity.clone(),
            total,
            chunk_size: CHUNK_SIZE,
            strong_etag: etag.clone(),
            md5: request.md5.clone(),
            done_chunks: Vec::new(),
        };
        let mut resumed = false;
        if let (Some(etag_now), Ok(raw_meta), Ok(part_md)) = (
            etag.as_ref(),
            tokio::fs::read(&seg_meta_path).await,
            tokio::fs::symlink_metadata(&seg_part).await,
        ) {
            if part_md.is_file() && part_md.len() == total {
                if let Ok(prev) = serde_json::from_slice::<SegMeta>(&raw_meta) {
                    if prev.version == 1
                        && prev.source_identity == source_identity
                        && prev.total == total
                        && prev.md5 == request.md5
                        && prev.strong_etag.as_deref() == Some(etag_now.as_str())
                        && prev.chunk_size > 0
                    {
                        meta = prev;
                        resumed = true;
                    }
                }
            }
        }

        let chunk_size = meta.chunk_size;
        let num_chunks = total.div_ceil(chunk_size) as usize;
        if num_chunks < 2 {
            return Ok(ParallelOutcome::NotEligible);
        }

        let mut done_flags = vec![false; num_chunks];
        if resumed {
            for &idx in &meta.done_chunks {
                if idx < num_chunks {
                    done_flags[idx] = true;
                }
            }
        }

        let mut pending = VecDeque::new();
        let mut resumed_bytes: u64 = 0;
        for (idx, &is_done) in done_flags.iter().enumerate() {
            let start = idx as u64 * chunk_size;
            let len = (start + chunk_size).min(total) - start;
            if is_done {
                resumed_bytes += len;
            } else {
                pending.push_back(idx);
            }
        }

        if pending.is_empty() {
            progress(Progress {
                bytes: total,
                total: Some(total),
                resumed_from: total,
            });
            return Ok(ParallelOutcome::Completed {
                part_path: seg_part,
                meta_path: seg_meta_path,
                total,
                strong_etag: etag,
            });
        }

        // Open / pre-size the staging file on a blocking thread.
        let part_for_open = seg_part.clone();
        let file_handle = tokio::task::spawn_blocking(move || -> std::io::Result<std::fs::File> {
            let f = if resumed {
                std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&part_for_open)?
            } else {
                let f = std::fs::OpenOptions::new()
                    .create(true)
                    .truncate(true)
                    .read(true)
                    .write(true)
                    .open(&part_for_open)?;
                f.set_len(total)?;
                f
            };
            Ok(f)
        })
        .await
        .map_err(|_| Error::Io(std::io::Error::other("file init worker failed")))??;

        let shared_file = Arc::new(Mutex::new(file_handle));
        let queue = Arc::new(Mutex::new(pending));
        let done_state = Arc::new(Mutex::new((done_flags, meta)));
        let live_bytes = Arc::new(AtomicU64::new(resumed_bytes));
        let abort_flag = Arc::new(AtomicBool::new(false));
        let fallback_needed = Arc::new(AtomicBool::new(false));
        let fatal_error: Arc<Mutex<Option<Error>>> = Arc::new(Mutex::new(None));

        progress(Progress {
            bytes: resumed_bytes,
            total: Some(total),
            resumed_from: resumed_bytes,
        });

        let workers = if self.is_proxied {
            WORKERS_PROXY
        } else {
            WORKERS_DIRECT
        }
        .min(num_chunks);

        let seg_meta_path_ref = &seg_meta_path;
        let etag_ref = &etag;

        futures_util::stream::iter(0..workers)
            .for_each_concurrent(workers, |_worker_id| {
                let queue = queue.clone();
                let done_state = done_state.clone();
                let shared_file = shared_file.clone();
                let live_bytes = live_bytes.clone();
                let abort_flag = abort_flag.clone();
                let fallback_needed = fallback_needed.clone();
                let fatal_error = fatal_error.clone();
                async move {
                    loop {
                        if token.is_cancelled() || abort_flag.load(Ordering::SeqCst) {
                            break;
                        }
                        let next_idx = {
                            let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
                            q.pop_front()
                        };
                        let Some(idx) = next_idx else {
                            break;
                        };
                        let start = idx as u64 * chunk_size;
                        let end = (start + chunk_size).min(total) - 1;
                        let expected_len = (end - start + 1) as usize;

                        let mut last_err: Option<Error> = None;
                        let mut succeeded = false;

                        let chunk_attempts = if self.is_proxied {
                            CHUNK_MAX_ATTEMPTS_PROXY
                        } else {
                            CHUNK_MAX_ATTEMPTS_DIRECT
                        };
                        for attempt in 0..chunk_attempts {
                            if token.is_cancelled() || abort_flag.load(Ordering::SeqCst) {
                                break;
                            }
                            let mut added: u64 = 0;
                            let res = self
                                .fetch_one_chunk(
                                    url,
                                    start,
                                    end,
                                    total,
                                    expected_len,
                                    etag_ref.as_deref(),
                                    token,
                                    &abort_flag,
                                    &live_bytes,
                                    resumed_bytes,
                                    &mut added,
                                    progress,
                                )
                                .await;
                            match res {
                                Ok(buf) => {
                                    // Write verified chunk at exact offset.
                                    let f_arc = shared_file.clone();
                                    let write_res = tokio::task::spawn_blocking(move || {
                                        let mut f = f_arc.lock().unwrap_or_else(|e| e.into_inner());
                                        f.seek(SeekFrom::Start(start))?;
                                        f.write_all(&buf)
                                    })
                                    .await;
                                    match write_res {
                                        Ok(Ok(())) => {
                                            let meta_snapshot = {
                                                let mut st = done_state
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                st.0[idx] = true;
                                                if !st.1.done_chunks.contains(&idx) {
                                                    st.1.done_chunks.push(idx);
                                                }
                                                st.1.strong_etag.is_some().then(|| st.1.clone())
                                            };
                                            if let Some(m) = meta_snapshot {
                                                let mp = seg_meta_path_ref.clone();
                                                let _ = tokio::task::spawn_blocking(move || {
                                                    persist_seg_meta(&mp, &m);
                                                })
                                                .await;
                                            }
                                            succeeded = true;
                                            break;
                                        }
                                        Ok(Err(io_err)) => {
                                            live_bytes.fetch_sub(added, Ordering::Relaxed);
                                            last_err = Some(Error::Io(io_err));
                                            break;
                                        }
                                        Err(_) => {
                                            live_bytes.fetch_sub(added, Ordering::Relaxed);
                                            last_err = Some(Error::Io(std::io::Error::other(
                                                "chunk write worker failed",
                                            )));
                                            break;
                                        }
                                    }
                                }
                                Err(ChunkError::ServerNoRange) => {
                                    live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    fallback_needed.store(true, Ordering::SeqCst);
                                    abort_flag.store(true, Ordering::SeqCst);
                                    return;
                                }
                                Err(ChunkError::Cancelled) => {
                                    live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    return;
                                }
                                Err(ChunkError::Fatal(err)) => {
                                    live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    last_err = Some(err);
                                    break;
                                }
                                Err(ChunkError::Retryable(err)) => {
                                    live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    last_err = Some(err);
                                    if attempt + 1 < chunk_attempts {
                                        let is_transport = matches!(last_err, Some(Error::Transport(_)));
                                        let backoff = if self.is_proxied && is_transport {
                                            // Immediately rotate to the next round-robin proxy node when
                                            // the current node cannot reach the target host.
                                            Duration::from_millis(60)
                                        } else {
                                            Duration::from_millis(250 * ((attempt as u64).min(3) + 1))
                                        };
                                        tokio::select! {
                                            biased;
                                            _ = token.cancelled() => return,
                                            _ = tokio::time::sleep(backoff) => {}
                                        }
                                    }
                                }
                            }
                        }

                        if !succeeded && !token.is_cancelled() && !abort_flag.load(Ordering::SeqCst)
                        {
                            abort_flag.store(true, Ordering::SeqCst);
                            let mut guard = fatal_error.lock().unwrap_or_else(|e| e.into_inner());
                            if guard.is_none() {
                                *guard = last_err;
                            }
                            break;
                        }
                    }
                }
            })
            .await;

        // Flush file on disk before finalizing or reporting cancellation/error.
        let sync_arc = shared_file.clone();
        let sync_res = tokio::task::spawn_blocking(move || {
            let f = sync_arc.lock().unwrap_or_else(|e| e.into_inner());
            f.sync_all()
        })
        .await;
        drop(shared_file);

        if fallback_needed.load(Ordering::SeqCst) && !resumed {
            let _ = tokio::fs::remove_file(&seg_part).await;
            let _ = tokio::fs::remove_file(&seg_meta_path).await;
            return Ok(ParallelOutcome::NotEligible);
        }

        let committed_bytes: u64 = {
            let st = done_state.lock().unwrap_or_else(|e| e.into_inner());
            st.0.iter()
                .enumerate()
                .filter(|(_, &done)| done)
                .map(|(idx, _)| {
                    let s = idx as u64 * chunk_size;
                    (s + chunk_size).min(total) - s
                })
                .sum()
        };

        if token.is_cancelled() {
            if etag.is_none() {
                let _ = tokio::fs::remove_file(&seg_part).await;
                let _ = tokio::fs::remove_file(&seg_meta_path).await;
            }
            return Err(Error::Cancelled {
                bytes: committed_bytes,
            });
        }

        if let Some(err) = fatal_error.lock().unwrap_or_else(|e| e.into_inner()).take() {
            if etag.is_none() {
                let _ = tokio::fs::remove_file(&seg_part).await;
                let _ = tokio::fs::remove_file(&seg_meta_path).await;
            }
            return Err(err);
        }

        match sync_res {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(Error::Io(e)),
            Err(_) => {
                return Err(Error::Io(std::io::Error::other(
                    "file sync worker failed",
                )))
            }
        }

        let all_done = done_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .iter()
            .all(|&d| d);
        if !all_done {
            return Err(Error::SizeMismatch {
                expected: total,
                actual: committed_bytes,
            });
        }

        progress(Progress {
            bytes: total,
            total: Some(total),
            resumed_from: resumed_bytes,
        });
        cancelled(token, total)?;

        Ok(ParallelOutcome::Completed {
            part_path: seg_part,
            meta_path: seg_meta_path,
            total,
            strong_etag: etag,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn fetch_one_chunk<F>(
        &self,
        url: &reqwest::Url,
        start: u64,
        end: u64,
        total: u64,
        expected_len: usize,
        expected_etag: Option<&str>,
        token: &CancellationToken,
        abort_flag: &AtomicBool,
        live_bytes: &AtomicU64,
        resumed_bytes: u64,
        added: &mut u64,
        progress: &F,
    ) -> Result<Vec<u8>, ChunkError>
    where
        F: Fn(Progress) + Send + Sync,
    {
        let mut req = self
            .chunk_client
            .get(url.clone())
            .header(ACCEPT_ENCODING, "identity")
            .header(RANGE, format!("bytes={start}-{end}"));
        if let Some(et) = expected_etag {
            req = req.header(IF_RANGE, et);
        }

        let response = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(ChunkError::Cancelled),
            res = req.send() => match res {
                Ok(r) => r,
                Err(e) => return Err(ChunkError::Retryable(Error::Transport(e))),
            },
        };

        let status = response.status().as_u16();
        if status == 200 {
            // Server ignored Range header (e.g. dynamic content / ETag mismatch).
            return Err(ChunkError::ServerNoRange);
        }
        if status == 429 || status == 503 {
            return Err(ChunkError::Retryable(Error::Retryable {
                status,
                retry_after: parse_retry_after(response.headers()),
            }));
        }
        let is_cncb_dl = matches!(
            url.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
            Some("download.cncb.ac.cn" | "download2.cncb.ac.cn")
        );
        if (500..600).contains(&status) || (is_cncb_dl && status == 404) {
            return Err(ChunkError::Retryable(Error::HttpStatus(status)));
        }
        if status != 206 {
            return Err(ChunkError::Fatal(Error::HttpStatus(status)));
        }
        if response
            .headers()
            .get(CONTENT_ENCODING)
            .is_some_and(|v| v != "identity")
        {
            return Err(ChunkError::Fatal(rejected("encoded response not accepted")));
        }
        if let Some(et) = expected_etag {
            if strong_etag(response.headers()).as_deref() != Some(et) {
                return Err(ChunkError::Fatal(rejected("strong ETag changed or absent")));
            }
        }
        let Some(range_hdr) = response
            .headers()
            .get(CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
        else {
            return Err(ChunkError::Fatal(rejected("missing Content-Range")));
        };
        let Some((r_start, r_end, r_total)) = parse_range(range_hdr) else {
            return Err(ChunkError::Fatal(rejected("malformed Content-Range")));
        };
        if r_start != start || r_end != end || r_total != total {
            return Err(ChunkError::Fatal(rejected(
                "Content-Range start/end/total differs",
            )));
        }

        let mut buf = Vec::with_capacity(expected_len);
        let mut stream = response.bytes_stream();
        let mut since_report: u64 = 0;

        loop {
            if abort_flag.load(Ordering::SeqCst) {
                return Err(ChunkError::Cancelled);
            }
            let item = tokio::select! {
                biased;
                _ = token.cancelled() => return Err(ChunkError::Cancelled),
                next = stream.next() => match next {
                    Some(Ok(c)) => c,
                    Some(Err(e)) => return Err(ChunkError::Retryable(Error::Transport(e))),
                    None => break,
                },
            };
            if buf.len() + item.len() > expected_len {
                return Err(ChunkError::Retryable(rejected(
                    "chunk body exceeds declared Content-Range",
                )));
            }
            buf.extend_from_slice(&item);
            let n = item.len() as u64;
            *added += n;
            since_report += n;
            let cur = live_bytes.fetch_add(n, Ordering::Relaxed) + n;
            if since_report >= 128 * 1024 {
                since_report = 0;
                progress(Progress {
                    bytes: cur.min(total),
                    total: Some(total),
                    resumed_from: resumed_bytes,
                });
            }
        }

        if since_report > 0 {
            let cur = live_bytes.load(Ordering::Relaxed);
            progress(Progress {
                bytes: cur.min(total),
                total: Some(total),
                resumed_from: resumed_bytes,
            });
        }

        if buf.len() != expected_len {
            return Err(ChunkError::Retryable(Error::SizeMismatch {
                expected: expected_len as u64,
                actual: buf.len() as u64,
            }));
        }

        Ok(buf)
    }
}

enum ChunkError {
    ServerNoRange,
    Cancelled,
    Retryable(Error),
    Fatal(Error),
}
