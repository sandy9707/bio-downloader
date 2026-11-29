//! Private process-only fixtures. No production environment switches or cleanup.
use super::*;
use std::io::{BufRead, BufReader};
use std::os::unix::fs::MetadataExt;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const ENTRY: &str = "storage::compatibility_storage::adversarial_tests::child_entry";
const HISTORY: &[u8] = br#"{"version":2,"completed":[],"failed":[],"active":[],"extraction":[]}"#;
const TIMEOUT: Duration = Duration::from_secs(10);
const PREFIX: &str = "@@COMPAT_B_V1:";

fn synthetic_root() -> std::path::PathBuf {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let agents = manifest.ancestors().nth(4).unwrap();
    let expected = agents
        .join("pro-tauri-3.0.0-20261121/compatibility-commit-actor-guard-fix-evidence/synthetic");
    let supplied = std::path::PathBuf::from(
        std::env::var_os("COMPATIBILITY_ADVERSARIAL_ROOT").expect("explicit test root required"),
    );
    assert!(supplied.is_absolute());
    assert!(supplied == expected);
    assert!(safe_path(&supplied).unwrap() == expected);
    expected
}
fn options() -> CompatibilityCommitOptions {
    CompatibilityCommitOptions {
        limits: Limits::default(),
        display: DisplayPolicy::MinimalRedacted,
        compatibility: SettingsCompatibility::Strict,
    }
}
fn preview(root: &Path) -> CompatibilityPreview {
    let o = options();
    preview_compatibility_from_files(
        &ExplicitSource::new(root.join("source")),
        &DestinationRoot::new(root.join("destination")),
        o.limits,
        o.display,
        o.compatibility,
    )
    .unwrap()
}
fn confirmed(p: &CompatibilityPreview) -> ConfirmedCompatibilityPlan {
    confirm_compatibility_plan(
        p,
        CompatibilityAcknowledgements {
            plan_digest: p.plan_digest().into(),
            acknowledge_history_only: true,
            acknowledge_no_auto_resume: true,
            acknowledge_relogin: true,
            acknowledge_settings_display_only: true,
            source_application_stopped: true,
            acknowledge_engine_settings_not_migrated: true,
            ack_local_labels: false,
        },
    )
    .unwrap()
}
fn contents(path: &Path) -> std::collections::BTreeMap<String, Vec<u8>> {
    fs::read_dir(path)
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            assert!(entry.file_type().unwrap().is_file());
            (
                entry.file_name().into_string().unwrap(),
                fs::read(entry.path()).unwrap(),
            )
        })
        .collect()
}
struct Case {
    root: std::path::PathBuf,
    nonce: String,
    plan: CompatibilityPreview,
    protected: Vec<(std::path::PathBuf, Vec<u8>, u64)>,
}
impl Case {
    fn new() -> Self {
        let nonce = uuid::Uuid::new_v4().to_string();
        let root = synthetic_root().join(format!("case-{nonce}"));
        private_dir(&root).unwrap();
        private_dir(&root.join("source")).unwrap();
        private_dir(&root.join("destination")).unwrap();
        private_dir(&root.join("destination/legacy-imports")).unwrap();
        new_file(&root.join("authorization"), nonce.as_bytes()).unwrap();
        let mut protected = Vec::new();
        for (name, bytes) in [
            ("source/settings.json", b"{}".as_slice()),
            ("source/transfers.json", HISTORY),
            ("source/sidecar", b"KEEP-SOURCE"),
            ("destination/CURRENT", b"KEEP-CURRENT"),
            ("destination/legacy-imports/sentinel", b"KEEP-OLD"),
        ] {
            let path = root.join(name);
            new_file(&path, bytes).unwrap();
            protected.push((
                path.clone(),
                bytes.to_vec(),
                fs::metadata(path).unwrap().ino(),
            ));
        }
        let plan = preview(&root);
        Self {
            root,
            nonce,
            plan,
            protected,
        }
    }
    fn store(&self) -> std::path::PathBuf {
        self.root.join("destination").join(COMPAT_STORE)
    }
    fn target(&self) -> std::path::PathBuf {
        self.store().join(self.plan.plan_digest())
    }
    fn stages(&self) -> Vec<std::path::PathBuf> {
        let mut paths = fs::read_dir(self.store())
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| {
                p.file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with(".staging-")
            })
            .collect::<Vec<_>>();
        paths.sort();
        paths
    }
    fn read(&self) -> Result<Vec<CompatibilitySnapshot>, CompatibilityCommitError> {
        list_compatibility_imported_history(&DestinationRoot::new(self.root.join("destination")))
    }
    fn complete(&self) {
        let snapshots = self.read().unwrap();
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].import_id(), self.plan.plan_digest());
        assert_eq!(snapshots[0].projection(), self.plan.projection());
        assert_eq!(snapshots[0].warnings(), self.plan.warnings());
        assert_eq!(snapshots[0].source_stamps(), self.plan.source_stamps());
        assert_eq!(contents(&self.target()).len(), 3);
    }
    fn preserved(&self) {
        for (path, bytes, ino) in &self.protected {
            assert!(fs::read(path).unwrap() == *bytes);
            assert_eq!(fs::metadata(path).unwrap().ino(), *ino);
        }
        assert_eq!(fs::read_dir(self.root.join("source")).unwrap().count(), 3);
        assert_eq!(
            fs::read_dir(self.root.join("destination/legacy-imports"))
                .unwrap()
                .count(),
            1
        );
    }
}

