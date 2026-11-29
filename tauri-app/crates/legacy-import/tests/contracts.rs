use legacy_import::*;
use serde_json::{json, Value};
use std::fs;

fn history() -> Value {
    json!({"version":2,"revision":null,"completed":[],"failed":[],"active":[],"extraction":[]})
}
fn parse(s: Value, h: Value) -> Result<ValidatedLegacy, ImportError> {
    parse_legacy(
        LegacyBytes {
            settings: &serde_json::to_vec(&s).unwrap(),
            history: &serde_json::to_vec(&h).unwrap(),
        },
        Limits::default(),
    )
}
fn fixture() -> (tempfile::TempDir, ExplicitSource, DestinationRoot) {
    let t = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(t.path()).unwrap();
    fs::create_dir(root.join("old")).unwrap();
    fs::create_dir(root.join("new")).unwrap();
    fs::write(root.join("old/settings.json"), b"{}").unwrap();
    fs::write(
        root.join("old/transfers.json"),
        serde_json::to_vec(&history()).unwrap(),
    )
    .unwrap();
    let s = ExplicitSource::new(root.join("old"));
    // Synthetic fixture only; the test runner is responsible for trusted temp ACLs.
    let d = DestinationRoot::assume_trusted_local_ntfs_roots(root.join("new"));
    (t, s, d)
}
fn confirm(p: &ImportPreview) -> ExplicitConfirmation {
    ExplicitConfirmation {
        plan_digest: p.plan_digest(),
        acknowledge_history_only: true,
        acknowledge_no_auto_resume: true,
        acknowledge_relogin: true,
        acknowledge_settings_display_only: true,
        source_application_stopped: true,
        ack_local_labels: false,
        ack_windows_directory_durability: true, // synthetic tests, not product consent
    }
}
#[test]
fn m01_baseline() {
    let h = history();
    let before = h.clone();
    let v = parse(
        json!({"deepIntegrityCheck":true,"maxConcurrent":3}),
        h.clone(),
    )
    .unwrap();
    assert_eq!(h, before);
    let p = project_display(&v);
    assert!(p.records.is_empty());
    assert_eq!(p.settings.max_concurrent, Some(3));
}
#[test]
fn m02_revision() {
    let mut h = history();
    h["revision"] = json!("67e55044-10b1-426f-9247-bb680e5fe0c8");
    assert!(parse(json!({}), h.clone()).is_ok());
    h["revision"] = json!("secret-invalid");
    assert!(parse(json!({}), h).is_err());
}
#[test]
fn m03_versions() {
    for v in [json!(99), json!(-1), json!("2"), Value::Null] {
        let mut h = history();
        h["version"] = v;
        assert!(parse(json!({}), h).is_err());
    }
}
#[test]
fn m04_syntax_duplicates_utf8() {
    for bytes in [
        b"{\"version\":2,\"version\":2}".as_slice(),
        b"{\n bad\n}",
        b"{",
        &[255],
    ] {
        let e = parse_legacy(
            LegacyBytes {
                settings: b"{}",
                history: bytes,
            },
            Limits::default(),
        )
        .unwrap_err();
        assert!(!format!("{e:?}").contains("bad"));
    }
}
#[test]
fn m05_bad_rows_sizes() {
    for row in [
        Value::Null,
        json!(42),
        json!([]),
        json!({}),
        json!({"name":"x","size":1.2}),
        json!({"name":"x","size":-1}),
        json!({"name":"x","size":9007199254740992u64}),
    ] {
        let mut h = history();
        h["completed"] = json!([row]);
        assert!(parse(json!({}), h).is_err());
    }
}
#[test]
fn m06_no_backup_fallback() {
    let (t, s, d) = fixture();
    fs::write(
        t.path().join("old/transfers.json.bak"),
        serde_json::to_vec(&history()).unwrap(),
    )
    .unwrap();
    fs::write(t.path().join("old/transfers.json.tmp"), b"{}").unwrap();
    fs::write(t.path().join("old/transfers.json"), b"broken").unwrap();
    assert!(preview_import(&s, &d, Limits::default()).is_err());
}
#[test]
fn m07_active_stopped() {
    let mut h = history();
    h["active"] = json!([{"name":"x","status":"running","runtimeInstanceId":"private"},{"name":"x","status":"queued"},{"name":"x","status":"retry"},{"name":"x","status":"paused"}]);
    h["extraction"] = json!([{"name":"x"}]);
    let p = project_display(&parse(json!({}), h).unwrap());
    assert_eq!(p.records.len(), 5);
    assert!(p.records.iter().all(|r| r.stopped
        && r.requires_human_confirmation
        && r.resume_capability == "unsupported"));
}
#[test]
fn m08_completion_not_verified() {
    let mut h = history();
    h["completed"] =
        json!([{"name":"x","verification":"verified"},{"name":"y","verification":"mismatch"}]);
    let p = project_display(&parse(json!({}), h).unwrap());
    assert_eq!(
        p.records[0].verification_label,
        "legacy_verified_current_unchecked"
    );
    assert_eq!(
        p.records[1].verification_label,
        "legacy_mismatch_current_unchecked"
    );
}
#[test]
fn m09_duplicate_identity() {
    let mut h = history();
    h["completed"] = json!([{"name":"same","url":"https://example.invalid/a","originalIndex":1,"fileObj":{"sourceName":"renamed"}},{"name":"same","url":"https://example.invalid/b","originalIndex":1}]);
    let p = project_display(&parse(json!({}), h).unwrap());
    assert_ne!(p.records[0].row_id, p.records[1].row_id);
}
#[test]
fn m10_secret_redaction() {
    let s = json!({"token":"SECRET_SENTINEL","Cookie":"SECRET_SENTINEL","ssh":"SECRET_SENTINEL","pluginPath":"SECRET_SENTINEL"});
    let v = parse(s, history()).unwrap();
    assert!(!format!("{v:?} {:?}", project_display(&v)).contains("SECRET_SENTINEL"));
    let e = parse(json!({"SECRET_SENTINEL":"SECRET_SENTINEL"}), history()).unwrap_err();
    assert!(!format!("{e:?}").contains("SECRET_SENTINEL"));
}
#[test]
fn m11_urls_errors_never_output() {
    let mut h = history();
    h["failed"] = json!([{"name":"SECRET_SENTINEL","url":"https://user:SECRET_SENTINEL@example.invalid/SECRET_SENTINEL?q=SECRET_SENTINEL#SECRET_SENTINEL","failedReason":"SECRET_SENTINEL","fileObj":{"url":"SECRET_SENTINEL"}}]);
    let p = project_display(&parse(json!({}), h).unwrap());
    assert!(!serde_json::to_string(&p)
        .unwrap()
        .contains("SECRET_SENTINEL"));
}
#[test]
fn m12_modes() {
    let mut h = history();
    h["active"] = json!([{"name":"x","networkMode":"direct"},{"name":"x","networkMode":"accelerated"},{"name":"x"}]);
    let p = project_display(&parse(json!({}), h.clone()).unwrap());
    assert_eq!(
        p.records
            .iter()
            .map(|r| r.network_mode_label.as_str())
            .collect::<Vec<_>>(),
        vec![
            "direct_no_accelerated_charge",
            "accelerated_not_executable",
            "unknown_not_executable"
        ]
    );
    h["active"][0]["fileObj"] = json!({"networkMode":"accelerated"});
    assert!(parse(json!({}), h).is_err());
}
#[test]
fn m13_sidecars_untouched() {
    let (t, s, d) = fixture();
    for n in ["x.aria2", "x.st", "x.biodl-part", "x.biodl-journal"] {
        fs::write(t.path().join("old").join(n), b"unchanged").unwrap();
    }
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
    for n in ["x.aria2", "x.st", "x.biodl-part", "x.biodl-journal"] {
        assert_eq!(
            fs::read(t.path().join("old").join(n)).unwrap(),
            b"unchanged"
        );
    }
}
#[test]
fn m14_malformed_journal_untouched() {
    let (t, s, d) = fixture();
    let path = t.path().join("old/x.biodl-journal");
    fs::write(&path, b"bad line\nno newline").unwrap();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"bad line\nno newline");
}
#[test]
fn m15_isolation() {
    let (t, s, _) = fixture();
    for path in [t.path().to_path_buf(), t.path().join("old")] {
        assert!(preview_import(&s, &DestinationRoot::new(path), Limits::default()).is_err());
    }
}
#[test]
fn m16_stale_confirmation() {
    let (t, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    let mut c = confirm(&p);
    c.plan_digest = "wrong".into();
    assert!(commit_copy_only(&p, c, &s, &d).is_err());
    fs::write(
        t.path().join("old/settings.json"),
        b"{\"deepIntegrityCheck\":true}",
    )
    .unwrap();
    assert_eq!(
        commit_copy_only(&p, confirm(&p), &s, &d).unwrap_err(),
        ImportError::SourceChanged
    );
    assert!(list_imported_history(&d).unwrap().is_empty());
}
#[test]
fn m17_idempotency_and_race() {
    let (_t, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    std::thread::scope(|scope| {
        let a = scope.spawn(|| commit_copy_only(&p, confirm(&p), &s, &d));
        let b = scope.spawn(|| commit_copy_only(&p, confirm(&p), &s, &d));
        assert_eq!(
            a.join().unwrap().unwrap().import_id,
            b.join().unwrap().unwrap().import_id
        );
    });
    assert_eq!(list_imported_history(&d).unwrap().len(), 1);
}
#[test]
fn m18_incomplete_ignored_conflict_not_overwritten() {
    let (t, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    let root = t.path().join("new/legacy-imports");
    fs::create_dir(&root).unwrap();
    fs::create_dir(root.join(".staging-00000000-0000-4000-8000-000000000000")).unwrap();
    assert!(list_imported_history(&d).unwrap().is_empty());
    fs::create_dir(root.join(p.import_id())).unwrap();
    assert!(commit_copy_only(&p, confirm(&p), &s, &d).is_err());
    assert!(fs::read_dir(root.join(p.import_id()))
        .unwrap()
        .next()
        .is_none());
}
#[test]
fn m19_inert_paths_and_names() {
    let mut h = history();
    h["completed"] = json!([{"name":"<b>name</b>","folder":"../escape","savePath":"C:\\fake\\x"}]);
    let p = project_display(&parse(json!({"defaultDir":"\\\\fake\\share"}), h.clone()).unwrap());
    assert_eq!(
        p.records[0].destination_display,
        "omitted_requires_confirmation"
    );
    h["completed"][0]["name"] = json!("bad\nname");
    assert!(parse(json!({}), h).is_err());
}
#[test]
fn m20_missing_and_existing_settings() {
    let (t, s, d) = fixture();
    fs::write(t.path().join("new/settings.json"), b"keep").unwrap();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
    assert_eq!(
        fs::read(t.path().join("new/settings.json")).unwrap(),
        b"keep"
    );
    fs::remove_file(t.path().join("old/transfers.json")).unwrap();
    assert!(preview_import(&s, &d, Limits::default()).is_err());
}
#[test]
fn m21_unknown_limits_and_future() {
    assert!(parse(json!({"downloadEngineSchema":99}), history()).is_err());
    let mut h = history();
    h["active"] = json!([{"name":"x","unknown-secret":"secret"}]);
    assert!(parse(json!({}), h).is_err());
    assert_eq!(
        project_display(&parse(json!({"maxConcurrent":9999}), history()).unwrap())
            .settings
            .max_concurrent,
        Some(9999)
    );
    let bytes = serde_json::to_vec(&history()).unwrap();
    for limits in [
        Limits {
            history_bytes: 1,
            ..Limits::default()
        },
        Limits {
            lines: 1,
            ..Limits::default()
        },
        Limits {
            depth: 1,
            ..Limits::default()
        },
    ] {
        let pretty = serde_json::to_vec_pretty(&history()).unwrap();
        assert!(parse_legacy(
            LegacyBytes {
                settings: b"{}",
                history: if limits.history_bytes == 1 {
                    &bytes
                } else {
                    &pretty
                }
            },
            limits
        )
        .is_err());
    }
}
#[test]
fn m22_tamper_rejected() {
    let (t, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
    let path = t
        .path()
        .join("new/legacy-imports")
        .join(p.import_id())
        .join("history-display.json");
    fs::write(path, b"{}").unwrap();
    assert!(list_imported_history(&d).is_err());
    assert!(commit_copy_only(&p, confirm(&p), &s, &d).is_err());
}
#[test]
fn m23_cancel_no_writes() {
    let (t, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    let mut c = confirm(&p);
    c.acknowledge_history_only = false;
    assert!(commit_copy_only(&p, c, &s, &d).is_err());
    assert!(fs::read_dir(t.path().join("new")).unwrap().next().is_none());
}
#[test]
fn m24_history_has_no_execution_handle() {
    let mut h = history();
    h["active"] = json!([{"name":"x","downloadEngine":"aria2","targetDir":"../old"}]);
    let p = project_display(&parse(json!({}), h).unwrap());
    assert!(!p.auto_start);
    assert!(!p.resume_supported);
    assert_eq!(p.records[0].resume_capability, "unsupported");
}
#[test]
fn bundle_all_bytes_redacted_and_source_preserved() {
    let (t, s, d) = fixture();
    let settings = br#"{"token":"SECRET_SENTINEL","defaultDir":"SECRET_SENTINEL"}"#;
    let mut h = history();
    h["failed"] = json!([{"name":"SECRET_SENTINEL","url":"https://example.invalid/SECRET_SENTINEL","failedReason":"SECRET_SENTINEL"}]);
    let history_bytes = serde_json::to_vec(&h).unwrap();
    fs::write(t.path().join("old/settings.json"), settings).unwrap();
    fs::write(t.path().join("old/transfers.json"), &history_bytes).unwrap();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    assert!(!format!("{p:?}").contains("SECRET_SENTINEL"));
    let r = commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
    assert!(!format!("{r:?}").contains("SECRET_SENTINEL"));
    for name in [
        "manifest.json",
        "settings-projection.json",
        "history-display.json",
    ] {
        let bytes = fs::read(
            t.path()
                .join("new/legacy-imports")
                .join(p.import_id())
                .join(name),
        )
        .unwrap();
        assert!(!String::from_utf8(bytes)
            .unwrap()
            .contains("SECRET_SENTINEL"));
    }
    assert_eq!(
        fs::read(t.path().join("old/settings.json")).unwrap(),
        settings
    );
    assert_eq!(
        fs::read(t.path().join("old/transfers.json")).unwrap(),
        history_bytes
    );
}
#[test]
fn manifest_tamper_and_record_limit() {
    let (t, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
    let path = t
        .path()
        .join("new/legacy-imports")
        .join(p.import_id())
        .join("manifest.json");
    let mut m: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    m["source_files"][0]["sha256"] = json!("0".repeat(64));
    fs::write(&path, serde_json::to_vec(&m).unwrap()).unwrap();
    assert!(list_imported_history(&d).is_err());
    let mut h = history();
    h["active"] = json!([{"name":"x"}]);
    assert_eq!(
        parse_legacy(
            LegacyBytes {
                settings: b"{}",
                history: &serde_json::to_vec(&h).unwrap()
            },
            Limits {
                records: 0,
                ..Limits::default()
            }
        )
        .unwrap_err(),
        ImportError::LimitExceeded
    );
}
#[cfg(unix)]
#[test]
fn symlink_rejection() {
    use std::os::unix::fs::symlink;
    let (t, s, d) = fixture();
    symlink(t.path().join("old"), t.path().join("alias")).unwrap();
    assert!(preview_import(
        &ExplicitSource::new(t.path().join("alias")),
        &d,
        Limits::default()
    )
    .is_err());
    fs::remove_file(t.path().join("old/settings.json")).unwrap();
    symlink(
        t.path().join("old/transfers.json"),
        t.path().join("old/settings.json"),
    )
    .unwrap();
    assert!(preview_import(&s, &d, Limits::default()).is_err());
}

fn opt_parse(s: Value, h: Value) -> Result<SafeProjection, ImportError> {
    parse_legacy_with_policy(
        LegacyBytes {
            settings: &serde_json::to_vec(&s).unwrap(),
            history: &serde_json::to_vec(&h).unwrap(),
        },
        Limits::default(),
        DisplayPolicy::LocalHistoryLabels,
    )
    .map(|p| project_display(&p))
}
#[test]
fn policy_default_still_redacts_and_opt_in_keeps_exact_fields() {
    let mut h = history();
    h["completed"] = json!([{"name":"样本 🧬 <b>plain</b>","sourceName":"原名","savePath":"C:\\fake\\样本", "targetDir":"../inert", "saveDir":"/not/a/real/path", "folder":"OMITTED_FOLDER", "backupPath":"OMITTED_BACKUP", "fileObj":{"name":"nested", "sourceName":"nested original", "targetDir":"/nested/inert"}}]);
    let settings = json!({"defaultDir":"/nonexistent/default"});
    let minimal = project_display(&parse(settings.clone(), h.clone()).unwrap());
    assert_eq!(DisplayPolicy::default(), DisplayPolicy::MinimalRedacted);
    assert_eq!(minimal.records[0].name, "legacy_item_1");
    assert!(minimal.original_text_categories.is_empty());
    assert_eq!(minimal.records[0].local_labels, LocalLabels::default());
    assert!(minimal.settings.default_directory_display.is_none());
    let p = opt_parse(settings, h).unwrap();
    let r = &p.records[0];
    assert_eq!(r.name, "样本 🧬 <b>plain</b>");
    assert_eq!(r.source_name, "原名");
    assert_eq!(r.destination_display, "C:\\fake\\样本");
    assert_eq!(r.local_labels.target_dir.as_deref(), Some("../inert"));
    assert_eq!(r.local_labels.save_dir.as_deref(), Some("/not/a/real/path"));
    assert_eq!(r.file_obj_labels.name.as_deref(), Some("nested"));
    assert_eq!(
        r.file_obj_labels.source_name.as_deref(),
        Some("nested original")
    );
    assert_eq!(
        r.file_obj_labels.target_dir.as_deref(),
        Some("/nested/inert")
    );
    assert_eq!(
        p.settings.default_directory_display.as_deref(),
        Some("/nonexistent/default")
    );
    assert!(!p.settings.default_directory_omitted);
    assert_eq!(
        p.original_text_categories,
        vec![
            "history[].fileObj.name",
            "history[].fileObj.sourceName",
            "history[].fileObj.targetDir",
            "history[].name",
            "history[].saveDir",
            "history[].savePath",
            "history[].sourceName",
            "history[].targetDir",
            "settings.defaultDir"
        ]
    );
    let encoded = serde_json::to_string(&p).unwrap();
    assert!(!encoded.contains("OMITTED_"));
    assert!(!p.auto_start && !p.resume_supported && r.stopped && r.requires_human_confirmation);
}
#[test]
fn opt_in_labels_reject_url_styles_without_echo() {
    for name in [
        "https://user:secret@example.invalid/path?q=secret",
        "mailto:secret@example.invalid",
        "www.example.invalid",
        "file:/private",
        "data:text/plain,secret",
        "custom:secret",
        "//example.invalid/path",
        "report?token=secret",
        "token=secret",
        "report#secret",
    ] {
        let mut h = history();
        h["active"] = json!([{"name":name,"sourceName":name,"savePath":name,"targetDir":name,"saveDir":name,"fileObj":{"name":name,"sourceName":name,"savePath":name}}]);
        let p = opt_parse(json!({"defaultDir":name}), h).unwrap();
        assert_eq!(p.records[0].name, "legacy_item_1");
        assert!(p.original_text_categories.is_empty());
        assert_eq!(p.records[0].file_obj_labels, LocalLabels::default());
        assert!(p.settings.default_directory_omitted);
        assert!(!serde_json::to_string(&p).unwrap().contains(name));
    }
}
#[test]
fn opt_in_bounded_unicode_controls_and_no_secret_detector_claim() {
    for name in [
        "a\nb".to_owned(),
        "a\u{7f}b".to_owned(),
        "a\u{85}b".to_owned(),
        "界".repeat(1366),
    ] {
        let mut h = history();
        h["active"] = json!([{"name":name}]);
        assert!(opt_parse(json!({}), h).is_err());
    }
    let mut h = history();
    h["active"] = json!([{"name":"user-private-title"}]);
    // Arbitrary private naming is intentionally preserved only through explicit opt-in.
    assert_eq!(
        opt_parse(json!({}), h).unwrap().records[0].name,
        "user-private-title"
    );
}
#[test]
fn policies_have_different_digests_even_without_labels() {
    let (_t, s, d) = fixture();
    let a = preview_import(&s, &d, Limits::default()).unwrap();
    let b = preview_import_with_policy(&s, &d, Limits::default(), DisplayPolicy::MinimalRedacted)
        .unwrap();
    let c =
        preview_import_with_policy(&s, &d, Limits::default(), DisplayPolicy::LocalHistoryLabels)
            .unwrap();
    assert_eq!(a.plan_digest(), b.plan_digest());
    assert_ne!(a.plan_digest(), c.plan_digest());
    let mut consent = confirm(&a);
    consent.ack_local_labels = true;
    assert_eq!(
        commit_copy_only(&c, consent, &s, &d).unwrap_err(),
        ImportError::ConfirmationMismatch
    );
}
#[test]
fn local_labels_ack_is_independent_and_required_even_if_empty() {
    let (t, s, d) = fixture();
    let p =
        preview_import_with_policy(&s, &d, Limits::default(), DisplayPolicy::LocalHistoryLabels)
            .unwrap();
    assert_eq!(
        commit_copy_only(&p, confirm(&p), &s, &d).unwrap_err(),
        ImportError::ConfirmationMismatch
    );
    assert!(fs::read_dir(t.path().join("new")).unwrap().next().is_none());
    let mut c = confirm(&p);
    c.ack_local_labels = true;
    c.acknowledge_history_only = false;
    assert_eq!(
        commit_copy_only(&p, c, &s, &d).unwrap_err(),
        ImportError::ConfirmationMismatch
    );
    let mut c = confirm(&p);
    c.ack_local_labels = true;
    assert!(!commit_copy_only(&p, c, &s, &d).unwrap().already_imported);
    let mut c = confirm(&p);
    c.ack_local_labels = true;
    assert!(commit_copy_only(&p, c, &s, &d).unwrap().already_imported);
    assert_eq!(
        list_imported_history(&d).unwrap(),
        vec![p.projection().clone()]
    );
}
#[test]
fn opt_in_secret_domains_never_reach_preview_debug_receipt_or_bundle() {
    let (t, s, d) = fixture();
    let secret = "SECRET_DOMAIN_SENTINEL";
    let settings = json!({"defaultDir":"/inert/local", "token":secret,"Cookie":secret,"cookie":secret,"ssh":{"key":secret},"pluginPath":secret});
    let mut h = history();
    h["failed"] = json!([{"name":"recognizable", "url":format!("https://example.invalid/{secret}?q={secret}#{secret}"), "failedReason":secret, "failedAt":secret,"completedAt":secret,"runtimeInstanceId":secret,"backupPath":secret,"fileObj":{"sourceName":"original","url":secret,"backupPath":secret}}]);
    let sb = serde_json::to_vec(&settings).unwrap();
    let hb = serde_json::to_vec(&h).unwrap();
    fs::write(t.path().join("old/settings.json"), &sb).unwrap();
    fs::write(t.path().join("old/transfers.json"), &hb).unwrap();
    let p =
        preview_import_with_policy(&s, &d, Limits::default(), DisplayPolicy::LocalHistoryLabels)
            .unwrap();
    assert!(!format!("{p:?}").contains(secret));
    assert_eq!(p.projection().records[0].source_name, "original");
    let mut c = confirm(&p);
    c.ack_local_labels = true;
    let receipt = commit_copy_only(&p, c, &s, &d).unwrap();
    assert!(!format!("{receipt:?}").contains(secret));
    let root = t.path().join("new/legacy-imports").join(p.import_id());
    for name in [
        "manifest.json",
        "settings-projection.json",
        "history-display.json",
    ] {
        let path = root.join(name);
        assert!(!String::from_utf8(fs::read(&path).unwrap())
            .unwrap()
            .contains(secret));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
    assert_eq!(fs::read(t.path().join("old/settings.json")).unwrap(), sb);
    assert_eq!(fs::read(t.path().join("old/transfers.json")).unwrap(), hb);
    assert_eq!(
        list_imported_history(&d).unwrap()[0].records[0].name,
        "recognizable"
    );
}
#[test]
fn manifest_policy_schema_and_original_categories_tamper_fail_closed() {
    for (key, value) in [
        ("display_policy", json!("minimal_redacted")),
        ("projection_schema", json!(99)),
        ("original_text_categories", json!(["settings.token"])),
    ] {
        let (t, s, d) = fixture();
        let p = preview_import_with_policy(
            &s,
            &d,
            Limits::default(),
            DisplayPolicy::LocalHistoryLabels,
        )
        .unwrap();
        let mut c = confirm(&p);
        c.ack_local_labels = true;
        commit_copy_only(&p, c, &s, &d).unwrap();
        let path = t
            .path()
            .join("new/legacy-imports")
            .join(p.import_id())
            .join("manifest.json");
        let mut m: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        m[key] = value;
        fs::write(path, serde_json::to_vec(&m).unwrap()).unwrap();
        assert!(list_imported_history(&d).is_err());
    }
}
#[test]
fn existing_v1_and_future_bundle_versions_are_explicitly_rejected_untouched() {
    for version in [1, 99] {
        let (t, s, d) = fixture();
        let p = preview_import(&s, &d, Limits::default()).unwrap();
        commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
        let path = t
            .path()
            .join("new/legacy-imports")
            .join(p.import_id())
            .join("manifest.json");
        let bytes = if version == 1 {
            br#"{"manifest_version":1,"importer_version":"legacy-display-v1"}"#.to_vec()
        } else {
            serde_json::to_vec(&json!({"manifest_version":version})).unwrap()
        };
        fs::write(&path, &bytes).unwrap();
        assert_eq!(
            list_imported_history(&d).unwrap_err(),
            ImportError::UnsupportedSchema
        );
        assert_eq!(
            commit_copy_only(&p, confirm(&p), &s, &d).unwrap_err(),
            ImportError::UnsupportedSchema
        );
        assert_eq!(fs::read(path).unwrap(), bytes);
    }
}
