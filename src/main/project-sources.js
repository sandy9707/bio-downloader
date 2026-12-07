'use strict';
const SOURCES = [
  { id: 'cncb', label: 'CNCB / GSA', format: 'mixed', type: 'sra_raw' },
  { id: 'aws', label: 'SRA (AWS)', format: 'sra', type: 'sra_raw' },
  { id: 'ena', label: 'EBI / ENA', format: 'fastq', type: 'ebi_raw' }
];
const { setTimeout: delay } = require('node:timers/promises');
const { performance } = require('node:perf_hooks');
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
const transientCodes = new Set(['ETIMEDOUT', 'ECONNABORTED', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE']);

function retryDelay(error, random) {
  const status = error.response?.status;
  if (!(status ? transientStatuses.has(status) : transientCodes.has(error.code))) return null;
  const header = error.response?.headers?.['retry-after'];
  let waitMs = 0;
  if (header != null) {
    const value = String(header).trim();
    waitMs = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    if (!Number.isFinite(waitMs) || waitMs > 2000) return null;
  }
  return Math.max(waitMs, 250 + Math.floor(random() * 250));
}

function createProjectSources({ discover, ena, head, now = Date.now, clock = () => performance.now(), sleep = delay, random = Math.random, concurrency = 16, budgetMs = 60000 }) {
  const limit = Math.min(16, Math.max(1, Math.trunc(concurrency) || 1));
  const cellCache = new Map();
  const CELL_CACHE_TTL_MS = 5 * 60 * 1000;
  // At most one extra request across all discovery/probe stages in one row.
  async function request(operation, context) {
    context.signal?.throwIfAborted();
    context.started = true;
    try { return await operation(false); }
    catch (error) {
      context.signal?.throwIfAborted();
      const ms = context.retry ? retryDelay(error, random) : null;
      if (ms === null) throw error;
      context.retry = false;
      await sleep(ms, undefined, { signal: context.signal });
      context.signal?.throwIfAborted();
      return operation(true);
    }
  }
  async function probe(url, context) {
    const isCncbArchive = /^https?:\/\/download\d*\.(?:cncb|big)\.ac\.cn\//i.test(url);
    try {
      const response = await request(async () => {
        const value = await head(url, { timeout: 6000, signal: context.signal, proxy: false, maxRedirects: 3, headers: { 'Accept-Encoding': 'identity' } });
        const ct = String(value.headers?.['content-type'] || '');
        const burst404 = isCncbArchive && value.status === 404 && /text\/html/i.test(ct);
        if (transientStatuses.has(value.status) || burst404) {
          throw Object.assign(new Error(`HTTP ${value.status}`), { response: { ...value, status: burst404 ? 503 : value.status } });
        }
        return value;
      }, context);
      const status = response.status;
      if (status === 404 || status === 410) return { state: 'notfound', status };
      if (status !== 200 || /text\/html|(?:application|text)\/xml/i.test(response.headers?.['content-type'] || '')) return { state: 'unknown', status };
      const size = Number(response.headers?.['content-length']);
      return { state: 'available', status, size: Number.isSafeInteger(size) && size > 0 ? size : 0 };
    } catch (error) {
      const status = error.response?.status;
      return { state: [404,410].includes(status) ? 'notfound' : 'error', status, error: error.message };
    }
  }
  function normalizeFormatMode(raw) {
    const v = String(raw || 'all').trim().toLowerCase();
    return v === 'sra' || v === 'fastq' ? v : 'all';
  }
  async function resolveRow(run, source, context, formatMode = 'all') {
    if (!/^(SRR|ERR|DRR|CRR)\d+$/.test(run)) throw new Error('无效 Run 编号');
    const fmt = normalizeFormatMode(formatMode);
    const isCrr = /^CRR/.test(run);
    try {
      let candidates, discovery;
      if (source === 'cncb') {
        context.signal?.throwIfAborted();
        context.started = true;
        if (!isCrr && fmt === 'fastq') {
          discovery = await discover(run, { fastqOnly: true });
          context.signal?.throwIfAborted();
          if (discovery.state === 'no_fastq_link') {
            return { run, state: 'no_format', reason: 'CNCB 国内镜像此 Run 暂无 FASTQ（可切换 SRA 或使用 EBI / ENA）', files: [], discovery };
          }
          if (!discovery.urls?.length && !discovery.files?.length) {
            return { run, state: ['no_exact_run_link', 'no_official_file_link'].includes(discovery.state) ? 'notfound' : /unavailable|limited/.test(discovery.state) ? 'error' : 'unknown', discovery };
          }
          candidates = discovery.files || discovery.urls.map(url => ({
            name: new URL(url).pathname.split('/').pop(),
            url,
            format: 'fastq'
          }));
        } else {
          discovery = await discover(run, { fastqOnly: false }); // shared CNCB lane owns cooldown and request pacing
          context.signal?.throwIfAborted();
          if (!discovery.url && !discovery.files?.length) return { run, state: ['no_exact_run_link','no_official_file_link'].includes(discovery.state) ? 'notfound' : /unavailable|limited/.test(discovery.state) ? 'error' : 'unknown', discovery };
          candidates = discovery.files || [{ name: `${run}.sra`, url: discovery.url, format: 'sra' }];
          if (!isCrr && fmt === 'sra') {
            candidates = candidates.filter(c => (c.format || (String(c.name || '').toLowerCase().endsWith('.sra') ? 'sra' : 'fastq')) === 'sra');
            if (!candidates.length) return { run, state: 'no_format', reason: 'CNCB 国内镜像此 Run 暂无 SRA（仅提供 FASTQ）', files: [], discovery };
          }
        }
      } else if (source === 'aws') {
        if (fmt === 'fastq') return { run, state: 'no_format', reason: 'AWS / SRA 仅提供 .sra 格式，不提供 FASTQ', files: [] };
        if (!/^SRR\d+$/.test(run)) return { run, state: 'unknown', reason: '没有已支持的官方 AWS 对象定位规则' };
        candidates = [{ name: `${run}.sra`, url: `https://sra-pub-run-odp.s3.amazonaws.com/sra/${run}/${run}`, format: 'sra' }];
      } else if (source === 'ena') {
        if (fmt === 'sra') return { run, state: 'no_format', reason: 'EBI / ENA 仅提供 FASTQ 格式，不提供 .sra', files: [] };
        if (isCrr) return { run, state: 'unknown', reason: '未取得官方 CRR / INSDC 映射，不查询猜测的 ENA Run' };
        candidates = await request(refresh => ena.list(run, { refresh, singleAttempt: true }), context);
        context.signal?.throwIfAborted();
        if (!candidates.length) return { run, state: 'no_files', reason: 'ENA 记录未返回下载文件；不代表全库不存在' };
      } else throw new Error('无效来源');
      if (candidates.length > 8) return { run, state: 'unknown', reason: '单 Run 文件数超过本次核验上限 8；未将抽样作为完整可用' };
      // Probe paired-end mates concurrently so 2-file runs finish in 1 RTT instead of 2.
      const checkedList = await Promise.all(candidates.map(candidate => probe(candidate.url, context)));
      const files = [];
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const checked = checkedList[i];
        if (checked.state !== 'available') return { run, ...checked, files: [], reason: '文件 HEAD 未核实可达' };
        if (checked.size && candidate.size && checked.size !== candidate.size) return {run,state:'unknown',files:[],reason:'HEAD 大小与官方 metadata 精确字节冲突'};
        files.push({ ...candidate, size: candidate.size || checked.size || 0, source, format: candidate.format || (source === 'ena' ? 'fastq' : 'sra'), folder: candidate.format === 'fastq' || source === 'ena' ? run : undefined, networkMode: 'direct', sourceDiscovery: discovery });
      }
      return { run, state: 'available', files };
    } catch (error) { return { run, state: 'error', error: error.message }; }
  }
  async function inspect(runs) {
    const selected = [...new Set(runs)].slice(0, 1), deadline = now() + budgetMs;
    const rows = SOURCES.map(source => ({ ...source, results: [] }));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
      while (next < selected.length && now() < deadline) {
        const run = selected[next++];
        for (const row of rows) {
          if (now() >= deadline) { row.results.push({ run, state: 'unknown', reason: '本次核验时间预算已用完' }); continue; }
          row.results.push(await resolve(run, row.id));
        }
      }
    }));
    return rows.map(row => {
      row.checked = row.results.filter(result => !result.reason?.includes('预算')).length;
      row.total = runs.length;
      row.availableRuns = row.results.filter(result => result.state === 'available').map(result => result.run);
      row.partial = row.checked < runs.length;
      const states = new Set(row.results.map(result => result.state));
      row.state = row.availableRuns.length ? (row.partial || row.availableRuns.length !== runs.length ? 'partial' : 'available') : states.has('error') ? 'error' : states.has('unknown') || row.partial ? 'unknown' : 'notfound';
      row.recommended = row.id === 'cncb' && row.availableRuns.length > 0;
      return row;
    });
  }
  // Shared across renderer generations, source columns and direct callers.
  let checking = 0;
  const waiting = [];
  async function resolve(run, source, signal, formatMode = 'all', forceRefresh = false) {
    signal?.throwIfAborted();
    const fmt = normalizeFormatMode(formatMode);
    const cacheKey = `${run}|${source}|${fmt}`;
    if (!forceRefresh) {
      const hit = cellCache.get(cacheKey);
      if (hit && hit.expires > now()) {
        return { ...hit.result, latencyMs: 1 };
      }
    }
    if (checking >= limit) {
      await new Promise((acquire, reject) => {
        const granted = () => {
          signal?.removeEventListener('abort', cancelled);
          acquire();
        };
        const cancelled = () => {
          const index = waiting.indexOf(granted);
          if (index >= 0) waiting.splice(index, 1);
          reject(signal.reason);
        };
        waiting.push(granted);
        signal?.addEventListener('abort', cancelled, { once: true });
      });
    } else checking++;
    try {
      signal?.throwIfAborted();
      const startedAt = clock();
      const context = { signal, started: false, retry: true };
      const result = await resolveRow(run, source, context, fmt);
      signal?.throwIfAborted();
      // Wall duration of this Run/source including discovery, all HEADs and backoff;
      // excludes waiting for a scheduler slot. Synthetic/unsupported rows have no value.
      if (context.started) result.latencyMs = Math.max(0, Math.round(clock() - startedAt));
      if (result.state === 'available' || result.state === 'no_format') {
        if (cellCache.size >= 4096) cellCache.delete(cellCache.keys().next().value);
        cellCache.set(cacheKey, { result, expires: now() + CELL_CACHE_TTL_MS });
      }
      return result;
    } finally {
      const next = waiting.shift();
      if (next) next(); else checking--;
    }
  }
  const groups = new Map();
  function cancel(key) {
    const group = groups.get(key);
    if (!group) return false;
    for (const controller of group) controller.abort();
    return true;
  }
  async function check(runs, source, key, formatMode = 'all', forceRefresh = false) {
    if (!SOURCES.some(item => item.id === source)) throw new Error('无效的指定下载来源');
    if (!Array.isArray(runs) || runs.length > 100) throw new Error('单次来源核验最多 100 个 Run');
    const fmt = normalizeFormatMode(formatMode);
    const controller = new AbortController();
    let group;
    if (key) {
      group = groups.get(key) || new Set();
      groups.set(key, group);
      group.add(controller);
    }
    const normalized = runs.map(run => String(run).toUpperCase());
    const unique = [...new Set(normalized)];
    const results = new Map();
    let next = 0;
    try {
      await Promise.all(Array.from({ length: Math.min(limit, unique.length) }, async () => {
        while (next < unique.length && !controller.signal.aborted) {
          const run = unique[next++];
          try { results.set(run, await resolve(run, source, controller.signal, fmt, forceRefresh)); }
          catch (error) { results.set(run, { run, state: 'error', error: error.message }); }
        }
      }));
      controller.signal.throwIfAborted();
      return normalized.map(run => results.get(run));
    } finally {
      if (group) {
        group.delete(controller);
        if (!group.size) groups.delete(key);
      }
    }
  }
  async function files(runs, source) {
    if (!SOURCES.some(item => item.id === source)) throw new Error('无效的指定下载来源');
    if (runs.length > 100) throw new Error('单次来源校验最多 100 个 Run；请在编号框分批校验，未检查编号不会自动入队');
    const files = [], deadline = now() + 120000;
    // Explicit adoption is atomic: never omit a failed run or switch source.
    for (const run of runs) {
      if (now() >= deadline) throw new Error('本批来源校验已达 120 秒预算，队列未替换；请缩小编号范围后重试');
      const result = await resolve(run.toUpperCase(), source);
      if (result.state !== 'available') throw new Error(`${run} 在指定来源 ${source} 未核实可用（${result.state}）；不会自动更换来源或文件格式，请缩小编号范围或重试`);
      files.push(...result.files);
    }
    return files;
  }
  return { inspect, files, resolve, check, cancel };
}
module.exports = { createProjectSources, SOURCES };
