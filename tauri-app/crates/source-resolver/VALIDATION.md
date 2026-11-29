# Validation — 2026-11-21

## Scope

Only new files within this crate were created; no host, sibling crate, old JS resolver, Shared tree, production, download queue or customer data was modified. One explicitly parent-authorized additional private baseline JSON records the failed live lookup. No Git commit/push.

## TDD and final checks

- Initial `cargo test --test parsers`: exit 101, 0 passed / 3 failed (`todo!()` parser stubs). Failure was inspected before implementation.
- Final `cargo test`: exit 0, 10 tests passed (3 HTTP/catalogue tests + 7 pure parser tests).
- `cargo fmt --check`: exit 0.
- `cargo clippy --all-targets -- -D warnings`: exit 0.
- Toolchain: private project `.agents/pro-tauri-3.0.0-20261121/toolchain/{cargo,rustup}`, PATH cargo/bin, build directory `target-resolver`. Cargo.lock generated normally; no system Rust configuration changes.

Coverage: exact ENA metadata/cardinality/run identity, all HRA access classes including pending unknown, project-bound declarations, pagination counts (files not runs), 44-file synthetic manifest retaining exact mock sizes/MD5, unknown size != zero, wrong R2 FTP exclusion, contradictory checksum error, normal captcha script != challenge, explicit challenge/JSON denial recognition, existing public Available workbook exact accession, local HTTP302/403/200 challenge/auth denial with URL+status+reason, request deadline. Mock 44 sizes are 128 bytes and are explicitly not real HRA observations.

## One authorized live attempt

`cargo run --example manifest -- HRA006275` used direct reqwest/rustls, TLS checks enabled, no redirect following, 20-second request timeout. Exit 1, `Error: Blocked`. No manifest returned; no file HEAD/Range/FTP connection or data download. The first implementation did not retain response URL/body, so the precise stage is not recoverable. Code path establishes HTTP200 rather than an HTTP403 response, but the initial broad bare `captcha` detector could match a normal script; **this is not confirmed upstream access denial**.

The detector was subsequently aligned to existing explicit HTML challenge patterns plus structured JSON denial, regression-tested against a normal captcha script, and transport errors now include metadata URL, status and reason (`Error::Denied`). No second live attempt was made. The parent's private `baseline/hra006275-manifest.json` is a structured **failed-query receipt, not a successful manifest**. No real 44-file sortable manifest was obtained in this task; parent must obtain a newly authorized metadata query or explicitly use historical evidence without mislabelling it as this Rust query.

## Integration and remaining boundaries

Use `Resolver::new(NetworkConfig::direct(timeout))?.resolve(accession).await`. Proxy is explicit via `NetworkConfig::proxy(url, timeout)`. `Manifest` and nested records serialize camelCase. `Result::Err` must surface as a query error, not a successful empty list. Public metadata means declared access only; all candidate sources remain pending=true/available=false. File integrity was not tested.

ENA SRR/ERR/DRR and HRA project are the only supported input classes; ordinary BioProject/Study/HRR/CRR/GSA and SRA container fallback remain unsupported. HRA library layout stays unknown; mate is a filename hint. Workbook enrichment (including arbitrary XLSX manifests) is not implemented. Optional directory/detail metadata can yield partial results with rows retained; incomplete required pagination fails. This is source-level Mac validation, not Windows, installed Tauri, live HRA success or all-sources support. Parent owns host and Shared integration.
