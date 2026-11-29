'use strict';
// All requests are offline injected functions. No sockets, browser or production.
const assert = require('node:assert/strict');
const { createLiteIdentityRuntime } = require('../src/main/lite-identity-runtime');
const { CHANNELS } = require('../src/main/lite-identity-ipc');
const SECRET = 'runtime-private-bearer';
const ID = 'shared-stable-uid';
const owner = {};
const credentials = { username: 'offline-user', password: 'runtime-private-password' };
const entitlement = () => ({ accountId: ID, product: 'lite', status: 'active',
  serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z',
  revision: 'r1', validForMs: 1000 });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function clean(value) {
  const text = value instanceof Error ? `${value.stack} ${JSON.stringify(value)}` : JSON.stringify(value);
  for (const secret of [SECRET, credentials.password, 'identity.example.invalid', 'entitlement.example.invalid', 'private-response']) assert(!text.includes(secret));
  if (value instanceof Error) for (const field of ['config', 'response', 'cause']) assert(!(field in value));
  return true;
}
function host(overrides = {}) {
  const handlers = new Map(), removed = [], calls = [];
  const ipc = {
    handle(channel, handler) { if (handlers.has(channel)) throw Error('duplicate private-response'); handlers.set(channel, handler); },
    removeHandler(channel) { removed.push(channel); handlers.delete(channel); }
  };
  const config = { identityBaseUrl: 'https://identity.example.invalid/',
    entitlementEndpoint: 'https://entitlement.example.invalid/lite/status', ipc,
    authorizeSender: event => event.sender === owner,
    request: async input => { calls.push(input); return { status: 200,
      data: input.method === 'POST' ? { uid: ID, token: SECRET } : entitlement() }; },
    ...overrides };
  const call = (channel, input, sender = owner) => handlers.get(channel)({ sender }, input);
  return { handlers, removed, calls, config, ipc, call };
}
(async () => {
  // Mandatory real host capabilities; constructing never makes a request.
  for (const field of ['identityBaseUrl', 'entitlementEndpoint', 'request', 'authorizeSender', 'ipc']) {
    const h = host(); delete h.config[field];
    assert.throws(() => createLiteIdentityRuntime(h.config), e => clean(e) && e.code === 'IDENTITY_RUNTIME_CONFIG_INVALID');
    assert.equal(h.handlers.size, 0); assert.equal(h.calls.length, 0);
  }
  for (const overrides of [
    { ipc: { handle() {} } }, { identityBaseUrl: 'http://127.0.0.1/' },
    { identityBaseUrl: 'https://identity.example.invalid/?' },
    { entitlementEndpoint: 'https://entitlement.example.invalid/api/user/info' },
    { queryTimeoutMs: 0 }, { entitlementTimeoutMs: 0 }
  ]) {
    const h = host(overrides); assert.throws(() => createLiteIdentityRuntime(h.config), clean);
    assert.equal(h.handlers.size, 0); assert.equal(h.calls.length, 0);
  }
  const h = host(); const runtime = createLiteIdentityRuntime(h.config);
  assert(Object.isFrozen(runtime)); assert.deepEqual(Object.keys(runtime), ['dispose', 'authorizeDownload', 'authorizeControl']);
  assert.deepEqual([...h.handlers.keys()], CHANNELS); assert.equal(h.calls.length, 0);
  for (const channel of CHANNELS) await assert.rejects(h.call(channel, credentials, {}), e => clean(e) && e.code === 'IDENTITY_SENDER_DENIED');
  assert.equal(h.calls.length, 0, 'wrong owner makes zero identity/entitlement requests');
  // Freeze the captured configuration, not the caller-owned object or host itself.
  h.config.request = () => { throw Error('mutated request'); };
  h.config.identityBaseUrl = 'https://changed.example.invalid/';
  h.config.entitlementEndpoint = 'https://changed.example.invalid/status';
  h.config.authorizeSender = () => true;
  h.ipc.handle = () => { throw Error('mutated handle'); };
  h.ipc.removeHandler = () => { throw Error('mutated remover'); };
  await assert.rejects(h.call('lite-identity-login', credentials, {}), { code: 'IDENTITY_SENDER_DENIED' });
  const loggedIn = await h.call('lite-identity-login', { ...credentials, uid: 'forged', token: 'forged' });
  assert.deepEqual(loggedIn, { authenticated: true, accountId: ID }); clean(loggedIn);
  const allowed = await h.call('lite-membership-status', { accountId: 'forged', token: 'forged' });
  assert.equal(allowed.allowed, true); assert.equal(allowed.accountId, ID); clean(allowed);
  assert.equal(h.calls[0].url, 'https://identity.example.invalid/api/auth/login');
  assert.deepEqual(h.calls[0].data, { ...credentials, source: 'desktop' });
  assert.equal(h.calls[0].proxy, false);
  assert.equal(h.calls[1].url, 'https://entitlement.example.invalid/lite/status');
  assert.equal(h.calls[1].headers.Authorization, `Bearer ${SECRET}`);
  assert.equal(h.calls[1].headers['X-Lite-Account-Id'], ID);
  assert.equal(h.calls[1].params, undefined); assert.equal(h.calls[1].data, undefined);
  const beforeCache = h.calls.length; assert.equal((await h.call('lite-membership-status')).allowed, true); assert.equal(h.calls.length, beforeCache);
  const admission = await runtime.authorizeDownload({sender:owner});
  assert(Object.isFrozen(admission));assert.deepEqual(Object.keys(admission),['allowed','assertCurrent']);
  assert.equal(h.calls.length,beforeCache,'cached admission must not query twice');
  admission.assertCurrent();assert.throws(()=>admission.assertCurrent(),{code:'IDENTITY_SESSION_CHANGED'});
  await assert.rejects(runtime.authorizeDownload({sender:{}}),{code:'IDENTITY_SENDER_DENIED'});
  const logoutFence=await runtime.authorizeDownload({sender:owner});
  assert.deepEqual(await h.call('lite-identity-logout'), { authenticated: false });
  assert.throws(()=>logoutFence.assertCurrent(),{code:'IDENTITY_SESSION_CHANGED'});
  assert.equal((await h.call('lite-membership-status')).code, 'LOGIN_REQUIRED');
  assert.equal(h.calls.length, beforeCache);
  const saved = [...h.handlers.values()]; runtime.dispose(); runtime.dispose();
  assert.equal(h.handlers.size, 0); assert.deepEqual(h.removed, CHANNELS);
  for (const handler of saved) await assert.rejects(handler({ sender: owner }, credentials), e => clean(e) && e.code === 'IDENTITY_SESSION_CHANGED');
  assert.equal(h.calls.length, beforeCache);

  // Re-authenticate, then an authoritative 401/403 clears the private identity.
  for (const status of [401, 403]) {
    const a = host({ request: async input => input.method === 'POST'
      ? { status: 200, data: { uid: ID, token: SECRET } }
      : { status, data: { error: SECRET } } });
    const r = createLiteIdentityRuntime(a.config);
    await a.call('lite-identity-login', credentials);
    assert.equal((await a.call('lite-membership-status')).code, 'LOGIN_REQUIRED');
    assert.deepEqual(await a.call('lite-identity-state'), { authenticated: false }); r.dispose();
  }
  // Disposal aborts ongoing login AND rejects an ignoring transport's late success.
  for (const operation of ['login', 'authorize']) {
    const entered = deferred(), response = deferred(); let signal, requests = 0;
    const a = host({ request: input => {
      requests++;
      if (operation === 'authorize' && input.method === 'POST') return Promise.resolve({ status: 200, data: { uid: ID, token: SECRET } });
      signal = input.signal; entered.resolve(); return response.promise;
    } });
    const r = createLiteIdentityRuntime(a.config);
    if (operation === 'authorize') await a.call('lite-identity-login', credentials);
    const oldLogin = a.handlers.get('lite-identity-login');
    const pending = a.call(operation === 'login' ? 'lite-identity-login' : 'lite-membership-status', credentials);
    const rejected = assert.rejects(pending, e => clean(e) && e.code === 'IDENTITY_SESSION_CHANGED');
    await entered.promise; r.dispose(); assert.equal(signal.aborted, true);
    response.resolve({ status: 200, data: operation === 'login' ? { uid: ID, token: SECRET } : entitlement() });
    await rejected;
    await assert.rejects(oldLogin({ sender: owner }, credentials), { code: 'IDENTITY_SESSION_CHANGED' });
    assert.equal(requests, operation === 'login' ? 1 : 2); assert.equal(a.handlers.size, 0);
  }
  // A delayed owner policy cannot start login after disposal (nor return a state).
  for (const channel of CHANNELS) {
    const entered = deferred(), gate = deferred();
    const a = host({ authorizeSender: () => { entered.resolve(); return gate.promise; } });
    const r = createLiteIdentityRuntime(a.config);
    const pending = a.call(channel, credentials); const rejected = assert.rejects(pending, clean);
    await entered.promise; r.dispose(); gate.resolve(true); await rejected;
    assert.equal(a.calls.length, 0); assert.equal(a.handlers.size, 0);
  }
  // Dispose in the microtask gap AFTER owner approval, BEFORE registrar resumes.
  {
    const gate = deferred(); const a = host({ authorizeSender: () => gate.promise });
    const r = createLiteIdentityRuntime(a.config);
    const pending = a.call('lite-identity-login', credentials);
    const rejected = assert.rejects(pending, clean);
    gate.resolve(true); queueMicrotask(() => r.dispose());
    await rejected; assert.equal(a.calls.length, 0); assert.equal(a.handlers.size, 0);
  }
  // Rollback follows the registrar: do not double-remove its already removed set,
  // and do not remove a conflicting registration belonging to another runtime.
  for (let failAt = 0; failAt < CHANNELS.length; failAt++) {
    const a = host(); const existing = () => 'other owner';
    a.handlers.set(CHANNELS[failAt], existing);
    assert.throws(() => createLiteIdentityRuntime(a.config), e => clean(e) && e.code === 'IDENTITY_RUNTIME_INSTALL_FAILED');
    assert.deepEqual([...a.handlers.entries()], [[CHANNELS[failAt], existing]]);
    assert.deepEqual(a.removed, CHANNELS.slice(0, failAt)); assert.equal(a.calls.length, 0);
  }
  // Saved partially-installed closures are permanently closed after rollback.
  {
    const a = host(); const saved = []; const handle = a.ipc.handle;
    a.ipc.handle = (name, fn) => { if (saved.length === 2) throw Error(SECRET); handle(name, fn); saved.push(fn); };
    assert.throws(() => createLiteIdentityRuntime(a.config), clean);
    for (const fn of saved) await assert.rejects(fn({ sender: owner }, credentials), { code: 'IDENTITY_SESSION_CHANGED' });
    assert.equal(a.handlers.size, 0); assert.equal(a.calls.length, 0);
  }
  // Transport/business failures never carry authority, credentials or body outward.
  for (const data of [{ success: false, error: SECRET }, { uid: ID }, { uid: ID, token: SECRET, error: 'private-response' }]) {
    const a = host({ request: async () => ({ status: 200, data }) }); const r = createLiteIdentityRuntime(a.config);
    await assert.rejects(a.call('lite-identity-login', credentials), clean);
    assert.deepEqual(await a.call('lite-identity-state'), { authenticated: false }); r.dispose();
  }
  for (const mode of ['business', 'throw']) {
    const a = host({ request: async input => {
      if (input.method === 'POST') return { status: 200, data: { uid: ID, token: SECRET } };
      if (mode === 'throw') throw { message: SECRET, config: credentials, response: { status: 500, data: 'private-response' } };
      return { status: 200, data: { ...entitlement(), success: false, error: SECRET } };
    } });
    const r = createLiteIdentityRuntime(a.config); await a.call('lite-identity-login', credentials);
    const denied = await a.call('lite-membership-status'); assert.equal(denied.allowed, false); clean(denied); r.dispose();
  }
  console.log('LITE_IDENTITY_RUNTIME_OK: explicit frozen host configuration, private UID/token composition, owner zero-request denial, logout/401/403, abort and late-response guards, saved-handler rejection, rollback and redaction; offline injected transport only');
})().catch(error => { console.error(error); process.exitCode = 1; });
