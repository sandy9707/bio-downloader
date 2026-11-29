'use strict';
// Real product main -> BrowserWindow -> original index/preload/renderer integration.
// Offline API acceptance only: the current original UI has no account/login component.
// Run from this worktree with the selected Electron executable and NODE_PATH.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
if (process.env.NODE_PATH) require('node:module').Module._initPaths();
const root = path.resolve(__dirname, '..');
assert.equal(process.cwd(), root, 'Run from the original worktree (main loads index.html relative to app path)');
assert.notEqual(process.env.BIODL_HEADLESS, '1', 'A real Electron main is required');
const { app, BrowserWindow, ipcMain, session } = require('electron');
assert(app && BrowserWindow && ipcMain, 'Run with Electron, not Node');
const temporaryRoot = fs.realpathSync(os.tmpdir());
const dir = fs.mkdtempSync(path.join(temporaryRoot, 'check-desktop-main-identity-'));
process.env.BIODL_LITE_DATA_DIR = path.join(dir, 'profile');
fs.mkdirSync(process.env.BIODL_LITE_DATA_DIR);
const settingsFile = path.join(process.env.BIODL_LITE_DATA_DIR, 'settings.json');
const initialSettings = { theme: 'dark', usageChoice: 'accepted', loggingEnabled: false };
fs.writeFileSync(settingsFile, JSON.stringify(initialSettings));
app.setAppPath(root);
app.getVersion = () => require(path.join(root, 'package.json')).version;
app.setPath('userData', process.env.BIODL_LITE_DATA_DIR);
app.setPath('sessionData', path.join(dir, 'session'));
app.setPath('logs', path.join(dir, 'logs'));
app.commandLine.appendSwitch('disable-background-networking');
for (const key of Object.keys(process.env)) if (/^(https?|all|ftp|no)_proxy$/i.test(key)) delete process.env[key];
process.env.NO_PROXY = process.env.no_proxy = '*';
const requests = [], networkAttempts = [], policyChecks = [], ipcCalls = [], rendererErrors = [];
const indexUrl = pathToFileURL(path.join(root, 'index.html')).href;
const preload = path.join(root, 'preload.js');
const uid = 'offline-original-main-stable-uid';
const secret = 'offline-main-private-session-marker-9271';
const credentials = { username: 'offline-main-user', password: 'offline-main-password-marker-9271' };
const methods = ['liteIdentityLogin', 'liteIdentityLogout', 'liteIdentityState', 'liteMembershipStatus'];
let runtime, ownedWindow, finished = false;
function finish(code, error) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  if (error) console.error('DESKTOP_MAIN_IDENTITY_FAIL', error.stack || String(error));
  try {
    runtime?.dispose();
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
    // This is the one directory created by this script, never a product profile.
    const actual = fs.realpathSync(dir);
    assert.equal(path.dirname(actual), temporaryRoot);
    assert(path.basename(actual).startsWith('check-desktop-main-identity-'));
    fs.rmSync(actual, { recursive: true, force: false });
    assert.equal(fs.existsSync(actual), false);
    console.log('DESKTOP_MAIN_IDENTITY_TEMP_CLEANUP_OK');
  } catch (cleanupError) {
    code = 1;
    console.error('DESKTOP_MAIN_IDENTITY_CLEANUP_FAIL', cleanupError.stack);
  }
  console.log('DESKTOP_MAIN_IDENTITY_EXIT', code);
  app.exit(code);
}
const deadline = setTimeout(() => finish(2, Error('60s test deadline exceeded')), 60000);
// Guard before importing main. No real identity/entitlement server, localhost HTTP
// fixture, customer download or network probe is needed for this check.
for (const protocol of ['http', 'https']) {
  const transport = require(protocol);
  transport.request = transport.get = () => {
    networkAttempts.push('node:' + protocol);
    throw Error('OFFLINE_NODE_TRANSPORT_BLOCKED');
  };
}
if (globalThis.fetch) globalThis.fetch = async () => {
  networkAttempts.push('node:fetch');
  throw Error('OFFLINE_FETCH_BLOCKED');
};
const originalHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => originalHandle(channel, (event, ...args) => {
  ipcCalls.push(channel);
  return handler(event, ...args);
});
app.on('web-contents-created', (_, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('console-message', (_, level, message) => {
    if (level >= 3) rendererErrors.push(message);
  });
  contents.on('render-process-gone', (_, details) => rendererErrors.push('render-process-gone:' + details.reason));
});
// Register before main's ready callback creates its original window.
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
  const blocked = /^(https?|wss?|ftp):/i.test(details.url);
  if (blocked) networkAttempts.push(details.url);
  callback({ cancel: blocked });
}));
const main = require('../main.js');
assert.equal(main.isElectron, true);
function publicOnly(value) {
  const text = JSON.stringify(value);
  for (const privateValue of [secret, credentials.password, 'Bearer ', 'identity.example.invalid', 'entitlement.example.invalid']) {
    assert(!text.includes(privateValue), 'private transport data crossed the bridge');
  }
  function visit(item) {
    if (!item || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      assert(!/token|authorization|password/i.test(key), 'private response field: ' + key);
      visit(child);
    }
  }
  visit(value);
  return value;
}
async function bounded(promise, label, win) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer=setTimeout(()=>reject(Error(label+' timeout '+JSON.stringify({url:win.webContents.getURL(),loading:win.webContents.isLoading(),destroyed:win.isDestroyed()}))),5000); })]); }
  finally { clearTimeout(timer); }
}
const evaluate = async (win, code) => publicOnly(await bounded(win.webContents.executeJavaScript(code), 'renderer evaluate', win));
const deniedScript = `(async()=>{const results=[];for(const [name,input] of [
 ['liteIdentityLogin',${JSON.stringify(credentials)}],['liteIdentityLogout'],['liteIdentityState'],['liteMembershipStatus']
 ]){try{await window.api[name](input);results.push({name,rejected:false});}
 catch(error){results.push({name,rejected:true,message:error.message});}}return results;})()`;
