'use strict';
// Standalone real Electron 30 host test, NOT product main/preload/UI integration.
// Run from this worktree with the explicitly selected Electron binary and NODE_PATH.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
if (process.env.NODE_PATH) require('node:module').Module._initPaths();
const { app, BrowserWindow, ipcMain, session } = require('electron');
assert(app && BrowserWindow && ipcMain, 'Run with Electron, not Node');
const temporaryRoot = fs.realpathSync(os.tmpdir());
const dir = fs.mkdtempSync(path.join(temporaryRoot, 'check-desktop-identity-runtime-'));
const preload = path.join(dir, 'check-desktop-identity-runtime-preload.cjs');
const windows = [], requests = [], networkAttempts = [], policyChecks = [];
let runtime, finished = false;
function cleanup() {
  runtime?.dispose();
  for (const win of windows) if (!win.isDestroyed()) win.destroy();
  // Verify the actual absolute directory and preload before recursive deletion.
  const actual = fs.realpathSync(dir);
  assert.equal(path.dirname(actual), temporaryRoot);
  assert(path.basename(actual).startsWith('check-desktop-identity-runtime-'));
  assert.equal(path.dirname(preload), actual);
  if (fs.existsSync(preload)) {
    assert.equal(fs.realpathSync(preload), preload);
    assert(fs.lstatSync(preload).isFile());
  }
  fs.rmSync(actual, { recursive: true, force: false });
  assert.equal(fs.existsSync(preload), false);
  assert.equal(fs.existsSync(actual), false);
  console.log('DESKTOP_IDENTITY_TEMP_CLEANUP_OK');
}
function finish(code, error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  if (error) console.error('DESKTOP_IDENTITY_RUNTIME_FAIL', error.stack || String(error));
  try { cleanup(); } catch (e) { code = 1; console.error('DESKTOP_IDENTITY_CLEANUP_FAIL', e.stack); }
  console.log('DESKTOP_IDENTITY_EXIT', code);
  app.exit(code);
}
const deadline = setTimeout(() => finish(2, Error('60s test deadline exceeded')), 60000);
app.on('window-all-closed', () => {});
app.setPath('userData', path.join(dir, 'profile'));
app.setPath('sessionData', path.join(dir, 'session'));
// Defense in depth for accidental Node transports; the actual runtime uses only
// the injected request function below. Never import the product main entry.
for (const protocol of ['http', 'https']) {
  const transport = require(protocol);
  transport.request = transport.get = () => { throw Error('OFFLINE_NODE_TRANSPORT_BLOCKED'); };
}
const { createLiteIdentityRuntime } = require('../src/main/lite-identity-runtime');
const { CHANNELS } = require('../src/main/lite-identity-ipc');
const secret = 'desktop-runtime-private-token';
const accountId = 'desktop-runtime-stable-uid';
const credentials = { username: 'offline-runtime-user', password: 'offline-runtime-password' };
const trustedDocument = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; connect-src \'none\'; frame-src \'none\'; object-src \'none\'; base-uri \'none\'; form-action \'none\'"><title>Identity runtime isolated host fixture</title></head><body><h1>Offline identity runtime fixture</h1></body></html>');
const untrustedDocument = trustedDocument + '#untrusted-document';
fs.writeFileSync(preload, `'use strict';
const {contextBridge,ipcRenderer}=require('electron');
// Fixed named capabilities only: no token, raw ipcRenderer, or arbitrary channel.
contextBridge.exposeInMainWorld('identityFixture',Object.freeze({
 login:input=>ipcRenderer.invoke('lite-identity-login',input),
 logout:()=>ipcRenderer.invoke('lite-identity-logout'),
 state:()=>ipcRenderer.invoke('lite-identity-state'),
 membership:()=>ipcRenderer.invoke('lite-membership-status')
}));\n`, { flag: 'wx' });
function publicOnly(value) {
  const text = JSON.stringify(value);
  for (const forbidden of [secret, credentials.password, 'Bearer ', 'identity.example.invalid', 'entitlement.example.invalid']) assert(!text.includes(forbidden), 'private data crossed the bridge');
  function visit(item) {
    if (!item || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) { assert(!/token|authorization|password/i.test(key)); visit(child); }
  }
  visit(value);
  return value;
}
const evaluate = async (win, code) => publicOnly(await win.webContents.executeJavaScript(code));
async function openWindow(documentUrl) {
  const win = new BrowserWindow({ width: 620, height: 260, show: false,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  windows.push(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  const ready = new Promise(resolve => win.once('ready-to-show', resolve));
  await win.loadURL(documentUrl);
  await ready;
  win.show();
  assert(win.isVisible());
  const preferences = win.webContents.getLastWebPreferences();
  assert.equal(preferences.contextIsolation, true); assert.equal(preferences.nodeIntegration, false); assert.equal(preferences.sandbox, true);
  const flags = await evaluate(win, `({ready:document.readyState,bridge:typeof window.identityFixture==='object',requireAbsent:typeof require==='undefined',processAbsent:typeof process==='undefined',topLevel:window===window.top,csp:document.querySelector('meta[http-equiv="Content-Security-Policy"]').content})`);
  assert.equal(flags.ready, 'complete'); assert.equal(flags.bridge, true); assert.equal(flags.requireAbsent, true); assert.equal(flags.processAbsent, true); assert.equal(flags.topLevel, true);
  assert.match(flags.csp, /default-src 'none'/); assert.match(flags.csp, /connect-src 'none'/);
  console.log('DESKTOP_IDENTITY_WINDOW_READY_SHOW_EVALUATE_OK', JSON.stringify({ contextIsolation: preferences.contextIsolation, nodeIntegration: preferences.nodeIntegration, sandbox: preferences.sandbox, visible: win.isVisible(), ...flags }));
  return win;
}
const deniedScript = `(async()=>{const results=[];for(const [name,input] of [['login',${JSON.stringify(credentials)}],['state'],['membership'],['logout']]){try{await window.identityFixture[name](input);results.push({name,rejected:false});}catch(error){results.push({name,rejected:true,message:error.message});}}return results;})()`;
(async () => {
  assert.match(process.versions.electron, /^30\./, 'This check requires real Electron 30');
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const blocked = /^(https?|wss?|ftp):/i.test(details.url);
    if (blocked) networkAttempts.push(details.url);
    callback({ cancel: blocked });
  });
  const ownedWindow = await openWindow(trustedDocument);
  runtime = createLiteIdentityRuntime({
    identityBaseUrl: 'https://identity.example.invalid/',
    entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
    ipc: ipcMain,
    authorizeSender(event) {
      const sameOwner = event.sender === ownedWindow.webContents;
      const frame = event.senderFrame;
      const topLevel = !!frame && frame === event.sender.mainFrame && frame.parent === null && frame.top === frame;
      const trusted = !!frame && frame.url === trustedDocument;
      policyChecks.push({ sameOwner, topLevel, trusted });
      return sameOwner && topLevel && trusted;
    },
    request: async input => {
      requests.push(input);
      assert.equal(input.proxy, false);
      if (input.method === 'POST') {
        assert.equal(input.url, 'https://identity.example.invalid/api/auth/login');
        assert.deepEqual(input.data, { ...credentials, source: 'desktop' });
        return { status: 200, data: { uid: accountId, token: secret } };
      }
      assert.equal(input.url, 'https://entitlement.example.invalid/lite/status');
      assert.equal(input.headers.Authorization, `Bearer ${secret}`);
      assert.equal(input.headers['X-Lite-Account-Id'], accountId);
      return { status: 200, data: { accountId, product: 'lite', status: 'active',
        serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', revision: 'desktop-r1', validForMs: 10000 } };
    }
  });
  assert.equal(requests.length, 0);
  const intruder = await openWindow(trustedDocument);
  const denied = await evaluate(intruder, deniedScript);
  assert(denied.every(item => item.rejected && /无权访问该身份会话/.test(item.message)));
  assert.equal(requests.length, 0);
  assert(policyChecks.slice(-4).every(item => !item.sameOwner && item.topLevel && item.trusted));
  console.log('DESKTOP_IDENTITY_NON_OWNER_ALL_CHANNELS_DENIED_ZERO_REQUEST_OK');
  assert.deepEqual(await evaluate(ownedWindow, 'window.identityFixture.state()'), { authenticated: false });
  const login = await evaluate(ownedWindow, `window.identityFixture.login(${JSON.stringify({ ...credentials, uid: 'forged', token: 'forged' })})`);
  assert.deepEqual(login, { authenticated: true, accountId });
  const allowed = await evaluate(ownedWindow, 'window.identityFixture.membership()');
  assert.equal(allowed.allowed, true); assert.equal(allowed.accountId, accountId);
  assert.deepEqual(await evaluate(ownedWindow, 'window.identityFixture.state()'), login);
  assert.equal(requests.length, 2);
  assert.equal((await evaluate(ownedWindow, 'window.identityFixture.membership()')).allowed, true);
  assert.equal(requests.length, 2);
  console.log('DESKTOP_IDENTITY_OWNER_UID_ALLOWED_PRIVATE_TOKEN_OK');
  assert.deepEqual(await evaluate(ownedWindow, 'window.identityFixture.logout()'), { authenticated: false });
  assert.equal((await evaluate(ownedWindow, 'window.identityFixture.membership()')).code, 'LOGIN_REQUIRED');
  assert.deepEqual(await evaluate(ownedWindow, 'window.identityFixture.state()'), { authenticated: false });
  assert.equal(requests.length, 2);
  console.log('DESKTOP_IDENTITY_LOGOUT_CLEARS_AUTHORITY_OK');
  // Same owner webContents is insufficient: a different document is denied too.
  await ownedWindow.loadURL(untrustedDocument);
  const wrongDocument = await evaluate(ownedWindow, deniedScript);
  assert(wrongDocument.every(item => item.rejected && /无权访问该身份会话/.test(item.message)));
  assert(policyChecks.slice(-4).every(item => item.sameOwner && item.topLevel && !item.trusted));
  assert.equal(requests.length, 2);
  console.log('DESKTOP_IDENTITY_OWNER_UNTRUSTED_DOCUMENT_DENIED_OK');
  await ownedWindow.loadURL(trustedDocument);
  runtime.dispose(); runtime.dispose();
  const removed = await evaluate(ownedWindow, deniedScript);
  assert.equal(removed.length, CHANNELS.length);
  assert(removed.every(item => item.rejected && /No handler registered/.test(item.message)));
  assert.equal(requests.length, 2);
  console.log('DESKTOP_IDENTITY_DISPOSE_REAL_IPC_CHANNELS_REJECT_OK');
  assert.equal(networkAttempts.length, 0, 'identity flow must not attempt any network');
  // Deliberately prove Chromium webRequest blocking, with a reserved .invalid URL.
  await assert.rejects(intruder.loadURL('https://network-guard.example.invalid/probe'), /ERR_BLOCKED_BY_CLIENT/);
  assert.deepEqual(networkAttempts, ['https://network-guard.example.invalid/probe']);
  console.log('DESKTOP_IDENTITY_WEBREQUEST_NETWORK_GUARD_OK', JSON.stringify({ identityNetworkAttempts: 0, blockedReservedInvalidProbe: 1 }));
  console.log('DESKTOP_IDENTITY_RUNTIME_OK', JSON.stringify({ electron: process.versions.electron, realIpcMain: true, realIpcRenderer: true, realContextBridge: true, ownerTopTrustedDocumentPolicy: true, offlineRequests: requests.length, tokenNeverReturned: true, productMainPreloadUiIntegrated: false, deadlineMs: 60000 }));
})().then(() => finish(0), error => finish(1, error));
