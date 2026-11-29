# acceleration-policy — offline policy experiment

**Not production acceleration, billing integration, or a durable ledger implementation.** Independent Rust workspace; no host/account-client/http/UI dependency or change. No network, process, sidecar, credentials, backend or database access. No invented start/end endpoint. Existing production Proxy admission remains blocked.

## Implementation plan and scope

Goal: test a conservative single-task completed-file billing reducer without I/O.
Architecture: clone candidate state, immutable task/account/publication/key bindings, full-state CAS commit, typed inert effects. serde is used for white-listed synthetic inputs and snapshots, never generic backend JSON. Stable opaque IDs must be supplied by a trusted caller, not derived from tokens.

1. Create independent manifest, empty library, and synthetic acceptance tests. Run offline tests first: expected compile failure for missing policy types (observed exit 101).
2. Implement only admission, file/billing state, callback fences, worker ownership and candidate commit. Run tests until green.
3. Add Direct callback matrix, lost durable ack and late reply cases; run offline fmt/test/clippy.
4. Record limitations here. No commits, release, production adapters or Shared tree modifications in this narrow task.

Files: [manifest](<Cargo.toml>), [library](<src/lib.rs>), [acceptance tests](<tests/policy.rs>), [independent lock](<Cargo.lock>).

## Exact state and effect plan

| Event / guard | Candidate state | Effects after caller durable commit |
|---|---|---|
| Direct admission | Billing Ineligible | None; every later callback still has no effects |
| Proxy admission | AwaitingCompletion | None; missing stable account or unsupported contract rejected |
| Verified publication identity + original size | File Published, IntentPending | PersistIntent, fixed original bytes and immutable key/account/publication |
| Matching durable intent receipt | Sending | SendConsume once |
| HTTP 2xx AND business success true | AckPending | PersistAck |
| Matching durable ack receipt | Settled | None |
| Independently contract-proven no-charge rejection | Rejected, frozen | RequireReview |
| Unknown/timeout/lost ack/HTTP errors without no-charge proof | Uncertain, frozen | RequireReview |
| Restart with Sending or AckPending | Uncertain, frozen | RequireReview, never resend |
| Restart with earlier state | Paused, frozen | Review only, never send |
| Pause/cancel/stop | Control paused/cancelled/stopping | CancelWorker if owned; retains worker until exact WorkerStopped |
| SidecarStopped | Frozen | Does NOT clear worker ownership |

HTTP 4xx/5xx alone and `success:false` alone do not establish no charge. The typed `verified_no_charge` flag is a **trusted contract assertion**, not inferred from HTTP. Contradictory success/no-charge input is conservatively uncertain. Reply bodies are not retained.

`Published` is caller-supplied verified completion evidence, not a filesystem stat check. Publication ID and completed size must match immutable admission. Network bytes are diagnostic only, never the charge amount. Duplicate completion cannot duplicate billing. Valid completion may arrive while cancellation is draining; file publication and billing remain distinct. Pause/cancel cannot revoke a remotely sent consume. Already-completed file settlement can still progress while worker drain completes.

## Transaction protocol — caller obligations

1. `state.reduce(event)` yields a non-Clone transaction and does not modify `state`. Stale task/generation/account epoch/owner epoch callbacks are no-ops; key/revision receipts are also fenced.
2. Persist `transaction.candidate()` by durable full-state/revision CAS under a single writer. Do not perform its eventual effects before this succeeds.
3. Only after storage success construct `required_receipt()` and call `commit(&mut state, receipt)`. Commit compares the exact candidate attestation and old state; failure releases no effect plan.
4. Dispatch the returned inert effects at most once. PersistIntent/PersistAck require corresponding typed receipts before the next billing phase. Sending itself must be durably committed before SendConsume is released.
5. If a storage commit fails, discard that transaction and all intended effects, freeze scheduling, and report PersistenceFailed against the last committed state. If even freeze cannot persist, stop the caller and recover conservatively. No memory-only state proves durable settlement.

