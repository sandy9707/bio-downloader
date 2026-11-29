#![cfg(all(unix, feature = "stream-publication-unix"))]
use http_transfer::{publication::*, *};
use std::os::unix::fs::MetadataExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

async fn fixture(responses: Vec<&'static str>) -> (String, tokio::task::JoinHandle<Vec<String>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/file", l.local_addr().unwrap());
    let job = tokio::spawn(async move {
        let mut requests = vec![];
        for r in responses {
            let (mut s, _) = l.accept().await.unwrap();
            let mut b = vec![];
            while !b.ends_with(b"\r\n\r\n") {
                b.push(s.read_u8().await.unwrap());
            }
            requests.push(String::from_utf8(b).unwrap().to_lowercase());
            s.write_all(r.as_bytes()).await.unwrap();
        }
        requests
    });
    (url, job)
}
#[tokio::test]
async fn renamed_parent_during_paused_body_never_returns_success() {
    for replace in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let parent = dir.path().join("download");
        let moved = dir.path().join("moved");
        std::fs::create_dir(&parent).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut headers = vec![];
            while !headers.ends_with(b"\r\n\r\n") {
                headers.push(socket.read_u8().await.unwrap());
            }
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nETag: \"v1\"\r\n\r\nabc")
                .await
                .unwrap();
            resume_rx.await.unwrap();
            socket.write_all(b"def").await.unwrap();
        });
        let r = request(url, &parent);
        let c = context(&r).await;
        let rename_parent = parent.clone();
        let moved_parent = moved.clone();
        let resume = std::sync::Mutex::new(Some(resume_tx));
        let result = client()
            .download_with_publication(&r, &c, &CancellationToken::new(), move |p| {
                if p.bytes == 3 {
                    if let Some(tx) = resume.lock().unwrap().take() {
                        // Both absolute paths belong to this fixture; move only its parent.
                        assert!(rename_parent.is_absolute() && moved_parent.is_absolute());
                        assert!(rename_parent.is_dir() && !moved_parent.exists());
                        std::fs::rename(&rename_parent, &moved_parent).unwrap();
                        if replace {
                            std::fs::create_dir(&rename_parent).unwrap();
                        }
                        tx.send(()).unwrap();
                    }
                }
            })
            .await;
        server.await.unwrap();
        assert!(
            matches!(
                result,
                Err(PublicationDownloadError::Publication(
                    PublicationError::IdentityMismatch
                ))
            ),
            "replace={replace}: {result:?}"
        );
        assert!(!r.destination.exists());
        assert!(!moved.join("file").exists());
        assert_eq!(
            std::fs::read(moved.join("file.http-transfer.part")).unwrap(),
            b"abcdef"
        );
        assert!(moved.join("file.http-transfer.json").exists());
        assert!(!moved.join(c.anchor_path().file_name().unwrap()).exists());
        assert!(!moved.join(c.receipt_path().file_name().unwrap()).exists());
    }
}

