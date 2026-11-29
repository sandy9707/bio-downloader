'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { captureTask, persistFailure } = require('../src/main/desktop-tail-history');
const { createTransfersStore } = require('../src/main/transfers-store');
const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'desktop-tail-history-unit-'));
try {
  const filename = path.join(directory, 'history.json'), store = createTransfersStore(filename);
  const task = captureTask({ originalIndex: 1, name: 'reads.gz', url: 'http://local/a', size: 10,
    liveToken: 'spoof', savePath: '/spoof', verification: { status: 'verified' }, fileObj: { name: 'spoof' } }, '/actual');
  assert.notEqual(task.liveToken, 'spoof'); assert.equal(task.savePath, undefined); assert.equal(task.verification, undefined);
  const active = { originalIndex: 1, url: task.url, targetDir: '/actual', savePath: '/actual/reads.gz' };
  const unrelated = { ...active, savePath: '/other/reads.gz' }, otherGeneration = { ...active, liveToken: 'older-host-generation' };
  store.save({ active: [active, unrelated, otherGeneration], failed: [{ originalIndex: 88 }], completed: [{ originalIndex: 99 }], extraction: [{ name: 'keep' }] });
  const terminal = { index: 1, status: 'failed', speed: 'original size reason', verification: { status: 'failed', tailEvidence: { status: 'candidate-evidence-recorded' } }, engine: 'aria2' };
  persistFailure(store, task, '/actual/reads.gz', terminal);
  const reopened = createTransfersStore(filename).read();
  // Same ID/path does not establish a legacy row's host generation. Retain it.
  assert.deepEqual(reopened.active, [active, unrelated, otherGeneration]); assert.equal(reopened.completed[0].originalIndex, 99);
  assert.equal(reopened.extraction[0].name, 'keep'); assert.equal(reopened.failed.length, 2);
  assert.equal(reopened.failed[0].failedReason, terminal.speed); assert.equal(reopened.failed[0].name, 'reads.gz');
  assert.equal(reopened.failed[0].savePath, '/actual/reads.gz'); assert.equal(reopened.failed[0].liveToken, task.liveToken);
  const bytes = fs.readFileSync(filename);
  for (const snapshot of [{ failed: [] }, { failed: [{ ...reopened.failed[0], verification: { status: 'verified' } }] }]) {
    assert.throws(() => store.saveClient(snapshot), { code: 'TRANSFER_EVIDENCE_PROTECTED' }); assert.deepEqual(fs.readFileSync(filename), bytes);
  }
  const reused = captureTask({ ...task, liveToken: task.liveToken }, task.targetDir);
  persistFailure(store, reused, '/actual/reads.gz', terminal);
  assert.equal(store.read().failed.length, 3, 'same ID/path is not proof to delete an older host generation');
  assert.throws(() => persistFailure({ read: store.read, save() { throw Object.assign(Error('write failed'), { code: 'EACCES' }); } }, task, '/actual/reads.gz', terminal), { code: 'EACCES' });
  assert.throws(() => persistFailure({ read: store.read, save(_data, options) { assert.equal(options.expectedRevision, store.read().revision); throw Object.assign(Error('raced'), { code: 'TRANSFER_HISTORY_CONFLICT' }); } }, task, '/actual/reads.gz', terminal), { code: 'TRANSFER_HISTORY_CONFLICT' });
  // Execute the original sendStatus, not a reimplementation, with a failed host
  // commit. The UI must keep the original failed size reason, but must not claim
  // its evidence was saved. No renderer row or candidate filesystem is injected.
  const vm = require('node:vm'), source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const begin = source.indexOf('  const outcomes = new Map(), acceptedGenerations = new Map();');
  const end = source.indexOf('  const MAX_RETRIES = 4;', begin);
  assert(begin >= 0 && end > begin);
  const installation = {}, events = [];
  const context = vm.createContext({ require: require('node:module').createRequire(path.join(__dirname, '../main.js')),
    transferLiveView: null, desktopTransferOwnership: null, tailInstallation: installation, installedTailEvidence: installation,
    tailEvidenceGeneration: 1, tailGeneration: 1, cancelledFiles: new Set(),
    transfersStore: { read: store.read, save() { throw Error('private host filesystem details'); } },
    console: { error() {} }, event: { sender: { send(_channel, data) { events.push(data); } } }, task, payload: terminal });
  vm.runInContext(source.slice(begin, end) + '\nacceptedDesktopTasks.set(1, task); desktopWorkerPaths.set(1, "/actual/reads.gz"); sendStatus(payload);', context);
  assert.equal(events.length, 1); assert.equal(events[0].status, 'failed'); assert.equal(events[0].speed, terminal.speed);
  assert.equal(events[0].verification.status, 'failed'); assert.equal(events[0].verification.tailEvidence, undefined);
  assert.equal(events[0].historySaveErrorCode, 'TAIL_EVIDENCE_PERSISTENCE_FAILED');
  assert.equal(events[0].historySaveError.includes('private'), false);
  assert(terminal.verification.tailEvidence, 'host projection failure must not mutate original verification');
  console.log('DESKTOP_TAIL_HISTORY_UNIT_PASS host metadata/generation, merge, reopen, client freeze, original sendStatus persistence failure');
} finally {
  assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(os.tmpdir()));
  assert(path.basename(directory).startsWith('desktop-tail-history-unit-'));
  fs.rmSync(directory, { recursive: true });
}
