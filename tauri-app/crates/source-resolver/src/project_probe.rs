//! Two-stage first-table index resolution and on-demand per-Run source probing.
//!
//! Stage 1 (`Resolver::resolve_index`):
//! - Ordinary INSDC projects (PRJNA/SRP/SAMN/SRX/...): lightweight Run-ID list only
//!   (single ENA TSV `fields=run_accession` request, with NCBI esearch/esummary fallback).
//! - Single INSDC Runs (SRR/ERR/DRR) and RAW<Run>: instant zero-network skeleton.
//! - HRA projects: open-access check + paginated `ajaxb/runinstudy` file list ONLY
//!   (never serially crawls per-Run directory listings or `runDetail` pages).
//! - GSA native (CRA/CRR/PRJCA), GEO (GSE/GPL/GSM), Zenodo, HF: fast metadata manifest.
//!
//! Stage 2 (`check_run_source`):
//! - Probes one `(run, source_col, format_mode)` cell on demand (all columns route through
//!   the active proxy when provided), respecting strict SRA vs FASTQ format separation.

use crate::{
    parse::*,
    probe_source_with_proxy, Access, Error, FileMetadata, Manifest, NetworkConfig, ProbeRequest,
    Resolver, Result,
};
use regex::Regex;
use reqwest::Url;
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

const ENA_META_TTL: Duration = Duration::from_secs(15 * 60);

static ENA_RUN_META_CACHE: OnceLock<Mutex<HashMap<String, (Vec<FileMetadata>, Instant)>>> =
    OnceLock::new();
static ENA_BATCH_PREFETCHED: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
static ENA_BATCH_LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

