use legacy_import::*;
use serde_json::{json, Value};

const HISTORY: &[u8] = br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;
const INVALID: ImportError = ImportError::InvalidField("settings.engine_envelope");
const UNKNOWN: ImportError = ImportError::UnknownField("settings.unknown_field");
const MAP_UNKNOWN: ImportError = ImportError::UnknownField("settings.engine_map.unknown_field");
const MAPS: [&str; 2] = ["downloadEngines", "nativeDownloadEngines"];
const PROTOCOLS: [&str; 5] = ["http", "bio", "ftp", "sftp", "ftps"];
const SENTINEL: &str = "SYNTHETIC_SECRET_SENTINEL";
fn history() -> Value {
    serde_json::from_slice(HISTORY).unwrap()
}
// Synthetic S0/S1/S2: download-engines.js:5-15; main.js:574-593.
// Never execute legacy JS or read a profile to construct these fixtures.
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
    p: DisplayPolicy,
    c: SettingsCompatibility,
) -> Result<CompatibleLegacy, ImportError> {
    parse_legacy_with_compatibility(
        LegacyBytes {
            settings: s,
            history: h,
        },
        l,
        p,
        c,
    )
}
fn parse(s: &Value, h: &Value) -> Result<CompatibleLegacy, ImportError> {
    raw(
        &serde_json::to_vec(s).unwrap(),
        &serde_json::to_vec(h).unwrap(),
        Limits::default(),
        DisplayPolicy::MinimalRedacted,
        SettingsCompatibility::PersistedEngineEnvelopeV1,
    )
}
fn reject(s: &Value, error: ImportError) {
    let e = parse(s, &history()).unwrap_err();
    assert_eq!(e, error);
    assert!(!format!("{e:?} {e}").contains(SENTINEL));
}
fn warning(v: &CompatibleLegacy, present: bool) {
    assert_eq!(v.compatibility_version(), 1);
    assert_eq!(v.warnings().len(), usize::from(present));
    if present {
        assert_eq!(
            serde_json::to_value(v.warnings()).unwrap(),
            json!([{
                "category":"legacy_engine_settings_not_migrated","dropped_top_level_fields":3,"validated_engine_entries":10
            }])
        );
        assert_eq!(v.warnings()[0].message(),"已识别并省略旧下载引擎设置。旧选择仍保留在原配置中，新应用不会自动采用或翻译这些选择；旧断点不恢复。本次仅导入只读历史展示，不会启动下载。");
    }
    for key in [
        "downloadEngineSchema",
        "downloadEngines",
        "nativeDownloadEngines",
    ] {
        assert!(!serde_json::to_string(v).unwrap().contains(key));
        assert!(!format!("{v:?}").contains(key));
    }
}

