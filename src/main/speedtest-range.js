'use strict';
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const axios = require('axios');
const { validateResponse } = require('./bio-transfer-guard');

// Present only a bounded prefix to the real download engine. Its ordinary split
// requests become bounded upstream Ranges, even for a multi-gigabyte object.
async function openSample({ url, proxy, limit, signal, onBytes, onConnections, onFailure, onSize }) {
  let fullSize, identity, active = 0, size, firstByte, preparing;
  async function range(start, end, requestSignal) {
    const headers = { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' };
    if (identity?.etag && !identity.etag.startsWith('W/')) headers['If-Range'] = identity.etag;
    const response = await axios.get(url, { headers, proxy, signal: requestSignal, responseType: 'stream',
      decompress: false, maxRedirects: 5, validateStatus: () => true,
      beforeRedirect(options) {
        if (url.startsWith('https:') && options.protocol !== 'https:') throw new Error('测速地址重定向到了不安全的线路');
      }
    });
    try {
      const size = validateResponse(response, start, end, fullSize, identity);
      if (/text\/html/i.test(response.headers['content-type'] || '')) throw new Error('样本地址返回了网页');
      return { stream: response.data, size, headers: response.headers };
    } catch (error) { response.data.destroy(); throw error; }
  }
  // The engine's first local request initiates the only origin probe. Its
  // admission has already been consumed directly before launch.
  async function prepare() {
    const probe = await range(0, 0, signal);
    let probeBytes = 0;
    for await (const chunk of probe.stream) { probeBytes += chunk.length; firstByte = chunk.subarray(0, 1); }
    if (probeBytes !== 1) throw new Error('未收到完整的样本分段响应');
    fullSize = probe.size;
    identity = { etag: probe.headers.etag, modified: probe.headers['last-modified'] };
    size = Math.min(fullSize, limit);
    onSize(size);
  }
  const route = '/' + randomUUID();
  const requests = new Set();
  const server = http.createServer((req, res) => {
    const task = serve(req, res);
    requests.add(task);
    task.finally(() => requests.delete(task));
  });
  async function serve(req, res) {
    const stop = new AbortController();
    const cancel = () => stop.abort();
    const requestSignal = AbortSignal.any([signal, stop.signal]);
    if (req.url !== route || signal.aborted) { res.writeHead(404); res.end(); return; }
    try { await (preparing ||= prepare()); }
    catch (error) { if (!signal.aborted) onFailure(error); res.destroy(); return; }
    if (res.destroyed || signal.aborted) { res.destroy(); return; }
    const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream', 'Content-Length': size,
      ...(identity.etag ? { ETag: identity.etag } : {}), ...(identity.modified ? { 'Last-Modified': identity.modified } : {}) };
    if (req.method === 'HEAD') { res.writeHead(200, headers); res.end(); return; }
    const raw = req.headers.range, match = /^bytes=(\d+)-(\d*)$/.exec(raw || '');
    const start = match ? Number(match[1]) : 0, end = match?.[2] ? Number(match[2]) : size - 1;
    if (req.method !== 'GET' || (raw && !match) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= size) {
      res.writeHead(416); res.end(); return;
    }
    if (raw && start === 0 && end === 0 && size > 1) {
      res.writeHead(206, { ...headers, 'Content-Length': 1, 'Content-Range': `bytes 0-0/${size}` });
      res.end(firstByte); return;
    }
    res.once('close', cancel);
    let counting = false;
    try {
      const { stream } = await range(start, end, requestSignal);
      counting = true; onConnections(++active);
      let received = 0;
      const tap = new Transform({ transform(chunk, _encoding, done) {
        received += chunk.length;
        if (received > end - start + 1) return done(new Error('源站返回的分段超过请求长度'));
        onBytes(chunk.length); done(null, chunk);
      } });
      if (raw) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      res.writeHead(raw ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
      await pipeline(stream, tap, res, { signal: requestSignal });
    } catch (error) {
      // The engine closes a segment when another split takes over. A bad
      // origin response (including 429/503) stops this sample immediately.
      if (!requestSignal.aborted) onFailure(error);
      res.destroy();
    } finally {
      if (counting) onConnections(--active);
      res.off('close', cancel);
    }
  }
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}${route}`,
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await Promise.allSettled([closed, ...requests]);
    }
  };
}
module.exports = { openSample };
