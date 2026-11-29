# Explicit Display Policy Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Preserve explicitly consented local history labels without importing credentials or execution capabilities.

**Architecture:** Existing parsing/preview APIs remain MinimalRedacted wrappers. New with-policy APIs project source-field allowlisted inert strings; policy and exact original-field categories are bound into v2 projection/digest/manifest. Commit requires an independent ack_local_labels for LocalHistoryLabels; v1 bundles fail closed without rewriting.

**Tech Stack:** Rust, serde, existing independent Cargo workspace and private toolchain.

---

Scope overrides generic workflow: no worktree, Git commit, external plan files, UI, host, HTTP or Windows changes. Execute directly in this delegated session.

### Task 1: API and projection
- Modify src/lib.rs and src/parse.rs; preserve default entry points and add DisplayPolicy plus parse_legacy_with_policy.
- Add typed display-only local path fields and nested fileObj label projection. Copy only name/sourceName/savePath/targetDir/saveDir and settings.defaultDir. Do not copy folder/backupPath/URL/error/account fields.
- Reject controls/oversized text as before; redact URL-like strings conservatively without claiming a secret detector.

### Task 2: Protocol binding
- Modify src/storage.rs; add preview_import_with_policy, manifest policy/schema/original categories, digest v2 and policy-preserving rereads.
- Add ExplicitConfirmation.ack_local_labels; require it only for opt-in, never manufacture consent.
- Reject existing manifest v1 and unknown versions explicitly; do not silently omit or rewrite them.

### Task 3: Synthetic contracts and documentation
- Extend tests/contracts.rs: default compatibility, opt-in exact fields, nested labels, Unicode/HTML, URL/control/size rejection, independent ack, different digests, private modes, credential sentinels, tampering and v1/future rejection.
- Update README.md with exact allowlist, version policy, explicit privacy boundary, no UI escaping guarantee, and no actual profile access.

### Task 4: Validation
Run private cargo with CARGO_HOME/RUSTUP_HOME pointing to private toolchain/cargo and toolchain/rustup, CARGO_TARGET_DIR to private target-legacy: fmt --check; test --offline --locked; clippy --offline --locked --all-targets -- -D warnings. Collect all jobs. Existing tests must remain passing. Inspect scope and ensure independent lock only, no parent workspace or frozen source changes.
