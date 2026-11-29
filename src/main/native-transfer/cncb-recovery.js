'use strict';
// This validates data, NOT authorization. Main must resolve the manifest from its
// own official-source registry; never trust renderer-supplied provenance strings.
const { createHash } = require('crypto');
const { createReadStream, realpathSync, lstatSync } = require('fs');
const path = require('path');
const { stat } = require('fs/promises');
const { createGunzip } = require('zlib');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');
const { TransferError, digest } = require('./journal');
const PIECE_SIZE = 8 * 1024 * 1024, ATTEMPT_LIMIT = 10;
function officialUrl(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password && !u.hash && !u.search && !u.port && /^\/gsa\d*\/CRA\d+\/CRR\d+\/[^/]+\.(?:fastq|fq)\.gz$/.test(u.pathname) && ['download.cncb.ac.cn', 'download2.cncb.ac.cn'].includes(u.hostname) ? u.href : null; }
  catch (_) { return null; }
}
// The part is beside the destination, but the authoritative journal is in the
// profile. Main and worker must derive the same key through symlinked parents.
function recoveryJournalPath(filename, journalDirectory) {
  const destination = path.join(realpathSync(path.dirname(filename)), path.basename(filename));
  return path.join(journalDirectory, digest(destination) + '.cncb-journal');
}
const hasEntry = filename => Boolean(lstatSync(filename, {throwIfNoEntry:false}));
function hasOrdinaryState(filename) {
  return ['', '.biodl-part', '.biodl-journal', '.aria2', '.st', '.biodl.json', '.lock'].some(suffix => hasEntry(filename + suffix));
}
async function selectRecovery({ file, filename, settings, journalDirectory, journalExists, lookupManifest }) {
  const selected = settings.cncbRecoveryEnabled && file.source === 'cncb' && file.format === 'fastq' && officialUrl(file.url);
  if (selected && (journalExists || !hasOrdinaryState(filename))) {
    const run = new URL(selected).pathname.split('/')[3];
    const manifest = await lookupManifest(file.url, run);
    if (manifest && ((file.size && file.size !== manifest.size) || (file.md5 && String(file.md5).toLowerCase() !== manifest.md5))) {
      throw new TransferError('RECOVERY_MANIFEST', '文件大小或 MD5 与 CNCB 官方清单冲突，请重新查询文件');
    }
    if (manifest && file.size === manifest.size && String(file.md5 || '').toLowerCase() === manifest.md5) {
      return buildCncbRecoveryOptions({url:file.url, manifest, connections:settings.cncbRecoveryConnections, journalDirectory});
    }
  }
  if (journalExists) throw new TransferError('RECOVERY_STATE', '已有 CNCB 分段恢复日志，请启用恢复并重新核实同一文件，或使用其他目录');
  return null;
}
function validateRecovery(url, value) {
  if (!value || value.enabled !== true) throw new TransferError('RECOVERY_OPTION', '必须显式启用 CNCB 恢复');
  const m = value.manifest, canonical = officialUrl(url);
  if (!canonical || !m || officialUrl(m.url) !== canonical || m.provenance !== 'cncb-official-manifest' || !Number.isSafeInteger(m.size) || m.size < 1 || !/^[a-f0-9]{32}$/i.test(m.md5 || '')) throw new TransferError('RECOVERY_MANIFEST', 'CNCB 恢复需要匹配的官方 URL、可信大小与 MD5 清单');
  const connections = value.connections === undefined ? 2 : value.connections;
  if (!Number.isInteger(connections) || connections < 1 || connections > 16) throw new TransferError('RECOVERY_CONNECTIONS', '恢复连接数必须为 1–16');
  const manifest = { url: canonical, size: m.size, md5: m.md5.toLowerCase(), provenance: m.provenance };
  return { enabled: true, manifest, connections, binding: digest(JSON.stringify(manifest)), strategy: 'cncb-strong-etag-v1' };
}
function buildCncbRecoveryOptions({ url, manifest, connections = 2, journalDirectory }) {
  const recovery = validateRecovery(url, { enabled: true, manifest, connections });
  if (typeof journalDirectory !== 'string' || !require('path').isAbsolute(journalDirectory)) throw new TransferError('RECOVERY_STATE_DIRECTORY', '恢复日志必须指定本机 profile 的绝对目录');
  return { cncbRecovery: recovery, journalDirectory, connections, blockSize: PIECE_SIZE, expectedSize: recovery.manifest.size };
}
async function verifyRecoveryFile(filename, recovery, check, outputBudget = 1024 ** 4) {
  const before = await stat(filename, { bigint: true });
  if (!Number.isSafeInteger(outputBudget) || outputBudget < 1 || outputBudget > 1024 ** 4) throw new TransferError('GZIP_BUDGET', 'gzip 校验输出预算无效');
  const hash = createHash('md5'); let bytes = 0;
  for await (const chunk of createReadStream(filename)) { check(); bytes += chunk.length; hash.update(chunk); }
  if (bytes !== recovery.manifest.size) throw new TransferError('EXPECTED_SIZE', '恢复文件大小与官方清单不符');
  if (hash.digest('hex') !== recovery.manifest.md5) throw new TransferError('MD5_MISMATCH', '恢复文件 MD5 与官方清单不符，禁止发布');
  // Recovery targets are gzip representations only. Validate the complete stream,
  // including concatenated members and CRC/trailer, with bounded discarded output.
  let output = 0;
  try {
    await pipeline(createReadStream(filename), createGunzip(), new Writable({ write(chunk, encoding, callback) {
      try { check(); output += chunk.length; if (output > outputBudget) throw new TransferError('GZIP_BUDGET', 'gzip 解压校验超过输出预算，禁止发布'); callback(); }
      catch (error) { callback(error); }
    } }));
  } catch (error) {
    if (error instanceof TransferError) throw error;
    throw new TransferError('GZIP_INVALID', 'gzip 全流校验失败，禁止发布', { cause: error });
  }
  const after = await stat(filename, { bigint: true });
  if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key] !== after[key])) throw new TransferError('DATA_CHANGED', '校验期间文件变化，禁止发布');
  check(); return { remoteChecksumVerified: true, gzipVerified: true, gzipOutputBytes: output };
}
module.exports = { PIECE_SIZE, ATTEMPT_LIMIT, officialUrl, validateRecovery, buildCncbRecoveryOptions, verifyRecoveryFile, recoveryJournalPath, hasEntry, hasOrdinaryState, selectRecovery };
