'use strict';
// Real unchanged product main/index/preload/renderer and native worker. API-only
// acceptance, not button/UI-login acceptance. No production/public networking.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
if (process.env.NODE_PATH) require('node:module').Module._initPaths();
const root = path.resolve(__dirname, '..');
assert.equal(process.cwd(), root);
assert.notEqual(process.env.BIODL_HEADLESS, '1');
const { app, BrowserWindow, ipcMain, session } = require('electron');
assert(app && BrowserWindow && ipcMain, 'Run with Electron, not Node');
const temporaryRoot = fs.realpathSync(os.tmpdir());
const dir = fs.mkdtempSync(path.join(temporaryRoot, 'check-desktop-control-owner-'));
process.env.BIODL_LITE_DATA_DIR = path.join(dir, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(dir, 'network.log');
fs.mkdirSync(process.env.BIODL_LITE_DATA_DIR);
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
fs.writeFileSync(path.join(process.env.BIODL_LITE_DATA_DIR, 'settings.json'), JSON.stringify({ theme: 'dark', usageChoice: 'accepted', loggingEnabled: false, defaultDir: path.join(dir, 'downloads') }));
app.setAppPath(root);
app.getVersion = () => require(path.join(root, 'package.json')).version;
app.setPath('userData', process.env.BIODL_LITE_DATA_DIR);
app.setPath('sessionData', path.join(dir, 'session'));
app.setPath('logs', path.join(dir, 'logs'));
app.commandLine.appendSwitch('disable-background-networking');
for (const key of Object.keys(process.env)) if (/^(https?|all|ftp|no)_proxy$/i.test(key)) delete process.env[key];
process.env.NO_PROXY = process.env.no_proxy = '*';
// Electron ignores the inherited preload for dependency lookup in this worker.
// As in check-desktop-membership-gate, bootstrap the original worker unchanged;
// no task data, events, native state, or worker implementation is simulated.
require('./check-native-app');
const threads = require('node:worker_threads'), OriginalWorker = threads.Worker;
threads.Worker = class OfflineNativeWorker extends OriginalWorker {
  constructor(filename, options) {
    assert.equal(String(filename), path.join(root, 'src/main/native-transfer-worker.js'));
    super(`require('node:module').Module._initPaths();require(${JSON.stringify(path.join(__dirname, 'check-native-app.js'))});require(${JSON.stringify(String(filename))});`, { ...options, eval: true });
  }
};
const externalAttempts = [], rendererErrors = [], checks = [], statuses = [], progress = [], sourceRequests = [];
if (globalThis.fetch) globalThis.fetch = async () => { externalAttempts.push('fetch'); throw Error('OFFLINE_FETCH_BLOCKED'); };
const indexUrl = pathToFileURL(path.join(root, 'index.html')).href;
const preload = path.join(root, 'preload.js');
const size = 256 * 1024;
let owner, stranger, runtime, identityQueries = 0, finished = false, pending = false, id = 930000;
let signalReceived = 0, signalChecked = 0, stateProbes = 0;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
function bounded(promise, label, ms = 5000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label + ' timeout ' + JSON.stringify({ id, signalReceived, signalChecked, stateProbes, statuses: statuses.slice(-5), sourceRequests: sourceRequests.slice(-5) }))), ms); })]).finally(() => clearTimeout(timer));
}
const evaluate = (win, code) => bounded(win.webContents.executeJavaScript(code), 'renderer evaluate');
async function until(check, label) {
  await bounded((async () => { while (!await check()) await new Promise(resolve => setTimeout(resolve, 20)); })(), label);
}
// Transparent diagnostics retain the original real IPC listeners/handlers. The
// state probe is the existing get-history API. Once the actual signal listener
// and host policy have run, a setImmediate drains its rejection/microtask chain
// before the original state handler reads history. No guessed sleep barrier.
const handle = ipcMain.handle.bind(ipcMain), on = ipcMain.on.bind(ipcMain);
ipcMain.handle = (channel, handler) => handle(channel, async (event, ...args) => {
  if (channel === 'get-transfers-history') { await nextTurn(); stateProbes++; }
  return handler(event, ...args);
});
ipcMain.on = (channel, listener) => on(channel, (event, ...args) => {
  if (channel === 'cancel-all-downloads-signal') signalReceived++;
  return listener(event, ...args);
});
app.on('web-contents-created', (_, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('console-message', (_, level, message) => { if (level >= 3) rendererErrors.push(message); });
  contents.on('render-process-gone', (_, details) => rendererErrors.push(details.reason));
  const send = contents.send.bind(contents);
  contents.send = (channel, data, ...args) => {
    if (channel === 'download-status') statuses.push({ ...data });
    if (channel === 'download-progress') progress.push({ ...data });
    return send(channel, data, ...args);
  };
});
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
  const blocked = /^(https?|wss?|ftp):/i.test(details.url);
  if (blocked) externalAttempts.push(details.url);
  callback({ cancel: blocked });
}));
const main = require('../main.js');
assert.equal(main.isElectron, true);
const server = http.createServer((req, res) => {
  assert.match(req.url, /^\/93000[1-3]$/);
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? +range[1] : 0, end = range?.[2] ? Math.min(+range[2], size - 1) : size - 1;
  sourceRequests.push({ method: req.method, url: req.url, range: req.headers.range || null });
  res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1, ETag: '"desktop-owner"', 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  const length = Math.min(4096, end - start + 1);
  res.write(Buffer.alloc(length, 77));
  if (length === end - start + 1) res.end();
  // A valid 1-byte probe completes; the actual small body stays pending until
  // native pause/cancel closes it. Never fake active/status or complete a task.
});
async function ready(win) {
  win.webContents.setBackgroundThrottling(false);
  // Do not subscribe late to did-finish-load (the reference's resolved race).
  await until(() => evaluate(win, "document.readyState==='complete' && !!window.__APP_VERSION__ && !!document.getElementById('targetDirInput').value"), 'original renderer ready');
  assert.equal(win.webContents.getURL(), indexUrl);
  const prefs = win.webContents.getLastWebPreferences();
  if (prefs.preload !== undefined) assert.equal(prefs.preload, preload);
  assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false);
  assert.deepEqual(await evaluate(win, `({renderer:[...document.scripts].some(s=>s.src.endsWith('/renderer.js')),queue:!!document.getElementById('queueList'),raw:typeof window.api.invoke,node:typeof require})`), { renderer: true, queue: true, raw: 'undefined', node: 'undefined' });
  await evaluate(win, `window.__ownerCheckEvents=[];window.api.onDownloadStatus(e=>window.__ownerCheckEvents.push(e));true`);
}
const options = {
  identityBaseUrl: 'https://identity.example.invalid/',
  entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender(event) {
    const frame = event.senderFrame;
    const sameOwner = !!owner && !owner.isDestroyed() && event.sender === owner.webContents;
    const topFrame = !!frame && frame === event.sender.mainFrame && frame.parent === null && frame.top === frame;
    const fileUrl = frame?.url === indexUrl && event.sender.getURL() === indexUrl;
    checks.push({ sameOwner, topFrame, fileUrl, sender: event.sender.id });
    if (signalReceived > signalChecked) signalChecked = signalReceived;
    return sameOwner && topFrame && fileUrl;
  },
  request: async input => {
    identityQueries++;
    assert.equal(input.proxy, false);
    if (input.method === 'POST') {
      assert.equal(input.url, 'https://identity.example.invalid/api/auth/login');
      assert.deepEqual(input.data, { username: 'offline-owner', password: 'offline-fixture-password', source: 'desktop' });
      return { status: 200, data: { uid: 'desktop-owner-fixture', token: 'offline-owner-token' } };
    }
    assert.equal(input.method, 'GET'); assert.equal(input.url, options.entitlementEndpoint);
    assert.equal(input.headers.Authorization, 'Bearer offline-owner-token');
    assert.equal(input.headers['X-Lite-Account-Id'], 'desktop-owner-fixture');
    return { status: 200, data: { accountId: 'desktop-owner-fixture', product: 'lite', status: 'active', revision: 'r1', serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 10000 } };
  }
};
const history = () => evaluate(owner, 'window.api.getTransfersHistory()');
async function snapshot() {
  return { history: await history(), statuses: JSON.parse(JSON.stringify(statuses)), requests: JSON.parse(JSON.stringify(sourceRequests)), part: fs.readFileSync(path.join(dir, String(id), `${id}.bin.biodl-part`)).toString('hex'), renderer: await evaluate(owner, 'window.__ownerCheckEvents') };
}
async function denied(method, input = String(id)) {
  const before = await snapshot(), checkCount = checks.length;
  const result = await evaluate(stranger, `(async()=>{try{await window.api.${method}(${input});return {rejected:false};}catch(e){return {rejected:true,message:e.message};}})()`);
  assert.equal(result.rejected, true); assert.match(result.message, /无权访问该身份会话/);
  assert.deepEqual(checks.slice(checkCount).map(({ sameOwner, topFrame, fileUrl }) => ({ sameOwner, topFrame, fileUrl })), [{ sameOwner: false, topFrame: true, fileUrl: true }]);
  assert.deepEqual(await snapshot(), before, 'stranger changed real task/source/history: ' + method);
}
async function signal(win) {
  const expected = signalReceived + 1, probe = stateProbes;
  await evaluate(win, 'window.api.cancelAllDownloadsSignal();true');
  await until(async () => { await evaluate(win, 'window.api.getTransfersHistory()'); return signalReceived === expected && signalChecked === expected && stateProbes > probe; }, 'signal actual delivery and state-probe barrier');
  await nextTurn();
}
async function start() {
  id++;
  const files = [{ url: `http://127.0.0.1:${server.address().port}/${id}`, name: `${id}.bin`, size, originalIndex: id, engine: 'native' }];
  pending = true;
  await evaluate(owner, `window.__ownerCheckDone=false;window.__ownerCheckResult=null;window.__ownerCheckError=null;window.api.startDownload(${JSON.stringify(files)},${JSON.stringify(path.join(dir, String(id)))},undefined,1).then(r=>{window.__ownerCheckResult=r;window.__ownerCheckDone=true},e=>{window.__ownerCheckError=e.message;window.__ownerCheckDone=true});true`);
  await until(() => progress.some(e => e.index === id && e.engine === 'native' && e.receivedBytes > 0) && fs.existsSync(path.join(dir, String(id), `${id}.bin.biodl-part`)), 'actual native body in flight');
  assert(statuses.some(e => e.index === id && e.status === 'downloading'));
  assert.equal(await evaluate(owner, 'window.__ownerCheckDone'), false);
  assert(sourceRequests.some(r => r.url === '/' + id && r.method === 'GET' && r.range !== 'bytes=0-0'));
}
async function finishedTask() {
  await until(() => evaluate(owner, 'window.__ownerCheckDone'), 'native task cancellation completion');
  assert.equal(await evaluate(owner, 'window.__ownerCheckError'), null);
  assert(statuses.some(e => e.index === id && e.status === 'cancelled'));
  assert(!statuses.some(e => e.index === id && ['completed', 'failed'].includes(e.status)));
  assert((await evaluate(owner, 'window.__ownerCheckEvents')).some(e => e.index === id && e.status === 'cancelled'));
  pending = false;
}
async function finish(code, error) {
  if (finished) return; finished = true; clearTimeout(deadline);
  if (error) console.error('DESKTOP_CONTROL_OWNER_FAIL', error.stack || String(error));
  try {
    if (pending && owner && !owner.isDestroyed()) { await evaluate(owner, 'window.api.cancelDownload(undefined)'); await finishedTask(); }
    runtime?.dispose();
    server.closeAllConnections(); await bounded(new Promise(resolve => server.close(resolve)), 'server close');
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
    assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
    const actual = fs.realpathSync(dir);
    assert.equal(path.dirname(actual), temporaryRoot); assert(path.basename(actual).startsWith('check-desktop-control-owner-'));
    fs.rmSync(actual, { recursive: true, force: false });
    assert.equal(fs.existsSync(actual), false);
    console.log('DESKTOP_CONTROL_OWNER_TEMP_CLEANUP_OK');
  } catch (cleanupError) { code = 1; console.error('DESKTOP_CONTROL_OWNER_CLEANUP_FAIL', cleanupError.stack); }
  console.log('DESKTOP_CONTROL_OWNER_EXIT', code); app.exit(code);
}
const deadline = setTimeout(() => finish(2, Error('60s total deadline exceeded')), 60000);
(async () => {
  assert.match(process.versions.electron, /^30\./);
  await bounded(new Promise(resolve => server.listen(0, '127.0.0.1', resolve)), 'loopback listen barrier');
  await app.whenReady();
  await until(() => { owner = BrowserWindow.getAllWindows()[0]; return !!owner; }, 'original main window');
  assert.equal(app.getPath('userData'), process.env.BIODL_LITE_DATA_DIR);
  await ready(owner); assert.equal(owner.isVisible(), true);
  runtime = main.installLiteIdentityRuntime(options);
  assert.deepEqual(Object.keys(runtime), ['dispose']);
  stranger = new BrowserWindow({ show: true, webPreferences: { preload, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  await bounded(stranger.loadFile(path.join(root, 'index.html')), 'second original index load');
  await ready(stranger);
  for (const mode of ['single', 'all-invoke', 'all-signal']) {
    assert.deepEqual(await evaluate(owner, `window.api.liteIdentityLogin({username:'offline-owner',password:'offline-fixture-password'})`), { authenticated: true, accountId: 'desktop-owner-fixture' });
    await start();
    assert.deepEqual(await evaluate(owner, 'window.api.liteIdentityLogout()'), { authenticated: false });
    const beforeQueries = identityQueries;
    if (mode === 'single') {
      for (const method of ['pauseDownload', 'resumeDownload', 'cancelDownload']) await denied(method);
      await denied('cancelDownload', 'undefined');
      const before = await snapshot(); await signal(stranger);
      assert.deepEqual(await snapshot(), before, 'stranger send changed actual task/source/history');
      assert.equal(checks.at(-1).sameOwner, false);
      assert.equal((await evaluate(owner, `window.api.pauseDownload(${id})`)).suspended, true);
      assert.equal(statuses.at(-1).status, 'paused');
      await denied('resumeDownload');
      assert.equal((await evaluate(owner, `window.api.resumeDownload(${id})`)).resumed, true);
      assert.equal(statuses.at(-1).status, 'downloading');
      await evaluate(owner, `window.api.cancelDownload(${id})`);
    } else if (mode === 'all-invoke') await evaluate(owner, 'window.api.cancelDownload(undefined)');
    else await signal(owner);
    await finishedTask();
    assert.equal(identityQueries, beforeQueries, 'accepted controls after logout must not query identity/membership');
    console.log('DESKTOP_CONTROL_OWNER_LOGOUT_' + mode.toUpperCase().replace('-', '_') + '_OK');
  }
  assert(checks.some(c => c.sameOwner && c.topFrame && c.fileUrl));
  assert(checks.some(c => !c.sameOwner && c.topFrame && c.fileUrl));
  assert.deepEqual(rendererErrors, []); assert.deepEqual(externalAttempts, []);
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
  console.log('DESKTOP_CONTROL_OWNER_OK', JSON.stringify({ electron: process.versions.electron, originalMainIndexPreloadRenderer: true, secondOriginalWindow: true, actualWebContentsTopFrameFileURL: true, nativeActiveTasks: 3, bytesPerSource: size, strangerInvokeDenied: 5, actualSignals: signalReceived, signalStateProbeBarrier: true, logoutControlsZeroIdentityQueries: true, identityQueries, externalAttempts: 0, apiOnlyNotButtons: true, deadlineMs: 60000 }));
})().then(() => finish(0), error => finish(1, error));
