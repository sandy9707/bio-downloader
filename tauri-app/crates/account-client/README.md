# account-client

Independent Rust adapter for the desktop account API. No host manifest or Tauri command registration is included.

## Implementation plan and boundary

1. Freeze original `src/main/api-client.js` routes/fields and `main.js` consume semantics.
2. Write localhost-only failing contract tests, then implement typed dispatch and private sessions.
3. Run offline tests, strict clippy, and fmt. No real login, email, order or billing calls.

`AccountClient::new()` fixes the production backend to the original main constant and the info version to 3.0.0. Only unit tests can replace the backend. Environment variables and UI arguments cannot change it. Redirects are disabled to prevent credential forwarding; reqwest uses rustls with no native TLS default features.

`ApiAction` is a serde tagged enum (`action`, camelCase variant/field names). Unknown fields, token injection, arbitrary paths and consume actions are rejected. The actual implemented routes cover login/register/info/redeem, email binding and password reset, packages/create-order/orders, checkin/balance recharge, devices/update/report, login-log/reset-token, invite-copy. Authenticated requests obtain their token only from the private in-memory Session. Logout drops the session; no persistence or token getter/import is provided.

`UiResponse` serializes as the original backend JSON shape, with recursively removed sensitive fields and redacted credential echoes; `status()` exposes HTTP status to Rust. Business errors are not converted into transport failures. HTTP success alone never authenticates: only 2xx + `success: true` + nonempty top-level token can establish/rotate a session. Debug implementations do not print request fields, response bodies, sessions or raw network errors. Transport errors never retain request URLs. Response bodies are bounded to 1 MiB.

`consume_transfer(bytes, native_transfer_id)` is a **separate Rust-only method**, never an ApiAction. It preserves omitted dedupeKey for legacy transfers and `native:<transferId>` for native transfers, without retry, inventing dedupe IDs or acknowledging receipts. The transfer owner must gate successful accelerated data (not direct, failed, update, or size-probe traffic), retain/replay its transaction and acknowledge only backend success. This crate does not implement that scheduler/receipt transaction. This round calls consume only against localhost mocks.

Not implemented: speedup subscription/configuration, persistent credentials/import, automatic reauthentication, Tauri host integration, transfer billing orchestration, real backend or platform acceptance. Do not infer these from contract tests.
