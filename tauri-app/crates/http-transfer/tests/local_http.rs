#[cfg(test)]
#[allow(dead_code)] // Shared test schema includes legacy predicates unused by this hook.
#[path = "support/http_header_classifier.rs"]
mod safe_header_classifier;

use http_transfer::{
    sidecar_paths, CancellationToken, DownloadRequest, Downloader, Error, NetworkRoute, Progress,
};
use std::sync::{Arc, Mutex};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[tokio::test]
async fn signed_url_is_hashed_and_changes_are_rejected() {
    let (url, server) = server(vec![response(
        "200 OK",
        "Content-Length: 6\r\nETag: \"v1\"\r\n",
        "abc",
    )])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let mut req = request(
        format!("{url}?token=UNIQUE_SECRET_DO_NOT_STORE"),
        dir.path().join("file"),
    );
    assert!(client()
        .download(&req, &CancellationToken::new(), |_| {})
        .await
        .is_err());
    server.await.unwrap();
    let (partial, journal) = sidecar_paths(&req.destination);
    let text = tokio::fs::read_to_string(&journal).await.unwrap();
    assert!(!text.contains("UNIQUE_SECRET"));
    assert!(!text.contains("127.0.0.1"));
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["version"], 2);
    assert_eq!(value["source_identity"].as_str().unwrap().len(), 64);
    assert!(value.get("url").is_none());
    req.url.push_str("_changed");
    assert!(matches!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await,
        Err(Error::ResumeRejected(_))
    ));
    assert_eq!(tokio::fs::read(partial).await.unwrap(), b"abc");
    assert_eq!(tokio::fs::read_to_string(journal).await.unwrap(), text);
}

#[tokio::test]
async fn legacy_url_journal_rejected_without_modifying_partial() {
    let dir = tempfile::tempdir().unwrap();
    let req = request(
        "http://127.0.0.1:1/?token=LEGACY_PRIVATE".into(),
        dir.path().join("file"),
    );
    let (partial, journal) = sidecar_paths(&req.destination);
    tokio::fs::write(&partial, b"abc").await.unwrap();
    let legacy = serde_json::to_vec(&serde_json::json!({"version":1,"url":req.url,"size":6,"md5":null,"total":6,"strong_etag":"\"v1\""})).unwrap();
    tokio::fs::write(&journal, &legacy).await.unwrap();
    assert!(matches!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await,
        Err(Error::ResumeRejected(_))
    ));
    assert_eq!(tokio::fs::read(partial).await.unwrap(), b"abc");
    assert_eq!(tokio::fs::read(journal).await.unwrap(), legacy);
}

async fn read_headers(socket: &mut tokio::net::TcpStream) {
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        header.push(socket.read_u8().await.unwrap());
    }
}

async fn server(responses: Vec<String>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/file", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        let mut requests = Vec::new();
        for response in responses {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            while !buf.ends_with(b"\r\n\r\n") {
                let mut b = [0; 1];
                if socket.read(&mut b).await.unwrap() == 0 {
                    break;
                }
                buf.push(b[0]);
            }
            requests.push(String::from_utf8(buf).unwrap().to_ascii_lowercase());
            let _ = socket.write_all(response.as_bytes()).await;
        }
        requests
    });
    (url, handle)
}
fn response(status: &str, headers: &str, body: &str) -> String {
    format!("HTTP/1.1 {status}\r\nConnection: close\r\n{headers}\r\n{body}")
}
fn request(url: String, path: std::path::PathBuf) -> DownloadRequest {
    DownloadRequest {
        url,
        destination: path,
        size: Some(6),
        md5: None,
    }
}
fn client() -> Downloader {
    Downloader::new(NetworkRoute::Direct).unwrap()
}

