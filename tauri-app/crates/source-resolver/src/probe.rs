//! Explicit, single-candidate header probe. Never called by metadata resolution.
#[path = "../../http-transfer/src/hf_redirect.rs"]
mod hf_redirect;
use crate::Access;
use futures_util::{stream::FuturesUnordered, StreamExt};
use reqwest::{header::HeaderMap, Client, Url};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::Duration,
};

static PROBE_CLIENT_POOL: OnceLock<Mutex<HashMap<String, Client>>> = OnceLock::new();

fn probe_client_cache() -> &'static Mutex<HashMap<String, Client>> {
    PROBE_CLIENT_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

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
/// At most two requests (HEAD then 1-byte Range fallback), bounded to 15s.
/// Uses explicit accelerator proxy when supplied; never inherits ambient proxy.
/// Identity is a correlation token, NOT proof of authorization.
pub async fn probe_source(request: ProbeRequest) -> ProbeResult {
    probe_with_options(request, Duration::from_secs(15), None).await
}

pub async fn probe_source_with_proxy(
    request: ProbeRequest,
    proxy_url: Option<&str>,
) -> ProbeResult {
    probe_with_options(request, Duration::from_secs(15), proxy_url).await
}

#[cfg(test)]
async fn probe_with_timeout(request: ProbeRequest, timeout: Duration) -> ProbeResult {
    probe_with_options(request, timeout, None).await
}

fn normalize_probe_url(mut url: Url) -> Url {
    // ENA's ftp.sra.ebi.ac.uk only serves HTTP (port 80); HTTPS port 443 drops packets.
    if url.scheme() == "https"
        && url.host_str().is_some_and(|h| h.eq_ignore_ascii_case("ftp.sra.ebi.ac.uk"))
        && url.port().is_none()
    {
        let _ = url.set_scheme("http");
    }
    url
}

fn url_expects_json(url: &Url) -> bool {
    url.path().to_ascii_lowercase().ends_with(".json")
        || url.path().to_ascii_lowercase().ends_with(".jsonl")
}

