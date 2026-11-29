//! One HTTP response stream per invocation; no splitting, retries or implicit route changes.
//!
//! Callers own scheduling and must await cancellation before restarting the same target.
//! Sidecars live beside the destination (trusted, application-owned directory). Old
//! engine partials are never adopted. Files are not preallocated; progress counts writes.
//! Final publication uses a same-directory hard link: atomic no-clobber, no cross-FS
//! copy/rename alternative. Filesystems without hard-link support fail preserving the partial.
//! Keep the future alive until it returns after cancelling; dropping it is not graceful
//! cancellation. An already submitted OS write cannot be recalled; cancellation stops
//! subsequent writes and flushes the current write before returning.

#[cfg(feature = "budgeted-range-reader")]
pub mod budgeted_range_reader;
#[cfg(feature = "segment-staging-writer-unix")]
pub use budgeted_range_reader::segment_staging_writer;
mod diagnostics;
mod hf_redirect;
pub mod publication;
#[cfg(feature = "range-foundation")]
pub mod range_foundation;
#[cfg(feature = "request-budget-http-adapter")]
pub mod request_budget_http_adapter;
#[cfg(feature = "shared-request-budget")]
pub mod shared_request_budget;
pub use diagnostics::{SourceDiagnostic, TransportDiagnostics};

