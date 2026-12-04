//! China CNCB GSA-Human module (HRA projects & HRR child runs).
//!
//! Strictly isolated from INSDC and CRA modules:
//! - Stage 1 (`resolve_index`): returns ONLY `HRR` child IDs (`files: []`) so the UI builds
//!   a crisp HRR skeleton table first without dumping all filenames or probing sizes upfront.
//! - Stage 2 (`check_run`): resolves real filenames, official MD5, and probes exact byte sizes
//!   on demand for one `HRR` row.

use crate::{
    http::catalogue_access,
    parse::{challenge, hra_access, is_hra, ARCHIVE, HOME},
    probe_source_with_proxy,
    project_probe::{parse_hra_md5sum, probe_err_reason},
    sources::QueryMode,
    Access, Error, Manifest, NetworkConfig, ProbeRequest, Resolver, Result, RunSourceCheckResult,
    RunSourceFile,
};
use futures_util::stream::{self, StreamExt};
use regex::Regex;
use reqwest::Url;
use scraper::{Html, Selector};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

const CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const HRA_PAGE_SIZE: usize = 500;

#[derive(Clone, Debug)]
struct CachedHraFile {
    filename: String,
    url: String,
    md5: Option<String>,
    mate: Option<u8>,
}

#[derive(Clone, Debug)]
struct CachedHraProject {
    cached_at: Instant,
    runs: Vec<String>,
    run_files: HashMap<String, Vec<CachedHraFile>>,
    md5_checked: bool,
}

static HRA_PROJECT_CACHE: OnceLock<Mutex<HashMap<String, CachedHraProject>>> = OnceLock::new();
static HRR_TO_HRA_CACHE: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();
static HRA_MD5_LOCKS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

