//! International INSDC module (NCBI / ENA / DDBJ / CNCB mirror: BioProject, SRP/ERP/DRP, SRR/ERR/DRR, SAMN, SRX).
//!
//! Strictly isolated from China CNCB HRA/CRA modules.
//! Stage 1 (`resolve_index`) races ALL capable official INSDC metadata sources concurrently
//! (EBI ENA, DDBJ JSON, NCBI E-utilities, and CNCB INSDC BioProject mirror) and immediately
//! adopts the FIRST valid non-empty Run list while cancelling slower requests.

use crate::{
    collections::{classify, manifest},
    parse::{file, is_run, source},
    project_probe::{check_insdc_run_source, parse_ena_run_tsv},
    sources::QueryMode,
    Access, Error, Manifest, Resolver, Result, RunSourceCheckResult,
};
use futures_util::{
    stream::{self, FuturesUnordered},
    StreamExt,
};
use regex::Regex;
use reqwest::Url;
use scraper::{Html, Selector};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const INSDC_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const CNCB_ORIGIN: &str = "https://ngdc.cncb.ac.cn";
const CNCB_MAX_CONCURRENT_EXPERIMENTS: usize = 16;

static INSDC_PROJECT_CACHE: OnceLock<Mutex<HashMap<String, (Vec<String>, Instant)>>> =
    OnceLock::new();
static INSDC_PARENT_CACHE: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();

fn project_cache() -> &'static Mutex<HashMap<String, (Vec<String>, Instant)>> {
    INSDC_PROJECT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parent_cache() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    INSDC_PARENT_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn matches_accession(id: &str) -> bool {
    is_run(id) || id.strip_prefix("RAW").is_some_and(is_run) || classify(id)
}

fn ddbj_resource_kind(id: &str) -> Option<&'static str> {
    if ["PRJNA", "PRJEB", "PRJDB"].iter().any(|p| id.starts_with(p)) {
        Some("bioproject")
    } else if ["SRP", "ERP", "DRP"].iter().any(|p| id.starts_with(p)) {
        Some("sra-study")
    } else if ["SAMN", "SAMEA", "SAMD"].iter().any(|p| id.starts_with(p)) {
        Some("biosample")
    } else if ["SRX", "ERX", "DRX"].iter().any(|p| id.starts_with(p)) {
        Some("sra-experiment")
    } else if ["SRS", "ERS", "DRS"].iter().any(|p| id.starts_with(p)) {
        Some("sra-sample")
    } else if is_run(id) {
        Some("sra-run")
    } else {
        None
    }
}

/// Extract parent BioProject (preferred) or Study accession from an ENA filereport JSON body.
pub fn parse_ena_parent_project(body: &str) -> Option<String> {
    let rows: Vec<Value> = serde_json::from_str(body).ok()?;
    for row in &rows {
        if let Some(study) = row["study_accession"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(study.to_ascii_uppercase());
        }
        if let Some(sec) = row["secondary_study_accession"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(sec.to_ascii_uppercase());
        }
    }
    None
}

/// Parse official DDBJ resource JSON (`https://ddbj.nig.ac.jp/resource/{kind}/{id}.json`) for all Run IDs.
pub fn parse_ddbj_runs(expected_id: &str, body: &str) -> Option<Vec<String>> {
    let v: Value = serde_json::from_str(body).ok()?;
    if !v["identifier"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case(expected_id))
    {
        return None;
    }
    let xrefs = v["dbXrefs"].as_array()?;
    let mut seen = HashSet::new();
    let mut runs = Vec::new();
    for x in xrefs {
        if x["type"].as_str() == Some("sra-run") {
            if let Some(id) = x["identifier"].as_str().map(|s| s.trim().to_uppercase()) {
                if is_run(&id) && seen.insert(id.clone()) {
                    runs.push(id);
                }
            }
        }
    }
    Some(runs)
}

