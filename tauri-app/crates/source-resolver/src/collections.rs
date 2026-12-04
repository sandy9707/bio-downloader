use crate::{
    parse::{ena_report, file, is_run, source},
    Access, Error, Manifest, Resolver, Result,
};
use scraper::{Html, Selector};
use serde_json::Value;
use std::collections::HashSet;

fn bad() -> Error {
    Error::Schema("collection identity or metadata".into())
}
pub(crate) fn digits(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix)
        .is_some_and(|n| !n.is_empty() && n.len() <= 16 && n.bytes().all(|b| b.is_ascii_digit()))
}
pub(crate) fn manifest(id: &str, url: String) -> Manifest {
    Manifest {
        remaining_runs: Vec::new(),
        accession: id.into(),
        official_url: url,
        access: Access::Public,
        application_url: None,
        runs: vec![],
        files: vec![],
        expected_files: None,
        partial: false,
        warnings: vec![],
    }
}
fn safe_name(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s
            .chars()
            .any(|c| c.is_control() || r#"/\:<>"|?*"#.contains(c))
}
pub(crate) fn classify(id: &str) -> bool {
    [
        "PRJNA", "PRJEB", "PRJDB", "SRP", "ERP", "DRP", "SRS", "ERS", "DRS", "SRX", "ERX", "DRX",
        "SAMN", "SAMD", "SAMEA",
    ]
    .iter()
    .any(|p| digits(id, p))
}
impl Resolver {
    pub(crate) async fn resolve_collection(&self, id: &str) -> Result<Option<Manifest>> {
        if ["CRA", "CRR", "PRJCA"]
            .iter()
            .any(|prefix| digits(id, prefix))
        {
            return self.resolve_gsa(id).await.map(Some);
        }
        if let Some(run) = id.strip_prefix("RAW").filter(|r| is_run(r)) {
            let mut m = manifest(run, format!("https://www.ncbi.nlm.nih.gov/sra/{run}"));
            let url = format!("https://sra-pub-run-odp.s3.amazonaws.com/sra/{run}/{run}");
            let response = self.client.head(&url).send().await?;
            if !response.status().is_success() {
                return Err(Error::Status(response.status().as_u16()));
            }
            let mut f = file(run, &format!("{run}.sra"), "NCBI SRA");
            f.size = response
                .headers()
                .get("content-length")
                .and_then(|v| v.to_str().ok()?.parse().ok());
            let mut src = source(&url, "NCBI SRA");
            src.available = true;
            src.pending = false;
            f.sources.push(src);
            m.runs.push(run.into());
            m.files.push(f);
            m.expected_files = Some(1);
            return Ok(Some(m));
        }
        if classify(id) {
            let mut m = manifest(id, format!("https://www.ebi.ac.uk/ena/browser/view/{id}"));
            let fields="run_accession,study_accession,secondary_study_accession,sample_accession,secondary_sample_accession,experiment_accession,library_layout,fastq_ftp,fastq_md5,fastq_bytes";
            let raw=self.get(&format!("https://www.ebi.ac.uk/ena/portal/api/filereport?accession={id}&result=read_run&fields={fields}&format=json&limit=1001")).await?;
            read_ena_collection(&mut m, &raw)?;
            if m.runs.len() == 1000 {
                let url=format!("https://www.ebi.ac.uk/ena/portal/api/filereport?accession={id}&result=read_run&fields=run_accession&format=tsv&limit=0");
                let index = self.get(&url).await?;
                let mut lines = index.lines();
                if lines.next() != Some("run_accession") {
                    return Err(bad());
                }
                let mut unseen = std::collections::BTreeSet::new();
                for run in lines {
                    if !is_run(run) || !unseen.insert(run.to_owned()) {
                        return Err(bad());
                    }
                }
                for run in &m.runs {
                    if !unseen.remove(run) {
                        return Err(bad());
                    }
                }
                m.remaining_runs = unseen.into_iter().collect();
            }
            return Ok(Some(m));
        }
        if digits(id, "GSE") {
            let serial = &id[3..];
            let bucket = format!("GSE{}nnn", &serial[..serial.len().saturating_sub(3)]);
            let mut m = manifest(
                id,
                format!("https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc={id}"),
            );
            let mut seen = HashSet::new();
            let matrix_base = format!("https://ftp.ncbi.nlm.nih.gov/geo/series/{bucket}/{id}/matrix/");
            let suppl_base = format!("https://ftp.ncbi.nlm.nih.gov/geo/series/{bucket}/{id}/suppl/");
            let (matrix_res, suppl_res) = tokio::join!(self.get(&matrix_base), self.get(&suppl_base));
            let mut any_dir_ok = false;
            for (sub, label, base, res) in [
                ("matrix", "NCBI GEO (Matrix)", matrix_base, matrix_res),
                ("suppl", "NCBI GEO (Suppl)", suppl_base, suppl_res),
            ] {
                let Ok(body) = res else { continue; };
                let document = Html::parse_document(&body);
                let heading = Selector::parse("h1").unwrap();
                let exact = format!("Index of /geo/series/{bucket}/{id}/{sub}");
                if !document
                    .select(&heading)
                    .any(|h| h.text().collect::<String>().trim().trim_end_matches('/') == exact)
                {
                    continue;
                }
                any_dir_ok = true;
                for a in document.select(&Selector::parse("a[href]").unwrap()) {
                    let href = a.value().attr("href").unwrap();
                    if !safe_name(href)
                        || href.eq_ignore_ascii_case("filelist.txt")
                        || href.contains('%')
                        || !seen.insert(href.to_owned())
                    {
                        continue;
                    }
                    let mut f = file(id, href, "GEO");
                    f.sources.push(source(&format!("{base}{href}"), label));
                    m.files.push(f);
                }
            }
            if !any_dir_ok {
                return Err(bad());
            }
            m.expected_files = Some(m.files.len());
            return Ok(Some(m));
        }
        if digits(id, "GPL") {
            let serial = &id[3..];
            let bucket = format!("GPL{}nnn", &serial[..serial.len().saturating_sub(3)]);
            let mut m = manifest(
                id,
                format!("https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc={id}"),
            );
            let mut seen = HashSet::new();
            let annot_base = format!("https://ftp.ncbi.nlm.nih.gov/geo/platforms/{bucket}/{id}/annot/");
            let suppl_base = format!("https://ftp.ncbi.nlm.nih.gov/geo/platforms/{bucket}/{id}/suppl/");
            let quick_url = format!(
                "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc={id}&targ=self&form=text&view=quick"
            );
            let (annot_res, suppl_res, quick_res) =
                tokio::join!(self.get(&annot_base), self.get(&suppl_base), self.get(&quick_url));
            for (sub, label, base, res) in [
                ("annot", "NCBI GEO (Annot)", annot_base, annot_res),
                ("suppl", "NCBI GEO (Suppl)", suppl_base, suppl_res),
            ] {
                let Ok(body) = res else { continue; };
                let document = Html::parse_document(&body);
                let heading = Selector::parse("h1").unwrap();
                let exact = format!("Index of /geo/platforms/{bucket}/{id}/{sub}");
                if !document
                    .select(&heading)
                    .any(|h| h.text().collect::<String>().trim().trim_end_matches('/') == exact)
                {
                    continue;
                }
                for a in document.select(&Selector::parse("a[href]").unwrap()) {
                    let href = a.value().attr("href").unwrap();
                    if !safe_name(href)
                        || href.eq_ignore_ascii_case("filelist.txt")
                        || href.contains('%')
                        || !seen.insert(href.to_owned())
                    {
                        continue;
                    }
                    let mut f = file(id, href, "GEO");
                    f.sources.push(source(&format!("{base}{href}"), label));
                    m.files.push(f);
                }
            }
            let has_platform = quick_res
                .map(|txt| txt.contains(&format!("^PLATFORM = {id}")))
                .unwrap_or(false);
            if has_platform || !m.files.is_empty() {
                let table_name = format!("{id}_table.txt");
                if seen.insert(table_name.clone()) {
                    let table_url = format!(
                        "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc={id}&targ=self&form=text&view=data"
                    );
                    let mut f = file(id, &table_name, "GEO");
                    f.sources.push(source(&table_url, "NCBI GEO (Table)"));
                    m.files.push(f);
                }
            }
            if m.files.is_empty() {
                return Err(bad());
            }
            m.expected_files = Some(m.files.len());
            return Ok(Some(m));
        }
        if digits(id, "GSM") {
            let serial = &id[3..];
            let bucket = format!("GSM{}nnn", &serial[..serial.len().saturating_sub(3)]);
            let mut m = manifest(
                id,
                format!("https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc={id}"),
            );
            let mut seen = HashSet::new();
            let base = format!("https://ftp.ncbi.nlm.nih.gov/geo/samples/{bucket}/{id}/suppl/");
            let quick_url = format!(
                "https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc={id}&targ=self&form=text&view=quick"
            );
            let (suppl_res, quick_res) = tokio::join!(self.get(&base), self.get(&quick_url));
            if let Ok(body) = suppl_res {
                let document = Html::parse_document(&body);
                let heading = Selector::parse("h1").unwrap();
                let exact = format!("Index of /geo/samples/{bucket}/{id}/suppl");
                if document
                    .select(&heading)
                    .any(|h| h.text().collect::<String>().trim().trim_end_matches('/') == exact)
                {
                    for a in document.select(&Selector::parse("a[href]").unwrap()) {
                        let href = a.value().attr("href").unwrap();
                        if !safe_name(href)
                            || href.eq_ignore_ascii_case("filelist.txt")
                            || href.contains('%')
                            || !seen.insert(href.to_owned())
                        {
                            continue;
                        }
                        let mut f = file(id, href, "GEO");
                        f.sources.push(source(&format!("{base}{href}"), "NCBI GEO (Sample)"));
                        m.files.push(f);
                    }
                }
            }
            if let Ok(quick) = quick_res {
                let linked_id = quick
                    .split(|c: char| !c.is_ascii_alphanumeric())
                    .find(|tok| {
                        ["SRX", "ERX", "DRX", "SRR", "ERR", "DRR", "SAMN", "SAMEA", "SAMD"]
                            .iter()
                            .any(|p| digits(tok, p))
                    })
                    .map(str::to_owned);
                if let Some(rel) = linked_id {
                    if is_run(&rel) {
                        if !m.runs.contains(&rel) {
                            m.runs.push(rel);
                        }
                    } else if let Ok(linked_manifest) =
                        crate::sources::insdc::resolve_project_runs(self, &rel).await
                    {
                        for run in linked_manifest.runs {
                            if !m.runs.contains(&run) {
                                m.runs.push(run);
                            }
                        }
                    }
                }
            }
            if m.files.is_empty() && m.runs.is_empty() {
                return Err(bad());
            }
            m.expected_files = Some(m.files.len());
            return Ok(Some(m));
        }
        if digits(id, "ZENODO") {
            let n = &id[6..];
            let body = self
                .get(&format!("https://zenodo.org/api/records/{n}"))
                .await?;
            let v: Value = serde_json::from_str(&body).map_err(|_| bad())?;
            if v["id"].as_u64().map(|x| x.to_string()).as_deref() != Some(n) {
                return Err(bad());
            }
            let mut m = manifest(id, format!("https://zenodo.org/records/{n}"));
            if v["metadata"]["access_right"].as_str() != Some("open") {
                m.access = Access::Unknown;
                return Ok(Some(m));
            }
            for row in v["files"].as_array().ok_or_else(bad)? {
                let name = row["key"].as_str().ok_or_else(bad)?;
                if !safe_name(name) {
                    return Err(bad());
                }
                let mut url =
                    reqwest::Url::parse(&format!("https://zenodo.org/api/records/{n}/files/"))
                        .unwrap();
                url.path_segments_mut()
                    .unwrap()
                    .pop_if_empty()
                    .push(name)
                    .push("content");
                let mut f = file(id, name, "Zenodo");
                f.sources.push(source(url.as_str(), "Zenodo"));
                f.size = row["size"].as_u64();
                f.md5 = row["checksum"]
                    .as_str()
                    .and_then(|s| s.strip_prefix("md5:"))
                    .filter(|s| s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit()))
                    .map(str::to_owned);
                m.files.push(f);
            }
            m.expected_files = Some(m.files.len());
            return Ok(Some(m));
        }
        Ok(None)
    }
}
fn read_ena_collection(m: &mut Manifest, body: &str) -> Result<()> {
    let rows: Vec<Value> = serde_json::from_str(body).map_err(|_| bad())?;
    let mut seen = HashSet::new();
    for row in rows.iter().take(1000) {
        let run = row["run_accession"]
            .as_str()
            .filter(|s| is_run(s))
            .ok_or_else(bad)?;
        if ![
            "study_accession",
            "secondary_study_accession",
            "sample_accession",
            "secondary_sample_accession",
            "experiment_accession",
        ]
        .iter()
        .any(|k| row[k].as_str() == Some(&m.accession))
            || !seen.insert(run)
        {
            return Err(bad());
        }
        let files = ena_report(run, &format!("[{row}]"))?;
        if files.is_empty() {
            m.partial = true;
        }
        m.files.extend(files);
        m.runs.push(run.into());
    }
    if rows.len() > 1000 {
        m.partial = true;
        m.warnings
            .push("已读取首批 1000 个 Run，可继续读取其余文件".into());
    }
    if !m.partial {
        m.expected_files = Some(m.files.len());
    } else {
        m.warnings
            .push("部分 Run 尚无可用 FASTQ 或清单已截断".into());
    }
    Ok(())
}
