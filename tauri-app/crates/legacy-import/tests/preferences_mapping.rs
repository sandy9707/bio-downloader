use legacy_import::preferences_mapping::{
    propose_preferences, CurrentPreferenceValues, Md5Disposition, PreferenceChoices,
    PreferenceProposal,
};
use legacy_import::*;
use serde_json::{json, Value};

const EMPTY_HISTORY: &[u8] =
    br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;

fn parse_bytes(settings: &[u8], history: &[u8]) -> Result<SafeProjection, ImportError> {
    parse_legacy_with_policy(
        LegacyBytes { settings, history },
        Limits::default(),
        DisplayPolicy::LocalHistoryLabels,
    )
    .map(|validated| project_display(&validated))
}
fn source(settings: Value) -> SafeSettings {
    parse_bytes(&serde_json::to_vec(&settings).unwrap(), EMPTY_HISTORY)
        .unwrap()
        .settings
}
fn proposal(source: &SafeSettings, current: bool, selected: bool) -> PreferenceProposal {
    propose_preferences(
        source,
        &CurrentPreferenceValues {
            verify_md5_default: current,
            revision: 7,
        },
        PreferenceChoices {
            adopt_verify_md5_default: selected,
        },
    )
}

#[test]
fn p01_missing_never_patches_either_current_value() {
    let s = source(json!({}));
    assert_eq!(s.deep_integrity_check, None);
    for current in [false, true] {
        for selected in [false, true] {
            let p = proposal(&s, current, selected);
            assert_eq!(p.verify_md5_default_patch, None);
            assert_eq!(p.verify_md5_default_patch.unwrap_or(current), current);
            assert_eq!(p.expected_revision, 7);
            assert_eq!(
                p.disposition,
                if selected {
                    Md5Disposition::Missing
                } else {
                    Md5Disposition::NotSelected
                }
            );
        }
    }
    // A new-install false snapshot remains false; no mapper default is applied.
    assert!(!proposal(&s, false, true)
        .verify_md5_default_patch
        .unwrap_or(false));
}

#[test]
fn p02_true_requires_explicit_field_choice() {
    let s = source(json!({"deepIntegrityCheck":true}));
    let before = s.clone();
    for current in [false, true] {
        let unselected = proposal(&s, current, false);
        assert_eq!(unselected.verify_md5_default_patch, None);
        assert_eq!(unselected.disposition, Md5Disposition::NotSelected);
        let selected = proposal(&s, current, true);
        assert_eq!(selected.verify_md5_default_patch, Some(true));
        assert_eq!(
            selected.disposition,
            if current {
                Md5Disposition::SelectedUnchanged
            } else {
                Md5Disposition::SelectedChange
            }
        );
    }
    assert_eq!(s, before);
    assert!(s.preferences_display_only);
}

#[test]
fn p03_selected_false_is_not_missing_and_unselected_preserves_true() {
    let s = source(json!({"deepIntegrityCheck":false}));
    for current in [false, true] {
        let p = proposal(&s, current, true);
        assert_eq!(p.verify_md5_default_patch, Some(false));
        assert_eq!(
            p.disposition,
            if current {
                Md5Disposition::SelectedChange
            } else {
                Md5Disposition::SelectedUnchanged
            }
        );
        let unselected = proposal(&s, current, false);
        assert_eq!(unselected.verify_md5_default_patch, None);
        assert_eq!(
            unselected.verify_md5_default_patch.unwrap_or(current),
            current
        );
        assert_eq!(unselected.disposition, Md5Disposition::NotSelected);
    }
}

#[test]
fn p04_parser_rejects_actual_null_wrong_types_and_duplicate_bytes() {
    // Intentionally parser-only: rejected raw inputs never become mapper inputs.
    for value in [Value::Null, json!("true"), json!(1), json!({}), json!([])] {
        let bytes = serde_json::to_vec(&json!({"deepIntegrityCheck":value})).unwrap();
        let e = parse_bytes(&bytes, EMPTY_HISTORY).unwrap_err();
        assert_eq!(e, ImportError::InvalidField("settings.boolean"));
        assert_eq!(e.to_string(), "InvalidField(\"settings.boolean\")");
    }
    let e = parse_bytes(
        br#"{"deepIntegrityCheck":true,"deepIntegrityCheck":false}"#,
        EMPTY_HISTORY,
    )
    .unwrap_err();
    assert_eq!(e, ImportError::InvalidJson);
    assert_eq!(e.to_string(), "InvalidJson");
}

#[test]
fn p05_known_engine_and_other_unapproved_settings_still_rejected() {
    let engine = json!({"deepIntegrityCheck":true,"downloadEngineSchema":2,"downloadEngines":{"http":"aria2","bio":"inherit","ftp":"aria2","sftp":"aria2","ftps":"curl"},"nativeDownloadEngines":{"http":"aria2","bio":"inherit","ftp":"aria2","sftp":"aria2","ftps":"curl"}});
    for value in [
        engine,
        json!({"stagingEnabled":true}),
        json!({"desktopRemoteEnabled":true}),
    ] {
        assert_eq!(
            parse_bytes(&serde_json::to_vec(&value).unwrap(), EMPTY_HISTORY).unwrap_err(),
            ImportError::UnknownField("settings.unknown_field")
        );
    }
}

