/* Direct browser probes. Load the source configuration before this script. */
(function (host) {
  'use strict';
  const ids = ['cngb', 'sra', 'ebi', 'gsa'];
  const empty = { method: null, latencyMs: null, bytes: 0, durationMs: null, bytesPerSecond: null, smallSample: false, cached: false };
  function fail(code, message) { return Object.assign(new Error(message), { code }); }
  function https(value) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw Error('需要公开 HTTPS 地址');
    return url;
  }
  function create({ sources = [], sampleBytes = 2097152, ttlMs = 300000, timeoutMs = 20000, onResult = () => {} } = {}, env = host) {
    if (!Number.isSafeInteger(sampleBytes) || sampleBytes < 1 || sampleBytes > 4194304) throw Error('测速样本需在 1 至 4194304 字节之间');
    if (sources.length > 4 || new Set(sources.map(s => s.id)).size !== sources.length) throw Error('最多支持四个不同的来源');
    const now = () => env.performance.now();
    const cache = new Map();
    let current, serial = 0;
    // Ignore the first HEAD (connection setup). Report the fastest successful
    // warm HEAD. Image hosts allow opaque HEAD timing, but not HTTP status reads.
    async function headLatency(url, signal, mode) {
      const measured = [];
      for (let i = 0; i < 3 && !signal.aborted; i++) {
        const child = new AbortController();
        const abort = () => child.abort();
        signal.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(abort, Math.min(timeoutMs, 1500));
        try {
          const start = now();
          const response = await env.fetch(url, { method: 'HEAD', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', mode, signal: child.signal });
          if (i && (response.ok || (mode === 'no-cors' && response.type === 'opaque'))) measured.push(now() - start);
        } catch (_) { /* A failed HEAD does not invalidate the download sample. */ }
        finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
      }
      return measured.length ? Math.min(...measured) : null;
    }
    async function range(source, signal) {
      const started = now();
      const response = await env.fetch(https(source.url), { method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', headers: { Range: `bytes=0-${sampleBytes - 1}` }, signal });
      const headersAt = now();
      if (response.type === 'opaque' || response.status !== 206 || !response.body || /text\/html|application\/(?:problem\+)?json/i.test(response.headers.get('content-type') || '')) {
        if (response.body) response.body.cancel().catch(() => {});
        throw Error('来源未返回可读取的分段数据');
      }
      const reader = response.body.getReader();
      try {
        const header = response.headers.get('content-range');
        const parts = header && /^bytes 0-(\d+)\/(\d+|\*)$/i.exec(header);
        if (header && (!parts || +parts[1] >= sampleBytes || (parts[2] !== '*' && +parts[2] <= +parts[1]))) throw Error('来源返回了错误的分段范围');
        const length = response.headers.get('content-length');
        const expected = parts ? Number(parts[1]) + 1 : length !== null ? Number(length) : sampleBytes;
        if (!Number.isSafeInteger(expected) || expected < 1 || expected > sampleBytes || (length !== null && Number(length) !== expected)) throw Error('来源返回了无效的样本长度');
        let bytes = 0, firstAt = null, firstChunkBytes = 0;
        while (bytes < expected) {
          const { value, done } = await reader.read();
          if (done) break;
          if (firstAt === null && value.byteLength) { firstAt = now(); firstChunkBytes = value.byteLength; }
          bytes += value.byteLength;
          if (bytes > expected) throw Error('响应超过请求的字节范围');
        }
        if (bytes !== expected) throw Error('样本传输中断');
        const end = now();
        const singleChunk = firstChunkBytes === bytes || end <= firstAt;
        const durationMs = end - (singleChunk ? headersAt : firstAt);
        if (durationMs <= 0) throw Error('计时精度不足，请重测');
        const timedBytes = singleChunk ? bytes : bytes - firstChunkBytes;
        return { method: 'range', firstByteMs: firstAt - started, durationMs, bytes, timedBytes, bytesPerSecond: timedBytes * 1000 / durationMs, smallSample: singleChunk || timedBytes < 131072 || durationMs < 50 };
      } finally { reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    async function imageProbe(source, signal) {
      const image = source.image, url = https(image.url);
      if (url.origin !== https(source.url).origin || ![image.width, image.height, image.bytes].every(n => Number.isSafeInteger(n) && n > 0) || image.bytes > 4194304) throw Error('缺少同来源的已验证图片样本');
      async function load() {
        if (signal.aborted) throw Error('已停止');
        url.searchParams.set('_lite_probe', Date.now().toString(36) + '-' + (++serial));
        const started = now();
        await new Promise((resolve, reject) => {
          const img = new env.Image();
          img.referrerPolicy = 'no-referrer';
          const clean = () => { img.onload = img.onerror = null; signal.removeEventListener('abort', abort); };
          const abort = () => { clean(); img.removeAttribute('src'); reject(Error('已停止')); };
          img.onload = () => { clean(); img.naturalWidth === image.width && img.naturalHeight === image.height ? resolve() : reject(Error('图片尺寸与验证记录不符')); };
          img.onerror = () => { clean(); reject(Error('来源图片加载失败')); };
          signal.addEventListener('abort', abort, { once: true });
          img.src = url.href;
        });
        return now() - started;
      }
      const firstLoadMs = await load();
      if (firstLoadMs <= 0) throw Error('图片样本计时精度不足');
      return { method: 'image', firstLoadMs, durationMs: firstLoadMs, bytes: image.bytes, bytesPerSecond: image.bytes * 1000 / firstLoadMs, smallSample: image.bytes < 131072 || firstLoadMs < 50 };
    }
    async function one(source, batch, force) {
      const emit = row => { if (current === batch) onResult({ ...row }); return row; };
      const prior = cache.get(source.id);
      if (!force && prior && now() - prior.at < ttlMs) return emit({ ...prior.row, cached: true });
      const base = { ...empty, id: source.id };
      emit({ ...base, status: 'running', message: '测速中' });
      const request = new AbortController();
      const abort = () => request.abort();
      if (batch.signal.aborted) abort();
      batch.signal.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, timeoutMs);
      try {
        if (!source.url) throw fail('config', '暂无已验证的测速样本');
        const target = https(source.url);
        const headUrl = source.imageOnly && source.image ? https(source.image.url) : target;
        if (headUrl.origin !== target.origin) throw Error('测速样本须位于同一来源');
        const latencyMs = await headLatency(headUrl, request.signal, source.imageOnly ? 'no-cors' : 'cors');
        if (request.signal.aborted) throw Error('测速已停止');
        let data;
        try {
          if (source.imageOnly) throw Error('仅配置图片样本');
          data = await range(source, request.signal);
        } catch (error) {
          if (request.signal.aborted || !source.image) throw error;
          data = await imageProbe(source, request.signal);
        }
        if (request.signal.aborted) throw Error('已停止');
        const message = (data.method === 'image' ? '同来源图片估算' : '文件分段实测') + (data.smallSample ? ' · 小样本，仅供参考' : '');
        const row = { ...base, ...data, latencyMs, status: 'ok', message };
        if (current === batch) cache.set(source.id, { row, at: now() });
        return emit(row);
      } catch (error) {
        const cancelled = batch.signal.aborted;
        const reason = cancelled ? 'cancel' : request.signal.aborted ? 'timeout' : error.code || 'unreadable';
        const message = cancelled ? '已取消' : reason === 'timeout' ? '来源响应超时' : error instanceof TypeError ? '浏览器无法读取样本（跨域或网络限制）' : error.message;
        return emit({ ...base, status: cancelled ? 'cancelled' : 'unavailable', reason, message });
      } finally { clearTimeout(timer); batch.signal.removeEventListener('abort', abort); }
    }
    return {
      cancel() { if (current) current.abort(); },
      async run({ force = false } = {}) {
        if (current) current.abort();
        const batch = current = new AbortController();
        try { return await Promise.all(sources.map(source => one(source, batch, force))); }
        finally { if (current === batch) current = null; }
      }
    };
  }
  function recommend(rows) {
    if (rows.some(row => row.status === 'cancelled')) return { plan: null, text: '本次测速已取消。' };
    const valid = rows.filter(row => row.status === 'ok' && Number.isFinite(row.bytesPerSecond) && row.bytesPerSecond >= 0);
    if (!valid.length) return { plan: null, text: '没有取得有效速度，无法判断适合的版本。请重新测速。' };
    const fast = valid.find(row => row.bytesPerSecond > 400000);
    if (!fast) return { plan: 'pro', text: '本次已测来源均未超过 400 KB/s，推荐 Pro。' };
    const basis = (fast.method === 'image' ? '图片估算' : '文件实测') + (fast.smallSample ? '，小样本' : '');
    return { plan: 'lite', text: `${String(fast.id).toUpperCase()} 超过 400 KB/s（${basis}），推荐 Lite。` };
  }
  function bind(root, config) {
    if (!root || root.dataset.speedtestBound) return;
    const start = root.querySelector('[data-start]'), cancel = root.querySelector('[data-cancel]'), summary = root.querySelector('[data-summary]'), link = root.querySelector('[data-recommend]');
    if (!start || !cancel || !summary || !link) return;
    root.dataset.speedtestBound = 'true';
    const configured = Array.isArray(config) ? config : [];
    const sources = ids.map(id => configured.find(source => source.id === id) || { id });
    const widget = create({ sources, onResult(row) {
      const line = root.querySelector(`[data-source="${row.id}"]`);
      if (!line) return;
      const set = (name, text) => { const cell = line.querySelector(`[data-${name}]`); if (cell) cell.textContent = text; };
      set('latency', row.latencyMs == null ? '—' : `${Math.round(row.latencyMs)} ms（预热后 HEAD 最佳）`);
      set('speed', row.bytesPerSecond == null ? '—' : `${(row.bytesPerSecond / 1000000).toFixed(2)} MB/s`);
      const timing = row.method === 'image' ? ` · 整图 ${Math.round(row.firstLoadMs)} ms` : row.method === 'range' ? ` · 首字节 ${Math.round(row.firstByteMs)} ms` : '';
      set('status', row.message + timing + (row.cached ? ' · 缓存' : ''));
    } });
    let tested = false;
    cancel.hidden = true; cancel.disabled = true;
    cancel.addEventListener('click', () => widget.cancel());
    start.addEventListener('click', async () => {
      start.disabled = true; cancel.hidden = false; cancel.disabled = false; link.hidden = true;
      summary.textContent = '正在从当前浏览器连接四个数据来源…';
      const rows = await widget.run({ force: tested });
      tested = true; start.disabled = false; cancel.hidden = true; cancel.disabled = true; start.textContent = '重新测速';
      if (rows.some(r => r.status === 'cancelled')) { summary.textContent = '本次测速已取消，可重新测速。'; return; }
      const rec = recommend(rows);
      summary.textContent = rec.text;
      if (!rec.plan) { link.hidden = true; return; }
      link.href = rec.plan !== 'lite' ? root.dataset.proUrl || 'https://biodown-pro.ye.aimeals.cn/' : root.dataset.liteUrl || '/download';
      link.textContent = rec.plan !== 'lite' ? '查看 Pro' : '试用 Lite'; link.hidden = false;
    });
    return widget;
  }
  const api = { create, bind, recommend };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (host.document) {
    host.LiteSourceSpeedtest = api;
    const init = () => bind(host.document.querySelector('#source-speedtest'), host.LiteSpeedSources);
    if (host.document.readyState === 'loading') host.document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
  }
})(globalThis);
