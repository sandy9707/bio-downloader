# Lite Compatibility Patch Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Prepare an offline, non-in-place patch adding existing UID to login and a read-only independent Lite entitlement endpoint.

**Architecture:** Exact unique anchors restrict modification to the existing login response and a newly registered endpoint. Bearer identity resolves through existing token and user records; Lite entitlement reads a separate key and never grants or writes.

**Tech Stack:** Node.js CommonJS, node:test, node:vm, fake Redis; no running server, remote access or production grants.

---

Plan stored under backend rather than docs/plans because this delegated task may only write backend and new tests. Execute directly under the already authorized local-only task; no separate worktree, commit, deployment, or delegation.

1. Create `backend/lite-compat-patch.cjs` exporting `patchSource(source)` and a CLI accepting explicit input/output, refusing existing outputs and same input/output. Strictly patch the unique original login response and insert a self-contained Lite handler before the original administrator section. Preserve all original login fields and writes.
2. Create `backend/lite-compat-patch.test.cjs`: patch the real read-only Pro source, compile with VM without executing server startup, extract and execute the actual inserted route and patched login against fake Redis. Cover numeric UID normalization, missing UID, auth/revocation/header mismatch, missing record, expired/trial/active/permanent, malformed/incomplete records, no writes and client contract validation.
3. Run `NODE_PATH=<Pro>/01_backend_server/node_modules node --test backend/lite-compat-patch.test.cjs`; expected all tests pass. Record exact schema and no-production-grants boundary in `backend/README.md`.
4. Freeze these files and send the parent a self-contained result. Parent separately owns source digest/backup/deployment; this task performs none.
