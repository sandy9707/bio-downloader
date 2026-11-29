'use strict';
// Require the original main under the existing native-app external-network guard.
// Owner below is an offline shim fixture, NOT a desktop/Web/CLI owner policy.
require('./check-native-app');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { CHANNELS } = require('../src/main/lite-identity-ipc');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-lite-main-identity-'));
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
fs.mkdirSync(process.env.BIODL_LITE_DATA_DIR, { recursive: true });
const secret = 'offline-main-private-token', password = 'offline-main-private-password', uid = 'original-shared-uid';
const settingsFile = path.join(process.env.BIODL_LITE_DATA_DIR, 'settings.json');
fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark', token: secret, accountId: uid, membership: { permanent: true } }));
const main = require('../main');
const calls = [];
const options = {
  identityBaseUrl: 'https://identity.example.invalid/',
  entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  // The unchanged dispatcher creates a fresh sender each time. Probe its existing
  // local eventBus capability only in this test; no renderer-supplied owner input.
  authorizeSender(event) {
    const probe = {}, channel = 'offline-identity-owner-probe'; let owned = false;
    const observe = value => { if (value === probe) owned = true; };
    main.eventBus.once(channel, observe);
    try { event?.sender?.send(channel, probe); } finally { main.eventBus.removeListener(channel, observe); }
    return owned;
  },
  request: async input => {
    calls.push(input);
    return { status: 200, data: input.method === 'POST' ? { uid, token: secret } : {
      accountId: uid, product: 'lite', status: 'active', revision: 'offline-r1',
      serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 1000
    } };
  }
};
let runtime;
const clean = value => {
  const text = JSON.stringify(value);
  for (const privateValue of [secret, password, 'identity.example.invalid', 'entitlement.example.invalid']) assert(!text.includes(privateValue));
};
async function absent() {
  for (const channel of CHANNELS) {
    assert.equal(main.headlessHandlers[channel], undefined);
    await assert.rejects(main.callIpcHandler(channel), /Handler not found/);
  }
}
(async () => {
  assert.equal(main.isElectron, false);
  await absent(); assert.equal(calls.length, 0);
  assert.equal(typeof main.installLiteIdentityRuntime, 'function');
  await assert.rejects(main.callIpcHandler('install-lite-identity-runtime', options), /Handler not found/);
  assert.throws(() => main.installLiteIdentityRuntime({ ...options, request: undefined }), { code: 'IDENTITY_RUNTIME_CONFIG_INVALID' });
  await absent(); assert.equal(calls.length, 0);
  runtime = main.installLiteIdentityRuntime(options);
  assert.deepEqual(Object.keys(runtime), ['dispose']); assert(Object.isFrozen(runtime));
  assert.equal(calls.length, 0, 'install does not request identity/entitlement');
  assert.throws(() => main.installLiteIdentityRuntime(options), { code: 'IDENTITY_RUNTIME_ALREADY_INSTALLED' });
  assert.deepEqual(await main.callIpcHandler('lite-identity-state'), { authenticated: false });
  for (const channel of CHANNELS) {
    await assert.rejects(main.headlessHandlers[channel]({ sender: { send() {} } }, { username: 'offline', password }), { code: 'IDENTITY_SENDER_DENIED' });
  }
  assert.equal(calls.length, 0);
  const settings = await main.callIpcHandler('get-settings'); clean(settings);
  assert.equal(settings.accountId, undefined); assert.equal(settings.membership, undefined);
  for (const key of ['token', 'accountId', 'membership', 'identity']) {
    await assert.rejects(main.callIpcHandler('save-settings', { [key]: 'forged' }), { code: 'PRIVATE_SETTINGS_FIELD' });
  }
  const login = await main.callIpcHandler('lite-identity-login', { username: 'offline', password, token: 'forged', uid: 'forged', endpoint: 'https://forged.invalid/', request: 'forged', owner: 'forged' });
  assert.deepEqual(login, { authenticated: true, accountId: uid }); clean(login);
  assert.deepEqual(await main.callIpcHandler('lite-identity-state'), login);
  const membership = await main.callIpcHandler('lite-membership-status', { accountId: 'forged', token: 'forged' });
  assert.equal(membership.allowed, true); assert.equal(membership.accountId, uid); clean(membership);
  assert.equal(calls.length, 2); assert.equal(calls[0].url, 'https://identity.example.invalid/api/auth/login');
  assert.deepEqual(calls[0].data, { username: 'offline', password, source: 'desktop' });
  assert.equal(calls[1].url, options.entitlementEndpoint);
  assert.equal(calls[1].headers.Authorization, `Bearer ${secret}`);
  assert.equal(calls[1].headers['X-Lite-Account-Id'], uid);
  assert.throws(() => main.installLiteIdentityRuntime(options), { code: 'IDENTITY_RUNTIME_ALREADY_INSTALLED' });
  assert.deepEqual(await main.callIpcHandler('lite-identity-state'), login, 'duplicate install preserves the existing session');
  assert.deepEqual(await main.callIpcHandler('lite-identity-logout'), { authenticated: false });
  assert.equal((await main.callIpcHandler('lite-membership-status')).code, 'LOGIN_REQUIRED');
  assert.equal(calls.length, 2);
  await main.callIpcHandler('lite-identity-login', { username: 'offline', password });
  const oldState = main.headlessHandlers['lite-identity-state'];
  runtime.dispose(); runtime.dispose(); await absent();
  await assert.rejects(oldState({ sender: {} }), { code: 'IDENTITY_SESSION_CHANGED' });
  const oldRuntime = runtime; runtime = main.installLiteIdentityRuntime(options);
  oldRuntime.dispose(); // an old disposer must never tear down a new installation
  assert.deepEqual(await main.callIpcHandler('lite-identity-state'), { authenticated: false });
  assert.equal((await main.callIpcHandler('lite-membership-status')).code, 'LOGIN_REQUIRED');
  assert.equal(calls.length, 3);
  runtime.dispose(); runtime = null; await absent();
  assert.equal(fs.readFileSync(settingsFile, 'utf8').includes(password), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { theme: 'dark', token: secret, accountId: uid, membership: { permanent: true } }, 'no session persistence or private settings migration');
  // Execute the real preload in an Electron stub: exactly four fixed identity APIs.
  let api; const invokes = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8'), {
    require(name) { assert.equal(name, 'electron'); return {
      contextBridge: { exposeInMainWorld(name, value) { assert.equal(name, 'api'); api = value; } },
      ipcRenderer: { invoke: (...args) => { invokes.push(args); return Promise.resolve(); } }
    }; }
  });
  assert.deepEqual(Object.keys(api).filter(key => /identity|membership/i.test(key)), ['liteIdentityLogin', 'liteIdentityLogout', 'liteIdentityState', 'liteMembershipStatus']);
  assert.equal(api.invoke, undefined); assert.equal(api.login, undefined); assert.equal(api.getToken, undefined);
  await api.liteIdentityLogin({ username: 'offline', password, token: 'forged', endpoint: 'forged' });
  await api.liteIdentityLogout('ignored'); await api.liteIdentityState('ignored'); await api.liteMembershipStatus('ignored'); await api.liteMembershipStatus(true);
  assert.equal(JSON.stringify(invokes), JSON.stringify([
    ['lite-identity-login', { username: 'offline', password }], ['lite-identity-logout'], ['lite-identity-state'], ['lite-membership-status', false], ['lite-membership-status', true]
  ]));
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
  console.log('LITE_MAIN_IDENTITY_RUNTIME_OK: original main/shim/dispatcher, opt-in only, zero external network, private session, duplicate preservation, dispose/reinstall, fake owner denied, fixed preload API; real Electron and three-host ownership remain unverified');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  runtime?.dispose();
  const resolved = fs.realpathSync(temp);
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('biodl-lite-main-identity-'));
  fs.rmSync(resolved, { recursive: true, force: true });
});
