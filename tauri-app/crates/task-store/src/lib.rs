pub mod publication;

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    Queued,
    RetryWaiting,
    Preparing,
    Running,
    Paused,
    Completed,
    Failed,
    Cancelled,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkMode {
    Direct,
    Accelerated,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesiredControl {
    #[default]
    Continue,
    Pause,
    Cancel,
}

/// Historical full-file verification, not proof of the current local file identity.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Verification {
    #[default]
    Unchecked,
    Md5Verified {
        digest: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredRetryBudget {
    pub attempts: u32,
    pub max_attempts: u32,
    pub waited_ms: u64,
    pub max_wait_ms: u64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetryReservationStatus {
    Waiting,
    Suspended,
    Queued,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafeFailureCode {
    Timeout,
    Refused,
    Reset,
    Aborted,
    UnexpectedEof,
    BrokenPipe,
    Http429,
    Http503,
    Tls,
    Permanent,
    Unknown,
    AttemptsExhausted,
    WaitBudget,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RetryReservation {
    pub reservation_id: String,
    pub delay_ms: u64,
    pub not_before_unix_ms: i64,
    pub status: RetryReservationStatus,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredRetry {
    pub budget: StoredRetryBudget,
    pub reservation: Option<RetryReservation>,
    pub last_failure: Option<SafeFailureCode>,
}

/// The only allowed authorization placeholder; never include an original URL/path.
pub const AUTHORIZATION_REQUIRED_LABEL: &str = "Authorization required";

/// PublicUrl is reserved for sources the host knows are public. URL syntax alone
/// cannot establish that a path is free of tokens. Authorization references are
/// display-only and must never be treated as executable URLs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum StoredSource {
    PublicUrl(String),
    NeedsAuthorization {
        display_label: String,
        source_identity: String,
    },
}

/// Nonsecret result marker only, never authority to replay a charge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settlement {
    pub account_binding: String,
    pub confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredTask {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settlement: Option<Settlement>,
    pub id: String,
    pub generation: u64,
    pub state: TaskState,
    #[serde(default)]
    pub desired_control: DesiredControl,
    #[serde(default)]
    pub retry: Option<StoredRetry>,
    /// Observed response total, independent of source-declared expected_size.
    #[serde(default)]
    pub observed_total: Option<u64>,
    #[serde(default)]
    pub verification: Verification,
    pub source: StoredSource,
    pub destination: PathBuf,
    pub expected_size: Option<u64>,
    pub expected_md5: Option<String>,
    /// Last observed coverage, not a verified resume offset or durability claim.
    pub coverage_bytes: u64,
    /// Cumulative received network traffic, including retransmissions.
    pub received_network_bytes: u64,
    pub network_mode: NetworkMode,
    pub last_error: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub revision: u64,
    pub tasks: Vec<StoredTask>,
}
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("SQLite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("stale revision: expected {expected}, actual {actual}")]
    StaleRevision { expected: u64, actual: u64 },
    #[error("invalid task: {0}")]
    InvalidTask(String),
    #[error("unsupported schema version {0}")]
    UnsupportedSchema(i64),
    #[error("not an owned task-store database")]
    ForeignDatabase,
    #[error("invalid persistent metadata: {0}")]
    InvalidMetadata(String),
    #[error("integer outside SQLite signed 64-bit range: {0}")]
    IntegerOverflow(&'static str),
    #[error("database path must be explicit and file-backed")]
    InvalidPath,
    #[error("publication migration requires explicit backup policy")]
    MigrationRequired,
    #[error("invalid publication: {0}")]
    InvalidPublication(&'static str),
    #[error("publication backup I/O failed")]
    BackupIo(#[from] std::io::Error),
}
pub type Result<T> = std::result::Result<T, StoreError>;
const APPLICATION_ID: i64 = 0x5054534b;
const SCHEMA_VERSION: i64 = 3;

/// File-backed, explicitly located storage. Does not start or resume workers.
pub struct Store {
    connection: rusqlite::Connection,
}
impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if path.as_os_str().is_empty() || path == Path::new(":memory:") {
            return Err(StoreError::InvalidPath);
        }
        let mut connection = rusqlite::Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
                | rusqlite::OpenFlags::SQLITE_OPEN_CREATE
                | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        connection.pragma_update(None, "synchronous", "FULL")?;
        let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version != 0 && version != 2 && version != SCHEMA_VERSION {
            return Err(StoreError::UnsupportedSchema(version));
        }
        let application_id: i64 = tx.pragma_query_value(None, "application_id", |r| r.get(0))?;
        if version == 0 {
            let objects: i64 =
                tx.query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get(0))?;
            if application_id != 0 || objects != 0 {
                return Err(StoreError::ForeignDatabase);
            }
            tx.execute_batch(
                "CREATE TABLE store_meta (
                singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
                revision INTEGER NOT NULL CHECK(typeof(revision) = 'integer' AND revision >= 0)
            );
            INSERT INTO store_meta VALUES (1, 0);
            CREATE TABLE tasks (
                id TEXT PRIMARY KEY NOT NULL,
                position INTEGER NOT NULL UNIQUE CHECK(position >= 0),
                payload TEXT NOT NULL
            );",
            )?;
            tx.pragma_update(None, "application_id", APPLICATION_ID)?;
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        } else if application_id != APPLICATION_ID {
            return Err(StoreError::ForeignDatabase);
        }
        if version == 2 {
            // Explicit schema-only migration. Any validation failure below rolls back
            // this version change; legacy payloads and revision are never rewritten.
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }
        let integrity: String = tx.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
        if integrity != "ok" {
            return Err(StoreError::InvalidMetadata(integrity));
        }
        read_snapshot(&tx)?;
        tx.commit()?;
        Ok(Self { connection })
    }

    pub fn snapshot(&self) -> Result<Snapshot> {
        let tx = self.connection.unchecked_transaction()?;
        publication::check_schema(&tx, SCHEMA_VERSION)?;
        let snapshot = read_snapshot(&tx)?;
        tx.commit()?;
        Ok(snapshot)
    }

    /// Atomically replace the entire list, rejecting stale callers.
    pub fn commit(&mut self, expected_revision: u64, tasks: &[StoredTask]) -> Result<u64> {
        checked(expected_revision, "expected_revision")?;
        validate_tasks(tasks)?;
        let payloads: Vec<_> = tasks
            .iter()
            .map(serde_json::to_string)
            .collect::<std::result::Result<_, _>>()?;
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        publication::check_schema(&tx, SCHEMA_VERSION)?;
        let current = read_snapshot(&tx)?;
        compare_revision(expected_revision, current.revision)?;
        let revision = next_revision(current.revision)?;
        tx.execute("DELETE FROM tasks", [])?;
        for (position, (task, payload)) in tasks.iter().zip(payloads).enumerate() {
            let position =
                i64::try_from(position).map_err(|_| StoreError::IntegerOverflow("position"))?;
            tx.execute(
                "INSERT INTO tasks(id, position, payload) VALUES (?1, ?2, ?3)",
                rusqlite::params![task.id, position, payload],
            )?;
        }
        tx.execute(
            "UPDATE store_meta SET revision = ?1 WHERE singleton = 1",
            [revision as i64],
        )?;
        tx.commit()?;
        Ok(revision)
    }

    /// Call before workers exist. Pauses interrupted tasks; never resumes I/O.
    pub fn recover_interrupted(&mut self, expected_revision: u64) -> Result<u64> {
        checked(expected_revision, "expected_revision")?;
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        publication::check_schema(&tx, SCHEMA_VERSION)?;
        let mut snapshot = read_snapshot(&tx)?;
        compare_revision(expected_revision, snapshot.revision)?;
        let mut changed = false;
        for task in &mut snapshot.tasks {
            let before = task.clone();
            let state = if matches!(
                task.state,
                TaskState::Completed | TaskState::Failed | TaskState::Cancelled
            ) {
                task.state.clone()
            } else if task.desired_control == DesiredControl::Cancel {
                TaskState::Cancelled
            } else {
                TaskState::Paused
            };
            if let Some(retry) = &mut task.retry {
                if state == TaskState::Cancelled {
                    retry.reservation = None;
                } else if let Some(reservation) = &mut retry.reservation {
                    reservation.status = RetryReservationStatus::Suspended;
                }
            }
            task.state = state;
            task.desired_control = DesiredControl::Continue;
            if *task != before {
                tx.execute(
                    "UPDATE tasks SET payload = ?1 WHERE id = ?2",
                    rusqlite::params![serde_json::to_string(task)?, task.id],
                )?;
                changed = true;
            }
        }
        if changed {
            snapshot.revision = next_revision(snapshot.revision)?;
            tx.execute(
                "UPDATE store_meta SET revision = ?1 WHERE singleton = 1",
                [snapshot.revision as i64],
            )?;
        }
        tx.commit()?;
        Ok(snapshot.revision)
    }
}

fn checked(value: u64, field: &'static str) -> Result<i64> {
    i64::try_from(value).map_err(|_| StoreError::IntegerOverflow(field))
}
fn next_revision(revision: u64) -> Result<u64> {
    let next = revision
        .checked_add(1)
        .ok_or(StoreError::IntegerOverflow("revision"))?;
    checked(next, "revision")?;
    Ok(next)
}
fn compare_revision(expected: u64, actual: u64) -> Result<()> {
    if expected != actual {
        return Err(StoreError::StaleRevision { expected, actual });
    }
    Ok(())
}
fn validate_source(source: &StoredSource) -> Result<()> {
    match source {
        StoredSource::PublicUrl(raw) => {
            let parsed = url::Url::parse(raw)
                .map_err(|_| StoreError::InvalidTask("invalid public source URL".into()))?;
            let authority = raw
                .split_once("://")
                .map(|(_, rest)| rest.split(['/', '?', '#']).next().unwrap_or(""))
                .unwrap_or("");
            if !matches!(parsed.scheme(), "http" | "https")
                || parsed.host_str().is_none()
                || !parsed.username().is_empty()
                || parsed[url::Position::BeforeUsername..url::Position::BeforeHost].contains('@')
                || authority.contains('@')
                || parsed.query().is_some()
                || parsed.fragment().is_some()
                || raw.trim() != raw
                || raw.chars().any(char::is_control)
            {
                return Err(StoreError::InvalidTask(
                    "public source requires HTTP(S) without userinfo, query or fragment".into(),
                ));
            }
        }
        StoredSource::NeedsAuthorization {
            display_label,
            source_identity,
        } => {
            if display_label != AUTHORIZATION_REQUIRED_LABEL
                || source_identity.len() != 64
                || !source_identity.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(StoreError::InvalidTask(
                    "authorization source requires fixed label and SHA256 hex identity".into(),
                ));
            }
        }
    }
    Ok(())
}
fn validate_retry(task: &StoredTask) -> Result<()> {
    let invalid = || StoreError::InvalidTask("invalid retry budget, reservation or state".into());
    let Some(retry) = &task.retry else {
        return if task.state == TaskState::RetryWaiting {
            Err(invalid())
        } else {
            Ok(())
        };
    };
    let budget = &retry.budget;
    checked(budget.waited_ms, "retry.waited_ms")?;
    checked(budget.max_wait_ms, "retry.max_wait_ms")?;
    if budget.attempts == 0
        || budget.attempts > budget.max_attempts
        || budget.waited_ms > budget.max_wait_ms
    {
        return Err(invalid());
    }
    let Some(reservation) = &retry.reservation else {
        return if task.state == TaskState::RetryWaiting {
            Err(invalid())
        } else {
            Ok(())
        };
    };
    let delay = checked(reservation.delay_ms, "retry.delay_ms")?;
    let id = reservation.reservation_id.as_bytes();
    let uuid_ok = id.len() == 36
        && id.iter().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                *b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
        && id.iter().any(|b| b.is_ascii_hexdigit() && *b != b'0');
    if !uuid_ok
        || budget.attempts < 2
        || reservation.delay_ms > budget.waited_ms
        || reservation
            .not_before_unix_ms
            .checked_sub(delay)
            .is_none_or(|base| base < 0)
    {
        return Err(invalid());
    }
    let state_ok = match reservation.status {
        RetryReservationStatus::Waiting => task.state == TaskState::RetryWaiting,
        RetryReservationStatus::Suspended => task.state == TaskState::Paused,
        RetryReservationStatus::Queued => {
            matches!(task.state, TaskState::Queued | TaskState::Running)
        }
    };
    if !state_ok {
        return Err(invalid());
    }
    Ok(())
}
fn validate_tasks(tasks: &[StoredTask]) -> Result<()> {
    let mut ids = std::collections::HashSet::new();
    for task in tasks {
        if task.id.trim().is_empty() || !ids.insert(&task.id) {
            return Err(StoreError::InvalidTask("blank or duplicate id".into()));
        }
        checked(task.generation, "generation")?;
        checked(task.coverage_bytes, "coverage_bytes")?;
        checked(task.received_network_bytes, "received_network_bytes")?;
        if let Some(size) = task.expected_size {
            checked(size, "expected_size")?;
            if task.coverage_bytes > size {
                return Err(StoreError::InvalidTask(
                    "coverage_bytes exceeds expected_size".into(),
                ));
            }
        }
        if let Some(total) = task.observed_total {
            checked(total, "observed_total")?;
            if task.coverage_bytes > total {
                return Err(StoreError::InvalidTask(
                    "coverage_bytes exceeds observed_total".into(),
                ));
            }
        }
        if let Verification::Md5Verified { digest } = &task.verification {
            if digest.len() != 32 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(StoreError::InvalidTask(
                    "verified MD5 must be 32 hex characters".into(),
                ));
            }
        }
        validate_retry(task)?;
        validate_source(&task.source)?;
        if task.destination.as_os_str().is_empty() {
            return Err(StoreError::InvalidTask("empty destination".into()));
        }
        if let Some(md5) = &task.expected_md5 {
            if md5.len() != 32 || !md5.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(StoreError::InvalidTask(
                    "MD5 must be 32 hex characters".into(),
                ));
            }
        }
    }
    Ok(())
}
fn read_snapshot(connection: &rusqlite::Connection) -> Result<Snapshot> {
    let count: i64 = connection.query_row("SELECT count(*) FROM store_meta", [], |r| r.get(0))?;
    if count != 1 {
        return Err(StoreError::InvalidMetadata(
            "missing or extra revision row".into(),
        ));
    }
    let revision: i64 = connection.query_row(
        "SELECT revision FROM store_meta WHERE singleton = 1",
        [],
        |r| r.get(0),
    )?;
    let revision = u64::try_from(revision)
        .map_err(|_| StoreError::InvalidMetadata("negative revision".into()))?;
    let mut stmt =
        connection.prepare("SELECT id, position, payload FROM tasks ORDER BY position")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    let mut tasks = Vec::new();
    for row in rows {
        let (id, position, payload) = row?;
        let task: StoredTask = serde_json::from_str(&payload)?;
        if task.id != id || position != tasks.len() as i64 {
            return Err(StoreError::InvalidMetadata(
                "task identity or ordering mismatch".into(),
            ));
        }
        tasks.push(task);
    }
    validate_tasks(&tasks)?;
    Ok(Snapshot { revision, tasks })
}
