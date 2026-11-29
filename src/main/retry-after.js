'use strict';
// Shared CNCB discovery/transfer policy. Unsupported or unsafe headers use 60s.
function retryAfterDeadline(value, at = Date.now(), { minimumMs = 1000, fallbackMs = 60000 } = {}) {
  const raw = typeof value === 'string' ? value.trim() : '';
  let duration = NaN;
  if (/^\d+$/.test(raw)) duration = Number(raw) * 1000;
  else if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(raw)) {
    const date = Date.parse(raw);
    if (Number.isFinite(date) && new Date(date).toUTCString() === raw) duration = date - at;
  }
  const deadline = at + Math.max(minimumMs, duration);
  if (!Number.isSafeInteger(duration) || !Number.isSafeInteger(deadline) || Math.abs(deadline) > 8640000000000000) duration = fallbackMs;
  return at + Math.max(minimumMs, duration);
}
module.exports = { retryAfterDeadline };
