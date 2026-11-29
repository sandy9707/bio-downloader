//! Private linear ownership for the shared HTTP stream. Never adopts v2 state.
use super::*;
use crate::{
    cancelled, rejected, DownloadResult, Error, Journal, PublicationDownloadError,
    PublishedDownload,
};

// Compiled only into the unit-test binary, never into production or integration builds.
#[cfg(test)]
fn test_cut(point: &str) {
    if std::env::var("HTTP_STREAM_UNIT_CUT").as_deref() == Ok(point) {
        std::process::exit(74);
    }
}

#[cfg(test)]
mod cuts {
    use super::*;
    use crate::{Downloader, NetworkRoute};
    #[test]
    fn fork_window_inherits_cloexec_guard_until_exec_or_exit() {
        if std::env::var("HTTP_ACK_FORK_CHILD").as_deref() != Ok("1") {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "publication::stream::cuts::fork_window_inherits_cloexec_guard_until_exec_or_exit", "--nocapture"])
                .env("HTTP_ACK_FORK_CHILD", "1").status().unwrap();
            assert!(status.success());
            return;
        }
        use std::os::fd::AsRawFd;
        let dir = tempfile::tempdir().unwrap();
        let parent = std::fs::File::open(dir.path()).unwrap();
        let c = PublicationContext {
            binding: PublicationBinding {
                store_uuid: "11111111-1111-4111-8111-111111111111".into(),
                task_uuid: "22222222-2222-4222-8222-222222222222".into(),
                publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
                origin_generation: 1,
                metadata_digest: "a".repeat(64),
            },
            destination: dir.path().join("file"),
            source_identity: "b".repeat(64),
            expected_size: None,
            expected_md5: None,
            parent_identity: native_identity(&parent).unwrap(),
        };
        let guard = Guard::open(&c).unwrap();
        let mut ready = [0; 2];
        let mut done = [0; 2];
        // Child performs only async-signal-safe libc calls after fork. No Rust allocator,
        // IO buffering, runtime, locks, assertions or unwinding in the child branch.
        unsafe {
            assert_eq!(libc::pipe(ready.as_mut_ptr()), 0);
            assert_eq!(libc::pipe(done.as_mut_ptr()), 0);
            let pid = libc::fork();
            assert!(pid >= 0);
            if pid == 0 {
                libc::close(ready[0]);
                libc::close(done[1]);
                let byte = 1u8;
                libc::write(ready[1], (&byte as *const u8).cast(), 1);
                let mut signal = 0u8;
                libc::read(done[0], (&mut signal as *mut u8).cast(), 1);
                libc::_exit(0);
            }
            libc::close(ready[1]);
            libc::close(done[0]);
            let mut byte = 0u8;
            assert_eq!(libc::read(ready[0], (&mut byte as *mut u8).cast(), 1), 1);
            assert_ne!(
                libc::fcntl(guard.dir.as_raw_fd(), libc::F_GETFD) & libc::FD_CLOEXEC,
                0
            );
            drop(guard);
            let blocked = Guard::open(&c);
            let byte = 1u8;
            assert_eq!(libc::write(done[1], (&byte as *const u8).cast(), 1), 1);
            let mut status = 0;
            assert_eq!(libc::waitpid(pid, &mut status, 0), pid);
            libc::close(ready[0]);
            libc::close(done[1]);
            assert_eq!(status, 0);
            assert!(matches!(blocked, Err(PublicationError::Busy)));
        }
        assert!(Guard::open(&c).is_ok());
    }
    #[test]
    fn same_inode_unlink_stamp_and_fingerprint_bound() {
        for removed in 0..16 {
            let dir = tempfile::tempdir().unwrap();
            let c = PublicationContext {
                binding: PublicationBinding {
                    store_uuid: "11111111-1111-4111-8111-111111111111".into(),
                    task_uuid: "22222222-2222-4222-8222-222222222222".into(),
                    publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
                    origin_generation: 1,
                    metadata_digest: "a".repeat(64),
                },
                destination: dir.path().join("file"),
                source_identity: "b".repeat(64),
                expected_size: Some(6),
                expected_md5: None,
                parent_identity: native_identity(&File::open(dir.path()).unwrap()).unwrap(),
            };
            let mut w = OwnedPublication::create(c.clone()).unwrap();
            w.write_all(b"abcdef").unwrap();
            let mut r = w.prepare(Some(6)).unwrap();
            std::fs::hard_link(c.anchor_path(), &c.destination).unwrap();
            let part = c.destination.with_file_name("file.http-transfer.part");
            std::fs::hard_link(&c.destination, &part).unwrap();
            let journal = c.destination.with_file_name("file.http-transfer.json");
            let raw = serde_json::to_vec(&OwnedJournal {
                version: 3,
                assembly_copy: false,
                context: c.clone(),
                part_identity: r.anchor_identity.clone(),
                response: Journal {
                    version: 3,
                    source_identity: c.source_identity.clone(),
                    size: Some(6),
                    md5: None,
                    total: Some(6),
                    strong_etag: None,
                },
            })
            .unwrap();
            std::fs::write(&journal, &raw).unwrap();
            r.schema = 2;
            r.stream_cleanup = Some(StreamCleanupProof {
                version: 1,
                part_identity: r.anchor_identity.clone(),
                journal_identity: native_identity(&File::open(&journal).unwrap()).unwrap(),
                journal_len: raw.len() as u64,
                journal_sha256: format!("{:x}", Sha256::digest(&raw)),
                receipt_identity: native_identity(&File::open(c.receipt_path()).unwrap()).unwrap(),
            });
            std::fs::write(c.receipt_path(), serde_json::to_vec(&r).unwrap()).unwrap();
            let held = File::open(&c.destination).unwrap();
            for (i, p) in [part, journal, c.anchor_path(), c.receipt_path()]
                .iter()
                .enumerate()
            {
                if removed & (1 << i) != 0 {
                    let before = stamp(&held).unwrap();
                    assert!(p.is_absolute() && p.is_file());
                    std::fs::remove_file(p).unwrap();
                    let after = stamp(&held).unwrap();
                    assert_eq!(before.len, after.len);
                    assert_eq!(before.mtime, after.mtime);
                    if i == 0 || i == 2 {
                        assert_eq!(before.links - 1, after.links);
                    } else {
                        assert_eq!(before, after);
                    }
                }
            }
            let a = CommittedPublicationAck {
                receipt: r,
                committed_revision: 1,
            };
            FINGERPRINT_COUNT.with(|n| n.set(0));
            super::ack(&c, &a).unwrap();
            assert_eq!(
                FINGERPRINT_COUNT.with(|n| n.get()),
                if removed == 15 { 1 } else { 2 }
            );
            FINGERPRINT_COUNT.with(|n| n.set(0));
            super::ack(&c, &a).unwrap();
            assert_eq!(FINGERPRINT_COUNT.with(|n| n.get()), 1);
        }
    }
    #[test]
    fn ack_child() {
        let Ok(raw) = std::env::var("HTTP_ACK_RECEIPT") else {
            return;
        };
        let receipt: PublishedReceipt = serde_json::from_str(&raw).unwrap();
        let c = receipt.context.clone();
        let ack = CommittedPublicationAck {
            receipt,
            committed_revision: 1,
        };
        let result = super::ack(&c, &ack);
        match std::env::var("HTTP_ACK_ACTION").as_deref() {
            Ok("io") => assert!(matches!(result, Err(PublicationError::Io(_)))),
            Ok("mutate") => assert!(matches!(result, Err(PublicationError::ContentMismatch))),
            // Renaming part changes the held final inode ctime; stable-metadata
            // preflight detects this before reaching the new part's identity.
            Ok("foreign_part") => assert!(matches!(result, Err(PublicationError::ContentMismatch))),
            Ok("foreign_journal" | "foreign_receipt") => {
                assert!(matches!(result, Err(PublicationError::IdentityMismatch)))
            }
            Ok("move") | Ok("replace") => {
                assert!(matches!(result, Err(PublicationError::IdentityMismatch)))
            }
            Ok("busy") => assert!(matches!(result, Err(PublicationError::Busy))),
            _ => panic!("cut not reached: {result:?}"),
        }
    }
    #[tokio::test]
    async fn ack_process_cuts_io_parent_moves_and_busy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut cases = vec![
            ("before_clean".to_string(), "exit"),
            ("final_synced".to_string(), "exit"),
        ];
        for i in 0..4 {
            for prefix in ["unlinked", "synced"] {
                cases.push((format!("{prefix}_{i}"), "exit"));
            }
            cases.push((format!("unlinked_{i}"), "io"));
            cases.push((format!("before_unlink_{i}"), "io"));
        }
        for point in [
            "before_clean",
            "before_unlink_0",
            "before_unlink_1",
            "before_unlink_2",
            "before_unlink_3",
            "unlinked_0",
            "unlinked_1",
            "unlinked_2",
            "unlinked_3",
            "synced_0",
            "synced_1",
            "synced_2",
            "synced_3",
            "final_synced",
        ] {
            for action in ["move", "replace"] {
                cases.push((point.into(), action));
            }
        }
        for point in [
            "before_clean",
            "unlinked_0",
            "unlinked_1",
            "unlinked_2",
            "unlinked_3",
            "final_synced",
        ] {
            cases.push((point.into(), "mutate"));
        }
        for action in ["foreign_part", "foreign_journal", "foreign_receipt"] {
            cases.push(("before_clean".into(), action));
        }
        cases.push(("unused".into(), "busy"));
        for (point, action) in cases {
            let dir = tempfile::tempdir().unwrap();
            let parent = dir.path().join("download");
            std::fs::create_dir(&parent).unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let request = DownloadRequest {
                url: format!("http://{}/", listener.local_addr().unwrap()),
                destination: parent.join("file"),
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
                s.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef",
                )
                .await
                .unwrap();
            });
            let receipt = Downloader::new(NetworkRoute::Direct)
                .unwrap()
                .download_with_publication(&request, &c, &CancellationToken::new(), |_| {})
                .await
                .unwrap()
                .receipt;
            server.await.unwrap();
            // Caller saves the full receipt outside cleanup; never reconstruct it from disk after a cut.
            let raw = serde_json::to_string(&receipt).unwrap();
            let saved = dir.path().join("committed.json");
            std::fs::write(&saved, &raw).unwrap();
            let lock = if action == "busy" {
                Some(Guard::open(&c).unwrap())
            } else {
                None
            };
            let expected_point = point.clone();
            let sidecars = [
                crate::sidecar_paths(&c.destination).0,
                crate::sidecar_paths(&c.destination).1,
                c.anchor_path(),
                c.receipt_path(),
            ];
            let before_bytes = sidecars.each_ref().map(|p| std::fs::read(p).unwrap());
            let before_ids = sidecars
                .each_ref()
                .map(|p| native_identity(&File::open(p).unwrap()).unwrap());
            let status = tokio::task::spawn_blocking(move || {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "publication::stream::cuts::ack_child",
                        "--nocapture",
                    ])
                    .env("HTTP_ACK_RECEIPT", raw)
                    .env("HTTP_ACK_POINT", point)
                    .env("HTTP_ACK_ACTION", action)
                    .status()
                    .unwrap()
            })
            .await
            .unwrap();
            drop(lock);
            if action == "exit" {
                assert_eq!(status.code(), Some(75));
            } else {
                assert!(status.success());
            }
            if action == "move" || action == "replace" {
                if action == "replace" {
                    assert_eq!(std::fs::read(parent.join("sentinel")).unwrap(), b"foreign");
                    let foreign = dir.path().join("foreign-parent");
                    assert!(!foreign.exists() && parent.is_dir());
                    std::fs::rename(&parent, &foreign).unwrap();
                }
                let moved = dir.path().join("moved");
                assert!(moved.is_dir() && !parent.exists());
                std::fs::rename(moved, &parent).unwrap();
            }
            // Assert the precise failure snapshot BEFORE repairing test mutations or retrying.
            let deleted = if expected_point == "final_synced" {
                4
            } else if let Some(i) = expected_point
                .strip_prefix("unlinked_")
                .or_else(|| expected_point.strip_prefix("synced_"))
            {
                i.parse::<usize>().unwrap() + 1
            } else if let Some(i) = expected_point.strip_prefix("before_unlink_") {
                i.parse::<usize>().unwrap()
            } else {
                0
            };
            let foreign_index = match action {
                "foreign_part" => Some(0),
                "foreign_journal" => Some(1),
                "foreign_receipt" => Some(3),
                _ => None,
            };
            assert_eq!(
                native_identity(&File::open(&c.destination).unwrap()).unwrap(),
                receipt.anchor_identity
            );
            assert_eq!(
                std::fs::read(&c.destination).unwrap(),
                if action == "mutate" {
                    b"ABCDEF"
                } else {
                    b"abcdef"
                }
            );
            for (i, p) in sidecars.iter().enumerate() {
                assert_eq!(
                    p.exists(),
                    i >= deleted,
                    "action={action} point={expected_point} sidecar={i}"
                );
                if i >= deleted {
                    let id = native_identity(&File::open(p).unwrap()).unwrap();
                    if foreign_index == Some(i) {
                        assert_ne!(id, before_ids[i]);
                    } else {
                        assert_eq!(id, before_ids[i]);
                    }
                    assert_eq!(
                        std::fs::read(p).unwrap(),
                        if action == "mutate" && (i == 0 || i == 2) {
                            b"ABCDEF".to_vec()
                        } else {
                            before_bytes[i].clone()
                        }
                    );
                }
            }
            if let Some(i) = foreign_index {
                let p = &sidecars[i];
                let backup = p.with_extension("ack-original");
                let preserved = p.with_extension("ack-foreign");
                assert!(p.is_absolute() && p.is_file() && backup.is_file() && !preserved.exists());
                std::fs::rename(p, &preserved).unwrap();
                std::fs::rename(&backup, p).unwrap();
                assert_eq!(std::fs::read(&preserved).unwrap(), before_bytes[i]);
            }
            if action == "mutate" {
                assert_eq!(std::fs::read(&c.destination).unwrap(), b"ABCDEF");
                std::fs::write(&c.destination, b"abcdef").unwrap();
            }
            let receipt = serde_json::from_slice(&std::fs::read(saved).unwrap()).unwrap();
            let a = CommittedPublicationAck {
                receipt,
                committed_revision: 1,
            };
            ack_stream_publication(&c, &a).await.unwrap();
            for _ in 0..3 {
                assert_eq!(
                    ack_stream_publication(&c, &a).await.unwrap(),
                    CleanupOutcome::AlreadyClean
                );
            }
            assert_eq!(std::fs::read(&c.destination).unwrap(), b"abcdef");
        }
    }
    #[test]
    fn child() {
        let Ok(text) = std::env::var("HTTP_STREAM_UNIT_REQUEST") else {
            return;
        };
        let request: DownloadRequest = serde_json::from_str(&text).unwrap();
        let context: PublicationContext =
            serde_json::from_str(&std::env::var("HTTP_STREAM_UNIT_CONTEXT").unwrap()).unwrap();
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            Downloader::new(NetworkRoute::Direct)
                .unwrap()
                .download_with_publication(&request, &context, &CancellationToken::new(), |_| {})
                .await
                .unwrap();
        });
        panic!("cut was not reached");
    }
    #[tokio::test]
    async fn real_http_prepared_and_linked_process_cuts() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for cut in ["prepared", "linked"] {
            let dir = tempfile::tempdir().unwrap();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let request = DownloadRequest {
                url: format!("http://{}/", listener.local_addr().unwrap()),
                destination: dir.path().join("file"),
                size: Some(6),
                md5: None,
            };
            let context = PublicationContext::bind(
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
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef",
                    )
                    .await
                    .unwrap();
            });
            let r = serde_json::to_string(&request).unwrap();
            let c = serde_json::to_string(&context).unwrap();
            let status = tokio::task::spawn_blocking(move || {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "publication::stream::cuts::child", "--nocapture"])
                    .env("HTTP_STREAM_UNIT_REQUEST", r)
                    .env("HTTP_STREAM_UNIT_CONTEXT", c)
                    .env("HTTP_STREAM_UNIT_CUT", cut)
                    .status()
                    .unwrap()
            })
            .await
            .unwrap();
            assert_eq!(status.code(), Some(74));
            server.await.unwrap();
            let decision = inspect_publication(&context).await.unwrap();
            if cut == "prepared" {
                assert!(matches!(
                    decision,
                    RecoveryDecision::PreparedNotPublished(_)
                ));
                assert!(!request.destination.exists());
                publish_prepared(&context, &CancellationToken::new())
                    .await
                    .unwrap();
            } else {
                assert!(matches!(decision, RecoveryDecision::OwnedPublished(_)));
            }
            assert_eq!(std::fs::read(&request.destination).unwrap(), b"abcdef");
            assert!(crate::sidecar_paths(&request.destination).0.exists());
            assert!(crate::sidecar_paths(&request.destination).1.exists());
        }
    }
}

