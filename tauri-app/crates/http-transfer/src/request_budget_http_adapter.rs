//! Default-off, direct-only experiment. Bounds logical Reserved + Leased requests,
//! not idle connections, TCP accepts or OS sockets. No legacy downloader/probe wiring.
//! The trusted owner must register each logical object once and reuse its file handle
//! for every segment, retry and probe. Registering duplicates is not deduplication.

use crate::shared_request_budget::{
    BudgetError, BudgetLimits, FileScope, HttpScheme, PendingRequest, RequestBudget, RequestPermit,
    SourceKey, Take,
};
use crate::CancellationToken;
use std::{pin::Pin, sync::Arc, time::Duration};
use tokio::sync::Notify;

#[derive(Debug, thiserror::Error)]
pub enum AdapterError {
    #[error("unsupported or invalid URL")]
    Url,
    #[error("foreign session or origin")]
    Foreign,
    #[error("cancelled")]
    Cancelled,
    #[error("invalid range")]
    Range,
    #[error("budget rejected: {0:?}")]
    Budget(BudgetError),
    #[error("HTTP transport failed")]
    Transport,
    #[error("HTTP status rejected")]
    Status,
}
impl From<BudgetError> for AdapterError {
    fn from(e: BudgetError) -> Self {
        Self::Budget(e)
    }
}

