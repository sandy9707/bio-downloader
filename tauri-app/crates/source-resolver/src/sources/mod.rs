//! Per-source isolated resolvers and Stage-2 cell checkers.
//!
//! Each database family lives in its own module so modifying HRA or CRA
//! never affects INSDC (BioProject / SRP / SRR / ERR / DRR) or GEO.

pub mod cra;
pub mod geo;
pub mod hra;
pub mod insdc;

use crate::{
    collections::digits,
    parse::{is_hra, is_run},
    Error, Manifest, Resolver, Result, RunSourceCheckResult,
};
use regex::Regex;
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

const CELL_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Eq, PartialEq, Hash)]
struct CellCacheKey {
    run: String,
    source_col: String,
    format_mode: String,
    proxied: bool,
}

static CELL_CHECK_CACHE: OnceLock<Mutex<HashMap<CellCacheKey, (RunSourceCheckResult, Instant)>>> =
    OnceLock::new();

fn cell_cache() -> &'static Mutex<HashMap<CellCacheKey, (RunSourceCheckResult, Instant)>> {
    CELL_CHECK_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Query button intent:
/// - `Files` (default / Enter): project ID expands all child IDs; single/multiple child IDs build rows ONLY for themselves.
/// - `Project`: child IDs reverse-lookup their parent project(s) and return the full parent project table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryMode {
    Files,
    Project,
}

impl QueryMode {
    pub fn from_opt(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("project") => Self::Project,
            _ => Self::Files,
        }
    }
}

pub fn is_hrr(id: &str) -> bool {
    digits(id, "HRR")
}

pub fn is_crr(id: &str) -> bool {
    digits(id, "CRR")
}

pub fn is_cra(id: &str) -> bool {
    digits(id, "CRA")
}

pub fn is_prjca(id: &str) -> bool {
    digits(id, "PRJCA")
}

impl Resolver {
    /// Stage 1 lightweight index resolution respecting `QueryMode` (`Files` vs `Project`),
    /// dispatched cleanly into isolated per-source modules (`insdc`, `hra`, `cra`, `geo`).
    pub async fn resolve_index_with_mode(&self, input: &str, mode: QueryMode) -> Result<Manifest> {
        if let Some(spec) = input.strip_prefix("HF:") {
            return self.resolve_huggingface(spec).await;
        }
        let id = input.trim().to_uppercase();

        // 1. China GSA-Human (HRA / HRR) — strictly isolated module
        if is_hra(&id) || is_hrr(&id) {
            return hra::resolve_index(self, &id, mode).await;
        }

        // 2. China GSA (CRA / CRR / PRJCA) — strictly isolated module
        if is_cra(&id) || is_crr(&id) || is_prjca(&id) {
            return cra::resolve_index(self, &id, mode).await;
        }

        // 3. International INSDC (BioProject / SRP / ERP / DRP / SRR / ERR / DRR / SAMN / SRX / RAW*)
        if insdc::matches_accession(&id) {
            return insdc::resolve_index(self, &id, mode).await;
        }

        // 4. NCBI GEO (GSE / GPL / GSM)
        if geo::matches_accession(&id) {
            return geo::resolve_index(self, &id, mode).await;
        }

        // 5. Other collections (Zenodo, etc.)
        if let Some(manifest) = self.resolve_collection(&id).await? {
            return Ok(manifest);
        }

        Err(Error::Unsupported)
    }
}

/// Stage 2 on-demand per-Run, per-column verification dispatched cleanly by Run accession family.
pub async fn check_run_source_with_context(
    run: &str,
    source_col: &str,
    format_mode: &str,
    project_accession: Option<&str>,
    proxy_url: Option<&str>,
) -> RunSourceCheckResult {
    let normalized = run.trim().to_uppercase();
    let col = source_col.trim().to_ascii_lowercase();
    let fmt = match format_mode.trim().to_ascii_lowercase().as_str() {
        "sra" => "sra".to_owned(),
        "fastq" => "fastq".to_owned(),
        _ => "all".to_owned(),
    };
    let proxied = proxy_url.is_some_and(|p| !p.trim().is_empty());
    let cache_key = CellCacheKey {
        run: normalized.clone(),
        source_col: col.clone(),
        format_mode: fmt.clone(),
        proxied,
    };

    if let Ok(cache) = cell_cache().lock() {
        if let Some((cached, ts)) = cache.get(&cache_key) {
            if ts.elapsed() < CELL_CACHE_TTL {
                let mut hit = cached.clone();
                if hit.state == "available" {
                    hit.latency_ms = Some(1);
                }
                return hit;
            }
        }
    }

    let result = if is_hrr(&normalized) {
        hra::check_run(&normalized, &col, &fmt, project_accession, proxy_url).await
    } else if is_crr(&normalized) {
        cra::check_run(&normalized, &col, &fmt, project_accession, proxy_url).await
    } else if is_run(&normalized) || Regex::new(r"^[SED]RR\d+$").unwrap().is_match(&normalized) {
        insdc::check_run(&normalized, &col, &fmt, project_accession, proxy_url).await
    } else {
        RunSourceCheckResult {
            run: normalized,
            source_col: col,
            format_mode: fmt,
            state: "error".into(),
            latency_ms: None,
            total_size: None,
            files: Vec::new(),
            reason: Some("无效的子编号格式".into()),
            stop_query: false,
        }
    };

    // Only cache confirmed positive / structural format results (never transient errors or stops).
    if matches!(result.state.as_str(), "available" | "no_format") {
        if let Ok(mut cache) = cell_cache().lock() {
            if cache.len() > 8192 {
                let ttl = CELL_CACHE_TTL;
                cache.retain(|_, (_, ts)| ts.elapsed() < ttl);
            }
            cache.insert(cache_key, (result.clone(), Instant::now()));
        }
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_mode_parses_defaults_and_project() {
        assert_eq!(QueryMode::from_opt(None), QueryMode::Files);
        assert_eq!(QueryMode::from_opt(Some("")), QueryMode::Files);
        assert_eq!(QueryMode::from_opt(Some("files")), QueryMode::Files);
        assert_eq!(QueryMode::from_opt(Some("PROJECT")), QueryMode::Project);
        assert_eq!(QueryMode::from_opt(Some(" project ")), QueryMode::Project);
    }

    #[test]
    fn source_family_classifiers_are_disjoint() {
        assert!(is_hrr("HRR1476867"));
        assert!(!insdc::matches_accession("HRR1476867"));
        assert!(!is_crr("HRR1476867"));
        assert!(!geo::matches_accession("HRR1476867"));

        assert!(is_crr("CRR119890"));
        assert!(is_cra("CRA002390"));
        assert!(!insdc::matches_accession("CRA002390"));
        assert!(!is_hrr("CRR119890"));

        assert!(insdc::matches_accession("PRJNA727404"));
        assert!(insdc::matches_accession("SRR14424777"));
        assert!(insdc::matches_accession("ERR164407"));
        assert!(insdc::matches_accession("DRR037768"));

        assert!(geo::matches_accession("GSE13575"));
        assert!(geo::matches_accession("GSM341578"));
        assert!(geo::matches_accession("GPL570"));
    }
}
