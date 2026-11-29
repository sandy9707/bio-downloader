# legacy-import — experimental display-only snapshot adapter

**Experimental display-only adapter, not a migration-ready product feature.** Default `DisplayPolicy::MinimalRedacted` preserves the prior fixed-label behavior: no original names or paths. Only explicit `DisplayPolicy::LocalHistoryLabels` selection before parsing/preview permits bounded original labels. No host or UI is connected; no automatic import, real-profile discovery, task creation, network access or resume is added.

## API

```rust,ignore
let input = parse_legacy(LegacyBytes { settings: settings_bytes, history: history_bytes }, Limits::default())?;
let safe = project_display(&input); // pure; contains no executable source or task handle
let src = ExplicitSource::new(explicit_absolute_old_root);
let dst = DestinationRoot::new(explicit_absolute_new_root);
let plan = preview_import(&src, &dst, Limits::default())?;
// Show plan.projection(), omitted categories and restrictions; obtain real user consent.
let consent = ExplicitConfirmation {
    plan_digest: plan.plan_digest(),
    acknowledge_history_only: true,
    acknowledge_no_auto_resume: true,
    acknowledge_relogin: true,
    acknowledge_settings_display_only: true,
    source_application_stopped: true,
    ack_local_labels: false, // independent consent; never inferred or auto-set
    ack_windows_directory_durability: false, // Windows requires separate risk consent after preview
};
let receipt = commit_copy_only(&plan, consent, &src, &dst)?;
let display_partitions = list_imported_history(&dst)?;
```

The example's booleans illustrate the API, not permission to auto-confirm. Callers must obtain each acknowledgement after presenting the exact digest-bound preview. Cancellation requires no commit call. Both roots must already exist, be absolute, disjoint, non-containing and free of symlink components. Only explicitly selected `settings.json` and `transfers.json` are read. Both are required; a missing file rejects the batch. There is no profile discovery or backup fallback.

## Explicit local-label policy and privacy boundary

Existing `parse_legacy(bytes, limits)` and `preview_import(src, dst, limits)` always use `MinimalRedacted`. New pure `parse_legacy_with_policy(bytes, limits, policy)` and filesystem `preview_import_with_policy(src, dst, limits, policy)` require an explicit enum argument. `project_display` only clones the already selected projection; it cannot reveal labels discarded by the default parser. Select `LocalHistoryLabels` only after the user agrees to preview original private text. Commit additionally requires the caller to collect **independent** `ack_local_labels: true` for that exact plan, even if this snapshot has no accepted labels. The library has no auto-confirm helper; changing policy changes the digest even for empty snapshots. Existing acknowledgement fields remain independently mandatory.

Exact opt-in source-field allowlist:

| Source location | Original fields retained as inert text |
| --- | --- |
| Each history row | `name`, `sourceName`, `savePath`, `targetDir`, `saveDir` |
| Its immediate `fileObj` | `name`, `sourceName`, `savePath`, `targetDir`, `saveDir` |
| Settings | `defaultDir` |

`local_labels` and `file_obj_labels` preserve their separate provenance. Top-level display `name` uses row name; `source_name` uses row sourceName, then fileObj sourceName; `destination_display` uses row savePath, then targetDir, then saveDir. Rejected/missing fields use fixed labels or `None`, not URL-derived substitutes. Settings use `default_directory_display`; `default_directory_omitted` remains true when a supplied defaultDir was rejected. `original_text_categories` is the sorted exact set of source-field paths actually copied, not a count or an assertion that all labels survived. Nested original names never become task IDs. `folder`, `backupPath`, runtime IDs, free-form timestamps and other non-allowlisted strings remain omitted.

Text is at most 4096 UTF-8 bytes, valid Unicode and free of Unicode control characters. URL/query-shaped labels are conservatively redacted (URI schemes except single-letter drive prefixes, `://`, `www.`, protocol-relative `//`, `?`, `#`, `=`); controls and oversized source text reject the batch. This is **not a general secret detector**. No regex, filename convention, or whitelist of field names can prove arbitrary user naming is secret-free. A user may put personal data or even a credential in a plain name/path, and opt-in may preserve it. The privacy boundary is the user's explicit permission to preview and save this text locally (Unix private 0600 files / 0700 directories; Windows caller-attested inherited ACLs as detailed below), not an absolute secret-free promise. Callers must not log, upload or expose opted-in previews/Debug output without a separate authorization.

Dedicated token/Cookie/SSH/plugin fields, all URL fields (including nested ones), queries within URLs and raw errors are never copied under either policy. Unknown fields still fail closed. HTML-looking names remain **plain untrusted text**; any future UI must use text rendering/escaping, never innerHTML. Paths are never resolved, expanded, opened, stat'ed, created, shell-executed, or used as output destinations; preserving a Windows path or `../` is not executing it.