#[cfg(test)]
fn ack_hook(point: &str, c: &PublicationContext) -> Result<()> {
    if std::env::var("HTTP_ACK_POINT").as_deref() != Ok(point) {
        return Ok(());
    }
    match std::env::var("HTTP_ACK_ACTION").as_deref() {
        Ok("exit") => std::process::exit(75),
        Ok("io") => return Err(std::io::Error::from_raw_os_error(libc::EIO).into()),
        Ok("mutate") => std::fs::write(&c.destination, b"ABCDEF")?,
        Ok(action @ ("foreign_part" | "foreign_journal" | "foreign_receipt")) => {
            let p = match action {
                "foreign_part" => crate::sidecar_paths(&c.destination).0,
                "foreign_journal" => crate::sidecar_paths(&c.destination).1,
                _ => c.receipt_path(),
            };
            let backup = p.with_extension("ack-original");
            assert!(p.is_absolute() && p.is_file() && !backup.exists());
            let bytes = std::fs::read(&p)?;
            std::fs::rename(&p, &backup)?;
            std::fs::write(&p, bytes)?;
        }
        Ok("move") | Ok("replace") => {
            let parent = c.destination.parent().unwrap();
            let moved = parent.with_file_name("moved");
            assert!(parent.is_absolute() && parent.is_dir() && !moved.exists());
            std::fs::rename(parent, &moved)?;
            if std::env::var("HTTP_ACK_ACTION").as_deref() == Ok("replace") {
                std::fs::create_dir(parent)?;
                std::fs::write(parent.join("sentinel"), b"foreign")?;
            }
        }
        _ => {}
    }
    Ok(())
}

