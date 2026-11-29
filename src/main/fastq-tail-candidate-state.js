'use strict';
// Experimental POSIX evidence only: NOT a publication capability. No rename,
// unlink, append, download or recovery action is provided. The reference on BOTH
// capture/read must come from the caller's trusted official metadata resolver;
// a sidecar cannot authenticate that reference. Caller verification is ignored.
// Parent fences are best effort (Node has no openat/dirfd pathname API here),
// not a defence against an adversary swapping directories between syscalls.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openTailSource } = require('./fastq-tail-open');
const { verifyRepairedFastq } = require('./fastq-repair-final');
const { validMd5 } = require('./download-integrity');
const { acquireRepairLock, checkRepairLock } = require('./fastq-repair-lock');
const KEYS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const MAX_JSON_BYTES = 16384;
function fail(code, message) { throw Object.assign(Error(message), { code }); }
function identity(stat) { return Object.fromEntries(KEYS.map(key => [key, stat[key]])); }
function same(a, b) { return KEYS.every(key => a[key] === b[key]); }
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function exact(object, keys) {
  return object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).sort().join(',') === [...keys].sort().join(',');
}
function validIdentity(value) {
  return exact(value, KEYS) && KEYS.every(key => Number.isFinite(value[key]) && value[key] >= 0) &&
    ['dev', 'ino', 'size'].every(key => Number.isSafeInteger(value[key]));
}
function officialReference(value) {
  const expectedMd5 = validMd5(value?.expectedMd5);
  if (!Number.isSafeInteger(value?.expectedSize) || value.expectedSize < 1 || !expectedMd5)
    fail('REPAIR_FINAL_REFERENCE_REQUIRED', '需要调用方独立提供可信官方大小/MD5，不能从旁证恢复授权');
  return { expectedSize: value.expectedSize, expectedMd5 };
}
function summary(result) {
  return { status: result.status, actualSize: result.actualSize, actualMd5: result.actualMd5,
    gzip: result.gzip, records: result.records, uncompressedBytes: result.uncompressedBytes };
}
function validateRecord(record, reference, paths) {
  if (!exact(record, ['schemaVersion', 'status', 'published', 'pathHashes', 'original', 'candidate', 'reference', 'verification']) ||
      record.schemaVersion !== 1 || record.status !== 'candidate-verified-evidence' || record.published !== false ||
      !exact(record.pathHashes, ['original', 'candidate']) ||
      record.pathHashes.original !== hash(paths.filename) || record.pathHashes.candidate !== hash(paths.candidatePath) ||
      !validIdentity(record.original) || !validIdentity(record.candidate) ||
      !exact(record.reference, ['expectedSize', 'expectedMd5']) ||
      record.reference.expectedSize !== reference.expectedSize || record.reference.expectedMd5 !== reference.expectedMd5 ||
      !exact(record.verification, ['status', 'actualSize', 'actualMd5', 'gzip', 'records', 'uncompressedBytes']) ||
      record.verification.status !== 'verified' || record.verification.actualMd5 !== reference.expectedMd5 ||
      record.verification.actualSize !== reference.expectedSize || record.verification.gzip !== 'passed' ||
      !Number.isSafeInteger(record.verification.records) || record.verification.records < 1 ||
      !Number.isSafeInteger(record.verification.uncompressedBytes) || record.verification.uncompressedBytes < 1)
    fail('TAIL_STATE_INVALID', '旁证格式、官方reference或路径绑定不匹配');
}
async function parentFence(filename) {
  const directory = path.dirname(filename), anchor = await fs.lstat(directory);
  if (!anchor.isDirectory() || anchor.isSymbolicLink()) fail('TAIL_STATE_DIRECTORY_CHANGED', '父目录不安全');
  const resolved = await fs.realpath(directory);
  return async () => {
    const current = await fs.lstat(directory);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== anchor.dev || current.ino !== anchor.ino ||
        await fs.realpath(directory) !== resolved) fail('TAIL_STATE_DIRECTORY_CHANGED', '父目录身份变化');
  };
}
async function run(mode, options) {
  const { signal, checkControl = async () => {}, maxTotalBytes = 1024 * 1024,
    maxDurationMs = 60000, maxUncompressedBytes = 64 * 1024 * 1024 } = options;
  if (process.platform === 'win32' || !constants.O_NONBLOCK || !constants.O_NOFOLLOW || !constants.O_DIRECTORY)
    fail('TAIL_STATE_UNSUPPORTED', '仅支持具备安全打开与目录fsync的POSIX实验');
  const reference = officialReference(options.reference);
  // Optional cross-phase binding, NOT evidence supplied by a sidecar. Capture
  // must not silently adopt a new inode after candidate verification released its lock.
  const expected = options.expectedIdentities;
  if (expected !== undefined && (!exact(expected, ['original', 'candidate']) ||
      !validIdentity(expected.original) || !validIdentity(expected.candidate)))
    fail('TAIL_STATE_INVALID', '跨阶段身份必须为完整原文件/候选五元组');
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 1 || maxTotalBytes > 16 * 1024 * 1024 || reference.expectedSize > maxTotalBytes ||
      !Number.isSafeInteger(maxUncompressedBytes) || maxUncompressedBytes < 1 || maxUncompressedBytes > 1024 * 1024 * 1024)
    fail('TAIL_DIAGNOSIS_BUDGET', '本地验收字节预算不足或无效');
  if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 3600000)
    fail('TAIL_DIAGNOSIS_INVALID', '本地验收时限无效');
  const paths = {};
  for (const key of ['filename', 'candidatePath', 'statePath']) {
    if (typeof options[key] !== 'string' || !path.isAbsolute(options[key])) fail('TAIL_STATE_INVALID', '所有路径必须为绝对路径');
    paths[key] = path.resolve(options[key]);
  }
  if (new Set(Object.values(paths)).size !== 3) fail('TAIL_STATE_ALIAS', '原文件、候选与旁证路径不能相同');
  const started = performance.now(), handles = [], parents = [];
  let owned, primary, result, record, anchors, stateHandle, stateAnchor;
  const tick = () => {
    if (signal?.aborted) fail('ABORT_ERR', 'Cancelled');
    if (performance.now() - started >= maxDurationMs) fail('REPAIR_TIME_BUDGET_EXCEEDED', '旁证验收达到整体时限');
  };
  const fence = async () => {
    tick(); await checkControl(); tick();
    if (owned) checkRepairLock(owned.lease, paths.filename);
    for (const check of parents) await check();
    for (const suffix of ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json']) {
      try { await fs.lstat(paths.filename + suffix); fail('TAIL_ORIGINAL_ENGINE_REQUIRED', '已有原引擎状态'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (anchors) for (const key of ['filename', 'candidatePath']) {
      const current = await fs.lstat(paths[key]), opened = await anchors[key].handle.stat();
      if (!current.isFile() || current.isSymbolicLink() || !same(current, anchors[key].stat) || !same(opened, anchors[key].stat))
        fail('FASTQ_SOURCE_CHANGED', '原文件或候选路径/descriptor身份变化');
    }
    if (stateAnchor) {
      const current = await fs.lstat(paths.statePath), opened = await stateHandle.stat();
      if (!current.isFile() || current.isSymbolicLink() || !same(current, stateAnchor) || !same(opened, stateAnchor))
        fail('TAIL_STATE_CHANGED', '旁证路径/descriptor身份变化');
    }
    tick();
  };
  try {
    tick(); owned = await acquireRepairLock(paths.filename);
    for (const value of Object.values(paths)) parents.push(await parentFence(value));
    await fence();
    anchors = {};
    for (const key of ['filename', 'candidatePath']) {
      const stat = await fs.lstat(paths[key]);
      if (expected && !same(stat, expected[key === 'filename' ? 'original' : 'candidate']))
        fail('FASTQ_SOURCE_CHANGED', '跨阶段原文件或候选身份变化，不能重新自证');
      const handle = await openTailSource(paths[key], stat); handles.push(handle);
      anchors[key] = { stat, handle };
    }
    if (anchors.filename.stat.dev === anchors.candidatePath.stat.dev && anchors.filename.stat.ino === anchors.candidatePath.stat.ino)
      fail('TAIL_STATE_ALIAS', '原文件与候选不能为硬链接别名');
    if (anchors.filename.stat.size >= reference.expectedSize || anchors.candidatePath.stat.size !== reference.expectedSize)
      fail('TAIL_STATE_INVALID', '需要短原文件及官方大小的新候选');
    // Open existing evidence BEFORE verification, retaining its descriptor fence.
    if (mode === 'read') {
      const stat = await fs.lstat(paths.statePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_JSON_BYTES)
        fail('TAIL_STATE_INVALID', '旁证必须为大小受限普通JSON文件');
      stateHandle = await openTailSource(paths.statePath, stat); handles.push(stateHandle); stateAnchor = stat;
      const bytes = Buffer.alloc(stat.size); let offset = 0;
      while (offset < bytes.length) {
        await fence(); const read = await stateHandle.read(bytes, offset, bytes.length - offset, offset);
        if (!read.bytesRead) fail('TAIL_STATE_CHANGED', '旁证读取截断'); offset += read.bytesRead;
      }
      try { record = JSON.parse(bytes.toString('utf8')); }
      catch { fail('TAIL_STATE_INVALID', '旁证不是严格JSON'); }
      // Canonical wire format also rejects duplicate keys and invalid UTF-8.
      if (!bytes.equals(Buffer.from(JSON.stringify(record) + '\n'))) fail('TAIL_STATE_INVALID', '旁证非严格规范JSON');
      validateRecord(record, reference, paths);
      if (!same(record.original, anchors.filename.stat) || !same(record.candidate, anchors.candidatePath.stat))
        fail('FASTQ_SOURCE_CHANGED', '旁证不能转移到新原文件或新候选inode');
    } else {
      try { await fs.lstat(paths.statePath); fail('EEXIST', '旁证已存在，禁止覆盖'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await fence();
    const verified = summary(await verifyRepairedFastq(paths.candidatePath, reference, {
      safeOpen: true, expectedIdentity: anchors.candidatePath.stat, maxUncompressedBytes, checkControl: fence
    }));
    await fence();
    if (mode === 'read') {
      if (JSON.stringify(record.verification) !== JSON.stringify(verified)) fail('TAIL_STATE_INVALID', '旁证摘要与当前复验不同');
    } else {
      record = { schemaVersion: 1, status: 'candidate-verified-evidence', published: false,
        pathHashes: { original: hash(paths.filename), candidate: hash(paths.candidatePath) },
        original: identity(anchors.filename.stat), candidate: identity(anchors.candidatePath.stat), reference, verification: verified };
      validateRecord(record, reference, paths);
      const data = Buffer.from(JSON.stringify(record) + '\n');
      if (data.length > MAX_JSON_BYTES) fail('TAIL_STATE_INVALID', '旁证超大小上限');
      await fence();
      stateHandle = await fs.open(paths.statePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      handles.push(stateHandle);
      let offset = 0;
      while (offset < data.length) {
        await fence(); const write = await stateHandle.write(data, offset, data.length - offset, offset);
        if (!write.bytesWritten) fail('TAIL_STATE_WRITE_FAILED', '旁证写入未前进'); offset += write.bytesWritten;
      }
      await stateHandle.sync(); stateAnchor = await stateHandle.stat(); await fence();
    }
    // A prior interrupted capture is never trusted as a durability receipt: read
    // establishes file+parent durability again, in addition to full revalidation.
    await stateHandle.sync(); await fence();
    const directoryPath = path.dirname(paths.statePath), directoryAnchor = await fs.lstat(directoryPath);
    const directory = await fs.open(directoryPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    handles.push(directory);
    const openedDirectory = await directory.stat();
    if (!openedDirectory.isDirectory() || openedDirectory.dev !== directoryAnchor.dev || openedDirectory.ino !== directoryAnchor.ino)
      fail('TAIL_STATE_DIRECTORY_CHANGED', 'fsync目录descriptor身份变化');
    await directory.sync(); await fence();
    result = { status: 'candidate-verified-evidence', published: false, authorization: false, evidence: record };
  } catch (error) { primary = error; }
  // Cleanup failures never mask a primary verification/cancellation/durability error.
  for (const handle of handles.reverse()) try { await handle.close(); } catch (error) {
    if (primary) primary.cleanupErrors = [...(primary.cleanupErrors || []), error]; else primary = error;
  }
  try { await owned?.release(); } catch (error) {
    if (primary) primary.cleanupErrors = [...(primary.cleanupErrors || []), error]; else primary = error;
  }
  // Closed handles cannot be checked here; recheck paths and cancellation before returning.
  if (!primary) try {
    tick(); await checkControl(); tick(); for (const check of parents) await check();
    for (const suffix of ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json']) {
      try { await fs.lstat(paths.filename + suffix); fail('TAIL_ORIGINAL_ENGINE_REQUIRED', '清理后出现原引擎状态'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    for (const key of ['filename', 'candidatePath']) {
      const stat = await fs.lstat(paths[key]);
      if (!stat.isFile() || stat.isSymbolicLink() || !same(stat, anchors[key].stat)) fail('FASTQ_SOURCE_CHANGED', '清理后文件身份变化');
    }
    const stat = await fs.lstat(paths.statePath);
    if (!stat.isFile() || stat.isSymbolicLink() || !same(stat, stateAnchor)) fail('TAIL_STATE_CHANGED', '清理后旁证变化');
    tick();
  } catch (error) { primary = error; }
  if (primary) {
    primary.tailCandidateState = { status: 'unknown-retained', published: false, authorization: false };
    throw primary;
  }
  return result;
}
const store = { capture: options => run('capture', options), read: options => run('read', options) };
module.exports = { store, MAX_JSON_BYTES };
