use legacy_import::*;
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
const HISTORY: &[u8] = br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;
const MODE: SettingsCompatibility = SettingsCompatibility::PersistedEngineEnvelopeV1;
struct Fixture {
    _temp: tempfile::TempDir,
    source: PathBuf,
    destination: PathBuf,
}
impl Fixture {
    fn new(settings: &[u8]) -> Self {
        let parent = fs::canonicalize(
            std::env::var_os("COMPATIBILITY_SYNTHETIC_ROOT")
                .expect("isolated synthetic root required"),
        )
        .unwrap();
        let temp = tempfile::tempdir_in(parent).unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("destination");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&destination).unwrap();
        fs::write(source.join("settings.json"), settings).unwrap();
        fs::write(source.join("transfers.json"), HISTORY).unwrap();
        fs::write(source.join("ignored-sidecar"), b"SYNTHETIC_ONLY").unwrap();
        fs::write(destination.join("sentinel"), b"SYNTHETIC_ONLY").unwrap();
        Self {
            _temp: temp,
            source,
            destination,
        }
    }
    fn run(
        &self,
        limits: Limits,
        display: DisplayPolicy,
        mode: SettingsCompatibility,
    ) -> Result<CompatibilityPreview, ImportError> {
        let before = (snapshot(&self.source), snapshot(&self.destination));
        let result = preview_compatibility_from_files(
            &ExplicitSource::new(self.source.clone()),
            &DestinationRoot::new(self.destination.clone()),
            limits,
            display,
            mode,
        );
        assert_eq!(
            (snapshot(&self.source), snapshot(&self.destination)),
            before
        );
        result
    }
    fn preview(&self) -> CompatibilityPreview {
        self.run(Limits::default(), DisplayPolicy::MinimalRedacted, MODE)
            .unwrap()
    }
}
fn snapshot(p: &Path) -> Vec<(std::ffi::OsString, Option<Vec<u8>>)> {
    let mut items: Vec<_> = fs::read_dir(p)
        .unwrap()
        .map(|e| {
            let e = e.unwrap();
            let m = fs::symlink_metadata(e.path()).unwrap();
            (
                e.file_name(),
                if m.is_file() {
                    Some(fs::read(e.path()).unwrap())
                } else {
                    None
                },
            )
        })
        .collect();
    items.sort();
    items
}
fn saved(engine: &str) -> Vec<u8> {
    format!(r#"{{"downloadEngineSchema":2,"downloadEngines":{{"http":"aria2","bio":"inherit","ftp":"{engine}","sftp":"aria2","ftps":"curl"}},"nativeDownloadEngines":{{"http":"aria2","bio":"inherit","ftp":"{engine}","sftp":"aria2","ftps":"curl"}}}}"#).into_bytes()
}
#[test]
fn f01_existing_roots_read_only_and_explicit_mode() {
    let f = Fixture::new(&saved("aria2"));
    let p = f.preview();
    assert_eq!(p.warnings().len(), 1);
    assert_eq!(
        f.run(
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            SettingsCompatibility::Strict
        )
        .unwrap_err(),
        ImportError::UnknownField("settings.unknown_field")
    );
    let missing = f._temp.path().join("missing");
    let child = f.source.join("child");
    fs::create_dir(&child).unwrap();
    for dst in [
        missing.clone(),
        f.source.clone(),
        child,
        f.source.join("settings.json"),
        PathBuf::from("relative"),
    ] {
        assert_eq!(
            preview_compatibility_from_files(
                &ExplicitSource::new(f.source.clone()),
                &DestinationRoot::new(dst),
                Limits::default(),
                DisplayPolicy::MinimalRedacted,
                MODE
            )
            .unwrap_err(),
            ImportError::UnsafePath
        );
    }
    assert!(!missing.exists());
    assert_eq!(snapshot(&f.destination).len(), 1);
}
#[test]
fn f02_links_and_hardlinks_are_not_sources() {
    let f = Fixture::new(b"{}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let link = f._temp.path().join("alias");
        symlink(&f.source, &link).unwrap();
        assert_eq!(
            preview_compatibility_from_files(
                &ExplicitSource::new(link),
                &DestinationRoot::new(f.destination.clone()),
                Limits::default(),
                DisplayPolicy::MinimalRedacted,
                MODE
            )
            .unwrap_err(),
            ImportError::UnsafePath
        );
        // Only paths within this fresh fixture are replaced.
        let settings = f.source.join("settings.json");
        let original = f.source.join("original");
        fs::rename(&settings, &original).unwrap();
        symlink(&original, &settings).unwrap();
        assert_eq!(
            f.run(Limits::default(), DisplayPolicy::MinimalRedacted, MODE)
                .unwrap_err(),
            ImportError::UnsafePath
        );
        fs::remove_file(&settings).unwrap();
        fs::hard_link(&original, &settings).unwrap();
        assert_eq!(
            f.run(Limits::default(), DisplayPolicy::MinimalRedacted, MODE)
                .unwrap_err(),
            ImportError::UnsafePath
        );
    }
    // No intra-bounded inode-swap test: bounded's production body is frozen.
}
#[test]
fn f04_bounds_file_type_and_first_read_priority() {
    let f = Fixture::new(b"{}");
    for l in [
        Limits {
            settings_bytes: 1,
            ..Limits::default()
        },
        Limits {
            history_bytes: HISTORY.len() - 1,
            ..Limits::default()
        },
    ] {
        assert_eq!(
            f.run(l, DisplayPolicy::MinimalRedacted, MODE).unwrap_err(),
            ImportError::LimitExceeded
        );
    }
    fs::write(f.source.join("settings.json"), b"!").unwrap();
    assert_eq!(
        f.run(
            Limits {
                history_bytes: 1,
                ..Limits::default()
            },
            DisplayPolicy::MinimalRedacted,
            MODE
        )
        .unwrap_err(),
        ImportError::LimitExceeded
    );
    let s = f.source.join("settings.json");
    fs::remove_file(&s).unwrap();
    fs::create_dir(&s).unwrap();
    assert_eq!(
        f.run(Limits::default(), DisplayPolicy::MinimalRedacted, MODE)
            .unwrap_err(),
        ImportError::UnsafePath
    );
    // No read-during-growth injection or production bounded algorithm change.
}
#[test]
fn f05_engine_secret_whitespace_changes_bind_full_bytes() {
    let initial = saved("aria2");
    let f = Fixture::new(&initial);
    let a = f.preview();
    let mut changed = saved("curl");
    changed.resize(initial.len(), b' ');
    let secret = br#"{"token":"SYNTHETIC_SECRET_A"}"#;
    for bytes in [changed, [initial.as_slice(), b" "].concat()] {
        fs::write(f.source.join("settings.json"), bytes).unwrap();
        let b = f.preview();
        assert_eq!(a.projection(), b.projection());
        assert_eq!(a.warnings(), b.warnings());
        assert_ne!(a.source_stamps()[0].sha256, b.source_stamps()[0].sha256);
        assert_ne!(a.plan_digest(), b.plan_digest());
    }
    fs::write(f.source.join("settings.json"), secret).unwrap();
    let a = f.preview();
    fs::write(
        f.source.join("settings.json"),
        br#"{"token":"SYNTHETIC_SECRET_B"}"#,
    )
    .unwrap();
    let b = f.preview();
    assert_eq!(a.projection(), b.projection());
    assert_ne!(a.plan_digest(), b.plan_digest());
}
fn claim(path: &Path, role: &str) -> [u8; 32] {
    #[cfg(unix)]
    let bytes = {
        use std::os::unix::ffi::OsStrExt;
        serde_json::to_vec(&(path.as_os_str().as_bytes(), path.as_os_str().as_bytes())).unwrap()
    };
    #[cfg(not(unix))]
    let bytes = serde_json::to_vec(&(path.to_str().unwrap(), path.to_str().unwrap())).unwrap();
    let base = format!("{:x}", Sha256::digest(bytes));
    Sha256::digest(serde_json::to_vec(&("legacy-filesystem-context-v1", role, base)).unwrap())
        .into()
}
#[test]
fn f06_canonical_path_claims_same_buffer_and_repeat() {
    let f = Fixture::new(b"{}");
    let g = Fixture::new(b"{}");
    let a = f.preview();
    assert_eq!(a.plan_digest(), f.preview().plan_digest());
    for (s, d) in [
        (&f.source, &f.destination),
        (&g.source, &f.destination),
        (&f.source, &g.destination),
    ] {
        let file = preview_compatibility_from_files(
            &ExplicitSource::new(s.clone()),
            &DestinationRoot::new(d.clone()),
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            MODE,
        )
        .unwrap();
        let pure = preview_compatibility_from_bytes(
            LegacyBytes {
                settings: b"{}",
                history: HISTORY,
            },
            Limits::default(),
            DisplayPolicy::MinimalRedacted,
            MODE,
            CompatibilityContextClaims {
                source_identity: claim(s, "source"),
                destination_identity: claim(d, "destination"),
            },
        )
        .unwrap();
        assert_eq!(file.plan_digest(), pure.plan_digest());
        assert_eq!(file.source_stamps(), pure.source_stamps());
        if s != &f.source || d != &f.destination {
            assert_ne!(a.plan_digest(), file.plan_digest());
        }
    }
    assert_ne!(claim(&f.source, "source"), claim(&f.source, "destination"));
}
#[test]
fn f07_private_debug_and_inert_local_labels() {
    let f = Fixture::new(br#"{"token":"SYNTHETIC_SECRET","defaultDir":"/synthetic/private"}"#);
    fs::write(f.source.join("transfers.json"),br#"{"version":2,"completed":[{"name":"SYNTHETIC_PRIVATE_LABEL"}],"failed":[],"active":[],"extraction":[]}"#).unwrap();
    let p = f
        .run(Limits::default(), DisplayPolicy::LocalHistoryLabels, MODE)
        .unwrap();
    assert_eq!(p.projection().records[0].name, "SYNTHETIC_PRIVATE_LABEL");
    let debug = format!("{p:?}");
    for private in [
        "SYNTHETIC",
        "/synthetic",
        f.source.to_str().unwrap(),
        "projection",
        "token",
    ] {
        assert!(!debug.contains(private));
    }
    let _: &CompatibilityPreview = &p;
    assert!(!p.projection().auto_start && !p.projection().resume_supported);
    // Exact E0308 and legal construction controls live in the evidence compile check.
}
