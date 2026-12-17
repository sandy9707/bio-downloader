use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};

pub type TaskId = String;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TaskKey {
    pub id: TaskId,
    pub generation: u64,
}

/// An owned file description. Host must supply a canonical network authority
/// (no scheme/path/credentials); DNS case and trailing dots are normalized here.
/// This crate never opens source/destination or interprets legacy journals.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileSnapshot {
    pub source: String,
    pub host: String,
    pub destination: String,
    pub expected_bytes: Option<u64>,
    pub expected_md5: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskState {
    Preparing,
    Queued,
    Running,
    /// No worker or timer is active; explicit host resume is required.
    RetryWaiting,
    Paused,
    Completed,
    Failed,
    Cancelled,
}
impl TaskState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ControlRequest {
    Continue,
    Pause,
    Cancel,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskSnapshot {
    pub key: TaskKey,
    pub file: FileSnapshot,
    pub state: TaskState,
    pub control: ControlRequest,
    pub received_bytes: u64,
    pub error: Option<String>,
}

pub const SNAPSHOT_SCHEMA_VERSION: u32 = 1;

/// Core-only persistence record. Network accounting is not disk coverage or a
/// resume offset. The host separately persists and verifies its transfer journal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersistedTask {
    pub key: TaskKey,
    pub file: FileSnapshot,
    pub state: TaskState,
    pub network_bytes: u64,
    /// Failed and RetryWaiting may carry a host-redacted error. RetryWaiting's
    /// transient error is cleared when restored as Paused; Failed retains it.
    pub error: Option<String>,
}

