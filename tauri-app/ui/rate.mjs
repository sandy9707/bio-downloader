// Display-only projection. No wallclock, timer, transport or transfer authority.
import { safeUnsigned, formatBytes } from './state.mjs';
const WINDOW = 4000;
const age = value => value === null || safeUnsigned(value);
export function decodeRateSample(value) {
  if (!value || Array.isArray(value) || value.version !== 1 || value.window_ms !== WINDOW || value.bucket_ms !== 250 || !age(value.sample_age_ms) || !age(value.last_progress_age_ms)) return null;
  const { status, sample_age_ms:s, last_progress_age_ms:p } = value;
  if (status === 'fresh' ? s === null || p === null || p < s
    : status === 'warming_up' ? s === null || (p !== null && p < s)
    : status === 'no_progress' ? s === null || (p !== null && (p < WINDOW || p < s))
    : status === 'not_running' ? s !== null || p !== null : true) return null;
  return { version:1, window_ms:WINDOW, bucket_ms:250, sample_age_ms:s, last_progress_age_ms:p, status };
}
// mergeOne replaces task references only on acceptance. Never infer acceptance
// from an arriving payload, list success, ready flag or summary response.
export function acceptRates(previous, before, after, now) {
  const rates = new Map();
  const buffered = new Set(before.buffered);
  for (const [id, task] of after.tasks) {
    if (task.process_epoch !== after.epoch) continue;
    if (before.epoch === after.epoch && before.tasks.get(id) === task) {
      if (previous.has(id)) rates.set(id, previous.get(id));
    } else if (!buffered.has(task) && Number.isFinite(now) && now >= 0) {
      // Buffered arrivals may be arbitrarily old when identity is confirmed.
      // Do not revive them; wait for a genuinely newer accepted snapshot.
      rates.set(id, { task, acceptedAt:now, observedAt:now, invalidated:null, sample:decodeRateSample(task.rate_sample) });
    }
  }
  return rates;
}
const unknown = reason => ({ kind:'unknown', bps:null, reason });
export function projectRate(task, anchor, now, trusted = true) {
  if (!trusted || task?.persistence_fault) return unknown('通信或任务状态未确认');
  if (!task) return unknown('尚无进度样本');
  if (task.state !== 'running') return { kind:'notRunning', bps:0 };
  if (task.needs_authorization) return unknown('当前进度待确认');
  if (!anchor || anchor.task !== task) return unknown('尚无已确认的新样本');
  const s = anchor.sample;
  if (!s) return unknown(task.rate_sample == null ? '旧快照无速率时效信息' : '速率样本格式未确认');
  // Only this display-owned anchor is advanced; never mutate the task DTO.
  // Equal-time row/aggregate reads are idempotent. Invalidation is sticky until
  // the reducer accepts a new task object and acceptRates creates a new anchor.
  const invalidate = reason => { anchor.invalidated = reason; return unknown(reason); };
  if (anchor.invalidated) return unknown(anchor.invalidated);
  const elapsed = now - anchor.acceptedAt;
  if (!Number.isFinite(now) || !Number.isFinite(elapsed) || elapsed < 0 || elapsed > Number.MAX_SAFE_INTEGER || !Number.isFinite(anchor.observedAt) || now < anchor.observedAt) return invalidate('测量时钟未确认');
  anchor.observedAt = now;
  const sampleAge = s.sample_age_ms === null ? null : s.sample_age_ms + elapsed;
  const progressAge = s.last_progress_age_ms === null ? null : s.last_progress_age_ms + elapsed;
  if ((sampleAge !== null && sampleAge > Number.MAX_SAFE_INTEGER) || (progressAge !== null && progressAge > Number.MAX_SAFE_INTEGER)) return invalidate('速率样本已过期，当前进度待确认');
  if (s.status === 'not_running') return task.bytes_per_second === 0 ? { kind:'notRunning', bps:0 } : unknown('速率样本状态未确认');
  // NoProgress already includes old progress ages by definition. It remains
  // a recent host confirmation only for a window after this DTO was accepted.
  if (elapsed >= WINDOW || (s.status !== 'no_progress' && (sampleAge >= WINDOW || (progressAge !== null && progressAge >= WINDOW)))) return invalidate('速率样本已过期，当前进度待确认');
  if (s.status === 'no_progress') return task.bytes_per_second === 0 ? { kind:'knownHostNoProgress', bps:0 } : unknown('速率样本状态未确认');
  if (s.status === 'warming_up') return Number.isFinite(task.bytes_per_second) && task.bytes_per_second >= 0 && task.bytes_per_second <= Number.MAX_SAFE_INTEGER && (s.last_progress_age_ms !== null || task.bytes_per_second === 0) ? { kind:'warming', bps:null } : unknown('速率样本状态未确认');
  return Number.isFinite(task.bytes_per_second) && task.bytes_per_second >= 0 && task.bytes_per_second <= Number.MAX_SAFE_INTEGER ? { kind:'fresh', bps:task.bytes_per_second } : unknown('速率数值未确认');
}
export function aggregateRates(tasks, rates, now, trusted = true) {
  if (!trusted) return { bps:null, unknown:0 };
  let bps = 0, unknownCount = 0;
  for (const [id, task] of tasks) {
    const view = projectRate(task, rates.get(id), now, trusted);
    if (view.bps === null) unknownCount++; else bps += view.bps;
  }
  return { bps:unknownCount || !Number.isFinite(bps) || bps > Number.MAX_SAFE_INTEGER ? null : bps, unknown:unknownCount };
}
export function rateText(view) {
  if (view.kind === 'unknown') return `— · ${view.reason}`;
  if (view.kind === 'warming') return '— · 正在积累写入样本';
  if (view.kind === 'knownHostNoProgress') return '0 B/s · 宿主确认：近4秒无新增写入';
  if (view.kind === 'notRunning') return '0 B/s · 当前未传输';
  return `${formatBytes(view.bps)}/s · 近4秒写入窗口`;
}
