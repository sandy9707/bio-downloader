'use strict';
const { randomUUID } = require('crypto');
// A projection of the original pool, never a queue, scheduler or process owner.
function createTransferLiveView() {
  const entries = new Map(), forgotten = new Set();
  const terminal = new Set(['completed', 'failed', 'cancelled']);
  const copy = task => ({ ...task, ...(task.predecessorTokens ? { predecessorTokens: [...task.predecessorTokens] } : {}) });
  const same = (a, b) => a.originalIndex === b.originalIndex && a.url === b.url && a.targetDir === b.targetDir;
  function validateRegistration(task) {
    if (!Number.isSafeInteger(task.originalIndex) || typeof task.url !== 'string' || !task.targetDir) throw Error('Invalid live transfer identity');
    const previous = entries.get(task.originalIndex);
    if (previous && previous.status !== 'paused' && !terminal.has(previous.status)) throw Error('Transfer already active');
  }
  function register(task) {
    validateRegistration(task);
    const { replacesTerminal, receivedBytes, totalBytes, receivedBytesApproximate, percentage, activeConnections, ...state } = task;
    entries.set(task.originalIndex, { ...copy(state), liveToken: randomUUID(), status: 'waiting' });
  }
  function registerBatch(tasks, commit) {
    if (!Array.isArray(tasks) || typeof commit !== 'function') throw Error('Invalid live transfer batch');
    const ids = new Set();
    for (const task of tasks) {
      validateRegistration(task);
      if (ids.has(task.originalIndex)) throw Error('Duplicate live transfer batch identity');
      ids.add(task.originalIndex);
    }
    const previous = new Map(entries);
    try { for (const task of tasks) register(task); return commit(); }
    catch (error) { entries.clear(); for (const [id, task] of previous) entries.set(id, task); throw error; }
  }
  function update(event) {
    const previous = entries.get(event.index);
    if (!previous || terminal.has(previous.status) || (event.liveToken !== undefined && event.liveToken !== previous.liveToken)) return;
    const { replacesTerminal, predecessorTokens, ...stateEvent } = event;
    if (stateEvent.percentage == null && Number.isFinite(previous.percentage)) delete stateEvent.percentage;
    const updated = { ...previous, ...stateEvent, liveToken: previous.liveToken, originalIndex: previous.originalIndex, url: previous.url, targetDir: previous.targetDir };
    if (event.status === 'paused') { updated.speed = ''; updated.activeConnections = null; }
    if (event.status === 'completed') updated.completedAt = event.completedAt || new Date().toLocaleString();
    if (event.status === 'failed') {
      updated.failedAt = event.failedAt || new Date().toLocaleString();
      if (event.speed) updated.failedReason = event.speed;
      else if (event.verification?.reason) updated.failedReason = event.verification.reason;
    }
    entries.set(event.index, updated);
    return copy(updated);
  }
  function observeProgress(event) {
    const previous = entries.get(event.index);
    if (!previous || !event.liveToken || event.liveToken !== previous.liveToken || terminal.has(previous.status) || previous.status === 'paused') return;
    const sample = {};
    for (const key of ['receivedBytes', 'totalBytes']) if (Number.isSafeInteger(event[key]) && event[key] >= 0) sample[key] = event[key];
    if (Number.isFinite(event.percentage) && event.percentage >= 0 && event.percentage <= 100) sample.percentage = event.percentage;
    if (typeof event.receivedBytesApproximate === 'boolean') sample.receivedBytesApproximate = event.receivedBytesApproximate;
    if (typeof event.speed === 'string') sample.speed = event.speed;
    // Connection counts are live observations, not persisted historical facts.
    entries.set(event.index, { ...previous, ...sample });
    return copy(entries.get(event.index));
  }
  function merge(history, excludedTokens = []) {
    const clean = list => (list || []).filter(item => !forgotten.has(item.liveToken)).map(({ live, replacesTerminal, ...item }) => copy(item));
    const result = { ...history, active: clean(history.active), completed: clean(history.completed), failed: clean(history.failed) };
    for (const task of entries.values()) {
      const adopted = task.status === 'completed' && task.verification?.tailEvidence?.status === 'adopted';
      for (const field of ['active', 'completed', 'failed']) result[field] = result[field].filter(item => adopted
        // The host CAS already retired the proven source. Do not broaden it to
        // unknown paths or older generations when projecting/persisting later.
        ? !(field !== 'active' && same(item, task) && item.liveToken === task.liveToken && item.savePath === task.savePath)
        : !same(item, task) && !(field === 'active' && item.url === task.url && item.targetDir === task.targetDir && task.predecessorTokens?.includes(item.liveToken)));
      if (task.status === 'cancelled' || excludedTokens.includes(task.liveToken)) continue;
      const destination = task.status === 'completed' ? 'completed' : task.status === 'failed' ? 'failed' : 'active';
      result[destination].push({ ...copy(task), ...(terminal.has(task.status) ? {} : { live: true }) });
    }
    return result;
  }
  // Explicit terminal deletion must be acknowledged by the caller before merge;
  // otherwise stale browser snapshots could erase an unseen completion.
  function forgetTerminal(ack) {
    const current = entries.get(ack?.originalIndex);
    if (!current || !same(ack, current) || ack.liveToken !== current.liveToken || ack.status !== current.status || !terminal.has(current.status)) return false;
    forgotten.add(current.liveToken);
    entries.delete(current.originalIndex); return true;
  }
  // Host-only manual checksum commit. Keep ordinary terminal events immutable.
  // Validate before the synchronous disk CAS; publish the prepared projection only
  // after commit succeeds, with no await/reentrancy window between the two.
  function commitCompletedVerification(identity, verification, commit) {
    const previous = entries.get(identity.originalIndex);
    if (previous && (!same(previous, identity) || previous.liveToken !== identity.liveToken || previous.savePath !== identity.savePath || previous.status !== 'completed')) throw Error('MD5 task generation changed');
    const updated = previous ? { ...previous, verification } : null;
    const result = commit();
    if (updated) entries.set(identity.originalIndex, updated);
    return result;
  }
  return { register, registerBatch, validateRegistration, update, observeProgress, merge, forgetTerminal, commitCompletedVerification, get: id => { const task = entries.get(id); return task ? copy(task) : undefined; } };
}
module.exports = { createTransferLiveView };
