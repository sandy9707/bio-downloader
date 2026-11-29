'use strict';
// Actual main IPC and native transfers. Only the policy key is mapped to CNCB;
// every HTTP byte stays on loopback, with a separate temporary Lite profile.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), assert = require('assert/strict');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-source-lane-app-'));
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile'); process.env.BIODL_HEADLESS = '1';
require('./check-native-app');
let clockOffset = 0, throttles = 0, limitedStatus = 503;
const policy = require('../src/main/direct-source-policy'), acquire = policy.createTransferLane({ now: () => Date.now() + clockOffset });
let leases = 0, peak = 0, entered = 0;
policy.acquireTransfer = async (_url, cancelled, onWait) => {
  entered++;
  const release = await acquire('https://download2.cncb.ac.cn/fixture', cancelled, onWait);
  if (!release) return null;
  leases++; peak = Math.max(peak, leases);
  return () => { leases--; release(); };
};
let injectStoreFailure = false;
policy.acquireTransfer.configureStore = store => acquire.configureStore({ read: scope => store.read(scope), extend: (...args) => {
  if (injectStoreFailure) throw Object.assign(Error('injected cooldown ENOSPC'), { code: 'CNCB_COOLDOWN_STORE' });
  return store.extend(...args);
} });
const nativeModule = require('../src/main/native-download'), originalStart = nativeModule.startNativeDownload;
let delayCleanup = false, cancellationEntered = false, releaseCleanup;
const cleanupGate = new Promise(resolve => { releaseCleanup = resolve; });
nativeModule.startNativeDownload = (...args) => {
  if (args[0].url.includes('/limited-native-')) args[0] = { ...args[0], retryBudgetMs: 1 };
  const task = originalStart(...args);
  if (delayCleanup) {
    const originalCancel = task.cancel.bind(task);
    task.cancel = () => { cancellationEntered = true; return originalCancel(); };
    task.promise = task.promise.catch(async error => { await cleanupGate; throw error; });
  }
  return task;
};
policy.acquireTransfer.recordThrottle = (_url, error) => {
  const recorded = acquire.recordThrottle('https://download.cncb.ac.cn/fixture', error);
  if (recorded) throttles++;
  return recorded;
};
const guardModule = require('../src/main/bio-transfer-guard'), originalBioSource = guardModule.bioSource;
guardModule.bioSource = url => url.includes('/limited') ? url : originalBioSource(url);
const main = require('../main'), bytes = Buffer.alloc(256 * 1024 + 17, 79), events = [], requests = [];
main.eventBus.on('download-status', event => events.push(event));
let releaseBody, releaseDenied;
const gate = new Promise(resolve => { releaseBody = resolve; });
const deniedGate = new Promise(resolve => { releaseDenied = resolve; });
const sockets = new Set();
const server = http.createServer(async (req, res) => {
  requests.push(req.url);
  if (req.url.startsWith('/limited') && !(req.url.includes('transfer') && req.headers.range === 'bytes=0-0')) { res.writeHead(limitedStatus, { 'Retry-After': '60', 'Content-Length': 0 }); res.end(); return; }
  if (req.url === '/first') await gate;
  if (req.url === '/held-cancel') { res.on('error', () => {}); return; }
  if (req.url === '/denied') { await deniedGate; if (!res.destroyed) { res.writeHead(403); res.end(); } return; }
  if (res.destroyed) return;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
  res.writeHead(range ? 206 : 200, { ETag: '"source-lane-fixture"', 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}) });
  res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
