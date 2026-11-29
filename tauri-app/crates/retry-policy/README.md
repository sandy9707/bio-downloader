# retry-policy

Pure deterministic Rust policy, **not integrated retry execution**. No network, timers, filesystem, random generator, scheduler state or HTTP-library dependency. The host classifies failures and supplies current Unix milliseconds plus uniformly distributed random `u64` input.

## Contract

- `Budget::default()` starts at attempt **1** with at most **5 total attempts** and **120000 ms accumulated reserved wait**. All fields are serde-persistable. Reopening a process or receiving progress must not create a fresh default budget. A deliberate new user generation may create a new budget under host policy.
- `evaluate(&budget, Failure { class, tls_failure }, now_unix_ms, random)` returns `RetryAfter(Duration)`, `Stop(reason)` or `Deferred(reason)` without modifying budget.
- Only explicit timeout/refused/reset/aborted/unexpected-EOF/broken-pipe classes and HTTP429/503 are retryable. Unknown/permanent/TLS stops. The independent `tls_failure` veto wins over a mistakenly transient/HTTP class. A generic `is_connect` is NOT enough to classify transient: it can include TLS validation failures.
- Full jitter uses a caller-supplied random value mapped into 0 through `min(30000, 2000 * 2^(attempts-1))` milliseconds. No RNG or sleep here. The multiply-high mapping has at most one input-bucket difference; callers must provide fresh uniform entropy for full-jitter behavior.
- Valid Retry-After is a lower bound: delay is max(jitter, remaining Retry-After). Missing/invalid/past dates use normal jitter. HTTP-date parsing belongs to host, which converts to `UnixMillis`. Overflow defers; never wraps into immediate retry. A delay exceeding remaining wait budget is Deferred, not shortened. Fully spent budget stops, even if random input would choose zero delay.
- After accepting RetryAfter, `reserve_retry(delay)` returns a new budget with one additional attempt and conservatively reserved wait. The host must persist this with the next-attempt lease **before scheduling**, so a crash cannot reset the budget or duplicate admission. Cancellation before execution may leave a consumed reservation: conservative by design; no automatic refund. Submillisecond reservations round upward, never silently count as zero.

## Required host integration (not implemented here)

1. Persist budget per task/generation, failure diagnostics and nextRetryAt; retain the same task ID and validate attempt/generation leases on callbacks.
2. Select cancel/pause against retry timer; release worker slots during wait, append ready retries to the queue tail and recheck state before launch. Pausing/cancelling active HTTP still requires token cancellation and awaiting partial flush.
3. Enforce same-origin connection/retry limits, host cooldown for 429/503, and global fair queueing; this library is intentionally not a scheduler. Consider initially 2 active connections per origin and 1 retry admission per 2 seconds.
4. Validate safe partial/journal resume prerequisites before retry admission. Actual response Range/strong-ETag/source validation remains mandatory in the HTTP engine. Never erase old partials or change route/TLS trust to obtain success.
5. Deferred means no automatic timer/request without a separately authorized budget/policy decision. It must not silently reset budget or bypass Retry-After.
6. Active transfer duration is not bounded by the 120-second retry-wait budget. Large-file completion/size/optional MD5 verification is separate from policy tests and partial-progress probes.

```sh
cargo test --manifest-path Cargo.toml
cargo fmt --manifest-path Cargo.toml --check
cargo clippy --manifest-path Cargo.toml --all-targets -- -D warnings
```

No HTTP, Tauri host, transfer-core or other crate is changed by this package. Local unit/contract tests do not establish installed-product integration or network-performance superiority.
