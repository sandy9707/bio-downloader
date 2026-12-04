//! NCBI GEO module (GSE series, GPL platforms, GSM samples).
//!
//! Strictly isolated from INSDC, HRA, and CRA modules.

use crate::{collections::digits, sources::QueryMode, Error, Manifest, Resolver, Result};
use regex::Regex;

pub fn matches_accession(id: &str) -> bool {
    ["GSE", "GPL", "GSM"].iter().any(|p| digits(id, p))
}

/// Extract parent `GSE\d+` from a GEO SOFT quick text response (`!Sample_series_id = GSE...`).
pub fn parse_gsm_parent_gse(text: &str) -> Option<String> {
    let rx = Regex::new(r"(?m)^\s*!Sample_series_id\s*=\s*(GSE\d+)\b").unwrap();
    rx.captures(text).map(|c| c[1].to_uppercase())
}

pub async fn resolve_index(resolver: &Resolver, id: &str, mode: QueryMode) -> Result<Manifest> {
    if mode == QueryMode::Project && digits(id, "GSM") {
        let quick_url = format!(
            "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc={id}&targ=self&form=text&view=quick"
        );
        let quick = resolver.get(&quick_url).await?;
        if let Some(parent_gse) = parse_gsm_parent_gse(&quick) {
            if let Some(m) = resolver.resolve_collection(&parent_gse).await? {
                return Ok(m);
            }
        }
        return Err(Error::Schema(format!("未找到 {id} 对应的所属 GSE 项目")));
    }

    resolver
        .resolve_collection(id)
        .await?
        .ok_or(Error::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_gsm_parent_gse() {
        let soft = "^SAMPLE = GSM341578\n!Sample_title = test\n!Sample_series_id = GSE13575\n";
        assert_eq!(parse_gsm_parent_gse(soft).as_deref(), Some("GSE13575"));
        assert_eq!(parse_gsm_parent_gse("^SAMPLE = GSM1\n"), None);
    }
}
