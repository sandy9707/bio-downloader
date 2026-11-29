use legacy_import::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const HISTORY: &[u8] = br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;
const MODE: SettingsCompatibility = SettingsCompatibility::PersistedEngineEnvelopeV1;
fn claims() -> CompatibilityContextClaims {
    CompatibilityContextClaims {
        source_identity: [0; 32],
        destination_identity: [1; 32],
    }
}
fn saved() -> Value {
    json!({"deepIntegrityCheck":true,"downloadEngineSchema":2,
        "downloadEngines":{"http":"aria2","bio":"inherit","ftp":"aria2","sftp":"aria2","ftps":"curl"},
        "nativeDownloadEngines":{"http":"aria2","bio":"inherit","ftp":"aria2","sftp":"aria2","ftps":"curl"}})
}
fn select(s: &mut Value, protocol: &str, choice: &str) {
    s["nativeDownloadEngines"][protocol] = json!(choice);
    s["downloadEngines"][protocol] = json!(match (protocol, choice) {
        ("http", "native") => "aria2",
        ("bio", "native") => "inherit",
        _ => choice,
    });
}
fn raw(
    s: &[u8],
    h: &[u8],
    l: Limits,
    d: DisplayPolicy,
    m: SettingsCompatibility,
    c: CompatibilityContextClaims,
) -> Result<CompatibilityPreview, ImportError> {
    preview_compatibility_from_bytes(
        LegacyBytes {
            settings: s,
            history: h,
        },
        l,
        d,
        m,
        c,
    )
}
fn preview(s: &[u8], h: &[u8]) -> CompatibilityPreview {
    raw(
        s,
        h,
        Limits::default(),
        DisplayPolicy::MinimalRedacted,
        MODE,
        claims(),
    )
    .unwrap()
}
fn sha(b: &[u8]) -> String {
    format!("{:x}", Sha256::digest(b))
}
fn reject(s: &[u8], h: &[u8], expected: ImportError) {
    let error = raw(
        s,
        h,
        Limits::default(),
        DisplayPolicy::MinimalRedacted,
        MODE,
        claims(),
    )
    .unwrap_err();
    assert_eq!(error, expected);
    assert_eq!(
        parse_legacy_with_compatibility(
            LegacyBytes {
                settings: s,
                history: h
            },
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            MODE
        )
        .unwrap_err(),
        expected
    );
}

