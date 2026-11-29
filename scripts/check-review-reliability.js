'use strict';
// Real current-worktree IPC + native workers. Synthetic identity, loopback only, no GUI.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto'), assert = require('assert/strict');
const guard = path.join(__dirname, 'check-native-app.js');
require(guard); process.execArgv.push('--require', guard);
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'biodl-reliability-'));
process.env.BIODL_HEADLESS = '1'; process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log'); fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
const main = require('../main'), events = [], wakers = new Set(), batches = new Set();
const owner = { sender: { send(c, d) { events.push({ c, d }); for (const wake of wakers) wake(); } } };
const call = (c, p) => main.headlessHandlers[c](owner, p);
const wait = pred => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { wakers.delete(check); reject(Error('event timeout')); }, 20000);
  function check() { if (pred()) { clearTimeout(timer); wakers.delete(check); resolve(); } }
  wakers.add(check); check();
});
const data = Buffer.alloc(2 * 1024 * 1024, 82), held = []; let hits = 0, runtime, failures = 0;
const server = http.createServer((req, res) => {
  hits++; const body = req.url === '/right' ? Buffer.from('RIGHT') : data;
  const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = match ? +match[1] : 0, end = Math.min(body.length - 1, match?.[2] ? +match[2] : body.length - 1);
  res.writeHead(match ? 206 : 200, { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ETag: '"reliability1"', 'Content-Type': 'application/octet-stream', ...(match ? { 'Content-Range': `bytes ${start}-${end}/${body.length}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  if (req.url.startsWith('/slow') && end - start > 65536) { res.write(body.subarray(start, start + 32768)); held.push(() => { if (!res.destroyed) res.end(body.subarray(start + 32768, end + 1)); }); }
  else res.end(body.subarray(start, end + 1));
});
const watchdog = setTimeout(() => { console.error('RELIABILITY_TIMEOUT'); process.exit(2); }, 90000);
const run = async (name, test) => { try { await test(); console.log('PASS', name); } catch (error) { failures++; console.error('FAIL', name, error.stack); } };
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`, dest = path.join(temp, 'out'); fs.mkdirSync(dest);
  runtime = main.installLiteIdentityRuntime({ identityBaseUrl: 'https://identity.example.invalid/', entitlementEndpoint: 'https://identity.example.invalid/lite/status', authorizeSender: e => e === owner, request: async req => req.method === 'POST' ? { status: 200, data: { uid: 'review-user', token: crypto.randomBytes(24).toString('hex') } } : { status: 200, data: { accountId: 'review-user', product: 'lite', status: 'permanent', revision: 'review-r1', serverNow: new Date().toISOString(), expiresAt: null, validForMs: 300000 } } });
  await call('lite-identity-login', { username: 'synthetic', password: crypto.randomBytes(24).toString('hex') });
  assert.equal(Boolean((await call('get-settings')).deepIntegrityCheck), false);
  const start = files => { const p = call('start-download', { files, targetDir: dest, maxConcurrent: 2 }); batches.add(p); p.then(() => batches.delete(p), () => batches.delete(p)); return p; };
  const file = (route, id) => ({ name: route + '.bin', url: base + '/' + route, size: data.length, originalIndex: id, engine: 'native' });
  await run('same-size expected MD5 cannot accept WRONG; preserves original', async () => {
    fs.writeFileSync(path.join(dest, 'same.txt'), 'WRONG');
    const result = await start([{ name: 'same.txt', url: base + '/right', size: 5, md5: crypto.createHash('md5').update('RIGHT').digest('hex'), originalIndex: 100, engine: 'native' }]);
    const outcome = result.outcomes[0];
    if (outcome.status === 'completed') { assert.equal(fs.readFileSync(path.join(dest, 'same.txt'), 'utf8'), 'RIGHT'); assert.equal(outcome.verification.status, 'verified'); assert.equal(fs.readFileSync(outcome.backupPath, 'utf8'), 'WRONG'); }
    else { assert.equal(outcome.status, 'failed'); assert.equal(fs.readFileSync(path.join(dest, 'same.txt'), 'utf8'), 'WRONG'); }
  });
  await run('same-size without evidence conflicts, no request or overwrite', async () => {
    fs.writeFileSync(path.join(dest, 'unknown.txt'), 'WRONG'); const before = hits;
    const result = await start([{ name: 'unknown.txt', url: base + '/right', size: 5, originalIndex: 110, engine: 'native' }]);
    assert.equal(result.completed, 0); assert.equal(result.outcomes[0].status, 'failed');
    assert.match(result.outcomes[0].speed, /同名|冲突/); assert.equal(hits, before); assert.equal(fs.readFileSync(path.join(dest, 'unknown.txt'), 'utf8'), 'WRONG');
  });
  await run('matching expected MD5 skips without network even with deep check disabled', async () => {
    fs.writeFileSync(path.join(dest, 'matching.txt'), 'RIGHT'); const before = hits;
    const result = await start([{ name: 'matching.txt', url: base + '/right', size: 5, md5: crypto.createHash('md5').update('RIGHT').digest('hex'), originalIndex: 111, engine: 'native' }]);
    assert.equal(result.completed, 1); assert.equal(result.outcomes[0].verification.status, 'verified'); assert.equal(hits, before);
  });
  await run('queued pause releases ID while sibling remains; old batch cannot cancel or clean replacement', async () => {
    let settled = false;
    const batch = start([file('slow', 101), file('fast', 102), file('queued', 103)]).finally(() => { settled = true; });
    await wait(() => events.some(e => e.c === 'download-status' && e.d.index === 101 && e.d.status === 'downloading'));
    await call('pause-download', 103);
    await wait(() => events.some(e => e.c === 'download-status' && e.d.index === 103 && e.d.status === 'paused'));
    assert.equal(settled, false); assert.equal((await call('resume-download', 103)).resumed, false);
    // Keep replacement alive while old batch finalizes; same ID, same accepted task URL.
    const replacement = start([file('queued', 103)]);
    const result = await replacement; assert.equal(result.completed, 1);
    assert.equal(events.filter(e => e.c === 'download-status' && e.d.index === 103 && e.d.status === 'completed').length, 1);
    const marker = events.length;
    const next = start([file('slow-replacement', 103)]);
    await wait(() => events.slice(marker).some(e => e.c === 'download-progress' && e.d.index === 103 && e.d.receivedBytes > 0));
    await call('cancel-download', 101); await batch;
    await assert.rejects(start([file('duplicate', 103)]), /占用/);
    assert.equal((await call('pause-download', 103)).suspended, true, 'old finalizer must retain replacement control sender');
    assert.equal((await call('resume-download', 103)).resumed, true);
    await call('cancel-download', 103); const cancelled = await next; assert.equal(cancelled.outcomes[0].status, 'cancelled');
    const retry = await start([file('after-cancel', 103)]); assert.equal(retry.completed, 1);
  });
  await run('verbatim scheduler old cancel/finish and late sender cannot affect replacement', async () => {
    // Bounded VM timing seam complements real IPC above: deliberately invoke an
    // old cancel callback after reacceptance, including a late untagged status.
    const vm = require('vm'), source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
    const status = source.slice(source.indexOf('  const outcomes = new Map(), acceptedGenerations = new Map();'), source.indexOf('  const MAX_RETRIES = 4;'));
    const poolStart = source.indexOf('  // 开始并行执行队列池');
    const pool = source.slice(poolStart, source.indexOf("\nipcMain.handle('cancel-download'", poolStart)).replace(/\n\}\);\s*$/, '');
    const owners = new Map(), ids = new Set(), cancels = new Set(), paused = new Set(), cancelledIds = new Set(), native = new Map(), checks = new Map(), pending = new Set();
    const emitted = [], releases = new Map(); let replacementCancels = 0;
    const context = vm.createContext({ console, Promise, Map, Set, tailInstallation: null, tailGeneration: 0, installedTailEvidence: null, tailEvidenceGeneration: 0, transferLiveView: null, desktopTransferOwnership: null,
      transferStatusSenders: owners, ownedTransferIds: ids, pausedAxelFiles: paused, cancelledFiles: cancelledIds, pendingSourceFiles: pending,
      activeBatchCancels: cancels, activeNativeTransfers: native, activeIntegrityChecks: checks, activeAxelProcesses: new Map(), killProcess() { throw Error('unexpected kill'); },
      event: { sender: { send(c, d) { emitted.push({ c, d }); } } }, downloadSlots: { setLimit() {}, acquire: async () => () => {} },
      require: name => { assert.equal(name, './src/main/direct-source-policy'); return { acquireTransfer: async () => () => {} }; },
      downloadSingleFile: (file, id) => new Promise(resolve => releases.set(id, resolve)) });
    const startPool = vm.runInContext(`(function(files) { ${status}\nlet activeCount=0,fileIndexInQueue=0,cancelled=false;const maxConcurrentCount=2,batchIds=files.map(f=>f.originalIndex);for(const id of batchIds){ownedTransferIds.add(id);transferStatusSenders.set(id,sendStatus);}${pool}\n})`, context);
    const old = startPool([{ originalIndex: 1, name: 'first' }, { originalIndex: 2, name: 'sibling' }]);
    await new Promise(setImmediate); const oldCancel = [...cancels][0], oldSender = owners.get(1);
    releases.get(1)(); await new Promise(setImmediate); assert.equal(ids.has(1), false);
    const replacementSender = () => {}; owners.set(1, replacementSender); ids.add(1); paused.add(1);
    native.set(1, { cancel() { replacementCancels++; } }); checks.set(1, { cancel() { replacementCancels++; }, wake() { replacementCancels++; } });
    const before = emitted.length; oldSender({ index: 1, status: 'completed' }); assert.equal(emitted.length, before, 'late status suppressed without live-view');
    const cancellation = oldCancel(); assert.equal(replacementCancels, 0); assert.equal(paused.has(1), true); assert.equal(cancelledIds.has(1), false);
    releases.get(2)(); await old; await cancellation;
    assert.equal(owners.get(1), replacementSender); assert.equal(ids.has(1), true); assert.equal(paused.has(1), true);
  });
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
  console.log('EXTERNAL_NETWORK_ATTEMPTS 0'); process.exitCode = failures ? 1 : 0;
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const fn of main.headlessListeners['cancel-all-downloads-signal'] || []) fn(owner);
  held.forEach(release => release()); await Promise.allSettled([...batches]); runtime?.dispose();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); clearTimeout(watchdog);
  const resolved = fs.realpathSync(temp); assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir())); assert(path.basename(resolved).startsWith('biodl-reliability-'));
  fs.rmSync(resolved, { recursive: true }); console.log('TEMP_CLEANED');
});
