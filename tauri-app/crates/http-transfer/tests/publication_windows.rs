#![cfg(windows)]
//! Native-only, synthetic tempdir tests. Run on NTFS with symlink permission
//! (Developer Mode or appropriate privilege). No skips that pretend native coverage.
use http_transfer::{
    publication::{windows_identity::*, *},
    CancellationToken, DownloadRequest,
};
use std::fs;

#[test]
fn hardlink_same_identity_copy_different_and_roundtrip() {
    let d = tempfile::tempdir().unwrap();
    let original = d.path().join("original");
    let linked = d.path().join("linked");
    let copied = d.path().join("copied");
    fs::write(&original, b"synthetic identity fixture").unwrap();
    fs::hard_link(&original, &linked).expect("native fixture requires hardlink-capable filesystem");
    fs::copy(&original, &copied).unwrap();
    let a = open_nofollow(&original, ObjectKind::File).unwrap();
    let b = open_nofollow(&linked, ObjectKind::File).unwrap();
    let c = open_nofollow(&copied, ObjectKind::File).unwrap();
    let id = a.identity().unwrap();
    assert!(matches!(id, FileIdentity::WindowsV1 { .. }));
    assert_eq!(id, b.identity().unwrap());
    assert_ne!(id, c.identity().unwrap());
    assert_eq!(
        serde_json::from_str::<FileIdentity>(&serde_json::to_string(&id).unwrap()).unwrap(),
        id
    );
    assert_eq!(a.identity().unwrap(), id);
}

#[test]
fn kind_checks_and_held_handle_denies_write_delete() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("file");
    fs::write(&path, b"keep").unwrap();
    assert!(open_nofollow(d.path(), ObjectKind::File).is_err());
    assert!(open_nofollow(&path, ObjectKind::Directory).is_err());
    let writer = fs::OpenOptions::new().write(true).open(&path).unwrap();
    assert!(open_nofollow(&path, ObjectKind::File).is_err());
    drop(writer);
    let subdir = d.path().join("held-directory");
    fs::create_dir(&subdir).unwrap();
    let directory = open_nofollow(&subdir, ObjectKind::Directory).unwrap();
    assert!(fs::rename(&subdir, d.path().join("moved-directory")).is_err());
    assert!(fs::remove_dir(&subdir).is_err());
    // Sharing pins the directory object, not its children; this is NOT a guard.
    fs::write(subdir.join("child"), b"child").unwrap();
    fs::remove_file(subdir.join("child")).unwrap();
    let file = open_nofollow(&path, ObjectKind::File).unwrap();
    assert!(fs::OpenOptions::new().write(true).open(&path).is_err());
    assert!(fs::remove_file(&path).is_err());
    assert!(fs::rename(&path, d.path().join("moved")).is_err());
    assert!(file.identity().is_ok());
    assert!(directory.identity().is_ok());
    drop(file);
    assert!(fs::OpenOptions::new().write(true).open(&path).is_ok());
    drop(directory);
    fs::rename(&subdir, d.path().join("moved-directory")).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"keep");
}

#[test]
fn file_directory_and_dangling_reparse_points_are_rejected_without_following() {
    let d = tempfile::tempdir().unwrap();
    let file = d.path().join("target");
    let subdir = d.path().join("directory");
    fs::write(&file, b"keep target").unwrap();
    fs::create_dir(&subdir).unwrap();
    let link = d.path().join("file-link");
    let dir_link = d.path().join("directory-link");
    let dangling = d.path().join("dangling-link");
    std::os::windows::fs::symlink_file(&file, &link).expect(
        "native reparse test requires symlink privilege; do not count as passed if unavailable",
    );
    std::os::windows::fs::symlink_dir(&subdir, &dir_link).unwrap();
    std::os::windows::fs::symlink_file(d.path().join("absent"), &dangling).unwrap();
    for (path, kind) in [
        (&link, ObjectKind::File),
        (&dir_link, ObjectKind::Directory),
        (&dangling, ObjectKind::File),
    ] {
        assert!(matches!(
            open_nofollow(path, kind),
            Err(PublicationError::Conflict)
        ));
        assert!(fs::symlink_metadata(path).unwrap().file_type().is_symlink());
    }
    assert_eq!(fs::read(&file).unwrap(), b"keep target");
}

#[test]
fn identity_serialization_preserves_high_bits_and_volume() {
    let a = FileIdentity::WindowsV1 {
        volume_serial: u64::MAX,
        file_id: [255; 16],
    };
    let mut high_bits = [255; 16];
    high_bits[15] = 254;
    assert_ne!(
        a,
        FileIdentity::WindowsV1 {
            volume_serial: u64::MAX,
            file_id: high_bits
        }
    );
    assert_ne!(
        a,
        FileIdentity::WindowsV1 {
            volume_serial: 1,
            file_id: [255; 16]
        }
    );
    assert_eq!(
        a,
        serde_json::from_str::<FileIdentity>(&serde_json::to_string(&a).unwrap()).unwrap()
    );
}

#[tokio::test]
async fn identity_helper_does_not_enable_any_publication_entrypoint_or_ack() {
    let d = tempfile::tempdir().unwrap();
    let binding = PublicationBinding {
        store_uuid: "11111111-1111-4111-8111-111111111111".into(),
        task_uuid: "22222222-2222-4222-8222-222222222222".into(),
        publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
        origin_generation: 1,
        metadata_digest: "a".repeat(64),
    };
    let request = DownloadRequest {
        url: "http://127.0.0.1:1/not-requested".into(),
        destination: d.path().join("foreign-final"),
        size: Some(4),
        md5: None,
    };
    assert!(matches!(
        PublicationContext::bind(binding.clone(), &request).await,
        Err(PublicationError::UnsupportedIdentity)
    ));
    let parent = open_nofollow(d.path(), ObjectKind::Directory).unwrap();
    let context = PublicationContext {
        binding,
        destination: request.destination,
        source_identity: "b".repeat(64),
        expected_size: Some(4),
        expected_md5: None,
        parent_identity: parent.identity().unwrap(),
    };
    fs::write(&context.destination, b"keep").unwrap();
    fs::write(context.anchor_path(), b"foreign anchor").unwrap();
    fs::write(context.receipt_path(), b"foreign receipt").unwrap();
    assert!(matches!(
        OwnedPublication::create(context.clone()),
        Err(PublicationError::UnsupportedIdentity)
    ));
    assert!(matches!(
        inspect_publication(&context).await,
        Err(PublicationError::UnsupportedIdentity)
    ));
    assert!(matches!(
        publish_prepared(&context, &CancellationToken::new()).await,
        Err(PublicationError::UnsupportedIdentity)
    ));
    let receipt = PublishedReceipt {
        schema: 1,
        stream_cleanup: None,
        context: context.clone(),
        bytes: 4,
        observed_total: Some(4),
        md5_verified: false,
        content_sha256: "c".repeat(64),
        anchor_identity: FileIdentity::WindowsV1 {
            volume_serial: 0,
            file_id: [1; 16],
        },
    };
    assert!(matches!(
        ack_publication(&CommittedPublicationAck {
            receipt,
            committed_revision: 1,
        })
        .await,
        Err(PublicationError::UnsupportedIdentity)
    ));
    assert_eq!(fs::read(&context.destination).unwrap(), b"keep");
    assert_eq!(fs::read(context.anchor_path()).unwrap(), b"foreign anchor");
    assert_eq!(
        fs::read(context.receipt_path()).unwrap(),
        b"foreign receipt"
    );
    assert_eq!(fs::read_dir(d.path()).unwrap().count(), 3);
}