#[tokio::test]
async fn unknown_total_zero_and_no_md5_streams() {
    for (wire, size, expected) in [
        (
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nabcdef",
            None,
            &b"abcdef"[..],
        ),
        (
            "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            Some(0),
            &b""[..],
        ),
    ] {
        let (url, job) = fixture(vec![wire]).await;
        let d = tempfile::tempdir().unwrap();
        let mut r = request(url, d.path());
        r.size = size;
        r.md5 = None;
        let c = context(&r).await;
        let done = client()
            .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
            .await
            .unwrap();
        assert_eq!(std::fs::read(&r.destination).unwrap(), expected);
        assert!(!done.receipt.md5_verified);
        assert_eq!(done.receipt.observed_total, size);
        job.await.unwrap();
        ack_stream_publication(
            &c,
            &CommittedPublicationAck {
                receipt: done.receipt,
                committed_revision: 1,
            },
        )
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn clean_partial_cancel_then_strict_resume() {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", l.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut a, _) = l.accept().await.unwrap();
        let mut h = vec![];
        while !h.ends_with(b"\r\n\r\n") {
            h.push(a.read_u8().await.unwrap());
        }
        a.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nETag: \"v1\"\r\n\r\nabc")
            .await
            .unwrap();
        let (mut b, _) = l.accept().await.unwrap();
        let mut h = vec![];
        while !h.ends_with(b"\r\n\r\n") {
            h.push(b.read_u8().await.unwrap());
        }
        assert!(String::from_utf8(h)
            .unwrap()
            .to_lowercase()
            .contains("range: bytes=3-"));
        b.write_all(REST.as_bytes()).await.unwrap();
    });
    let d = tempfile::tempdir().unwrap();
    let r = request(url, d.path());
    let c = context(&r).await;
    let t = CancellationToken::new();
    let cancel = t.clone();
    assert!(matches!(
        client()
            .download_with_publication(&r, &c, &t, move |p| {
                if p.bytes == 3 {
                    cancel.cancel();
                }
            })
            .await,
        Err(PublicationDownloadError::Transfer(Error::Cancelled {
            bytes: 3
        }))
    ));
    assert_eq!(
        std::fs::read(sidecar_paths(&r.destination).0).unwrap(),
        b"abc"
    );
    verify(
        &r,
        &c,
        client()
            .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
            .await
            .unwrap(),
    )
    .await;
    server.await.unwrap();
}

const FULL: &str =
    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 6\r\nETag: \"v1\"\r\n\r\nabcdef";
const PART: &str =
    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 6\r\nETag: \"v1\"\r\n\r\nabc";
const REST: &str = "HTTP/1.1 206 Partial Content\r\nConnection: close\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6\r\nETag: \"v1\"\r\n\r\ndef";
fn client() -> Downloader {
    Downloader::new(NetworkRoute::Direct).unwrap()
}
async fn context(r: &DownloadRequest) -> PublicationContext {
    PublicationContext::bind(
        PublicationBinding {
            store_uuid: "11111111-1111-4111-8111-111111111111".into(),
            task_uuid: "22222222-2222-4222-8222-222222222222".into(),
            publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
            origin_generation: 1,
            metadata_digest: "a".repeat(64),
        },
        r,
    )
    .await
    .unwrap()
}
fn request(url: String, dir: &std::path::Path) -> DownloadRequest {
    DownloadRequest {
        url,
        destination: dir.join("file"),
        size: Some(6),
        md5: Some("E80B5017098950FC58AAD83C8C14978E".into()),
    }
}
async fn verify(r: &DownloadRequest, c: &PublicationContext, result: PublishedDownload) {
    assert_eq!(result.receipt.schema, 2);
    let proof = result.receipt.stream_cleanup.as_ref().unwrap();
    let journal_raw = std::fs::read(sidecar_paths(&r.destination).1).unwrap();
    assert_eq!(proof.journal_len, journal_raw.len() as u64);
    assert_eq!(
        proof.journal_sha256,
        format!("{:x}", sha2::Sha256::digest(&journal_raw))
    );
    assert_eq!(result.download.bytes, 6);
    assert!(result.download.md5_verified);
    assert_eq!(std::fs::read(&r.destination).unwrap(), b"abcdef");
    use sha2::Digest;
    assert_eq!(
        result.receipt.content_sha256,
        format!("{:x}", sha2::Sha256::digest(b"abcdef"))
    );
    let ino = std::fs::metadata(&r.destination).unwrap().ino();
    assert_eq!(ino, std::fs::metadata(c.anchor_path()).unwrap().ino());
    assert_eq!(
        ino,
        std::fs::metadata(sidecar_paths(&r.destination).0)
            .unwrap()
            .ino()
    );
    assert!(sidecar_paths(&r.destination).1.exists());
    assert!(matches!(
        inspect_publication(c).await.unwrap(),
        RecoveryDecision::OwnedPublished(_)
    ));
}
#[test]
fn stream_exit_child() {
    let Ok(text) = std::env::var("HTTP_STREAM_EXIT_REQUEST") else {
        return;
    };
    let r: DownloadRequest = serde_json::from_str(&text).unwrap();
    let c: PublicationContext =
        serde_json::from_str(&std::env::var("HTTP_STREAM_EXIT_CONTEXT").unwrap()).unwrap();
    let full_partial = std::env::var("HTTP_STREAM_EXIT_MODE").unwrap() == "partial";
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async {
        let t = CancellationToken::new();
        let cancel = t.clone();
        let outcome = client()
            .download_with_publication(&r, &c, &t, move |p| {
                if full_partial && p.bytes == 6 {
                    cancel.cancel();
                }
            })
            .await;
        if full_partial {
            assert!(matches!(
                outcome,
                Err(PublicationDownloadError::Transfer(Error::Cancelled {
                    bytes: 6
                }))
            ));
        } else {
            outcome.unwrap();
        }
    });
    std::process::exit(73);
}

