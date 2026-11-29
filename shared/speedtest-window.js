'use strict';
(() => {
  const el = id => document.getElementById(id);
  const api = window.api, { samples, durationMs } = window.SpeedtestSources;
  const active = new Map(), rows = new Map();
  const network = el('btnNetworkTest'), all = el('btnDownloaderTest');
  const number = new Intl.NumberFormat('zh-CN');
  let disposed = false;
  function applyTheme() {
    try { document.documentElement.dataset.theme = localStorage.getItem('theme') === 'dark' ? 'dark' : 'light'; } catch (_) {}
  }
  applyTheme(); window.addEventListener('storage', applyTheme);
  function speed(n) {
    if (n >= 1e6) return [(n / 1e6).toFixed(2), 'MB/s'];
    if (n >= 1e3) return [(n / 1e3).toFixed(1), 'KB/s'];
    return [n.toFixed(0), 'B/s'];
  }
  const bytes = n => `${number.format(n)} B`;
  const seconds = t => `${t.toFixed(2)} 秒`;
  const status = (node, state, text) => { node.dataset.state = state; node.textContent = text; };
  function draw(slot, data) {
    const hasData = data.bytesReceived > 0;
    const [value, unit] = hasData || data.reason ? speed(data.bytesPerSecond || 0) : ['—', 'MB/s'];
    if (slot === 'network') {
      el('networkSpeed').textContent = value; el('networkUnit').textContent = unit;
      el('networkBits').textContent = hasData ? `${(data.bytesPerSecond * 8 / 1e6).toFixed(2)} Mbps` : '— Mbps';
      el('networkBytes').textContent = bytes(data.bytesReceived); el('networkElapsed').textContent = seconds(data.elapsedSeconds);
    } else {
      const row = rows.get(slot);
      row.speed.textContent = hasData ? `${value} ${unit}` : '—';
      row.details.textContent = `${bytes(data.bytesReceived)} · ${seconds(data.elapsedSeconds)}`;
      if (hasData) row.details.textContent += ` · 峰值 ${data.peakConnections} 连接`;
    }
  }
  function refresh() {
    const baseline = active.get('network');
    network.disabled = Boolean(baseline?.stopping);
    network.textContent = baseline ? (baseline.stopping ? '正在停止…' : '停止并查看结果') : '测网络基准';
    let pending = 0;
    for (const [id, row] of rows) {
      row.button.disabled = active.has(id);
      row.button.textContent = active.has(id) ? '测速中' : row.measured ? '重测' : '单测';
      if (active.has(id)) pending++;
    }
    all.disabled = pending > 0; all.textContent = pending ? `正在测 ${pending} 个来源…` : '同时测三源';
  }
  function archive(slot, result, label) {
    const li = document.createElement('li');
    const name = slot === 'network' ? '网络基准' : samples[slot].label;
    const rate = result.bytesReceived > 0 ? speed(result.bytesPerSecond).join(' ') : '无样本数据';
    li.textContent = `${name} · ${label} · ${rate} · ${bytes(result.bytesReceived)} · ${seconds(result.elapsedSeconds)}`;
    el('records').prepend(li); el('history').hidden = false;
  }
  async function run(slot) {
    if (disposed || active.has(slot)) return;
    const id = crypto.randomUUID?.() || crypto.getRandomValues(new Uint32Array(4)).join('-');
    const job = { id };
    const node = slot === 'network' ? el('networkStatus') : rows.get(slot).status;
    active.set(slot, job); refresh();
    draw(slot, { bytesReceived: 0, elapsedSeconds: 0 });
    const current = () => !disposed && active.get(slot) === job;
    status(node, 'running', slot === 'network' ? '正在连接基准节点…' : '正在获取下载授权并连接样本…');
    try {
      if (!api) throw new Error('请从下载中心打开测速');
      const options = { requestId: id, timeoutMs: durationMs };
      const r = await (slot === 'network' ? api.speedtestNetwork(options) : api.speedtestDownloader({ ...options, source: slot }));
      if (!current()) return;
      draw(slot, r);
      const label = r.reason === 'stopped' ? '已停止' : r.success ? '采样完成' : '测速失败';
      const detail = r.success ? label : `${label} · ${r.error || '尚未收到样本数据'}`;
      status(node, r.success ? 'done' : 'error', detail); archive(slot, r, label);
    } catch (error) {
      if (current()) status(node, 'error', String(error?.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    } finally {
      if (current()) { if (rows.has(slot)) rows.get(slot).measured = true; active.delete(slot); refresh(); }
    }
  }
  for (const [id, item] of Object.entries(samples)) {
    const row = el('sourceRow').content.firstElementChild.cloneNode(true);
    row.dataset.source = id;
    row.querySelector('h3').textContent = item.label;
    const sample = row.querySelector('.sample'); sample.textContent = item.file; sample.title = item.url;
    const button = row.querySelector('button'); button.setAttribute('aria-label', `单独测试 ${item.label}`);
    button.addEventListener('click', () => run(id));
    rows.set(id, { button, speed: row.querySelector('.source-rate'), details: row.querySelector('.source-details'), status: row.querySelector('.state') });
    el('sourceRows').append(row);
  }
  api?.onSpeedtestProgress?.(data => {
    const slot = data.testType === 'network' ? 'network' : data.source;
    if (disposed || active.get(slot)?.id !== data.requestId) return;
    draw(slot, data);
    if (data.bytesReceived > 0) {
      const node = slot === 'network' ? el('networkStatus') : rows.get(slot).status;
      if (node.textContent !== '正在采样…') status(node, 'running', '正在采样…');
    }
  });
  network.addEventListener('click', async () => {
    const job = active.get('network');
    if (!job) return run('network');
    if (job.stopping) return;
    job.stopping = true; refresh();
    try { await api.stopSpeedtest(job.id); }
    catch (error) {
      if (!disposed && active.get('network') === job) { job.stopping = false; refresh(); status(el('networkStatus'), 'error', `停止失败，可重试。${error.message || error}`); }
    }
  });
  all.addEventListener('click', () => Promise.all([...rows.keys()].map(run)));
  el('back').addEventListener('click', () => api?.closeSpeedtestPage());
  window.addEventListener('pagehide', () => {
    disposed = true;
    for (const { id } of active.values()) Promise.resolve(api?.stopSpeedtest(id)).catch(() => {});
    active.clear();
  }, { once: true });
})();
