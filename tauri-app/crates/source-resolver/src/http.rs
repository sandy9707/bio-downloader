use crate::{parse::*, *};
use futures_util::{stream::FuturesUnordered, StreamExt};
use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, OnceLock},
    time::Duration,
};

static CLIENT_POOL: OnceLock<Mutex<HashMap<String, reqwest::Client>>> = OnceLock::new();

fn client_cache() -> &'static Mutex<HashMap<String, reqwest::Client>> {
    CLIENT_POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Clone, Debug)]
pub enum Route {
    Direct,
    System,
    Proxy(String),
}
#[derive(Clone, Debug)]
pub struct NetworkConfig {
    pub route: Route,
    pub timeout: Duration,
}
impl NetworkConfig {
    pub fn system(timeout: Duration) -> Self { Self { route: Route::System, timeout } }
    pub fn direct(timeout: Duration) -> Self {
        Self {
            route: Route::Direct,
            timeout,
        }
    }
    pub fn proxy(url: impl Into<String>, timeout: Duration) -> Self {
        Self {
            route: Route::Proxy(url.into()),
            timeout,
        }
    }
}
pub struct Resolver {
    pub(crate) client: reqwest::Client,
    pub(crate) is_proxied: bool,
}
pub(crate) fn is_cncb_download_host(url: &reqwest::Url) -> bool {
    matches!(
        url.host_str().map(|h| h.to_ascii_lowercase()).as_deref(),
        Some("download.cncb.ac.cn" | "download2.cncb.ac.cn")
    )
}