fn canonical(raw: &str) -> Result<(reqwest::Url, SourceKey), AdapterError> {
    let url = reqwest::Url::parse(raw).map_err(|_| AdapterError::Url)?;
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(AdapterError::Url);
    }
    let key = source_key(&url)?;
    Ok((url, key))
}
fn source_key(url: &reqwest::Url) -> Result<SourceKey, AdapterError> {
    let scheme = match url.scheme() {
        "http" => HttpScheme::Http,
        "https" => HttpScheme::Https,
        _ => return Err(AdapterError::Url),
    };
    let host = url.host_str().ok_or(AdapterError::Url)?;
    let port = url.port_or_known_default().ok_or(AdapterError::Url)?;
    SourceKey::from_normalized_authority(scheme, host, port).map_err(|_| AdapterError::Url)
}
struct Core {
    pool: RequestBudget,
    changed: Notify,
    client: reqwest::Client,
    #[cfg(feature = "budgeted-range-reader")]
    serial: u64,
    #[cfg(feature = "budgeted-range-reader")]
    resource_counter: std::sync::atomic::AtomicU64,
    #[cfg(test)]
    send_invoked: std::sync::atomic::AtomicUsize,
    #[cfg(all(test, feature = "budgeted-range-reader"))]
    chunks_observed: std::sync::atomic::AtomicUsize,
    #[cfg(all(test, feature = "two-segment-discard"))]
    headers_observed: std::sync::atomic::AtomicUsize,
}
/// Clones share one private budget and HTTP connection pool. Small synthetic limits only.
#[derive(Clone)]
pub struct ExperimentalSession {
    core: Arc<Core>,
}
struct FileOwner {
    scope: Option<FileScope>,
    key: SourceKey,
    core: Arc<Core>,
}
impl FileOwner {
    fn scope(&self) -> &FileScope {
        self.scope.as_ref().expect("live file scope")
    }
}
impl Drop for FileOwner {
    fn drop(&mut self) {
        drop(self.scope.take());
        self.core.changed.notify_waiters();
    }
}
#[derive(Clone)]
pub struct ExperimentFile {
    owner: Arc<FileOwner>,
}
impl ExperimentFile {
    /// Stops admission; does not cancel or release already leased network bodies.
    pub fn close(&self) -> Result<(), AdapterError> {
        let result = self.owner.scope().close();
        self.owner.core.changed.notify_waiters();
        result.map_err(Into::into)
    }
}
struct WaitingOwner {
    ticket: Option<PendingRequest>,
    file: Arc<FileOwner>,
}
impl Drop for WaitingOwner {
    fn drop(&mut self) {
        drop(self.ticket.take());
        self.file.core.changed.notify_waiters();
    }
}
struct LeaseOwner {
    permit: Option<RequestPermit>,
    file: Arc<FileOwner>,
}
impl Drop for LeaseOwner {
    fn drop(&mut self) {
        drop(self.permit.take());
        self.file.core.changed.notify_waiters();
    }
}
// Explicit nested frame: cancellation of the outer generator invokes this Drop.
// Neither generator field order nor select temporary order owns the lease contract.
struct OwnedIo<F, L> {
    io: Option<Pin<Box<F>>>,
    lease: Option<L>,
}
impl<F, L> OwnedIo<F, L> {
    fn new(io: F, lease: L) -> Self {
        Self {
            io: Some(Box::pin(io)),
            lease: Some(lease),
        }
    }
    fn finish(mut self) -> L {
        drop(self.io.take());
        self.lease.take().expect("owned lease")
    }
}
impl<F, L> Drop for OwnedIo<F, L> {
    fn drop(&mut self) {
        drop(self.io.take());
        drop(self.lease.take());
    }
}
#[derive(Clone, Copy)]
pub enum RequestKind {
    Head,
    Get,
    Range { first: u64, last: u64 },
}
impl ExperimentalSession {
    pub fn new(global: u64, source: u64, file: u64) -> Result<Self, AdapterError> {
        if global > 3 || source > 2 {
            return Err(BudgetError::InvalidLimits.into());
        }
        let pool = RequestBudget::new(BudgetLimits::checked(global, source, file, 8, 8, 8)?)?;
        #[cfg(feature = "budgeted-range-reader")]
        let serial = next_serial(&SESSION_SERIAL)?;
        let client = reqwest::Client::builder();
        #[cfg(feature = "budgeted-range-reader")]
        let client = client.no_gzip().no_brotli().no_deflate().no_zstd();
        let client = client
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| AdapterError::Transport)?;
        Ok(Self {
            core: Arc::new(Core {
                pool,
                changed: Notify::new(),
                client,
                #[cfg(feature = "budgeted-range-reader")]
                serial,
                #[cfg(feature = "budgeted-range-reader")]
                resource_counter: std::sync::atomic::AtomicU64::new(0),
                #[cfg(test)]
                send_invoked: std::sync::atomic::AtomicUsize::new(0),
                #[cfg(all(test, feature = "budgeted-range-reader"))]
                chunks_observed: std::sync::atomic::AtomicUsize::new(0),
                #[cfg(all(test, feature = "two-segment-discard"))]
                headers_observed: std::sync::atomic::AtomicUsize::new(0),
            }),
        })
    }
    /// Trusted session owner registers once per logical object, not once per attempt.
    pub fn register_file(&self, url: &str) -> Result<ExperimentFile, AdapterError> {
        let (url, key) = canonical(url)?;
        let pool_key = source_key(&url)?;
        let scope = self.core.pool.register_file(pool_key);
        self.core.changed.notify_waiters();
        Ok(ExperimentFile {
            owner: Arc::new(FileOwner {
                scope: Some(scope?),
                key,
                core: self.core.clone(),
            }),
        })
    }
    pub fn close(&self) -> Result<(), AdapterError> {
        let result = self.core.pool.close();
        self.core.changed.notify_waiters();
        result.map_err(Into::into)
    }
    async fn acquire(
        &self,
        file: &ExperimentFile,
        token: &CancellationToken,
    ) -> Result<LeaseOwner, AdapterError> {
        if !Arc::ptr_eq(&self.core, &file.owner.core) {
            return Err(AdapterError::Foreign);
        }
        if token.is_cancelled() {
            return Err(AdapterError::Cancelled);
        }
        let ticket = self.core.pool.enqueue(file.owner.scope());
        self.core.changed.notify_waiters();
        let mut waiting = WaitingOwner {
            ticket: Some(ticket?),
            file: file.owner.clone(),
        };
        loop {
            let notified = self.core.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if token.is_cancelled() {
                return Err(AdapterError::Cancelled);
            }
            match waiting.ticket.as_mut().expect("live ticket").try_take()? {
                Take::Granted(permit) => {
                    let lease = LeaseOwner {
                        permit: Some(permit),
                        file: file.owner.clone(),
                    };
                    if token.is_cancelled() {
                        return Err(AdapterError::Cancelled);
                    }
                    return Ok(lease);
                }
                Take::Pending => {}
            }
            tokio::select! { biased;
                _ = token.cancelled() => return Err(AdapterError::Cancelled),
                _ = &mut notified => {}
            }
        }
    }
    pub async fn request(
        &self,
        file: &ExperimentFile,
        raw: &str,
        kind: RequestKind,
        token: &CancellationToken,
    ) -> Result<BudgetedResponse, AdapterError> {
        let (url, key) = canonical(raw)?;
        if !Arc::ptr_eq(&self.core, &file.owner.core) || key != file.owner.key {
            return Err(AdapterError::Foreign);
        }
        let mut builder = match kind {
            RequestKind::Head => self.core.client.head(url),
            RequestKind::Get | RequestKind::Range { .. } => self.core.client.get(url),
        }
        .header(reqwest::header::ACCEPT_ENCODING, "identity");
        if let RequestKind::Range { first, last } = kind {
            if first > last {
                return Err(AdapterError::Range);
            }
            builder = builder.header(reqwest::header::RANGE, format!("bytes={first}-{last}"));
        }
        self.send_builder(file, builder, token).await
    }
    async fn send_builder(
        &self,
        file: &ExperimentFile,
        builder: reqwest::RequestBuilder,
        token: &CancellationToken,
    ) -> Result<BudgetedResponse, AdapterError> {
        let lease = self.acquire(file, token).await?;
        if token.is_cancelled() {
            return Err(AdapterError::Cancelled);
        }
        #[cfg(test)]
        self.core
            .send_invoked
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let mut frame = OwnedIo::new(builder.send(), lease);
        let response = {
            let send = frame.io.as_mut().expect("send future");
            tokio::select! { biased;
                _ = token.cancelled() => return Err(AdapterError::Cancelled),
                result = send => result.map_err(|_| AdapterError::Transport)?,
            }
        };
        let lease = frame.finish();
        Ok(BudgetedResponse {
            response: Some(response),
            lease: Some(lease),
        })
    }
}
/// No raw response/stream escape. Headers-ready does NOT release admission.
pub struct BudgetedResponse {
    response: Option<reqwest::Response>,
    lease: Option<LeaseOwner>,
}
impl BudgetedResponse {
    pub fn status(&self) -> Option<u16> {
        self.response.as_ref().map(|r| r.status().as_u16())
    }
    /// Explicit status policy; rejected response is destroyed before releasing admission.
    pub fn require_status(&mut self, expected: u16) -> Result<(), AdapterError> {
        if self.status() == Some(expected) {
            Ok(())
        } else {
            self.finish_body();
            Err(AdapterError::Status)
        }
    }
    fn finish_body(&mut self) {
        drop(self.response.take());
        drop(self.lease.take());
    }
    /// Dropping this borrowed future alone leaves the response and lease alive.
    /// Only observed EOF, an error, explicit token cancellation or wrapper Drop releases.
    pub async fn read_next(
        &mut self,
        token: &CancellationToken,
    ) -> Result<Option<Vec<u8>>, AdapterError> {
        let Some(response) = self.response.as_mut() else {
            return Ok(None);
        };
        let result = {
            let read = response.chunk();
            tokio::pin!(read);
            tokio::select! { biased;
                _ = token.cancelled() => Err(AdapterError::Cancelled),
                result = &mut read => result.map_err(|_| AdapterError::Transport),
            }
        };
        match result {
            Ok(Some(bytes)) => {
                #[cfg(all(test, feature = "budgeted-range-reader"))]
                if let Some(lease) = &self.lease {
                    lease
                        .file
                        .core
                        .chunks_observed
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
                Ok(Some(bytes.to_vec()))
            }
            Ok(None) => {
                self.finish_body();
                Ok(None)
            }
            Err(e) => {
                self.finish_body();
                Err(e)
            }
        }
    }
}
impl Drop for BudgetedResponse {
    fn drop(&mut self) {
        self.finish_body();
    }
}

#[cfg(feature = "budgeted-range-reader")]
static SESSION_SERIAL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
#[cfg(feature = "budgeted-range-reader")]
fn next_serial(counter: &std::sync::atomic::AtomicU64) -> Result<u64, AdapterError> {
    use std::sync::atomic::Ordering::Relaxed;
    let mut current = counter.load(Relaxed);
    loop {
        let next = current.checked_add(1).ok_or(AdapterError::Foreign)?;
        match counter.compare_exchange_weak(current, next, Relaxed, Relaxed) {
            Ok(_) => return Ok(current),
            Err(observed) => current = observed,
        }
    }
}

/// Immutable locator/file/core binding; never exposes URL, client or file handles.
#[cfg(feature = "budgeted-range-reader")]
pub(crate) struct BoundResource {
    #[cfg(all(
        unix,
        feature = "segment-staging-writer-unix",
        feature = "stream-publication-unix"
    ))]
    exact_locator_sha256: String,
    url: reqwest::Url,
    file: ExperimentFile,
    session: ExperimentalSession,
    key: String,
}
#[cfg(feature = "budgeted-range-reader")]
impl ExperimentalSession {
    pub(crate) fn register_bound(&self, raw: &str) -> Result<BoundResource, AdapterError> {
        let (url, key) = canonical(raw)?;
        let counter = next_serial(&self.core.resource_counter)?;
        let scope = self.core.pool.register_file(source_key(&url)?);
        self.core.changed.notify_waiters();
        let file = ExperimentFile {
            owner: Arc::new(FileOwner {
                scope: Some(scope?),
                key,
                core: self.core.clone(),
            }),
        };
        #[cfg(all(
            unix,
            feature = "segment-staging-writer-unix",
            feature = "stream-publication-unix"
        ))]
        use sha2::Digest;
        Ok(BoundResource {
            #[cfg(all(
                unix,
                feature = "segment-staging-writer-unix",
                feature = "stream-publication-unix"
            ))]
            exact_locator_sha256: format!("{:x}", sha2::Sha256::digest(raw.as_bytes())),
            url,
            file,
            session: self.clone(),
            key: format!("r{}:{counter}", self.core.serial),
        })
    }
}
#[cfg(feature = "budgeted-range-reader")]
pub(crate) enum BoundRange<'a> {
    Probe,
    Segment {
        range: crate::range_foundation::ByteRange,
        validator: &'a [u8],
    },
}
#[cfg(feature = "budgeted-range-reader")]
impl BoundResource {
    #[cfg(all(
        unix,
        feature = "segment-staging-writer-unix",
        feature = "stream-publication-unix"
    ))]
    pub(crate) fn matches_locator_identity(&self, identity: &str) -> bool {
        self.exact_locator_sha256 == identity
    }
    pub(crate) fn key(&self) -> &str {
        &self.key
    }
    /// Scope availability is bound to this resource; phase counts are pool-wide.
    #[cfg(any(
        feature = "two-segment-discard",
        feature = "segment-staging-writer-unix"
    ))]
    pub(crate) fn current_budget(
        &self,
    ) -> Result<crate::shared_request_budget::BudgetView, AdapterError> {
        if !Arc::ptr_eq(&self.session.core, &self.file.owner.core) {
            return Err(AdapterError::Foreign);
        }
        self.session
            .core
            .pool
            .snapshot(self.file.owner.scope())
            .map_err(Into::into)
    }
    pub(crate) async fn send_bound(
        &self,
        request: BoundRange<'_>,
        token: &CancellationToken,
    ) -> Result<BudgetedResponse, AdapterError> {
        let mut builder = self
            .session
            .core
            .client
            .get(self.url.clone())
            .header(reqwest::header::ACCEPT_ENCODING, "identity");
        let (first, last) = match request {
            BoundRange::Probe => (0, 0),
            BoundRange::Segment { range, validator } => {
                let value = reqwest::header::HeaderValue::from_bytes(validator)
                    .map_err(|_| AdapterError::Range)?;
                builder = builder.header(reqwest::header::IF_RANGE, value);
                (
                    range.start(),
                    range
                        .end_exclusive()
                        .checked_sub(1)
                        .ok_or(AdapterError::Range)?,
                )
            }
        };
        builder = builder.header(reqwest::header::RANGE, format!("bytes={first}-{last}"));
        self.session.send_builder(&self.file, builder, token).await
    }
    #[cfg(all(test, feature = "two-segment-discard"))]
    pub(crate) fn observed_headers(&self) -> usize {
        self.session
            .core
            .headers_observed
            .load(std::sync::atomic::Ordering::SeqCst)
    }
    #[cfg(test)]
    pub(crate) fn observed_chunks(&self) -> usize {
        self.session
            .core
            .chunks_observed
            .load(std::sync::atomic::Ordering::SeqCst)
    }
    #[cfg(test)]
    pub(crate) fn ledger(&self) -> (usize, usize, usize) {
        let v = self
            .session
            .core
            .pool
            .snapshot(self.file.owner.scope())
            .unwrap();
        (
            v.leased as usize,
            v.queued as usize,
            self.session
                .core
                .send_invoked
                .load(std::sync::atomic::Ordering::SeqCst),
        )
    }
}

