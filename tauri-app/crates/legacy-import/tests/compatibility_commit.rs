#![cfg(feature = "compatibility-commit-experiment")]
use legacy_import::*;
use serde_json::{json, Value};
use std::{fs, path::PathBuf};
const H: &[u8] = br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;
fn root() -> PathBuf {
    let p = fs::canonicalize(
        std::env::var_os("COMPATIBILITY_SYNTHETIC_ROOT").expect("explicit synthetic root"),
    )
    .unwrap();
    assert!(p.ends_with("pro-tauri-3.0.0-20261121/compatibility-commit-evidence/synthetic"));
    let p = p.join(format!("case-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&p).unwrap();
    p
}
struct Case {
    root: PathBuf,
    s: ExplicitSource,
    d: DestinationRoot,
    o: CompatibilityCommitOptions,
}
impl Case {
    fn new() -> Self {
        let root = root();
        fs::create_dir(root.join("source")).unwrap();
        fs::create_dir(root.join("destination")).unwrap();
        fs::write(root.join("source/settings.json"), b"{}").unwrap();
        fs::write(root.join("source/transfers.json"), H).unwrap();
        Self {
            s: ExplicitSource::new(root.join("source")),
            d: DestinationRoot::new(root.join("destination")),
            root,
            o: CompatibilityCommitOptions {
                limits: Limits::default(),
                display: DisplayPolicy::MinimalRedacted,
                compatibility: SettingsCompatibility::Strict,
            },
        }
    }
    fn preview(&self) -> CompatibilityPreview {
        preview_compatibility_from_files(
            &self.s,
            &self.d,
            self.o.limits,
            self.o.display,
            self.o.compatibility,
        )
        .unwrap()
    }
    fn commit(
        &self,
        c: &ConfirmedCompatibilityPlan,
    ) -> Result<CompatibilityImportReceipt, CompatibilityCommitError> {
        commit_compatibility_copy_only(c, &self.s, &self.d, self.o)
    }
    fn target(&self, p: &CompatibilityPreview) -> PathBuf {
        self.root
            .join("destination/legacy-compat-imports")
            .join(p.plan_digest())
    }
}
fn ack(p: &CompatibilityPreview) -> CompatibilityAcknowledgements {
    CompatibilityAcknowledgements {
        plan_digest: p.plan_digest().into(),
        acknowledge_history_only: true,
        acknowledge_no_auto_resume: true,
        acknowledge_relogin: true,
        acknowledge_settings_display_only: true,
        source_application_stopped: true,
        acknowledge_engine_settings_not_migrated: true,
        ack_local_labels: true,
    }
}
fn confirm(p: &CompatibilityPreview) -> ConfirmedCompatibilityPlan {
    confirm_compatibility_plan(p, ack(p)).unwrap()
}
fn envelope(ftp: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({"downloadEngineSchema":2,"downloadEngines":{"http":"aria2","bio":"inherit","ftp":ftp,"sftp":"aria2","ftps":"curl"},"nativeDownloadEngines":{"http":"native","bio":"native","ftp":ftp,"sftp":"aria2","ftps":"curl"}})).unwrap()
}
#[test]
fn a01_closed_loop_ack_and_isolation() {
    for display in [
        DisplayPolicy::MinimalRedacted,
        DisplayPolicy::LocalHistoryLabels,
    ] {
        let mut c = Case::new();
        c.o.display = display;
        for name in ["x.aria2", "x.st", "transfers.json.bak", "account.json"] {
            fs::write(c.root.join("source").join(name), b"KEEP").unwrap();
        }
        for name in ["CURRENT", "settings.json"] {
            fs::write(c.root.join("destination").join(name), b"KEEP").unwrap();
        }
        let p = c.preview();
        for n in 0..8 {
            let mut a = ack(&p);
            match n {
                0 => a.plan_digest = "wrong".into(),
                1 => a.acknowledge_history_only = false,
                2 => a.acknowledge_no_auto_resume = false,
                3 => a.acknowledge_relogin = false,
                4 => a.acknowledge_settings_display_only = false,
                5 => a.source_application_stopped = false,
                6 => a.acknowledge_engine_settings_not_migrated = false,
                7 => {
                    if display == DisplayPolicy::MinimalRedacted {
                        continue;
                    }
                    a.ack_local_labels = false
                }
                _ => unreachable!(),
            };
            assert!(confirm_compatibility_plan(&p, a).is_err());
        }
        assert!(!c.root.join("destination/legacy-compat-imports").exists());
        let token = confirm(&p);
        assert!(!c.commit(&token).unwrap().already_imported);
        assert!(c.commit(&token).unwrap().already_imported);
        let snapshots = list_compatibility_imported_history(&c.d).unwrap();
        assert_eq!(snapshots[0].projection(), p.projection());
        assert_eq!(snapshots[0].warnings(), p.warnings());
        assert!(list_imported_history(&c.d).unwrap().is_empty());
        assert_eq!(fs::read_dir(c.target(&p)).unwrap().count(), 3);
        for name in ["CURRENT", "settings.json"] {
            assert_eq!(
                fs::read(c.root.join("destination").join(name)).unwrap(),
                b"KEEP"
            );
        }
        for name in ["x.aria2", "x.st", "transfers.json.bak", "account.json"] {
            assert_eq!(fs::read(c.root.join("source").join(name)).unwrap(), b"KEEP");
        }
        assert_eq!(
            fs::read(c.root.join("source/settings.json")).unwrap(),
            b"{}"
        );
        assert_eq!(fs::read(c.root.join("source/transfers.json")).unwrap(), H);
    }
}
#[test]
fn a02_ignored_engine_change_rejects_even_existing() {
    for existing in [false, true] {
        let mut c = Case::new();
        c.o.compatibility = SettingsCompatibility::PersistedEngineEnvelopeV1;
        fs::write(c.root.join("source/settings.json"), envelope("aria2")).unwrap();
        let p = c.preview();
        let token = confirm(&p);
        if existing {
            c.commit(&token).unwrap();
        }
        fs::write(c.root.join("source/settings.json"), envelope("curl")).unwrap();
        let q = c.preview();
        assert_eq!(p.projection(), q.projection());
        assert_eq!(p.warnings(), q.warnings());
        assert_ne!(p.plan_digest(), q.plan_digest());
        assert_eq!(
            c.commit(&token),
            Err(CompatibilityCommitError::NotPublished(
                ImportError::SourceChanged
            ))
        );
        assert_eq!(c.target(&p).exists(), existing);
    }
}
#[test]
fn a03_reader_strict_tamper_and_old_domain() {
    for field in 0..12 {
        let c = Case::new();
        let p = c.preview();
        let token = confirm(&p);
        c.commit(&token).unwrap();
        let path = c.target(&p).join("manifest.json");
        let mut m: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        match field {
            0 => m["manifest_version"] = json!(2),
            1 => m["manifest_version"] = json!(99),
            2 => m["extra"] = json!(true),
            3 => m["history_sha256"] = json!("0".repeat(64)),
            4 => m["source_files"][0]["role"] = json!("history"),
            5 => {
                m["warnings"] = json!([{"category":"bad","dropped_top_level_fields":3,"validated_engine_entries":10}])
            }
            6 => m["auto_start"] = json!(true),
            7 => m["source_files"][0]["bytes"] = json!(999999999),
            8 => m["import_id"] = json!("0".repeat(64)),
            9 => m["projection_schema"] = json!(3),
            10 => m["context_binding"] = json!("invented"),
            11 => m["source_identity"][0] = json!(42),
            _ => unreachable!(),
        };
        let b = serde_json::to_vec(&m).unwrap();
        fs::write(&path, &b).unwrap();
        assert!(list_compatibility_imported_history(&c.d).is_err());
        assert!(c.commit(&token).is_err());
        assert_eq!(fs::read(path).unwrap(), b);
    }
    let c = Case::new();
    let p = c.preview();
    c.commit(&confirm(&p)).unwrap();
    let old = c
        .root
        .join("destination/legacy-imports")
        .join(p.plan_digest());
    fs::create_dir_all(&old).unwrap();
    for n in [
        "manifest.json",
        "history-display.json",
        "settings-projection.json",
    ] {
        fs::copy(c.target(&p).join(n), old.join(n)).unwrap();
    }
    assert_eq!(
        list_imported_history(&c.d).unwrap_err(),
        ImportError::UnsupportedSchema
    );
}
#[test]
fn a04_options_roots_and_invented_context() {
    let c = Case::new();
    let p = c.preview();
    let token = confirm(&p);
    for n in 0..7 {
        let mut o = c.o;
        match n {
            0 => o.limits.settings_bytes += 1,
            1 => o.limits.history_bytes += 1,
            2 => o.limits.lines += 1,
            3 => o.limits.depth += 1,
            4 => o.limits.records += 1,
            5 => o.display = DisplayPolicy::LocalHistoryLabels,
            6 => o.compatibility = SettingsCompatibility::PersistedEngineEnvelopeV1,
            _ => unreachable!(),
        };
        assert_eq!(
            commit_compatibility_copy_only(&token, &c.s, &c.d, o),
            Err(CompatibilityCommitError::NotPublished(
                ImportError::ConfirmationMismatch
            ))
        );
    }
    let other = Case::new();
    assert!(commit_compatibility_copy_only(&token, &other.s, &c.d, c.o).is_err());
    assert!(commit_compatibility_copy_only(&token, &c.s, &other.d, c.o).is_err());
    let pure = preview_compatibility_from_bytes(
        LegacyBytes {
            settings: b"{}",
            history: H,
        },
        c.o.limits,
        c.o.display,
        c.o.compatibility,
        CompatibilityContextClaims {
            source_identity: [0; 32],
            destination_identity: [0; 32],
        },
    )
    .unwrap();
    assert_eq!(
        c.commit(&confirm(&pure)),
        Err(CompatibilityCommitError::NotPublished(
            ImportError::SourceChanged
        ))
    );
    assert!(!c.target(&p).exists());
}
#[test]
fn a05_partial_not_visible_and_exact_staging_names() {
    let c = Case::new();
    let store = c.root.join("destination/legacy-compat-imports");
    fs::create_dir(&store).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&store, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let stage = store.join(format!(".staging-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&stage).unwrap();
    fs::write(stage.join("history-display.json"), b"partial").unwrap();
    assert!(list_compatibility_imported_history(&c.d)
        .unwrap()
        .is_empty());
    fs::create_dir(store.join(".staging-not-uuid")).unwrap();
    assert!(list_compatibility_imported_history(&c.d).is_err());
    assert_eq!(
        fs::read(stage.join("history-display.json")).unwrap(),
        b"partial"
    );
}
#[test]
fn a06_no_overwrite_empty_or_nonempty_target() {
    for content in [false, true] {
        let c = Case::new();
        let p = c.preview();
        let target = c.target(&p);
        fs::create_dir_all(&target).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(target.parent().unwrap(), fs::Permissions::from_mode(0o700))
                .unwrap();
        }
        if content {
            fs::write(target.join("sentinel"), b"KEEP").unwrap();
        }
        assert!(c.commit(&confirm(&p)).is_err());
        assert_eq!(fs::read_dir(&target).unwrap().count(), usize::from(content));
        if content {
            assert_eq!(fs::read(target.join("sentinel")).unwrap(), b"KEEP");
        }
    }
}
#[test]
fn a07_repeat_malformed_payload_extra_and_duplicate() {
    for n in 0..4 {
        let c = Case::new();
        let p = c.preview();
        let token = confirm(&p);
        c.commit(&token).unwrap();
        let target = c.target(&p);
        match n {
            0 => fs::write(target.join("extra"), b"KEEP").unwrap(),
            1 => fs::write(target.join("history-display.json"), b"{}").unwrap(),
            2 => fs::write(target.join("settings-projection.json"), b"{}").unwrap(),
            3 => fs::write(
                target.join("manifest.json"),
                br#"{"manifest_version":3,"manifest_version":3}"#,
            )
            .unwrap(),
            _ => unreachable!(),
        };
        assert!(c.commit(&token).is_err());
        assert!(list_compatibility_imported_history(&c.d).is_err());
    }
}
#[test]
#[cfg(unix)]
fn a08_unsafe_source_and_reader_paths() {
    use std::os::unix::fs::symlink;
    let c = Case::new();
    let p = c.preview();
    let token = confirm(&p);
    fs::hard_link(
        c.root.join("source/settings.json"),
        c.root.join("source/settings-link"),
    )
    .unwrap();
    assert!(c.commit(&token).is_err());
    assert!(!c.target(&p).exists());
    let c = Case::new();
    let p = c.preview();
    c.commit(&confirm(&p)).unwrap();
    symlink(c.root.join("source"), c.target(&p).join("extra-link")).unwrap();
    assert!(list_compatibility_imported_history(&c.d).is_err());
    let c = Case::new();
    symlink(c.root.join("source"), c.root.join("alias")).unwrap();
    assert!(preview_compatibility_from_files(
        &ExplicitSource::new(c.root.join("alias")),
        &c.d,
        c.o.limits,
        c.o.display,
        c.o.compatibility
    )
    .is_err());
    assert!(preview_compatibility_from_files(
        &c.s,
        &DestinationRoot::new(c.root.clone()),
        c.o.limits,
        c.o.display,
        c.o.compatibility
    )
    .is_err());
}
