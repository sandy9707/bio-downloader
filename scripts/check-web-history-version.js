'use strict';
const assert = require('assert/strict'), vm = require('vm'), fs = require('fs'), path = require('path');
const calls = []; let revision = 'one', active = 0, peak = 0, conflict = false;
const context = vm.createContext({ window: {}, TextEncoder, EventSource: class { addEventListener() {} },
  fetch: async (_url, options) => {
    const call = JSON.parse(options.body); calls.push(call); active++; peak = Math.max(peak, active);
    await Promise.resolve(); active--;
    if (call.channel === 'get-transfers-history') return { json: async () => ({ result: { revision } }) };
    if (conflict) return { json: async () => ({ error: '传输记录已更新', code: 'TRANSFER_HISTORY_CONFLICT' }) };
    assert.equal(call.payload.expectedRevision, revision); revision += 'x';
    return { json: async () => ({ result: { revision } }) };
  }
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../packages/web/web-bridge.js'), 'utf8'), context);
(async () => {
  const api = context.window.api;
  for (let i = 0; i < 2; i++) await assert.rejects(api.saveTransfersHistory({ completed: [] }), error => error.code === 'TRANSFER_HISTORY_NOT_LOADED');
  assert(calls.every(call => call.channel === 'get-transfers-history'), 'unseen baseline must never authorize a write');
  calls.length = 0;
  await api.getTransfersHistory();
  await Promise.all([api.saveTransfersHistory({ active: [] }), api.saveTransfersHistory({ failed: [] })]);
  assert.equal(peak, 1); assert.equal(calls[2].payload.expectedRevision, 'onex');
  conflict = true; const before = calls.length;
  const conflicting = await Promise.allSettled([api.saveTransfersHistory({ completed: [] }), api.saveTransfersHistory({ failed: [] })]);
  assert(conflicting.every(result => result.status === 'rejected' && result.reason.code === 'TRANSFER_HISTORY_CONFLICT'));
  assert.equal(calls.length, before + 1, 'conflict must not blindly retry stale snapshot');
  conflict = false; revision = 'reloaded'; await api.getTransfersHistory(); await api.flushTransfersHistory({ active: [] });
  assert.equal(calls.at(-1).payload.expectedRevision, 'reloaded');
  const beforeRemoval = calls.length;
  const deletion = api.saveTransfersHistory({ completed: [], removeTerminals: [] });
  const queuedOld = api.saveTransfersHistory({ completed: [{ name: 'legacy-old' }] });
  const settled = await Promise.allSettled([deletion, queuedOld]);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[1].reason.code, 'TRANSFER_HISTORY_SUPERSEDED');
  assert.equal(calls.length, beforeRemoval + 1, 'pre-removal snapshot must never borrow post-removal revision');
  await api.saveTransfersHistory({ completed: [] });
  assert.equal(calls.length, beforeRemoval + 2, 'fresh post-removal snapshot remains writable');
  const beforeRead = calls.length;
  const authoritative = api.getTransfersHistory();
  const beforeReadApplied = api.saveTransfersHistory({ completed: [{ name: 'unreconciled' }] });
  const readSettled = await Promise.allSettled([authoritative, beforeReadApplied]);
  assert.equal(readSettled[0].status, 'fulfilled');
  assert.equal(readSettled[1].status, 'rejected');
  assert.equal(readSettled[1].reason.code, 'TRANSFER_HISTORY_SUPERSEDED');
  assert.equal(calls.length, beforeRead + 1, 'read must not authorize snapshots captured before reconciliation');
  await api.saveTransfersHistory({ completed: [] });
  console.log('WEB_HISTORY_VERSION_OK: serialized saves use acknowledged revision, conflict no retry, reload permits next save.');
})().catch(error => { console.error(error); process.exitCode = 1; });
