'use strict';
// Opt-in terminal evidence only, not a general desktop history writer. No IPC.
const { randomUUID } = require('node:crypto');
function captureTask(file, targetDir) {
  // Accepted submission metadata only; do not copy client verification, paths,
  // tokens, fileObj or row fields. The actual savePath is supplied by the worker.
  const metadata = {};
  for (const key of ['name', 'url', 'size', 'md5', 'folder', 'type', 'source', 'format']) {
    if (['string', 'number'].includes(typeof file[key])) metadata[key] = file[key];
  }
  return Object.freeze({ ...metadata, originalIndex: file.originalIndex, targetDir, liveToken: randomUUID() });
}
function persistFailure(store, task, savePath, terminal) {
  if (!task || typeof task.liveToken !== 'string' || !task.liveToken || terminal.index !== task.originalIndex || !savePath || terminal.status !== 'failed' ||
      terminal.verification?.status !== 'failed' || !terminal.verification.tailEvidence) throw Error('Invalid host evidence terminal');
  const row = { ...task, status: 'failed', savePath, failedReason: terminal.speed || '下载失败', failedAt: new Date().toLocaleString(),
    verification: structuredClone(terminal.verification), engine: terminal.engine || null,
    fileObj: { ...task, networkMode: 'direct' } };
  const current = store.read();
  // Same numeric ID, filename or path alone is never a replacement proof. Keep
  // older host generations, even for an identical resubmission. Only this host
  // generation can replace itself, with the exact actual worker path relation.
  // Legacy rows without a host token have unknown ownership and must survive.
  const sameGeneration = item => item.liveToken === task.liveToken && item.originalIndex === task.originalIndex &&
    item.url === task.url && item.targetDir === task.targetDir && item.savePath === savePath;
  const next = { ...current,
    active: current.active.filter(item => !sameGeneration(item)),
    completed: current.completed.filter(item => !sameGeneration(item)),
    failed: [row, ...current.failed.filter(item => !sameGeneration(item))] };
  // Read/merge + existing locked CAS prevents a concurrent writer being lost.
  // On conflict retain the evidence files and report failure, never blind retry.
  return store.save(next, { expectedRevision: current.revision || null });
}
module.exports = { captureTask, persistFailure };
