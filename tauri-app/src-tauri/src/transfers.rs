//! Durable single-owner transfer service: candidate -> CAS -> install -> effects.
//! URLs/proxy credentials and cancellation tokens never appear in public snapshots.
mod error_detail;
mod host_rate;
#[cfg(all(unix, feature = "experimental-publication-unix"))]
mod publication_host;
use error_detail::ErrorDetailDto;
#[cfg(test)]
mod publication_tests;
#[cfg(test)]
mod retry_attribution;
#[cfg(test)]
mod retry_invariant;
#[cfg(test)]
mod source_authorization_tests;
use host_rate::{HostRate, RateSampleDto};
use http_transfer::{CancellationToken, DownloadRequest, Downloader, NetworkRoute, Progress};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Component, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Instant,
};
use transfer_core::{
    self as scheduler, CancelSnapshot, ControlRequest, FileSnapshot, Limits, Scheduler, TaskKey,
    TaskSnapshot, TaskState, WorkerLease, WorkerOutcome,
};

// Rust-only adapter slice. Not IPC or scheduler authorization; the caller must
// obtain an owner-issued lease, not supply a proxy URL. All request validation,
// cancellation and progress remain in the current HTTP downloader.
#[allow(dead_code)]
pub(crate) async fn download_managed<F>(
    lease: &crate::managed_mihomo::RouteLease,
    request: &DownloadRequest,
    token: &CancellationToken,
    progress: F,
) -> Result<http_transfer::DownloadResult, &'static str>
where
    F: Fn(Progress) + Send + Sync,
{
    lease.download(request, token, progress).await
}

#[derive(Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum NetworkMode {
    Direct,
    Accelerated,
    Proxy { url: String },
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubmitRequest {
    pub url: String,
    pub directory: PathBuf,
    #[serde(default)]
    pub folder: Option<String>,
    pub name: String,
    pub size: Option<u64>,
    pub md5: Option<String>,
    pub network_mode: NetworkMode,
    #[serde(default)]
    pub billing_exempt: bool,
}