#[tokio::test]
async fn proxy_failure_does_not_attempt_direct() {
    let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = format!("http://{}", dead_proxy.local_addr().unwrap());
    drop(dead_proxy);
    let dir = tempfile::tempdir().unwrap();
    let req = request(
        format!("http://{}/", origin.local_addr().unwrap()),
        dir.path().join("file"),
    );
    let result = Downloader::new(NetworkRoute::Proxy(proxy))
        .unwrap()
        .download(&req, &CancellationToken::new(), |_| {})
        .await;
    assert!(matches!(result, Err(Error::Transport(_))));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), origin.accept())
            .await
            .is_err()
    );
}
#[tokio::test]
async fn publication_race_does_not_clobber_final() {
    let (url, server) = server(vec![response("200 OK", "Content-Length: 6\r\n", "abcdef")]).await;
    let dir = tempfile::tempdir().unwrap();
    let req = request(url, dir.path().join("file"));
    let path = req.destination.clone();
    let result = client()
        .download(&req, &CancellationToken::new(), move |p| {
            if p.bytes == 6 {
                std::fs::write(&path, b"other writer").unwrap();
            }
        })
        .await;
    assert!(matches!(result, Err(Error::DestinationExists)));
    assert_eq!(
        tokio::fs::read(&req.destination).await.unwrap(),
        b"other writer"
    );
    assert_eq!(
        tokio::fs::read(sidecar_paths(&req.destination).0)
            .await
            .unwrap(),
        b"abcdef"
    );
    server.await.unwrap();
}
#[tokio::test]
async fn cancellation_before_first_byte_can_resume() {
    let full = response("200 OK", "Content-Length: 6\r\nETag: \"v1\"\r\n", "abcdef");
    let (url, server) = server(vec![full.clone(), full]).await;
    let dir = tempfile::tempdir().unwrap();
    let req = request(url, dir.path().join("file"));
    let token = CancellationToken::new();
    let cancel = token.clone();
    assert!(matches!(
        client()
            .download(&req, &token, move |_| cancel.cancel())
            .await,
        Err(Error::Cancelled { bytes: 0 })
    ));
    client()
        .download(&req, &CancellationToken::new(), |_| {})
        .await
        .unwrap();
    assert_eq!(tokio::fs::read(req.destination).await.unwrap(), b"abcdef");
    server.await.unwrap();
}
#[tokio::test]
async fn missing_strong_etag_forbids_automatic_resume() {
    let (url, server) = server(vec![response(
        "200 OK",
        "Content-Length: 6\r\nETag: W/\"v1\"\r\n",
        "abc",
    )])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let req = request(url, dir.path().join("file"));
    assert!(client()
        .download(&req, &CancellationToken::new(), |_| {})
        .await
        .is_err());
    server.await.unwrap();
    assert!(matches!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await,
        Err(Error::ResumeRejected(_))
    ));
    assert_eq!(
        tokio::fs::read(sidecar_paths(&req.destination).0)
            .await
            .unwrap(),
        b"abc"
    );
}
#[tokio::test]
async fn md5_reference_success_and_503_date() {
    let (url, server) = server(vec![response("200 OK", "Content-Length: 6\r\n", "abcdef")]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut req = request(url, dir.path().join("file"));
    req.md5 = Some("E80B5017098950FC58AAD83C8C14978E".into());
    assert!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await
            .unwrap()
            .md5_verified
    );
    server.await.unwrap();
    let (url, server) = self::server(vec![response(
        "503 Service Unavailable",
        "Content-Length: 0\r\nRetry-After: Wed, 21 Oct 2015 07:28:00 GMT\r\n",
        "",
    )])
    .await;
    let req = request(url, dir.path().join("other"));
    assert!(matches!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await,
        Err(Error::Retryable {
            status: 503,
            retry_after: Some(http_transfer::RetryAfter::Date(_))
        })
    ));
    server.await.unwrap();
}

#[tokio::test]
async fn basic_download_and_actual_progress() {
    let (url, server) = server(vec![response(
        "200 OK",
        "Content-Length: 6\r\nETag: \"v1\"\r\n",
        "abcdef",
    )])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let req = request(url, dir.path().join("file"));
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let result = client()
        .download(&req, &CancellationToken::new(), move |p| {
            sink.lock().unwrap().push(p)
        })
        .await
        .unwrap();
    assert_eq!(result.bytes, 6);
    assert_eq!(tokio::fs::read(&req.destination).await.unwrap(), b"abcdef");
    assert_eq!(events.lock().unwrap().last().unwrap().bytes, 6);
    assert_eq!(server.await.unwrap().len(), 1);
}