/// Selected owned bytes only, not a response/header-map accessor or a permit escape.
#[cfg(feature = "budgeted-range-reader")]
pub(crate) struct SelectedMetadata {
    pub(crate) status: u16,
    pub(crate) headers: [Vec<Vec<u8>>; 4],
    pub(crate) redirected: bool,
    pub(crate) challenge: bool,
}
#[cfg(feature = "budgeted-range-reader")]
impl BudgetedResponse {
    pub(crate) fn selected_metadata(
        &self,
        bound: &BoundResource,
    ) -> Result<SelectedMetadata, AdapterError> {
        let r = self.response.as_ref().ok_or(AdapterError::Status)?;
        #[cfg(all(test, feature = "two-segment-discard"))]
        bound
            .session
            .core
            .headers_observed
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let h = r.headers();
        Ok(SelectedMetadata {
            status: r.status().as_u16(),
            headers: selected_headers(h),
            redirected: r.url() != &bound.url,
            challenge: matches!(r.status().as_u16(), 401 | 403 | 407)
                || h.contains_key(reqwest::header::WWW_AUTHENTICATE)
                || h.contains_key(reqwest::header::PROXY_AUTHENTICATE),
        })
    }
}
#[cfg(feature = "budgeted-range-reader")]
pub(crate) fn selected_headers(h: &reqwest::header::HeaderMap) -> [Vec<Vec<u8>>; 4] {
    use reqwest::header::{CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, ETAG};
    [CONTENT_RANGE, ETAG, CONTENT_ENCODING, CONTENT_LENGTH].map(|name| {
        h.get_all(name)
            .iter()
            .map(|v| v.as_bytes().to_vec())
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        future::Future,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Mutex,
        },
        task::{Context, Poll, Wake, Waker},
    };
    struct Counter(AtomicUsize);
    impl Wake for Counter {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
        fn wake_by_ref(self: &Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
    fn poll<F: Future>(f: Pin<&mut F>, counter: &Arc<Counter>) -> Poll<F::Output> {
        f.poll(&mut Context::from_waker(&Waker::from(counter.clone())))
    }
    fn session(g: u64, s: u64, f: u64) -> ExperimentalSession {
        ExperimentalSession::new(g, s, f).unwrap()
    }
    fn file(s: &ExperimentalSession, port: u16) -> ExperimentFile {
        s.register_file(&format!("http://127.0.0.1:{port}/"))
            .unwrap()
    }
    fn view(
        s: &ExperimentalSession,
        f: &ExperimentFile,
    ) -> crate::shared_request_budget::BudgetView {
        s.core.pool.snapshot(f.owner.scope()).unwrap()
    }
    async fn bounded<F: Future>(f: F) -> F::Output {
        tokio::time::timeout(Duration::from_secs(5), f)
            .await
            .expect("watchdog")
    }

    #[tokio::test]
    async fn headers_hold_private_ledger() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        bounded(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!(
                "http://127.0.0.1:{}/",
                listener.local_addr().unwrap().port()
            );
            let s = session(1, 1, 1);
            let f = s.register_file(&url).unwrap();
            let token = CancellationToken::new();
            // No spawned peer: join owns both futures, drops both on assertion/timeout.
            let (response, socket) =
                tokio::join!(s.request(&f, &url, RequestKind::Get, &token), async {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut bytes = Vec::new();
                    while !bytes.ends_with(b"\r\n\r\n") {
                        bytes.push(socket.read_u8().await.unwrap());
                        assert!(bytes.len() < 8192);
                    }
                    socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\n")
                        .await
                        .unwrap();
                    socket
                });
            let mut response = response.unwrap();
            assert_eq!(view(&s, &f).leased, 1, "headers must retain lease");
            let count = Arc::new(Counter(AtomicUsize::new(0)));
            let mut second = Box::pin(s.request(&f, &url, RequestKind::Get, &token));
            assert!(poll(second.as_mut(), &count).is_pending());
            assert_eq!((view(&s, &f).leased, view(&s, &f).queued), (1, 1));
            assert_eq!(s.core.send_invoked.load(Ordering::SeqCst), 1);
            let mut read = Box::pin(response.read_next(&token));
            assert!(poll(read.as_mut(), &count).is_pending());
            drop(read);
            assert_eq!(view(&s, &f).leased, 1);
            drop(second);
            drop(response);
            drop(socket);
            assert_eq!(view(&s, &f).leased, 0);
        })
        .await;
    }
    #[test]
    fn canonical_aliases_and_rejections() {
        for (a, b) in [
            ("http://EXAMPLE.test:80/a", "http://example.test/b"),
            ("http://127.1/", "http://127.0.0.1/"),
            ("http://0177.0.0.1/", "http://127.0.0.1/"),
            ("http://0x7f000001/", "http://127.0.0.1/"),
            ("http://127.0.0.0x/", "http://127.0.0.0/"),
            ("http://0x/", "http://0.0.0.0/"),
            ("http://bücher.test/", "http://xn--bcher-kva.test/"),
        ] {
            assert!(canonical(a).unwrap().1 == canonical(b).unwrap().1);
        }
        for raw in [
            "http://u@127.0.0.1/",
            "http://:x@127.0.0.1/",
            "http://[::1]/",
            "http://[fe80::1%25en0]/",
            "http://example.test./",
            "http://127.0.0.1:0/",
            "ftp://example.test/",
            "http://example.test/#x",
            "http:///",
            "http://example.test:65536/",
        ] {
            assert!(canonical(raw).is_err(), "{raw}");
        }
        assert!(
            canonical("http://example.test/").unwrap().1
                != canonical("https://example.test/").unwrap().1
        );
        assert!(
            canonical("http://example.test/").unwrap().1
                != canonical("http://example.test:81/").unwrap().1
        );
    }
    #[tokio::test]
    async fn waiting_no_self_wake_release_and_cancel() {
        bounded(async {
            let s = session(1, 1, 1);
            let a = file(&s, 80);
            let b = file(&s, 81);
            let token = CancellationToken::new();
            let lease = s.acquire(&a, &token).await.unwrap();
            let count = Arc::new(Counter(AtomicUsize::new(0)));
            let mut waiting = Box::pin(s.acquire(&b, &token));
            assert!(poll(waiting.as_mut(), &count).is_pending());
            assert_eq!(view(&s, &a).queued, 1);
            assert_eq!(count.0.load(Ordering::SeqCst), 0);
            drop(lease); // Pending-before-await, waiter already enabled.
            assert!(count.0.load(Ordering::SeqCst) > 0);
            let granted = waiting.await.unwrap();
            assert_eq!(view(&s, &b).leased, 1);
            let cancel = CancellationToken::new();
            let mut queued = Box::pin(s.acquire(&a, &cancel));
            assert!(poll(queued.as_mut(), &count).is_pending());
            cancel.cancel();
            drop(granted); // cancellation competes with reservation
            assert!(matches!(queued.await, Err(AdapterError::Cancelled)));
            assert_eq!(view(&s, &a).reserved, 0);
            assert_eq!(view(&s, &a).leased, 0);
            // Release before waiter registration is observed synchronously.
            drop(s.acquire(&a, &token).await.unwrap());
            drop(s.acquire(&b, &token).await.unwrap());
        })
        .await;
    }
    #[tokio::test]
    async fn notify_registration_windows() {
        bounded(async {
            let s = session(1, 1, 1);
            let a = file(&s, 80);
            let token = CancellationToken::new();
            for before_check in [true, false] {
                let lease = s.acquire(&a, &token).await.unwrap();
                let ticket = s.core.pool.enqueue(a.owner.scope()).unwrap();
                s.core.changed.notify_waiters();
                let mut waiting = WaitingOwner {
                    ticket: Some(ticket),
                    file: a.owner.clone(),
                };
                let notification = s.core.changed.notified();
                tokio::pin!(notification);
                notification.as_mut().enable();
                let lease = if before_check {
                    drop(lease);
                    None
                } else {
                    Some(lease)
                };
                let taken = waiting.ticket.as_mut().unwrap().try_take().unwrap();
                if before_check {
                    assert!(matches!(taken, Take::Granted(_)));
                } else {
                    assert!(matches!(taken, Take::Pending));
                    drop(lease);
                    notification.await;
                    assert!(matches!(
                        waiting.ticket.as_mut().unwrap().try_take().unwrap(),
                        Take::Granted(_)
                    ));
                }
            }
        })
        .await;
    }
    #[tokio::test]
    async fn dimensions_close_and_last_owner() {
        bounded(async {
            for fcap in [1, 2] {
                let s = session(3, 2, fcap);
                let a = file(&s, 80);
                let b = file(&s, 80);
                let c = file(&s, 81);
                let token = CancellationToken::new();
                let first = s.acquire(&a, &token).await.unwrap();
                let counter = Arc::new(Counter(AtomicUsize::new(0)));
                let mut same = Box::pin(s.acquire(&a, &token));
                if fcap == 1 {
                    assert!(poll(same.as_mut(), &counter).is_pending());
                    drop(same);
                } else {
                    drop(same.await.unwrap());
                }
                let second = s.acquire(&b, &token).await.unwrap();
                let mut blocked = Box::pin(s.acquire(&b, &token));
                assert!(poll(blocked.as_mut(), &counter).is_pending());
                let third = s.acquire(&c, &token).await.unwrap();
                assert_eq!(view(&s, &a).global_available, 0);
                a.close().unwrap();
                assert_eq!(view(&s, &a).leased, 3);
                s.close().unwrap();
                assert!(blocked.await.is_err());
                drop((first, second, third));
                assert_eq!(view(&s, &a).leased, 0);
            }
            let s = session(1, 1, 1);
            let a = file(&s, 80);
            let copy = a.clone();
            let weak = Arc::downgrade(&a.owner);
            let token = CancellationToken::new();
            let lease = s.acquire(&a, &token).await.unwrap();
            drop((a, copy));
            assert!(weak.upgrade().is_some());
            drop(lease);
            assert!(weak.upgrade().is_none());
            for port in 80..96 {
                drop(file(&s, port));
            } // bounded source/file slots reclaimed
        })
        .await;
    }
    #[tokio::test]
    async fn dropped_waiter_and_abort_join_reclaim() {
        bounded(async {
            let s = session(1, 1, 1);
            let a = file(&s, 80);
            let b = file(&s, 81);
            let token = CancellationToken::new();
            let lease = s.acquire(&a, &token).await.unwrap();
            let count = Arc::new(Counter(AtomicUsize::new(0)));
            let mut waiting = Box::pin(s.acquire(&b, &token));
            assert!(poll(waiting.as_mut(), &count).is_pending());
            drop(waiting);
            assert_eq!(view(&s, &a).queued, 0);
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                let _frame = OwnedIo::new(std::future::pending::<()>(), lease);
                let _ = ready_tx.send(());
                std::future::pending::<()>().await;
            });
            ready_rx.await.unwrap();
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            assert_eq!(view(&s, &a).leased, 0);
        })
        .await;
    }
    #[test]
    fn send_frame_drop_order() {
        struct Sentinel(&'static str, Arc<Mutex<Vec<&'static str>>>);
        impl Drop for Sentinel {
            fn drop(&mut self) {
                self.1.lock().unwrap().push(self.0);
            }
        }
        let trace = Arc::new(Mutex::new(Vec::new()));
        let io = Sentinel("future", trace.clone());
        let lease = Sentinel("lease", trace.clone());
        drop(OwnedIo::new(io, lease));
        assert_eq!(*trace.lock().unwrap(), vec!["future", "lease"]);
        trace.lock().unwrap().clear();
        let frame = OwnedIo::new(
            Sentinel("future", trace.clone()),
            Sentinel("lease", trace.clone()),
        );
        let lease = frame.finish();
        assert_eq!(*trace.lock().unwrap(), vec!["future"]);
        drop(lease);
        assert_eq!(*trace.lock().unwrap(), vec!["future", "lease"]);
    }
    #[tokio::test]
    async fn foreign_origin_pre_cancel_and_range_reject_without_send() {
        let s = session(1, 1, 1);
        let a = file(&s, 80);
        let foreign = session(1, 1, 1);
        let token = CancellationToken::new();
        assert!(matches!(
            foreign
                .request(&a, "http://127.0.0.1/", RequestKind::Get, &token)
                .await,
            Err(AdapterError::Foreign)
        ));
        assert!(matches!(
            s.request(&a, "http://127.0.0.1:81/", RequestKind::Get, &token)
                .await,
            Err(AdapterError::Foreign)
        ));
        assert!(matches!(
            s.request(
                &a,
                "http://127.0.0.1/",
                RequestKind::Range { first: 2, last: 1 },
                &token
            )
            .await,
            Err(AdapterError::Range)
        ));
        token.cancel();
        assert!(matches!(
            s.request(&a, "http://127.0.0.1/", RequestKind::Get, &token)
                .await,
            Err(AdapterError::Cancelled)
        ));
        assert_eq!(view(&s, &a).leased, 0);
    }
}