#[test]
fn p06_sensitive_omission_and_unknown_rejection_do_not_echo_raw_fields() {
    let sentinel = "SYNTHETIC_PRIVATE_SENTINEL";
    let s = source(
        json!({"deepIntegrityCheck":true,"token":sentinel,"Cookie":sentinel,"cookie":sentinel,"ssh":{"key":sentinel},"pluginPath":sentinel}),
    );
    assert!(!format!("{s:?}").contains(sentinel));
    let p = proposal(&s, false, true);
    assert_eq!(p.verify_md5_default_patch, Some(true));
    assert!(!format!("{p:?}").contains(sentinel));
    let bytes = serde_json::to_vec(&json!({"SYNTHETIC_UNKNOWN_KEY":{"nested":sentinel}})).unwrap();
    let e = parse_bytes(&bytes, EMPTY_HISTORY).unwrap_err();
    assert_eq!(e, ImportError::UnknownField("settings.unknown_field"));
    assert_eq!(format!("{e:?}"), "UnknownField(\"settings.unknown_field\")");
}

#[test]
fn p07_deterministic_limited_candidate_binds_revision_without_cas() {
    let s = source(
        json!({"deepIntegrityCheck":true,"maxConcurrent":9381,"defaultDir":"/synthetic/PRIVATE_DIRECTORY"}),
    );
    assert_eq!(
        s.default_directory_display.as_deref(),
        Some("/synthetic/PRIVATE_DIRECTORY")
    );
    assert_eq!(s.max_concurrent, Some(9381));
    let before = s.clone();
    let current = CurrentPreferenceValues {
        verify_md5_default: false,
        revision: 7,
    };
    let choices = PreferenceChoices {
        adopt_verify_md5_default: true,
    };
    let p = propose_preferences(&s, &current, choices);
    assert_eq!(p, propose_preferences(&s, &current, choices));
    // Exhaustive destructuring deliberately forbids hidden original-field storage.
    let PreferenceProposal {
        expected_revision,
        verify_md5_default_patch,
        disposition,
    } = p;
    assert_eq!(
        (expected_revision, verify_md5_default_patch, disposition),
        (7, Some(true), Md5Disposition::SelectedChange)
    );
    assert_eq!(format!("{p:?}"), "PreferenceProposal { expected_revision: 7, verify_md5_default_patch: Some(true), disposition: SelectedChange }");
    assert_eq!(proposal(&s, false, false).verify_md5_default_patch, None);
    for revision in [0, 8, 9_007_199_254_740_991, u64::MAX] {
        let next = propose_preferences(
            &s,
            &CurrentPreferenceValues {
                verify_md5_default: false,
                revision,
            },
            choices,
        );
        assert_eq!(next.expected_revision, revision); // binding, not host revision validation
        assert_eq!(next.verify_md5_default_patch, Some(true));
        assert_ne!(p, next);
    }
    assert_eq!(current.revision, 7);
    assert!(!current.verify_md5_default);
    assert_eq!(s, before);
}

#[test]
fn p08_mapping_preserves_history_identity_and_inert_projection() {
    let settings = br#"{"deepIntegrityCheck":true}"#;
    let h = json!({"version":2,"completed":[{"name":"same","originalIndex":1,"verification":"verified"},{"name":"same","originalIndex":1,"verification":"mismatch"}],"failed":[{"name":"failed"}],"active":[{"name":"active","status":"running"}],"extraction":[{"name":"extract","status":"queued"}]});
    let bytes = serde_json::to_vec(&h).unwrap();
    let projection = parse_bytes(settings, &bytes).unwrap();
    let before = projection.clone();
    assert_eq!(projection, parse_bytes(settings, &bytes).unwrap());
    assert_ne!(projection.records[0].row_id, projection.records[1].row_id);
    let mut changed = bytes.clone();
    changed.push(b' ');
    let changed = parse_bytes(settings, &changed).unwrap();
    assert_ne!(projection.records[0].row_id, changed.records[0].row_id);
    for selected in [false, true] {
        let p = proposal(&projection.settings, false, selected);
        assert_eq!(
            p.verify_md5_default_patch,
            if selected { Some(true) } else { None }
        );
        assert_eq!(projection, before);
    }
    assert!(!projection.auto_start && !projection.resume_supported);
    assert!(projection.settings.preferences_display_only);
    assert_eq!(projection.records.len(), 5);
    assert!(projection.records.iter().all(|r| r.stopped
        && r.requires_human_confirmation
        && r.resume_capability == "unsupported"));
    for row in &projection.records[..2] {
        assert_eq!(
            row.legacy_status,
            "legacy_declared_completed_current_unchecked"
        );
        assert!(row.verification_label.ends_with("current_unchecked"));
    }
    assert_eq!(
        projection.records[2].legacy_status,
        "legacy_failed_error_omitted"
    );
    assert!(projection.records[3..]
        .iter()
        .all(|r| r.legacy_status == "legacy_stopped"));
}
