#![cfg(unix)]
use http_transfer::CancellationToken;
use http_transfer::{publication::*, DownloadRequest};
use sha2::{Digest, Sha256};
use std::io::Write;
// Child deliberately exits without unwinding: only synthetic tempfile-owned evidence.
#[test]
fn crash_child() {
    let Ok(raw) = std::env::var("HTTP_PUBLICATION_TEST_CONTEXT") else {
        return;
    };
    let c: PublicationContext = serde_json::from_str(&raw).unwrap();
    let cut = std::env::var("HTTP_PUBLICATION_TEST_CUT").unwrap();
    let mut w = OwnedPublication::create(c.clone()).unwrap();
    w.write_all(b"abcdef").unwrap();
    if cut == "anchor" {
        std::process::exit(0);
    }
    w.prepare(Some(6)).unwrap();
    if cut == "prepared" {
        std::process::exit(0);
    }
    std::fs::hard_link(c.anchor_path(), &c.destination).unwrap();
    if cut == "linked" {
        std::process::exit(0);
    }
    std::fs::File::open(c.destination.parent().unwrap())
        .unwrap()
        .sync_all()
        .unwrap();
    if cut == "synced" {
        std::process::exit(0);
    }
    std::fs::remove_file(c.anchor_path()).unwrap();
    if cut == "anchor_unlinked" {
        std::process::exit(0);
    }
    std::fs::remove_file(c.receipt_path()).unwrap();
    std::process::exit(0);
}
#[tokio::test]
async fn independent_process_exit_recovery_at_six_local_boundaries() {
    for cut in [
        "anchor",
        "prepared",
        "linked",
        "synced",
        "anchor_unlinked",
        "receipt_unlinked",
    ] {
        let (_d, c) = fixture().await;
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "crash_child", "--nocapture"])
            .env(
                "HTTP_PUBLICATION_TEST_CONTEXT",
                serde_json::to_string(&c).unwrap(),
            )
            .env("HTTP_PUBLICATION_TEST_CUT", cut)
            .status()
            .unwrap();
        assert!(status.success());
        match cut {
            "anchor" | "anchor_unlinked" => assert!(matches!(
                inspect_publication(&c).await,
                Err(PublicationError::IncompletePublication)
            )),
            "prepared" => assert!(matches!(
                inspect_publication(&c).await.unwrap(),
                RecoveryDecision::PreparedNotPublished(_)
            )),
            "receipt_unlinked" => assert!(matches!(
                inspect_publication(&c).await,
                Err(PublicationError::Conflict)
            )),
            _ => {
                for _ in 0..3 {
                    assert!(matches!(
                        inspect_publication(&c).await.unwrap(),
                        RecoveryDecision::OwnedPublished(_)
                    ));
                }
            }
        }
    }
}
#[tokio::test]
async fn reserved_names_cannot_alias_owned_sidecars() {
    let (_d, c) = fixture().await;
    for n in [
        ".http-publication.lock",
        ".http-publication-33333333-3333-4333-8333-333333333333.anchor",
        "x.http-transfer.lock",
    ] {
        let mut other = c.clone();
        other.destination = c.destination.with_file_name(n);
        assert!(matches!(
            OwnedPublication::create(other),
            Err(PublicationError::InvalidContext)
        ));
    }
}
async fn prepared(c: &PublicationContext) -> PublishedReceipt {
    let c = c.clone();
    tokio::task::spawn_blocking(move || {
        let mut w = OwnedPublication::create(c).unwrap();
        w.write_all(b"abcdef").unwrap();
        w.prepare(Some(6)).unwrap()
    })
    .await
    .unwrap()
}
#[tokio::test]
async fn prepared_publish_ack_and_repeated_ack() {
    let (_d, c) = fixture().await;
    let r = prepared(&c).await;
    assert!(!c.destination.exists());
    assert_eq!(
        inspect_publication(&c).await.unwrap(),
        RecoveryDecision::PreparedNotPublished(r.clone())
    );
    let published = publish_prepared(&c, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(published, r);
    for _ in 0..3 {
        assert_eq!(
            inspect_publication(&c).await.unwrap(),
            RecoveryDecision::OwnedPublished(r.clone())
        );
    }
    assert!(c.anchor_path().exists());
    assert!(c.receipt_path().exists());
    let ack = CommittedPublicationAck {
        receipt: r,
        committed_revision: 42,
    };
    assert_eq!(
        ack_publication(&ack).await.unwrap(),
        CleanupOutcome::Cleaned
    );
    assert_eq!(
        ack_publication(&ack).await.unwrap(),
        CleanupOutcome::AlreadyClean
    );
    assert_eq!(std::fs::read(&c.destination).unwrap(), b"abcdef");
}
#[tokio::test]
async fn same_hash_different_identity_never_adopted_or_deleted() {
    let (_d, c) = fixture().await;
    let r = prepared(&c).await;
    std::fs::write(&c.destination, b"abcdef").unwrap();
    assert!(matches!(
        inspect_publication(&c).await,
        Err(PublicationError::IdentityMismatch)
    ));
    assert!(ack_publication(&CommittedPublicationAck {
        receipt: r,
        committed_revision: 1
    })
    .await
    .is_err());
    assert!(c.anchor_path().exists());
    assert!(c.receipt_path().exists());
    assert_eq!(std::fs::read(&c.destination).unwrap(), b"abcdef");
}
#[tokio::test]
async fn same_inode_mutation_is_detected() {
    let (_d, c) = fixture().await;
    prepared(&c).await;
    publish_prepared(&c, &CancellationToken::new())
        .await
        .unwrap();
    std::fs::write(c.anchor_path(), b"ABCDEF").unwrap();
    assert!(matches!(
        inspect_publication(&c).await,
        Err(PublicationError::ContentMismatch)
    ));
}
#[tokio::test]
async fn foreign_store_nonce_task_generation_and_metadata_rejected() {
    let (_d, c) = fixture().await;
    let r = prepared(&c).await;
    for field in [
        "store_uuid",
        "task_uuid",
        "publication_uuid",
        "origin_generation",
        "metadata_digest",
    ] {
        let mut v = serde_json::to_value(&r).unwrap();
        v["context"]["binding"][field] = if field == "origin_generation" {
            serde_json::json!(999)
        } else {
            serde_json::json!("wrong")
        };
        std::fs::write(c.receipt_path(), serde_json::to_vec(&v).unwrap()).unwrap();
        assert!(matches!(
            inspect_publication(&c).await,
            Err(PublicationError::ForeignReceipt)
        ));
    }
}
#[tokio::test]
async fn late_cancel_prepared_preserves_and_published_wins() {
    let (_d, c) = fixture().await;
    prepared(&c).await;
    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(matches!(
        publish_prepared(&c, &cancel).await,
        Err(PublicationError::Cancelled)
    ));
    assert!(!c.destination.exists());
    let r = publish_prepared(&c, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(publish_prepared(&c, &cancel).await.unwrap(), r);
}
#[tokio::test]
async fn ack_recovers_each_unlink_cut_without_touching_foreign_nonce() {
    for cut in 0..3 {
        let (_d, c) = fixture().await;
        let r = prepared(&c).await;
        publish_prepared(&c, &CancellationToken::new())
            .await
            .unwrap();
        let foreign = c
            .destination
            .with_file_name(".http-publication-foreign.anchor");
        std::fs::write(&foreign, b"keep").unwrap();
        if cut >= 1 {
            std::fs::remove_file(c.anchor_path()).unwrap();
        }
        if cut >= 2 {
            std::fs::remove_file(c.receipt_path()).unwrap();
        }
        ack_publication(&CommittedPublicationAck {
            receipt: r,
            committed_revision: 1,
        })
        .await
        .unwrap();
        assert_eq!(std::fs::read(foreign).unwrap(), b"keep");
        assert_eq!(std::fs::read(&c.destination).unwrap(), b"abcdef");
    }
}
#[tokio::test]
async fn replaced_anchor_or_receipt_prevents_ack_cleanup() {
    for replace_anchor in [true, false] {
        let (_d, c) = fixture().await;
        let r = prepared(&c).await;
        publish_prepared(&c, &CancellationToken::new())
            .await
            .unwrap();
        if replace_anchor {
            std::fs::remove_file(c.anchor_path()).unwrap();
            std::fs::write(c.anchor_path(), b"abcdef").unwrap();
        } else {
            std::fs::write(c.receipt_path(), b"foreign").unwrap();
        }
        assert!(ack_publication(&CommittedPublicationAck {
            receipt: r,
            committed_revision: 1
        })
        .await
        .is_err());
        assert!(c.anchor_path().exists());
        assert!(c.receipt_path().exists());
    }
}
#[tokio::test]
async fn no_adoption_of_legacy_journal_partial_or_incomplete_anchor() {
    for old in ["file.http-transfer.part", "file.http-transfer.json"] {
        let (d, mut c) = fixture().await;
        c.destination = d.path().join("file");
        std::fs::write(d.path().join(old), b"legacy").unwrap();
        assert!(OwnedPublication::create(c).is_err());
        assert_eq!(std::fs::read(d.path().join(old)).unwrap(), b"legacy");
    }
}
#[tokio::test]
async fn directory_lock_blocks_second_task_and_old_target_lock() {
    let (_d, c) = fixture().await;
    let w = OwnedPublication::create(c.clone()).unwrap();
    assert!(matches!(
        inspect_publication(&c).await,
        Err(PublicationError::Busy)
    ));
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(c.destination.with_file_name("final.http-transfer.lock"))
        .unwrap();
    assert!(fs2::FileExt::try_lock_exclusive(&lock).is_err());
    drop(w);
    assert!(matches!(
        inspect_publication(&c).await,
        Err(PublicationError::IncompletePublication)
    ));
}
#[tokio::test]
async fn source_hash_is_not_content_and_md5_optional_semantics_stay() {
    let (_d, mut c) = fixture().await;
    c.expected_md5 = Some("e80b5017098950fc58aad83c8c14978e".into());
    let r = prepared(&c).await;
    assert!(r.md5_verified);
    assert_ne!(r.content_sha256, c.source_identity);
    let (_d, mut bad) = fixture().await;
    bad.expected_md5 = Some("0".repeat(32));
    let mut w = OwnedPublication::create(bad.clone()).unwrap();
    w.write_all(b"abcdef").unwrap();
    assert!(matches!(
        w.prepare(Some(6)),
        Err(PublicationError::ContentMismatch)
    ));
    assert!(!bad.receipt_path().exists());
    assert!(!bad.destination.exists());
    assert!(bad.anchor_path().exists());
}
fn binding() -> PublicationBinding {
    PublicationBinding {
        store_uuid: "11111111-1111-4111-8111-111111111111".into(),
        task_uuid: "22222222-2222-4222-8222-222222222222".into(),
        publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
        origin_generation: 7,
        metadata_digest: "a".repeat(64),
    }
}
async fn fixture() -> (tempfile::TempDir, PublicationContext) {
    let d = tempfile::tempdir().unwrap();
    let c = PublicationContext::bind(
        binding(),
        &DownloadRequest {
            url: "http://127.0.0.1:1/?signed=not_persisted".into(),
            destination: d.path().join("final"),
            size: Some(6),
            md5: None,
        },
    )
    .await
    .unwrap();
    (d, c)
}
#[tokio::test]
async fn no_evidence_does_not_adopt_old_final() {
    let (_d, c) = fixture().await;
    assert!(matches!(
        inspect_publication(&c).await.unwrap(),
        RecoveryDecision::NoEvidence
    ));
    std::fs::write(&c.destination, b"abcdef").unwrap();
    assert!(matches!(
        inspect_publication(&c).await,
        Err(PublicationError::Conflict)
    ));
}
#[tokio::test]
async fn corrupt_unknown_oversized_and_foreign_receipts_are_preserved() {
    for data in [
        b"{".to_vec(),
        br#"{"schema":99}"#.to_vec(),
        vec![b'a'; 65537],
    ] {
        let (_d, c) = fixture().await;
        let p = c.receipt_path();
        std::fs::write(&p, &data).unwrap();
        assert!(inspect_publication(&c).await.is_err());
        assert_eq!(std::fs::read(p).unwrap(), data);
    }
}
#[tokio::test]
async fn context_is_url_free_strict_and_roundtrips() {
    let (_d, c) = fixture().await;
    let text = serde_json::to_string(&c).unwrap();
    assert!(!text.contains("signed"));
    assert_eq!(
        c.source_identity,
        format!(
            "{:x}",
            Sha256::digest(b"http://127.0.0.1:1/?signed=not_persisted")
        )
    );
    assert_eq!(
        serde_json::from_str::<PublicationContext>(&text).unwrap(),
        c
    );
    let mut b = binding();
    b.publication_uuid = "../foreign".into();
    let req = DownloadRequest {
        url: "http://127.0.0.1:1/".into(),
        destination: c.destination,
        size: None,
        md5: None,
    };
    assert!(PublicationContext::bind(b, &req).await.is_err());
}
#[tokio::test]
async fn missing_receipt_with_anchor_is_not_adopted() {
    let (_d, c) = fixture().await;
    std::fs::write(c.anchor_path(), b"abcdef").unwrap();
    assert!(matches!(
        inspect_publication(&c).await,
        Err(PublicationError::IncompletePublication)
    ));
}
#[tokio::test]
async fn symlink_receipt_and_replaced_parent_are_rejected() {
    let (d, c) = fixture().await;
    let other = d.path().join("other");
    std::fs::write(&other, b"{}").unwrap();
    std::os::unix::fs::symlink(&other, c.receipt_path()).unwrap();
    assert!(inspect_publication(&c).await.is_err());
    let mut c2 = c.clone();
    c2.parent_identity = FileIdentity::UnixV1 {
        device: 0,
        inode: 0,
    };
    assert!(matches!(
        inspect_publication(&c2).await,
        Err(PublicationError::IdentityMismatch)
    ));
}
