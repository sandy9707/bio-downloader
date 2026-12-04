//! China CNCB GSA module (CRA projects, CRR child runs, PRJCA BioProjects).
//!
//! Strictly isolated from INSDC and HRA modules:
//! - Stage 1 (`resolve_index`): fast HTML `/gsa/browse/{cra}` + root `md5sum.txt` (~1s total,
//!   zero synchronous `.xlsx` workbook parsing unless both fail!), returning ONLY `CRR` child IDs
//!   (`files: []`) so the UI builds a crisp CRR skeleton table immediately.
//! - Stage 2 (`check_run`): resolves real filenames + official MD5 + exact probed byte sizes
//!   on demand for one `CRR` row.

use crate::{
    collections::manifest,
    probe_source_with_proxy,
    project_probe::probe_err_reason,
    sources::{is_cra, is_prjca, QueryMode},
    Access, Error, Manifest, NetworkConfig, ProbeRequest, Resolver, Result, RunSourceCheckResult,
    RunSourceFile,
};
use futures_util::stream::{self, StreamExt};
use regex::Regex;
use reqwest::Url;
use scraper::{Html, Selector};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

const ORIGIN: &str = "https://ngdc.cncb.ac.cn";
const CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const CRA_PAGE_SIZE: usize = 500;

#[derive(Clone, Debug)]
struct CachedCraFile {
    filename: String,
    url: String,
    md5: Option<String>,
    size: Option<u64>,
    mate: Option<u8>,
}

#[derive(Clone, Debug)]
struct CachedCraProject {
    cached_at: Instant,
    archive_seg: Option<String>,
    md5_loaded: bool,
    runs: Vec<String>,
    run_files: HashMap<String, Vec<CachedCraFile>>,
}

static CRA_PROJECT_CACHE: OnceLock<Mutex<HashMap<String, CachedCraProject>>> = OnceLock::new();
static CRR_TO_CRA_CACHE: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();
static CRA_MD5_LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

