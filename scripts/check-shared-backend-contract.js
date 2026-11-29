'use strict';
// Narrow shared-UID/product/lease integration, NOT a backend implementation.
const assert = require('node:assert/strict');
const Module = require('node:module');
let networkAttempts = 0, axiosAttempts = 0;
const restore = [];
for (const name of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dns']) {
  const target = require(name);
  for (const key of ['request', 'get', 'connect', 'createConnection', 'lookup', 'resolve']) {
    if (typeof target[key] !== 'function') continue;
    const original = target[key];
    target[key] = () => { networkAttempts++; throw Error('NETWORK_FORBIDDEN'); };
    restore.push(() => { target[key] = original; });
  }
}
const oldFetch = globalThis.fetch;
globalThis.fetch = () => { networkAttempts++; throw Error('NETWORK_FORBIDDEN'); };
restore.push(() => { globalThis.fetch = oldFetch; });
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === 'axios') return new Proxy(function () {}, {
    apply() { axiosAttempts++; throw Error('AXIOS_FORBIDDEN'); },
    get() { return () => { axiosAttempts++; throw Error('AXIOS_FORBIDDEN'); }; }
  });
  return load.call(this, name, ...args);
};
restore.push(() => { Module._load = load; });
const { createIdentityAdapter } = require('../src/main/api-client');
const { createLiteEntitlementAdapter } = require('../src/main/lite-entitlement-adapter');
const { createLiteIdentitySession } = require('../src/main/lite-identity-session');
const UID = 'same-existing-uid';
const TOKEN = 'offline-bearer-not-real';
const ROOT = 'https://identity.example.invalid/';
const ENDPOINT = 'https://authority.example.invalid/host-chosen-entitlement';
const fresh = () => ({ accountId: UID, product: 'lite', status: 'active',
  serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z',
  revision: 'lite-r1', validForMs: 1000 });
const clean = value => {
  const text = value instanceof Error ? `${value.stack} ${JSON.stringify(value)}` : JSON.stringify(value);
  assert(!text.includes(TOKEN));
  if (value instanceof Error) for (const key of ['config', 'response', 'cause']) assert(!(key in value));
  return value;
};
function fixture() {
  let now = 0, identity = { success: true, uid: UID, token: TOKEN, isActive: true },
    authority = { ...fresh(), product: 'pro', isActive: true }, status = 200;
  const calls = [];
  const request = async input => {
    calls.push({ method: input.method, url: input.url }); // Deliberately never retain/log credentials.
    if (input.method === 'POST') {
      assert.equal(input.url, new URL('/api/auth/login', ROOT).href);
      assert.equal(input.data.source, 'desktop');
      return { status: 200, data: identity };
    }
    assert.equal(input.method, 'GET'); assert.equal(input.url, ENDPOINT);
    assert.equal(input.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(input.headers['X-Lite-Account-Id'], UID);
    assert.equal(input.proxy, false); assert.equal(input.maxRedirects, 0);
    assert.equal(input.data, undefined); assert.equal(input.params, undefined);
    return { status, data: authority };
  };
  const login = createIdentityAdapter({ baseUrl: ROOT, request }).login;
  const adapter = createLiteEntitlementAdapter({ endpoint: ENDPOINT, request });
  const session = createLiteIdentitySession({ login, fetchEntitlement: adapter.fetchEntitlement, clock: () => now });
  return { session, calls, setNow: value => { now = value; },
    setIdentity: value => { identity = value; },
    setAuthority: (value, httpStatus = 200) => { authority = value; status = httpStatus; } };
}
(async () => {
  const h = fixture();
  assert.deepEqual(clean(await h.session.signIn({ username: 'offline-user', password: 'offline-input' })),
    { authenticated: true, accountId: UID });
  assert.equal(clean(await h.session.authorize()).allowed, false, 'same UID Pro rights cannot authorize Lite');
  h.setAuthority(fresh());
  assert.equal(clean(await h.session.authorize()).allowed, true);
  const before = h.calls.length;
  const oldNow = Date.now;
  try {
    Date.now = () => 0;
    h.setNow(999); assert.equal(clean(await h.session.authorize()).remainingLeaseMs, 1);
    Date.now = () => 8640000000000000;
    assert.equal(clean(await h.session.authorize()).allowed, true, 'wall clock does not expire/extend authority lease');
  } finally { Date.now = oldNow; }
  assert.equal(h.calls.length, before, 'unexpired lease uses copied Lite cache');
  h.setAuthority({ ...fresh(), status: 'expired', revision: 'lite-r2' });
  h.setNow(1000);
  const expired = clean(await h.session.authorize());
  assert.equal(expired.code, 'MEMBERSHIP_EXPIRED');
  assert.equal(h.calls.length, before + 1, 'exact TTL must requery authority, never reuse Pro or expired Lite');
  assert.equal(h.session.snapshot().accountId, UID, 'expiry is not loss of shared identity');
  clean(h.session.snapshot()); h.session.logout();

  const missing = fixture(); missing.setIdentity({ success: true, token: TOKEN, username: UID, isActive: true });
  await assert.rejects(missing.session.signIn({ username: 'offline-user', password: 'offline-input' }),
    error => { clean(error); return error.code === 'IDENTITY_INVALID'; });
  assert.deepEqual(missing.session.snapshot(), { authenticated: false });
  assert.equal(missing.calls.length, 1, 'missing UID must not fall back to legacy info');
  for (const status of [401, 403]) {
    const denied = fixture(); await denied.session.signIn({ username: 'offline-user', password: 'offline-input' });
    denied.setAuthority({ error: TOKEN }, status);
    assert.equal(clean(await denied.session.authorize()).code, 'LOGIN_REQUIRED');
    assert.deepEqual(denied.session.snapshot(), { authenticated: false });
  }
  const overLease = fixture(); await overLease.session.signIn({ username: 'offline-user', password: 'offline-input' });
  overLease.setAuthority({ ...fresh(), validForMs: 300001 });
  assert.equal(clean(await overLease.session.authorize()).allowed, false); overLease.session.logout();
  assert.equal(networkAttempts, 0); assert.equal(axiosAttempts, 0);
  console.log('SHARED_BACKEND_CONTRACT_OK: same UID Pro denied / Lite allowed / exact TTL authority expired; missing UID, 401/403, max lease, wall-clock independence and private token; network=0 axios=0');
  console.log('NOT_IMPLEMENTED: authoritative registration/trial issuance, payments/renewal/intro eligibility, refund ledger, gift issuance/redemption/notification; no mock-success claims');
})().catch(() => { console.error('SHARED_BACKEND_CONTRACT_FAILED (details suppressed to protect credentials)'); process.exitCode = 1; })
  .finally(() => { for (const undo of restore.reverse()) undo(); });
