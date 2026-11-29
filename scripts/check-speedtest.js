'use strict';
const assert = require('assert/strict'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-speed-test-'));
process.env.BIODL_LITE_DATA_DIR = temp;
process.env.BIODL_HEADLESS = '1';
const audit = path.join(temp, 'forbidden-network.log');
process.env.BIODL_TEST_NETWORK_AUDIT = audit;
fs.writeFileSync(audit, '');
// Reuse the fail-closed Node HTTP/DNS/socket guard without booting its fixture.
// Workers inherit execArgv; external engines use the real loopback transfer guard.
// This is not an OS network sandbox for external executables.
const preload = require.resolve('./check-native-app');
require(preload);
process.execArgv.push('--require', preload);
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS || '', '--require=' + JSON.stringify(preload)].join(' ').trim();
const children = new Set(), childProcess = require('child_process'), spawn = childProcess.spawn;
childProcess.spawn = function (...args) {
  const child = spawn.apply(this, args); children.add(child);
  child.once('close', () => children.delete(child)); return child;
};
const { measureDownloader } = require('../src/main/speedtest');
const sources = require('../shared/speedtest-sources');
// Inspect the defaults, but never request them in this offline fixture.
assert.equal(new URL(sources.network).hostname, 'cdn.npmmirror.com');
assert(sources.downloader.includes('/SRR390728/SRR390728'));
let networkUrl, sourceUrls = {};
// Inject fixed test origins in this process only. IPC callers cannot choose URLs.
require.cache[require.resolve('../shared/speedtest-sources')].exports = { ...sources,
  get network() { return networkUrl; }, samples: Object.fromEntries(Object.keys(sources.samples).map(id => [id, { get url() { return sourceUrls[id]; } }])) };