// Child retains its owned stdin/stdout Options from the instant spawn returns.
// No grandchildren: kill/wait closes the sole stdout writer before reader join.
struct ChildGuard {
    child: Child,
    reader: Option<JoinHandle<()>>,
    reaped: bool,
    cleanup: Option<mpsc::Sender<Cleanup>>,
}
struct Cleanup {
    pid: u32,
    wait: std::io::Result<ExitStatus>,
    reader_present: bool,
    reader_joined: bool,
}
impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.child.stdin.take();
        if !self.reaped {
            let _ = self.child.kill();
            let wait = self.child.wait();
            self.reaped = wait.is_ok();
            // If construction failed before handing stdout to the reader, close it.
            self.child.stdout.take();
            let reader_present = self.reader.is_some();
            let reader_joined = self.reader.take().is_some_and(|r| r.join().is_ok());
            if let Some(observer) = self.cleanup.take() {
                let _ = observer.send(Cleanup {
                    pid: self.child.id(),
                    wait,
                    reader_present,
                    reader_joined,
                });
            }
        } else if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}
struct Actor {
    guard: ChildGuard,
    lines: Receiver<Option<String>>,
    nonce: String,
    id: String,
    log: File,
    started: Instant,
}
impl Actor {
    fn spawn(c: &Case, id: &str, mode: &str) -> Self {
        Self::try_spawn(c, id, mode, None).unwrap()
    }
    fn try_spawn(
        c: &Case,
        id: &str,
        mode: &str,
        fault: Option<mpsc::Sender<Cleanup>>,
    ) -> std::io::Result<Self> {
        let mut log = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(c.root.join(format!("actor-{id}.log")))?;
        let mut guard = ChildGuard {
            child: Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    ENTRY,
                    "--ignored",
                    "--nocapture",
                    "--test-threads=1",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()?,
            reader: None,
            reaped: false,
            cleanup: fault,
        };
        writeln!(log, "spawn pid={} actor={id}", guard.child.id())?;
        if guard.cleanup.is_some() {
            // Synchronous, borrowed stdout handshake: no reader thread exists yet.
            // Child emits BOOT_READY, then blocks reading our still-owned stdin.
            let mut output = BufReader::new(guard.child.stdout.as_mut().unwrap());
            let mut line = String::new();
            loop {
                line.clear();
                if output.read_line(&mut line)? == 0 {
                    return Err(std::io::Error::other("EOF before BOOT_READY"));
                }
                if line.trim_end() == "@@ACTOR_BOOT_READY" {
                    break;
                }
            }
            assert!(guard.child.stdin.is_some());
            assert!(guard.child.try_wait()?.is_none());
            writeln!(log, "BOOT_READY child-live stdin-owned reader-not-created")?;
            log.flush()?;
            return Err(std::io::Error::other(
                "injected post-spawn pre-reader failure",
            ));
        }
        let output = guard.child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        // Assignment has no intervening fallible work after successful spawn.
        guard.reader = Some(thread::Builder::new().spawn(move || {
            for line in BufReader::new(output).lines() {
                match line {
                    Ok(line) => {
                        if tx.send(Some(line)).is_err() {
                            return;
                        }
                    }
                    Err(_) => break,
                }
            }
            let _ = tx.send(None);
        })?);
        let mut actor = Self {
            guard,
            lines,
            nonce: c.nonce.clone(),
            id: id.into(),
            log,
            started: Instant::now(),
        };
        let bootstrap =
            serde_json::to_string(&(1_u8, &c.root, &c.nonce, id, mode, c.plan.plan_digest()))
                .unwrap();
        writeln!(actor.guard.child.stdin.as_mut().unwrap(), "{bootstrap}")?;
        actor.guard.child.stdin.as_mut().unwrap().flush()?;
        Ok(actor)
    }
    fn marker(&mut self, phase: &str) -> String {
        let deadline = Instant::now() + TIMEOUT;
        loop {
            assert!(
                self.started.elapsed() < Duration::from_secs(30),
                "actor deadline"
            );
            let left = deadline
                .checked_duration_since(Instant::now())
                .expect("marker deadline");
            let line = self
                .lines
                .recv_timeout(left)
                .expect("marker timeout")
                .expect("child EOF before marker");
            writeln!(self.log, "{line}").unwrap();
            self.log.flush().unwrap();
            if let Some((_, payload)) = line.split_once(PREFIX) {
                let fields = payload.split('|').collect::<Vec<_>>();
                assert_eq!(fields.len(), 4);
                assert_eq!(fields[0], self.nonce);
                assert_eq!(fields[1], self.id);
                assert_eq!(fields[2], phase);
                return fields[3].into();
            }
        }
    }
    fn go(&mut self) {
        writeln!(
            self.guard.child.stdin.as_mut().unwrap(),
            "{}|{}|GO",
            self.nonce,
            self.id
        )
        .unwrap();
        self.guard.child.stdin.as_mut().unwrap().flush().unwrap();
    }
    fn exit(&mut self, kill: bool) -> ExitStatus {
        if kill {
            self.guard.child.kill().unwrap();
        }
        self.guard.child.stdin.take();
        let deadline = Instant::now() + TIMEOUT;
        let status = loop {
            if let Some(status) = self.guard.child.try_wait().unwrap() {
                break status;
            }
            assert!(Instant::now() < deadline, "exit deadline");
            // This wait drains owned IPC; it is not a race ordering mechanism.
            if let Ok(Some(line)) = self.lines.recv_timeout(Duration::from_millis(10)) {
                writeln!(self.log, "{line}").unwrap();
            }
        };
        self.guard.reaped = true;
        self.guard.reader.take().unwrap().join().unwrap();
        writeln!(self.log, "exit={status} killed={kill}").unwrap();
        self.log.flush().unwrap();
        status
    }
}
fn emit(nonce: &str, id: &str, phase: &str, value: &str) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "\n{PREFIX}{nonce}|{id}|{phase}|{value}").unwrap();
    out.flush().unwrap();
}
fn gate(nonce: &str, id: &str) {
    let mut command = String::new();
    assert!(std::io::stdin().read_line(&mut command).unwrap() > 0);
    assert_eq!(command.trim_end(), format!("{nonce}|{id}|GO"));
}

