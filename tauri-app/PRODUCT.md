# BioDownloader Pro

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

User-selected Tauri 2 + Rust desktop rewrite, version 3.0.0. HTML/CSS/JavaScript render in the system WebView; Rust owns downloads, account API calls, source resolution and persistent state. No embedded Electron/Node backend substitute.

## Users

Existing Pro users downloading biological sequencing data by accession or file URL. The rewrite must preserve familiar workflows and existing data rather than require users to learn a new product.

## Product Purpose

Query sequencing file manifests, select files and routes, submit independent download tasks, and reliably observe and control their transfers.

## Operating Context

On 2026-11-21 the user explicitly confirmed preserving existing Pro workflows: Download Center performs queries and file selection; Transfer List independently manages downloads. Account, settings, history and old partial files require compatible migration. Cancelling a query must not cancel existing transfers.

## Capabilities and Constraints

- Native target platforms include macOS and Windows; Linux compatibility remains a release consideration for existing users.
- Preserve explicit direct mode without application proxy or accelerated billing. Never silently switch accelerated tasks to direct.
- MD5 is optional reference verification. Not verified is not equivalent to corrupt.
- Permission-denied or verification-required sources must remain explicit; do not bypass access controls or disguise failures as empty successful manifests.
- Legacy engine checkpoints must not be reinterpreted or deleted by the new engine.
- Explicit legacy aria2 recovery-copy owner is being integrated: select one `.biodl.json`, supply exact original URL, confirm old application stopped and disk cost, preserve originals, copy to a new leaf and use fixed hash-verified aria2. Single active recovery only; independent durable copy records, no automatic restart or scanning. Source support is macOS arm64 (macOS 14+) and Windows x64/MSVC guarded HTTP(S) with strong ETag and verifiable complete pieces; Axel, selectedPlain and other protocols remain unsupported. Windows Round79 localhost copy/cancel/explicit-resume passed with full 8MiB SHA-256, unchanged source identities/mtime/hashes and owned-child cleanup. Windows requires the pinned 16-resource runtime including legacy.dll; absent/mismatched resources disable the action. This is post-3.0 source work, not a change to shipped 3.0 artifacts, full original-engine parity, native-UI or installer/release acceptance. The next Windows packaging overlay must include legacy.dll; historical release overlays must not be rewritten.
- Full installation is necessary for the runtime migration; an Electron ASAR patch cannot install Tauri.
- Cloud-download service remains offline. No automatic campus-network detection or privacy probes.
- Desktop UI does not expose the standalone website's subscription-management entry.
- Normal UI now exposes explicit account-bound managed acceleration enable/close and accelerated submission on macOS arm64 with verified resources. Successful files persist Completed plus a nonsecret settlement-pending marker before one-shot legacy consume; failures remain pending, never automatically recharged. Direct stays explicit and unbilled. This is local integration, not real-account/subscription acceptance or redistribution approval. Windows acceleration is disabled pending startup readiness; SS three AEAD ciphers/Trojan TCP strict schema is not evidence of real subscription compatibility. Settings migration, broader protocols and full workflow parity remain unfinished.
- Settlement metadata stores only a random anonymous binding and pending/confirmed result, never a token or replay authority. Restart does not retry consumption. Use the isolated Pro3 profile; do not automatically downgrade an older app onto this schema. This does not provide backend atomicity or cross-version exactly-once billing.
- Legacy history defaults to strict parsing. The existing explicit limited compatibility preview remains preview-only, recognizing and omitting only three known persisted engine fields; other unsupported settings still reject. A separate experimental compatibility-save mode is available only when the default-off host feature and runtime capability permit it (macOS/Linux, never Windows or validation host). It requires a fresh preview, individual acknowledgements, confirmation and a separate save action. It saves only an independent read-only display copy, never MD5/preferences, credentials or download/checkpoint recovery; accounts require login again.
- Compatibility publication, current readability and directory-sync completion are separate facts. A published copy with unconfirmed durability must not appear as an ordinary failed save or offer automatic retry. Query the in-process outcome or reread history; after restart, reading verifies content, not prior directory durability. Strict and compatibility histories have independent namespace/importId identity and errors; no automatic merge or deduplication.
- Host source wiring and synthetic/mock controller/DOM tests are not native IPC, dialog, WebView, real-profile, power-loss or product/release acceptance evidence.

## Brand Commitments

Preserve the BioDownloader Pro identity and existing operation terminology. The user approved continuity of workflows, not a new brand or additional performance claims.

## Evidence on Hand

Rust core and macOS host tests cover transaction failure, restart fencing, typed source authorization and bounded retries. Localhost early-EOF resume completed a 1MiB fixture with full MD5 verification. Public HRA tests received partial bytes but did not complete files. Windows HTTP-library tests passed; full native-host validation is underway. No 3.0.0 installer has passed acceptance or been released.

## Product Principles

- Preserve user data and make recovery explicit.
- Separate source preparation from transfer ownership.
- Show observed progress, durable state and verification status truthfully.
- Fail safely on ambiguous source identity, permissions or persistence.
- Claim completion and compatibility only within verified evidence.
