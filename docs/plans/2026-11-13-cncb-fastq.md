# CNCB Native FASTQ Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add evidence-only CRA/PRJCA/CRR metadata and native FASTQ discovery without replacing the existing run/source matrix or queue.

**Architecture:** Extend the shared serialized CNCB metadata page reader and HTML parser. Native GSA FASTQ links must be present on official metadata pages; do not derive gsaN paths or infer CRR↔INSDC mappings. Preserve file-level format, source, exact bytes and MD5 through existing source resolution and queue adoption.

**Tech Stack:** CommonJS, axios, cheerio, existing renderer/IPC and Node assertion fixtures.

---

## Verification limits
- Only Rebuild is writable; customer manifest/acquire scripts are read-only reference, never executed.
- No raw file body download, NAS/server operation, native-transfer/download-engine/direct-policy/install/backend/account change, packaging or production release.
- Official metadata public small direct requests are authorized; a challenge, incomplete listing or missing file is not proof of global absence.
- Do not use a caller-provided CRR↔DRR correspondence absent official page evidence; CRR must never generate an AWS key.
- Partial paired-end file sets and pagination must fail closed for adoption. Reference/blue rows remain nonqueueable.

### Task 1: Inspect current matrix and official HTML evidence
Read current source modules, renderer/main entry points, tests, and customer manifest/acquire references. Fetch only small official metadata HTML, retaining URL provenance and documenting challenges.

### Task 2: Add injected native GSA parsing fixtures
Create scripts/check-cncb-native.js with challenge, exact bytes/MD5 columns, complete/partial pairing, unproved mappings and official-host/path rejection cases. Run with Pro node_modules via NODE_PATH; expect initial failure before implementation.

### Task 3: Implement metadata and source preservation
Extend src/main/cncb-source.js and accession-metadata.js; extend project-sources.js to accept CRR and preserve candidate formats/checksums without altering existing INSDC behavior. Add focused source-resolution assertions.

### Task 4: Integrate existing UI/IPC
Modify main.js/renderer.js/index.html and necessary existing Web sync path only. Support CRA/PRJCA project input and CRR run input; show CNCB FASTQ or SRA accurately within the current source cell, retain original queues and explicit adoption.

### Task 5: Validate and freeze
Run native fixtures, current CNCB/accession/project/matrix focused tests, syntax checks and git diff --check. Freeze changed files and report exact command outcomes/limitations to parent; no publish or task launch.

## Completion evidence / freeze (2026-11-13)

- Read-only official Chrome pages verified the chain PRJCA045020 → CRA029136 → CRR2061509 → two actual HTTPS FASTQ URLs under gsa5. CRA export form uses POST `/gsa/file/exportExcelFile` with `type=3&dlAcession=CRA029136` (7,977-byte XLSX). Run sheet contains exact file bytes in `Read filename 1/2`, MD5 in `Read file1/2 MD5`, FTP addresses, and native Run/project columns. The workbook bytes/MD5 agree with the read-only customer manifest, but customer data are NOT authority in the implementation. No CRR↔DRR mapping was present or used.
- Official run HTML displays rounded MB only. Exact bytes/MD5 come exclusively from the workbook; an HTTPS URL must independently exist on official run HTML and share the identical path. No FTP→HTTPS hostname transformation or gsaN inference.
- Product direct curl returned Empty reply (52) for the first run request and SecurityCheck HTML for CRA. Chrome's normal page flow subsequently read metadata. **The current axios product flow has not passed a real public end-to-end request**; challenges remain explicit verification/unavailable states, never a fabricated download or global absence. No cookie derivation/import, browser sniffing or anti-bot bypass was added.
- Narrow ZIP/XML parser uses Node zlib + existing cheerio only, bounded archive entries/input/uncompressed output, CRC, duplicate path/Run checks and entity rejection. Test workbook is a synthetic fixture matching the observed official column schema and public values, not claimed as preserved original binary.
- Recovery integration: default false, manual 2–16 connections; only host-private map populated by successful official parser can authorize URL/size/MD5; requery after process restart; Lite profile journal directory; no native→aria automatic fallback in this explicit mode; old aria/Axel checkpoint rejection and shared retry cooldown. No new IPC or backend/account changes.
- Passing final command batch `bash-c1c86349dfb24ddb`, exit 0: `check-cncb-recovery-main`, `check-project-sources` (includes CNCB FASTQ adoption, reference-row exclusion and 205-run matrix), `check-cncb-native`, shared-main/shared-page, Web sync check, main/renderer syntax, `git diff --check`. Earlier passing source checks: `check-cncb-source`, `check-accession-metadata`, `check-direct-source-policy`, `check-lite-source-format`.
- Earlier test failures retained: synthetic corruption flipped filename rather than payload and therefore did not exercise CRC (corrected fixture); existing matrix expected “不存在” after clarified source-local wording (updated assertion); global diff-check found another agent's native index trailing whitespace (parent corrected). All rerun relevant assertions passed without weakening source authority.
- Frozen source-owned edits: cncb-source/accession-metadata/project-sources + new cncb-xlsx; main/renderer/index; shared/download-sources; generated packages/web/index; native/recovery-main fixtures and project/direct-policy focused test updates. No production package/release/installation, customer task launch, NAS/server access or raw file body download performed by this agent.

