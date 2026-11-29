//! Nine groups only; fixed authorized root, real single-response schema2 evidence.
use super::{publication_transaction as tx, *};
use crate::publication_adapter as adapter;
use http_transfer::{
    publication as h, CancellationToken, DownloadRequest, Downloader, NetworkRoute,
};
use std::{
    io::{Read, Write},
    path::PathBuf,
    time::{Duration, Instant},
};
use task_store::publication as s;
use transfer_core::{FileSnapshot, TaskState as CoreState};

const ROOT: &str = "/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/pro-tauri-3.0.0-20261121/publication-transaction-owner-fix-evidence/parentfixtures";
const BODY: &[u8] = b"abcdef";
const MD5: &str = "e80b5017098950fc58aad83c8c14978e";

struct Server(Option<std::thread::JoinHandle<()>>);
impl Server {
    fn join(mut self) {
        self.0.take().unwrap().join().unwrap();
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        if let Some(h) = self.0.take() {
            let _ = h.join();
        }
    }
}
struct Child(std::process::Child);
impl Drop for Child {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
        }
        let _ = self.0.wait();
    }
}
struct Fixture {
    root: PathBuf,
    task: StoredTask,
    file: FileSnapshot,
    request: DownloadRequest,
    context: h::PublicationContext,
    listener: Option<std::net::TcpListener>,
}
fn snapshot(p: &Persistence) -> s::PublicationSnapshot {
    match &p.store {
        Storage::Publication { snapshot, .. } => snapshot.clone(),
        _ => panic!("wrong owner"),
    }
}
fn keep(snap: &s::PublicationSnapshot) -> s::PublicationCandidate {
    s::PublicationCandidate {
        tasks: snap.tasks.clone(),
        publications: snap
            .publications
            .iter()
            .map(|r| s::PublicationCandidateRow {
                task_id: r.task_id.clone(),
                context: r.context.clone(),
                transition: s::PublicationTransition::Keep,
            })
            .collect(),
    }
}
impl Fixture {
    async fn new(label: &str, md5: bool) -> (Self, Persistence) {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        let fixed = PathBuf::from(if label == "t9" {
            "/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/pro-tauri-3.0.0-20261121/product-publication-wiring-evidence/fixtures"
        } else {
            ROOT
        });
        let m = std::fs::symlink_metadata(&fixed).unwrap();
        assert!(m.is_dir() && !m.file_type().is_symlink());
        assert_eq!(m.uid(), unsafe { libc::geteuid() });
        assert_eq!(m.mode() & 0o7777, 0o700);
        assert_eq!(std::fs::canonicalize(&fixed).unwrap(), fixed);
        let root = fixed.join(format!("{label}-{}", uuid::Uuid::new_v4()));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        for name in ["download", "legacy"] {
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(root.join(name))
                .unwrap();
        }
        let (p, _) = Persistence::open_publication(&root.join("db"), &root.join("legacy")).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let request = DownloadRequest {
            url: format!("http://{}/synthetic", listener.local_addr().unwrap()),
            destination: root.join("download/file"),
            size: Some(6),
            md5: md5.then(|| MD5.into()),
        };
        let file = FileSnapshot {
            source: request.url.clone(),
            host: "127.0.0.1".into(),
            destination: request.destination.to_str().unwrap().into(),
            expected_bytes: request.size,
            expected_md5: request.md5.clone(),
        };
        let mut context = h::PublicationContext::bind(
            h::PublicationBinding {
                store_uuid: snapshot(&p).store_uuid,
                task_uuid: uuid::Uuid::new_v4().to_string(),
                publication_uuid: uuid::Uuid::new_v4().to_string(),
                origin_generation: 1,
                metadata_digest: "0".repeat(64),
            },
            &request,
        )
        .await
        .unwrap();
        let stored = adapter::context(&context).unwrap();
        context.binding.metadata_digest =
            s::metadata_digest_v1("task", &stored, &task_store::NetworkMode::Direct).unwrap();
        let task = StoredTask {
            settlement: None,
            id: "task".into(),
            generation: 1,
            state: task_store::TaskState::Running,
            desired_control: task_store::DesiredControl::Continue,
            retry: None,
            observed_total: None,
            verification: task_store::Verification::Unchecked,
            source: classify_source(&request.url),
            destination: request.destination.clone(),
            expected_size: request.size,
            expected_md5: request.md5.clone(),
            coverage_bytes: 0,
            received_network_bytes: 0,
            network_mode: task_store::NetworkMode::Direct,
            last_error: None,
        };
        assert!(!context.destination.exists());
        (
            Self {
                root,
                task,
                file,
                request,
                context,
                listener: Some(listener),
            },
            p,
        )
    }
    fn start(&self, owner: &mut tx::Coordinator<'_>) -> tx::Ticket {
        let ticket = owner
            .dispatch_new(self.task.clone(), &self.context, self.file.clone())
            .unwrap();
        assert_eq!(owner.snapshot().unwrap().revision, 1);
        owner.drain_events();
        ticket
    }
    fn server(&mut self) -> Server {
        let listener = self.listener.take().unwrap();
        let log = self.root.join("request.txt");
        Server(Some(std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut socket = loop {
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(Instant::now() < deadline, "server timeout");
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("{e}"),
                }
            };
            socket.set_nonblocking(false).unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(15)))
                .unwrap();
            socket
                .set_write_timeout(Some(Duration::from_secs(15)))
                .unwrap();
            let mut header = Vec::new();
            let mut byte = [0];
            while !header.ends_with(b"\r\n\r\n") {
                assert!(header.len() < 8192);
                socket.read_exact(&mut byte).unwrap();
                header.push(byte[0]);
            }
            assert!(header.starts_with(b"GET /synthetic HTTP/1.1\r\n"));
            std::fs::write(log, &header).unwrap();
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef",
                )
                .unwrap();
            drop(socket);
            assert_eq!(
                listener.accept().unwrap_err().kind(),
                std::io::ErrorKind::WouldBlock
            );
        })))
    }
    async fn publish(&mut self) -> h::PublishedReceipt {
        let server = self.server();
        let result = Downloader::new(NetworkRoute::Direct)
            .unwrap()
            .download_with_publication(
                &self.request,
                &self.context,
                &CancellationToken::new(),
                |_| {},
            )
            .await;
        server.join();
        let receipt = result.unwrap().receipt;
        assert_eq!(receipt.schema, 2);
        assert!(receipt.stream_cleanup.is_some());
        assert_eq!(std::fs::read(&self.context.destination).unwrap(), BODY);
        receipt
    }
    fn cut(&mut self, point: &str) {
        let binary = PathBuf::from(
            std::env::var("PUBLICATION_TRANSACTION_HTTP_TEST_BINARY")
                .expect("explicit compiled HTTP unit binary"),
        );
        let target = PathBuf::from(ROOT)
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("target-publication-transaction");
        assert!(binary.is_absolute() && binary.starts_with(&target) && binary.is_file());
        let server = self.server();
        let log = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(self.root.join(format!("child-{point}.log")))
            .unwrap();
        let mut child = Child(
            std::process::Command::new(binary)
                .args(["--exact", "publication::stream::cuts::child", "--nocapture"])
                .env(
                    "HTTP_STREAM_UNIT_REQUEST",
                    serde_json::to_string(&self.request).unwrap(),
                )
                .env(
                    "HTTP_STREAM_UNIT_CONTEXT",
                    serde_json::to_string(&self.context).unwrap(),
                )
                .env("HTTP_STREAM_UNIT_CUT", point)
                .env_remove("HTTP_ACK_ACTION")
                .env_remove("HTTP_ACK_POINT")
                .stdout(log.try_clone().unwrap())
                .stderr(log)
                .spawn()
                .unwrap(),
        );
        let deadline = Instant::now() + Duration::from_secs(40);
        let status = loop {
            if let Some(status) = child.0.try_wait().unwrap() {
                break status;
            }
            if Instant::now() >= deadline {
                let _ = child.0.kill();
                let status = child.0.wait().unwrap();
                server.join();
                panic!("owned child timeout {status}");
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        server.join();
        assert_eq!(status.code(), Some(74));
        std::fs::write(
            self.root.join(format!("child-{point}-reaped.txt")),
            format!("pid={} exit=74 waited=true\n", child.0.id()),
        )
        .unwrap();
    }
    fn reopen(&self) -> Persistence {
        let directory = self.root.join("db");
        let owner = Persistence::owner(&directory).unwrap();
        let store = s::PublicationStore::open(
            directory.join("transfers-v2.sqlite3"),
            s::PublicationOpenPolicy::CreateOrOpenV4,
        )
        .unwrap();
        let snapshot = store.snapshot().unwrap();
        let revision = snapshot.revision;
        Persistence::new(Storage::Publication { store, snapshot }, owner, revision)
    }
    fn competing_commit(&self) {
        let mut store = s::PublicationStore::open(
            self.root.join("db/transfers-v2.sqlite3"),
            s::PublicationOpenPolicy::CreateOrOpenV4,
        )
        .unwrap();
        let snap = store.snapshot().unwrap();
        store.commit(snap.revision, &keep(&snap)).unwrap();
    }
}

#[tokio::test]
async fn t1_real_schema2_commit_ack_options() {
    for md5 in [false, true] {
        let (mut f, mut p) = Fixture::new("t1", md5).await;
        let mut o = tx::Coordinator::new(&mut p);
        let t = f.start(&mut o);
        let r = f.publish().await;
        assert_eq!(r.md5_verified, md5);
        assert!(o.ledger_ack("task", &f.context, 1).is_err());
        assert_eq!(o.complete(&t, &r).await.unwrap(), 2);
        assert_eq!(
            o.drain_events()
                .iter()
                .filter(|e| e.task.state == CoreState::Completed)
                .count(),
            1
        );
        o.cleanup("task", &f.context, 2).await.unwrap();
        let snap = o.snapshot().unwrap();
        assert_eq!(snap.revision, 3);
        assert!(
            !snap.publications[0]
                .committed
                .as_ref()
                .unwrap()
                .cleanup_pending
        );
        assert_eq!(std::fs::read(&f.context.destination).unwrap(), BODY);
        assert!(!f.context.receipt_path().exists());
    }
}
#[tokio::test]
async fn t2_prepared_process_exit_no_automatic_publish() {
    let (mut f, mut p) = Fixture::new("t2", false).await;
    {
        let mut o = tx::Coordinator::new(&mut p);
        f.start(&mut o);
        f.cut("prepared");
    }
    drop(p);
    let mut p = f.reopen();
    assert_eq!(
        tx::reconcile(&mut p, "task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Prepared
    );
    assert!(!f.context.destination.exists());
    assert_eq!(p.revision, 1);
    assert!(tx::ledger_ack(&mut p, "task", &f.context, 1).is_err());
    h::publish_prepared(&f.context, &CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(
        tx::reconcile(&mut p, "task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Committed(2)
    );
}
#[tokio::test]
async fn t3_linked_process_exit_offline_same_tuple() {
    let (mut f, mut p) = Fixture::new("t3", false).await;
    {
        let mut o = tx::Coordinator::new(&mut p);
        f.start(&mut o);
        f.cut("linked");
    }
    drop(p);
    let mut p = f.reopen();
    assert_eq!(
        tx::reconcile(&mut p, "task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Committed(2)
    );
    assert_eq!(
        snapshot(&p).publications[0].context,
        adapter::context(&f.context).unwrap()
    );
    assert_eq!(
        tx::reconcile(&mut p, "task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Committed(2)
    );
    assert_eq!(p.revision, 3);
    assert_eq!(std::fs::read(&f.context.destination).unwrap(), BODY);
}
#[tokio::test]
async fn t4_uncertain_is_not_completion() {
    let (mut f, mut p) = Fixture::new("t4", false).await;
    let mut o = tx::Coordinator::new(&mut p);
    f.start(&mut o);
    f.cut("linked");
    assert_eq!(o.snapshot().unwrap().revision, 1);
    assert_eq!(o.tasks()[0].state, CoreState::Running);
    assert!(o.drain_events().is_empty());
    assert!(o.ledger_ack("task", &f.context, 1).is_err());
    assert!(f.context.destination.exists());
    assert!(f.context.receipt_path().exists());
    assert_eq!(
        o.reconcile("task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Committed(2)
    );
}
#[tokio::test]
async fn t5_completion_cas_and_sql_failure() {
    let (mut f, mut p) = Fixture::new("t5", false).await;
    let mut o = tx::Coordinator::new(&mut p);
    let t = f.start(&mut o);
    let r = f.publish().await;
    let before = o.snapshot().unwrap();
    // Real BEGIN contention, not COMMIT disk I/O failure.
    let c = rusqlite::Connection::open(f.root.join("db/transfers-v2.sqlite3")).unwrap();
    c.execute_batch("BEGIN EXCLUSIVE").unwrap();
    assert!(o.complete(&t, &r).await.is_err());
    c.execute_batch("ROLLBACK").unwrap();
    drop(c);
    assert_eq!(o.snapshot().unwrap(), before);
    assert!(o.drain_events().is_empty());
    f.competing_commit();
    assert!(o.complete(&t, &r).await.is_err());
    assert_eq!(o.snapshot().unwrap(), before);
    assert!(f.context.receipt_path().exists());
    assert!(o.ledger_ack("task", &f.context, 2).is_err());
    let mut different = r.clone();
    different.content_sha256 = "0".repeat(64);
    assert_eq!(
        o.complete(&t, &different).await.unwrap_err(),
        "pending receipt differs"
    );
    o.refresh().unwrap();
    assert_eq!(o.complete(&t, &r).await.unwrap(), 3);
}
#[tokio::test]
async fn t6_lost_reply_and_cleanup_cas_pending() {
    let (mut f, mut p) = Fixture::new("t6", false).await;
    {
        let mut o = tx::Coordinator::new(&mut p);
        let t = f.start(&mut o);
        let r = f.publish().await;
        o.complete(&t, &r).await.unwrap();
        f.competing_commit();
        assert!(o.cleanup("task", &f.context, 2).await.is_err());
        assert!(
            o.snapshot().unwrap().publications[0]
                .committed
                .as_ref()
                .unwrap()
                .cleanup_pending
        );
        assert!(!f.context.anchor_path().exists());
    }
    drop(p);
    let mut p = f.reopen();
    assert_eq!(
        tx::reconcile(&mut p, "task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Committed(2)
    );
    assert_eq!(p.revision, 4);
    assert_eq!(
        snapshot(&p).publications[0]
            .committed
            .as_ref()
            .unwrap()
            .committed_revision,
        2
    );
    assert_eq!(
        tx::reconcile(&mut p, "task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Committed(2)
    );
    assert_eq!(p.revision, 4);
    assert_eq!(std::fs::read(&f.context.destination).unwrap(), BODY);
}
#[tokio::test]
async fn t7_exact_lease_instance_duplicate_late_control() {
    for cancel in [false, true] {
        let (mut f, mut p) = Fixture::new("t7", false).await;
        let mut o = tx::Coordinator::new(&mut p);
        let t = f.start(&mut o);
        let r = f.publish().await;
        assert!(o
            .dispatch_new(f.task.clone(), &f.context, f.file.clone())
            .is_err());
        o.control(&t, cancel).unwrap();
        o.drain_events();
        o.fail_commits(true);
        assert!(o.complete(&t, &r).await.is_err());
        assert!(o.drain_events().is_empty());
        let mut other = r.clone();
        other.content_sha256 = "0".repeat(64);
        assert_eq!(
            o.complete(&t, &other).await.unwrap_err(),
            "pending receipt differs"
        );
        o.fail_commits(false);
        o.complete(&t, &r).await.unwrap();
        assert_eq!(o.tasks()[0].state, CoreState::Completed);
        assert_eq!(o.drain_events().len(), 1);
        assert!(o.complete(&t, &r).await.is_err());
        assert!(o.drain_events().is_empty());
    }
    // Old uncommitted real receipt and ticket cannot move to a replacement owner.
    let (mut f, mut p) = Fixture::new("t7-owner", false).await;
    let (old, r) = {
        let mut o = tx::Coordinator::new(&mut p);
        let t = f.start(&mut o);
        let r = f.publish().await;
        (t, r)
    };
    let mut replacement = tx::Coordinator::new(&mut p);
    assert!(replacement.complete(&old, &r).await.is_err());
    assert!(replacement
        .dispatch_new(f.task.clone(), &f.context, f.file.clone())
        .is_err());
    assert_eq!(replacement.snapshot().unwrap().revision, 1);
    // Fresh second task really dispatches with the same numeric generation/attempt.
    // No HTTP is needed: stale-owner rejection must precede receipt inspection.
    let mut second = f.task.clone();
    second.id = "second".into();
    let mut context = f.context.clone();
    context.binding.task_uuid = uuid::Uuid::new_v4().to_string();
    context.binding.publication_uuid = uuid::Uuid::new_v4().to_string();
    context.binding.metadata_digest = s::metadata_digest_v1(
        "second",
        &adapter::context(&context).unwrap(),
        &task_store::NetworkMode::Direct,
    )
    .unwrap();
    let second_ticket = replacement
        .dispatch_new(second, &context, f.file.clone())
        .unwrap();
    assert!(replacement.complete(&old, &r).await.is_err());
    assert!(replacement.control(&old, true).is_err());
    replacement.control(&second_ticket, false).unwrap();
    assert_eq!(replacement.tasks()[0].key.generation, 1);
    assert_eq!(
        replacement.snapshot().unwrap().publications[0].committed,
        None
    );
    assert_eq!(
        replacement.reconcile("task", 1, &f.context).await.unwrap(),
        tx::Reconciled::Committed(3)
    );
    assert!(replacement.complete(&old, &r).await.is_err());
}
#[tokio::test]
async fn t8_ack_foreign_tampered_and_committed_conflict() {
    let (mut f, mut p) = Fixture::new("t8", false).await;
    let mut o = tx::Coordinator::new(&mut p);
    let t = f.start(&mut o);
    let r = f.publish().await;
    assert!(o.ledger_ack("task", &f.context, 2).is_err());
    let mut fake = r.clone();
    fake.content_sha256 = "0".repeat(64);
    assert!(o.complete(&t, &fake).await.is_err());
    o.complete(&t, &r).await.unwrap();
    let before = o.snapshot().unwrap();
    let mut foreign = f.context.clone();
    foreign.binding.publication_uuid = uuid::Uuid::new_v4().to_string();
    assert!(o.ledger_ack("task", &foreign, 2).is_err());
    assert!(o.ledger_ack("task", &f.context, 3).is_err());
    let final_path = &f.context.destination;
    let retained = f.root.join("retained-original-final");
    assert!(final_path.starts_with(ROOT) && final_path.is_file() && !retained.exists());
    std::fs::rename(final_path, &retained).unwrap();
    std::fs::write(final_path, BODY).unwrap();
    assert!(o.cleanup("task", &f.context, 2).await.is_err());
    assert_eq!(o.snapshot().unwrap(), before);
    assert!(f.context.receipt_path().exists());
    assert_eq!(std::fs::read(final_path).unwrap(), BODY);
    assert!(o.reconcile("task", 1, &f.context).await.is_err());
    assert_eq!(o.snapshot().unwrap(), before);
}
#[tokio::test]
async fn t9_existing_nonempty_guards_byte_protected() {
    let (f, mut p) = Fixture::new("t9", false).await;
    {
        let mut o = tx::Coordinator::new(&mut p);
        f.start(&mut o);
    }
    let db = f.root.join("db/transfers-v2.sqlite3");
    let before = std::fs::read(&db).unwrap();
    drop(p);
    let mut p = f.reopen();
    let task = snapshot(&p).tasks[0].clone();
    assert!(p
        .commit(&[task])
        .unwrap_err()
        .contains("PublicationNotEnabled"));
    drop(p);
    let (mut reopened, startup) =
        Persistence::open_publication(&f.root.join("db"), &f.root.join("legacy")).unwrap();
    assert!(matches!(startup, StartupSnapshot::Publication(_)));
    let recovered = reopened.recover_publication_host().unwrap();
    assert_eq!(recovered[0].state, task_store::TaskState::Paused);
    assert!(snapshot(&reopened).publications[0].committed.is_none());
    drop(reopened);
    assert_eq!(std::fs::read(&db).unwrap(), before);
}