/// An owned, consistent in-memory cut, not proof of a durable disk transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersistenceSnapshot {
    pub schema_version: u32,
    pub last_sequence: u64,
    pub tasks: Vec<PersistedTask>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestoreReceipt {
    pub remapped_keys: Vec<(TaskKey, TaskKey)>,
    pub snapshots: Vec<TaskSnapshot>,
    pub sequence: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkerLease {
    pub key: TaskKey,
    pub attempt: u64,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorkItem {
    pub lease: WorkerLease,
    pub file: FileSnapshot,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WorkerOutcome {
    /// Successful work without an irreversible publication assertion. Pending
    /// pause/cancel requests still take priority (legacy completion semantics).
    Completed,
    /// The worker has successfully committed the final file (e.g. atomic
    /// no-clobber hard-link publication) and all I/O/cleanup has stopped.
    /// Late pause/cancel requests cannot undo this fact and must not turn the
    /// task resumable. Never use for merely receiving bytes, a pre-existing
    /// destination, failed publication, or a still-cancellable operation.
    /// The scheduler trusts the worker; it cannot verify filesystem commits.
    Published,
    /// Retryable failure after all I/O/cleanup has stopped. The host must supply
    /// a safe, redacted reason and schedule any retry policy/timer itself.
    RetryWaiting(String),
    Failed(String),
    Paused,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Event {
    /// Strictly increasing across drains, batches, generations and attempts.
    pub sequence: u64,
    pub task: TaskSnapshot,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CancelSnapshot {
    pub keys: Vec<TaskKey>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    pub max_running: usize,
    pub per_host: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            max_running: 2,
            per_host: 2,
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SchedulerError {
    InvalidLimits,
    InvalidTask,
    DuplicateTask,
    UnknownTask,
    StaleTask,
    InvalidTransition,
    WorkerStillRunning,
    StaleWorker,
    ByteOverflow,
    GenerationOverflow,
    RegistryNotPristine,
    UnsupportedSnapshotVersion,
    InvalidSnapshot,
    DuplicateSnapshotTask,
    SequenceOverflow,
}
impl std::fmt::Display for SchedulerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for SchedulerError {}

type Result<T> = std::result::Result<T, SchedulerError>;
#[derive(Clone)]
struct Entry {
    snapshot: TaskSnapshot,
    attempt: u64,
    active: Option<WorkerLease>,
}

/// Deterministic single registry. Use isolated instances in tests only; all
/// production submissions must share `global_scheduler`, not one per batch.
///
/// Clone exists for host-managed transaction candidates, NOT a second scheduler:
/// under one host single-writer guard, clone live, mutate the candidate, durably
/// commit its persistence cut, then replace live with the candidate. Discard it
/// on commit failure. Never spawn returned work, signal real workers, or expose
/// candidate events before commit and replacement. Cloned active leases refer to
/// existing workers; they never authorize spawning duplicate workers. The host
/// must serialize every mutation (including byte reports and cleanup acks) across
/// this sequence, or enforce its own revision/CAS. This crate does neither disk
/// transactions nor CAS, and cloning alone supplies no durability guarantee.
#[derive(Clone)]
pub struct Scheduler {
    limits: Limits,
    tasks: HashMap<TaskId, Entry>,
    queue: VecDeque<TaskKey>,
    sequence: u64,
    events: VecDeque<Event>,
}
static GLOBAL: OnceLock<Mutex<Scheduler>> = OnceLock::new();
pub fn global_scheduler() -> &'static Mutex<Scheduler> {
    GLOBAL.get_or_init(|| Mutex::new(Scheduler::new(Limits::default()).expect("valid defaults")))
}

impl Scheduler {
    pub fn new(limits: Limits) -> Result<Self> {
        Self::validate_limits(limits)?;
        Ok(Self {
            limits,
            tasks: HashMap::new(),
            queue: VecDeque::new(),
            sequence: 0,
            events: VecDeque::new(),
        })
    }
    fn validate_limits(limits: Limits) -> Result<()> {
        if limits.max_running == 0 || limits.per_host == 0 {
            Err(SchedulerError::InvalidLimits)
        } else {
            Ok(())
        }
    }
    /// Decreases never kill existing workers; no new admission until below both caps.
    pub fn set_limits(&mut self, limits: Limits) -> Result<()> {
        Self::validate_limits(limits)?;
        self.limits = limits;
        Ok(())
    }
    pub fn limits(&self) -> Limits {
        self.limits
    }
    pub fn running_count(&self) -> usize {
        self.tasks.values().filter(|e| e.active.is_some()).count()
    }
    pub fn running_for_host(&self, host: &str) -> usize {
        let host = normalize_host(host);
        self.tasks
            .values()
            .filter(|e| e.active.is_some() && e.snapshot.file.host == host)
            .count()
    }
    fn entry(&self, key: &TaskKey) -> Result<&Entry> {
        let entry = self.tasks.get(&key.id).ok_or(SchedulerError::UnknownTask)?;
        if entry.snapshot.key != *key {
            return Err(SchedulerError::StaleTask);
        }
        Ok(entry)
    }
    fn entry_mut(&mut self, key: &TaskKey) -> Result<&mut Entry> {
        let entry = self
            .tasks
            .get_mut(&key.id)
            .ok_or(SchedulerError::UnknownTask)?;
        if entry.snapshot.key != *key {
            return Err(SchedulerError::StaleTask);
        }
        Ok(entry)
    }
    fn worker(&self, lease: &WorkerLease) -> Result<&Entry> {
        self.entry(&lease.key)
            .ok()
            .filter(|e| e.active.as_ref() == Some(lease))
            .ok_or(SchedulerError::StaleWorker)
    }
    fn emit(&mut self, key: &TaskKey) {
        self.sequence = self
            .sequence
            .checked_add(1)
            .expect("event sequence exhausted");
        self.events.push_back(Event {
            sequence: self.sequence,
            task: self.tasks[&key.id].snapshot.clone(),
        });
    }
    pub fn task(&self, key: &TaskKey) -> Result<TaskSnapshot> {
        Ok(self.entry(key)?.snapshot.clone())
    }
    pub fn forget_terminal(&mut self, key: &TaskKey) -> Result<()> {
        let entry = self.entry(key)?;
        if !entry.snapshot.state.is_terminal() || entry.active.is_some() {
            return Err(SchedulerError::InvalidTransition);
        }
        self.tasks.remove(&key.id);
        self.queue.retain(|k| k != key);
        self.events.retain(|e| &e.task.key != key);
        Ok(())
    }
    pub fn tasks(&self) -> Vec<TaskSnapshot> {
        let mut tasks: Vec<_> = self.tasks.values().map(|e| e.snapshot.clone()).collect();
        tasks.sort_by(|a, b| a.key.id.cmp(&b.key.id));
        tasks
    }
    /// Call under the registry lock, then persist outside it using a host-side
    /// single writer/CAS so a late save cannot overwrite a newer cut.
    pub fn snapshot_for_persistence(&self) -> PersistenceSnapshot {
        PersistenceSnapshot {
            schema_version: SNAPSHOT_SCHEMA_VERSION,
            last_sequence: self.sequence,
            tasks: self
                .tasks()
                .into_iter()
                .map(|task| PersistedTask {
                    key: task.key,
                    file: task.file,
                    state: task.state,
                    network_bytes: task.received_bytes,
                    error: task.error,
                })
                .collect(),
        }
    }

    /// Atomically import a whole snapshot into a pristine registry. No I/O is
    /// performed and no workers are queued. All generations advance, terminal
    /// states survive, and all nonterminal states become Paused.
    ///
    /// Host obligations: verify old processes/sidecars have stopped; durably save
    /// the new generations before accepting commands; use an epoch+sequence
    /// cursor across crashes (the persisted sequence may lag delivered events).
    /// Keep generation history, or never reuse IDs removed from stored history.
    /// Any returned error leaves tasks, queues, events and sequence unchanged.
    pub fn restore_snapshot(&mut self, mut saved: PersistenceSnapshot) -> Result<RestoreReceipt> {
        if saved.schema_version != SNAPSHOT_SCHEMA_VERSION {
            return Err(SchedulerError::UnsupportedSnapshotVersion);
        }
        if saved
            .tasks
            .iter()
            .any(|task| self.tasks.contains_key(&task.key.id))
        {
            return Err(SchedulerError::DuplicateTask);
        }
        if !self.tasks.is_empty()
            || !self.queue.is_empty()
            || !self.events.is_empty()
            || self.sequence != 0
        {
            return Err(SchedulerError::RegistryNotPristine);
        }
        let count =
            u64::try_from(saved.tasks.len()).map_err(|_| SchedulerError::SequenceOverflow)?;
        let final_sequence = saved
            .last_sequence
            .checked_add(count)
            .ok_or(SchedulerError::SequenceOverflow)?;
        saved.tasks.sort_by(|a, b| a.key.id.cmp(&b.key.id));
        let mut staged = HashMap::with_capacity(saved.tasks.len());
        let mut events = VecDeque::with_capacity(saved.tasks.len());
        let mut receipt = RestoreReceipt {
            remapped_keys: Vec::new(),
            snapshots: Vec::new(),
            sequence: final_sequence,
        };
        for (index, mut record) in saved.tasks.into_iter().enumerate() {
            record.file.host = normalize_host(&record.file.host);
            if record.key.id.trim().is_empty()
                || record.key.generation == 0
                || record.file.host.is_empty()
                || record.file.source.trim().is_empty()
                || record.file.destination.trim().is_empty()
                || (!matches!(record.state, TaskState::Failed | TaskState::RetryWaiting)
                    && record.error.is_some())
            {
                return Err(SchedulerError::InvalidSnapshot);
            }
            if staged.contains_key(&record.key.id) {
                return Err(SchedulerError::DuplicateSnapshotTask);
            }
            let generation = record
                .key
                .generation
                .checked_add(1)
                .ok_or(SchedulerError::GenerationOverflow)?;
            let key = TaskKey {
                id: record.key.id.clone(),
                generation,
            };
            let state = if record.state.is_terminal() {
                record.state
            } else {
                TaskState::Paused
            };
            let control = match state {
                TaskState::Paused => ControlRequest::Pause,
                TaskState::Cancelled => ControlRequest::Cancel,
                _ => ControlRequest::Continue,
            };
            let snapshot = TaskSnapshot {
                key: key.clone(),
                file: record.file,
                state,
                control,
                received_bytes: record.network_bytes,
                error: if state == TaskState::Failed {
                    record.error
                } else {
                    None
                },
            };
            receipt.remapped_keys.push((record.key, key));
            receipt.snapshots.push(snapshot.clone());
            // Entire range and usize-to-u64 conversion checked before staging.
            let sequence = saved.last_sequence + index as u64 + 1;
            events.push_back(Event {
                sequence,
                task: snapshot.clone(),
            });
            staged.insert(
                snapshot.key.id.clone(),
                Entry {
                    snapshot,
                    attempt: 0,
                    active: None,
                },
            );
        }
        self.tasks = staged;
        self.events = events;
        self.sequence = final_sequence;
        Ok(receipt)
    }

    /// Drain regularly; this in-memory queue is not a durable event journal.
    pub fn drain_events(&mut self) -> Vec<Event> {
        self.events.drain(..).collect()
    }
    pub fn prepare(&mut self, id: impl Into<TaskId>, mut file: FileSnapshot) -> Result<TaskKey> {
        let id = id.into();
        file.host = normalize_host(&file.host);
        if id.trim().is_empty()
            || file.host.is_empty()
            || file.source.is_empty()
            || file.destination.is_empty()
        {
            return Err(SchedulerError::InvalidTask);
        }
        let generation = match self.tasks.get(&id) {
            Some(e) if e.active.is_some() || !e.snapshot.state.is_terminal() => {
                return Err(SchedulerError::DuplicateTask)
            }
            Some(e) => e
                .snapshot
                .key
                .generation
                .checked_add(1)
                .ok_or(SchedulerError::GenerationOverflow)?,
            None => 1,
        };
        let key = TaskKey {
            id: id.clone(),
            generation,
        };
        self.tasks.insert(
            id,
            Entry {
                snapshot: TaskSnapshot {
                    key: key.clone(),
                    file,
                    state: TaskState::Preparing,
                    control: ControlRequest::Continue,
                    received_bytes: 0,
                    error: None,
                },
                attempt: 0,
                active: None,
            },
        );
        self.emit(&key);
        Ok(key)
    }
    pub fn queue(&mut self, key: &TaskKey) -> Result<()> {
        let entry = self.entry_mut(key)?;
        if entry.snapshot.state == TaskState::Queued {
            return Ok(());
        }
        if entry.snapshot.state != TaskState::Preparing {
            return Err(SchedulerError::InvalidTransition);
        }
        entry.snapshot.state = TaskState::Queued;
        self.queue.push_back(key.clone());
        self.emit(key);
        Ok(())
    }
    /// Reserve slots before returning work. FIFO among eligible hosts; a saturated
    /// host does not block other hosts. One WorkItem means one counted worker,
    /// not permission for unbounded parallel connections inside that worker.
    pub fn dispatch(&mut self) -> Vec<WorkItem> {
        self.dispatch_with_host_limit(|_, limit| limit)
    }
    /// Same FIFO dispatch as [`Self::dispatch`], allowing the application layer
    /// to tighten per-host caps for rate-limited hosts without widening `limits.per_host`.
    pub fn dispatch_with_host_limit(
        &mut self,
        mut host_limit: impl FnMut(&str, usize) -> usize,
    ) -> Vec<WorkItem> {
        let mut work = Vec::new();
        let candidates = self.queue.len();
        for _ in 0..candidates {
            if self.running_count() >= self.limits.max_running {
                break;
            }
            let key = self.queue.pop_front().expect("candidate available");
            let Ok(entry) = self.entry(&key) else {
                continue;
            };
            if entry.snapshot.state != TaskState::Queued || entry.active.is_some() {
                continue;
            }
            let host_cap = host_limit(&entry.snapshot.file.host, self.limits.per_host)
                .clamp(1, self.limits.per_host);
            if self.running_for_host(&entry.snapshot.file.host) >= host_cap {
                self.queue.push_back(key);
                continue;
            }
            let entry = self.tasks.get_mut(&key.id).expect("checked task");
            entry.attempt = entry
                .attempt
                .checked_add(1)
                .expect("worker attempt exhausted");
            let lease = WorkerLease {
                key: key.clone(),
                attempt: entry.attempt,
            };
            entry.active = Some(lease.clone());
            entry.snapshot.state = TaskState::Running;
            entry.snapshot.control = ControlRequest::Continue;
            work.push(WorkItem {
                lease,
                file: entry.snapshot.file.clone(),
            });
            self.emit(&key);
        }
        work
    }
    pub fn pause(&mut self, key: &TaskKey) -> Result<()> {
        let entry = self.entry_mut(key)?;
        match entry.snapshot.state {
            TaskState::Running => {
                if entry.snapshot.control != ControlRequest::Continue {
                    return Ok(());
                }
                entry.snapshot.control = ControlRequest::Pause;
            }
            TaskState::Queued | TaskState::Preparing | TaskState::RetryWaiting => {
                entry.snapshot.state = TaskState::Paused;
                entry.snapshot.control = ControlRequest::Pause;
                entry.snapshot.error = None;
                self.queue.retain(|k| k != key);
            }
            TaskState::Paused => return Ok(()),
            _ => return Err(SchedulerError::InvalidTransition),
        }
        self.emit(key);
        Ok(())
    }
    /// Re-arm a suspended host retry reservation without queueing a worker.
    /// Only Paused without an active lease is valid. The host owns the timer;
    /// later `resume` explicitly places this same task at the queue tail.
    /// Generation, attempt and measured network accounting are preserved.
    pub fn wait_retry(&mut self, key: &TaskKey) -> Result<()> {
        let entry = self.entry_mut(key)?;
        if entry.active.is_some() {
            return Err(SchedulerError::WorkerStillRunning);
        }
        if entry.snapshot.state != TaskState::Paused {
            return Err(SchedulerError::InvalidTransition);
        }
        entry.snapshot.state = TaskState::RetryWaiting;
        entry.snapshot.control = ControlRequest::Continue;
        entry.snapshot.error = None;
        self.emit(key);
        Ok(())
    }

    pub fn resume(&mut self, key: &TaskKey) -> Result<()> {
        let entry = self.entry_mut(key)?;
        if entry.active.is_some() {
            return Err(SchedulerError::WorkerStillRunning);
        }
        if entry.snapshot.state == TaskState::Queued {
            return Ok(());
        }
        if !matches!(
            entry.snapshot.state,
            TaskState::Paused | TaskState::RetryWaiting
        ) {
            return Err(SchedulerError::InvalidTransition);
        }
        entry.snapshot.state = TaskState::Queued;
        entry.snapshot.control = ControlRequest::Continue;
        entry.snapshot.error = None;
        self.queue.push_back(key.clone());
        self.emit(key);
        Ok(())
    }
    pub fn cancel(&mut self, key: &TaskKey) -> Result<()> {
        let entry = self.entry_mut(key)?;
        if entry.snapshot.state.is_terminal() || entry.snapshot.control == ControlRequest::Cancel {
            return Ok(());
        }
        entry.snapshot.control = ControlRequest::Cancel;
        if entry.active.is_none() {
            entry.snapshot.state = TaskState::Cancelled;
            entry.snapshot.error = None;
        }
        self.queue.retain(|k| k != key);
        self.emit(key);
        Ok(())
    }
    pub fn capture_cancel_snapshot(&self) -> CancelSnapshot {
        CancelSnapshot {
            keys: self
                .tasks()
                .into_iter()
                .filter(|e| !e.state.is_terminal())
                .map(|e| e.key)
                .collect(),
        }
    }
    /// Exact generation capture, never a later live-registry scan. Stale keys
    /// are intentionally ignored; later submissions are not part of this cancel.
    pub fn cancel_snapshot(&mut self, snapshot: &CancelSnapshot) {
        for key in &snapshot.keys {
            let _ = self.cancel(key);
        }
    }
    pub fn snapshot_settled(&self, snapshot: &CancelSnapshot) -> bool {
        snapshot.keys.iter().all(|k| match self.entry(k) {
            Ok(e) => e.active.is_none() && e.snapshot.state.is_terminal(),
            Err(_) => true, // Replacement is only permitted after old cleanup.
        })
    }
    pub fn worker_control(&self, lease: &WorkerLease) -> Result<ControlRequest> {
        Ok(self.worker(lease)?.snapshot.control)
    }
    /// Delta measured by this lease's transport read; never a file stat/size,
    /// allocation, expected length, resume offset, or absolute progress counter.
    /// Caller must not report the same read twice; retries count received traffic.
    pub fn report_received(&mut self, lease: &WorkerLease, delta: u64) -> Result<()> {
        let next = self
            .worker(lease)?
            .snapshot
            .received_bytes
            .checked_add(delta)
            .ok_or(SchedulerError::ByteOverflow)?;
        if delta == 0 {
            return Ok(());
        }
        self.entry_mut(&lease.key)?.snapshot.received_bytes = next;
        self.emit(&lease.key);
        Ok(())
    }
    /// Must be called in the host's cleanup/finally path after I/O has stopped.
    /// Published acknowledges an irreversible commit and dominates late control.
    /// Otherwise cancel dominates all outcomes; pause dominates Completed and
    /// RetryWaiting, while
    /// actual failure remains visible. Duplicate/stale acknowledgements fail
    /// before any state/slot/event mutation, including Published acknowledgements.
    pub fn worker_finished(&mut self, lease: &WorkerLease, outcome: WorkerOutcome) -> Result<()> {
        let control = self.worker(lease)?.snapshot.control;
        let (state, error) = match outcome {
            WorkerOutcome::Published => (TaskState::Completed, None),
            _ if control == ControlRequest::Cancel => (TaskState::Cancelled, None),
            WorkerOutcome::RetryWaiting(_) if control == ControlRequest::Pause => {
                (TaskState::Paused, None)
            }
            WorkerOutcome::RetryWaiting(error) => (TaskState::RetryWaiting, Some(error)),
            WorkerOutcome::Failed(error) => (TaskState::Failed, Some(error)),
            WorkerOutcome::Cancelled => (TaskState::Cancelled, None),
            WorkerOutcome::Paused => (TaskState::Paused, None),
            WorkerOutcome::Completed if control == ControlRequest::Pause => {
                (TaskState::Paused, None)
            }
            WorkerOutcome::Completed => (TaskState::Completed, None),
        };
        let entry = self.entry_mut(&lease.key)?;
        entry.active = None;
        entry.snapshot.state = state;
        entry.snapshot.error = error;
        entry.snapshot.control = match state {
            TaskState::Paused => ControlRequest::Pause,
            TaskState::Cancelled => ControlRequest::Cancel,
            _ => ControlRequest::Continue,
        };
        self.emit(&lease.key);
        Ok(())
    }
}
fn normalize_host(host: &str) -> String {
    host.trim().trim_end_matches('.').to_ascii_lowercase()
}