// Retain descriptors from the all-or-nothing preflight through cleanup. Every
// subsequent pass reopens *all* remaining entries and revalidates their evidence.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ContentStamp {
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
    links: u64,
}
fn stamp(f: &File) -> Result<ContentStamp> {
    use std::os::unix::fs::MetadataExt;
    let m = f.metadata()?;
    Ok(ContentStamp {
        len: m.len(),
        mtime: (m.mtime(), m.mtime_nsec()),
        ctime: (m.ctime(), m.ctime_nsec()),
        links: m.nlink(),
    })
}
fn final_stamp(
    g: &Guard,
    c: &PublicationContext,
    r: &PublishedReceipt,
    held: &File,
) -> Result<ContentStamp> {
    let current = g.read(final_name(c))?.ok_or(PublicationError::Conflict)?;
    if native_identity(&current)? != r.anchor_identity
        || native_identity(held)? != r.anchor_identity
    {
        return Err(PublicationError::IdentityMismatch);
    }
    let value = stamp(held)?;
    if stamp(&current)? != value {
        return Err(PublicationError::ContentMismatch);
    }
    Ok(value)
}
fn preflight(
    g: &Guard,
    c: &PublicationContext,
    r: &PublishedReceipt,
    final_file: &File,
    expected: &ContentStamp,
) -> Result<Vec<Option<File>>> {
    g.recheck_parent(c)?;
    if final_stamp(g, c, r, final_file)? != *expected {
        return Err(PublicationError::ContentMismatch);
    }
    let proof = r
        .stream_cleanup
        .as_ref()
        .ok_or(PublicationError::UnsupportedReceipt)?;
    let part = g.read(&format!("{}.http-transfer.part", final_name(c)))?;
    if let Some(f) = &part {
        if native_identity(f)? != r.anchor_identity {
            return Err(PublicationError::IdentityMismatch);
        }
        if stamp(f)? != *expected {
            return Err(PublicationError::ContentMismatch);
        }
    }
    let mut journal = g.read(&format!("{}.http-transfer.json", final_name(c)))?;
    if let Some(f) = &mut journal {
        let j = check_journal(
            f,
            c,
            &proof.part_identity,
            &proof.journal_identity,
            proof.journal_len,
            &proof.journal_sha256,
        )?;
        if j.response.total != r.observed_total {
            return Err(PublicationError::ContentMismatch);
        }
    }
    let anchor = g.read(&c.anchor_name())?;
    if let Some(f) = &anchor {
        if native_identity(f)? != r.anchor_identity {
            return Err(PublicationError::IdentityMismatch);
        }
        if stamp(f)? != *expected {
            return Err(PublicationError::ContentMismatch);
        }
    }
    let receipt = read_receipt(g, c)?;
    if receipt.as_ref().is_some_and(|(_, stored)| stored != r) {
        return Err(PublicationError::ForeignReceipt);
    }
    g.recheck_parent(c)?;
    Ok(vec![part, journal, anchor, receipt.map(|(f, _)| f)])
}

