'use strict';
// BioDownloader range engine. Run in a worker to isolate hashing and file I/O.
const fs = require('fs/promises');
const { randomUUID } = require('crypto');
const path = require('path');
const http = require('http');
const https = require('https');
const axios = require('axios');
const { PooledProxyAgent } = require('./proxy-agent');
const lockfile = require('proper-lockfile');
const { errorDetails } = require('../download-diagnostics');
const { Journal, TransferError, digest, writeAll, fingerprint, syncDirectory } = require('./journal');
const { officialUrl, validateRecovery, verifyRecoveryFile, recoveryJournalPath, PIECE_SIZE, ATTEMPT_LIMIT } = require('./cncb-recovery');
const { setTimeout: delay } = require('timers/promises');
const transientCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'EPROTO', 'ERR_STREAM_PREMATURE_CLOSE']);
const exists = async name => { try { await fs.lstat(name); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new TransferError('INVALID_OPTION', `${name} 无效`);
  return value;
}

class NativeTransfer {
  constructor(options) {
    const u = new URL(options.url);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash) throw new TransferError('UNSUPPORTED_URL', '候选内核只支持无内嵌凭据的 HTTP/HTTPS 直链');
    // No implicit environment proxy and no direct fallback. The caller must
    // explicitly choose false or pass its existing Mihomo HTTP proxy object.
    if (options.proxy !== false && (!options.proxy || options.proxy.protocol !== 'http' || !options.proxy.host || !Number.isInteger(options.proxy.port))) throw new TransferError('PROXY_REQUIRED', '必须明确指定代理，或显式选择直连');
    this.options = { connections: 8, blockSize: 4 * 1024 * 1024, timeoutMs: 60000, retryBudgetMs: 15 * 60000,
      retryBaseMs: 1000, retryMaxMs: 30000, progressIntervalMs: 250, lockStaleMs: 15000, onEvent: () => {}, ...options };
    this.rangeTransport = options.rangeTransport === undefined ? 'axios' : options.rangeTransport;
    if (!['axios', 'curl-range'].includes(this.rangeTransport)) throw new TransferError('INVALID_OPTION', '未知 Range transport');
    if (this.rangeTransport === 'curl-range') {
      require('./curl-range').validateCurlOptions(this.options);
      if (options.connections === undefined) this.options.connections = 24;
      if (options.cncbRecovery) throw new TransferError('INVALID_OPTION', 'curl Range 不能混用旧恢复策略');
    }
    this.adaptiveSegments = this.rangeTransport === 'curl-range' ? options.adaptiveSegments !== false : false;
    this.recovery = options.cncbRecovery ? validateRecovery(u.href, options.cncbRecovery) : null;
    if (this.recovery) {
      if (!path.isAbsolute(options.journalDirectory || '')) throw new TransferError('RECOVERY_STATE_DIRECTORY', '恢复日志需要本机 profile 目录');
      this.options.connections = this.recovery.connections; this.options.blockSize = PIECE_SIZE; this.options.expectedSize = this.recovery.manifest.size;
    }
    this.attempts = new Map(); this.retryAt = new Map(); this.cooldownUntil = 0;
    const maxConnections = this.rangeTransport === 'curl-range' ? 24 : 16;
    integer(this.options.connections, 1, maxConnections, '连接数'); integer(this.options.blockSize, 65536, 16 * 1024 * 1024, '分块大小');
    for (const key of ['timeoutMs', 'retryBudgetMs', 'retryBaseMs', 'retryMaxMs', 'progressIntervalMs']) integer(this.options[key], 1, 86400000, key);
    integer(this.options.lockStaleMs, 2000, 60000, '锁超时');
    this.url = u.href; this.destination = path.resolve(options.filename);
    this.sourceKey = digest(this.url); this.completed = new Map(); this.anchors = new Map(); this.active = new Map(); this.controllers = new Set();
    this.stop = new AbortController(); this.running = false;
    this.adaptiveCeiling = this.options.connections;
    this.stableCeilingBlocks = 0;
    this.limit = this.recovery
      ? this.options.connections
      : this.adaptiveSegments
        ? Math.min(6, this.options.connections)
        : Math.min(this.rangeTransport === 'curl-range' ? this.options.connections : 4, this.options.connections);
    this.confirmedBytes = 0; this.networkBytes = 0; this.lastNetworkBytes = 0; this.lastTick = Date.now(); this.goodBlocks = 0;
    this.lastBackoffAt = 0; this.activeResponses = 0;
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: this.options.connections });
    const agentOptions = { keepAlive: true, maxSockets: this.options.connections, maxFreeSockets: this.options.connections, timeout: this.options.timeoutMs };
    this.httpsAgent = this.options.proxy ? new PooledProxyAgent(this.options.proxy, agentOptions) : new https.Agent(agentOptions);
  }
  event(type, details = {}) { try { this.options.onEvent({ type, time: new Date().toISOString(), rangeTransport: this.rangeTransport, ...details }); } catch (_) { /* UI observers cannot corrupt the transfer. */ } }
  pause() { this.stoppedByUser = true; this.stop.abort(); for (const c of this.controllers) c.abort(); }
  check() {
    if (this.fatal) throw this.fatal;
    if (this.stop.signal.aborted) throw new TransferError('PAUSED', '已暂停，断点保留');
  }
  progress(phase = 'downloading') {
    const now = Date.now(), elapsed = Math.max(1, now - this.lastTick);
    const speedBps = (this.networkBytes - this.lastNetworkBytes) * 1000 / elapsed;
    this.lastTick = now; this.lastNetworkBytes = this.networkBytes;
    const receivedBytes = this.confirmedBytes + [...this.active.values()].reduce((n, x) => n + x, 0);
    this.event('progress', { phase, receivedBytes, committedBytes: this.confirmedBytes, totalBytes: this.meta?.size || 0,
      percentage: this.meta ? Math.min(99.9, Math.floor(receivedBytes * 1000 / this.meta.size) / 10) : 0,
      speedBps, connections: this.limit, activeConnections: this.activeResponses, networkBytes: this.networkBytes });
  }
  async retry(operation, block = null) {
    const started = Date.now();
    for (let attempt = 0;; attempt++) {
      this.check();
      try { return await operation(); }
      catch (error) {
        this.check();
        if (!error.retryable && !transientCodes.has(error.code)) throw error;
        // Correlated failures must not repeatedly halve every connection in one
        // outage. Explicit throttling is stronger evidence than a single reset.
        const now = Date.now();
        if (!this.lastBackoffAt || now - this.lastBackoffAt >= 3000) {
          const prevLimit = this.limit;
          const overload = ['HTTP_429', 'HTTP_502', 'HTTP_503', 'HTTP_504'].includes(error.code);
          this.limit = Math.max(1, overload ? Math.floor(prevLimit / 2) : prevLimit - 1);
          if (overload && this.adaptiveSegments) {
            this.adaptiveCeiling = Math.max(2, Math.min(this.adaptiveCeiling, Math.max(this.limit, Math.floor(prevLimit * 0.75))));
            this.stableCeilingBlocks = 0;
          }
          this.lastBackoffAt = now;
          this.goodBlocks = 0;
        }
        const backoff = Math.min(this.options.retryMaxMs, this.options.retryBaseMs * 2 ** Math.min(attempt, 10));
        const waitMs = Math.max(Math.round(backoff * (0.8 + Math.random() * 0.4)), error.retryAfterMs || 0);
        if (Date.now() - started + waitMs > this.options.retryBudgetMs) throw new TransferError('NETWORK_WAIT', '连接持续不可用，已保留断点；网络恢复后可继续', { resumable: true, cause: error, status: error.status, retryAfter: error.retryAfter });
        this.event('retry', { block, attempt: attempt + 1, code: error.code || 'HTTP_RETRY', error: errorDetails(error), waitMs, elapsedMs: Date.now() - started, connections: this.limit });
        try { await delay(waitMs, undefined, { signal: this.stop.signal }); } catch (_) { this.check(); }
      }
    }
  }
  async range(start, end, meta, onChunk = () => {}) {
    this.check();
    if (this.rangeTransport === 'curl-range') return require('./curl-range').curlRange(this, start, end, meta, onChunk);
    const controller = new AbortController(); this.controllers.add(controller);
    let response, readingBody = false;
    try {
      response = await axios({ url: this.url, method: 'GET', responseType: 'stream', proxy: this.url.startsWith('https:') ? false : this.options.proxy,
        signal: controller.signal, timeout: this.options.timeoutMs, maxRedirects: 5, decompress: false,
        httpAgent: this.httpAgent, httpsAgent: this.httpsAgent, validateStatus: () => true,
        headers: { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity', ...(meta ? { 'If-Match': meta.etag } : {}) },
        // Axios rewrites opt.protocol to the HTTP proxy's protocol. href keeps
        // the real redirect target; checking protocol would reject safe HTTPS
        // CDN redirects whenever the user's Mihomo accelerator is enabled.
        beforeRedirect: opt => {
          if (this.url.startsWith('https:') && new URL(opt.href).protocol !== 'https:') throw new TransferError('TLS_DOWNGRADE', '拒绝 HTTPS 降级');
          if (this.recovery && officialUrl(opt.href) !== this.recovery.manifest.url) throw new TransferError('SOURCE_CHANGED', '恢复模式拒绝跳转到未绑定的对象');
        }
      });
      const h = response.headers;
      if (response.status === 429 || response.status >= 500) {
        const at = Date.now();
        const cncb = require('../direct-source-policy').connectionLimit(this.url, 2) === 1;
        const after = require('../retry-after').retryAfterDeadline(h['retry-after'], at, cncb && [429, 503].includes(response.status) ? undefined : { minimumMs: 0, fallbackMs: 0 }) - at;
        throw new TransferError('HTTP_' + response.status, '服务器暂时不可用', { retryable: true, status: response.status, retryAfter: h['retry-after'] || null, retryAfterMs: Math.max(0, Number.isFinite(after) ? after : 0) });
      }
      if (response.status === 412) throw new TransferError('SOURCE_CHANGED', '源文件版本已变化，已停止拼接并保留原文件');
      if (response.status === 404 && this.recovery && meta) throw new TransferError('HTTP_404', '官方清单对象暂不可用', { retryable: true, status: 404 });
      if (response.status >= 400) throw new TransferError('HTTP_' + response.status, `源站拒绝下载（HTTP ${response.status}），原文件保留`);
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(h['content-range'] || ''));
      if (response.status !== 206 || !m || +m[1] !== start || +m[2] !== end || !Number.isSafeInteger(+m[3]) || +m[3] < end + 1 || (meta && +m[3] !== meta.size)) {
        throw new TransferError('RANGE_INVALID', '源站未返回请求的分段，已停止写入');
      }
      if (h['content-encoding'] && h['content-encoding'] !== 'identity') throw new TransferError('ENCODING_CHANGED', '服务器改变了内容编码，不能安全拼接');
      if (h['content-length'] !== undefined && Number(h['content-length']) !== end - start + 1) throw new TransferError('LENGTH_INVALID', '分段响应长度不一致');
      if (!/^"[^"\r\n]*"$/.test(h.etag || '')) throw new TransferError('VALIDATOR_REQUIRED', '源站缺少强 ETag，候选内核暂不对它进行多连接拼接');
      if (meta && h.etag !== meta.etag) throw new TransferError('SOURCE_CHANGED', '源文件 ETag 已变化，已保留原文件');
      const bytes = Buffer.allocUnsafe(end - start + 1); let offset = 0;
      readingBody = true; this.activeResponses++;
      for await (const chunk of response.data) {
        this.check();
        if (offset + chunk.length > bytes.length) throw new TransferError('BODY_OVERRUN', '分段响应超出请求范围');
        chunk.copy(bytes, offset); offset += chunk.length; this.networkBytes += chunk.length; onChunk(offset);
      }
      if (offset !== bytes.length) throw new TransferError('SHORT_BODY', '分段响应提前结束', { retryable: true });
      return { bytes, meta: { size: +m[3], etag: h.etag } };
    } catch (error) {
      error.range = { start, end }; if (response) error.status = response.status;
      throw error;
    } finally { if (readingBody) this.activeResponses--; response?.data.destroy(); this.controllers.delete(controller); }
  }
  blockLength(index) { return Math.min(this.meta.blockSize, this.meta.size - index * this.meta.blockSize); }
  async restore() {
    const records = this.journal.records, header = records[0];
    if (!header || header.type !== 'header' || header.version !== 2 || header.sourceKey !== this.sourceKey) throw new TransferError('JOURNAL_SOURCE', '断点格式或原链接不匹配');
    if ((header.rangeTransport === undefined ? 'axios' : header.rangeTransport) !== this.rangeTransport) throw new TransferError('JOURNAL_TRANSPORT', '断点绑定不同传输实现，拒绝迁移');
    if (header.size !== this.meta.size || header.etag !== this.meta.etag) throw new TransferError('SOURCE_CHANGED', '源文件版本已变化，不能继续原断点');
    if (!same(header.recovery || null, this.recovery ? { strategy: this.recovery.strategy, binding: this.recovery.binding } : null)) throw new TransferError('JOURNAL_SOURCE', '恢复策略或官方清单不匹配，不能复用旧分块');
    this.transferId = header.transferId;
    if (!/^[a-f0-9-]{36}$/.test(this.transferId || '')) throw new TransferError('JOURNAL_CORRUPT', '断点任务标识损坏');
    integer(header.size, 1, Number.MAX_SAFE_INTEGER, '断点文件大小');
    integer(header.blockSize, 65536, 16 * 1024 * 1024, '断点分块大小'); this.meta.blockSize = header.blockSize;
    this.blockCount = Math.ceil(this.meta.size / this.meta.blockSize);
    if (this.blockCount > 1000000) throw new TransferError('TOO_MANY_BLOCKS', '分块数量超出候选内核限制');
    for (const r of records.slice(1)) {
      if (this.recovery && ['attempt', 'retry', 'cooldown'].includes(r.type)) {
        if (r.type === 'cooldown') { integer(r.until, 0, Number.MAX_SAFE_INTEGER, '冷却时间'); this.cooldownUntil = Math.max(this.cooldownUntil, r.until); }
        else {
          integer(r.index, 0, this.blockCount - 1, '重试索引');
          if (r.type === 'attempt') { integer(r.count, 1, ATTEMPT_LIMIT, '请求次数'); if (r.count !== (this.attempts.get(r.index) || 0) + 1) throw new TransferError('JOURNAL_CORRUPT', '请求计数不连续'); this.attempts.set(r.index, r.count); }
          else { integer(r.at, 0, Number.MAX_SAFE_INTEGER, '重试时间'); this.retryAt.set(r.index, r.at); }
        }
      } else if (['piece', 'invalidate'].includes(r.type)) {
        integer(r.index, 0, this.blockCount - 1, '断点索引');
        if (r.type === 'invalidate') { this.completed.delete(r.index); this.anchors.delete(r.index); }
        else {
          if (!/^[a-f0-9]{64}$/.test(r.hash)) throw new TransferError('JOURNAL_CORRUPT', '断点摘要损坏');
          if (!['left', 'right'].every(key => r[key] === null || /^[a-f0-9]{64}$/.test(r[key]))) throw new TransferError('JOURNAL_CORRUPT', '断点边界摘要损坏');
          this.anchors.set(r.index, { left: r.left, right: r.right });
          this.completed.set(r.index, r.hash);
        }
      } else if (!['seal', 'complete', 'receipt', 'published'].includes(r.type)) throw new TransferError('JOURNAL_CORRUPT', '未知断点记录');
    }
    for (const [index, anchors] of this.anchors) this.checkBoundary(index, anchors);
    const stat = await this.data.stat();
    if (stat.size > this.meta.size) throw new TransferError('DATA_SIZE', '临时文件超出源文件大小，已保留现场');
    const last = this.publishedFile ? records.filter(record => record.type === 'published').at(-1) : records[records.length - 1];
    const clean = ['seal', 'published'].includes(last?.type) && same(last.file, fingerprint(stat));
    let verified = 0;
    // Metadata fingerprints are not content checks: a damaged block can retain
    // the same length and mtime. Always verify journaled bytes before reuse.
    {
      this.event('state', { phase: 'checking-local', blocks: this.completed.size });
      for (const [index, hash] of this.completed) {
        this.check();
        const bytes = Buffer.alloc(this.blockLength(index)); let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await this.data.read(bytes, offset, bytes.length - offset, index * this.meta.blockSize + offset);
          if (!bytesRead) break; offset += bytesRead;
        }
        if (offset !== bytes.length || digest(bytes) !== hash) {
          await this.journal.append({ type: 'invalidate', index }); this.completed.delete(index); this.anchors.delete(index);
          this.event('repair', { block: index, reason: 'local-hash-mismatch' });
        } else verified += offset;
      }
    }
    this.confirmedBytes = [...this.completed.keys()].reduce((n, i) => n + this.blockLength(i), 0);
    this.event('resume', { committedBytes: this.confirmedBytes, fast: false, verifiedBytes: verified });
  }
  checkBoundary(index, anchors) {
    const previous = this.anchors.get(index - 1), next = this.anchors.get(index + 1);
    if ((previous && previous.right !== anchors.left) || (next && next.left !== anchors.right)) {
      throw new TransferError('BOUNDARY_MISMATCH', '相邻分块的重叠内容不一致，已停止拼接并保留断点');
    }
  }
  async piece(index) {
    const operation = async () => {
      this.check();
      if (this.recovery) {
        const count = (this.attempts.get(index) || 0) + 1;
        if (count > ATTEMPT_LIMIT) throw new TransferError('PIECE_EXHAUSTED', '分段请求次数已耗尽');
        await this.journal.append({ type: 'attempt', index, count }); this.attempts.set(index, count); this.check();
      }
      this.active.set(index, 0);
      try {
        const start = index * this.meta.blockSize;
        const end = start + this.blockLength(index), from = Math.max(0, start - 32), to = Math.min(this.meta.size, end + 32);
        const { bytes: response } = await this.range(from, to - 1, this.meta, n => this.active.set(index, Math.max(0, Math.min(end - start, n - (start - from)))));
        const anchor = boundary => digest(response.subarray(Math.max(0, boundary - 32) - from, Math.min(this.meta.size, boundary + 32) - from));
        const anchors = { left: start ? anchor(start) : null, right: end < this.meta.size ? anchor(end) : null };
        this.checkBoundary(index, anchors); this.anchors.set(index, anchors);
        const bytes = response.subarray(start - from, end - from), hash = digest(bytes);
        // Ordering is essential: data durable -> journal durable -> progress committed.
        this.check(); await writeAll(this.data, bytes, start); await this.data.sync();
        await this.journal.append({ type: 'piece', index, hash, ...anchors });
        this.completed.set(index, hash); this.confirmedBytes += bytes.length;
        if (!this.recovery) {
          const targetCap = this.adaptiveSegments ? this.adaptiveCeiling : this.options.connections;
          if (++this.goodBlocks >= 2 && this.limit < targetCap) {
            const step = this.adaptiveSegments ? 2 : 4;
            this.limit = Math.min(targetCap, this.limit + step);
            this.goodBlocks = 0;
          } else if (this.adaptiveSegments && this.limit >= this.adaptiveCeiling && this.adaptiveCeiling < this.options.connections) {
            if (++this.stableCeilingBlocks >= 24) {
              this.adaptiveCeiling = Math.min(this.options.connections, this.adaptiveCeiling + 1);
              this.limit = this.adaptiveCeiling;
              this.stableCeilingBlocks = 0;
            }
          }
        }
        this.event('piece', { index, committedBytes: this.confirmedBytes });
      } finally { this.active.delete(index); }
    };
    if (this.recovery) await operation(); else await this.retry(operation, index);
  }
  async recoveryQueue(pending) {
    const queue = [...pending], inFlight = new Set(), exhausted = [];
    try { while (queue.length || inFlight.size) {
      this.check();
      for (let i = 0; i < queue.length && inFlight.size < this.limit;) {
        const index = queue[i];
        if ((this.attempts.get(index) || 0) >= ATTEMPT_LIMIT) { exhausted.push(index); queue.splice(i, 1); continue; }
        if (Date.now() < Math.max(this.cooldownUntil, this.retryAt.get(index) || 0)) { i++; continue; }
        queue.splice(i, 1); let job;
        job = this.piece(index).catch(async error => {
          this.check();
          if (!error.retryable && !transientCodes.has(error.code)) throw error;
          const count = this.attempts.get(index);
          const waitMs = Math.max(Math.min(this.options.retryMaxMs, this.options.retryBaseMs * 2 ** Math.min(count - 1, 10)), error.retryAfterMs || 0);
          const at = Date.now() + waitMs;
          if ([429, 503].includes(error.status)) { this.cooldownUntil = Math.max(this.cooldownUntil, at); await this.journal.append({ type: 'cooldown', until: this.cooldownUntil }); }
          await this.journal.append({ type: 'retry', index, at }); this.retryAt.set(index, at);
          this.event('retry', { block: index, attempt: count, code: error.code, status: error.status, retryAfter: error.retryAfter || null, waitMs, retryAt: at, connections: this.limit });
          if (count >= ATTEMPT_LIMIT) exhausted.push(index); else queue.push(index);
        }).catch(error => { if (!this.stoppedByUser && !this.fatal) this.fatal = error; this.stop.abort(); for (const c of this.controllers) c.abort(); })
          .finally(() => inFlight.delete(job));
        inFlight.add(job);
      }
      if (inFlight.size) await Promise.race(inFlight);
      else if (queue.length) {
        const at = Math.min(...queue.map(index => Math.max(this.cooldownUntil, this.retryAt.get(index) || 0)));
        try { await delay(Math.max(1, Math.min(1000, at - Date.now())), undefined, { signal: this.stop.signal }); } catch (_) { this.check(); }
      }
    } } finally { await Promise.allSettled([...inFlight]); }
    this.check();
    if (exhausted.length) throw new TransferError('PIECE_EXHAUSTED', '部分分段已耗尽十次请求，其他成功分段保留，禁止发布', { exhausted });
  }
  async verifyRecovery(filename) {
    return this.recovery ? verifyRecoveryFile(filename, this.recovery, () => this.check(), this.options.gzipOutputBudget) : { remoteChecksumVerified: false };
  }
  async seal() {
    if (this.safeToSeal && this.data && this.journal) { await this.data.sync(); await this.journal.append({ type: 'seal', file: fingerprint(await this.data.stat()) }); }
  }
  async run() {
    if (this.running) throw new TransferError('ALREADY_RUNNING', '同一任务不能重复启动');
    this.running = true;
    let release, timer, published = false;
    try {
      const parent = await fs.realpath(path.dirname(this.destination)); this.destination = path.join(parent, path.basename(this.destination));
      this.part = this.destination + '.biodl-part'; this.journalPath = this.destination + '.biodl-journal';
      if (this.recovery) {
        const directory = await fs.realpath(this.options.journalDirectory);
        if (await exists(this.journalPath)) throw new TransferError('OTHER_ENGINE', '旧 native 断点不能迁为恢复模式');
        this.journalPath = recoveryJournalPath(this.destination, directory);
      }
      release = await lockfile.lock(this.destination, { realpath: false, stale: this.options.lockStaleMs,
        update: Math.max(1000, Math.floor(this.options.lockStaleMs / 3)), retries: 0,
        onCompromised: () => { this.fatal = new TransferError('LOCK_LOST', '文件写入锁失效，已停止任务'); this.stop.abort(); for (const c of this.controllers) c.abort(); } });
      for (const name of [this.destination, this.part, this.journalPath]) {
        if (await exists(name)) { const s = await fs.lstat(name); if (!s.isFile() || s.isSymbolicLink()) throw new TransferError('UNSAFE_PATH', '目标必须是普通文件'); }
      }
      for (const suffix of ['.st', '.aria2', '.biodl.json']) if (await exists(this.destination + suffix)) throw new TransferError('OTHER_ENGINE', '已有其他引擎断点，不能混用');
      if (this.recovery && await exists(this.journalPath)) {
        const state = await Journal.open(this.journalPath);
        try {
          const header = state.records[0];
          if (header?.sourceKey !== this.sourceKey || header?.recovery?.binding !== this.recovery.binding) throw new TransferError('JOURNAL_SOURCE', '恢复日志来源不匹配');
          this.cooldownUntil = state.records.filter(r => r.type === 'cooldown').reduce((at, r) => { integer(r.until, 0, Number.MAX_SAFE_INTEGER, '冷却时间'); return Math.max(at, r.until); }, 0);
        } finally { await state.close(); }
        while (Date.now() < this.cooldownUntil) { this.check(); try { await delay(Math.min(1000, this.cooldownUntil - Date.now()), undefined, { signal: this.stop.signal }); } catch (_) { this.check(); } }
      }
      if (await exists(this.destination)) {
        // A crash after publishing must never cause an overwrite or new transfer.
        // Verify every journaled piece before acknowledging an existing output.
        if (!(await exists(this.journalPath))) throw new TransferError('OUTPUT_EXISTS', '目标文件已存在但缺少专属内核断点信息，已保留原件');
        this.journal = await Journal.open(this.journalPath); this.data = await fs.open(this.destination, 'r');
        const h = this.journal.records[0]; this.meta = { ...(await (this.recovery ? this.range(0, 0) : this.retry(() => this.range(0, 0)))).meta, blockSize: h?.blockSize };
        const complete = this.journal.records.some(r => r.type === 'complete');
        if (!complete || this.journal.records[0]?.sourceKey !== this.sourceKey) throw new TransferError('OUTPUT_EXISTS', '现有文件不属于已完成的当前任务');
        // An unchanged publication fingerprint is a clean completion. If it is
        // absent (crash during publication) or changed, verify every local block.
        this.publishedFile = true; await this.restore();
        if (this.completed.size !== this.blockCount) throw new TransferError('OUTPUT_CHANGED', '已完成文件被修改，保留原件等待处理');
        // Publication can be interrupted between link(destination) and
        // unlink(part). Only remove our second name for the SAME verified inode;
        // never discard an unrelated partial file that appeared beside it.
        if (await exists(this.part)) {
          const [output, part] = await Promise.all([this.data.stat({ bigint: true }), fs.stat(this.part, { bigint: true })]);
          if (output.ino === 0n || output.dev !== part.dev || output.ino !== part.ino) throw new TransferError('PUBLISH_CONFLICT', '完成文件旁存在无法确认来源的临时文件，已保留两者');
          await fs.unlink(this.part); await syncDirectory(parent);
        }
        const publication = this.journal.records.filter(r => r.type === 'published').at(-1);
        const currentFile = fingerprint(await this.data.stat());
        const verification = await this.verifyRecovery(this.destination);
        if (!same(publication?.file, currentFile)) await this.journal.append({ type: 'published', file: currentFile });
        this.event('complete', { ...verification, size: this.meta.size, recovered: true, percentage: 100 }); return { status: 'completed', size: this.meta.size, recovered: true, ...verification, transferId: this.transferId, receiptAccounts: recordsReceiptAccounts(this.journal.records) };
      }
      await checkPublicationSupport(parent);
      this.event('state', { phase: 'probing' });
      const probe = await (this.recovery ? this.range(0, 0) : this.retry(() => this.range(0, 0)));
      this.meta = { ...probe.meta, blockSize: this.options.blockSize };
      if (this.options.expectedSize !== undefined && this.options.expectedSize !== this.meta.size) throw new TransferError('EXPECTED_SIZE', '源文件大小与任务参考值不一致');
      this.blockCount = Math.ceil(this.meta.size / this.meta.blockSize);
      if (this.blockCount > 1000000) throw new TransferError('TOO_MANY_BLOCKS', '分块数量超出候选内核限制');
      const hasPart = await exists(this.part), hasJournal = await exists(this.journalPath);
      if (hasPart !== hasJournal) throw new TransferError('INCOMPLETE_STATE', '数据与断点记录不配对，已保留现场');
      this.data = await fs.open(this.part, hasPart ? 'r+' : 'wx+');
      this.journal = await Journal.open(this.journalPath, !hasJournal);
      if (hasPart) await this.restore();
      else {
        await this.data.sync();
        this.transferId = randomUUID();
        await this.journal.append({ type: 'header', version: 2, transferId: this.transferId, sourceKey: this.sourceKey, rangeTransport: this.rangeTransport, ...this.meta, ...(this.recovery ? { recovery: { strategy: this.recovery.strategy, binding: this.recovery.binding } } : {}) });
        await syncDirectory(parent);
        if (this.recovery) await syncDirectory(path.dirname(this.journalPath));
      }
      this.safeToSeal = true;
      timer = setInterval(() => this.progress(), this.options.progressIntervalMs);
      const pending = Array.from({ length: this.blockCount }, (_, i) => i).filter(i => !this.completed.has(i));
      // Continuously refill slots: a slow/retrying block cannot hold all healthy
      // workers at a wave barrier. A reduced limit drains existing work naturally.
      if (this.recovery) await this.recoveryQueue(pending);
      const inFlight = new Set();
      let offset = 0;
      while (!this.recovery && (offset < pending.length || inFlight.size)) {
        if (!this.stop.signal.aborted && !this.fatal) {
          while (offset < pending.length && inFlight.size < this.limit) {
            const index = pending[offset++];
            let job;
            job = this.piece(index).catch(error => {
              if (!this.stoppedByUser && !this.fatal) this.fatal = error;
              this.stop.abort(); for (const c of this.controllers) c.abort();
            }).finally(() => inFlight.delete(job));
            inFlight.add(job);
          }
        }
        if (!inFlight.size) break;
        await Promise.race(inFlight);
      }
      this.check();
      this.check();
      if (this.completed.size !== this.blockCount || (await this.data.stat()).size !== this.meta.size) throw new TransferError('NOT_COMPLETE', '仍有未提交分块');
      // A final conditional probe catches changed generations; no whole-file MD5 pass.
      await (this.recovery ? this.range(0, 0, this.meta) : this.retry(() => this.range(0, 0, this.meta)));
      const verification = await this.verifyRecovery(this.part);
      await this.data.sync(); await this.journal.append({ type: 'complete', ...verification });
      await this.data.close(); this.data = null;
      // Atomic no-clobber publication. On filesystems without hardlinks, fail
      // with the fully downloaded part retained instead of overwriting output.
      await fs.link(this.part, this.destination); published = true;
      await syncDirectory(parent); await fs.unlink(this.part); await syncDirectory(parent);
      await this.journal.append({ type: 'published', file: fingerprint(await fs.stat(this.destination)) });
      this.event('complete', { size: this.meta.size, blocks: this.blockCount, percentage: 100, ...verification });
      return { status: 'completed', size: this.meta.size, blocks: this.blockCount, ...verification, transferId: this.transferId, receiptAccounts: [] };
    } catch (error) {
      if (this.stoppedByUser && !this.fatal) {
        await this.seal(); this.event('state', { phase: 'paused', committedBytes: this.confirmedBytes });
        return { status: 'paused', committedBytes: this.confirmedBytes };
      }
      // Error paths deliberately do not create a clean seal. On restart all
      // committed blocks are checked, including after disk/lock failures.
      const e = this.fatal || error;
      this.event('failure', { code: e.code || 'UNKNOWN', error: errorDetails(e), phase: published ? 'published-cleanup' : 'transfer', preserved: true }); throw e;
    } finally {
      clearInterval(timer); for (const c of this.controllers) c.abort();
      const cleanup = await Promise.allSettled([this.data?.close(), this.journal?.close()]);
      try { if (release) await release(); } finally {
      this.httpAgent.destroy(); this.httpsAgent.destroy();
      }
      const failed = cleanup.find(r => r.status === 'rejected'); if (failed) throw failed.reason;
    }
  }
}
async function checkPublicationSupport(directory) {
  const from = path.join(directory, '.biodl-probe-' + randomUUID()), to = from + '.link';
  try {
    const handle = await fs.open(from, 'wx'); await handle.close();
    try { await fs.link(from, to); }
    catch (error) {
      if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS', 'EISDIR'].includes(error.code)) throw new TransferError('FILESYSTEM_UNSUPPORTED', '此磁盘不支持专属内核的安全文件发布');
      throw error;
    }
  } finally { await fs.unlink(to).catch(() => {}); await fs.unlink(from).catch(() => {}); }
}
const recordsReceiptAccounts = records => records.filter(record => record.type === 'receipt').map(record => record.accountKey);
module.exports = { NativeTransfer, TransferError };
