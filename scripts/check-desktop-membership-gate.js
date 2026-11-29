'use strict';
// API-level acceptance, not account UI acceptance. Real main/index/preload/renderer
// and original native engine (default) or real aria2 (--aria2); only identity
// responses and the HTTP source are fixtures. No child-process/probe interception:
// main's existing binary resolution and dynamic --version checks remain real.
// Node/worker guards do NOT constrain external aria2 sockets. This harness only
// supplies this run's exact loopback URL and clears proxy environment variables;
// it provides neither an OS firewall nor evidence of no external aria2 sockets.
const engine = process.argv.includes('--aria2') ? 'aria2' : 'native';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
if (process.env.NODE_PATH) require('node:module').Module._initPaths();
const root = path.resolve(__dirname, '..');
assert.equal(process.cwd(), root, 'Run from the Rebuild worktree');
assert.notEqual(process.env.BIODL_HEADLESS, '1');
const { app, BrowserWindow, session } = require('electron');
assert(app && BrowserWindow, 'Run with real Electron');
const tempParent = fs.realpathSync(os.tmpdir());
const temp = fs.mkdtempSync(path.join(tempParent, 'check-desktop-membership-gate-'));
const profile = path.join(temp, 'profile');
process.env.BIODL_LITE_DATA_DIR = profile;
fs.mkdirSync(profile);
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ usageChoice: 'accepted', loggingEnabled: false,
  defaultDir: path.join(temp, 'default-downloads'), downloadEngines: { http: engine, https: engine } }));
