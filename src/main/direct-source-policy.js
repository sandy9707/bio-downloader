'use strict';
// Limits derive from the actual target URL, not persisted/UI source labels.
// They do not change the engine or reinterpret existing checkpoints.
function isManagedHost(url) {
  try { return ['download.cncb.ac.cn', 'download2.cncb.ac.cn'].includes(new URL(url).hostname.toLowerCase()); }
  catch { return false; }
}
function connectionLimit(url, requested, capability) {
  const count = Math.max(1, Math.floor(Number(requested) || 1));
  try {
    const target = new URL(url);
    if (['download.cncb.ac.cn', 'download2.cncb.ac.cn'].includes(target.hostname.toLowerCase())) {
      const plan = capability?.downloadPlan;
      if (plan?.engine === 'native' && plan.rangeTransport === 'curl-range' &&
          require('../../shared/download-engine-policy').supportsCurlRange(url)) {
        return Math.min(count, Math.max(1, Math.min(24, Number(plan.connections) || 24)));
      }
      // A data capability, not an authorization boundary: main must obtain this
      // only after validating its own official manifest and recovery settings.
      if (capability?.cncbRecovery) {
        try {
          const recovery = require('./native-transfer/cncb-recovery').validateRecovery(url, capability.cncbRecovery);
          return Math.min(count, recovery.connections, 16);
        } catch { return 1; }
      }
      return 1;
    }
  } catch (_) {}
  return count;
}
// A process-wide lease shared by all invocations of the original batch pool.
// Download hosts share one lane; waiting can be cancelled without starting I/O.
function createTransferLane({ now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), store } = {}) {
  let occupied = false, cooldownUntil = 0, storeError;
  function deadline() {
    if (storeError) throw storeError;
    if (store) {
      try { cooldownUntil = Math.max(cooldownUntil, store.read('transfer')); }
      catch (error) { storeError = error; throw error; }
    }
    return cooldownUntil;
  }
  async function acquire(url, cancelled = () => false, onWait = () => {}) {
    if (!isManagedHost(url)) return () => {};
    let lastNotice;
    while (true) {
      if (cancelled()) return null;
      const until = deadline();
      if (!occupied && now() >= until) break;
      const phase = now() < until ? 'source-cooldown' : 'source-queue';
      const notice = phase + ':' + (phase === 'source-cooldown' ? until : 0);
      if (notice !== lastNotice) {
        onWait({ phase, retryAt: phase === 'source-cooldown' ? until : null });
        lastNotice = notice;
      }
      await wait(50);
    }
    if (cancelled()) return null;
    occupied = true;
    let released = false;
    return () => { if (!released) { released = true; occupied = false; } };
  }
  acquire.configureStore = value => {
    if (store && store !== value) throw new Error('CNCB 冷却存储已配置');
    store = value;
  };
  acquire.recordThrottle = (url, error) => {
    if (!isManagedHost(url) || ![429, 503].includes(error?.status)) return false;
    cooldownUntil = Math.max(cooldownUntil, require('./retry-after').retryAfterDeadline(error.retryAfter, now()));
    if (storeError) throw storeError;
    if (store) {
      try { cooldownUntil = Math.max(cooldownUntil, store.extend('transfer', cooldownUntil)); }
      catch (failure) { storeError = failure; throw failure; }
    }
    return true;
  };
  return acquire;
}
const acquireTransfer = createTransferLane();
module.exports = { connectionLimit, isManagedHost, createTransferLane, acquireTransfer };
