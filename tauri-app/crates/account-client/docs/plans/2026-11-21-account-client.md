# Account Client Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Implement the existing desktop account contracts in a standalone Rust crate without exposing tokens or arbitrary URL dispatch to UI.

**Architecture:** AccountClient owns a private in-memory Session and fixed backend. ApiAction is a closed deserializable enum; UiResponse strips secrets while preserving backend business payloads. Transfer consumption is a separate trusted-host function, not an action.

**Tech Stack:** Rust 2021, reqwest 0.12 with rustls, serde/serde_json, Tokio tests, std localhost TCP mock.

---

Only files under this crate may change. No host manifests, production requests, credentials, git commits or backend modifications are authorized. The implementation was executed directly in this session per the explicit assignment; no further agents are delegated.

### Task 1: Contract tests

Create `src/tests.rs` and minimal `src/lib.rs`. Cover login/register source=desktop, info version=3.0.0, every original API method/path/body, private token storage, JSON token stripping, sanitized Debug/errors, action input rejection and standalone consume dedupe. Use 127.0.0.1 ephemeral sockets only.

Run `cargo test --offline --manifest-path Cargo.toml`: expected initial failure because AccountClient/ApiAction do not exist. Observed exit 101 with missing symbols.

### Task 2: Implement adapter

Implement `src/lib.rs` with typed enum, no generic URL/path public method, fixed production endpoint, disabled redirects, 10-second auth / 15-second default bounded requests, private session, and 1 MiB response limit. Preserve structured business errors regardless of HTTP status. Authentication requires HTTP success, success=true, and nonempty token. Add exact original consume body with optional native-prefixed dedupeKey; no retries or scheduler side effects.

Run `cargo test --offline --manifest-path Cargo.toml`: initial six of seven tests passed; the rejection test exposed serde unit variants accepting extra fields. Replace fieldless unit variants with empty struct variants so deny_unknown_fields is effective. Add missing-session, reset rotation, malformed/oversized response and nested/echoed secret tests.

### Task 3: Verification and handoff

Run `cargo fmt --manifest-path Cargo.toml`, `cargo test --offline --manifest-path Cargo.toml`, `cargo clippy --offline --manifest-path Cargo.toml --all-targets -- -D warnings`, and `cargo fmt --manifest-path Cargo.toml --check` under the user-provided isolated Cargo/Rustup/target environment. Fix all diagnostics. Document actual routes and unimplemented host/transfer integration in README and report to the parent agent. Do not call a real backend or claim GUI/platform acceptance.
