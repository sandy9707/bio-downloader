'use strict';
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { finished } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');

const BLOCK_SIZE = 4 * 1024 * 1024;
const MAX_REPAIR_BYTES = 64 * 1024 * 1024;
const MAX_PATCH_REQUESTS = 24;
const ZERO_HOLE_THRESHOLD = 64 * 1024; // 64 KiB contiguous 0x00 bytes -> candidate hole
const SPOT_SAMPLE_BYTES = 64;
const EDGE_CHECK_BYTES = 4096;

const SRA_MAGICS = [
  Buffer.from('NCBI.sra', 'ascii'),
  Buffer.from('NCBInenc', 'ascii')
];

// Standard IEEE 802.3 CRC32 table for BGZF block validation (same algorithm as BioDownloader-Engine).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function classifyFormat(filename) {
  const lower = String(filename || '').toLowerCase();
  if (/\.sra$/.test(lower)) return 'sra';
  if (/\.(?:bam|bgzf|bgz)$/.test(lower)) return 'bgzf';
  if (/\.(?:fq|fastq)\.gz$/.test(lower) || /\.gz$/.test(lower)) return 'gzip';
  return 'generic';
}

function isDirectHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

async function readExact(fd, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fd.read(buf, offset, length - offset, position + offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return buf.subarray(0, offset);
}

async function writeAll(fd, data, position) {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await fd.write(data, offset, data.length - offset, position + offset);
    if (!bytesWritten) throw new Error('原地写回修补分块失败');
    offset += bytesWritten;
  }
}