### Experimental bundle version contract

New bundles use manifest version **2**, projection schema **2**, and importer/digest domain `legacy-display-v2` for both policies. Manifest repeats policy, schema and original-text categories; listing verifies agreement with projection, reconstructs categories, verifies hashes and recomputes the digest. Commit rereads with the exact original policy. This detects accidental/tampered disagreement, not a same-user attacker able to rewrite every hash.

Existing experimental **v1 bundles are explicitly rejected with `UnsupportedSchema`**, as are future/missing manifest versions. They are not silently listed as empty, automatically upgraded, overwritten or deleted. Original source files and old bundles remain untouched. A separate explicit re-preview into a supported v2 partition is needed; this release provides no automatic conversion. The independent crate workspace/lock remains isolated from frozen Windows dependencies; the Windows candidate below adds no dependencies.

## Accepted input and projection

- History requires integer `version:2`, four arrays (`completed`, `failed`, `active`, `extraction`), and absent/null or UUIDv4 revision. Every row must have a bounded non-control-character string name. Duplicate JSON keys, malformed UTF-8/JSON, unsafe sizes, unrecognized fields, conflicting network modes and unsupported verification forms reject the entire batch. Unknown field diagnostics contain only fixed structural paths, never attacker-controlled key names or values.
- Default limits: settings 2 MiB, history 64 MiB, 100,000 lines and records, nesting 32 (hard maximum 64). Sizes must be exactly representable nonnegative integers no greater than 2^53−1. No records are salvaged from a malformed file.
- `deepIntegrityCheck` and `maxConcurrent` become typed **display-only** preferences. Even 9999 concurrency is historical data, never a scheduler setting. `defaultDir` is omitted by default or retained only under the explicit local-label policy above. Known boolean legacy preferences are validated but omitted. A small explicitly named secret-key set is discarded. Unknown fields still block; future engine schemas, sourceSelection objects, usage objects and object-shaped verification currently block.
- All history rows remain stopped, require human confirmation and have `resume_capability: unsupported`. Completion/verification/mismatch labels are historical assertions, not present-day file facts. Missing mode stays unknown; accelerated never silently becomes direct. Errors and URLs are entirely omitted, not made executable by stripping query parameters.
- Row identity binds the whole history snapshot hash plus category and ordinal; originalIndex and names never deduplicate records. Partitions must remain separate; row IDs are not scheduler keys.

## Copy-only protocol

Preview and commit never modify the source. Read-only bounded reads reject symlinks, non-regular files and multiply linked files (Unix metadata; Windows GetFileInformationByHandle, failing closed if querying fails). Windows also rejects all FILE_ATTRIBUTE_REPARSE_POINT components, including junctions. Metadata, handle identity and repeated reads detect observable changes. Commit requires the immutable preview digest and all acknowledgements, then re-reads/re-hashes before staging and again before publication. Source and destination path bindings are hashed locally, never included as raw paths in output or errors. Whole-source hashes are consistency metadata, not token hashes or remote uploads.

New output lives only under `legacy-imports/<plan-digest>/` with three files: `manifest.json`, `settings-projection.json`, `history-display.json`. Private directories use 0700 and new files use create_new/0600 on Unix. On Unix, files and staging directory are fsynced. Native macOS RENAME_EXCL / Linux RENAME_NOREPLACE publishes the completed directory without replacing even an empty existing directory. The parent directories are fsynced after publication. Identical retries require exact manifest/projection agreement; conflicts are never merged. Listing verifies schema, exact file set, both hashes and digest, and ignores recognizable unpublished staging directories. Failed/concurrent staging directories are deliberately retained, never auto-cleaned.

### Windows experimental support — synthetic native NTFS tests passed

**Limited experimental support: 41/41 synthetic native Windows tests passed, with 0 ignored, on 2026-11-21 (parent-run evidence retained separately).** This verifies the tested local NTFS publication path, not production migration, ACL auditing or power-loss recovery. `DestinationRoot::new` remains blocked on Windows with `UnsupportedPlatform` before writes. Only `DestinationRoot::assume_trusted_local_ntfs_roots(path)` opts in: the caller explicitly attests that **both roots and ancestors remain trusted/stable**, and the destination has a suitable inheritable DACL limiting access to the current user, SYSTEM and administrators. This is **not an ACL inspection**. Being named AppData, inheriting arbitrary permissions, or Unix 0600 does not establish Windows privacy. A future UI must never auto-attest this or claim ACLs were audited. Newly created Windows directories/files inherit the caller-attested ACL; existing store ACLs are likewise caller responsibility. Do not use shared/untrusted roots.

