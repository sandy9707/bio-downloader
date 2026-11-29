# BioProject source verification Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Show independently verified CNCB/GSA SRA, EBI FASTQ and AWS SRA coverage and honor explicit source selection without format fallback.

**Architecture:** Retain query-bioproject, check-download-size, existing queue and SRA/EBI tabs. A dependency-injected project-sources module bounds run inspection and performs HEAD-only reachability verification. Source rows adopt only verified run subsets; explicit source remains attached to subsequent tab checks.

**Tech Stack:** CommonJS, Electron IPC, Axios, DOM, node assert/vm injection tests.

---

### Task 1: Verify representations
- Create src/main/project-sources.js; modify main.js query and size handlers.
- Inject CNCB discovery, ENA resolver and HEAD probe. Inspect at most 4 runs, two run workers, bounded operation/global timeouts. Report checked/total, per-run states, partial coverage and verified files.
- Explicit CNCB/AWS/ENA checks must reject missing files rather than switch host or format. AWS candidates are never available without successful HEAD.

### Task 2: Preserve original queue interaction
- Modify renderer.js, index.html and preload.js only at project result and source selection integration.
- Render source/format/coverage/status and adopt verified subset into existing tabs with source constraint retained for repeat checks. Clear stale result state on new query/failure.

### Task 3: Focused regression tests
- Create scripts/check-project-sources.js with injected HEAD/discovery/ENA and real handlers/renderer vm slices.
- Run NODE_PATH=/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules node scripts/check-project-sources.js and existing format/source regression; expect exit 0. No external downloads or production changes.
