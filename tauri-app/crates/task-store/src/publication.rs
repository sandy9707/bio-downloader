//! Explicit Unix publication ledger. No filesystem publication or network operations.
//! Migration callers must quiesce old services and hold their external owner lock.
//! Triggers additionally reject pre-opened legacy writers; they are not an SQL adversary boundary.
use crate::*;
use rusqlite::{params, Connection, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

#[derive(Clone, Debug)]
pub enum PublicationOpenPolicy {
    CreateOrOpenV4,
    MigrateWithBackup { backup_path: PathBuf },
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicationSnapshot {
    pub store_uuid: String,
    pub revision: u64,
    pub tasks: Vec<StoredTask>,
    pub publications: Vec<StoredPublication>,
}
#[derive(Clone, Debug)]
pub struct PublicationCandidate {
    pub tasks: Vec<StoredTask>,
    pub publications: Vec<PublicationCandidateRow>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublicationCommit {
    pub revision: u64,
    pub publications: Vec<StoredPublication>,
}
#[derive(Clone, Debug)]
pub struct PublicationCandidateRow {
    pub task_id: String,
    pub context: StoredPublicationContext,
    pub transition: PublicationTransition,
}
// Keep the approved by-value candidate API; candidates already own their complete receipts.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug)]
pub enum PublicationTransition {
    Keep,
    Bind,
    BindSegmentedTwo,
    Commit { receipt: StoredStreamReceipt },
    CleanupDone,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum PublicationEngine {
    #[default]
    SingleStream,
    SegmentedTwo,
}
impl PublicationEngine {
    fn is_single(&self) -> bool {
        *self == Self::SingleStream
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredPublication {
    pub ledger_version: u32,
    #[serde(default, skip_serializing_if = "PublicationEngine::is_single")]
    pub engine: PublicationEngine,
    pub task_id: String,
    pub context: StoredPublicationContext,
    pub committed: Option<StoredPublicationCommit>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredPublicationContext {
    pub binding: StoredPublicationBinding,
    pub destination: PathBuf,
    pub source_identity: String,
    pub expected_size: Option<u64>,
    pub expected_md5: Option<String>,
    pub parent_identity: StoredFileIdentity,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredPublicationBinding {
    pub store_uuid: String,
    pub task_uuid: String,
    pub publication_uuid: String,
    pub origin_generation: u64,
    pub metadata_digest: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum StoredFileIdentity {
    UnixV1 {
        device: u64,
        inode: u64,
    },
    WindowsV1 {
        volume_serial: u64,
        file_id: [u8; 16],
    },
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredStreamReceipt {
    pub schema: u32,
    pub context: StoredPublicationContext,
    pub bytes: u64,
    pub observed_total: Option<u64>,
    pub md5_verified: bool,
    pub content_sha256: String,
    pub anchor_identity: StoredFileIdentity,
    pub stream_cleanup: StoredStreamCleanupProof,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredStreamCleanupProof {
    pub version: u32,
    pub part_identity: StoredFileIdentity,
    pub journal_identity: StoredFileIdentity,
    pub journal_len: u64,
    pub journal_sha256: String,
    pub receipt_identity: StoredFileIdentity,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredPublicationCommit {
    pub receipt: StoredStreamReceipt,
    pub committed_revision: u64,
    pub cleanup_pending: bool,
}
fn invalid(field: &'static str) -> StoreError {
    StoreError::InvalidPublication(field)
}
fn require(ok: bool, field: &'static str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(invalid(field))
    }
}
fn hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok_and(|u| {
        u.get_version_num() == 4
            && u.get_variant() == uuid::Variant::RFC4122
            && u.hyphenated().to_string() == s
    })
}
fn bounded<T: Serialize>(v: &T, max: usize, field: &'static str) -> Result<String> {
    let s = serde_json::to_string(v)?;
    require(s.len() <= max, field)?;
    Ok(s)
}
fn device(i: &StoredFileIdentity) -> Result<u64> {
    match i {
        StoredFileIdentity::UnixV1 { device, .. } => Ok(*device),
        _ => Err(invalid("identity.platform")),
    }
}
/// Canonical tuple bytes, excluding the digest itself and publication UUID (v1 contract).
pub fn metadata_bytes_v1(
    task_id: &str,
    c: &StoredPublicationContext,
    mode: &NetworkMode,
) -> Result<Vec<u8>> {
    require(*mode == NetworkMode::Direct, "network_mode")?;
    let StoredFileIdentity::UnixV1 { device, inode } = c.parent_identity else {
        return Err(invalid("identity.platform"));
    };
    let mut bytes = b"pro3-publication-metadata-v1\0".to_vec();
    bytes.extend(serde_json::to_vec(&(
        &c.binding.store_uuid,
        &c.binding.task_uuid,
        task_id,
        c.binding.origin_generation,
        &c.source_identity,
        &c.destination,
        ("UnixV1", device, inode),
        c.expected_size,
        &c.expected_md5,
        "direct",
    ))?);
    Ok(bytes)
}
pub fn metadata_digest_v1(
    task_id: &str,
    c: &StoredPublicationContext,
    mode: &NetworkMode,
) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(metadata_bytes_v1(task_id, c, mode)?)
    ))
}
fn validate_context(
    id: &str,
    c: &StoredPublicationContext,
    task: &StoredTask,
    store_uuid: &str,
) -> Result<()> {
    require(!id.is_empty() && id.len() <= 4096, "task_id")?;
    let b = &c.binding;
    require(
        uuid(&b.store_uuid)
            && uuid(&b.task_uuid)
            && uuid(&b.publication_uuid)
            && b.store_uuid == store_uuid,
        "binding.uuid",
    )?;
    require(
        b.store_uuid != b.task_uuid
            && b.store_uuid != b.publication_uuid
            && b.task_uuid != b.publication_uuid,
        "binding.uuid_distinct",
    )?;
    checked(b.origin_generation, "origin_generation")?;
    require(b.origin_generation <= task.generation, "origin_generation")?;
    require(
        hex(&c.source_identity, 64)
            && hex(&b.metadata_digest, 64)
            && c.expected_md5.as_ref().is_none_or(|m| hex(m, 32)),
        "context.hash",
    )?;
    let path = c.destination.to_str().ok_or(invalid("destination"))?;
    require(
        path.starts_with('/')
            && path.len() <= 16384
            && !path.chars().any(char::is_control)
            && !path.split('/').any(|x| x == "." || x == ".."),
        "destination",
    )?;
    let name = c
        .destination
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(invalid("destination"))?;
    require(
        !name.starts_with(".http-publication-")
            && name != ".http-publication.lock"
            && ![
                ".http-transfer.lock",
                ".http-transfer.part",
                ".http-transfer.json",
            ]
            .iter()
            .any(|s| name.ends_with(s)),
        "destination.reserved",
    )?;
    device(&c.parent_identity)?;
    require(
        task.destination == c.destination
            && task.expected_size == c.expected_size
            && task.expected_md5 == c.expected_md5,
        "context.task",
    )?;
    let source = match &task.source {
        StoredSource::PublicUrl(s) => format!("{:x}", Sha256::digest(s.as_bytes())),
        StoredSource::NeedsAuthorization {
            source_identity, ..
        } => source_identity.clone(),
    };
    require(source == c.source_identity, "source_identity")?;
    require(
        metadata_digest_v1(id, c, &task.network_mode)? == b.metadata_digest,
        "metadata_digest",
    )?;
    bounded(c, 32768, "context.length")?;
    Ok(())
}
fn validate_row(
    p: &StoredPublication,
    task: &StoredTask,
    store_uuid: &str,
    revision: u64,
) -> Result<()> {
    require(
        matches!(
            (p.ledger_version, p.engine),
            (1, PublicationEngine::SingleStream) | (2, PublicationEngine::SegmentedTwo)
        ) && p.task_id == task.id,
        "ledger.version_or_id",
    )?;
    validate_context(&p.task_id, &p.context, task, store_uuid)?;
    if let Some(commit) = &p.committed {
        let r = &commit.receipt;
        let proof = &r.stream_cleanup;
        require(
            commit.committed_revision > 0 && commit.committed_revision <= revision,
            "committed_revision",
        )?;
        checked(r.bytes, "receipt.bytes")?;
        if let Some(total) = r.observed_total {
            checked(total, "receipt.observed_total")?;
            require(total == r.bytes, "receipt.observed_total")?;
        }
        require(
            r.schema == 2 && proof.version == 1 && r.context == p.context,
            "receipt.context_or_schema",
        )?;
        require(
            hex(&r.content_sha256, 64)
                && hex(&proof.journal_sha256, 64)
                && (1..=65536).contains(&proof.journal_len),
            "receipt.proof",
        )?;
        require(
            proof.part_identity == r.anchor_identity,
            "receipt.part_identity",
        )?;
        let parent = &p.context.parent_identity;
        let d = device(parent)?;
        for identity in [
            &r.anchor_identity,
            &proof.part_identity,
            &proof.journal_identity,
            &proof.receipt_identity,
        ] {
            require(
                device(identity)? == d && identity != parent,
                "receipt.identity",
            )?;
        }
        require(
            proof.journal_identity != proof.part_identity
                && proof.receipt_identity != proof.part_identity
                && proof.receipt_identity != proof.journal_identity,
            "receipt.identity_distinct",
        )?;
        require(
            r.context.expected_size.is_none_or(|n| n == r.bytes)
                && r.md5_verified == r.context.expected_md5.is_some(),
            "receipt.size_or_md5",
        )?;
        require(
            task.state == TaskState::Completed
                && task.desired_control == DesiredControl::Continue
                && task.retry.as_ref().is_none_or(|r| r.reservation.is_none()),
            "committed.task_state",
        )?;
        require(
            task.coverage_bytes == r.bytes && task.observed_total == r.observed_total,
            "committed.coverage",
        )?;
        let verification = match &p.context.expected_md5 {
            Some(d) => Verification::Md5Verified { digest: d.clone() },
            None => Verification::Unchecked,
        };
        require(task.verification == verification, "committed.verification")?;
        bounded(r, 65536, "receipt.length")?;
    } else {
        require(task.state != TaskState::Completed, "bound.completed")?;
    }
    bounded(p, 131072, "ledger.length")?;
    Ok(())
}
pub(crate) fn check_schema(c: &Connection, expected: i64) -> Result<()> {
    let v: i64 = c.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if v != expected {
        return Err(StoreError::UnsupportedSchema(v));
    }
    let app: i64 = c.pragma_query_value(None, "application_id", |r| r.get(0))?;
    if app != APPLICATION_ID {
        return Err(StoreError::ForeignDatabase);
    }
    Ok(())
}
struct WritePermit(Arc<AtomicBool>);
impl WritePermit {
    fn acquire(flag: &Arc<AtomicBool>) -> Self {
        assert!(!flag.swap(true, Ordering::SeqCst));
        Self(flag.clone())
    }
}
impl Drop for WritePermit {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}
pub struct PublicationStore {
    connection: Connection,
    write_allowed: Arc<AtomicBool>,
}
fn trigger_sql(table: &str, action: &str) -> String {
    format!("CREATE TRIGGER publication_guard_{table}_{action} BEFORE {action} ON {table} BEGIN SELECT CASE WHEN publication_write_guard_v1() != 1 THEN RAISE(ABORT, 'publication write guard required') END; END")
}
fn install_triggers(c: &Connection) -> Result<()> {
    for table in ["tasks", "publication_ledger", "store_meta"] {
        for action in ["INSERT", "UPDATE", "DELETE"] {
            c.execute_batch(&trigger_sql(table, action))?;
        }
    }
    Ok(())
}
fn validate_triggers(c: &Connection) -> Result<()> {
    for table in ["tasks", "publication_ledger", "store_meta"] {
        for action in ["INSERT", "UPDATE", "DELETE"] {
            let sql: String = c.query_row(
                "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?1",
                [format!("publication_guard_{table}_{action}")],
                |r| r.get(0),
            )?;
            require(sql == trigger_sql(table, action), "guard.trigger")?;
        }
    }
    Ok(())
}
fn create_ledger(c: &Connection) -> Result<()> {
    c.execute_batch("CREATE TABLE publication_ledger (task_id TEXT PRIMARY KEY NOT NULL, task_uuid TEXT NOT NULL UNIQUE, publication_uuid TEXT NOT NULL UNIQUE, payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) <= 131072));")?;
    Ok(())
}
fn raw_tasks(c: &Connection) -> Result<Vec<(String, i64, String)>> {
    let mut s = c.prepare("SELECT id,position,payload FROM tasks ORDER BY position")?;
    let rows = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    Ok(rows.collect::<std::result::Result<_, _>>()?)
}
impl PublicationStore {
    pub fn open(path: impl AsRef<Path>, policy: PublicationOpenPolicy) -> Result<Self> {
        let path = path.as_ref();
        if path.as_os_str().is_empty() || path == Path::new(":memory:") {
            return Err(StoreError::InvalidPath);
        }
        let mut c = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        c.busy_timeout(std::time::Duration::from_secs(5))?;
        c.pragma_update(None, "synchronous", "FULL")?;
        let flag = Arc::new(AtomicBool::new(false));
        let f = flag.clone();
        c.create_scalar_function(
            "publication_write_guard_v1",
            0,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8,
            move |_| Ok(i32::from(f.load(Ordering::SeqCst))),
        )?;
        let v: i64 = c.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if ![0, 2, 3, 4].contains(&v) {
            return Err(StoreError::UnsupportedSchema(v));
        }
        let mut backup = None;
        if v == 2 || v == 3 {
            check_schema(&c, v)?;
            let PublicationOpenPolicy::MigrateWithBackup { backup_path } = policy else {
                return Err(StoreError::MigrationRequired);
            };
            // create_new rejects existing files and symlinks, including source aliases.
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&backup_path)?;
            drop(file);
            let mut target = Connection::open_with_flags(
                &backup_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                    | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            target.pragma_update(None, "synchronous", "FULL")?;
            {
                let b = rusqlite::backup::Backup::new(&c, &mut target)?;
                b.run_to_completion(128, std::time::Duration::from_millis(1), None)?;
            }
            check_schema(&target, v)?;
            let snap = read_snapshot(&target)?;
            let raw = raw_tasks(&target)?;
            backup = Some((snap, raw));
        }
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        require(current == v, "migration.schema_changed")?;
        if v == 0 {
            let app: i64 = tx.pragma_query_value(None, "application_id", |r| r.get(0))?;
            let count: i64 =
                tx.query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get(0))?;
            if app != 0 || count != 0 {
                return Err(StoreError::ForeignDatabase);
            }
            tx.execute_batch("CREATE TABLE store_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=0),store_uuid TEXT NOT NULL); CREATE TABLE tasks(id TEXT PRIMARY KEY NOT NULL,position INTEGER NOT NULL UNIQUE CHECK(position>=0),payload TEXT NOT NULL);")?;
            tx.execute(
                "INSERT INTO store_meta VALUES(1,0,?1)",
                [uuid::Uuid::new_v4().to_string()],
            )?;
            create_ledger(&tx)?;
            install_triggers(&tx)?;
            tx.pragma_update(None, "application_id", APPLICATION_ID)?;
            tx.pragma_update(None, "user_version", 4)?;
        } else if v == 2 || v == 3 {
            check_schema(&tx, v)?;
            let original = read_snapshot(&tx)?;
            let (saved, raw) = backup.as_ref().ok_or(invalid("migration.backup"))?;
            require(
                &original == saved && raw_tasks(&tx)? == *raw,
                "migration.backup_changed",
            )?;
            tx.execute_batch("CREATE TABLE publication_meta_new(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>=0),store_uuid TEXT NOT NULL);")?;
            tx.execute(
                "INSERT INTO publication_meta_new VALUES(1,?1,?2)",
                params![original.revision as i64, uuid::Uuid::new_v4().to_string()],
            )?;
            tx.execute_batch(
                "DROP TABLE store_meta; ALTER TABLE publication_meta_new RENAME TO store_meta;",
            )?;
            create_ledger(&tx)?;
            install_triggers(&tx)?;
            tx.pragma_update(None, "user_version", 4)?;
        }
        let integrity: String = tx.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        require(integrity == "ok", "quick_check")?;
        read_publication_snapshot(&tx)?;
        tx.commit()?;
        Ok(Self {
            connection: c,
            write_allowed: flag,
        })
    }
    pub fn snapshot(&self) -> Result<PublicationSnapshot> {
        let tx = self.connection.unchecked_transaction()?;
        let s = read_publication_snapshot(&tx)?;
        tx.commit()?;
        Ok(s)
    }
    pub fn commit(
        &mut self,
        expected_revision: u64,
        candidate: &PublicationCandidate,
    ) -> Result<PublicationCommit> {
        checked(expected_revision, "expected_revision")?;
        validate_tasks(&candidate.tasks)?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_publication_snapshot(&tx)?;
        compare_revision(expected_revision, current.revision)?;
        let revision = next_revision(current.revision)?;
        let old: HashMap<_, _> = current
            .publications
            .iter()
            .map(|p| (&p.task_id, p))
            .collect();
        let old_tasks: HashMap<_, _> = current.tasks.iter().map(|t| (&t.id, t)).collect();
        let tasks: HashMap<_, _> = candidate.tasks.iter().map(|t| (&t.id, t)).collect();
        let mut rows = Vec::new();
        let mut seen = HashSet::new();
        for row in &candidate.publications {
            require(seen.insert(&row.task_id), "candidate.duplicate")?;
            let task = tasks.get(&row.task_id).ok_or(invalid("candidate.orphan"))?;
            let p = if let Some(previous) = old.get(&row.task_id) {
                require(previous.context == row.context, "candidate.context_changed")?;
                require(
                    task.generation >= old_tasks[&row.task_id].generation,
                    "generation.regression",
                )?;
                let mut p = (*previous).clone();
                match &row.transition {
                    PublicationTransition::Keep => {}
                    PublicationTransition::Commit { receipt } => {
                        require(p.committed.is_none(), "transition.commit")?;
                        p.committed = Some(StoredPublicationCommit {
                            receipt: receipt.clone(),
                            committed_revision: revision,
                            cleanup_pending: true,
                        });
                    }
                    PublicationTransition::CleanupDone => {
                        let c = p.committed.as_mut().ok_or(invalid("transition.cleanup"))?;
                        require(c.cleanup_pending, "transition.cleanup")?;
                        c.cleanup_pending = false;
                    }
                    PublicationTransition::Bind | PublicationTransition::BindSegmentedTwo => {
                        return Err(invalid("transition.bind"))
                    }
                }
                p
            } else {
                require(
                    matches!(
                        row.transition,
                        PublicationTransition::Bind | PublicationTransition::BindSegmentedTwo
                    ) && !old_tasks.contains_key(&row.task_id),
                    "transition.new_bind",
                )?;
                require(
                    row.context.binding.origin_generation == task.generation,
                    "origin_generation",
                )?;
                StoredPublication {
                    ledger_version: if matches!(
                        row.transition,
                        PublicationTransition::BindSegmentedTwo
                    ) {
                        2
                    } else {
                        1
                    },
                    engine: if matches!(row.transition, PublicationTransition::BindSegmentedTwo) {
                        PublicationEngine::SegmentedTwo
                    } else {
                        PublicationEngine::SingleStream
                    },
                    task_id: row.task_id.clone(),
                    context: row.context.clone(),
                    committed: None,
                }
            };
            validate_row(&p, task, &current.store_uuid, revision)?;
            rows.push(p);
        }
        require(
            old.keys().all(|id| seen.contains(id)),
            "candidate.missing_ledger",
        )?;
        rows.sort_by(|a, b| a.task_id.cmp(&b.task_id));
        let mut task_uuids = HashSet::new();
        let mut pub_uuids = HashSet::new();
        for p in &rows {
            require(
                task_uuids.insert(&p.context.binding.task_uuid)
                    && pub_uuids.insert(&p.context.binding.publication_uuid),
                "candidate.duplicate_uuid",
            )?;
        }
        let payloads = candidate
            .tasks
            .iter()
            .map(serde_json::to_string)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let ledger = rows
            .iter()
            .map(|p| bounded(p, 131072, "ledger.length"))
            .collect::<Result<Vec<_>>>()?;
        // Enabled only after current revision, complete transitions and all payloads validate.
        let permit = WritePermit::acquire(&self.write_allowed);
        tx.execute("DELETE FROM tasks", [])?;
        for (position, (task, payload)) in candidate.tasks.iter().zip(payloads).enumerate() {
            tx.execute(
                "INSERT INTO tasks VALUES(?1,?2,?3)",
                params![task.id, position as i64, payload],
            )?;
        }
        tx.execute("DELETE FROM publication_ledger", [])?;
        for (p, payload) in rows.iter().zip(ledger) {
            tx.execute(
                "INSERT INTO publication_ledger VALUES(?1,?2,?3,?4)",
                params![
                    p.task_id,
                    p.context.binding.task_uuid,
                    p.context.binding.publication_uuid,
                    payload
                ],
            )?;
        }
        tx.execute(
            "UPDATE store_meta SET revision=?1 WHERE singleton=1",
            [revision as i64],
        )?;
        tx.commit()?;
        drop(permit);
        debug_assert!(!self.write_allowed.load(Ordering::SeqCst));
        Ok(PublicationCommit {
            revision,
            publications: rows,
        })
    }
}
fn read_publication_snapshot(c: &Connection) -> Result<PublicationSnapshot> {
    check_schema(c, 4)?;
    validate_triggers(c)?;
    let base = read_snapshot(c)?;
    let store_uuid: String = c.query_row(
        "SELECT store_uuid FROM store_meta WHERE singleton=1",
        [],
        |r| r.get(0),
    )?;
    require(uuid(&store_uuid), "store_uuid")?;
    let mut stmt=c.prepare("SELECT task_id,task_uuid,publication_uuid,payload FROM publication_ledger ORDER BY task_id")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    let mut publications = Vec::new();
    let mut tu = HashSet::new();
    let mut pu = HashSet::new();
    for row in rows {
        let (id, task_uuid, publication_uuid, payload) = row?;
        require(payload.len() <= 131072, "ledger.length")?;
        let p: StoredPublication =
            serde_json::from_str(&payload).map_err(|_| invalid("ledger.json"))?;
        require(
            p.task_id == id
                && p.context.binding.task_uuid == task_uuid
                && p.context.binding.publication_uuid == publication_uuid
                && tu.insert(task_uuid)
                && pu.insert(publication_uuid),
            "ledger.columns",
        )?;
        let task = base
            .tasks
            .iter()
            .find(|t| t.id == id)
            .ok_or(invalid("ledger.orphan"))?;
        validate_row(&p, task, &store_uuid, base.revision)?;
        publications.push(p);
    }
    Ok(PublicationSnapshot {
        store_uuid,
        revision: base.revision,
        tasks: base.tasks,
        publications,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guard_false_error_and_unwind_rollback() {
        let d = tempfile::tempdir().unwrap();
        let mut s =
            PublicationStore::open(d.path().join("db"), PublicationOpenPolicy::CreateOrOpenV4)
                .unwrap();
        assert!(s
            .connection
            .execute("UPDATE store_meta SET revision=9", [])
            .is_err());
        let before = s.snapshot().unwrap();
        let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let tx = s
                .connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            let _permit = WritePermit::acquire(&s.write_allowed);
            tx.execute("UPDATE store_meta SET revision=7", []).unwrap();
            panic!("test rollback");
        }));
        assert!(panic.is_err());
        assert!(!s.write_allowed.load(Ordering::SeqCst));
        assert_eq!(s.snapshot().unwrap(), before);
        assert!(s
            .connection
            .execute("UPDATE store_meta SET revision=9", [])
            .is_err());
        {
            let statement = "CREATE TEMP TRIGGER injected BEFORE UPDATE ON store_meta BEGIN SELECT RAISE(ABORT,'injected'); END;";
            s.connection.execute_batch(statement).unwrap();
            assert!(s
                .commit(
                    0,
                    &PublicationCandidate {
                        tasks: vec![],
                        publications: vec![]
                    }
                )
                .is_err());
            assert!(!s.write_allowed.load(Ordering::SeqCst));
            assert_eq!(s.snapshot().unwrap(), before);
            s.connection
                .execute_batch("DROP TRIGGER temp.injected")
                .unwrap();
        }
        s.commit(
            0,
            &PublicationCandidate {
                tasks: vec![],
                publications: vec![],
            },
        )
        .unwrap();
        assert!(!s.write_allowed.load(Ordering::SeqCst));
    }
    #[test]
    fn tampered_payload_and_schema_are_rejected() {
        let d = tempfile::tempdir().unwrap();
        let s = PublicationStore::open(d.path().join("db"), PublicationOpenPolicy::CreateOrOpenV4)
            .unwrap();
        {
            let _permit = WritePermit::acquire(&s.write_allowed);
            s.connection
                .execute(
                    "INSERT INTO publication_ledger VALUES('x','y','z','{}')",
                    [],
                )
                .unwrap();
        }
        assert!(s.snapshot().is_err());
        s.connection.pragma_update(None, "user_version", 5).unwrap();
        assert!(matches!(
            s.snapshot(),
            Err(StoreError::UnsupportedSchema(5))
        ));
    }
}

#[cfg(test)]
mod commit_failure_tests {
    use super::*;
    #[test]
    fn commit_failure_resets_guard_and_preserves_revision() {
        let d = tempfile::tempdir().unwrap();
        let mut s =
            PublicationStore::open(d.path().join("db"), PublicationOpenPolicy::CreateOrOpenV4)
                .unwrap();
        s.connection
            .pragma_update(None, "foreign_keys", true)
            .unwrap();
        s.connection.execute_batch("CREATE TABLE injected_parent(id INTEGER PRIMARY KEY); CREATE TABLE injected_child(id INTEGER REFERENCES injected_parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER injected_commit AFTER UPDATE ON store_meta BEGIN INSERT INTO injected_child VALUES(99); END;").unwrap();
        let before = s.snapshot().unwrap();
        assert!(s
            .commit(
                0,
                &PublicationCandidate {
                    tasks: vec![],
                    publications: vec![]
                }
            )
            .is_err());
        assert_eq!(s.snapshot().unwrap(), before);
        assert!(!s.write_allowed.load(Ordering::SeqCst));
        assert!(s
            .connection
            .execute("UPDATE store_meta SET revision=8", [])
            .is_err());
        s.connection
            .execute_batch("DROP TRIGGER injected_commit")
            .unwrap();
        s.commit(
            0,
            &PublicationCandidate {
                tasks: vec![],
                publications: vec![],
            },
        )
        .unwrap();
    }
    #[test]
    fn missing_guard_trigger_rejects_existing_schema4() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("db");
        let s = PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
        s.connection
            .execute_batch("DROP TRIGGER publication_guard_tasks_DELETE")
            .unwrap();
        assert!(s.snapshot().is_err());
        drop(s);
        assert!(PublicationStore::open(path, PublicationOpenPolicy::CreateOrOpenV4).is_err());
    }
}

#[cfg(test)]
mod shared_golden_semantics {
    use super::*;
    #[test]
    fn shared_receipt_with_explicit_canonical_metadata_validates() {
        let r: StoredStreamReceipt =
            serde_json::from_str(include_str!("../tests/fixtures/stream-receipt-v2.json")).unwrap();
        assert_eq!(
            r.context.binding.metadata_digest,
            metadata_digest_v1("golden-task", &r.context, &NetworkMode::Direct).unwrap()
        );
        let t = StoredTask {
            settlement: None,
            id: "golden-task".into(),
            generation: 7,
            state: TaskState::Completed,
            desired_control: DesiredControl::Continue,
            retry: None,
            observed_total: r.observed_total,
            verification: Verification::Md5Verified {
                digest: r.context.expected_md5.clone().unwrap(),
            },
            source: StoredSource::NeedsAuthorization {
                display_label: AUTHORIZATION_REQUIRED_LABEL.into(),
                source_identity: r.context.source_identity.clone(),
            },
            destination: r.context.destination.clone(),
            expected_size: r.context.expected_size,
            expected_md5: r.context.expected_md5.clone(),
            coverage_bytes: r.bytes,
            received_network_bytes: 0,
            network_mode: NetworkMode::Direct,
            last_error: None,
        };
        let uuid = r.context.binding.store_uuid.clone();
        let row = StoredPublication {
            ledger_version: 1,
            engine: PublicationEngine::SingleStream,
            task_id: t.id.clone(),
            context: r.context.clone(),
            committed: Some(StoredPublicationCommit {
                receipt: r,
                committed_revision: 2,
                cleanup_pending: true,
            }),
        };
        validate_row(&row, &t, &uuid, 2).unwrap();
        let mut placeholder = row.clone();
        placeholder.context.binding.metadata_digest = "a".repeat(64);
        placeholder.committed.as_mut().unwrap().receipt.context = placeholder.context.clone();
        assert!(validate_row(&placeholder, &t, &uuid, 2).is_err());
    }
}
