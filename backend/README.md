# Local-only Lite compatibility patch — frozen handoff

## Scope and safety

Prepared and tested offline on 2026-11-11. **No production grants**, trial creation, coupon issuance, historical migration, remote connection, credential access, server startup, DB copying, release, or deployment performed. No original Pro files modified. No Pro traffic/expiry rules modified. Nothing published to public Git.

The script only reads explicit INPUT and writes explicit new OUTPUT (`wx`, 0600). It refuses an existing output and repeated patching. It syntax-checks output without executing it. Unique exact login-response and route anchors must both match; remote source differences must fail rather than trigger broad replacement. The parent owns remote source fetch/digest, backup, review, deployment, restart and verification. Do not copy a whole local server over remote.

```sh
node backend/lite-compat-patch.cjs /explicit/input/server.js /explicit/new-output/server.js
# Optional LITE_PATCH_INPUT=/explicit/input/server.js tests the actual deployment input.
NODE_PATH='/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/01_backend_server/node_modules' node --test backend/lite-compat-patch.test.cjs
```

The tests use only built-in Node modules plus the existing local client validator. NODE_PATH is explicitly set as requested; no dependency install is needed. Tests patch the actual read-only local Pro source, VM-compile it, extract the actual inserted handler and actual modified login into a fake-Redis VM, and exercise the CLI on an isolated backend temporary fixture. No full backend execution or Redis connection occurs. All temporary files are cleaned by explicit validated paths.

## Existing identity mapping (confirmed in original server.js)

- `getRedisKey('token:<bearer>')` stores JSON including `{token, username, ...ProFields}`.
- `getRedisKey('user:<username>')` stores JSON including `{username, token, uid, ...}`.
- The actual current-token pointer is **userObj.token**, not a `currenttoken` field/key. Endpoint strictly compares both `tokenObj.token === bearer` and `userObj.token === bearer`; it requires the two usernames match.
- Original register creates a string UID (`String(100000 + INCR)`), but historical UIDs may be numbers. Only positive safe-integer numbers or canonical nonzero decimal strings of at most 256 digits normalize to string. Missing/invalid UID never allocates anything. Unsafe numbers cannot be recovered by stringifying rounded values.
- Login patch appends `uid` and `accountId` only if a valid existing **userObj.uid** exists. It does not infer from tokenObj.uid and does not issue a new UID.
- Existing login response fields remain unchanged. Its original missing-token repair `SET` and login-log writes are preserved, not expanded. This endpoint does not call login, register, `/api/user/info`, or legacy grant helpers.
- Legacy `/api/user/info` may INCR missing UIDs and SET user/invite fields, so it is deliberately not used.

## Exact endpoint contract

`GET /api/lite/entitlement`, with original `apiLimiter` and `redisHealthCheck` middleware.

Headers:

```text
Authorization: Bearer <existing-token>
X-Lite-Account-Id: <normalized-existing-user-uid>
```

The account header is mandatory and only a cross-check after Bearer identity resolution. It is never used to select the user or entitlement key. Query token is not authentication. No request body is needed.

Independent storage key: `getRedisKey('lite:entitlement:<normalized-uid>')` (normally `biodl:lite:entitlement:<uid>` under existing prefix configuration). New handler uses **GET only**, never SET/INCR/DEL/TTL refresh. It never reads or interprets Pro `expireAt`, traffic, balances, permanent traffic, payment history or coupon records as Lite entitlement.

A valid existing Lite record must have these fields:

```json
{
  "accountId": "100123",
  "product": "lite",
  "status": "active",
  "expiresAt": "2027-01-01T00:00:00.000Z",
  "revision": "independently-issued-revision"
}
```

- `status`: `trial | active | permanent | expired`.
- `accountId` is the canonical UID string, and must match the verified user.
- `product` must equal `lite`.
- `revision` is a nonblank string, maximum 256 characters.
- `expiresAt` must be a canonical UTC millisecond ISO timestamp for trial/active; permanent requires explicit null; expired requires explicit null or a canonical timestamp. Incomplete/malformed records return 503, never an inferred grant.
- Server computes `serverNow` per response and fixes `validForMs` to 60000 (at most one-minute client lease); no stored lease/time fields are trusted.
- A past/equal trial/active expiry is returned as expired without writing storage.

HTTP 200 returns **exactly**:

```json
{
  "accountId": "100123",
  "product": "lite",
  "status": "expired",
  "expiresAt": null,
  "serverNow": "2026-11-11T08:00:00.000Z",
  "revision": "absent-v1",
  "validForMs": 60000
}
```

Above is the authoritative **missing-record** response. It does not create a trial or issue a coupon. Consequently users with no separate Lite record remain expired and cannot download through the Lite membership gate; any future three-day trial issuance requires a separately authorized business change. A Pro-paid/active account is not implicitly Lite-active.

Successful complete records return the same seven fields with stored revision and normalized status/expiry. `Cache-Control: no-store` is set on all handler outcomes. Identity/header/current-token failures return HTTP 401 `{error:'LITE_IDENTITY_REJECTED'}`. Malformed stored JSON, invalid Lite record or Redis errors return HTTP 503 `{error:'LITE_ENTITLEMENT_UNAVAILABLE'}` without exposing data. Existing middleware retains its original rate-limit/Redis-down responses.

## Verification and freeze

53 offline tests passed with exit code 0: actual source parse and exact-diff scope; non-in-place CLI; numeric UID normalization; absent/invalid UID; absent Bearer/token/user; strict current-token revocation; mismatched token/subject/header; authoritative expired absence; active/trial/permanent/expired; expiration normalization; incomplete/malformed fields; client validator compatibility; zero Lite writes and unchanged original login writes.

Frozen deliverables are this README, PLAN, patch script and test in backend. Parent may apply to a reviewed remote-source copy and should re-run parse/offline tests against that actual deployment input if it differs. Local tests do not claim live-production verification, issuance readiness or full end-to-end desktop acceptance.
