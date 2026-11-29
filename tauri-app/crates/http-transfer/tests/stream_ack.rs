#![cfg(all(unix, feature = "stream-publication-unix"))]
use http_transfer::{publication::*, *};
use sha2::{Digest, Sha256};
use std::{os::unix::fs::MetadataExt, path::PathBuf};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

async fn published() -> (
    tempfile::TempDir,
    PublicationContext,
    CommittedPublicationAck,
) {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = DownloadRequest {
        url: format!("http://{}/", listener.local_addr().unwrap()),
        destination: dir.path().join("file"),
        size: Some(6),
        md5: Some("e80b5017098950fc58aad83c8c14978e".into()),
    };
    let c = PublicationContext::bind(
        PublicationBinding {
            store_uuid: "11111111-1111-4111-8111-111111111111".into(),
            task_uuid: "22222222-2222-4222-8222-222222222222".into(),
            publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
            origin_generation: 1,
            metadata_digest: "a".repeat(64),
        },
        &request,
    )
    .await
    .unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut h = vec![];
        while !h.ends_with(b"\r\n\r\n") {
            h.push(socket.read_u8().await.unwrap());
        }
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef")
            .await
            .unwrap();
    });
    let receipt = Downloader::new(NetworkRoute::Direct)
        .unwrap()
        .download_with_publication(&request, &c, &CancellationToken::new(), |_| {})
        .await
        .unwrap()
        .receipt;
    server.await.unwrap(); // ACK runs with HTTP server gone.
    (
        dir,
        c,
        CommittedPublicationAck {
            receipt,
            committed_revision: 1,
        },
    )
}
fn paths(c: &PublicationContext) -> [PathBuf; 4] {
    let (p, j) = sidecar_paths(&c.destination);
    [p, j, c.anchor_path(), c.receipt_path()]
}
fn identity(p: &std::path::Path) -> FileIdentity {
    let m = std::fs::metadata(p).unwrap();
    FileIdentity::UnixV1 {
        device: m.dev(),
        inode: m.ino(),
    }
}
// Keep replaced inodes alive to avoid accidentally testing native inode reuse.
fn replace(path: &std::path::Path, bytes: &[u8]) {
    assert!(path.is_absolute() && path.is_file());
    let backup = path.with_extension("saved-inode");
    assert!(!backup.exists());
    std::fs::rename(path, &backup).unwrap();
    std::fs::write(path, bytes).unwrap();
}
#[tokio::test]
async fn every_existing_sidecar_is_preflighted_before_any_unlink() {
    for missing in 0..16 {
        for bad in 0..4 {
            if missing & (1 << bad) != 0 {
                continue;
            }
            let (_d, c, ack) = published().await;
            let ps = paths(&c);
            for (i, p) in ps.iter().enumerate() {
                if missing & (1 << i) != 0 {
                    assert!(p.is_absolute() && p.parent() == c.destination.parent());
                    std::fs::remove_file(p).unwrap();
                }
            }
            let raw = std::fs::read(&ps[bad]).unwrap();
            replace(&ps[bad], &raw);
            let before = ps.each_ref().map(|p| std::fs::read(p).ok());
            assert!(
                matches!(
                    ack_stream_publication(&c, &ack).await,
                    Err(PublicationError::IdentityMismatch)
                ),
                "missing={missing} bad={bad}"
            );
            assert_eq!(ps.each_ref().map(|p| std::fs::read(p).ok()), before);
        }
    }
}
#[tokio::test]
async fn caller_and_proof_tampering_is_rejected_without_deletion() {
    let (_d, c, ack) = published().await;
    for case in 0..22 {
        let mut a = ack.clone();
        match case {
            0 => a.committed_revision = 0,
            1 => a.receipt.schema = 1,
            2 => a.receipt.schema = 99,
            3 => a.receipt.stream_cleanup = None,
            4 => a.receipt.stream_cleanup.as_mut().unwrap().version = 2,
            5 => a.receipt.stream_cleanup.as_mut().unwrap().journal_len = 0,
            6 => a.receipt.stream_cleanup.as_mut().unwrap().journal_len = 65537,
            7 => a.receipt.stream_cleanup.as_mut().unwrap().journal_sha256 = "A".repeat(64),
            8 => a.receipt.stream_cleanup.as_mut().unwrap().journal_sha256 = "0".repeat(64),
            9 => {
                let p = a.receipt.stream_cleanup.as_mut().unwrap();
                std::mem::swap(&mut p.part_identity, &mut p.receipt_identity);
            }
            10 => {
                a.receipt.context.binding.store_uuid = "44444444-4444-4444-8444-444444444444".into()
            }
            11 => {
                a.receipt.context.binding.task_uuid = "44444444-4444-4444-8444-444444444444".into()
            }
            12 => {
                a.receipt.context.binding.publication_uuid =
                    "44444444-4444-4444-8444-444444444444".into()
            }
            13 => a.receipt.context.binding.origin_generation += 1,
            14 => a.receipt.context.binding.metadata_digest = "b".repeat(64),
            15 => a.receipt.observed_total = None,
            16 => a.receipt.md5_verified = false,
            17 => {
                a.receipt.stream_cleanup.as_mut().unwrap().journal_identity =
                    a.receipt.anchor_identity.clone()
            }
            18 => {
                a.receipt.stream_cleanup.as_mut().unwrap().receipt_identity =
                    a.receipt.anchor_identity.clone()
            }
            19 => {
                a.receipt.stream_cleanup.as_mut().unwrap().journal_identity =
                    FileIdentity::WindowsV1 {
                        volume_serial: 17,
                        file_id: [0; 16],
                    }
            }
            20 => a.receipt.bytes += 1,
            _ => a.receipt.content_sha256 = "0".repeat(64),
        }
        let ps = paths(&c);
        let before = ps.each_ref().map(|p| std::fs::read(p).unwrap());
        assert!(ack_stream_publication(&c, &a).await.is_err(), "case={case}");
        assert_eq!(ps.each_ref().map(|p| std::fs::read(p).unwrap()), before);
    }
    assert!(matches!(
        ack_publication(&ack).await,
        Err(PublicationError::UnsupportedReceipt)
    ));
}
#[tokio::test]
async fn corrupt_bytes_fullreceipt_and_legacy_stream_are_preserved() {
    for case in 0..7 {
        let (_d, c, mut ack) = published().await;
        let ps = paths(&c);
        match case {
            0 => {
                let mut raw = std::fs::read(&ps[1]).unwrap();
                raw.push(b' ');
                std::fs::write(&ps[1], raw).unwrap();
            }
            1 => {
                std::fs::write(&ps[3], b"{").unwrap();
            }
            2 => {
                let mut v = serde_json::to_value(&ack.receipt).unwrap();
                v["unknown"] = true.into();
                std::fs::write(&ps[3], serde_json::to_vec(&v).unwrap()).unwrap();
            }
            3 => {
                std::fs::write(&ps[3], vec![b' '; 65537]).unwrap();
            }
            4 => {
                let mut r = ack.receipt.clone();
                r.context.binding.origin_generation += 1;
                std::fs::write(&ps[3], serde_json::to_vec(&r).unwrap()).unwrap();
            }
            5 => {
                std::fs::write(&c.destination, b"ABCDEF").unwrap();
            }
            _ => {
                ack.receipt.schema = 1;
                ack.receipt.stream_cleanup = None;
                std::fs::write(&ps[3], serde_json::to_vec(&ack.receipt).unwrap()).unwrap();
            }
        }
        let before = ps.each_ref().map(|p| std::fs::read(p).unwrap());
        assert!(ack_stream_publication(&c, &ack).await.is_err());
        if case == 6 {
            assert!(matches!(
                ack_publication(&ack).await,
                Err(PublicationError::UnsupportedReceipt)
            ));
        }
        assert_eq!(ps.each_ref().map(|p| std::fs::read(p).unwrap()), before);
    }
}
#[tokio::test]
async fn all_paths_reject_symlink_directory_and_fifo_without_hanging() {
    for which in 0..5 {
        for kind in 0..3 {
            let (_d, c, ack) = published().await;
            let ps = paths(&c);
            let p = if which == 4 {
                &c.destination
            } else {
                &ps[which]
            };
            let saved = p.with_extension("original");
            assert!(p.is_absolute() && p.is_file() && !saved.exists());
            std::fs::rename(p, &saved).unwrap();
            match kind {
                0 => std::os::unix::fs::symlink(&saved, p).unwrap(),
                1 => std::fs::create_dir(p).unwrap(),
                _ => {
                    use std::os::unix::ffi::OsStrExt;
                    let name = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
                    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
                }
            }
            let before = ps
                .each_ref()
                .map(|p| std::fs::symlink_metadata(p).ok().map(|m| m.ino()));
            assert!(tokio::time::timeout(
                std::time::Duration::from_secs(3),
                ack_stream_publication(&c, &ack)
            )
            .await
            .unwrap()
            .is_err());
            assert_eq!(
                ps.each_ref()
                    .map(|p| std::fs::symlink_metadata(p).ok().map(|m| m.ino())),
                before
            );
        }
    }
}
#[tokio::test]
async fn clean_then_new_foreign_sidecars_are_never_deleted() {
    for i in 0..4 {
        let (_d, c, ack) = published().await;
        ack_stream_publication(&c, &ack).await.unwrap();
        let ps = paths(&c);
        std::fs::write(&ps[i], b"foreign").unwrap();
        assert!(ack_stream_publication(&c, &ack).await.is_err());
        assert_eq!(std::fs::read(&ps[i]).unwrap(), b"foreign");
        assert_eq!(std::fs::read(&c.destination).unwrap(), b"abcdef");
    }
}
#[tokio::test]
async fn final_replacement_and_missing_final_after_clean_never_imply_success() {
    for missing in [false, true] {
        let (_d, c, ack) = published().await;
        ack_stream_publication(&c, &ack).await.unwrap();
        replace(&c.destination, b"abcdef");
        if missing {
            assert!(c.destination.is_absolute() && c.destination.is_file());
            std::fs::remove_file(&c.destination).unwrap();
        }
        let result = ack_stream_publication(&c, &ack).await;
        if missing {
            assert!(matches!(result, Err(PublicationError::Conflict)));
        } else {
            assert!(matches!(result, Err(PublicationError::IdentityMismatch)));
        }
    }
}
#[tokio::test]
async fn parent_move_at_entry_is_identity_mismatch_and_foreign_parent_untouched() {
    for replacement in [false, true] {
        let (d, c, ack) = published().await;
        let parent = c.destination.parent().unwrap();
        let outer = tempfile::tempdir().unwrap();
        let moved = outer.path().join("moved");
        assert!(parent.is_absolute() && parent.is_dir() && !moved.exists());
        std::fs::rename(parent, &moved).unwrap();
        if replacement {
            std::fs::create_dir(parent).unwrap();
            std::fs::write(parent.join("sentinel"), b"keep").unwrap();
        }
        assert!(matches!(
            ack_stream_publication(&c, &ack).await,
            Err(PublicationError::IdentityMismatch)
        ));
        if replacement {
            assert_eq!(std::fs::read(parent.join("sentinel")).unwrap(), b"keep");
        }
        assert_eq!(std::fs::read(moved.join("file")).unwrap(), b"abcdef");
        drop(d);
    }
}
#[tokio::test]
async fn journal_same_inode_mutation_during_stream_prevents_receipt_issuance() {
    let dir = tempfile::tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let request = DownloadRequest {
        url: format!("http://{}/", listener.local_addr().unwrap()),
        destination: dir.path().join("file"),
        size: Some(6),
        md5: None,
    };
    let c = PublicationContext::bind(
        PublicationBinding {
            store_uuid: "11111111-1111-4111-8111-111111111111".into(),
            task_uuid: "22222222-2222-4222-8222-222222222222".into(),
            publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
            origin_generation: 1,
            metadata_digest: "a".repeat(64),
        },
        &request,
    )
    .await
    .unwrap();
    let server = tokio::spawn(async move {
        let (mut s, _) = listener.accept().await.unwrap();
        let mut h = vec![];
        while !h.ends_with(b"\r\n\r\n") {
            h.push(s.read_u8().await.unwrap());
        }
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef")
            .await
            .unwrap();
    });
    let j = sidecar_paths(&request.destination).1;
    let result = Downloader::new(NetworkRoute::Direct)
        .unwrap()
        .download_with_publication(&request, &c, &CancellationToken::new(), move |p| {
            if p.bytes == 6 {
                let mut raw = std::fs::read(&j).unwrap();
                raw.push(b' ');
                std::fs::write(&j, raw).unwrap();
            }
        })
        .await;
    server.await.unwrap();
    assert!(matches!(
        result,
        Err(PublicationDownloadError::Publication(
            PublicationError::ContentMismatch
        ))
    ));
    assert!(!c.destination.exists() && !c.receipt_path().exists());
    assert_eq!(
        std::fs::read(sidecar_paths(&request.destination).0).unwrap(),
        b"abcdef"
    );
}
#[tokio::test]
async fn schema2_proof_and_all_sixteen_missing_combinations() {
    for mask in 0..16 {
        let (_d, c, ack) = published().await;
        assert_eq!(ack.receipt.schema, 2);
        let proof = ack.receipt.stream_cleanup.as_ref().unwrap();
        let ps = paths(&c);
        assert_eq!(proof.part_identity, ack.receipt.anchor_identity);
        assert_eq!(proof.receipt_identity, identity(&ps[3]));
        assert_ne!(proof.receipt_identity, proof.part_identity);
        let raw = std::fs::read(&ps[1]).unwrap();
        assert_eq!(proof.journal_len, raw.len() as u64);
        assert_eq!(proof.journal_sha256, format!("{:x}", Sha256::digest(raw)));
        let locks = [
            c.destination.with_file_name(".http-publication.lock"),
            c.destination.with_file_name("file.http-transfer.lock"),
        ];
        let ids = locks.each_ref().map(|p| identity(p));
        for (i, p) in ps.iter().enumerate() {
            if mask & (1 << i) != 0 {
                assert!(p.is_absolute() && p.parent() == c.destination.parent());
                std::fs::remove_file(p).unwrap();
            }
        }
        assert_eq!(
            ack_stream_publication(&c, &ack).await.unwrap(),
            if mask == 15 {
                CleanupOutcome::AlreadyClean
            } else {
                CleanupOutcome::Cleaned
            }
        );
        for _ in 0..3 {
            assert_eq!(
                ack_stream_publication(&c, &ack).await.unwrap(),
                CleanupOutcome::AlreadyClean
            );
        }
        assert_eq!(std::fs::read(&c.destination).unwrap(), b"abcdef");
        assert_eq!(identity(&c.destination), ack.receipt.anchor_identity);
        assert_eq!(locks.each_ref().map(|p| identity(p)), ids);
        assert!(ps.iter().all(|p| !p.exists()));
    }
}
