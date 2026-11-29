'use strict';
// Local transport contract only. No deployed backend or production authority is used.
const assert = require('node:assert/strict');
const http = require('node:http');
const axios = require('axios');
const { createLiteEntitlementAdapter } = require('../src/main/lite-entitlement-adapter');
const { createIdentityAdapter } = require('../src/main/api-client');
const { createLiteIdentitySession } = require('../src/main/lite-identity-session');
const { getEventListeners } = require('node:events');
const endpoint = 'https://authority.example.invalid/lite/entitlement';
const token = 'fixture-private-bearer';
const accountId = 'existing-uid';
const entitlement = () => ({ accountId, product: 'lite', status: 'active', serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', revision: 'r1', validForMs: 1000 });
const clean = error => {
  const text = `${error.stack} ${JSON.stringify(error)}`;
  for (const secret of [token, 'authority.example.invalid', 'secret-authority', 'private-config', 'secret-reason']) assert(!text.includes(secret));
  assert(!('config' in error)); assert(!('response' in error)); assert(!('cause' in error));
  return true;
};
(async () => {
  for (const bad of [undefined, 'http://authority.example.invalid/e', 'https://u:p@authority.example.invalid/e', endpoint + '?x=1', endpoint + '#x', 'https://authority.example.invalid/api/user/info', 'https://authority.example.invalid/api/user/%69nfo/', 'http://127.0.0.1/e']) {
    assert.throws(() => createLiteEntitlementAdapter({ endpoint: bad, request: async () => {} }), clean);
  }
  assert.throws(() => createLiteEntitlementAdapter({ endpoint, allowLoopbackHttpForTests: true, request: null }), clean);
  let calls = 0, last;
  const adapter = createLiteEntitlementAdapter({ endpoint, request: async config => { calls++; last = config; return { status: 200, data: JSON.stringify(entitlement()) }; } });
  assert(Object.isFrozen(adapter)); assert.deepEqual(Object.keys(adapter), ['fetchEntitlement']);
  const login = createIdentityAdapter({ baseUrl: 'https://identity.example.invalid/', request: async () => ({ status: 200, data: { uid: accountId, token } }) }).login;
  const session = createLiteIdentitySession({ login, fetchEntitlement: adapter.fetchEntitlement });
  assert.equal((await session.signIn({ username: 'u', password: 'p' })).accountId, accountId);
  assert.equal((await session.authorize()).allowed, true);
  assert.equal(last.url, endpoint); assert(!last.url.includes(token)); assert.equal(last.method, 'GET');
  assert.deepEqual(last.headers, { Authorization: `Bearer ${token}`, 'X-Lite-Account-Id': accountId, Accept: 'application/json' });
  assert.equal(last.data, undefined); assert.equal(last.params, undefined); assert.equal(last.maxRedirects, 0); assert.equal(last.proxy, false);
  assert.equal(last.maxContentLength, 65536); assert.equal(last.timeout, 10000); assert(last.signal instanceof AbortSignal);
  assert.throws(() => last.beforeRedirect(), clean);
  const before = calls;
  for (const input of [{ accountId: 'a\r\nInjected: yes', token }, { accountId, token: token + '\r\nx' }, { accountId: '', token }, { accountId, token: '' }]) await assert.rejects(adapter.fetchEntitlement(input), clean);
  assert.equal(calls, before);
  for (const data of [{ isActive: true }, { ...entitlement(), accountId: 'other' }, { ...entitlement(), product: 'pro' }, { ...entitlement(), success: false }, { ...entitlement(), error: token }, { ...entitlement(), code: 500 }, 'not json', 'x'.repeat(65537)]) {
    const bad = createLiteEntitlementAdapter({ endpoint, request: async () => ({ status: 200, data }) });
    const denied = createLiteIdentitySession({ login, fetchEntitlement: bad.fetchEntitlement }); await denied.signIn({ username: 'u', password: 'p' });
    assert.equal((await denied.authorize()).allowed, false);
    await assert.rejects(bad.fetchEntitlement({ accountId, token }), clean);
  }
  for (const status of [undefined, 302, 401, 403, 500]) {
    for (const throws of [false, true]) {
      const bad = createLiteEntitlementAdapter({ endpoint, request: async () => { if (throws) throw { message: token, config: 'private-config', response: { status, data: token } }; return { status, data: entitlement() }; } });
      await assert.rejects(bad.fetchEntitlement({ accountId, token }), error => { clean(error); assert.equal(error.status, [401, 403].includes(status) ? status : undefined); return true; });
      const denied = createLiteIdentitySession({ login, fetchEntitlement: bad.fetchEntitlement }); await denied.signIn({ username: 'u', password: 'p' }); assert.equal((await denied.authorize()).allowed, false);
      assert.equal(denied.snapshot().authenticated, ![401, 403].includes(status));
    }
  }
  let transportSignal;
  const hanging = createLiteEntitlementAdapter({ endpoint, timeoutMs: 25, request: config => { transportSignal = config.signal; return new Promise(() => {}); } });
  await assert.rejects(hanging.fetchEntitlement({ accountId, token }), error => clean(error) && error.code === 'MEMBERSHIP_TIMEOUT'); assert(transportSignal.aborted);
  const abort = new AbortController();
  const pending = hanging.fetchEntitlement({ accountId, token, signal: abort.signal }); abort.abort(Error('secret-reason'));
  await assert.rejects(pending, error => clean(error) && error.code === 'MEMBERSHIP_ABORTED'); assert(transportSignal.aborted);
  const pre = new AbortController(); pre.abort(); const oldCalls = calls;
  await assert.rejects(adapter.fetchEntitlement({ accountId, token, signal: pre.signal }), clean); assert.equal(calls, oldCalls);
  assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
  const simultaneous = new AbortController();
  const simultaneousAdapter = createLiteEntitlementAdapter({ endpoint, request: async () => { simultaneous.abort(Error('secret-reason')); return { status: 200, data: entitlement() }; } });
  await assert.rejects(simultaneousAdapter.fetchEntitlement({ accountId, token, signal: simultaneous.signal }), error => clean(error) && error.code === 'MEMBERSHIP_ABORTED');
  const blocked = createLiteEntitlementAdapter({ endpoint, timeoutMs: 5, request: async () => {
    const until = performance.now() + 15; while (performance.now() < until) { /* simulate synchronous transport blocking the timer */ }
    return { status: 200, data: entitlement() };
  } });
  await assert.rejects(blocked.fetchEntitlement({ accountId, token }), error => clean(error) && error.code === 'MEMBERSHIP_TIMEOUT');
  const expired = createLiteEntitlementAdapter({ endpoint, request: async () => ({ status: 200, data: { ...entitlement(), status: 'expired' } }) });
  const expiredSession = createLiteIdentitySession({ login, fetchEntitlement: expired.fetchEntitlement });
  await expiredSession.signIn({ username: 'u', password: 'p' }); assert.equal((await expiredSession.authorize()).code, 'MEMBERSHIP_EXPIRED');
  const source = { ...entitlement(), ignored: token };
  const copyAdapter = createLiteEntitlementAdapter({ endpoint, request: async () => ({ status: 200, data: source }) });
  const copy = await copyAdapter.fetchEntitlement({ accountId, token }); source.revision = 'changed'; assert.equal(copy.revision, 'r1'); assert(!JSON.stringify(copy).includes(token));
  let targetHits = 0, received = [];
  const server = http.createServer((req, res) => {
    received.push({ url: req.url, method: req.method, auth: req.headers.authorization, id: req.headers['x-lite-account-id'] });
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/target' }); res.end(); }
    else if (req.url === '/target') { targetHits++; res.end(JSON.stringify(entitlement())); }
    else if (req.url === '/large') { res.end(' '.repeat(65537)); }
    else if (req.url === '/compressed') { const body = require('node:zlib').gzipSync(Buffer.from(' '.repeat(65537))); res.writeHead(200, { 'Content-Encoding': 'gzip' }); res.end(body); }
    else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(entitlement())); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const local = path => createLiteEntitlementAdapter({ endpoint: base + path, allowLoopbackHttpForTests: true, request: config => axios.request(config) });
    assert.equal((await local('/lite').fetchEntitlement({ accountId, token })).accountId, accountId);
    for (const path of ['/redirect', '/large', '/compressed']) await assert.rejects(local(path).fetchEntitlement({ accountId, token }), clean);
    assert.equal(targetHits, 0); assert(received.every(r => r.method === 'GET' && !r.url.includes(token) && r.auth === `Bearer ${token}` && r.id === accountId));
  } finally { await new Promise(resolve => server.close(resolve)); }
  console.log('LITE_ENTITLEMENT_ADAPTER_OK: explicit authority, GET/header binding, no proxy/redirect, bounded deadline/body, redacted failures, UID session and local axios transport; no backend deployment claim');
})().catch(error => { console.error(error); process.exitCode = 1; });
