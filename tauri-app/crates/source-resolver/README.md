# source-resolver

Independent read-only Rust metadata resolver and separately invoked explicit source-header probe. No Node, Tauri, transfer-core or host dependency. Metadata resolution itself performs no file HEAD, Range, FTP connection or data download.

## Implemented scope

- SRR/ERR/DRR: ENA `https://www.ebi.ac.uk/ena/portal/api/filereport`, `result=read_run`, JSON columns `run_accession,library_layout,fastq_ftp,fastq_md5,fastq_bytes`. Endpoint proven by existing `main.js:39`, columns/path rules by `src/main/project-lookup.js`.
- HRA project: bound access declaration on `https://ngdc.cncb.ac.cn/gsa-human/browse/{HRA}`; published `ajaxb/runinstudy?accession={HRA}&pageSize=20&pageNo=N` schema (`runViews`, `runAcc`, `runFileName`, `studyAcc`, `totalCount` = file rows). Directory listings and published `md5sum.txt` provide exact bytes and checksums. Run detail pages provide independently filename-bound HTTPS/FTP links. These routes and schema are ported from existing `src/main/project-lookup-{human,human-files,access,index,workbook}.js`, not guessed.
- Ordinary BioProject, Study, HRR lookup, GSA/CRR, NCBI SDL/SRA containers, workbook discovery/enrichment and automatic source probing are not general supported features. Unsupported identifiers return `Error::Unsupported`.

## Safety contract

`Access::Public` means the metadata declares public access, not that any file was tested. Every `Source` has `pending=true, available=false`; callers must not render pending as verified available. Exact size and MD5 are metadata references, not performed integrity checks. Missing fields remain `None`. Missing pages or foreign/duplicate rows fail rather than silently returning a truncated list. Missing ancillary archive/detail metadata preserves all table file rows and marks partial with warnings. Provider denial/challenge/redirect aborts the query rather than returning accumulated downloadable files. Unknown access (including pending registration) does not enter the archive. Withdrawn is only returned for an explicit identity-bound declaration, never inferred from 404/403.

Explicit `NetworkConfig::direct(timeout)` disables environment proxies; `NetworkConfig::proxy(url, timeout)` uses only the supplied proxy. TLS validation stays enabled; redirects are disabled. No retry across networks and no auth/cookie harvesting. Public metadata is bounded to 4 MiB per response and 20,000 file rows. Dropping the resolve future cancels outstanding work; requests are sequential, so no hidden probe fan-out.

## Explicit single-source probe

`probe_source(ProbeRequest) -> ProbeResult` is separate from resolution and never runs automatically. The host command is `probe_source`, payload `{request:{queryGeneration,sourceIdentity,url,access,expectedSize}}`. Identity is a caller-generated correlation token, not authorization proof. Result fields are camelCase: `queryGeneration,sourceIdentity,available,pending,access,observedSize,validator,error,stopQuery,httpStatus`. Validator is `{etag,lastModified}` or null; errors are fixed enum codes without URL/transport error text. No latency or fastest-source claim.

Only public, credential-free HTTP(S) is accepted; no FTP conversion. Direct `no_proxy`, rustls default certificate verification, zero redirects, no cookies/auth, no retry. Maximum two requests of five seconds each: HEAD, and only after 405/501 one GET with `Range: bytes=0-0`. **No response body is consumed at all** (zero bytes; internal HTTP transport buffering is not a claim of zero network bytes received). Range 200 is immediately dropped and never available. 206 requires exact `Content-Range: bytes 0-0/T` and `Content-Length: 1`. HEAD 200 requires a positive valid Content-Length. Known expected size mismatch fails closed; zero and numbers beyond JavaScript safe integer range fail closed.

Success additionally requires one of a narrow allowlist of binary content types (octet-stream, gzip, x-gzip, x-bzip2, zip). Missing/other types or encoded responses remain unverified. HTML/XHTML/JSON is `unsupportedContent` plus stopQuery, not a proven body challenge. Explicit challenge/auth headers and 401/403/429 also stopQuery; redirects stop without following. **Body-only or falsely labelled challenge pages cannot be identified by this header-only probe.** Availability is a bounded header observation, not integrity or complete download verification, and no claim of compatibility with every existing source/protocol is made.

The single-file API maintains no queue/session registry. The UI must serialize explicit probes, stop all subsequent probes for the originating query on stopQuery, invalidate prior availability in that query (without touching already submitted transfers), and reject stale generation/identity/source results. Cancel stops scheduling future probes and ignores late results; an already issued native command may finish within its bound. A new metadata query is required to clear terminal state. No automatic batch or hidden fan-out is implemented.

## Fixtures and evidence

`mate` is a filename-derived hint, not an asserted library layout; `libraryLayout` preserves ENA's actual field and remains null when HRA does not publish it through supported metadata. The exact Available filtered catalogue POST is used only after an HTTP response-less connect/timeout error on the bound HRA page, never after any provider refusal. Its existing public workbook fixture is copied unchanged to `tests/fixtures/open-catalogue.xlsx` from Pro `scripts/fixtures/project-lookup/open-catalogue.xlsx`.

Parser tests adapt the existing public/synthetic Shared `cases/2026-11-21-project/replay.cjs` and Pro `scripts/check-project-lookup-release.js`; ENA reference uses the existing public SRR390728 metadata. No customer logs. Live manifest evidence belongs only to the parent's authorized private baseline directory, not this crate. Shared registration and host integration belong to parent; this crate does not edit them.