#[test]
fn c01_saved_shapes_and_default_strict() {
    assert_eq!(
        SettingsCompatibility::default(),
        SettingsCompatibility::Strict
    );
    let s0 = saved();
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
    for s in [s0, s1, s2] {
        let bytes = serde_json::to_vec(&s).unwrap();
        assert_eq!(
            parse_legacy(
                LegacyBytes {
                    settings: &bytes,
                    history: HISTORY
                },
                Limits::default()
            )
            .unwrap_err(),
            UNKNOWN
        );
        for policy in [
            DisplayPolicy::MinimalRedacted,
            DisplayPolicy::LocalHistoryLabels,
        ] {
            assert_eq!(
                parse_legacy_with_policy(
                    LegacyBytes {
                        settings: &bytes,
                        history: HISTORY
                    },
                    Limits::default(),
                    policy
                )
                .unwrap_err(),
                UNKNOWN
            );
            assert_eq!(
                raw(
                    &bytes,
                    HISTORY,
                    Limits::default(),
                    policy,
                    SettingsCompatibility::Strict
                )
                .unwrap_err(),
                UNKNOWN
            );
            let v = raw(
                &bytes,
                HISTORY,
                Limits::default(),
                policy,
                SettingsCompatibility::PersistedEngineEnvelopeV1,
            )
            .unwrap();
            warning(&v, true);
            assert_eq!(v.projection().projection_schema, 2);
            assert_eq!(v.projection().settings.deep_integrity_check, Some(true));
            let old = parse_legacy_with_policy(
                LegacyBytes {
                    settings: br#"{"deepIntegrityCheck":true}"#,
                    history: HISTORY,
                },
                Limits::default(),
                policy,
            )
            .unwrap();
            assert_eq!(
                serde_json::to_vec(v.projection()).unwrap(),
                serde_json::to_vec(&project_display(&old)).unwrap()
            );
        }
    }
    for policy in [
        DisplayPolicy::MinimalRedacted,
        DisplayPolicy::LocalHistoryLabels,
    ] {
        let old = parse_legacy_with_policy(
            LegacyBytes {
                settings: b"{}",
                history: HISTORY,
            },
            Limits::default(),
            policy,
        )
        .unwrap();
        for mode in [
            SettingsCompatibility::Strict,
            SettingsCompatibility::PersistedEngineEnvelopeV1,
        ] {
            let v = raw(b"{}", HISTORY, Limits::default(), policy, mode).unwrap();
            warning(&v, false);
            assert_eq!(
                serde_json::to_vec(v.projection()).unwrap(),
                serde_json::to_vec(&project_display(&old)).unwrap()
            );
        }
    }
}

#[test]
fn c02_versions_shapes_and_raw_duplicates() {
    for mask in 1..7 {
        let mut s = saved();
        for (i, k) in [
            "downloadEngineSchema",
            "downloadEngines",
            "nativeDownloadEngines",
        ]
        .iter()
        .enumerate()
        {
            if mask & (1 << i) == 0 {
                s.as_object_mut().unwrap().remove(*k);
            }
        }
        reject(&s, INVALID);
    }
    for v in [json!(0), json!(1), json!(99)] {
        let mut s = saved();
        s["downloadEngineSchema"] = v;
        reject(&s, ImportError::UnsupportedSchema);
    }
    for v in [
        json!(-1),
        json!("2"),
        json!(2.0),
        json!(true),
        Value::Null,
        json!({}),
        json!([]),
    ] {
        let mut s = saved();
        s["downloadEngineSchema"] = v;
        reject(&s, INVALID);
    }
    for map in MAPS {
        for v in [
            Value::Null,
            json!([]),
            json!(true),
            json!("map"),
            json!(2),
            json!({}),
        ] {
            let mut s = saved();
            s[map] = v;
            reject(&s, INVALID);
        }
        for key in PROTOCOLS {
            let mut s = saved();
            s[map].as_object_mut().unwrap().remove(key);
            reject(&s, INVALID);
            for v in [
                Value::Null,
                json!({"token":SENTINEL}),
                json!([SENTINEL]),
                json!(true),
                json!(2),
            ] {
                let mut s = saved();
                s[map][key] = v;
                reject(&s, INVALID);
            }
        }
    }
    let text = serde_json::to_string(&saved()).unwrap();
    let duplicates = [
        text.replacen(
            "\"downloadEngineSchema\":2",
            "\"downloadEngineSchema\":2,\"downloadEngineSchema\":2",
            1,
        ),
        text.replacen(
            "\"http\":\"aria2\"",
            "\"http\":\"aria2\",\"http\":\"axel\"",
            1,
        ),
        text.replacen(
            "\"nativeDownloadEngines\":{",
            "\"nativeDownloadEngines\":{\"http\":\"aria2\",",
            1,
        ),
    ];
    for s in duplicates {
        assert_eq!(
            raw(
                s.as_bytes(),
                HISTORY,
                Limits::default(),
                DisplayPolicy::MinimalRedacted,
                SettingsCompatibility::PersistedEngineEnvelopeV1
            )
            .unwrap_err(),
            ImportError::InvalidJson
        );
    }
    for bytes in [
        b"{} trailing".as_slice(),
        &[255],
        b"{",
        br#"{"token":{"x":1,"x":2}}"#,
    ] {
        assert_eq!(
            raw(
                bytes,
                HISTORY,
                Limits::default(),
                DisplayPolicy::MinimalRedacted,
                SettingsCompatibility::PersistedEngineEnvelopeV1
            )
            .unwrap_err(),
            ImportError::InvalidJson
        );
    }
}