/// Parse parent BioProject (preferred) or Study accession from a DDBJ resource JSON body.
pub fn parse_ddbj_parent_project(expected_id: &str, body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    if !v["identifier"]
        .as_str()
        .is_some_and(|s| s.eq_ignore_ascii_case(expected_id))
    {
        return None;
    }
    let xrefs = v["dbXrefs"].as_array()?;
    let mut study_fallback = None;
    for x in xrefs {
        let kind = x["type"].as_str().unwrap_or("");
        let ident = x["identifier"]
            .as_str()
            .map(|s| s.trim().to_uppercase())
            .filter(|s| !s.is_empty());
        let Some(ident) = ident else { continue };
        if kind == "bioproject"
            && ["PRJNA", "PRJEB", "PRJDB"]
                .iter()
                .any(|p| ident.starts_with(p))
        {
            return Some(ident);
        }
        if kind == "sra-study"
            && study_fallback.is_none()
            && ["SRP", "ERP", "DRP"].iter().any(|p| ident.starts_with(p))
        {
            study_fallback = Some(ident);
        }
    }
    study_fallback
}

/// Parse NCBI `efetch?db=sra&rettype=runinfo&retmode=text` CSV to unique verified INSDC Run IDs.
pub fn parse_ncbi_runinfo_csv(body: &str) -> Vec<String> {
    let mut lines = body.lines().filter(|l| !l.trim().is_empty());
    let Some(header) = lines.next() else {
        return Vec::new();
    };
    if !header.starts_with("Run,") && header.trim() != "Run" {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut runs = Vec::new();
    for line in lines {
        let first = line.split(',').next().unwrap_or("").trim().to_uppercase();
        if is_run(&first) && seen.insert(first.clone()) {
            runs.push(first);
        }
    }
    runs
}

/// Extract parent BioProject (`PRJ*`, preferred) or Study (`[SED]RP*`) from NCBI ESummary `expxml`.
pub fn parse_ncbi_parent_from_expxml(expxml: &str) -> Option<String> {
    let bp_rx = Regex::new(r"\b(PRJ(?:NA|EB|DB)\d+)\b").unwrap();
    if let Some(c) = bp_rx.captures(expxml) {
        return Some(c[1].to_uppercase());
    }
    let st_rx = Regex::new(r"\b([SED]RP\d+)\b").unwrap();
    st_rx.captures(expxml).map(|c| c[1].to_uppercase())
}

fn is_already_project_level(id: &str) -> bool {
    ["PRJNA", "PRJEB", "PRJDB", "SRP", "ERP", "DRP"]
        .iter()
        .any(|p| id.starts_with(p))
}

async fn fetch_ena_runs(resolver: &Resolver, id: &str) -> Result<Vec<String>> {
    let tsv_url = format!(
        "https://www.ebi.ac.uk/ena/portal/api/filereport?accession={id}&result=read_run&fields=run_accession&format=tsv&limit=0"
    );
    match resolver.get(&tsv_url).await {
        Ok(body) => Ok(parse_ena_run_tsv(&body).unwrap_or_default()),
        Err(Error::Status(404) | Error::Status(204)) => Ok(Vec::new()),
        Err(e) => Err(e),
    }
}

async fn fetch_ddbj_runs(resolver: &Resolver, id: &str) -> Result<Vec<String>> {
    let kind = ddbj_resource_kind(id).ok_or(Error::Unsupported)?;
    let url = format!("https://ddbj.nig.ac.jp/resource/{kind}/{id}.json");
    let body = resolver.get(&url).await?;
    parse_ddbj_runs(id, &body).ok_or_else(|| Error::Schema("DDBJ JSON schema mismatch".into()))
}

async fn fetch_ncbi_runs_fast(resolver: &Resolver, id: &str) -> Result<Vec<String>> {
    let term = if id.starts_with("PRJ") {
        format!("{id}[BioProject]")
    } else if id.starts_with("SAM") {
        format!("{id}[BioSample]")
    } else {
        format!("{id}[Accession]")
    };
    let search_url = format!(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=sra&term={term}&retmode=json&usehistory=y&retmax=0"
    );
    let search_raw = resolver.get(&search_url).await?;
    let search_val: Value =
        serde_json::from_str(&search_raw).map_err(|_| Error::Schema("NCBI esearch JSON".into()))?;
    let count: usize = search_val["esearchresult"]["count"]
        .as_str()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if count == 0 {
        return Ok(Vec::new());
    }
    let query_key = search_val["esearchresult"]["querykey"]
        .as_str()
        .unwrap_or("");
    let webenv = search_val["esearchresult"]["webenv"].as_str().unwrap_or("");
    if !query_key.is_empty() && !webenv.is_empty() {
        let fetch_url = format!(
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=sra&query_key={query_key}&WebEnv={webenv}&rettype=runinfo&retmode=text"
        );
        if let Ok(csv) = resolver.get(&fetch_url).await {
            let runs = parse_ncbi_runinfo_csv(&csv);
            if !runs.is_empty() {
                return Ok(runs);
            }
        }
    }
    if id.starts_with("PRJ") || id.starts_with("SAM") {
        return resolver.ncbi_run_ids(id).await;
    }
    Err(Error::Schema("NCBI runinfo empty".into()))
}

/// Extract verified experiment URLs from CNCB's INSDC BioProject page (`<= CNCB_MAX_CONCURRENT_EXPERIMENTS`).
pub fn parse_cncb_bioproject_experiments(id: &str, html: &str) -> Result<Vec<(String, String)>> {
    if !html.to_ascii_lowercase().contains("</html>") {
        return Err(Error::Schema("CNCB truncated HTML".into()));
    }
    let doc = Html::parse_document(html);
    let pag_sel = Selector::parse("a[rel~=next], .pagination, .pager").unwrap();
    if doc.select(&pag_sel).next().is_some() {
        return Err(Error::Schema("CNCB paginated".into()));
    }
    let th_sel = Selector::parse("th").unwrap();
    let mut id_confirmed = false;
    for th in doc.select(&th_sel) {
        let label = th.text().collect::<String>();
        let label = label.trim();
        if matches!(
            label,
            "项目编号" | "BioProject" | "BioProject accession" | "Project accession"
        ) {
            if let Some(td) = th
                .next_siblings()
                .filter_map(scraper::ElementRef::wrap)
                .find(|e| e.value().name() == "td")
            {
                if td.text().collect::<String>().trim().eq_ignore_ascii_case(id) {
                    id_confirmed = true;
                    break;
                }
            }
        }
    }
    if !id_confirmed {
        return Err(Error::Schema("CNCB BioProject ID mismatch".into()));
    }

    let exp_tr_sel = Selector::parse("#gwh tr[id^='exp_open_']").unwrap();
    let a_sel = Selector::parse("a[href]").unwrap();
    let exp_rx = Regex::new(r"^/gsa/browse/insdc/[SED]RA\d+/([SED]RX\d+)$").unwrap();
    let base = Url::parse(&format!("{CNCB_ORIGIN}/bioproject/")).unwrap();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for tr in doc.select(&exp_tr_sel) {
        let Some(a) = tr.select(&a_sel).next() else {
            return Err(Error::Schema("CNCB experiment row missing link".into()));
        };
        let Some(href) = a.value().attr("href") else {
            return Err(Error::Schema("CNCB experiment row missing href".into()));
        };
        let Ok(url) = base.join(href) else {
            return Err(Error::Schema("CNCB experiment invalid href".into()));
        };
        let Some(cap) = exp_rx.captures(url.path()) else {
            return Err(Error::Schema("CNCB experiment path mismatch".into()));
        };
        let acc = cap[1].to_uppercase();
        if url.origin().ascii_serialization() != CNCB_ORIGIN || !seen.insert(acc.clone()) {
            return Err(Error::Schema("CNCB duplicate/off-origin experiment".into()));
        }
        out.push((acc, format!("{CNCB_ORIGIN}{}", url.path())));
    }
    let count_rx = Regex::new(r"(?i)(?:Experiment|实验)\s*\(\s*(\d+)\s*\)").unwrap();
    let declared = count_rx
        .captures(html)
        .and_then(|c| c[1].parse::<usize>().ok());
    if out.is_empty() || declared != Some(out.len()) {
        return Err(Error::Schema("CNCB experiment count mismatch".into()));
    }
    Ok(out)
}

async fn fetch_cncb_insdc_runs(resolver: &Resolver, id: &str) -> Result<Vec<String>> {
    if !["PRJNA", "PRJEB", "PRJDB"].iter().any(|p| id.starts_with(p)) {
        return Err(Error::Unsupported);
    }
    let page_url = format!("{CNCB_ORIGIN}/bioproject/browse/insdc/{id}");
    let html = resolver.get(&page_url).await?;
    let experiments = parse_cncb_bioproject_experiments(id, &html)?;
    if experiments.len() > CNCB_MAX_CONCURRENT_EXPERIMENTS {
        return Err(Error::Schema("CNCB project too large for multi-page race".into()));
    }
    let run_rx = Regex::new(r"^/gsa/browse/insdc/[SED]RA\d+/([SED]RR\d+)$").unwrap();
    let base = Url::parse(&format!("{CNCB_ORIGIN}/gsa/")).unwrap();

    let results: Vec<Result<Vec<String>>> = stream::iter(experiments.into_iter().map(|(exp_acc, exp_url)| {
        let ref_url = page_url.clone();
        let run_rx = run_rx.clone();
        let base = base.clone();
        async move {
            let detail = resolver.get_with_referer(&exp_url, &ref_url).await?;
            if !detail.to_ascii_lowercase().contains("</html>") {
                return Err(Error::Schema("CNCB experiment truncated".into()));
            }
            if !detail.contains(id) || !detail.contains(&exp_acc) {
                return Err(Error::Schema("CNCB experiment identity mismatch".into()));
            }
            let doc = Html::parse_document(&detail);
            let a_sel = Selector::parse("a[href]").unwrap();
            let prefix = exp_url
                .rsplit_once('/')
                .map(|(p, _)| p)
                .unwrap_or("");
            let mut runs = Vec::new();
            let mut seen = HashSet::new();
            for a in doc.select(&a_sel) {
                let Some(href) = a.value().attr("href") else {
                    continue;
                };
                let Ok(u) = base.join(href) else { continue };
                if u.origin().ascii_serialization() != CNCB_ORIGIN {
                    continue;
                }
                if let Some(cap) = run_rx.captures(u.path()) {
                    let full = format!("{CNCB_ORIGIN}{}", u.path());
                    if full.starts_with(prefix) {
                        let r = cap[1].to_uppercase();
                        if is_run(&r) && seen.insert(r.clone()) {
                            runs.push(r);
                        }
                    }
                }
            }
            if runs.is_empty() {
                return Err(Error::Schema("CNCB experiment missing runs".into()));
            }
            Ok(runs)
        }
    }))
    .buffer_unordered(6)
    .collect()
    .await;

    let mut seen = HashSet::new();
    let mut all_runs = Vec::new();
    for res in results {
        let runs = res?;
        for r in runs {
            if seen.insert(r.clone()) {
                all_runs.push(r);
            }
        }
    }
    Ok(all_runs)
}

/// Race a vector of source futures and return the FIRST `Ok(v)` satisfying `accept(&v)`,
/// immediately dropping (cancelling) all slower in-flight futures.
async fn race_first_valid<T, F>(
    futures: Vec<Pin<Box<dyn Future<Output = Result<T>> + Send + '_>>>,
    accept: F,
) -> (Option<T>, bool, Option<Error>)
where
    F: Fn(&T) -> bool,
{
    let mut futs: FuturesUnordered<_> = futures.into_iter().collect();
    let mut saw_unaccepted_ok = false;
    let mut last_err: Option<Error> = None;
    while let Some(res) = futs.next().await {
        match res {
            Ok(val) if accept(&val) => {
                drop(futs);
                return (Some(val), saw_unaccepted_ok, last_err);
            }
            Ok(_) => {
                saw_unaccepted_ok = true;
            }
            Err(e) => {
                last_err = Some(e);
            }
        }
    }
    (None, saw_unaccepted_ok, last_err)
}

async fn lookup_parent_project(resolver: &Resolver, child_id: &str) -> Result<String> {
    if let Ok(cache) = parent_cache().lock() {
        if let Some((parent, ts)) = cache.get(child_id) {
            if ts.elapsed() < INSDC_CACHE_TTL {
                return Ok(parent.clone());
            }
        }
    }

    let ena_fut: Pin<Box<dyn Future<Output = Result<String>> + Send + '_>> = Box::pin(async {
        let url = format!(
            "https://www.ebi.ac.uk/ena/portal/api/filereport?accession={child_id}&result=read_run&fields=study_accession,secondary_study_accession&format=json&limit=5"
        );
        let body = resolver.get(&url).await?;
        parse_ena_parent_project(&body)
            .ok_or_else(|| Error::Schema(format!("ENA 未找到 {child_id} 对应的所属项目编号")))
    });

    let ddbj_fut: Pin<Box<dyn Future<Output = Result<String>> + Send + '_>> = Box::pin(async {
        let kind = ddbj_resource_kind(child_id).ok_or(Error::Unsupported)?;
        let url = format!("https://ddbj.nig.ac.jp/resource/{kind}/{child_id}.json");
        let body = resolver.get(&url).await?;
        parse_ddbj_parent_project(child_id, &body)
            .ok_or_else(|| Error::Schema(format!("DDBJ 未找到 {child_id} 对应的所属项目编号")))
    });

    let ncbi_fut: Pin<Box<dyn Future<Output = Result<String>> + Send + '_>> = Box::pin(async {
        let search_url = format!(
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=sra&term={child_id}[Accession]&retmode=json&retmax=5"
        );
        let search_raw = resolver.get(&search_url).await?;
        let sv: Value = serde_json::from_str(&search_raw)
            .map_err(|_| Error::Schema("NCBI esearch JSON".into()))?;
        let uid = sv["esearchresult"]["idlist"]
            .as_array()
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
            .ok_or_else(|| Error::Schema("NCBI uid missing".into()))?;
        let sum_url = format!(
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=sra&id={uid}&retmode=json"
        );
        let sum_raw = resolver.get(&sum_url).await?;
        let sum_val: Value = serde_json::from_str(&sum_raw)
            .map_err(|_| Error::Schema("NCBI esummary JSON".into()))?;
        let expxml = sum_val["result"][uid]["expxml"]
            .as_str()
            .ok_or_else(|| Error::Schema("NCBI expxml missing".into()))?;
        parse_ncbi_parent_from_expxml(expxml)
            .ok_or_else(|| Error::Schema(format!("NCBI 未找到 {child_id} 对应的所属项目编号")))
    });

    let (winner, _, last_err) =
        race_first_valid(vec![ena_fut, ddbj_fut, ncbi_fut], |p| !p.is_empty()).await;
    let parent = winner.ok_or_else(|| {
        last_err.unwrap_or_else(|| Error::Schema(format!("未找到 {child_id} 对应的所属项目编号")))
    })?;
    if let Ok(mut cache) = parent_cache().lock() {
        cache.insert(child_id.to_owned(), (parent.clone(), Instant::now()));
    }
    Ok(parent)
}

