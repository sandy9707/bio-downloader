# Source resolver Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Independently resolve ENA run FASTQs and GSA-Human project manifests without file probes/downloads.

**Architecture:** Pure, strict metadata parsers produce typed manifests. A bounded reqwest rustls reader uses explicitly chosen direct/proxy routing, no redirects, a deadline, and no TLS bypass. Access decisions precede archive reads; file source reachability stays pending.

**Tech Stack:** Rust 2021, reqwest/rustls, serde, scraper, calamine, tokio.

---

Scope exception: all code/docs/tests remain under this crate, no host changes or commits. Parent separately owns Shared registration. Runtime live evidence is private, not a fixture.

### Task 1: Pure parser contracts
Create `src/lib.rs`, `src/parse.rs`, `tests/parsers.rs`. Reuse public/synthetic Shared project replay and official one-run metadata workbook. Test ENA identity/path/cardinality; HRA bound access, pending/controlled/withdrawn, file-row pagination, exact directory sizes and wrong R2 FTP association. First run `cargo test --test parsers` with parser stubs and record failures. Implement parsers; rerun to green.

### Task 2: Metadata transport
Create `src/http.rs` and `tests/http.rs`. Test loopback 302/403/HTML challenge rejection, bounded bodies, timeout, exact endpoint paths, no HEAD/file requests. Implement explicit NetworkConfig and read-only Resolver. Public source candidates remain pending even after metadata succeeds. No inferred availability from HTTP errors.

### Task 3: Integration and evidence
Create `examples/manifest.rs`, README. Run `cargo test`, `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings` using private CARGO_HOME/RUSTUP_HOME and target-resolver. Optionally one explicit HRA006275 lookup (metadata only); save full result to parent's authorized private baseline path, not crate. Report exact number/partial reasons, never fill missing sizes/hashes from guesses. No general BioProject/HRR/GSA support claimed.