async function rejected(win, pattern) {
  const result = await evaluate(win, deniedScript);
  assert.equal(result.length, 4);
  assert(result.every(item => item.rejected && pattern.test(item.message)), JSON.stringify(result));
}
async function ready(win) {
  win.webContents.setBackgroundThrottling(false);
  // loadFile may resolve while isLoadingMainFrame still reports true after its
  // did-finish-load event. Do not subscribe late to an event that already fired.
  // executeJavaScript waits for its document and is independently bounded above.
  // document load completion precedes the async DOMContentLoaded initialization.
  for (let i = 0; i < 100; i++) {
    const done = await evaluate(win, `document.readyState==='complete' && !!window.__APP_VERSION__ && !!document.getElementById('targetDirInput').value`);
    if (done) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error('original renderer initialization not ready');
}
async function uiReady(win) {
  const prefs = win.webContents.getLastWebPreferences();
  // Electron 30 omits preload from getLastWebPreferences(); main is imported
  // unchanged and owns creation. Verify its real bridge and document below.
  if (prefs.preload !== undefined) assert.equal(prefs.preload, preload);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(win.webContents.getURL(), indexUrl);
  const flags = await evaluate(win, `({ready:document.readyState,version:window.__APP_VERSION__,
   methods:Object.keys(window.api).filter(key=>/identity|membership/i.test(key)),
   rawIpc:typeof window.api.invoke,requireAbsent:typeof require==='undefined',
   rendererLoaded:[...document.scripts].some(s=>s.src.endsWith('/renderer.js')),
   tab:currentTab,queue:!!document.getElementById('queueList'),
   loginComponent:!!document.querySelector('#loginModal,#loginForm,#loginBtn')})`);
  assert.equal(flags.ready, 'complete');
  assert.deepEqual(flags.methods, methods);
  assert.equal(flags.rawIpc, 'undefined'); assert.equal(flags.requireAbsent, true);
  assert.equal(flags.rendererLoaded, true); assert.equal(flags.queue, true);
  assert.equal(flags.loginComponent, false);
  assert.equal(win.isVisible(), true, 'main ready-to-show must reveal original UI');
  return flags;
}
const options = {
  identityBaseUrl: 'https://identity.example.invalid/',
  entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender(event) {
    const frame = event.senderFrame;
    const sameOwner = !!ownedWindow && !ownedWindow.isDestroyed() && event.sender === ownedWindow.webContents;
    const topLevel = !!frame && frame === event.sender.mainFrame && frame.parent === null && frame.top === frame;
    const actualUrl = frame?.url;
    const trusted = actualUrl === indexUrl && event.sender.getURL() === indexUrl;
    policyChecks.push({ sameOwner, topLevel, trusted });
    return sameOwner && topLevel && trusted;
  },
  request: async input => {
    requests.push(input);
    assert.equal(input.proxy, false);
    if (input.method === 'POST') {
      assert.equal(input.url, 'https://identity.example.invalid/api/auth/login');
      assert.deepEqual(input.data, { ...credentials, source: 'desktop' });
      return { status: 200, data: { uid, token: secret } };
    }
    assert.equal(input.method, 'GET');
    assert.equal(input.url, options.entitlementEndpoint);
    assert.equal(input.headers.Authorization, `Bearer ${secret}`);
    assert.equal(input.headers['X-Lite-Account-Id'], uid);
    return { status: 200, data: { accountId: uid, product: 'lite', status: 'active',
      revision: 'original-main-offline-r1', serverNow: '2026-11-09T05:00:00.000Z',
      expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 10000 } };
  }
};
function scanPrivateFiles(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) scanPrivateFiles(file);
    else if (entry.isFile()) {
      const bytes = fs.readFileSync(file);
      for (const value of [secret, credentials.password]) assert(!bytes.includes(Buffer.from(value)), 'private session persisted: ' + entry.name);
    }
  }
}
(async () => {
  assert.match(process.versions.electron, /^30\./);
  await app.whenReady();
  assert.equal(app.getPath('userData'), process.env.BIODL_LITE_DATA_DIR);
  // Get main's own window, never replace BrowserWindow/createWindow/loadFile.
  // Electron ready continuations can run before main's own ready callback.
  for (let i = 0; i < 200 && !ownedWindow; i++) {
    // Before this script creates any fixture, the only window is main's own.
    ownedWindow = BrowserWindow.getAllWindows()[0];
    if (!ownedWindow) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert(ownedWindow, 'original main window lookup failed: ' + JSON.stringify(BrowserWindow.getAllWindows().map(win => ({ url: win.webContents.getURL(), preferences: win.webContents.getLastWebPreferences() }))));
  await ready(ownedWindow);
  const before = await uiReady(ownedWindow);
  await rejected(ownedWindow, /No handler registered/);
  assert.equal(requests.length, 0);
  console.log('DESKTOP_MAIN_IDENTITY_DEFAULT_UNINSTALLED_FOUR_REJECT_ZERO_REQUEST_OK');
  runtime = main.installLiteIdentityRuntime(options);
  assert.deepEqual(Object.keys(runtime), ['dispose']); assert(Object.isFrozen(runtime));
  assert.equal(requests.length, 0);
  // A second real window uses the SAME original preload and index/renderer.
  // Its trusted URL must not compensate for different webContents ownership.
  console.log('DESKTOP_MAIN_IDENTITY_INTRUDER_CREATE');
  const intruder = new BrowserWindow({ show: true, webPreferences: { preload, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  let loadTimer;
  try { await Promise.race([intruder.loadFile(path.join(root, 'index.html')), new Promise((_, reject) => { loadTimer=setTimeout(()=>reject(Error('intruder load timed out: '+intruder.webContents.getURL())),10000); })]); }
  finally { clearTimeout(loadTimer); }
  console.log('DESKTOP_MAIN_IDENTITY_INTRUDER_LOADED');
  await ready(intruder);
  console.log('DESKTOP_MAIN_IDENTITY_INTRUDER_RENDERER_READY');
  await rejected(intruder, /无权访问该身份会话/);
  assert(policyChecks.slice(-4).every(check => !check.sameOwner && check.topLevel && check.trusted));
  assert.equal(requests.length, 0);
  console.log('DESKTOP_MAIN_IDENTITY_NON_OWNER_ORIGINAL_PRELOAD_DENY_ZERO_REQUEST_OK');
  assert.deepEqual(await evaluate(ownedWindow, 'window.api.liteIdentityState()'), { authenticated: false });
  const login = await evaluate(ownedWindow, `window.api.liteIdentityLogin(${JSON.stringify({ ...credentials, uid: 'forged', token: 'forged', endpoint: 'https://forged.invalid/' })})`);
  assert.deepEqual(login, { authenticated: true, accountId: uid });
  assert.deepEqual(await evaluate(ownedWindow, 'window.api.liteIdentityState()'), login);
  const membership = await evaluate(ownedWindow, 'window.api.liteMembershipStatus()');
  assert.equal(membership.allowed, true); assert.equal(membership.accountId, uid);
  assert.equal((await evaluate(ownedWindow, 'window.api.liteMembershipStatus()')).allowed, true);
  assert.equal(requests.length, 2, 'membership lease must be reused');
  assert(policyChecks.slice(-5).every(check => check.sameOwner && check.topLevel && check.trusted));
  console.log('DESKTOP_MAIN_IDENTITY_ORIGINAL_API_LOGIN_UID_MEMBERSHIP_PRIVATE_TOKEN_OK');
  assert.deepEqual(await evaluate(ownedWindow, 'window.api.liteIdentityLogout()'), { authenticated: false });
  assert.deepEqual(await evaluate(ownedWindow, 'window.api.liteIdentityState()'), { authenticated: false });
  assert.equal((await evaluate(ownedWindow, 'window.api.liteMembershipStatus()')).code, 'LOGIN_REQUIRED');
  assert.equal(requests.length, 2);
  console.log('DESKTOP_MAIN_IDENTITY_LOGOUT_ZERO_EXTRA_REQUEST_OK');
  // Prove actual document URL is checked, not just a hard-coded true owner test.
  await ownedWindow.loadURL(indexUrl + '#not-the-trusted-document');
  await rejected(ownedWindow, /无权访问该身份会话/);
  assert(policyChecks.slice(-4).every(check => check.sameOwner && check.topLevel && !check.trusted));
  assert.equal(requests.length, 2);
  await ownedWindow.loadURL(indexUrl); await ready(ownedWindow);
  console.log('DESKTOP_MAIN_IDENTITY_OWNER_WRONG_ACTUAL_URL_DENIED_OK');
  // Dispose while logged in, so reinstall must clear authority, not inherit it.
  await evaluate(ownedWindow, `window.api.liteIdentityLogin(${JSON.stringify(credentials)})`);
  assert.equal(requests.length, 3);
  const oldRuntime = runtime;
  runtime.dispose(); runtime.dispose();
  await rejected(ownedWindow, /No handler registered/);
  assert.equal(requests.length, 3);
  runtime = main.installLiteIdentityRuntime(options);
  oldRuntime.dispose();
  assert.deepEqual(await evaluate(ownedWindow, 'window.api.liteIdentityState()'), { authenticated: false });
  assert.equal((await evaluate(ownedWindow, 'window.api.liteMembershipStatus()')).code, 'LOGIN_REQUIRED');
  const relogin = await evaluate(ownedWindow, `window.api.liteIdentityLogin(${JSON.stringify(credentials)})`);
  assert.deepEqual(relogin, login);
  assert.equal((await evaluate(ownedWindow, 'window.api.liteMembershipStatus()')).allowed, true);
  assert.equal(requests.length, 5, 'new install must have a new private session');
  runtime.dispose(); runtime = null;
  await rejected(ownedWindow, /No handler registered/);
  console.log('DESKTOP_MAIN_IDENTITY_DISPOSE_REAL_IPC_REJECT_REINSTALL_FRESH_SESSION_OK');
  const settings = await evaluate(ownedWindow, 'window.api.getSettings()');
  assert.equal(Object.hasOwn(settings, 'token'), false);
  const storage = await evaluate(ownedWindow, `({local:{...localStorage},session:{...sessionStorage},cookie:document.cookie})`);
  assert.deepEqual(await session.defaultSession.cookies.get({}), []);
  const databases = await evaluate(ownedWindow, 'indexedDB.databases()');
  assert.deepEqual(databases, [], 'identity must not create renderer databases');
  await session.defaultSession.flushStorageData();
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), initialSettings);
  scanPrivateFiles(dir);
  console.log('DESKTOP_MAIN_IDENTITY_NO_TOKEN_RENDERER_SETTINGS_STORAGE_OK', JSON.stringify({ localKeys: Object.keys(storage.local), sessionKeys: Object.keys(storage.session), indexedDatabases: databases.length }));
  const after = await uiReady(ownedWindow);
  assert.equal(after.version, before.version);
  assert.deepEqual(rendererErrors, [], 'original renderer must remain error-free');
  assert.equal(ipcCalls.some(channel => /consume|billing|recharge|cloud|clash/i.test(channel)), false);
  assert.deepEqual(networkAttempts, [], 'no network attempts (including old consume or external startup calls)');
  console.log('DESKTOP_MAIN_IDENTITY_OK', JSON.stringify({ electron: process.versions.electron,
    originalMainWindow: true, originalIndexPreloadRenderer: true, actualFileUrlOwnerTopFramePolicy: true,
    originalUiReady: true, uiAccountComponent: false, loginAcceptance: 'window.api calls only, not UI login',
    offlineRequests: requests.length, externalAttempts: networkAttempts.length, legacyConsumeCalls: 0, deadlineMs: 60000 }));
})().then(() => finish(0), error => finish(1, error));