function runCurlBuffer(curlBinary, args, { timeoutMs = 45000, maxBytes = BLOCK_SIZE + 131072 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(curlBinary, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let total = 0;
    let stderr = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(Object.assign(new Error('curl 请求超时'), { code: 'CURL_TIMEOUT', retryable: true }));
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        child.kill('SIGKILL');
        finish(new Error('响应体积超出安全预算'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.once('error', err => finish(err));
    child.once('close', code => {
      if (settled) return;
      if (code !== 0) {
        const retryable = [6, 7, 18, 28, 52, 56].includes(code);
        return finish(Object.assign(new Error(`curl 退出 (${code}) ${stderr.trim()}`.trim()), { code: 'CURL_EXIT', exitCode: code, retryable }));
      }
      finish(null, Buffer.concat(chunks, total));
    });
  });
}

function parseHttpResponse(raw) {
  let buf = raw;
  let status = 0;
  let headers = {};
  while (true) {
    const split = buf.indexOf('\r\n\r\n');
    if (split < 0) throw new Error('未收到有效 HTTP 响应头');
    const head = buf.subarray(0, split).toString('latin1').split('\r\n');
    const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head.shift() || '');
    if (!m) throw new Error('HTTP 状态行格式无效');
    status = Number(m[1]);
    headers = {};
    for (const line of head) {
      const idx = line.indexOf(':');
      if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    buf = buf.subarray(split + 4);
    // Skip 1xx or redirect response headers when curl follows -L
    if ((status >= 100 && status < 200) || ([301, 302, 303, 307, 308].includes(status) && buf.indexOf('\r\n\r\n') >= 0)) {
      continue;
    }
    break;
  }
  return { status, headers, body: buf };
}

async function probeRemoteWithCurl(curlBinary, url, check) {
  const args = [
    '-q', '--silent', '--show-error', '--globoff', '--no-netrc',
    '--proxy', '', '--noproxy', '*',
    '--proto', '=http,https', '--proto-redir', '=http,https',
    '--location', '--max-redirs', '5',
    '--head', '--include',
    '--connect-timeout', '15', '--max-time', '30',
    '--header', 'Accept-Encoding: identity',
    '--url', url
  ];
  for (let attempt = 0; attempt < 3; attempt++) {
    check?.();
    try {
      const raw = await runCurlBuffer(curlBinary, args, { timeoutMs: 35000, maxBytes: 131072 });
      const { status, headers } = parseHttpResponse(raw);
      if ([429, 500, 502, 503, 504].includes(status) && attempt < 2) {
        await delay(800 * (attempt + 1));
        continue;
      }
      if (status !== 200) return { ok: false, status };
      const size = /^\d+$/.test(headers['content-length'] || '') ? Number(headers['content-length']) : null;
      const etag = /^"[^"\r\n]*"$/.test(headers.etag || '') ? headers.etag : null;
      const acceptRanges = !/none/i.test(headers['accept-ranges'] || '');
      return { ok: true, status, size, etag, acceptRanges };
    } catch (err) {
      if (!err.retryable || attempt >= 2) throw err;
      await delay(800 * (attempt + 1));
    }
  }
  return { ok: false, status: 0 };
}

async function fetchRangeWithCurl(curlBinary, url, start, endExclusive, { etag, expectedTotalSize, check } = {}) {
  const length = endExclusive - start;
  if (length <= 0 || length > BLOCK_SIZE + 1024 * 1024) throw new Error('补取分块区间无效');
  const args = [
    '-q', '--silent', '--show-error', '--globoff', '--no-netrc',
    '--proxy', '', '--noproxy', '*',
    '--proto', '=http,https', '--proto-redir', '=http,https',
    '--location', '--max-redirs', '5',
    '--include',
    '--connect-timeout', '20', '--max-time', '90',
    '--header', `Range: bytes=${start}-${endExclusive - 1}`,
    '--header', 'Accept-Encoding: identity',
    ...(etag ? ['--header', `If-Match: ${etag}`] : []),
    '--url', url
  ];
  for (let attempt = 0; attempt < 4; attempt++) {
    check?.();
    try {
      const raw = await runCurlBuffer(curlBinary, args, { timeoutMs: 95000, maxBytes: length + 131072 });
      const { status, headers, body } = parseHttpResponse(raw);
      if ([429, 500, 502, 503, 504].includes(status) && attempt < 3) {
        await delay(1000 * (attempt + 1));
        continue;
      }
      if (status === 412) throw Object.assign(new Error('源站文件版本（ETag）已变化'), { code: 'SOURCE_CHANGED' });
      if (status !== 206) throw Object.assign(new Error(`源站不支持精确分段补取（HTTP ${status}）`), { code: 'RANGE_UNSUPPORTED' });
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(headers['content-range'] || '');
      if (!m || Number(m[1]) !== start || Number(m[2]) !== endExclusive - 1) {
        throw new Error('源站返回的 Content-Range 与请求不符');
      }
      if (expectedTotalSize && m[3] !== '*' && Number(m[3]) !== expectedTotalSize) {
        throw Object.assign(new Error('源站文件总长度已变化'), { code: 'SOURCE_CHANGED' });
      }
      if (body.length !== length) {
        if (attempt < 3) { await delay(800 * (attempt + 1)); continue; }
        throw new Error(`分段数据长度不足（预期 ${length}，实收 ${body.length}）`);
      }
      return body;
    } catch (err) {
      if (!err.retryable || attempt >= 3) throw err;
      await delay(1000 * (attempt + 1));
    }
  }
  throw new Error('分段补取多次重试失败');
}

// Fast 1 MiB sequential scan for contiguous 0x00 holes >= threshold (common artifact of interrupted pre-allocated multi-part downloads).
async function findZeroHoles(fd, fileSize, { threshold = ZERO_HOLE_THRESHOLD, check, progress } = {}) {
  const holes = [];
  const chunkSize = 1024 * 1024;
  const buf = Buffer.allocUnsafe(chunkSize);
  let pos = 0;
  let runStart = -1;
  let lastProgressAt = 0;

  while (pos < fileSize) {
    check?.();
    const toRead = Math.min(chunkSize, fileSize - pos);
    const { bytesRead } = await fd.read(buf, 0, toRead, pos);
    if (!bytesRead) break;
    // Fast-path: check if entire chunk is zero or non-zero in 64-bit / indexOf steps
    let i = 0;
    while (i < bytesRead) {
      if (runStart < 0) {
        // Find next zero byte using native SIMD indexOf
        const z = buf.indexOf(0, i);
        if (z < 0 || z >= bytesRead) break;
        runStart = pos + z;
        i = z + 1;
      } else {
        // Scan forward while 0x00; jump by 8 bytes when possible
        while (i + 8 <= bytesRead && buf.readBigUInt64LE(i) === 0n) i += 8;
        while (i < bytesRead && buf[i] === 0) i++;
        if (i < bytesRead) {
          const runEnd = pos + i;
          if (runEnd - runStart >= threshold) holes.push({ start: runStart, end: runEnd });
          runStart = -1;
          i++;
        }
      }
    }
    pos += bytesRead;
    if (progress && Date.now() - lastProgressAt > 250) {
      progress({ phase: 'scan', bytes: pos, total: fileSize });
      lastProgressAt = Date.now();
    }
  }
  if (runStart >= 0 && fileSize - runStart >= threshold) {
    holes.push({ start: runStart, end: fileSize });
  }
  return holes;
}

// BGZF block-level validator: returns exact list of corrupted block byte ranges.
async function scanBgzf(fd, fileSize, { check, progress } = {}) {
  const badRanges = [];
  let offset = 0;
  let blocks = 0;
  let lastProgressAt = 0;
  const hdrBuf = Buffer.allocUnsafe(18);
  while (offset < fileSize) {
    check?.();
    if (fileSize - offset < 18) {
      badRanges.push({ start: offset, end: fileSize });
      break;
    }
    const { bytesRead } = await fd.read(hdrBuf, 0, 18, offset);
    if (bytesRead < 18) { badRanges.push({ start: offset, end: fileSize }); break; }
    const isBgzf = hdrBuf[0] === 0x1f && hdrBuf[1] === 0x8b && hdrBuf[2] === 8 && (hdrBuf[3] & 4) !== 0 &&
      hdrBuf[12] === 0x42 && hdrBuf[13] === 0x43 && hdrBuf.readUInt16LE(14) === 2;
    if (!isBgzf) {
      return { isBgzf: false, blocks, badRanges: [] };
    }
    const bsize = hdrBuf.readUInt16LE(16) + 1;
    if (bsize < 26 || offset + bsize > fileSize) {
      badRanges.push({ start: offset, end: Math.min(fileSize, offset + Math.max(bsize, 65536)) });
      break;
    }
    const block = await readExact(fd, bsize, offset);
    const xlen = block.readUInt16LE(10);
    const cdataStart = 12 + xlen;
    const cdataEnd = bsize - 8;
    const expectedCrc = block.readUInt32LE(bsize - 8);
    const expectedIsize = block.readUInt32LE(bsize - 4);
    let ok = cdataStart <= cdataEnd;
    if (ok) {
      try {
        const raw = zlib.inflateRawSync(block.subarray(cdataStart, cdataEnd));
        if (raw.length !== expectedIsize || crc32(raw) !== expectedCrc) ok = false;
      } catch {
        ok = false;
      }
    }
    if (!ok) badRanges.push({ start: offset, end: offset + bsize });
    offset += bsize;
    blocks++;
    if (progress && Date.now() - lastProgressAt > 250) {
      progress({ phase: 'scan', bytes: offset, total: fileSize });
      lastProgressAt = Date.now();
    }
  }
  return { isBgzf: true, blocks, badRanges };
}

// Standard Gunzip stream scanner (plus optional md5/sha256 digest check).
async function scanGzip(fd, fileSize, hashes, { check, progress } = {}) {
  const gz = zlib.createGunzip();
  const digests = Object.fromEntries(Object.keys(hashes).map(k => [k, crypto.createHash(k)]));
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  let lastProgressAt = 0;
  gz.on('data', () => {});
  const end = finished(gz);
  end.catch(() => {});
  try {
    while (offset < fileSize) {
      check?.();
      const { bytesRead } = await fd.read(chunk, 0, Math.min(chunk.length, fileSize - offset), offset);
      if (!bytesRead) throw new Error('读取文件提前结束');
      const slice = chunk.subarray(0, bytesRead);
      for (const h of Object.values(digests)) h.update(slice);
      await new Promise((resolve, reject) => {
        const fail = err => reject(err);
        gz.once('error', fail);
        gz.write(slice, err => { gz.off('error', fail); err ? reject(err) : resolve(); });
      });
      offset += bytesRead;
      if (progress && Date.now() - lastProgressAt > 250) {
        progress({ phase: 'scan', bytes: offset, total: fileSize });
        lastProgressAt = Date.now();
      }
      if (gz.bytesWritten < offset) return { ok: false, badOffset: gz.bytesWritten };
    }
    gz.end();
    await end;
    if (gz.bytesWritten !== fileSize) return { ok: false, badOffset: gz.bytesWritten };
    for (const [k, h] of Object.entries(digests)) {
      if (h.digest('hex') !== hashes[k]) return { ok: false, hashMismatch: true, kind: k };
    }
    return { ok: true };
  } catch (err) {
    if (['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT'].includes(err.code)) {
      return { ok: false, badOffset: Math.min(fileSize, offset) };
    }
    throw err;
  } finally {
    gz.destroy();
  }
}

function mergeRanges(ranges, totalSize, gapMerge = 65536) {
  const sorted = ranges
    .map(r => ({ start: Math.max(0, r.start), end: Math.min(totalSize, r.end) }))
    .filter(r => r.end > r.start)
    .sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of sorted) {
    if (!out.length || r.start > out[out.length - 1].end + gapMerge) out.push({ ...r });
    else out[out.length - 1].end = Math.max(out[out.length - 1].end, r.end);
  }
  return out;
}

