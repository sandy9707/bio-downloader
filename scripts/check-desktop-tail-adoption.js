'use strict';
// Offline host-opt-in adoption acceptance, NOT click-through or public-network authorization.
// Real main/index/preload/renderer, aria2, verifyFile and actual tail coordinator.
// Only the official-reference metadata and its strict resolver's transport URL
// are host fixtures, exactly as in check-main-tail-evidence.js. No worker shim.
// Node + Chromium guards do not audit external aria2 sockets at the OS level.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const electronExecutable = '/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
const dependencyPath = '/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules';
const prefix = 'check-desktop-tail-adoption-';
function cleanIsolation(directory) {
  const actual = fs.realpathSync(directory);
  assert.equal(actual, directory);
  assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
  assert(path.basename(actual).startsWith(prefix + 'profile-'));
  fs.rmSync(actual, { recursive: true, force: false });
  assert.equal(fs.existsSync(actual), false);
}
// Run with Node: the supervising process enforces a wall-clock deadline even if
// Electron's event loop/evaluate is stuck. Only this run's detached group is killed.
if (!process.versions.electron) {
  const { spawn } = require('node:child_process');
  assert.equal(process.cwd(), root, 'Run from the Rebuild worktree');
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  const evidence = fs.mkdtempSync(path.join(temporaryRoot, prefix));
  const isolation = fs.mkdtempSync(path.join(temporaryRoot, prefix + 'profile-'));
  const log = fs.createWriteStream(path.join(evidence, 'run.log'), { flags: 'wx' });
  const env = { ...process.env, NODE_PATH: dependencyPath, BIODL_DESKTOP_TAIL_ADOPTION_EVIDENCE: evidence, BIODL_DESKTOP_TAIL_ADOPTION_ISOLATION: isolation };
  delete env.ELECTRON_RUN_AS_NODE; delete env.BIODL_HEADLESS;
  const child = spawn(electronExecutable, [__filename, '--electron-fixture'], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let timedOut = false, spawnError, output = '';
  const record = text => { output += text; process.stdout.write(text); log.write(text); };
  record('DESKTOP_TAIL_LAUNCH ' + JSON.stringify({ evidence, isolation, executable: electronExecutable, deadlineMs: 60000 }) + '\n');
  child.stdout.on('data', bytes => record(String(bytes)));
  child.stderr.on('data', bytes => record(String(bytes)));
  const killOwnedGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); record('DESKTOP_TAIL_OWNED_GROUP_KILLED ' + child.pid + '\n'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const timer = setTimeout(() => { timedOut = true; record('DESKTOP_TAIL_EXTERNAL_TIMEOUT\n'); killOwnedGroup(); }, 60000);
  child.once('error', error => { spawnError = error; record('DESKTOP_TAIL_SPAWN_ERROR ' + error.stack + '\n'); });
  child.once('close', (code, signal) => {
    clearTimeout(timer);
    let exit = !timedOut && !spawnError && code === 0 && signal === null ? 0 : 1;
    if (/Invalid range header|BIO_GUARD_STOPPED|服务器返回了错误的下载分段|服务器分段长度不一致|服务器提前结束分段响应|源文件 ETag 已变化/i.test(output)) {
      exit = 1; record('DESKTOP_TAIL_SOURCE_PROTOCOL_ERROR\n');
    }
    try { killOwnedGroup(); cleanIsolation(isolation); record('DESKTOP_TAIL_EXACT_PROFILE_CLEANUP_OK ' + isolation + '\n'); }
    catch (error) { exit = 1; record('DESKTOP_TAIL_CLEANUP_FAIL ' + error.stack + '\n'); }
    record('DESKTOP_TAIL_CHILD_EXIT ' + JSON.stringify({ code, signal, timedOut, launcherExit: exit, evidence }) + '\n');
    log.end(() => { process.exitCode = exit; });
  });
} else {
  runElectronFixture();
}
function runElectronFixture() {
  if (process.env.NODE_PATH) require('node:module').Module._initPaths();
  assert(process.argv.includes('--electron-fixture'));
  assert.equal(process.cwd(), root);
  const { app, BrowserWindow, session } = require('electron');
  const http = require('node:http'), crypto = require('node:crypto'), zlib = require('node:zlib');
  const { pathToFileURL } = require('node:url');
  const evidence = fs.realpathSync(process.env.BIODL_DESKTOP_TAIL_ADOPTION_EVIDENCE);
  const isolation = fs.realpathSync(process.env.BIODL_DESKTOP_TAIL_ADOPTION_ISOLATION);
  assert.equal(path.dirname(evidence), fs.realpathSync(os.tmpdir()));
  assert(path.basename(evidence).startsWith(prefix));
  assert.equal(path.dirname(isolation), fs.realpathSync(os.tmpdir()));
  assert(path.basename(isolation).startsWith(prefix + 'profile-'));
  const profile = path.join(isolation, 'profile'); fs.mkdirSync(profile);
  process.env.BIODL_LITE_DATA_DIR = profile;
  const targetDir = path.join(evidence, 'downloads'); fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ theme: 'dark', usageChoice: 'accepted', loggingEnabled: false,
    defaultDir: targetDir, downloadEngines: { http: 'aria2', https: 'aria2' } }));
  const historyFile = path.join(profile, 'transfers.json');
  fs.writeFileSync(historyFile, JSON.stringify({ version: 2, active: [], completed: [], failed: [], extraction: [] }));
  app.setAppPath(root); app.getVersion = () => require(path.join(root, 'package.json')).version;
  app.setPath('userData', profile); app.setPath('sessionData', path.join(isolation, 'session')); app.setPath('logs', path.join(isolation, 'logs'));
  app.commandLine.appendSwitch('disable-background-networking');
  for (const key of Object.keys(process.env)) if (/^(https?|all|ftp|no)_proxy$/i.test(key)) delete process.env[key];
  process.env.NO_PROXY = process.env.no_proxy = '*';
  const payload = zlib.gzipSync(Buffer.from('@r\nACGT\n+\n!!!!\n'.repeat(120)), { level: 0 });
  const short = payload.subarray(0, payload.length - 8);
  const digest = bytes => crypto.createHash('md5').update(bytes).digest('hex');
  const md5 = digest(payload), shortMd5 = digest(short);
  const requests = [], events = [], progress = [], rendererErrors = [], blocked = [], coordinatorPaths = [], resolverCalls = [], hostTasks = [], coordinatorResults = [];
  const slowPayload = Buffer.alloc(256 * 1024, 7), sourceContractRequests = [];
  const indexUrl = pathToFileURL(path.join(root, 'index.html')).href;
  let port, base, ownedWindow, runtime, main, finished = false;
  const server = http.createServer((req, res) => {
    if (!['/original', '/evidence', '/ordinary', '/forbidden', '/slow'].includes(req.url) || !['HEAD', 'GET'].includes(req.method)) { res.writeHead(404); return res.end(); }
    if (req.url === '/forbidden') {
      requests.push({ method: req.method, path: req.url, status: 403 });
      res.writeHead(403, { 'content-length': 0 }); return res.end();
    }
    // Fixture correction 2 (cancellation): exact single-range protocol, completed 0-0 probe,
    // bounded real body held incomplete until the actual client disconnects.
    if (req.url === '/slow') {
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      assert(!req.headers.range || match, 'slow fixture accepts one byte range');
      const start = match ? +match[1] : 0, end = match && match[2] ? +match[2] : slowPayload.length - 1;
      assert(start >= 0 && start <= end && end < slowPayload.length);
      if (req.headers['if-range']) assert.equal(req.headers['if-range'], '"slow-v1"');
      if (req.headers['if-match']) assert.equal(req.headers['if-match'], '"slow-v1"');
      const length = end - start + 1;
      const observed = { method: req.method, path: req.url, range: req.headers.range || null, start, end,
        total: slowPayload.length, status: match ? 206 : 200, bodyBytes: 0, bodyFlushed: false, bodyFinished: false, closed: false };
      const contract = req.headers['x-source-contract'] === 'local-preflight';
      (contract ? sourceContractRequests : requests).push(observed);
      console.log(contract ? 'DESKTOP_TAIL_SOURCE_CONTRACT_REQUEST' : 'DESKTOP_TAIL_SLOW_REQUEST', JSON.stringify(observed));
      res.on('finish', () => { observed.bodyFinished = true; });
      res.on('close', () => { observed.closed = true; });
      res.writeHead(observed.status, { etag: '"slow-v1"', 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream',
        'content-length': length, ...(match ? { 'content-range': `bytes ${start}-${end}/${slowPayload.length}` } : {}) });
      if (req.method === 'HEAD') return res.end();
      const sent = Math.min(16 * 1024, length);
      observed.bodyBytes = sent;
      if (sent === length) return res.end(slowPayload.subarray(start, end + 1));
      res.write(slowPayload.subarray(start, start + sent), () => { observed.bodyFlushed = true; });
      return; // No completion timer: cancellation must occur during transfer.
    }
    const data = req.url === '/original' ? short : payload;
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    assert(!req.headers.range || match);
    const start = match ? +match[1] : 0, end = match && match[2] ? +match[2] : data.length - 1;
    assert(start >= 0 && start <= end && end < data.length);
    if (req.headers['if-match']) assert.equal(req.headers['if-match'], '"tail-v1"');
    const observed = { method: req.method, path: req.url, range: req.headers.range || null, start, end, total: data.length,
      bodyBytes: req.method === 'HEAD' ? 0 : end - start + 1, ifMatch: req.headers['if-match'] || null };
    requests.push(observed); console.log('DESKTOP_TAIL_REQUEST', JSON.stringify(observed));
    res.writeHead(match ? 206 : 200, { etag: '"tail-v1"', 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream',
      'content-length': end - start + 1, ...(match ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) });
    res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
  });
  function block(kind) { blocked.push(kind); throw Error('OFFLINE_NETWORK_BLOCKED:' + kind); }
  function installNetworkGuard() {
    for (const name of ['http', 'https']) {
      const transport = require(name), original = transport.request;
      transport.request = function (...args) {
        const input = args[0]; let options;
        try {
          options = typeof input === 'string' || input instanceof URL ? new URL(input) : { ...(input || {}) };
          if ((typeof input === 'string' || input instanceof URL) && args[1] && typeof args[1] === 'object')
            options = { protocol: options.protocol, hostname: options.hostname, port: options.port, ...args[1] };
        } catch (_) { return block(name + ':invalid'); }
        if (name !== 'http' || (options.protocol && options.protocol !== 'http:') || (options.hostname || options.host) !== '127.0.0.1' ||
          Number(options.port) !== port || options.socketPath) return block(name + ':outside-exact-source');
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
          const options = typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
          if (name !== 'net' || (options.host || options.hostname) !== '127.0.0.1' || Number(options.port) !== port || options.path)
            return block(name + ':outside-exact-source');
          return original.apply(this, args);
        };
      }
    }
  }
  async function evaluate(code) {
    let timer;
    try { return await Promise.race([ownedWindow.webContents.executeJavaScript(code), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('5s renderer evaluate deadline')), 5000);
    })]); } finally { clearTimeout(timer); }
  }
  async function screenshot(filename) {
    if (!ownedWindow || ownedWindow.isDestroyed()) return;
    const image = await ownedWindow.webContents.capturePage();
    fs.writeFileSync(path.join(evidence, filename), image.toPNG());
    console.log('DESKTOP_TAIL_SCREENSHOT', path.join(evidence, filename));
  }
  async function finish(code, error) {
    if (finished) return; finished = true; clearTimeout(deadline);
    if (error) {
      console.error('DESKTOP_TAIL_FAIL', error.stack || String(error));
      fs.writeFileSync(path.join(evidence, 'summary.json'), JSON.stringify({ overallAcceptance: 'FAIL_STOP_NO_PRODUCT_MODIFICATION', error: error.stack || String(error), requests, resolverCalls, hostTasks, deadlineMs: 60000, evaluateDeadlineMs: 5000 }, null, 2));
      // Retain original failure-time disk bytes before exact profile cleanup.
      try {
        if (fs.existsSync(historyFile)) {
          const failureHistory = fs.readFileSync(historyFile);
          fs.writeFileSync(path.join(evidence, 'history-at-failure.json'), failureHistory);
          fs.writeFileSync(path.join(evidence, 'history-before-cleanup.json'), failureHistory);
        }
        if (ownedWindow && !ownedWindow.isDestroyed()) {
          const failureUi = await evaluate(`({completed:completedDownloads,failed:failedDownloads,active:activeDownloads,tab:currentTab,toast:document.getElementById('notificationToast').innerText})`);
          fs.writeFileSync(path.join(evidence, 'ui-at-failure.json'), JSON.stringify(failureUi, null, 2));
          await evaluate(`(async()=>{await Promise.all(document.getAnimations().map(a=>a.finished));await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true;})()`);
        }
        await screenshot('failure.png');
      } catch (captureError) { console.error('DESKTOP_TAIL_FAILURE_CAPTURE_ERROR', captureError.stack); }
    }
    try {
      runtime?.dispose();
      if (ownedWindow && !ownedWindow.isDestroyed()) await evaluate('window.api.cancelDownload()');
      for (const win of BrowserWindow.getAllWindows()) win.destroy();
      server.closeAllConnections(); server.close();
      fs.writeFileSync(path.join(evidence, 'observations.json'), JSON.stringify({ requests, sourceContractRequests, events, progress, rendererErrors, blocked, coordinatorPaths, resolverCalls }, null, 2));
      assert.deepEqual(blocked, [], 'external Node/Chromium attempts');
    } catch (cleanupError) { code = 1; console.error('DESKTOP_TAIL_CHILD_CLEANUP_FAIL', cleanupError.stack); }
    console.log('DESKTOP_TAIL_EXIT', code); app.exit(code);
  }
  // Outer Node watchdog remains authoritative even if this callback cannot run.
  const deadline = setTimeout(() => { void finish(2, Error('57s child deadline exceeded')); }, 57000);
  (async () => {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    port = server.address().port; base = `http://127.0.0.1:${port}`; installNetworkGuard();
    app.on('web-contents-created', (_, contents) => {
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('console-message', (_, level, message) => { if (level >= 3) rendererErrors.push(message); });
      contents.on('render-process-gone', (_, detail) => rendererErrors.push('render-process-gone:' + detail.reason));
      const send = contents.send.bind(contents);
      contents.send = (channel, ...args) => {
        if (channel === 'download-status') events.push(args[0]);
        if (channel === 'download-progress') progress.push(args[0]);
        return send(channel, ...args);
      };
    });
    app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const cancel = /^(https?|wss?|ftp):/i.test(details.url);
      if (cancel) blocked.push('chromium:' + details.url); callback({ cancel });
    }));
    // Host metadata only: real verifyFile must find actual short size vs official.
    const integrity = require('../src/main/download-integrity'), originalResolver = integrity.createEnaResolver;
    integrity.createEnaResolver = () => ({ reference: async () => ({ expectedSize: payload.length, expectedMd5: md5, gzip: true }) });
    try { main = require('../main.js'); } finally { integrity.createEnaResolver = originalResolver; }
    assert.equal(main.isElectron, true);
    const { createFastqTailCoordinator } = require('../src/main/fastq-tail-coordinator');
    const { createEnaRepairReference } = require('../src/main/ena-repair-reference');
    const officialURL = 'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz';
    const strict = createEnaRepairReference({ list: async () => [{ url: officialURL, size: payload.length, md5 }] });
    // Observe the actual main capture; never manufacture or submit a renderer token.
    const desktopHistory = require('../src/main/desktop-tail-history');
    const originalCapture = desktopHistory.captureTask;
    desktopHistory.captureTask = (...args) => {
      const task = originalCapture(...args); hostTasks.push(task); return task;
    };
    runtime = main.installTailEvidenceRuntime({
      allowLoopbackSource: true, // Fixture correction 1: explicit trusted host test URL, never product allowlocalhost.
      config: { adopt: true },
      resolver: { resolve: async (_input, options) => {
        const result = await strict.resolve({ url: officialURL }, options);
        resolverCalls.push({ officialURL, size: result.expectedSize, md5: result.expectedMd5, sourceURL: base + '/evidence' });
        return { ...result, sourceURL: base + '/evidence' };
      } },
      createFastqTailCoordinator: dependencies => {
        const actual = createFastqTailCoordinator(dependencies);
        return { run: async options => { coordinatorPaths.push({ filename: options.filename, candidatePath: options.candidatePath, statePath: options.statePath }); const result = await actual.run(options); coordinatorResults.push(result); return result; } };
      }
    });
    await app.whenReady(); assert.match(process.versions.electron, /^30\./);
    assert.equal(app.getPath('userData'), profile); assert.equal(app.getPath('sessionData'), path.join(isolation, 'session'));
    for (let i = 0; i < 200 && !ownedWindow; i++) {
      ownedWindow = BrowserWindow.getAllWindows()[0]; if (!ownedWindow) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert(ownedWindow, 'original main must create its own window'); ownedWindow.webContents.setBackgroundThrottling(false);
    let ready = false;
    for (let i = 0; i < 160; i++) {
      ready = await evaluate(`document.readyState==='complete' && !!window.__APP_VERSION__ && transfersReady && !!document.getElementById('targetDirInput').value`);
      if (ready) break; await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert(ready); assert.equal(ownedWindow.webContents.getURL(), indexUrl); assert.equal(ownedWindow.isVisible(), true);
    const prefs = ownedWindow.webContents.getLastWebPreferences(); assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false);
    if (prefs.preload !== undefined) assert.equal(prefs.preload, path.join(root, 'preload.js'));
    assert.deepEqual(await evaluate(`({renderer:[...document.scripts].some(s=>s.src.endsWith('/renderer.js')),rawIpc:typeof window.api.invoke,require:typeof require})`),
      { renderer: true, rawIpc: 'undefined', require: 'undefined' });
    const plugin = await evaluate(`window.api.getPluginStatus().then(s=>s.plugins.find(p=>p.id==='aria2'))`);
    assert.equal(plugin.usable, true, JSON.stringify(plugin)); assert.match(plugin.version, /^\d+\.\d+/);
    assert.equal(await evaluate('window.api.getSettings().then(s=>s.downloadEngines.http)'), 'aria2');
    const id = 931000, file = { url: base + '/original', name: 'reads.fastq.gz', size: short.length, originalIndex: id };
    // API submission bypasses only button bookkeeping. Seed original view models,
    // never terminal/verification arrays. Real main events alone drive completion.
    await evaluate(`currentQueue=[${JSON.stringify(file)}];activeDownloads=[{...currentQueue[0],targetDir:${JSON.stringify(targetDir)},status:'waiting',percentage:0}];renderQueue();renderDownloadingList();updateTransferCounts();true`);
    console.log('DESKTOP_TAIL_SUBMISSION window.api.startDownload, not original button');
    const result = await evaluate(`window.api.startDownload(${JSON.stringify([file])},${JSON.stringify(targetDir)},'',1)`);
    assert.equal(result.completed, 1, JSON.stringify(result));
    const terminal = events.filter(event => event.index === id && ['failed', 'completed', 'cancelled'].includes(event.status)).at(-1);
    assert(terminal); assert.equal(terminal.status, 'completed'); assert.equal(terminal.engine, 'aria2');
    assert.equal(terminal.verification.status, 'verified');
    const tail = terminal.verification.tailEvidence;
    assert.equal(tail.status, 'adopted'); assert.equal(tail.published, true);
    assert.match(tail.transactionId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(typeof tail.liveToken, 'string'); assert(tail.liveToken.length > 0);
    // Evidence authorization is not a public/renderer permission grant.
    assert.equal(tail.authorization, false);
    assert.equal(tail.verification.actualSize, payload.length); assert.equal(tail.verification.actualMd5, md5);
    assert.equal(tail.verification.gzip, 'passed'); assert.equal(tail.verification.records, 120);
    assert.equal(tail.budget.fetchedBytes, payload.length, 'full tiny object, not tail-only');
    assert.equal(coordinatorPaths.length, 1); assert.equal(coordinatorResults.length, 1);
    assert.equal(coordinatorResults[0].status, 'candidate-evidence-recorded');
    assert.equal(hostTasks.length, 1); const task = hostTasks[0];
    assert.match(task.liveToken, /^[a-f0-9-]{36}$/); assert.equal(task.originalIndex, id);
    assert.equal(task.url, file.url); assert.equal(task.targetDir, targetDir);
    assert(!Object.hasOwn(file, 'liveToken'), 'no renderer generation fixture');
    const own = coordinatorPaths[0], originalBytes = fs.readFileSync(own.filename);
    assert.equal(path.dirname(path.dirname(own.candidatePath)), fs.realpathSync(targetDir));
    assert.match(path.basename(path.dirname(own.candidatePath)), /^\.biodl-tail-evidence-/);
    assert.equal(fs.statSync(path.dirname(own.candidatePath)).mode & 0o777, 0o700);
    assert.deepEqual(originalBytes, short); assert.equal(digest(originalBytes), shortMd5);
    assert.equal(fs.existsSync(own.filename + '.aria2'), false, 'aria2 naturally removed sidecar');
    assert.equal(fs.existsSync(own.candidatePath), false, 'actual adopter consumed candidate by publication');
    assert(fs.statSync(own.statePath).isFile());
    const receiptPath = path.join(path.dirname(own.candidatePath), 'adoption.json.published');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    assert.equal(receipt.status, 'published-history-pending'); assert.equal(receipt.paths.filename, own.filename);
    assert.equal(receipt.paths.candidatePath, own.candidatePath); assert.equal(receipt.paths.targetPath, terminal.savePath);
    const backupBytes = fs.readFileSync(receipt.paths.backupPath);
    assert.deepEqual(backupBytes, short); assert.equal(digest(backupBytes), shortMd5);
    assert.notEqual(terminal.savePath, own.filename);
    assert.equal(path.dirname(terminal.savePath), fs.realpathSync(targetDir));
    assert.match(path.basename(terminal.savePath), /^repaired-[a-f0-9]{32}\.fastq\.gz$/);
    // Independent whole-disk MD5 + gzip decode + all FASTQ records, not coordinator assertions.
    const publishedBytes = fs.readFileSync(terminal.savePath), decoded = zlib.gunzipSync(publishedBytes);
    assert.equal(publishedBytes.length, 1823); assert.equal(short.length, 1815);
    assert.deepEqual(publishedBytes, payload); assert.equal(digest(publishedBytes), md5);
    assert.deepEqual(decoded, Buffer.from('@r\nACGT\n+\n!!!!\n'.repeat(120)));
    const lines = decoded.toString('utf8').trimEnd().split('\n'); assert.equal(lines.length, 480);
    for (let i = 0; i < lines.length; i += 4) {
      assert.equal(lines[i], '@r'); assert.equal(lines[i+1], 'ACGT'); assert.equal(lines[i+2], '+'); assert.equal(lines[i+3], '!!!!');
      assert.equal(lines[i+1].length, lines[i+3].length);
    }
    const evidenceRequests = requests.filter(request => request.path === '/evidence');
    assert(evidenceRequests.some(request => request.method === 'HEAD'));
    assert(evidenceRequests.some(request => request.method === 'GET' && request.range && request.ifMatch === '"tail-v1"'));
    assert.equal(evidenceRequests.reduce((sum, request) => sum + request.bodyBytes, 0), payload.length);
    assert(evidenceRequests.some(request => request.method === 'GET' && request.start === 0));
    assert(resolverCalls.length >= 3, 'coordinator and adopter freshly resolve strict reference');
    await evaluate(`switchTab('transfers-tab');switchTransferSubTab('completed');window.scrollTo(0,0);true`);
    assert.equal(await evaluate(`currentTab==='transfers-tab' && document.getElementById('transfers-tab').classList.contains('active') && document.getElementById('transferCompletedList').getBoundingClientRect().height>0`), true);
    const ui = await evaluate(`({completed:completedDownloads,failed:failedDownloads.length,active:activeDownloads.length,
      failedCount:document.getElementById('failedCount').innerText,completedCount:document.getElementById('completedCount').innerText,
      cards:[...document.querySelectorAll('#transferCompletedList .transfer-item')].map(e=>({status:e.dataset.status,text:e.innerText})),
      queueStatus:document.getElementById('status-text-0').innerText,queuePercentage:document.getElementById('progress-pct-0').innerText})`);
    assert.equal(ui.completed.length, 1); assert.equal(ui.failed, 0); assert.equal(ui.active, 0);
    assert.equal(ui.completed[0].savePath, terminal.savePath); assert.equal(ui.completed[0].status, 'completed');
    assert.deepEqual(ui.completed[0].verification, terminal.verification);
    assert.equal(ui.failedCount, '0'); assert.equal(ui.completedCount, '1'); assert.equal(ui.queueStatus, '下载完成');
    assert.equal(ui.queuePercentage, '100%'); assert.equal(ui.cards.length, 1); assert.equal(ui.cards[0].status, 'completed');
    assert.match(ui.cards[0].text, /MD5 与参考值一致/); // Original completed card uses verification text, not queue status wording.
    // Host disk writer must already have completed; no history injection or renderer save.
    const diskBytes = fs.readFileSync(historyFile), disk = JSON.parse(diskBytes);
    assert.equal(disk.completed.length, 1); assert.equal(disk.failed.length, 0); assert.equal(disk.active.length, 0);
    const row = disk.completed[0]; assert.equal(row.liveToken, task.liveToken);
    assert.equal(row.savePath, terminal.savePath); assert.equal(row.originalIndex, id);
    assert.deepEqual(row.verification, terminal.verification);
    assert.equal(row.originalFailure.status, 'failed'); assert.equal(row.originalFailure.actualSize, short.length);
    assert.equal(row.originalFailure.expectedSize, payload.length);
    assert.equal(row.originalFailure.sizeDiagnosis.action, 'diagnose-short-file');
    const reopened = require('../src/main/transfers-store').createTransfersStore(historyFile).read();
    assert.deepEqual(reopened.completed[0], row);
    const history = await evaluate('window.api.getTransfersHistory()');
    assert.deepEqual(history.completed[0], row); assert.equal(history.failed.length, 0); assert.equal(history.active.length, 0);
    assert.equal(tail.liveToken, task.liveToken);
    assert.equal(row.verification.tailEvidence.transactionId, tail.transactionId);
    // Independent host reads of the actual original main's private profile ledger.
    // No synthetic checkpoints, receipt-derived ledger, or renderer arbitrary paths.
    const indexDirectory = path.join(profile, 'tail-transaction-index');
    const indexNames = fs.readdirSync(indexDirectory).sort();
    assert.deepEqual(indexNames, ['capture', 'prepared', 'published'].map(stage => `${tail.transactionId}.${stage}.json`).sort());
    assert.equal(fs.statSync(indexDirectory).mode & 0o777, 0o700);
    let previousSha256 = null;
    const indexStages = ['capture', 'prepared', 'published'].map(stage => {
      const filename = path.join(indexDirectory, `${tail.transactionId}.${stage}.json`);
      assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
      const raw = fs.readFileSync(filename), record = JSON.parse(raw);
      assert.equal(record.version, 1); assert.equal(record.checkpoint.stage, stage);
      assert.equal(record.previousSha256, previousSha256);
      previousSha256 = crypto.createHash('sha256').update(raw).digest('hex');
      assert.deepEqual(record.checkpoint.binding, { transactionId: tail.transactionId, liveToken: task.liveToken,
        originalIndex: id, url: file.url, targetDir });
      assert.equal(record.checkpoint.paths.filename, own.filename);
      assert.equal(record.checkpoint.paths.candidatePath, own.candidatePath);
      assert.equal(record.checkpoint.paths.targetPath, terminal.savePath);
      assert.equal(record.checkpoint.reference.expectedSize, payload.length);
      assert.equal(record.checkpoint.reference.expectedMd5, md5);
      return { stage, sha256: previousSha256, binding: record.checkpoint.binding };
    });
    const indexBeforeInspection = indexNames.map(name => fs.readFileSync(path.join(indexDirectory, name)));
    let inspectionResolveCount = 0;
    const inspectionResolver = main.createTailInspectionResolver({ allowLoopbackSource: true,
      list: async () => [{ url: officialURL, size: payload.length, md5 }],
      resolveLoopback: async (input, options) => {
        assert.equal(input.url, file.url); inspectionResolveCount++;
        const fresh = await strict.resolve({ url: officialURL }, options);
        return { ...fresh, sourceURL: base + '/evidence' };
      } });
    const hostInspection = await main.inspectTailTransactions({ resolver: inspectionResolver });
    assert.equal(inspectionResolveCount, 1, 'fresh trusted resolver used by actual disk index inspector');
    assert.deepEqual(hostInspection, { transactions: [{ transactionId: tail.transactionId,
      status: 'transaction-and-history-consistent', history: { status: 'consistent' }, reasons: [], authorization: false, completion: false }],
      reasons: [], truncated: false, authorization: false, completion: false });
    assert.deepEqual(indexNames.map(name => fs.readFileSync(path.join(indexDirectory, name))), indexBeforeInspection);
    assert.deepEqual(fs.readFileSync(historyFile), diskBytes, 'read-only host inspection preserves exact history bytes');
    fs.writeFileSync(path.join(evidence, 'host-index-inspection.json'), JSON.stringify({ indexStages, hostInspection, inspectionResolveCount }, null, 2));
    const publicJSON = JSON.stringify({ history, terminal, ui });
    for (const forbidden of [receipt.paths.backupPath, own.candidatePath, own.statePath, receiptPath,
      path.join(path.dirname(own.candidatePath), 'adoption.json'), base + '/evidence', officialURL,
      'original.backup', 'sourceURL', 'intentPath', 'backupPath\":\"']) {
      assert(!publicJSON.includes(forbidden), 'public data leaked private artifact/source capability: ' + forbidden);
    }
    const protections = [];
    for (const attack of ['unchanged', 'spoof', 'delete']) {
      const rejected = await evaluate(`(async()=>{const snapshot=structuredClone(transferSnapshot());if(${JSON.stringify(attack)}==='spoof'){snapshot.completed[0].verification={status:'verified',tailEvidence:{status:'forged'}};snapshot.completed[0].savePath='/renderer-spoof';}else if(${JSON.stringify(attack)}==='delete'){snapshot.failed=[];snapshot.completed=[];snapshot.active=[];}try{await window.api.saveTransfersHistory(snapshot);return {rejected:false};}catch(e){return {rejected:true,message:e.message};}})()`);
      assert.equal(rejected.rejected, true); assert.match(rejected.message, /主机校验证据/);
      assert.deepEqual(fs.readFileSync(historyFile), diskBytes); protections.push({ attack, ...rejected, diskBytesUnchanged: true });
    }
    await evaluate('syncTransfersToStorage();true');
    await evaluate('clearCompletedDownloads();true');
    const saveUi = await evaluate(`({frozen:transferHistoryConflict,protected:transferEvidenceProtected,errorShown:transferSaveErrorShown,failed:failedDownloads.length,completed:completedDownloads.length,toast:document.getElementById('notificationToast').innerText,toastVisible:getComputedStyle(document.getElementById('notificationToast')).display!=='none'})`);
    assert.equal(saveUi.protected, true); assert.equal(saveUi.frozen, false); assert.equal(saveUi.errorShown, false);
    assert.equal(saveUi.failed, 0); assert.equal(saveUi.completed, 1); assert.equal(saveUi.toastVisible, true);
    assert.match(saveUi.toast, /宿主校验证据.*当前受保护.*证据未删除/); assert(!/权限|剩余空间|重新下载/.test(saveUi.toast));
    await evaluate(`(async()=>{const tab=document.getElementById('transfers-tab');await Promise.all(tab.getAnimations().map(a=>a.finished));const row=document.querySelector('#transferCompletedList .transfer-item');row.scrollIntoView({block:'center'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true;})()`);
    assert.equal(await evaluate(`getComputedStyle(document.getElementById('notificationToast')).display!=='none' && /宿主校验证据.*当前受保护.*证据未删除/.test(document.getElementById('notificationToast').innerText)`), true, 'protection toast remains visible after animation and paint');
    await screenshot('original-completed-list.png');
    assert(rendererErrors.every(message => /保存传输记录失败:/.test(message)), JSON.stringify(rendererErrors));
    assert.deepEqual(blocked, []); assert.deepEqual(fs.readFileSync(historyFile), diskBytes);
    assert.deepEqual(fs.readFileSync(own.filename), originalBytes); assert.deepEqual(fs.readFileSync(receipt.paths.backupPath), backupBytes);
    // Same session/opt-in ownership: ordinary real aria2 results must retire
    // only their own active generation even though evidence freezes client saves.
    const ordinary = [];
    for (const [offset, route, status] of [[1, '/ordinary', 'completed'], [2, '/forbidden', 'failed'], [3, '/slow', 'cancelled']]) {
      const ordinaryId = id + offset;
      const beforeOrdinary = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      const entry = { originalIndex: ordinaryId, url: base + route, name: `ordinary-${offset}.bin`, size: route === '/slow' ? slowPayload.length : payload.length };
      await evaluate(`currentQueue=[${JSON.stringify(entry)}];activeDownloads=[{...currentQueue[0],targetDir:${JSON.stringify(targetDir)},status:'waiting',percentage:0}];renderQueue();renderDownloadingList();updateTransferCounts();true`);
      if (route === '/slow') {
        // Check the fixture's HEAD and range-probe contract independently;
        // real aria2 may start its tiny body with a plain GET (200), not a probe.
        for (const [method, start, end] of [['HEAD', 0, slowPayload.length - 1], ['GET', 0, 0], ['GET', 17, 1040]]) {
          await new Promise((resolve, reject) => {
            const probe = http.request(base + '/slow', { method, headers: { 'X-Source-Contract': 'local-preflight', ...(method === 'GET' ? { Range: `bytes=${start}-${end}` } : {}) } }, response => {
              const chunks = [];
              response.on('data', bytes => chunks.push(bytes)); response.on('error', reject);
              response.on('end', () => {
                try {
                  assert.equal(response.statusCode, method === 'GET' ? 206 : 200);
                  assert.equal(response.headers['content-length'], String(end - start + 1));
                  assert.equal(response.headers.etag, '"slow-v1"'); assert.equal(response.headers['accept-ranges'], 'bytes');
                  if (method === 'GET') assert.equal(response.headers['content-range'], `bytes ${start}-${end}/${slowPayload.length}`);
                  assert.deepEqual(Buffer.concat(chunks), method === 'GET' ? slowPayload.subarray(start, end + 1) : Buffer.alloc(0));
                  resolve();
                } catch (error) { reject(error); }
              });
            });
            probe.on('error', reject); probe.end();
          });
        }
        await evaluate(`window.__ordinaryPending=window.api.startDownload(${JSON.stringify([entry])},${JSON.stringify(targetDir)},'',1);true`);
        let transferProgress;
        for (let i = 0; i < 150; i++) {
          transferProgress = progress.find(p => p.index === ordinaryId && p.receivedBytes > 0 && p.receivedBytes < slowPayload.length);
          if (transferProgress) break;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert(transferProgress, 'cancel only after real main reports nonzero incomplete body progress');
        const bodies = requests.filter(r => r.path === '/slow' && r.method === 'GET' && r.end > r.start);
        assert(bodies.length > 0, 'not merely the 0-0 probe');
        assert(sourceContractRequests.some(r => r.range === 'bytes=0-0' && r.status === 206 && r.bodyBytes === 1 && r.bodyFinished));
        assert(bodies.every(r => r.status === (r.range ? 206 : 200) && r.bodyFlushed && r.bodyBytes > 0 && r.bodyBytes < r.end - r.start + 1 && !r.bodyFinished && !r.closed));
        assert(!events.some(e => e.index === ordinaryId && ['completed', 'failed', 'cancelled'].includes(e.status)), 'no terminal before cancel');
        assert(transferProgress.receivedBytes <= bodies.reduce((sum, r) => sum + r.bodyBytes, 0), 'progress counts actual source body bytes');
        console.log('DESKTOP_TAIL_CANCEL_PROGRESS_BARRIER', JSON.stringify({ transferProgress, bodies }));
        // Disposing the experiment must not revoke registered terminal ownership.
        runtime.dispose();
        await evaluate(`window.api.cancelDownload(${ordinaryId})`);
        await evaluate('window.__ordinaryPending');
        for (let i = 0; i < 100 && bodies.some(r => !r.closed); i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert(bodies.every(r => r.closed && !r.bodyFinished), 'cancel disconnects incomplete source body, never after completion');
      } else {
        // Poll the ordinary terminal without holding a DevTools evaluation;
        // the source request count below proves 403 never enters main retries.
        await evaluate(`window.__ordinaryDone=false;window.__ordinaryError=null;window.__ordinaryPending=window.api.startDownload(${JSON.stringify([entry])},${JSON.stringify(targetDir)},'',1).then(r=>{window.__ordinaryDone=true;return r},e=>{window.__ordinaryDone=true;window.__ordinaryError=e.message;});true`);
        let done = false;
        for (let i = 0; i < 360; i++) {
          done = await evaluate('window.__ordinaryDone');
          if (done) break;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert(done, 'ordinary transfer must finish within 36s, external 60s watchdog remains');
        assert.equal(await evaluate('window.__ordinaryError'), null);
      }
      const last = events.filter(e => e.index === ordinaryId && ['completed', 'failed', 'cancelled'].includes(e.status)).at(-1);
      assert(last); assert.equal(last.status, status); assert.equal(last.historySaveError, undefined);
      const fresh = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      assert.equal(fresh.active.length, 0, 'ordinary terminal must not strand host active');
      assert.equal(fresh.completed.length, offset === 1 ? 2 : 2); assert.equal(fresh.failed.length, offset === 1 ? 0 : 1);
      assert.deepEqual(fresh.completed.find(r => r.liveToken === task.liveToken), row, 'adopted terminal retained');
      const ownTask = hostTasks.find(t => t.originalIndex === ordinaryId); assert(ownTask);
      const saved = [...fresh.completed, ...fresh.failed].find(r => r.liveToken === ownTask.liveToken);
      if (status === 'cancelled') {
        assert.equal(saved, undefined, 'original cancel semantics: no failed card');
        assert.deepEqual(fresh.completed, beforeOrdinary.completed, 'cancel preserves every completed record');
        assert.deepEqual(fresh.failed, beforeOrdinary.failed, 'cancel preserves every failed record without adding a row');
        assert.deepEqual(events.filter(e => e.index === ordinaryId && ['completed', 'failed', 'cancelled'].includes(e.status)).map(e => e.status), ['cancelled']);
      }
      else {
        assert(saved); assert.equal(saved.status, status); assert.equal(saved.savePath, last.savePath);
        assert.deepEqual(saved.verification, last.verification); assert.equal(saved.engine, 'aria2');
      }
      if (status === 'completed') assert.deepEqual(fs.readFileSync(last.savePath), payload);
      // The original product deliberately renders a
      // generic HTTP 4xx message; the server observations prove actual 403.
      if (status === 'failed') {
        assert.match(last.speed, /HTTP 4xx/);
        const denied = requests.filter(r => r.path === '/forbidden');
        assert.equal(denied.length, 1, 'HTTP 403 must not retry'); assert(denied.every(r => r.status === 403));
      }
      await evaluate('syncTransfersToStorage();true');
      assert.deepEqual(JSON.parse(fs.readFileSync(historyFile, 'utf8')), fresh, 'renderer race cannot remove host terminal');
      ordinary.push({ route, status, liveToken: ownTask.liveToken, active: fresh.active.length, completed: fresh.completed.length, failed: fresh.failed.length, disposedBeforeCancel: route === '/slow' });
    }
    assert.deepEqual(blocked, []);
    const finalDiskBytes = fs.readFileSync(historyFile);
    const summary = { ordinary, electron: process.versions.electron, originalMainIndexPreloadRenderer: true, apiSubmissionNotButton: true,
      hostConfig: { adopt: true }, hostGenerationCapturedByMain: task, plugin,
      original: { bytes: short.length, md5: shortMd5, unchanged: true }, backup: { fullOriginalBytes: backupBytes.length, md5: shortMd5, unchanged: true },
      published: { path: terminal.savePath, bytes: publishedBytes.length, md5, independentFullDiskGzipFastq: true, records: 120 },
      candidate: { coordinatorRecorded: true, consumedByAdopter: !fs.existsSync(own.candidatePath), retained: false },
      tailEvidence: tail, indexStages, hostInspection, inspectionResolveCount, ui, saveUi, originalFailure: row.originalFailure,
      historySave: { hostCompletedBeforeRendererSave: true, reopenedExactRow: true, hostTokenMatches: true, protections },
      sourceRequests: requests, sourceContractRequests, ariaRequests: requests.filter(r => r.path === '/slow'),
      cancelProgress: progress.filter(p => p.index === id + 3), resolverCalls, fullSmallObjectFetchedNotTailOnly: true, externalAttempts: blocked.length,
      networkEvidence: 'Node and Chromium guards only; real external aria2 receives exact local original URL with proxy env cleared; NOT OS socket audit',
      overallAcceptance: 'PASS_DESKTOP_HOST_OPT_IN_ADOPTION_COMPLETED_HISTORY_FROZEN',
      limitation: 'Loopback and host URL adapter only, NOT public-network authorization. API submission, not original button. Explicit experimental host opt-in only, not default adoption. Evidence authorization remains false. Host-only/non-atomic/separate locks/unlocked gap; no automatic receipt recovery or desktop cross-restart predecessor proof. All subsequent client history writes remain policy-frozen.',
      deadlineMs: 60000, evaluateDeadlineMs: 5000 };
    fs.writeFileSync(path.join(evidence, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(evidence, 'history-before-cleanup.json'), finalDiskBytes);
    console.log('DESKTOP_TAIL_ADOPTION_PASS_FROZEN_LIMITATIONS', JSON.stringify(summary));
  })().then(() => finish(0), error => finish(1, error));
}
