use crate::{
    collections::manifest,
    parse::{file, source},
    Error, Manifest, Resolver, Result,
};
use calamine::{Reader, Xlsx};
use regex::Regex;
use reqwest::Url;
use scraper::{Html, Selector};
use std::collections::BTreeSet;
const ORIGIN: &str = "https://ngdc.cncb.ac.cn";
fn invalid() -> Error {
    Error::Schema("GSA public catalogue does not establish file identity".into())
}
fn select(s: &str) -> Selector {
    Selector::parse(s).unwrap()
}
fn links(html: &str) -> BTreeSet<Url> {
    let doc = Html::parse_document(html);
    let root = Url::parse(&format!("{ORIGIN}/gsa/")).unwrap();
    let base = doc
        .select(&select("base[href]"))
        .next()
        .and_then(|a| root.join(a.attr("href")?).ok())
        .unwrap_or(root);
    doc.select(&select("a[href]"))
        .filter_map(|a| base.join(a.attr("href")?).ok())
        .filter(|u| {
            u.username().is_empty()
                && u.password().is_none()
                && u.port().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
        })
        .collect()
}
fn official(link: &Url) -> bool {
    link.scheme() == "https" && link.host_str() == Some("ngdc.cncb.ac.cn")
}
fn archives(html: &str) -> BTreeSet<String> {
    let rx = Regex::new(r"^/gsa/browse/(CRA\d+)$").unwrap();
    links(html)
        .iter()
        .filter(|u| official(u))
        .filter_map(|u| rx.captures(u.path()).map(|c| c[1].to_owned()))
        .collect()
}
impl Resolver {
    pub(crate) async fn resolve_gsa(&self, id: &str) -> Result<Manifest> {
        let is_run = id.starts_with("CRR");
        let project = id.starts_with("PRJCA");
        let entry = if is_run {
            format!("{ORIGIN}/gsa/search?searchTerm={id}")
        } else if project {
            format!("{ORIGIN}/bioproject/browse/{id}")
        } else {
            format!("{ORIGIN}/gsa/browse/{id}")
        };
        let mut m = manifest(id, entry.clone());
        let mut detail_paths = BTreeSet::new();
        let cras = if is_run {
            let search = self.get(&entry).await?;
            let rx = Regex::new(&format!(r"^/gsa/browse/(CRA\d+)/{id}$")).unwrap();
            let mut hits: BTreeSet<_> = links(&search)
                .into_iter()
                .filter(|u| official(u) && rx.is_match(u.path()))
                .collect();
            let mut referer = entry.clone();
            if hits.is_empty() {
                let confirmed = Html::parse_document(&search)
                    .select(&select("#search[data-db='GSA']"))
                    .any(|a| a.attr("data-tip") == Some(id));
                let options = archives(&search);
                if !confirmed || options.len() != 1 {
                    return Err(invalid());
                }
                let cra = options.first().unwrap();
                let cra_url = format!("{ORIGIN}/gsa/browse/{cra}");
                let body = self.get_with_referer(&cra_url, &entry).await?;
                referer = cra_url;
                hits = links(&body)
                    .into_iter()
                    .filter(|u| official(u) && u.path() == format!("/gsa/browse/{cra}/{id}"))
                    .collect();
            }
            if hits.len() != 1 {
                return Err(invalid());
            }
            let u = hits.first().unwrap();
            let detail = self.get_with_referer(u.as_str(), &referer).await?;
            detail_paths = links(&detail)
                .into_iter()
                .filter(|u| u.scheme() == "https" && u.host_str() == Some("download.cncb.ac.cn"))
                .map(|u| u.path().to_owned())
                .collect();
            vec![rx.captures(u.path()).unwrap()[1].to_owned()]
        } else if project {
            let body = self
                .get_with_referer(&entry, &format!("{ORIGIN}/bioproject/browse/"))
                .await?;
            let cras = archives(&body);
            let text = Html::parse_document(&body)
                .root_element()
                .text()
                .collect::<String>();
            let n = Regex::new(r"GSA\s*\(\s*(\d+)\s*\)")
                .unwrap()
                .captures(&text)
                .and_then(|c| c[1].parse::<usize>().ok());
            if cras.is_empty() || cras.len() > 8 || n != Some(cras.len()) {
                return Err(invalid());
            }
            cras.into_iter().collect()
        } else {
            vec![id.into()]
        };
        for cra in cras {
            let page = format!("{ORIGIN}/gsa/browse/{cra}");
            let body = self
                .get_with_referer(&page, &format!("{ORIGIN}/gsa/browse/"))
                .await?;
            let confirmed = {
                let d = Html::parse_document(&body);
                d.select(&select("form[name='download']")).any(|f| {
                    f.select(&select("[name='dlAcession']"))
                        .any(|n| n.attr("value") == Some(cra.as_str()))
                        && f.select(&select("[name='type']"))
                            .any(|n| n.attr("value") == Some("3"))
                })
            };
            let mut workbook_ok = false;
            if confirmed && body.contains("/gsa/file/exportExcelFile") {
                let endpoint = format!("{ORIGIN}/gsa/file/exportExcelFile");
                let args = format!("type=3&dlAcession={cra}");
                let bytes_res = match self
                    .bytes(
                        self.client
                            .get(format!("{endpoint}?{args}"))
                            .header("Referer", &page),
                    )
                    .await
                {
                    Err(Error::Status(405)) | Err(Error::Denied { status: 405, .. }) => {
                        self.bytes(
                            self.client
                                .post(&endpoint)
                                .header("Referer", &page)
                                .header("Content-Type", "application/x-www-form-urlencoded")
                                .body(args),
                        )
                        .await
                    }
                    r => r,
                };
                if let Ok(bytes) = bytes_res {
                    let before = m.files.len();
                    if append_workbook(
                        &bytes,
                        &cra,
                        if is_run { Some(id) } else { None },
                        if project { Some(id) } else { None },
                        &detail_paths,
                        &mut m,
                    )
                    .is_ok()
                        && m.files.len() > before
                    {
                        workbook_ok = true;
                    }
                }
            }
            if !workbook_ok {
                // Single-request fallback via CNCB's authoritative root md5sum.txt
                // (e.g. https://download.cncb.ac.cn/gsa3/CRA002390/md5sum.txt).
                let archive_rx = Regex::new(&format!(r"^/(gsa\d*)/{cra}/?$")).unwrap();
                let archive_dir = links(&body)
                    .into_iter()
                    .find_map(|u| {
                        if matches!(
                            u.host_str(),
                            Some("download.cncb.ac.cn" | "download.big.ac.cn")
                        ) {
                            archive_rx.captures(u.path()).map(|c| c[1].to_owned())
                        } else {
                            None
                        }
                    });
                let Some(archive_seg) = archive_dir else {
                    return Err(invalid());
                };
                let md5_url = format!("https://download.cncb.ac.cn/{archive_seg}/{cra}/md5sum.txt");
                let md5_body = self.get(&md5_url).await?;
                append_cra_md5sum(
                    &md5_body,
                    &archive_seg,
                    &cra,
                    if is_run { Some(id) } else { None },
                    &mut m,
                )?;
            }
        }
        if m.files.is_empty() {
            return Err(invalid());
        }
        m.expected_files = Some(m.files.len());
        Ok(m)
    }
}
fn append_workbook(
    bytes: &[u8],
    cra: &str,
    selected: Option<&str>,
    project: Option<&str>,
    detail: &BTreeSet<String>,
    m: &mut Manifest,
) -> Result<()> {
    let mut book = Xlsx::new(std::io::Cursor::new(bytes)).map_err(|_| invalid())?;
    let filename = Regex::new(r"^([\w.-]+\.(?:fq|fastq)\.gz)\s+\((\d+) bytes\)$").unwrap();
    let identity = Regex::new(r"^CRR\d+$").unwrap();
    let archive = Regex::new(r"^gsa\d*$").unwrap();
    let mut runs: BTreeSet<_> = m.runs.iter().cloned().collect();
    for (_, sheet) in book.worksheets() {
        let mut rows = sheet.rows();
        let Some(header) = rows.next() else { continue };
        let columns: Vec<_> = header
            .iter()
            .map(|v| {
                v.to_string()
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect();
        if !columns.iter().any(|s| s == "Run data file type") {
            continue;
        }
        for row in rows {
            let get = |s: &str| {
                columns
                    .iter()
                    .position(|v| v == s)
                    .and_then(|i| row.get(i))
                    .map(ToString::to_string)
                    .unwrap_or_default()
            };
            let run = get("Accession");
            if selected.is_some_and(|id| id != run) {
                continue;
            }
            if !identity.is_match(&run)
                || project.is_some_and(|p| p != get("BioProject accession"))
                || !runs.insert(run.clone())
            {
                return Err(invalid());
            }
            m.runs.push(run.clone());
            if !get("Run data file type").eq_ignore_ascii_case("fastq") {
                m.partial = true;
                continue;
            }
            let mut group = vec![];
            for i in 1..=3 {
                let raw = get(&format!("Read filename {i}"));
                if raw.is_empty() {
                    continue;
                }
                let cap = filename.captures(&raw).ok_or_else(invalid)?;
                let name = &cap[1];
                let checksum = get(&format!("Read file{i} MD5"));
                let parsed =
                    Url::parse(&get(&format!("DownLoad Read file{i}"))).map_err(|_| invalid())?;
                let parts: Vec<_> = parsed.path().trim_start_matches('/').split('/').collect();
                if !matches!(parsed.scheme(), "https" | "ftp")
                    || !matches!(
                        parsed.host_str(),
                        Some("download.cncb.ac.cn" | "download.big.ac.cn")
                    )
                    || parsed.port().is_some()
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                    || parsed.query().is_some()
                    || parsed.fragment().is_some()
                    || parts.len() != 4
                    || !archive.is_match(parts[0])
                    || parts[1] != cra
                    || parts[2] != run
                    || parts[3] != name
                    || selected.is_some() && !detail.contains(parsed.path())
                    || checksum.len() != 32
                    || !checksum.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err(invalid());
                }
                let mut f = file(&run, name, "CNCB GSA");
                f.size = Some(cap[2].parse().map_err(|_| invalid())?);
                f.md5 = Some(checksum.to_ascii_lowercase());
                let mut src = source(
                    &format!("https://download.cncb.ac.cn{}", parsed.path()),
                    "CNCB GSA",
                );
                src.pending = false;
                src.available = true;
                f.sources.push(src);
                group.push(f);
            }
            if group.is_empty()
                || group.iter().any(|f| f.mate.is_some())
                    && ![1, 2]
                        .iter()
                        .all(|n| group.iter().any(|f| f.mate == Some(*n)))
            {
                m.partial = true;
                continue;
            }
            m.files.extend(group);
        }
    }
    Ok(())
}

fn append_cra_md5sum(
    body: &str,
    archive_seg: &str,
    cra: &str,
    selected: Option<&str>,
    m: &mut Manifest,
) -> Result<()> {
    let rx = Regex::new(r"(?i)^([a-f\d]{32})\s+\*?/?(CRA\d+)/(CRR\d+)/([\w.-]+)\s*$").unwrap();
    let mut seen_runs: BTreeSet<_> = m.runs.iter().cloned().collect();
    let mut seen_files = BTreeSet::new();
    for line in body.lines().filter(|s| !s.trim().is_empty()) {
        let Some(c) = rx.captures(line.trim()) else {
            continue;
        };
        if !c[2].eq_ignore_ascii_case(cra) {
            continue;
        }
        let run = c[3].to_uppercase();
        if selected.is_some_and(|want| want != run) {
            continue;
        }
        let name = c[4].to_owned();
        if !seen_files.insert((run.clone(), name.clone())) {
            continue;
        }
        if seen_runs.insert(run.clone()) {
            m.runs.push(run.clone());
        }
        let mut f = file(&run, &name, "CNCB GSA");
        f.md5 = Some(c[1].to_ascii_lowercase());
        let mut src = source(
            &format!("https://download.cncb.ac.cn/{archive_seg}/{cra}/{run}/{name}"),
            "CNCB GSA",
        );
        src.pending = false;
        src.available = true;
        f.sources.push(src);
        m.files.push(f);
    }
    Ok(())
}
