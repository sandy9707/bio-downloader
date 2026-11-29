'use strict';
// Original main + real native worker/HTTP. Guard both this process and workers.
require('./check-native-app');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const threads = require('node:worker_threads'), child = require('node:child_process');
// Diagnostic-only preload: check-native-app has already installed its fail-closed
// guard. Preserve that wrapper, and observe real parent/worker requests beneath it.
function installOutboundDiagnostics() {
  let sequence = 0;
  const emit = record => {
    const entry = { pid: process.pid, threadId: threads.threadId, time: new Date().toISOString(), ...record };
    if (process.env.BIODL_SPEEDTEST_OUTBOUND_AUDIT) fs.appendFileSync(process.env.BIODL_SPEEDTEST_OUTBOUND_AUDIT, JSON.stringify(entry) + '\n');
    console.log('LITE_SPEEDTEST_OUTBOUND_AUDIT', JSON.stringify(entry));
  };
  for (const name of ['http', 'https']) {
    const protocol = require('node:' + name), original = protocol.request;
    protocol.request = function (...args) {
      const id = `${process.pid}:${threads.threadId}:${++sequence}`;
      const stack = new Error('outbound request origin').stack;
      const request = original.apply(this, args);
      const detail = { id, protocol: name, method: request.method, path: request.path, host: request.getHeader('host'), stack };
      emit({ ...detail, event: 'request' });
      request.on('socket', socket => {
        const connected = () => emit({ ...detail, event: 'socket-connected',
          local: { address: socket.localAddress, port: socket.localPort },
          remote: { address: socket.remoteAddress, port: socket.remotePort } });
        if (socket.connecting) socket.once('connect', connected); else connected();
      });
      return request;
    };
  }
}
if (!threads.isMainThread) {
  installOutboundDiagnostics();
} else {
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-lite-speedtest-auth-'));
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
const preload = path.join(__dirname, 'check-native-app.js');
process.execArgv.push('--require', preload);
process.env.BIODL_SPEEDTEST_OUTBOUND_AUDIT = path.join(temp, 'outbound.jsonl');
fs.writeFileSync(process.env.BIODL_SPEEDTEST_OUTBOUND_AUDIT, '');
installOutboundDiagnostics();
process.execArgv.push('--require', __filename);
const outboundAudit = () => fs.readFileSync(process.env.BIODL_SPEEDTEST_OUTBOUND_AUDIT, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
let workerCount = 0, spawnCount = 0, workerResponses = 0, activeSource;
const observations = [];
const bounded = async (promise, label, ms = 5000) => {
  let timer;
  try { return await Promise.race([promise, ...(activeSource?.failed ? [activeSource.failed.promise.then(error => { throw error; })] : []), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out')), ms); })]); }
  finally { clearTimeout(timer); }
};
const directories = [], originalMkdtemp = fs.mkdtempSync, OriginalWorker = threads.Worker, originalSpawn = child.spawn;
fs.mkdtempSync = function (...args) {
  const result = originalMkdtemp.apply(this, args);
  if (String(args[0]).includes('biodl-speedtest-')) directories.push(result);
  return result;
};
threads.Worker = new Proxy(OriginalWorker, {
  construct(target, args, newTarget) {
    console.log('LITE_SPEEDTEST_WORKER_PATH', JSON.stringify({ workerPath: args[0], nativeModule: require.resolve('../src/main/native-transfer') }));
    // Node inherits startup execArgv, not mutations to process.execArgv. Pass
    // both guard and diagnostics explicitly; retain any caller-supplied options.
    const options = { ...args[1], execArgv: [...(args[1]?.execArgv || process.execArgv)] };
    const worker = Reflect.construct(target, [args[0], options], newTarget); workerCount++;
    const ready = deferred(), exited = deferred(), source = activeSource;
    const observation = { worker, ready, exited, samples: [], states: [], results: [], exitCode: null };
    observations.push(observation);
    source?.created.resolve(observation);
    worker.once('exit', code => { observation.exitCode = code; exited.resolve(); });
    worker.on('message', data => {
      if (data.result) { workerResponses++; observation.results.push(data.result.status); }
      if (data.event?.type === 'state') observation.states.push(data.event.phase);
      if (data.event?.type === 'progress' && data.event.networkBytes > 0 && data.event.receivedBytes > 0) {
        observation.samples.push(data.event); ready.resolve();
        // Observe the real worker, never inject a result or alter native metering.
        if (source) { source.acked = true; source.release?.(); }
      }
    });
    return worker;
  }
});
child.spawn = function (...args) { spawnCount++; return originalSpawn.apply(this, args); };
// Only the host chooses sample URLs. Supply loopback origins in this fixture's module graph.
const catalogPath = require.resolve('../shared/speedtest-sources');
const catalog = require(catalogPath);
const samplePath = '/' + require('node:crypto').randomUUID() + '/sample.bin';
require.cache[catalogPath].exports = { ...catalog, get network() { return base + samplePath; },
  samples: Object.fromEntries(Object.keys(catalog.samples).map(id => [id, { get url() { return base + samplePath; } }])) };
const main = require('../main');
const payload = Buffer.alloc(32771, 67), progress = [], requests = [];
const owner = { sender: { send(channel, data) { progress.push({ channel, data }); } } };
const stranger = { sender: { send() {} } };
const invoke = (channel, input, event = owner) => main.headlessHandlers[channel](event, input);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
let runtime, base, mode = 'active', ownerHook, queryHook, queries = 0;
let phase = 'setup', fixtureError;
function requestAudit() {
  // Resolve after observation, not at arrival: worker socket audit writes can race
  // the server callback. Unmatched is not proof of an external/OS origin.
  const outbound = outboundAudit();
  return { phase, requests: requests.map(record => ({ ...record,
    outboundMatches: outbound.filter(entry => entry.event === 'socket-connected' &&
      entry.local?.port === record.peer.port && entry.remote?.port === server.address()?.port)
      .map(entry => ({ id: entry.id, pid: entry.pid, threadId: entry.threadId, method: entry.method, path: entry.path, stack: entry.stack })) })),
    outbound, workerStates: observations.map(o => o.states), fixtureError: fixtureError?.message };
}
let uid = 'speedtest-original-uid';
const privateToken = 'speedtest-private-fixture';
const identityOptions = {
  identityBaseUrl: 'https://identity.example.invalid/', entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender: async event => { if (ownerHook) await ownerHook(); return event === owner; },
  request: async input => {
    if (input.method === 'POST') return { status: 200, data: { uid, token: privateToken } };
    queries++; if (queryHook) await queryHook();
    return { status: 200, data: { accountId: uid, product: mode === 'pro' ? 'pro' : 'lite',
      status: mode === 'expired' ? 'expired' : 'active', revision: 'speedtest-r1',
      serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 30000 } };
  }
};
const login = () => invoke('lite-identity-login', { username: 'fixture', password: 'offline-fixture' });
const install = () => { runtime?.dispose(); runtime = main.installLiteIdentityRuntime(identityOptions); };
const server = http.createServer((req, res) => {
  const record = { method: req.method, url: req.url, range: req.headers.range, phase, time: new Date().toISOString(),
    peer: { address: req.socket.remoteAddress, port: req.socket.remotePort },
    headers: Object.fromEntries(['host', 'user-agent', 'if-match', 'accept-encoding'].map(key => [key, req.headers[key]])) };
  // Local tooling can probe an ephemeral port at HEAD /. It does not know
  // this fixture's private URL. Reject it and check our own origin audit below.
  if (req.method === 'HEAD' && req.url === '/') {
    res.writeHead(404, { 'Content-Length': 0 }); res.end(); return;
  }
  requests.push(record);
  console.log('LITE_SPEEDTEST_REQUEST_AUDIT', JSON.stringify(record));
  // Record and respond instead of throwing from the HTTP callback. The accepted
  // barrier observes this failure, then normal bounded cleanup closes all writers.
  const allowedRange = req.headers.range === 'bytes=0-0' || req.headers.range === `bytes=0-${payload.length - 1}`;
  if (req.method !== 'GET' || req.url !== samplePath || (activeSource && !allowedRange) || (!activeSource && req.headers.range !== undefined)) {
    fixtureError = new Error('unexpected fixture request: ' + JSON.stringify(record));
    activeSource?.failed.resolve(fixtureError);
    res.writeHead(400, { 'Content-Length': '0' }); return res.end();
  }
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0, end = Math.min(payload.length - 1, range?.[2] ? Number(range[2]) : payload.length - 1);
  const headers = { 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', ETag: '"speedtest-fixture"' };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${payload.length}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') return res.end();
  const source = activeSource;
  if (!source || end === start) return res.end(payload.subarray(start, end + 1));
  // Keep one body byte pending until the REAL native progress event acknowledges
  // probe + received body. No sleep, worker stub, or production-code hook.
  if (source.release !== undefined) {
    fixtureError = new Error('more than one small-object body request');
    source.failed.resolve(fixtureError); res.destroy(); return;
  }
  res.write(payload.subarray(start, end));
  source.release = () => {
    if (source.sent || res.destroyed) return;
    source.sent = true; res.end(payload.subarray(end, end + 1)); source.completed.resolve();
  };
  if (source.acked) source.release();
});
// Native's fixed-duration IPC contract permits this safety window; completion is
// driven by progress ACK, not by sleeping until the window has elapsed.
const input = (source = 'sra') => ({ source, timeoutMs: 3000, requestId: 'speedtest-fixture' });
const snapshot = () => ({ requests: requests.length, dirs: directories.length, workers: workerCount, spawns: spawnCount });
async function denied(operation, code) {
  phase = 'denied';
  const before = snapshot();
  await assert.rejects(operation, code ? { code } : undefined);
  assert.deepEqual(snapshot(), before, 'denied admission: zero HTTP requests, speedtest temp directories, workers and spawns');
}
async function accepted(sourceKey = 'sra') {
  const before = snapshot(), updates = progress.length;
  phase = 'accepted-' + (workerCount + 1);
  const source = activeSource = { created: deferred(), completed: deferred(), failed: deferred(), acked: false, sent: false };
  const pending = invoke('speedtest-downloader', input(sourceKey));
  // Attach a rejection observer before the ready barrier so failures cannot be
  // unhandled. Construction happens synchronously after IPC admission awaits.
  const settled = pending.then(result => ({ result }), error => ({ error }));
  try {
    const observation = await bounded(Promise.race([
      source.created.promise.then(async observation => { await observation.ready.promise; return observation; }),
      settled.then(value => { if (value.error) throw value.error; assert.fail('measurement ended before positive worker progress'); })
    ]), 'native first positive progress');
    await bounded(source.completed.promise, 'progress-ACK source tail');
    const value = await bounded(settled, 'native measurement cleanup');
    if (value.error) throw value.error;
    const result = value.result;
    // Measurement end can race source completion/worker response. Neither
    // completed nor an exact response count at IPC return is an auth contract.
    await bounded(observation.exited.promise, 'native worker exit');
    assert.equal(observation.exitCode, 0, 'real worker exited after bounded cleanup');
    assert(observation.states.includes('paused') || observation.results.includes('completed'), 'native paused or completed before exit');
    assert.equal(result.success, true, JSON.stringify(result));
    assert(source.acked && source.sent, 'real positive progress ACK released the source');
    assert(observation.samples.length > 0);
    const first = observation.samples[0];
    assert.equal(first.receivedBytes, payload.length - 1, 'body except ACK-controlled tail');
    assert.equal(first.networkBytes, first.receivedBytes + 1, 'native networkBytes includes the one-byte range probe');
    assert.equal(result.bytesReceived, payload.length, 'source meter counts the origin body exactly once, excluding the validation probe');
    const ranges = requests.slice(before.requests).map(r => r.range);
    assert.deepEqual(ranges.slice(0, 2), ['bytes=0-0', `bytes=0-${payload.length - 1}`]);
    assert.equal(ranges.length, 2, 'one origin identity probe and one genuine sample body');
    assert(requests.length > before.requests); assert.equal(workerCount, before.workers + 1);
    assert.equal(spawnCount, before.spawns); assert.equal(directories.length, before.dirs + 1);
    assert.equal(fs.existsSync(directories.at(-1)), false, 'native speedtest temporary directory removed');
    assert(progress.length > updates); assert(progress.slice(updates).every(p => p.channel === 'speedtest-progress' && p.data.testType === 'downloader' && p.data.requestId === 'speedtest-fixture'));
    assert(progress.slice(updates).some(p => p.data.bytesReceived > 0), 'main emitted a positive meter sample');
    return result;
  } finally { activeSource = null; }
}
const deadline = setTimeout(() => {
  console.error('LITE_SPEEDTEST_AUTHORIZATION_TIMEOUT', JSON.stringify({ workers: workerCount, exited: observations.filter(o => o.exitCode !== null).length }));
  server.closeAllConnections(); server.close();
  for (const observation of observations) if (observation.exitCode === null) observation.worker.terminate();
  // Hard total bound, including any broken IPC/worker cleanup. Preserve failure
  // artifacts rather than delete files which might still have a live writer.
  process.exit(2);
}, 60000);
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  await invoke('save-settings', { downloadEngines: { http: 'native', bio: 'inherit' } });
  const uninstalled = await accepted(); assert.equal(queries, 0, 'default without identity remains ungated');
  install();
  await denied(() => invoke('speedtest-downloader', input()), 'LOGIN_REQUIRED');
  await denied(() => invoke('speedtest-downloader', { ...input(), token: privateToken, allowed: true, membership: { status: 'active', product: 'lite' } }), 'LOGIN_REQUIRED');
  await denied(() => invoke('speedtest-downloader', input(), { ...owner, token: privateToken }), 'IDENTITY_SENDER_DENIED');
  for (mode of ['expired', 'pro']) { await login(); await denied(() => invoke('speedtest-downloader', input())); }
  mode = 'active'; await login();
  await denied(() => invoke('speedtest-downloader', input(), stranger), 'IDENTITY_SENDER_DENIED');
  const beforeQueries = queries; const active = await accepted('cncb'); await accepted('sra'); await accepted('ebi');
  assert.equal(queries, beforeQueries + 1, 'private active lease cached');
  const enteredGate = deferred(), releasedGate = deferred();
  ownerHook = () => { enteredGate.resolve(); return releasedGate.promise; };
  await denied(async () => {
    const pending = invoke('speedtest-downloader', input('cncb'));
    const rejected = pending.catch(error => error);
    await enteredGate.promise;
    try { await bounded(main.disposeSpeedtestOwner(owner.sender), 'close while authorization pending', 1000); }
    finally { ownerHook = null; releasedGate.resolve(); }
    await rejected; return pending;
  });
  // Shared helper must reject session/installation ABA while sender or lease is awaited.
  for (const stage of ['owner', 'entitlement']) for (const mutation of ['logout', 'dispose', 'reinstall', 'owner']) {
    install(); await login();
    const entered = deferred(), release = deferred();
    const hook = async () => { entered.resolve(); await release.promise; };
    if (stage === 'owner') ownerHook = hook; else queryHook = hook;
    await denied(async () => {
      const start = invoke('speedtest-downloader', input()), observed = start.catch(() => {});
      await entered.promise; ownerHook = null; queryHook = null;
      if (mutation === 'logout') await invoke('lite-identity-logout');
      else if (mutation === 'owner') { await invoke('lite-identity-logout'); uid += '-next'; await login(); }
      else { runtime.dispose(); runtime = null; if (mutation === 'reinstall') { install(); await login(); } }
      release.resolve(); await observed; return start;
    });
  }
  // Even capture of a null installation must notice install/dispose ABA at await.
  runtime?.dispose(); runtime = null;
  await denied(async () => {
    const start = invoke('speedtest-downloader', input()), observed = start.catch(() => {});
    install(); runtime.dispose(); runtime = null; await observed; return start;
  }, 'IDENTITY_SESSION_CHANGED');
  install(); // pure network speedtest intentionally has no membership policy in this change.
  phase = 'network';
  const network = await invoke('speedtest-network', input()); assert.equal(network.success, true); assert.equal(network.bytesReceived, payload.length);
  assert.equal(fixtureError, undefined, 'no unexpected fixture request');
  for (const record of outboundAudit().filter(r => r.event === 'socket-connected' && r.remote?.port === server.address().port)) {
    assert.equal(record.method, 'GET'); assert.equal(record.path, samplePath, 'every application-originated request must address the private fixture');
  }
  runtime.dispose(); runtime = null; await accepted();
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
  assert(!JSON.stringify(progress).includes(privateToken));
  console.log('LITE_SPEEDTEST_AUTHORIZATION_OK', JSON.stringify({ uninstalled, active, requests: requests.length, workers: workerCount, workerResponses, spawns: spawnCount, temporaryDirectories: directories.length, externalNetworkAttempts: 0, durationBudgetMs: 3000, workerExits: observations.map(o => o.exitCode), workerResults: observations.map(o => o.results), firstSamples: observations.map(o => ({ bodyBytes: o.samples[0]?.receivedBytes, networkBytesIncludingProbe: o.samples[0]?.networkBytes })) }));
})().catch(error => { console.error('LITE_SPEEDTEST_FAILURE_AUDIT', JSON.stringify(requestAudit())); console.error(error); process.exitCode = 1; }).finally(async () => {
  ownerHook = null; queryHook = null; runtime?.dispose();
  server.closeAllConnections(); await bounded(new Promise(r => server.close(r)), 'loopback server close');
  for (const observation of observations) {
    if (observation.exitCode === null) await bounded(observation.worker.terminate(), 'failed-test worker termination');
    await bounded(observation.exited.promise, 'final worker cleanup');
  }
  fs.mkdtempSync = originalMkdtemp; threads.Worker = OriginalWorker; child.spawn = originalSpawn;
  for (const directory of directories) assert.equal(fs.existsSync(directory), false, 'no leftover speedtest temporary directory');
  const externalNetworkAttempts = fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8').split('\n').filter(Boolean).length;
  const resolved = fs.realpathSync(temp); assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('biodl-lite-speedtest-auth-')); fs.rmSync(resolved, { recursive: true, force: true });
  clearTimeout(deadline);
  console.log('LITE_SPEEDTEST_CLEANUP_OK', JSON.stringify({ workerExits: observations.map(o => o.exitCode), directoriesRemoved: directories.every(directory => !fs.existsSync(directory)), profileRemoved: !fs.existsSync(resolved), externalNetworkAttempts }));
}).catch(error => { console.error(error); process.exitCode = 1; clearTimeout(deadline); });
} // main-thread fixture only; worker preload installs diagnostics without booting main.