pub(crate) async fn resolve_project_runs(resolver: &Resolver, id: &str) -> Result<Manifest> {
    let mut m = manifest(id, format!("https://www.ebi.ac.uk/ena/browser/view/{id}"));
    if let Ok(cache) = project_cache().lock() {
        if let Some((runs, ts)) = cache.get(id) {
            if ts.elapsed() < INSDC_CACHE_TTL && !runs.is_empty() {
                m.runs = runs.clone();
                m.access = Access::Public;
                return Ok(m);
            }
        }
    }

    // Race ALL capable official INSDC metadata sources simultaneously:
    // EBI/ENA + DDBJ + NCBI (+ CNCB INSDC BioProject mirror for PRJ*).
    // The first source returning a valid non-empty Run list wins immediately.
    let mut racers: Vec<Pin<Box<dyn Future<Output = Result<Vec<String>>> + Send + '_>>> = vec![
        Box::pin(fetch_ena_runs(resolver, id)),
        Box::pin(fetch_ddbj_runs(resolver, id)),
        Box::pin(fetch_ncbi_runs_fast(resolver, id)),
    ];
    if ["PRJNA", "PRJEB", "PRJDB"].iter().any(|p| id.starts_with(p)) {
        racers.push(Box::pin(fetch_cncb_insdc_runs(resolver, id)));
    }

    let (winner, saw_empty, last_err) = race_first_valid(racers, |runs| !runs.is_empty()).await;

    let runs = match winner {
        Some(runs) => runs,
        None if saw_empty => Vec::new(),
        None => return Err(last_err.unwrap_or_else(|| Error::Schema("未获取到有效 Run 清单".into()))),
    };

    if runs.is_empty() {
        m.access = Access::Unavailable;
    } else {
        let now = Instant::now();
        if let Ok(mut cache) = project_cache().lock() {
            cache.insert(id.to_owned(), (runs.clone(), now));
        }
        if is_already_project_level(id) {
            if let Ok(mut pc) = parent_cache().lock() {
                for r in &runs {
                    pc.insert(r.clone(), (id.to_owned(), now));
                }
            }
        }
        m.runs = runs;
        m.access = Access::Public;
    }
    Ok(m)
}

