use super::*;
use std::{
    io::{Read, Write},
    time::Duration,
};
const ROOT: &str = "/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/pro-tauri-3.0.0-20261121/product-publication-wiring-evidence/fixtures";
fn fixture() -> PathBuf {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    let root = PathBuf::from(ROOT);
    let m = std::fs::symlink_metadata(&root).unwrap();
    assert!(m.is_dir() && !m.file_type().is_symlink());
    assert_eq!(m.uid(), unsafe { libc::geteuid() });
    assert_eq!(m.mode() & 0o777, 0o700);
    assert_eq!(root, std::fs::canonicalize(&root).unwrap());
    let path = root.join(uuid::Uuid::new_v4().to_string());
    std::fs::DirBuilder::new()
        .mode(0o700)
        .create(&path)
        .unwrap();
    for name in ["legacy", "files"] {
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(path.join(name))
            .unwrap();
    }
    path
}
fn open(root: &std::path::Path) -> Arc<TransferService> {
    TransferService::open_with_mode(
        &root.join("store"),
        Arc::new(|_: TaskSnapshotDto| {}),
        StartupMode::ExplicitPublicationStore {
            legacy_directory: root.join("legacy"),
        },
    )
    .unwrap()
}
fn serve_request(root: &std::path::Path) -> (SubmitRequest, std::thread::JoinHandle<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/synthetic", listener.local_addr().unwrap());
    let thread = std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut socket = loop {
            match listener.accept() {
                Ok((s, _)) => break s,
                Err(e)
                    if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                {
                    std::thread::yield_now()
                }
                other => panic!("accept: {other:?}"),
            }
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        socket
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut header = Vec::new();
        while !header.ends_with(b"\r\n\r\n") {
            let mut b = [0];
            socket.read_exact(&mut b).unwrap();
            header.push(b[0]);
            assert!(header.len() < 8192);
        }
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef")
            .unwrap();
    });
    (
        SubmitRequest {
            url,
            directory: root.join("files"),
            folder: None,
            name: "file".into(),
            size: Some(6),
            md5: Some("e80b5017098950fc58aad83c8c14978e".into()),
            network_mode: NetworkMode::Direct,
        },
        thread,
    )
}
fn join_workers(service: &TransferService) {
    for thread in std::mem::take(&mut *lock(&service.worker_threads)) {
        thread.join().unwrap();
    }
}
#[test]
fn host_success_real_file_stale_lease_and_cas_retry() {
    let root = fixture();
    let service = open(&root);
    let barrier = Arc::new(std::sync::Barrier::new(2));
    *lock(&service.published_barrier) = Some(barrier.clone());
    let (request, server) = serve_request(&root);
    let key = service.submit(vec![request]).unwrap()[0].key.clone();
    barrier.wait();
    {
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = true;
    }
    barrier.wait();
    server.join().unwrap();
    join_workers(&service);
    assert_eq!(std::fs::read(root.join("files/file")).unwrap(), b"abcdef");
    assert_ne!(service.snapshot(&key).unwrap().state, "completed");
    let (lease, receipt) = {
        let state = lock(&service.state);
        let p = &state.pending[0];
        (p.lease.clone(), p.receipt.clone().unwrap())
    };
    let mut stale = lease.clone();
    stale.attempt += 1;
    assert!(service.accept_publication(&stale, receipt.clone()).is_err());
    lock(&service.state)
        .persistence
        .as_mut()
        .unwrap()
        .fail_commits = false;
    service.retry_persistence().unwrap();
    assert_eq!(service.snapshot(&key).unwrap().state, "completed");
    assert!(service.accept_publication(&lease, receipt).is_err());
    let saved = lock(&service.state)
        .persistence
        .as_ref()
        .unwrap()
        .publication_snapshot()
        .unwrap();
    assert!(
        !saved.publications[0]
            .committed
            .as_ref()
            .unwrap()
            .cleanup_pending
    );
    drop(service);
    let restarted = open(&root);
    assert_eq!(restarted.snapshots()[0].state, "completed");
    assert!(restarted.snapshots()[0].md5_verified);
    assert!(lock(&restarted.worker_threads).is_empty());
}
#[test]
fn host_linked_process_exit_before_cas_recovers_offline() {
    if let Ok(path) = std::env::var("BIODL_HOST_WIRING_CHILD") {
        let root = PathBuf::from(path);
        let service = open(&root);
        let barrier = Arc::new(std::sync::Barrier::new(2));
        *lock(&service.published_barrier) = Some(barrier.clone());
        let (request, server) = serve_request(&root);
        service.submit(vec![request]).unwrap();
        barrier.wait();
        server.join().unwrap();
        std::process::exit(74);
    }
    let root = fixture();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["transfers::publication_host::tests::host_linked_process_exit_before_cas_recovers_offline", "--exact", "--nocapture"])
        .env("BIODL_HOST_WIRING_CHILD", &root).status().unwrap();
    assert_eq!(status.code(), Some(74));
    assert_eq!(std::fs::read(root.join("files/file")).unwrap(), b"abcdef");
    let service = open(&root); // child HTTP server is gone; no network can complete this.
    assert_eq!(service.snapshots()[0].state, "completed");
    assert_eq!(service.snapshots()[0].key.generation, 2);
    assert!(lock(&service.worker_threads).is_empty());
    let saved = lock(&service.state)
        .persistence
        .as_ref()
        .unwrap()
        .publication_snapshot()
        .unwrap();
    assert_eq!(saved.publications[0].context.binding.origin_generation, 1);
    assert!(
        !saved.publications[0]
            .committed
            .as_ref()
            .unwrap()
            .cleanup_pending
    );
}
#[test]
fn host_legacy_direct_stays_legacy_and_incomplete_restart_pauses() {
    let root = fixture();
    let legacy =
        TransferService::open(&root.join("legacy"), Arc::new(|_: TaskSnapshotDto| {})).unwrap();
    let (request, server) = serve_request(&root);
    let key = legacy.submit(vec![request]).unwrap()[0].key.clone();
    join_workers(&legacy);
    server.join().unwrap();
    assert_eq!(legacy.snapshot(&key).unwrap().state, "completed");
    assert!(!legacy.is_publication());
    drop(legacy);
    let root = fixture();
    let service = open(&root);
    let (mut request, server) = serve_request(&root);
    request.name = "incomplete".into();
    request.size = Some(7); // real early EOF/size disagreement must not be published.
    service.submit(vec![request]).unwrap();
    join_workers(&service);
    server.join().unwrap();
    assert!(!root.join("files/incomplete").exists());
    drop(service);
    let restarted = open(&root);
    assert!(lock(&restarted.worker_threads).is_empty());
    assert_ne!(restarted.snapshots()[0].state, "completed");
}

