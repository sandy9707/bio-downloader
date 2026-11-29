# Run source matrix Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Implement the user's Run-row/source-column table with immediate Run rendering, first-row-only automatic checking and explicit whole-column size verification.

**Architecture:** Preserve BioProject resolution, original queue and source-constrained size checks. Separate Run discovery from source checking so the full table renders before network checks. First-row observed results may be visually inherited by other rows, but inherited blue cells remain unverified and can never authorize queue adoption. Column verification replaces each inherited cell with real outcomes, using bounded batches, explicit progress and stale-generation fences.

**Tech Stack:** Original Electron/vanilla renderer, CommonJS source resolver, IPC and Web bridge.

---

1. Read current source resolver/IPC/UI; update existing focused tests for matrix shape, first-row-only automatic checks, and independent per-source validation.
2. Change BioProject query to return all Runs without source scans. Render Run IDs immediately in the first column and CNCB/GSA, SRA and EBI columns.
3. Automatically check only Run 1 against each source. Mark actual available results green, inherited cells blue with explicit unverified text; absent/failed/unknown remain distinguishable. Never represent inheritance as evidence.
4. Add one size-check action at the bottom of each source column. Validate all Runs in bounded batches and update each result/progress. Only explicit successful verified files may enter the original queue; report failures and partial adoption, preserve formats and never silently substitute sources.
5. Fence stale responses after project changes/cancellation; forward source parameters through preload/Web; sync original Web HTML.
6. Run focused source/renderer/handler checks and syntax/sync checks. Update installed application only after source freeze. Validate installed page, matrix DOM and first-row behavior; do not download customer data or use fixtures as official public-source evidence.

No account/backend/version or release changes are included in this UI iteration. No commits or public publication.