pub async fn resolve_index(resolver: &Resolver, id: &str, mode: QueryMode) -> Result<Manifest> {
    // Explicit RAW<Run> always returns a single SRA candidate skeleton.
    if let Some(run) = id.strip_prefix("RAW").filter(|r| is_run(r)) {
        if mode == QueryMode::Project {
            let parent = lookup_parent_project(resolver, run).await?;
            return resolve_project_runs(resolver, &parent).await;
        }
        let mut m = manifest(run, format!("https://www.ncbi.nlm.nih.gov/sra/{run}"));
        let url = format!("https://sra-pub-run-odp.s3.amazonaws.com/sra/{run}/{run}");
        let mut f = file(run, &format!("{run}.sra"), "AWS / SRA");
        f.sources.push(source(&url, "AWS / SRA"));
        m.runs.push(run.into());
        m.files.push(f);
        m.expected_files = Some(1);
        return Ok(m);
    }

    // Single Run (SRR / ERR / DRR)
    if is_run(id) {
        if mode == QueryMode::Project {
            let parent = lookup_parent_project(resolver, id).await?;
            return resolve_project_runs(resolver, &parent).await;
        }
        // Files mode: 0ms instant 1-row skeleton (only this child Run).
        let mut m = manifest(id, format!("https://www.ebi.ac.uk/ena/browser/view/{id}"));
        m.runs.push(id.to_owned());
        return Ok(m);
    }

    // Sample / Experiment (SAMN / SRS / SRX / ...) in Project mode -> expand to parent BioProject!
    if mode == QueryMode::Project && !is_already_project_level(id) {
        if let Ok(parent) = lookup_parent_project(resolver, id).await {
            return resolve_project_runs(resolver, &parent).await;
        }
    }

    // Project / Study (or Sample/Experiment in Files mode)
    resolve_project_runs(resolver, id).await
}

