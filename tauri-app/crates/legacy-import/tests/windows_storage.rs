#![cfg(windows)]
// Native Windows tests only. Zero tests on Mac is NOT a Windows pass.
// Run under a user-controlled temp root with trusted inherited ACLs. These tests
// attest that environment; neither the tests nor the library audit its DACL.
use legacy_import::*;
use std::{fs, path::PathBuf};
fn fixture() -> (tempfile::TempDir, PathBuf, ExplicitSource, DestinationRoot) {
    let t = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(t.path()).unwrap();
    fs::create_dir(root.join("old")).unwrap();
    fs::create_dir(root.join("new")).unwrap();
    fs::write(root.join("old/settings.json"), b"{}").unwrap();
    fs::write(
        root.join("old/transfers.json"),
        br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#,
    )
    .unwrap();
    let s = ExplicitSource::new(root.join("old"));
    let d = DestinationRoot::assume_trusted_local_ntfs_roots(root.join("new"));
    (t, root, s, d)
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
        ack_windows_directory_durability: true,
    }
}
#[test]
fn windows_default_and_durability_consent_fail_before_writes() {
    let (_t, root, s, d) = fixture();
    let default = DestinationRoot::new(root.join("new"));
    let p = preview_import(&s, &default, Limits::default()).unwrap();
    assert!(p.directory_durability_not_guaranteed());
    assert_eq!(
        commit_copy_only(&p, confirm(&p), &s, &default).unwrap_err(),
        ImportError::UnsupportedPlatform
    );
    let mut c = confirm(&p);
    c.ack_windows_directory_durability = false;
    assert_eq!(
        commit_copy_only(&p, c, &s, &d).unwrap_err(),
        ImportError::ConfirmationMismatch
    );
    assert!(fs::read_dir(root.join("new")).unwrap().next().is_none());
}
#[test]
fn windows_native_ntfs_publication_and_retry() {
    let (_t, _root, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    let r = commit_copy_only(&p, confirm(&p), &s, &d).unwrap();
    assert_eq!(
        r.publication_durability,
        PublicationDurability::WindowsDirectoryDurabilityNotGuaranteed
    );
    assert!(!r.already_imported);
    assert!(
        commit_copy_only(&p, confirm(&p), &s, &d)
            .unwrap()
            .already_imported
    );
    assert_eq!(
        list_imported_history(&d).unwrap(),
        vec![p.projection().clone()]
    );
}
#[test]
fn windows_hardlinked_source_is_rejected() {
    let (_t, root, s, d) = fixture();
    fs::hard_link(root.join("old/settings.json"), root.join("alias.json")).unwrap();
    assert_eq!(
        preview_import(&s, &d, Limits::default()).unwrap_err(),
        ImportError::UnsafePath
    );
}
#[test]
fn windows_junction_component_is_rejected() {
    let (_t, root, _s, d) = fixture();
    // mklink /J normally needs no symlink privilege. Failure is a failed test, not a skip.
    let status = std::process::Command::new("cmd")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(root.join("junction"))
        .arg(root.join("old"))
        .status()
        .unwrap();
    assert!(status.success());
    let s = ExplicitSource::new(root.join("junction"));
    assert_eq!(
        preview_import(&s, &d, Limits::default()).unwrap_err(),
        ImportError::UnsafePath
    );
}
#[test]
fn windows_existing_nonempty_bundle_never_overwritten() {
    let (_t, root, s, d) = fixture();
    let p = preview_import(&s, &d, Limits::default()).unwrap();
    let target = root.join("new/legacy-imports").join(p.import_id());
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("keep"), b"untouched").unwrap();
    assert!(commit_copy_only(&p, confirm(&p), &s, &d).is_err());
    assert_eq!(fs::read(target.join("keep")).unwrap(), b"untouched");
}