const jobs = [];
async function until(check) {
  const limit = Date.now() + 5000;
  while (!check()) { if (Date.now() >= limit) throw Error('source lane fixture timeout'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const rejectedDir = path.join(temp, 'must-not-create');
  for (const originalIndex of [null, '1', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(main.callIpcHandler('start-download', { files: [{ name: 'bad.bin', url: base + '/bad-id', originalIndex }], targetDir: rejectedDir }), /非负安全整数/);
  }
  await assert.rejects(main.callIpcHandler('start-download', { files: [1, 2].map(() => ({ name: 'bad.bin', url: base + '/bad-id', originalIndex: 999 })), targetDir: rejectedDir }), /不能重复/);
  assert(!fs.existsSync(rejectedDir)); assert(!requests.includes('/bad-id'));
  function submit(name, originalIndex) {
    const job = main.callIpcHandler('start-download', { files: [{ name: name + '.bin', url: base + '/' + name, size: bytes.length, engine: 'native', originalIndex }], targetDir: path.join(temp, 'files'), maxConcurrent: 3 });
    jobs.push(job); return job;
  }
  submit('first', 101); await until(() => requests.includes('/first'));
  submit('cancelled', 102); submit('last', 103);
  await until(() => entered === 3);
  await main.callIpcHandler('cancel-download', 102);
  await until(() => events.some(event => event.index === 102 && event.status === 'cancelled'));
  assert.deepEqual([...new Set(requests)], ['/first'], 'waiting cross-batch tasks must not probe before a lease');
  assert.equal(leases, 1);
  releaseBody(); await Promise.all(jobs);
  assert.equal(peak, 1); assert.equal(leases, 0);
  for (const index of [101, 103]) assert(events.some(event => event.index === index && event.status === 'completed'));
  for (const name of ['first', 'last']) assert.deepEqual(fs.readFileSync(path.join(temp, 'files', name + '.bin')), bytes);
  assert(!requests.includes('/cancelled')); assert(!fs.existsSync(path.join(temp, 'files', 'cancelled.bin')));
  submit('denied', 104); await until(() => requests.includes('/denied'));
  submit('after-failure', 105); await until(() => entered === 5);
  assert(!requests.includes('/after-failure'), 'next batch must actually wait behind blocked failing transfer');
  assert.equal(leases, 1);
  releaseDenied(); const results = await Promise.all(jobs);
  assert.equal(results[3].completed, 0, 'HTTP failure is not counted as completion');
  assert(events.some(event => event.index === 104 && event.status === 'failed'));
  assert(events.some(event => event.index === 105 && event.status === 'completed'));
  assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'after-failure.bin')), bytes);
  assert.equal(peak, 1); assert.equal(leases, 0, 'failed task releases the source lane');
  submit('held-cancel', 106); await until(() => requests.includes('/held-cancel'));
  submit('waiting-cancel-all', 107); await until(() => entered === 7);
  await main.callIpcHandler('cancel-download'); await Promise.all(jobs);
  await until(() => events.some(event => event.index === 107 && event.status === 'cancelled'));
  assert(!requests.includes('/waiting-cancel-all'), 'cancel all must include lease waiters');
  await until(() => leases === 0);
  const queuedBatch = main.callIpcHandler('start-download', {
    files: ['held-cancel', 'unallocated'].map((name, i) => ({ name: 'signal-' + name + '.bin', url: base + '/' + name, size: bytes.length, engine: 'native', originalIndex: 108 + i })),
    targetDir: path.join(temp, 'files'), maxConcurrent: 1
  }); jobs.push(queuedBatch);
  const previousHeld = requests.filter(url => url === '/held-cancel').length;
  await until(() => requests.filter(url => url === '/held-cancel').length > previousHeld);
  main.sendIpcSignal('cancel-all-downloads-signal');
  const cancelledBatch = await queuedBatch;
  assert.equal(cancelledBatch.cancelled, true);
  assert.equal(leases, 0, 'batch confirmation waits for lease finalizers');
  assert.equal(cancelledBatch.completed, 0);
  assert.equal(cancelledBatch.outcomes.filter(item => item.status === 'cancelled').length, 2);
  await until(() => leases === 0);
  assert(!requests.includes('/unallocated'), 'signal must cancel unallocated original pool tasks');
  await submit('after-signal', 110);
  assert(events.some(event => event.index === 110 && event.status === 'completed'));
  assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'after-signal.bin')), bytes);
  assert.equal(leases, 0); assert.equal(peak, 1);
  const heldCount = requests.filter(url => url === '/held-cancel').length;
  submit('held-cancel', 111); await until(() => requests.filter(url => url === '/held-cancel').length > heldCount);
  const pausedJob = submit('paused-waiter', 112); await until(() => entered === 11);
  await main.callIpcHandler('pause-download', 112); await pausedJob;
  assert(events.some(event => event.index === 112 && event.status === 'paused'));
  assert(!requests.includes('/paused-waiter'), 'paused lease waiter must never probe');
  await main.callIpcHandler('cancel-download', 111); await Promise.all(jobs);
  assert.equal((await main.callIpcHandler('resume-download', 112)).resumed, false);
  await submit('paused-waiter', 112);
  assert(events.some(event => event.index === 112 && event.status === 'completed'));
  assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'paused-waiter.bin')), bytes);
  assert.equal(leases, 0);
  const beforeInvokeHeld = requests.filter(url => url === '/held-cancel').length;
  const invokeBatch = main.callIpcHandler('start-download', {
    files: ['held-cancel', 'invoke-unallocated'].map((name, i) => ({ name: 'invoke-' + name + '.bin', url: base + '/' + name, size: bytes.length, engine: 'native', originalIndex: 113 + i })),
    targetDir: path.join(temp, 'files'), maxConcurrent: 1
  }); jobs.push(invokeBatch);
  await until(() => requests.filter(url => url === '/held-cancel').length > beforeInvokeHeld);
  await assert.rejects(main.callIpcHandler('start-download', { files: [{ name: 'duplicate.bin', url: base + '/duplicate', size: bytes.length, originalIndex: 113, engine: 'native' }], targetDir: path.join(temp, 'files') }), /编号已被/);
  assert(!requests.includes('/duplicate'));
  await main.callIpcHandler('cancel-download');
  assert.equal((await invokeBatch).cancelled, true);
  await until(() => leases === 0);
  assert(!requests.includes('/invoke-unallocated'), 'invoke cancel-all must stop the unallocated queue too');
  await submit('reused-id', 113);
  assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'reused-id.bin')), bytes);
  const implicit = await Promise.all(['implicit-a', 'implicit-b'].map(name => submit(name, undefined)));
  assert.notEqual(implicit[0].outcomes[0].index, implicit[1].outcomes[0].index);
  for (const result of implicit) assert.equal(result.completed, 1);
  const beforeRace = requests.filter(url => url === '/held-cancel').length;
  delayCleanup = true; submit('held-cancel', 120);
  await until(() => requests.filter(url => url === '/held-cancel').length > beforeRace);
  let cancelReturned = false;
  const oldCancel = main.callIpcHandler('cancel-download').then(() => { cancelReturned = true; });
  await until(() => cancellationEntered);
  delayCleanup = false;
  const beforeNewEntry = entered;
  const newBatch = submit('during-cancellation', 121);
  await until(() => entered === beforeNewEntry + 1);
  assert.equal(cancelReturned, false, 'cancel waits for old main finalizer, not just worker stop');
  assert(!requests.includes('/during-cancellation'), 'new batch waits for old lease cleanup');
  releaseCleanup(); await oldCancel; await newBatch;
  assert(events.some(event => event.index === 121 && event.status === 'completed'));
  assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'during-cancellation.bin')), bytes);
  assert.equal(leases, 0);
  const mixed = main.callIpcHandler('start-download', {
    files: ['early-completed', 'held-cancel'].map((name, i) => ({ name: 'mixed-' + name + '.bin', url: base + '/' + name, size: bytes.length, engine: 'native', originalIndex: 130 + i })),
    targetDir: path.join(temp, 'files'), maxConcurrent: 1
  }); jobs.push(mixed);
  await until(() => events.some(event => event.index === 130 && event.status === 'completed'));
  await until(() => events.some(event => event.index === 131 && event.status === 'downloading'));
  await main.callIpcHandler('cancel-download');
  assert.equal((await mixed).completed, 1);
  await submit('completed-id-reused', 130);
  assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'completed-id-reused.bin')), bytes);
  assert.equal(leases, 0);
  for (const status of [503, 429]) for (const phase of ['prepare', 'transfer', 'native']) {
  limitedStatus = status;
  const route = '/limited-' + phase + '-' + status;
  const beforeLimited = requests.filter(url => url === route).length, beforeThrottles = throttles;
  const limited = main.callIpcHandler('start-download', { files: [{ name: route.slice(1) + '.bin', url: base + route, size: bytes.length, engine: phase === 'native' ? 'native' : 'aria2', originalIndex: 140 }], targetDir: path.join(temp, 'files') }); jobs.push(limited);
  assert.equal((await limited).completed, 0); assert.equal(throttles - beforeThrottles, 1);
  assert.equal(requests.filter(url => url === route).length - beforeLimited, phase === 'transfer' ? 2 : 1);
  const beforeCooldown = entered;
  const afterName = 'after-cooldown-' + phase + status, cancelName = 'cancel-cooldown-' + phase + status;
  const afterCooldown = submit(afterName, 141); submit(cancelName, 142);
  await until(() => entered === beforeCooldown + 2);
  const notice = events.filter(event => event.index === 141 && event.fileName === afterName + '.bin' && event.phase === 'source-cooldown');
  assert.equal(notice.length, 1); assert.equal(notice[0].status, 'waiting'); assert(notice[0].retryAt > Date.now());
  await main.callIpcHandler('cancel-download', 142);
  await until(() => events.some(event => event.index === 142 && event.fileName === cancelName + '.bin' && event.status === 'cancelled'));
  assert(!requests.includes('/' + afterName)); assert(!requests.includes('/' + cancelName));
  clockOffset += 60001;
  assert.equal((await afterCooldown).completed, 1);
  assert.deepEqual(fs.readFileSync(path.join(temp, 'files', afterName + '.bin')), bytes);
  assert.equal(leases, 0);
  }
  const cooldownFile = path.join(temp, 'profile', 'cncb-cooldowns.json');
  if (process.env.BIODL_TEST_COOLDOWN_WRITE_FAILURE === '1') {
    await main.callIpcHandler('save-settings', { loggingEnabled: true });
    injectStoreFailure = true;
    const failed = await main.callIpcHandler('start-download', { files: [{ name: 'write-failure.bin', url: base + '/limited-prepare-503', size: bytes.length, engine: 'aria2', originalIndex: 151 }], targetDir: path.join(temp, 'files') });
    assert.equal(failed.completed, 0); assert.equal(failed.outcomes.length, 1);
    const outcome = failed.outcomes[0];
    assert.equal(outcome.status, 'failed'); assert.equal(outcome.errorCode, 'CNCB_COOLDOWN_STORE');
    assert.equal(outcome.savePath, path.join(temp, 'files', 'write-failure.bin'));
    assert.equal(outcome.engine, 'aria2'); assert.equal(outcome.verification.status, 'failed');
    const logs = fs.readdirSync(path.join(temp, 'profile', 'download_logs')).map(name => fs.readFileSync(path.join(temp, 'profile', 'download_logs', name), 'utf8')).join('\n');
    assert(logs.includes('cooldown-persistence-failed')); assert(logs.includes('task-failed')); assert(logs.includes('task-result'));
    assert.equal(leases, 0); console.log('CNCB_WRITE_FAILURE_OK: prepare 503 plus store failure retains full outcome, source diagnostic and task logs.'); return;
  }
  fs.writeFileSync(cooldownFile, '{corrupt');
  const brokenStore = await submit('broken-store', 150);
  assert.equal(brokenStore.completed, 0);
  assert.equal(brokenStore.outcomes.length, 1);
  assert.equal(brokenStore.outcomes[0].status, 'failed');
  assert.equal(brokenStore.outcomes[0].errorCode, 'CNCB_COOLDOWN_STORE');
  assert(!requests.includes('/broken-store'));
  assert.equal(fs.readFileSync(cooldownFile, 'utf8'), '{corrupt');
  assert.equal(leases, 0);
  console.log('SOURCE_LANE_APP_OK: cross-batch actual bytes, one lease, cancelled waiter no probe, failure releases lane and next completes.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  releaseBody(); releaseDenied(); releaseCleanup(); await main.callIpcHandler('cancel-download'); await Promise.allSettled(jobs);
  for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve));
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-source-lane-app-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
