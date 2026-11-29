'use strict';
// Host-only, bounded experimental adoption. No main/runtime integration, history
// authorization, JSON recovery, or resume. Keep the original and all old sidecars.
// Parent fences are best effort, not dirfd isolation: stat->link/unlink races
// inherited from staging-delivery remain. Not a hostile-writer/power-loss proof.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { acquireRepairLock, checkRepairLock } = require('./fastq-repair-lock');
const { verifyRepairedFastq } = require('./fastq-repair-final');
const { deliver } = require('./staging-delivery');
const KEYS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const SIDECARS = ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json'];
const LIMIT = 16 * 1024 * 1024;
const fail = (code, message) => { throw Object.assign(Error(message), { code }); };
const same = (a, b, keys = KEYS) => keys.every(k => a[k] === b[k]);
const identity = s => Object.freeze(Object.fromEntries(KEYS.map(k => [k, s[k]])));
function own(o, k) { const d = o && Object.getOwnPropertyDescriptor(o, k); return d && Object.hasOwn(d, 'value') ? d.value : undefined; }
function reference(result) {
 const ref = own(result, 'reference'), size = own(ref, 'expectedSize'), md5 = own(ref, 'expectedMd5');
 if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > LIMIT || typeof md5 !== 'string' || !/^[a-f0-9]{32}$/.test(md5)) fail('ADOPTION_REFERENCE', 'Strict official primitive size/MD5 required (<=16MiB)');
 return Object.freeze({ expectedSize: size, expectedMd5: md5, gzip: true, required: true });
}
const TASK_KEYS = ['liveToken', 'originalIndex', 'url', 'targetDir'];
function hostTask(value) {
 if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== TASK_KEYS.length) fail('ADOPTION_HOST_TASK', 'Strict host task whitelist required');
 const task = {};
 for (const k of TASK_KEYS) {
  const d = Object.getOwnPropertyDescriptor(value, k);
  if (!d || !Object.hasOwn(d, 'value')) fail('ADOPTION_HOST_TASK', 'Own data task fields required');
  task[k] = d.value;
 }
 if (typeof task.liveToken !== 'string' || !task.liveToken || task.liveToken.length > 256 || task.liveToken.includes('\0') || typeof task.originalIndex !== 'number' || !Number.isSafeInteger(task.originalIndex) ||
  typeof task.url !== 'string' || !task.url || task.url.includes('\0') || typeof task.targetDir !== 'string' || !path.isAbsolute(task.targetDir) || task.targetDir.includes('\0')) fail('ADOPTION_HOST_TASK', 'Primitive host generation required');
 return Object.freeze(task);
}
async function absent(filename) { try { await fs.lstat(filename); fail('EEXIST', 'Adoption path exists'); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
async function regular(filename, expected) {
 const s = await fs.lstat(filename);
 if (!s.isFile() || s.isSymbolicLink() || (expected && !same(s, expected))) fail('ADOPTION_IDENTITY', 'File identity changed');
 return identity(s);
}
function flags() { if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) fail('ADOPTION_SAFE_OPEN_UNSUPPORTED', 'Strict POSIX safe open required'); return constants.O_NOFOLLOW | constants.O_NONBLOCK; }
function budget({ signal, maxDurationMs = 60000, checkControl = async () => {} } = {}) {
 if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 3600000 || typeof checkControl !== 'function') fail('ADOPTION_INPUT', 'Invalid cooperative deadline/control');
 const deadline = performance.now() + maxDurationMs;
 const fence = () => { if (signal?.aborted) fail('ABORT_ERR', 'Cancelled'); if (performance.now() >= deadline) fail('ADOPTION_DEADLINE', 'Cooperative adoption deadline exceeded'); };
 return async phase => { fence(); await checkControl({ phase }); fence(); };
}
async function paths(input) {
 const out = {}, parents = [];
 for (const key of ['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath']) {
  const value = own(input, key);
  if (typeof value !== 'string' || !value || value.includes('\0')) fail('ADOPTION_PATH', 'Explicit host paths required');
  const absolute = path.resolve(value), directory = path.dirname(absolute), stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('ADOPTION_DIRECTORY', 'Ordinary existing parent required');
  const canonical = await fs.realpath(directory);
  out[key] = path.join(canonical, path.basename(absolute)); parents.push({ directory, canonical, stat });
 }
 out.receiptPath = out.intentPath + '.published';
 const all = Object.values(out);
 if (new Set(all).size !== all.length) fail('ADOPTION_PATH', 'All canonical paths must be distinct');
 // Also reject collisions with repair lock or engine sidecars, including a
 // candidate/backup/target using a source sidecar name.
 const reserved = [out.filename + '.lock', out.targetPath + '.lock', ...SIDECARS.map(s => out.filename + s)];
 if (all.some(p => reserved.includes(p))) fail('ADOPTION_PATH', 'Reserved engine/lock path');
 return { value: Object.freeze(out), async fence() {
  for (const p of parents) { const s = await fs.lstat(p.directory); if (!s.isDirectory() || s.isSymbolicLink() || !same(s, p.stat, ['dev', 'ino']) || await fs.realpath(p.directory) !== p.canonical) fail('ADOPTION_DIRECTORY', 'Parent identity changed'); }
 } };
}
async function noSidecars(filename) { for (const suffix of SIDECARS) await absent(filename + suffix); }
async function directorySync(filename, check, safe) {
 await check('directory-fsync');
 const dir = path.dirname(filename), before = await fs.lstat(dir);
 let h, primary;
 try { h = await fs.open(dir, constants.O_RDONLY | safe); const s = await h.stat(); if (!s.isDirectory() || !same(s, before, ['dev', 'ino'])) fail('ADOPTION_DIRECTORY', 'Directory changed'); await h.sync(); await check('directory-fsynced'); }
 catch (e) { primary = e; throw e; }
 finally { if (h) try { await h.close(); } catch (e) { if (primary) (primary.cleanupErrors ||= []).push(e); else throw e; } }
}
async function readHash(handle, size, check) {
 const hash = crypto.createHash('sha256'), buf = Buffer.alloc(1024 * 1024);
 for (let offset = 0; offset < size;) { await check('backup-readback'); const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - offset), offset); if (!bytesRead) fail('ADOPTION_SHORT_READ', 'Unexpected EOF'); hash.update(buf.subarray(0, bytesRead)); offset += bytesRead; }
 return hash.digest('hex');
}
async function writeAll(h, bytes, check, phase) { for (let offset = 0; offset < bytes.length;) { await check(phase); const { bytesWritten } = await h.write(bytes, offset, bytes.length - offset, offset); if (!bytesWritten) fail('ADOPTION_WRITE', 'Write made no progress'); offset += bytesWritten; } }
// Resolver authority is the host-selected dependency, never a JSON trusted bit.
function createFastqTailAdopter({ resolver, onCheckpoint } = {}) {
 if (!resolver || typeof resolver.resolve !== 'function' || (onCheckpoint !== undefined && typeof onCheckpoint !== 'function')) throw new TypeError('Host trusted resolver / optional checkpoint required');
 // Factory-only dependency, never capture JSON. Rejection retains artifacts.
 const checkpoint = async (stage, record) => { if (onCheckpoint) await onCheckpoint(Object.freeze({ stage, ...record })); };
 const captures = new WeakMap();
 async function capture(input, options = {}) {
  const check = budget(options), safe = flags(); void safe;
  await check('capture'); const anchors = await paths(input); await anchors.fence();
  const p = anchors.value, url = own(own(input, 'source'), 'url');
  if (typeof url !== 'string' || !url) fail('ADOPTION_INPUT', 'Host source URL required');
  // Omission alone retains v1. A getter/undefined is not an opt-out.
   const descriptor = input && Object.getOwnPropertyDescriptor(input, 'hostTask');
   if (!descriptor && input && 'hostTask' in input) fail('ADOPTION_HOST_TASK', 'Own host task required');
   let binding;
   if (descriptor) {
    if (!Object.hasOwn(descriptor, 'value')) fail('ADOPTION_HOST_TASK', 'Own data host task required');
    const task = hostTask(descriptor.value);
    if (task.url !== url || await fs.realpath(task.targetDir) !== path.dirname(p.targetPath)) fail('ADOPTION_HOST_TASK', 'Host destination mismatch');
    binding = Object.freeze({ transactionId: crypto.randomUUID(), ...task });
   }
   const source = Object.freeze({ url });
  const ref = reference(await resolver.resolve(source, { signal: options.signal })); await check('capture-reference');
  await noSidecars(p.filename);
  const originalIdentity = await regular(p.filename), candidateIdentity = await regular(p.candidatePath);
  if (originalIdentity.size < 1 || originalIdentity.size >= ref.expectedSize || candidateIdentity.size !== ref.expectedSize || same(originalIdentity, candidateIdentity, ['dev', 'ino'])) fail('ADOPTION_IDENTITY', 'Independent short original and full candidate required');
  for (const name of ['backupPath', 'targetPath', 'intentPath', 'receiptPath']) await absent(p[name]);
  await anchors.fence(); await check('captured');
  const token = Object.freeze({ paths: p, originalIdentity, candidateIdentity, reference: ref, ...(binding ? { binding } : {}), authorization: false });
  await checkpoint('capture', { paths: p, originalIdentity, candidateIdentity, reference: ref, ...(binding ? { binding } : {}) });
   captures.set(token, { anchors, source, ref, originalIdentity, candidateIdentity, binding }); return token;
 }
 async function adopt(token, options = {}) {
  const state = captures.get(token); if (!state) fail('ADOPTION_CAPTURE', 'Fresh in-memory host capture required; JSON is not authority');
  captures.delete(token); // One attempt only. No automatic retry/recovery.
  const checkBudget = budget(options), safe = flags(), p = state.anchors.value;
  let lock, original, backup, primary, published = false, attempted = false, backupIdentity, targetIdentity, result;
  const handles = [];
  const check = async phase => {
   await checkBudget(phase); await state.anchors.fence();
   if (lock) checkRepairLock(lock.lease, p.filename);
   await noSidecars(p.filename); await regular(p.filename, state.originalIdentity);
   if (original && !same(await original.stat(), state.originalIdentity)) fail('ADOPTION_IDENTITY', 'Opened original changed');
  };
  const durableRecord = async (name, record) => {
   await check('record-open'); const h = await fs.open(name, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | safe, 0o600); handles.push(h);
   await writeAll(h, Buffer.from(JSON.stringify(record) + '\n'), check, 'record-write'); await h.sync();
   const s = await h.stat(); await regular(name, s); await directorySync(name, check, safe); await regular(name, s);
  };
  try {
   await check('start'); lock = await acquireRepairLock(p.filename); await check('locked');
   original = await fs.open(p.filename, constants.O_RDONLY | safe); handles.push(original); await check('original-open');
   const fresh = reference(await resolver.resolve(state.source, { signal: options.signal })); await check('resolved');
   if (fresh.expectedSize !== state.ref.expectedSize || fresh.expectedMd5 !== state.ref.expectedMd5) fail('ADOPTION_REFERENCE', 'Fresh official reference changed');
   await regular(p.candidatePath, state.candidateIdentity);
   for (const name of ['backupPath', 'targetPath', 'intentPath', 'receiptPath']) await absent(p[name]);
   backup = await fs.open(p.backupPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | safe, 0o600); handles.push(backup);
   const born = await backup.stat(), digest = crypto.createHash('sha256'), buf = Buffer.alloc(1024 * 1024);
   for (let offset = 0; offset < state.originalIdentity.size;) {
    await check('backup-copy'); if (!same(await regular(p.backupPath), born, ['dev', 'ino']) || !same(await backup.stat(), born, ['dev', 'ino'])) fail('ADOPTION_IDENTITY', 'Backup changed');
    const { bytesRead } = await original.read(buf, 0, Math.min(buf.length, state.originalIdentity.size - offset), offset); if (!bytesRead) fail('ADOPTION_SHORT_READ', 'Original ended early');
    digest.update(buf.subarray(0, bytesRead)); let n = 0;
    while (n < bytesRead) { await check('backup-write'); const w = await backup.write(buf, n, bytesRead - n, offset + n); if (!w.bytesWritten) fail('ADOPTION_WRITE', 'Backup write stalled'); n += w.bytesWritten; } offset += bytesRead;
   }
   await check('backup-fsync'); await backup.sync(); backupIdentity = identity(await backup.stat());
   if (backupIdentity.size !== state.originalIdentity.size || same(backupIdentity, state.originalIdentity, ['dev', 'ino'])) fail('ADOPTION_IDENTITY', 'Backup is not independent/full');
   const backupCheck = async phase => { await check(phase); await regular(p.backupPath, backupIdentity); if (!same(await backup.stat(), backupIdentity)) fail('ADOPTION_IDENTITY', 'Backup changed'); };
   const backupSha256 = digest.digest('hex');
   if (await readHash(backup, backupIdentity.size, backupCheck) !== backupSha256 || await readHash(original, state.originalIdentity.size, backupCheck) !== backupSha256) fail('ADOPTION_BACKUP_HASH', 'Backup SHA256 readback failed');
   await directorySync(p.backupPath, backupCheck, safe);
   await verifyRepairedFastq(p.candidatePath, fresh, { safeOpen: true, expectedIdentity: state.candidateIdentity, checkControl: () => check('candidate-verify'), maxUncompressedBytes: 64 * 1024 * 1024 });
   await check('candidate-verified'); await regular(p.candidatePath, state.candidateIdentity);
   const transaction = { version: state.binding ? 2 : 1, ...(state.binding ? { binding: state.binding } : {}), paths: p, originalIdentity: state.originalIdentity, candidateIdentity: state.candidateIdentity, backupIdentity, backupSha256, reference: fresh, authorization: false };
   await checkpoint('prepared', { paths: p, ...(state.binding ? { binding: state.binding } : {}), originalIdentity: state.originalIdentity, candidateIdentity: state.candidateIdentity, reference: fresh, backupIdentity, backupSha256 });
    await durableRecord(p.intentPath, { ...transaction, status: 'intent' });
   await check('before-delivery'); attempted = true;
   await deliver(p.candidatePath, p.targetPath, () => check('delivery'), { strictSafeOpen: true, expectedSourceIdentity: state.candidateIdentity }); published = true;
   await check('target-verify'); targetIdentity = await regular(p.targetPath);
   const verification = await verifyRepairedFastq(p.targetPath, fresh, { safeOpen: true, expectedIdentity: targetIdentity, checkControl: () => check('target-verify'), maxUncompressedBytes: 64 * 1024 * 1024 });
   await directorySync(p.targetPath, check, safe); await regular(p.targetPath, targetIdentity);
   await durableRecord(p.receiptPath, { ...transaction, targetIdentity, status: 'published-history-pending', candidateConsumed: true });
   await check('published-receipt'); await regular(p.targetPath, targetIdentity); await backupCheck('final-backup');
    await checkpoint('published', { paths: p, ...(state.binding ? { binding: state.binding } : {}), originalIdentity: state.originalIdentity, candidateIdentity: state.candidateIdentity, reference: fresh, backupIdentity, backupSha256, targetIdentity });
   result = { status: 'published-history-pending', ...(state.binding ? { binding: state.binding } : {}), authorization: false, published: true, candidateConsumed: true, paths: p, originalIdentity: state.originalIdentity, backupIdentity, backupSha256, targetIdentity, verification, hostNextStep: 'Fresh host verification and independent history CAS required; no automatic completion/recovery.' };
  } catch (e) { primary = e; }
  finally {
   const errors = [];
   // Cancellation/deadline fences do not skip mandatory close/release. They can
   // report cleanup overdue but cannot preempt an in-flight kernel operation.
   try { await check('cleanup'); } catch (e) { errors.push(e); }
   for (const h of handles.reverse()) { try { await h.close(); } catch (e) { errors.push(e); } }
   if (lock) try { await lock.release(); } catch (e) { errors.push(e); }
   try { await checkBudget('released'); await state.anchors.fence(); await regular(p.filename, state.originalIdentity); await noSidecars(p.filename); if (backupIdentity) await regular(p.backupPath, backupIdentity); if (targetIdentity) await regular(p.targetPath, targetIdentity); } catch (e) { errors.push(e); }
   if (!primary && errors.length) primary = errors.shift();
   if (primary && errors.length) primary.cleanupErrors = [...(primary.cleanupErrors || []), ...errors];
  }
  if (primary) {
   let targetPresent = false, candidatePresent = true;
   try { await fs.lstat(p.targetPath); targetPresent = true; } catch (e) { if (e.code !== 'ENOENT') targetPresent = true; }
   try { await fs.lstat(p.candidatePath); } catch (e) { if (e.code === 'ENOENT') candidatePresent = false; }
   primary.adoption = { status: published || primary.publishedPath || (attempted && targetPresent) ? 'unknown-retained' : 'unpublished-retained', authorization: false, paths: p, candidateConsumed: !candidatePresent, hostNextStep: 'Retain all artifacts. Host must freshly resolve and inspect explicit paths/identities; never complete from JSON, delete or overwrite final automatically.' };
   throw primary;
  }
  return result;
 }
 return Object.freeze({ capture, adopt });
}
module.exports = { createFastqTailAdopter };
