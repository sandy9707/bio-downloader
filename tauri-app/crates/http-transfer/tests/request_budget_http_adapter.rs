#![cfg(feature = "request-budget-http-adapter")]
// Only literal loopback, finite synthetic fixtures; no legacy HTTP tests.
use http_transfer::{
    request_budget_http_adapter::{AdapterError, ExperimentalSession, RequestKind},
    CancellationToken,
};
use std::{
    future::Future,
    pin::Pin,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    task::{Context, Poll, Wake, Waker},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::mpsc,
    task::JoinHandle,
};
struct Count(AtomicUsize);
impl Wake for Count {
    fn wake(self: Arc<Self>) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
    fn wake_by_ref(self: &Arc<Self>) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}
fn once<F: Future>(f: Pin<&mut F>) -> Poll<F::Output> {
    f.poll(&mut Context::from_waker(&Waker::from(Arc::new(Count(
        AtomicUsize::new(0),
    )))))
}
type TaskSlot = Arc<std::sync::Mutex<Option<JoinHandle<()>>>>;
tokio::task_local! { static OWNED: std::cell::RefCell<Vec<TaskSlot>>; }
async fn bounded<F: Future>(future: F) -> F::Output {
    use futures_util::FutureExt;
    OWNED
        .scope(std::cell::RefCell::new(Vec::new()), async {
            let result =
                std::panic::AssertUnwindSafe(tokio::time::timeout(Duration::from_secs(8), future))
                    .catch_unwind()
                    .await;
            let slots = OWNED.with(|v| std::mem::take(&mut *v.borrow_mut()));
            for slot in slots {
                let task = slot.lock().unwrap().take();
                if let Some(task) = task {
                    task.abort();
                    let _ = task.await;
                }
            }
            match result {
                Ok(result) => result.expect("outer watchdog"),
                Err(panic) => std::panic::resume_unwind(panic),
            }
        })
        .await
}
struct Fixture {
    url: String,
    commands: mpsc::UnboundedSender<Command>,
    events: mpsc::UnboundedReceiver<String>,
    stop: CancellationToken,
    task: TaskSlot,
    accepts: Arc<AtomicUsize>,
    requests: Arc<AtomicUsize>,
}
enum Command {
    Headers(&'static str),
    HeadersOwned(String),
    Body(&'static [u8]),
    Close,
}
impl Fixture {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://127.0.0.1:{}/object",
            listener.local_addr().unwrap().port()
        );
        let (commands, mut rx) = mpsc::unbounded_channel();
        let (tx, events) = mpsc::unbounded_channel();
        let stop = CancellationToken::new();
        let shutdown = stop.clone();
        let accepts = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(AtomicUsize::new(0));
        let ac = accepts.clone();
        let rq = requests.clone();
        let task = tokio::spawn(async move {
            let run = async move {
                // Serial fixture intentionally closes each scripted connection; no idle-socket claim.
                while let Ok((mut socket, _)) = listener.accept().await {
                    ac.fetch_add(1, Ordering::SeqCst);
                    let mut header = Vec::new();
                    let mut byte = [0u8; 1];
                    while let Ok(1) = socket.read(&mut byte).await {
                        header.push(byte[0]);
                        if header.ends_with(b"\r\n\r\n") || header.len() > 8192 {
                            break;
                        }
                    }
                    if !header.ends_with(b"\r\n\r\n") {
                        continue;
                    }
                    rq.fetch_add(1, Ordering::SeqCst);
                    if tx.send(String::from_utf8(header).unwrap()).is_err() {
                        break;
                    }
                    while let Some(command) = rx.recv().await {
                        match command {
                            Command::Headers(h) => {
                                if socket.write_all(h.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                            Command::HeadersOwned(h) => {
                                if socket.write_all(h.as_bytes()).await.is_err() {
                                    break;
                                }
                            }
                            Command::Body(b) => {
                                if socket.write_all(b).await.is_err() {
                                    break;
                                }
                            }
                            Command::Close => break,
                        }
                    }
                }
            };
            tokio::select! { biased; _=shutdown.cancelled()=>{}, _=run=>{} }
        });
        let task = Arc::new(std::sync::Mutex::new(Some(task)));
        OWNED.with(|v| v.borrow_mut().push(task.clone()));
        Self {
            url,
            commands,
            events,
            stop,
            task,
            accepts,
            requests,
        }
    }
    async fn request_seen(&mut self) -> String {
        self.events.recv().await.unwrap()
    }
    fn send(&self, c: Command) {
        self.commands.send(c).unwrap();
    }
    async fn finish(self) {
        self.stop.cancel();
        let task = self.task.lock().unwrap().take().unwrap();
        task.await.unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.cancel();
        if let Some(task) = self.task.lock().unwrap().as_ref() {
            task.abort();
        }
    }
}
const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\n";

#[tokio::test]
async fn headers_hold_eof_releases_and_read_borrow_cancel_keeps_owner() {
    bounded(async {
        let mut server = Fixture::start().await;
        let url = server.url.clone();
        let s = ExperimentalSession::new(1, 1, 1).unwrap();
        let f = s.register_file(&url).unwrap();
        let token = CancellationToken::new();
        let (a, h) = tokio::join!(s.request(&f, &url, RequestKind::Get, &token), async {
            let h = server.request_seen().await;
            server.send(Command::Headers(OK));
            h
        });
        assert!(h.starts_with("GET /object HTTP/1.1"));
        let mut response = a.unwrap();
        assert_eq!(response.status(), Some(200));
        let mut b = Box::pin(s.request(&f, &url, RequestKind::Head, &token));
        assert!(once(b.as_mut()).is_pending());
        assert_eq!(server.requests.load(Ordering::SeqCst), 1);
        let mut read = Box::pin(response.read_next(&token));
        assert!(once(read.as_mut()).is_pending());
        drop(read);
        assert!(once(b.as_mut()).is_pending());
        assert_eq!(server.requests.load(Ordering::SeqCst), 1);
        server.send(Command::Body(b"x"));
        assert_eq!(
            response.read_next(&token).await.unwrap(),
            Some(b"x".to_vec())
        );
        assert!(once(b.as_mut()).is_pending()); // last nonempty chunk is not EOF
        assert_eq!(response.read_next(&token).await.unwrap(), None);
        server.send(Command::Close);
        assert_eq!(response.status(), None); // wrapper stays alive without permit
        let (headers, seen) = tokio::join!(b, async {
            let h = server.request_seen().await;
            server.send(Command::Headers(OK));
            h
        });
        assert!(seen.starts_with("HEAD /object HTTP/1.1"));
        drop(headers.unwrap());
        assert_eq!(server.requests.load(Ordering::SeqCst), 2);
        assert_eq!(server.accepts.load(Ordering::SeqCst), 2);
        server.finish().await;
    })
    .await;
}

#[tokio::test]
async fn early_drop_read_error_and_explicit_body_cancel_release() {
    bounded(async {
        for mode in 0..3 {
            let mut server = Fixture::start().await;
            let url = server.url.clone();
            let s = ExperimentalSession::new(1, 1, 1).unwrap();
            let f = s.register_file(&url).unwrap();
            let token = CancellationToken::new();
            let (r, ()) = tokio::join!(s.request(&f, &url, RequestKind::Get, &token), async {
                server.request_seen().await;
                server.send(Command::Headers(OK));
            });
            let mut r = r.unwrap();
            let mut b = Box::pin(s.request(&f, &url, RequestKind::Head, &token));
            assert!(once(b.as_mut()).is_pending());
            match mode {
                0 => drop(r),
                1 => {
                    server.send(Command::Close);
                    assert!(matches!(
                        r.read_next(&token).await,
                        Err(AdapterError::Transport)
                    ));
                }
                _ => {
                    let cancelled = CancellationToken::new();
                    cancelled.cancel();
                    assert!(matches!(
                        r.read_next(&cancelled).await,
                        Err(AdapterError::Cancelled)
                    ));
                }
            }
            if mode != 1 {
                server.send(Command::Close);
            }
            let (b, ()) = tokio::join!(b, async {
                server.request_seen().await;
                server.send(Command::Headers(OK));
            });
            drop(b.unwrap());
            assert_eq!(server.requests.load(Ordering::SeqCst), 2);
            server.finish().await;
        }
    })
    .await;
}

#[tokio::test]
async fn waiting_cancel_send_cancel_and_abort_join() {
    bounded(async {
        for abort in [false, true] {
            let mut server = Fixture::start().await;
            let url = server.url.clone();
            let s = ExperimentalSession::new(1, 1, 1).unwrap();
            let f = s.register_file(&url).unwrap();
            let cancel = CancellationToken::new();
            let sc = s.clone();
            let fc = f.clone();
            let task_url = url.clone();
            let tc = cancel.clone();
            let (result_tx, result_rx) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                let _ = result_tx.send(sc.request(&fc, &task_url, RequestKind::Get, &tc).await);
            });
            let task = Arc::new(std::sync::Mutex::new(Some(task)));
            OWNED.with(|v| v.borrow_mut().push(task.clone()));
            server.request_seen().await; // send pending, no response headers
            let queued_cancel = CancellationToken::new();
            let mut queued = Box::pin(s.request(&f, &url, RequestKind::Get, &queued_cancel));
            assert!(once(queued.as_mut()).is_pending());
            queued_cancel.cancel();
            assert!(matches!(queued.await, Err(AdapterError::Cancelled)));
            let handle = task.lock().unwrap().take().unwrap();
            if abort {
                handle.abort();
                assert!(matches!(handle.await,Err(e) if e.is_cancelled()));
            } else {
                cancel.cancel();
                handle.await.unwrap();
                assert!(matches!(
                    result_rx.await.unwrap(),
                    Err(AdapterError::Cancelled)
                ));
            }
            server.send(Command::Close);
            let token = CancellationToken::new();
            let (r, ()) = tokio::join!(s.request(&f, &url, RequestKind::Head, &token), async {
                server.request_seen().await;
                server.send(Command::Headers(OK));
            });
            drop(r.unwrap());
            assert_eq!(server.requests.load(Ordering::SeqCst), 2);
            server.finish().await;
        }
    })
    .await;
}

