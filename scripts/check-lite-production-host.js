'use strict';
// Offline dependency-injected production composition; no credentials or network.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { installLiteProductionHost, createProductionRequest } = require('../src/main/lite-production-host');
const { createLiteIdentityRuntime } = require('../src/main/lite-identity-runtime');
const indexPath = path.resolve(__dirname, '../index.html');
const url = pathToFileURL(indexPath).href;
const base = 'https://biodown.ye.aimeals.cn';
const secret = 'offline-only-token', password = 'offline-only-password';
const uid = 'original-stable-uid';
let current, destroyed = false, currentUrl = 'about:blank', installCount = 0;
const makeWindow = () => ({ isDestroyed: () => false, webContents: {
  isDestroyed: () => destroyed, getURL: () => currentUrl, mainFrame: { url }
} });
current = makeWindow();
const event = () => ({ sender: current.webContents, senderFrame: current.webContents.mainFrame });
const handlers = new Map(), calls = [];
let loginData = { uid, token: secret }, status = 'expired';
const options = {
  app: { isPackaged: true }, isElectron: true, indexPath,
  getMainWindow: () => current,
  installRuntime(config) {
    installCount++;
    assert.equal(config.identityBaseUrl, base);
    assert.equal(config.entitlementEndpoint, base + '/api/lite/entitlement');
    return createLiteIdentityRuntime({ ...config, ipc: {
      handle(channel, handler) { assert(!handlers.has(channel)); handlers.set(channel, handler); },
      removeHandler(channel) { handlers.delete(channel); }
    } });
  },
  async request(config) {
    calls.push(config);
    return { status: 200, data: config.method === 'POST' ? loginData : JSON.stringify({
      accountId: uid, product: 'lite', status, serverNow: '2026-11-11T00:00:00.000Z',
      expiresAt: status === 'permanent' ? null : '2026-11-10T00:00:00.000Z',
      revision: 'offline-only-r1', validForMs: 10000
    }), config: { secret } };
  }
};
const invoke = (channel, input, owner = event()) => handlers.get(channel)(owner, input);
const clean = value => { const text = JSON.stringify(value); assert(!text.includes(secret)); assert(!text.includes(password)); };
(async () => {
  for (const flags of [{ isElectron: false }, { app: { isPackaged: false } }, { app: {} }]) {
    assert.equal(installLiteProductionHost({ ...options, ...flags }), null);
  }
  assert.equal(installCount, 0);
  const runtime = installLiteProductionHost(options);
  assert.equal(installCount, 1); assert.equal(calls.length, 0);
  await assert.rejects(invoke('lite-identity-state'), { code: 'IDENTITY_SENDER_DENIED' });
  currentUrl = url;
  assert.deepEqual(await invoke('lite-identity-state'), { authenticated: false });
  assert.equal((await invoke('lite-membership-status')).code, 'LOGIN_REQUIRED');
  assert.equal(calls.length, 0, 'startup/status does not automatically login or fetch entitlement');
  const oldEvent = event();
  for (const foreign of [{ sender: makeWindow().webContents, senderFrame: current.webContents.mainFrame },
    { sender: current.webContents, senderFrame: { url } }, { sender: current.webContents }]) {
    await assert.rejects(invoke('lite-identity-state', null, foreign), { code: 'IDENTITY_SENDER_DENIED' });
  }
  for (const foreignUrl of ['https://example.invalid/', url + '?x=1', url + '#x', url.replace('index.html', 'speedtest.html')]) {
    currentUrl = foreignUrl;
    await assert.rejects(invoke('lite-identity-state'), { code: 'IDENTITY_SENDER_DENIED' });
  }
  currentUrl = url; destroyed = true;
  await assert.rejects(invoke('lite-identity-state'), { code: 'IDENTITY_SENDER_DENIED' });
  destroyed = false; current.webContents.mainFrame.url = 'https://foreign.invalid/';
  await assert.rejects(invoke('lite-identity-state'), { code: 'IDENTITY_SENDER_DENIED' });
  current = makeWindow();
  await assert.rejects(invoke('lite-identity-state', null, oldEvent), { code: 'IDENTITY_SENDER_DENIED' });
  const login = await invoke('lite-identity-login', { username: 'offline', password });
  assert.deepEqual(login, { authenticated: true, accountId: uid }); clean(login);
  const missing = await invoke('lite-membership-status');
  assert.deepEqual(missing, { allowed: false, status: 'expired', code: 'MEMBERSHIP_EXPIRED', expiresAt:'2026-11-10T00:00:00.000Z' }); clean(missing);
  assert.equal(calls[0].url, base + '/api/auth/login');
  assert.deepEqual(calls[0].data, { username: 'offline', password, source: 'desktop' });
  const entitlement = calls[1];
  assert.equal(entitlement.url, base + '/api/lite/entitlement');
  assert.equal(entitlement.method, 'GET'); assert.equal(entitlement.data, undefined);
  assert.equal(entitlement.params, undefined); assert.equal(entitlement.url.includes(secret), false);
  assert.deepEqual(entitlement.headers, { Authorization: 'Bearer ' + secret, 'X-Lite-Account-Id': uid, Accept: 'application/json' });
  for (const config of calls) {
    assert.equal(config.proxy, false); assert.equal(config.maxRedirects, 0);
    assert.equal(config.timeout, 10000); assert.equal(config.maxContentLength, 65536);
    assert.equal(config.validateStatus(302), false); assert.throws(config.beforeRedirect);
  }
  status = 'permanent';
  assert.equal((await invoke('lite-membership-status')).allowed, true);
  await invoke('lite-identity-logout');
  loginData = { token: secret, traffic: 999999, username: 'offline' };
  await assert.rejects(invoke('lite-identity-login', { username: 'offline', password }), { code: 'IDENTITY_INVALID' });
  assert.deepEqual(await invoke('lite-identity-state'), { authenticated: false }, 'legacy backend without UID fails closed');
  runtime.dispose(); assert.equal(handlers.size, 0);
  const badTransport = createProductionRequest(async () => { throw { response: { status: 401 }, message: secret, config: { password } }; });
  try { await badTransport({ url: base + '/api/auth/login', method: 'POST', data: { password } }); assert.fail(); }
  catch (error) { clean(error); assert.equal(error.message.includes(secret), false); assert.equal(error.response.status, 401); assert.deepEqual(Object.keys(error).sort(), ['code', 'response']); }
  let madeRequest = false;
  await assert.rejects(createProductionRequest(async () => { madeRequest = true; })({ url: 'https://foreign.invalid/', method: 'GET' }));
  assert.equal(madeRequest, false);
  // Assert actual main composes in createWindow before navigation, not export-only.
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const windowCode = main.slice(main.indexOf('function createWindow()'), main.indexOf('app.whenReady().then'));
  assert(windowCode.indexOf('installLiteProductionHost({') > windowCode.indexOf('new BrowserWindow'));
  assert(windowCode.indexOf('installLiteProductionHost({') < windowCode.indexOf('mainWindow.loadFile('));
  assert(main.includes('createWindow();'));
  console.log('LITE_PRODUCTION_HOST_OK: packaged-only actual startup composition, exact main document/frame owner, safe fixed transport, no automatic login/entitlements, missing membership expired, legacy UID failclosed, zero external network; actual user login unverified');
})().catch(error => { console.error(error); process.exitCode = 1; });
