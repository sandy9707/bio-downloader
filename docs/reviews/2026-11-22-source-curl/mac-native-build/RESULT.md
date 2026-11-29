# Mac native candidate — 2026-11-22

Candidate: `/private/var/folders/nd/plrkhgh524q5ftrdcgtym3z00000gn/T/biodl-source-curl-mac-20261122.r66zd4kr/test.app`.

Independent identifier `com.biodl.downloader.lite.qa.sourcecurl20261122`; profile is sibling `profile/`. Not a release; daily `/Applications` app unchanged. Product sources were not edited by build agent.

## Final build and QA

- Current dirty source frozen per `source-sha256-final.json`; main/renderer/index/policy/curl match parent freeze.
- Real Tauri/Cargo compilation with current staged UI, offline cached dependencies, no release signing keys. Final successful configuration build: `build-qa-updater-fix.log`.
- Final executable SHA256 `2c1df44e0f417d287cc084ba8370bef588424c5d50b15716bddde8c9eb61a950`; `critical-build-hashes.json` and `package-source-match.json` are current.
- Local ad-hoc signing only; deep strict verification passed.
- Candidate's Node20.19.5 ran policy12 + actual curl24 tests: 36/36, no skip. Actual package main/worker/curl loopback with MD5 + gzip succeeded. See `package-verification-fixed.log`. Test files were copied/adapted outside the app; all product module imports pointed at package resources. 115 source files matched.
- `embedded-final-proof.json` records prior configuration-build compressed resource offsets; offsets are NOT claimed current after updater-config rebuild. UI source bytes were unchanged in final compile.

## Launch issue found and corrected

Initial QA override omitted required `plugins.updater` object. Direct safe-profile launch exited101 with deserialization panic (`launch-direct.log`). This was a QA build configuration omission, not a product-source fix or computer-use failure. Final temp-only config adds empty pubkey and empty endpoints, requiring signed versions; no production keys or endpoints added. Do not use updater during QA.

Actual rebuild and package tests rerun after fix. `open -n --env BIODL_LITE_DATA_DIR=<temp>/profile <temp>/test.app` then produced GUI PID7898 and runtime7902. Parent later explicitly delegated the remaining GUI acceptance and cleanup. These are now completed as below.

## Job accounting

Initial baseline succeeded. One first-final compile job disappeared across child turn end; no success claimed and no stale app accepted. Process inspection confirmed no compiler; persistent log lacked Finished. Re-run final compiled successfully; later QA-config rebuild and package test jobs were collected exit0. No build/test background jobs left. GUI was launched using macOS open. GUI acceptance then completed, both candidate process pairs exited normally, and the one-round temp plus exact QA WebKit/cache directories were removed after evidence persistence. QA LaunchServices registration was unregistered. See `cleanup.json`.

## Native GUI save/reopen acceptance

- AppleScript/JXA System Events same-name process serialization was misleading: a query for PID7898 returned a subsequent object with PID87083 (daily). No setting mutation was performed through this ambiguous interface. Parent's earlier settings AX captures must not be treated as candidate evidence; only navigation occurred there.
- Swift interpretation failed due to host SwiftBridging duplicate module. Reused the existing inspected Objective-C AX helper `/tmp/biodl-tauri-toolchain/ax`, which calls `AXUIElementCreateApplication(pid)` directly. All mutations used exact candidate PID only.
- Candidate was actually still on first-run guide. Pressed Skip, Settings, Configure downloader via AXPressAction. Exact candidate tree showed the new compatibility wording, five protocol selectors and all thirteen source selectors (`gui-source-settings.txt`).
- Pressed GSA popup, then `BioDownloader（curl 分段）` menu option. This is a real native menu → DOM onchange → host-save path, not profile JSON editing. Disk showed schema3, GSA custom/native/curl-range.
- Quit test via exact PID AX menu; verified PID7898/7902 gone. Reopened the same isolated profile, PID20015/runtime20016. Settings → Configure again showed GSA still `BioDownloader（curl 分段）`, other sources default and original five protocol groups intact. `gui-reopened.txt` and whitelisted `gui-reopened-selector-fields.json` record this.
- Used AXScrollToVisible on exact GSA control, then captured only CGWindow ownerPID20015/name BioDownloader Lite, window70731. `gui-reopened-source.png` visibly confirms persisted GSA selection and new source panel; source file verified PNG (read_image's WebP is only normalized preview).
- Earlier `gui-source-saved.png` is INVALID: first layer0 window70725 was an empty auxiliary window and yielded black. Valid main window70720 is `gui-source-main-window.png`. No full-desktop screenshot was used.
- Finally Quit test via PID20015 AX menu; verified both process pairs gone; unregistered this QA app and deleted only the verified one-round temp and QA identifier WebKit/cache dirs. Candidate path at top is historical and no longer exists. Daily PID87083/app/data remained untouched except parent earlier navigation noted above.
