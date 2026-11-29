# Legacy Display Import Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Import explicitly selected legacy snapshots as non-executable, redacted display history without modifying originals.

**Architecture:** Strict bounded JSON parser rejects duplicates and unrecognized schemas. An opaque immutable preview binds source and destination identities, source hashes and safe projection to a confirmation digest. Exclusive staging and native no-replace publication preserve independent bundles.

**Tech Stack:** Rust, serde, SHA-256, UUID, platform no-replace rename, tempfile synthetic tests.

---

### Task 1: Contract tests
Create `tests/contracts.rs` before `src/lib.rs`. Cover 24 synthetic scenarios: baseline, revision, versions, syntax/duplicate keys, invalid rows, unsupported fallback, stopped activity, unverified completion, duplicate identity, secrets, URLs, modes, untouched sidecars, untouched malformed journals, path isolation, stale plans, concurrency, incomplete publication, inert paths, missing files/settings isolation, future/unknown fields, tampering, cancellation, and absence of task execution capabilities. Run `cargo test --offline` and record initial unresolved-library failure.

### Task 2: Pure parser and projection
Create `src/lib.rs` and `src/parse.rs`. Implement LegacyBytes, Limits, opaque ValidatedLegacy, SafeProjection and safe fixed-code errors. Reject arbitrary unknown keys without echoing names or values. Only enum/bool/integer and explicitly reviewed fields may reach output; arbitrary strings become fixed omitted labels. Verify byte/line/depth/record limits, UUIDv4, all row types, exact sizes and mode conflicts. Run tests.

### Task 3: Filesystem protocol
Create `src/storage.rs`. Require absolute explicit existing roots, reject symlink components and containment. Read only fixed settings/history files with bounded reads and identity checks. Recompute immutable preview at commit; require digest and independent acknowledgements. Use private staging files, fsync and native no-replace directory rename. Reject existing mismatched manifests. Listing validates exact manifest and hashes, ignoring only known staging names. Never read download targets or journals. Run tests.

### Task 4: Verify and document limitations
Run `cargo fmt --check`, `cargo test --offline --locked` and `cargo clippy --offline --locked --all-targets -- -D warnings`. README describes public API and generic limitations only. Explicitly document unsupported Windows publication, missing-file rejection, unsupported backup/localStorage and limits of crash/hostile-writer guarantees. No host integration, worker, SQL, network, task resume or releases.