#[tokio::test]
async fn explicit_retry_probe_redirect_auth_do_not_replay() {
    bounded(async {
    let target=Fixture::start().await; let mut server=Fixture::start().await; let url=server.url.clone();
    let s=ExperimentalSession::new(1,1,1).unwrap(); let f=s.register_file(&url).unwrap(); let token=CancellationToken::new();
    // Each response drop is followed by a NEW explicit request on the SAME file owner.
    for (kind,wire,expected,method) in [
        (RequestKind::Head,"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",405,"HEAD"),
        (RequestKind::Range {first:0,last:0},"HTTP/1.1 503 Busy\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",503,"GET"),
        (RequestKind::Get,"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=synthetic\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",401,"GET"),
        (RequestKind::Get,"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=synthetic\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",407,"GET"),
    ] {
        let (r,h)=tokio::join!(s.request(&f,&url,kind,&token),async { let h=server.request_seen().await; server.send(Command::Headers(wire)); h });
        assert!(h.starts_with(method)); assert!(!h.to_ascii_lowercase().contains("authorization:"));
        if matches!(kind,RequestKind::Range{..}) {assert!(h.to_ascii_lowercase().contains("range: bytes=0-0"));}
        let mut r=r.unwrap(); assert_eq!(r.status(),Some(expected)); assert!(r.require_status(200).is_err()); server.send(Command::Close);
    }
    let redirect_header=format!("HTTP/1.1 302 Found\r\nLocation: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",target.url);
    let (r,())=tokio::join!(s.request(&f,&url,RequestKind::Get,&token),async { server.request_seen().await; server.commands.send(Command::HeadersOwned(redirect_header)).unwrap(); });
    assert_eq!(r.unwrap().status(),Some(302)); server.send(Command::Close);
    assert_eq!(server.requests.load(Ordering::SeqCst),5); assert_eq!(target.requests.load(Ordering::SeqCst),0);
    // Listener stop+join provides finite cleanup; no sleep-based negative check.
    target.finish().await; server.finish().await;
 }).await;
}
