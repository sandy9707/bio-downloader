use crate::*;
use regex::Regex;
use scraper::{ElementRef, Html, Selector};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const HOME: &str = "https://ngdc.cncb.ac.cn/gsa-human/";
pub const ARCHIVE: &str = "https://download.cncb.ac.cn/gsa-human/";
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("constant regex")
}
fn sel(s: &str) -> Selector {
    Selector::parse(s).expect("constant selector")
}
fn text(e: ElementRef<'_>) -> String {
    e.text()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}
fn bad(s: &str) -> Error {
    Error::Schema(s.into())
}
pub fn challenge(body: &str) -> bool {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        let status = v
            .get("statusCode")
            .or_else(|| v.get("status"))
            .or_else(|| v.get("code"));
        if status
            .and_then(|s| {
                s.as_u64()
                    .or_else(|| s.as_str().and_then(|s| s.parse().ok()))
            })
            .is_some_and(|s| [401, 403, 407, 429, 451, 503].contains(&s))
        {
            return true;
        }
        if ["message","error","code"].iter().filter_map(|k|v[*k].as_str()).any(|s| re(r"(?i)captcha|verification.required|access.denied|forbidden|安全验证|人机验证|拒绝访问").is_match(s)) { return true; }
    }
    re(r#"(?i)<(?:title|h[12])\b[^>]*>\s*[^<]{0,100}(?:security\s*check|captcha|browser verification|access denied|forbidden|just a moment|安全验证|访问验证|拒绝访问)|\b(?:verifying your browser|verify (?:you are human|your browser)|captcha challenge|verification_required)\b|请(?:先)?完成(?:浏览器|安全|人机)验证|<form\b[^>]*\bid\s*=\s*["']challenge-form["']"#).is_match(body)
}
pub fn is_run(id: &str) -> bool {
    re(r"^[SED]RR\d+$").is_match(id)
}
pub fn is_hra(id: &str) -> bool {
    re(r"^HRA\d+$").is_match(id)
}
fn name_ok(s: &str) -> bool {
    re(r"^[\w.-]+\.(fastq|fq)\.gz$").is_match(s) && !s.contains("..")
}
pub fn file(run: &str, name: &str, source: &str) -> FileMetadata {
    let mate = re(r"(?:_|[.-])(?:f|r)?([12])\.(?:fastq|fq)\.gz$")
        .captures(name)
        .and_then(|c| c[1].parse().ok());
    FileMetadata {
        run: run.into(),
        filename: name.into(),
        source_name: source.into(),
        size: None,
        md5: None,
        library_layout: None,
        mate,
        sources: vec![],
    }
}
pub fn source(url: &str, name: &str) -> Source {
    Source {
        source_name: name.into(),
        url: url.into(),
        protocol: url.split(':').next().unwrap_or("").into(),
        pending: true,
        available: false,
    }
}
fn json(s: &str) -> Result<Value> {
    serde_json::from_str(s).map_err(|e| bad(&e.to_string()))
}
fn parse_ena_row(run: &str, row: &Value) -> Result<Vec<FileMetadata>> {
    let paths = row["fastq_ftp"].as_str().unwrap_or("");
    if paths.is_empty() {
        return Ok(vec![]);
    }
    let paths: Vec<_> = paths.split(';').collect();
    let attrs = |key: &str| -> Result<Vec<&str>> {
        let s = row[key].as_str().unwrap_or("");
        if s.is_empty() {
            return Ok(vec![""; paths.len()]);
        }
        let a: Vec<_> = s.split(';').collect();
        if a.len() != paths.len() {
            return Err(bad("ENA parallel metadata cardinality"));
        }
        Ok(a)
    };
    let sizes = attrs("fastq_bytes")?;
    let hashes = attrs("fastq_md5")?;
    let mut out = vec![];
    let mut seen = HashSet::new();
    for (i, p) in paths.iter().enumerate() {
        let p = p
            .strip_prefix("ftp://")
            .or_else(|| p.strip_prefix("https://"))
            .unwrap_or(p);
        if !re(r"^ftp\.sra\.ebi\.ac\.uk/vol1/(fastq|run)/(?:[\w.-]+/)+[\w.-]+\.(fastq|fq)\.gz$")
            .is_match(p)
            || p.split('/').any(|p| p == ".." || p == ".")
        {
            return Err(bad("ENA URL invalid"));
        }
        let parts: Vec<_> = p.split('/').collect();
        let name = parts[parts.len() - 1];
        if parts[parts.len() - 2] != run || !seen.insert(name) {
            return Err(bad("ENA foreign/duplicate object"));
        }
        let mut f = file(run, name, "ENA");
        f.library_layout = row["library_layout"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if !sizes[i].is_empty() {
            f.size = Some(
                sizes[i]
                    .parse()
                    .map_err(|_| bad("invalid exact ENA size"))?,
            );
        }
        if !hashes[i].is_empty() {
            if !re(r"(?i)^[a-f0-9]{32}$").is_match(hashes[i]) {
                return Err(bad("invalid ENA MD5"));
            }
            f.md5 = Some(hashes[i].to_lowercase());
        }
        // ENA's ftp.sra.ebi.ac.uk does not serve HTTPS (port 443 drops/times out);
        // official HTTP (port 80) is the working resumable FASTQ endpoint.
        f.sources = vec![source(&format!("http://{p}"), "ENA")];
        out.push(f);
    }
    Ok(out)
}

pub fn ena_report(run: &str, body: &str) -> Result<Vec<FileMetadata>> {
    if !is_run(run) {
        return Err(Error::Unsupported);
    }
    let value = json(body)?;
    let rows = value.as_array().ok_or_else(|| bad("ENA expected array"))?;
    if rows.is_empty() {
        return Ok(vec![]);
    }
    if rows.len() != 1 || rows[0]["run_accession"] != run {
        return Err(bad("ENA run identity/count"));
    }
    parse_ena_row(run, &rows[0])
}

/// Parse a project-level ENA filereport JSON array (up to thousands of runs in ONE HTTP request).
pub fn ena_report_batch(body: &str) -> Result<HashMap<String, Vec<FileMetadata>>> {
    let value = json(body)?;
    let rows = value.as_array().ok_or_else(|| bad("ENA expected array"))?;
    let mut out = HashMap::with_capacity(rows.len());
    for row in rows {
        let Some(run) = row["run_accession"]
            .as_str()
            .map(str::trim)
            .map(str::to_ascii_uppercase)
            .filter(|r| is_run(r))
        else {
            continue;
        };
        if let Ok(files) = parse_ena_row(&run, row) {
            out.insert(run, files);
        }
    }
    Ok(out)
}
pub fn hra_access(id: &str, body: &str) -> Result<Access> {
    if challenge(body) {
        return Err(Error::Blocked);
    }
    if !body.to_lowercase().contains("</html>") {
        return Err(bad("incomplete HRA HTML"));
    }
    let doc = Html::parse_document(body);
    let ids: Vec<_> = doc.select(&sel("input#idacc")).collect();
    if ids.len() != 1 || ids[0].value().attr("value") != Some(id) {
        return Err(bad("HRA project identity"));
    }
    let labels: Vec<_> = doc
        .select(&sel("b"))
        .filter(|e| {
            re(r"(?i)^(访问方式|Data Accessibility|Access(?: mode| type)?)[:：]?$")
                .is_match(&text(*e))
        })
        .collect();
    if labels.len() != 1 {
        return Err(bad("HRA access label missing/ambiguous"));
    }
    let label = labels[0];
    let parent = label
        .ancestors()
        .filter_map(ElementRef::wrap)
        .find(|e| e.value().classes().any(|c| c == "col-md-2"))
        .ok_or_else(|| bad("access field container"))?;
    let value = parent
        .next_siblings()
        .find_map(ElementRef::wrap)
        .ok_or_else(|| bad("access value"))?;
    let v = value
        .children()
        .filter_map(|n| n.value().as_text())
        .map(|t| t.to_string())
        .collect::<String>()
        .trim()
        .to_lowercase();
    let access = match v.as_str() {
        "open access" | "open" | "开放访问" | "公开访问" => Access::Public,
        "controlled access" | "controlled" | "受控访问" => Access::Controlled,
        "withdrawn" | "withdrawn access" | "已撤回" => Access::Withdrawn,
        "unavailable" => Access::Unavailable,
        _ => Access::Unknown,
    };
    if access == Access::Public {
        let published = doc
            .select(&sel(".panel"))
            .filter(|p| {
                p.select(&sel(".panel-heading")).any(|h| {
                    re(r"(?i)^(数据下载|Data(?:set)? Download|Download Data)$").is_match(&text(h))
                })
            })
            .any(|p| {
                p.select(&sel("a[href]")).any(|a| {
                    [
                        format!("{ARCHIVE}{id}"),
                        format!("ftp://download.big.ac.cn/gsa-human/{id}"),
                    ]
                    .contains(
                        &a.value()
                            .attr("href")
                            .unwrap_or("")
                            .trim_end_matches('/')
                            .to_string(),
                    )
                })
            });
        if !published {
            return Ok(Access::Unavailable);
        }
    }
    Ok(access)
}
pub fn hra_page(id: &str, body: &str, page: usize) -> Result<(usize, Vec<FileMetadata>)> {
    let v = json(body)?;
    let total = v["totalCount"]
        .as_u64()
        .ok_or_else(|| bad("missing totalCount"))? as usize;
    if v["accession"] != id
        || v["pageNo"].as_u64() != Some(page as u64)
        || v["pageSize"] != 20
        || total > 20000
        || page == 0
    {
        return Err(bad("HRA page identity/limit"));
    }
    let rows = v["runViews"].as_array().ok_or_else(|| bad("runViews"))?;
    let offset = (page - 1) * 20;
    if offset > total || rows.len() != 20.min(total - offset) {
        return Err(bad("HRA incomplete page"));
    }
    let mut out = vec![];
    let mut seen = HashSet::new();
    for r in rows {
        let run = r["runAcc"].as_str().unwrap_or("");
        let name = r["runFileName"].as_str().unwrap_or("");
        if !re(r"^HRR\d+$").is_match(run)
            || !name_ok(name)
            || (!r["studyAcc"].is_null() && r["studyAcc"] != id)
            || !seen.insert((run, name))
        {
            return Err(bad("HRA row identity/unsupported file/duplicate"));
        }
        out.push(file(run, name, "CNCB GSA-Human"));
    }
    Ok((total, out))
}
#[derive(Debug)]
pub struct IndexEntry {
    pub href: String,
    pub size: Option<u64>,
}
pub fn directory(body: &str, path: &str) -> Result<Vec<IndexEntry>> {
    if challenge(body) {
        return Err(Error::Blocked);
    }
    if !body.to_lowercase().contains("</html>") || !body.contains("</pre>") {
        return Err(bad("incomplete directory"));
    }
    let d = Html::parse_document(body);
    let h: Vec<_> = d.select(&sel("h1")).collect();
    let t: Vec<_> = d.select(&sel("title")).collect();
    let expected = format!("Index of {path}");
    if h.len() != 1 || t.len() != 1 || text(h[0]) != expected || text(t[0]) != expected {
        return Err(bad("directory identity"));
    }
    let mut entries = vec![];
    for a in d.select(&sel("pre > a[href]")) {
        let href = a.value().attr("href").unwrap().to_owned();
        let tail = a
            .next_sibling()
            .and_then(|n| n.value().as_text())
            .map(|s| s.to_string())
            .unwrap_or_default();
        let size = re(r"^\s*[\dA-Za-z:-]+\s+[\d:]+\s+(\d+)\s*(?:\n|$)")
            .captures(&tail)
            .and_then(|c| c[1].parse().ok());
        entries.push(IndexEntry { href, size });
    }
    Ok(entries)
}
pub fn attach_source(f: &mut FileMetadata, id: &str, raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if !["https", "ftp"].contains(&url.scheme())
        || !["download.cncb.ac.cn", "download.big.ac.cn"].contains(&url.host_str().unwrap_or(""))
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    if url.path() != format!("/gsa-human/{id}/{}/{}", f.run, f.filename) {
        return false;
    }
    if !f.sources.iter().any(|s| s.url == raw) {
        f.sources.push(source(raw, "CNCB GSA-Human"));
    }
    true
}
pub fn detail_sources(id: &str, run: &str, body: &str, files: &mut [FileMetadata]) -> Result<()> {
    if challenge(body) {
        return Err(Error::Blocked);
    }
    let d = Html::parse_document(body);
    let crumbs: Vec<_> = d.select(&sel("ol.breadcrumb")).collect();
    if crumbs.len() != 1
        || !crumbs[0].select(&sel(".active")).any(|e| text(e) == run)
        || !crumbs[0].select(&sel("a[href]")).any(|e| {
            e.value()
                .attr("href")
                .and_then(|s| reqwest::Url::parse(HOME).unwrap().join(s).ok())
                .is_some_and(|u| u.as_str() == format!("{HOME}browse/{id}"))
                && text(e) == id
        })
    {
        return Err(bad("Run detail parent identity"));
    }
    let tables: Vec<_> = d
        .select(&sel("table"))
        .filter(|t| {
            t.select(&sel("th"))
                .any(|h| re(r"(?i)^(文件名(?:称)?|(?:Archived )?File ?name)$").is_match(&text(h)))
        })
        .collect();
    if tables.len() != 1 {
        return Err(bad("unique file table required"));
    }
    let headers: Vec<_> = tables[0].select(&sel("th")).map(text).collect();
    let ni = headers
        .iter()
        .position(|h| re(r"(?i)^(文件名(?:称)?|(?:Archived )?File ?name)$").is_match(h))
        .unwrap();
    let di = headers
        .iter()
        .position(|h| re(r"(?i)^(下载|Downloads?)$").is_match(h))
        .ok_or_else(|| bad("download column"))?;
    for row in tables[0].select(&sel("tr")) {
        let cells: Vec<_> = row.select(&sel("td")).collect();
        if cells.len() <= ni.max(di) {
            continue;
        }
        let name = text(cells[ni]);
        if let Some(f) = files
            .iter_mut()
            .find(|f| f.run == run && f.filename == name)
        {
            for a in cells[di].select(&sel("a[href]")) {
                attach_source(f, id, a.value().attr("href").unwrap());
            }
        }
    }
    Ok(())
}
pub fn attach_md5(id: &str, body: &str, files: &mut [FileMetadata]) -> Result<()> {
    let pattern = re(r"(?i)^([a-f\d]{32})\s+\*?/(HRA\d+)/(HRR\d+)/([\w.-]+)\s*$");
    for line in body.lines().filter(|s| !s.trim().is_empty()) {
        let c = pattern
            .captures(line)
            .ok_or_else(|| bad("malformed checksum manifest row"))?;
        if &c[2] != id {
            return Err(bad("foreign checksum project"));
        }
        if let Some(f) = files
            .iter_mut()
            .find(|f| f.run == c[3] && f.filename == c[4])
        {
            let md5 = c[1].to_lowercase();
            if f.md5.as_ref().is_some_and(|h| h != &md5) {
                return Err(bad("conflicting checksum"));
            }
            f.md5 = Some(md5);
        }
    }
    Ok(())
}