#[test]
fn c03_exact_enums_and_saved_normalization_relation() {
    // Full cross product of the five native enumerations (48 coherent pairs).
    for http in ["native", "aria2", "axel"] {
        for bio in ["inherit", "native", "aria2", "axel"] {
            for ftp in ["aria2", "curl"] {
                for sftp in ["aria2", "curl"] {
                    let mut s = saved();
                    for (k, v) in [
                        ("http", http),
                        ("bio", bio),
                        ("ftp", ftp),
                        ("sftp", sftp),
                        ("ftps", "curl"),
                    ] {
                        select(&mut s, k, v);
                    }
                    warning(&parse(&s, &history()).unwrap(), true);
                }
            }
        }
    }
    for map in MAPS {
        for key in PROTOCOLS {
            for v in [
                "ARIA2",
                " aria2",
                "aria2 ",
                "https://example.invalid/private",
                "/inert/private",
                SENTINEL,
                "",
            ] {
                let mut s = saved();
                s[map][key] = json!(v);
                reject(&s, INVALID);
            }
        }
        for key in ["HTTP", "unknown_protocol", SENTINEL] {
            let mut s = saved();
            s[map][key] = json!({"token":SENTINEL});
            reject(&s, MAP_UNKNOWN);
        }
        for (k, v) in [
            ("http", "inherit"),
            ("ftp", "native"),
            ("sftp", "axel"),
            ("ftps", "aria2"),
        ] {
            let mut s = saved();
            s[map][k] = json!(v);
            reject(&s, INVALID);
        }
    }
    for (k, v) in [
        ("http", "axel"),
        ("bio", "aria2"),
        ("ftp", "curl"),
        ("sftp", "curl"),
    ] {
        for map in MAPS {
            let mut s = saved();
            s[map][k] = json!(v);
            reject(&s, INVALID);
        }
    }
    for k in ["http", "bio"] {
        let mut s = saved();
        select(&mut s, k, "native");
        s["downloadEngines"][k] = json!("native");
        reject(&s, INVALID);
    }
}

#[test]
fn c04_secret_omit_never_bypasses_strict_validation() {
    for policy in [
        DisplayPolicy::MinimalRedacted,
        DisplayPolicy::LocalHistoryLabels,
    ] {
        for key in ["token", "Cookie", "cookie", "password", "ssh", "pluginPath"] {
            for value in [
                Value::Null,
                json!(true),
                json!(17),
                json!(SENTINEL),
                json!({"unknown": [SENTINEL,{"nested":SENTINEL}]}),
                json!([SENTINEL]),
            ] {
                let mut s = saved();
                s[key] = value;
                let bytes = serde_json::to_vec(&s).unwrap();
                let v = raw(
                    &bytes,
                    HISTORY,
                    Limits::default(),
                    policy,
                    SettingsCompatibility::PersistedEngineEnvelopeV1,
                )
                .unwrap();
                warning(&v, true);
                assert!(!serde_json::to_string(&v).unwrap().contains(SENTINEL));
                assert!(!format!("{v:?} {:?}", v.warnings()).contains(SENTINEL));
                assert!(v.projection().original_text_categories.is_empty());
            }
            let text = serde_json::to_string(&saved()).unwrap();
            let nested = format!("{{\"{key}\":{{\"x\":1,\"x\":2}},{}", &text[1..]);
            assert_eq!(
                raw(
                    nested.as_bytes(),
                    HISTORY,
                    Limits::default(),
                    policy,
                    SettingsCompatibility::PersistedEngineEnvelopeV1
                )
                .unwrap_err(),
                ImportError::InvalidJson
            );
            let deep = format!(
                "{{\"{key}\":{}0{},{}",
                "[".repeat(32),
                "]".repeat(32),
                &text[1..]
            );
            assert_eq!(
                raw(
                    deep.as_bytes(),
                    HISTORY,
                    Limits::default(),
                    policy,
                    SettingsCompatibility::PersistedEngineEnvelopeV1
                )
                .unwrap_err(),
                ImportError::LimitExceeded
            );
        }
    }
    // Unknown top-level keys remain unknown even if their value looks sensitive.
    for key in ["Token", "accessToken", "sshHostKeys"] {
        let mut s = saved();
        s[key] = json!({"token":SENTINEL});
        reject(&s, UNKNOWN);
    }
}