/// Only verified official BioDownloader installers and plugin archives are eligible for
/// zero-billing accelerated download. Arbitrary user URLs are NEVER exempt.
pub fn is_official_free_asset_url(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let host = url.host_str().unwrap_or("");
    let path = url.path();
    match host {
        "biodown.ye.aimeals.cn" | "biodown-pro.ye.aimeals.cn" => {
            path.starts_with("/downloads/")
        }
        "github.com" => {
            path.starts_with("/sandy9707/bio-downloader/releases/download/")
                || path.starts_with("/sandy9707/BioDownloader-Engine/releases/download/")
                || path.starts_with("/aria2/aria2/releases/download/")
                || path.starts_with("/axel-download-accelerator/axel/releases/download/")
        }
        "gh-proxy.org" => {
            path.starts_with("/https://github.com/sandy9707/bio-downloader/releases/download/")
                || path.starts_with("/https://github.com/sandy9707/BioDownloader-Engine/releases/download/")
                || path.starts_with("/https://github.com/aria2/aria2/releases/download/")
                || path.starts_with("/https://github.com/axel-download-accelerator/axel/releases/download/")
        }
        "curl.se" => path.starts_with("/windows/"),
        _ => false,
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct TaskKeyDto {
    pub id: String,
    pub generation: u64,
}
impl From<&TaskKey> for TaskKeyDto {
    fn from(k: &TaskKey) -> Self {
        Self {
            id: k.id.clone(),
            generation: k.generation,
        }
    }
}
impl From<&TaskKeyDto> for TaskKey {
    fn from(k: &TaskKeyDto) -> Self {
        Self {
            id: k.id.clone(),
            generation: k.generation,
        }
    }
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForgetHistoryFilesDto {
    pub removed_records: usize,
    pub deleted_files: usize,
    pub missing_files: usize,
    pub failed_files: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct TaskSnapshotDto {
    pub settlement: Option<task_store::Settlement>,
    pub key: TaskKeyDto,
    /// New UUID each process. Consumers reset their full registry on epoch change;
    /// sequence values from different epochs are never comparable.
    pub process_epoch: String,
    /// Process-local monotonic snapshot revision, sampled under registry/state locks.
    /// Sinks can deliver out of order: consumers must reject older revisions.
    pub sequence: u64,
    pub durable: bool,
    pub store_revision: Option<u64>,
    pub needs_authorization: bool,
    pub persistence_fault: bool,
    pub retry: Option<task_store::StoredRetry>,
    pub attempt: u64,
    pub state: String,
    pub control: String,
    pub name: String,
    pub destination: String,
    /// File coverage, NOT network traffic (includes a validated resume offset).
    pub bytes: u64,
    pub total: Option<u64>,
    pub received_bytes: u64,
    pub bytes_per_second: f64,
    pub rate_sample: Option<RateSampleDto>,
    pub md5_verified: bool,
    pub redownloadable_mismatch: bool,
    pub billing_exempt: bool,
    pub error: Option<String>,
    pub error_detail: Option<ErrorDetailDto>,
    /// Display-only, process-local; absent in older snapshots, never stored in DB.
    pub transfer_phase: Option<&'static str>,
}
/// Native list envelope identifies the current process even when no tasks exist.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct TransferSnapshotDto {
    pub process_epoch: String,
    pub tasks: Vec<TaskSnapshotDto>,
}
/// Must return promptly; called without scheduler/service locks. Panics are isolated.
pub trait SnapshotSink: Send + Sync + 'static {
    fn emit(&self, snapshot: TaskSnapshotDto);
}
impl<F: Fn(TaskSnapshotDto) + Send + Sync + 'static> SnapshotSink for F {
    fn emit(&self, s: TaskSnapshotDto) {
        self(s)
    }
}
struct ManagedTask {
    route: crate::managed_mihomo::RouteLease,
    account: Arc<account_client::ConsumptionAuthority>,
    binding: String,
    billing_exempt: bool,
    attempted: std::sync::atomic::AtomicBool,
}
#[derive(Clone)]
struct Record {
    managed: Option<Arc<ManagedTask>>,
    settlement: Option<task_store::Settlement>,
    request: SubmitRequest,
    coverage: u64,
    total: Option<u64>,
    history_mismatch: bool,
    verified: bool,
    attempt: u64,
    attempt_received: u64,
    rate: HostRate,
    error_detail: Option<ErrorDetailDto>,
    token: Option<CancellationToken>,
    last_emit: Option<Instant>,
    staging_phase: Option<&'static str>,
    source: task_store::StoredSource,
    authorized: bool,
    retry: Option<task_store::StoredRetry>,
}
fn eligible_redownload(r: &Record) -> bool {
    r.authorized && !r.request.url.trim().is_empty()
}
fn existing_identical_file(
    dest: &std::path::Path,
    expected_size: Option<u64>,
    expected_md5: Option<&str>,
) -> Option<(u64, bool)> {
    let expected = expected_size.filter(|&n| n > 0)?;
    let meta = std::fs::symlink_metadata(dest).ok()?;
    if !meta.is_file() || meta.len() != expected {
        return None;
    }
    if let Some(md5_hex) = expected_md5.filter(|m| m.len() == 32 && m.bytes().all(|b| b.is_ascii_hexdigit())) {
        use md5::{Digest, Md5};
        use std::io::Read;
        let mut f = std::fs::File::open(dest).ok()?;
        let mut hasher = Md5::new();
        let mut buf = vec![0u8; 256 * 1024];
        loop {
            let n = f.read(&mut buf).ok()?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        if format!("{:x}", hasher.finalize()).eq_ignore_ascii_case(md5_hex) {
            return Some((expected, true));
        }
        return None;
    }
    Some((expected, false))
}

static HISTORY_SCAN: Mutex<Option<String>> = Mutex::new(None);

pub fn begin_history_scan() -> String {
    let token = uuid::Uuid::new_v4().to_string();
    *lock(&HISTORY_SCAN) = Some(token.clone());
    token
}

pub fn end_history_scan(token: &str) {
    let mut active = lock(&HISTORY_SCAN);
    if active.as_deref() == Some(token) { *active = None; }
}

struct Pending {
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    receipt: Option<http_transfer::publication::PublishedReceipt>,
    error_detail: Option<ErrorDetailDto>,
    lease: WorkerLease,
    outcome: WorkerOutcome,
    retry: Option<task_store::StoredRetry>,
}
struct State {
    segmented_new_tasks: bool,
    #[cfg(test)]
    retry_commits: Vec<retry_invariant::Commit>,
    records: HashMap<TaskKey, Record>,
    persistence: Option<crate::persistence::Persistence>,
    fault: bool,
    dirty: bool,
    pending: Vec<Pending>,
    timers: HashMap<TaskKey, (String, std::sync::mpsc::Sender<()>)>,
    last_flush: Instant,
}
enum Registry {
    Isolated(Mutex<Scheduler>),
}
impl Registry {
    fn get(&self) -> &Mutex<Scheduler> {
        match self {
            Self::Isolated(s) => s,
        }
    }
}
/// Rust-only opt-in. The application/UI always calls `open` (Legacy).
pub enum StartupMode {
    Legacy,
    /// Unix experiment requires an existing, non-symlink legacy directory as
    /// an identity anchor. The experimental directory may be new and empty.
    /// Neither profile may physically contain the other; trusted local paths only.
    ExplicitPublicationStore {
        legacy_directory: PathBuf,
    },
}
pub struct TransferService {
    repair_profile: Option<PathBuf>,
    staging_dir: Mutex<Option<PathBuf>>,
    staging_delivery_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    staging_reserved: Mutex<HashMap<String, u64>>,
    #[cfg(all(unix, feature = "experimental-segmented-publication-host"))]
    segmented_owner: Option<publication_host::SegmentedOwner>,
    // Same owner retained until actual exit. Product scheduler admission remains
    // closed; the Rust-only managed adapter above exercises the data-plane slice.
    route_owner: Arc<crate::managed_mihomo::RouteOwner>,
    #[cfg(test)]
    retry_oracle: Mutex<retry_invariant::Oracle>,
    #[cfg(test)]
    retry_due_gate: Mutex<Option<retry_invariant::Gate>>,
    #[cfg(test)]
    trace_id: u64,
    registry: Registry,
    state: Mutex<State>,
    sink: Arc<dyn SnapshotSink>,
    #[cfg(test)]
    published_barrier: Mutex<Option<Arc<std::sync::Barrier>>>,
    #[cfg(test)]
    worker_threads: Mutex<Vec<std::thread::JoinHandle<()>>>,
    #[cfg(test)]
    retry_worker_tail: Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
    #[cfg(test)]
    retry_timer_delivery:
        Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
    #[cfg(test)]
    timer_threads: Mutex<Vec<std::thread::JoinHandle<()>>>,
}
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

const CNCB_MAX_PER_HOST: usize = 2;

fn transfer_limits(maximum: usize) -> Limits {
    Limits {
        max_running: maximum,
        per_host: maximum,
    }
}

fn effective_host_limit(host: &str, per_host: usize) -> usize {
    match host {
        "download.cncb.ac.cn" | "download2.cncb.ac.cn" | "download.big.ac.cn" => {
            per_host.min(CNCB_MAX_PER_HOST)
        }
        _ => per_host,
    }
}

impl TransferService {
    #[cfg(test)]
    pub(crate) fn join_fixture_workers(&self) {
        for worker in std::mem::take(&mut *lock(&self.worker_threads)) {
            worker.join().unwrap();
        }
    }
    pub(crate) fn route_owner(&self) -> Arc<crate::managed_mihomo::RouteOwner> {
        self.route_owner.clone()
    }
    /// Open a new isolated Pro3 store; never import another profile or start I/O.
    pub fn open(
        directory: &std::path::Path,
        sink: Arc<dyn SnapshotSink>,
    ) -> Result<Arc<Self>, String> {
        Self::open_with_mode(directory, sink, StartupMode::Legacy)
    }
    pub fn open_with_mode(
        directory: &std::path::Path,
        sink: Arc<dyn SnapshotSink>,
        mode: StartupMode,
    ) -> Result<Arc<Self>, String> {
        Self::open_engine(directory, sink, mode, false)
    }
    fn open_engine(
        directory: &std::path::Path,
        sink: Arc<dyn SnapshotSink>,
        mode: StartupMode,
        segmented_new_tasks: bool,
    ) -> Result<Arc<Self>, String> {
        if segmented_new_tasks && matches!(mode, StartupMode::Legacy) {
            return Err("segmented mode requires explicit publication store".into());
        }
        #[cfg(all(unix, feature = "experimental-segmented-publication-host"))]
        if segmented_new_tasks && !directory.exists() {
            use std::os::unix::fs::DirBuilderExt;
            // Explicit store only: create one private appdata leaf, never chmod
            // an existing profile or recursively alter trusted ancestors.
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(directory)
                .map_err(|_| "private explicit store create failed")?;
        }
        use crate::persistence::{Persistence, StartupSnapshot};
        #[allow(unused_mut)]
        let (mut persistence, startup) = match mode {
            StartupMode::Legacy => {
                let (p, tasks) = Persistence::open(directory)?;
                (p, StartupSnapshot::Legacy(tasks))
            }
            StartupMode::ExplicitPublicationStore { legacy_directory } => {
                #[cfg(not(unix))]
                {
                    let _ = legacy_directory;
                    return Err("UnsupportedPlatform".into());
                }
                #[cfg(all(unix, not(feature = "experimental-publication-unix")))]
                {
                    let _ = legacy_directory;
                    return Err("FeatureDisabled".into());
                }
                #[cfg(all(unix, feature = "experimental-publication-unix"))]
                {
                    Persistence::open_publication(directory, &legacy_directory)?
                }
            }
        };
        #[cfg(not(all(unix, feature = "experimental-publication-unix")))]
        let StartupSnapshot::Legacy(saved) = startup;
        #[cfg(all(unix, feature = "experimental-publication-unix"))]
        let saved = match startup {
            StartupSnapshot::Legacy(tasks) => tasks,
            #[cfg(all(unix, feature = "experimental-publication-unix"))]
            StartupSnapshot::Publication(snapshot) => {
                if snapshot.revision != persistence.revision {
                    return Err("publication startup revision differs".into());
                }
                persistence.recover_publication_host()?
            }
        };
        #[cfg(all(unix, feature = "experimental-segmented-publication-host"))]
        let segmented_owner = if segmented_new_tasks {
            Some(publication_host::SegmentedOwner::open(directory)?)
        } else {
            None
        };
        let publication = persistence.is_publication();
        let mut scheduler = Scheduler::new(transfer_limits(5)).unwrap();
        let mut records = HashMap::new();
        let mut restored = Vec::new();
        for mut task in saved {
            if let Some(retry) = &mut task.retry {
                if let Some(reservation) = &mut retry.reservation {
                    reservation.status = task_store::RetryReservationStatus::Suspended;
                }
                if matches!(
                    task.state,
                    task_store::TaskState::Completed
                        | task_store::TaskState::Failed
                        | task_store::TaskState::Cancelled
                ) || task.desired_control == task_store::DesiredControl::Cancel
                {
                    retry.reservation = None;
                }
            }
            let source = match &task.source {
                task_store::StoredSource::PublicUrl(raw)
                    if crate::persistence::is_public_source(raw) =>
                {
                    raw.clone()
                }
                _ => "authorization-required".into(),
            };
            // Public bio-archive URLs are persisted in task-store and stay bound across restarts
            // for both Direct and Accelerated modes; Accelerated tasks lazily re-acquire a fresh
            // live route & billing grant only when the user explicitly clicks Resume or Retry.
            let authorized = source != "authorization-required";
            let host = url::Url::parse(&source)
                .ok()
                .and_then(|u| u.host_str().map(str::to_owned))
                .unwrap_or_else(|| "authorization-required".into());
            let key = TaskKey {
                id: task.id.clone(),
                generation: task.generation,
            };
            let state = if !matches!(
                task.state,
                task_store::TaskState::Completed
                    | task_store::TaskState::Failed
                    | task_store::TaskState::Cancelled
            ) && task.desired_control == task_store::DesiredControl::Cancel
            {
                TaskState::Cancelled
            } else {
                core_state(&task.state)
            };
            restored.push(scheduler::PersistedTask {
                key: key.clone(),
                file: FileSnapshot {
                    source: source.clone(),
                    host,
                    destination: task
                        .destination
                        .to_str()
                        .ok_or("invalid stored destination")?
                        .into(),
                    expected_bytes: task.expected_size,
                    expected_md5: task.expected_md5.clone(),
                },
                state,
                network_bytes: task.received_network_bytes,
                error: if state == TaskState::Failed {
                    task.last_error.clone()
                } else {
                    None
                },
            });
            let directory = task
                .destination
                .parent()
                .ok_or("invalid stored destination")?
                .to_owned();
            let name = task
                .destination
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or("invalid stored name")?
                .to_owned();
            records.insert(
                TaskKey {
                    id: key.id,
                    generation: key
                        .generation
                        .checked_add(1)
                        .ok_or("generation exhausted")?,
                },
                Record {
                    managed: None,
                    settlement: task.settlement,
                    request: SubmitRequest {
                        billing_exempt: is_official_free_asset_url(&source),
                        url: source,
                        directory,
                        folder: None,
                        name,
                        size: task.expected_size,
                        md5: task.expected_md5,
                        network_mode: match task.network_mode {
                            task_store::NetworkMode::Direct => NetworkMode::Direct,
                            task_store::NetworkMode::Accelerated => NetworkMode::Accelerated,
                        },
                    },
                    coverage: task.coverage_bytes,
                    total: task.observed_total.or(task.expected_size),
                    history_mismatch: false,
                    verified: publication
                        && matches!(
                            task.verification,
                            task_store::Verification::Md5Verified { .. }
                        ),
                    attempt: 0,
                    attempt_received: 0,
                    rate: HostRate::default(),
                    error_detail: None,
                    token: None,
                    last_emit: None,
                    staging_phase: None,
                    source: task.source,
                    authorized,
                    retry: task.retry,
                },
            );
        }
        scheduler
            .restore_snapshot(scheduler::PersistenceSnapshot {
                schema_version: scheduler::SNAPSHOT_SCHEMA_VERSION,
                last_sequence: 0,
                tasks: restored,
            })
            .map_err(|_| "invalid recovery snapshot")?;
        scheduler.drain_events();
        let mut state = State {
            segmented_new_tasks,
            #[cfg(test)]
            retry_commits: Vec::new(),
            records,
            persistence: Some(persistence),
            fault: false,
            dirty: false,
            pending: Vec::new(),
            timers: HashMap::new(),
            last_flush: Instant::now(),
        };
        let candidate = state.records.clone();
        commit_candidate(&mut state, &scheduler, &candidate)?;
        #[cfg(test)]
        let trace_id = retry_attribution::id();
        #[cfg(test)]
        retry_attribution::event(format!(
            "service={trace_id} stage=open records={} timers={}",
            state.records.len(),
            state.timers.len()
        ));
        Ok(Arc::new(Self {
            repair_profile: Some(directory.to_owned()),
            staging_dir: Mutex::new(None),
            staging_delivery_locks: Mutex::new(HashMap::new()),
            staging_reserved: Mutex::new(HashMap::new()),
            #[cfg(all(unix, feature = "experimental-segmented-publication-host"))]
            segmented_owner,
            route_owner: crate::managed_mihomo::RouteOwner::unavailable(),
            #[cfg(test)]
            trace_id,
            registry: Registry::Isolated(Mutex::new(scheduler)),
            state: Mutex::new(state),
            sink,
            #[cfg(test)]
            published_barrier: Mutex::new(None),
            #[cfg(test)]
            retry_oracle: Mutex::new(retry_invariant::Oracle::default()),
            #[cfg(test)]
            retry_due_gate: Mutex::new(None),
            #[cfg(test)]
            worker_threads: Mutex::new(Vec::new()),
            #[cfg(test)]
            retry_worker_tail: Mutex::new(None),
            #[cfg(test)]
            retry_timer_delivery: Mutex::new(None),
            #[cfg(test)]
            timer_threads: Mutex::new(Vec::new()),
        }))
    }
    fn require_legacy_execution(&self) -> Result<(), String> {
        if lock(&self.state)
            .persistence
            .as_ref()
            .is_some_and(|p| p.is_publication())
        {
            Err("PublicationNotEnabled: resume/retry requires offline recovery; experiment admits fresh Direct tasks only".into())
        } else {
            Ok(())
        }
    }
    pub fn set_staging_dir(&self, dir: Option<PathBuf>) {
        *lock(&self.staging_dir) = dir;
    }
    fn active_staging_dir(&self) -> Option<PathBuf> {
        lock(&self.staging_dir)
            .clone()
            .filter(|p| p.is_absolute() && p.is_dir())
    }
    fn volume_delivery_lock(&self, final_dest: &std::path::Path) -> Arc<tokio::sync::Mutex<()>> {
        let key = crate::storage::delivery_lock_key_for_path(final_dest);
        let mut map = lock(&self.staging_delivery_locks);
        map.entry(key)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }
    fn reserve_staging_space(
        self: &Arc<Self>,
        task_id: &str,
        stage_root: &std::path::Path,
        work_dest: &std::path::Path,
        expected_size: Option<u64>,
    ) -> Result<StagingReservationGuard, String> {
        const SAFETY_MARGIN_BYTES: u64 = 64 * 1024 * 1024;
        let existing_bytes = std::fs::metadata(work_dest).map(|m| m.len()).unwrap_or(0);
        let needed = expected_size
            .unwrap_or(0)
            .saturating_sub(existing_bytes);
        if needed > 0 {
            let mut map = lock(&self.staging_reserved);
            let already_reserved: u64 = map
                .iter()
                .filter(|(k, _)| k.as_str() != task_id)
                .map(|(_, &v)| v)
                .sum();
            if let Ok(avail) = fs2::available_space(stage_root) {
                let effective_avail = avail.saturating_sub(already_reserved);
                if effective_avail < needed.saturating_add(SAFETY_MARGIN_BYTES) {
                    return Err(format!(
                        "中转目录剩余空间不足（本文件仍需 {:.2} GB，扣除其他进行中任务预留后可用 {:.2} GB），请释放中转盘空间或更换中转目录后重试",
                        (needed as f64) / 1_073_741_824.0,
                        (effective_avail as f64) / 1_073_741_824.0
                    ));
                }
            }
            map.insert(task_id.to_string(), needed);
        }
        Ok(StagingReservationGuard {
            service: Arc::clone(self),
            task_id: task_id.to_string(),
        })
    }
    fn set_staging_phase(&self, lease: &WorkerLease, phase: Option<&'static str>) {
        let snapshot = {
            let mut state = lock(&self.state);
            let mut scheduler = lock(self.registry.get());
            let fault = state.fault;
            let Some(record) = state.records.get_mut(&lease.key) else {
                return;
            };
            if record.attempt != lease.attempt {
                return;
            }
            if record.staging_phase == phase {
                return;
            }
            record.staging_phase = phase;
            let now = rate_now();
            let Ok(task) = scheduler.task(&lease.key) else {
                return;
            };
            let s = dto(&task, record, fault, now);
            scheduler.drain_events();
            s
        };
        self.emit(snapshot);
    }
    async fn publish_staged_file_serialized(
        self: &Arc<Self>,
        lease: &WorkerLease,
        staged_file: PathBuf,
        final_dest: PathBuf,
        stage_dir: PathBuf,
        token: CancellationToken,
    ) -> Result<(), String> {
        if token.is_cancelled() {
            return Err("transfer cancelled".into());
        }
        self.set_staging_phase(lease, Some("staging_waiting"));
        let vol_lock = self.volume_delivery_lock(&final_dest);
        let _guard = loop {
            if token.is_cancelled() {
                self.set_staging_phase(lease, None);
                return Err("transfer cancelled".into());
            }
            match tokio::time::timeout(std::time::Duration::from_millis(150), vol_lock.lock()).await
            {
                Ok(guard) => break guard,
                Err(_) => continue,
            }
        };
        self.set_staging_phase(lease, Some("staging_copying"));
        let token_for_copy = token.clone();
        let copy_res = tokio::task::spawn_blocking(move || {
            publish_staged_file(&staged_file, &final_dest, &stage_dir, Some(&token_for_copy))
        })
        .await
        .map_err(|_| "中转顺序搬运线程异常终止，原中转文件已保留".to_string())?;
        self.set_staging_phase(lease, None);
        copy_res
    }
    pub fn set_max_running(self: &Arc<Self>, maximum: usize) -> Result<(), String> {
        {
            let _state = lock(&self.state);
            lock(self.registry.get())
                .set_limits(transfer_limits(maximum))
                .map_err(|e| e.to_string())?;
        }
        self.pump();
        Ok(())
    }
    /// Validation is lexical, no HTTP/await, no filesystem scanning. Entire batch
    /// validated before acceptance. Workers perform directory and no-clobber checks.
    pub fn submit(
        self: &Arc<Self>,
        requests: Vec<SubmitRequest>,
    ) -> Result<Vec<TaskSnapshotDto>, String> {
        #[cfg(all(unix, feature = "experimental-publication-unix"))]
        if self.is_publication()
            && requests
                .iter()
                .any(|r| !matches!(r.network_mode, NetworkMode::Direct))
        {
            return Err("publication experiment supports explicit Direct only".into());
        }
        if lock(&self.state).segmented_new_tasks
            && requests
                .iter()
                .any(|r| r.size.is_none_or(|n| n < 16 * 1024 * 1024))
        {
            return Err(
                "SegmentedTwo requires a known size of at least 16 MiB; no single-stream fallback"
                    .into(),
            );
        }
        let files: Vec<_> = requests.iter().map(validate).collect::<Result<_, _>>()?;
        let mut batch_destinations = std::collections::HashSet::with_capacity(files.len());
        for (request, file) in requests.iter().zip(&files) {
            if !batch_destinations.insert(destination_conflict_key(&file.destination)) {
                return Err(format!(
                    "同一批次包含重复保存路径（{}），请取消重复项或修改保存文件名",
                    request.name
                ));
            }
        }
        let accepted = {
            let mut state = lock(&self.state);
            let mut scheduler = lock(self.registry.get());
            if state.fault {
                return Err("persistence fault; retry persistence first".into());
            }
            let existing_tasks = scheduler.tasks();
            for (request, file) in requests.iter().zip(&files) {
                if let Some(conflict) =
                    active_destination_conflict(&existing_tasks, &file.destination, None)
                {
                    return Err(format!(
                        "「{}」已在传输列表中（{}），请直接在传输列表中继续或取消后再重新下载",
                        request.name,
                        active_state_label(conflict.state)
                    ));
                }
            }
            let mut candidate = scheduler.clone();
            let mut records = state.records.clone();
            let mut accepted = Vec::new();
            let now = rate_now();
            for (request, file) in requests.into_iter().zip(files) {
                let key = candidate
                    .prepare(uuid::Uuid::new_v4().to_string(), file)
                    .map_err(|e| e.to_string())?;
                let total = request.size;
                records.insert(
                    key.clone(),
                    Record {
                        managed: if matches!(request.network_mode, NetworkMode::Accelerated) {
                            let (route, binding, account) =
                                self.route_owner.task_grant().map_err(str::to_owned)?;
                            let billing_exempt = request.billing_exempt
                                && is_official_free_asset_url(&request.url);
                            Some(Arc::new(ManagedTask {
                                route,
                                account,
                                binding,
                                billing_exempt,
                                attempted: std::sync::atomic::AtomicBool::new(false),
                            }))
                        } else {
                            None
                        },
                        settlement: None,
                        source: crate::persistence::classify_source(&request.url),
                        authorized: true,
                        // Accelerated billing/route renewal is not integrated yet.
                        // Fail closed rather than automatically spending on proxy retries.
                        retry: if !state
                            .persistence
                            .as_ref()
                            .is_some_and(|p| p.is_publication())
                            && matches!(request.network_mode, NetworkMode::Direct)
                        {
                            Some(crate::retries::initial())
                        } else {
                            None
                        },
                        request,
                        coverage: 0,
                        total,
                        history_mismatch: false,
                        verified: false,
                        attempt: 0,
                        attempt_received: 0,
                        rate: HostRate::default(),
                        error_detail: None,
                        token: None,
                        last_emit: None,
                        staging_phase: None,
                    },
                );
                candidate.queue(&key).map_err(|e| e.to_string())?;
                accepted.push(dto(
                    &candidate.task(&key).unwrap(),
                    records.get_mut(&key).unwrap(),
                    false,
                    now,
                ));
            }
            candidate.drain_events();
            commit_candidate(&mut state, &candidate, &records)?;
            *scheduler = candidate;
            state.records = records;
            for snapshot in &mut accepted {
                stamp(snapshot, &state, true);
            }
            accepted
        };
        for s in &accepted {
            self.emit(s.clone());
        }
        self.pump();
        Ok(accepted)
    }
    // Task IDs are generated by the scheduler. Hints contain digests only, never source URLs.
    pub(crate) fn record_repair_hint(&self, id: &str, kind: &str, value: &str) {
        if let Some(dir) = &self.repair_profile {
            let path = dir.join(format!("repair-{id}.{kind}"));
            use std::io::Write;
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(path)
            {
                let _ = f.write_all(value.as_bytes());
            }
        }
    }
    pub(crate) fn repair_input(
        &self,
        key: &TaskKeyDto,
    ) -> Result<crate::fastq_repair::Input, String> {
        let state = lock(&self.state);
        let k = TaskKey::from(key);
        let r = state.records.get(&k).ok_or("任务已变更")?;
        let task = lock(self.registry.get())
            .task(&k)
            .map_err(|_| "任务已变更")?;
        if task.state != TaskState::Completed {
            return Err("仅支持已完成的任务进行校验与修复".into());
        }
        let hint = |kind: &str, len: usize| {
            self.repair_profile
                .as_ref()
                .and_then(|p| {
                    std::fs::read_to_string(p.join(format!("repair-{}.{kind}", key.id))).ok()
                })
                .filter(|v| v.len() == len && v.bytes().all(|b| b.is_ascii_hexdigit()))
        };
        let proxy_url = if matches!(r.request.network_mode, NetworkMode::Accelerated) {
            self.route_owner().active_proxy_url()
        } else {
            None
        };
        let has_url = !r.request.url.trim().is_empty()
            && (r.request.url.starts_with("http://") || r.request.url.starts_with("https://"));
        Ok(crate::fastq_repair::Input {
            path: PathBuf::from(task.file.destination),
            url: has_url.then(|| r.request.url.clone()),
            proxy_url,
            size: r.request.size.or_else(|| (r.coverage > 0).then_some(r.coverage)),
            md5: r.request.md5.clone().or_else(|| hint("md5", 32)),
            tag_hash: hint("etag", 64),
        })
    }
    pub fn forget_history(&self, epoch: &str, keys: &[TaskKeyDto]) -> Result<(), String> {
        let _ = self.forget_history_with_files(epoch, keys, false)?;
        Ok(())
    }

    pub fn forget_history_with_files(
        &self,
        epoch: &str,
        keys: &[TaskKeyDto],
        delete_files: bool,
    ) -> Result<ForgetHistoryFilesDto, String> {
        self.require_legacy_execution()?;
        if epoch != process_epoch() || keys.is_empty() { return Err("任务身份已变更".into()); }
        let mut state = lock(&self.state);
        if state.fault || !state.pending.is_empty() { return Err("任务存储尚未就绪".into()); }
        let mut scheduler = lock(self.registry.get());
        let mut candidate = scheduler.clone();
        let mut records = state.records.clone();
        let mut destinations = Vec::new();
        for dto in keys {
            let key = TaskKey::from(dto);
            let _r = records.get(&key).ok_or("记录已变更")?;
            if state.timers.contains_key(&key) {
                return Err("存在仍在调度的任务，请先取消后再清理".into());
            }
            if delete_files {
                if let Ok(task) = candidate.task(&key) {
                    destinations.push(task.file.destination.clone());
                }
            }
            candidate.forget_terminal(&key).map_err(|_| "只能清理已结束的任务记录")?;
            records.remove(&key);
        }
        commit_candidate(&mut state, &candidate, &records)?;
        *scheduler = candidate;
        state.records = records;
        drop(scheduler);
        drop(state);

        let mut report = ForgetHistoryFilesDto {
            removed_records: keys.len(),
            deleted_files: 0,
            missing_files: 0,
            failed_files: Vec::new(),
        };
        if !delete_files {
            return Ok(report);
        }
        let mut seen_paths = std::collections::BTreeSet::new();
        for dest in destinations {
            let path = std::path::PathBuf::from(&dest);
            if !path.is_absolute() || !seen_paths.insert(path.clone()) {
                continue;
            }
            match std::fs::symlink_metadata(&path) {
                Ok(meta) => {
                    if meta.is_file() || meta.file_type().is_symlink() {
                        match std::fs::remove_file(&path) {
                            Ok(()) => report.deleted_files += 1,
                            Err(e) => report.failed_files.push(format!("{}: {e}", path.display())),
                        }
                    } else {
                        report.failed_files.push(format!("跳过非普通文件: {}", path.display()));
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    report.missing_files += 1;
                }
                Err(e) => {
                    report.failed_files.push(format!("{}: {e}", path.display()));
                }
            }
            // Remove sibling transfer temporary/metadata files strictly matching `<filename>.<suffix>`
            if let (Some(parent), Some(fname)) = (path.parent(), path.file_name().and_then(|s| s.to_str())) {
                if let Ok(entries) = std::fs::read_dir(parent) {
                    let prefix = format!("{fname}.");
                    for entry in entries.flatten() {
                        let name = entry.file_name();
                        let Some(name_str) = name.to_str() else { continue };
                        let Some(suffix) = name_str.strip_prefix(&prefix) else { continue };
                        let is_temp = matches!(
                            suffix,
                            "part" | "aria2" | "resume" | "segmeta" | "lock"
                        ) || suffix.starts_with("http-transfer.")
                            || suffix.starts_with("segpart")
                            || suffix.starts_with("biodl-repair");
                        if !is_temp {
                            continue;
                        }
                        let sibling = entry.path();
                        if let Ok(sm) = std::fs::symlink_metadata(&sibling) {
                            if sm.is_file() || sm.file_type().is_symlink() {
                                let _ = std::fs::remove_file(&sibling);
                            }
                        }
                    }
                }
            }
        }
        Ok(report)
    }

    pub fn redownload_mismatch(self: &Arc<Self>, epoch: &str, dto: &TaskKeyDto) -> Result<TaskSnapshotDto, String> {
        self.require_legacy_execution()?;
        if process_epoch() != epoch { return Err("任务所属进程已变更".into()); }
        let key = TaskKey::from(dto);
        let request = {
            let mut state = lock(&self.state);
            let scheduler = lock(self.registry.get());
            let original = scheduler.task(&key).map_err(|_| "任务已变更")?;
            let r = state.records.get_mut(&key).ok_or("缺少原任务记录")?;
            if original.state != TaskState::Completed || !r.history_mismatch || !eligible_redownload(r) {
                return Err("仅支持已确认 MD5 不符、仍获授权并保有完整原来源的直连任务。其他任务请从下载中心重新提交。".into());
            }
            let mut req = r.request.clone();
            req.directory = std::path::Path::new(&original.file.destination).parent().ok_or("下载目录不可用")?.to_owned();
            req.folder = Some(format!("redownload-{}", uuid::Uuid::new_v4()));
            r.history_mismatch = false;
            req
        };
        match self.submit(vec![request]) {
            Ok(mut tasks) => Ok(tasks.remove(0)),
            Err(error) => {
                if let Some(r) = lock(&self.state).records.get_mut(&key) { r.history_mismatch = true; }
                Err(error)
            }
        }
    }

    pub fn verify_history_md5(&self, epoch: &str, dto: &TaskKeyDto, token: Option<&str>) -> Result<&'static str, String> {
        use md5::{Digest, Md5};
        let task = self.snapshot(dto)?;
        if task.process_epoch != epoch || task.state != "completed" { return Err("仅支持已完成任务".into()); }
        let key = TaskKey::from(dto);
        let expected = lock(&self.state)
            .records
            .get(&key)
            .and_then(|r| r.request.md5.clone())
            .or_else(|| {
                self.repair_profile
                    .as_ref()
                    .and_then(|p| std::fs::read_to_string(p.join(format!("repair-{}.md5", dto.id))).ok())
                    .map(|v| v.trim().to_owned())
            });
        let Some(expected) = expected.filter(|v| v.len()==32 && v.bytes().all(|b| b.is_ascii_hexdigit())) else { return Ok("no_reference"); };
        let path = std::path::Path::new(&task.destination);
        let before = std::fs::symlink_metadata(path).map_err(|_| "无法读取文件")?;
        if !before.is_file() || !path.is_absolute() { return Err("只支持任务的本地普通文件".into()); }
        let mut file = std::fs::File::open(path).map_err(|_| "无法打开文件")?;
        let mut digest = Md5::new();
        use std::io::Read;
        let mut buffer = vec![0; 256 * 1024];
        let mut n = 0u64;
        loop {
            if token.is_some_and(|t| lock(&HISTORY_SCAN).as_deref() != Some(t)) { return Ok("stopped"); }
            let count = file.read(&mut buffer).map_err(|_| "无法完成文件读取")?;
            if count == 0 { break; }
            digest.update(&buffer[..count]);
            n += count as u64;
        }
        let after = std::fs::symlink_metadata(path).map_err(|_| "文件已变更")?;
        if !after.is_file() || before.modified().ok() != after.modified().ok() || before.len()!=n || after.len()!=n { return Err("读取期间文件已变更".into()); }
        let matches = format!("{:x}", digest.finalize()).eq_ignore_ascii_case(&expected);
        let mut state = lock(&self.state);
        if state.fault { return Err("存储异常".into()); }
        let scheduler = lock(self.registry.get());
        if scheduler.task(&key).map_err(|_| "记录已变更")?.state != TaskState::Completed {return Err("记录已变更".into());}
        let mut records = state.records.clone();
        let r = records.get_mut(&key).ok_or("记录已变更")?;
        r.history_mismatch = !matches;
        if r.verified != matches {
            r.verified = matches;
            commit_candidate(&mut state, &scheduler, &records)?;
        }
        state.records = records;
        Ok(if matches { "match" } else { "mismatch" })
    }
    pub fn summary(&self) -> serde_json::Value {
        let state = lock(&self.state);
        let scheduler = lock(self.registry.get());
        serde_json::json!({"running": scheduler.running_count(), "maxRunning": scheduler.limits().max_running, "perHost": scheduler.limits().per_host, "readyForDownloads": !state.fault, "persistenceFault": state.fault})
    }
    pub fn snapshots(&self) -> Vec<TaskSnapshotDto> {
        self.list_transfer_snapshot().tasks
    }
    /// Sample the complete envelope in one state/registry lock interval, using
    /// the same process-local identity as individual task snapshots and events.
    pub fn list_transfer_snapshot(&self) -> TransferSnapshotDto {
        let mut state = lock(&self.state);
        let scheduler = lock(self.registry.get());
        let now = rate_now();
        let fault = state.fault;
        let mut tasks = Vec::new();
        for task in scheduler.tasks() {
            if let Some(r) = state.records.get_mut(&task.key) {
                let mut d = dto(&task, r, fault, now);
                stamp(&mut d, &state, !state.dirty);
                tasks.push(d);
            }
        }
        TransferSnapshotDto {
            process_epoch: process_epoch().to_owned(),
            tasks,
        }
    }
    pub fn snapshot(&self, key: &TaskKeyDto) -> Result<TaskSnapshotDto, String> {
        let key = TaskKey::from(key);
        let mut state = lock(&self.state);
        let scheduler = lock(self.registry.get());
        let task = scheduler.task(&key).map_err(|e| e.to_string())?;
        let now = rate_now();
        let fault = state.fault;
        let mut snapshot = dto(
            &task,
            state.records.get_mut(&key).ok_or("unknown service task")?,
            fault,
            now,
        );
        stamp(&mut snapshot, &state, !state.dirty);
        Ok(snapshot)
    }
    /// URL-only explicit restoration; immutable metadata stays with the owner.
    /// No network, no resume, and no relaxation of authorize's exact identity CAS.
    pub fn reauthorize_source(
        self: &Arc<Self>,
        key: &TaskKeyDto,
        url: String,
    ) -> Result<(), String> {
        self.require_legacy_execution()?;
        let mut request = {
            let state = lock(&self.state);
            let record = state
                .records
                .get(&TaskKey::from(key))
                .ok_or("source authorization rejected; original files retained")?;
            record.request.clone()
        };
        request.url = url;
        self.authorize(key, request).map_err(|_| {
            "source authorization rejected; provide exact original URL; original files retained"
                .into()
        })
    }
    /// Explicitly re-supply the exact original source/route in memory. Does not resume.
    pub fn authorize(
        self: &Arc<Self>,
        key: &TaskKeyDto,
        request: SubmitRequest,
    ) -> Result<(), String> {
        #[cfg(test)]
        let _trace = retry_attribution::Span::new(format!(
            "service={} authorize task={} generation={} {}",
            self.trace_id,
            key.id,
            key.generation,
            retry_attribution::endpoint(&request.url)
        ));
        let file = validate(&request)?;
        let key = TaskKey::from(key);
        let mut state = lock(&self.state);
        if state.fault {
            return Err("persistence fault".into());
        }
        let scheduler = lock(self.registry.get());
        let task = scheduler.task(&key).map_err(|e| e.to_string())?;
        if !matches!(
            task.state,
            TaskState::Paused | TaskState::Failed | TaskState::Cancelled
        ) {
            return Err("authorization requires paused, failed or cancelled task".into());
        }
        let mut records = state.records.clone();
        let record = records.get_mut(&key).ok_or("unknown service task")?;
        if crate::persistence::classify_source(&request.url) != record.source
            || file.destination != task.file.destination
            || request.size != record.request.size
            || request.md5 != record.request.md5
            || matches!(request.network_mode, NetworkMode::Direct)
                != matches!(record.request.network_mode, NetworkMode::Direct)
        {
            return Err(
                "authorization must match original source, destination and route mode".into(),
            );
        }
        record.request = request;
        record.authorized = true;
        commit_candidate(&mut state, &scheduler, &records)?;
        state.records = records;
        Ok(())
    }
    pub fn pause(self: &Arc<Self>, key: &TaskKeyDto) -> Result<TaskSnapshotDto, String> {
        self.control(key, ControlRequest::Pause)
    }
    pub fn cancel(self: &Arc<Self>, key: &TaskKeyDto) -> Result<TaskSnapshotDto, String> {
        self.control(key, ControlRequest::Cancel)
    }
    pub fn resume(self: &Arc<Self>, key: &TaskKeyDto) -> Result<TaskSnapshotDto, String> {
        #[cfg(test)]
        let _trace = retry_attribution::Span::new(format!(
            "service={} resume task={} generation={}",
            self.trace_id, key.id, key.generation
        ));
        self.require_legacy_execution()?;
        self.control(key, ControlRequest::Continue)
    }
    fn control(
        self: &Arc<Self>,
        key: &TaskKeyDto,
        action: ControlRequest,
    ) -> Result<TaskSnapshotDto, String> {
        let k = TaskKey::from(key);
        let snapshot = {
            let mut state = lock(&self.state);
            if state.fault {
                return Err("persistence fault; retry persistence first".into());
            }
            let mut live = lock(self.registry.get());
            let mut candidate = live.clone();
            let record = state.records.get(&k).ok_or("unknown service task")?;
            if candidate.task(&k).map_err(|e| e.to_string())?.state == TaskState::Completed {
                return Err("already completed; published file is unchanged".into());
            }
            if action == ControlRequest::Continue && !record.authorized {
                return Err("source or proxy requires explicit renewed authorization".into());
            }
            let mut records = state.records.clone();
            let record = records.get_mut(&k).unwrap();
            if action == ControlRequest::Continue
                && record.retry.as_ref().is_some_and(|r| {
                    r.reservation.is_none()
                        && r.last_failure == Some(task_store::SafeFailureCode::WaitBudget)
                })
            {
                return Err(
                    "retry deferred beyond budget; no automatic timer or early resume".into(),
                );
            }
            let reservation = record.retry.as_mut().and_then(|r| r.reservation.as_mut());
            match action {
                ControlRequest::Pause => {
                    candidate.pause(&k).map_err(|e| e.to_string())?;
                    if let Some(reservation) = reservation {
                        reservation.status = task_store::RetryReservationStatus::Suspended;
                    }
                }
                ControlRequest::Cancel => {
                    candidate.cancel(&k).map_err(|e| e.to_string())?;
                    if let Some(retry) = &mut record.retry {
                        retry.reservation = None;
                    }
                }
                ControlRequest::Continue => {
                    if candidate.task(&k).map_err(|e| e.to_string())?.state
                        == TaskState::RetryWaiting
                    {
                        return Err("retry delay is still active".into());
                    }
                    // Refresh live accelerator route & account grant on explicit resume (e.g. after restart).
                    if matches!(record.request.network_mode, NetworkMode::Accelerated) {
                        let (route, binding, account) =
                            self.route_owner.task_grant().map_err(str::to_owned)?;
                        let billing_exempt = record.request.billing_exempt
                            && is_official_free_asset_url(&record.request.url);
                        record.managed = Some(Arc::new(ManagedTask {
                            route,
                            account,
                            binding,
                            billing_exempt,
                            attempted: std::sync::atomic::AtomicBool::new(false),
                        }));
                    }
                    if let Some(reservation) = reservation {
                        if reservation.status == task_store::RetryReservationStatus::Suspended {
                            candidate.wait_retry(&k).map_err(|e| e.to_string())?;
                            reservation.status = task_store::RetryReservationStatus::Waiting;
                            reservation.reservation_id = uuid::Uuid::new_v4().to_string();
                            reservation.not_before_unix_ms =
                                crate::retries::deadline(reservation.delay_ms)?;
                        } else {
                            candidate.resume(&k).map_err(|e| e.to_string())?;
                        }
                    } else {
                        candidate.resume(&k).map_err(|e| e.to_string())?;
                    }
                }
            }
            for task in candidate.tasks() {
                if let Some(record) = records.get_mut(&task.key) {
                    retain_error_detail(&task, record);
                }
            }
            candidate.drain_events();
            commit_candidate(&mut state, &candidate, &records)?;
            *live = candidate;
            state.records = records;
            let record = state.records.get_mut(&k).unwrap();
            if action != ControlRequest::Continue {
                if let Some(token) = &record.token {
                    token.cancel();
                }
            }
            let mut snapshot = dto(&live.task(&k).unwrap(), record, false, rate_now());
            stamp(&mut snapshot, &state, true);
            snapshot
        };
        self.emit(snapshot.clone());
        self.sync_retry_timers();
        self.pump();
        Ok(snapshot)
    }
    pub fn capture_cancel_snapshot(&self) -> Vec<TaskKeyDto> {
        let _state = lock(&self.state);
        lock(self.registry.get())
            .capture_cancel_snapshot()
            .keys
            .iter()
            .map(TaskKeyDto::from)
            .collect()
    }
    /// Cancels only supplied exact identities, never a fresh scan of current tasks.
    pub fn cancel_snapshot(self: &Arc<Self>, keys: Vec<TaskKeyDto>) -> Result<(), String> {
        let snapshots = {
            let mut state = lock(&self.state);
            if state.fault {
                return Err("persistence fault".into());
            }
            let mut live = lock(self.registry.get());
            let mut candidate = live.clone();
            for key in &keys {
                candidate
                    .cancel(&TaskKey::from(key))
                    .map_err(|e| e.to_string())?;
            }
            let mut records = state.records.clone();
            for key in &keys {
                if let Some(retry) = records
                    .get_mut(&TaskKey::from(key))
                    .and_then(|r| r.retry.as_mut())
                {
                    retry.reservation = None;
                }
            }
            for task in candidate.tasks() {
                if let Some(record) = records.get_mut(&task.key) {
                    retain_error_detail(&task, record);
                }
            }
            candidate.drain_events();
            commit_candidate(&mut state, &candidate, &records)?;
            *live = candidate;
            state.records = records;
            let now = rate_now();
            let mut snapshots = Vec::new();
            for key in &keys {
                let key = TaskKey::from(key);
                if let Some(r) = state.records.get_mut(&key) {
                    if let Some(t) = &r.token {
                        t.cancel();
                    }
                    let mut snapshot = dto(&live.task(&key).unwrap(), r, false, now);
                    stamp(&mut snapshot, &state, true);
                    snapshots.push(snapshot);
                }
            }
            snapshots
        };
        for snapshot in snapshots {
            self.emit(snapshot);
        }
        self.sync_retry_timers();
        self.pump();
        Ok(())
    }
    pub fn snapshot_settled(&self, keys: &[TaskKeyDto]) -> bool {
        let _state = lock(&self.state);
        lock(self.registry.get()).snapshot_settled(&CancelSnapshot {
            keys: keys.iter().map(TaskKey::from).collect(),
        })
    }
    /// Explicit retry only. Old generation remains stale; no infinite retry loop.
    pub fn retry(self: &Arc<Self>, key: &TaskKeyDto) -> Result<TaskSnapshotDto, String> {
        self.require_legacy_execution()?;
        let old = TaskKey::from(key);
        let result = {
            let mut state = lock(&self.state);
            let mut scheduler = lock(self.registry.get());
            if state.fault {
                return Err("persistence fault".into());
            }
            let mut candidate = scheduler.clone();
            let mut records = state.records.clone();
            if !records.get(&old).ok_or("unknown service task")?.authorized {
                return Err("source or proxy requires authorization".into());
            }
            let previous = candidate.task(&old).map_err(|e| e.to_string())?;
            if !matches!(previous.state, TaskState::Failed | TaskState::Cancelled) {
                return Err("only failed/cancelled tasks can retry".into());
            }
            let existing_tasks = candidate.tasks();
            if let Some(conflict) = active_destination_conflict(
                &existing_tasks,
                &previous.file.destination,
                Some(&old.id),
            ) {
                return Err(format!(
                    "该保存路径已有未完成任务（{}），请先在传输列表中处理现有任务",
                    active_state_label(conflict.state)
                ));
            }
            let request = state
                .records
                .get(&old)
                .ok_or("unknown service task")?
                .request
                .clone();
            let new = candidate
                .prepare(old.id.clone(), previous.file)
                .map_err(|e| e.to_string())?;
            let retry = crate::retries::manual(records[&old].retry.clone())?;
            let total = request.size;
            let prior = records.remove(&old).ok_or("unknown service task")?;
            let managed = if matches!(request.network_mode, NetworkMode::Accelerated) {
                let (route, binding, account) =
                    self.route_owner.task_grant().map_err(str::to_owned)?;
                let billing_exempt =
                    request.billing_exempt && is_official_free_asset_url(&request.url);
                Some(Arc::new(ManagedTask {
                    route,
                    account,
                    binding,
                    billing_exempt,
                    attempted: std::sync::atomic::AtomicBool::new(false),
                }))
            } else {
                prior.managed
            };
            records.insert(
                new.clone(),
                Record {
                    managed,
                    settlement: prior.settlement,
                    source: crate::persistence::classify_source(&request.url),
                    authorized: true,
                    retry,
                    request,
                    coverage: 0,
                    total,
                    history_mismatch: false,
                    verified: false,
                    attempt: 0,
                    attempt_received: 0,
                    rate: HostRate::default(),
                    error_detail: None,
                    token: None,
                    last_emit: None,
                    staging_phase: None,
                },
            );
            candidate.queue(&new).map_err(|e| e.to_string())?;
            let mut result = dto(
                &candidate.task(&new).unwrap(),
                records.get_mut(&new).unwrap(),
                false,
                rate_now(),
            );
            candidate.drain_events();
            commit_candidate(&mut state, &candidate, &records)?;
            *scheduler = candidate;
            state.records = records;
            stamp(&mut result, &state, true);
            result
        };
        self.emit(result.clone());
        self.pump();
        Ok(result)
    }
    fn emit(&self, snapshot: TaskSnapshotDto) {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.sink.emit(snapshot)));
    }
    fn pump(self: &Arc<Self>) {
        let work = {
            let mut state = lock(&self.state);
            let mut scheduler = lock(self.registry.get());
            if state.fault {
                return;
            }
            let mut candidate = scheduler.clone();
            let mut records = state.records.clone();
            let work = candidate.dispatch_with_host_limit(effective_host_limit);
            if work.is_empty() {
                return;
            }
            let mut ready = Vec::new();
            for item in work {
                if let Some(r) = records.get_mut(&item.lease.key) {
                    if let Some(retry) = &mut r.retry {
                        retry.reservation = None;
                    }
                    let token = CancellationToken::new();
                    r.token = Some(token.clone());
                    r.attempt = item.lease.attempt;
                    r.attempt_received = 0;
                    r.error_detail = None;
                    r.rate.reset();
                    ready.push((item, r.request.clone(), token));
                } else {
                    let _ = candidate.worker_finished(
                        &item.lease,
                        WorkerOutcome::Failed("missing service metadata".into()),
                    );
                }
            }
            candidate.drain_events();
            if commit_candidate(&mut state, &candidate, &records).is_err() {
                return;
            }
            #[cfg(test)]
            if let Some(commit) = state.retry_commits.last() {
                let mut oracle = lock(&self.retry_oracle);
                for (item, _, _) in &ready {
                    oracle.admissions.push(retry_invariant::Admission {
                        service: self.trace_id,
                        lease: item.lease.clone(),
                        commit: commit.clone(),
                        consumed: state.records[&item.lease.key]
                            .retry
                            .as_ref()
                            .and_then(|r| r.reservation.clone()),
                        spawns: 0,
                        invokes: 0,
                    });
                }
            }
            *scheduler = candidate;
            state.records = records;
            ready
        };
        for (item, request, token) in work {
            if let Ok(s) = self.snapshot(&TaskKeyDto::from(&item.lease.key)) {
                self.emit(s);
            }
            let service = self.clone();
            let lease = item.lease.clone();
            #[cfg(test)]
            retry_attribution::lease(self, &lease, "worker_spawn");
            #[cfg(test)]
            retry_invariant::observe(self, &lease, false);
            // OS spawn returns an error rather than silently losing a reserved lease.
            let spawn = std::thread::Builder::new()
                .name("http-transfer".into())
                .spawn(move || {
                    if crate::file_protocol::matches(&request.url) {
                        let result = (|| -> Result<Option<u64>, String> {
                            let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|_| "无法准备下载目录")?;
                            runtime.block_on(prepare_directory(&request))?;
                            let url = url::Url::parse(&request.url).map_err(|_| "无效文件地址")?;
                            crate::file_protocol::download(&url, std::path::Path::new(&item.file.destination), &token, |p| service.progress(&lease, p))
                        })();
                        let outcome = match result {
                            Ok(Some(bytes)) => { service.completed(&lease, bytes, false); WorkerOutcome::Published }
                            Ok(None) => {
                                let _state = lock(&service.state);
                                if matches!(lock(service.registry.get()).worker_control(&lease), Ok(ControlRequest::Pause)) { WorkerOutcome::Paused } else { WorkerOutcome::Cancelled }
                            }
                            Err(error) => WorkerOutcome::Failed(error),
                        };
                        service.finish(&lease, outcome);
                        return;
                    }
                    if matches!(request.network_mode, NetworkMode::Accelerated) {
                        service.run_managed_worker(
                            &lease,
                            &request,
                            &token,
                            &item.file.destination,
                        );
                        return;
                    }
                    #[cfg(all(unix, feature = "experimental-publication-unix"))]
                    if service.is_publication() {
                        service.run_publication_worker(&lease, &request, &token);
                        return;
                    }
                    #[cfg(test)]
                    let _worker_trace = retry_attribution::Span::new(format!(
                        "service={} worker task={} generation={} attempt={}",
                        service.trace_id, lease.key.id, lease.key.generation, lease.attempt
                    ));
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        let runtime = tokio::runtime::Builder::new_current_thread()
                            .enable_all()
                            .build()
                            .map_err(|_| "worker runtime unavailable".to_string())?;
                        runtime.block_on(async {
                            prepare_directory(&request).await?;
                            let route = match &request.network_mode {
                                NetworkMode::Direct => NetworkRoute::Direct,
                                NetworkMode::Proxy { .. } | NetworkMode::Accelerated => {
                                    return Err("managed route authority required".to_string());
                                }
                            };
                            let downloader = Downloader::new(route)
                                .map_err(|_| "invalid network configuration".to_string())?;
                            let final_dest = PathBuf::from(&item.file.destination);
                            if let Some((bytes, md5_verified)) = existing_identical_file(
                                &final_dest,
                                request.size,
                                request.md5.as_deref(),
                            ) {
                                crate::diagnostics_log::record_task_event(
                                    &lease.key.id,
                                    &request.name,
                                    "skipped-existing",
                                    &format!("mode=direct bytes={bytes} md5_verified={md5_verified}"),
                                );
                                return Ok(Ok(http_transfer::DownloadResult {
                                    strong_etag: None,
                                    bytes,
                                    md5_verified,
                                }));
                            }
                            let (work_dest, stage_dir) =
                                service.resolve_stage_path(&lease.key.id, &final_dest)?;
                            if stage_dir.is_some() && final_dest.exists() {
                                return Err("目标文件已存在（大小或校验值与本次不同），已停止中转下载以防误覆盖".into());
                            }
                            let _stage_guard = if let Some(ref sdir) = stage_dir {
                                let stage_root = sdir.parent().unwrap_or(sdir.as_path());
                                Some(service.reserve_staging_space(
                                    &lease.key.id,
                                    stage_root,
                                    &work_dest,
                                    request.size,
                                )?)
                            } else {
                                None
                            };
                            crate::diagnostics_log::record_task_event(
                                &lease.key.id,
                                &request.name,
                                "attempt-start",
                                &format!(
                                    "mode=direct url={} dest={} staged={}",
                                    request.url,
                                    final_dest.display(),
                                    stage_dir.is_some()
                                ),
                            );
                            let download = DownloadRequest {
                                url: request.url.clone(),
                                destination: work_dest.clone(),
                                size: request.size,
                                md5: request.md5.clone(),
                            };
                            #[cfg(test)]
                            retry_attribution::lease(&service, &lease, "download_invoke");
                            #[cfg(test)]
                            retry_invariant::observe(&service, &lease, true);
                            #[cfg(test)]
                            let _invoke_trace = retry_attribution::Span::new(format!(
                                "service={} download_invoke task={} generation={} attempt={}",
                                service.trace_id, lease.key.id, lease.key.generation, lease.attempt
                            ));
                            let res = downloader
                                .download(&download, &token, |p| service.progress(&lease, p))
                                .await;
                            if let Ok(ref done) = res {
                                if let Some(sdir) = stage_dir {
                                    if let Err(err) = service
                                        .publish_staged_file_serialized(
                                            &lease,
                                            work_dest,
                                            final_dest,
                                            sdir,
                                            token.clone(),
                                        )
                                        .await
                                    {
                                        if token.is_cancelled() {
                                            return Ok(Err(http_transfer::Error::Cancelled {
                                                bytes: done.bytes,
                                            }));
                                        }
                                        return Err(err);
                                    }
                                }
                            }
                            Ok::<_, String>(res)
                        })
                    }));
                    // Runtime/future and all I/O have exited before acknowledging the lease.
                    let outcome = match result {
                        Ok(Ok(Ok(done))) => {
                            #[cfg(test)]
                            {
                                let barrier = lock(&service.published_barrier).clone();
                                if let Some(barrier) = barrier {
                                    barrier.wait(); // publication done; test issues late control
                                    barrier.wait(); // release only after control is observed
                                }
                            }
                            if crate::fastq_repair::supported(&request.name) {
                                if let Some(hash) = done
                                    .strong_etag
                                    .as_deref()
                                    .and_then(crate::fastq_repair::digest_tag)
                                {
                                    service.record_repair_hint(&lease.key.id, "etag", &hash);
                                }
                            }
                            service.completed(&lease, done.bytes, done.md5_verified);
                            crate::diagnostics_log::record_task_event(
                                &lease.key.id,
                                &request.name,
                                "attempt-completed",
                                &format!("mode=direct bytes={} md5_verified={}", done.bytes, done.md5_verified),
                            );
                            WorkerOutcome::Published
                        }
                        Ok(Ok(Err(http_transfer::Error::Cancelled { .. }))) => {
                            let _state = lock(&service.state);
                            match lock(service.registry.get()).worker_control(&lease) {
                                Ok(ControlRequest::Pause) => WorkerOutcome::Paused,
                                _ => WorkerOutcome::Cancelled,
                            }
                        }
                        Ok(Ok(Err(error))) => {
                            let failure = crate::retries::classify(&error);
                            let detail = error_detail::from_http(&error, failure);
                            let interrupted =
                                matches!(
                                    error,
                                    http_transfer::Error::Transport(_)
                                        | http_transfer::Error::SizeMismatch { .. }
                                ) && lock(&service.state).records.get(&lease.key).is_some_and(
                                    |r| r.attempt == lease.attempt && r.attempt_received > 0,
                                );
                            // Progress proves writes, not the current identity of the path.
                            // Do not promise retained files without an owned-file receipt.
                            let message = if interrupted {
                                "下载中断，可查看任务后重试".into()
                            } else {
                                safe_error(&error)
                            };
                            crate::diagnostics_log::record_task_event(
                                &lease.key.id,
                                &request.name,
                                "attempt-failed",
                                &format!("mode=direct error={message} detail={detail:?}"),
                            );
                            service.finish_failure(&lease, failure, message, detail);
                            #[cfg(test)]
                            {
                                let gate = lock(&service.retry_worker_tail).take();
                                if let Some((entered, release)) = gate {
                                    let _ = entered.send(());
                                    let _ =
                                        release.recv_timeout(std::time::Duration::from_secs(10));
                                }
                            }
                            return;
                        }
                        Ok(Err(error)) => WorkerOutcome::Failed(error),
                        Err(_) => WorkerOutcome::Failed("worker panicked; partial retained".into()),
                    };
                    service.finish(&lease, outcome);
                });
            match spawn {
                Err(_) => self.finish(
                    &item.lease,
                    WorkerOutcome::Failed("worker spawn failed".into()),
                ),
                Ok(thread) => {
                    #[cfg(test)]
                    lock(&self.worker_threads).push(thread);
                    #[cfg(not(test))]
                    drop(thread);
                }
            }
        }
    }
    fn progress(&self, lease: &WorkerLease, progress: Progress) {
        let snapshot = {
            let mut state = lock(&self.state);
            let mut scheduler = lock(self.registry.get());
            let fault = state.fault;
            let durable = state.last_flush.elapsed() >= std::time::Duration::from_millis(250);
            let Some(record) = state.records.get_mut(&lease.key) else {
                return;
            };
            if record.attempt != lease.attempt
                || scheduler.worker_control(lease) != Ok(ControlRequest::Continue)
            {
                return;
            }
            let received = progress.bytes.saturating_sub(progress.resumed_from);
            let delta = received.saturating_sub(record.attempt_received);
            if scheduler.report_received(lease, delta).is_err() {
                return;
            }
            let now = rate_now();
            let task = scheduler.task(&lease.key).unwrap();
            record.rate.observe(
                &task.key,
                record.attempt,
                display_active(&task, record),
                fault,
                now,
                task.received_bytes,
            );
            record.attempt_received = received;
            record.coverage = progress.bytes;
            record.total = progress.total;
            let should_emit = cfg!(test)
                || durable
                || record
                    .last_emit
                    .is_none_or(|t| t.elapsed() >= std::time::Duration::from_millis(150))
                || progress.bytes == 0
                || progress.total.is_some_and(|tot| progress.bytes >= tot);
            if !should_emit {
                state.dirty = true;
                scheduler.drain_events();
                return;
            }
            record.last_emit = Some(Instant::now());
            let mut s = dto(&task, record, fault, now);
            state.dirty = true;
            scheduler.drain_events();
            if durable && !state.fault {
                let records = state.records.clone();
                if commit_candidate(&mut state, &scheduler, &records).is_ok() {
                    state.last_flush = Instant::now();
                    stamp(&mut s, &state, true);
                }
            }
            if state.fault {
                if let Some(record) = state.records.get_mut(&lease.key) {
                    record.rate.reset();
                }
                s.bytes_per_second = 0.0;
                s.rate_sample = None;
            }
            s.persistence_fault = state.fault;
            s
        };
        self.emit(snapshot);
    }
    pub(crate) fn cancel_accelerated(self: &Arc<Self>) {
        let keys: Vec<_> = lock(&self.state)
            .records
            .iter()
            .filter(|(_, r)| !matches!(r.request.network_mode, NetworkMode::Direct))
            .map(|(key, _)| TaskKeyDto::from(key))
            .collect();
        for key in keys {
            let _ = self.cancel(&key);
        }
    }
    fn run_managed_worker(
        self: &Arc<Self>,
        lease: &WorkerLease,
        request: &SubmitRequest,
        token: &CancellationToken,
        destination: &str,
    ) {
        let managed = lock(&self.state)
            .records
            .get(&lease.key)
            .and_then(|r| r.managed.clone());
        let Some(managed) = managed else {
            self.finish(
                lease,
                WorkerOutcome::Failed("加速通道授权已失效，请重新开启加速器后重试".into()),
            );
            return;
        };
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(_) => {
                self.finish(lease, WorkerOutcome::Failed("下载运行时不可用".into()));
                return;
            }
        };
        let final_dest = PathBuf::from(destination);
        let result = runtime.block_on(async {
            prepare_directory(request).await?;
            if !managed.billing_exempt {
                managed
                    .account
                    .ensure_current()
                    .map_err(|_| "加速账户授权已失效".to_owned())?;
            }
            if let Some((bytes, md5_verified)) = existing_identical_file(
                &final_dest,
                request.size,
                request.md5.as_deref(),
            ) {
                crate::diagnostics_log::record_task_event(
                    &lease.key.id,
                    &request.name,
                    "skipped-existing",
                    &format!("mode=accelerated bytes={bytes} md5_verified={md5_verified}"),
                );
                return Ok((
                    http_transfer::DownloadResult {
                        strong_etag: None,
                        bytes,
                        md5_verified,
                    },
                    true,
                ));
            }
            let (work_dest, stage_dir) = self.resolve_stage_path(&lease.key.id, &final_dest)?;
            if stage_dir.is_some() && final_dest.exists() {
                return Err("目标文件已存在（大小或校验值与本次不同），已停止中转下载以防误覆盖".into());
            }
            let _stage_guard = if let Some(ref sdir) = stage_dir {
                let stage_root = sdir.parent().unwrap_or(sdir.as_path());
                Some(self.reserve_staging_space(
                    &lease.key.id,
                    stage_root,
                    &work_dest,
                    request.size,
                )?)
            } else {
                None
            };
            crate::diagnostics_log::record_task_event(
                &lease.key.id,
                &request.name,
                "attempt-start",
                &format!(
                    "mode=accelerated exempt={} url={} dest={} staged={}",
                    managed.billing_exempt,
                    request.url,
                    final_dest.display(),
                    stage_dir.is_some()
                ),
            );
            let done = download_managed(
                &managed.route,
                &DownloadRequest {
                    url: request.url.clone(),
                    destination: work_dest.clone(),
                    size: request.size,
                    md5: request.md5.clone(),
                },
                token,
                |p| self.progress(lease, p),
            )
            .await
            .map_err(str::to_owned)?;
            if let Some(sdir) = stage_dir {
                self.publish_staged_file_serialized(
                    lease,
                    work_dest,
                    final_dest,
                    sdir,
                    token.clone(),
                )
                .await?;
            }
            Ok::<_, String>((done, false))
        });
        match result {
            Ok((done, skipped_existing)) => {
                if let Some(hash) = done
                    .strong_etag
                    .as_deref()
                    .and_then(crate::fastq_repair::digest_tag)
                {
                    self.record_repair_hint(&lease.key.id, "etag", &hash);
                }
                self.completed(lease, done.bytes, done.md5_verified);
                crate::diagnostics_log::record_task_event(
                    &lease.key.id,
                    &request.name,
                    "attempt-completed",
                    &format!(
                        "mode=accelerated exempt={} skipped={} bytes={} md5_verified={}",
                        managed.billing_exempt, skipped_existing, done.bytes, done.md5_verified
                    ),
                );
                if managed.billing_exempt || skipped_existing {
                    self.finish(lease, WorkerOutcome::Published);
                    if let Ok(snapshot) = self.snapshot(&TaskKeyDto::from(&lease.key)) {
                        self.emit(snapshot);
                    }
                    return;
                }
                {
                    let mut state = lock(&self.state);
                    if let Some(r) = state.records.get_mut(&lease.key) {
                        r.settlement = Some(task_store::Settlement {
                            account_binding: managed.binding.clone(),
                            confirmed: false,
                        });
                    }
                }
                // Publication already happened: persist Completed + pending BEFORE any charge.
                self.finish(lease, WorkerOutcome::Published);
                let durable = self
                    .snapshot(&TaskKeyDto::from(&lease.key))
                    .is_ok_and(|s| s.durable && !s.persistence_fault && s.state == "completed");
                if !durable
                    || managed
                        .attempted
                        .swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    return;
                }
                let confirmed = match managed.account.request(done.bytes, &lease.key.id) {
                    Ok(request) => runtime.block_on(request.send()).is_ok_and(|r| {
                        r.data().get("success").and_then(serde_json::Value::as_bool) == Some(true)
                    }),
                    Err(_) => false,
                };
                if confirmed {
                    let mut state = lock(&self.state);
                    let scheduler = lock(self.registry.get());
                    let mut records = state.records.clone();
                    if let Some(s) = records
                        .get_mut(&lease.key)
                        .and_then(|r| r.settlement.as_mut())
                    {
                        s.confirmed = true;
                    }
                    if commit_candidate(&mut state, &scheduler, &records).is_ok() {
                        state.records = records;
                    }
                }
                if let Ok(snapshot) = self.snapshot(&TaskKeyDto::from(&lease.key)) {
                    self.emit(snapshot);
                }
            }
            Err(reason) => {
                crate::diagnostics_log::record_task_event(
                    &lease.key.id,
                    &request.name,
                    "attempt-failed",
                    &format!("mode=accelerated error={reason}"),
                );
                let control = lock(self.registry.get()).worker_control(lease);
                let outcome = match control {
                    Ok(ControlRequest::Pause) => WorkerOutcome::Paused,
                    Ok(ControlRequest::Cancel) => WorkerOutcome::Cancelled,
                    _ => WorkerOutcome::Failed(reason),
                };
                self.finish(lease, outcome);
            }
        }
    }
    fn resolve_stage_path(
        &self,
        task_id: &str,
        final_dest: &std::path::Path,
    ) -> Result<(PathBuf, Option<PathBuf>), String> {
        let Some(stage_root) = self.active_staging_dir() else {
            return Ok((final_dest.to_path_buf(), None));
        };
        if final_dest.parent() == Some(stage_root.as_path()) {
            return Ok((final_dest.to_path_buf(), None));
        }
        let stem: String = task_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .take(24)
            .collect();
        let stage_dir = stage_root.join(format!(".biodl-stage-{stem}"));
        std::fs::create_dir_all(&stage_dir)
            .map_err(|e| format!("无法创建中转目录：{e}"))?;
        let fname = final_dest
            .file_name()
            .ok_or_else(|| "目标文件名无效".to_string())?;
        Ok((stage_dir.join(fname), Some(stage_dir)))
    }
    fn completed(&self, lease: &WorkerLease, bytes: u64, verified: bool) {
        let mut state = lock(&self.state);
        if let Some(r) = state.records.get_mut(&lease.key) {
            if r.attempt == lease.attempt {
                r.coverage = bytes;
                r.verified = verified;
                r.error_detail = None;
                state.dirty = true;
            }
        }
    }
    fn finish_failure(
        self: &Arc<Self>,
        lease: &WorkerLease,
        failure: retry_policy::Failure,
        error: String,
        error_detail: Option<ErrorDetailDto>,
    ) {
        #[cfg(test)]
        eprintln!(
            "retry classified failure task={} generation={} attempt={} class={:?} tls={}",
            lease.key.id, lease.key.generation, lease.attempt, failure.class, failure.tls_failure
        );
        {
            let mut state = lock(&self.state);
            let scheduler = lock(self.registry.get());
            let Ok(control) = scheduler.worker_control(lease) else {
                return;
            };
            if state.pending.iter().any(|p| &p.lease == lease) {
                return;
            }
            let record = &state.records[&lease.key];
            let (outcome, retry) = if control == ControlRequest::Continue {
                crate::retries::plan(record.retry.clone(), failure, error)
            } else {
                (
                    if control == ControlRequest::Cancel {
                        WorkerOutcome::Cancelled
                    } else {
                        WorkerOutcome::Paused
                    },
                    record.retry.clone(),
                )
            };
            state.pending.push(Pending {
                #[cfg(all(unix, feature = "experimental-publication-unix"))]
                receipt: None,
                lease: lease.clone(),
                outcome,
                retry,
                error_detail: if control == ControlRequest::Continue {
                    error_detail
                } else {
                    None
                },
            });
        }
        let _ = self.retry_persistence();
    }
    fn finish(self: &Arc<Self>, lease: &WorkerLease, outcome: WorkerOutcome) {
        {
            let mut state = lock(&self.state);
            if lock(self.registry.get()).worker_control(lease).is_err() {
                return;
            }
            if !state.pending.iter().any(|p| &p.lease == lease) {
                let retry = state.records[&lease.key].retry.clone();
                state.pending.push(Pending {
                    #[cfg(all(unix, feature = "experimental-publication-unix"))]
                    receipt: None,
                    lease: lease.clone(),
                    outcome,
                    retry,
                    error_detail: None,
                });
            }
        }
        let _ = self.retry_persistence();
    }
    /// Retry frozen reservations/outcomes, never reroll jitter or repeat network work.
    pub fn retry_persistence(self: &Arc<Self>) -> Result<(), String> {
        let snapshots = {
            let mut state = lock(&self.state);
            let mut live = lock(self.registry.get());
            // Display-only reset before cloning; recovery must not resurrect rates
            // from any still-running record after a fault interval without reads.
            if state.fault {
                for r in state.records.values_mut() {
                    r.rate.reset();
                }
            }
            let mut candidate = live.clone();
            let mut records = state.records.clone();
            for pending in &state.pending {
                let display_failure =
                    candidate.worker_control(&pending.lease) == Ok(ControlRequest::Continue);
                candidate
                    .worker_finished(&pending.lease, pending.outcome.clone())
                    .map_err(|e| e.to_string())?;
                let r = records
                    .get_mut(&pending.lease.key)
                    .ok_or("missing leased metadata")?;
                r.retry = pending.retry.clone();
                #[cfg(all(unix, feature = "experimental-publication-unix"))]
                if let Some(receipt) = &pending.receipt {
                    r.coverage = receipt.bytes;
                    r.total = receipt.observed_total;
                    r.verified = receipt.md5_verified;
                }
                let task = candidate
                    .task(&pending.lease.key)
                    .map_err(|e| e.to_string())?;
                if let Some(retry) = &mut r.retry {
                    if task.state.is_terminal() {
                        retry.reservation = None;
                    } else if task.state == TaskState::Paused {
                        if let Some(reservation) = &mut retry.reservation {
                            reservation.status = task_store::RetryReservationStatus::Suspended;
                        }
                    }
                }
                r.error_detail = if display_failure {
                    pending.error_detail.clone()
                } else {
                    None
                };
                retain_error_detail(&task, r);
                r.token = None;
                r.rate.reset();
            }
            for task in candidate.tasks() {
                if let Some(record) = records.get_mut(&task.key) {
                    retain_error_detail(&task, record);
                }
            }
            candidate.drain_events();
            commit_candidate(&mut state, &candidate, &records)?;
            *live = candidate;
            state.records = records;
            state.pending.clear();
            #[cfg(all(unix, feature = "experimental-publication-unix"))]
            if let Some(p) = state.persistence.as_mut().filter(|p| p.is_publication()) {
                if let Ok(snapshot) = p.publication_snapshot() {
                    for row in snapshot.publications {
                        if let Some(commit) = row.committed.filter(|c| c.cleanup_pending) {
                            if let Ok(context) =
                                crate::publication_adapter::http_context(&row.context)
                            {
                                let _ = p.cleanup_publication_host(
                                    &row.task_id,
                                    &context,
                                    commit.committed_revision,
                                );
                            }
                        }
                    }
                }
            }
            state.fault = false;
            let now = rate_now();
            let mut snapshots = Vec::new();
            for task in live.tasks() {
                if let Some(r) = state.records.get_mut(&task.key) {
                    let mut s = dto(&task, r, false, now);
                    stamp(&mut s, &state, true);
                    snapshots.push(s);
                }
            }
            snapshots
        };
        for snapshot in snapshots {
            self.emit(snapshot);
        }
        self.sync_retry_timers();
        self.pump();
        Ok(())
    }
    fn sync_retry_timers(self: &Arc<Self>) {
        let mut state = lock(&self.state);
        if state.fault {
            return;
        }
        let scheduler = lock(self.registry.get());
        let waiting: Vec<_> = state
            .records
            .iter()
            .filter_map(|(key, r)| {
                let reservation = r.retry.as_ref()?.reservation.as_ref()?;
                if scheduler.task(key).ok()?.state != TaskState::RetryWaiting
                    || reservation.status != task_store::RetryReservationStatus::Waiting
                {
                    return None;
                }
                Some((
                    key.clone(),
                    reservation.reservation_id.clone(),
                    reservation.delay_ms,
                ))
            })
            .collect();
        state.timers.retain(|key, (id, cancel)| {
            let keep = waiting.iter().any(|(k, i, _)| k == key && i == id);
            if !keep {
                let _ = cancel.send(());
            }
            keep
        });
        for (key, id, delay) in waiting {
            if state.timers.contains_key(&key) {
                continue;
            }
            let (cancel, receiver) = std::sync::mpsc::channel();
            let weak = Arc::downgrade(self);
            let timer_key = key.clone();
            let timer_id = id.clone();
            #[cfg(test)]
            let delivery = lock(&self.retry_timer_delivery).take();
            #[cfg(test)]
            let trace_context = format!(
                "service={} timer task={} generation={} reservation={timer_id} delay_ms={delay}",
                self.trace_id, timer_key.id, timer_key.generation
            );
            #[cfg(test)]
            retry_attribution::event(format!("{trace_context} create"));
            let spawn = std::thread::Builder::new()
                .name("retry-timer".into())
                .spawn(move || {
                    #[cfg(test)]
                    let _timer_trace = retry_attribution::Span::new(trace_context.clone());
                    if matches!(
                        receiver.recv_timeout(std::time::Duration::from_millis(delay)),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    ) {
                        #[cfg(test)]
                        retry_attribution::event(format!("{trace_context} expired"));
                        #[cfg(test)]
                        if let Some((entered, release)) = delivery {
                            retry_attribution::event(format!("{trace_context} gate_enter"));
                            let _ = entered.send(());
                            // A failed test/disconnected sender must terminate this
                            // delivery rather than accidentally launching new I/O.
                            if release
                                .recv_timeout(std::time::Duration::from_secs(10))
                                .is_err()
                            {
                                retry_attribution::event(format!("{trace_context} gate_failed"));
                                return;
                            }
                            retry_attribution::event(format!("{trace_context} gate_released"));
                        }
                        #[cfg(test)]
                        retry_attribution::event(format!(
                            "{trace_context} weak_strong_count={}",
                            weak.strong_count()
                        ));
                        if let Some(service) = weak.upgrade() {
                            #[cfg(test)]
                            retry_attribution::event(format!("{trace_context} weak_upgrade=true"));
                            #[cfg(not(test))]
                            let _ = service.retry_due(&timer_key, &timer_id);
                            #[cfg(test)]
                            {
                                let result = service.retry_due(&timer_key, &timer_id);
                                retry_attribution::event(format!(
                                    "{trace_context} callback_ok={}",
                                    result.is_ok()
                                ));
                            }
                        }
                    }
                });
            match spawn {
                Ok(thread) => {
                    state.timers.insert(key, (id, cancel));
                    #[cfg(test)]
                    lock(&self.timer_threads).push(thread);
                    #[cfg(not(test))]
                    drop(thread);
                }
                Err(_) => state.fault = true,
            }
        }
    }
    fn retry_due(self: &Arc<Self>, key: &TaskKey, id: &str) -> Result<(), String> {
        let snapshot = {
            let mut state = lock(&self.state);
            if state.timers.get(key).is_some_and(|(saved, _)| saved == id) {
                state.timers.remove(key);
            }
            if state.fault {
                return Err("persistence fault".into());
            }
            let mut live = lock(self.registry.get());
            let mut candidate = live.clone();
            let mut records = state.records.clone();
            let record = records.get_mut(key).ok_or("stale retry task")?;
            let reservation = record
                .retry
                .as_mut()
                .and_then(|r| r.reservation.as_mut())
                .ok_or("no retry reservation")?;
            if reservation.reservation_id != id
                || reservation.status != task_store::RetryReservationStatus::Waiting
                || candidate.task(key).map_err(|e| e.to_string())?.state != TaskState::RetryWaiting
            {
                return Err("stale retry timer".into());
            }
            if !record.authorized {
                return Err("retry requires authorization".into());
            }
            candidate.resume(key).map_err(|e| e.to_string())?;
            reservation.status = task_store::RetryReservationStatus::Queued;
            for task in candidate.tasks() {
                if let Some(record) = records.get_mut(&task.key) {
                    retain_error_detail(&task, record);
                }
            }
            candidate.drain_events();
            commit_candidate(&mut state, &candidate, &records)?;
            *live = candidate;
            state.records = records;
            state.timers.remove(key);
            let mut snapshot = dto(
                &live.task(key).unwrap(),
                state.records.get_mut(key).unwrap(),
                false,
                rate_now(),
            );
            stamp(&mut snapshot, &state, true);
            snapshot
        };
        self.emit(snapshot);
        #[cfg(test)]
        {
            let gate = lock(&self.retry_due_gate).take();
            if let Some((entered, release)) = gate {
                entered.send(()).map_err(|_| "due gate disconnected")?;
                release
                    .recv_timeout(std::time::Duration::from_secs(10))
                    .map_err(|_| "due gate timeout/disconnected")?;
            }
        }
        self.pump();
        Ok(())
    }
}
fn core_state(state: &task_store::TaskState) -> TaskState {
    match state {
        task_store::TaskState::RetryWaiting => TaskState::RetryWaiting,
        task_store::TaskState::Queued => TaskState::Queued,
        task_store::TaskState::Preparing => TaskState::Preparing,
        task_store::TaskState::Running => TaskState::Running,
        task_store::TaskState::Paused => TaskState::Paused,
        task_store::TaskState::Completed => TaskState::Completed,
        task_store::TaskState::Failed => TaskState::Failed,
        task_store::TaskState::Cancelled => TaskState::Cancelled,
    }
}
fn stamp(snapshot: &mut TaskSnapshotDto, state: &State, durable: bool) {
    snapshot.durable = durable && state.persistence.is_some();
    snapshot.store_revision = if snapshot.durable {
        state.persistence.as_ref().map(|p| p.revision)
    } else {
        None
    };
    snapshot.persistence_fault = state.fault;
}
fn commit_candidate(
    state: &mut State,
    scheduler: &Scheduler,
    records: &HashMap<TaskKey, Record>,
) -> Result<(), String> {
    let Some(persistence) = state.persistence.as_mut() else {
        return Ok(());
    };
    let tasks = scheduler
        .tasks()
        .into_iter()
        .map(|s| {
            let r = records.get(&s.key).ok_or("missing persistence metadata")?;
            Ok(task_store::StoredTask {
                settlement: r.settlement.clone(),
                id: s.key.id,
                generation: s.key.generation,
                state: match s.state {
                    TaskState::RetryWaiting => task_store::TaskState::RetryWaiting,
                    TaskState::Queued => task_store::TaskState::Queued,
                    TaskState::Preparing => task_store::TaskState::Preparing,
                    TaskState::Running => task_store::TaskState::Running,
                    TaskState::Paused => task_store::TaskState::Paused,
                    TaskState::Completed => task_store::TaskState::Completed,
                    TaskState::Failed => task_store::TaskState::Failed,
                    TaskState::Cancelled => task_store::TaskState::Cancelled,
                },
                desired_control: match s.control {
                    ControlRequest::Continue => task_store::DesiredControl::Continue,
                    ControlRequest::Pause => task_store::DesiredControl::Pause,
                    ControlRequest::Cancel => task_store::DesiredControl::Cancel,
                },
                source: r.source.clone(),
                destination: PathBuf::from(s.file.destination),
                expected_size: r.request.size,
                expected_md5: r.request.md5.clone(),
                coverage_bytes: r.coverage,
                received_network_bytes: s.received_bytes,
                observed_total: r.total,
                verification: if r.verified {
                    r.request
                        .md5
                        .clone()
                        .map(|digest| task_store::Verification::Md5Verified { digest })
                        .unwrap_or(task_store::Verification::Unchecked)
                } else {
                    task_store::Verification::Unchecked
                },
                network_mode: match r.request.network_mode {
                    NetworkMode::Direct => task_store::NetworkMode::Direct,
                    NetworkMode::Proxy { .. } | NetworkMode::Accelerated => {
                        task_store::NetworkMode::Accelerated
                    }
                },
                last_error: s.error,
                retry: r.retry.clone(),
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    let result = if persistence.is_publication() {
        publication_host::commit(
            persistence,
            &tasks,
            &state.pending,
            state.segmented_new_tasks,
        )
    } else {
        persistence.commit(&tasks)
    };
    #[cfg(not(all(unix, feature = "experimental-publication-unix")))]
    let result = persistence.commit(&tasks);
    if let Err(error) = result {
        state.fault = true;
        return Err(error);
    }
    #[cfg(test)]
    state.retry_commits.push(retry_invariant::Commit {
        revision: persistence.revision,
        tasks,
    });
    state.dirty = false;
    Ok(())
}
// Every caller holds both locks while sampling dto, including queries. Sequence
// describes sampling order (not sink delivery order), across attempts/generations.
static SNAPSHOT_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static PROCESS_EPOCH: OnceLock<String> = OnceLock::new();
// Process identity only: never service-local and never restored from persistence.
fn process_epoch() -> &'static str {
    PROCESS_EPOCH.get_or_init(|| uuid::Uuid::new_v4().to_string())
}
fn next_sequence(sequence: &std::sync::atomic::AtomicU64) -> u64 {
    use std::sync::atomic::Ordering::Relaxed;
    let mut current = sequence.load(Relaxed);
    loop {
        let next = current
            .checked_add(1)
            .expect("snapshot sequence exhausted; refusing to wrap");
        match sequence.compare_exchange_weak(current, next, Relaxed, Relaxed) {
            Ok(previous) => return previous,
            Err(actual) => current = actual,
        }
    }
}
// All callers obtain this clock inside the existing state → scheduler lock interval.
#[cfg(test)]
thread_local! { static RATE_TEST_NOW: std::cell::Cell<Option<std::time::Duration>> = const { std::cell::Cell::new(None) }; }
fn rate_now() -> std::time::Duration {
    #[cfg(test)]
    if let Some(now) = RATE_TEST_NOW.get() {
        return now;
    }
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    ORIGIN.get_or_init(Instant::now).elapsed()
}
fn display_active(s: &TaskSnapshot, r: &Record) -> bool {
    s.state == TaskState::Running && s.control == ControlRequest::Continue && r.authorized
}
fn retain_error_detail(s: &TaskSnapshot, r: &mut Record) {
    if !matches!(s.state, TaskState::Failed | TaskState::RetryWaiting)
        || s.control != ControlRequest::Continue
    {
        r.error_detail = None;
    }
}
fn dto(s: &TaskSnapshot, r: &mut Record, fault: bool, now: std::time::Duration) -> TaskSnapshotDto {
    retain_error_detail(s, r);
    let (bytes_per_second, rate_sample) =
        r.rate
            .read(&s.key, r.attempt, display_active(s, r), fault, now);
    TaskSnapshotDto {
        settlement: r.settlement.clone(),
        key: (&s.key).into(),
        process_epoch: process_epoch().to_owned(),
        sequence: next_sequence(&SNAPSHOT_SEQUENCE),
        durable: false,
        store_revision: None,
        needs_authorization: !r.authorized && s.state != TaskState::Completed,
        persistence_fault: false,
        retry: r.retry.clone(),
        attempt: r.attempt,
        state: format!("{:?}", s.state).to_ascii_lowercase(),
        control: format!("{:?}", s.control).to_ascii_lowercase(),
        name: r.request.name.clone(),
        destination: s.file.destination.clone(),
        bytes: r.coverage,
        total: r.total,
        received_bytes: s.received_bytes,
        bytes_per_second,
        rate_sample,
        md5_verified: r.verified,
        redownloadable_mismatch: r.history_mismatch && eligible_redownload(r),
        billing_exempt: r.request.billing_exempt && is_official_free_asset_url(&r.request.url),
        error: s.error.clone(),
        error_detail: r.error_detail.clone(),
        transfer_phase: if s.control != ControlRequest::Continue {
            None
        } else if s.state == TaskState::Running {
            Some(if let Some(sp) = r.staging_phase {
                sp
            } else if r.attempt_received == 0 {
                "waiting_data"
            } else {
                "receiving"
            })
        } else if matches!(s.state, TaskState::Failed | TaskState::RetryWaiting) {
            match s.error.as_deref() {
                Some("连接阶段超时（可能包含握手）") => Some("connect_timeout"),
                Some("等待服务器响应或数据超时") => Some("request_timeout"),
                Some("下载中断，可查看任务后重试") => Some("interrupted"),
                _ => None,
            }
        } else {
            None
        },
    }
}
fn safe_error(error: &http_transfer::Error) -> String {
    // reqwest Display and journal errors can contain signed URLs. Never emit them.
    match error {
        http_transfer::Error::Transport(e) if e.is_timeout() && e.is_connect() => {
            "连接阶段超时（可能包含握手）".into()
        }
        http_transfer::Error::Transport(e) if e.is_timeout() => "等待服务器响应或数据超时".into(),
        http_transfer::Error::Transport(_) => "HTTP transport failed (URL redacted)".into(),
        http_transfer::Error::Journal(_) => "invalid transfer journal".into(),
        http_transfer::Error::DestinationExists => {
            "destination already exists; not overwritten".into()
        }
        http_transfer::Error::Busy => "another transfer owns this destination".into(),
        http_transfer::Error::Cancelled { .. } => "transfer cancelled".into(),
        http_transfer::Error::ResumeRejected(_) => {
            "unsafe resume rejected; partial retained".into()
        }
        http_transfer::Error::InvalidRequest(_) => "invalid transfer request".into(),
        http_transfer::Error::Retryable { status, .. }
        | http_transfer::Error::HttpStatus(status) => format!("HTTP status {status}"),
        http_transfer::Error::SizeMismatch { .. } => {
            "response size mismatch; partial retained".into()
        }
        http_transfer::Error::Md5Mismatch { .. } => {
            "reference MD5 mismatch; partial retained".into()
        }
        http_transfer::Error::Io(_) => {
            "filesystem operation failed; existing files retained".into()
        }
    }
}
fn safe_component(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && !s.ends_with(['.', ' '])
        && !s
            .chars()
            .any(|c| c.is_control() || "/\\:<>\"|?*".contains(c))
        && {
            let base = s.split('.').next().unwrap_or("").to_ascii_uppercase();
            !matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                && !((base.starts_with("COM") || base.starts_with("LPT"))
                    && base.len() == 4
                    && base.as_bytes()[3].is_ascii_digit())
        }
}
pub(crate) fn validate(r: &SubmitRequest) -> Result<FileSnapshot, String> {
    if !r.directory.is_absolute()
        || r.directory
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err("directory must be absolute without parent traversal".into());
    }
    if !safe_component(&r.name) {
        return Err("unsafe file name".into());
    }
    let mut destination = r.directory.clone();
    if let Some(folder) = &r.folder {
        if !safe_component(folder) {
            return Err("unsafe folder name".into());
        }
        destination.push(folder);
    }
    destination.push(&r.name);
    let url = url::Url::parse(&r.url).map_err(|_| "invalid HTTP URL")?;
    if crate::file_protocol::matches(&r.url) {
        crate::file_protocol::validate(&url)?;
        if !matches!(r.network_mode, NetworkMode::Direct) || r.size.is_some() || r.md5.is_some() { return Err("FTP/SFTP 仅支持用户明确选择直连的文件任务".into()); }
    } else if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url[url::Position::BeforeUsername..url::Position::BeforeHost].contains('@')
    {
        return Err("HTTP(S) URL without embedded credentials required".into());
    }
    if let NetworkMode::Proxy { url } = &r.network_mode {
        let proxy = url::Url::parse(url).map_err(|_| "invalid explicit proxy")?;
        if !matches!(proxy.scheme(), "http" | "https") || proxy.host_str().is_none() {
            return Err(
                "explicit HTTP(S) proxy required; acceleration cannot fall back to direct".into(),
            );
        }
    }
    if r.md5
        .as_ref()
        .is_some_and(|m| m.len() != 32 || !m.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err("MD5 must have 32 hexadecimal characters".into());
    }
    let destination = destination
        .to_str()
        .ok_or("destination is not UTF-8")?
        .to_owned();
    Ok(FileSnapshot {
        source: r.url.clone(),
        host: url.host_str().unwrap().to_ascii_lowercase(),
        destination,
        expected_bytes: r.size,
        expected_md5: r.md5.clone(),
    })
}
fn destination_conflict_key(destination: &str) -> String {
    let mut normalized = String::with_capacity(destination.len());
    let mut prev_sep = false;
    for ch in destination.trim().chars() {
        let is_sep = ch == '/' || ch == '\\';
        if is_sep {
            if !prev_sep || normalized.len() <= 1 {
                normalized.push('/');
            }
        } else {
            normalized.push(ch);
        }
        prev_sep = is_sep;
    }
    while normalized.len() > 1 && normalized.ends_with('/') {
        if normalized.len() == 3 && normalized.as_bytes()[1] == b':' {
            break;
        }
        normalized.pop();
    }
    let is_windows_drive = normalized.len() >= 2
        && normalized.as_bytes()[0].is_ascii_alphabetic()
        && normalized.as_bytes()[1] == b':';
    if cfg!(any(windows, target_os = "macos"))
        || is_windows_drive
        || normalized.starts_with("//")
    {
        normalized.to_lowercase()
    } else {
        normalized
    }
}
fn active_state_label(state: TaskState) -> &'static str {
    match state {
        TaskState::Preparing => "准备中",
        TaskState::Queued => "排队中",
        TaskState::Running => "正在下载",
        TaskState::RetryWaiting => "等待重试",
        TaskState::Paused => "已暂停",
        TaskState::Completed => "已完成",
        TaskState::Failed => "下载失败",
        TaskState::Cancelled => "已取消",
    }
}
fn active_destination_conflict<'a>(
    tasks: &'a [TaskSnapshot],
    destination: &str,
    ignore_id: Option<&str>,
) -> Option<&'a TaskSnapshot> {
    let target = destination_conflict_key(destination);
    tasks.iter().find(|t| {
        !t.state.is_terminal()
            && ignore_id != Some(t.key.id.as_str())
            && destination_conflict_key(&t.file.destination) == target
    })
}
struct StagingReservationGuard {
    service: Arc<TransferService>,
    task_id: String,
}
impl Drop for StagingReservationGuard {
    fn drop(&mut self) {
        lock(&self.service.staging_reserved).remove(&self.task_id);
    }
}