const main = require('../main');
let payloadBytes = 0, directRequests = 0;
const held = new Map(), seen = new Map();
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const size = 64 * 1024 * 1024, chunk = Buffer.alloc(8192, 42);
const regular = { payload: Buffer.alloc(131071, 58), arrived: deferred(), release: deferred() };
const sampleDirs = [], mkdtemp = fs.mkdtempSync;
fs.mkdtempSync = function (prefix, ...args) {
  const dir = mkdtemp.call(this, prefix, ...args);
  if (path.basename(prefix) === 'biodl-speedtest-') sampleDirs.push(dir);
  return dir;
};
const server = http.createServer((req, res) => {
  const target = new URL(req.url, 'http://127.0.0.1');
  assert(['127.0.0.1', 'unresolvable.example.invalid'].includes(target.hostname), 'fixture must never forward external requests');
  const route = target.pathname;
  if (route === '/redirect') { res.writeHead(302, { Location: '/file' }); res.end(); return; }
  if (route === '/error') { res.writeHead(503); res.end('unavailable'); return; }
  if (route === '/html') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>error</html>'); return; }
  // aria2 probes its local origin root with HEAD before opening the file.
  if (route === '/' && req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
  if (held.has(route)) {
    const fixture = held.get(route);
    fixture.arrived.resolve();
    res.on('close', fixture.closed.resolve);
    if (fixture.body) { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); res.write(fixture.body); }
    return;
  }
  if (route === '/tiny') { res.writeHead(200); res.end(chunk); return; }
  if (route === '/fast') {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    assert(match, 'fast fixture requires an explicit bounded Range');
    const start = Number(match[1]), end = Number(match[2]);
    assert(start <= end && end < sources.sampleBytes);
    res.writeHead(206, { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
      ETag: '"fast"', 'Content-Range': `bytes ${start}-${end}/${size}` });
    return res.end(Buffer.alloc(end - start + 1, 31));
  }
  if (route === '/regular') {
    const total = regular.payload.length;
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = match ? Number(match[1]) : 0, end = match?.[2] ? Number(match[2]) : total - 1;
    res.writeHead(match ? 206 : 200, { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ETag: '"regular"',
      ...(match ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {}) });
    if (req.method === 'HEAD' || start === end) { res.end(req.method === 'HEAD' ? undefined : regular.payload.subarray(start, end + 1)); return; }
    res.write(regular.payload.subarray(start, end)); regular.arrived.resolve();
    regular.release.promise.then(() => { if (!res.destroyed) res.end(regular.payload.subarray(end, end + 1)); });
    return;
  }
  if (!['/file', '/axel', '/cncb', '/sra', '/ebi'].includes(route)) { res.writeHead(404); res.end(); return; }
  if (route === '/file') directRequests++;
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  let start = range ? +range[1] : 0;
  const end = range && range[2] ? Math.min(+range[2], size - 1) : size - 1;
  res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Type': 'application/octet-stream', ETag: '"speed-fixture"' });
  if (req.method === 'HEAD') { res.end(); return; }
  const lane = seen.get(route);
  if (lane && end > start) {
    assert(range, 'sample must request a real upstream Range');
    assert(end < sources.sampleBytes, 'source GET must be bounded, including its first engine request');
    lane.starts.add(start); lane.active++; lane.peak = Math.max(lane.peak, lane.active);
    if ([...seen.values()].every(s => s.active >= 2)) for (const s of seen.values()) s.overlapped = true;
    res.once('close', () => lane.active--);
  }
  let timer;
  function send() {
    if (res.destroyed) return;
    const n = Math.min(chunk.length, end - start + 1);
    if (n <= 0) { res.end(); return; }
    if (route === '/axel') payloadBytes += n;
    res.write(chunk.subarray(0, n)); start += n; timer = setTimeout(send, 10);
  }
  res.on('close', () => clearTimeout(timer)); send();
});
function removeTemp() {
  if (!fs.existsSync(temp)) return;
  const resolved = fs.realpathSync(temp), parent = fs.realpathSync(os.tmpdir());
  assert.equal(resolved, path.join(parent, path.basename(temp)));
  assert.equal(path.dirname(resolved), parent);
  assert(path.basename(resolved).startsWith('biodl-speed-test-'));
  fs.rmSync(resolved, { recursive: true, force: true });
}
const started = Date.now();
const deadline = setTimeout(() => {
  for (const child of children) child.kill('SIGKILL');
  server.closeAllConnections(); server.close();
  console.error('SPEEDTEST_TIMEOUT', JSON.stringify({ seconds: (Date.now() - started) / 1000, externalNetworkAttempts: fs.readFileSync(audit, 'utf8') }));
  removeTemp(); process.exit(2);
}, 60000);
(async () => {
  main.ensureBinaries();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let progress = 0;
  main.eventBus.on('speedtest-progress', () => progress++);
  assert.deepEqual(Object.keys(sources.samples), ['cncb', 'sra', 'ebi']);
  const positive = deferred();
  const owner = { sender: { send(_channel, data) { if (data.bytesReceived) positive.resolve(); } } };
  const invoke = (channel, input, event = owner) => main.headlessHandlers[channel](event, input);
  const manualStops = [];
  for (const body of [null, chunk]) {
    const route = body ? '/stop-body' : '/stop-headers';
    const fixture = { arrived: deferred(), closed: deferred(), body };
    held.set(route, fixture);
    const requestId = route.slice(1);
    networkUrl = base + route;
    const running = invoke('speedtest-network', { requestId, timeoutMs: 10000 });
    await fixture.arrived.promise;
    if (body) await positive.promise;
    assert.equal((await invoke('speedtest-stop', { requestId }, { sender: {} })).stopped, false);
    const at = Date.now();
    assert.equal((await invoke('speedtest-stop', { requestId })).stopped, true);
    const result = await running; await fixture.closed.promise;
    const stopLatencyMs = Date.now() - at;
    manualStops.push({ requestId, stopLatencyMs, ...result });
    assert(stopLatencyMs < 1000, 'manual stop must not wait out the test window');
    assert.equal(result.reason, 'stopped'); assert.equal(result.success, !!body);
    assert.equal(result.bytesReceived, body?.length || 0);
    assert.equal(result.bytesPerSecond, result.bytesReceived / result.elapsedSeconds);
  }
  networkUrl = base + '/tiny';
  const small = await invoke('speedtest-network', { url: 'https://ignored.invalid/' });
  assert.equal(small.reason, 'completed'); assert.equal(small.bytesReceived, chunk.length);
  networkUrl = base + '/redirect';
  const network = await main.callIpcHandler('speedtest-network', { timeoutMs: 400 });
  assert(network.success, JSON.stringify(network));
  assert(network.bytesReceived > 0 && network.bytesReceived < size);
  assert(network.elapsedSeconds < 2); assert(progress > 0, 'headless sender must emit progress');
  for (const route of ['/error', '/html']) {
    networkUrl = base + route;
    assert.equal((await main.callIpcHandler('speedtest-network', { timeoutMs: 1000 })).success, false);
  }
  sourceUrls.sra = base + '/file';
  // Real main IPC, default engine and no installed identity runtime: Lite direct
  // speed testing stays available, with an explicit local source instead of AWS.
  assert.equal((await main.callIpcHandler('get-settings')).downloadEngines.http, 'aria2');
  progress = 0;
  const direct = await main.callIpcHandler('speedtest-downloader', { url: base + '/file', timeoutMs: 1100 });
  assert(direct.success, JSON.stringify(direct));
  assert(direct.bytesReceived > 0 && direct.bytesReceived < size);
  assert(progress > 0, 'default downloader IPC must emit progress without identity installation');
  const ids = Object.keys(sources.samples);
  for (const id of ids) {
    sourceUrls[id] = base + '/' + id;
    seen.set('/' + id, { starts: new Set(), active: 0, peak: 0, overlapped: false });
  }
  const three = await Promise.all(ids.map(source => invoke('speedtest-downloader', { source, requestId: source, timeoutMs: 1800 })));
  for (const [i, id] of ids.entries()) {
    const r = three[i], lane = seen.get('/' + id);
    assert(r.success && r.bytesReceived > 0 && r.bytesReceived < sources.sampleBytes, JSON.stringify(r));
    assert(lane.overlapped && lane.peak >= 2 && lane.starts.size >= 2, 'origin observed overlapping distinct ranges on all three sources');
    assert(r.peakConnections >= 2 && r.peakConnections <= sources.connections);
    assert.equal(r.bytesPerSecond, r.bytesReceived / r.elapsedSeconds);
  }
  const peaks = Object.fromEntries(ids.map(id => [id, seen.get('/' + id).peak]));
  sourceUrls.ebi = base + '/fast';
  const capped = await invoke('speedtest-downloader', { source: 'ebi' });
  assert(capped.success && capped.reason === 'limit', JSON.stringify(capped));
  assert.equal(capped.bytesReceived, sources.sampleBytes);
  sourceUrls.ebi = base + '/ebi';
  sourceUrls.cncb = base + '/error';
  const unavailable = await invoke('speedtest-downloader', { source: 'cncb', requestId: 'retry' });
  assert.equal(unavailable.success, false); assert.equal(unavailable.bytesReceived, 0); assert.match(unavailable.error, /503/);
  sourceUrls.cncb = base + '/cncb';
  const retry = await invoke('speedtest-downloader', { source: 'cncb', requestId: 'retry', timeoutMs: 550 });
  assert(retry.success && retry.bytesReceived > 0);
  // Close a real group AND a baseline while a normal native download waits
  // for its final byte. The application download must commit the exact file.
  const normalDir = path.join(temp, 'regular-download');
  fs.mkdirSync(normalDir);
  const ordinary = main.callIpcHandler('start-download', { files: [{ url: base + '/regular', name: 'regular.bin',
    size: regular.payload.length, engine: 'native', originalIndex: 920 }], targetDir: normalDir, maxConcurrent: 1 });
  await regular.arrived.promise;
  const allActive = deferred(), progressSlots = new Set();
  const closingOwner = { sender: { send(_event, data) {
    if (data.bytesReceived && data.source) progressSlots.add(data.source);
    if (progressSlots.size === 3) allActive.resolve();
  } } };
  const waiting = { arrived: deferred(), closed: deferred() };
  held.set('/dispose-baseline', waiting); networkUrl = base + '/dispose-baseline';
  const pending = [invoke('speedtest-network', { requestId: 'closing-network' }, closingOwner), ...ids.map(source =>
    invoke('speedtest-downloader', { requestId: 'closing-' + source, source }, closingOwner))];
  try {
    await Promise.all([allActive.promise, waiting.arrived.promise]);
    const at = Date.now(); await main.disposeSpeedtestOwner(closingOwner.sender);
    for (const result of await Promise.all(pending)) assert.equal(result.reason, 'stopped');
    await waiting.closed.promise;
    assert(Date.now() - at < 1500, 'closing releases the group without waiting for the sample deadline');
    assert.equal(children.size, 0); assert(sampleDirs.every(dir => !fs.existsSync(dir)));
  } finally { regular.release.resolve(); await ordinary; }
  assert.deepEqual(fs.readFileSync(path.join(normalDir, 'regular.bin')), regular.payload);
  const plugins = (await main.callIpcHandler('plugin-get-status')).plugins;
  const results = [];
  for (const engine of ['native', 'aria2', 'axel']) {
    const plugin = plugins.find(p => p.id === engine);
    assert(plugin?.installed && plugin.usable, JSON.stringify(plugin));
    if (engine === 'native') { assert.equal(plugin.internal, true); assert.equal(plugin.path, undefined, 'internal native has no executable path'); }
    else assert(path.isAbsolute(plugin.path), JSON.stringify(plugin));
    progress = 0; payloadBytes = 0;
    const downloaded = await measureDownloader({ url: 'http://unresolvable.example.invalid/axel', engine, binary: plugin.path,
      proxy: { protocol: 'http', host: '127.0.0.1', port: server.address().port }, timeoutMs: 1100, onProgress: () => progress++ });
    assert(downloaded.success, JSON.stringify({ engine, downloaded }));
    assert(downloaded.bytesReceived > 0);
    assert(downloaded.bytesReceived < size, 'must not count sparse file logical length');
    assert(downloaded.bytesReceived <= payloadBytes, JSON.stringify({ message: 'cannot invent received bytes', engine, downloaded, payloadBytes }));
    assert(progress > 0);
    const before = directRequests;
    const failing = await measureDownloader({ url: base + '/file', engine, binary: plugin.path,
      proxy: { protocol: 'http', host: '127.0.0.1', port: 1 }, timeoutMs: 400 });
    assert.equal(failing.success, false, 'failed explicit proxy must not fall back to direct');
    assert.equal(directRequests, before, 'failed proxy must not contact the direct loopback source');
    results.push({ engine, downloaded, payloadBytes, progress, proxyFailure: failing });
  }
  // Private Rust generations are retired independently of iframe JavaScript.
  const dispatcher = require('../desktop-tauri/sidecar/dispatch.cjs').createDispatcher({ emit() {}, appRoot: path.resolve(__dirname, '..') });
  try {
    for (const id of ids) await assert.rejects(dispatcher.call('speedtest-downloader', { generation: 5, input: { source: id } }), { code: 'LOGIN_REQUIRED' });
    const windows = [];
    for (const generation of [5, 6]) {
      const fixture = { arrived: deferred(), closed: deferred() };
      held.set('/generation' + generation, fixture); networkUrl = base + '/generation' + generation;
      const result = dispatcher.call('speedtest-network', { generation, input: { requestId: 'shared-request' } });
      await fixture.arrived.promise; windows.push({ ...fixture, result });
    }
    await dispatcher.call('speedtest-dispose', { generation: 5 });
    assert.equal((await windows[0].result).reason, 'stopped'); await windows[0].closed.promise;
    await assert.rejects(dispatcher.call('speedtest-network', { generation: 5, input: {} }), /已关闭/);
    assert.equal((await dispatcher.call('speedtest-stop', { generation: 6, input: { requestId: 'shared-request' } })).stopped, true);
    assert.equal((await windows[1].result).reason, 'stopped'); await windows[1].closed.promise;
    const shutdown = { arrived: deferred(), closed: deferred() };
    held.set('/shutdown', shutdown); networkUrl = base + '/shutdown';
    const last = dispatcher.call('speedtest-network', { generation: 6, input: {} });
    await shutdown.arrived.promise; await dispatcher.close();
    assert.equal((await last).reason, 'stopped'); await shutdown.closed.promise;
  } finally { await dispatcher.close(); }
  assert(sampleDirs.length >= 8 && sampleDirs.every(dir => !fs.existsSync(dir)));
  assert.equal(fs.readFileSync(audit, 'utf8'), '', 'no external Node HTTP/DNS/socket attempts allowed');
  assert.equal(children.size, 0, 'all external engine children must have exited');
  console.log('SPEEDTEST_OK', JSON.stringify({ network, direct, manualStops, peaks, capped, closedGroup: 4, ordinaryDownloadBytes: regular.payload.length, generationIsolation: true, tempDirsRemoved: sampleDirs.length, results, seconds: (Date.now() - started) / 1000,
    externalNetworkAttempts: 0, networkGuard: 'Node parent/workers loopback only; external engines use loopback transfer guard, not OS isolation' }));
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => {
  for (const child of children) child.kill('SIGKILL');
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  try {
    assert.equal(fs.readFileSync(audit, 'utf8'), '', 'external network audit must remain empty even on failure');
  } finally { removeTemp(); clearTimeout(deadline); }
});