#[test]
fn c05_unknown_and_full_normal_profile_still_rejected() {
    let fields = [
        ("usageChoice", json!("declined")),
        ("stagingEnabled", json!(true)),
        ("stagingDir", json!("/inert/staging")),
        ("desktopRemoteEnabled", json!(true)),
        ("sshHostKeys", json!({"host":SENTINEL})),
        ("sshPluginEnabled", json!(true)),
        ("axelPath", json!("/inert/axel")),
        ("aria2Path", json!("/inert/aria2")),
        ("curlPath", json!("/inert/curl")),
        ("clashOutboundInterface", json!("synthetic")),
        ("suggestedDefaultDir", json!("/inert/suggested")),
        (SENTINEL, json!(SENTINEL)),
    ];
    let mut full = saved();
    for (k, v) in fields {
        let mut s = saved();
        s[k] = v.clone();
        reject(&s, UNKNOWN);
        full[k] = v;
    }
    full["defaultDir"] = Value::Null;
    reject(&full, UNKNOWN);
    let mut null_dir = saved();
    null_dir["defaultDir"] = Value::Null;
    reject(&null_dir, ImportError::InvalidField("settings.defaultDir"));
    let mut h = history();
    h[SENTINEL] = json!({"token":SENTINEL});
    assert_eq!(
        parse(&saved(), &h).unwrap_err(),
        ImportError::UnknownField("history.unknown_field")
    );
    for nested in [false, true] {
        let mut h = history();
        h["active"] = if nested {
            json!([{"name":"synthetic","fileObj":{SENTINEL:{"token":SENTINEL}}}])
        } else {
            json!([{"name":"synthetic",SENTINEL:{"token":SENTINEL}}])
        };
        let e = parse(&saved(), &h).unwrap_err();
        assert_eq!(
            e,
            ImportError::UnknownField(if nested {
                "history[].fileObj.unknown_field"
            } else {
                "history[].unknown_field"
            })
        );
        assert!(!format!("{e:?}").contains(SENTINEL));
    }
}