pub async fn check_run(
    run: &str,
    source_col: &str,
    format_mode: &str,
    project_accession: Option<&str>,
    proxy_url: Option<&str>,
) -> RunSourceCheckResult {
    check_insdc_run_source(run, source_col, format_mode, project_accession, proxy_url).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ena_parent_project_prefers_bioproject() {
        let json = r#"[{"study_accession":"PRJNA727404","secondary_study_accession":"SRP318499"}]"#;
        assert_eq!(
            parse_ena_parent_project(json).as_deref(),
            Some("PRJNA727404")
        );
        let fallback = r#"[{"study_accession":"","secondary_study_accession":"ERP001736"}]"#;
        assert_eq!(
            parse_ena_parent_project(fallback).as_deref(),
            Some("ERP001736")
        );
        assert_eq!(parse_ena_parent_project("[]"), None);
    }

    #[test]
    fn parses_ddbj_runs_and_parent_with_identity_check() {
        let json = r#"{
            "identifier": "PRJNA727404",
            "dbXrefs": [
                {"identifier": "SRP318499", "type": "sra-study"},
                {"identifier": "SRR14424777", "type": "sra-run"},
                {"identifier": "SRR14424778", "type": "sra-run"},
                {"identifier": "SRR14424777", "type": "sra-run"}
            ]
        }"#;
        assert_eq!(
            parse_ddbj_runs("PRJNA727404", json),
            Some(vec!["SRR14424777".into(), "SRR14424778".into()])
        );
        assert_eq!(parse_ddbj_runs("PRJNA999999", json), None);

        let run_json = r#"{
            "identifier": "ERR164407",
            "dbXrefs": [
                {"identifier": "ERP001736", "type": "sra-study"},
                {"identifier": "PRJEB1787", "type": "bioproject"}
            ]
        }"#;
        assert_eq!(
            parse_ddbj_parent_project("ERR164407", run_json).as_deref(),
            Some("PRJEB1787")
        );
    }

    #[test]
    fn parses_ncbi_runinfo_csv_and_parent_expxml() {
        let csv = "Run,ReleaseDate,LoadDate\nSRR14424777,2021-05-01,2021-05-01\nSRR14424778,2021-05-01,2021-05-01\nSRR14424777,2021-05-01,2021-05-01\n";
        assert_eq!(
            parse_ncbi_runinfo_csv(csv),
            vec!["SRR14424777".to_owned(), "SRR14424778".to_owned()]
        );
        assert!(parse_ncbi_runinfo_csv("not a runinfo header").is_empty());

        let xml = r#"<Study acc="SRP318499"/><Bioproject>PRJNA727404</Bioproject>"#;
        assert_eq!(
            parse_ncbi_parent_from_expxml(xml).as_deref(),
            Some("PRJNA727404")
        );
    }

    #[tokio::test]
    async fn race_first_valid_returns_fast_winner_and_cancels_slow_source() {
        let t0 = Instant::now();
        let slow: Pin<Box<dyn Future<Output = Result<Vec<String>>> + Send>> = Box::pin(async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            Ok(vec!["SRR0000001".into()])
        });
        let empty_fast: Pin<Box<dyn Future<Output = Result<Vec<String>>> + Send>> =
            Box::pin(async { Ok(Vec::new()) });
        let fast_winner: Pin<Box<dyn Future<Output = Result<Vec<String>>> + Send>> =
            Box::pin(async {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Ok(vec!["SRR14424777".into(), "SRR14424778".into()])
            });
        let (winner, saw_empty, _) =
            race_first_valid(vec![slow, empty_fast, fast_winner], |v| !v.is_empty()).await;
        assert_eq!(
            winner,
            Some(vec!["SRR14424777".into(), "SRR14424778".into()])
        );
        assert!(saw_empty);
        assert!(t0.elapsed() < Duration::from_secs(1));
    }
}
