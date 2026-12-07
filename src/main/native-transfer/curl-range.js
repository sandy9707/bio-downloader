'use strict';
// One real curl process per range/gap. No shell, curlrc, ambient proxy or TLS bypass.
const { spawn } = require('child_process');
const path = require('path');
const { TransferError } = require('./journal');
const { setTimeout: delay } = require('timers/promises');
const PARTIAL_CODES = new Set([18, 28, 56]);
const PREHEADER_NETWORK_CODES = new Set([6, 7, 18, 28, 35, 52, 55, 56, 97]);
function parseRetryAfterMs(header) {
  if (!header) return 0;
  const trimmed = String(header).trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(30000, Math.round(seconds * 1000));
  const at = Date.parse(trimmed);
  if (Number.isFinite(at) && at > Date.now()) return Math.min(30000, at - Date.now());
  return 0;
}
function validateHeaders(status, h, start, end, meta) {
  if (status === 412) throw new TransferError('SOURCE_CHANGED', '源文件版本已变化');
  if (status === 429 || status >= 500) {
    const retryAfter = h['retry-after'] || null;
    throw new TransferError('HTTP_' + status, `源站暂时限流或过载（HTTP ${status}），正在自动降并发重试`, {
      retryable: true, status, retryAfter, retryAfterMs: parseRetryAfterMs(retryAfter)
    });
  }
  if (status >= 400) throw new TransferError('HTTP_' + status, `源站拒绝下载（HTTP ${status}）`, { status, retryAfter: h['retry-after'] || null });
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(h['content-range'] || '');
  if (status !== 206 || !m || +m[1] !== start || +m[2] !== end || !Number.isSafeInteger(+m[3]) || +m[3] <= end || (meta && +m[3] !== meta.size)) throw new TransferError('RANGE_INVALID', '源站未返回请求的精确分段');
  if (h['content-encoding'] && h['content-encoding'] !== 'identity') throw new TransferError('ENCODING_CHANGED', '服务器改变了内容编码');
  if (h['content-length'] !== undefined && (!/^\d+$/.test(h['content-length']) || Number(h['content-length']) !== end - start + 1)) throw new TransferError('LENGTH_INVALID', '分段响应长度不一致');
  if (!/^"[^"\r\n]*"$/.test(h.etag || '')) throw new TransferError('VALIDATOR_REQUIRED', '源站缺少强 ETag');
  if (meta && h.etag !== meta.etag) throw new TransferError('SOURCE_CHANGED', '源文件 ETag 已变化');
  return { size: +m[3], etag: h.etag };
}
function request(owner, url, start, end, meta, onChunk, timeoutMs) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController(); owner.controllers.add(controller);
    const args = ['-q', '--silent', '--show-error', '--globoff', '--no-netrc', '--http1.1', '--proxy', '', '--noproxy', '*', '--proto', '=http,https', '--proto-redir', '=https', '--speed-time', '30', '--speed-limit', '1', '--max-time', String(timeoutMs / 1000), '--connect-timeout', String(Math.min(timeoutMs, 30000) / 1000), '--include', '--header', `Range: bytes=${start}-${end}`, '--header', 'Accept-Encoding: identity', ...(meta ? ['--header', `If-Match: ${meta.etag}`] : []), '--url', url];
    const child = spawn(owner.options.curlBinary, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let header = Buffer.alloc(0), headerBytes = 0, parsed, status, headers, error, spawnError, killTimer, stderrBytes = 0, received = 0;
    const chunks = [];
    const kill = () => { child.kill(); if (!killTimer) { killTimer = setTimeout(() => child.kill('SIGKILL'), 1000); killTimer.unref(); } };
    const fail = e => { error ||= e; kill(); };
    controller.signal.addEventListener('abort', kill, { once: true });
    owner.event('curl-child', { phase: 'spawned', pid: child.pid });
    if (owner.stop.signal.aborted) controller.abort();
    child.once('error', e => { spawnError = e; });
    child.stderr.on('data', b => { stderrBytes += b.length; if (stderrBytes > 65536) fail(new TransferError('CURL_STDERR_LIMIT', 'curl 错误输出超出预算')); });
    child.stdout.on('data', chunk => {
      if (error || controller.signal.aborted) return;
      try {
        if (!parsed) {
          header = Buffer.concat([header, chunk]);
          let boundary;
          while ((boundary = header.indexOf('\r\n\r\n')) >= 0) {
            headerBytes += boundary + 4;
            if (headerBytes > 65536) throw new TransferError('HEADER_LIMIT', '响应头超出预算');
            const lines = header.subarray(0, boundary).toString('latin1').split('\r\n');
            const match = /^HTTP\/\d(?:\.\d)? (\d{3})(?: |$)/.exec(lines.shift());
            if (!match) throw new TransferError('HEADER_INVALID', '响应头格式无效');
            status = +match[1]; headers = {};
            for (const line of lines) {
              const colon = line.indexOf(':'); if (colon <= 0) throw new TransferError('HEADER_INVALID', '响应头格式无效');
              const key = line.slice(0, colon).toLowerCase(), value = line.slice(colon + 1).trim();
              if (headers[key] !== undefined && ['content-range', 'content-length', 'etag', 'content-encoding', 'location'].includes(key)) throw new TransferError('HEADER_INVALID', '响应头重复');
              headers[key] = value;
            }
            header = header.subarray(boundary + 4);
            if (status >= 100 && status < 200) continue;
            parsed = true;
            if (![301, 302, 303, 307, 308].includes(status)) parsed = validateHeaders(status, headers, start, end, meta);
            chunk = header; header = null; break;
          }
          if (!parsed) { if (header.length > 65536) throw new TransferError('HEADER_LIMIT', '响应头超出预算'); return; }
        }
        if (parsed === true) { if ((received += chunk.length) > 65536) throw new TransferError('BODY_OVERRUN', '跳转正文超出预算'); return; }
        if (received + chunk.length > end - start + 1) throw new TransferError('BODY_OVERRUN', '分段响应超出请求范围');
        chunks.push(chunk); received += chunk.length; owner.networkBytes += chunk.length; onChunk(received);
      } catch (e) { fail(e); }
    });
    child.once('close', (code, signal) => {
      clearTimeout(killTimer); owner.controllers.delete(controller);
      owner.event('curl-child', { phase: 'closed', pid: child.pid, exitCode: code, signal });
      if (error) return reject(error);
      if (controller.signal.aborted || owner.stop.signal.aborted) return reject(new TransferError('PAUSED', '已暂停'));
      if (spawnError) return reject(new TransferError('CURL_START', '无法启动指定 curl', { cause: spawnError }));
      if (!parsed) return reject(new TransferError('CURL_FAILED', 'curl 未返回有效响应头', { exitCode: code, retryableNetwork: PREHEADER_NETWORK_CODES.has(code) }));
      if (parsed === true) { if (code !== 0) return reject(new TransferError('CURL_FAILED', 'curl 跳转响应未完成', { exitCode: code })); return resolve({ redirect: headers.location || '' }); }
      if (code !== 0 && !PARTIAL_CODES.has(code)) return reject(new TransferError('CURL_FAILED', 'curl 分段请求失败', { exitCode: code }));
      if (code === 0 && received !== end - start + 1) return reject(new TransferError('SHORT_BODY', '分段响应提前结束'));
      resolve({ bytes: Buffer.concat(chunks, received), meta: parsed, partial: code !== 0, exitCode: code });
    });
  });
}
async function curlRange(owner, start, end, meta, onChunk) {
  const bytes = Buffer.allocUnsafe(end - start + 1); let offset = 0, bound = meta, redirects = 0, attempts = 0, url = owner.url;
  // Shared retry-time budget across the whole transfer, not a maximum duration
  // for successful large files. Every partial attempt and backoff consumes it.
  owner.curlRetrySpentMs ||= 0;
  while (offset < bytes.length) {
    owner.check();
    const remaining = owner.options.retryBudgetMs - owner.curlRetrySpentMs;
    if (remaining <= 0 || ++attempts > 10) throw new TransferError('NETWORK_WAIT', 'curl 请求预算已耗尽，已提交断点保留', { resumable: true });
    owner.activeResponses++;
    let result; const attemptStarted = Date.now();
    try { result = await request(owner, url, start + offset, end, bound, n => onChunk(offset + n), Math.min(remaining, owner.options.timeoutMs)); }
    catch (error) {
      owner.check();
      if (!error.retryableNetwork) throw error;
      // No validated response bytes exist: retry exactly the same gap. Keep
      // this inside the one attempt/budget loop, never the outer axios retry.
      result = { bytes: Buffer.alloc(0), meta: bound, partial: true, exitCode: error.exitCode, preheaderFailure: true };
    }
    finally { owner.activeResponses--; }
    if (result.redirect !== undefined) {
      if (++redirects > 5 || !result.redirect) throw new TransferError('REDIRECT_INVALID', '跳转过多或地址缺失');
      const next = new URL(result.redirect, url);
      if (!['http:', 'https:'].includes(next.protocol) || next.username || next.password || (new URL(url).protocol === 'https:' && next.protocol !== 'https:')) throw new TransferError('TLS_DOWNGRADE', '拒绝不安全跳转');
      url = next.href; continue;
    }
    bound ||= result.meta;
    result.bytes.copy(bytes, offset); offset += result.bytes.length;
    if (result.partial) owner.curlRetrySpentMs += Math.max(1, Date.now() - attemptStarted);
    if (offset === bytes.length) return { bytes, meta: bound };
    owner.event('retry', { code: result.preheaderFailure ? 'CURL_NETWORK' : 'CURL_PARTIAL', exitCode: result.exitCode, receivedBytes: offset, missingStart: start + offset, attempt: attempts });
    const wait = Math.min(owner.options.retryMaxMs, owner.options.retryBaseMs * 2 ** Math.min(attempts - 1, 8));
    const budgetWait = Math.min(wait, Math.max(1, owner.options.retryBudgetMs - owner.curlRetrySpentMs));
    owner.curlRetrySpentMs += budgetWait;
    try { await delay(budgetWait, undefined, { signal: owner.stop.signal }); } catch (_) { owner.check(); }
  }
}
function validateCurlOptions(options) {
  if (!path.isAbsolute(options.curlBinary || '')) throw new TransferError('CURL_BINARY', 'curl 必须由主进程传入绝对路径');
  if (options.proxy !== false) throw new TransferError('CURL_PROXY', 'curl Range 当前仅支持显式直连');
}
module.exports = { curlRange, validateCurlOptions };