pub(super) fn ack(c: &PublicationContext, ack: &CommittedPublicationAck) -> Result<CleanupOutcome> {
    if ack.committed_revision == 0 {
        return Err(PublicationError::InvalidAck);
    }
    c.validate()?;
    let r = &ack.receipt;
    if r.context != *c {
        return Err(PublicationError::ForeignReceipt);
    }
    if r.schema != 2 || r.stream_cleanup.is_none() {
        return Err(PublicationError::UnsupportedReceipt);
    }
    validate_receipt(r)?;
    let g = Guard::open(c).map_err(|e| match e {
        PublicationError::Io(ref io) if io.kind() == std::io::ErrorKind::NotFound => {
            PublicationError::IdentityMismatch
        }
        other => other,
    })?;
    g.recheck_parent(c)?;
    let mut final_file = g.read(final_name(c))?.ok_or(PublicationError::Conflict)?;
    let mut expected = stamp(&final_file)?;
    verify(&mut final_file, r)?;
    let mut held = preflight(&g, c, r, &final_file, &expected)?;
    let changed = held.iter().any(Option::is_some);
    #[cfg(test)]
    ack_hook("before_clean", c)?;
    let names = [
        format!("{}.http-transfer.part", final_name(c)),
        format!("{}.http-transfer.json", final_name(c)),
        c.anchor_name(),
        c.receipt_name(),
    ];
    for (i, name) in names.iter().enumerate() {
        if held[i].is_none() {
            continue;
        }
        #[cfg(test)]
        ack_hook(&format!("before_unlink_{i}"), c)?;
        let current = preflight(&g, c, r, &final_file, &expected)?;
        for (old, now) in held.iter().zip(&current) {
            match (old, now) {
                (Some(a), Some(b)) if native_identity(a)? == native_identity(b)? => {}
                (None, None) => {}
                _ => return Err(PublicationError::IdentityMismatch),
            }
        }
        if held[i].is_some() {
            g.recheck_parent(c)?;
            g.unlink(name)?;
            held[i] = None;
            #[cfg(test)]
            ack_hook(&format!("unlinked_{i}"), c)?;
            g.sync()?;
            #[cfg(test)]
            ack_hook(&format!("synced_{i}"), c)?;
            g.recheck_parent(c)?;
            let after = final_stamp(&g, c, r, &final_file)?;
            if i == 0 || i == 2 {
                if after.len != expected.len
                    || after.mtime != expected.mtime
                    || expected.links.checked_sub(1) != Some(after.links)
                {
                    return Err(PublicationError::ContentMismatch);
                }
                expected = after; // Only our own same-inode unlink may change ctime/nlink.
            } else if after != expected {
                return Err(PublicationError::ContentMismatch);
            }
        }
    }
    let remaining = preflight(&g, c, r, &final_file, &expected)?;
    if remaining.iter().any(Option::is_some) {
        return Err(PublicationError::Conflict);
    }
    g.sync()?;
    #[cfg(test)]
    ack_hook("final_synced", c)?;
    g.recheck_parent(c)?;
    if changed {
        verify(&mut final_file, r)?;
    }
    if final_stamp(&g, c, r, &final_file)? != expected {
        return Err(PublicationError::ContentMismatch);
    }
    Ok(if changed {
        CleanupOutcome::Cleaned
    } else {
        CleanupOutcome::AlreadyClean
    })
}

