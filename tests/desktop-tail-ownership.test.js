'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopOwnership, commitCompleted } = require('../src/main/tail-adoption-history');
function fixture() {
 let disk = { revision: 'r0', active: [{ originalIndex: 1, url: 'u', targetDir: '/d', savePath: '/d/a', liveToken: 'old' }, { originalIndex: 1, url: 'u', targetDir: '/d', savePath: '/d/a' }], completed: [], failed: [] };
 const store = { read: () => structuredClone(disk), save(data, options) { assert.equal(options.expectedRevision, disk.revision, 'CAS'); disk = { ...structuredClone(data), revision: disk.revision + 'n' }; } };
 return { store, ownership: createDesktopOwnership(store) };
}
test('host registers new generation; client cannot inject, change or delete any active row', () => {
 const { store, ownership } = fixture();
 const before = store.read();
 const task = { originalIndex: 1, url: 'u', targetDir: '/d', liveToken: 'new' };
 ownership.register(task, '/d/a', () => {});
 const current = store.read();
 assert.equal(current.active.length, 3);
 assert.deepEqual(current.active.slice(0, 2), before.active);
 for (const active of [[], [{ ...task, savePath: '/spoof' }]]) {
  const p = ownership.projectClient({ active }, current);
  assert.deepEqual(p.data.active, current.active);
  assert.equal(p.options.expectedRevision, current.revision);
 }
 assert.deepEqual(ownership.status(task, '/other'), {});
 assert.deepEqual(ownership.status({ ...task, liveToken: 'old' }, '/d/a'), {});
 assert.equal(ownership.status(task, '/d/a').liveToken, 'new');
 // No dispose/unlock API: ownership remains after the runtime is gone.
 assert.equal(ownership.dispose, undefined);
 const stale = ownership.projectClient({ active: [] }, current);
 store.save({ ...current, active: [...current.active, { liveToken: 'other-process' }] }, { expectedRevision: current.revision });
 assert.throws(() => store.save(stale.data, stale.options), /CAS/);
});
test('ordinary success failure and cancel persist terminal; pause stays active', () => {
 for (const status of ['completed', 'failed', 'cancelled', 'paused']) {
  const { store, ownership } = fixture(); const baseline = store.read().active;
  const task = { originalIndex: 1, url: 'u', targetDir: '/d', liveToken: 'new' };
  ownership.register(task, '/d/a', () => {});
  assert.throws(() => ownership.retire({ ...task, liveToken: 'old' }, '/d/a', { status }), /Registered/);
  const result = ownership.retire(task, '/d/a', { status, speed: 'test' });
  assert.equal(result, status !== 'paused');
  const disk = store.read();
  assert.equal(disk.active.length, baseline.length + (status === 'paused' ? 1 : 0));
  assert.deepEqual(disk.active.slice(0, baseline.length), baseline);
  if (['completed', 'failed'].includes(status)) assert.equal(disk[status === 'completed' ? 'completed' : 'failed'][0].status, status);
  if (status === 'cancelled') assert.deepEqual([disk.completed, disk.failed], [[], []]);
  const projected = ownership.projectClient({ active: [{ ...task, savePath: '/d/a' }], completed: [], failed: [{ ...task, savePath: '/spoof' }] }, disk);
  store.save(projected.data, projected.options);
  assert.deepEqual(store.read().active, disk.active);
  assert.deepEqual(store.read().completed, disk.completed);
  assert.deepEqual(store.read().failed, disk.failed);
 }
});
test('ordinary retirement preserves older and incomplete same-id/path terminal relationships', () => {
 const { store, ownership } = fixture();
 const task = { originalIndex: 1, url: 'u', targetDir: '/d', liveToken: 'new' };
 ownership.register(task, '/d/a', () => {});
 const current = store.read();
 const retained = [{ ...task, savePath: '/d/a', liveToken: 'old' }, { ...task, savePath: '/d/a', liveToken: undefined }, { ...task, savePath: '/d/other' }, { ...task, savePath: '/d/a', url: 'other' }];
 store.save({ ...current, completed: retained, failed: retained }, { expectedRevision: current.revision });
 ownership.retire(task, '/d/a', { status: 'failed', verification: { status: 'failed', reason: '403' } });
 assert.deepEqual(store.read().completed, retained);
 assert.deepEqual(store.read().failed.slice(1), retained);
});
test('registered task retires after installer disposal; metadata and published path survive', () => {
 const { store, ownership } = fixture();
 const task = { originalIndex: 1, url: 'u', targetDir: '/d', liveToken: 'new', name: 'a', source: 'local' };
 ownership.register(task, '/d/a', () => {});
 // Runtime has no authority to revoke an already registered host generation.
 const verification = { status: 'verified', actualMd5: 'abc' };
 ownership.retire(task, '/d/a', { status: 'completed', index: 1, savePath: '/d/published', verification, size: 123, md5: 'abc', delivery: { status: 'published' }, engine: 'aria2' });
 const row = store.read().completed[0];
 assert.equal(row.savePath, '/d/published'); assert.equal(row.name, 'a');
 assert.equal(row.size, 123); assert.equal(row.engine, 'aria2');
 assert.deepEqual(row.verification, verification);
 assert.deepEqual(row.delivery, { status: 'published' });
});
test('terminal CAS conflict preserves original active and registration without blind retry', () => {
 const { store, ownership } = fixture();
 const task = { originalIndex: 1, url: 'u', targetDir: '/d', liveToken: 'new' };
 ownership.register(task, '/d/a', () => {});
 const before = store.read(), save = store.save;
 let calls = 0;
 store.save = () => { calls++; throw Object.assign(Error('CAS conflict'), { code: 'TRANSFER_HISTORY_CONFLICT' }); };
 assert.throws(() => ownership.retire(task, '/d/a', { status: 'completed', verification: { status: 'verified' } }), /CAS conflict/);
 assert.equal(calls, 1); assert.deepEqual(store.read(), before);
 assert.equal(ownership.status(task, '/d/a').liveToken, 'new');
 store.save = save;
 ownership.retire(task, '/d/a', { status: 'failed', speed: '403' });
 assert.equal(store.read().failed[0].failedReason, '403');
});
test('real store rejects stale projected write after another store instance commits', () => {
 const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
 const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'desktop-ownership-unit-'));
 try {
  const { createTransfersStore } = require('../src/main/transfers-store');
  const filename = path.join(dir, 'transfers.json'), store = createTransfersStore(filename), other = createTransfersStore(filename);
  store.save({ active: [{ liveToken: 'old' }], completed: [], failed: [] });
  const ownership = createDesktopOwnership(store), current = store.read();
  const projected = ownership.projectClient({ active: [{ liveToken: 'forged' }] }, current);
  other.save({ ...other.read(), active: [...current.active, { liveToken: 'other' }] }, { expectedRevision: current.revision });
  assert.throws(() => store.saveClient(projected.data, projected.options), error => error.code === 'TRANSFER_HISTORY_CONFLICT');
  assert.deepEqual(store.read().active, [{ liveToken: 'old' }, { liveToken: 'other' }]);
  // Ordinary store clients remain backwards compatible when main never enables ownership.
  other.saveClient({ active: [] }); assert.deepEqual(other.read().active, []);
 } finally {
  assert.equal(path.dirname(fs.realpathSync(dir)), fs.realpathSync(os.tmpdir()));
  assert(path.basename(dir).startsWith('desktop-ownership-unit-'));
  fs.rmSync(dir, { recursive: true });
 }
});
test('completion preserves same id/path older tokens and missing relationship evidence', () => {
 const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
 const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'desktop-ownership-unit-'));
 try {
  const paths = { filename: path.join(dir, 'original'), backupPath: path.join(dir, 'backup'), targetPath: path.join(dir, 'target') };
  for (const filename of Object.values(paths)) fs.writeFileSync(filename, 'bytes');
  const task = { originalIndex: 1, url: 'u', targetDir: dir, liveToken: 'new' };
  const exact = { ...task, savePath: paths.filename };
  const retained = [{ ...exact, liveToken: 'old' }, { ...exact, liveToken: undefined }, { ...exact, savePath: undefined }, { ...exact, url: 'other' }];
  let disk = { revision: 'r', active: [...retained, exact], failed: [], completed: [] };
  const store = { read: () => structuredClone(disk), save(next, options) { assert.equal(options.expectedRevision, disk.revision); disk = next; } };
  commitCompleted(store, task, { published: { status: 'published-history-pending', published: true, paths,
    binding: { transactionId: '00000000-0000-4000-8000-000000000001', ...task },
   originalIdentity: fs.lstatSync(paths.filename), backupIdentity: fs.lstatSync(paths.backupPath), targetIdentity: fs.lstatSync(paths.targetPath), verification: { status: 'verified' } }, evidence: { status: 'adopted' }, originalFailure: { status: 'failed' } }, () => {});
  assert.deepEqual(disk.active, retained);
  assert.equal(disk.completed.length, 1);
 } finally {
  assert.equal(path.dirname(fs.realpathSync(dir)), fs.realpathSync(os.tmpdir()));
  assert(path.basename(dir).startsWith('desktop-ownership-unit-'));
  fs.rmSync(dir, { recursive: true });
 }
});
test('missing accepted evidence and cancelled generation conservatively refuse registration', () => {
 const { store, ownership } = fixture(); const original = store.read();
 for (const task of [{}, { originalIndex: 1, url: 'u', targetDir: '/d' }])
  assert.throws(() => ownership.register(task, '/d/a', () => {}), /Accepted host/);
 assert.throws(() => ownership.register({ originalIndex: 1, url: 'u', targetDir: '/d', liveToken: 'new' }, '/d/a', () => { throw Error('cancelled'); }), /cancelled/);
 assert.deepEqual(store.read(), original);
 assert.throws(() => ownership.projectClient({ expectedRevision: 'stale' }, original), /已更新/);
});
