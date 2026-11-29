'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { createTransfersStore } = require('../src/main/transfers-store');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-history-revision-'));
try {
  const file = path.join(temp, 'transfers.json'), store = createTransfersStore(file);
  const first = store.save({ completed: [{ name: 'one' }] }, { expectedRevision: null });
  assert.match(first.revision, /^[a-f0-9-]{36}$/);
  const second = store.save({ completed: [] }, { expectedRevision: first.revision });
  assert.notEqual(first.revision, second.revision);
  const bytes = fs.readFileSync(file);
  for (const reader of [store, createTransfersStore(file)]) {
    assert.throws(() => reader.save({ completed: [{ name: 'resurrected' }] }, { expectedRevision: first.revision }), error => error.code === 'TRANSFER_HISTORY_CONFLICT');
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  assert.deepEqual(createTransfersStore(file).read().completed, []);
  store.save({ active: [{ name: 'legacy-compatible' }] }); // Existing desktop callers remain compatible until explicit integration.
  assert.equal(store.read().active.length, 1);
  console.log('TRANSFER_HISTORY_REVISION_OK: optional compare-and-save rejects stale revision after recreation without changing bytes (single process, no cross-process lock).');
} finally {
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-history-revision-')); fs.rmSync(absolute, { recursive: true, force: true });
}
