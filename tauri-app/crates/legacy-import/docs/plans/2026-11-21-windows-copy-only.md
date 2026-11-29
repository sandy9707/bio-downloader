# Windows Copy-only Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add an explicitly attested, experimental local fixed NTFS publication path without claiming ACL verification or directory durability.

**Architecture:** Keep schema2 and parser unchanged. Add a cfg(windows) backend using system APIs, no dependency changes. Default Windows destination remains blocked; opt-in is a caller trust attestation, with separate precommit durability acknowledgement. Parent handles native Windows verification; Mac tests are not Windows evidence.

**Tech Stack:** Rust std, kernel32 FFI, existing independent Cargo workspace.

---

### Task 1: explicit safety contract
Modify src/lib.rs and src/storage.rs. Add DestinationRoot::assume_trusted_local_ntfs_roots, preview durability reporting, ExplicitConfirmation::ack_windows_directory_durability and receipt durability. Default destination cannot commit on Windows. Preserve policy consent. Synthetic test confirmation helper acknowledges Windows limitation explicitly, never product auto-consent.

### Task 2: conservative native backend
Create src/win_storage.rs. Reject non-drive paths, remote/non-fixed/non-NTFS volumes, missing persistent ACL support; reject every reparse point including junctions. Open source with OPEN_REPARSE_POINT; query identity/link count before/after and compare current path. Refuse query failures and multilinks. Check canonical disjoint conservatively case-insensitive. Use MoveFileExW flags 0, same-volume sibling directories; never copy/delete or replacement fallback. Flush file contents; Windows directory flush is explicitly unavailable, not fsync success. Inheritance is an explicit caller-attested prerequisite, not an ACL audit.

### Task 3: tests and documentation
Modify tests/contracts.rs only for new acknowledgement; retain all Mac35. Add cfg(windows) integration/unit cases: default-blocked, missing durability consent, NTFS publication/idempotency, empty/nonempty target no-clobber, concurrent publication, hardlink rejection, junction rejection. All fixtures synthetic under caller-controlled temp root. No real profiles. Tests must fail on unsupported native test filesystem rather than skip silently.

### Task 4: verification and handoff
Run private cargo fmt --check, cargo test --offline --locked, cargo clippy --offline --locked --all-targets -- -D warnings with private CARGO_HOME/RUSTUP_HOME and target-legacy. Parent runs native Windows test suite and records OS/filesystem/actual executed tests. Before native evidence exists document Windows as implemented experimental candidate, not verified support. No host/UI/http changes, no commits or deploys.