#[test]
#[ignore = "private exact-filter subprocess entry; bootstrap authorization required"]
fn child_entry() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    assert_eq!(
        args,
        [
            "--exact",
            ENTRY,
            "--ignored",
            "--nocapture",
            "--test-threads=1"
        ]
    );
    println!("\n@@ACTOR_BOOT_READY");
    std::io::stdout().flush().unwrap();
    let mut line = String::new();
    assert!(std::io::stdin().read_line(&mut line).unwrap() > 0);
    assert!(line.len() < 8192);
    let (version, root, nonce, id, mode, digest): (
        u8,
        std::path::PathBuf,
        String,
        String,
        String,
        String,
    ) = serde_json::from_str(&line).unwrap();
    assert_eq!(version, 1);
    assert_eq!(uuid::Uuid::parse_str(&nonce).unwrap().to_string(), nonce);
    assert!(matches!(id.as_str(), "a" | "b"));
    assert!(matches!(
        mode.as_str(),
        "race" | "conflict" | "staged" | "published"
    ));
    assert!(root == synthetic_root().join(format!("case-{nonce}")));
    assert!(safe_path(&root).unwrap() == root);
    assert!(fs::read(root.join("authorization")).unwrap() == nonce.as_bytes());
    for name in ["source", "destination"] {
        let path = root.join(name);
        assert!(safe_path(&path).unwrap() == path && path.is_dir());
    }
    let p = preview(&root);
    assert_eq!(p.plan_digest(), digest);
    let c = confirmed(&p);
    emit(&nonce, &id, "READY", p.plan_digest());
    let hook_nonce = nonce.clone();
    let hook_id = id.clone();
    HOOK.with(|h| {
        *h.borrow_mut() = Some(Box::new(move |at| {
            let phase = match at {
                Checkpoint::Staged if mode == "staged" => Some("STAGED"),
                Checkpoint::BeforePublish if mode == "race" || mode == "conflict" => Some("BEFORE"),
                Checkpoint::Published => Some("PUBLISHED"),
                _ => None,
            };
            if let Some(phase) = phase {
                emit(&hook_nonce, &hook_id, phase, "gate");
                gate(&hook_nonce, &hook_id);
            }
            Ok(())
        }))
    });
    let result = commit_compatibility_copy_only(
        &c,
        &ExplicitSource::new(root.join("source")),
        &DestinationRoot::new(root.join("destination")),
        options(),
    );
    HOOK.with(|h| *h.borrow_mut() = None);
    let outcome = match result {
        Ok(r) => {
            assert_eq!(r.import_id, digest);
            assert_eq!(
                r.publication_outcome,
                CompatibilityPublicationOutcome::DirectorySyncCompleted
            );
            if r.already_imported {
                "validated-existing"
            } else {
                "exclusive-winner"
            }
            .to_string()
        }
        Err(e) => format!("{e:?}"),
    };
    emit(&nonce, &id, "RESULT", &outcome);
}

