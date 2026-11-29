//! Explicit, single-candidate header probe. Never called by metadata resolution.
#[path = "../../http-transfer/src/hf_redirect.rs"]
mod hf_redirect;
use crate::Access;
use reqwest::{header::HeaderMap, Client, Url};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeRequest {
    pub query_generation: u64,
    pub source_identity: String,
    pub url: String,
    pub access: Access,
    pub expected_size: Option<u64>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProbeError {
    InvalidRequest,
    AccessNotPublic,
    UnsupportedProtocol,
    Transport,
    Timeout,
    Refused,
    Challenge,
    AuthorizationRequired,
    UnsupportedContent,
    UnverifiedResponse,
    RedirectDenied,
    HttpStatus,
    RangeIgnored,
    InvalidRange,
    SizeMismatch,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeValidator {
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub query_generation: u64,
    pub source_identity: String,
    pub available: bool,
    pub pending: bool,
    pub access: Access,
    pub observed_size: Option<u64>,
    pub validator: Option<ProbeValidator>,
    pub error: Option<ProbeError>,
    pub stop_query: bool,
    pub http_status: Option<u16>,
}
impl ProbeResult {
    fn fail(mut self, error: ProbeError, stop: bool) -> Self {
        self.error = Some(error);
        self.stop_query = stop;
        if stop {
            self.access = Access::Unknown;
        }
        self
    }
}
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
/// At most two requests, each bounded to five seconds. No proxy, redirects,
/// cookies, credentials, retries, protocol conversion, or response body reads.
/// Identity is a correlation token, NOT proof of authorization.
pub async fn probe_source(request: ProbeRequest) -> ProbeResult {
    probe_with_timeout(request, Duration::from_secs(5)).await
}
async fn probe_with_timeout(request: ProbeRequest, timeout: Duration) -> ProbeResult {
    let mut result = ProbeResult {
        query_generation: request.query_generation,
        source_identity: request.source_identity.clone(),
        available: false,
        pending: false,
        access: request.access,
        observed_size: None,
        validator: None,
        error: None,
        stop_query: false,
        http_status: None,
    };
    if request.query_generation > MAX_SAFE_INTEGER
        || request.source_identity.is_empty()
        || request.source_identity.len() > 256
        || request.source_identity.chars().any(char::is_control)
        || request
            .expected_size
            .is_some_and(|n| n == 0 || n > MAX_SAFE_INTEGER)
        || request.url.len() > 8192
    {
        return result.fail(ProbeError::InvalidRequest, false);
    }
    if request.access != Access::Public {
        return result.fail(ProbeError::AccessNotPublic, false);
    }
    let url = match Url::parse(&request.url) {
        Ok(url) => url,
        Err(_) => return result.fail(ProbeError::InvalidRequest, false),
    };
    if !matches!(url.scheme(), "http" | "https") {
        return result.fail(ProbeError::UnsupportedProtocol, false);
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
    {
        return result.fail(ProbeError::InvalidRequest, false);
    }
    let client = match Client::builder()
        .no_proxy()
        .redirect(hf_redirect::policy())
        .timeout(timeout)
        .connect_timeout(timeout)
        .pool_max_idle_per_host(0)
        .user_agent("BioDownloader-source-probe/0.1")
        .build()
    {
        Ok(c) => c,
        Err(_) => return result.fail(ProbeError::Transport, false),
    };
    for range in [false, true] {
        let builder = if range {
            client.get(url.clone()).header("Range", "bytes=0-0")
        } else {
            client.head(url.clone())
        };
        let response = match builder.header("Accept-Encoding", "identity").send().await {
            Ok(r) => r,
            Err(e) => {
                return result.fail(
                    if e.is_timeout() {
                        ProbeError::Timeout
                    } else {
                        ProbeError::Transport
                    },
                    false,
                )
            }
        };
        let status = response.status().as_u16();
        result.http_status = Some(status);
        let headers = response.headers();
        if matches!(status, 401 | 403 | 429) {
            return result.fail(ProbeError::Refused, true);
        }
        if headers.contains_key("www-authenticate") {
            return result.fail(ProbeError::AuthorizationRequired, true);
        }
        if text(headers, "cf-mitigated").is_some_and(|v| v.eq_ignore_ascii_case("challenge")) {
            return result.fail(ProbeError::Challenge, true);
        }
        if (300..400).contains(&status) {
            return result.fail(ProbeError::RedirectDenied, true);
        }
        if !hf_redirect::pinned_file(&url) && text(headers, "content-type").is_some_and(|v| {
            matches!(
                v.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase()
                    .as_str(),
                "text/html" | "application/xhtml+xml" | "application/json" | "text/json"
            )
        }) {
            return result.fail(ProbeError::UnsupportedContent, true);
        }
        // Drop the HEAD response before the only permitted fallback.
        if !range && matches!(status, 405 | 501) {
            drop(response);
            continue;
        }
        if range && status == 200 {
            return result.fail(ProbeError::RangeIgnored, false);
        }
        if status != if range { 206 } else { 200 } {
            return result.fail(ProbeError::HttpStatus, false);
        }
        let content_type = text(headers, "content-type").map(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        });
        match content_type.as_deref() {
            Some(t) if hf_redirect::pinned_file(&url) && request.expected_size.is_some() && !matches!(t,"text/html"|"application/xhtml+xml") => (),
            Some(
                "application/octet-stream"
                | "binary/octet-stream"
                | "application/gzip"
                | "application/x-gzip"
                | "application/x-bzip2"
                | "application/zip",
            ) => (),
            Some("text/html" | "application/xhtml+xml" | "application/json" | "text/json") => {
                return result.fail(ProbeError::UnsupportedContent, true)
            }
            _ => return result.fail(ProbeError::UnverifiedResponse, false),
        }
        if text(headers, "content-encoding").is_some_and(|v| !v.eq_ignore_ascii_case("identity")) {
            return result.fail(ProbeError::UnverifiedResponse, false);
        }
        if headers.contains_key("transfer-encoding")
            || headers.get_all("content-length").iter().count() != 1
            || (range && headers.get_all("content-range").iter().count() != 1)
            || (!range && headers.contains_key("content-range"))
        {
            return result.fail(ProbeError::UnverifiedResponse, false);
        }
        let length = text(headers, "content-length").and_then(decimal);
        let size = if range {
            if length != Some(1) {
                return result.fail(ProbeError::InvalidRange, false);
            }
            text(headers, "content-range")
                .and_then(|v| v.strip_prefix("bytes 0-0/"))
                .and_then(decimal)
        } else {
            length
        };
        result.observed_size = size;
        let Some(size) = size.filter(|n| *n > 0 && *n <= MAX_SAFE_INTEGER) else {
            return result.fail(
                if range {
                    ProbeError::InvalidRange
                } else {
                    ProbeError::UnverifiedResponse
                },
                false,
            );
        };
        if request
            .expected_size
            .is_some_and(|expected| expected != size)
        {
            return result.fail(ProbeError::SizeMismatch, false);
        }
        result.validator = Some(ProbeValidator {
            etag: safe_validator(headers, "etag"),
            last_modified: safe_validator(headers, "last-modified"),
        });
        result.available = true;
        return result; // Response dropped WITHOUT reading even one body byte.
    }
    result.fail(ProbeError::UnverifiedResponse, false)
}
fn text<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}
fn decimal(value: &str) -> Option<u64> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}
fn safe_validator(headers: &HeaderMap, name: &str) -> Option<String> {
    text(headers, name)
        .filter(|v| {
            v.len() <= 256 && v.bytes().all(|b| (32..127).contains(&b)) && !v.contains("://")
        })
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };
    fn request(url: String) -> ProbeRequest {
        ProbeRequest {
            query_generation: 2,
            source_identity: "q2:file0:source0".into(),
            url,
            access: Access::Public,
            expected_size: Some(42),
        }
    }
    async fn server(
        responses: Vec<&'static str>,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/file?secret=not-for-errors",
            listener.local_addr().unwrap()
        );
        let task = tokio::spawn(async move {
            let mut requests = vec![];
            for response in responses {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = vec![];
                loop {
                    let mut b = [0; 1];
                    socket.read_exact(&mut b).await.unwrap();
                    buf.push(b[0]);
                    if buf.ends_with(b"\r\n\r\n") {
                        break;
                    }
                }
                requests.push(String::from_utf8(buf).unwrap());
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        });
        (url, task)
    }
    #[tokio::test]
    async fn head_identity_size_and_validators() {
        let (url, task) = server(vec!["HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 42\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n"]).await;
        let r = probe_source(request(url)).await;
        assert!(r.available);
        assert!(!r.pending);
        assert_eq!(r.source_identity, "q2:file0:source0");
        assert_eq!(r.observed_size, Some(42));
        assert_eq!(r.validator.unwrap().etag.as_deref(), Some("\"v1\""));
        assert!(task.await.unwrap()[0].starts_with("HEAD "));
    }
    #[tokio::test]
    async fn fallback_is_exact_range_and_no_body_needed() {
        let (url, task) = server(vec!["HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", "HTTP/1.1 206 Partial Content\r\nContent-Type: application/gzip\r\nContent-Length: 1\r\nContent-Range: bytes 0-0/42\r\nConnection: close\r\n\r\n"]).await;
        assert!(probe_source(request(url)).await.available);
        let seen = task.await.unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen[1].starts_with("GET "));
        assert!(seen[1].contains("range: bytes=0-0\r\n"));
    }
    #[tokio::test]
    async fn refusal_challenge_and_html_stop_without_followup() {
        for (response, error) in [
            ("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n", ProbeError::Refused),
            ("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n", ProbeError::Refused),
            ("HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n", ProbeError::Refused),
            ("HTTP/1.1 200 OK\r\nCF-Mitigated: challenge\r\nContent-Length: 42\r\n\r\n", ProbeError::Challenge),
            ("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 42\r\n\r\n", ProbeError::UnsupportedContent),
            ("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/secret\r\nContent-Length: 0\r\n\r\n", ProbeError::RedirectDenied),
        ] {
            let (url, task) = server(vec![response]).await;
            let r = probe_source(request(url)).await;
            assert!(!r.available); assert!(r.stop_query); assert_eq!(r.error, Some(error)); assert_eq!(r.access, Access::Unknown); assert_eq!(task.await.unwrap().len(), 1);
            assert!(!serde_json::to_string(&r).unwrap().contains("secret"));
        }
    }
    #[tokio::test]
    async fn size_mismatch_and_unknown_type_fail_closed() {
        for (response, error) in [
            ("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 43\r\n\r\n", ProbeError::SizeMismatch),
            ("HTTP/1.1 200 OK\r\nContent-Length: 42\r\n\r\n", ProbeError::UnverifiedResponse),
            ("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", ProbeError::HttpStatus),
        ] {
            let (url, task) = server(vec![response]).await;
            let r = probe_source(request(url)).await; assert!(!r.available); assert!(!r.stop_query); assert_eq!(r.error, Some(error)); task.await.unwrap();
        }
    }
    #[tokio::test]
    async fn ignored_or_invalid_range_is_never_available() {
        for (response, error) in [
            ("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n", ProbeError::RangeIgnored),
            ("HTTP/1.1 206 Partial Content\r\nContent-Type: application/octet-stream\r\nContent-Length: 1\r\nContent-Range: bytes 1-1/42\r\n\r\n", ProbeError::InvalidRange),
        ] {
            let (url, task) = server(vec!["HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", response]).await;
            let r = probe_source(request(url)).await; assert!(!r.available); assert_eq!(r.error, Some(error)); task.await.unwrap();
        }
    }
    #[tokio::test]
    async fn invalid_requests_do_not_connect() {
        for (url, expected) in [
            ("ftp://127.0.0.1/file", ProbeError::UnsupportedProtocol),
            (
                "http://user:secret@127.0.0.1/file",
                ProbeError::InvalidRequest,
            ),
            ("not a url", ProbeError::InvalidRequest),
        ] {
            let r = probe_source(request(url.into())).await;
            assert_eq!(r.error, Some(expected));
            assert!(!r.available);
        }
        let mut req = request("http://127.0.0.1:1/file".into());
        req.expected_size = Some(0);
        assert_eq!(
            probe_source(req.clone()).await.error,
            Some(ProbeError::InvalidRequest)
        );
        req.expected_size = None;
        req.access = Access::Controlled;
        assert_eq!(
            probe_source(req).await.error,
            Some(ProbeError::AccessNotPublic)
        );
    }
    #[tokio::test]
    async fn range_200_open_stream_is_dropped_without_waiting_for_body() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let (release, wait) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let (mut head, _) = listener.accept().await.unwrap();
            let mut buffer = [0; 4096];
            let n = head.read(&mut buffer).await.unwrap();
            assert!(n > 0);
            head.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
            drop(head);
            let (mut range, _) = listener.accept().await.unwrap();
            let n = range.read(&mut buffer).await.unwrap();
            assert!(String::from_utf8_lossy(&buffer[..n]).contains("range: bytes=0-0"));
            range.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            // Send no body and keep socket open. Reading even the first byte would hang.
            wait.await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(30), listener.accept())
                    .await
                    .is_err()
            );
        });
        let result = tokio::time::timeout(Duration::from_secs(1), probe_source(request(url)))
            .await
            .unwrap();
        assert_eq!(result.error, Some(ProbeError::RangeIgnored));
        assert!(!result.available);
        release.send(()).unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn bounded_timeout_has_safe_error() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/?secret=private", listener.local_addr().unwrap());
        let r = probe_with_timeout(request(url), Duration::from_millis(30)).await;
        assert_eq!(r.error, Some(ProbeError::Timeout));
        assert!(!r.available);
        assert!(!serde_json::to_string(&r).unwrap().contains("private"));
    }
}