async fn resume_case(second: String, success: bool) {
    let (url, server) = server(vec![
        response("200 OK", "Content-Length: 6\r\nETag: \"v1\"\r\n", "abc"),
        second,
    ])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let req = request(url, dir.path().join("file"));
    assert!(client()
        .download(&req, &CancellationToken::new(), |_| {})
        .await
        .is_err());
    let (partial, _) = sidecar_paths(&req.destination);
    assert_eq!(tokio::fs::read(&partial).await.unwrap(), b"abc");
    let result = client()
        .download(&req, &CancellationToken::new(), |_| {})
        .await;
    if success {
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(tokio::fs::read(&req.destination).await.unwrap(), b"abcdef");
    } else {
        assert!(result.is_err());
        assert_eq!(tokio::fs::read(partial).await.unwrap(), b"abc");
        assert!(!req.destination.exists());
    }
    let requests = server.await.unwrap();
    assert!(requests[1].contains("range: bytes=3-"));
    assert!(requests[1].contains("if-range: \"v1\""));
}
#[tokio::test]
async fn interrupted_stream_resumes() {
    resume_case(
        response(
            "206 Partial Content",
            "Content-Length: 3\r\nContent-Range: bytes 3-5/6\r\nETag: \"v1\"\r\n",
            "def",
        ),
        true,
    )
    .await;
}
#[tokio::test]
async fn fake_resume_200_preserves_old() {
    resume_case(
        response("200 OK", "Content-Length: 6\r\nETag: \"v1\"\r\n", "abcdef"),
        false,
    )
    .await;
}
#[tokio::test]
async fn wrong_range_preserves_old() {
    resume_case(
        response(
            "206 Partial Content",
            "Content-Length: 3\r\nContent-Range: bytes 2-4/6\r\nETag: \"v1\"\r\n",
            "cde",
        ),
        false,
    )
    .await;
}
#[tokio::test]
async fn changed_etag_preserves_old() {
    resume_case(
        response(
            "206 Partial Content",
            "Content-Length: 3\r\nContent-Range: bytes 3-5/6\r\nETag: \"v2\"\r\n",
            "def",
        ),
        false,
    )
    .await;
}
#[tokio::test]
async fn changed_total_preserves_old() {
    resume_case(
        response(
            "206 Partial Content",
            "Content-Length: 3\r\nContent-Range: bytes 3-5/7\r\nETag: \"v1\"\r\n",
            "def",
        ),
        false,
    )
    .await;
}
#[tokio::test]
async fn md5_mismatch_keeps_partial() {
    let (url, server) = server(vec![response("200 OK", "Content-Length: 6\r\n", "abcdef")]).await;
    let dir = tempfile::tempdir().unwrap();
    let mut req = request(url, dir.path().join("file"));
    req.md5 = Some("00000000000000000000000000000000".into());
    assert!(matches!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await,
        Err(Error::Md5Mismatch { .. })
    ));
    assert_eq!(
        tokio::fs::read(sidecar_paths(&req.destination).0)
            .await
            .unwrap(),
        b"abcdef"
    );
    assert!(!req.destination.exists());
    server.await.unwrap();
}
#[tokio::test]
async fn existing_final_never_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let req = request("http://127.0.0.1:1/".into(), dir.path().join("file"));
    tokio::fs::write(&req.destination, b"old").await.unwrap();
    assert!(matches!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await,
        Err(Error::DestinationExists)
    ));
    assert_eq!(tokio::fs::read(&req.destination).await.unwrap(), b"old");
}
#[tokio::test]
async fn cancellation_flushes_and_pause_resumes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        read_headers(&mut socket).await;
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nETag: \"v1\"\r\n\r\nabc")
            .await
            .unwrap();
        let (mut socket2, _) = listener.accept().await.unwrap();
        read_headers(&mut socket2).await;
        socket2
            .write_all(
                response(
                    "206 Partial Content",
                    "Content-Length: 3\r\nContent-Range: bytes 3-5/6\r\nETag: \"v1\"\r\n",
                    "def",
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    let req = request(url, dir.path().join("file"));
    let token = CancellationToken::new();
    let cancel = token.clone();
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client().download(&req, &token, move |p: Progress| {
            if p.bytes >= 3 {
                cancel.cancel();
            }
        }),
    )
    .await
    .unwrap();
    assert!(matches!(result, Err(Error::Cancelled { bytes: 3 })));
    assert_eq!(
        tokio::fs::read(sidecar_paths(&req.destination).0)
            .await
            .unwrap(),
        b"abc"
    );
    client()
        .download(&req, &CancellationToken::new(), |_| {})
        .await
        .unwrap();
    server.await.unwrap();
}
// This guards the production builder, not a test-only client. It is deliberately
// static: HTTP/1 fixtures below cannot reproduce HTTP/2 or HTTP/3 protocol NACKs.
#[test]
fn production_builder_explicitly_disables_reqwest_retries() {
    let source = include_str!("../src/lib.rs");
    let constructor = source
        .split("pub fn new(route: NetworkRoute)")
        .nth(1)
        .unwrap()
        .split("/// Events are synchronous")
        .next()
        .unwrap();
    assert!(constructor.contains(".retry(reqwest::retry::never())"));
    assert!(
        constructor.contains(".redirect(reqwest::redirect::Policy::none())")
            || constructor.contains(".redirect(hf_redirect::policy())")
    );
}

