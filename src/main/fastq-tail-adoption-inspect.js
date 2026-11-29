'use strict';
// Host-only restart observation, NOT recovery or authorization. JSON is evidence,
// never a capability. The caller selects paths, generation, resolver and (if
// available) retained host transaction observations independently of sidecars.
// Like the adopter, pathname/parent fences are best effort, not dirfd isolation
// against a hostile concurrent writer. No power-loss durability claim is made.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { acquireRepairLock, checkRepairLock } = require('./fastq-repair-lock');
const { verifyRepairedFastq } = require('./fastq-repair-final');
const KEYS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const PATHS = ['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath', 'receiptPath'];
const CAP = 16 * 1024 * 1024, JSON_CAP = 32768;
const SIDECARS = ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json'];
const SAFE_CODES = new Set(['ENOENT', 'ELOOP', 'ELOCKED', 'EACCES', 'ABORT_ERR', 'FASTQ_STRUCTURE_INVALID', 'FASTQ_PROFILE_UNSUPPORTED', 'FASTQ_GZIP_INVALID', 'FASTQ_SOURCE_CHANGED', 'REPAIR_FINAL_MD5_MISMATCH',
 ...['SCHEMA', 'SIZE_CAP', 'REFERENCE', 'RELATION', 'DEADLINE', 'READ_BUDGET', 'IDENTITY', 'DIRECTORY', 'JSON_CAP', 'SHORT_READ', 'SAFE_OPEN_UNSUPPORTED', 'HOST_GENERATION', 'HOST_PATH', 'PUBLISHED_RECEIPT_REQUIRED', 'JSON_ENCODING', 'PATH_RELATION', 'RECORD_RELATION', 'HOST_TRANSACTION_REQUIRED', 'HOST_TRANSACTION_MISMATCH', 'FRESH_REFERENCE_MISMATCH', 'BACKUP_SHA256', 'CANDIDATE_NOT_CONSUMED', 'ORIGINAL_PREFIX_MISMATCH', 'PRESENCE_CHANGED'].map(s => 'INSPECT_' + s)]);
