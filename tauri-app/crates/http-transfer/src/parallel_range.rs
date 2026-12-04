//! High-throughput parallel multi-range downloader for Range-capable files.
//!
//! Turbo optimizations:
//! - Hedged `HEAD` racing over proxy pool (instant startup even if individual proxy nodes stall)
//! - Adaptive chunk sizing (2 MiB / 4 MiB / 8 MiB) + up to 24 concurrent proxy workers
//! - Zombie-node slow-chunk abandonment (drops stalled proxy sockets immediately and rotates)
//! - Batched `SegMeta` persistence (eliminates per-chunk NTFS write+rename stalls)
//! - Tail-end speculative hedging (idle workers race slow final chunks so downloads never stall at 99%)

use crate::{
    cancelled, parse_range, rejected, strong_etag, suffix, CancellationToken, DownloadRequest,
    Downloader, Error, Progress, RetryAfter,
};
use futures_util::{stream::FuturesUnordered, StreamExt};
use reqwest::header::{
    ACCEPT_ENCODING, ACCEPT_RANGES, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, IF_RANGE,
    RANGE, RETRY_AFTER,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub(crate) const PARALLEL_MIN_SIZE: u64 = 4 * 1024 * 1024;
const WORKERS_DIRECT: usize = 12;
const WORKERS_PROXY: usize = 16;
const CHUNK_MAX_ATTEMPTS_DIRECT: usize = 4;
const CHUNK_MAX_ATTEMPTS_PROXY: usize = 24;
const HEAD_MAX_ATTEMPTS_PROXY: usize = 20;
const META_PERSIST_INTERVAL: Duration = Duration::from_secs(2);
const META_PERSIST_CHUNKS: usize = 8;

fn net_timeout_err() -> Error {
    Error::Retryable {
        status: 408,
        retry_after: None,
    }
}

fn adaptive_chunk_size(total: u64) -> u64 {
    if total < 32 * 1024 * 1024 {
        2 * 1024 * 1024
    } else if total <= 512 * 1024 * 1024 {
        4 * 1024 * 1024
    } else {
        8 * 1024 * 1024
    }
}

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

struct DoneTracker {
    done_flags: Vec<bool>,
    meta: SegMeta,
    dirty_chunks: usize,
    last_persisted: Instant,
}

impl Downloader {
    /// Staggered hedged `HEAD` racing over proxy pool (launches backup probes every 250ms up to 4
    /// concurrent waves so a single slow proxy node never stalls startup).
    async fn probe_head_fast(
        &self,
        url: &reqwest::Url,
        is_cncb_dl: bool,
        token: &CancellationToken,
    ) -> Result<Option<reqwest::Response>, Error> {
        if !self.is_proxied {
            let attempts = if is_cncb_dl { 4 } else { 1 };
            for attempt in 0..attempts {
                let res = tokio::select! {
                    biased;
                    _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                    r = self.client
                        .head(url.clone())
                        .header(ACCEPT_ENCODING, "identity")
                        .timeout(Duration::from_secs(12))
                        .send() => r,
                };
                match res {
                    Ok(r) if r.status().as_u16() == 200 => return Ok(Some(r)),
                    Ok(r)
                        if (matches!(r.status().as_u16(), 408 | 429 | 500..=599)
                            || (is_cncb_dl && r.status().as_u16() == 404))
                            && attempt + 1 < attempts =>
                    {
                        tokio::select! {
                            biased;
                            _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
                        }
                    }
                    Ok(_) => return Ok(None),
                    Err(_) if attempt + 1 < attempts => {
                        tokio::select! {
                            biased;
                            _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                            _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                        }
                    }
                    Err(_) => return Ok(None),
                }
            }
            return Ok(None);
        }

        let max_in_flight = if is_cncb_dl { 3 } else { 4 };
        let hedge_delay = Duration::from_millis(if is_cncb_dl { 350 } else { 220 });
        let mut launched = 0usize;
        let mut inflight = FuturesUnordered::new();

        let make_fut = || {
            let client = self.chunk_client.clone();
            let u = url.clone();
            async move {
                client
                    .head(u)
                    .header(ACCEPT_ENCODING, "identity")
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await
            }
        };

        inflight.push(make_fut());
        launched += 1;

        while !inflight.is_empty() {
            let can_hedge = launched < HEAD_MAX_ATTEMPTS_PROXY && inflight.len() < max_in_flight;
            let outcome = if can_hedge {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                    next = inflight.next() => Some(next),
                    _ = tokio::time::sleep(hedge_delay) => None,
                }
            } else {
                tokio::select! {
                    biased;
                    _ = token.cancelled() => return Err(Error::Cancelled { bytes: 0 }),
                    next = inflight.next() => Some(next),
                }
            };

            let Some(Some(res)) = outcome else {
                if can_hedge {
                    inflight.push(make_fut());
                    launched += 1;
                }
                continue;
            };

            match res {
                Ok(r) if r.status().as_u16() == 200 => return Ok(Some(r)),
                Ok(r)
                    if matches!(r.status().as_u16(), 408 | 429 | 500..=599)
                        || (is_cncb_dl && r.status().as_u16() == 404) =>
                {
                    if launched < HEAD_MAX_ATTEMPTS_PROXY {
                        inflight.push(make_fut());
                        launched += 1;
                    }
                }
                Ok(_) => return Ok(None),
                Err(_) => {
                    if launched < HEAD_MAX_ATTEMPTS_PROXY {
                        inflight.push(make_fut());
                        launched += 1;
                    }
                }
            }
        }
        Ok(None)
    }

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

        let Some(head) = self.probe_head_fast(url, is_cncb_dl, token).await? else {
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
            chunk_size: adaptive_chunk_size(total),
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
        cancelled(token, resumed_bytes)?;

        let shared_file = Arc::new(Mutex::new(file_handle));
        let queue = Arc::new(Mutex::new(pending));
        let in_flight: Arc<Mutex<HashMap<usize, (Instant, usize)>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let chunk_done_atomics: Arc<Vec<AtomicBool>> = Arc::new(
            done_flags
                .iter()
                .map(|&d| AtomicBool::new(d))
                .collect(),
        );
        let done_state = Arc::new(Mutex::new(DoneTracker {
            done_flags,
            meta,
            dirty_chunks: 0,
            last_persisted: Instant::now(),
        }));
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
                let in_flight = in_flight.clone();
                let chunk_done_atomics = chunk_done_atomics.clone();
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

                        // 1. Pop next unstarted chunk from queue; if empty (tail phase) and proxied,
                        // speculatively hedge the oldest still-running chunk to eliminate 99% hangs!
                        let assignment: Option<(usize, bool)> = {
                            let mut q = queue.lock().unwrap_or_else(|e| e.into_inner());
                            if let Some(idx) = q.pop_front() {
                                let mut fl = in_flight.lock().unwrap_or_else(|e| e.into_inner());
                                fl.insert(idx, (Instant::now(), 1));
                                Some((idx, false))
                            } else if self.is_proxied {
                                let mut fl = in_flight.lock().unwrap_or_else(|e| e.into_inner());
                                let candidate = fl
                                    .iter()
                                    .filter(|(&idx, &(started, racers))| {
                                        !chunk_done_atomics[idx].load(Ordering::Acquire)
                                            && racers < 2
                                            && started.elapsed() >= Duration::from_secs(4)
                                    })
                                    .min_by_key(|(_, &(started, _))| started)
                                    .map(|(&idx, _)| idx);
                                if let Some(idx) = candidate {
                                    if let Some(entry) = fl.get_mut(&idx) {
                                        entry.1 += 1;
                                    }
                                    Some((idx, true))
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        };

                        let Some((idx, is_hedge)) = assignment else {
                            // If proxied and some tail chunks are still in-flight (not yet old enough to hedge),
                            // wait briefly before re-checking or exiting once all tail chunks complete.
                            if self.is_proxied {
                                let any_left = {
                                    let fl = in_flight.lock().unwrap_or_else(|e| e.into_inner());
                                    fl.keys()
                                        .any(|&i| !chunk_done_atomics[i].load(Ordering::Acquire))
                                };
                                if any_left {
                                    tokio::select! {
                                        biased;
                                        _ = token.cancelled() => break,
                                        _ = tokio::time::sleep(Duration::from_millis(250)) => continue,
                                    }
                                }
                            }
                            break;
                        };

                        let start = idx as u64 * chunk_size;
                        let end = (start + chunk_size).min(total) - 1;
                        let expected_len = (end - start + 1) as usize;

                        let mut last_err: Option<Error> = None;
                        let mut succeeded = false;

                        let chunk_attempts = if is_hedge {
                            // Speculative racer tries up to 8 fast nodes and backs off immediately if primary wins.
                            8
                        } else if self.is_proxied {
                            CHUNK_MAX_ATTEMPTS_PROXY
                        } else {
                            CHUNK_MAX_ATTEMPTS_DIRECT
                        };

                        for attempt in 0..chunk_attempts {
                            if token.is_cancelled()
                                || abort_flag.load(Ordering::SeqCst)
                                || chunk_done_atomics[idx].load(Ordering::Acquire)
                            {
                                succeeded = chunk_done_atomics[idx].load(Ordering::Acquire);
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
                                    &chunk_done_atomics[idx],
                                    !is_hedge,
                                    &live_bytes,
                                    resumed_bytes,
                                    &mut added,
                                    progress,
                                )
                                .await;
                            match res {
                                Ok(buf) => {
                                    // First finisher atomically claims disk write ownership for this chunk.
                                    if chunk_done_atomics[idx].swap(true, Ordering::AcqRel) {
                                        // Another racer already committed this chunk!
                                        if added > 0 {
                                            live_bytes.fetch_sub(added, Ordering::Relaxed);
                                        }
                                        succeeded = true;
                                        break;
                                    }
                                    let f_arc = shared_file.clone();
                                    let write_res = tokio::task::spawn_blocking(move || {
                                        let mut f = f_arc.lock().unwrap_or_else(|e| e.into_inner());
                                        f.seek(SeekFrom::Start(start))?;
                                        f.write_all(&buf)
                                    })
                                    .await;
                                    match write_res {
                                        Ok(Ok(())) => {
                                            if is_hedge {
                                                // Speculative racer did not count streaming bytes; add chunk size once now.
                                                let cur = live_bytes.fetch_add(
                                                    expected_len as u64,
                                                    Ordering::Relaxed,
                                                ) + expected_len as u64;
                                                progress(Progress {
                                                    bytes: cur.min(total),
                                                    total: Some(total),
                                                    resumed_from: resumed_bytes,
                                                });
                                            }
                                            let meta_to_persist = {
                                                let mut st = done_state
                                                    .lock()
                                                    .unwrap_or_else(|e| e.into_inner());
                                                st.done_flags[idx] = true;
                                                if !st.meta.done_chunks.contains(&idx) {
                                                    st.meta.done_chunks.push(idx);
                                                }
                                                st.dirty_chunks += 1;
                                                let should_flush = st.meta.strong_etag.is_some()
                                                    && (st.dirty_chunks >= META_PERSIST_CHUNKS
                                                        || st.last_persisted.elapsed()
                                                            >= META_PERSIST_INTERVAL);
                                                if should_flush {
                                                    st.dirty_chunks = 0;
                                                    st.last_persisted = Instant::now();
                                                    Some(st.meta.clone())
                                                } else {
                                                    None
                                                }
                                            };
                                            if let Some(m) = meta_to_persist {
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
                                            chunk_done_atomics[idx].store(false, Ordering::Release);
                                            if added > 0 {
                                                live_bytes.fetch_sub(added, Ordering::Relaxed);
                                            }
                                            last_err = Some(Error::Io(io_err));
                                            break;
                                        }
                                        Err(_) => {
                                            chunk_done_atomics[idx].store(false, Ordering::Release);
                                            if added > 0 {
                                                live_bytes.fetch_sub(added, Ordering::Relaxed);
                                            }
                                            last_err = Some(Error::Io(std::io::Error::other(
                                                "chunk write worker failed",
                                            )));
                                            break;
                                        }
                                    }
                                }
                                Err(ChunkError::AlreadyDone) => {
                                    if added > 0 {
                                        live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    }
                                    succeeded = true;
                                    break;
                                }
                                Err(ChunkError::ServerNoRange) => {
                                    if added > 0 {
                                        live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    }
                                    fallback_needed.store(true, Ordering::SeqCst);
                                    abort_flag.store(true, Ordering::SeqCst);
                                    return;
                                }
                                Err(ChunkError::Cancelled) => {
                                    if added > 0 {
                                        live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    }
                                    return;
                                }
                                Err(ChunkError::Fatal(err)) => {
                                    if added > 0 {
                                        live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    }
                                    last_err = Some(err);
                                    break;
                                }
                                Err(ChunkError::Retryable(err)) => {
                                    if added > 0 {
                                        live_bytes.fetch_sub(added, Ordering::Relaxed);
                                    }
                                    last_err = Some(err);
                                    if attempt + 1 < chunk_attempts {
                                        let is_fast_rotate = matches!(
                                            last_err,
                                            Some(Error::Transport(_))
                                                | Some(Error::Retryable { status: 408, .. })
                                        );
                                        let backoff = if self.is_proxied && is_fast_rotate {
                                            Duration::from_millis(60)
                                        } else {
                                            Duration::from_millis(200 * ((attempt as u64).min(3) + 1))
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

                        // Clean up in-flight tracking for this chunk.
                        {
                            let mut fl = in_flight.lock().unwrap_or_else(|e| e.into_inner());
                            if chunk_done_atomics[idx].load(Ordering::Acquire) {
                                fl.remove(&idx);
                            } else if let Some(entry) = fl.get_mut(&idx) {
                                entry.1 = entry.1.saturating_sub(1);
                                if entry.1 == 0 {
                                    fl.remove(&idx);
                                }
                            }
                        }

                        // A failed speculative hedge never aborts the download while primary is alive.
                        if is_hedge {
                            continue;
                        }

                        if !succeeded
                            && !chunk_done_atomics[idx].load(Ordering::Acquire)
                            && !token.is_cancelled()
                            && !abort_flag.load(Ordering::SeqCst)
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

        // Guaranteed final batched SegMeta flush if any dirty chunks exist (for clean resume on cancel/error).
        let final_meta = {
            let mut st = done_state.lock().unwrap_or_else(|e| e.into_inner());
            if st.dirty_chunks > 0 && st.meta.strong_etag.is_some() {
                st.dirty_chunks = 0;
                Some(st.meta.clone())
            } else {
                None
            }
        };
        if let Some(m) = final_meta {
            let mp = seg_meta_path.clone();
            let _ = tokio::task::spawn_blocking(move || {
                persist_seg_meta(&mp, &m);
            })
            .await;
        }

        // Flush file on disk before finalizing or preserving a resumable partial.
        // Skip blocking sync_all when cancelled on a non-resumable (no-ETag) file we are about to remove.
        let sync_res = if token.is_cancelled() && etag.is_none() {
            Ok(Ok(()))
        } else {
            let sync_arc = shared_file.clone();
            tokio::task::spawn_blocking(move || {
                let f = sync_arc.lock().unwrap_or_else(|e| e.into_inner());
                f.sync_all()
            })
            .await
        };
        drop(shared_file);

        if fallback_needed.load(Ordering::SeqCst) && !resumed {
            let _ = tokio::fs::remove_file(&seg_part).await;
            let _ = tokio::fs::remove_file(&seg_meta_path).await;
            return Ok(ParallelOutcome::NotEligible);
        }

        let committed_bytes: u64 = {
            let st = done_state.lock().unwrap_or_else(|e| e.into_inner());
            st.done_flags
                .iter()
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
            .done_flags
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
        chunk_done: &AtomicBool,
        track_live_bytes: bool,
        live_bytes: &AtomicU64,
        resumed_bytes: u64,
        added: &mut u64,
        progress: &F,
    ) -> Result<Vec<u8>, ChunkError>
    where
        F: Fn(Progress) + Send + Sync,
    {
        if chunk_done.load(Ordering::Acquire) {
            return Err(ChunkError::AlreadyDone);
        }

        let mut req = self
            .chunk_client
            .get(url.clone())
            .header(ACCEPT_ENCODING, "identity")
            .header(RANGE, format!("bytes={start}-{end}"));
        if let Some(et) = expected_etag {
            req = req.header(IF_RANGE, et);
        }

        let send_timeout = if self.is_proxied {
            Duration::from_secs(12)
        } else {
            Duration::from_secs(20)
        };
        let response = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(ChunkError::Cancelled),
            res = tokio::time::timeout(send_timeout, req.send()) => match res {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => return Err(ChunkError::Retryable(Error::Transport(e))),
                Err(_) => return Err(ChunkError::Retryable(net_timeout_err())),
            },
        };

        if chunk_done.load(Ordering::Acquire) {
            return Err(ChunkError::AlreadyDone);
        }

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
        let stream_started = Instant::now();
        let idle_timeout = if self.is_proxied {
            Duration::from_secs(12)
        } else {
            Duration::from_secs(25)
        };

        loop {
            if abort_flag.load(Ordering::SeqCst) {
                return Err(ChunkError::Cancelled);
            }
            if chunk_done.load(Ordering::Acquire) {
                return Err(ChunkError::AlreadyDone);
            }
            let item = tokio::select! {
                biased;
                _ = token.cancelled() => return Err(ChunkError::Cancelled),
                next = tokio::time::timeout(idle_timeout, stream.next()) => match next {
                    Ok(Some(Ok(c))) => c,
                    Ok(Some(Err(e))) => return Err(ChunkError::Retryable(Error::Transport(e))),
                    Ok(None) => break,
                    Err(_) => return Err(ChunkError::Retryable(net_timeout_err())),
                },
            };
            if buf.len() + item.len() > expected_len {
                return Err(ChunkError::Retryable(rejected(
                    "chunk body exceeds declared Content-Range",
                )));
            }
            buf.extend_from_slice(&item);
            if track_live_bytes {
                let n = item.len() as u64;
                *added += n;
                since_report += n;
                let cur = live_bytes.fetch_add(n, Ordering::Relaxed) + n;
                if since_report >= 256 * 1024 {
                    since_report = 0;
                    progress(Progress {
                        bytes: cur.min(total),
                        total: Some(total),
                        resumed_from: resumed_bytes,
                    });
                }
            }

            // Zombie-node abandonment (proxied mode only):
            // Only drop truly dead/trickling sockets (< 16 KiB/s after 10s, and never kill a chunk
            // that is already >= 50% complete and actively flowing!).
            if self.is_proxied && buf.len() * 2 < expected_len {
                let elapsed = stream_started.elapsed();
                if elapsed >= Duration::from_secs(10) && buf.len() < 160 * 1024 {
                    return Err(ChunkError::Retryable(net_timeout_err()));
                }
            }
        }

        if track_live_bytes && since_report > 0 {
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
    AlreadyDone,
    ServerNoRange,
    Cancelled,
    Retryable(Error),
    Fatal(Error),
}