function splitToMaxChunks(ranges, maxChunk = BLOCK_SIZE) {
  const out = [];
  for (const r of ranges) {
    for (let pos = r.start; pos < r.end; pos += maxChunk) {
      out.push({ start: pos, end: Math.min(r.end, pos + maxChunk) });
    }
  }
  return out;
}

async function diagnoseSra({ fd, localSize, expectedSize, sourceUrl, curlBinary, etag, check, progress }) {
  const badRanges = [];
  const checks = ['SRA 文件头', '零字节坏块扫描'];
  // 1. Truncated tail
  if (localSize < expectedSize) {
    badRanges.push({ start: localSize, end: expectedSize });
  }
  // 2. Magic header check (`NCBI.sra` or `NCBInenc`)
  const headerLen = Math.min(localSize, EDGE_CHECK_BYTES);
  const headerBytes = headerLen > 0 ? await readExact(fd, headerLen, 0) : Buffer.alloc(0);
  const magicOk = headerBytes.length >= 8 && SRA_MAGICS.some(m => headerBytes.subarray(0, m.length).equals(m));
  if (!magicOk) {
    badRanges.push({ start: 0, end: Math.min(expectedSize, Math.max(EDGE_CHECK_BYTES, 65536)) });
  }
  // 3. Scan for contiguous 0x00 holes >= 64 KiB left by incomplete multi-part pre-allocation
  const scanLimit = Math.min(localSize, expectedSize);
  const candidateHoles = await findZeroHoles(fd, scanLimit, { threshold: ZERO_HOLE_THRESHOLD, check, progress });
  // 4. Spot-verify candidate zero holes against remote server via 64-byte Range to ensure zero false positives!
  if (candidateHoles.length && curlBinary && isDirectHttpUrl(sourceUrl)) {
    checks.push('远端抽样核验');
    for (const hole of candidateHoles) {
      check?.();
      const mid = hole.start + Math.floor((hole.end - hole.start) / 2);
      const probes = [hole.start, mid];
      let confirmedBad = false;
      for (const p of probes) {
        const probeEnd = Math.min(expectedSize, p + SPOT_SAMPLE_BYTES);
        if (probeEnd <= p) continue;
        const remoteSample = await fetchRangeWithCurl(curlBinary, sourceUrl, p, probeEnd, { etag, expectedTotalSize: expectedSize, check });
        if (remoteSample.some(b => b !== 0)) {
          confirmedBad = true;
          break;
        }
      }
      if (confirmedBad) {
        // Expand 4 KiB padding on both sides of the confirmed hole in case boundary bytes were partially written
        badRanges.push({
          start: Math.max(0, hole.start - 4096),
          end: Math.min(expectedSize, hole.end + 4096)
        });
      }
    }
  }
  // 5. Verify first 4 KiB & last 4 KiB against remote (catches corrupted VDB header/tail index!)
  if (curlBinary && isDirectHttpUrl(sourceUrl) && scanLimit >= EDGE_CHECK_BYTES) {
    checks.push('首尾索引比对');
    const tailStart = Math.max(0, expectedSize - EDGE_CHECK_BYTES);
    if (magicOk) {
      const remoteHead = await fetchRangeWithCurl(curlBinary, sourceUrl, 0, EDGE_CHECK_BYTES, { etag, expectedTotalSize: expectedSize, check });
      if (!headerBytes.subarray(0, remoteHead.length).equals(remoteHead)) {
        badRanges.push({ start: 0, end: Math.min(expectedSize, 65536) });
      }
    }
    if (localSize >= expectedSize) {
      const localTail = await readExact(fd, expectedSize - tailStart, tailStart);
      const remoteTail = await fetchRangeWithCurl(curlBinary, sourceUrl, tailStart, expectedSize, { etag, expectedTotalSize: expectedSize, check });
      if (!localTail.equals(remoteTail)) {
        badRanges.push({ start: Math.max(0, tailStart - 65536), end: expectedSize });
      }
    }
  }
  const merged = mergeRanges(badRanges, expectedSize);
  return { ok: merged.length === 0 && localSize === expectedSize, badRanges: merged, checks, candidateHoles: candidateHoles.length };
}