type StreamResult<T> = std::result::Result<T, PublicationDownloadError>;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct OwnedJournal {
    version: u32,
    /// Assembly copies are never resumable as a single HTTP response stream.
    #[serde(default)]
    assembly_copy: bool,
    context: PublicationContext,
    part_identity: FileIdentity,
    response: Journal,
}

fn check_journal(
    file: &mut File,
    c: &PublicationContext,
    part: &FileIdentity,
    identity: &FileIdentity,
    len: u64,
    digest: &str,
) -> Result<OwnedJournal> {
    if native_identity(file)? != *identity {
        return Err(PublicationError::IdentityMismatch);
    }
    if file.metadata()?.len() != len || !(1..=65536).contains(&len) {
        return Err(PublicationError::ContentMismatch);
    }
    file.seek(SeekFrom::Start(0))?;
    let mut raw = Vec::new();
    file.take(65537).read_to_end(&mut raw)?;
    if raw.len() as u64 != len || format!("{:x}", Sha256::digest(&raw)) != digest {
        return Err(PublicationError::ContentMismatch);
    }
    let j: OwnedJournal =
        serde_json::from_slice(&raw).map_err(|_| PublicationError::CorruptReceipt)?;
    if j.version != 3 || j.response.version != 3 {
        return Err(PublicationError::CorruptReceipt);
    }
    if j.context != *c
        || j.response.source_identity != c.source_identity
        || j.response.size != c.expected_size
        || j.response.md5 != c.expected_md5
        || j.response.size.is_some_and(|n| j.response.total != Some(n))
    {
        return Err(PublicationError::ForeignReceipt);
    }
    if j.part_identity != *part {
        return Err(PublicationError::IdentityMismatch);
    }
    Ok(j)
}

