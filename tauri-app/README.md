# BioDownloader Pro 3.0.0 — Tauri / Rust rewrite

This directory is the **in-development Pro native desktop rewrite**, not the separately maintained BioDownloader Lite product and not a published replacement for 2.3.3.

## Development status

The native host and IPC compile on macOS and Windows. The UI now preserves the existing Pro navigation and wires direct submission, explicit header-only source verification, task controls and account commands. Thirty-nine offline UI contract tests pass, including authoritative process-epoch envelopes and the native directory-picker boundary; browser checks covered disconnected rendering at 960/1200px. Native-window interaction is not yet accepted: the inspection tool timed out. Proxy downloads remain explicitly blocked at the IPC boundary until billing and sidecar ownership are integrated. Settings, legacy migration and other unsupported entries remain visibly disabled rather than simulated.

The task store and restart-safe scheduler are integrated: the macOS host passed 16 local tests including commit failure, restart fencing, explicit reauthorization, and cross-process ownership. The six crates and native host also passed an independent full regression before the next retry-integration changes. This does **not** establish arbitrary-crash safety or packaged-app acceptance. Bounded automatic retry is integrated for new Direct tasks, with 29 host tests including localhost early-EOF resume, persisted budgets, cancellation, and commit failures. The standalone policy has ten passing tests. Windows separately passed the 29 native-host tests and EXE build against the earlier frozen UI. That does not validate the subsequently changed UI, explicit probe API or installed application. Public-source full-file completion remains unverified. No installer or update manifest has been released from this directory.

With Rust/Cargo available on PATH, run `bash tauri-app/check-rust.sh` from the client worktree for crate and host checks. The script uses local fixtures, not production accounts or public downloads. Windows must run native tests separately.

## Runtime boundary

- Tauri 2 hosts the UI using the operating-system WebView.
- Rust owns task admission, persistence, concurrency budgets, transfer control, and native IPC. No bundled Electron or Node backend is permitted as a substitute for the rewrite.
- Existing protocol tools may be explicitly managed sidecars; they must have bounded concurrency, verified binaries, and per-task ownership.
- Download Center prepares and submits independent snapshots. Transfer List owns progress and pause/resume/cancel. Cancelling a lookup never cancels transfers.
- Only measured received bytes count as progress. Allocation size is not download progress.

## Compatibility and release gates

Preserve account/billing protocols, explicit direct mode, optional MD5 semantics, and safe legacy history/partial-file handling. Do not silently reinterpret an aria2/Axel journal as a Rust partial download. Do not delete old user data during migration.

Electron ASAR hot patches cannot replace the application runtime. The 3.0.0 release must offer a verified full installer and a tested migration path. Future native updates require signed Tauri artifacts.

Shipping is blocked until actual macOS and Windows packaged-app tests cover ordinary SRA and publicly downloadable HRA, concurrency, pause/resume, restart recovery, and file integrity. A local fixture, partial Range sample, or development-window test is not a substitute for a full source-file acceptance result.
