'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { NativeTransfer } = require('../src/main/native-transfer');
const { readJournalBinding, Journal, digest } = require('../src/main/native-transfer/journal');
const { startNativeDownload } = require('../src/main/native-download');
const curlBinary = process.env.BIODL_TEST_CURL || process.env.TEST_CURL_BINARY || (process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : '/usr/bin/curl');
const version = require('node:child_process').spawnSync(curlBinary, ['-q', '--version'], { encoding: 'utf8', windowsHide: true });
assert.equal(version.status, 0, `real curl unavailable: ${version.error?.message || version.stderr}`);
console.log('CURL_FIXTURE_BINARY', curlBinary, version.stdout.split('\n')[0]);
const payload = Buffer.alloc(3 * 65536 + 333, 123);
async function fixture(t, mode = 'full') {
  const requests = [], children = new Set(); let short = false;
  const server = http.createServer((req, res) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range); const start = +a, end = +b;
    requests.push({ start, end, match: req.headers['if-match'] });
    if (mode === 'no-headers-always' || (mode === 'no-headers-once' && requests.length === 1)) { req.socket.destroy(); return; }
    if (mode === 'header-timeout' && requests.length === 1) return;
    if (mode === '403' || mode === '429') { res.writeHead(+mode); res.end('denied'); return; }
    if (mode === 'redirect-protocol') { res.writeHead(302, { Location: 'file:///etc/passwd' }); res.end(); return; }
    if (mode === 'redirect-missing') { res.writeHead(302); res.end(); return; }
    let status = mode === '200' ? 200 : 206;
    res.writeHead(status, { 'Content-Range': `bytes ${mode === 'range' ? start + 1 : start}-${end}/${mode === 'total' && start > 0 ? payload.length + 1 : payload.length}`, ...(mode === 'overrun' ? {} : { 'Content-Length': end - start + (mode === 'length' ? 2 : 1) }), ETag: mode === 'weak' ? 'W/"v1"' : mode === 'version' && start > 0 ? '"v2"' : '"v1"', ...(mode === 'encoding' ? { 'Content-Encoding': 'gzip' } : {}) });
    if (mode === 'overrun') { res.end(Buffer.alloc(end - start + 2)); return; }
    if (mode === 'timeout-partial' && end > 0 && !short) { short = true; res.write(payload.subarray(start, start + 20000)); return; }
    if ((mode === 'short' && end > 0 && !short) || (mode === 'always-short' && end > 0)) {
      short = true; res.write(payload.subarray(start, start + (mode === 'always-short' ? 1 : 20000))); setTimeout(() => res.destroy(), 10); return;
    }
    if (mode === 'pause' && start > 0) { res.flushHeaders(); const timer = setTimeout(() => res.end(payload.subarray(start, end + 1)), 250); res.on('close', () => clearTimeout(timer)); return; }
    res.end(payload.subarray(start, end + 1));
  });
  server.on('connection', socket => { children.add(socket); socket.on('close', () => children.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-curl-test-'));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); assert.ok(directory.startsWith(path.join(os.tmpdir(), 'biodl-curl-test-'))); await fs.rm(directory, { recursive: true, force: true }); });
  const options = { url: `http://127.0.0.1:${server.address().port}/file`, filename: path.join(directory, 'data'), proxy: false, rangeTransport: 'curl-range', curlBinary, blockSize: 65536, connections: 1, timeoutMs: 1000, retryBudgetMs: 3000, retryBaseMs: 1, retryMaxMs: 2 };
  return { options, requests, children };
}
test('real curl full transfer, durable binding and exact bytes', async t => {
  const { options } = await fixture(t); const events = [];
  const result = await new NativeTransfer({ ...options, onEvent: e => events.push(e) }).run();
  assert.equal(result.status, 'completed'); assert.deepEqual(await fs.readFile(options.filename), payload);
  assert.equal((await readJournalBinding(options.filename + '.biodl-journal', { url: options.url })).rangeTransport, 'curl-range');
  assert.ok(events.some(e => e.type === 'curl-child' && e.phase === 'closed'));
});
test('short valid body resumes only missing suffix under If-Match', async t => {
  const { options, requests } = await fixture(t, 'short');
  await new NativeTransfer(options).run();
  assert.ok(requests.some(r => r.start === 20000 && r.match === '"v1"'));
  assert.deepEqual(await fs.readFile(options.filename), payload);
});
for (const mode of ['no-headers-once', 'header-timeout']) test(`preheader transient ${mode} retries same gap`, async t => {
  const { options, requests } = await fixture(t, mode); const events = [];
  await new NativeTransfer({ ...options, timeoutMs: 100, onEvent: e => events.push(e) }).run();
  assert.deepEqual(requests[0], requests[1]);
  assert.ok(events.some(e => e.type === 'retry' && e.code === 'CURL_NETWORK'));
  assert.deepEqual(await fs.readFile(options.filename), payload);
});
test('preheader connection resets stop after ten attempts', async t => {
  const { options, requests } = await fixture(t, 'no-headers-always');
  await assert.rejects(new NativeTransfer(options).run(), { code: 'NETWORK_WAIT' }); assert.equal(requests.length, 10);
  await assert.rejects(fs.stat(options.filename), { code: 'ENOENT' });
});
test('curl timeout 28 preserves validated prefix and requests gap', async t => {
  const { options, requests } = await fixture(t, 'timeout-partial');
  await new NativeTransfer({ ...options, timeoutMs: 100 }).run();
  assert.ok(requests.some(r => r.start === 20000 && r.match === '"v1"'));
  assert.deepEqual(await fs.readFile(options.filename), payload);
});
for (const [mode, code] of [['200', 'RANGE_INVALID'], ['range', 'RANGE_INVALID'], ['encoding', 'ENCODING_CHANGED'], ['version', 'SOURCE_CHANGED'], ['403', 'HTTP_403'], ['429', 'HTTP_429'], ['weak', 'VALIDATOR_REQUIRED'], ['length', 'LENGTH_INVALID'], ['overrun', 'BODY_OVERRUN'], ['total', 'RANGE_INVALID'], ['redirect-protocol', 'TLS_DOWNGRADE'], ['redirect-missing', 'REDIRECT_INVALID']]) {
  test(`reject ${mode} without publication`, async t => {
    const { options, requests } = await fixture(t, mode);
    await assert.rejects(new NativeTransfer(options).run(), { code });
    await assert.rejects(fs.stat(options.filename), { code: 'ENOENT' });
    if (mode === '403' || mode === '429') assert.equal(requests.length, 1);
  });
}
test('pause waits child close and releases lease; resume skips committed blocks', async t => {
  const { options, requests } = await fixture(t, 'pause'); const live = new Set(); let task;
  task = new NativeTransfer({ ...options, onEvent(e) {
    if (e.type === 'curl-child') { if (e.phase === 'spawned') live.add(e.pid); else live.delete(e.pid); }
    if (e.type === 'piece') task.pause();
  } });
  assert.equal((await task.run()).status, 'paused'); assert.equal(live.size, 0);
  const before = requests.length;
  await new NativeTransfer(options).run();
  assert.ok(!requests.slice(before).some(r => r.start === 0 && r.end > 0));
  assert.deepEqual(await fs.readFile(options.filename), payload);
});
test('partial one-byte attacks exhaust bounded attempts without commit', async t => {
  const { options, requests } = await fixture(t, 'always-short');
  await assert.rejects(new NativeTransfer(options).run(), { code: 'NETWORK_WAIT' });
  assert.equal(requests.length, 11);
  const journal = await Journal.open(options.filename + '.biodl-journal');
  try { assert.equal(journal.records.filter(r => r.type === 'piece').length, 0); } finally { await journal.close(); }
});
test('worker pause actually kills open curl children before resolving, then resumes', async t => {
  const { options } = await fixture(t, 'pause'); const live = new Set(); let handle, readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });
  handle = startNativeDownload({ ...options, connections: 4 }, e => {
    if (e.type === 'curl-child') { if (e.phase === 'spawned') live.add(e.pid); else live.delete(e.pid); if (live.size >= 2) readyResolve(); }
  });
  await ready; await handle.pause(); assert.equal(live.size, 0); assert.equal(handle.state, 'paused');
  assert.equal(handle.resume(), true); assert.equal((await handle.promise).status, 'completed');
  assert.deepEqual(await fs.readFile(options.filename), payload);
});
test('legacy journal binds axios, source mismatch and explicit migration fail closed', async t => {
  const { options } = await fixture(t); let task;
  task = new NativeTransfer({ ...options, onEvent: e => { if (e.type === 'piece') task.pause(); } });
  await task.run();
  await assert.rejects(new NativeTransfer({ ...options, rangeTransport: 'axios' }).run(), { code: 'JOURNAL_TRANSPORT' });
  const filename = path.join(path.dirname(options.filename), 'legacy-journal');
  const journal = await Journal.open(filename, true);
  await journal.append({ type: 'header', version: 2, transferId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sourceKey: digest(options.url), size: payload.length, etag: '"v1"', blockSize: 65536 }); await journal.close();
  assert.equal((await readJournalBinding(filename, { url: options.url })).rangeTransport, 'axios');
  await assert.rejects(readJournalBinding(filename, { url: options.url + 'other' }), { code: 'JOURNAL_SOURCE' });
  await fs.appendFile(filename, 'torn'); const prior = await fs.readFile(filename);
  assert.equal((await readJournalBinding(filename)).rangeTransport, 'axios'); assert.deepEqual(await fs.readFile(filename), prior);
  await fs.appendFile(filename, '\n'); await assert.rejects(readJournalBinding(filename), { code: 'JOURNAL_CORRUPT' });
  if (process.platform !== 'win32') { const alias = filename + '-symlink'; await fs.symlink(filename, alias); await assert.rejects(readJournalBinding(alias), { code: 'UNSAFE_PATH' }); }
});
test('absolute binary and explicit proxy policy are mandatory', async t => {
  const { options } = await fixture(t);
  assert.throws(() => new NativeTransfer({ ...options, curlBinary: 'curl' }), { code: 'CURL_BINARY' });
  assert.throws(() => new NativeTransfer({ ...options, proxy: { protocol: 'http', host: '127.0.0.1', port: 9 } }), { code: 'CURL_PROXY' });
  await assert.rejects(new NativeTransfer({ ...options, curlBinary: path.join(path.dirname(options.filename), 'missing-curl') }).run(), { code: 'CURL_START' });
});
test('resume rehash repairs corruption and no-clobber protects unrelated output', async t => {
  const { options, requests } = await fixture(t); let task;
  task = new NativeTransfer({ ...options, onEvent: e => { if (e.type === 'piece') task.pause(); } }); await task.run();
  const data = await fs.open(options.filename + '.biodl-part', 'r+'); await data.write(Buffer.from([0]), 0, 1, 0); await data.close();
  const before = requests.length; await new NativeTransfer(options).run();
  assert.ok(requests.slice(before).some(r => r.start === 0 && r.end > 0)); assert.deepEqual(await fs.readFile(options.filename), payload);
  const other = options.filename + '-other'; await fs.writeFile(other, 'keep');
  await assert.rejects(new NativeTransfer({ ...options, filename: other }).run(), { code: 'OUTPUT_EXISTS' }); assert.equal(await fs.readFile(other, 'utf8'), 'keep');
});
