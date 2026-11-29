# task-store 3.0.0 — default schema v3, explicit publication schema v4

## Opt-in publication ledger (B1 only)

`publication::PublicationStore::open(path, PublicationOpenPolicy::CreateOrOpenV4)` creates an empty schema4 store or opens a validated schema4 store. Existing schema2/3 requires explicit `MigrateWithBackup { backup_path }`. The caller **must stop existing services and hold its external owner lock**. Migration uses SQLite backup into a create-new destination, then verifies the backed-up schema/revision/raw task payloads against the source inside an IMMEDIATE transaction. Existing backup paths (including symlinks) are rejected. Backup failure never starts migration; later failure rolls back all migration DDL. Backups are retained, including on failed migration, and must not be mistaken for successful migration receipts. Successful migration never auto-downgrades. Restore testing must use a separate path; never overwrite a live schema4 database with an old backup.

Migration preserves task payload bytes, ordering and revision; old tasks get no publication UUIDs. Store UUID is generated once with UUID v4. New task bindings require independent canonical v4 task/publication UUIDs. `PublicationCandidate` atomically replaces tasks and the complete ledger at one CAS revision. `Bind` accepts only a task absent from the previous snapshot; `Commit` accepts only an existing Bound row and fills committed_revision from that transaction. `Keep` preserves context and full receipt; `CleanupDone` only changes pending true to false, retaining receipt and its original revision forever. Dropping a bound task or ledger row is rejected. There is no schema4 recovery shortcut or file deletion API.