fn ena_run_meta_cache() -> &'static Mutex<HashMap<String, (Vec<FileMetadata>, Instant)>> {
    ENA_RUN_META_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ena_batch_prefetched() -> &'static Mutex<HashMap<String, Instant>> {
    ENA_BATCH_PREFETCHED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ena_batch_lock(project: &str) -> Arc<tokio::sync::Mutex<()>> {
    let map = ENA_BATCH_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap();
    guard
        .entry(project.to_owned())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn get_cached_ena_meta(run: &str) -> Option<Vec<FileMetadata>> {
    ena_run_meta_cache().lock().ok().and_then(|c| {
        c.get(run)
            .filter(|(_, ts)| ts.elapsed() < ENA_META_TTL)
            .map(|(files, _)| files.clone())
    })
}

async fn prefetch_ena_project_batch(resolver: &Resolver, project: &str) {
    let proj = project.trim().to_ascii_uppercase();
    if proj.is_empty() || is_run(&proj) {
        return;
    }
    if let Ok(done) = ena_batch_prefetched().lock() {
        if done.get(&proj).is_some_and(|ts| ts.elapsed() < ENA_META_TTL) {
            return;
        }
    }
    let lock = ena_batch_lock(&proj);
    let _guard = lock.lock().await;
    if let Ok(done) = ena_batch_prefetched().lock() {
        if done.get(&proj).is_some_and(|ts| ts.elapsed() < ENA_META_TTL) {
            return;
        }
    }
    let url = format!(
        "https://www.ebi.ac.uk/ena/portal/api/filereport?accession={proj}&result=read_run&fields=run_accession,library_layout,fastq_ftp,fastq_md5,fastq_bytes&format=json&limit=1000"
    );
    if let Ok(body) = resolver.get(&url).await {
        if let Ok(batch) = ena_report_batch(&body) {
            let now = Instant::now();
            if let Ok(mut cache) = ena_run_meta_cache().lock() {
                for (run, files) in batch {
                    cache.insert(run, (files, now));
                }
            }
            if let Ok(mut done) = ena_batch_prefetched().lock() {
                done.insert(proj, now);
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSourceFile {
    pub filename: String,
    pub url: String,
    pub protocol: String,
    pub format: String,
    pub size: Option<u64>,
    pub md5: Option<String>,
    pub mate: Option<u8>,
    pub source_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSourceCheckResult {
    pub run: String,
    pub source_col: String,
    pub format_mode: String,
    pub state: String, // "available" | "no_format" | "notfound" | "error" | "stopped"
    pub latency_ms: Option<u64>,
    pub total_size: Option<u64>,
    pub files: Vec<RunSourceFile>,
    pub reason: Option<String>,
    pub stop_query: bool,
}

impl RunSourceCheckResult {
    fn status(
        run: &str,
        source_col: &str,
        format_mode: &str,
        state: &str,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            run: run.to_owned(),
            source_col: source_col.to_owned(),
            format_mode: format_mode.to_owned(),
            state: state.to_owned(),
            latency_ms: None,
            total_size: None,
            files: Vec::new(),
            reason: Some(reason.into()),
            stop_query: state == "stopped",
        }
    }
}

pub(crate) fn parse_ena_run_tsv(body: &str) -> Result<Vec<String>> {
    let mut lines = body.lines().map(str::trim).filter(|l| !l.is_empty());
    let Some(header) = lines.next() else {
        return Ok(Vec::new());
    };
    if header != "run_accession" {
        return Err(Error::Schema("ENA run TSV header invalid".into()));
    }
    let mut seen = HashSet::new();
    let mut runs = Vec::new();
    for line in lines {
        let run = line.to_ascii_uppercase();
        if is_run(&run) && seen.insert(run.clone()) {
            runs.push(run);
        }
    }
    Ok(runs)
}

fn parse_ncbi_esummary_runs(xml: &str) -> Vec<String> {
    let re = Regex::new(r#"<Run\b[^>]*\bacc\s*=\s*["']([SED]RR\d+)["']"#).expect("constant regex");
    re.captures_iter(xml)
        .map(|c| c[1].to_ascii_uppercase())
        .collect()
}

impl Resolver {
    /// Phase 1 fast index resolution (default `Files` mode).
    pub async fn resolve_index(&self, input: &str) -> Result<Manifest> {
        self.resolve_index_with_mode(input, crate::sources::QueryMode::Files).await
    }

    pub(crate) async fn ncbi_run_ids(&self, id: &str) -> Result<Vec<String>> {
        let field = if id.starts_with("PRJ") {
            "BioProject"
        } else {
            "BioSample"
        };
        let search_url = format!(
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=sra&term={id}[{field}]&retmode=json&retmax=500"
        );
        let search_raw = self.get(&search_url).await?;
        let search_val: serde_json::Value =
            serde_json::from_str(&search_raw).map_err(|_| Error::Schema("NCBI esearch JSON".into()))?;
        let uids: Vec<String> = search_val["esearchresult"]["idlist"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let mut seen = HashSet::new();
        let mut runs = Vec::new();
        for chunk in uids.chunks(50) {
            let summary_url = format!(
                "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=sra&id={}&retmode=json",
                chunk.join(",")
            );
            let sum_raw = self.get(&summary_url).await?;
            let sum_val: serde_json::Value = serde_json::from_str(&sum_raw)
                .map_err(|_| Error::Schema("NCBI esummary JSON".into()))?;
            for uid in chunk {
                if let Some(xml) = sum_val["result"][uid]["runs"].as_str() {
                    for run in parse_ncbi_esummary_runs(xml) {
                        if seen.insert(run.clone()) {
                            runs.push(run);
                        }
                    }
                }
            }
        }
        Ok(runs)
    }

    /// Fetch ordered `(run, filename, md5)` entries from the authoritative HRA root
    /// `https://download.cncb.ac.cn/gsa-human/{id}/md5sum.txt` in a single request.
    pub async fn fetch_hra_md5_entries(&self, id: &str) -> Result<Vec<(String, String, String)>> {
        let id = id.trim().to_uppercase();
        if !is_hra(&id) {
            return Err(Error::Unsupported);
        }
        let body = self.get(&format!("{ARCHIVE}{id}/md5sum.txt")).await?;
        Ok(parse_hra_md5sum(&id, &body))
    }

    /// Lazy on-demand official MD5 manifest fetch for HRA projects (called only once when
    /// the user starts full-column verification, never during Stage 1 listing).
    pub async fn fetch_hra_md5(&self, id: &str) -> Result<BTreeMap<String, String>> {
        let entries = self.fetch_hra_md5_entries(id).await?;
        let mut map = BTreeMap::new();
        for (run, filename, md5) in entries {
            map.insert(format!("{run}/{filename}"), md5);
        }
        Ok(map)
    }
}

pub(crate) fn parse_hra_md5sum(id: &str, body: &str) -> Vec<(String, String, String)> {
    let pattern =
        Regex::new(r"(?i)^([a-f\d]{32})\s+\*?/?(HRA\d+)/(HRR\d+)/([\w.-]+)\s*$").unwrap();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in body.lines().filter(|s| !s.trim().is_empty()) {
        if let Some(c) = pattern.captures(line.trim()) {
            if c[2].eq_ignore_ascii_case(id) {
                let run = c[3].to_uppercase();
                let filename = c[4].to_owned();
                let md5 = c[1].to_ascii_lowercase();
                if seen.insert((run.clone(), filename.clone())) {
                    out.push((run, filename, md5));
                }
            }
        }
    }
    out
}

pub(crate) fn probe_err_reason(res: &crate::ProbeResult) -> String {
    use crate::ProbeError::*;
    match res.error {
        Some(Timeout) => "连接超时".into(),
        Some(Transport) => "网络连接失败".into(),
        Some(Refused) => match res.http_status {
            Some(s) => format!("源站拒绝 (HTTP {s})"),
            None => "源站拒绝访问".into(),
        },
        Some(Challenge) => "触发源站安全验证".into(),
        Some(AuthorizationRequired) => "需要身份授权".into(),
        Some(HttpStatus) => match res.http_status {
            Some(404) => "文件不存在 (404)".into(),
            Some(s) => format!("HTTP {s}"),
            None => "源站错误".into(),
        },
        Some(UnsupportedContent) => "源站返回网页而非文件".into(),
        Some(SizeMismatch) => "文件大小不一致".into(),
        _ => "来源不可用".into(),
    }
}

fn cncb_extract_links(html: &str, base: &str) -> Vec<Url> {
    let doc = Html::parse_document(html);
    let Ok(root) = Url::parse(base) else {
        return Vec::new();
    };
    let sel_a = Selector::parse("a[href]").unwrap();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for a in doc.select(&sel_a) {
        if let Some(href) = a.value().attr("href") {
            if let Ok(u) = root.join(href) {
                if seen.insert(u.as_str().to_owned()) {
                    out.push(u);
                }
            }
        }
    }
    out
}

/// Stage 2 on-demand check for a single `(run, source_col, format_mode)` cell.
/// Dispatches cleanly by accession family (`HRR` -> `sources::hra`, `CRR` -> `sources::cra`, INSDC -> `sources::insdc`).
pub async fn check_run_source(
    run: &str,
    source_col: &str,
    format_mode: &str,
    proxy_url: Option<&str>,
) -> RunSourceCheckResult {
    crate::sources::check_run_source_with_context(run, source_col, format_mode, None, proxy_url)
        .await
}

pub(crate) async fn check_insdc_run_source(
    run: &str,
    source_col: &str,
    format_mode: &str,
    project_accession: Option<&str>,
    proxy_url: Option<&str>,
) -> RunSourceCheckResult {
    let run = run.trim().to_uppercase();
    let col = source_col.trim().to_ascii_lowercase();
    let fmt = match format_mode.trim().to_ascii_lowercase().as_str() {
        "sra" => "sra",
        "fastq" => "fastq",
        _ => "all",
    };

    if !is_run(&run) && !Regex::new(r"^CRR\d+$").unwrap().is_match(&run) {
        return RunSourceCheckResult::status(&run, &col, fmt, "error", "无效的 Run 编号");
    }

    let started = Instant::now();

    match col.as_str() {
        "aws" => {
            if fmt == "fastq" {
                return RunSourceCheckResult::status(
                    &run,
                    &col,
                    fmt,
                    "no_format",
                    "AWS 仅提供 SRA 归档，无 FASTQ",
                );
            }
            if !is_run(&run) {
                return RunSourceCheckResult::status(
                    &run,
                    &col,
                    fmt,
                    "notfound",
                    "AWS 不包含该编号体系",
                );
            }
            let url = format!("https://sra-pub-run-odp.s3.amazonaws.com/sra/{run}/{run}");
            let res = probe_source_with_proxy(
                ProbeRequest {
                    query_generation: 1,
                    source_identity: format!("aws:{run}"),
                    url: url.clone(),
                    access: Access::Public,
                    expected_size: None,
                },
                proxy_url,
            )
            .await;
            let ms = started.elapsed().as_millis().max(1) as u64;
            if res.stop_query {
                return RunSourceCheckResult::status(&run, &col, fmt, "stopped", probe_err_reason(&res));
            }
            if !res.available {
                let state = if res.http_status == Some(404) {
                    "notfound"
                } else {
                    "error"
                };
                return RunSourceCheckResult::status(&run, &col, fmt, state, probe_err_reason(&res));
            }
            RunSourceCheckResult {
                run: run.clone(),
                source_col: col,
                format_mode: fmt.into(),
                state: "available".into(),
                latency_ms: Some(ms),
                total_size: res.observed_size,
                files: vec![RunSourceFile {
                    filename: format!("{run}.sra"),
                    url,
                    protocol: "https".into(),
                    format: "sra".into(),
                    size: res.observed_size,
                    md5: None,
                    mate: None,
                    source_name: "AWS / SRA".into(),
                }],
                reason: None,
                stop_query: false,
            }
        }
        "ena" => {
            if fmt == "sra" {
                return RunSourceCheckResult::status(
                    &run,
                    &col,
                    fmt,
                    "no_format",
                    "EBI / ENA 仅提供 FASTQ，无 SRA",
                );
            }
            if !is_run(&run) {
                return RunSourceCheckResult::status(
                    &run,
                    &col,
                    fmt,
                    "notfound",
                    "EBI / ENA 不包含该编号体系",
                );
            }
            let net = match proxy_url.filter(|s| !s.trim().is_empty()) {
                Some(p) => NetworkConfig::proxy(p, Duration::from_secs(15)),
                None => NetworkConfig::direct(Duration::from_secs(15)),
            };
            let resolver = match Resolver::new(net) {
                Ok(r) => r,
                Err(_) => {
                    return RunSourceCheckResult::status(&run, &col, fmt, "error", "无法初始化网络客户端")
                }
            };
            // Project-level ENA batch prefetch: ONE HTTP request loads metadata (URLs, sizes, MD5)
            // for up to 1,000 runs at once instead of firing N separate ENA Portal API requests!
            let mut meta_files_opt = get_cached_ena_meta(&run);
            if meta_files_opt.is_none() {
                if let Some(proj) = project_accession {
                    prefetch_ena_project_batch(&resolver, proj).await;
                    meta_files_opt = get_cached_ena_meta(&run);
                }
            }
            let meta_files = match meta_files_opt {
                Some(files) => files,
                None => {
                    let url = format!(
                        "https://www.ebi.ac.uk/ena/portal/api/filereport?accession={run}&result=read_run&fields=run_accession,library_layout,fastq_ftp,fastq_md5,fastq_bytes&format=json"
                    );
                    let mut body_res = resolver.get(&url).await;
                    if proxy_url.is_none()
                        && matches!(
                            body_res,
                            Err(Error::Http(_))
                                | Err(Error::Status(408 | 429 | 500 | 502 | 503 | 504))
                        )
                    {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        body_res = resolver.get(&url).await;
                    }
                    let body = match body_res {
                        Ok(b) => b,
                        Err(Error::Blocked | Error::Denied { .. }) => {
                            return RunSourceCheckResult::status(
                                &run,
                                &col,
                                fmt,
                                "stopped",
                                "ENA 返回访问限制",
                            )
                        }
                        Err(Error::Status(404)) => {
                            return RunSourceCheckResult::status(
                                &run,
                                &col,
                                fmt,
                                "notfound",
                                "ENA 未收录此 Run",
                            )
                        }
                        Err(_) => {
                            return RunSourceCheckResult::status(
                                &run,
                                &col,
                                fmt,
                                "error",
                                "ENA 元数据查询失败",
                            )
                        }
                    };
                    match ena_report(&run, &body) {
                        Ok(f) => {
                            if let Ok(mut cache) = ena_run_meta_cache().lock() {
                                cache.insert(run.clone(), (f.clone(), Instant::now()));
                            }
                            f
                        }
                        Err(_) => {
                            return RunSourceCheckResult::status(
                                &run,
                                &col,
                                fmt,
                                "error",
                                "ENA 清单格式异常",
                            )
                        }
                    }
                }
            };
            if meta_files.is_empty() {
                return RunSourceCheckResult::status(
                    &run,
                    &col,
                    fmt,
                    "notfound",
                    "ENA 暂无此 Run 的 FASTQ 文件",
                );
            }
            // Probe all mates in parallel so paired-end files finish in one RTT.
            let futures = meta_files.iter().map(|f| {
                let u = f
                    .sources
                    .first()
                    .map(|s| s.url.clone())
                    .unwrap_or_default();
                let exp = f.size;
                let ident = format!("ena:{run}:{}", f.filename);
                async move {
                    probe_source_with_proxy(
                        ProbeRequest {
                            query_generation: 1,
                            source_identity: ident,
                            url: u,
                            access: Access::Public,
                            expected_size: exp,
                        },
                        proxy_url,
                    )
                    .await
                }
            });
            let probes = futures_util::future::join_all(futures).await;
            let ms = started.elapsed().as_millis().max(1) as u64;
            let mut out_files = Vec::with_capacity(meta_files.len());
            let mut total: u64 = 0;
            let mut all_sized = true;
            for (f, p) in meta_files.into_iter().zip(probes.into_iter()) {
                if p.stop_query {
                    return RunSourceCheckResult::status(&run, &col, fmt, "stopped", probe_err_reason(&p));
                }
                if !p.available {
                    let state = if p.http_status == Some(404) {
                        "notfound"
                    } else {
                        "error"
                    };
                    return RunSourceCheckResult::status(&run, &col, fmt, state, probe_err_reason(&p));
                }
                let sz = f.size.or(p.observed_size);
                if let Some(v) = sz {
                    total = total.saturating_add(v);
                } else {
                    all_sized = false;
                }
                let u = f.sources.into_iter().next().map(|s| s.url).unwrap_or_default();
                out_files.push(RunSourceFile {
                    filename: f.filename,
                    url: u,
                    protocol: "http".into(),
                    format: "fastq".into(),
                    size: sz,
                    md5: f.md5,
                    mate: f.mate,
                    source_name: "EBI / ENA".into(),
                });
            }
            RunSourceCheckResult {
                run,
                source_col: col,
                format_mode: fmt.into(),
                state: "available".into(),
                latency_ms: Some(ms),
                total_size: if all_sized { Some(total) } else { None },
                files: out_files,
                reason: None,
                stop_query: false,
            }
        }
        "cncb" => {
            // Respect Pro's active proxy pool when provided (so CNCB uses multi-node
            // proxy IPs without ever falling back to direct in Pro).
            let net = match proxy_url.filter(|s| !s.trim().is_empty()) {
                Some(p) => NetworkConfig::proxy(p, Duration::from_secs(15)),
                None => NetworkConfig::direct(Duration::from_secs(12)),
            };
            let resolver = match Resolver::new(net) {
                Ok(r) => r,
                Err(_) => {
                    return RunSourceCheckResult::status(&run, &col, fmt, "error", "无法初始化网络客户端")
                }
            };
            // Hedged proxy racing inside Resolver/probe already retries up to 12 nodes automatically;
            // keep outer loop at 1 when proxied so we never multiply timeout waits.
            let max_http_attempts = if proxy_url.is_some() { 1 } else { 2 };
            // Native GSA CRR run
            if run.starts_with("CRR") {
                if fmt == "sra" {
                    return RunSourceCheckResult::status(
                        &run,
                        &col,
                        fmt,
                        "no_format",
                        "GSA CRR 仅提供 FASTQ，无 SRA",
                    );
                }
                let mut m_res = resolver.resolve_gsa(&run).await;
                for _ in 1..max_http_attempts {
                    if !matches!(m_res, Err(Error::Http(_))) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    m_res = resolver.resolve_gsa(&run).await;
                }
                let m = match m_res {
                    Ok(m) => m,
                    Err(Error::Blocked | Error::Denied { .. }) => {
                        return RunSourceCheckResult::status(
                            &run,
                            &col,
                            fmt,
                            "stopped",
                            "CNCB 触发安全验证或限流",
                        )
                    }
                    Err(_) => {
                        return RunSourceCheckResult::status(
                            &run,
                            &col,
                            fmt,
                            "notfound",
                            "CNCB 未找到此 CRR 文件",
                        )
                    }
                };
                let futures = m.files.iter().map(|f| {
                    let u = f.sources.first().map(|s| s.url.clone()).unwrap_or_default();
                    let exp = f.size;
                    let ident = format!("cncb:{run}:{}", f.filename);
                    async move {
                        let mut p = probe_source_with_proxy(
                            ProbeRequest {
                                query_generation: 1,
                                source_identity: ident.clone(),
                                url: u.clone(),
                                access: Access::Public,
                                expected_size: exp,
                            },
                            proxy_url,
                        )
                        .await;
                        for _ in 1..max_http_attempts {
                            if p.available || p.stop_query || p.http_status == Some(404) {
                                break;
                            }
                            tokio::time::sleep(Duration::from_millis(200)).await;
                            p = probe_source_with_proxy(
                                ProbeRequest {
                                    query_generation: 1,
                                    source_identity: ident.clone(),
                                    url: u.clone(),
                                    access: Access::Public,
                                    expected_size: exp,
                                },
                                proxy_url,
                            )
                            .await;
                        }
                        p
                    }
                });
                let probes = futures_util::future::join_all(futures).await;
                let ms = started.elapsed().as_millis().max(1) as u64;
                let mut out_files = Vec::new();
                let mut total: u64 = 0;
                for (f, p) in m.files.into_iter().zip(probes.into_iter()) {
                    if p.stop_query {
                        return RunSourceCheckResult::status(&run, &col, fmt, "stopped", probe_err_reason(&p));
                    }
                    if !p.available {
                        return RunSourceCheckResult::status(&run, &col, fmt, "error", probe_err_reason(&p));
                    }
                    let sz = f.size.or(p.observed_size);
                    if let Some(v) = sz {
                        total = total.saturating_add(v);
                    }
                    let u = f.sources.into_iter().next().map(|s| s.url).unwrap_or_default();
                    out_files.push(RunSourceFile {
                        filename: f.filename,
                        url: u,
                        protocol: "https".into(),
                        format: "fastq".into(),
                        size: sz,
                        md5: f.md5,
                        mate: f.mate,
                        source_name: "CNCB / GSA".into(),
                    });
                }
                return RunSourceCheckResult {
                    run,
                    source_col: col,
                    format_mode: fmt.into(),
                    state: "available".into(),
                    latency_ms: Some(ms),
                    total_size: Some(total),
                    files: out_files,
                    reason: None,
                    stop_query: false,
                };
            }

            // INSDC mirror on CNCB (SRR/ERR/DRR)
            let search_url = format!("https://ngdc.cncb.ac.cn/gsa/search?searchTerm={run}");
            let mut search_res = resolver.get(&search_url).await;
            for _ in 1..max_http_attempts {
                if !matches!(search_res, Err(Error::Http(_))) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
                search_res = resolver.get(&search_url).await;
            }
            let search_html = match search_res {
                Ok(h) => h,
                Err(Error::Blocked | Error::Denied { .. } | Error::Status(429 | 503)) => {
                    return RunSourceCheckResult::status(
                        &run,
                        &col,
                        fmt,
                        "stopped",
                        "CNCB 返回访问限制或限流",
                    )
                }
                Err(_) => {
                    return RunSourceCheckResult::status(&run, &col, fmt, "error", "CNCB 查询失败")
                }
            };
            let detail_re = Regex::new(&format!(r"^/gsa/browse/insdc/[^/]+/{run}$")).unwrap();
            let details: Vec<Url> = cncb_extract_links(&search_html, &search_url)
                .into_iter()
                .filter(|u| {
                    u.scheme() == "https"
                        && u.host_str() == Some("ngdc.cncb.ac.cn")
                        && u.query().is_none()
                        && u.fragment().is_none()
                        && detail_re.is_match(u.path())
                })
                .collect();
            if details.len() != 1 {
                return RunSourceCheckResult::status(
                    &run,
                    &col,
                    fmt,
                    "notfound",
                    "CNCB 国内镜像暂未收录此 Run",
                );
            }
            let detail_url = details[0].as_str().to_owned();
            let mut detail_res = resolver.get_with_referer(&detail_url, &search_url).await;
            for _ in 1..max_http_attempts {
                if !matches!(detail_res, Err(Error::Http(_))) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
                detail_res = resolver.get_with_referer(&detail_url, &search_url).await;
            }
            let detail_html = match detail_res {
                Ok(h) => h,
                Err(Error::Denied {
                    reason: crate::DenialReason::BrowserVerification,
                    ..
                }) => {
                    return RunSourceCheckResult::status(
                        &run,
                        &col,
                        fmt,
                        "stopped",
                        "CNCB 官网需浏览器验证",
                    )
                }
                Err(Error::Status(429 | 503)) => {
                    return RunSourceCheckResult::status(
                        &run,
                        &col,
                        fmt,
                        "stopped",
                        "CNCB 暂时限流，请稍后重试",
                    )
                }
                Err(Error::Blocked | Error::Denied { .. }) => {
                    return RunSourceCheckResult::status(
                        &run,
                        &col,
                        fmt,
                        "stopped",
                        "CNCB 详情页暂不可访问",
                    )
                }
                Err(_) => {
                    return RunSourceCheckResult::status(&run, &col, fmt, "error", "CNCB 详情读取失败")
                }
            };
            let all_links = cncb_extract_links(&detail_html, &detail_url);
            let sra_re = Regex::new(&format!(
                r"^/INSDC\d*/SRA/[^/]+/[^/]+/{run}//?{run}(?:\.sra)?$"
            ))
            .unwrap();
            let fq_re = Regex::new(&format!(r"(?i)^{run}(?:_[12])?\.fastq\.gz$")).unwrap();

            let sra_links: Vec<Url> = all_links
                .iter()
                .filter(|u| {
                    u.scheme() == "https"
                        && u.host_str() == Some("download2.cncb.ac.cn")
                        && u.query().is_none()
                        && u.fragment().is_none()
                        && sra_re.is_match(u.path())
                })
                .cloned()
                .collect();
            let fq_links: Vec<Url> = all_links
                .iter()
                .filter(|u| {
                    u.scheme() == "https"
                        && matches!(
                            u.host_str(),
                            Some("download.cncb.ac.cn" | "download2.cncb.ac.cn")
                        )
                        && u.query().is_none()
                        && u.fragment().is_none()
                        && u.path().split('/').any(|seg| seg == run)
                        && u.path().split('/').last().is_some_and(|name| fq_re.is_match(name))
                })
                .cloned()
                .collect();

            let chosen: Vec<(String, String, String)> = match fmt {
                "sra" => {
                    if sra_links.len() == 1 {
                        vec![(format!("{run}.sra"), sra_links[0].as_str().to_owned(), "sra".into())]
                    } else if !fq_links.is_empty() {
                        return RunSourceCheckResult::status(
                            &run,
                            &col,
                            fmt,
                            "no_format",
                            "CNCB 仅提供 FASTQ，无 SRA",
                        );
                    } else {
                        return RunSourceCheckResult::status(
                            &run,
                            &col,
                            fmt,
                            "notfound",
                            "CNCB 无此 Run 下载链接",
                        );
                    }
                }
                "fastq" => {
                    if !fq_links.is_empty() {
                        fq_links
                            .into_iter()
                            .map(|u| {
                                let name = u.path().split('/').last().unwrap_or("read.fastq.gz").to_owned();
                                (name, u.as_str().to_owned(), "fastq".into())
                            })
                            .collect()
                    } else if !sra_links.is_empty() {
                        return RunSourceCheckResult::status(
                            &run,
                            &col,
                            fmt,
                            "no_format",
                            "CNCB 仅提供 SRA 归档，无 FASTQ",
                        );
                    } else {
                        return RunSourceCheckResult::status(
                            &run,
                            &col,
                            fmt,
                            "notfound",
                            "CNCB 无此 Run 的 FASTQ 链接",
                        );
                    }
                }
                _ => {
                    let mut list = Vec::new();
                    if sra_links.len() == 1 {
                        list.push((format!("{run}.sra"), sra_links[0].as_str().to_owned(), "sra".into()));
                    }
                    for u in fq_links {
                        let name = u.path().split('/').last().unwrap_or("read.fastq.gz").to_owned();
                        list.push((name, u.as_str().to_owned(), "fastq".into()));
                    }
                    if list.is_empty() {
                        return RunSourceCheckResult::status(
                            &run,
                            &col,
                            fmt,
                            "notfound",
                            "CNCB 无此 Run 下载链接",
                        );
                    }
                    list
                }
            };

            let futures = chosen.iter().map(|(name, url, _)| {
                let u = url.clone();
                let ident = format!("cncb:{run}:{name}");
                async move {
                    let mut p = probe_source_with_proxy(
                        ProbeRequest {
                            query_generation: 1,
                            source_identity: ident.clone(),
                            url: u.clone(),
                            access: Access::Public,
                            expected_size: None,
                        },
                        proxy_url,
                    )
                    .await;
                    for _ in 1..max_http_attempts {
                        if p.available || p.stop_query || p.http_status == Some(404) {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        p = probe_source_with_proxy(
                            ProbeRequest {
                                query_generation: 1,
                                source_identity: ident.clone(),
                                url: u.clone(),
                                access: Access::Public,
                                expected_size: None,
                            },
                            proxy_url,
                        )
                        .await;
                    }
                    p
                }
            });
            let probes = futures_util::future::join_all(futures).await;
            let ms = started.elapsed().as_millis().max(1) as u64;
            let mut out_files = Vec::new();
            let mut total: u64 = 0;
            let mut all_sized = true;
            for ((name, url, f_fmt), p) in chosen.into_iter().zip(probes.into_iter()) {
                if p.stop_query {
                    return RunSourceCheckResult::status(&run, &col, fmt, "stopped", probe_err_reason(&p));
                }
                if !p.available {
                    let state = if p.http_status == Some(404) {
                        "notfound"
                    } else {
                        "error"
                    };
                    return RunSourceCheckResult::status(&run, &col, fmt, state, probe_err_reason(&p));
                }
                if let Some(sz) = p.observed_size {
                    total = total.saturating_add(sz);
                } else {
                    all_sized = false;
                }
                let mate = if name.ends_with("_1.fastq.gz") {
                    Some(1)
                } else if name.ends_with("_2.fastq.gz") {
                    Some(2)
                } else {
                    None
                };
                out_files.push(RunSourceFile {
                    filename: name,
                    url,
                    protocol: "https".into(),
                    format: f_fmt,
                    size: p.observed_size,
                    md5: None,
                    mate,
                    source_name: "CNCB / GSA".into(),
                });
            }
            RunSourceCheckResult {
                run,
                source_col: col,
                format_mode: fmt.into(),
                state: "available".into(),
                latency_ms: Some(ms),
                total_size: if all_sized { Some(total) } else { None },
                files: out_files,
                reason: None,
                stop_query: false,
            }
        }
        _ => RunSourceCheckResult::status(&run, &col, fmt, "error", "未知来源列"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_ena_tsv_extracts_unique_valid_runs() {
        let body = "run_accession\nSRR14424781\nSRR14424782\nSRR14424781\ninvalid\n";
        let runs = parse_ena_run_tsv(body).unwrap();
        assert_eq!(runs, vec!["SRR14424781", "SRR14424782"]);
    }

    #[test]
    fn parse_ncbi_esummary_xml_extracts_runs() {
        let xml = r#"<Runs><Run acc="SRR14424777" total_spots="1"/><Run acc='ERR164407' /></Runs>"#;
        assert_eq!(parse_ncbi_esummary_runs(xml), vec!["SRR14424777", "ERR164407"]);
    }

    #[tokio::test]
    async fn strict_format_separation_rejects_mismatched_columns_without_network() {
        let aws_fq = check_run_source("SRR390728", "aws", "fastq", None).await;
        assert_eq!(aws_fq.state, "no_format");
        assert!(aws_fq.files.is_empty());

        let ena_sra = check_run_source("SRR390728", "ena", "sra", None).await;
        assert_eq!(ena_sra.state, "no_format");
        assert!(ena_sra.files.is_empty());

        let crr_sra = check_run_source("CRR077958", "cncb", "sra", None).await;
        assert_eq!(crr_sra.state, "no_format");
        assert!(crr_sra.files.is_empty());
    }

    #[test]
    fn parse_hra_md5sum_extracts_ordered_entries_for_target_accession() {
        let body = "\
2a7750a8a521d75f64d940d3cf32e7f1\t/HRA006275/HRR1476867/HRR1476867_f1.fq.gz
6e2e818777ea8781679255be75fca57b  /HRA006275/HRR1476867/HRR1476867_r2.fq.gz
deadbeefdeadbeefdeadbeefdeadbeef\t/HRA999999/HRR000001/foreign.fq.gz
2a7750a8a521d75f64d940d3cf32e7f1\t/HRA006275/HRR1476867/HRR1476867_f1.fq.gz
";
        let entries = parse_hra_md5sum("HRA006275", body);
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0],
            (
                "HRR1476867".into(),
                "HRR1476867_f1.fq.gz".into(),
                "2a7750a8a521d75f64d940d3cf32e7f1".into()
            )
        );
        assert_eq!(
            entries[1],
            (
                "HRR1476867".into(),
                "HRR1476867_r2.fq.gz".into(),
                "6e2e818777ea8781679255be75fca57b".into()
            )
        );
    }
}