pub(crate) struct OwnedPartSession {
    guard: Guard,
    context: PublicationContext,
    part: Option<File>,
    journal_identity: Option<FileIdentity>,
    journal_digest: Option<(u64, String)>,
}
impl OwnedPartSession {
    fn part_name(&self) -> String {
        format!("{}.http-transfer.part", final_name(&self.context))
    }
    fn journal_name(&self) -> String {
        format!("{}.http-transfer.json", final_name(&self.context))
    }
    pub(crate) fn open(
        context: PublicationContext,
        request: DownloadRequest,
    ) -> StreamResult<(Self, Journal, Option<u64>)> {
        context.validate()?;
        let parent = request
            .destination
            .parent()
            .ok_or(PublicationError::InvalidContext)?;
        let name = request
            .destination
            .file_name()
            .ok_or(PublicationError::InvalidContext)?;
        if std::fs::canonicalize(parent)?.join(name) != context.destination
            || format!("{:x}", Sha256::digest(request.url.as_bytes())) != context.source_identity
            || request.size != context.expected_size
            || request.md5.as_ref().map(|s| s.to_ascii_lowercase()) != context.expected_md5
        {
            return Err(PublicationError::InvalidContext.into());
        }
        let guard = Guard::open(&context)?;
        // Existing prepared evidence requires explicit offline continuation, never HTTP.
        if !matches!(inspect(&guard, &context)?, RecoveryDecision::NoEvidence) {
            return Err(PublicationError::Conflict.into());
        }
        let mut s = Self {
            guard,
            context,
            part: None,
            journal_identity: None,
            journal_digest: None,
        };
        let part = s.guard.read(&s.part_name())?;
        let journal = s.guard.read(&s.journal_name())?;
        let (j, len) = match (part, journal) {
            (None, None) => (
                Journal {
                    version: 3,
                    source_identity: s.context.source_identity.clone(),
                    size: s.context.expected_size,
                    md5: s.context.expected_md5.clone(),
                    total: s.context.expected_size,
                    strong_etag: None,
                },
                None,
            ),
            (Some(part), Some(mut file)) => {
                if file.metadata()?.len() > 65536 {
                    return Err(rejected("oversized owned journal").into());
                }
                let mut bytes = Vec::new();
                (&mut file).take(65537).read_to_end(&mut bytes)?;
                let j: OwnedJournal = serde_json::from_slice(&bytes)
                    .map_err(|_| rejected("invalid/v2 owned journal; preserved"))?;
                if j.assembly_copy {
                    return Err(rejected(
                        "assembly publication requires offline recovery; HTTP resume prohibited",
                    )
                    .into());
                }
                if j.version != 3
                    || j.response.version != 3
                    || j.context != s.context
                    || j.response.source_identity != s.context.source_identity
                    || j.response.size != s.context.expected_size
                    || j.response.md5 != s.context.expected_md5
                    || j.response.size.is_some_and(|n| j.response.total != Some(n))
                {
                    return Err(rejected("owned journal binding differs").into());
                }
                if native_identity(&part)? != j.part_identity {
                    return Err(PublicationError::IdentityMismatch.into());
                }
                let writer = s.guard.append(&s.part_name())?;
                if native_identity(&writer)? != j.part_identity {
                    return Err(PublicationError::IdentityMismatch.into());
                }
                let len = writer.metadata()?.len();
                s.part = Some(writer);
                s.journal_identity = Some(native_identity(&file)?);
                s.journal_digest =
                    Some((bytes.len() as u64, format!("{:x}", Sha256::digest(&bytes))));
                (j.response, Some(len))
            }
            _ => return Err(rejected("orphan owned partial/journal; preserved").into()),
        };
        s.guard.release_directory();
        Ok((s, j, len))
    }
    pub(crate) fn bind_response(&mut self, response: &Journal) -> StreamResult<()> {
        self.bind_response_kind(response, false)
    }
    fn bind_response_kind(&mut self, response: &Journal, assembly_copy: bool) -> StreamResult<()> {
        if self.part.is_some() {
            return self.recheck();
        }
        self.guard.try_directory()?;
        let part = self.guard.create(&self.part_name())?;
        part.sync_all()?;
        let j = OwnedJournal {
            version: 3,
            assembly_copy,
            context: self.context.clone(),
            part_identity: native_identity(&part)?,
            response: response.clone(),
        };
        let mut file = self.guard.create(&self.journal_name())?;
        let raw = serde_json::to_vec(&j).map_err(Error::from)?;
        if raw.is_empty() || raw.len() > 65536 {
            return Err(PublicationError::CorruptReceipt.into());
        }
        file.write_all(&raw)?;
        self.journal_digest = Some((raw.len() as u64, format!("{:x}", Sha256::digest(&raw))));
        file.sync_all()?;
        self.guard.sync()?;
        self.journal_identity = Some(native_identity(&file)?);
        self.part = Some(part);
        self.guard.release_directory();
        Ok(())
    }
    fn recheck_parent(&self) -> StreamResult<()> {
        self.guard.recheck_parent(&self.context)?;
        Ok(())
    }
    fn recheck(&self) -> StreamResult<()> {
        self.recheck_parent()?;
        let part = self
            .guard
            .read(&self.part_name())?
            .ok_or(PublicationError::IdentityMismatch)?;
        let held = self
            .part
            .as_ref()
            .ok_or(PublicationError::IncompletePublication)?;
        let mut journal = self
            .guard
            .read(&self.journal_name())?
            .ok_or(PublicationError::IdentityMismatch)?;
        if native_identity(&part)? != native_identity(held)?
            || Some(native_identity(&journal)?) != self.journal_identity
        {
            return Err(PublicationError::IdentityMismatch.into());
        }
        let (len, digest) = self
            .journal_digest
            .as_ref()
            .ok_or(PublicationError::IncompletePublication)?;
        check_journal(
            &mut journal,
            &self.context,
            &native_identity(held)?,
            self.journal_identity
                .as_ref()
                .ok_or(PublicationError::IncompletePublication)?,
            *len,
            digest,
        )?;
        Ok(())
    }
    pub(crate) fn writer(&self) -> StreamResult<tokio::fs::File> {
        Ok(tokio::fs::File::from_std(
            self.part
                .as_ref()
                .ok_or(PublicationError::IncompletePublication)?
                .try_clone()?,
        ))
    }
    /// Private bridge; its only production caller consumes the non-clone assembly proof.
    #[cfg(feature = "segment-staging-writer-unix")]
    pub(crate) fn accept_held_assembly(
        context: PublicationContext,
        request: DownloadRequest,
        source: &mut File,
        expected_sha: &[u8; 32],
        total: u64,
        etag: &str,
        token: &CancellationToken,
        check_source: impl Fn(&File) -> StreamResult<()>,
    ) -> StreamResult<PublishedDownload> {
        check_source(source)?;
        cancelled(token, 0)?;
        let (mut session, mut journal, existing) = Self::open(context, request)?;
        if existing.is_some() {
            return Err(rejected("assembly bridge requires a fresh owned part").into());
        }
        journal.total = Some(total);
        journal.strong_etag = Some(etag.to_owned());
        session.bind_response_kind(&journal, true)?;
        source.seek(SeekFrom::Start(0))?;
        let before = source.metadata()?;
        let output = session
            .part
            .as_mut()
            .ok_or(PublicationError::IncompletePublication)?;
        let mut sha = Sha256::new();
        let mut count = 0u64;
        let mut buf = [0u8; 65536];
        loop {
            cancelled(token, count)?;
            check_source(source)?;
            let n = source.read(&mut buf)?;
            if n == 0 {
                break;
            }
            count = count
                .checked_add(n as u64)
                .ok_or(PublicationError::ContentMismatch)?;
            if count > total {
                return Err(PublicationError::ContentMismatch.into());
            }
            sha.update(&buf[..n]);
            output.write_all(&buf[..n])?;
        }
        output.sync_all()?;
        check_source(source)?;
        let after = source.metadata()?;
        if before.len() != after.len()
            || before.modified()? != after.modified()?
            || count != total
            || <[u8; 32]>::from(sha.finalize()) != *expected_sha
        {
            return Err(PublicationError::ContentMismatch.into());
        }
        // Finish independently rereads the owned part for whole SHA/MD5 and size.
        session.finish_checked(Some(total), token.clone(), Some(*expected_sha))
    }
    // Only called after stream flush/sync and into_std().await joined pending IO.
    pub(crate) fn finish(
        self,
        total: Option<u64>,
        token: CancellationToken,
    ) -> StreamResult<PublishedDownload> {
        self.finish_checked(total, token, None)
    }
    fn finish_checked(
        mut self,
        total: Option<u64>,
        token: CancellationToken,
        expected_sha: Option<[u8; 32]>,
    ) -> StreamResult<PublishedDownload> {
        self.guard.try_directory()?;
        self.recheck()?;
        let file = self
            .part
            .as_mut()
            .ok_or(PublicationError::IncompletePublication)?;
        file.sync_all()?;
        let before = file.metadata()?;
        let identity = native_identity(file)?;
        let bytes = before.len();
        cancelled(&token, bytes)?;
        file.seek(SeekFrom::Start(0))?;
        let mut sha = Sha256::new();
        let mut md5 = md5::Md5::new();
        let mut read = 0;
        let mut buf = [0; 65536];
        loop {
            cancelled(&token, bytes)?;
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            sha.update(&buf[..n]);
            md5.update(&buf[..n]);
            read += n as u64;
        }
        let after = file.metadata()?;
        if before.len() != after.len() || before.modified()? != after.modified()? || read != bytes {
            return Err(PublicationError::ContentMismatch.into());
        }
        if let Some(expected) = total.or(self.context.expected_size) {
            if bytes != expected {
                return Err(Error::SizeMismatch {
                    expected,
                    actual: bytes,
                }
                .into());
            }
        }
        let content_sha: [u8; 32] = sha.finalize().into();
        if expected_sha.is_some_and(|expected| expected != content_sha) {
            return Err(PublicationError::ContentMismatch.into());
        }
        let actual = format!("{:x}", md5.finalize());
        if let Some(expected) = &self.context.expected_md5 {
            if expected != &actual {
                return Err(Error::Md5Mismatch {
                    expected: expected.clone(),
                    actual,
                }
                .into());
            }
        }
        cancelled(&token, bytes)?;
        self.recheck()?;
        // Never overwrite prior/torn evidence, and never reenter Guard::open.
        if self.guard.read(&self.context.receipt_name())?.is_some()
            || self.guard.read(&self.context.anchor_name())?.is_some()
        {
            return Err(PublicationError::IncompletePublication.into());
        }
        self.guard
            .link(&self.part_name(), &self.context.anchor_name())?;
        let anchor = self
            .guard
            .read(&self.context.anchor_name())?
            .ok_or(PublicationError::IncompletePublication)?;
        if native_identity(&anchor)? != identity {
            return Err(PublicationError::IdentityMismatch.into());
        }
        self.guard.sync()?;
        self.recheck()?;
        let mut rf = self.guard.create(&self.context.receipt_name())?;
        let (journal_len, journal_sha256) = self
            .journal_digest
            .clone()
            .ok_or(PublicationError::IncompletePublication)?;
        let receipt = PublishedReceipt {
            schema: 2,
            context: self.context.clone(),
            bytes,
            observed_total: total,
            md5_verified: self.context.expected_md5.is_some(),
            content_sha256: content_sha.iter().map(|b| format!("{b:02x}")).collect(),
            anchor_identity: identity.clone(),
            stream_cleanup: Some(StreamCleanupProof {
                version: 1,
                part_identity: identity,
                journal_identity: self
                    .journal_identity
                    .clone()
                    .ok_or(PublicationError::IncompletePublication)?,
                journal_len,
                journal_sha256,
                receipt_identity: native_identity(&rf)?,
            }),
        };
        validate_receipt(&receipt)?;
        rf.write_all(&serde_json::to_vec(&receipt).map_err(Error::from)?)?;
        rf.sync_all()?;
        self.guard.sync()?;
        #[cfg(test)]
        test_cut("prepared");
        cancelled(&token, bytes)?;
        self.recheck_parent()?;
        self.guard
            .link(&self.context.anchor_name(), final_name(&self.context))?;
        #[cfg(test)]
        test_cut("linked");
        // Link wins late cancellation. All errors after link are uncertain, not retryable HTTP.
        match inspect(&self.guard, &self.context) {
            Ok(RecoveryDecision::OwnedPublished(_)) if self.recheck_parent().is_ok() => {
                Ok(PublishedDownload {
                    download: DownloadResult {
                        strong_etag: None,
                        bytes,
                        md5_verified: receipt.md5_verified,
                    },
                    receipt,
                })
            }
            _ => Err(PublicationError::PublicationUncertain.into()),
        }
    }
}
