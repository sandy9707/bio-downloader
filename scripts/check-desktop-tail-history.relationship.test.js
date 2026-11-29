'use strict';
// Independent red/green regression; not added to the default suite.
const test = require('node:test');
const assert = require('node:assert/strict');
const { captureTask, persistFailure } = require('../src/main/desktop-tail-history');
const { createDesktopOwnership } = require('../src/main/tail-adoption-history');
function fixture() {
  let disk = { revision: 'r0', active: [], completed: [], failed: [], extraction: [{ name: 'keep' }] };
  const store = { read: () => structuredClone(disk), save(next, options) {
    assert.equal(options.expectedRevision, disk.revision);
    disk = { ...structuredClone(next), revision: disk.revision + 'n' };
  } };
  const task = captureTask({ originalIndex: 1, name: 'reads.gz', url: 'http://local/a' }, '/actual');
  const actualPath = '/actual/reads.gz';
  const terminal = { index: 1, status: 'failed', speed: 'original size reason', verification: {
    status: 'failed', tailEvidence: { status: 'candidate-evidence-recorded' }
  }, engine: 'aria2' };
  return { store, task, actualPath, terminal };
}
function seed(store, rows) {
  const current = store.read();
  store.save({ ...current, ...rows }, { expectedRevision: current.revision });
}
test('missing or nonprimitive host token refuses persistence without changing history', () => {
  const { store, task, actualPath, terminal } = fixture();
  const before = store.read();
  for (const liveToken of [undefined, '', 1, {}, new String('host-token')]) {
    assert.throws(() => persistFailure(store, { ...task, liveToken }, actualPath, terminal), /Invalid host evidence terminal/);
    assert.deepEqual(store.read(), before);
  }
});
test('same id/url/targetDir/actual path does not claim legacy active without token', () => {
  const { store, task, actualPath, terminal } = fixture();
  const legacy = { originalIndex: task.originalIndex, url: task.url, targetDir: task.targetDir, savePath: actualPath };
  seed(store, { active: [legacy] });
  persistFailure(store, task, actualPath, terminal);
  assert.deepEqual(store.read().active, [legacy]);
  assert.equal(store.read().failed[0].liveToken, task.liveToken);
});
test('same token without exact actual path relationship is retained in every collection', () => {
  const { store, task, actualPath, terminal } = fixture();
  const retained = [ { ...task }, { ...task, savePath: '/different/reads.gz' },
    { ...task, savePath: actualPath, url: 'http://local/other' },
    { ...task, savePath: actualPath, liveToken: 'older-generation' } ];
  seed(store, { active: retained, completed: retained, failed: retained });
  persistFailure(store, task, actualPath, terminal);
  const current = store.read();
  assert.deepEqual(current.active, retained);
  assert.deepEqual(current.completed, retained);
  assert.deepEqual(current.failed.slice(1), retained);
});
test('current real host registration retires only exact generation and actual path', () => {
  const { store, task, actualPath, terminal } = fixture();
  const ownership = createDesktopOwnership(store);
  ownership.register(task, actualPath, () => {});
  const exact = store.read().active[0];
  const retained = { ...exact, liveToken: 'older-generation' };
  seed(store, { active: [retained, exact], completed: [retained, exact], failed: [retained, exact] });
  persistFailure(store, task, actualPath, terminal);
  const current = store.read();
  assert.deepEqual(current.active, [retained]);
  assert.deepEqual(current.completed, [retained]);
  assert.deepEqual(current.failed.slice(1), [retained]);
  assert.equal(current.failed[0].failedReason, terminal.speed);
  assert.deepEqual(current.extraction, [{ name: 'keep' }]);
});
