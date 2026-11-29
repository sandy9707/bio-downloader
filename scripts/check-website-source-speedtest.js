'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { create, recommend } = require('../website/lite/source-speedtest');
const sources = ['cngb', 'sra', 'ebi', 'gsa'].map(id => ({ id, url: `https://${id}.example/data` }));
function response(n, patch = {}) {
  return Object.assign({ type: 'cors', status: 206, headers: new Headers({ 'Content-Range': `bytes 0-${n - 1}/999999`, 'Content-Length': n }), body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(n)); c.close(); } }) }, patch);
}
test('four warmups start together; successful rows are cached and retest bypasses TTL', async () => {
  let requests = [], hits = 0;
  const env = { performance, fetch(url, opts) {
    if (opts.method === 'HEAD') {
      requests.push(url.hostname);
      return Promise.resolve({ ok: true });
    }
    hits++; assert.equal(opts.headers.Range, 'bytes=0-2097151');
    return Promise.resolve(response(131072));
  } };
  const widget = create({ sources }, env);
  const first = widget.run(); assert.deepEqual(requests, sources.map(s => new URL(s.url).hostname));
  assert((await first).every(r => r.status === 'ok')); assert.equal(requests.length, 12); assert.equal(hits, 4);
  assert((await widget.run()).every(r => r.cached)); assert.equal(hits, 4);
  await widget.run({force: true}); assert.equal(hits, 8);
});
test('best HEAD excludes warmup; timed throughput excludes TTFB and first chunk', async () => {
  let clock = 0, heads = [3, 20, 30], reads = 0;
  const env = { performance: { now: () => clock }, async fetch(_url, opts) {
    if (opts.method === 'HEAD') { clock += heads.shift(); return {ok:true}; }
    clock += 100;
    const body = { getReader: () => ({ async read() { clock += reads++ ? 150 : 40; return { value:new Uint8Array(65536) }; }, cancel:async()=>{}, releaseLock(){} }) };
    return response(131072, {body});
  } };
  const [r] = await create({sources:[sources[0]]},env).run();
  assert.equal(r.latencyMs,20); assert.equal(r.firstByteMs,140); assert.equal(r.durationMs,150); assert.equal(r.timedBytes,65536); assert.equal(r.bytesPerSecond,65536*1000/150);
});
test('opaque, HTML, full-body response, missing config and incorrect ranges are unavailable', async () => {
  for (const patch of [{ type: 'opaque' }, { status: 404 }, { status: 200 }, { headers: new Headers({ 'Content-Type': 'text/html' }) }, { headers: new Headers({ 'Content-Range': 'bytes 10-13/99' }) }, { headers: new Headers({ 'Content-Range': 'bytes 0-1/99' }) }]) {
    const w = create({ sources: [sources[0]], sampleBytes: 4 }, { performance, fetch: async () => response(4, patch) });
    assert.equal((await w.run())[0].status, 'unavailable');
  }
  assert.equal((await create({ sources: [{ id: 'test' }] }).run())[0].reason, 'config');
});
test('image load uses verified dimensions and never supplies missing HEAD latency; rejects wrong dimensions and foreign origin', async () => {
  let clock = 0; const seen = []; let width = 20;
  const env = { performance: { now: () => clock }, fetch: async () => { throw TypeError('CORS'); }, Image: class {
    set src(x) { seen.push(x); clock += 100; this.naturalWidth = width; this.naturalHeight = 10; queueMicrotask(() => this.onload()); }
  } };
  const source = { ...sources[0], imageOnly: true, image: { url: 'https://cngb.example/a.png', width: 20, height: 10, bytes: 5000 } };
  const probe = () => create({ sources: [source] }, env).run().then(([r]) => r);
  const r = await probe(); assert.equal(r.latencyMs, null); assert.equal(r.firstLoadMs, 100); assert.equal(r.bytesPerSecond, 50000); assert(r.smallSample); assert.equal(new Set(seen).size, 1);
  let heads = 0;
  env.fetch = async (_, init) => {
    if (init.method !== 'HEAD') throw TypeError('CORS');
    heads++; assert.equal(init.mode, 'no-cors'); assert.equal(init.credentials, 'omit');
    clock += 20; return { type: 'opaque' };
  };
  assert.equal((await probe()).latencyMs, 20); assert.equal(heads, 3);
  width = 99; assert.equal((await probe()).status, 'unavailable'); assert.equal(heads, 6); source.image.url = 'https://other.example/a.png'; assert.equal((await probe()).status, 'unavailable');
});
test('start supersedes old events, cancellation clears all outstanding requests, timeout is distinct', async () => {
  const events = [];
  const env = { performance, fetch: (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted')))) };
  const w = create({ sources, timeoutMs: 15, onResult: r => events.push(r.status) }, env);
  const old = w.run(); const fresh = w.run(); w.cancel();
  for (const rows of await Promise.all([old, fresh])) assert(rows.every(r => r.status === 'cancelled'));
  assert.equal(events.filter(s => s === 'cancelled').length, 4);
  assert((await w.run()).every(r => r.reason === 'timeout'));
});
test('recommendation uses strict decimal B/s threshold for every successful source', () => {
  for (const method of ['range','image']) for (const smallSample of [true,false]) {
    const row = {id:'gsa',status:'ok',method,smallSample};
    for (const speed of [399999,400000,400000.1]) {
      const rec = recommend([{...row, bytesPerSecond:speed}]);
      assert.equal(rec.plan,speed > 400000 ? 'lite' : 'pro');
      if (speed > 400000 && method === 'image') assert.match(rec.text,/图片估算/);
    }
  }
  assert.equal(recommend([{id:'ebi',method:'range',status:'ok',bytesPerSecond:20},{id:'gsa',method:'image',status:'ok',smallSample:true,bytesPerSecond:400001}]).plan,'lite');
  for (const rows of [[], [{status:'unavailable'}], [{status:'ok',bytesPerSecond:NaN}]]) {
    assert.equal(recommend(rows).plan,null); assert.match(recommend(rows).text,/无法判断/);
  }
  assert.equal(recommend([{status:'cancelled'}]).plan,null);
});