// Dedicated failure-fixture diagnostics only. Labels express local expectation,
// not authentication of the socket sender; no raw request/error is formatted.
#[derive(Clone, Copy)]
struct FailureAttribution {
    fixture_id: usize,
    case_id: &'static str,
    expected_invoke_id: usize,
}

fn failure_endpoint(address: std::net::SocketAddr) -> serde_json::Value {
    if address.ip().is_loopback() {
        serde_json::json!({"loopback": address.ip().to_string(), "port": address.port()})
    } else {
        serde_json::json!({"class": "non_loopback", "port": address.port()})
    }
}

fn failure_request_line(headers: &[u8]) -> serde_json::Value {
    use sha2::{Digest, Sha256};
    let line = headers
        .windows(2)
        .position(|w| w == b"\r\n")
        .map(|end| &headers[..end]);
    let parts = line.map(|line| line.split(|b| *b == b' ').collect::<Vec<_>>());
    let fields = parts.as_deref().filter(|parts| parts.len() == 3);
    let method = fields.map_or(&b""[..], |parts| parts[0]);
    let method_valid = !method.is_empty()
        && method.len() <= 32
        && method
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b));
    let method_kind = if !method_valid {
        "INVALID"
    } else {
        match method {
            b"GET" => "GET",
            b"HEAD" => "HEAD",
            b"POST" => "POST",
            b"PUT" => "PUT",
            b"DELETE" => "DELETE",
            b"OPTIONS" => "OPTIONS",
            b"CONNECT" => "CONNECT",
            b"TRACE" => "TRACE",
            b"PATCH" => "PATCH",
            _ => "OTHER_VALID_TOKEN",
        }
    };
    let version = fields.map_or(&b""[..], |parts| parts[2]);
    let version_valid = version.len() == 8
        && version.starts_with(b"HTTP/")
        && version[5].is_ascii_digit()
        && version[6] == b'.'
        && version[7].is_ascii_digit();
    let version_kind = match version {
        b"HTTP/1.0" => "HTTP_1_0",
        b"HTTP/1.1" => "HTTP_1_1",
        _ if version_valid => "OTHER",
        _ => "INVALID",
    };
    // Conservative request-line shape, not full HTTP/header or URI validation.
    let target = fields
        .map(|parts| parts[1])
        .filter(|target| !target.is_empty() && target.iter().all(|b| (0x21..=0x7e).contains(b)));
    serde_json::json!({
        "parse_kind": if fields.is_some() { "three_fields" } else { "unrecognized" },
        "request_line_shape_valid": method_valid && version_valid && target.is_some(),
        "method_token_valid_bounded": method_valid, "method": method_kind,
        "version_valid": version_valid, "version": version_kind,
        "target_sha256": target.map(|target| format!("{:x}", Sha256::digest(target))),
        "target_length": target.map(<[u8]>::len),
        "expected_target_match": target.map(|target| target == b"/file"),
        "expected_target_sha256": format!("{:x}", Sha256::digest(b"/file")),
    })
}

