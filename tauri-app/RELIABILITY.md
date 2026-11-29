# Reliability gates before Pro 3.0.0 release

This is a development checklist, not a claim that the implementation meets every gate.

## Observed network failures

Independent macOS curl and native Rust tests, plus a Windows native Rust test, received partial HRA data and encountered early disconnects or bounded cancellation. One subsequent connection was refused. These observations do not establish a framework, source-server, or proxy-specific cause. Source metadata queries may separately encounter an upstream verification page. Never treat an error as a successfully resolved empty manifest.

## Bounded retry contract (implemented for new Direct tasks)

The native host passed 29 local tests on macOS and Windows, including injected early EOF followed by strict Range resume. Proxy tasks and historical records without a retry budget do not automatically opt in. Public-source full-file acceptance is still outstanding.

- Retry only classified transient transport errors (timeout, refused/reset/aborted connection, unexpected EOF, broken pipe) and explicitly supported HTTP 429/503 responses. A generic connection error is insufficient because certificate failures can be wrapped as connection errors.
- Certificate/hostname validation errors take precedence and stop. Never disable TLS checks or silently switch proxy/direct routes.
- New Direct tasks receive at most five attempts including the first and 120 seconds of reserved retry waiting. Manual retry preserves rather than resets this budget; conservative waits after restart can exceed the reserved elapsed-time estimate. These are retry budgets, not a whole-file deadline; large files may take longer to transfer. Persist budgets so restarting cannot reset them silently.
- Use exponential full jitter with a 30-second cap. Honor Retry-After as a minimum; if it exceeds the remaining budget, defer visibly rather than shorten it.
- Retain the task ID. Fence callbacks and timers by generation and attempt. Pause/cancel interrupts the wait; stale timers cannot revive a task.
- Release active connection slots during backoff, then join the shared queue fairly. All attempts remain subject to global and per-origin limits.
- Keep partial data. Resume requires matching source identity, a strong validator, and a known total; validate the actual 206 response and range. Never restart from zero by deleting partials without an explicit user decision.

## Persistent acceptance contract

Task acceptance must follow the database transaction, not precede it. Candidate scheduler mutations remain invisible until commit; no worker may start from an uncommitted candidate. Controls persist their intent before acknowledging success. A final-file publication followed by database failure is a recoverable persistence fault, not permission to redownload or delete the file.

Startup takes an exclusive profile lock, loads a validated schema, fences old generations, and saves recovery before opening admission. Nonterminal tasks do not automatically resume. Sources needing renewed authorization remain blocked; a redacted URL must never become an executable URL.

## Release evidence still required

- Keep the passing local fault-sequence tests for retry budgets, Retry-After, cancellation, fairness and persistence failure as regression gates. Extend acceptance to real crash cutpoints around final-file publication and database acknowledgement.
- Real macOS and Windows restart/resume tests followed by complete SRA and HRA files with independently checked sizes and available reference hashes.
- Installed Tauri application tests, not just a Rust example executable.
- Legacy settings/history migration, explicit unsupported-checkpoint handling, full-package upgrade and rollback.
- Sidecar ownership, accelerated billing, optional integrity verification, and removable-filesystem compatibility.
