'use strict';
// Offline API-level acceptance, NOT a click-through download/repair acceptance.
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
const prefix = 'check-desktop-tail-evidence-';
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
  const env = { ...process.env, NODE_PATH: dependencyPath, BIODL_DESKTOP_TAIL_EVIDENCE: evidence, BIODL_DESKTOP_TAIL_ISOLATION: isolation };
  delete env.ELECTRON_RUN_AS_NODE; delete env.BIODL_HEADLESS;
  const child = spawn(electronExecutable, [__filename, '--electron-fixture'], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let timedOut = false, spawnError;
  const record = text => { process.stdout.write(text); log.write(text); };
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
  const evidence = fs.realpathSync(process.env.BIODL_DESKTOP_TAIL_EVIDENCE);
  const isolation = fs.realpathSync(process.env.BIODL_DESKTOP_TAIL_ISOLATION);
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
  const requests = [], events = [], rendererErrors = [], blocked = [], coordinatorPaths = [], resolverCalls = [];
  const indexUrl = pathToFileURL(path.join(root, 'index.html')).href;
  let port, base, ownedWindow, runtime, main, finished = false;
  const server = http.createServer((req, res) => {
    if (!['/original', '/evidence'].includes(req.url) || !['HEAD', 'GET'].includes(req.method)) { res.writeHead(404); return res.end(); }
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
    if (error) { console.error('DESKTOP_TAIL_FAIL', error.stack || String(error)); try { await screenshot('failure.png'); } catch (_) {} }
    try {
      runtime?.dispose();
      if (ownedWindow && !ownedWindow.isDestroyed()) await evaluate('window.api.cancelDownload()');
      for (const win of BrowserWindow.getAllWindows()) win.destroy();
      server.closeAllConnections(); server.close();
      fs.writeFileSync(path.join(evidence, 'observations.json'), JSON.stringify({ requests, events, rendererErrors, blocked, coordinatorPaths, resolverCalls }, null, 2));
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
      contents.send = (channel, ...args) => { if (channel === 'download-status') events.push(args[0]); return send(channel, ...args); };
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
    runtime = main.installTailEvidenceRuntime({
      resolver: { resolve: async (_input, options) => {
        const result = await strict.resolve({ url: officialURL }, options);
        resolverCalls.push({ officialURL, size: result.expectedSize, md5: result.expectedMd5, sourceURL: base + '/evidence' });
        return { ...result, sourceURL: base + '/evidence' };
      } },
      createFastqTailCoordinator: dependencies => {
        const actual = createFastqTailCoordinator(dependencies);
        return { run: async options => { coordinatorPaths.push({ filename: options.filename, candidatePath: options.candidatePath, statePath: options.statePath }); return actual.run(options); } };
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
    // never status/verification/terminal arrays. Real main events alone drive failure.
    await evaluate(`currentQueue=[${JSON.stringify(file)}];activeDownloads=[{...currentQueue[0],targetDir:${JSON.stringify(targetDir)},status:'waiting',percentage:0}];renderQueue();renderDownloadingList();updateTransferCounts();true`);
    console.log('DESKTOP_TAIL_SUBMISSION window.api.startDownload, not original button');
    const result = await evaluate(`window.api.startDownload(${JSON.stringify([file])},${JSON.stringify(targetDir)},'',1)`);
    assert.equal(result.completed, 0, JSON.stringify(result));
    const terminal = events.filter(event => event.index === id && ['failed', 'completed', 'cancelled'].includes(event.status)).at(-1);
    assert(terminal); assert.equal(terminal.status, 'failed'); assert.equal(terminal.engine, 'aria2');
    assert.equal(terminal.verification.status, 'failed'); assert.equal(terminal.verification.actualSize, short.length);
    assert.equal(terminal.verification.expectedSize, payload.length); assert.equal(terminal.verification.sizeDiagnosis.action, 'diagnose-short-file');
    const tail = terminal.verification.tailEvidence; assert.equal(tail.status, 'candidate-evidence-recorded', JSON.stringify(tail));
    assert.equal(tail.published, false); assert.equal(tail.authorization, false);
    assert.equal(tail.verification.status, 'verified'); assert.equal(tail.verification.actualSize, payload.length);
    assert.equal(tail.verification.actualMd5, md5); assert.equal(tail.verification.gzip, 'passed'); assert.equal(tail.verification.records, 120);
    assert.equal(tail.budget.fetchedBytes, payload.length, 'full small object, not tail-only');
    assert.equal(events.some(event => event.index === id && (event.status === 'completed' || event.phase === 'delivering')), false);
    assert.equal(coordinatorPaths.length, 1); assert.equal(resolverCalls.length, 1);
    const own = coordinatorPaths[0]; assert.equal(path.dirname(path.dirname(own.candidatePath)), fs.realpathSync(targetDir));
    assert.match(path.basename(path.dirname(own.candidatePath)), /^\.biodl-tail-evidence-/);
    assert.equal(fs.statSync(path.dirname(own.candidatePath)).mode & 0o777, 0o700);
    assert.deepEqual(fs.readFileSync(own.candidatePath), payload); assert.deepEqual(zlib.gunzipSync(fs.readFileSync(own.candidatePath)), Buffer.from('@r\nACGT\n+\n!!!!\n'.repeat(120)));
    assert(fs.statSync(own.statePath).isFile()); assert.deepEqual(fs.readFileSync(own.filename), short);
    assert.equal(digest(fs.readFileSync(own.filename)), shortMd5);
    assert.equal(fs.existsSync(own.filename + '.aria2'), false, 'real aria2 naturally removed sidecar, harness never deletes it');
    const evidenceRequests = requests.filter(request => request.path === '/evidence');
    assert(evidenceRequests.some(request => request.method === 'HEAD'));
    assert(evidenceRequests.some(request => request.method === 'GET' && request.range && request.ifMatch === '"tail-v1"'));
    assert.equal(evidenceRequests.reduce((sum, request) => sum + request.bodyBytes, 0), payload.length);
    assert(evidenceRequests.some(request => request.method === 'GET' && request.start === 0));
    await evaluate(`switchTab('transfers-tab');switchTransferSubTab('failed');window.scrollTo(0,0);true`);
    assert.equal(await evaluate(`currentTab==='transfers-tab' && document.getElementById('transfers-tab').classList.contains('active') && document.getElementById('transferFailedList').getBoundingClientRect().height>0`), true, 'failed list must actually be visible');
    const ui = await evaluate(`({failed:failedDownloads,completed:completedDownloads.length,active:activeDownloads.length,
      failedCount:document.getElementById('failedCount').innerText,completedCount:document.getElementById('completedCount').innerText,
      cards:[...document.querySelectorAll('#transferFailedList .transfer-item')].map(e=>({status:e.dataset.status,text:e.innerText})),
      queueStatus:document.getElementById('status-text-0').innerText,queuePercentage:document.getElementById('progress-pct-0').innerText})`);
    assert.equal(ui.failed.length, 1); assert.equal(ui.completed, 0); assert.equal(ui.active, 0);
    assert.equal(ui.failed[0].status, 'failed'); assert.deepEqual(ui.failed[0].verification, terminal.verification);
    assert.equal(ui.failedCount, '1'); assert.equal(ui.completedCount, '0'); assert.equal(ui.queueStatus, '下载失败');
    assert.equal(ui.cards.length, 1); assert.equal(ui.cards[0].status, 'failed'); assert.match(ui.cards[0].text, /下载失败.*文件大小不符/);
    assert(!/100%|下载完成|修复成功|候选.*完成/.test(ui.cards[0].text), 'failed row must not suggest successful publication');
    // No trusted history injection: the actual host terminal must already be on
    // disk before any renderer save, and reopening the real store must retain it.
    const diskBytes = fs.readFileSync(historyFile);
    const disk = JSON.parse(diskBytes);
    assert.equal(disk.failed.length, 1); assert.equal(disk.completed.length, 0);
    assert.deepEqual(disk.failed[0].verification, terminal.verification);
    assert.equal(disk.failed[0].originalIndex, id); assert.equal(disk.failed[0].url, file.url);
    assert.equal(disk.failed[0].savePath, own.filename); assert.equal(disk.failed[0].targetDir, targetDir);
    assert.match(disk.failed[0].liveToken, /^[a-f0-9-]{36}$/);
    const reopened = require('../src/main/transfers-store').createTransfersStore(historyFile).read();
    assert.deepEqual(reopened.failed[0].verification.tailEvidence, tail);
    const save = await evaluate(`(async()=>{try{await window.api.saveTransfersHistory(transferSnapshot());return {rejected:false};}catch(e){return {rejected:true,message:e.message};}})()`);
    assert.equal(save.rejected, true, JSON.stringify(save)); assert.match(save.message, /主机校验证据/);
    const protections = [];
    for (const attack of ['spoof', 'delete']) {
      const rejected = await evaluate(`(async()=>{const snapshot=structuredClone(transferSnapshot());if(${JSON.stringify(attack)}==='spoof'){snapshot.failed[0].verification={status:'verified',tailEvidence:{status:'forged'}};snapshot.failed[0].savePath='/renderer-spoof';}else{snapshot.failed=[];snapshot.completed=[];snapshot.active=[];}try{await window.api.saveTransfersHistory(snapshot);return {rejected:false};}catch(e){return {rejected:true,message:e.message};}})()`);
      assert.equal(rejected.rejected, true); assert.match(rejected.message, /主机校验证据/);
      assert.deepEqual(fs.readFileSync(historyFile), diskBytes, attack + ' must leave exact disk bytes unchanged');
      protections.push({ attack, ...rejected, diskBytesUnchanged: true });
    }
    const history = await evaluate('window.api.getTransfersHistory()');
    assert.equal(history.completed.length, 0); assert.equal(history.failed.length, 1);
    assert.equal(history.failed[0].status, 'failed');
    assert.equal(history.failed[0].verification.sizeDiagnosis.action, 'diagnose-short-file');
    assert.deepEqual(history.failed[0].verification.tailEvidence, tail);
    assert.deepEqual((await evaluate('failedDownloads[0].verification')).tailEvidence, tail);
    await evaluate('syncTransfersToStorage();true');
    // A separate bounded evaluate lets the original IPC rejection handler run.
    await evaluate('clearFailedDownloads();true'); // Protected UI entry must retain the row and refresh its real toast.
    const saveUi = await evaluate(`({frozen:transferHistoryConflict,protected:transferEvidenceProtected,errorShown:transferSaveErrorShown,failed:failedDownloads.length,completed:completedDownloads.length,toast:document.getElementById('notificationToast').innerText,toastVisible:getComputedStyle(document.getElementById('notificationToast')).display!=='none'})`);
    assert.equal(saveUi.protected, true); assert.equal(saveUi.frozen, false);
    assert.equal(saveUi.errorShown, false); assert.equal(saveUi.failed, 1); assert.equal(saveUi.completed, 0);
    assert.equal(saveUi.toastVisible, true);
    assert.match(saveUi.toast, /宿主校验证据.*当前受保护.*证据未删除/);
    assert(!/权限|剩余空间|重新下载/.test(saveUi.toast));
    // Original tab has a 300ms fadeIn. Capture only after its real animation
    // finishes and the compositor has painted, never turn off product animation.
    await evaluate(`(async()=>{const tab=document.getElementById('transfers-tab');await Promise.all(tab.getAnimations().map(a=>a.finished));await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const row=document.querySelector('#transferFailedList .transfer-item');row.scrollIntoView({block:'center'});return true;})()`);
    await screenshot('original-failed-list.png');
    assert(rendererErrors.every(message => /保存传输记录失败:/.test(message)), JSON.stringify(rendererErrors));
    assert.deepEqual(blocked, []);
    const summary = { electron: process.versions.electron, originalMainIndexPreloadRenderer: true, apiSubmissionNotButton: true, plugin,
      original: { bytes: short.length, md5: shortMd5, unchanged: true, failed: true }, candidate: { bytes: payload.length, md5, gzip: 'passed', records: 120 },
      tailEvidence: tail, ui, saveUi, historySave: { rejected: save.rejected, diskFailed: history.failed.length, tailEvidencePersisted: true, evidenceProtectedFreezeReached: true, reopenedEvidenceRetained: true, protections },
      sourceRequests: requests, fullSmallObjectFetchedNotTailOnly: true, externalAttempts: blocked.length,
      networkEvidence: 'Node and Chromium guards only; real external aria2 receives exact local original URL with proxy env cleared; NOT OS socket audit',
      overallAcceptance: 'PASS_DESKTOP_HISTORY_EVIDENCE_PERSISTED_UI_FAILED',
      limitation: 'Opt-in host terminal evidence only; default desktop history writer unchanged. All subsequent client history writes remain frozen. Same ID/path alone cannot replace a prior host generation; no desktop cross-restart predecessor proof or evidence management API. Runtime remains host-only/non-atomic/separate locks/unlocked gap; no repair publication or authorization.',
      deadlineMs: 60000, evaluateDeadlineMs: 5000 };
    fs.writeFileSync(path.join(evidence, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(evidence, 'history-before-cleanup.json'), fs.readFileSync(historyFile));
    assert.equal(saveUi.protected, true, 'renderer must surface host evidence protection independently of CAS/disk errors');
    assert.deepEqual(fs.readFileSync(historyFile), diskBytes, 'original renderer sync must not overwrite host evidence');
    console.log('DESKTOP_TAIL_PASS_FROZEN_LIMITATIONS', JSON.stringify(summary));
  })().then(() => finish(0), error => finish(1, error));
}