Before any write, both canonical roots must be disjoint (including conservative case-insensitive containment), free of reparse components, and on a fixed local drive reporting NTFS plus persistent ACL support. Unsupported or unqueryable filesystems return `UnsupportedPlatform`; there is no copy/overwrite fallback. UNC/device namespaces, network shares, removable drives and exFAT are excluded. Volume mount points are reparse points and are rejected. Final publication is a native sibling-directory `MoveFileExW` with **flags 0**: no REPLACE_EXISTING, no COPY_ALLOWED, no cross-volume copy/delete. Existing empty or nonempty directories must never be overwritten. This is bundle visibility atomicity on the narrow tested filesystem contract, not power-loss durability.

Windows flushes each new file using `sync_all`, but **does not claim to fsync directory metadata**. MOVEFILE_WRITE_THROUGH documents flushing a copy/delete move; it is not used as a purported same-volume directory durability guarantee. The caller must show `preview.directory_durability_not_guaranteed()` **before** collecting independent `ack_windows_directory_durability: true`; missing acknowledgement rejects commit. A successful Windows receipt explicitly reports `WindowsDirectoryDurabilityNotGuaranteed`, including idempotent retries. A complete visible bundle can still be lost after power failure. No silent durability fallback is advertised.

Other non-macOS/Linux/Windows platforms remain unsupported before writes. Pure parsing is platform independent; Linux publication is implemented but not independently platform-tested here. Local macOS synthetic tests do not establish cross-platform or network-filesystem guarantees.

## Explicit exclusions and reliability limits

No SQL/task store, worker, network client, billing, login, proxy launch, old reader invocation, journal interpretation, checkpoint conversion, automatic resume, or new-task API is linked. Download targets, browser storage, backups, .tmp files and engine sidecars are never opened. Accounts require independent login. Source bytes are retained, not copied wholesale into a new profile. Existing destination settings are not changed.

The user must stop the old app normally. Read checks provide a snapshot, not a lock on an arbitrary writer. Trusted local roots must remain stable for the operation: path-component checks do not provide a capability-based defense against a malicious same-user process concurrently replacing ancestor directories. The store is not authenticated against a malicious same-user rewriter who recomputes every hash. Full openat-style directory capabilities, Windows ACL verification/enforcement, every-fsync fault injection, power-loss recovery and network filesystem testing are not implemented. A post-publication fsync error can return an error although a complete bundle is already visible; retry validates it. This is not silently reported as successful durable migration.

## Verification

**2026-11-21 recorded results:** native Windows executed all **41 tests (34 shared + 5 integration + 2 unit), 41 passed, 0 ignored**, including real NTFS directory publication, junction rejection and empty/nonempty-directory no-clobber. The parent agent retains the native evidence separately. Native Windows `cargo fmt` and `cargo clippy` were **Unavailable (components not installed)**, not passed. Local macOS `cargo fmt --check`, all **35** contracts, and `cargo clippy --offline --locked --all-targets -- -D warnings` passed. No host/UI integration, real-profile import, ACL audit or power-cut validation was performed; default Windows commit remains blocked without explicit trust attestation and independent durability-risk consent.

Windows native acceptance must run on a synthetic, caller-controlled fixed NTFS temp root with trusted inherited ACLs, not a real profile. Run the commands below and record OS, filesystem and actual executed test names/counts. Expected Windows tests: 34 shared contracts (Unix symlink test excluded), 5 Windows integration tests, 2 Windows unit tests. These cover native move no-clobber against empty/nonempty targets, shared concurrent publication, consent/default gate, durability receipt, hardlinks, junctions and namespace rejection. Unsupported test environments FAIL; no silent Windows skip. Mac runs all original 35 contracts and **zero** Windows tests; that zero is not Windows pass evidence. ExFAT/remote fail-closed behavior uses direct filesystem/name checks; no exFAT physical-media test or power-cut test has been performed.

Run inside this independent workspace:

```sh
cargo fmt --check
cargo test --offline --locked
cargo clippy --offline --locked --all-targets -- -D warnings
```

Synthetic tests use memory and temporary directories only. The original 27 tests (24 scenario groups plus additional contracts) remain, with new policy tests bringing the suite to 35 tests. Baseline scenarios cover baseline/schema/revision validation, malformed input, conservative backup rejection, stopped states, unverified completion, identity isolation, redaction, mode conflicts, untouched journals, paths, confirmation changes, no-clobber concurrency, incomplete staging, inert display paths, missing inputs, limits, tampering, cancellation and absence of execution handles. Additional tests check symlinks and all output bytes for secret sentinels. Opt-in contracts cover exact field provenance, bounded Unicode/HTML, URL-name redaction, default compatibility, policy digest separation, independent acknowledgement, private output modes, secret-domain omission, manifest policy/category/schema tampering and explicit v1/future rejection. The incomplete-staging scenario is **not** exhaustive disk-full/fsync/crash-cut testing; no real profile, account, journal or download was tested.
