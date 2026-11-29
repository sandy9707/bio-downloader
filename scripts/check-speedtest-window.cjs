'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const root = path.resolve(__dirname, '..');
const ui = fs.readFileSync(path.join(root, 'shared/speedtest-window.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'speedtest.html'), 'utf8');
const samples = require('../shared/speedtest-sources');

class Element {
  constructor() { this.handlers = {}; this.parts = new Map(); this.children = []; this.dataset = {}; this.textContent = ''; }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  querySelector(name) { if (!this.parts.has(name)) this.parts.set(name, new Element()); return this.parts.get(name); }
  setAttribute(name, value) { this[name] = value; }
  append(child) { this.children.push(child); }
  prepend(child) { this.children.unshift(child); }
  click() { assert(!this.disabled); return this.handlers.click(); }
}
async function check() {
  assert(!/<select\b/i.test(html));
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  const el = id => elements.get(id), window = new Element();
  el('sourceRow').content = { firstElementChild: { cloneNode: () => new Element() } };
  const active = new Map(), stops = [];
  let progress, closed = 0;
  function begin(options) {
    assert(!active.has(options.requestId)); assert(!('engine' in options)); assert(!('url' in options));
    return new Promise((resolve, reject) => active.set(options.source || 'network', { options, resolve, reject }));
  }
  window.api = { onSpeedtestProgress(fn) { progress = fn; }, speedtestNetwork: begin, speedtestDownloader: begin,
    stopSpeedtest(id) { stops.push(id); return Promise.resolve({ stopped: true }); }, closeSpeedtestPage() { closed++; } };
  window.SpeedtestSources = samples;
  vm.runInNewContext(ui, { window, crypto: require('node:crypto').webcrypto, localStorage: { getItem: () => 'light' },
    document: { documentElement: new Element(), getElementById: el, createElement: () => new Element() } });
  const rows = Object.fromEntries(el('sourceRows').children.map(node => [node.dataset.source, node]));
  const ids = Object.keys(rows);
  assert.deepEqual(ids, ['cncb', 'sra', 'ebi']);
  const btn = id => rows[id].querySelector('button'), state = id => rows[id].querySelector('.state');
  const all = el('btnDownloaderTest'), baseline = el('btnNetworkTest');
  const sample = { bytesReceived: 80000, bytesPerSecond: 40000, elapsedSeconds: 2, peakConnections: 4 };
  const results = { ...sample, success: true, reason: 'duration' };
  const net = baseline.click(), group = all.click();
  assert.equal(all.disabled, true); assert.match(baseline.textContent, /停止/);
  assert.deepEqual([...active.keys()], ['network', ...ids]);
  assert.equal(new Set([...active.values()].map(job => job.options.requestId)).size, 4);
  progress({ ...sample, testType: 'downloader', source: 'sra', requestId: active.get('cncb').options.requestId });
  assert.equal(rows.sra.querySelector('.source-rate').textContent, '—');
  progress({ ...sample, testType: 'downloader', source: 'sra', requestId: active.get('sra').options.requestId });
  assert.match(rows.sra.querySelector('.source-rate').textContent, /40.0 KB\/s/);
  assert.match(rows.sra.querySelector('.source-details').textContent, /4 连接/);
  await baseline.click(); assert.deepEqual(stops, [active.get('network').options.requestId]);
  active.get('network').resolve({ ...results, success: false, reason: 'stopped', error: '尚未收到样本数据', bytesReceived: 0, bytesPerSecond: 0 });
  await net;
  assert.equal(el('networkBytes').textContent, '0 B'); assert.equal(el('networkSpeed').textContent, '0');
  assert.equal(el('networkUnit').textContent, 'B/s'); assert.match(el('networkStatus').textContent, /已停止.*尚未收到/);
  const old = active.get('cncb'); old.reject(Error('源站暂时不可用'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(btn('cncb').disabled, false); assert.match(state('cncb').textContent, /暂时不可用/);
  assert.equal(btn('sra').disabled, true);
  const retry = btn('cncb').click();
  assert.notEqual(old.options.requestId, active.get('cncb').options.requestId);
  progress({ ...sample, testType: 'downloader', source: 'cncb', requestId: old.options.requestId });
  assert.equal(rows.cncb.querySelector('.source-rate').textContent, '—');
  for (const id of ids) active.get(id).resolve(results);
  await Promise.all([group, retry]); assert.equal(el('records').children.length, 4);
  assert.equal(all.disabled, false); assert.equal(el('history').hidden, false);
  const running = [baseline.click(), btn('ebi').click()];
  assert.equal(btn('sra').disabled, false);
  const expected = [active.get('network').options.requestId, active.get('ebi').options.requestId];
  el('back').click(); assert.equal(closed, 1);
  window.handlers.pagehide(); assert.deepEqual(stops.slice(1), expected);
  for (const id of ['network', 'ebi']) active.get(id).resolve(results);
  await Promise.all(running); assert.equal(el('records').children.length, 4);
  console.log('SPEEDTEST_WINDOW_OK', JSON.stringify({ simultaneous: 3, independentRetry: true, staleEventsIgnored: true, zeroByteStop: true, pagehideStops: 2 }));
}
check().catch(error => { console.error(error); process.exitCode = 1; });