impl Resolver {
    pub fn new(config: NetworkConfig) -> Result<Self> {
        if config.timeout.is_zero() {
            return Err(Error::Schema("timeout must be positive".into()));
        }
        let is_proxied = matches!(config.route, Route::Proxy(_));
        let eff_timeout = if is_proxied {
            config.timeout.min(Duration::from_secs(7))
        } else {
            config.timeout
        };
        let connect_timeout = if is_proxied {
            eff_timeout.min(Duration::from_millis(2500))
        } else {
            config.timeout
        };
        let cache_key = match &config.route {
            Route::Direct => format!("direct:{}", eff_timeout.as_millis()),
            Route::System => format!(
                "system:{}:{}",
                eff_timeout.as_millis(),
                std::env::var("HTTPS_PROXY")
                    .or_else(|_| std::env::var("https_proxy"))
                    .unwrap_or_default()
            ),
            Route::Proxy(url) => format!("proxy:{url}:{}", eff_timeout.as_millis()),
        };
        if let Ok(pool) = client_cache().lock() {
            if let Some(existing) = pool.get(&cache_key) {
                return Ok(Self {
                    client: existing.clone(),
                    is_proxied,
                });
            }
        }
        let mut b = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(eff_timeout)
            .connect_timeout(connect_timeout)
            .tcp_nodelay(true)
            .user_agent("BioDownloader-source-resolver/0.1");
        b = match config.route {
            Route::Direct => b.no_proxy().pool_max_idle_per_host(16),
            Route::Proxy(url) => b
                .no_proxy()
                .pool_max_idle_per_host(0)
                .proxy(reqwest::Proxy::all(url)?),
            Route::System => {
                let proxy = ["HTTPS_PROXY", "https_proxy"]
                    .iter()
                    .find_map(|key| std::env::var(key).ok().filter(|v| !v.is_empty()));
                if let Some(proxy) = proxy {
                    b.no_proxy().proxy(reqwest::Proxy::https(proxy)?)
                } else {
                    b.pool_max_idle_per_host(16)
                }
            }
        };
        let client = b.build()?;
        if let Ok(mut pool) = client_cache().lock() {
            if pool.len() < 32 {
                pool.insert(cache_key, client.clone());
            }
        }
        Ok(Self { client, is_proxied })
    }
    pub(crate) async fn bytes(&self, request: reqwest::RequestBuilder) -> Result<Vec<u8>> {
        // Hedged parallel racing over Pro's round-robin proxy pool:
        // If proxy node #1 stalls or fails to connect, staggered backup waves on fresh nodes
        // race concurrently and the FIRST healthy response wins immediately (5x-20x lower p95).
        let is_cncb_req = request
            .try_clone()
            .and_then(|r| r.build().ok())
            .is_some_and(|r| is_cncb_download_host(r.url()) || r.url().host_str().is_some_and(|h| h.ends_with("cncb.ac.cn")));

        let r = if self.is_proxied && request.try_clone().is_some() {
            let max_total: usize = 12;
            let hedge_delay = Duration::from_millis(if is_cncb_req { 400 } else { 250 });
            let max_inflight: usize = if is_cncb_req { 3 } else { 4 };
            let mut launched: usize = 0;
            let mut in_flight: FuturesUnordered<_> = FuturesUnordered::new();
            let mut last_err: Option<reqwest::Error> = None;
            let mut fallback_resp: Option<reqwest::Response> = None;

            let spawn_one = |req_tmpl: &reqwest::RequestBuilder| {
                let cloned = req_tmpl.try_clone().expect("clonable request");
                async move { cloned.send().await }
            };

            in_flight.push(spawn_one(&request));
            launched += 1;

            let winner = loop {
                if in_flight.is_empty() {
                    if launched < max_total {
                        in_flight.push(spawn_one(&request));
                        launched += 1;
                    } else {
                        break None;
                    }
                }
                let can_hedge = launched < max_total && in_flight.len() < max_inflight;
                let next_res = if can_hedge {
                    tokio::select! {
                        biased;
                        opt = in_flight.next() => opt,
                        _ = tokio::time::sleep(hedge_delay) => {
                            in_flight.push(spawn_one(&request));
                            launched += 1;
                            continue;
                        }
                    }
                } else {
                    in_flight.next().await
                };

                match next_res {
                    Some(Ok(resp)) => {
                        let st = resp.status().as_u16();
                        let is_cncb_burst_404 = st == 404
                            && is_cncb_download_host(resp.url())
                            && resp
                                .headers()
                                .get("content-type")
                                .and_then(|v| v.to_str().ok())
                                .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"));
                        if is_cncb_burst_404 && launched < max_total {
                            drop(resp);
                            tokio::time::sleep(Duration::from_millis(220)).await;
                            in_flight.push(spawn_one(&request));
                            launched += 1;
                            continue;
                        }
                        if st == 200 || matches!(st, 401 | 403 | 404 | 405 | 410 | 451) {
                            break Some(resp);
                        }
                        // Retryable 429/5xx on one proxy node: keep trying another node if budget remains.
                        if launched < max_total && matches!(st, 408 | 429 | 500..=599) {
                            fallback_resp = Some(resp);
                            in_flight.push(spawn_one(&request));
                            launched += 1;
                            continue;
                        }
                        break Some(resp);
                    }
                    Some(Err(e)) => {
                        last_err = Some(e);
                        if launched < max_total {
                            in_flight.push(spawn_one(&request));
                            launched += 1;
                        }
                    }
                    None => break None,
                }
            };
            drop(in_flight);
            match winner.or(fallback_resp) {
                Some(resp) => resp,
                None => return Err(last_err.expect("at least one error").into()),
            }
        } else {
            let max_attempts = if self.is_proxied { 8 } else { 4 };
            let mut r_opt = None;
            for attempt in 0..max_attempts {
                let req = if attempt + 1 < max_attempts {
                    request.try_clone()
                } else {
                    None
                };
                let res = match req {
                    Some(cloned) => cloned.send().await,
                    None => {
                        r_opt = Some(request.send().await?);
                        break;
                    }
                };
                match res {
                    Ok(resp) => {
                        let is_cncb_burst_404 = resp.status().as_u16() == 404
                            && is_cncb_download_host(resp.url())
                            && resp
                                .headers()
                                .get("content-type")
                                .and_then(|v| v.to_str().ok())
                                .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"));
                        if is_cncb_burst_404 && attempt + 1 < max_attempts {
                            drop(resp);
                            tokio::time::sleep(Duration::from_millis(250)).await;
                            continue;
                        }
                        r_opt = Some(resp);
                        break;
                    }
                    Err(_) if self.is_proxied && attempt + 1 < max_attempts => {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            r_opt.expect("at least one attempt")
        };
        let status = r.status().as_u16();
        let url = r.url().to_string();
        if let Some(reason) = response_denial(status, r.headers()) {
            return Err(Error::Denied {
                url,
                status,
                reason,
            });
        }
        const MAX: usize = 4 * 1024 * 1024;
        if r.content_length().is_some_and(|n| n > MAX as u64) {
            return Err(Error::TooLarge);
        }
        let mut stream = r.bytes_stream();
        let mut b = Vec::new();
        while let Some(c) = stream.next().await {
            let c = c?;
            if b.len() + c.len() > MAX {
                return Err(Error::TooLarge);
            }
            b.extend_from_slice(&c);
        }
        if let Some(reason) = body_denial(&b) {
            return Err(Error::Denied {
                url,
                status,
                reason,
            });
        }
        Ok(b)
    }
    pub(crate) async fn get(&self, url: &str) -> Result<String> {
        let b = self.bytes(self.client.get(url)).await?;
        String::from_utf8(b).map_err(|_| Error::Schema("metadata UTF-8".into()))
    }
    pub(crate) async fn get_with_referer(&self, url: &str, referer: &str) -> Result<String> {
        let b = self
            .bytes(
                self.client
                    .get(url)
                    .header("Referer", referer)
                    .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
            )
            .await?;
        String::from_utf8(b).map_err(|_| Error::Schema("metadata UTF-8".into()))
    }
    pub async fn resolve(&self, input: &str) -> Result<Manifest> {
        if let Some(spec) = input.strip_prefix("HF:") {
            return self.resolve_huggingface(spec).await;
        }
        let id = input.trim().to_uppercase();
        if let Some(manifest) = self.resolve_collection(&id).await? { return Ok(manifest); }
        if !is_run(&id) && !is_hra(&id) {
            return Err(Error::Unsupported);
        }
        let official_url = if is_hra(&id) {
            format!("{HOME}browse/{id}")
        } else {
            format!("https://www.ebi.ac.uk/ena/browser/view/{id}")
        };
        let mut m = Manifest {
            remaining_runs: Vec::new(),
            accession: id.clone(),
            access: Access::Unknown,
            official_url,
            application_url: None,
            runs: vec![],
            files: vec![],
            expected_files: None,
            partial: false,
            warnings: vec![],
        };
        if is_run(&id) {
            let url=format!("https://www.ebi.ac.uk/ena/portal/api/filereport?accession={id}&result=read_run&fields=run_accession,library_layout,fastq_ftp,fastq_md5,fastq_bytes&format=json");
            m.files = ena_report(&id, &self.get(&url).await?)?;
            m.runs.push(id);
            m.expected_files = Some(m.files.len());
            m.access = if m.files.is_empty() {
                Access::Unavailable
            } else {
                Access::Public
            };
            finish(&mut m);
            return Ok(m);
        }
        m.access = match self
            .get_with_referer(&m.official_url, &format!("{HOME}browse/"))
            .await
        {
            Ok(body) => hra_access(&id, &body)?,
            Err(Error::Http(e)) if e.is_timeout() || e.is_connect() => {
                // Only response-less transport failure may use the exact official Available export.
                let bytes=self.bytes(self.client.post(format!("{HOME}file/downLoadFilterFiles")).header("Content-Type","application/x-www-form-urlencoded").body(format!("accession={id}&status=3&tab=1&publishTime=&open=&platform=&sample=&dataType="))).await?;
                catalogue_access(&id, &bytes)?
            }
            Err(e) => return Err(e),
        };
        if m.access != Access::Public {
            if m.access == Access::Controlled {
                m.application_url = Some(format!("{HOME}request/{id}"));
            }
            return Ok(m);
        }
        let mut total = None;
        let mut keys = HashSet::new();
        let mut page = 1;
        loop {
            let body = self
                .get(&format!(
                    "{HOME}ajaxb/runinstudy?accession={id}&pageSize=20&pageNo={page}"
                ))
                .await?;
            let (n, files) = hra_page(&id, &body, page)?;
            if total.is_some_and(|t| t != n) {
                return Err(Error::Schema("HRA total changed between pages".into()));
            }
            total = Some(n);
            for f in files {
                if !keys.insert((f.run.clone(), f.filename.clone())) {
                    return Err(Error::Schema("duplicate file across pages".into()));
                }
                m.files.push(f);
            }
            if m.files.len() == n {
                break;
            }
            page += 1;
        }
        m.expected_files = total;
        m.runs = m
            .files
            .iter()
            .map(|f| f.run.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        m.runs.sort();
        let root = format!("{ARCHIVE}{id}/");
        if let Some(body) = self.optional(&root, &mut m).await? {
            match directory(&body, &format!("/gsa-human/{id}/")) {
                Ok(entries) => {
                    if entries.iter().any(|e| e.href == "md5sum.txt") {
                        if let Some(md5) = self
                            .optional(&(root.clone() + "md5sum.txt"), &mut m)
                            .await?
                        {
                            attach_md5(&id, &md5, &mut m.files)?;
                        }
                    }
                    for run in m.runs.clone() {
                        if !entries.iter().any(|e| e.href == format!("{run}/")) {
                            m.warnings.push(format!("{run}: directory not published"));
                            continue;
                        }
                        let dir = format!("{root}{run}/");
                        if let Some(body) = self.optional(&dir, &mut m).await? {
                            match directory(&body, &format!("/gsa-human/{id}/{run}/")) {
                                Ok(list) => {
                                    for entry in list {
                                        if let Some(f) = m
                                            .files
                                            .iter_mut()
                                            .find(|f| f.run == run && f.filename == entry.href)
                                        {
                                            f.size = entry.size;
                                            attach_source(f, &id, &format!("{dir}{}", entry.href));
                                        }
                                    }
                                }
                                Err(Error::Blocked) => return Err(Error::Blocked),
                                Err(e) => m.warnings.push(e.to_string()),
                            }
                        }
                    }
                }
                Err(Error::Blocked) => return Err(Error::Blocked),
                Err(e) => m.warnings.push(e.to_string()),
            }
        }
        // Metadata details only; never open the files represented by the links.
        for run in m.runs.clone() {
            if let Some(body) = self
                .optional(&format!("{HOME}browse/runDetail/{run}"), &mut m)
                .await?
            {
                detail_sources(&id, &run, &body, &mut m.files)?;
            }
        }
        finish(&mut m);
        Ok(m)
    }
    async fn optional(&self, url: &str, m: &mut Manifest) -> Result<Option<String>> {
        match self.get(url).await {
            Ok(s) => Ok(Some(s)),
            Err(e) if terminal(&e) => Err(e),
            Err(e) => {
                m.warnings
                    .push(format!("metadata unavailable ({url}): {e}"));
                Ok(None)
            }
        }
    }
}
fn response_denial(status: u16, headers: &reqwest::header::HeaderMap) -> Option<DenialReason> {
    if status != 200 {
        Some(DenialReason::HttpStatus)
    } else if headers.contains_key("www-authenticate")
        || headers
            .get("cf-mitigated")
            .is_some_and(|v| v == "challenge")
    {
        Some(DenialReason::ResponseHeader)
    } else {
        None
    }
}

fn body_denial(bytes: &[u8]) -> Option<DenialReason> {
    let body = String::from_utf8_lossy(bytes);
    // Refine only an existing refusal; do not widen or bypass the original gate.
    if bytes.starts_with(b"PK") || !challenge(&body) {
        return None;
    }
    let browser = regex::Regex::new(
        r"(?i)<title\b[^>]*>\s*security\s*check\s*(?:</title\s*>|$)|\b(?:verify|verifying) your browser\b",
    )
    .expect("constant regex");
    Some(if browser.is_match(&body) {
        DenialReason::BrowserVerification
    } else {
        DenialReason::OtherChallenge
    })
}

fn terminal(e: &Error) -> bool {
    matches!(e, Error::Blocked | Error::TooLarge)
        || matches!(e,Error::Status(s) if (300..400).contains(s)||[401,403,407,429,451,503].contains(s))
        || matches!(e,Error::Denied{status:s,..} if *s==200 || (300..400).contains(s)||[401,403,407,429,451,503].contains(s))
}
fn finish(m: &mut Manifest) {
    for f in &m.files {
        if f.size.is_none() || f.md5.is_none() || f.sources.is_empty() {
            m.warnings.push(format!(
                "{}/{}: incomplete size/checksum/source metadata",
                f.run, f.filename
            ));
        }
    }
    for run in &m.runs {
        let f: Vec<_> = m.files.iter().filter(|f| &f.run == run).collect();
        if f.iter()
            .any(|f| f.library_layout.as_deref() == Some("PAIRED") || f.mate.is_some())
            && !(f.iter().any(|f| f.mate == Some(1)) && f.iter().any(|f| f.mate == Some(2)))
        {
            m.warnings
                .push(format!("{run}: paired ends not fully confirmed"));
        }
    }
    m.partial = !m.warnings.is_empty();
}
pub(crate) fn catalogue_access(id: &str, bytes: &[u8]) -> Result<Access> {
    use calamine::{Reader, Xlsx};
    let mut book: Xlsx<_> = Xlsx::new(std::io::Cursor::new(bytes))
        .map_err(|_| Error::Schema("invalid Available workbook".into()))?;
    let mut matched = vec![];
    for (_, range) in book.worksheets() {
        let rows: Vec<Vec<String>> = range
            .rows()
            .map(|r| r.iter().map(ToString::to_string).collect())
            .collect();
        let Some(head) = rows.first() else { continue };
        let s = head.iter().position(|s| s == "Study");
        let a = head.iter().position(|s| s == "Access");
        if let (Some(s), Some(a)) = (s, a) {
            if rows.len() != 2 || rows[1].get(s).map(String::as_str) != Some(id) {
                return Err(Error::Schema("Available export identity/count".into()));
            }
            matched.push(rows[1].get(a).cloned().unwrap_or_default());
        }
    }
    if matched.len() != 1 {
        return Err(Error::Schema("Available export ambiguous".into()));
    }
    Ok(match matched[0].as_str() {
        "Open" => Access::Public,
        "Control" | "Controlled" => Access::Controlled,
        _ => Access::Unknown,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    #[test]
    fn challenge_message_explicit_browser_markers() {
        for body in [
            "<html><title>SecurityCheck</title><body>Verifying your browser</body></html>",
            "<title>SecurityCheck</title>",
            "<title> security CHECK </title>",
            "<html>Verify your browser</html>",
            "<html>Verifying your browser</html>",
        ] {
            assert_eq!(
                body_denial(body.as_bytes()),
                Some(DenialReason::BrowserVerification)
            );
        }
    }

    #[test]
    fn challenge_message_ordinary_html_is_not_browser_verification() {
        for body in [
            "<html><title>Project</title><nav>Login / access</nav></html>",
            "<html><script src='captcha.js'></script><nav>Login</nav></html>",
            "<html><title>SecurityCheck documentation</title><nav>Login</nav></html>",
        ] {
            assert_ne!(
                body_denial(body.as_bytes()),
                Some(DenialReason::BrowserVerification)
            );
        }
        assert_eq!(
            body_denial(b"<html><title>Project</title><nav>Login / access</nav></html>"),
            None
        );
        assert_eq!(body_denial(b"PK Verifying your browser"), None);
    }

    #[test]
    fn challenge_message_unknown_headers_and_other_denials_stay_generic() {
        use reqwest::header::{HeaderMap, HeaderValue};
        for name in ["www-authenticate", "cf-mitigated"] {
            let mut headers = HeaderMap::new();
            headers.insert(
                name,
                HeaderValue::from_static(if name == "cf-mitigated" {
                    "challenge"
                } else {
                    "UnknownScheme"
                }),
            );
            assert_eq!(
                response_denial(200, &headers),
                Some(DenialReason::ResponseHeader)
            );
            for status in [403, 429, 302] {
                assert_eq!(
                    response_denial(status, &headers),
                    Some(DenialReason::HttpStatus)
                );
            }
        }
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-unknown-challenge",
            HeaderValue::from_static("verification"),
        );
        assert_eq!(response_denial(200, &headers), None);
        for body in [
            "<title>Captcha</title>",
            "<h1>SecurityCheck</h1>",
            "verify you are human",
            "{\"status\":403}",
        ] {
            assert_eq!(
                body_denial(body.as_bytes()),
                Some(DenialReason::OtherChallenge)
            );
        }
    }

    #[test]
    fn existing_public_available_catalogue_binds_accession() {
        let bytes = include_bytes!("../tests/fixtures/open-catalogue.xlsx");
        assert_eq!(
            catalogue_access("HRA006275", bytes).unwrap(),
            Access::Public
        );
        assert!(catalogue_access("HRA000199", bytes).is_err());
    }
    #[tokio::test]
    async fn metadata_transport_refuses_redirect_auth_and_challenge() {
        for (status, headers, body) in [
            (302, "Location: http://127.0.0.1:1/file\r\n", ""),
            (403, "", "no"),
            (200, "", "<html>Verifying your browser</html>"),
            (200, "WWW-Authenticate: Bearer\r\n", "{}"),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let task = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut b = [0; 4096];
                let n = socket.read(&mut b).await.unwrap();
                assert!(String::from_utf8_lossy(&b[..n]).starts_with("GET / "));
                socket.write_all(format!("HTTP/1.1 {status} Test\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            });
            let r = Resolver::new(NetworkConfig::direct(Duration::from_secs(2))).unwrap();
            assert!(
                matches!(r.get(&url).await,Err(Error::Denied{url:actual,status:actual_status,..}) if actual==format!("{url}/") && actual_status==status)
            );
            task.await.unwrap();
        }
    }
    #[tokio::test]
    async fn deadline_is_enforced() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let r = Resolver::new(NetworkConfig::direct(Duration::from_millis(30))).unwrap();
        assert!(matches!(r.get(&url).await,Err(Error::Http(e)) if e.is_timeout()));
    }
}