#[tokio::test]
async fn real_stream_process_exit_after_flushed_partial_and_published_return() {
    for mode in ["partial", "published"] {
        let (url, server) = fixture(vec![FULL]).await;
        let d = tempfile::tempdir().unwrap();
        let r = request(url, d.path());
        let c = context(&r).await;
        let request_json = serde_json::to_string(&r).unwrap();
        let context_json = serde_json::to_string(&c).unwrap();
        let status = tokio::task::spawn_blocking(move || {
            std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "stream_exit_child", "--nocapture"])
                .env("HTTP_STREAM_EXIT_REQUEST", request_json)
                .env("HTTP_STREAM_EXIT_CONTEXT", context_json)
                .env("HTTP_STREAM_EXIT_MODE", mode)
                .status()
                .unwrap()
        })
        .await
        .unwrap();
        assert_eq!(status.code(), Some(73));
        server.await.unwrap();
        if mode == "partial" {
            assert!(!r.destination.exists());
            let done = client()
                .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
                .await
                .unwrap();
            verify(&r, &c, done).await;
        } else {
            assert!(matches!(
                inspect_publication(&c).await.unwrap(),
                RecoveryDecision::OwnedPublished(_)
            ));
            assert_eq!(std::fs::read(&r.destination).unwrap(), b"abcdef");
        }
    }
}

#[test]
fn busy_child() {
    let Ok(text) = std::env::var("HTTP_STREAM_BUSY_CONTEXT") else {
        return;
    };
    let c: PublicationContext = serde_json::from_str(&text).unwrap();
    let rt = tokio::runtime::Runtime::new().unwrap();
    assert!(matches!(
        rt.block_on(inspect_publication(&c)),
        Err(PublicationError::Busy)
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_directory_streams_overlap_and_cross_process_busy_releases_directory() {
    use std::sync::Arc;
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", l.local_addr().unwrap());
    let release = Arc::new(tokio::sync::Notify::new());
    let go = release.clone();
    let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (mut a, _) = l.accept().await.unwrap();
        let mut h = vec![];
        while !h.ends_with(b"\r\n\r\n") {
            h.push(a.read_u8().await.unwrap());
        }
        a.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nETag: \"v1\"\r\n\r\nabc")
            .await
            .unwrap();
        let (mut b, _) = l.accept().await.unwrap();
        let mut h = vec![];
        while !h.ends_with(b"\r\n\r\n") {
            h.push(b.read_u8().await.unwrap());
        }
        b.write_all(FULL.as_bytes()).await.unwrap();
        drop(b);
        go.notified().await;
        a.write_all(b"def").await.unwrap();
    });
    let d = tempfile::tempdir().unwrap();
    let a = request(url.clone(), d.path());
    let ca = context(&a).await;
    let mut b = request(url, d.path());
    b.destination = d.path().join("second");
    let mut cb = context(&b).await;
    cb.binding.publication_uuid = "44444444-4444-4444-8444-444444444444".into();
    let ac = a.clone();
    let cc = ca.clone();
    let seen_tx = std::sync::Mutex::new(Some(seen_tx));
    let first = tokio::spawn(async move {
        client()
            .download_with_publication(&ac, &cc, &CancellationToken::new(), move |p| {
                if p.bytes == 3 {
                    if let Some(tx) = seen_tx.lock().unwrap().take() {
                        tx.send(()).unwrap();
                    }
                }
            })
            .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(3), seen_rx)
        .await
        .unwrap()
        .unwrap();
    let text = serde_json::to_string(&ca).unwrap();
    let child = tokio::task::spawn_blocking(move || {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "busy_child", "--nocapture"])
            .env("HTTP_STREAM_BUSY_CONTEXT", text)
            .status()
            .unwrap()
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(3), child)
            .await
            .unwrap()
            .unwrap()
            .success()
    );
    // B must finish while A is still stalled after first body bytes.
    let second = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        client().download_with_publication(&b, &cb, &CancellationToken::new(), |_| {}),
    )
    .await
    .unwrap()
    .unwrap();
    verify(&b, &cb, second).await;
    release.notify_one();
    verify(&a, &ca, first.await.unwrap().unwrap()).await;
    server.await.unwrap();
}