const safeCode = e => SAFE_CODES.has(own(e, 'code')) ? own(e, 'code') : e instanceof SyntaxError ? 'INSPECT_JSON_INVALID' : 'INSPECT_FAILED';
const fail = (code, message = code) => { throw Object.assign(Error(message), { code }); };
function own(o, key) { const d = o && Object.getOwnPropertyDescriptor(o, key); return d && Object.hasOwn(d, 'value') ? d.value : undefined; }
function object(o, keys) {
 if (!o || Object.getPrototypeOf(o) !== Object.prototype || Reflect.ownKeys(o).length !== keys.length || keys.some(k => !Object.hasOwn(o, k))) fail('INSPECT_SCHEMA');
 for (const k of keys) if (!Object.hasOwn(Object.getOwnPropertyDescriptor(o, k), 'value')) fail('INSPECT_SCHEMA');
 return o;
}
const same = (a, b, keys = KEYS) => keys.every(k => own(a, k) === own(b, k));
const identity = s => Object.fromEntries(KEYS.map(k => [k, s[k]]));
function tuple(o) {
 object(o, KEYS);
 for (const k of KEYS) if (typeof own(o, k) !== 'number' || !Number.isFinite(o[k]) || o[k] < 0 || (['dev', 'ino', 'size'].includes(k) && !Number.isSafeInteger(o[k]))) fail('INSPECT_SCHEMA');
 if (o.size < 1 || o.size > CAP) fail('INSPECT_SIZE_CAP');
 return o;
}
function reference(result, record = false) {
 const ref = record ? result : own(result, 'reference');
 if (record) object(ref, ['expectedSize', 'expectedMd5', 'gzip', 'required']);
 const size = own(ref, 'expectedSize'), md5 = own(ref, 'expectedMd5');
 if (!Number.isSafeInteger(size) || size < 1 || size > CAP || typeof md5 !== 'string' || !/^[a-f0-9]{32}$/.test(md5) || (record && (ref.gzip !== true || ref.required !== true))) fail('INSPECT_REFERENCE');
 return { expectedSize: size, expectedMd5: md5, gzip: true, required: true };
}
const TASK_KEYS = ['liveToken', 'originalIndex', 'url', 'targetDir'];
const BINDING_KEYS = ['transactionId', ...TASK_KEYS];
function taskFields(task) {
 if (typeof own(task, 'liveToken') !== 'string' || !task.liveToken || task.liveToken.length > 256 || task.liveToken.includes('\0') ||
  typeof own(task, 'originalIndex') !== 'number' || !Number.isSafeInteger(task.originalIndex) ||
  typeof own(task, 'url') !== 'string' || !task.url || task.url.includes('\0') ||
  typeof own(task, 'targetDir') !== 'string' || !path.isAbsolute(task.targetDir) || task.targetDir.includes('\0')) fail('INSPECT_HOST_GENERATION');
}
function binding(value) {
 object(value, BINDING_KEYS); taskFields(value);
 if (typeof value.transactionId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.transactionId)) fail('INSPECT_SCHEMA');
 return value;
}
function schema(r, published) {
 const version = own(r, 'version');
 object(r, ['version', ...(version === 2 ? ['binding'] : []), 'paths', 'originalIdentity', 'candidateIdentity', 'backupIdentity', 'backupSha256', 'reference', 'authorization', 'status', ...(published ? ['targetIdentity', 'candidateConsumed'] : [])]);
 if (version === 2) binding(r.binding);
  if (![1, 2].includes(version) || r.authorization !== false || r.status !== (published ? 'published-history-pending' : 'intent') || (published && r.candidateConsumed !== true)) fail('INSPECT_SCHEMA');
 object(r.paths, PATHS);
 for (const k of PATHS) if (typeof r.paths[k] !== 'string') fail('INSPECT_SCHEMA');
 for (const k of ['originalIdentity', 'candidateIdentity', 'backupIdentity', ...(published ? ['targetIdentity'] : [])]) tuple(r[k]);
 if (typeof r.backupSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.backupSha256)) fail('INSPECT_SCHEMA');
 reference(r.reference, true);
 if (r.originalIdentity.size >= r.reference.expectedSize || r.backupIdentity.size !== r.originalIdentity.size || r.candidateIdentity.size !== r.reference.expectedSize || (published && r.targetIdentity.size !== r.reference.expectedSize) || same(r.originalIdentity, r.backupIdentity, ['dev', 'ino'])) fail('INSPECT_RELATION');
 return r;
}
function createFastqTailAdoptionInspector({ resolver, store } = {}) {
 if (!resolver || typeof resolver.resolve !== 'function') throw new TypeError('Explicit host trusted resolver.resolve required');
 if (store !== undefined && (!store || typeof store.read !== 'function')) throw new TypeError('Explicit trusted store.read required');
 const resolve = resolver.resolve.bind(resolver), readHistory = store && store.read.bind(store);
 async function inspect(input, options = {}) {
  const reasons = [], observed = {}, opened = [], anchors = [], snapshots = new Map();
  let lock, p, verification, transactionBound = false, consistent = false, history = { status: 'unproven' };
  const result = () => Object.freeze({ status: consistent ? (transactionBound ? (history.status === 'consistent' ? 'transaction-and-history-consistent' : 'transaction-files-consistent') : 'published-files-consistent') : 'unknown-retained', authorization: false,
   published: false, completion: false, reasons: [...reasons], observed: { ...observed }, history, ...(verification ? { verification } : {}) });
  const maxDurationMs = own(options, 'maxDurationMs') ?? 60000;
  const maxReadBytes = own(options, 'maxReadBytes') ?? 128 * 1024 * 1024;
  const maxUncompressedBytes = own(options, 'maxUncompressedBytes') ?? 64 * 1024 * 1024;
  const control = own(options, 'checkControl') ?? (async () => {}), signal = own(options, 'signal');
  if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 3600000 || !Number.isSafeInteger(maxReadBytes) || maxReadBytes < 1 || maxReadBytes > 128 * 1024 * 1024 || !Number.isSafeInteger(maxUncompressedBytes) || maxUncompressedBytes < 1 || maxUncompressedBytes > 64 * 1024 * 1024 || typeof control !== 'function') throw new TypeError('Invalid bounded host inspection options');
  const deadline = performance.now() + maxDurationMs; let readBytes = 0;
  const budget = async phase => {
   const fence = () => { if (signal?.aborted) fail('ABORT_ERR'); if (performance.now() >= deadline) fail('INSPECT_DEADLINE'); };
   fence(); await control({ phase }); fence();
  };
  const spend = n => { readBytes += n; if (readBytes > maxReadBytes) fail('INSPECT_READ_BUDGET'); };
  async function regular(name, expected) {
   const s = await fs.lstat(name);
   if (!s.isFile() || s.isSymbolicLink() || s.size < 1 || s.size > CAP || (expected && !same(identity(s), expected))) fail('INSPECT_IDENTITY');
   return identity(s);
  }
  async function parents() {
   for (const a of anchors) { const s = await fs.lstat(a.directory); if (!s.isDirectory() || s.isSymbolicLink() || !same(identity(s), identity(a.stat), ['dev', 'ino']) || await fs.realpath(a.directory) !== a.canonical) fail('INSPECT_DIRECTORY'); }
  }
  async function check(phase) {
   await budget(phase); await parents();
   if (lock) checkRepairLock(lock.lease, p.filename);
   for (const [name, id] of snapshots) await regular(name, id);
   for (const { h, id } of opened) if (!same(identity(await h.stat()), id)) fail('INSPECT_IDENTITY');
  }
  async function open(name, expected, cap = CAP) {
   await check('safe-open'); const id = await regular(name, expected); if (id.size > cap) fail('INSPECT_JSON_CAP');
   const h = await fs.open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
   opened.push({ h, id }); snapshots.set(name, id);
   if (!(await h.stat()).isFile()) fail('INSPECT_IDENTITY'); await check('opened'); return { h, id };
  }
  async function bytes(file, hash = false) {
   const digest = hash && crypto.createHash('sha256'), chunks = [], buf = Buffer.alloc(Math.min(file.id.size, 1024 * 1024));
   for (let offset = 0; offset < file.id.size;) {
    await check('read'); const { bytesRead } = await file.h.read(buf, 0, Math.min(buf.length, file.id.size - offset), offset);
    if (!bytesRead) fail('INSPECT_SHORT_READ'); spend(bytesRead);
    if (digest) digest.update(buf.subarray(0, bytesRead)); else chunks.push(Buffer.from(buf.subarray(0, bytesRead))); offset += bytesRead;
   }
   await check('read-fenced'); return digest ? digest.digest('hex') : Buffer.concat(chunks);
  }
  async function presence(key) {
   try { const s = await fs.lstat(p[key]); observed[key] = s.isFile() && !s.isSymbolicLink() ? 'present-regular' : 'present-unsafe'; }
   catch (e) { if (e.code !== 'ENOENT') throw e; observed[key] = 'absent'; }
  }
  try {
   await budget('start');
   if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) fail('INSPECT_SAFE_OPEN_UNSUPPORTED');
   const task = own(options, 'expectedTask');
   object(task, ['liveToken', 'originalIndex', 'url', 'targetDir']);
   taskFields(task);
   p = {};
   for (const k of PATHS.filter(k => k !== 'receiptPath')) {
    const value = own(input, k); if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) fail('INSPECT_HOST_PATH');
    const directory = path.dirname(value), stat = await fs.lstat(directory), canonical = await fs.realpath(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('INSPECT_DIRECTORY');
    anchors.push({ directory, canonical, stat }); p[k] = path.join(canonical, path.basename(value));
   }
   p.receiptPath = p.intentPath + '.published';
   if (new Set(Object.values(p)).size !== PATHS.length || path.dirname(p.targetPath) !== await fs.realpath(task.targetDir)) fail('INSPECT_HOST_PATH');
   const reserved = [p.filename + '.lock', p.targetPath + '.lock', ...SIDECARS.map(s => p.filename + s)];
   if (Object.values(p).some(value => reserved.includes(value))) fail('INSPECT_HOST_PATH');
   await parents();
   for (const key of PATHS) await presence(key);
   observed.originalConsumed = observed.filename === 'absent'; observed.candidateConsumed = observed.candidatePath === 'absent';
   // Never adopt a target-only/pre-receipt crash window, even with correct MD5.
   if (observed.receiptPath !== 'present-regular') fail('INSPECT_PUBLISHED_RECEIPT_REQUIRED');
   lock = await acquireRepairLock(p.filename); await check('locked');
   async function record(name, published) {
    const raw = await bytes(await open(name, undefined, JSON_CAP));
    const parsed = JSON.parse(raw.toString('utf8'));
    // The real adopter emits this exact canonical encoding. Besides old schemas,
    // reject duplicate keys, replacement UTF-8, trailing data and truncation.
    if (!raw.equals(Buffer.from(JSON.stringify(parsed) + '\n'))) fail('INSPECT_JSON_ENCODING');
    return schema(parsed, published);
   }
   const intent = await record(p.intentPath, false), receipt = await record(p.receiptPath, true);
   if (intent.version !== receipt.version) fail('INSPECT_RECORD_RELATION');
    if (receipt.version === 2 && !same(intent.binding, receipt.binding, BINDING_KEYS)) fail('INSPECT_RECORD_RELATION');
    for (const k of PATHS) if (intent.paths[k] !== p[k] || receipt.paths[k] !== p[k]) fail('INSPECT_PATH_RELATION');
   for (const k of ['originalIdentity', 'candidateIdentity', 'backupIdentity']) if (!same(intent[k], receipt[k])) fail('INSPECT_RECORD_RELATION');
   if (intent.backupSha256 !== receipt.backupSha256 || !same(intent.reference, receipt.reference, ['expectedSize', 'expectedMd5', 'gzip', 'required'])) fail('INSPECT_RECORD_RELATION');
   // Host retained anchors are optional for availability, but mandatory for a
   // consistency claim: an attacker can rewrite *both* JSON records and inodes.
   const host = own(options, 'expectedTransaction');
   if (!host) fail('INSPECT_HOST_TRANSACTION_REQUIRED');
   object(host, ['originalIdentity', 'candidateIdentity', 'backupIdentity', 'targetIdentity', 'backupSha256', ...(receipt.version === 2 ? ['binding'] : [])]);
    if (receipt.version === 2) {
     binding(host.binding);
     if (!same(host.binding, receipt.binding, BINDING_KEYS) || !same(host.binding, task, TASK_KEYS)) fail('INSPECT_HOST_TRANSACTION_MISMATCH');
     transactionBound = true;
    }
   for (const k of ['originalIdentity', 'candidateIdentity', 'backupIdentity', 'targetIdentity']) { tuple(host[k]); if (!same(host[k], receipt[k])) fail('INSPECT_HOST_TRANSACTION_MISMATCH'); }
   if (typeof host.backupSha256 !== 'string' || host.backupSha256 !== receipt.backupSha256) fail('INSPECT_HOST_TRANSACTION_MISMATCH');
   const fresh = reference(await resolve(Object.freeze({ url: task.url }), { signal })); await check('fresh-reference');
   if (!same(fresh, receipt.reference, ['expectedSize', 'expectedMd5'])) fail('INSPECT_FRESH_REFERENCE_MISMATCH');
   const original = await open(p.filename, receipt.originalIdentity), backup = await open(p.backupPath, receipt.backupIdentity);
   if (await bytes(original, true) !== receipt.backupSha256 || await bytes(backup, true) !== receipt.backupSha256) fail('INSPECT_BACKUP_SHA256');
   if (!observed.candidateConsumed) { await open(p.candidatePath, receipt.candidateIdentity); fail('INSPECT_CANDIDATE_NOT_CONSUMED'); }
   const target = await open(p.targetPath, receipt.targetIdentity);
   const left = Buffer.alloc(Math.min(original.id.size, 1024 * 1024)), right = Buffer.alloc(left.length);
   for (let offset = 0; offset < original.id.size;) {
    await check('original-prefix'); const length = Math.min(left.length, original.id.size - offset);
    const a = await original.h.read(left, 0, length, offset), b = await target.h.read(right, 0, length, offset);
    spend(a.bytesRead + b.bytesRead);
    if (a.bytesRead !== length || b.bytesRead !== length || !left.subarray(0, length).equals(right.subarray(0, length))) fail('INSPECT_ORIGINAL_PREFIX_MISMATCH');
    offset += length;
   }
   // Existing helpers read gzip header/trailer, full MD5, then full gzip FASTQ.
   // Three compressed lengths conservatively cover both passes + header/trailer.
   // Reserve all compressed reads before entering the existing safe helpers.
   spend(fresh.expectedSize * 3);
   verification = await verifyRepairedFastq(p.targetPath, fresh, { safeOpen: true, expectedIdentity: receipt.targetIdentity,
    maxUncompressedBytes, checkControl: () => check('target-full-verify') });
   await check('verified');
   if (readHistory) {
    await check('history-read'); const snapshot = await readHistory(); await check('history-read-fenced');
    const completed = own(snapshot, 'completed'), active = own(snapshot, 'active'), failed = own(snapshot, 'failed');
    if (![completed, active, failed].every(Array.isArray)) reasons.push('INSPECT_HISTORY_SCHEMA');
    else {
     const exact = row => ['liveToken', 'originalIndex', 'url', 'targetDir'].every(k => own(row, k) === task[k]);
     const rows = completed.filter(row => exact(row) && own(row, 'savePath') === p.targetPath && own(row, 'status') === 'completed');
     history = { status: 'unproven', exactGenerationTargetObserved: rows.length === 1 && ![...active, ...failed].some(exact) };
      if (transactionBound) {
       const tail = row => own(own(row, 'verification'), 'tailEvidence');
       const transactionRows = [...completed, ...active, ...failed].filter(row => own(tail(row), 'transactionId') === host.binding.transactionId);
       const row = rows[0], failure = own(row, 'originalFailure'), verified = own(row, 'verification');
       // Count IDs globally: filtering out a conflicting generation would hide
       // duplicates. Legacy missing tokens are never silently upgraded.
       if (history.exactGenerationTargetObserved && transactionRows.length === 1 && transactionRows[0] === row &&
        own(tail(row), 'liveToken') === task.liveToken && own(tail(row), 'status') === 'adopted' &&
        own(tail(row), 'published') === true && own(tail(row), 'authorization') === false &&
        own(verified, 'status') === 'verified' && own(verified, 'actualSize') === fresh.expectedSize && own(verified, 'actualMd5') === fresh.expectedMd5 &&
        own(failure, 'status') === 'failed' && own(failure, 'actualSize') === receipt.originalIdentity.size &&
        own(failure, 'expectedSize') === fresh.expectedSize && own(failure, 'expectedMd5') === fresh.expectedMd5)
        history = { status: 'consistent', exactGenerationTargetObserved: true };
      }
    }
   }
   if (receipt.version === 1) reasons.push('INSPECT_V1_RECEIPT_HAS_NO_HOST_TRANSACTION_TOKEN');
    if (history.status !== 'consistent') reasons.push('INSPECT_NO_HISTORY_AUTHORITY');
   await check('final'); consistent = true;
  } catch (e) { reasons.push(safeCode(e)); }
  finally {
   for (const { h } of opened.reverse()) try { await h.close(); } catch { consistent = false; reasons.push('INSPECT_CLOSE_FAILED'); }
   opened.length = 0;
   if (lock) { try { await lock.release(); } catch { consistent = false; reasons.push('INSPECT_RELEASE_FAILED'); } lock = null; }
   try { await check('released'); if (p) { for (const k of PATHS) { const before = observed[k]; await presence(k); if (before !== undefined && observed[k] !== before) fail('INSPECT_PRESENCE_CHANGED'); } } }
   catch (e) { consistent = false; reasons.push(safeCode(e)); }
  }
  return result();
 }
 return Object.freeze({ inspect });
}
module.exports = { createFastqTailAdoptionInspector };