#[test]
fn c01_stability_owned_stamps_and_saved_shapes() {
    let mut s1 = saved();
    select(&mut s1, "http", "native");
    select(&mut s1, "bio", "native");
    let mut s2 = saved();
    for (k, v) in [
        ("http", "axel"),
        ("bio", "aria2"),
        ("ftp", "curl"),
        ("sftp", "curl"),
    ] {
        select(&mut s2, k, v);
    }
    for s in [json!({}), saved(), s1, s2] {
        let sb = serde_json::to_vec(&s).unwrap();
        let hb = HISTORY.to_vec();
        let original = (sb.clone(), hb.clone());
        let p = preview(&sb, &hb);
        let q = preview(&sb, &hb);
        assert_eq!(p.plan_digest(), q.plan_digest());
        assert_eq!(p.projection(), q.projection());
        assert_eq!(p.warnings(), q.warnings());
        assert_eq!(p.source_stamps(), q.source_stamps());
        assert_eq!(
            p.source_stamps(),
            &[
                SourceStamp {
                    role: "settings".into(),
                    bytes: sb.len(),
                    sha256: sha(&sb)
                },
                SourceStamp {
                    role: "history".into(),
                    bytes: hb.len(),
                    sha256: sha(&hb)
                },
            ]
        );
        assert_eq!((&sb, &hb), (&original.0, &original.1));
        drop(sb);
        drop(hb);
        assert_eq!(p.plan_protocol_version(), 1);
        assert_eq!(p.compatibility_version(), 1);
        assert_eq!(p.limits(), Limits::default());
        assert_eq!(p.display_policy(), DisplayPolicy::MinimalRedacted);
        assert_eq!(p.settings_compatibility(), MODE);
        assert_eq!(p.projection().projection_schema, 2);
        assert_eq!(p.clone().plan_digest(), q.plan_digest());
    }
}
#[test]
fn c02_explicit_modes_and_display_policy_bound() {
    assert_eq!(
        SettingsCompatibility::default(),
        SettingsCompatibility::Strict
    );
    let strict = raw(
        b"{}",
        HISTORY,
        Limits::default(),
        DisplayPolicy::MinimalRedacted,
        SettingsCompatibility::default(),
        claims(),
    )
    .unwrap();
    let compat = preview(b"{}", HISTORY);
    assert_eq!(strict.projection(), compat.projection());
    assert!(strict.warnings().is_empty() && compat.warnings().is_empty());
    assert_ne!(strict.plan_digest(), compat.plan_digest());
    let local = raw(
        b"{}",
        HISTORY,
        Limits::default(),
        DisplayPolicy::LocalHistoryLabels,
        MODE,
        claims(),
    )
    .unwrap();
    assert_ne!(compat.plan_digest(), local.plan_digest());
    let bytes = serde_json::to_vec(&saved()).unwrap();
    assert_eq!(
        raw(
            &bytes,
            HISTORY,
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            SettingsCompatibility::Strict,
            claims()
        )
        .unwrap_err(),
        ImportError::UnknownField("settings.unknown_field")
    );
    assert_eq!(
        parse_legacy(
            LegacyBytes {
                settings: &bytes,
                history: HISTORY
            },
            Limits::default()
        )
        .unwrap_err(),
        ImportError::UnknownField("settings.unknown_field")
    );
    assert_eq!(preview(&bytes, HISTORY).warnings().len(), 1);
}
#[test]
fn c03_limits_context_and_early_two_source_bounds() {
    let base = preview(b"{}", HISTORY);
    let l = Limits::default();
    for changed in [
        Limits {
            settings_bytes: l.settings_bytes + 1,
            ..l
        },
        Limits {
            history_bytes: l.history_bytes + 1,
            ..l
        },
        Limits {
            lines: l.lines + 1,
            ..l
        },
        Limits {
            depth: l.depth + 1,
            ..l
        },
        Limits {
            records: l.records + 1,
            ..l
        },
    ] {
        let p = raw(
            b"{}",
            HISTORY,
            changed,
            DisplayPolicy::MinimalRedacted,
            MODE,
            claims(),
        )
        .unwrap();
        assert_eq!(base.projection(), p.projection());
        assert_ne!(base.plan_digest(), p.plan_digest());
    }
    for c in [
        CompatibilityContextClaims {
            source_identity: [2; 32],
            ..claims()
        },
        CompatibilityContextClaims {
            destination_identity: [2; 32],
            ..claims()
        },
    ] {
        assert_ne!(
            base.plan_digest(),
            raw(b"{}", HISTORY, l, DisplayPolicy::MinimalRedacted, MODE, c)
                .unwrap()
                .plan_digest()
        );
    }
    let a = raw(
        b"{}",
        HISTORY,
        Limits { depth: 65, ..l },
        DisplayPolicy::MinimalRedacted,
        MODE,
        claims(),
    )
    .unwrap();
    let b = raw(
        b"{}",
        HISTORY,
        Limits { depth: 66, ..l },
        DisplayPolicy::MinimalRedacted,
        MODE,
        claims(),
    )
    .unwrap();
    assert_ne!(a.plan_digest(), b.plan_digest());
    for limited in [
        Limits {
            settings_bytes: 1,
            ..l
        },
        Limits {
            history_bytes: 1,
            ..l
        },
        Limits { lines: 0, ..l },
        Limits { depth: 1, ..l },
    ] {
        assert_eq!(
            raw(
                b"{}",
                HISTORY,
                limited,
                DisplayPolicy::MinimalRedacted,
                MODE,
                claims()
            )
            .unwrap_err(),
            ImportError::LimitExceeded
        );
    }
    // Invalid small settings cannot be parsed before an oversized second source is rejected.
    assert_eq!(
        raw(
            b"!",
            HISTORY,
            Limits {
                history_bytes: 1,
                ..l
            },
            DisplayPolicy::MinimalRedacted,
            MODE,
            claims()
        )
        .unwrap_err(),
        ImportError::LimitExceeded
    );
    assert_eq!(
        raw(
            b"{}",
            b"!",
            Limits {
                settings_bytes: 1,
                ..l
            },
            DisplayPolicy::MinimalRedacted,
            MODE,
            claims()
        )
        .unwrap_err(),
        ImportError::LimitExceeded
    );
    let h=br#"{"version":2,"completed":[{"name":"synthetic"}],"failed":[],"active":[],"extraction":[]}"#;
    assert_eq!(
        raw(
            b"{}",
            h,
            Limits { records: 0, ..l },
            DisplayPolicy::MinimalRedacted,
            MODE,
            claims()
        )
        .unwrap_err(),
        ImportError::LimitExceeded
    );
    assert_eq!(base.plan_digest(), preview(b"{}", HISTORY).plan_digest());
}
#[test]
fn c04_strict_rejections_unchanged_and_clean_full_shape() {
    for s in [
        b"{} {}".as_slice(),
        &[255],
        br#"{"token":{"a":1,"a":2}}"#,
        br#"{"deepIntegrityCheck":true,"deepIntegrityCheck":false}"#,
    ] {
        reject(s, HISTORY, ImportError::InvalidJson);
    }
    let text = serde_json::to_string(&saved()).unwrap();
    let dup = text.replacen(
        "\"http\":\"aria2\"",
        "\"http\":\"aria2\",\"http\":\"axel\"",
        1,
    );
    reject(dup.as_bytes(), HISTORY, ImportError::InvalidJson);
    let dup = text.replacen(
        "\"downloadEngineSchema\":2",
        "\"downloadEngineSchema\":2,\"downloadEngineSchema\":2",
        1,
    );
    reject(dup.as_bytes(), HISTORY, ImportError::InvalidJson);
    for (key, value, error) in [
        (
            "usageChoice",
            json!("declined"),
            ImportError::UnknownField("settings.unknown_field"),
        ),
        (
            "defaultDir",
            Value::Null,
            ImportError::InvalidField("settings.defaultDir"),
        ),
        (
            "downloadEngineSchema",
            json!(3),
            ImportError::UnsupportedSchema,
        ),
    ] {
        let mut s = saved();
        s[key] = value;
        reject(&serde_json::to_vec(&s).unwrap(), HISTORY, error);
    }
    let mut map = saved();
    map["downloadEngines"]["https"] = json!("aria2");
    reject(
        &serde_json::to_vec(&map).unwrap(),
        HISTORY,
        ImportError::UnknownField("settings.engine_map.unknown_field"),
    );
    let mut mismatch = saved();
    mismatch["nativeDownloadEngines"]["ftp"] = json!("curl");
    reject(
        &serde_json::to_vec(&mismatch).unwrap(),
        HISTORY,
        ImportError::InvalidField("settings.engine_envelope"),
    );
    // Real saver-shaped fields, no artificial unknown sentinel inserted to force rejection.
    let mut full = saved();
    for (k, v) in [
        ("usageChoice", json!("declined")),
        ("stagingEnabled", json!(true)),
        ("stagingDir", json!("/inert/staging")),
        ("desktopRemoteEnabled", json!(true)),
        ("sshHostKeys", json!({})),
        ("sshPluginEnabled", json!(false)),
        ("axelPath", json!("/inert/axel")),
        ("aria2Path", json!("/inert/aria2")),
        ("curlPath", json!("/inert/curl")),
        ("clashOutboundInterface", json!("synthetic")),
        ("suggestedDefaultDir", json!("/inert/suggested")),
    ] {
        full[k] = v;
    }
    reject(
        &serde_json::to_vec(&full).unwrap(),
        HISTORY,
        ImportError::UnknownField("settings.unknown_field"),
    );
    for (h, error) in [
        (
            json!({"version":3,"completed":[],"failed":[],"active":[],"extraction":[]}),
            ImportError::UnsupportedSchema,
        ),
        (
            json!({"version":2,"unknown":1,"completed":[],"failed":[],"active":[],"extraction":[]}),
            ImportError::UnknownField("history.unknown_field"),
        ),
        (
            json!({"version":2,"completed":[],"failed":[],"active":[{"name":"s","fileObj":{"unknown":1}}],"extraction":[]}),
            ImportError::UnknownField("history[].fileObj.unknown_field"),
        ),
        (
            json!({"version":2,"completed":[],"failed":[],"active":[{"name":"s","unknown":1}],"extraction":[]}),
            ImportError::UnknownField("history[].unknown_field"),
        ),
    ] {
        reject(b"{}", &serde_json::to_vec(&h).unwrap(), error);
    }
}
#[test]
fn c05_owned_copies_cannot_mutate_plan() {
    let p = preview(&serde_json::to_vec(&saved()).unwrap(), HISTORY);
    let digest = p.plan_digest().to_owned();
    let mut projection = p.projection().clone();
    projection.auto_start = true;
    let mut warnings = p.warnings().to_vec();
    warnings[0].validated_engine_entries = 0;
    let mut stamps = p.source_stamps().to_vec();
    stamps[0].sha256.clear();
    let mut limits = p.limits();
    limits.records = 0;
    assert!(!p.projection().auto_start);
    assert_eq!(p.warnings()[0].validated_engine_entries, 10);
    assert!(!p.source_stamps()[0].sha256.is_empty());
    assert_ne!(p.limits(), limits);
    assert_eq!(p.plan_digest(), digest);
    // Exact schema/tag/warning/projection encoder mutation coverage is module-private.
    // Exact external E0451/E0616/E0594/E0277 negatives are compiled separately and in rustdoc.
}
#[test]
fn c06_privacy_labels_and_inert_md5_three_states() {
    let mut s = saved();
    s["token"] = json!({"nested":"SYNTHETIC_SECRET_A"});
    let a = preview(&serde_json::to_vec(&s).unwrap(), HISTORY);
    s["token"] = json!({"nested":"SYNTHETIC_SECRET_B"});
    let b = preview(&serde_json::to_vec(&s).unwrap(), HISTORY);
    assert_eq!(a.projection(), b.projection());
    assert_eq!(a.warnings(), b.warnings());
    assert_ne!(a.source_stamps()[0].sha256, b.source_stamps()[0].sha256);
    assert_ne!(a.plan_digest(), b.plan_digest());
    assert!(
        !format!("{a:?} {:?} {:?}", a.warnings(), a.source_stamps()).contains("SYNTHETIC_SECRET")
    );
    for md5 in [None, Some(false), Some(true)] {
        let mut s = saved();
        s.as_object_mut().unwrap().remove("deepIntegrityCheck");
        if let Some(v) = md5 {
            s["deepIntegrityCheck"] = json!(v);
        }
        let p = preview(&serde_json::to_vec(&s).unwrap(), HISTORY);
        assert_eq!(p.projection().settings.deep_integrity_check, md5);
        assert!(p.projection().settings.preferences_display_only);
        assert!(!p.projection().auto_start);
    }
    for value in [Value::Null, json!("true"), json!(1)] {
        reject(
            &serde_json::to_vec(&json!({"deepIntegrityCheck":value})).unwrap(),
            HISTORY,
            ImportError::InvalidField("settings.boolean"),
        );
    }
    let h=br#"{"version":2,"completed":[{"name":"SYNTHETIC_PRIVATE_LABEL","savePath":"/inert/private"}],"failed":[],"active":[],"extraction":[]}"#;
    let p = raw(
        br#"{"defaultDir":"/inert/private"}"#,
        h,
        Limits::default(),
        DisplayPolicy::LocalHistoryLabels,
        MODE,
        claims(),
    )
    .unwrap();
    assert_eq!(p.projection().records[0].name, "SYNTHETIC_PRIVATE_LABEL");
    assert_eq!(
        p.projection().settings.default_directory_display.as_deref(),
        Some("/inert/private")
    );
    assert!(!format!("{p:?}").contains("PRIVATE_LABEL"));
}
#[test]
fn c07_new_binding_has_no_old_commit_capability() {
    // No commit invocation, tempdir, confirmation, or filesystem input in this suite.
    // Type-incompatibility is proven by the exact E0308 external fixture, not digest inequality.
    let p = preview(b"{}", HISTORY);
    let _: &CompatibilityPreview = &p;
    let _: &str = p.plan_digest();
    assert!(!p.projection().auto_start && !p.projection().resume_supported);
    assert_eq!(p.projection().projection_schema, 2);
}
#[test]
fn c08_ignored_engine_equal_length_secrets_whitespace_and_order_bound() {
    let a = saved();
    let ab = serde_json::to_vec(&a).unwrap();
    let base = preview(&ab, HISTORY);
    let mut ftp = a.clone();
    select(&mut ftp, "ftp", "curl");
    let mut http = a.clone();
    select(&mut http, "http", "axel");
    let mut padded = serde_json::to_vec(&http).unwrap();
    padded.resize(ab.len(), b' ');
    assert_eq!(padded.len(), ab.len());
    assert_ne!(padded, ab);
    let mut secret = a.clone();
    secret["token"] = json!("SYNTHETIC_TOKEN");
    let mut reordered = ab.clone();
    // Move first key/value to the end using explicit valid source construction.
    let text = serde_json::to_string(&a).unwrap();
    let split = text.find(',').unwrap();
    reordered.clear();
    reordered.extend_from_slice(
        format!(
            "{{{},{} }}",
            &text[split + 1..text.len() - 1],
            &text[1..split]
        )
        .as_bytes(),
    );
    for bytes in [
        serde_json::to_vec(&ftp).unwrap(),
        padded,
        serde_json::to_vec(&secret).unwrap(),
        serde_json::to_vec_pretty(&a).unwrap(),
        reordered,
    ] {
        let p = preview(&bytes, HISTORY);
        assert_eq!(p.projection(), base.projection());
        assert_eq!(p.warnings(), base.warnings());
        assert_ne!(p.source_stamps()[0].sha256, base.source_stamps()[0].sha256);
        assert_ne!(p.plan_digest(), base.plan_digest());
        assert_eq!(p.source_stamps()[1], base.source_stamps()[1]);
    }
    let mut h = HISTORY.to_vec();
    h.push(b' ');
    let p = preview(&ab, &h);
    assert_eq!(p.projection(), base.projection());
    assert_eq!(p.warnings(), base.warnings());
    assert_ne!(p.source_stamps()[1].sha256, base.source_stamps()[1].sha256);
    assert_ne!(p.plan_digest(), base.plan_digest());
    assert_eq!(base.plan_digest(), preview(&ab, HISTORY).plan_digest());
    // With real records, raw history SHA also affects row_id; no projection-equality assertion then.
}