#[tokio::test]
async fn fresh_real_stream_receipt_same_inode() {
    let (url, job) = fixture(vec![FULL]).await;
    let d = tempfile::tempdir().unwrap();
    let r = request(url, d.path());
    let c = context(&r).await;
    let result = client()
        .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
        .await
        .unwrap();
    verify(&r, &c, result).await;
    assert_eq!(job.await.unwrap().len(), 1);
}
#[tokio::test]
async fn owned_resume_rejects_200_changed_etag_and_bad_range() {
    for wire in [FULL,
        "HTTP/1.1 206 Partial Content\r\nConnection: close\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6\r\nETag: \"v2\"\r\n\r\ndef",
        "HTTP/1.1 206 Partial Content\r\nConnection: close\r\nContent-Length: 3\r\nContent-Range: bytes 2-4/6\r\nETag: \"v1\"\r\n\r\ndef",
    ] {
        let (url, server) = fixture(vec![PART, wire]).await;
        let d = tempfile::tempdir().unwrap(); let r = request(url, d.path()); let c = context(&r).await;
        assert!(client().download_with_publication(&r, &c, &CancellationToken::new(), |_|{}).await.is_err());
        assert!(matches!(client().download_with_publication(&r, &c, &CancellationToken::new(), |_|{}).await, Err(PublicationDownloadError::Transfer(Error::ResumeRejected(_)))));
        assert_eq!(std::fs::read(sidecar_paths(&r.destination).0).unwrap(), b"abc"); assert!(!r.destination.exists()); server.await.unwrap();
    }
}