#[test]
fn c06_limits_and_unchanged_safe_settings_projection() {
    let s = serde_json::to_vec(&saved()).unwrap();
    let parse_limits = |settings: &[u8], hist: &[u8], limits| {
        raw(
            settings,
            hist,
            limits,
            DisplayPolicy::MinimalRedacted,
            SettingsCompatibility::PersistedEngineEnvelopeV1,
        )
    };
    let exact = Limits {
        settings_bytes: s.len(),
        history_bytes: HISTORY.len(),
        lines: 1,
        depth: 2,
        records: 0,
    };
    assert!(parse_limits(&s, HISTORY, exact).is_ok());
    for limits in [
        Limits {
            settings_bytes: s.len() - 1,
            ..exact
        },
        Limits {
            history_bytes: HISTORY.len() - 1,
            ..exact
        },
        Limits { lines: 0, ..exact },
        Limits { depth: 1, ..exact },
    ] {
        assert_eq!(
            parse_limits(&s, HISTORY, limits).unwrap_err(),
            ImportError::LimitExceeded
        );
    }
    let pretty = serde_json::to_vec_pretty(&saved()).unwrap();
    let lines = pretty.iter().filter(|&&b| b == b'\n').count() + 1;
    assert!(parse_limits(
        &pretty,
        HISTORY,
        Limits {
            lines,
            ..Limits::default()
        }
    )
    .is_ok());
    assert_eq!(
        parse_limits(
            &pretty,
            HISTORY,
            Limits {
                lines: lines - 1,
                ..Limits::default()
            }
        )
        .unwrap_err(),
        ImportError::LimitExceeded
    );
    let mut h = history();
    h["active"] = json!([{"name":"synthetic"}]);
    let hb = serde_json::to_vec(&h).unwrap();
    assert!(parse_limits(
        &s,
        &hb,
        Limits {
            records: 1,
            ..Limits::default()
        }
    )
    .is_ok());
    assert_eq!(
        parse_limits(
            &s,
            &hb,
            Limits {
                records: 0,
                ..Limits::default()
            }
        )
        .unwrap_err(),
        ImportError::LimitExceeded
    );
    for (depth, expected) in [(32, true), (33, false), (64, true), (65, false)] {
        let nested = format!(
            "{{\"ssh\":{}0{},{}",
            "[".repeat(depth - 1),
            "]".repeat(depth - 1),
            &String::from_utf8(s.clone()).unwrap()[1..]
        );
        let limit = if depth <= 33 { 32 } else { usize::MAX };
        assert_eq!(
            parse_limits(
                nested.as_bytes(),
                HISTORY,
                Limits {
                    depth: limit,
                    ..Limits::default()
                }
            )
            .is_ok(),
            expected
        );
    }
    let mut text = saved();
    text["defaultDir"] = json!("x".repeat(4096));
    assert!(parse(&text, &history()).is_ok());
    text["defaultDir"] = json!("x".repeat(4097));
    reject(&text, ImportError::InvalidField("settings.defaultDir"));
    text["defaultDir"] = json!("bad\ntext");
    reject(&text, ImportError::InvalidField("settings.defaultDir"));
    for md5 in [None, Some(true), Some(false)] {
        let mut s = saved();
        s.as_object_mut().unwrap().remove("deepIntegrityCheck");
        if let Some(v) = md5 {
            s["deepIntegrityCheck"] = json!(v);
        }
        s["maxConcurrent"] = json!(9999);
        let v = parse(&s, &history()).unwrap();
        assert_eq!(v.projection().settings.deep_integrity_check, md5);
        assert_eq!(v.projection().settings.max_concurrent, Some(9999));
        for key in [
            "downloadEngineSchema",
            "downloadEngines",
            "nativeDownloadEngines",
        ] {
            s.as_object_mut().unwrap().remove(key);
        }
        let bytes = serde_json::to_vec(&s).unwrap();
        let old = parse_legacy(
            LegacyBytes {
                settings: &bytes,
                history: HISTORY,
            },
            Limits::default(),
        )
        .unwrap();
        assert_eq!(v.projection(), &project_display(&old));
    }
    for value in [Value::Null, json!("true"), json!(1), json!([])] {
        let mut s = saved();
        s["deepIntegrityCheck"] = value;
        reject(&s, ImportError::InvalidField("settings.boolean"));
    }
    for value in [json!(-1), json!(1.5), json!(9007199254740992u64)] {
        let mut s = saved();
        s["maxConcurrent"] = value;
        reject(&s, ImportError::InvalidField("settings.maxConcurrent"));
    }
    let mut h = history();
    h["version"] = json!(99);
    assert_eq!(
        parse(&saved(), &h).unwrap_err(),
        ImportError::UnsupportedSchema
    );
    h = history();
    h["active"] = json!([{"name":"synthetic","networkMode":"direct","fileObj":{"networkMode":"accelerated"}}]);
    assert_eq!(parse(&saved(), &h).unwrap_err(), ImportError::ModeConflict);
    // Invalid history duplicates are checked BEFORE envelope business validation.
    let mut s = saved();
    s["downloadEngineSchema"] = json!(99);
    assert_eq!(
        parse_limits(
            &serde_json::to_vec(&s).unwrap(),
            br#"{"version":2,"version":2}"#,
            Limits::default()
        )
        .unwrap_err(),
        ImportError::InvalidJson
    );
}