const historyFile = path.join(profile, 'transfers.json');
fs.writeFileSync(historyFile, JSON.stringify({ version: 2, completed: [], failed: [], active: [], extraction: [] }, null, 2));
const auditFile = path.join(temp, 'blocked-network.jsonl');
fs.writeFileSync(auditFile, '');
app.setAppPath(root);
app.getVersion = () => require(path.join(root, 'package.json')).version;
app.setPath('userData', profile);
app.setPath('sessionData', path.join(temp, 'session'));
app.setPath('logs', path.join(temp, 'logs'));
app.commandLine.appendSwitch('disable-background-networking');
for (const key of Object.keys(process.env)) if (/^(https?|all|ftp|no)_proxy$/i.test(key)) delete process.env[key];
process.env.NO_PROXY = process.env.no_proxy = '*';
const indexUrl = pathToFileURL(path.join(root, 'index.html')).href;
const payload = Buffer.from(Array.from({ length: 65539 }, (_, i) => (i * 37 + 19) % 256));
assert(payload.length <= 256 * 1024);
const sourceRequests = [], identityRequests = [], policyChecks = [], statusEvents = [], rendererErrors = [];
let port, ownedWindow, runtime, aria2Plugin, finished = false, responseMode = 'active', nextId = 920000;
const uid = 'offline-desktop-membership-uid';
const privateToken = 'offline-host-only-membership-secret';
const credentials = { username: 'offline-membership-user', password: 'offline-fixture-password' };
// Serialized unchanged into native worker bootstrap: allow ONLY HTTP on the
// fixture's exact numeric IPv4 address AND port, not arbitrary localhost services.
function installNetworkGuard(allowedPort, audit) {
  const fs = require('node:fs');
  const block = kind => { fs.appendFileSync(audit, JSON.stringify({ kind }) + '\n'); throw Error('OFFLINE_NETWORK_BLOCKED'); };
  for (const name of ['http', 'https']) {
    const transport = require(name), original = transport.request;
    transport.request = function (...args) {
      let options;
      try {
        const input = args[0];
        options = typeof input === 'string' || input instanceof URL ? new URL(input) : { ...(input || {}) };
        if (typeof input === 'string' || input instanceof URL) {
          if (args[1] && typeof args[1] === 'object') options = { protocol: options.protocol, hostname: options.hostname, port: options.port, ...args[1] };
        }
      } catch (_) { return block(name + ':invalid'); }
      const host = options.hostname || options.host;
      if (name !== 'http' || (options.protocol && options.protocol !== 'http:') || host !== '127.0.0.1' ||
          Number(options.port) !== allowedPort || options.socketPath) return block(name + ':outside-exact-source');
      return original.apply(this, args);
    };
    transport.get = function (...args) { const request = transport.request(...args); request.end(); return request; };
  }
  if (globalThis.fetch) globalThis.fetch = async () => block('fetch');
  for (const name of ['net', 'tls']) {
    const transport = require(name);
    for (const method of name === 'net' ? ['connect', 'createConnection'] : ['connect']) {
      const original = transport[method];
      transport[method] = function (...args) {
        const o = typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
        if (name !== 'net' || (o.host || o.hostname) !== '127.0.0.1' || Number(o.port) !== allowedPort || o.path)
          return block(name + ':outside-exact-source');
        return original.apply(this, args);
      };
    }
  }
}
let requestPhase = 'startup';
const sourceStarted = performance.now();
const server = http.createServer((req, res) => {
  const observed = { method: req.method, path: req.url, range: req.headers.range || null, phase: requestPhase,
    elapsedMs: Math.round(performance.now()-sourceStarted), peer: req.socket.remoteAddress, peerPort: req.socket.remotePort };
  sourceRequests.push(observed);
  console.log('DESKTOP_MEMBERSHIP_SOURCE_REQUEST', JSON.stringify(observed));
  if (!['GET', 'HEAD'].includes(req.method) || !/^\/fixture-\d+$/.test(req.url)) { res.writeHead(404); return res.end(); }
  let start = 0, end = payload.length - 1;
  if (req.headers.range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
    if (!match || +match[1] >= payload.length || (match[2] && +match[2] < +match[1])) {
      res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` }); return res.end();
    }
    start = +match[1]; if (match[2]) end = Math.min(+match[2], end);
    res.statusCode = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${payload.length}`);
  }
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('ETag', '"offline-membership-fixture-v1"');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', end - start + 1);
  res.end(req.method === 'HEAD' ? undefined : payload.subarray(start, end + 1));
});
function finish(code, error) {
  if (finished) return;
  finished = true; clearTimeout(deadline);
  if (error) console.error('DESKTOP_MEMBERSHIP_GATE_FAIL', error.stack || String(error));
  try {
    runtime?.dispose();
    // BrowserWindow enumeration is process-local; never inspect/close other apps.
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
    server.closeAllConnections(); server.close();
    assert.equal(fs.readFileSync(auditFile, 'utf8'), '', 'network guard recorded blocked attempts');
    const actual = fs.realpathSync(temp);
    assert.equal(actual, temp); assert.equal(path.dirname(actual), tempParent);
    assert(path.basename(actual).startsWith('check-desktop-membership-gate-'));
    fs.rmSync(actual, { recursive: true, force: false });
    assert.equal(fs.existsSync(actual), false);
    console.log('DESKTOP_MEMBERSHIP_GATE_TEMP_CLEANUP_OK', actual);
  } catch (cleanupError) { code = 1; console.error('DESKTOP_MEMBERSHIP_GATE_CLEANUP_FAIL', cleanupError.stack); }
  console.log('DESKTOP_MEMBERSHIP_GATE_EXIT', code); app.exit(code);
}
const deadline = setTimeout(() => finish(2, Error('60s total deadline exceeded')), 60000);
function publicOnly(value) {
  const text = JSON.stringify(value);
  for (const secret of [privateToken, credentials.password, 'Bearer ', 'identity.example.invalid', 'entitlement.example.invalid'])
    assert(!text.includes(secret), 'private identity transport crossed renderer bridge');
  return value;
}
async function evaluate(code, win = ownedWindow) {
  let timer;
  try {
    return publicOnly(await Promise.race([win.webContents.executeJavaScript(code), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('5s evaluate deadline: ' + win.webContents.getURL())), 5000);
    })]));
  } finally { clearTimeout(timer); }
}
async function ready(win) {
  win.webContents.setBackgroundThrottling(false);
  // Never late-subscribe did-finish-load based on isLoading (known Electron race).
  for (let i = 0; i < 160; i++) {
    if (await evaluate(`document.readyState==='complete' && !!window.__APP_VERSION__ && transfersReady && !!document.getElementById('targetDirInput').value`, win)) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error('original renderer initialization incomplete');
}
const options = {
  identityBaseUrl: 'https://identity.example.invalid/',
  entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender(event) {
    const frame = event.senderFrame;
    const check = { owner: !!ownedWindow && !ownedWindow.isDestroyed() && event.sender === ownedWindow.webContents,
      topFrame: !!frame && frame === event.sender.mainFrame && frame.parent === null && frame.top === frame,
      fileUrl: frame?.url === indexUrl && event.sender.getURL() === indexUrl };
    policyChecks.push(check); return check.owner && check.topFrame && check.fileUrl;
  },
  request: async input => {
    identityRequests.push({ method: input.method, mode: responseMode }); assert.equal(input.proxy, false);
    if (input.method === 'POST') {
      assert.equal(input.url, 'https://identity.example.invalid/api/auth/login');
      assert.deepEqual(input.data, { ...credentials, source: 'desktop' });
      return { status: 200, data: { uid, token: privateToken } };
    }
    assert.equal(input.method, 'GET'); assert.equal(input.url, options.entitlementEndpoint);
    assert.equal(input.headers.Authorization, 'Bearer ' + privateToken);
    assert.equal(input.headers['X-Lite-Account-Id'], uid);
    return { status: 200, data: { accountId: uid, product: responseMode === 'pro' ? 'pro' : 'lite',
      status: responseMode === 'expired' ? 'expired' : 'active', revision: 'offline-membership-r1',
      serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 30000 } };
  }
};
const login = () => evaluate(`window.api.liteIdentityLogin(${JSON.stringify({ ...credentials, token: 'renderer-forged-token', uid: 'forged-uid' })})`);
function batch() {
  const id = nextId++;
  return { files: [{ name: `file-${id}.bin`, url: `http://127.0.0.1:${port}/fixture-${id}`, size: payload.length,
    // aria2 must be selected by actual profile configuration, not a task override.
    originalIndex: id, ...(engine === 'native' ? { engine: 'native' } : {}),
    md5: crypto.createHash('md5').update(payload).digest('hex') }], targetDir: path.join(temp, 'destination-' + id) };
}
function startCode(input, token = '') {
  return `window.api.startDownload(${JSON.stringify(input.files)},${JSON.stringify(input.targetDir)},${JSON.stringify(token)},1)`;
}
async function settleHistory() {
  await evaluate(`(async()=>{syncTransfersToStorage();await window.api.saveTransfersHistory(transferSnapshot());return true;})()`);
}
async function denied(label, token = '', win = ownedWindow, messagePattern = /当前身份或 Lite 会员不可受理新下载/) {
  requestPhase = 'denied:'+label;
  const input = batch();
  await settleHistory();
  const before = { hits: sourceRequests.length, events: statusEvents.length, history: fs.readFileSync(historyFile),
    backup: fs.existsSync(historyFile + '.bak') ? fs.readFileSync(historyFile + '.bak') : null };
  const result = await evaluate(`(async()=>{try{await ${startCode(input, token)};return {rejected:false};}catch(error){return {rejected:true,message:error.message};}})()`, win);
  assert.equal(result.rejected, true, label); assert.match(result.message, messagePattern);
  assert.equal(sourceRequests.length, before.hits, label + ': zero source requests '+JSON.stringify({before:before.hits,after:sourceRequests.length,requests:sourceRequests.slice(before.hits)}));
  assert.equal(statusEvents.length, before.events, label + ': zero status events');
  assert.deepEqual(fs.readFileSync(historyFile), before.history, label + ': original history bytes unchanged');
  assert.deepEqual(fs.existsSync(historyFile + '.bak') ? fs.readFileSync(historyFile + '.bak') : null, before.backup);
  assert.equal(fs.existsSync(input.targetDir), false, label + ': no target directory/file');
  console.log('DESKTOP_MEMBERSHIP_GATE_DENIED_OK', label);
}
(async () => {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  port = server.address().port;
  installNetworkGuard(port, auditFile);
  const threads = require('node:worker_threads'), OriginalWorker = threads.Worker;
  threads.Worker = class OfflineNativeWorker extends OriginalWorker {
    constructor(filename, workerOptions = {}) {
      assert(!workerOptions.eval, 'expected original native file worker');
      super(`require('node:module').Module._initPaths();(${installNetworkGuard.toString()})(${port},${JSON.stringify(auditFile)});require(${JSON.stringify(String(filename))});`, { ...workerOptions, eval: true });
    }
  };
  app.on('web-contents-created', (_, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('console-message', (_, level, message) => { if (level >= 3) rendererErrors.push(message); });
    contents.on('render-process-gone', (_, details) => rendererErrors.push(details.reason));
    const send = contents.send.bind(contents);
    contents.send = (channel, ...args) => { if (channel === 'download-status') statusEvents.push(args[0]); return send(channel, ...args); };
  });
  // Installed before main's ready continuation creates the original window.
  app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const blocked = /^(https?|wss?|ftp):/i.test(details.url);
    if (blocked) fs.appendFileSync(auditFile, JSON.stringify({ kind: 'electron-network' }) + '\n');
    callback({ cancel: blocked });
  }));
  const main = require('../main.js'); assert.equal(main.isElectron, true);
  await app.whenReady();
  assert.match(process.versions.electron, /^30\./);
  assert.equal(app.getPath('userData'), profile); assert.equal(app.getPath('sessionData'), path.join(temp, 'session'));
  for (let i = 0; i < 200 && !ownedWindow; i++) {
    ownedWindow = BrowserWindow.getAllWindows()[0];
    if (!ownedWindow) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert(ownedWindow, 'main must create its own window'); await ready(ownedWindow);
  assert.equal(ownedWindow.webContents.getURL(), indexUrl);
  const prefs = ownedWindow.webContents.getLastWebPreferences();
  assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false);
  if (prefs.preload !== undefined) assert.equal(prefs.preload, path.join(root, 'preload.js'));
  assert.equal(ownedWindow.isVisible(), true);
  assert.deepEqual(await evaluate(`({originalRenderer:[...document.scripts].some(s=>s.src.endsWith('/renderer.js')),queue:!!document.getElementById('queueList'),loginUi:!!document.querySelector('#loginModal,#loginForm,#loginBtn'),rawIpc:typeof window.api.invoke,nodeRequire:typeof require})`),
    { originalRenderer: true, queue: true, loginUi: false, rawIpc: 'undefined', nodeRequire: 'undefined' });
  runtime = main.installLiteIdentityRuntime(options);
  assert.deepEqual(Object.keys(runtime), ['dispose']); assert(Object.isFrozen(runtime));
  await denied('not-logged-in');
  await denied('not-logged-in-renderer-token-cannot-bypass', 'renderer-forged-token');
  assert.equal(identityRequests.length, 0);
  for (const mode of ['pro', 'expired']) {
    responseMode = mode; assert.deepEqual(await login(), { authenticated: true, accountId: uid });
    await denied(mode + '-membership');
    await denied(mode + '-renderer-token-cannot-bypass', 'renderer-forged-token');
  }
  requestPhase = 'authorized-active';
  responseMode = 'active'; assert.deepEqual(await login(), { authenticated: true, accountId: uid });
  // A different actual file URL on the same owner must still fail closed.
  await ownedWindow.webContents.executeJavaScript(`history.replaceState(null,'',${JSON.stringify(indexUrl + '#untrusted')})`);
  await denied('owner-wrong-actual-file-url', '', ownedWindow, /无权访问该身份会话/);
  assert.equal(policyChecks.at(-1).fileUrl, false);
  await ownedWindow.webContents.executeJavaScript(`history.replaceState(null,'',${JSON.stringify(indexUrl)})`);
  assert.equal(await evaluate('window.api.getSettings().then(s=>s.downloadEngines.http)'), engine);
  if (engine === 'aria2') {
    aria2Plugin = await evaluate(`window.api.getPluginStatus().then(s=>s.plugins.find(p=>p.id==='aria2'))`);
    assert.equal(aria2Plugin.installed, true, JSON.stringify(aria2Plugin));
    assert.equal(aria2Plugin.usable, true, JSON.stringify(aria2Plugin));
    assert.match(aria2Plugin.version, /^\d+\.\d+/);
    assert(path.isAbsolute(aria2Plugin.path));
    assert(fs.statSync(aria2Plugin.path).isFile());
    console.log('DESKTOP_MEMBERSHIP_GATE_REAL_ARIA2_PLUGIN_OK', JSON.stringify(aria2Plugin));
  }
  requestPhase = 'authorized-active-transfer';
  const input = batch(), hitsBefore = sourceRequests.length;
  // API submission has no renderer startDownload() bookkeeping. Seed only the
  // queue view (not status/active/completed); real main events must drive its DOM.
  await evaluate(`currentQueue=${JSON.stringify(input.files)};renderQueue();true`);
  const result = await evaluate(startCode(input, 'renderer-forged-token'));
  assert.equal(result.completed, 1, JSON.stringify(result));
  assert.deepEqual(fs.readFileSync(path.join(input.targetDir, input.files[0].name)), payload);
  assert(sourceRequests.length > hitsBefore, 'original engine must contact actual loopback source');
  assert(statusEvents.some(item => item.index === input.files[0].originalIndex && item.status === 'completed' && item.engine === engine), 'real completed event must name selected engine');
  assert(sourceRequests.slice(hitsBefore).every(item => item.path === new URL(input.files[0].url).pathname), 'only this batch fixture path requested');
  assert.deepEqual(await evaluate(`({text:document.getElementById('status-text-0').innerText,percentage:document.getElementById('progress-pct-0').innerText})`), { text: '下载完成', percentage: '100%' });
  assert(policyChecks.at(-1).owner && policyChecks.at(-1).topFrame && policyChecks.at(-1).fileUrl);
  console.log(`DESKTOP_MEMBERSHIP_GATE_ACTIVE_${engine.toUpperCase()}_FULL_BYTES_OK`, payload.length);
  assert.deepEqual(await evaluate('window.api.liteIdentityLogout()'), { authenticated: false });
  const identityBefore = identityRequests.length;
  await denied('logout-new-batch');
  await denied('logout-renderer-token-cannot-bypass', 'renderer-forged-token');
  assert.equal(identityRequests.length, identityBefore);
  assert.deepEqual(await evaluate('window.api.liteIdentityState()'), { authenticated: false });
  assert.deepEqual(rendererErrors, []);
  assert.equal(fs.readFileSync(auditFile, 'utf8'), '');
  assert(!JSON.stringify(statusEvents).includes(privateToken));
  console.log('DESKTOP_MEMBERSHIP_GATE_OK', JSON.stringify({ electron: process.versions.electron,
    originalMainIndexPreloadRenderer: true, actualOwnerTopFrameFileUrl: true, engine, bytes: payload.length,
    aria2Plugin, sourceRequests, offlineIdentityRequests: identityRequests.length, blockedNetworkAttempts: 0,
    networkEvidence: 'Node/worker and Electron guards only; aria2 receives exact loopback URL with proxy environment cleared; no OS firewall or external socket audit',
    deadlineMs: 60000, evaluateDeadlineMs: 5000, scope: 'window.api calls, opt-in new-batch admission only; no account UI or production identity' }));
})().then(() => finish(0), error => finish(1, error));