#[test]
fn actor_guard_reaps_after_spawn_before_reader_error() {
    let c = Case::new();
    let (tx, rx) = mpsc::channel();
    let error = match Actor::try_spawn(&c, "a", "race", Some(tx)) {
        Err(error) => error,
        Ok(_) => panic!("fault was not injected"),
    };
    assert_eq!(error.to_string(), "injected post-spawn pre-reader failure");
    // This observation is emitted only after Child::wait returns in guard Drop.
    // There is no external rescue guard and no PID-based liveness oracle.
    let cleanup = rx.recv_timeout(TIMEOUT).unwrap();
    let status = cleanup
        .wait
        .expect("constructor guard must reap real child");
    assert!(!cleanup.reader_present);
    assert!(!cleanup.reader_joined);
    assert!(matches!(
        rx.try_recv(),
        Err(mpsc::TryRecvError::Disconnected)
    ));
    let evidence = format!(
        "injected_error={error}\npid={}\nwait={status:?}\nreaped=true\nreader_present={}\nreader_joined={}\nno_escaped_reader=true (construction never reached)\nexternal_rescue=false\n",
        cleanup.pid, cleanup.reader_present, cleanup.reader_joined
    );
    new_file(&c.root.join("constructor-cleanup.log"), evidence.as_bytes()).unwrap();
    println!("{evidence}");
    assert!(!c.target().exists());
    c.preserved();
}

