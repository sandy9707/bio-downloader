'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
require('./check-native-app'); // Reject accidental external requests before loading main.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-web-detached-'));
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile'); process.env.BIODL_HEADLESS = '1';
const historyFailure = process.env.BIODL_TEST_HISTORY_WRITE_FAILURE === '1';
const storeModule = require('../src/main/transfers-store'), originalCreateStore = storeModule.createTransfersStore;
let failHistoryWrite = false;
storeModule.createTransfersStore = (...args) => {
  const store = originalCreateStore(...args);
  // Both trusted internal writes and client-boundary commits share the injected
  // disk failure; saveClient must not silently evade this persistence scenario.
  for (const method of ['save', 'saveClient']) {
    const save = store[method].bind(store);
    store[method] = (...input) => { if (failHistoryWrite) throw Object.assign(Error('injected history ENOSPC'), { code: 'ENOSPC' }); return save(...input); };
  }
  return store;
};
let failRegistration = false;
const liveModule = require('../src/main/transfer-live-view'), createLive = liveModule.createTransferLiveView;
liveModule.createTransferLiveView = (...args) => {
  const view = createLive(...args), validate = view.validateRegistration;
  view.validateRegistration = task => { if (failRegistration) throw Error('injected registration preflight failure'); return validate(task); };
  return view;
};
const main = require('../main'), { BiodlServer } = require('../packages/cli/server');
const bytes = Buffer.alloc(262144, 73); let releaseBody, bodyEntered, denyRetry = false;
const bodyGate = new Promise(resolve => { releaseBody = resolve; });
const entered = new Promise(resolve => { bodyEntered = resolve; });
let enterPause, releasePause;
const pauseEntered = new Promise(resolve => { enterPause = resolve; });
const pauseGate = new Promise(resolve => { releasePause = resolve; });
const origin = http.createServer(async (req, res) => {
  if (denyRetry) { res.writeHead(403, { 'Content-Length': 0 }); res.end(); return; }
  const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  if (!match) {
    res.writeHead(200, { ETag: '"detached-v1"', 'Content-Length': bytes.length, 'Accept-Ranges': 'bytes' });
    res.end(req.method === 'HEAD' ? undefined : bytes); return;
  }
  const start = +match[1], end = +match[2];
  res.writeHead(206, { ETag: '"detached-v1"', 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${bytes.length}` });
  if (end > start) { bodyEntered(); await bodyGate; if (req.url === '/pause-replacement') { enterPause(); await pauseGate; } }
  res.end(bytes.subarray(start, end + 1));
});
const web = new BiodlServer({ host: '127.0.0.1', port: 0 });
const sseAbort = new AbortController(), postAbort = new AbortController(), reconnectAbort = new AbortController(); let timer, terminalListener;
const statusListenersBefore = main.eventBus.listenerCount('download-status');
(async () => {
  await main.callIpcHandler('save-settings', { defaultDir: path.join(temp, 'files') });
  await main.callIpcHandler('save-transfers-history', { completed: [{ name: 'prior-history.bin' }], failed: [], active: [] });
  await main.callIpcHandler('save-transfers-history', { failed: [{ name: 'prior-failure.bin' }] });
  const partial = await main.callIpcHandler('get-transfers-history');
  assert.equal(partial.completed[0].name, 'prior-history.bin'); assert.equal(partial.failed[0].name, 'prior-failure.bin');
  const priorBytes = fs.readFileSync(path.join(temp, 'profile', 'transfers.json'));
  for (const bad of [null, [], { active: null }]) {
    await assert.rejects(main.callIpcHandler('save-transfers-history', bad), /Invalid transfer history/);
    assert.deepEqual(fs.readFileSync(path.join(temp, 'profile', 'transfers.json')), priorBytes);
  }
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve)); await web.start();
  const base = `http://127.0.0.1:${web.server.address().port}`;
  const rpc = async payload => fetch(base + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'save-transfers-history', payload }) });
  const protectedBytes = fs.readFileSync(path.join(temp, 'profile', 'transfers.json'));
  const missingVersion = await rpc({ completed: [] }); assert.equal(missingVersion.status, 409);
  assert.equal((await missingVersion.json()).code, 'TRANSFER_HISTORY_CONFLICT');
  const staleVersion = await rpc({ completed: [], expectedRevision: 'stale' }); assert.equal(staleVersion.status, 409);
  assert.equal((await staleVersion.json()).code, 'TRANSFER_HISTORY_CONFLICT');
  assert.deepEqual(fs.readFileSync(path.join(temp, 'profile', 'transfers.json')), protectedBytes);
  const stream = await fetch(base + '/api/events', { signal: sseAbort.signal });
  const reader = stream.body.getReader(); await reader.read();
  const terminal = new Promise(resolve => {
    terminalListener = event => { if (event.index === 910 && ['completed', 'failed', 'cancelled'].includes(event.status)) resolve(event); };
    main.eventBus.on('download-status', terminalListener);
  });
  const post = fetch(base + '/api/ipc', { method: 'POST', signal: postAbort.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'start-download', payload: { files: [{ name: 'detached.bin', url: `http://127.0.0.1:${origin.address().port}/file`, size: bytes.length, engine: 'native', originalIndex: 910 }], targetDir: path.join(temp, 'files') } }) }).then(response => response.json()).catch(error => error);
  await Promise.race([entered, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('body never started')), 3000); })]); clearTimeout(timer);
  await main.callIpcHandler('save-transfers-history', { completed: [], failed: [], active: [{ originalIndex: 910, name: 'detached.bin', url: `http://127.0.0.1:${origin.address().port}/file`, status: 'downloading', engine: 'native', targetDir: path.join(temp, 'files'), size: bytes.length }] });
  sseAbort.abort(); postAbort.abort(); await post;
  // Observe actual server-side event-stream removal rather than just client.abort().
  for (let i = 0; i < 100 && web.sseClients.size; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(web.sseClients.size, 0);
  const reopened = await fetch(base + '/api/events', { signal: reconnectAbort.signal });
  const reopenedReader = reopened.body.getReader(); await reopenedReader.read();
  assert.equal(web.sseClients.size, 1);
  const observedCompletion = (async () => {
    let text = '';
    while (true) {
      const packet = await reopenedReader.read();
      if (packet.done) throw Error('reconnected SSE ended before original task completion');
      text += Buffer.from(packet.value).toString('utf8');
      for (const block of text.split('\n\n').slice(0, -1)) {
        if (!block.startsWith('event: download-status\n')) continue;
        const data = JSON.parse(block.slice(block.indexOf('data: ') + 6));
        if (data.index === 910 && data.status === 'completed') return data;
      }
      const boundary = text.lastIndexOf('\n\n');
      if (boundary !== -1) text = text.slice(boundary + 2);
    }
  })();
  const beforeHistory = fs.readFileSync(path.join(temp, 'profile', 'transfers.json'));
  failHistoryWrite = historyFailure;
  releaseBody();
  const outcome = await Promise.race([terminal, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('detached transfer did not finish')), 5000); })]); clearTimeout(timer);
  assert.equal(outcome.status, 'completed'); assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'detached.bin')), bytes);
  const resumedEvent = await Promise.race([observedCompletion, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('reconnected SSE missed terminal event')), 3000); })]); clearTimeout(timer);
  assert.equal(resumedEvent.fileName, 'detached.bin');
  const saved = await main.callIpcHandler('get-transfers-history');
  assert(!saved.active.some(item => item.originalIndex === 910));
  assert(saved.completed.some(item => item.name === 'detached.bin' && item.originalIndex === 910));
  const independentStore = require('../src/main/transfers-store').createTransfersStore(path.join(temp, 'profile', 'transfers.json'));
  const durable = independentStore.read();
  if (historyFailure) {
    assert.match(outcome.historySaveError, /未能保存/); assert.equal(resumedEvent.historySaveError, outcome.historySaveError);
    assert.deepEqual(fs.readFileSync(path.join(temp, 'profile', 'transfers.json')), beforeHistory);
    assert(durable.active.some(item => item.originalIndex === 910));
    console.log('WEB_HISTORY_WRITE_FAILURE_OK: completed bytes retained, persistence warning sent, previous readable history unchanged.');
  } else {
    assert(!durable.active.some(item => item.originalIndex === 910));
    assert(durable.completed.some(item => item.originalIndex === 910 && item.savePath === path.join(temp, 'files', 'detached.bin')));
    const stale = JSON.parse(beforeHistory.toString());
    await main.callIpcHandler('save-transfers-history', stale);
    const afterStale = independentStore.read();
    assert(!afterStale.active.some(item => item.originalIndex === 910));
    assert.equal(afterStale.completed.filter(item => item.originalIndex === 910).length, 1);
    console.log('WEB_STALE_SAVE_OVERLAY_OK: delayed browser snapshot cannot replace original-pool terminal result.');
    const ack = afterStale.completed.find(item => item.originalIndex === 910);
    const protectedFile = path.join(temp, 'files', 'detached.bin');
    const refusedDelete = await main.callIpcHandler('delete-transfer-file', protectedFile);
    assert.equal(refusedDelete.success, false); assert.equal(refusedDelete.code, 'TRANSFER_FILE_REFERENCED');
    assert.deepEqual(fs.readFileSync(protectedFile), bytes);
    for (const kind of ['symlink', 'hardlink']) {
      const alias = path.join(temp, 'files', kind + '-alias.bin');
      if (kind === 'symlink') fs.symlinkSync(protectedFile, alias); else fs.linkSync(protectedFile, alias);
      const rejected = await main.callIpcHandler('delete-transfer-file', alias);
      assert.equal(rejected.code, 'TRANSFER_FILE_REFERENCED');
      assert(fs.existsSync(alias)); assert.deepEqual(fs.readFileSync(protectedFile), bytes);
    }
    console.log('WEB_ALIAS_DELETE_GUARD_OK: real main refuses symlink and hardlink alias deletion while completed reference exists.');
    await assert.rejects(main.callIpcHandler('save-transfers-history', { removeTerminals: [ack], expectedRevision: 'stale' }), error => error.code === 'TRANSFER_HISTORY_CONFLICT');
    failHistoryWrite = true;
    await assert.rejects(main.callIpcHandler('save-transfers-history', { removeTerminals: [ack], expectedRevision: afterStale.revision }), /ENOSPC/);
    assert((await main.callIpcHandler('get-transfers-history')).completed.some(item => item.liveToken === ack.liveToken));
    failHistoryWrite = false;
    await main.callIpcHandler('save-transfers-history', { removeTerminals: [ack], expectedRevision: afterStale.revision });
    assert(!(await main.callIpcHandler('get-transfers-history')).completed.some(item => item.liveToken === ack.liveToken));
    assert(!independentStore.read().completed.some(item => item.liveToken === ack.liveToken));
    const allowedDelete = await main.callIpcHandler('delete-transfer-file', protectedFile);
    assert.equal(allowedDelete.success, true); assert.equal(fs.existsSync(protectedFile), false);
    console.log('WEB_REFERENCED_FILE_DELETE_GUARD_OK: completed reference blocks deletion until acknowledged removal.');
    console.log('WEB_EXPLICIT_TERMINAL_REMOVE_OK: revision and acknowledgement checked, write failure preserves projection, successful removal durable.');
    const retryUrl = `http://127.0.0.1:${origin.address().port}/file`;
    await main.callIpcHandler('start-download', { files: [{ originalIndex: 920, name: 'retry.bin', url: retryUrl, size: bytes.length, engine: 'native' }], targetDir: path.join(temp, 'files') });
    const old = (await main.callIpcHandler('get-transfers-history')).completed.find(item => item.originalIndex === 920);
    const beforePreflight = fs.readFileSync(path.join(temp, 'profile', 'transfers.json'));
    failRegistration = true;
    await assert.rejects(main.callIpcHandler('start-download', { files: [{ originalIndex: 921, name: 'retry.bin', url: retryUrl, size: bytes.length, engine: 'native', replacesTerminal: old }], targetDir: path.join(temp, 'files') }), /registration preflight failure/);
    failRegistration = false;
    assert.deepEqual(fs.readFileSync(path.join(temp, 'profile', 'transfers.json')), beforePreflight);
    assert((await main.callIpcHandler('get-transfers-history')).completed.some(item => item.liveToken === old.liveToken));
    console.log('WEB_REPLACEMENT_PREFLIGHT_FAILURE_OK: old terminal and exact disk bytes survive rejected registration.');
    failHistoryWrite = true;
    await assert.rejects(main.callIpcHandler('start-download', { files: [{ originalIndex: 921, name: 'retry.bin', url: retryUrl, size: bytes.length, engine: 'native', replacesTerminal: old }], targetDir: path.join(temp, 'files') }), /ENOSPC/);
    assert((await main.callIpcHandler('get-transfers-history')).completed.some(item => item.liveToken === old.liveToken));
    failHistoryWrite = false;
    const retried = await main.callIpcHandler('start-download', { files: [{ originalIndex: 921, name: 'retry.bin', url: retryUrl, size: bytes.length, engine: 'native', replacesTerminal: old }], targetDir: path.join(temp, 'files') });
    assert.equal(retried.completed, 1);
    const afterRetry = await main.callIpcHandler('get-transfers-history');
    assert(!afterRetry.completed.some(item => item.liveToken === old.liveToken));
    assert.equal(afterRetry.completed.find(item => item.originalIndex === 921).replacesTerminal, undefined);
    assert.equal(independentStore.read().completed.find(item => item.originalIndex === 921).replacesTerminal, undefined);
    assert.equal(afterRetry.completed.filter(item => item.name === 'retry.bin').length, 1);
    console.log('WEB_EXPLICIT_REPLACEMENT_OK: accepted replacement retires old token; persistence failure preserves old record.');
    denyRetry = true;
    const failed = await main.callIpcHandler('start-download', { files: [{ originalIndex: 930, name: 'failed-retry.bin', url: retryUrl, size: bytes.length, engine: 'native' }], targetDir: path.join(temp, 'files') });
    assert.equal(failed.completed, 0);
    const failedAck = (await main.callIpcHandler('get-transfers-history')).failed.find(item => item.originalIndex === 930);
    assert(failedAck?.liveToken); denyRetry = false;
    const success = await main.callIpcHandler('start-download', { files: [{ originalIndex: 931, name: 'failed-retry.bin', url: retryUrl, size: bytes.length, engine: 'native', replacesTerminal: failedAck }], targetDir: path.join(temp, 'files') });
    assert.equal(success.completed, 1);
    const finalHistory = independentStore.read();
    assert(!finalHistory.failed.some(item => item.liveToken === failedAck.liveToken));
    assert.equal(finalHistory.completed.filter(item => item.name === 'failed-retry.bin').length, 1);
    assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'failed-retry.bin')), bytes);
    console.log('WEB_FAILED_RETRY_RETIRE_OK: real 403 then success retires old failed token on disk and read projection.');
    const replaced = finalHistory.completed.find(item => item.originalIndex === 931);
    const pending = main.callIpcHandler('start-download', { files: [{ originalIndex: 940, name: 'paused-replacement.bin', url: `http://127.0.0.1:${origin.address().port}/pause-replacement`, size: bytes.length, engine: 'native', replacesTerminal: replaced }], targetDir: path.join(temp, 'files') });
    await pauseEntered;
    const pausedResult = await main.callIpcHandler('pause-download', 940); assert.equal(pausedResult.success, true);
    const paused = (await main.callIpcHandler('get-transfers-history')).active.find(item => item.originalIndex === 940);
    assert.equal(paused.status, 'paused'); assert.equal(paused.replacesTerminal, undefined);
    assert.equal(independentStore.read().active.find(item => item.originalIndex === 940).status, 'paused');
    releasePause();
    const wake = await main.callIpcHandler('resume-download', 940); assert.equal(wake.resumed, true);
    assert.equal((await pending).completed, 1);
    const resumed = await main.callIpcHandler('start-download', { files: [paused], targetDir: path.join(temp, 'files') });
    assert.equal(resumed.completed, 1);
    const restored = await main.callIpcHandler('get-transfers-history');
    assert(!restored.completed.some(item => item.liveToken === replaced.liveToken));
    assert.deepEqual(fs.readFileSync(path.join(temp, 'files', 'paused-replacement.bin')), bytes);
    console.log('WEB_REPLACEMENT_PAUSE_RESUME_OK: original native pauses/resumes in place; live projection snapshot resubmits after completion without consumed acknowledgement.');
  }
  if (!historyFailure) console.log('WEB_DETACHED_DURABLE_RESULT_OK: original-pool completion is saved in original store without renderer.');
  await reopenedReader.cancel();
  assert.equal((await fetch(base + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'get-settings' }) })).status, 200);
  console.log('WEB_DETACHED_DOWNLOAD_OK: real SSE and start RPC disconnect do not cancel original native task; complete bytes and reconnect pass (HTTP client, not browser close).');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  clearTimeout(timer); releaseBody(); releasePause(); sseAbort.abort(); postAbort.abort(); reconnectAbort.abort();
  if (terminalListener) main.eventBus.removeListener('download-status', terminalListener);
  await main.callIpcHandler('cancel-download'); await web.stop();
  assert.equal(main.eventBus.listenerCount('download-status'), statusListenersBefore, 'test and Web forwarding listeners are removed');
  origin.closeAllConnections(); await new Promise(resolve => origin.close(resolve));
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-web-detached-')); fs.rmSync(absolute, { recursive: true, force: true });
});
