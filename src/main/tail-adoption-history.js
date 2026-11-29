'use strict';
// Host-only completion writer. The adopter receipt retains private original /
// backup / candidate relations; public history contains no path-access capability.
const fs = require('node:fs');
const KEYS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
function boundEvidence(task, published, evidence) {
 const binding = published?.binding;
 if (!binding || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(binding.transactionId) ||
  ['liveToken', 'originalIndex', 'url', 'targetDir'].some(key => binding[key] !== task?.[key])) throw Error('Adopter host binding mismatch');
 // Only these generation fields are public. Never copy binding URLs, directories,
 // private paths or arbitrary transaction metadata into tailEvidence.
 return Object.freeze({ ...Object.fromEntries(['status', 'published', 'authorization', 'evidenceId', 'verification', 'budget', 'nonAtomic', 'separateRepairLocks', 'unlockedGap'].filter(key => Object.hasOwn(evidence, key)).map(key => [key, evidence[key]])),
  transactionId: binding.transactionId, liveToken: binding.liveToken });
}
// Bind only the host-accepted, path-less admission row to the actual worker path.
// Completion never guesses that a path-less row belongs to the publication.
function bindActivePath(store, task, savePath, assertCurrent) {
 if (!task?.liveToken || !require('node:path').isAbsolute(savePath) || typeof assertCurrent !== 'function') throw Error('Host generation and actual worker path required');
 assertCurrent();
 const current = store.read();
 const same = row => row.liveToken === task.liveToken && row.originalIndex === task.originalIndex && row.url === task.url && row.targetDir === task.targetDir;
 const owned = current.active.filter(same);
 if (!owned.length || owned.some(row => !['waiting', 'downloading', 'paused'].includes(row.status) || (Object.hasOwn(row, 'savePath') && row.savePath !== savePath))) throw Error('Accepted active worker path mismatch');
 const active = current.active.map(row => same(row) && !Object.hasOwn(row, 'savePath') ? { ...row, savePath } : row);
 assertCurrent();
 return store.save({ ...current, active }, { expectedRevision: current.revision || null });
}
function commitCompleted(store, task, adoption, assertCurrent) {
 if (!task?.liveToken || typeof assertCurrent !== 'function') throw Error('Host generation required');
 const { published, evidence, originalFailure } = adoption;
 if (published?.status !== 'published-history-pending' || published.published !== true || published.verification?.status !== 'verified' || evidence?.status !== 'adopted') throw Error('Verified adopter publication required');
 const check = () => {
  assertCurrent();
  for (const [filename, identity] of [[published.paths.filename, published.originalIdentity], [published.paths.backupPath, published.backupIdentity], [published.paths.targetPath, published.targetIdentity]]) {
   const stat = fs.lstatSync(filename);
   if (!stat.isFile() || stat.isSymbolicLink() || KEYS.some(key => stat[key] !== identity[key])) throw Error('Adoption identity changed before history CAS');
  }
 };
 check();
 const current = store.read();
 const same = row => row.liveToken === task.liveToken && row.originalIndex === task.originalIndex && row.url === task.url && row.targetDir === task.targetDir && [published.paths.filename, published.paths.targetPath].includes(row.savePath);
 const verification = { ...published.verification, tailEvidence: boundEvidence(task, published, evidence) };
 const row = { ...task, status: 'completed', savePath: published.paths.targetPath, verification,
  completedAt: new Date().toLocaleString(), originalFailure: structuredClone(originalFailure),
  fileObj: { ...task, networkMode: 'direct' } };
 // Only this accepted host generation can be replaced. No legacy-ID/path guesses,
 // renderer token, or unrelated older failed/completed generation is retired.
 const next = { ...current, active: current.active.filter(item => !(same(item) && item.savePath === published.paths.filename)), failed: current.failed.filter(item => !same(item)),
  completed: [row, ...current.completed.filter(item => !same(item))] };
 check();
 return store.save(next, { expectedRevision: current.revision || null });
}
// One-way, store-instance ownership. Client snapshots never register a generation
// or mutate active rows, including after runtime disposal. Existing rows survive.
function createDesktopOwnership(store) {
 const registered = new Map();
 return Object.freeze({
  projectClient(data, current) {
   if (data.expectedRevision !== undefined && data.expectedRevision !== (current.revision || null))
    throw Object.assign(Error('传输记录已更新，请重新读取后再保存'), { code: 'TRANSFER_HISTORY_CONFLICT' });
   // Registered tokens are host-owned even after retirement/disposal. Preserve
   // their fresh disk terminals and reject stale client resurrection/deletion.
   const projected = { ...data, active: current.active };
   for (const field of ['completed', 'failed']) {
    if (!Array.isArray(data[field])) continue;
    projected[field] = [...current[field].filter(row => registered.has(row.liveToken)),
     ...data[field].filter(row => !registered.has(row?.liveToken))];
   }
   return { data: projected, options: { expectedRevision: current.revision || null } };
  },
  register(task, savePath, assertCurrent) {
   if (!task?.liveToken || !Number.isSafeInteger(task.originalIndex) || !task.url || !task.targetDir || !require('node:path').isAbsolute(savePath) || typeof assertCurrent !== 'function') throw Error('Accepted host task and actual worker path required');
   assertCurrent();
   const current = store.read();
   if ([...current.active, ...current.completed, ...current.failed].some(row => row.liveToken === task.liveToken)) throw Error('Host generation already registered');
   const row = { ...task, savePath, status: 'waiting' };
   assertCurrent();
   store.save({ ...current, active: [...current.active, row] }, { expectedRevision: current.revision || null });
   registered.set(task.liveToken, Object.freeze(row));
   return row;
  },
  retire(task, savePath, terminal) {
   const owned = registered.get(task?.liveToken);
   if (!owned || owned.savePath !== savePath || owned.originalIndex !== task.originalIndex || owned.url !== task.url || owned.targetDir !== task.targetDir) throw Error('Registered host generation and actual path required');
   if (!['completed', 'failed', 'cancelled'].includes(terminal.status)) return false;
   const current = store.read();
   const same = row => row.liveToken === owned.liveToken && row.originalIndex === owned.originalIndex && row.url === owned.url && row.targetDir === owned.targetDir && row.savePath === owned.savePath;
   if (terminal.index !== undefined && terminal.index !== owned.originalIndex) throw Error('Terminal host generation mismatch');
   const row = { ...owned, status: terminal.status, savePath: terminal.savePath || owned.savePath,
    verification: structuredClone(terminal.verification || null), engine: terminal.engine || null,
    ...(terminal.status === 'completed' ? { completedAt: new Date().toLocaleString(), skip: Boolean(terminal.speed?.includes('跳过')) } : { failedAt: new Date().toLocaleString(), failedReason: terminal.speed || '下载失败' }),
    fileObj: { ...owned, networkMode: 'direct' } };
   for (const key of ['size', 'md5', 'delivery', 'backupPath', 'originalFailure'])
    if (terminal[key] !== undefined) row[key] = structuredClone(terminal[key]);
   const next = { ...current, active: current.active.filter(item => !same(item)),
    completed: current.completed.filter(item => !same(item)), failed: current.failed.filter(item => !same(item)) };
   // Original desktop cancellation removes the active card, never creates a failed
   // card. Keep its private registration as a client-resurrection tombstone.
   if (terminal.status !== 'cancelled') next[terminal.status === 'completed' ? 'completed' : 'failed'].unshift(row);
   store.save(next, { expectedRevision: current.revision || null });
   return true;
  },
  status(task, savePath) {
   const row = registered.get(task?.liveToken);
   return row && row.originalIndex === task.originalIndex && row.url === task.url && row.targetDir === task.targetDir && row.savePath === savePath
    ? { liveToken: row.liveToken, targetDir: row.targetDir, originalIndex: row.originalIndex } : {};
  }
 });
}
module.exports = { commitCompleted, bindActivePath, createDesktopOwnership, boundEvidence };