#[cfg(feature = "experimental-segmented-publication-host")]
mod round45 {
    use super::*;
    const N: u64 = 16 * 1024 * 1024 + 1;
    const MD5: &str = "c2fa6bae9682ffe64b4d07bd5a7d02ac";
    const SHA: &str = "422a9e5e816110dadfa124eb2cf93a83fba87ab1cf10596fd9c4037aa6891503";
    fn open_segmented(root: &std::path::Path) -> Arc<TransferService> {
        TransferService::open_engine(
            &root.join("store"),
            Arc::new(|_: TaskSnapshotDto| {}),
            StartupMode::ExplicitPublicationStore {
                legacy_directory: root.join("legacy"),
            },
            true,
        )
        .unwrap()
    }
    fn server(
        root: &std::path::Path,
        cancel: bool,
    ) -> (
        SubmitRequest,
        std::thread::JoinHandle<()>,
        std::sync::mpsc::Receiver<()>,
        std::sync::mpsc::Sender<()>,
    ) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/synthetic", listener.local_addr().unwrap());
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (go_tx, go_rx) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(60);
            let mut writers = Vec::new();
            let mut held = Vec::new();
            let mut seen = Vec::new();
            for index in 0..3 {
                let mut socket = loop {
                    match listener.accept() {
                        Ok((s, _)) => break s,
                        Err(e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            std::thread::yield_now()
                        }
                        other => panic!("round45 accept: {other:?}"),
                    }
                };
                socket.set_nonblocking(false).unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(10)))
                    .unwrap();
                socket
                    .set_write_timeout(Some(Duration::from_secs(20)))
                    .unwrap();
                let mut header = Vec::new();
                while !header.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    socket.read_exact(&mut byte).unwrap();
                    header.push(byte[0]);
                    assert!(header.len() < 8192);
                }
                let header = String::from_utf8(header).unwrap().to_ascii_lowercase();
                assert!(header.starts_with("get /synthetic http/1.1\r\n"));
                let range = header
                    .lines()
                    .find_map(|line| line.strip_prefix("range: bytes="))
                    .unwrap();
                let (start, end) = range.split_once('-').unwrap();
                let (start, end): (u64, u64) = (start.parse().unwrap(), end.parse().unwrap());
                if index == 0 {
                    assert_eq!((start, end), (0, 0));
                    assert!(!header.contains("if-range:"));
                } else {
                    assert!(header.contains("if-range: \"round45-v1\""));
                    assert!([(0, 8388608), (8388609, N - 1)].contains(&(start, end)));
                    seen.push((start, end));
                }
                write!(socket, "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\nETag: \"round45-v1\"\r\nContent-Encoding: identity\r\nConnection: close\r\n\r\n", end-start+1,start,end,N).unwrap();
                if index == 0 {
                    socket.write_all(b"a").unwrap();
                    continue;
                }
                if cancel {
                    socket.write_all(&vec![b'a'; 65536]).unwrap();
                    held.push(socket);
                } else {
                    writers.push(std::thread::spawn(move || {
                        let mut remaining = end - start + 1;
                        let chunk = vec![b'a'; 65536];
                        while remaining > 0 {
                            let size = remaining.min(chunk.len() as u64) as usize;
                            socket.write_all(&chunk[..size]).unwrap();
                            remaining -= size as u64;
                        }
                    }));
                }
            }
            assert_ne!(seen[0], seen[1]);
            ready_tx.send(()).unwrap();
            if cancel {
                go_rx.recv_timeout(Duration::from_secs(20)).unwrap();
            }
            for writer in writers {
                writer.join().unwrap();
            }
        });
        (
            SubmitRequest {
                url,
                directory: root.join("files"),
                folder: None,
                name: "segmented".into(),
                size: Some(N),
                md5: Some(MD5.into()),
                network_mode: NetworkMode::Direct,
            },
            thread,
            ready_rx,
            go_tx,
        )
    }
    fn staging_parts(root: &std::path::Path) -> Vec<PathBuf> {
        let leaves = std::fs::read_dir(root.join("store/.staging"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(leaves.len(), 1);
        std::fs::read_dir(leaves[0].join("run"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }
    #[test]
    fn round45_host_completion_ledger_restart() {
        use sha2::Digest;
        let root = fixture();
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
            let unsafe_dir = root.join("ordinary-shared");
            std::fs::DirBuilder::new()
                .mode(0o770)
                .create(&unsafe_dir)
                .unwrap();
            // Only this newly created fixture directory, never an existing owner.
            std::fs::set_permissions(&unsafe_dir, std::fs::Permissions::from_mode(0o770)).unwrap();
            assert!(http_transfer::budgeted_range_reader::segment_staging_writer::PublicationStagingOwner::open_store(&unsafe_dir).is_err());
        }
        let service = open_segmented(&root);
        let barrier = Arc::new(std::sync::Barrier::new(2));
        *lock(&service.published_barrier) = Some(barrier.clone());
        let (request, server, ready, _) = server(&root, false);
        let key = service.submit(vec![request]).unwrap()[0].key.clone();
        ready.recv_timeout(Duration::from_secs(60)).unwrap();
        barrier.wait();
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = true;
        barrier.wait();
        join_workers(&service);
        server.join().unwrap();
        assert_ne!(service.snapshot(&key).unwrap().state, "completed");
        let (lease, receipt) = {
            let state = lock(&service.state);
            let pending = &state.pending[0];
            (pending.lease.clone(), pending.receipt.clone().unwrap())
        };
        assert_eq!(receipt.content_sha256, SHA);
        let mut stale = lease.clone();
        stale.attempt += 1;
        assert!(service.accept_publication(&stale, receipt).is_err());
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = false;
        service.retry_persistence().unwrap();
        assert_eq!(service.snapshot(&key).unwrap().state, "completed");
        assert!(service.snapshot(&key).unwrap().md5_verified);
        let saved = lock(&service.state)
            .persistence
            .as_ref()
            .unwrap()
            .publication_snapshot()
            .unwrap();
        assert_eq!(saved.publications[0].ledger_version, 2);
        assert_eq!(
            saved.publications[0].engine,
            s::PublicationEngine::SegmentedTwo
        );
        assert!(
            !saved.publications[0]
                .committed
                .as_ref()
                .unwrap()
                .cleanup_pending
        );
        let bytes = std::fs::read(root.join("files/segmented")).unwrap();
        assert_eq!(bytes.len() as u64, N);
        assert_eq!(format!("{:x}", sha2::Sha256::digest(&bytes)), SHA);
        assert_eq!(staging_parts(&root).len(), 3);
        drop(service);
        let restarted = open_segmented(&root);
        assert_eq!(restarted.snapshots()[0].state, "completed");
        assert!(lock(&restarted.worker_threads).is_empty());
        eprintln!("round45 complete retained={}", root.display());
    }
    #[test]
    fn round45_host_cancel_retains_partial_no_restart_network() {
        let root = fixture();
        let service = open_segmented(&root);
        let (request, server, ready, go) = server(&root, true);
        let key = service.submit(vec![request]).unwrap()[0].key.clone();
        ready.recv_timeout(Duration::from_secs(60)).unwrap();
        service.cancel(&key).unwrap();
        go.send(()).unwrap();
        join_workers(&service);
        server.join().unwrap();
        assert!(!root.join("files/segmented").exists());
        assert_eq!(service.snapshot(&key).unwrap().state, "cancelled");
        let saved = lock(&service.state)
            .persistence
            .as_ref()
            .unwrap()
            .publication_snapshot()
            .unwrap();
        assert!(saved.publications[0].committed.is_none());
        assert!(!staging_parts(&root).is_empty());
        drop(service);
        let restarted = open_segmented(&root);
        assert!(lock(&restarted.worker_threads).is_empty());
        assert_eq!(restarted.snapshots()[0].state, "cancelled");
        assert!(restarted.resume(&restarted.snapshots()[0].key).is_err());
        eprintln!(
            "round45 cancelled retained={} restart={}",
            root.display(),
            restarted.snapshots()[0].state
        );
    }
}