fn is_cross_device_error(err: &std::io::Error) -> bool {
    #[cfg(unix)]
    if err.raw_os_error() == Some(libc::EXDEV) {
        return true;
    }
    #[cfg(windows)]
    if err.raw_os_error() == Some(17) {
        // ERROR_NOT_SAME_DEVICE
        return true;
    }
    false
}

/// Kernel-atomic no-overwrite rename on the same filesystem.
/// Never replaces an existing destination (returns `ErrorKind::AlreadyExists` if `dst` exists).
fn rename_noreplace(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c_src = CString::new(src.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "nul in src"))?;
        let c_dst = CString::new(dst.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "nul in dst"))?;
        let rc = unsafe { libc::renamex_np(c_src.as_ptr(), c_dst.as_ptr(), libc::RENAME_EXCL) };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(target_os = "linux")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c_src = CString::new(src.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "nul in src"))?;
        let c_dst = CString::new(dst.as_os_str().as_bytes())
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "nul in dst"))?;
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD,
                c_src.as_ptr(),
                libc::AT_FDCWD,
                c_dst.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if rc == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn MoveFileExW(lp_existing: *const u16, lp_new: *const u16, dw_flags: u32) -> i32;
        }
        let mut w_src: Vec<u16> = src.as_os_str().encode_wide().collect();
        w_src.push(0);
        let mut w_dst: Vec<u16> = dst.as_os_str().encode_wide().collect();
        w_dst.push(0);
        // dwFlags = 0 (no MOVEFILE_REPLACE_EXISTING): kernel-atomic same-volume no-overwrite move.
        let ok = unsafe { MoveFileExW(w_src.as_ptr(), w_dst.as_ptr(), 0) };
        if ok != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (src, dst);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "atomic no-replace rename unsupported on this platform",
        ))
    }
}