#[test]
fn c07_display_only_no_engine_or_md5_execution_semantics() {
    let mut s = saved();
    select(&mut s, "http", "native");
    select(&mut s, "bio", "native");
    let mut h = history();
    for category in ["completed", "failed", "active", "extraction"] {
        h[category] = json!([{"name":"same","originalIndex":1,"verification":"verified","downloadEngine":"native","url":"https://example.invalid/synthetic"},{"name":"same","originalIndex":1}]);
    }
    let v = parse(&s, &h).unwrap();
    warning(&v, true);
    let p = v.projection();
    assert_eq!(p.records.len(), 8);
    assert!(!p.auto_start && !p.resume_supported && p.settings.preferences_display_only);
    let ids: std::collections::BTreeSet<_> = p.records.iter().map(|r| &r.row_id).collect();
    assert_eq!(ids.len(), 8);
    for r in &p.records {
        assert!(r.stopped && r.requires_human_confirmation);
        assert_eq!(r.resume_capability, "unsupported");
        assert!(r.verification_label.ends_with("current_unchecked"));
        if r.legacy_category == "completed" {
            assert_eq!(
                r.legacy_status,
                "legacy_declared_completed_current_unchecked"
            );
        } else if r.legacy_category == "failed" {
            assert_eq!(r.legacy_status, "legacy_failed_error_omitted");
        } else {
            assert_eq!(r.legacy_status, "legacy_stopped");
        }
    }
    for key in [
        "downloadEngineSchema",
        "downloadEngines",
        "nativeDownloadEngines",
    ] {
        s.as_object_mut().unwrap().remove(key);
    }
    let sb = serde_json::to_vec(&s).unwrap();
    let hb = serde_json::to_vec(&h).unwrap();
    let old = parse_legacy(
        LegacyBytes {
            settings: &sb,
            history: &hb,
        },
        Limits::default(),
    )
    .unwrap();
    assert_eq!(p, &project_display(&old));
    // No settings store, engine selection, sidecar access, or preference patch call.
}

#[test]
fn c08_pure_projection_equivalence_only_storage_gate_deferred() {
    let a = saved();
    let mut b = saved();
    select(&mut b, "ftp", "curl");
    let mut c = saved();
    select(&mut c, "http", "axel");
    let ab = serde_json::to_vec(&a).unwrap();
    let mut cb = serde_json::to_vec(&c).unwrap();
    cb.extend(std::iter::repeat_n(b' ', ab.len() - cb.len()));
    assert_eq!(ab.len(), cb.len());
    assert_ne!(ab, cb);
    let base = parse(&a, &history()).unwrap();
    assert_eq!(base, parse(&b, &history()).unwrap());
    assert_eq!(
        base,
        raw(
            &cb,
            HISTORY,
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            SettingsCompatibility::PersistedEngineEnvelopeV1
        )
        .unwrap()
    );
    let mut secret = a.clone();
    secret["token"] = json!(SENTINEL);
    assert_eq!(base, parse(&secret, &history()).unwrap());
    let pretty = serde_json::to_vec_pretty(&a).unwrap();
    assert_ne!(ab, pretty);
    assert_eq!(
        base,
        raw(
            &pretty,
            HISTORY,
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            SettingsCompatibility::PersistedEngineEnvelopeV1
        )
        .unwrap()
    );
    // This is NOT a SHA/digest/preview/commit test. Plan C08 storage remains deferred.
}
