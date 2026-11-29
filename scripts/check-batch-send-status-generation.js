'use strict';
// Bounded offline regression, NOT a whole-main/process/pool race test.
// Execute verbatim main.js slices in a VM: batch sendStatus closure and synchronous
// registration/acceptance through sender ownership. No worker, Electron or IPC startup.
// A deliberate seam pauses the old projection and releases its ownership, modeling
// the prerequisite for same-ID reacceptance; it does not prove pool cleanup timing.
// Real live-view + real transfers-store persist only to this script's temp directory.
// --without-generation-guard mutates ONLY the in-memory source copy for a red test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createTransferLiveView } = require('../src/main/transfer-live-view');
const { createTransfersStore } = require('../src/main/transfers-store');

const mainPath = path.join(__dirname, '../main.js');
const source = fs.readFileSync(mainPath, 'utf8');
const red = process.argv.includes('--without-generation-guard');
assert(process.argv.slice(2).every(arg => arg === '--without-generation-guard'), 'Unknown argument');
function sliceOnce(start, end) {
  const begin = source.indexOf(start), finish = source.indexOf(end, begin + start.length);
  assert(begin >= 0 && finish > begin, `Missing original-main source boundaries: ${start}`);
  assert.equal(source.indexOf(start, begin + start.length), -1, `Ambiguous source boundary: ${start}`);
  return source.slice(begin, finish);
}
let statusSource = sliceOnce('  const outcomes = new Map(), acceptedGenerations = new Map();', '  const MAX_RETRIES = 4;');
const guard = '      if (!accepted || !current || accepted !== current.liveToken) return;';
assert.equal(statusSource.split(guard).length, 2, 'Expected exactly one current-generation guard');
if (red) statusSource = statusSource.replace(guard, '      // RED ONLY: current-generation guard removed from this VM source copy.');
const acceptanceSource = sliceOnce('  // Reserve IDs synchronously after preparation, before launching any worker.', '  // 开始并行执行队列池');
const extracted = `(function acceptBatch(files, targetDir) {\n${statusSource}\n${acceptanceSource}\nreturn { sendStatus, outcomes, acceptedGenerations };\n})`;
const plain = value => JSON.parse(JSON.stringify(value));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-send-generation-'));
const statuses = ['failed', 'completed', 'paused', 'cancelled'];
const failures = [];
try {
  for (const status of statuses) {
    const directory = path.join(root, status);
    const filename = path.join(directory, 'transfers.json');
    const store = createTransfersStore(filename);
    const projection = createTransferLiveView();
    const broadcasts = [];
    let saves = 0;
    const ownedTransferIds = new Set(), transferStatusSenders = new Map();
    const context = vm.createContext({
      // This VM isolates generation fencing in the default, uninstalled-tail mode.
      // Actual tail installation/adoption is covered by the real-main checks.
      desktopTransferOwnership: null,
      tailInstallation: null, tailGeneration: 0,
      installedTailEvidence: null, tailEvidenceGeneration: 0,
      console, transferLiveView: projection, ownedTransferIds, transferStatusSenders,
      nextHeadlessTransferId: -1,
      getTransfersData: () => projection.merge(store.read()),
      transfersStore: { read: store.read, save(...args) { saves++; return store.save(...args); } },
      event: { sender: { send(channel, data) { broadcasts.push({ channel, data: plain(data) }); } } }
    });
    const accept = vm.runInContext(extracted, context, { filename: `${mainPath}:sendStatus+acceptance`, timeout: 1000 });
    const file = { originalIndex: 71, name: 'offline.bin', url: 'https://example.invalid/no-network', size: 1 };
    const oldBatch = accept([file], directory);
    const oldSender = transferStatusSenders.get(file.originalIndex);
    const oldToken = projection.get(file.originalIndex).liveToken;
    assert.equal(oldSender, oldBatch.sendStatus, 'Save the actual old batch closure before reacceptance');
    assert.equal(oldBatch.acceptedGenerations.get(file.originalIndex), oldToken);
    assert.equal(saves, 1, 'Old acceptance uses real store exactly once');
    assert.equal(broadcasts.length, 0);

    // Explicit fixture seam, NOT execution of the original pool finish/pause path.
    projection.update({ index: file.originalIndex, liveToken: oldToken, status: 'paused' });
    ownedTransferIds.delete(file.originalIndex);
    transferStatusSenders.delete(file.originalIndex);
    const newBatch = accept([{ ...file, liveToken: oldToken }], directory);
    const current = projection.get(file.originalIndex);
    assert.notEqual(current.liveToken, oldToken, 'Same-ID reacceptance must mint a fresh token');
    assert.equal(current.status, 'waiting');
    assert.deepEqual(plain(current.predecessorTokens), [oldToken]);
    assert.equal(newBatch.acceptedGenerations.get(file.originalIndex), current.liveToken);
    assert.equal(transferStatusSenders.get(file.originalIndex), newBatch.sendStatus);
    assert.equal(saves, 2, 'New acceptance must really commit to disk');
    assert.equal(store.read().active[0].liveToken, current.liveToken);

    const before = {
      saves, broadcasts: plain(broadcasts), projection: plain(projection.get(file.originalIndex)),
      merged: plain(projection.merge(store.read())), disk: fs.readFileSync(filename, 'utf8')
    };
    // Real engine callbacks omit liveToken; only the batch closure supplies it.
    oldSender({ index: file.originalIndex, status, speed: 'late old batch', receivedBytes: 999 });
    const violations = [];
    const check = (name, actual, expected) => {
      try { assert.deepEqual(actual, expected); } catch (_) { violations.push(name); }
    };
    check('old outcome', oldBatch.outcomes.size, 0);
    check('new outcome', newBatch.outcomes.size, 0);
    check('store.save', saves, before.saves);
    check('broadcast', plain(broadcasts), before.broadcasts);
    check('projection', plain(projection.get(file.originalIndex)), before.projection);
    check('merged history', plain(projection.merge(store.read())), before.merged);
    check('disk bytes/revision', fs.readFileSync(filename, 'utf8'), before.disk);
    if (violations.length) {
      failures.push(`${status}: unexpected ${violations.join(', ')}`);
      console.error(`STALE_CALLBACK_REJECT_FAIL ${failures[failures.length - 1]}`);
      continue;
    }
    console.log(`STALE_CALLBACK_REJECT_OK ${status}: no outcome/save/broadcast/projection/disk change`);

    // Positive control: the fresh generation's same terminal/paused callback is live.
    newBatch.sendStatus({ index: file.originalIndex, status, speed: 'current batch', receivedBytes: 1 });
    assert.equal(oldBatch.outcomes.size, 0);
    assert.equal(newBatch.outcomes.size, 1);
    assert.equal(newBatch.outcomes.get(file.originalIndex).liveToken, current.liveToken);
    assert.equal(saves, before.saves + 1);
    assert.equal(broadcasts.length, before.broadcasts.length + 1);
    assert.equal(broadcasts.at(-1).channel, 'download-status');
    assert.equal(broadcasts.at(-1).data.liveToken, current.liveToken);
    assert.equal(broadcasts.at(-1).data.status, status);
    assert.equal(projection.get(file.originalIndex).status, status);
    assert.equal(projection.get(file.originalIndex).receivedBytes, 1);
    const saved = store.read();
    assert.notEqual(saved.revision, JSON.parse(before.disk).revision);
    const rows = [...saved.active, ...saved.completed, ...saved.failed];
    if (status === 'cancelled') assert.equal(rows.length, 0);
    else {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].liveToken, current.liveToken);
      assert.equal(rows[0].status, status);
    }
    console.log(`CURRENT_CALLBACK_OK ${status}: outcome/save/broadcast/projection persisted normally`);
  }
  assert.equal(failures.length, 0, failures.join('\n'));
  console.log('BATCH_SEND_STATUS_GENERATION_VM_OK (original main slices; not whole-process race coverage)');
} finally {
  const resolved = fs.realpathSync(root);
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('biodl-send-generation-'));
  fs.rmSync(resolved, { recursive: true, force: true });
}