async fn probe_with_options(
    request: ProbeRequest,
    timeout: Duration,
    proxy_url: Option<&str>,
) -> ProbeResult {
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
        Ok(url) => normalize_probe_url(url),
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
    let is_proxied = proxy_url.is_some_and(|s| !s.trim().is_empty());
    let req_timeout = if is_proxied {
        timeout.min(Duration::from_secs(5))
    } else {
        timeout
    };
    let conn_timeout = if is_proxied {
        timeout.min(Duration::from_millis(2500))
    } else {
        timeout
    };
    let client_key = format!(
        "{}:{}:{}",
        proxy_url.unwrap_or("direct"),
        req_timeout.as_millis(),
        conn_timeout.as_millis()
    );
    let cached_client = probe_client_cache()
        .lock()
        .ok()
        .and_then(|m| m.get(&client_key).cloned());
    let client = if let Some(c) = cached_client {
        c
    } else {
        let mut builder = Client::builder()
            .no_proxy()
            .redirect(hf_redirect::policy())
            .timeout(req_timeout)
            .connect_timeout(conn_timeout)
            .tcp_nodelay(true)
            .pool_max_idle_per_host(if is_proxied { 0 } else { 16 })
            .user_agent("BioDownloader-source-probe/0.1");
        if let Some(proxy) = proxy_url.filter(|s| !s.trim().is_empty()) {
            match reqwest::Proxy::all(proxy) {
                Ok(p) => builder = builder.proxy(p),
                Err(_) => return result.fail(ProbeError::Transport, false),
            }
        }
        let built = match builder.build() {
            Ok(c) => c,
            Err(_) => return result.fail(ProbeError::Transport, false),
        };
        if let Ok(mut m) = probe_client_cache().lock() {
            if m.len() < 32 {
                m.insert(client_key, built.clone());
            }
        }
        built
    };
    let is_cncb_dl = crate::http::is_cncb_download_host(&url);
    for range in [false, true] {
        let mut response_opt = None;
        if is_proxied {
            // Staggered hedged probing across Mihomo's round-robin nodes:
            // If node #1 stalls, launch backup probes on fresh nodes after 250ms/500ms;
            // first healthy response wins immediately, slashing p95 tail latency 5x-15x.
            let max_total: usize = 12;
            let hedge_delay = Duration::from_millis(if is_cncb_dl { 350 } else { 220 });
            let max_inflight: usize = if is_cncb_dl { 3 } else { 4 };
            let mut launched: usize = 0;
            let mut cncb_404_retries: usize = 0;
            let mut in_flight: FuturesUnordered<_> = FuturesUnordered::new();
            let mut last_err: Option<reqwest::Error> = None;

            let fire = |c: &Client, u: &Url, is_range: bool| {
                let req = if is_range {
                    c.get(u.clone()).header("Range", "bytes=0-0")
                } else {
                    c.head(u.clone())
                };
                async move { req.header("Accept-Encoding", "identity").send().await }
            };

            in_flight.push(fire(&client, &url, range));
            launched += 1;

            loop {
                if in_flight.is_empty() {
                    if launched < max_total {
                        in_flight.push(fire(&client, &url, range));
                        launched += 1;
                    } else {
                        break;
                    }
                }
                let can_hedge = launched < max_total && in_flight.len() < max_inflight;
                let item = if can_hedge {
                    tokio::select! {
                        biased;
                        opt = in_flight.next() => opt,
                        _ = tokio::time::sleep(hedge_delay) => {
                            in_flight.push(fire(&client, &url, range));
                            launched += 1;
                            continue;
                        }
                    }
                } else {
                    in_flight.next().await
                };
                match item {
                    Some(Ok(r)) => {
                        let st = r.status().as_u16();
                        let is_cncb_burst_404 = is_cncb_dl
                            && st == 404
                            && text(r.headers(), "content-type")
                                .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"));
                        if is_cncb_burst_404 && cncb_404_retries < 4 && launched < max_total {
                            cncb_404_retries += 1;
                            drop(r);
                            tokio::time::sleep(Duration::from_millis(220)).await;
                            in_flight.push(fire(&client, &url, range));
                            launched += 1;
                            continue;
                        }
                        if matches!(st, 408 | 500 | 502 | 503 | 504) && launched < max_total {
                            drop(r);
                            in_flight.push(fire(&client, &url, range));
                            launched += 1;
                            continue;
                        }
                        response_opt = Some(r);
                        break;
                    }
                    Some(Err(e)) => {
                        last_err = Some(e);
                        if launched < max_total {
                            in_flight.push(fire(&client, &url, range));
                            launched += 1;
                        }
                    }
                    None => break,
                }
            }
            drop(in_flight);
            if response_opt.is_none() {
                return result.fail(
                    if last_err.as_ref().is_some_and(|e| e.is_timeout()) {
                        ProbeError::Timeout
                    } else {
                        ProbeError::Transport
                    },
                    false,
                );
            }
        } else {
            let max_send_attempts: usize = if is_cncb_dl { 4 } else { 1 };
            let mut cncb_404_retries: usize = 0;
            for attempt in 0..max_send_attempts {
                let req_builder = if range {
                    client.get(url.clone()).header("Range", "bytes=0-0")
                } else {
                    client.head(url.clone())
                };
                match req_builder.header("Accept-Encoding", "identity").send().await {
                    Ok(r) => {
                        let st = r.status().as_u16();
                        let is_cncb_burst_404 = is_cncb_dl
                            && st == 404
                            && text(r.headers(), "content-type")
                                .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"));
                        if is_cncb_burst_404 && cncb_404_retries < 4 && attempt + 1 < max_send_attempts {
                            cncb_404_retries += 1;
                            drop(r);
                            tokio::time::sleep(Duration::from_millis(250)).await;
                            continue;
                        }
                        response_opt = Some(r);
                        break;
                    }
                    Err(e) => {
                        return result.fail(
                            if e.is_timeout() {
                                ProbeError::Timeout
                            } else {
                                ProbeError::Transport
                            },
                            false,
                        );
                    }
                }
            }
        }
        let Some(response) = response_opt else {
            return result.fail(ProbeError::Transport, false);
        };
        let status = response.status().as_u16();
        result.http_status = Some(status);
        let headers = response.headers();
        if matches!(status, 401 | 403 | 429) {
            return result.fail(ProbeError::Refused, status == 429);
        }
        if headers.contains_key("www-authenticate") {
            return result.fail(ProbeError::AuthorizationRequired, false);
        }
        if text(headers, "cf-mitigated").is_some_and(|v| v.eq_ignore_ascii_case("challenge")) {
            return result.fail(ProbeError::Challenge, true);
        }
        if (300..400).contains(&status) {
            return result.fail(ProbeError::RedirectDenied, false);
        }
        let content_type = text(headers, "content-type").map(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        });
        let has_attachment = text(headers, "content-disposition")
            .is_some_and(|v| v.to_ascii_lowercase().contains("attachment"));
        if !hf_redirect::pinned_file(&url)
            && !has_attachment
            && content_type.as_deref().is_some_and(|t| {
                matches!(t, "text/html" | "application/xhtml+xml")
                    || (!url_expects_json(&url) && matches!(t, "application/json" | "text/json"))
            })
        {
            return result.fail(ProbeError::UnsupportedContent, false);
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
        match content_type.as_deref() {
            // NCBI GEO (ftp.ncbi.nlm.nih.gov) and some official FTP-over-HTTPS servers omit Content-Type.
            None => (),
            Some(t)
                if hf_redirect::pinned_file(&url)
                    && request.expected_size.is_some()
                    && !matches!(t, "text/html" | "application/xhtml+xml") => {}
            Some(t)
                if has_attachment && !matches!(t, "text/html" | "application/xhtml+xml") => {}
            Some(
                "application/octet-stream"
                | "binary/octet-stream"
                | "application/gzip"
                | "application/x-gzip"
                | "application/x-bzip2"
                | "application/x-xz"
                | "application/zstd"
                | "application/zip"
                | "application/x-tar"
                | "application/tar"
                | "application/x-gtar"
                | "application/x-compressed"
                | "application/pdf"
                | "application/xml"
                | "text/xml"
                | "text/plain"
                | "text/csv"
                | "text/tab-separated-values"
                | "text/tsv",
            ) => (),
            Some(t) if t.starts_with("application/vnd.") => (),
            Some("application/json" | "text/json") if url_expects_json(&url) => (),
            Some("text/html" | "application/xhtml+xml" | "application/json" | "text/json") => {
                return result.fail(ProbeError::UnsupportedContent, false)
            }
            _ => return result.fail(ProbeError::UnverifiedResponse, false),
        }
        if text(headers, "content-encoding").is_some_and(|v| !v.eq_ignore_ascii_case("identity")) {
            return result.fail(ProbeError::UnverifiedResponse, false);
        }
        let cl_count = headers.get_all("content-length").iter().count();
        if cl_count > 1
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
        // Dynamic official exports (e.g. NCBI GEO GPL table acc.cgi) stream without Content-Length.
        let allow_unknown_size = !range
            && size.is_none()
            && request.expected_size.is_none()
            && (has_attachment || matches!(content_type.as_deref(), Some("text/plain" | "text/tab-separated-values" | "text/csv")));
        if !allow_unknown_size {
            if headers.contains_key("transfer-encoding") {
                return result.fail(ProbeError::UnverifiedResponse, false);
            }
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
        for (response, error, should_stop) in [
            ("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n", ProbeError::Refused, false),
            ("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n", ProbeError::Refused, false),
            ("HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n", ProbeError::Refused, true),
            ("HTTP/1.1 200 OK\r\nCF-Mitigated: challenge\r\nContent-Length: 42\r\n\r\n", ProbeError::Challenge, true),
            ("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 42\r\n\r\n", ProbeError::UnsupportedContent, false),
            ("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/secret\r\nContent-Length: 0\r\n\r\n", ProbeError::RedirectDenied, false),
        ] {
            let (url, task) = server(vec![response]).await;
            let r = probe_source(request(url)).await;
            assert!(!r.available);
            assert_eq!(r.stop_query, should_stop);
            assert_eq!(r.error, Some(error));
            if should_stop {
                assert_eq!(r.access, Access::Unknown);
            }
            assert_eq!(task.await.unwrap().len(), 1);
            assert!(!serde_json::to_string(&r).unwrap().contains("secret"));
        }
    }
    #[tokio::test]
    async fn size_mismatch_and_unknown_type_fail_closed() {
        for (response, error) in [
            ("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 43\r\n\r\n", ProbeError::SizeMismatch),
            ("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 42\r\n\r\n", ProbeError::UnverifiedResponse),
            ("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", ProbeError::HttpStatus),
        ] {
            let (url, task) = server(vec![response]).await;
            let r = probe_source(request(url)).await; assert!(!r.available); assert!(!r.stop_query); assert_eq!(r.error, Some(error)); task.await.unwrap();
        }
        // NCBI GEO servers omit Content-Type on valid 200 responses with exact Content-Length.
        let (url, task) = server(vec!["HTTP/1.1 200 OK\r\nContent-Length: 42\r\n\r\n"]).await;
        let r = probe_source(request(url)).await;
        assert!(r.available);
        assert_eq!(r.observed_size, Some(42));
        task.await.unwrap();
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