#[test]
fn b01_same_digest_two_processes_exclusive() {
    let c = Case::new();
    let mut a = Actor::spawn(&c, "a", "race");
    let mut b = Actor::spawn(&c, "b", "race");
    assert_eq!(a.marker("READY"), c.plan.plan_digest());
    assert_eq!(b.marker("READY"), c.plan.plan_digest());
    assert_eq!(a.marker("BEFORE"), "gate");
    assert_eq!(b.marker("BEFORE"), "gate");
    assert!(!c.target().exists());
    assert!(c.read().unwrap().is_empty());
    let stages = c.stages();
    assert_eq!(stages.len(), 2);
    let bytes = contents(&stages[0]);
    assert_eq!(bytes.len(), 3);
    assert_eq!(contents(&stages[1]), bytes);
    a.go();
    b.go();
    assert_eq!(a.marker("PUBLISHED"), "gate");
    assert_eq!(b.marker("PUBLISHED"), "gate");
    c.complete();
    a.go();
    b.go();
    let outcomes = [a.marker("RESULT"), b.marker("RESULT")];
    assert_eq!(
        outcomes
            .iter()
            .filter(|s| s.as_str() == "exclusive-winner")
            .count(),
        1
    );
    assert_eq!(
        outcomes
            .iter()
            .filter(|s| s.as_str() == "validated-existing")
            .count(),
        1
    );
    assert!(a.exit(false).success());
    assert!(b.exit(false).success());
    assert_eq!(c.stages().len(), 1);
    assert_eq!(contents(&c.stages()[0]), bytes);
    assert_eq!(contents(&c.target()), bytes);
    assert_eq!(fs::read_dir(c.store()).unwrap().count(), 2);
    c.complete();
    c.preserved();
}

#[test]
fn b02_target_appears_at_publish_never_replaced() {
    for nonempty in [false, true] {
        let c = Case::new();
        let mut a = Actor::spawn(&c, "a", "conflict");
        assert_eq!(a.marker("READY"), c.plan.plan_digest());
        assert_eq!(a.marker("BEFORE"), "gate");
        let stages = c.stages();
        assert_eq!(stages.len(), 1);
        let staged = contents(&stages[0]);
        assert_eq!(staged.len(), 3);
        private_dir(&c.target()).unwrap();
        if nonempty {
            new_file(&c.target().join("sentinel"), b"KEEP-CONFLICT").unwrap();
        }
        let before = contents(&c.target());
        let metadata = fs::metadata(c.target()).unwrap();
        a.go();
        assert_eq!(a.marker("RESULT"), "NotPublished(BundleConflict)");
        assert!(a.exit(false).success());
        let after = fs::metadata(c.target()).unwrap();
        assert_eq!((after.dev(), after.ino()), (metadata.dev(), metadata.ino()));
        assert_eq!(contents(&c.target()), before);
        assert_eq!(contents(&stages[0]), staged);
        assert_eq!(c.stages(), stages);
        assert!(matches!(
            c.read(),
            Err(CompatibilityCommitError::NotPublished(
                ImportError::BundleConflict
            ))
        ));
        c.preserved();
    }
}

#[test]
fn b03_process_exit_after_staging_sync_before_publish() {
    let c = Case::new();
    let mut a = Actor::spawn(&c, "a", "staged");
    assert_eq!(a.marker("READY"), c.plan.plan_digest());
    assert_eq!(a.marker("STAGED"), "gate");
    let stages = c.stages();
    assert_eq!(stages.len(), 1);
    let bytes = contents(&stages[0]);
    assert_eq!(bytes.len(), 3);
    assert!(!c.target().exists());
    assert!(c.read().unwrap().is_empty());
    use std::os::unix::process::ExitStatusExt;
    assert_eq!(a.exit(true).signal(), Some(libc::SIGKILL));
    assert!(!c.target().exists());
    assert!(c.read().unwrap().is_empty());
    assert_eq!(c.stages(), stages);
    assert_eq!(contents(&stages[0]), bytes);
    c.preserved();
}

#[test]
fn b04_process_exit_after_publish_before_ack() {
    let c = Case::new();
    let mut a = Actor::spawn(&c, "a", "published");
    assert_eq!(a.marker("READY"), c.plan.plan_digest());
    assert_eq!(a.marker("PUBLISHED"), "gate");
    c.complete();
    let bytes = contents(&c.target());
    use std::os::unix::process::ExitStatusExt;
    assert_eq!(a.exit(true).signal(), Some(libc::SIGKILL));
    c.complete();
    assert_eq!(contents(&c.target()), bytes);
    assert!(c.stages().is_empty());
    c.preserved();
    // Visibility after SIGKILL is not a directory-sync ACK or power-loss proof.
}