#[tokio::test]
async fn interrupted_v3_resume_and_full_prefix_md5() {
    let (url, job) = fixture(vec![PART, REST]).await;
    let d = tempfile::tempdir().unwrap();
    let r = request(url, d.path());
    let c = context(&r).await;
    assert!(client()
        .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
        .await
        .is_err());
    assert_eq!(
        std::fs::read(sidecar_paths(&r.destination).0).unwrap(),
        b"abc"
    );
    // Resume proof must bind original bytes, including harmless noncanonical whitespace.
    let journal_path = sidecar_paths(&r.destination).1;
    let mut original = std::fs::read(&journal_path).unwrap();
    original.extend_from_slice(b"\n \t");
    std::fs::write(&journal_path, &original).unwrap();
    let result = client()
        .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
        .await
        .unwrap();
    use sha2::Digest;
    assert_eq!(
        result
            .receipt
            .stream_cleanup
            .as_ref()
            .unwrap()
            .journal_sha256,
        format!("{:x}", sha2::Sha256::digest(&original))
    );
    let ack = CommittedPublicationAck {
        receipt: result.receipt.clone(),
        committed_revision: 1,
    };
    verify(&r, &c, result).await;
    ack_stream_publication(&c, &ack).await.unwrap();
    let requests = job.await.unwrap();
    assert!(requests[1].contains("range: bytes=3-"));
    assert!(requests[1].contains("if-range: \"v1\""));
}
#[tokio::test]
async fn cancel_complete_partial_finishes_without_network() {
    let (url, job) = fixture(vec![FULL]).await;
    let d = tempfile::tempdir().unwrap();
    let r = request(url, d.path());
    let c = context(&r).await;
    let t = CancellationToken::new();
    let cancel = t.clone();
    assert!(matches!(
        client()
            .download_with_publication(&r, &c, &t, move |p| {
                if p.bytes == 6 {
                    cancel.cancel()
                }
            })
            .await,
        Err(PublicationDownloadError::Transfer(Error::Cancelled {
            bytes: 6
        }))
    ));
    job.await.unwrap();
    assert_eq!(
        std::fs::read(sidecar_paths(&r.destination).0).unwrap(),
        b"abcdef"
    );
    let result = client()
        .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
        .await
        .unwrap();
    verify(&r, &c, result).await;
}
#[tokio::test]
async fn foreign_final_race_is_preserved() {
    let (url, job) = fixture(vec![FULL]).await;
    let d = tempfile::tempdir().unwrap();
    let r = request(url, d.path());
    let c = context(&r).await;
    let p = r.destination.clone();
    assert!(client()
        .download_with_publication(&r, &c, &CancellationToken::new(), move |e| {
            if e.bytes == 6 {
                std::fs::write(&p, b"foreign").unwrap();
            }
        })
        .await
        .is_err());
    assert_eq!(std::fs::read(&r.destination).unwrap(), b"foreign");
    assert!(c.receipt_path().exists());
    job.await.unwrap();
}
#[tokio::test]
async fn mismatch_md5_never_prepares() {
    let (url, job) = fixture(vec![FULL]).await;
    let d = tempfile::tempdir().unwrap();
    let mut r = request(url, d.path());
    r.md5 = Some("0".repeat(32));
    let c = context(&r).await;
    assert!(matches!(
        client()
            .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
            .await,
        Err(PublicationDownloadError::Transfer(
            Error::Md5Mismatch { .. }
        ))
    ));
    assert!(!r.destination.exists());
    assert!(!c.receipt_path().exists());
    job.await.unwrap();
}
#[tokio::test]
async fn bindings_v2_foreign_inode_torn_receipt_fail_closed() {
    for case in 0..4 {
        let (url, job) = fixture(vec![PART]).await;
        let d = tempfile::tempdir().unwrap();
        let mut r = request(url, d.path());
        let c = context(&r).await;
        assert!(client()
            .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
            .await
            .is_err());
        job.await.unwrap();
        let (p, j) = sidecar_paths(&r.destination);
        match case {
            0 => r.url.push_str("?other"),
            1 => {
                let mut v: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(&j).unwrap()).unwrap();
                v["version"] = 2.into();
                std::fs::write(&j, serde_json::to_vec(&v).unwrap()).unwrap();
            }
            2 => {
                let foreign = d.path().join("foreign");
                std::fs::write(&foreign, b"abc").unwrap();
                std::fs::rename(foreign, &p).unwrap();
            }
            _ => std::fs::write(c.receipt_path(), b"{").unwrap(),
        }
        let before = std::fs::read(&j).unwrap();
        assert!(client()
            .download_with_publication(&r, &c, &CancellationToken::new(), |_| {})
            .await
            .is_err());
        assert_eq!(std::fs::read(&p).unwrap(), b"abc");
        assert_eq!(std::fs::read(&j).unwrap(), before);
        assert!(!r.destination.exists());
    }
}
