# CNCB Recovery Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add an explicit, bounded strong-ETag CNCB recovery mode to the existing native range engine, leaving default aria2 and ordinary native validation unchanged.

**Architecture:** Reuse NativeTransfer range validation, boundary hashes and append-only fsync journal. Add a CNCB strategy for official manifest binding, 8 MiB pieces, durable ten-attempt counters, delayed queue scheduling, and final size/MD5/full gzip validation. Fail closed without strong ETag in this implementation; no claim of broad CNCB compatibility.

**Tech Stack:** Node.js, axios, append-only hash-chained journal, crypto MD5, zlib streaming pipeline; loopback fixtures only.

---

### Task 1: Freeze explicit integration contract
- Create `src/main/native-transfer/cncb-recovery.js`; expose builder and validated capability.
- Require exact official HTTPS download URL, manifest size/MD5/provenance; no absent-MD5 activation.
- Recovery opts are explicit and structured-cloneable; default concurrency 2, user cap16, never automatic growth.
- Expose `journalDirectory` for main to supply a local profile directory, not remote NAS small state. Refuse incompatible legacy native header and other-engine state, never reinterpret old bytes.

### Task 2: Durable scheduling in existing engine
- Modify `src/main/native-transfer/index.js` and only if needed `journal.js`.
- Persist `attempt` before request, maximum ten requests per piece across restarts; persist retry deadlines and global throttle cooldown.
- Run one piece attempt per slot; failed pieces enter delayed queue outside healthy slots. Exhaustion does not abort other pieces, but prevents publication.
- Preserve strong validators and all response range/length/encoding/boundary checks. Pause is not retried as a network failure; interrupted requests remain conservatively charged.

### Task 3: Final publication gate
- Final official size + streaming MD5 and full gzip decompression to discard with output budget and pause checks before complete/publish.
- Revalidate existing published recovery output before reporting recovered completion.
- No final verification or exhausted piece may produce a published output.

### Task 4: Focused bounded verification
- Create `scripts/check-cncb-recovery.js` using loopback transport fixtures, no external downloads/customer tasks/NAS.
- Cover strong validator refusal, invalid206/error page, transient TLS simulation, durable counters/restart, independent progress after exhaustion, cancel, source change, final MD5/gzip rejection and cooldown records.
- Run `node scripts/check-cncb-recovery.js` and limited syntax/regression checks once, fix only focused failures.
- Send frozen interface, actual exit codes and safety limitations to parent agent. No commits across shared changes.

## Implementation checkpoint / limitations

- Implemented conservative **strong-ETag only** mode, not validator-free CNCB compatibility. Missing strong ETag fails closed; never auto-falls back to aria2 on the same fragments.
- Builder: `buildCncbRecoveryOptions({url, manifest:{url,size,md5,provenance:'cncb-official-manifest'}, connections:2, journalDirectory:absoluteExistingLocalProfileDirectory})`. Builder validates data, not trust: main must resolve evidence in its official-source registry. Capability third argument is only for explicit recovery calls to `connectionLimit`; ordinary aria2 policy remains one connection and the file lane remains shared.
- Only exact HTTPS official download host GSA/CRA/CRR `.fastq.gz` paths, no search/credentials/port; redirects cannot change the bound object. Journal header binds source URL + official manifest digest + strategy. Existing native/aria part state without matching recovery evidence is rejected, not imported.
- Small journal path is local-profile directory plus SHA256(canonical destination) `.cncb-journal`; large part remains destination `.biodl-part`. Caller is responsible for selecting a genuinely local profile directory (not a network mount); no NAS probing performed.
- Ten attempts are charged durably before each piece request. Paused/crashed in-flight attempts stay charged conservatively; pause never schedules a network retry. Probe/final conditional requests are single-shot outside piece quota in recovery mode.
- Recovery retry events expose `status`, raw `retryAfter`, and `retryAt`; main must forward throttle events into its persistent shared source lane, not wait for terminal failure. Own journal cooldown is restored before any startup probe.
- Final streaming MD5 and full gzip CRC/decompression discard gate defaults to 1 TiB uncompressed output maximum (caller may lower, cannot raise). File stat identity/timestamps are checked across verification. Non-cooperating malicious writers and nonlocal filesystem durability are not promised.
- Focused fixtures use only loopback with test-local transport substitution after official manifest validation; TLS failure is an injected EPROTO simulation, not a public TLS download. No external downloads, customer tasks, NAS, caffeine, launchd, packages or production writes.
- Initial focused invocation exit 1 because axios was not on this worktree resolution path. Reused existing local dependency NODE_PATH without installing. First dependency-enabled invocation exit 1 due fixture `/var` versus `/private/var` realpath mismatch; corrected fixture. Focused run then passed exit 0. Limited direct-source-policy and native-throttle-fields regressions passed exit 0; syntax checks passed.

