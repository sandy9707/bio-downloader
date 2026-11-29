# Native History Recovery Implementation Plan

> **For Claude:** Execute the scoped steps below directly; no nested delegation or unavailable execution skill is required by this authorized session.

**Goal:** Stop Tauri revision-conflict freezes from silently dropping manual MD5 results while retaining authoritative task protection.

**Architecture:** Native bridge advertises a narrowly scoped history-recovery capability, not a different Electron identity. Renderer uses its existing bounded stable read and task-coverage checks to recover. Host MD5 returns only after authoritative persistence (parallel owner); native renderer reads it back rather than overwriting newer host history.

**Tech Stack:** JavaScript, Node VM tests, Tauri bridge and existing CAS transfer store.

---

### Task 1: Red reproduction
- Create `scripts/check-native-history-recovery.js` using actual bridge historyCall and extracted renderer history/MD5 functions with controlled DOM stubs.
- Cause backend revision to advance after initial read; invoke renderer sync. Assert native recovery unfreezes and retains all authoritative tasks. Initially fails because isElectron=true skips recovery.
- Verify unknown local task blocks recovery instead of disappearing.

### Task 2: Minimal client implementation
- Modify `desktop-tauri/scripts/bridge-prefix.js` to expose fixed native history capability on window.
- Modify only renderer history/MD5 functions: enable existing safe recovery for capability; MD5 refresh authoritative history before render on native. Never clear CAS protection or change global isElectron.
- Host MD5 implementation is separately owned: same-path/token/generation fencing, CAS persistence and live-view update before resolving.

### Task 3: Green and native acceptance
- Run `node scripts/check-native-history-recovery.js`, expected PASS; run existing history revision tests.
- Test computed result survives authoritative reload, changes in generation refuse unsafe application, and unrelated remote tasks survive.
- Report hashes to parent. Parent controls final freeze/build and coordinated native retest. Do not commit shared in-flight work or publish.
