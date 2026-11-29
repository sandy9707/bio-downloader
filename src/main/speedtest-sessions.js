'use strict';
const { randomUUID } = require('node:crypto');

// Owner is a native document/sidecar generation. No transfer IDs, downloads,
// history stores or global cancellation signals enter this registry.
function createSpeedtestSessions() {
  const owners = new Map();
  function start(owner, slot, requestId, work) {
    const id = requestId || randomUUID();
    if (typeof id !== 'string' || id.length > 128) throw new Error('测速请求无效');
    const jobs = owners.get(owner) || new Map();
    if (jobs.has(id) || [...jobs.values()].some(job => job.slot === slot)) throw new Error('这项测速正在运行');
    const controller = new AbortController();
    const job = { slot, controller };
    jobs.set(id, job); owners.set(owner, jobs);
    job.done = (async () => {
      try { return await work(controller.signal, id); }
      finally { jobs.delete(id); if (!jobs.size) owners.delete(owner); }
    })();
    return job.done;
  }
  function stop(owner, id) {
    const job = owners.get(owner)?.get(id);
    job?.controller.abort();
    return { stopped: Boolean(job) };
  }
  async function dispose(owner) {
    const jobs = [...(owners.get(owner)?.values() || [])];
    for (const job of jobs) job.controller.abort();
    await Promise.allSettled(jobs.map(job => job.done));
  }
  return { start, stop, dispose };
}
// Admission can be waiting for the identity service. A closed window must
// settle immediately and must never start a transfer when that response arrives.
function waitForSpeedtestAdmission(promise, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}
module.exports = { createSpeedtestSessions, waitForSpeedtestAdmission };