The receipt is a **caller attestation, not cryptographic proof or real DB verification**. An API cannot force a dishonest/miswired caller to fsync. Returned effects are plain data; this crate cannot prevent an adapter from copying/resending them. External single-writer/CAS, global intent/key uniqueness and adapter execution discipline are mandatory gates.

Sending durable commit → send → response → durable ack has an unavoidable crash ambiguity. Even if a send never actually reached the network, restored Sending is Uncertain. No armed/sent recovery resend. `server_dedupe_verified=false` does not imply exactly-once; `exactly_once_guaranteed()` is always false even when the flag is true. No retry, alternate key, account reassignment, refund, balance adjustment, deletion or client-side ledger repair is offered. Uncertain requires separately authorized manual/server reconciliation.

## Strict input and recovery limitations

- `Admission`, event, fence, contract and reply DTOs reject unknown JSON fields recursively. There is no arbitrary string/URL/YAML/response-body field. Opaque IDs are nonzero 16-byte non-secret caller identifiers. This is a shape boundary, not a way to detect secrets deliberately encoded as bytes; caller provenance is mandatory. The library cannot prove account ID stability or that an ID is not a token hash.
- State and effects serialize only known typed fields. Unknown secrets-bearing structures cannot be inserted into typed state, rather than being silently stripped by serialization. Synthetic JSON tests cover top-level/nested rejection and serialized field absence. No real secret values are used.
- State deliberately does **not** implement Deserialize. This is not a disk ledger or safe restart adapter. StartupRecovered models a restart transition on an already trusted State; validation/loading/migrations remain unimplemented. Do not reconstruct old Sending as fresh admission.
- Single-task/single-worker ownership only; no multi-task ledger, lease manager, sidecar process handle, global account freeze or cross-task idempotency registry. The caller must block further charged work across the account on unresolved billing and prevent creating a second State for the same logical task/key.
- No generation advance/retry/account switch API: immutable lineage cannot migrate in place. No automatic Proxy-to-Direct route downgrade. No probe/update admission is implemented: callers must not route those jobs into this billable Proxy policy.
- No file identity verification, real publication receipt parsing, filesystem, HTTP, DB, real response adapter, host or UI integration. Reads of current account-client establish that its `Result::Ok` may contain HTTP errors: a future adapter must supply status plus explicit boolean success, not `.is_ok()`.
- VerifiedCompletedFileSizeV1 in tests is synthetic contract evidence only. Production contract, stable account identity, server dedupe scope/atomicity/retention and trusted publication evidence remain unverified. Do not use this enum value to bypass existing host Proxy gate.

## Offline validation

From the already configured private experiment directory (not this crate):

```sh
export CARGO_HOME="$PWD/toolchain/cargo"
export RUSTUP_HOME="$PWD/toolchain/rustup"
export PATH="$CARGO_HOME/bin:$PATH"
export CARGO_TARGET_DIR="$PWD/target-acceleration"
MANIFEST=../consent-client-20261024/tauri-app/crates/acceleration-policy/Cargo.toml
cargo fmt --manifest-path "$MANIFEST" --check
cargo test --offline --locked --manifest-path "$MANIFEST"
cargo clippy --offline --locked --manifest-path "$MANIFEST" --all-targets -- -D warnings
```

2026-11-21 local result: **15/15 integration tests passed**, fmt --check and clippy --all-targets -- -D warnings passed (combined gate exit 0). The initial red test compile failed with missing types (exit 101), followed by 12/12 and then the expanded 15/15 green suite. All jobs were collected.

Acceptance coverage: Direct no-effect callback matrix; identity/contract admission; candidate isolation, wrong receipt and CAS conflict; original-size amount despite higher network bytes; publication mismatch; one send; two-phase ack; business rejection versus uncertain; timeout/lost ack/recovery; stale fences; late success cannot repair uncertain; drain ownership and worker identity; strict JSON shapes. Entirely synthetic, no sockets or real accounts. This does not establish Windows/native packaging, sidecar ownership, persisted restart, backend dedupe or released business functionality.
