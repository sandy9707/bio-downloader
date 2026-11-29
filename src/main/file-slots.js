// A process-wide file budget shared by all start-download batches.
const DEFAULT_FILES = 5;
function fileLimit(value, fallback = DEFAULT_FILES) {
  const count = Number(value);
  return Number.isSafeInteger(count) && count > 0 ? count : fallback;
}
function createFileSlots() {
  let active = 0, limit = DEFAULT_FILES, timer;
  const waiting = new Set();
  function drain() {
    for (const entry of waiting) {
      if (entry.stopped()) { waiting.delete(entry); entry.resolve(null); }
      else if (active < limit) {
        waiting.delete(entry); active++;
        entry.resolve(() => { active--; drain(); });
      }
    }
    // Paused/cancelled queued tasks must settle even if every active file stalls.
    if (waiting.size && !timer) timer = setInterval(drain, 150);
    if (!waiting.size && timer) { clearInterval(timer); timer = undefined; }
  }
  return {
    setLimit(value) { limit = fileLimit(value); drain(); },
    acquire(stopped) { return new Promise(resolve => { waiting.add({ stopped, resolve }); drain(); }); }
  };
}
module.exports = { DEFAULT_FILES, fileLimit, createFileSlots };