fn md5_lock(cra: &str) -> Arc<tokio::sync::Mutex<()>> {
    let map = CRA_MD5_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap();
    guard
        .entry(cra.to_owned())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn project_cache() -> &'static Mutex<HashMap<String, CachedCraProject>> {
    CRA_PROJECT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parent_cache() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    CRR_TO_CRA_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn detect_mate(name: &str) -> Option<u8> {
    Regex::new(r"(?:_|[.-])(?:f|r)?([12])\.(?:fastq|fq)\.gz$")
        .unwrap()
        .captures(name)
        .and_then(|c| c[1].parse().ok())
}

fn extract_links(html: &str, base_url: &str) -> Vec<Url> {
    let doc = Html::parse_document(html);
    let root = Url::parse(base_url).unwrap_or_else(|_| Url::parse(&format!("{ORIGIN}/gsa/")).unwrap());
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

/// Extract archive root segment (e.g. `gsa3`) and visible `CRR\d+` run IDs from `/gsa/browse/{cra}`.
pub fn parse_cra_browse(cra: &str, html: &str) -> (Option<String>, Vec<String>) {
    let page_url = format!("{ORIGIN}/gsa/browse/{cra}");
    let urls = extract_links(html, &page_url);
    let archive_rx = Regex::new(&format!(r"^/(gsa\d*)/{cra}/?$")).unwrap();
    let run_rx = Regex::new(&format!(r"^/gsa/browse/{cra}/(CRR\d+)/?$")).unwrap();

    let mut archive_seg = None;
    let mut runs = Vec::new();
    let mut seen_runs = HashSet::new();

    for u in &urls {
        if archive_seg.is_none()
            && matches!(
                u.host_str(),
                Some("download.cncb.ac.cn" | "download.big.ac.cn" | "download2.cncb.ac.cn")
            )
        {
            if let Some(c) = archive_rx.captures(u.path()) {
                archive_seg = Some(c[1].to_owned());
            }
        }
        if u.host_str() == Some("ngdc.cncb.ac.cn") {
            if let Some(c) = run_rx.captures(u.path()) {
                let r = c[1].to_uppercase();
                if seen_runs.insert(r.clone()) {
                    runs.push(r);
                }
            }
        }
    }

    // Fallback scan for CRR IDs in text if browse table uses JS/relative links.
    if runs.is_empty() {
        let fallback_rx = Regex::new(r"\b(CRR\d{5,})\b").unwrap();
        for c in fallback_rx.captures_iter(html) {
            let r = c[1].to_uppercase();
            if seen_runs.insert(r.clone()) {
                runs.push(r);
            }
        }
    }
    (archive_seg, runs)
}

/// Parse `https://download.cncb.ac.cn/{archive_seg}/{cra}/md5sum.txt`.
pub fn parse_cra_md5sum(cra: &str, body: &str) -> Vec<(String, String, String)> {
    let rx = Regex::new(r"(?i)^([a-f\d]{32})\s+\*?/?(CRA\d+)/(CRR\d+)/([\w.-]+)\s*$").unwrap();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in body.lines().filter(|l| !l.trim().is_empty()) {
        if let Some(c) = rx.captures(line.trim()) {
            if c[2].eq_ignore_ascii_case(cra) {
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

/// Parse parent `CRA\d+` from `/gsa/search?searchTerm={crr}`.
pub fn parse_crr_parent_from_search(crr: &str, html: &str) -> Option<String> {
    let search_url = format!("{ORIGIN}/gsa/search?searchTerm={crr}");
    let urls = extract_links(html, &search_url);
    let exact_rx = Regex::new(&format!(r"^/gsa/browse/(CRA\d+)/{crr}/?$")).unwrap();
    for u in &urls {
        if u.host_str() == Some("ngdc.cncb.ac.cn") {
            if let Some(c) = exact_rx.captures(u.path()) {
                return Some(c[1].to_uppercase());
            }
        }
    }
    let cra_rx = Regex::new(r"^/gsa/browse/(CRA\d+)/?$").unwrap();
    let mut candidates = BTreeSet::new();
    for u in &urls {
        if u.host_str() == Some("ngdc.cncb.ac.cn") {
            if let Some(c) = cra_rx.captures(u.path()) {
                candidates.insert(c[1].to_uppercase());
            }
        }
    }
    if candidates.len() == 1 {
        return candidates.into_iter().next();
    }
    None
}

fn parse_crr_detail_files(cra: &str, crr: &str, html: &str) -> Vec<CachedCraFile> {
    let detail_url = format!("{ORIGIN}/gsa/browse/{cra}/{crr}");
    let urls = extract_links(html, &detail_url);
    let rx = Regex::new(&format!(r"^/(gsa\d*)/{cra}/{crr}/([\w.-]+)$")).unwrap();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for u in urls {
        if matches!(u.scheme(), "https" | "http")
            && matches!(
                u.host_str(),
                Some("download.cncb.ac.cn" | "download.big.ac.cn" | "download2.cncb.ac.cn")
            )
            && u.query().is_none()
            && u.fragment().is_none()
        {
            if let Some(c) = rx.captures(u.path()) {
                let archive_seg = &c[1];
                let fname = c[2].to_owned();
                if seen.insert(fname.clone()) {
                    out.push(CachedCraFile {
                        mate: detect_mate(&fname),
                        filename: fname.clone(),
                        url: format!("https://download.cncb.ac.cn/{archive_seg}/{cra}/{crr}/{fname}"),
                        md5: None,
                        size: None,
                    });
                }
            }
        }
    }
    out
}

fn store_cra_cache(
    cra: &str,
    archive_seg: Option<String>,
    md5_loaded: bool,
    runs: Vec<String>,
    run_files: HashMap<String, Vec<CachedCraFile>>,
) {
    let now = Instant::now();
    if let Ok(mut pc) = parent_cache().lock() {
        for r in &runs {
            pc.insert(r.clone(), (cra.to_owned(), now));
        }
    }
    if let Ok(mut c) = project_cache().lock() {
        c.insert(
            cra.to_owned(),
            CachedCraProject {
                cached_at: now,
                archive_seg,
                md5_loaded,
                runs,
                run_files,
            },
        );
    }
}

fn parse_cra_total_items(html: &str) -> Option<usize> {
    Regex::new(r"(?i)Total\s+Items:\s*(?:&nbsp;|\s)*(\d+)")
        .unwrap()
        .captures(html)
        .and_then(|c| c[1].parse::<usize>().ok())
}

async fn fetch_cra_browse_page(resolver: &Resolver, cra: &str, page_no: usize) -> Result<String> {
    let url = format!("{ORIGIN}/gsa/browse/{cra}");
    let referer = format!("{ORIGIN}/gsa/browse/");
    let body = format!("pageNo={page_no}&pageSize={CRA_PAGE_SIZE}");
    let req = resolver
        .client
        .post(&url)
        .header("Referer", &referer)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .body(body);
    match resolver.bytes(req).await {
        Ok(b) => String::from_utf8(b).map_err(|_| Error::Schema("CRA UTF-8".into())),
        Err(_) if page_no == 1 => resolver.get_with_referer(&url, &referer).await,
        Err(e) => Err(e),
    }
}

async fn ensure_cra_md5_loaded(resolver: &Resolver, cra: &str) {
    let lock = md5_lock(cra);
    let _guard = lock.lock().await;
    let seg = {
        let Ok(c) = project_cache().lock() else { return };
        let Some(p) = c.get(cra) else { return };
        if p.md5_loaded {
            return;
        }
        p.archive_seg.clone()
    };
    let mut loaded_files: HashMap<String, Vec<CachedCraFile>> = HashMap::new();
    if let Some(ref seg) = seg {
        let md5_url = format!("https://download.cncb.ac.cn/{seg}/{cra}/md5sum.txt");
        if let Ok(md5_body) = resolver.get(&md5_url).await {
            for (run, fname, md5) in parse_cra_md5sum(cra, &md5_body) {
                loaded_files.entry(run.clone()).or_default().push(CachedCraFile {
                    mate: detect_mate(&fname),
                    filename: fname.clone(),
                    url: format!("https://download.cncb.ac.cn/{seg}/{cra}/{run}/{fname}"),
                    md5: Some(md5),
                    size: None,
                });
            }
        }
    }
    if let Ok(mut c) = project_cache().lock() {
        if let Some(p) = c.get_mut(cra) {
            p.md5_loaded = true;
            for (r, files) in loaded_files {
                p.run_files.entry(r).or_insert(files);
            }
        }
    }
}

async fn resolve_cra_project_skeleton(resolver: &Resolver, cra: &str) -> Result<Manifest> {
    let official_url = format!("{ORIGIN}/gsa/browse/{cra}");
    let mut m = manifest(cra, official_url.clone());

    // Return cached skeleton immediately if fresh.
    if let Ok(c) = project_cache().lock() {
        if let Some(proj) = c.get(cra) {
            if proj.cached_at.elapsed() < CACHE_TTL && !proj.runs.is_empty() {
                m.runs = proj.runs.clone();
                m.access = Access::Public;
                return Ok(m);
            }
        }
    }

    // Stage 1: single fast POST /gsa/browse/{cra} (pageSize=500, ~450-600ms) returns ALL CRR IDs
    // directly WITHOUT blocking on download.cncb.ac.cn/.../md5sum.txt!
    let html = fetch_cra_browse_page(resolver, cra, 1).await?;
    let (archive_seg, page_runs) = parse_cra_browse(cra, &html);
    let total_items = parse_cra_total_items(&html).unwrap_or(page_runs.len());

    let mut runs = Vec::new();
    let mut seen_runs = HashSet::new();
    let mut run_files: HashMap<String, Vec<CachedCraFile>> = HashMap::new();
    for r in page_runs {
        if seen_runs.insert(r.clone()) {
            runs.push(r);
        }
    }

    // If the project has >500 experiments, fetch remaining pages concurrently (up to 4 in flight).
    if total_items > CRA_PAGE_SIZE {
        let total_pages = total_items.div_ceil(CRA_PAGE_SIZE).min(20);
        let extra_pages: Vec<Result<String>> = stream::iter(2..=total_pages)
            .map(|p| fetch_cra_browse_page(resolver, cra, p))
            .buffer_unordered(4)
            .collect()
            .await;
        for page_html in extra_pages.into_iter().flatten() {
            let (_, more_runs) = parse_cra_browse(cra, &page_html);
            for r in more_runs {
                if seen_runs.insert(r.clone()) {
                    runs.push(r);
                }
            }
        }
    }

    // Only if browse HTML yielded zero runs do we fall back to md5sum.txt or legacy GSA workbook.
    let mut md5_loaded = false;
    if runs.is_empty() {
        if let Some(ref seg) = archive_seg {
            let md5_url = format!("https://download.cncb.ac.cn/{seg}/{cra}/md5sum.txt");
            if let Ok(md5_body) = resolver.get(&md5_url).await {
                md5_loaded = true;
                for (run, fname, md5) in parse_cra_md5sum(cra, &md5_body) {
                    if seen_runs.insert(run.clone()) {
                        runs.push(run.clone());
                    }
                    run_files.entry(run.clone()).or_default().push(CachedCraFile {
                        mate: detect_mate(&fname),
                        filename: fname.clone(),
                        url: format!("https://download.cncb.ac.cn/{seg}/{cra}/{run}/{fname}"),
                        md5: Some(md5),
                        size: None,
                    });
                }
            }
        }
    }
    if runs.is_empty() {
        let full = resolver.resolve_gsa(cra).await?;
        for f in &full.files {
            if seen_runs.insert(f.run.clone()) {
                runs.push(f.run.clone());
            }
            if let Some(src) = f.sources.first() {
                run_files.entry(f.run.clone()).or_default().push(CachedCraFile {
                    mate: f.mate,
                    filename: f.filename.clone(),
                    url: src.url.clone(),
                    md5: f.md5.clone(),
                    size: f.size,
                });
            }
        }
    }

    if runs.is_empty() {
        m.access = Access::Unavailable;
        return Ok(m);
    }

    store_cra_cache(cra, archive_seg, md5_loaded, runs.clone(), run_files);
    m.runs = runs;
    m.files.clear(); // Strictly skeleton-first: Stage 1 returns ONLY CRR child IDs!
    m.access = Access::Public;
    Ok(m)
}

async fn lookup_crr_parent(resolver: &Resolver, crr: &str) -> Result<String> {
    if let Ok(pc) = parent_cache().lock() {
        if let Some((cra, ts)) = pc.get(crr) {
            if ts.elapsed() < CACHE_TTL {
                return Ok(cra.clone());
            }
        }
    }
    let search_url = format!("{ORIGIN}/gsa/search?searchTerm={crr}");
    let html = resolver.get(&search_url).await?;
    let cra = parse_crr_parent_from_search(crr, &html)
        .ok_or_else(|| Error::Schema(format!("无法定位 {crr} 的所属 CRA 项目")))?;
    if let Ok(mut pc) = parent_cache().lock() {
        pc.insert(crr.to_owned(), (cra.clone(), Instant::now()));
    }
    Ok(cra)
}

/// Stage 1 entry point for CRA, CRR, and PRJCA accessions.
pub async fn resolve_index(resolver: &Resolver, id: &str, mode: QueryMode) -> Result<Manifest> {
    if is_cra(id) {
        return resolve_cra_project_skeleton(resolver, id).await;
    }

    if is_prjca(id) {
        let entry = format!("{ORIGIN}/bioproject/browse/{id}");
        let body = resolver
            .get_with_referer(&entry, &format!("{ORIGIN}/bioproject/browse/"))
            .await?;
        let urls = extract_links(&body, &entry);
        let cra_rx = Regex::new(r"^/gsa/browse/(CRA\d+)/?$").unwrap();
        let cras: BTreeSet<String> = urls
            .into_iter()
            .filter(|u| u.host_str() == Some("ngdc.cncb.ac.cn"))
            .filter_map(|u| cra_rx.captures(u.path()).map(|c| c[1].to_uppercase()))
            .collect();
        if cras.is_empty() {
            return Err(Error::Schema(format!("{id} 下未发现公开 GSA CRA 项目")));
        }
        let mut m = manifest(id, entry);
        let mut seen = HashSet::new();
        for cra in cras.into_iter().take(8) {
            if let Ok(sub) = resolve_cra_project_skeleton(resolver, &cra).await {
                for r in sub.runs {
                    if seen.insert(r.clone()) {
                        m.runs.push(r);
                    }
                }
            }
        }
        m.access = if m.runs.is_empty() {
            Access::Unavailable
        } else {
            Access::Public
        };
        return Ok(m);
    }

    // Single CRR child run
    if mode == QueryMode::Project {
        let parent_cra = lookup_crr_parent(resolver, id).await?;
        return resolve_cra_project_skeleton(resolver, &parent_cra).await;
    }

    // Files mode on single CRR: instant 0ms 1-row skeleton!
    let mut m = manifest(id, format!("{ORIGIN}/gsa/search?searchTerm={id}"));
    m.runs.push(id.to_owned());
    Ok(m)
}

/// Stage 2 on-demand check for a single `CRR` row.
pub async fn check_run(
    run: &str,
    source_col: &str,
    format_mode: &str,
    project_accession: Option<&str>,
    proxy_url: Option<&str>,
) -> RunSourceCheckResult {
    let col = source_col.trim().to_ascii_lowercase();
    let fmt = match format_mode.trim().to_ascii_lowercase().as_str() {
        "sra" => "sra",
        "fastq" => "fastq",
        _ => "all",
    };
    let status = |state: &str, reason: &str| RunSourceCheckResult {
        run: run.to_owned(),
        source_col: col.clone(),
        format_mode: fmt.to_owned(),
        state: state.to_owned(),
        latency_ms: None,
        total_size: None,
        files: Vec::new(),
        reason: Some(reason.to_owned()),
        stop_query: state == "stopped",
    };

    if col != "cncb" {
        return status("notfound", "仅 CNCB / GSA 收录此 CRR");
    }
    if fmt == "sra" {
        return status("no_format", "GSA CRR 仅提供 FASTQ，无 SRA");
    }

    let started = Instant::now();
    let net = match proxy_url.filter(|s| !s.trim().is_empty()) {
        Some(p) => NetworkConfig::proxy(p, Duration::from_secs(15)),
        None => NetworkConfig::direct(Duration::from_secs(12)),
    };
    let resolver = match Resolver::new(net) {
        Ok(r) => r,
        Err(_) => return status("error", "无法初始化网络客户端"),
    };

    // 1. Resolve parent CRA + cached files.
    let mut parent_cra = project_accession
        .map(str::trim)
        .map(str::to_uppercase)
        .filter(|p| is_cra(p))
        .or_else(|| {
            parent_cache().lock().ok().and_then(|pc| {
                pc.get(run)
                    .filter(|(_, ts)| ts.elapsed() < CACHE_TTL)
                    .map(|(cra, _)| cra.clone())
            })
        });

    let mut cached_files = parent_cra.as_deref().and_then(|cra| {
        project_cache().lock().ok().and_then(|c| {
            c.get(cra)
                .filter(|p| p.cached_at.elapsed() < CACHE_TTL)
                .and_then(|p| p.run_files.get(run).cloned())
        })
    });

    if cached_files.as_ref().is_none_or(|v| v.is_empty()) {
        if parent_cra.is_none() {
            match lookup_crr_parent(&resolver, run).await {
                Ok(cra) => parent_cra = Some(cra),
                Err(Error::Blocked | Error::Denied { .. }) => {
                    return status("stopped", "CNCB GSA 触发安全验证或限流");
                }
                Err(_) => return status("notfound", "CNCB 未找到此 CRR 所属项目"),
            }
        }
        if let Some(cra) = parent_cra.as_deref() {
            // Ensure project skeleton + archive_seg exist in cache, then lazily load md5sum.txt ONCE.
            let _ = resolve_cra_project_skeleton(&resolver, cra).await;
            ensure_cra_md5_loaded(&resolver, cra).await;
            cached_files = project_cache()
                .lock()
                .ok()
                .and_then(|c| c.get(cra).and_then(|p| p.run_files.get(run).cloned()));

            // If still missing, fetch single CRR detail page directly.
            if cached_files.as_ref().is_none_or(|v| v.is_empty()) {
                let detail_url = format!("{ORIGIN}/gsa/browse/{cra}/{run}");
                if let Ok(html) = resolver
                    .get_with_referer(&detail_url, &format!("{ORIGIN}/gsa/browse/{cra}"))
                    .await
                {
                    let parsed = parse_crr_detail_files(cra, run, &html);
                    if !parsed.is_empty() {
                        cached_files = Some(parsed);
                    }
                }
            }

            // Final fallback: legacy workbook parser for this CRR.
            if cached_files.as_ref().is_none_or(|v| v.is_empty()) {
                if let Ok(m) = resolver.resolve_gsa(run).await {
                    let list: Vec<CachedCraFile> = m
                        .files
                        .into_iter()
                        .filter_map(|f| {
                            let u = f.sources.into_iter().next()?.url;
                            Some(CachedCraFile {
                                filename: f.filename,
                                url: u,
                                md5: f.md5,
                                size: f.size,
                                mate: f.mate,
                            })
                        })
                        .collect();
                    if !list.is_empty() {
                        cached_files = Some(list);
                    }
                }
            }
        }
    }

    let files = match cached_files {
        Some(f) if !f.is_empty() => f,
        _ => return status("notfound", "CNCB 暂无此 CRR 的可下载文件"),
    };

    // 2. Probe paired-end mates concurrently via round-robin proxy pool (or politely in direct mode).
    let probes = if proxy_url.is_some() {
        let futs = files.iter().map(|f| {
            let ident = format!("cra:{run}:{}", f.filename);
            let url = f.url.clone();
            let exp = f.size;
            async move {
                probe_source_with_proxy(
                    ProbeRequest {
                        query_generation: 1,
                        source_identity: ident,
                        url,
                        access: Access::Public,
                        expected_size: exp,
                    },
                    proxy_url,
                )
                .await
            }
        });
        futures_util::future::join_all(futs).await
    } else {
        let mut results = Vec::with_capacity(files.len());
        for (idx, f) in files.iter().enumerate() {
            if idx > 0 {
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            let p = probe_source_with_proxy(
                ProbeRequest {
                    query_generation: 1,
                    source_identity: format!("cra:{run}:{}", f.filename),
                    url: f.url.clone(),
                    access: Access::Public,
                    expected_size: f.size,
                },
                proxy_url,
            )
            .await;
            let stop = p.stop_query;
            results.push(p);
            if stop {
                break;
            }
        }
        results
    };

    let mut out_files = Vec::with_capacity(files.len());
    let mut total: u64 = 0;
    let mut all_sized = true;

    for (f, p) in files.iter().zip(probes.into_iter()) {
        if p.stop_query {
            return status("stopped", &probe_err_reason(&p));
        }
        let terminal_refusal = matches!(p.http_status, Some(401 | 403));
        if !p.available {
            if f.md5.is_some() && !terminal_refusal {
                all_sized = false;
            } else {
                let st = if p.http_status == Some(404) {
                    "notfound"
                } else {
                    "error"
                };
                return status(st, &probe_err_reason(&p));
            }
        }
        let sz = f.size.or(p.observed_size);
        if let Some(v) = sz {
            total = total.saturating_add(v);
        } else {
            all_sized = false;
        }
        out_files.push(RunSourceFile {
            filename: f.filename.clone(),
            url: f.url.clone(),
            protocol: "https".into(),
            format: "fastq".into(),
            size: sz,
            md5: f.md5.clone(),
            mate: f.mate,
            source_name: "CNCB / GSA".into(),
        });
    }

    let ms = started.elapsed().as_millis().max(1) as u64;
    RunSourceCheckResult {
        run: run.to_owned(),
        source_col: col,
        format_mode: fmt.to_owned(),
        state: "available".into(),
        latency_ms: Some(ms),
        total_size: if all_sized { Some(total) } else { None },
        files: out_files,
        reason: None,
        stop_query: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_cra_browse_extracts_archive_and_runs() {
        let html = r#"
        <html><body>
          <a href="https://download.cncb.ac.cn/gsa3/CRA002390">HTTPS</a>
          <a href="/gsa/browse/CRA002390/CRR119890">CRR119890</a>
          <a href="/gsa/browse/CRA002390/CRR119891">CRR119891</a>
        </body></html>
        "#;
        let (seg, runs) = parse_cra_browse("CRA002390", html);
        assert_eq!(seg.as_deref(), Some("gsa3"));
        assert_eq!(runs, vec!["CRR119890", "CRR119891"]);
    }

    #[test]
    fn parse_cra_md5sum_extracts_runs_files_and_hashes() {
        let body = "859ca3737feec97333def257778531c8\t/CRA002390/CRR119890/CRR119890_f1.fq.gz\n\
                    6d44eba0689e71c4d1c7ad28a6fb4444\t/CRA002390/CRR119890/CRR119890_r2.fq.gz\n";
        let rows = parse_cra_md5sum("CRA002390", body);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].0, "CRR119890");
        assert_eq!(rows[0].1, "CRR119890_f1.fq.gz");
        assert_eq!(rows[0].2, "859ca3737feec97333def257778531c8");
    }

    #[test]
    fn parse_crr_parent_extracts_cra() {
        let html = r#"<a href="/gsa/browse/CRA002390/CRR119890">CRR119890</a>"#;
        assert_eq!(
            parse_crr_parent_from_search("CRR119890", html).as_deref(),
            Some("CRA002390")
        );
    }
}
