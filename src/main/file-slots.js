// A process-wide file budget shared by all start-download batches.
const DEFAULT_FILES = 5;
function fileLimit(value, fallback = DEFAULT_FILES) {
  const count = Number(value);
  return Number.isSafeInteger(count) && count > 0 ? count : fallback;
}
function createFileSlots() {
  let active = 0, limit = DEFAULT_FILES, timer;
  const waiting = new Set();
  const capacityListeners = new Set();
  function drain() {
    for (const entry of waiting) {
      if (entry.stopped()) { waiting.delete(entry); entry.resolve(null); }
      else if (active < limit) {
        waiting.delete(entry); active++;
        let released = false;
        entry.resolve(() => {
          if (released) return;
          released = true;
          active = Math.max(0, active - 1);
          drain();
        });
      }
    }
    // Paused/cancelled queued tasks must settle even if every active file stalls.
    if (waiting.size && !timer) timer = setInterval(drain, 150);
    if (!waiting.size && timer) { clearInterval(timer); timer = undefined; }
  }
  return {
    getLimit() { return limit; },
    setLimit(value) {
      const prev = limit;
      limit = fileLimit(value, limit);
      drain();
      if (limit > prev) {
        for (const listener of [...capacityListeners]) {
          try { listener(limit); } catch (_) {}
        }
      }
    },
    onCapacity(listener) {
      if (typeof listener !== 'function') return () => {};
      capacityListeners.add(listener);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        capacityListeners.delete(listener);
      };
    },
    status() {
      return { active, limit, waiting: waiting.size, listeners: capacityListeners.size };
    },
    acquire(stopped) { return new Promise(resolve => { waiting.add({ stopped, resolve }); drain(); }); }
  };
}
module.exports = { DEFAULT_FILES, fileLimit, createFileSlots };