/// Publish `src` to `dst` on the same filesystem with strict kernel-atomic no-overwrite semantics.
/// Tries `hard_link` + unlink first, then kernel-atomic `rename_noreplace` for exFAT/FAT32.
/// Never falls back to overwriting `std::fs::rename`.
fn publish_file_no_overwrite(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    match std::fs::hard_link(src, dst) {
        Ok(()) => {
            let _ = std::fs::remove_file(src);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists || is_cross_device_error(&e) => {
            Err(e)
        }
        Err(_) => rename_noreplace(src, dst),
    }
}

fn publish_staged_file(
    staged_file: &std::path::Path,
    final_dest: &std::path::Path,
    stage_dir: &std::path::Path,
    cancel: Option<&CancellationToken>,
) -> Result<(), String> {
    if cancel.is_some_and(|t| t.is_cancelled()) {
        return Err("transfer cancelled".into());
    }
    if let Some(parent) = final_dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建目标目录：{e}"))?;
    }
    if std::fs::symlink_metadata(final_dest).is_ok() {
        return Err("目标文件已存在，中转文件已保留".into());
    }
    let expected_len = std::fs::metadata(staged_file)
        .map_err(|e| format!("无法读取中转文件：{e}"))?
        .len();
    match publish_file_no_overwrite(staged_file, final_dest) {
        Ok(()) => {
            let _ = std::fs::remove_dir_all(stage_dir);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            Err("目标文件已存在，中转文件已保留".into())
        }
        Err(e) if !is_cross_device_error(&e) => {
            Err(format!("安全发布中转文件失败（已保留原中转文件）：{e}"))
        }
        Err(_) => {
            if let Some(parent) = final_dest.parent() {
                if let Ok(avail) = fs2::available_space(parent) {
                    if avail < expected_len {
                        return Err(format!(
                            "目标目录可用空间不足（需要 {:.2} GB，可用 {:.2} GB），原中转文件已保留",
                            (expected_len as f64) / 1_073_741_824.0,
                            (avail as f64) / 1_073_741_824.0
                        ));
                    }
                }
            }
            // Cross-device single-stream sequential copy with 4 MiB buffer + cancellation check +
            // size verification + fsync + kernel-atomic no-overwrite publication before removing staged copy.
            let unique = uuid::Uuid::new_v4().simple().to_string();
            let tmp_dest = final_dest.with_file_name(format!(
                ".{}.biodl-stage-copy-{}",
                final_dest
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("file"),
                &unique[..12]
            ));
            let copy_res = (|| -> Result<(), String> {
                use std::io::{Read, Write};
                let mut reader = std::fs::File::open(staged_file)
                    .map_err(|e| format!("无法打开中转文件：{e}"))?;
                let mut writer = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&tmp_dest)
                    .map_err(|e| format!("无法写入目标临时文件：{e}"))?;
                let mut buf = vec![0u8; 4 * 1024 * 1024];
                let mut copied = 0u64;
                loop {
                    if cancel.is_some_and(|t| t.is_cancelled()) {
                        return Err("transfer cancelled".into());
                    }
                    let n = reader
                        .read(&mut buf)
                        .map_err(|e| format!("读取中转文件失败：{e}"))?;
                    if n == 0 {
                        break;
                    }
                    writer
                        .write_all(&buf[..n])
                        .map_err(|e| format!("复制到目标目录失败：{e}"))?;
                    copied += n as u64;
                }
                if copied != expected_len {
                    return Err(format!(
                        "中转复制字节数不一致（预期 {expected_len}，实写 {copied}），原中转文件已保留"
                    ));
                }
                writer
                    .sync_all()
                    .map_err(|e| format!("目标文件落盘校验失败：{e}"))?;
                drop(writer);
                // Kernel-atomic no-overwrite publish (hard_link or OS rename_noreplace); fail closed if unsupported.
                match publish_file_no_overwrite(&tmp_dest, final_dest) {
                    Ok(()) => Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        Err("目标文件已存在，中转文件已保留".into())
                    }
                    Err(e) => Err(format!("安全发布目标文件失败（原中转文件已保留）：{e}")),
                }
            })();
            if let Err(err) = copy_res {
                let _ = std::fs::remove_file(&tmp_dest);
                return Err(err);
            }
            let _ = std::fs::remove_file(staged_file);
            let _ = std::fs::remove_dir_all(stage_dir);
            Ok(())
        }
    }
}