The typed receipt is stream schema2 with required proof1 (the JSON object corresponding to HTTP's `Some(StreamCleanupProof)`). Unknown fields/versions, invalid UUID/hash/path/identity/size and inconsistent Completed metadata are rejected. `observed_total=None` stays unknown; file length never fills it. Unix opaque device/inode values retain their full u64 range. This library checks proof structure and internal consistency, **not real filesystem ownership/content**. Metadata SHA256 is a canonical tuple fingerprint, not encryption or authorization.

Nine BEFORE triggers guard INSERT/UPDATE/DELETE on tasks, ledger and meta. Their connection-local, non-deterministic UDF is false except during a fully validated CAS write transaction; private RAII resets it on error/unwind, including commit failure. Pre-opened legacy connections without the UDF fail writes. Trigger definitions are checked when reading schema4. This protects accidental legacy writers, not hostile code with arbitrary SQL/DDL authority. Old `Store` continues to create schema3 and refuses schema4 on open and on every subsequent snapshot/commit/recovery transaction.

B1 has no HTTP/host/UI integration, no ACK execution, no auto-resume, no real profile migration, and no claim of Windows publication or physical power-loss durability. The standalone receipt fixture is byte-identical to HTTP's schema2 fixture (SHA256 `4828b809462b4c08b9d18a3377b9f698d8b64b1837858e933c59874b895a1d7d`): wire roundtrip, nested unknown-field rejection and unmodified typed semantic validation are tested with task ID `golden-task`. This is a synthetic contract check, not host integration. B2 host wiring requires a separate gate.


Standalone unpublished Pro persistence library: SQLite bundled, no host/scheduler dependency, networking, accounts, singleton, default profile discovery or legacy import.

## API

```rust,no_run
use task_store::{Store, Result};
fn startup(path: &std::path::Path) -> Result<()> {
    let mut store = Store::open(path)?;
    let snapshot = store.snapshot()?;
    // Explicitly, before any workers exist; this does not start downloads:
    store.recover_interrupted(snapshot.revision)?;
    let snapshot = store.snapshot()?;
    let _revision = store.commit(snapshot.revision, &snapshot.tasks)?;
    Ok(())
}
```

- `Store::open(impl AsRef<Path>) -> Result<Store>`: explicit file-backed path, parent must exist. Empty path/`:memory:` rejected; URI mode disabled. Open never changes task states.
- `snapshot(&self) -> Result<Snapshot { revision: u64, tasks: Vec<StoredTask> }>`: consistent read transaction, initial revision 0, ordered list.
- `commit(&mut self, expected_revision: u64, tasks: &[StoredTask]) -> Result<u64>`: full-list replacement under SQLite IMMEDIATE transaction, fresh revision CAS, revision increments once. Stale callers get `StaleRevision {expected,actual}`; re-read and deliberately reapply intent, never resend stale full lists with a new revision. Empty list deliberately removes owned task records, not files.
- `recover_interrupted(&mut self, expected_revision: u64) -> Result<u64>`: explicitly recovers **all nonterminal states including Queued and Paused**: Cancel intent becomes Cancelled, all other nonterminal records become Paused. Terminal states remain unchanged; every desired_control normalizes to Continue. Retry reservations become Suspended; Cancel intent clears the reservation but preserves every budget counter and failure code. Other fields, including generation, remain unchanged. Changes increment revision once; already normalized no-op retains revision, still checks CAS. This never starts workers. Host may instead perform its own single CAS to combine equivalent recovery with generation fencing; do not run both as independent uncoordinated steps.

Revision is the durable store commit version, **not** transfer-core event `last_sequence`. No redundant event_sequence is exposed. UI must use its host epoch/sequence separately and emit committed state only after commit succeeds. Store persists explicit desired_control metadata but provides no cross-process execution lease or live scheduling policy; host owns worker fencing and commit-before-side-effect ordering.

## Typed task data

`StoredTask` fields:

```text
id: String
generation: u64
state: TaskState
desired_control: DesiredControl // Continue (default), Pause, Cancel
retry: Option<StoredRetry> // default None; no implicit budget enrollment
observed_total: Option<u64> // default None
verification: Verification // Unchecked (default), Md5Verified { digest: String }
source: StoredSource
destination: PathBuf
expected_size: Option<u64>
expected_md5: Option<String>
coverage_bytes: u64
received_network_bytes: u64
network_mode: NetworkMode
last_error: Option<String>
```

- TaskState: Queued/RetryWaiting/Preparing/Running/Paused/Completed/Failed/Cancelled. NetworkMode: Direct/Accelerated, no proxy configuration or credential fields. serde uses snake_case, unknown task/source fields rejected.
- IDs nonblank/unique. All integer fields fit `i64::MAX`; no truncation. `coverage_bytes <= expected_size` when known; **received_network_bytes may exceed expected_size** because retransmissions count. Neither field is a trusted resume offset, disk durability proof, or MD5 verification. Completed does not establish verified MD5.
- `observed_total` is independently checked against i64::MAX; known observed_total must cover coverage_bytes. It never overwrites expected_size and need not equal expected_size: mismatches are preserved for host interpretation, not silently repaired.
- `Verification::Md5Verified { digest }` requires 32 ASCII hex characters. This records a historical full-file verification assertion, **not current local file identity or a fresh check**; Store does not hash files or infer verified state from Completed/expected_md5. Digest can differ from expected_md5 in raw historical data; host must not infer reference-match success from this field alone. Unknown fields inside verification are rejected.
- The three new metadata fields have serde defaults solely for this unreleased v2 format: absent desired_control=Continue, observed_total=None, verification=Unchecked. Defaults are not evidence a check happened or an old cancel intent was durable. These defaults persist in schema 3; v1 remains rejected.
- coverage is last observed file coverage. Its meaning is separate from cumulative actual received traffic; never clamp network statistics to file size. Unknown expected size is None.
- Destination is a nonempty PathBuf (serde requires compatible Unicode); no directory creation/scanning/deletion is performed. MD5, when present, is 32 ASCII hex characters. Host must scrub last_error and other caller-controlled labels/IDs/paths; this library is not a general secret detector.

## Durable retry metadata (no retry executor)

`StoredRetry { budget: StoredRetryBudget, reservation: Option<RetryReservation>, last_failure: Option<SafeFailureCode> }`.

- Budget: `attempts:u32, max_attempts:u32, waited_ms:u64, max_wait_ms:u64`. Attempts includes initial and reserved attempts; require `1 <= attempts <= max_attempts`, `waited_ms <= max_wait_ms`, signed SQLite range for all u64 fields. No refunds on pause, cancellation or restart.
- Reservation: `reservation_id:String, delay_ms:u64, not_before_unix_ms:i64, status:RetryReservationStatus`. UUID must use the 36-character hexadecimal/hyphen representation and be nonnil; host generates UUID uniqueness. Delay fits i64 and is <= already-reserved waited_ms, with attempts>=2. Checked `not_before - delay >= 0` enforces a representable nonnegative reservation base time. No current-clock access or sleep occurs here; persisted wall time is context, not permission to skip a server delay.
- Status Waiting requires TaskState::RetryWaiting; Suspended requires Paused; Queued requires Queued or Running (dispatch may retain the marker). RetryWaiting requires a Waiting reservation. Terminal tasks cannot retain reservations; budgets/failure codes may remain. Invalid combinations fail rather than being repaired by commit. Host must normalize its candidate before persistence.
- SafeFailureCode: Timeout/Refused/Reset/Aborted/UnexpectedEof/BrokenPipe/Http429/Http503/Tls/Permanent/Unknown/AttemptsExhausted/WaitBudget. Serde snake_case; raw error/source chain/Retry-After strings have no fields. Nested retry structs reject unknown fields. This is a DTO, not a retry-policy dependency or decision engine.
- Explicit recovery converts Waiting/Queued reservations to Suspended and tasks to Paused. Cancel intent becomes Cancelled and clears only the reservation; budget remains unchanged. Repeated recovery is a no-op. No timers, network, policy evaluation, budget resets, automatic queueing or generation changes are performed.

## Source safety

```text
StoredSource::PublicUrl(String)
StoredSource::NeedsAuthorization {
    display_label: String,
    source_identity: String,
}
```

- PublicUrl requires parsed HTTP(S) with a host, no userinfo (including empty userinfo), query or fragment; whitespace/control characters are rejected. This **does not prove a path/hostname has no secrets**. Host may choose this variant only for a known public source. Do not classify arbitrary pasted URLs as public solely from syntactic validation.
- NeedsAuthorization accepts only `display_label == AUTHORIZATION_REQUIRED_LABEL` ("Authorization required"), and a 64-character ASCII hexadecimal `source_identity` representing SHA256 of the original source. Caller computes this hash from the complete original URL; Store can validate hash format, not the source it represents. The hash is not a download URL, authorization, encryption or a way to reconstruct the original input.
- Do not include path/query/original URL in display_label. There is no proxy secret slot. Runtime credentials and original signed URLs remain outside this crate in memory only.
- NeedsAuthorization is valid durable metadata even while an existing authorized in-memory attempt runs; it is **not permission to restart it**. Host UI must clearly show authorization required on restart, obtain explicit authorization/source before resume, and never strip query and download the redacted result. Missing accelerated configuration must not fall back to Direct.
- Store validates before serializing/inserting invalid sources, and its validation errors do not echo rejected URLs. Raw unknown JSON/database errors are not guaranteed universally redacted: host should expose fixed error codes instead of arbitrary error Display strings.

## Version and preservation policy

Schema is `PRAGMA user_version=3`, application ID `0x5054534b`. Only truly empty version-0, application-ID-0 databases initialize. Valid owned schema 2 explicitly migrates to 3 inside the open transaction: only user_version changes; payload strings, task ordering, revision and user files are untouched. Validation failure rolls back the version change, preserving original bytes. Missing retry remains None, never granted a fresh budget. Schema version is independent of the caller's file name (an existing transfers-v2.sqlite3 path may hold schema 3). This bump makes older schema-2 readers reject RetryWaiting rather than mistake it for compatible data. **Version 1 is explicitly rejected as UnsupportedSchema(1), without migration or data reset.** Future versions, foreign schemas/IDs, invalid payloads and corrupt databases fail closed; no legacy profile import occurs.

Existing v1 bytes are preserved, including any old URL data already present. Rejection does not copy those values into a new database or log. A future explicitly authorized migration must use a distinct target, map old received to network accounting rather than coverage, treat coverage as unknown, and convert unsafe sources to authorization references without copying credentials. It must not delete or overwrite the old database automatically.

SQLite uses synchronous=FULL and a five-second busy timeout. New databases use SQLite's default rollback journal; existing journal mode is not forced. SQLite manages its transaction journal adjacent to the explicit DB path; the crate never manually deletes DBs, journals, output files or unknown files. Local transactional guarantees do not prove arbitrary power-loss, storage hardware or network-filesystem durability. No packaged host/cross-platform/real-network acceptance is claimed.

## Evidence

`cargo test --locked`, `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings` with the supplied isolated toolchain/target. All fixtures use tempfile and synthetic inputs. `tdd-red.log`/`tdd-green.log` retain schema-v1 history; `tdd-v2-red.log` records v2 tests failing against missing fields/types before implementation; `tdd-v2-green.log` and `clippy-v2.log` record initial v2 checks. Latest control/observed-total/verification extension records its actual missing-API RED in `tdd-control-red.log`, final 21 passing tests in `tdd-control-green.log`, and strict lint in `clippy-control.log`. Schema-3 retry TDD is in `tdd-retry-red.log` (missing APIs), `tdd-retry-green.log` (21 original + 5 retry/migration tests), and `clippy-retry.log`.