fn md5_lock(hra: &str) -> Arc<tokio::sync::Mutex<()>> {
    let map = HRA_MD5_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap();
    guard
        .entry(hra.to_owned())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn project_cache() -> &'static Mutex<HashMap<String, CachedHraProject>> {
    HRA_PROJECT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parent_cache() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    HRR_TO_HRA_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn detect_mate(name: &str) -> Option<u8> {
    Regex::new(r"(?:_|[.-])(?:f|r)?([12])\.(?:fastq|fq)\.gz$")
        .unwrap()
        .captures(name)
        .and_then(|c| c[1].parse().ok())
}

fn parse_hra_runinstudy_page(
    hra: &str,
    body: &str,
    page: usize,
) -> Result<(usize, Vec<(String, String)>)> {
    let v: Value =
        serde_json::from_str(body).map_err(|e| Error::Schema(format!("HRA JSON: {e}")))?;
    let total = v["totalCount"]
        .as_u64()
        .ok_or_else(|| Error::Schema("HRA missing totalCount".into()))? as usize;
    if v["accession"] != hra || v["pageNo"].as_u64() != Some(page as u64) || total > 50_000 {
        return Err(Error::Schema("HRA page identity/limit".into()));
    }
    let rows = v["runViews"]
        .as_array()
        .ok_or_else(|| Error::Schema("HRA missing runViews".into()))?;
    let hrr_re = Regex::new(r"^HRR\d+$").unwrap();
    let mut out = Vec::with_capacity(rows.len());
    let mut seen = HashSet::new();
    for r in rows {
        let run = r["runAcc"].as_str().unwrap_or("").trim().to_uppercase();
        let name = r["runFileName"].as_str().unwrap_or("").trim().to_owned();
        if !hrr_re.is_match(&run) || name.is_empty() || name.contains("..") || name.contains('/') {
            continue;
        }
        if seen.insert((run.clone(), name.clone())) {
            out.push((run, name));
        }
    }
    Ok((total, out))
}

/// Extract the exact parent `HRA\d+` and any direct `download*.cncb.ac.cn` file links from
/// `https://ngdc.cncb.ac.cn/gsa-human/browse/runDetail/{run}`.
/// Strictly checks download URLs & breadcrumb `<ol class="breadcrumb">` so unrelated sidebar
/// HRA links (such as `HRA000087`) are never misidentified as the parent project.
pub fn parse_hrr_detail(run: &str, html: &str) -> Result<(String, Vec<(String, String)>)> {
    if challenge(html) {
        return Err(Error::Blocked);
    }
    let doc = Html::parse_document(html);
    let sel_a = Selector::parse("a[href]").unwrap();
    let base = Url::parse(&format!("{HOME}browse/runDetail/{run}")).unwrap();

    // 1. Prefer exact download links: https://download2?.cncb.ac.cn/gsa-human/(HRA\d+)/{run}/(filename)
    let dl_re = Regex::new(&format!(
        r"^/gsa-human/(HRA\d+)/{run}/([\w.-]+)$"
    ))
    .unwrap();
    let mut parent_from_dl: Option<String> = None;
    let mut files = Vec::new();
    let mut seen_names = HashSet::new();

    for a in doc.select(&sel_a) {
        let Some(href) = a.value().attr("href") else {
            continue;
        };
        let Ok(u) = base.join(href) else { continue };
        if matches!(u.scheme(), "https" | "http")
            && matches!(
                u.host_str(),
                Some("download.cncb.ac.cn" | "download2.cncb.ac.cn" | "download.big.ac.cn")
            )
            && u.query().is_none()
            && u.fragment().is_none()
        {
            if let Some(cap) = dl_re.captures(u.path()) {
                let hra = cap[1].to_uppercase();
                let fname = cap[2].to_owned();
                if parent_from_dl.is_none() {
                    parent_from_dl = Some(hra.clone());
                }
                if seen_names.insert(fname.clone()) {
                    let https_url = format!("{ARCHIVE}{hra}/{run}/{fname}");
                    files.push((fname, https_url));
                }
            }
        }
    }

    // 2. Fallback / confirm parent via breadcrumb: ol.breadcrumb a[href*="/gsa-human/browse/HRA..."]
    let mut parent_from_crumb: Option<String> = None;
    let sel_crumb = Selector::parse("ol.breadcrumb a[href]").unwrap();
    let browse_re = Regex::new(r"^/gsa-human/browse/(HRA\d+)/?$").unwrap();
    for a in doc.select(&sel_crumb) {
        let Some(href) = a.value().attr("href") else {
            continue;
        };
        let Ok(u) = base.join(href) else { continue };
        if let Some(cap) = browse_re.captures(u.path()) {
            parent_from_crumb = Some(cap[1].to_uppercase());
            break;
        }
    }

    let parent = parent_from_dl
        .or(parent_from_crumb)
        .ok_or_else(|| Error::Schema(format!("无法从 CNCB 页面定位 {run} 的所属 HRA 项目")))?;
    Ok((parent, files))
}

async fn check_hra_access(resolver: &Resolver, id: &str, official_url: &str) -> Result<Access> {
    match resolver
        .get_with_referer(official_url, &format!("{HOME}browse/"))
        .await
    {
        Ok(body) => hra_access(id, &body),
        Err(Error::Http(e)) if e.is_timeout() || e.is_connect() => {
            let bytes = resolver
                .bytes(
                    resolver
                        .client
                        .post(format!("{HOME}file/downLoadFilterFiles"))
                        .header("Content-Type", "application/x-www-form-urlencoded")
                        .body(format!(
                            "accession={id}&status=3&tab=1&publishTime=&open=&platform=&sample=&dataType="
                        )),
                )
                .await?;
            catalogue_access(id, &bytes)
        }
        Err(e) => Err(e),
    }
}

async fn fetch_hra_runinstudy_all(resolver: &Resolver, id: &str) -> Result<Vec<(String, String)>> {
    let referer = format!("{HOME}browse/{id}");
    let url1 = format!("{HOME}ajaxb/runinstudy?accession={id}&pageSize={HRA_PAGE_SIZE}&pageNo=1");
    let body1 = resolver.get_with_referer(&url1, &referer).await?;
    let (total, mut all) = parse_hra_runinstudy_page(id, &body1, 1)?;
    if all.len() >= total || all.is_empty() {
        return Ok(all);
    }
    let total_pages = total.div_ceil(HRA_PAGE_SIZE).min(50);
    let page_results: Vec<Result<(usize, Vec<(String, String)>)>> = stream::iter(2..=total_pages)
        .map(|page| {
            let url = format!(
                "{HOME}ajaxb/runinstudy?accession={id}&pageSize={HRA_PAGE_SIZE}&pageNo={page}"
            );
            let referer = referer.clone();
            async move {
                let body = resolver.get_with_referer(&url, &referer).await?;
                parse_hra_runinstudy_page(id, &body, page)
            }
        })
        .buffer_unordered(4)
        .collect()
        .await;
    for res in page_results {
        let (n, rows) = res?;
        if n != total {
            return Err(Error::Schema("HRA total changed between pages".into()));
        }
        all.extend(rows);
    }
    Ok(all)
}

fn store_hra_cache(hra: &str, entries: &[(String, String, Option<String>)], md5_checked: bool) -> Vec<String> {
    let mut runs = Vec::new();
    let mut seen_runs = HashSet::new();
    let mut run_files: HashMap<String, Vec<CachedHraFile>> = HashMap::new();
    let now = Instant::now();

    for (run, filename, md5) in entries {
        if seen_runs.insert(run.clone()) {
            runs.push(run.clone());
        }
        let url = format!("{ARCHIVE}{hra}/{run}/{filename}");
        let list = run_files.entry(run.clone()).or_default();
        if let Some(existing) = list.iter_mut().find(|f| f.filename == *filename) {
            if existing.md5.is_none() && md5.is_some() {
                existing.md5 = md5.clone();
            }
        } else {
            list.push(CachedHraFile {
                mate: detect_mate(filename),
                filename: filename.clone(),
                url,
                md5: md5.clone(),
            });
        }
    }

    if let Ok(mut pc) = parent_cache().lock() {
        for r in &runs {
            pc.insert(r.clone(), (hra.to_owned(), now));
        }
    }
    if let Ok(mut cache) = project_cache().lock() {
        cache.insert(
            hra.to_owned(),
            CachedHraProject {
                cached_at: now,
                runs: runs.clone(),
                run_files,
                md5_checked,
            },
        );
    }
    runs
}

async fn resolve_hra_project_skeleton(resolver: &Resolver, id: &str) -> Result<Manifest> {
    let official_url = format!("{HOME}browse/{id}");
    let mut m = Manifest {
        remaining_runs: Vec::new(),
        accession: id.to_owned(),
        access: Access::Unknown,
        official_url: official_url.clone(),
        application_url: None,
        runs: Vec::new(),
        files: Vec::new(), // Strictly skeleton-first: no filenames dumped in Stage 1!
        expected_files: None,
        partial: false,
        warnings: Vec::new(),
    };

    // Fast path: if cached recently, still respect access (we only cache Public HRAs).
    if let Ok(cache) = project_cache().lock() {
        if let Some(entry) = cache.get(id) {
            if entry.cached_at.elapsed() < CACHE_TTL && !entry.runs.is_empty() {
                m.access = Access::Public;
                m.runs = entry.runs.clone();
                return Ok(m);
            }
        }
    }

    // Run open-access check + fast 500-row runinstudy index concurrently (~1 RTT total!).
    let (access_res, index_res) = tokio::join!(
        check_hra_access(resolver, id, &official_url),
        fetch_hra_runinstudy_all(resolver, id),
    );
    m.access = access_res?;
    if m.access != Access::Public {
        if m.access == Access::Controlled {
            m.application_url = Some(format!("{HOME}request/{id}"));
        }
        return Ok(m);
    }

    if let Ok(rows) = index_res {
        if !rows.is_empty() {
            let entries: Vec<(String, String, Option<String>)> = rows
                .into_iter()
                .map(|(r, f)| (r, f, None))
                .collect();
            m.runs = store_hra_cache(id, &entries, false);
            return Ok(m);
        }
    }

    // Fallback: single-request official md5sum.txt (still returns pure HRR skeleton in Stage 1!).
    let md5_body = resolver.get(&format!("{ARCHIVE}{id}/md5sum.txt")).await?;
    let parsed = parse_hra_md5sum(id, &md5_body);
    if parsed.is_empty() {
        m.access = Access::Unavailable;
        return Ok(m);
    }
    let entries: Vec<(String, String, Option<String>)> = parsed
        .into_iter()
        .map(|(r, f, md5)| (r, f, Some(md5)))
        .collect();
    m.runs = store_hra_cache(id, &entries, true);
    Ok(m)
}

async fn lookup_hrr_parent(resolver: &Resolver, run: &str) -> Result<(String, Vec<(String, String)>)> {
    let url = format!("{HOME}browse/runDetail/{run}");
    let html = resolver
        .get_with_referer(&url, &format!("{HOME}browse/"))
        .await?;
    parse_hrr_detail(run, &html)
}

/// Stage 1 entry point for HRA projects and HRR runs.
pub async fn resolve_index(resolver: &Resolver, id: &str, mode: QueryMode) -> Result<Manifest> {
    if is_hra(id) {
        return resolve_hra_project_skeleton(resolver, id).await;
    }

    // Single HRR child run
    if mode == QueryMode::Project {
        let cached_parent = parent_cache().lock().ok().and_then(|pc| {
            pc.get(id)
                .filter(|(_, ts)| ts.elapsed() < CACHE_TTL)
                .map(|(hra, _)| hra.clone())
        });
        let parent_hra = match cached_parent {
            Some(hra) => hra,
            None => {
                let (hra, _) = lookup_hrr_parent(resolver, id).await?;
                hra
            }
        };
        return resolve_hra_project_skeleton(resolver, &parent_hra).await;
    }

    // Files mode on single HRR: instant 0ms 1-row skeleton!
    Ok(Manifest {
        remaining_runs: Vec::new(),
        accession: id.to_owned(),
        access: Access::Public,
        official_url: format!("{HOME}browse/runDetail/{id}"),
        application_url: None,
        runs: vec![id.to_owned()],
        files: Vec::new(),
        expected_files: None,
        partial: false,
        warnings: Vec::new(),
    })
}

async fn maybe_enrich_hra_md5(resolver: &Resolver, hra: &str) {
    let need_md5 = project_cache()
        .lock()
        .ok()
        .and_then(|c| c.get(hra).map(|p| !p.md5_checked))
        .unwrap_or(false);
    if !need_md5 {
        return;
    }
    let lock = md5_lock(hra);
    let _guard = lock.lock().await;
    let still_needed = project_cache()
        .lock()
        .ok()
        .and_then(|c| c.get(hra).map(|p| !p.md5_checked))
        .unwrap_or(false);
    if !still_needed {
        return;
    }
    let md5_map: BTreeMap<(String, String), String> = match resolver
        .get(&format!("{ARCHIVE}{hra}/md5sum.txt"))
        .await
    {
        Ok(body) => parse_hra_md5sum(hra, &body)
            .into_iter()
            .map(|(r, f, m)| ((r, f), m))
            .collect(),
        Err(_) => BTreeMap::new(),
    };
    if let Ok(mut c) = project_cache().lock() {
        if let Some(proj) = c.get_mut(hra) {
            proj.md5_checked = true;
            for (run, files) in proj.run_files.iter_mut() {
                for f in files.iter_mut() {
                    if let Some(m) = md5_map.get(&(run.clone(), f.filename.clone())) {
                        f.md5 = Some(m.clone());
                    }
                }
            }
        }
    }
}

/// Stage 2 on-demand check for a single `HRR` row.
/// Resolves real filenames + official MD5 + probes exact byte sizes via `proxy_url` (never direct in Pro).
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
        return status("notfound", "仅 CNCB GSA-Human 收录此 HRR");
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

    // 1. Resolve parent HRA and candidate files from cache or live runDetail/runinstudy.
    let mut parent_hra = project_accession
        .map(str::trim)
        .map(str::to_uppercase)
        .filter(|p| is_hra(p))
        .or_else(|| {
            parent_cache().lock().ok().and_then(|pc| {
                pc.get(run)
                    .filter(|(_, ts)| ts.elapsed() < CACHE_TTL)
                    .map(|(hra, _)| hra.clone())
            })
        });

    let mut cached_files: Option<Vec<CachedHraFile>> = parent_hra.as_deref().and_then(|hra| {
        project_cache().lock().ok().and_then(|c| {
            c.get(hra)
                .filter(|p| p.cached_at.elapsed() < CACHE_TTL)
                .and_then(|p| p.run_files.get(run).cloned())
        })
    });

    if cached_files.as_ref().is_none_or(|v| v.is_empty()) {
        // Fetch runDetail/{run} (gives exact parent HRA + exact download filenames/URLs).
        match lookup_hrr_parent(&resolver, run).await {
            Ok((hra, detail_files)) => {
                parent_hra = Some(hra.clone());
                if !detail_files.is_empty() {
                    let entries: Vec<(String, String, Option<String>)> = detail_files
                        .iter()
                        .map(|(fname, _)| (run.to_owned(), fname.clone(), None))
                        .collect();
                    let list: Vec<CachedHraFile> = detail_files
                        .into_iter()
                        .map(|(fname, url)| CachedHraFile {
                            mate: detect_mate(&fname),
                            filename: fname,
                            url,
                            md5: None,
                        })
                        .collect();
                    if let Ok(mut pc) = parent_cache().lock() {
                        pc.insert(run.to_owned(), (hra.clone(), Instant::now()));
                    }
                    // Merge into project cache without wiping sibling runs if already loaded.
                    if let Ok(mut c) = project_cache().lock() {
                        let proj = c.entry(hra.clone()).or_insert_with(|| CachedHraProject {
                            cached_at: Instant::now(),
                            runs: vec![run.to_owned()],
                            run_files: HashMap::new(),
                            md5_checked: false,
                        });
                        proj.run_files.insert(run.to_owned(), list.clone());
                    } else {
                        let _ = store_hra_cache(&hra, &entries, false);
                    }
                    cached_files = Some(list);
                } else if let Ok(rows) = fetch_hra_runinstudy_all(&resolver, &hra).await {
                    let entries: Vec<(String, String, Option<String>)> =
                        rows.into_iter().map(|(r, f)| (r, f, None)).collect();
                    store_hra_cache(&hra, &entries, false);
                    cached_files = project_cache()
                        .lock()
                        .ok()
                        .and_then(|c| c.get(&hra).and_then(|p| p.run_files.get(run).cloned()));
                }
            }
            Err(Error::Blocked | Error::Denied { .. }) => {
                return status("stopped", "CNCB GSA-Human 触发访问验证或限流");
            }
            Err(_) => {
                return status("notfound", "CNCB 未找到此 HRR 的文件详情");
            }
        }
    }

    let files = match cached_files {
        Some(f) if !f.is_empty() => f,
        _ => return status("notfound", "CNCB 暂无此 HRR 的可下载文件"),
    };

    // 2 & 3. Probe all paired-end mates concurrently (proxied round-robin uses distinct exit IPs!)
    // AND lazily enrich official MD5 in parallel.
    let md5_fut = async {
        if let Some(hra) = parent_hra.as_deref() {
            let _ = tokio::time::timeout(Duration::from_secs(5), maybe_enrich_hra_md5(&resolver, hra)).await;
        }
    };
    let probe_fut = async {
        if proxy_url.is_some() {
            let futs = files.iter().map(|f| {
                let ident = format!("hra:{run}:{}", f.filename);
                let url = f.url.clone();
                async move {
                    probe_source_with_proxy(
                        ProbeRequest {
                            query_generation: 1,
                            source_identity: ident,
                            url,
                            access: Access::Public,
                            expected_size: None,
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
                        source_identity: format!("hra:{run}:{}", f.filename),
                        url: f.url.clone(),
                        access: Access::Public,
                        expected_size: None,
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
        }
    };
    let (_, probes) = tokio::join!(md5_fut, probe_fut);

    // Refresh MD5 map from cache if md5 enrichment finished in time.
    let refreshed_md5: HashMap<String, String> = parent_hra
        .as_deref()
        .and_then(|hra| {
            project_cache().lock().ok().and_then(|c| {
                c.get(hra).and_then(|p| p.run_files.get(run)).map(|list| {
                    list.iter()
                        .filter_map(|f| f.md5.as_ref().map(|m| (f.filename.clone(), m.clone())))
                        .collect()
                })
            })
        })
        .unwrap_or_default();

    let mut out_files = Vec::with_capacity(files.len());
    let mut total: u64 = 0;
    let mut all_sized = true;

    for (f, p) in files.iter().zip(probes.into_iter()) {
        let md5 = f.md5.clone().or_else(|| refreshed_md5.get(&f.filename).cloned());
        if p.stop_query {
            return status("stopped", &probe_err_reason(&p));
        }
        let terminal_refusal = matches!(p.http_status, Some(401 | 403));
        if !p.available {
            if md5.is_some() && !terminal_refusal {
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
        let sz = p.observed_size;
        if let Some(v) = sz {
            total = total.saturating_add(v);
        } else {
            all_sized = false;
        }
        let fmt_tag = if f.filename.to_ascii_lowercase().ends_with(".sra") {
            "sra"
        } else {
            "fastq"
        };
        out_files.push(RunSourceFile {
            filename: f.filename.clone(),
            url: f.url.clone(),
            protocol: "https".into(),
            format: fmt_tag.into(),
            size: sz,
            md5,
            mate: f.mate,
            source_name: "CNCB / GSA-Human".into(),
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
    fn parse_hrr_detail_ignores_sidebar_hra_and_picks_exact_parent() {
        let html = r#"
        <html><body>
          <nav><a href="/gsa-human/browse/HRA000087">Example HRA000087</a></nav>
          <ol class="breadcrumb">
            <li><a href="/gsa-human/browse/">Studies</a></li>
            <li><a href="/gsa-human/browse/HRA006275">HRA006275</a></li>
            <li class="active">HRR1476867</li>
          </ol>
          <table>
            <tr><td><a href="https://download.cncb.ac.cn/gsa-human/HRA006275/HRR1476867/HRR1476867_f1.fq.gz">HTTPS</a></td></tr>
            <tr><td><a href="https://download.cncb.ac.cn/gsa-human/HRA006275/HRR1476867/HRR1476867_r2.fq.gz">HTTPS</a></td></tr>
          </table>
        </body></html>
        "#;
        let (parent, files) = parse_hrr_detail("HRR1476867", html).unwrap();
        assert_eq!(parent, "HRA006275");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].0, "HRR1476867_f1.fq.gz");
        assert_eq!(files[1].0, "HRR1476867_r2.fq.gz");
    }

    #[test]
    fn parse_hra_runinstudy_page_accepts_large_page_size() {
        let body = r#"{
            "accession": "HRA006275",
            "pageNo": 1,
            "pageSize": 500,
            "totalCount": 2,
            "runViews": [
                {"runAcc": "HRR1476867", "runFileName": "HRR1476867_f1.fq.gz"},
                {"runAcc": "HRR1476867", "runFileName": "HRR1476867_r2.fq.gz"}
            ]
        }"#;
        let (total, rows) = parse_hra_runinstudy_page("HRA006275", body, 1).unwrap();
        assert_eq!(total, 2);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], ("HRR1476867".into(), "HRR1476867_f1.fq.gz".into()));
    }
}