pub(crate) async fn prepare_directory(r: &SubmitRequest) -> Result<(), String> {
    // User-selected root must already exist. Reject symlink folder escape, preserve
    // existing output. Directory is user-owned; hostile concurrent filesystem
    // replacement requires an openat/capability backend, not offered in this MVP.
    let root = tokio::fs::canonicalize(&r.directory)
        .await
        .map_err(|_| "download directory unavailable")?;
    if !tokio::fs::metadata(&root)
        .await
        .map_err(|_| "download directory unavailable")?
        .is_dir()
    {
        return Err("download root is not a directory".into());
    }
    if let Some(folder) = &r.folder {
        let path = root.join(folder);
        match tokio::fs::create_dir(&path).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err("cannot create download folder".into()),
        }
        let metadata = tokio::fs::symlink_metadata(&path)
            .await
            .map_err(|_| "download folder unavailable")?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err("download folder must be a real directory".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("transfers/retry_invariant_cases.rs");
    include!("transfers/host_rate_cases.rs");
    include!("transfers/error_detail_cases.rs");
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::atomic::{AtomicBool, Ordering},
        time::Duration,
    };
    struct Server {
        port: u16,
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }
    impl Server {
        fn new() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let stopping = stop.clone();
            let thread = std::thread::spawn(move || {
                let mut children = Vec::new();
                while !stopping.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => children.push(std::thread::spawn(move || {
                            // macOS accept inherits the listener's nonblocking flag.
                            // The fixture handles each socket on a blocking child thread.
                            stream.set_nonblocking(false).unwrap();
                            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                            let mut request = Vec::new(); let mut b = [0u8; 1];
                            while !request.ends_with(b"\r\n\r\n") {
                                match stream.read(&mut b) {
                                    Ok(0) => return,
                                    Ok(_) => request.push(b[0]),
                                    Err(error) => { eprintln!("fixture request read failed: {:?}", error.kind()); return; }
                                }
                            }
                            let request = String::from_utf8_lossy(&request).to_ascii_lowercase();
                            let offset = request.lines().find_map(|l| l.strip_prefix("range: bytes=").and_then(|v| v.split('-').next()).and_then(|s| s.parse::<usize>().ok())).unwrap_or(0);
                            let size = 1024 * 1024;
                            let range = if offset > 0 { format!("Content-Range: bytes {}-{}/{}\r\n", offset, size - 1, size) } else { String::new() };
                            let status = if offset > 0 { "206 Partial Content" } else { "200 OK" };
                            if write!(stream, "HTTP/1.1 {status}\r\nContent-Length: {}\r\nETag: \"test-v1\"\r\n{range}Connection: close\r\n\r\n", size - offset).is_err() { return; }
                            let data = vec![b'a'; size - offset];
                            for chunk in data.chunks(8192) { if stream.write_all(chunk).is_err() { break; } std::thread::sleep(Duration::from_millis(4)); }
                        })),
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(2)),
                        Err(e) => panic!("{e}"),
                    }
                }
                for child in children {
                    child.join().unwrap();
                }
            });
            Self {
                port,
                stop,
                thread: Some(thread),
            }
        }
    }
    impl Drop for Server {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            self.thread.take().unwrap().join().unwrap();
        }
    }
    struct RetryServer {
        port: u16,
        fixture: String,
        path: String,
        count: Arc<std::sync::atomic::AtomicUsize>,
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }
    impl RetryServer {
        fn new(failures: usize, after: u64) -> Self {
            Self::configured(failures, after, false)
        }
        fn eof() -> Self {
            Self::configured(0, 0, true)
        }
        fn configured(failures: usize, after: u64, eof: bool) -> Self {
            Self::with_response_gate(failures, after, eof, None)
        }
        fn with_response_gate(
            failures: usize,
            after: u64,
            eof: bool,
            mut response_gate: Option<retry_invariant::Gate>,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let port = listener.local_addr().unwrap().port();
            let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let hits = count.clone();
            let stop = Arc::new(AtomicBool::new(false));
            let stopped = stop.clone();
            let fixture = uuid::Uuid::new_v4().to_string();
            let nonce_path = format!("/retry-attribution/{}", uuid::Uuid::new_v4());
            let path = match std::env::var("BIODL_TEST_RETRY_PATH_MODE") {
                Ok(mode) if mode == "original" => "/data".to_owned(),
                Ok(mode) if mode == "nonce" => nonce_path,
                Err(std::env::VarError::NotPresent) => nonce_path,
                _ => panic!("invalid BIODL_TEST_RETRY_PATH_MODE"),
            };
            let fixture_id = fixture.clone();
            let expected_path = path.clone();
            retry_attribution::event(format!(
                "fixture={fixture} create port={port} target_hash={} test={}",
                retry_attribution::hash(path.as_bytes()),
                std::thread::current().name().unwrap_or("unnamed")
            ));
            let thread = std::thread::spawn(move || {
                while !stopped.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, peer)) => {
                            let accepted_at = Instant::now();
                            retry_attribution::event(format!(
                                "fixture={fixture_id} accept ordinal={} local={:?} peer={peer}",
                                hits.load(Ordering::SeqCst) + 1,
                                stream.local_addr()
                            ));
                            stream.set_nonblocking(false).unwrap();
                            stream
                                .set_read_timeout(Some(Duration::from_secs(2)))
                                .unwrap();
                            let mut request = Vec::new();
                            let mut byte = [0];
                            while !request.ends_with(b"\r\n\r\n") {
                                match stream.read(&mut byte) {
                                    Ok(0) => break,
                                    Ok(_) => request.push(byte[0]),
                                    Err(e) => {
                                        eprintln!("retry fixture read: {:?}", e.kind());
                                        break;
                                    }
                                }
                            }
                            let hit = hits.fetch_add(1, Ordering::SeqCst);
                            retry_attribution::event(format!("fixture={fixture_id} accepted={} read_elapsed_us={} {} planned_response={}", hit + 1, accepted_at.elapsed().as_micros(), retry_attribution::wire(&request, &expected_path, port), if eof { "eof_or_range" } else if hit < failures { "503" } else { "200" }));
                            if hit == 1 {
                                if let Some((entered, release)) = response_gate.take() {
                                    entered
                                        .send(())
                                        .expect("response gate observer disappeared");
                                    release
                                        .recv_timeout(Duration::from_secs(10))
                                        .expect("response gate timeout/disconnected");
                                }
                            }
                            if eof {
                                if hit == 0 {
                                    retry_attribution::write_result(&fixture_id, hit, "write", stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1048576\r\nETag: \"retry-fixture\"\r\nConnection: close\r\n\r\n"));
                                    retry_attribution::write_result(
                                        &fixture_id,
                                        hit,
                                        "write",
                                        stream.write_all(&vec![b'a'; 32768]),
                                    );
                                } else {
                                    let text =
                                        String::from_utf8_lossy(&request).to_ascii_lowercase();
                                    let offset = text
                                        .lines()
                                        .find_map(|line| {
                                            line.strip_prefix("range: bytes=")
                                                .and_then(|s| s.split('-').next())
                                                .and_then(|s| s.parse::<usize>().ok())
                                        })
                                        .unwrap_or(0);
                                    assert!(
                                        offset > 0 && offset < 1048576,
                                        "expected safe nonzero Range after EOF"
                                    );
                                    assert!(text.contains("if-range: \"retry-fixture\""));
                                    retry_attribution::write_result(&fixture_id, hit, "write", write!(stream,"HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-1048575/1048576\r\nETag: \"retry-fixture\"\r\nConnection: close\r\n\r\n",1048576-offset,offset));
                                    retry_attribution::write_result(
                                        &fixture_id,
                                        hit,
                                        "write",
                                        stream.write_all(&vec![b'a'; 1048576 - offset]),
                                    );
                                }
                            } else if hit < failures {
                                retry_attribution::write_result(&fixture_id, hit, "write", write!(stream, "HTTP/1.1 503 Service Unavailable\r\nRetry-After: {after}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
                            } else {
                                retry_attribution::write_result(&fixture_id, hit, "write", stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nETag: \"retry-fixture\"\r\nConnection: close\r\n\r\na"));
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(2))
                        }
                        Err(e) => panic!("retry fixture accept: {:?}", e.kind()),
                    }
                }
            });
            Self {
                port,
                fixture,
                path,
                count,
                stop,
                thread: Some(thread),
            }
        }
        fn checkpoint(&self, label: &str) {
            retry_attribution::event(format!(
                "fixture={} checkpoint={label} all_accepted_count={}",
                self.fixture,
                self.count.load(Ordering::SeqCst)
            ));
            retry_attribution::dump(label);
        }
        fn request(&self, directory: &Directory, name: &str) -> SubmitRequest {
            SubmitRequest {
                url: format!("http://127.0.0.1:{}{}", self.port, self.path),
                directory: directory.0.clone(),
                folder: None,
                name: name.into(),
                size: Some(1),
                md5: Some("0cc175b9c0f1b6a831c399e269772661".into()),
                network_mode: NetworkMode::Direct,
                billing_exempt: false,
            }
        }
    }
    impl Drop for RetryServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            if let Some(thread) = self.thread.take() {
                if let Err(error) = thread.join() {
                    if std::thread::panicking() {
                        // The primary test panic already fails this test. Never panic
                        // again here, including on a failed diagnostic stderr write.
                        let _ = writeln!(
                            std::io::stderr().lock(),
                            "ATTRIBUTION fixture={} worker_join_error_during_unwind",
                            self.fixture
                        );
                        // A custom panic payload may itself panic in Drop.
                        std::mem::forget(error);
                    } else {
                        // Worker assertions must still fail an otherwise normal test,
                        // retaining the original payload rather than join unwrap's Any.
                        std::panic::resume_unwind(error);
                    }
                }
            }
        }
    }
    #[test]
    fn retry_server_drop_preserves_failure_without_abort() {
        let _capture = retry_attribution::Capture::start();
        const CHILD: &str = "BIODL_RETRY_DROP_NEGATIVE_CHILD";
        const WORKER: &str = "synthetic retry worker assertion retained";
        if let Ok(mode) = std::env::var(CHILD) {
            let server = RetryServer {
                port: 0,
                fixture: "drop-negative".into(),
                path: String::new(),
                count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                stop: Arc::new(AtomicBool::new(false)),
                thread: Some(std::thread::spawn(|| panic!("{WORKER}"))),
            };
            if mode == "unwinding" {
                let _server = server;
                panic!("synthetic primary test failure retained");
            }
            let error = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(server)))
                .expect_err("worker failure must fail normal Drop");
            assert_eq!(
                error
                    .downcast_ref::<String>()
                    .map(String::as_str)
                    .or_else(|| error.downcast_ref::<&str>().copied()),
                Some(WORKER)
            );
            std::panic::resume_unwind(error);
        }
        for mode in ["unwinding", "normal"] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "transfers::tests::retry_server_drop_preserves_failure_without_abort",
                    "--nocapture",
                ])
                .env(CHILD, mode)
                .output()
                .unwrap();
            let stderr = String::from_utf8_lossy(&output.stderr);
            eprintln!(
                "DROP_NEGATIVE mode={mode} status={}\nstdout={}\nstderr={stderr}",
                output.status,
                String::from_utf8_lossy(&output.stdout)
            );
            assert_eq!(
                output.status.code(),
                Some(101),
                "must retain ordinary test failure, not abort: {mode}"
            );
            assert!(stderr.contains(WORKER));
            assert!(!stderr.contains("panic in a destructor during cleanup"));
            if mode == "unwinding" {
                assert!(stderr.contains("synthetic primary test failure retained"));
                assert!(stderr.contains("worker_join_error_during_unwind"));
            } else {
                assert!(
                    !stderr.contains("assertion `left == right` failed"),
                    "original worker payload must propagate"
                );
            }
        }
    }
    struct Directory(PathBuf);
    impl Directory {
        fn new() -> Self {
            let p =
                std::env::temp_dir().join(format!("biodl-service-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) {
            assert!(self
                .0
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("biodl-service-test-"));
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }
    fn service(cap: usize) -> Arc<TransferService> {
        Arc::new(TransferService {
            repair_profile: None,
            staging_dir: Mutex::new(None),
            staging_delivery_locks: Mutex::new(HashMap::new()),
            staging_reserved: Mutex::new(HashMap::new()),
            #[cfg(all(unix, feature = "experimental-segmented-publication-host"))]
            segmented_owner: None,
            route_owner: crate::managed_mihomo::RouteOwner::unavailable(),
            trace_id: retry_attribution::id(),
            registry: Registry::Isolated(Mutex::new(
                Scheduler::new(transfer_limits(cap)).unwrap(),
            )),
            state: Mutex::new(State {
                segmented_new_tasks: false,
                retry_commits: Vec::new(),
                records: HashMap::new(),
                persistence: None,
                fault: false,
                dirty: false,
                pending: Vec::new(),
                timers: HashMap::new(),
                last_flush: Instant::now(),
            }),
            sink: Arc::new(|_: TaskSnapshotDto| {}),
            published_barrier: Mutex::new(None),
            #[cfg(test)]
            retry_oracle: Mutex::new(retry_invariant::Oracle::default()),
            #[cfg(test)]
            retry_due_gate: Mutex::new(None),
            #[cfg(test)]
            worker_threads: Mutex::new(Vec::new()),
            #[cfg(test)]
            retry_worker_tail: Mutex::new(None),
            #[cfg(test)]
            retry_timer_delivery: Mutex::new(None),
            #[cfg(test)]
            timer_threads: Mutex::new(Vec::new()),
        })
    }
    fn request(server: &Server, directory: &Directory, name: &str) -> SubmitRequest {
        SubmitRequest {
            url: format!("http://127.0.0.1:{}/data", server.port),
            directory: directory.0.clone(),
            folder: None,
            name: name.into(),
            size: Some(1024 * 1024),
            md5: Some("7202826a7791073fe2787f0c94603278".into()),
            network_mode: NetworkMode::Direct,
            billing_exempt: false,
        }
    }
    fn wait(
        service: &TransferService,
        key: &TaskKeyDto,
        condition: impl Fn(&TaskSnapshotDto) -> bool,
    ) -> TaskSnapshotDto {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let s = service.snapshot(key).unwrap();
            if condition(&s) {
                return s;
            }
            assert!(Instant::now() < deadline, "timed out: {s:?}");
            std::thread::sleep(Duration::from_millis(3));
        }
    }
    fn durable(directory: &Directory) -> Arc<TransferService> {
        TransferService::open(
            &directory.0.join("store"),
            Arc::new(|_: TaskSnapshotDto| {}),
        )
        .unwrap()
    }
    #[test]
    fn transfer_snapshot_empty_store_keeps_process_epoch_across_service_opens() {
        let directory = Directory::new();
        let first = durable(&directory);
        let snapshot = first.list_transfer_snapshot();
        assert!(snapshot.tasks.is_empty());
        assert!(!snapshot.process_epoch.is_empty());
        assert_eq!(
            uuid::Uuid::parse_str(&snapshot.process_epoch)
                .unwrap()
                .get_version_num(),
            4
        );
        assert_eq!(
            serde_json::to_value(&snapshot).unwrap(),
            serde_json::json!({
                "process_epoch": snapshot.process_epoch,
                "tasks": []
            })
        );
        assert!(first.snapshots().is_empty());
        drop(first);

        let second = durable(&directory);
        assert_eq!(
            second.list_transfer_snapshot().process_epoch,
            snapshot.process_epoch
        );
        assert!(second.list_transfer_snapshot().tasks.is_empty());
        let fresh_directory = Directory::new();
        let fresh = durable(&fresh_directory);
        assert_eq!(
            fresh.list_transfer_snapshot().process_epoch,
            snapshot.process_epoch
        );
        drop(second);
        drop(fresh);
        // The process identity is not written into the SQLite store or sidecars.
        for entry in std::fs::read_dir(directory.0.join("store")).unwrap() {
            let path = entry.unwrap().path();
            if path.is_file() {
                let bytes = std::fs::read(path).unwrap();
                assert!(!bytes
                    .windows(snapshot.process_epoch.len())
                    .any(|w| w == snapshot.process_epoch.as_bytes()));
            }
        }
    }

    #[test]
    fn transfer_snapshot_envelope_matches_task_dtos_and_legacy_list() {
        let server = Server::new();
        let directory = Directory::new();
        let service = durable(&directory);
        let submitted = service
            .submit(vec![request(&server, &directory, "envelope.bin")])
            .unwrap()
            .remove(0);
        wait(&service, &submitted.key, |s| s.state == "completed");
        let snapshot = service.list_transfer_snapshot();
        assert_eq!(snapshot.tasks.len(), 1);
        assert_eq!(snapshot.process_epoch, submitted.process_epoch);
        assert!(snapshot
            .tasks
            .iter()
            .all(|task| task.process_epoch == snapshot.process_epoch));
        let legacy = service.snapshots();
        assert_eq!(legacy.len(), snapshot.tasks.len());
        assert_eq!(legacy[0].key, snapshot.tasks[0].key);
        assert_eq!(legacy[0].state, snapshot.tasks[0].state);
        assert_eq!(legacy[0].process_epoch, snapshot.process_epoch);
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["tasks"][0]["process_epoch"], json["process_epoch"]);
        assert!(json.get("processEpoch").is_none());
    }

    #[test]
    fn history_stop_and_redownload_preserve_corrupt_original() {
        let server = Server::new();
        let dir = Directory::new();
        let service = durable(&dir);
        let key = service.submit(vec![request(&server, &dir, "history.fq.gz")]).unwrap().remove(0).key;
        let done = wait(&service, &key, |s| s.state == "completed");
        let epoch = &done.process_epoch;
        let path = dir.0.join("history.fq.gz");
        assert!(service.redownload_mismatch(epoch, &key).is_err());
        // A sparse file takes long enough to receive a stop request while streaming.
        std::fs::OpenOptions::new().write(true).open(&path).unwrap().set_len(512 * 1024 * 1024).unwrap();
        let token = begin_history_scan();
        std::thread::scope(|scope| {
            let reader = scope.spawn(|| service.verify_history_md5(epoch, &key, Some(&token)));
            std::thread::sleep(Duration::from_millis(30));
            end_history_scan(&token);
            assert_eq!(reader.join().unwrap().unwrap(), "stopped");
        });
        assert!(!service.snapshot(&key).unwrap().redownloadable_mismatch);
        std::fs::write(&path, b"broken").unwrap();
        assert_eq!(service.verify_history_md5(epoch, &key, None).unwrap(), "mismatch");
        let copy = service.redownload_mismatch(epoch, &key).unwrap();
        assert_ne!(copy.key.id, key.id);
        assert!(service.redownload_mismatch(epoch, &key).is_err());
        let complete = wait(&service, &copy.key, |s| s.state == "completed");
        assert!(complete.md5_verified);
        assert_eq!(std::fs::read(path).unwrap(), b"broken");
        assert_eq!(std::fs::read(complete.destination).unwrap(), vec![b'a'; 1024 * 1024]);
    }
    #[test]
    fn history_md5_and_forget_preserve_file_and_reopen() {
        let server = RetryServer::eof();
        let dir = Directory::new();
        let service = durable(&dir);
        let mut req = server.request(&dir, "history.bin");
        req.size = Some(1048576);
        req.md5 = Some("7202826a7791073fe2787f0c94603278".into());
        let key = service.submit(vec![req]).unwrap().remove(0).key;
        assert!(service.forget_history("stale", std::slice::from_ref(&key)).is_err());
        let done = wait(&service, &key, |s| s.state == "completed");
        assert_eq!(service.verify_history_md5(&done.process_epoch, &key, None).unwrap(), "match");
        let path = dir.0.join("history.bin");
        std::fs::write(&path, b"changed").unwrap();
        assert_eq!(service.verify_history_md5(&done.process_epoch, &key, None).unwrap(), "mismatch");
        assert!(!service.snapshot(&key).unwrap().md5_verified);
        service.forget_history(&done.process_epoch, &[key]).unwrap();
        assert!(service.snapshots().is_empty());
        drop(service);
        assert!(durable(&dir).snapshots().is_empty());
        assert_eq!(std::fs::read(path).unwrap(), b"changed");
    }
    #[test]
    fn retry_early_eof_uses_validated_range_and_full_md5() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::eof();
        let dir = Directory::new();
        let service = durable(&dir);
        let mut req = server.request(&dir, "eof.bin");
        req.size = Some(1048576);
        req.md5 = Some("7202826a7791073fe2787f0c94603278".into());
        let key = service.submit(vec![req]).unwrap().remove(0).key;
        let done = wait(&service, &key, |s| {
            matches!(s.state.as_str(), "completed" | "failed")
        });
        assert_eq!(done.state, "completed", "{done:?}");
        assert!(done.md5_verified);
        assert_eq!(done.bytes, 1048576);
        assert_eq!(done.received_bytes, 1048576);
        assert_eq!(done.retry.unwrap().budget.attempts, 2);
        assert_eq!(server.count.load(Ordering::SeqCst), 2);
        assert_eq!(
            std::fs::read(dir.0.join("eof.bin")).unwrap(),
            vec![b'a'; 1048576]
        );
    }
    #[test]
    fn retry_wait_releases_slot_fairly_and_retry_after_is_respected() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(1, 1);
        let dir = Directory::new();
        let service = durable(&dir);
        service.set_max_running(1).unwrap();
        let start = Instant::now();
        let a = service
            .submit(vec![server.request(&dir, "retry-a")])
            .unwrap()
            .remove(0)
            .key;
        let waiting = wait(&service, &a, |s| s.state == "retrywaiting");
        assert!(
            waiting
                .retry
                .as_ref()
                .unwrap()
                .reservation
                .as_ref()
                .unwrap()
                .delay_ms
                >= 1000
        );
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        let b = service
            .submit(vec![server.request(&dir, "retry-b")])
            .unwrap()
            .remove(0)
            .key;
        wait(&service, &b, |s| s.state == "completed");
        assert_eq!(service.snapshot(&a).unwrap().state, "retrywaiting");
        let done = wait(&service, &a, |s| s.state == "completed");
        assert!(start.elapsed() >= Duration::from_secs(1));
        assert!(done.md5_verified);
        assert_eq!(done.retry.unwrap().budget.attempts, 2);
        assert_eq!(server.count.load(Ordering::SeqCst), 3);
    }
    #[test]
    fn retry_cancel_and_pause_invalidate_timer_without_refund() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(usize::MAX, 1);
        let dir = Directory::new();
        let service = durable(&dir);
        let (entered, release) = gate_next_timer(&service);
        let key = service
            .submit(vec![server.request(&dir, "cancel-delay")])
            .unwrap()
            .remove(0)
            .key;
        // Observe actual expiry, but hold callback delivery until control commits.
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("first timer did not expire");
        let waiting = service.snapshot(&key).unwrap();
        assert_eq!(waiting.state, "retrywaiting");
        let reservation = waiting.retry.unwrap().reservation.unwrap();
        service.pause(&key).unwrap();
        release.send(()).unwrap();
        join_timer_threads(&service);
        assert!(service
            .retry_due(&TaskKey::from(&key), &reservation.reservation_id)
            .is_err());
        let paused = service.snapshot(&key).unwrap();
        assert_eq!(paused.state, "paused");
        assert_eq!(paused.retry.as_ref().unwrap().budget.attempts, 2);
        assert_eq!(server.count.load(Ordering::SeqCst), 1);
        let (entered, release) = gate_next_timer(&service);
        service.resume(&key).unwrap();
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("resumed timer did not expire");
        let resumed = service.snapshot(&key).unwrap();
        assert_eq!(resumed.state, "retrywaiting");
        assert_ne!(
            resumed
                .retry
                .as_ref()
                .unwrap()
                .reservation
                .as_ref()
                .unwrap()
                .reservation_id,
            reservation.reservation_id
        );
        service.cancel(&key).unwrap();
        release.send(()).unwrap();
        join_timer_threads(&service);
        assert_eq!(server.count.load(Ordering::SeqCst), 1);
        let cancelled = service.snapshot(&key).unwrap();
        assert_eq!(cancelled.state, "cancelled");
        assert_eq!(cancelled.retry.unwrap().budget.attempts, 2);
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        assert!(lock(&service.state).timers.is_empty());
        invariant_join_workers(&service);
        invariant_counts(&service, 1);
    }
    fn gate_next_timer(
        service: &TransferService,
    ) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        *lock(&service.retry_timer_delivery) = Some((entered_tx, release_rx));
        (entered_rx, release_tx)
    }
    fn join_timer_threads(service: &TransferService) {
        let threads = std::mem::take(&mut *lock(&service.timer_threads));
        assert_eq!(threads.len(), 1);
        for thread in threads {
            thread.join().expect("timer panicked");
        }
    }
    #[test]
    fn retry_waiting_is_visible_before_worker_tail_releases_owner() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(1, 60);
        let dir = Directory::new();
        let service = durable(&dir);
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        *lock(&service.retry_worker_tail) = Some((entered_tx, release_rx));
        let key = service
            .submit(vec![server.request(&dir, "worker-tail")])
            .unwrap()
            .remove(0)
            .key;
        // The bounded gate is after finish_failure returns: I/O is gone, state
        // committed, timer armed, but the worker closure still owns its Arc.
        entered_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("worker did not reach completed-I/O tail");
        assert_eq!(service.snapshot(&key).unwrap().state, "retrywaiting");
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        assert_eq!(lock(&service.state).timers.len(), 1);
        let threads = std::mem::take(&mut *lock(&service.worker_threads));
        assert_eq!(threads.len(), 1);
        let weak = Arc::downgrade(&service);
        drop(service);
        assert!(
            weak.upgrade().is_some(),
            "completed-I/O worker still intentionally owns service"
        );
        release_tx
            .send(())
            .expect("worker gate unexpectedly closed");
        for thread in threads {
            thread.join().expect("retry worker panicked");
        }
        assert!(
            weak.upgrade().is_none(),
            "timer must not retain the service/store owner"
        );
        let restored = durable(&dir);
        assert_eq!(restored.snapshots()[0].state, "paused");
        assert!(lock(&restored.state).timers.is_empty());
        assert_eq!(server.count.load(Ordering::SeqCst), 1);
    }
    #[test]
    fn retry_reservation_survives_restart_paused_without_refund_or_timer() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(1, 1);
        let dir = Directory::new();
        let service = durable(&dir);
        let req = server.request(&dir, "restart-delay");
        let (entered, release) = gate_next_timer(&service);
        let key = service.submit(vec![req.clone()]).unwrap().remove(0).key;
        entered
            .recv_timeout(Duration::from_secs(10))
            .expect("restart timer did not expire");
        let before = service.snapshot(&key).unwrap();
        assert_eq!(before.state, "retrywaiting");
        // State installation precedes emit/timer/pump and the worker Arc drop.
        // Join only this acknowledged-I/O worker, without holding service locks.
        let threads = std::mem::take(&mut *lock(&service.worker_threads));
        retry_attribution::event(format!(
            "service={} worker_join_begin count={}",
            service.trace_id,
            threads.len()
        ));
        for thread in threads {
            thread.join().expect("retry worker panicked");
        }
        retry_attribution::event(format!("service={} worker_join_end", service.trace_id));
        let timers = std::mem::take(&mut *lock(&service.timer_threads));
        assert_eq!(timers.len(), 1);
        let weak = Arc::downgrade(&service);
        retry_attribution::event(format!(
            "service={} drop timer_join_count={}",
            service.trace_id,
            timers.len()
        ));
        drop(service);
        assert!(
            weak.upgrade().is_none(),
            "timer must not retain the service/store owner"
        );
        retry_attribution::event("checkpoint=old_service_weak_none".into());
        release.send(()).unwrap();
        for timer in timers {
            timer.join().expect("old-process timer panicked");
        }
        retry_attribution::event("checkpoint=old_timer_join_end".into());
        let restored = durable(&dir);
        let snapshot = restored.snapshots().remove(0);
        assert_eq!(snapshot.state, "paused");
        assert_eq!(
            snapshot.retry.as_ref().unwrap().budget,
            before.retry.unwrap().budget
        );
        assert!(lock(&restored.state).timers.is_empty());
        retry_attribution::event(format!(
            "service={} reopened state={} budget={:?} attempt={}",
            restored.trace_id,
            snapshot.state,
            snapshot.retry.as_ref().map(|r| r.budget.attempts),
            snapshot.attempt
        ));
        invariant_counts(&restored, 0);
        server.checkpoint("before_authorize");
        assert_eq!(server.count.load(Ordering::SeqCst), 1);
        restored.authorize(&snapshot.key, req).unwrap();
        restored.resume(&snapshot.key).unwrap();
        let done = wait(&restored, &snapshot.key, |s| s.state == "completed");
        retry_attribution::event(format!(
            "service={} completed budget={:?} attempt={}",
            restored.trace_id,
            done.retry.as_ref().map(|r| r.budget.attempts),
            done.attempt
        ));
        assert_eq!(done.retry.unwrap().budget.attempts, 2);
        assert!(done.md5_verified);
        server.checkpoint("completed");
        assert_eq!(server.count.load(Ordering::SeqCst), 2);
    }
    #[test]
    fn retry_due_commit_failure_never_spawns_or_recharges() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(1, 2);
        let dir = Directory::new();
        let service = durable(&dir);
        let key = service
            .submit(vec![server.request(&dir, "due-fault")])
            .unwrap()
            .remove(0)
            .key;
        let waiting = wait(&service, &key, |s| s.state == "retrywaiting");
        let retry = waiting.retry.unwrap();
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = true;
        assert!(service
            .retry_due(
                &TaskKey::from(&key),
                &retry.reservation.as_ref().unwrap().reservation_id
            )
            .is_err());
        assert_eq!(server.count.load(Ordering::SeqCst), 1);
        invariant_join_workers(&service);
        invariant_counts(&service, 1);
        assert_eq!(service.snapshot(&key).unwrap().retry.as_ref(), Some(&retry));
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = false;
        service.retry_persistence().unwrap();
        assert_eq!(service.snapshot(&key).unwrap().retry.as_ref(), Some(&retry));
        assert_eq!(lock(&service.state).timers.len(), 1);
        service.cancel(&key).unwrap();
    }
    #[test]
    fn retry_deferred_has_no_timer_or_early_resume() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(usize::MAX, 999);
        let dir = Directory::new();
        let service = durable(&dir);
        let key = service
            .submit(vec![server.request(&dir, "deferred")])
            .unwrap()
            .remove(0)
            .key;
        let paused = wait(&service, &key, |s| s.state == "paused");
        assert_eq!(
            paused.retry.as_ref().unwrap().last_failure,
            Some(task_store::SafeFailureCode::WaitBudget)
        );
        assert!(paused.retry.as_ref().unwrap().reservation.is_none());
        assert!(lock(&service.state).timers.is_empty());
        assert!(service.resume(&key).is_err());
        assert!(service.retry(&key).is_err());
        assert_eq!(server.count.load(Ordering::SeqCst), 1);
        service.cancel(&key).unwrap();
    }
    #[test]
    fn retry_pending_commit_keeps_identical_reservation_and_charges_once() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(0, 0);
        let dir = Directory::new();
        let service = durable(&dir);
        {
            let mut state = lock(&service.state);
            let p = state.persistence.as_mut().unwrap();
            p.fail_at_revision = Some(p.revision + 1);
        }
        let key = service
            .submit(vec![server.request(&dir, "pending-retry")])
            .unwrap()
            .remove(0)
            .key;
        let lease = lock(service.registry.get()).dispatch().remove(0).lease;
        {
            let mut state = lock(&service.state);
            state.fault = false;
            state.persistence.as_mut().unwrap().fail_commits = true;
        }
        service.finish_failure(
            &lease,
            retry_policy::Failure {
                class: retry_policy::ErrorClass::Http503(retry_policy::RetryAfter::Seconds(2)),
                tls_failure: false,
            },
            "HTTP status 503".into(),
            None,
        );
        let pending = lock(&service.state).pending[0].retry.clone().unwrap();
        assert_eq!(pending.budget.attempts, 2);
        assert!(service.retry_persistence().is_err());
        assert_eq!(
            lock(&service.state).pending[0].retry.as_ref().unwrap(),
            &pending
        );
        assert_eq!(server.count.load(Ordering::SeqCst), 0);
        assert!(lock(&service.state).timers.is_empty());
        {
            let mut state = lock(&service.state);
            let p = state.persistence.as_mut().unwrap();
            p.fail_commits = false;
            p.fail_at_revision = None;
        }
        service.retry_persistence().unwrap();
        service.retry_persistence().unwrap();
        assert_eq!(service.snapshot(&key).unwrap().retry.unwrap(), pending);
        assert_eq!(lock(&service.state).timers.len(), 1);
        service.cancel(&key).unwrap();
    }
    #[test]
    fn retry_budget_caps_total_requests_at_five_and_manual_retry_cannot_reset_it() {
        let _capture = retry_attribution::Capture::start();
        let server = RetryServer::new(usize::MAX, 0);
        let dir = Directory::new();
        let service = durable(&dir);
        let key = service
            .submit(vec![server.request(&dir, "exhaust")])
            .unwrap()
            .remove(0)
            .key;
        // Drive expiry deterministically after each durable Waiting observation.
        loop {
            let snapshot = wait(&service, &key, |s| {
                matches!(s.state.as_str(), "retrywaiting" | "failed")
            });
            if snapshot.state == "failed" {
                break;
            }
            let reservation = snapshot.retry.unwrap().reservation.unwrap();
            service
                .retry_due(&TaskKey::from(&key), &reservation.reservation_id)
                .unwrap();
        }
        assert_eq!(server.count.load(Ordering::SeqCst), 5);
        assert_eq!(
            service
                .snapshot(&key)
                .unwrap()
                .retry
                .unwrap()
                .budget
                .attempts,
            5
        );
        assert!(service.retry(&key).is_err());
    }
    #[test]
    fn durable_submit_failure_is_atomic_and_spawns_nothing() {
        let server = Server::new();
        let directory = Directory::new();
        let service = durable(&directory);
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = true;
        assert!(service
            .submit(vec![
                request(&server, &directory, "a"),
                request(&server, &directory, "b")
            ])
            .is_err());
        assert!(service.snapshots().is_empty());
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        assert!(!directory.0.join("a").exists());
        assert!(!directory.0.join("b").exists());
        let store =
            task_store::Store::open(directory.0.join("store/transfers-v2.sqlite3")).unwrap();
        assert!(store.snapshot().unwrap().tasks.is_empty());
    }
    #[test]
    fn dispatch_commit_failure_keeps_whole_batch_queued_and_starts_no_worker() {
        let server = Server::new();
        let directory = Directory::new();
        let service = durable(&directory);
        {
            let mut state = lock(&service.state);
            let persistence = state.persistence.as_mut().unwrap();
            persistence.fail_at_revision = Some(persistence.revision + 1);
        }
        let batch = service
            .submit(vec![
                request(&server, &directory, "a"),
                request(&server, &directory, "b"),
            ])
            .unwrap();
        assert_eq!(batch.len(), 2);
        assert!(batch.iter().all(|s| s.durable && s.state == "queued"));
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        assert!(service
            .snapshots()
            .iter()
            .all(|s| s.state == "queued" && s.persistence_fault));
        let store =
            task_store::Store::open(directory.0.join("store/transfers-v2.sqlite3")).unwrap();
        assert!(store
            .snapshot()
            .unwrap()
            .tasks
            .iter()
            .all(|s| s.state == task_store::TaskState::Queued));
        assert!(!directory.0.join("a").exists());
        assert!(!directory.0.join("b").exists());
        drop(store);
        drop(service);
        let restored = durable(&directory);
        assert!(restored.snapshots().iter().all(|s| s.state == "paused"));
        assert_eq!(lock(restored.registry.get()).running_count(), 0);
    }
    #[test]
    fn cas_conflict_never_refreshes_revision_to_overwrite_foreign_commit() {
        let server = Server::new();
        let directory = Directory::new();
        let service = durable(&directory);
        let mut other =
            task_store::Store::open(directory.0.join("store/transfers-v2.sqlite3")).unwrap();
        let previous = other.snapshot().unwrap();
        other.commit(previous.revision, &previous.tasks).unwrap();
        assert!(service
            .submit(vec![request(&server, &directory, "conflict")])
            .is_err());
        assert!(service.retry_persistence().is_err());
        assert_eq!(other.snapshot().unwrap().revision, previous.revision + 1);
        assert!(service.snapshots().is_empty());
    }
    #[test]
    fn restart_is_paused_fenced_and_authorization_is_explicit() {
        let server = Server::new();
        let directory = Directory::new();
        let service = durable(&directory);
        let req = request(&server, &directory, "restart.bin");
        let key = service.submit(vec![req.clone()]).unwrap().remove(0).key;
        wait(&service, &key, |s| s.bytes > 32768);
        service.pause(&key).unwrap();
        wait(&service, &key, |s| s.state == "paused");
        drop(service);
        // Worker Arc is released just after terminal notification; no I/O survives.
        let service = durable(&directory);
        let restored = service.snapshots().remove(0);
        assert_eq!(restored.state, "paused");
        assert!(restored.needs_authorization);
        assert_eq!(restored.key.generation, key.generation + 1);
        assert!(service.resume(&key).is_err());
        assert!(service.resume(&restored.key).is_err());
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        assert!(!directory.0.join("restart.bin").exists());
        service.authorize(&restored.key, req).unwrap();
        service.resume(&restored.key).unwrap();
        let done = wait(&service, &restored.key, |s| s.state == "completed");
        assert!(done.md5_verified && done.durable);
        assert_eq!(
            std::fs::read(directory.0.join("restart.bin")).unwrap(),
            vec![b'a'; 1024 * 1024]
        );
    }
    #[test]
    fn completion_commit_failure_keeps_publication_pending_without_redownload() {
        let server = Server::new();
        let directory = Directory::new();
        let service = durable(&directory);
        let barrier = Arc::new(std::sync::Barrier::new(2));
        *lock(&service.published_barrier) = Some(barrier.clone());
        let key = service
            .submit(vec![request(&server, &directory, "published.bin")])
            .unwrap()
            .remove(0)
            .key;
        barrier.wait();
        invariant_counts(&service, 1);
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = true;
        barrier.wait();
        wait(&service, &key, |s| s.persistence_fault);
        assert!(directory.0.join("published.bin").exists());
        assert_eq!(lock(service.registry.get()).running_count(), 1);
        assert!(service
            .submit(vec![request(&server, &directory, "blocked.bin")])
            .is_err());
        assert_eq!(lock(&service.state).pending.len(), 1);
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = false;
        invariant_counts(&service, 1);
        service.retry_persistence().unwrap();
        invariant_counts(&service, 1);
        invariant_counts(&service, 1);
        service.retry_persistence().unwrap();
        invariant_counts(&service, 1);
        invariant_join_workers(&service);
        invariant_counts(&service, 1);
        assert_eq!(service.snapshot(&key).unwrap().state, "completed");
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        assert_eq!(
            std::fs::read(directory.0.join("published.bin")).unwrap(),
            vec![b'a'; 1024 * 1024]
        );
    }
    #[test]
    fn owner_lock_is_cross_process() {
        const ENV: &str = "BIODL_OWNER_LOCK_CHILD";
        if let Some(path) = std::env::var_os(ENV) {
            assert!(TransferService::open(
                std::path::Path::new(&path),
                Arc::new(|_: TaskSnapshotDto| {})
            )
            .is_err());
            return;
        }
        let directory = Directory::new();
        let _service = durable(&directory);
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "transfers::tests::owner_lock_is_cross_process",
                "--nocapture",
            ])
            .env(ENV, directory.0.join("store"))
            .status()
            .unwrap();
        assert!(result.success());
    }
    #[test]
    fn stored_cancel_intent_recovers_cancelled_and_signed_source_stays_private() {
        let directory = Directory::new();
        let data = directory.0.join("store");
        let service = durable(&directory);
        drop(service);
        let mut store = task_store::Store::open(data.join("transfers-v2.sqlite3")).unwrap();
        let revision = store.snapshot().unwrap().revision;
        store
            .commit(
                revision,
                &[task_store::StoredTask {
                    settlement: None,
                    id: "cancelled-on-crash".into(),
                    generation: 7,
                    state: task_store::TaskState::Running,
                    source: crate::persistence::classify_source(
                        "https://unknown.test/private?token=private-marker",
                    ),
                    destination: directory.0.join("never.bin"),
                    expected_size: Some(10),
                    expected_md5: None,
                    coverage_bytes: 0,
                    received_network_bytes: 12,
                    observed_total: Some(10),
                    desired_control: task_store::DesiredControl::Cancel,
                    verification: task_store::Verification::Unchecked,
                    network_mode: task_store::NetworkMode::Accelerated,
                    last_error: None,
                    retry: None,
                }],
            )
            .unwrap();
        drop(store);
        let service = durable(&directory);
        let restored = service.snapshots().remove(0);
        assert_eq!(restored.state, "cancelled");
        assert_eq!(restored.key.generation, 8);
        assert_eq!(restored.received_bytes, 12);
        assert!(restored.needs_authorization);
        assert!(service.resume(&restored.key).is_err());
        assert!(service.retry(&restored.key).is_err());
        assert!(!String::from_utf8_lossy(
            &std::fs::read(data.join("transfers-v2.sqlite3")).unwrap()
        )
        .contains("private-marker"));
    }
    #[test]
    fn public_accelerated_tasks_restore_authorized_without_reentry() {
        let directory = Directory::new();
        let data = directory.0.join("store");
        let service = durable(&directory);
        drop(service);
        let mut store = task_store::Store::open(data.join("transfers-v2.sqlite3")).unwrap();
        let revision = store.snapshot().unwrap().revision;
        let aws_url = "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR390728/SRR390728";
        let cra_url = "https://download.cncb.ac.cn/gsa3/CRA002390/CRR119890/CRR119890_f1.fq.gz";
        store
            .commit(
                revision,
                &[
                    task_store::StoredTask {
                        settlement: None,
                        id: "pub-aws".into(),
                        generation: 1,
                        state: task_store::TaskState::Cancelled,
                        source: crate::persistence::classify_source(aws_url),
                        destination: directory.0.join("SRR390728.sra"),
                        expected_size: Some(195_174_182),
                        expected_md5: None,
                        coverage_bytes: 0,
                        received_network_bytes: 0,
                        observed_total: Some(195_174_182),
                        desired_control: task_store::DesiredControl::Cancel,
                        verification: task_store::Verification::Unchecked,
                        network_mode: task_store::NetworkMode::Accelerated,
                        last_error: None,
                        retry: None,
                    },
                    task_store::StoredTask {
                        settlement: None,
                        id: "pub-cra".into(),
                        generation: 1,
                        state: task_store::TaskState::Failed,
                        source: crate::persistence::classify_source(cra_url),
                        destination: directory.0.join("CRR119890_f1.fq.gz"),
                        expected_size: Some(1024),
                        expected_md5: None,
                        coverage_bytes: 0,
                        received_network_bytes: 0,
                        observed_total: Some(1024),
                        desired_control: task_store::DesiredControl::Continue,
                        verification: task_store::Verification::Unchecked,
                        network_mode: task_store::NetworkMode::Accelerated,
                        last_error: Some("timeout".into()),
                        retry: None,
                    },
                ],
            )
            .unwrap();
        drop(store);
        let service = durable(&directory);
        let snaps = service.snapshots();
        assert_eq!(snaps.len(), 2);
        for snap in &snaps {
            assert!(!snap.needs_authorization, "public accelerated task {} must not require re-entry", snap.key.id);
        }
        // Retrying without an active accelerator must fail cleanly on task_grant rather than silently falling back to direct.
        assert!(service.retry(&snaps[0].key).is_err());
    }
    #[test]
    fn local_http_submit_cancel_pause_resume_and_md5() {
        let server = Server::new();
        let dir = Directory::new();
        let service = service(3);
        let a = service
            .submit(vec![request(&server, &dir, "a.bin")])
            .unwrap()
            .remove(0)
            .key;
        wait(&service, &a, |s| s.bytes > 32768);
        let before = service.snapshot(&a).unwrap().bytes;
        let b = service
            .submit(vec![request(&server, &dir, "b.bin")])
            .unwrap()
            .remove(0)
            .key;
        assert_eq!(service.snapshot(&a).unwrap().state, "running");
        service.cancel(&b).unwrap();
        wait(&service, &b, |s| s.state == "cancelled");
        wait(&service, &a, |s| s.bytes > before + 8192);
        service.pause(&a).unwrap();
        let paused = wait(&service, &a, |s| s.state == "paused");
        assert!(paused.bytes > 0 && paused.bytes < 1024 * 1024);
        assert_eq!(lock(service.registry.get()).running_count(), 0);
        service.resume(&a).unwrap();
        let done = wait(&service, &a, |s| s.state == "completed");
        assert_eq!(done.bytes, 1024 * 1024);
        assert_eq!(done.received_bytes, done.bytes);
        assert!(done.md5_verified);
        assert!(done.sequence > paused.sequence);
        assert!(done.attempt > paused.attempt);
        assert_eq!(done.process_epoch, paused.process_epoch);
        assert!(!done.process_epoch.is_empty());
        assert_eq!(
            uuid::Uuid::parse_str(&done.process_epoch)
                .unwrap()
                .get_version_num(),
            4
        );
        assert_eq!(
            service
                .snapshots()
                .iter()
                .map(|s| &s.process_epoch)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            1
        );
        assert_eq!(
            std::fs::read(dir.0.join("a.bin")).unwrap(),
            vec![b'a'; 1024 * 1024]
        );
        assert!(!dir.0.join("b.bin").exists());
    }
    #[test]
    fn global_cap_host_cap_and_cancel_snapshot_excludes_new_batch() {
        let server = Server::new();
        let dir = Directory::new();
        let service = service(3);
        let mut requests: Vec<_> = (0..5)
            .map(|i| request(&server, &dir, &format!("{i}.bin")))
            .collect();
        requests[2].url = requests[2].url.replace("127.0.0.1", "localhost");
        let first = service.submit(requests).unwrap();
        {
            let scheduler = lock(service.registry.get());
            assert_eq!(scheduler.running_count(), 3);
            assert_eq!(scheduler.running_for_host("127.0.0.1"), 2);
        }
        let capture = service.capture_cancel_snapshot();
        let new = service
            .submit(vec![request(&server, &dir, "new.bin")])
            .unwrap()
            .remove(0)
            .key;
        service.cancel_snapshot(capture.clone()).unwrap();
        for s in first {
            wait(&service, &s.key, |s| s.state == "cancelled");
        }
        assert!(service.snapshot_settled(&capture));
        let done = wait(&service, &new, |s| s.state == "completed");
        assert!(done.md5_verified);
    }
    #[test]
    fn publication_wins_over_late_pause_and_cancel() {
        let server = Server::new();
        let dir = Directory::new();
        for cancel in [false, true] {
            let service = service(3);
            let barrier = Arc::new(std::sync::Barrier::new(2));
            *lock(&service.published_barrier) = Some(barrier.clone());
            let name = if cancel {
                "late-cancel.bin"
            } else {
                "late-pause.bin"
            };
            let key = service
                .submit(vec![request(&server, &dir, name)])
                .unwrap()
                .remove(0)
                .key;
            let deadline = Instant::now() + Duration::from_secs(10);
            while !dir.0.join(name).exists() {
                let snapshot = service.snapshot(&key).unwrap();
                assert_ne!(
                    snapshot.state, "failed",
                    "worker failed before publication: {snapshot:?}"
                );
                assert!(
                    Instant::now() < deadline,
                    "publication timed out: {snapshot:?}"
                );
                std::thread::sleep(Duration::from_millis(3));
            }
            barrier.wait();
            // Deterministic checkpoint: HTTP returned Ok, publication exists,
            // worker has not acknowledged and still owns its scheduler slot.
            assert!(dir.0.join(name).exists());
            assert_eq!(lock(service.registry.get()).running_count(), 1);
            let late = if cancel {
                service.cancel(&key)
            } else {
                service.pause(&key)
            }
            .unwrap();
            assert_eq!(late.state, "running");
            assert_eq!(late.control, if cancel { "cancel" } else { "pause" });
            barrier.wait();
            let done = wait(&service, &key, |s| s.state == "completed");
            assert_eq!(done.control, "continue");
            assert!(done.md5_verified);
            assert!(service
                .cancel(&key)
                .unwrap_err()
                .contains("already completed"));
            assert!(service.pause(&key).is_err());
            assert_eq!(
                std::fs::read(dir.0.join(name)).unwrap(),
                vec![b'a'; 1024 * 1024]
            );
        }
    }
    #[test]
    fn snapshot_sequence_exhaustion_does_not_wrap() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let sequence = AtomicU64::new(u64::MAX - 1);
        assert_eq!(next_sequence(&sequence), u64::MAX - 1);
        assert!(std::panic::catch_unwind(|| next_sequence(&sequence)).is_err());
        assert_eq!(sequence.load(Ordering::Relaxed), u64::MAX);
    }
    #[test]
    fn explicit_proxy_failure_never_falls_back_to_direct() {
        let server = Server::new();
        let dir = Directory::new();
        let service = service(3);
        let unused = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = unused.local_addr().unwrap().port();
        drop(unused);
        let mut req = request(&server, &dir, "proxy.bin");
        req.network_mode = NetworkMode::Proxy {
            url: format!("http://127.0.0.1:{port}"),
        };
        let key = service.submit(vec![req]).unwrap().remove(0).key;
        let failed = wait(&service, &key, |s| s.state == "failed");
        assert_eq!(failed.received_bytes, 0);
        assert!(!dir.0.join("proxy.bin").exists());
        assert_eq!(lock(service.registry.get()).running_count(), 0);
    }
    #[test]
    fn progress_converts_coverage_to_attempt_network_delta() {
        let service = service(3);
        let key = TaskKey {
            id: uuid::Uuid::new_v4().to_string(),
            generation: 1,
        };
        let request = SubmitRequest {
            url: "http://localhost/file".into(),
            directory: std::env::temp_dir(),
            folder: None,
            name: "file".into(),
            size: Some(200),
            md5: None,
            network_mode: NetworkMode::Direct,
            billing_exempt: false,
        };
        let lease = {
            let mut state = lock(&service.state);
            let mut scheduler = lock(service.registry.get());
            assert_eq!(
                scheduler
                    .prepare(key.id.clone(), validate(&request).unwrap())
                    .unwrap(),
                key
            );
            scheduler.queue(&key).unwrap();
            let lease = scheduler.dispatch().remove(0).lease;
            state.records.insert(
                key.clone(),
                Record {
                    managed: None,
                    settlement: None,
                    source: crate::persistence::classify_source(&request.url),
                    authorized: true,
                    // Accelerated billing/route renewal is not integrated yet.
                    // Fail closed rather than automatically spending on proxy retries.
                    retry: if matches!(request.network_mode, NetworkMode::Direct) {
                        Some(crate::retries::initial())
                    } else {
                        None
                    },
                    request,
                    coverage: 100,
                    total: Some(200),
                    history_mismatch: false,
                    verified: false,
                    attempt: lease.attempt,
                    attempt_received: 0,
                    rate: HostRate::default(),
                    error_detail: None,
                    token: None,
                    last_emit: None,
                    staging_phase: None,
                },
            );
            lease
        };
        service.progress(
            &lease,
            Progress {
                bytes: 125,
                total: Some(200),
                resumed_from: 100,
            },
        );
        let first = service.snapshot(&TaskKeyDto::from(&key)).unwrap();
        assert_eq!(first.bytes, 125);
        assert_eq!(first.received_bytes, 25);
        assert_eq!(first.bytes_per_second, 0.0); // First real callback only establishes baseline.
        assert_eq!(
            serde_json::to_value(&first).unwrap()["rate_sample"]["status"],
            "warming_up"
        );
        service.progress(
            &lease,
            Progress {
                bytes: 140,
                total: Some(200),
                resumed_from: 100,
            },
        );
        service.progress(
            &lease,
            Progress {
                bytes: 140,
                total: Some(200),
                resumed_from: 100,
            },
        );
        assert_eq!(
            service
                .snapshot(&TaskKeyDto::from(&key))
                .unwrap()
                .received_bytes,
            40
        );
        service.finish(&lease, WorkerOutcome::Paused);
        assert_eq!(lock(service.registry.get()).running_count(), 0);
    }
    #[test]
    fn validates_paths_modes_and_no_overwrite_and_stale_retry() {
        let server = Server::new();
        let dir = Directory::new();
        let service = service(3);
        for name in ["../escape", "a/b", "a\\b", ".", "..", "CON.txt"] {
            assert!(service.submit(vec![request(&server, &dir, name)]).is_err());
        }
        let mut bad = request(&server, &dir, "good");
        bad.directory = "relative".into();
        assert!(service.submit(vec![bad]).is_err());
        assert!(serde_json::from_str::<NetworkMode>(r#"{"mode":"accelerated"}"#).is_err());
        std::fs::write(dir.0.join("keep.bin"), b"existing").unwrap();
        let old = service
            .submit(vec![request(&server, &dir, "keep.bin")])
            .unwrap()
            .remove(0)
            .key;
        wait(&service, &old, |s| s.state == "failed");
        let new = service.retry(&old).unwrap().key;
        assert_eq!(new.generation, old.generation + 1);
        assert!(service.cancel(&old).is_err());
        wait(&service, &new, |s| s.state == "failed");
        assert_eq!(std::fs::read(dir.0.join("keep.bin")).unwrap(), b"existing");
        let snapshot = serde_json::to_string(&service.snapshots()).unwrap();
        assert!(!snapshot.contains("http://"));
    }

    #[test]
    fn rejects_duplicate_destination_in_batch_and_active_or_paused_tasks() {
        let server = Server::new();
        let dir = Directory::new();
        let service = service(2);

        // 1. Same destination twice inside one batch must be rejected atomically.
        let batch_err = service
            .submit(vec![
                request(&server, &dir, "dup.bin"),
                request(&server, &dir, "dup.bin"),
            ])
            .unwrap_err();
        assert!(batch_err.contains("重复保存路径"), "{batch_err}");
        assert!(service.snapshots().is_empty());

        // 2. Active/paused task blocks duplicate submit for the same destination.
        let first = service
            .submit(vec![request(&server, &dir, "dup.bin")])
            .unwrap()
            .remove(0)
            .key;
        wait(&service, &first, |s| s.bytes > 0 || s.state == "running");
        service.pause(&first).unwrap();
        wait(&service, &first, |s| s.state == "paused");
        let paused_err = service
            .submit(vec![request(&server, &dir, "dup.bin")])
            .unwrap_err();
        assert!(paused_err.contains("已在传输列表中"), "{paused_err}");
        assert_eq!(service.snapshots().len(), 1);

        // 3. Cancelling the old task frees the destination for a fresh submit,
        //    and while the new task is non-terminal, retrying the cancelled old task is blocked.
        service.cancel(&first).unwrap();
        wait(&service, &first, |s| s.state == "cancelled");
        let second = service
            .submit(vec![request(&server, &dir, "dup.bin")])
            .unwrap()
            .remove(0)
            .key;
        service.pause(&second).unwrap();
        wait(&service, &second, |s| s.state == "paused");
        let retry_err = service.retry(&first).unwrap_err();
        assert!(retry_err.contains("已有未完成任务"), "{retry_err}");
        service.cancel(&second).unwrap();
        wait(&service, &second, |s| s.state == "cancelled");

        // 4. Windows-style path separator/case normalization matches duplicates.
        assert_eq!(
            destination_conflict_key(r"C:\Users\we\Desktop\ERR164407.fastq.gz"),
            destination_conflict_key(r"c:/Users/we/Desktop//err164407.fastq.gz")
        );
    }

    #[test]
    fn same_host_multi_batch_shares_global_cap_and_scales_dynamically() {
        let mut scheduler = Scheduler::new(transfer_limits(3)).unwrap();
        let make_file = |host: &str, name: &str| FileSnapshot {
            source: format!("https://{host}/{name}"),
            host: host.into(),
            destination: format!("/tmp/{name}"),
            expected_bytes: Some(1024),
            expected_md5: None,
        };
        // Batch 1 (4 EBI files) + Batch 2 (4 EBI files) on same host:
        let mut keys = Vec::new();
        for i in 0..8 {
            let k = scheduler
                .prepare(format!("ebi-{i}"), make_file("ftp.sra.ebi.ac.uk", &format!("f{i}.gz")))
                .unwrap();
            scheduler.queue(&k).unwrap();
            keys.push(k);
        }
        // Configured 3 -> strictly 3 running (NOT capped at 2, NOT 3+3=6!)
        let w1 = scheduler.dispatch_with_host_limit(effective_host_limit);
        assert_eq!(w1.len(), 3);
        assert_eq!(scheduler.running_count(), 3);

        // Scale up 3 -> 5: immediately admits 2 more from the queue (total 5)
        scheduler.set_limits(transfer_limits(5)).unwrap();
        let w2 = scheduler.dispatch_with_host_limit(effective_host_limit);
        assert_eq!(w2.len(), 2);
        assert_eq!(scheduler.running_count(), 5);

        // Scale down 5 -> 2: in-flight 5 remain alive, NO new dispatch while active >= 2
        scheduler.set_limits(transfer_limits(2)).unwrap();
        assert!(scheduler.dispatch_with_host_limit(effective_host_limit).is_empty());
        // Finishing 3 leaves 2 running -> still 0 new admissions
        for item in &w1 {
            scheduler
                .worker_finished(&item.lease, scheduler::WorkerOutcome::Completed)
                .unwrap();
        }
        assert_eq!(scheduler.running_count(), 2);
        assert!(scheduler.dispatch_with_host_limit(effective_host_limit).is_empty());
        // Finishing 1 more drops to 1 -> admits strictly 1 (total converges to 2)
        scheduler
            .worker_finished(&w2[0].lease, scheduler::WorkerOutcome::Completed)
            .unwrap();
        let w3 = scheduler.dispatch_with_host_limit(effective_host_limit);
        assert_eq!(w3.len(), 1);
        assert_eq!(scheduler.running_count(), 2);
    }

    #[test]
    fn cncb_host_limit_caps_at_two_while_ebi_uses_remaining_slots() {
        let mut scheduler = Scheduler::new(transfer_limits(5)).unwrap();
        let make_file = |host: &str, name: &str| FileSnapshot {
            source: format!("https://{host}/{name}"),
            host: host.into(),
            destination: format!("/tmp/{name}"),
            expected_bytes: Some(1024),
            expected_md5: None,
        };
        for i in 0..4 {
            let k = scheduler
                .prepare(format!("cncb-{i}"), make_file("download.cncb.ac.cn", &format!("c{i}.gz")))
                .unwrap();
            scheduler.queue(&k).unwrap();
        }
        for i in 0..4 {
            let k = scheduler
                .prepare(format!("ebi-{i}"), make_file("ftp.sra.ebi.ac.uk", &format!("e{i}.gz")))
                .unwrap();
            scheduler.queue(&k).unwrap();
        }
        let work = scheduler.dispatch_with_host_limit(effective_host_limit);
        assert_eq!(work.len(), 5, "total running must fill configured 5 slots");
        let cncb_running = work.iter().filter(|w| w.file.host == "download.cncb.ac.cn").count();
        let ebi_running = work.iter().filter(|w| w.file.host == "ftp.sra.ebi.ac.uk").count();
        assert_eq!(cncb_running, 2, "CNCB per-host cap must stay <= 2");
        assert_eq!(ebi_running, 3, "EBI must immediately claim remaining 3 slots");

        // Verify download.big.ac.cn alias also enforces CNCB_MAX_PER_HOST (<= 2)
        let mut big_scheduler = Scheduler::new(transfer_limits(6)).unwrap();
        for i in 0..4 {
            let k = big_scheduler
                .prepare(format!("big-{i}"), make_file("download.big.ac.cn", &format!("b{i}.gz")))
                .unwrap();
            big_scheduler.queue(&k).unwrap();
        }
        let big_work = big_scheduler.dispatch_with_host_limit(effective_host_limit);
        assert_eq!(big_work.len(), 2, "download.big.ac.cn must also cap at 2 concurrent files");
    }

    #[test]
    fn publish_staged_file_respects_cancel_and_no_overwrite() {
        let dir = Directory::new();
        let stage_dir = dir.0.join(".biodl-stage-test1");
        std::fs::create_dir_all(&stage_dir).unwrap();
        let staged = stage_dir.join("sample.fastq.gz");
        let payload = vec![0x5au8; 64 * 1024];
        std::fs::write(&staged, &payload).unwrap();
        let final_dest = dir.0.join("out").join("sample.fastq.gz");

        let tok = CancellationToken::new();
        tok.cancel();
        let err = publish_staged_file(&staged, &final_dest, &stage_dir, Some(&tok)).unwrap_err();
        assert!(err.contains("cancelled"));
        assert!(staged.exists());
        assert!(!final_dest.exists());

        std::fs::create_dir_all(final_dest.parent().unwrap()).unwrap();
        std::fs::write(&final_dest, b"existing-user-data").unwrap();
        let err2 = publish_staged_file(&staged, &final_dest, &stage_dir, None).unwrap_err();
        assert!(err2.contains("已存在"));
        assert_eq!(std::fs::read(&final_dest).unwrap(), b"existing-user-data");
        assert!(staged.exists());

        std::fs::remove_file(&final_dest).unwrap();
        publish_staged_file(&staged, &final_dest, &stage_dir, None).unwrap();
        assert_eq!(std::fs::read(&final_dest).unwrap(), payload);
        assert!(!staged.exists());
        assert!(!stage_dir.exists());

        let svc = service(4);
        let l1 = svc.volume_delivery_lock(&dir.0.join("a.bin"));
        let l2 = svc.volume_delivery_lock(&dir.0.join("b.bin"));
        assert!(Arc::ptr_eq(&l1, &l2));

        // Verify kernel-atomic rename_noreplace refuses to overwrite existing files
        let nr_src = dir.0.join("nr-src.bin");
        let nr_dst = dir.0.join("nr-dst.bin");
        std::fs::write(&nr_src, b"new-content").unwrap();
        std::fs::write(&nr_dst, b"keep-existing").unwrap();
        let nr_err = rename_noreplace(&nr_src, &nr_dst).unwrap_err();
        assert_eq!(nr_err.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&nr_dst).unwrap(), b"keep-existing");
        assert!(nr_src.exists());
        std::fs::remove_file(&nr_dst).unwrap();
        rename_noreplace(&nr_src, &nr_dst).unwrap();
        assert_eq!(std::fs::read(&nr_dst).unwrap(), b"new-content");
        assert!(!nr_src.exists());

        // Verify staging space reservation accounting & RAII drop cleanup
        let g1 = svc
            .reserve_staging_space("t1", &dir.0, &dir.0.join("t1.part"), Some(1024))
            .unwrap();
        assert_eq!(lock(&svc.staging_reserved).get("t1").copied(), Some(1024));
        // Over-allocating impossible size (u64::MAX / 2) must fail cleanly without leaking
        let err_big = svc.reserve_staging_space("t2", &dir.0, &dir.0.join("t2.part"), Some(u64::MAX / 2));
        assert!(err_big.is_err());
        assert!(!lock(&svc.staging_reserved).contains_key("t2"));
        drop(g1);
        assert!(!lock(&svc.staging_reserved).contains_key("t1"));
    }
}