async function repairFileInPlace({
  filename,
  sourceUrl,
  expectedSize,
  md5,
  sha256,
  storedEtag,
  curlBinary,
  check = () => {},
  progress = () => {}
}) {
  if (!filename || typeof filename !== 'string') throw new Error('缺少本地文件路径');
  const format = classifyFormat(filename);
  const hashes = {};
  if (md5 && /^[0-9a-f]{32}$/i.test(md5)) hashes.md5 = md5.toLowerCase();
  if (sha256 && /^[0-9a-f]{64}$/i.test(sha256)) hashes.sha256 = sha256.toLowerCase();

  let stat;
  try {
    stat = await fsp.lstat(filename);
  } catch {
    return { status: 'needs-redownload', format, reason: '本地文件不存在，需使用自研下载器重新下载' };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('目标不是普通文件，已拒绝原地修复');
  const localSize = stat.size;

  // Probe remote metadata (size + ETag + Range support) via curl
  let remote = { ok: false, size: null, etag: null, acceptRanges: false };
  if (curlBinary && isDirectHttpUrl(sourceUrl)) {
    progress({ phase: 'probe', bytes: 0, total: localSize });
    try {
      remote = await probeRemoteWithCurl(curlBinary, sourceUrl, check);
    } catch (_) {
      remote = { ok: false, size: null, etag: null, acceptRanges: false };
    }
  }
  const targetSize = remote.size || Number(expectedSize) || localSize;
  const activeEtag = remote.etag || storedEtag || null;
  if (storedEtag && remote.etag && storedEtag !== remote.etag) {
    return { status: 'needs-redownload', format, reason: '远端文件版本（ETag）已变更，建议整文件重新下载' };
  }
  if (localSize > targetSize) {
    return { status: 'needs-redownload', format, reason: `本地文件大于远端体积（${localSize} > ${targetSize}），建议整文件重新下载` };
  }

  let fetchedBytes = 0;
  let patches = 0;
  let requests = 0;
  let backupPath = null;

  const ensureBackup = async () => {
    if (backupPath) return backupPath;
    const candidate = `${filename}.biodl-repair-bak`;
    progress({ phase: 'backup', bytes: 0, total: localSize });
    await fsp.copyFile(filename, candidate);
    try { await fsp.chmod(candidate, 0o600); } catch (_) {}
    backupPath = candidate;
    return backupPath;
  };

  const restoreBackup = async () => {
    if (!backupPath) return;
    try {
      await fsp.rename(backupPath, filename);
      backupPath = null;
    } catch (_) {}
  };

  const removeBackup = async () => {
    if (!backupPath) return;
    try { await fsp.unlink(backupPath); } catch (_) {}
    backupPath = null;
  };

  const verifyOnly = async () => {
    const fd = await fsp.open(filename, 'r');
    try {
      const curStat = await fd.stat();
      if (format === 'bgzf' || format === 'gzip') {
        const bgzf = await scanBgzf(fd, curStat.size, { check, progress });
        if (bgzf.isBgzf) {
          const bad = [...bgzf.badRanges];
          if (curStat.size < targetSize) bad.push({ start: curStat.size, end: targetSize });
          return { mode: 'bgzf', ok: bad.length === 0 && curStat.size === targetSize, badRanges: mergeRanges(bad, targetSize), checks: ['BGZF 分块 CRC32'] };
        }
        if (curStat.size < targetSize) {
          return { mode: 'gzip', ok: false, tailOnly: true, badRanges: [{ start: curStat.size, end: targetSize }], checks: ['gzip 全流', ...Object.keys(hashes).map(s => s.toUpperCase())] };
        }
        const gz = await scanGzip(fd, curStat.size, hashes, { check, progress });
        return { mode: 'gzip', ...gz, checks: ['gzip 全流', ...Object.keys(hashes).map(s => s.toUpperCase())] };
      }
      if (format === 'sra') {
        const sra = await diagnoseSra({ fd, localSize: curStat.size, expectedSize: targetSize, sourceUrl, curlBinary, etag: activeEtag, check, progress });
        return { mode: 'sra', ...sra };
      }
      // Generic file: check size + zero holes + optional MD5/SHA256
      const bad = [];
      if (curStat.size < targetSize) bad.push({ start: curStat.size, end: targetSize });
      const holes = await findZeroHoles(fd, Math.min(curStat.size, targetSize), { check, progress });
      if (holes.length && curlBinary && isDirectHttpUrl(sourceUrl)) {
        for (const hole of holes) {
          const sampleEnd = Math.min(targetSize, hole.start + SPOT_SAMPLE_BYTES);
          const remoteSample = await fetchRangeWithCurl(curlBinary, sourceUrl, hole.start, sampleEnd, { etag: activeEtag, expectedTotalSize: targetSize, check });
          if (remoteSample.some(b => b !== 0)) bad.push(hole);
        }
      }
      let hashMismatch = false;
      if (Object.keys(hashes).length && bad.length === 0 && curStat.size === targetSize) {
        const digests = Object.fromEntries(Object.keys(hashes).map(k => [k, crypto.createHash(k)]));
        const buf = Buffer.allocUnsafe(256 * 1024);
        let pos = 0;
        while (pos < curStat.size) {
          check?.();
          const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, curStat.size - pos), pos);
          if (!bytesRead) break;
          for (const h of Object.values(digests)) h.update(buf.subarray(0, bytesRead));
          pos += bytesRead;
        }
        for (const [k, h] of Object.entries(digests)) if (h.digest('hex') !== hashes[k]) hashMismatch = true;
      }
      return { mode: 'generic', ok: bad.length === 0 && !hashMismatch && curStat.size === targetSize, hashMismatch, badRanges: mergeRanges(bad, targetSize), checks: ['文件大小', '零洞检测', ...Object.keys(hashes).map(s => s.toUpperCase())] };
    } finally {
      await fd.close();
    }
  };

  let diag = await verifyOnly();
  if (diag.ok) {
    return { status: 'healthy', format, mode: diag.mode, fetchedBytes: 0, patches: 0, checks: diag.checks };
  }
  if (!curlBinary || !isDirectHttpUrl(sourceUrl) || !remote.ok || !remote.acceptRanges) {
    return { status: 'needs-redownload', format, mode: diag.mode, reason: '源站暂不支持 HTTP Range 局部补取，将使用自研下载器整文件原地重下' };
  }
  if (diag.hashMismatch) {
    return { status: 'needs-redownload', format, mode: diag.mode, reason: '全文摘要不一致且无法定位单块损坏，建议使用自研下载器整文件原地重下' };
  }

  // Build patch plan & check repair budget (<= 64 MiB)
  const applyRangesInPlace = async (ranges) => {
    const chunks = splitToMaxChunks(ranges, BLOCK_SIZE);
    const totalNeeded = chunks.reduce((sum, r) => sum + (r.end - r.start), 0);
    if (fetchedBytes + totalNeeded > MAX_REPAIR_BYTES || requests + chunks.length > MAX_PATCH_REQUESTS) {
      throw Object.assign(new Error(`损坏区段累计超过局部修复上限（${Math.round(MAX_REPAIR_BYTES / 1048576)} MiB）`), { code: 'NEEDS_REDOWNLOAD' });
    }
    await ensureBackup();
    const rw = await fsp.open(filename, 'r+');
    try {
      for (const r of chunks) {
        check?.();
        requests++;
        progress({ phase: 'patch', start: r.start, end: r.end, fetchedBytes, total: targetSize });
        const data = await fetchRangeWithCurl(curlBinary, sourceUrl, r.start, r.end, { etag: activeEtag, expectedTotalSize: targetSize, check });
        fetchedBytes += data.length;
        await writeAll(rw, data, r.start);
        patches++;
      }
      await rw.sync();
    } finally {
      await rw.close();
    }
  };

  try {
    if (diag.mode === 'gzip' && !diag.tailOnly) {
      // Iteratively patch the 4 MiB block surrounding badOffset (and neighbors if needed), re-scanning until clean
      const tried = new Set();
      while (!diag.ok) {
        if (diag.hashMismatch) throw Object.assign(new Error('修复后摘要仍不一致，需整文件重下'), { code: 'NEEDS_REDOWNLOAD' });
        const anchor = Math.floor(Math.min(targetSize - 1, diag.badOffset || 0) / BLOCK_SIZE) * BLOCK_SIZE;
        let patchedAny = false;
        for (const start of [anchor, anchor - BLOCK_SIZE, anchor + BLOCK_SIZE]) {
          if (start < 0 || start >= targetSize) continue;
          const end = Math.min(targetSize, start + BLOCK_SIZE);
          const key = `${start}-${end}`;
          if (tried.has(key)) continue;
          tried.add(key);
          if (requests + 1 > MAX_PATCH_REQUESTS || fetchedBytes + (end - start) > MAX_REPAIR_BYTES) {
            throw Object.assign(new Error('损坏区段超过局部修复上限，需整文件重下'), { code: 'NEEDS_REDOWNLOAD' });
          }
          await ensureBackup();
          requests++;
          progress({ phase: 'patch', start, end, fetchedBytes, total: targetSize });
          const remoteData = await fetchRangeWithCurl(curlBinary, sourceUrl, start, end, { etag: activeEtag, expectedTotalSize: targetSize, check });
          fetchedBytes += remoteData.length;
          const rw = await fsp.open(filename, 'r+');
          try {
            const localData = await readExact(rw, remoteData.length, start);
            if (localData.length !== remoteData.length || !localData.equals(remoteData)) {
              await writeAll(rw, remoteData, start);
              await rw.sync();
              patches++;
              patchedAny = true;
              break;
            }
          } finally {
            await rw.close();
          }
        }
        if (!patchedAny) throw Object.assign(new Error('报错附近分块与源站一致，无法局部定位损坏'), { code: 'NEEDS_REDOWNLOAD' });
        diag = await verifyOnly();
      }
    } else {
      await applyRangesInPlace(diag.badRanges);
      diag = await verifyOnly();
      if (!diag.ok) {
        if (diag.mode === 'gzip' && diag.badOffset !== undefined) {
          // Tail was patched, now check internal gzip corruption
          const anchor = Math.floor(Math.min(targetSize - 1, diag.badOffset) / BLOCK_SIZE) * BLOCK_SIZE;
          await applyRangesInPlace([{ start: anchor, end: Math.min(targetSize, anchor + BLOCK_SIZE) }]);
          diag = await verifyOnly();
        }
      }
      if (!diag.ok) {
        throw Object.assign(new Error('局部补段后二次校验未通过，已回滚原文件，建议整文件重下'), { code: 'NEEDS_REDOWNLOAD' });
      }
    }
    // Re-verification passed! Delete temporary backup so ZERO duplicate files remain.
    await removeBackup();
    return {
      status: 'repaired',
      format,
      mode: diag.mode,
      inPlace: true,
      fetchedBytes,
      patches,
      requests,
      checks: diag.checks
    };
  } catch (err) {
    await restoreBackup();
    if (err.code === 'NEEDS_REDOWNLOAD') {
      return { status: 'needs-redownload', format, mode: diag.mode, reason: err.message };
    }
    throw err;
  }
}

module.exports = { repairFileInPlace, findZeroHoles, scanBgzf, classifyFormat };
