'use strict';
const assert = require('assert/strict');
const http = require('http');
const { httpSize, sizeFromResponse } = require('../src/main/http-size');
const axios = require('axios').create({ proxy: false });
(async () => {
  assert.equal(sizeFromResponse({ status: 404, headers: { 'content-length': '99' } }), 0);
  assert.equal(sizeFromResponse({ status: 206, headers: { 'content-length': '2' } }), 0);
  assert.equal(sizeFromResponse({ status: 206, headers: { 'content-range': 'bytes 1-2/100' } }), 0);
  let getCalls = 0;
  const limited = { head: async () => { throw Object.assign(new Error('429'), { response: { status: 429 } }); }, get: async () => { getCalls++; } };
  assert.equal(await httpSize(limited, 'https://official.invalid/file'), 0); assert.equal(getCalls, 0);
  let destroyed = false;
  assert.equal(await httpSize({ head: async () => ({ status: 405 }), get: async (_url, options) => {
    assert.equal(options.responseType, 'stream'); assert.equal(options.proxy, false);
    return { status: 200, headers: {}, data: { destroy() { destroyed = true; } } };
  } }, 'https://official.invalid/file'), 0); assert(destroyed);
  let errorDestroyed = false;
  assert.equal(await httpSize({ head: async () => ({ status: 405 }), get: async () => {
    throw Object.assign(new Error('404'), { response: { status: 404, data: { destroy() { errorDestroyed = true; } } } });
  } }, 'https://official.invalid/missing'), 0);
  assert(errorDestroyed, 'rejected HTTP response stream must be destroyed');
  let bytesSent = 0, errorBytes = 0, closeError;
  const errorClosed = new Promise(resolve => { closeError = resolve; });
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') { res.writeHead(405); res.end(); return; }
    if (req.url === '/range') { res.writeHead(206, { 'Content-Range': 'bytes 0-1/123456', 'Content-Length': '2' }); res.end('ab'); return; }
    if (req.url === '/error-stream') {
      res.writeHead(500, { 'Content-Type': 'application/octet-stream' }); res.flushHeaders();
      const timer = setInterval(() => { errorBytes += 1024; res.write(Buffer.alloc(1024)); }, 5);
      res.on('close', () => { clearInterval(timer); closeError(); }); return;
    }
    // Ignore Range and advertise a huge file; keep writing only until client
    // closes. The test must not wait to receive the declared object.
    res.writeHead(200, { 'Content-Length': '1073741824', 'Content-Type': 'application/octet-stream' });
    const timer = setInterval(() => { bytesSent += 1024; res.write(Buffer.alloc(1024)); }, 5);
    res.on('close', () => clearInterval(timer));
  });
  const sockets = new Set(); server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal(await httpSize(axios, base + '/range'), 123456);
    assert.equal(await httpSize(axios, base + '/ignored'), 1073741824);
    assert(bytesSent < 65536, 'checking size must not download object body');
    assert.equal(await httpSize(axios, base + '/error-stream'), 0);
    let deadline;
    try { await Promise.race([errorClosed, new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('HTTP error body kept streaming')), 1000); })]); }
    finally { clearTimeout(deadline); }
    assert(errorBytes < 65536, 'HTTP error stream must be aborted, not consumed');
  } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
  console.log('HTTP size checks passed: header-only, ignored Range bounded, malformed partial rejected, 429 not retried.');
})().catch(error => { console.error(error); process.exitCode = 1; });
