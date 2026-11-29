'use strict';
const assert = require('node:assert/strict'), http = require('node:http');
const { fetchRepairRange } = require('../src/main/fastq-repair-fetch');
let requests = 0;
const server = http.createServer((req, res) => {
  requests++;
  assert.equal(req.headers.range, 'bytes=4-7'); assert.equal(req.headers['if-match'], '"v1"');
  assert.equal(req.headers['accept-encoding'], 'identity');
  const headers = { etag: '"v1"', 'content-range': 'bytes 4-7/12' };
  if (req.url === '/redirect') { res.writeHead(302, { location: '/ok' }); res.end(); return; }
  if (req.url === '/changed') headers.etag = '"v2"';
  if (req.url === '/encoded') headers['content-encoding'] = 'gzip';
  res.writeHead(req.url === '/ignored' ? 200 : 206, headers);
  if (req.url === '/hold') { res.flushHeaders(); return; }
  res.end(req.url === '/excess' ? 'ACGTA' : req.url === '/short' ? 'ACG' : 'ACGT');
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const expected = { start: 4, end: 8, size: 12, etag: '"v1"', maxBytes: 4 };
  assert.deepEqual(await fetchRepairRange(base + '/ok', expected), Buffer.from('ACGT'));
  for (const route of ['redirect','changed','encoded','ignored','excess','short']) {
    const before = requests;
    await assert.rejects(fetchRepairRange(base + '/' + route, expected), { code: 'REPAIR_RANGE_UNSAFE' });
    assert.equal(requests, before + 1, 'no redirects or automatic retries');
  }
  const controller = new AbortController();
  const pending = fetchRepairRange(base + '/hold', expected, { signal: controller.signal });
  controller.abort(); await assert.rejects(pending, { code: 'ABORT_ERR' });
  await assert.rejects(fetchRepairRange(base + '/hold', expected, { timeoutMs: 30 }), { code: 'REPAIR_TIMEOUT' });
  const before = requests;
  for (const url of ['ftp://example.invalid/a', 'http://u:p@127.0.0.1/a', base + '/ok#fragment']) await assert.rejects(fetchRepairRange(url, expected));
  await assert.rejects(fetchRepairRange(base + '/ok', { ...expected, maxBytes: 3 }));
  assert.equal(requests, before, 'invalid inputs must fail before network');
  console.log('FASTQ_REPAIR_FETCH_OK: conditional bounded Range, no redirect/retry, short/excess/version/encoding rejection, cancellation and timeout (loopback)');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
});
