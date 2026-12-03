use source_resolver::{parse::*, Access};

#[test]
fn challenge_signals_not_normal_script_names() {
    assert!(!challenge(
        "<html><script src='captcha.js'></script></html>"
    ));
    assert!(challenge(r#"{"code":403,"message":"Forbidden"}"#));
    assert!(challenge("<html><title>SecurityCheck</title></html>"));
}

#[test]
fn shared_wrong_r2_ftp_never_attaches_to_r2() {
    let id = "HRA006275";
    let run = "HRR1476867";
    let mut files = vec![
        file(run, &format!("{run}_f1.fq.gz"), "CNCB"),
        file(run, &format!("{run}_r2.fq.gz"), "CNCB"),
    ];
    let html = format!(
        r#"<html><ol class="breadcrumb"><li><a href="{HOME}browse/{id}">{id}</a></li><li class="active">{run}</li></ol><table><tr><th>文件名称</th><th>下载</th></tr><tr><td>{run}_f1.fq.gz</td><td><a href="ftp://download.big.ac.cn/gsa-human/{id}/{run}/{run}_f1.fq.gz">FTP</a></td></tr><tr><td>{run}_r2.fq.gz</td><td><a href="https://download.cncb.ac.cn/gsa-human/{id}/{run}/{run}_r2.fq.gz">HTTPS</a><a href="ftp://download.big.ac.cn/gsa-human/{id}/{run}/{run}_f1.fq.gz">wrong FTP</a></td></tr></table></html>"#
    );
    detail_sources(id, run, &html, &mut files).unwrap();
    assert_eq!(files[1].sources.len(), 1);
    assert_eq!(files[1].sources[0].protocol, "https");
    assert_eq!(files[0].sources.len(), 1);
    assert!(detail_sources("HRA000001", run, &html, &mut files).is_err());
}
#[test]
fn forty_four_rows_sizes_hashes_and_pending_are_preserved() {
    // Existing Pro synthetic 22x2 scenario; sizes and repeated hashes are MOCK, not live measurements.
    let id = "HRA006275";
    let rows:Vec<_>=(0..22).flat_map(|i|["f1","r2"].map(move |mate|serde_json::json!({"runAcc":format!("HRR{}",1476867+i),"studyAcc":id,"runFileName":format!("HRR{}_{mate}.fq.gz",1476867+i)}))).collect();
    let mut files = vec![];
    for (i, chunk) in rows.chunks(20).enumerate() {
        let body = serde_json::json!({"accession":id,"pageNo":i+1,"pageSize":20,"totalCount":44,"runViews":chunk});
        let (count, page) = hra_page(id, &body.to_string(), i + 1).unwrap();
        assert_eq!(count, 44);
        files.extend(page);
    }
    let md5 = files
        .iter()
        .map(|f| {
            format!(
                "2a7750a8a521d75f64d940d3cf32e7f1  /{id}/{}/{}",
                f.run, f.filename
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    attach_md5(id, &md5, &mut files).unwrap();
    for f in &mut files {
        let path = format!("/gsa-human/{id}/{}/", f.run);
        let html=format!("<html><title>Index of {path}</title><h1>Index of {path}</h1><pre><a href=\"{}\">file</a> 21-Nov-2026 10:31 128\n</pre></html>",f.filename);
        let list = directory(&html, &path).unwrap();
        assert_eq!(list.len(), 1);
        f.size = list[0].size;
        assert!(attach_source(
            f,
            id,
            &format!("https://download.cncb.ac.cn{path}{}", f.filename)
        ));
    }
    assert_eq!(files.len(), 44);
    assert!(files.iter().all(|f| f.size == Some(128)
        && f.md5.is_some()
        && f.sources.len() == 1
        && f.sources[0].pending
        && !f.sources[0].available));
    assert!(attach_md5(
        id,
        &md5.replace(
            "2a7750a8a521d75f64d940d3cf32e7f1",
            "00000000000000000000000000000000"
        ),
        &mut files
    )
    .is_err());
}
#[test]
fn unknown_lengths_and_missing_manifest_are_not_zero_or_available() {
    let path = "/gsa-human/HRA006275/HRR1476867/";
    let html=format!("<html><title>Index of {path}</title><h1>Index of {path}</h1><pre><a href=\"a.fq.gz\">a</a> 21-Nov-2026 10:31 -\n</pre></html>");
    assert_eq!(directory(&html, path).unwrap()[0].size, None);
    assert!(directory(&html, "/wrong/").is_err());
    assert!(hra_access(
        "HRA006275",
        &landing("HRA006275", "Open access").replace(
            "https://download.cncb.ac.cn/gsa-human/HRA006275",
            "https://evil.test"
        )
    )
    .is_ok_and(|a| a == Access::Unavailable));
}

fn landing(id: &str, access: &str) -> String {
    format!(
        r#"<html><input id="idacc" value="{id}"><div class="col-md-2"><b>Data Accessibility:</b></div><div>{access}</div><div class="panel"><div class="panel-heading">Dataset Download</div><a href="https://download.cncb.ac.cn/gsa-human/{id}">HTTPS</a></div></html>"#
    )
}
#[test]
fn bound_access_not_page_keywords() {
    assert_eq!(
        hra_access("HRA006275", &landing("HRA006275", "Open access")).unwrap(),
        Access::Public
    );
    assert_eq!(
        hra_access("HRA014809", &landing("HRA014809", "Controlled access")).unwrap(),
        Access::Controlled
    );
    assert_eq!(
        hra_access("HRA006275", &landing("HRA006275", "Pending")).unwrap(),
        Access::Unknown
    );
    assert_eq!(
        hra_access("HRA006275", &landing("HRA006275", "Withdrawn")).unwrap(),
        Access::Withdrawn
    );
    assert!(hra_access("HRA006275", &landing("HRA014809", "Open access")).is_err());
    assert!(hra_access(
        "HRA006275",
        "<html><title>SecurityCheck</title>Verifying your browser</html>"
    )
    .is_err());
}
#[test]
fn ena_exact_metadata_pending_sources() {
    let body = r#"[{"run_accession":"SRR390728","library_layout":"PAIRED","fastq_ftp":"ftp.sra.ebi.ac.uk/vol1/fastq/SRR390/SRR390728/SRR390728_1.fastq.gz;ftp.sra.ebi.ac.uk/vol1/fastq/SRR390/SRR390728/SRR390728_2.fastq.gz","fastq_bytes":"101304405;102","fastq_md5":"a04ed1f37028cda9486eec9726237796;00000000000000000000000000000000"}]"#;
    let files = ena_report("SRR390728", body).unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0].size, Some(101304405));
    assert_eq!(files[1].mate, Some(2));
    assert_eq!(files[0].sources.len(), 1);
    assert!(files[0].sources[0].url.starts_with("http://ftp.sra.ebi.ac.uk/"));
    assert!(files
        .iter()
        .flat_map(|f| &f.sources)
        .all(|s| s.pending && !s.available));
    assert!(ena_report("SRR390729", body).is_err());
    assert!(ena_report("SRR390728", &body.replace("101304405;102", "101304405")).is_err());
    assert!(ena_report("SRR390728", &body.replace("ftp.sra.ebi.ac.uk", "evil.test")).is_err());
}
#[test]
fn file_count_not_run_count() {
    let json = r#"{"accession":"HRA006275","pageNo":1,"pageSize":20,"totalCount":2,"runViews":[{"runAcc":"HRR1476867","studyAcc":"HRA006275","runFileName":"HRR1476867_f1.fq.gz"},{"runAcc":"HRR1476867","studyAcc":"HRA006275","runFileName":"HRR1476867_r2.fq.gz"}]}"#;
    let (n, files) = hra_page("HRA006275", json, 1).unwrap();
    assert_eq!(n, 2);
    assert_eq!(files.len(), 2);
    assert!(files.iter().all(|f| f.sources.is_empty()));
    assert!(hra_page(
        "HRA006275",
        &json.replace("\"totalCount\":2", "\"totalCount\":3"),
        1
    )
    .is_err());
    assert!(hra_page("HRA006275", json, 2).is_err());
}
