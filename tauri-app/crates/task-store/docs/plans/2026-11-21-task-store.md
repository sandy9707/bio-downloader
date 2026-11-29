# Task Store Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add an isolated explicit-path Pro 3.0.0 SQLite task persistence library.

**Architecture:** SQLite immediate write transactions serialize revision CAS and full-snapshot replacement. Typed serde JSON records preserve task metadata; application_id and user_version identify owned schemas. Startup recovery is explicit and only pauses interrupted tasks.

**Tech Stack:** Rust 2021, rusqlite bundled, serde_json, tempfile.

---

Scope overrides generic skill defaults: all new files live within this crate; no commits or external plan files, no host edits, no delegation.

### Task 1: Contract tests (RED)
Create `Cargo.toml`, `src/lib.rs` skeleton and `tests/store.rs`. Test empty/open, save/reopen, two-connection stale CAS, simultaneous writers, duplicate atomicity, checked integers, corrupt/future/foreign database preservation, explicit recovery, state transitions, invalid metadata. Run `cargo test --manifest-path Cargo.toml` with the user-provided isolated toolchain and target. Expect unimplemented API failures before adding implementation.

### Task 2: Persistence (GREEN)
Implement typed records and `Store::{open,snapshot,commit,recover_interrupted}` in `src/lib.rs`. Validate integers and duplicates before writes; acquire IMMEDIATE transaction before revision comparison. Create schema only for empty schema version 0 databases with no foreign application ID or objects; reject future versions. Read snapshots in a single transaction. Run the same tests to green.

### Task 3: Review and documentation
Add `README.md` with API, explicit recovery/no-auto-resume, full replacement/CAS retry obligations, secret-free inputs, integer limits and durability limitations. Run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and locked tests. Report exact counts/results to parent; no network transfer or account/legacy profile work.