struct FailureReadEvent {
    attribution: FailureAttribution,
    connection_id: usize,
    local: std::net::SocketAddr,
    peer: std::net::SocketAddr,
    headers: Vec<u8>,
    bytes_read: usize,
    terminal: &'static str,
    io_error_kind: &'static str,
}

impl FailureReadEvent {
    fn emit(&self) {
        eprintln!(
            "http_failure_event {}",
            serde_json::json!({
                "event": "connection_read", "fixture_id": self.attribution.fixture_id,
                "case_id": self.attribution.case_id, "connection_id": self.connection_id,
                "expected_download_invoke_id": self.attribution.expected_invoke_id,
                "association": "local_expected_not_sender_authentication",
                "local": failure_endpoint(self.local), "peer": failure_endpoint(self.peer),
                "byte_count": self.headers.len(), "bytes_read": self.bytes_read,
                "delimiter_complete": self.headers.ends_with(b"\r\n\r\n"),
                "read_terminal_kind": self.terminal, "io_error_kind": self.io_error_kind,
                "request_line": failure_request_line(&self.headers),
            })
        );
    }
}

fn failure_invoke_event(
    attribution: FailureAttribution,
    phase: &'static str,
    result: &'static str,
) {
    eprintln!(
        "http_failure_event {}",
        serde_json::json!({
            "event": "download_invoke", "phase": phase, "result": result,
            "fixture_id": attribution.fixture_id, "case_id": attribution.case_id,
            "download_invoke_id": attribution.expected_invoke_id,
            "association": "local_invocation_not_send",
        })
    );
}

fn failure_classify_error(error: &Error) -> &'static str {
    match error {
        Error::Retryable { .. } => "retryable",
        Error::Transport(_) => "transport",
        Error::Io(_) => "io",
        Error::Cancelled { .. } => "cancelled",
        _ => "other",
    }
}

