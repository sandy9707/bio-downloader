'use strict';
// Offline original-main IPC shim. Electron executes the verbatim history block;
// headless additionally boots real main with an isolated profile. No tail runner.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');
require('./check-native-app'); // External network denied before main is loaded.
const { createTransfersStore } = require('../src/main/transfers-store');
const { createTransferLiveView } = require('../src/main/transfer-live-view');
const mainPath = path.join(__dirname, '../main.js'), source = fs.readFileSync(mainPath, 'utf8');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-evidence-policy-'));
const failures = [];
const plain = value => JSON.parse(JSON.stringify(value));
function slice(start, end) {
  const begin = source.indexOf(start), finish = source.indexOf(end, begin + start.length);
  assert(begin >= 0 && finish > begin && source.indexOf(start, begin + 1) === -1, 'Original main boundaries changed');
  return source.slice(begin, finish);
}
const row = { originalIndex: 71, name: 'offline.bin', url: 'https://example.invalid/no-network', targetDir: '/isolated', status: 'failed', liveToken: 'host-generation', legacy: { keep: [1, 2] }, verification: { status: 'failed', reason: 'existing', other: { keep: true } } };
const evidence = { schema: 1, task: { id: 71, token: 'host-generation' }, sidecar: { digest: 'trusted-host-only' } };
async function check(label, test) {
  try { await test(); console.log('PASS ' + label); }
  catch (error) { failures.push(label + ': ' + error.message); console.error('FAIL ' + label + ': ' + error.message); }
}
function shim(mode) {
  const directory = path.join(root, mode), handlers = {}, listeners = {};
  const context = vm.createContext({ require: createRequire(mainPath), path, isElectron: mode === 'electron', app: { getPath: () => directory }, ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on: (name, fn) => { listeners[name] = fn; } } });
  vm.runInContext(slice('const TRANSFERS_FILE =', '// ==========================================\n// 【文件路径管理】'), context, { filename: mainPath + ':history-shim', timeout: 1000 });
  return { context, store: createTransfersStore(path.join(directory, 'transfers.json')), call: (name, data) => handlers[name]({}, data), flush(data) { const event = {}; listeners['flush-transfers-history'](event, data); return event.returnValue; } };
}
async function cases(host, label) {
  await check(label + ' forged field stripped; ordinary verification/legacy retained; input unchanged', () => {
    const data = { failed: [{ ...plain(row), verification: { ...plain(row.verification), tailEvidence: plain(evidence) } }], extraction: [{ verification: { tailEvidence: plain(evidence), reason: 'legacy' }, custom: ['keep'] }] };
    const before = plain(data);
    host.call('save-transfers-history', data);
    const saved = host.store.read();
    assert.equal(Object.hasOwn(saved.failed[0].verification, 'tailEvidence'), false);
    assert.deepEqual(saved.failed[0].verification, row.verification);
    assert.deepEqual(saved.failed[0].legacy, row.legacy);
    assert.equal(Object.hasOwn(saved.extraction[0].verification, 'tailEvidence'), false);
    assert.equal(saved.extraction[0].verification.reason, 'legacy');
    assert.deepEqual(data, before);
  });
  await check(label + ' ordinary history and flush compatible', () => {
    host.call('save-transfers-history', { failed: [plain(row)], extraction: [] });
    const result = host.flush({ completed: [{ name: 'ordinary', verification: { reason: 'kept' } }] });
    assert.equal(result.success, true);
    assert.equal(host.store.read().completed[0].verification.reason, 'kept');
  });
  // This is an explicit trusted-store fixture, not evidence issued by the client.
  host.store.save({ active: [], completed: [], failed: [{ ...plain(row), verification: { ...plain(row.verification), tailEvidence: plain(evidence) } }], extraction: [] });
  for (const mutation of ['delete', 'copy', 'change', 'same-id-new-token', 'same-token-new-id', 'remove-verification', 'terminal-removal']) {
    await check(label + ' seeded host evidence protected: ' + mutation, () => {
      host.store.save({ active: [], completed: [], failed: [{ ...plain(row), verification: { ...plain(row.verification), tailEvidence: plain(evidence) } }], extraction: [] });
      const current = host.store.read(), input = plain(current), before = fs.readFileSync(path.join(root, label, 'transfers.json'), 'utf8');
      input.expectedRevision = current.revision;
      if (mutation === 'delete') input.failed = [];
      if (mutation === 'copy') input.failed.push({ ...plain(input.failed[0]), originalIndex: 72 });
      if (mutation === 'change') input.failed[0].verification.tailEvidence.sidecar.digest = 'client-change';
      if (mutation === 'same-id-new-token') input.failed[0].liveToken = 'different-generation';
      if (mutation === 'same-token-new-id') input.failed[0].originalIndex = 72;
      if (mutation === 'remove-verification') delete input.failed[0].verification;
      if (mutation === 'terminal-removal') input.removeTerminals = [plain(input.failed[0])];
      let rejected = false;
      try { host.call('save-transfers-history', input); } catch (_) { rejected = true; }
      if (!rejected) assert.deepEqual(plain(host.call('get-transfers-history')), plain(current), 'must preserve complete host projection or reject');
      assert.equal(fs.readFileSync(path.join(root, label, 'transfers.json'), 'utf8'), before, 'host evidence/status/revision bytes changed');
      const flushed = host.flush(input);
      assert.equal(flushed.success, false, 'flush must also fail closed');
      assert.equal(fs.readFileSync(path.join(root, label, 'transfers.json'), 'utf8'), before);
    });
  }
}
(async () => {
  for (const mode of ['electron', 'headless']) await cases(shim(mode), mode);
  await check('headless original sendStatus retains future trusted evidence and terminal state', () => {
    const directory = path.join(root, 'status'), store = createTransfersStore(path.join(directory, 'transfers.json')), view = createTransferLiveView(), events = [];
    view.register(row);
    // Default-uninstalled runtime lexical context only. Actual installed runtime
    // and late result fences are exercised by check-main-tail-evidence.js.
    // Default headless has no desktop ownership installation.
    const context = vm.createContext({ desktopTransferOwnership: null, installedTailEvidence: null, tailInstallation: null, tailEvidenceGeneration: 0, tailGeneration: 0, cancelledFiles: new Set(), transferLiveView: view, transfersStore: store, event: { sender: { send: (_, data) => events.push(data) } } });
    vm.runInContext(slice('  const outcomes = new Map(), acceptedGenerations = new Map();', '  const MAX_RETRIES = 4;') + '\nacceptedGenerations.set(71, transferLiveView.get(71).liveToken);', context);
    context.payload = { index: 71, status: 'failed', verification: { reason: 'host', tailEvidence: plain(evidence) } };
    vm.runInContext('sendStatus(payload)', context);
    assert.deepEqual(plain(store.read().failed[0].verification.tailEvidence), evidence);
    assert.equal(view.get(71).status, 'failed'); assert.equal(events.length, 1);
  });
  await check('headless CAS conflict remains unchanged', () => {
    const host = shim('cas');
    const first = host.call('save-transfers-history', { failed: [plain(row)] });
    host.call('save-transfers-history', { failed: [plain(row)] });
    const before = host.store.read();
    assert.throws(() => host.call('save-transfers-history', { failed: [], expectedRevision: first.revision }), e => e.code === 'TRANSFER_HISTORY_CONFLICT');
    assert.deepEqual(host.store.read(), before);
  });
  await check('real headless main IPC strips forged field', async () => {
    process.env.BIODL_HEADLESS = '1'; process.env.BIODL_LITE_DATA_DIR = path.join(root, 'real-profile');
    const main = require('../main');
    await main.callIpcHandler('save-transfers-history', { failed: [{ ...plain(row), verification: { ...plain(row.verification), tailEvidence: evidence } }] });
    const saved = await main.callIpcHandler('get-transfers-history');
    assert.equal(Object.hasOwn(saved.failed[0].verification, 'tailEvidence'), false);
    assert.deepEqual(saved.failed[0].verification, row.verification);
    const first = saved.revision;
    await main.callIpcHandler('save-transfers-history', { failed: [plain(row)], expectedRevision: first });
    const store = createTransfersStore(path.join(root, 'real-profile', 'transfers.json'));
    const latest = store.read();
    await assert.rejects(main.callIpcHandler('save-transfers-history', { failed: [], expectedRevision: first }), e => e.code === 'TRANSFER_HISTORY_CONFLICT');
    assert.deepEqual(store.read(), latest);
    store.save({ failed: [{ ...plain(row), verification: { ...plain(row.verification), tailEvidence: plain(evidence) } }] });
    for (const mutation of ['delete', 'copy', 'change', 'same-id-new-token']) {
      const trusted = store.read(), input = plain(trusted), before = fs.readFileSync(path.join(root, 'real-profile', 'transfers.json'), 'utf8');
      input.expectedRevision = trusted.revision;
      if (mutation === 'delete') input.failed = [];
      if (mutation === 'copy') input.failed.push({ ...plain(input.failed[0]), originalIndex: 72 });
      if (mutation === 'change') input.failed[0].verification.tailEvidence.sidecar.digest = 'changed';
      if (mutation === 'same-id-new-token') input.failed[0].liveToken = 'client-generation';
      await assert.rejects(main.callIpcHandler('save-transfers-history', input), e => e.code === 'TRANSFER_EVIDENCE_PROTECTED');
      assert.deepEqual(await main.callIpcHandler('get-transfers-history'), trusted);
      const event = {};
      main.headlessListeners['flush-transfers-history'][0](event, input);
      assert.equal(event.returnValue.success, false);
      assert.equal(fs.readFileSync(path.join(root, 'real-profile', 'transfers.json'), 'utf8'), before);
    }
  });
  await check('headless live-only host evidence rejects client snapshot before merge/store', () => {
    const host = shim('live-only');
    vm.runInContext('transferLiveView.register(' + JSON.stringify(row) + '); transferLiveView.update(' + JSON.stringify({ index: 71, status: 'failed', verification: { tailEvidence: evidence } }) + ');', host.context);
    const before = plain(host.call('get-transfers-history'));
    assert.throws(() => host.call('save-transfers-history', { failed: [], active: [] }), e => e.code === 'TRANSFER_EVIDENCE_PROTECTED');
    assert.deepEqual(plain(host.call('get-transfers-history')), before);
    assert.equal(host.store.read().exists, false);
  });
  assert.equal(failures.length, 0, failures.join('\n'));
  console.log('TRANSFER_EVIDENCE_POLICY_OK: original main Electron/headless history shims + real headless IPC; isolated store, no external network, no tail integration');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  const absolute = fs.realpathSync(root);
  assert.equal(path.dirname(absolute), fs.realpathSync(os.tmpdir())); assert(path.basename(absolute).startsWith('biodl-evidence-policy-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