use futures_util::StreamExt;
use md5::{Digest, Md5};
use reqwest::header::{
    ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, ETAG, IF_RANGE, RANGE,
    RETRY_AFTER,
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
pub use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub enum NetworkRoute {
    Direct,
    Proxy(String),
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DownloadRequest {
    pub url: String,
    pub destination: PathBuf,
    pub size: Option<u64>,
    /// Optional full-file reference MD5, not a security or authenticity guarantee.
    pub md5: Option<String>,
}
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Progress {
    pub bytes: u64,
    pub total: Option<u64>,
    pub resumed_from: u64,
}
#[derive(Debug)]
pub struct DownloadResult {
    pub strong_etag: Option<String>,
    pub bytes: u64,
    pub md5_verified: bool,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RetryAfter {
    Seconds(u64),
    Date(SystemTime),
    Invalid(String),
}
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("destination already exists; not overwritten")]
    DestinationExists,
    #[error("another transfer owns this destination")]
    Busy,
    #[error("cancelled after {bytes} bytes")]
    Cancelled { bytes: u64 },
    #[error("unsafe resume rejected: {0}")]
    ResumeRejected(String),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("HTTP {status}; scheduler may retry according to {retry_after:?}")]
    Retryable {
        status: u16,
        retry_after: Option<RetryAfter>,
    },
    #[error("HTTP status {0}")]
    HttpStatus(u16),
    #[error("expected {expected} bytes, received {actual}")]
    SizeMismatch { expected: u64, actual: u64 },
    #[error("reference MD5 mismatch: expected {expected}, actual {actual}; partial retained")]
    Md5Mismatch { expected: String, actual: String },
    /// Original reqwest source chain retained (including TLS certificate errors).
    #[error("HTTP transport failed: {0}")]
    Transport(#[from] reqwest::Error),
    #[error("filesystem operation failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid sidecar: {0}")]
    Journal(#[from] serde_json::Error),
}
#[cfg(feature = "stream-publication-unix")]
#[derive(Debug)]
pub struct PublishedDownload {
    pub download: DownloadResult,
    pub receipt: publication::PublishedReceipt,
}
#[cfg(feature = "stream-publication-unix")]
#[derive(Debug, thiserror::Error)]
pub enum PublicationDownloadError {
    #[error(transparent)]
    Transfer(#[from] Error),
    #[error(transparent)]
    Publication(#[from] publication::PublicationError),
}
#[cfg(feature = "stream-publication-unix")]
impl From<std::io::Error> for PublicationDownloadError {
    fn from(e: std::io::Error) -> Self {
        Self::Transfer(Error::Io(e))
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    version: u32,
    source_identity: String,
    size: Option<u64>,
    md5: Option<String>,
    total: Option<u64>,
    strong_etag: Option<String>,
}
#[derive(Clone)]
pub struct Downloader {
    client: reqwest::Client,
}

pub fn sidecar_paths(destination: &Path) -> (PathBuf, PathBuf) {
    (
        suffix(destination, ".http-transfer.part"),
        suffix(destination, ".http-transfer.json"),
    )
}
fn suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}
fn rejected(reason: &str) -> Error {
    Error::ResumeRejected(reason.into())
}
fn strong_etag(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let s = headers.get(ETAG)?.to_str().ok()?;
    if s.starts_with('"') && s.ends_with('"') && s.len() >= 2 {
        Some(s.into())
    } else {
        None
    }
}
async fn regular_len(path: &Path) -> Result<Option<u64>, Error> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(m) if m.is_file() => Ok(Some(m.len())),
        Ok(_) => Err(rejected("sidecar must be a regular file, not a symlink")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
async fn ensure_absent(path: &Path) -> Result<(), Error> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(_) => Err(Error::DestinationExists),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
fn cancelled(token: &CancellationToken, bytes: u64) -> Result<(), Error> {
    if token.is_cancelled() {
        Err(Error::Cancelled { bytes })
    } else {
        Ok(())
    }
}

impl Downloader {
    pub fn new(route: NetworkRoute) -> Result<Self, Error> {
        // Never inherit environment proxies, including for explicitly proxied clients.
        let builder = reqwest::Client::builder()
            .no_proxy()
            // The scheduler owns retry attempts and waits, including protocol NACKs.
            // This does not disable TCP address attempts or unstarted pool recovery.
            .retry(reqwest::retry::never())
            .redirect(hf_redirect::policy())
            .connect_timeout(Duration::from_secs(30))
            .read_timeout(Duration::from_secs(60));
        let builder = match route {
            NetworkRoute::Direct => builder,
            NetworkRoute::Proxy(url) => builder.proxy(reqwest::Proxy::all(url)?),
        };
        Ok(Self {
            client: builder.build()?,
        })
    }

    /// Events are synchronous and must not block. The final Ok, not bytes == total,
    /// indicates validation and publication succeeded. No success event on mismatch.
    pub async fn download<F>(
        &self,
        request: &DownloadRequest,
        token: &CancellationToken,
        progress: F,
    ) -> Result<DownloadResult, Error>
    where
        F: Fn(Progress) + Send + Sync,
    {
        ensure_absent(&request.destination).await?;
        cancelled(token, 0)?;
        let url =
            reqwest::Url::parse(&request.url).map_err(|e| Error::InvalidRequest(e.to_string()))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(Error::InvalidRequest("only HTTP(S) is supported".into()));
        }
        if let Some(md5) = &request.md5 {
            if md5.len() != 32 || !md5.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(Error::InvalidRequest(
                    "MD5 must contain 32 hexadecimal characters".into(),
                ));
            }
        }
        let (partial, journal_path) = sidecar_paths(&request.destination);
        let lock_path = suffix(&request.destination, ".http-transfer.lock");
        regular_len(&lock_path).await?;
        // Persistent lock inode avoids unlink/recreate races between processes.
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)?;
        fs2::FileExt::try_lock_exclusive(&lock).map_err(|e| {
            if e.kind() == std::io::ErrorKind::WouldBlock {
                Error::Busy
            } else {
                Error::Io(e)
            }
        })?;
        ensure_absent(&request.destination).await?;
        let partial_len = regular_len(&partial).await?;
        let has_journal = regular_len(&journal_path).await?.is_some();
        if partial_len.is_some() != has_journal {
            return Err(rejected(
                "orphan partial or journal; preserve for explicit recovery",
            ));
        }
        let source_identity = format!("{:x}", sha2::Sha256::digest(request.url.as_bytes()));
        let mut journal = if has_journal {
            let value: serde_json::Value =
                serde_json::from_slice(&tokio::fs::read(&journal_path).await?)?;
            if value.get("version").and_then(|v| v.as_u64()) != Some(2)
                || value.get("url").is_some()
            {
                return Err(rejected(
                    "legacy or unsupported journal; explicit migration required, partial preserved",
                ));
            }
            let j: Journal = serde_json::from_value(value)?;
            if j.version != 2
                || j.source_identity != source_identity
                || j.size != request.size
                || j.md5 != request.md5
            {
                return Err(rejected("task metadata differs from journal"));
            }
            j
        } else {
            Journal {
                version: 2,
                source_identity,
                size: request.size,
                md5: request.md5.clone(),
                total: request.size,
                strong_etag: None,
            }
        };
        let offset = partial_len.unwrap_or(0);
        if journal.total.is_some_and(|n| offset > n) {
            return Err(rejected("partial exceeds total"));
        }
        // A complete partial can result from cancellation or failed publication.
        if partial_len.is_some() && journal.total == Some(offset) {
            return self
                .finish(
                    request,
                    token,
                    &partial,
                    &journal_path,
                    offset,
                    journal.strong_etag,
                )
                .await;
        }
        // Zero delta announces waiting for data, not a DNS/TLS/header milestone.
        progress(Progress {
            bytes: offset,
            total: journal.total,
            resumed_from: offset,
        });
        let response = self
            .response(request, token, url, &mut journal, offset, has_journal)
            .await?;
        if !has_journal {
            let mut jf = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&journal_path)
                .await?;
            jf.write_all(&serde_json::to_vec(&journal)?).await?;
            jf.flush().await?;
            jf.sync_all().await?;
        }
        let mut file = if partial_len.is_some() {
            tokio::fs::OpenOptions::new()
                .append(true)
                .open(&partial)
                .await?
        } else {
            tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&partial)
                .await?
        };
        let bytes =
            Self::stream_body(response, &mut file, &journal, offset, token, progress).await?;
        drop(file);
        self.finish(
            request,
            token,
            &partial,
            &journal_path,
            bytes,
            journal.strong_etag,
        )
        .await
    }

    /// Experimental Unix stream publication. No DB commit or cleanup is performed.
    #[cfg(feature = "stream-publication-unix")]
    pub async fn download_with_publication<F>(
        &self,
        request: &DownloadRequest,
        context: &publication::PublicationContext,
        token: &CancellationToken,
        progress: F,
    ) -> Result<PublishedDownload, PublicationDownloadError>
    where
        F: Fn(Progress) + Send + Sync,
    {
        #[cfg(not(unix))]
        {
            let _ = (request, context, token, progress);
            Err(publication::PublicationError::UnsupportedIdentity.into())
        }
        #[cfg(unix)]
        {
            cancelled(token, 0)?;
            let url = reqwest::Url::parse(&request.url)
                .map_err(|e| Error::InvalidRequest(e.to_string()))?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err(Error::InvalidRequest("only HTTP(S) is supported".into()).into());
            }
            let c = context.clone();
            let r = request.clone();
            let (session, mut journal, len) = tokio::task::spawn_blocking(move || {
                publication::stream::OwnedPartSession::open(c, r)
            })
            .await
            .map_err(|_| publication::PublicationError::Worker)??;
            let offset = len.unwrap_or(0);
            if journal.total.is_some_and(|n| offset > n) {
                return Err(rejected("partial exceeds total").into());
            }
            let session = if len.is_some() && journal.total == Some(offset) {
                session
            } else {
                let response = self
                    .response(request, token, url, &mut journal, offset, len.is_some())
                    .await?;
                let j = journal.clone();
                let session = tokio::task::spawn_blocking(move || {
                    let mut s = session;
                    s.bind_response(&j)?;
                    Ok::<_, PublicationDownloadError>(s)
                })
                .await
                .map_err(|_| publication::PublicationError::Worker)??;
                let mut file = session.writer()?;
                let outcome =
                    Self::stream_body(response, &mut file, &journal, offset, token, progress).await;
                // Join Tokio's pending filesystem work even on cancellation/error.
                drop(file.into_std().await);
                outcome?;
                session
            };
            let token = token.clone();
            tokio::task::spawn_blocking(move || session.finish(journal.total, token))
                .await
                .map_err(|_| publication::PublicationError::Worker)?
        }
    }

    async fn response(
        &self,
        request: &DownloadRequest,
        token: &CancellationToken,
        url: reqwest::Url,
        journal: &mut Journal,
        offset: u64,
        has_journal: bool,
    ) -> Result<reqwest::Response, Error> {
        let mut get = self.client.get(url).header(ACCEPT_ENCODING, "identity");
        if offset > 0 {
            let validator = journal
                .strong_etag
                .as_ref()
                .ok_or_else(|| rejected("no strong ETag; automatic resume forbidden"))?;
            if journal.total.is_none() {
                return Err(rejected("unknown original total"));
            }
            get = get
                .header(RANGE, format!("bytes={offset}-"))
                .header(IF_RANGE, validator);
        }
        let response = tokio::select! {
            biased;
            _ = token.cancelled() => return Err(Error::Cancelled { bytes: offset }),
            result = get.send() => result?,
        };
        let status = response.status().as_u16();
        if status == 429 || status == 503 {
            let retry_after = response.headers().get(RETRY_AFTER).map(|v| {
                let raw = String::from_utf8_lossy(v.as_bytes()).into_owned();
                if let Ok(n) = raw.parse() {
                    RetryAfter::Seconds(n)
                } else if let Ok(t) = httpdate::parse_http_date(&raw) {
                    RetryAfter::Date(t)
                } else {
                    RetryAfter::Invalid(raw)
                }
            });
            return Err(Error::Retryable {
                status,
                retry_after,
            });
        }
        if response
            .headers()
            .get(CONTENT_ENCODING)
            .is_some_and(|v| v != "identity")
        {
            return Err(rejected("encoded response not accepted"));
        }
        let content_len = response
            .headers()
            .get(CONTENT_LENGTH)
            .map(|v| {
                v.to_str()
                    .ok()
                    .and_then(|s| s.parse::<u64>().ok())
                    .ok_or_else(|| rejected("invalid Content-Length"))
            })
            .transpose()?;
        if offset > 0 {
            if status != 206 {
                return Err(rejected(
                    "resume requires 206; 200 is never appended or used to replace old data",
                ));
            }
            if strong_etag(response.headers()) != journal.strong_etag {
                return Err(rejected("strong ETag changed or absent"));
            }
            let range = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| rejected("missing Content-Range"))?;
            let (start, end, total) =
                parse_range(range).ok_or_else(|| rejected("malformed Content-Range"))?;
            if start != offset
                || Some(total) != journal.total
                || end.checked_add(1) != Some(total)
                || content_len.is_some_and(|n| n != total - start)
            {
                return Err(rejected(
                    "Content-Range start/end/total or body length differs",
                ));
            }
        } else {
            if status != 200 {
                return Err(Error::HttpStatus(status));
            }
            if response.headers().contains_key(CONTENT_RANGE) {
                return Err(rejected("unexpected Content-Range on 200"));
            }
            if let (Some(expected), Some(actual)) = (request.size, content_len) {
                if expected != actual {
                    return Err(Error::SizeMismatch { expected, actual });
                }
            }
            let total = request.size.or(content_len);
            let etag = strong_etag(response.headers());
            if has_journal {
                if journal.total != total || journal.strong_etag != etag {
                    return Err(rejected("empty partial validator changed"));
                }
            } else {
                journal.total = total;
                journal.strong_etag = etag;
            }
        }
        Ok(response)
    }

    async fn stream_body<F>(
        response: reqwest::Response,
        file: &mut tokio::fs::File,
        journal: &Journal,
        offset: u64,
        token: &CancellationToken,
        progress: F,
    ) -> Result<u64, Error>
    where
        F: Fn(Progress) + Send + Sync,
    {
        let mut bytes = offset;
        progress(Progress {
            bytes,
            total: journal.total,
            resumed_from: offset,
        });
        let mut stream = response.bytes_stream();
        let outcome: Result<(), Error> = async {
            loop {
                let chunk = tokio::select! {
                    biased;
                    _ = token.cancelled() => return Err(Error::Cancelled { bytes }),
                    next = stream.next() => match next { Some(c) => c?, None => break },
                };
                if journal
                    .total
                    .is_some_and(|n| chunk.len() as u64 > n.saturating_sub(bytes))
                {
                    return Err(rejected("body exceeds declared total"));
                }
                for piece in chunk.chunks(64 * 1024) {
                    cancelled(token, bytes)?;
                    file.write_all(piece).await?;
                    bytes += piece.len() as u64;
                    progress(Progress {
                        bytes,
                        total: journal.total,
                        resumed_from: offset,
                    });
                }
            }
            cancelled(token, bytes)?;
            if let Some(expected) = journal.total {
                if bytes != expected {
                    return Err(Error::SizeMismatch {
                        expected,
                        actual: bytes,
                    });
                }
            }
            Ok(())
        }
        .await;
        // Also flush on transport failure/cancel. IO failure takes precedence.
        file.flush().await?;
        file.sync_data().await?;
        outcome?;
        Ok(bytes)
    }

    async fn finish(
        &self,
        request: &DownloadRequest,
        token: &CancellationToken,
        partial: &Path,
        journal: &Path,
        bytes: u64,
        strong_etag: Option<String>,
    ) -> Result<DownloadResult, Error> {
        cancelled(token, bytes)?;
        if let Some(expected) = &request.md5 {
            let mut file = tokio::fs::File::open(partial).await?;
            let mut digest = Md5::new();
            let mut buffer = vec![0; 64 * 1024];
            loop {
                let n = tokio::select! { biased; _ = token.cancelled() => return Err(Error::Cancelled { bytes }), n = file.read(&mut buffer) => n? };
                if n == 0 {
                    break;
                }
                digest.update(&buffer[..n]);
            }
            let actual = format!("{:x}", digest.finalize());
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(Error::Md5Mismatch {
                    expected: expected.clone(),
                    actual,
                });
            }
        }
        cancelled(token, bytes)?;
        // Atomic publication is the success linearization point. No exists/rename race.
        match tokio::fs::hard_link(partial, &request.destination).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(Error::DestinationExists)
            }
            Err(e) => return Err(e.into()),
        }
        // Publication succeeded; cleanup failures must not misreport a failed transfer.
        let _ = tokio::fs::remove_file(partial).await;
        let _ = tokio::fs::remove_file(journal).await;
        Ok(DownloadResult {
            strong_etag,
            bytes,
            md5_verified: request.md5.is_some(),
        })
    }
}
#[cfg(test)]
mod round43_phase_tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    async fn fixture(
        response: &'static [u8],
        delay: Duration,
    ) -> (
        DownloadRequest,
        tempfile::TempDir,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 2048];
            socket.read(&mut request).await.unwrap();
            tokio::time::sleep(delay).await;
            let _ = socket.write_all(response).await;
        });
        let dir = tempfile::tempdir().unwrap();
        let request = DownloadRequest {
            url: format!("http://{addr}/synthetic"),
            destination: dir.path().join("data"),
            size: None,
            md5: None,
        };
        (request, dir, server)
    }
    #[tokio::test]
    async fn waiting_response_has_zero_progress_before_timeout() {
        tokio::time::timeout(Duration::from_secs(3), async {
            let (request, _dir, server) = fixture(b"", Duration::from_millis(150)).await;
            let downloader = Downloader {
                client: reqwest::Client::builder()
                    .no_proxy()
                    .read_timeout(Duration::from_millis(50))
                    .build()
                    .unwrap(),
            };
            let events = Arc::new(Mutex::new(Vec::new()));
            let out = events.clone();
            let error = downloader
                .download(&request, &CancellationToken::new(), move |p| {
                    out.lock().unwrap().push(p)
                })
                .await
                .unwrap_err();
            assert!(matches!(error, Error::Transport(ref e) if e.is_timeout() && !e.is_connect()));
            let events = events.lock().unwrap();
            assert!(!events.is_empty());
            assert!(events.iter().all(|p| p.bytes == 0));
            drop(events);
            assert!(!request.destination.exists());
            server.await.unwrap();
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn midbody_short_keeps_written_partial() {
        tokio::time::timeout(Duration::from_secs(3), async {
            let (request, _dir, server) = fixture(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\nETag: \"fixed\"\r\nConnection: close\r\n\r\nabc", Duration::ZERO).await;
            let events = Arc::new(Mutex::new(Vec::new()));
            let out = events.clone();
            let error = Downloader::new(NetworkRoute::Direct).unwrap().download(&request, &CancellationToken::new(), move |p| out.lock().unwrap().push(p)).await.unwrap_err();
            assert!(matches!(error, Error::Transport(_) | Error::SizeMismatch { .. }));
            assert!(events.lock().unwrap().iter().any(|p| p.bytes == 3));
            let (part, journal) = sidecar_paths(&request.destination);
            assert_eq!(tokio::fs::read(part).await.unwrap(), b"abc");
            assert!(journal.exists());
            assert!(!request.destination.exists());
            server.await.unwrap();
        }).await.unwrap();
    }
    #[tokio::test]
    async fn empty_body_completes_legitimately() {
        tokio::time::timeout(Duration::from_secs(3), async {
            let (request, _dir, server) = fixture(
                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                Duration::ZERO,
            )
            .await;
            let result = Downloader::new(NetworkRoute::Direct)
                .unwrap()
                .download(&request, &CancellationToken::new(), |_| {})
                .await
                .unwrap();
            assert_eq!(result.bytes, 0);
            assert_eq!(
                tokio::fs::metadata(&request.destination)
                    .await
                    .unwrap()
                    .len(),
                0
            );
            assert!(!sidecar_paths(&request.destination).0.exists());
            server.await.unwrap();
        })
        .await
        .unwrap();
    }
}

fn parse_range(s: &str) -> Option<(u64, u64, u64)> {
    let (range, total) = s.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let (start, end, total) = (start.parse().ok()?, end.parse().ok()?, total.parse().ok()?);
    if start <= end && end < total {
        Some((start, end, total))
    } else {
        None
    }
}
