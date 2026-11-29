'use strict';
const { validateRepairHeaders, validateRepairRange } = require('./fastq-repair-range');
async function fetchRepairRange(value, expected, { signal, timeoutMs = 60000 } = {}) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw Error('局部修复仅接受无凭据 HTTP(S) 源');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw Error('无效补取超时');
  // Validate the entire request before opening a socket, without allocating a body.
  validateRepairHeaders(expected, { status: 206, headers: { etag: expected?.etag,
    'content-range': `bytes ${expected?.start}-${expected?.end - 1}/${expected?.size}` } });
  const length = expected.end - expected.start;
  return new Promise((resolve, reject) => {
    let settled = false, timer;
    const finish = (error, data) => {
      if (settled) return; settled = true; clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve(data);
    };
    const abort = () => req.destroy(Object.assign(Error('Cancelled'), { code: 'ABORT_ERR' }));
    // Node core HTTP has no environment-proxy auto-detection. Do not follow redirects:
    // repair bytes must come from the exact source fixed by the caller's source policy.
    const req = require(url.protocol === 'https:' ? 'node:https' : 'node:http').get(url, {
      agent: false, headers: { Range: `bytes=${expected.start}-${expected.end - 1}`,
        'If-Match': expected.etag, 'Accept-Encoding': 'identity' }
    }, res => {
      try { validateRepairHeaders(expected, { status: res.statusCode, headers: res.headers }); }
      catch (error) { res.destroy(); req.destroy(); finish(error); return; }
      const chunks = []; let received = 0;
      res.on('data', chunk => {
        received += chunk.length;
        if (received > length) {
          const error = Object.assign(Error('局部补取超过允许字节范围'), { code: 'REPAIR_RANGE_UNSAFE' });
          res.destroy(); req.destroy(); finish(error); return;
        }
        chunks.push(chunk);
      });
      res.on('error', error => finish(error));
      res.on('end', () => {
        try { finish(null, validateRepairRange(expected, { status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks, received) })); }
        catch (error) { finish(error); }
      });
    });
    req.on('error', error => finish(error));
    timer = setTimeout(() => req.destroy(Object.assign(Error('局部补取超时'), { code: 'REPAIR_TIMEOUT' })), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
module.exports = { fetchRepairRange };
