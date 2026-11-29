'use strict';
// Actual store + publication identities; no renderer save or subsequent batch flush.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { randomUUID } = require('node:crypto');
const { createTransfersStore } = require('../src/main/transfers-store');
const { bindActivePath, commitCompleted } = require('../src/main/tail-adoption-history');
const { createTransferLiveView } = require('../src/main/transfer-live-view');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-host-terminal-')));
try {
 const filename = path.join(root, 'original'), targetPath = path.join(root, 'repaired'), backupPath = path.join(root, 'backup');
 for (const p of [filename, targetPath, backupPath]) fs.writeFileSync(p, p);
 const identity = p => Object.fromEntries(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].map(k => [k, fs.lstatSync(p)[k]]));
 const live = createTransferLiveView(); live.register({ originalIndex: 1, url: 'http://127.0.0.1/original', targetDir: root });
 const task = live.get(1), storePath = path.join(root, 'history.json'), store = createTransfersStore(storePath);
 const other = { ...task, liveToken: randomUUID(), savePath: filename }, legacy = { ...task, savePath: filename }; delete legacy.liveToken;
 store.save({ active: [task, other, legacy] });
 bindActivePath(store, task, filename, () => {});
 assert.equal(store.read().active.find(r => r.liveToken === task.liveToken).savePath, filename);
 // An unproven same-token row must survive completion; never infer its path.
 const unknown = { ...task, status: 'waiting' };
 store.save({ active: [...store.read().active, unknown] });
 const adoption = { published: { status: 'published-history-pending', published: true, verification: { status: 'verified', actualMd5: 'proof' },
  paths: { filename, targetPath, backupPath }, originalIdentity: identity(filename), targetIdentity: identity(targetPath), backupIdentity: identity(backupPath),
  binding: { ...task, transactionId: randomUUID() } }, evidence: { status: 'adopted', published: true }, originalFailure: { status: 'failed', actualSize: 7 } };
 const committed = commitCompleted(store, task, adoption, () => {}), row = committed.completed[0];
 assert.equal(row.status, 'completed'); assert.deepEqual(row.originalFailure, adoption.originalFailure);
 assert.equal(row.verification.tailEvidence.transactionId, adoption.published.binding.transactionId);
 const fresh = createTransfersStore(storePath).read();
 assert.deepEqual(fresh.active, [other, legacy, unknown]); assert.equal(fresh.completed.length, 1);
 live.update({ ...row, index: 1 });
 const merged = live.merge(fresh); assert.deepEqual(merged.active, fresh.active); assert.deepEqual(merged.completed[0].originalFailure, adoption.originalFailure);
 store.save(merged); assert.deepEqual(createTransfersStore(storePath).read().active, fresh.active);
 let saved = false;
 assert.throws(() => commitCompleted({ read: store.read, save: () => { saved = true; throw Object.assign(Error('CAS'), { code: 'TRANSFER_HISTORY_CONFLICT' }); } }, task, adoption, () => {}), e => e.code === 'TRANSFER_HISTORY_CONFLICT');
 assert(saved); assert.deepEqual(createTransfersStore(storePath).read(), store.read());
 let concurrent;
 assert.throws(() => commitCompleted({ read: store.read, save: (next, options) => {
  store.save(store.read()); concurrent = store.read(); return store.save(next, options);
 } }, task, adoption, () => {}), e => e.code === 'TRANSFER_HISTORY_CONFLICT');
 assert.deepEqual(store.read(), concurrent, 'real store revision conflict must retain winning disk revision');
 assert.throws(() => bindActivePath({ read: () => ({ ...fresh, active: [{ ...task, savePath: filename }] }), save: () => { throw Error('must not overwrite'); } }, task, targetPath, () => {}), /mismatch/);
 assert.throws(() => bindActivePath({ read: () => ({ ...fresh, active: [task] }), save: () => { throw Error('bind CAS'); } }, task, filename, () => {}), /bind CAS/);
 assert.throws(() => commitCompleted(store, task, adoption, () => { throw Error('cancelled generation'); }), /cancelled generation/);
 console.log('HOST_TAIL_TERMINAL_PASS fresh-final-read unknown-path other-generation no-token CAS projection fences');
} finally {
 assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir())); assert(path.basename(root).startsWith('biodl-host-terminal-'));
 fs.rmSync(root, { recursive: true, force: true }); console.log('HOST_TAIL_TERMINAL_CLEANUP root-removed');
}