#[tokio::test]
async fn http_failures_return_without_replaying_complete_requests() {
    use std::time::Duration;
    // Keep accepting until after download returns, unlike a fixed-one-accept
    // server that disappears before a second request could be observed.
    static NEXT_FIXTURE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
    for (case_index, (wire_response, expected_status)) in [
        (
            response(
                "429 Too Many Requests",
                "Content-Length: 0\r\nRetry-After: 12\r\n",
                "",
            ),
            Some(429),
        ),
        (
            response(
                "503 Service Unavailable",
                "Content-Length: 0\r\nRetry-After: 12\r\n",
                "",
            ),
            Some(503),
        ),
        (String::new(), None), // Full GET received; close before response headers.
        (
            response("200 OK", "Content-Length: 6\r\nETag: \"v1\"\r\n", "abc"),
            None,
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let fixture_id = NEXT_FIXTURE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let attribution = FailureAttribution {
            fixture_id,
            case_id: ["429", "503", "response_eof", "body_eof"][case_index],
            expected_invoke_id: fixture_id,
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/file", listener.local_addr().unwrap());
            let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel();
            let server = tokio::spawn(async move {
                let mut accepted = 0;
                let mut connections = tokio::task::JoinSet::new();
                loop {
                    let (mut socket, peer) = tokio::select! {
                        _ = &mut stop_rx => break,
                        accepted = listener.accept() => accepted.unwrap(),
                    };
                    accepted += 1;
                    let reply = wire_response.clone();
                    let local = socket.local_addr().unwrap();
                    connections.spawn(async move {
                        // State lives outside the timeout future so cancellation
                        // retains bytes already read. No shared capture lock.
                        let mut event = FailureReadEvent {
                            attribution, connection_id: accepted, local, peer,
                            headers: Vec::new(), bytes_read: 0,
                            terminal: "timeout", io_error_kind: "none",
                        };
                        let outcome = tokio::time::timeout(Duration::from_secs(1), async {
                            let headers = &mut event.headers;
                            while !headers.ends_with(b"\r\n\r\n") {
                                match socket.read_u8().await {
                                    Ok(byte) if headers.len() < 16 * 1024 => {
                                        event.bytes_read += 1;
                                        headers.push(byte);
                                    }
                                    Ok(_) => {
                                        event.bytes_read += 1;
                                        event.terminal = "limit";
                                        return false;
                                    }
                                    Err(error) => {
                                        event.terminal = if error.kind() == std::io::ErrorKind::UnexpectedEof {
                                            "eof"
                                        } else { "io_error" };
                                        event.io_error_kind = match error.kind() {
                                            std::io::ErrorKind::UnexpectedEof => "unexpected_eof",
                                            std::io::ErrorKind::ConnectionReset => "connection_reset",
                                            std::io::ErrorKind::ConnectionAborted => "connection_aborted",
                                            std::io::ErrorKind::TimedOut => "timed_out",
                                            std::io::ErrorKind::Interrupted => "interrupted",
                                            std::io::ErrorKind::WouldBlock => "would_block",
                                            _ => "other",
                                        };
                                        return false;
                                    }
                                }
                            }
                            event.terminal = "delimiter";
                            event.emit(); // Safe dump MUST precede the original assertion.
                            let headers = &event.headers;
                            if !headers.starts_with(b"GET /file HTTP/1.1\r\n") {
                                eprintln!(
                                    "http_safe_header_classifier synthetic_fixture=local_http_failures expected_fixture_id={} expected_request_ordinal={} association=expected_not_sender_authentication classification={:?}",
                                    attribution.fixture_id, accepted,
                                    safe_header_classifier::classify(headers),
                                );
                            }
                            assert!(headers.starts_with(b"GET /file HTTP/1.1\r\n"));
                            let _ = socket.write_all(reply.as_bytes()).await;
                            let _ = socket.shutdown().await;
                            true
                        })
                        .await;
                        if event.terminal != "delimiter" {
                            event.emit();
                        } else if outcome.is_err() {
                            // The original timeout also covers write/shutdown;
                            // do not mislabel that as an incomplete header read.
                            eprintln!("http_failure_event {}", serde_json::json!({
                                "event": "post_read_timeout", "fixture_id": attribution.fixture_id,
                                "case_id": attribution.case_id, "connection_id": accepted,
                                "expected_download_invoke_id": attribution.expected_invoke_id,
                                "read_terminal_kind": "delimiter",
                            }));
                        }
                        outcome.unwrap_or(false)
                    });
                }
                let mut complete_requests = 0;
                while let Some(result) = connections.join_next().await {
                    complete_requests += usize::from(result.unwrap());
                }
                (accepted, complete_requests)
            });
            let dir = tempfile::tempdir().unwrap();
            let req = request(url, dir.path().join("file"));
            failure_invoke_event(attribution, "before", "not_returned");
            let result = client()
                .download(&req, &CancellationToken::new(), |_| {})
                .await;
            failure_invoke_event(attribution, "after", match &result {
                Ok(_) => "ok", Err(error) => failure_classify_error(error),
            });
            match expected_status {
                Some(expected) => assert!(matches!(result, Err(Error::Retryable {
                    status, retry_after: Some(http_transfer::RetryAfter::Seconds(12))
                }) if status == expected)),
                None => assert!(matches!(result, Err(Error::Transport(_)))),
            }
            assert!(!req.destination.exists());
            // A bounded post-return observation, not proof against arbitrary
            // delayed retries. The audited reqwest protocol retry has no backoff.
            tokio::time::sleep(Duration::from_millis(100)).await;
            stop_tx.send(()).unwrap();
            let (accepted, complete_requests) = server.await.unwrap();
            assert_eq!(
                complete_requests, 1,
                "TCP accepted={accepted}; HTTP requests={complete_requests}"
            );
            // TCP connection attempts are intentionally NOT the request budget.
        })
        .await
        .expect("localhost fixture exceeded its wall-clock bound");
    }
}

#[tokio::test]
async fn retry_after_is_structured_without_retry() {
    let (url, server) = server(vec![response(
        "429 Too Many Requests",
        "Content-Length: 0\r\nRetry-After: 12\r\n",
        "",
    )])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let req = request(url, dir.path().join("file"));
    assert!(matches!(
        client()
            .download(&req, &CancellationToken::new(), |_| {})
            .await,
        Err(Error::Retryable { status: 429, .. })
    ));
    assert_eq!(server.await.unwrap().len(), 1);
}
