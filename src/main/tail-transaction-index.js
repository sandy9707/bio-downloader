'use strict';
// Host-owned observation ledger, NOT a cryptographic capability or recovery log.
// Trust boundary: host-selected profile and its 0700 child, outside download dirs.
// Same-uid hostile writers can forge JSON; hashes only detect broken stage chains.
// POSIX pathname fences are best effort (no dirfd hostile-race guarantee).
const fs = require('node:fs/promises'), { constants: C } = require('node:fs');
const path = require('node:path'), crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const discoveryContext = Symbol('discovery-context');
const STAGES = ['capture', 'prepared', 'published'], CAP = 32768;
const IDS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const PATHS = ['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath', 'receiptPath'];
const TASK = ['transactionId', 'liveToken', 'originalIndex', 'url', 'targetDir'];
const fail = () => { throw Object.assign(Error('Host transaction index unavailable or inconsistent'), { code: 'TAIL_INDEX_INVALID' }); };
const digest = raw => crypto.createHash('sha256').update(raw).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value) + '\n');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function shape(value, keys) {
 if (!value || Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), 'value'))) fail();
}
function absolute(value) { if (typeof value !== 'string' || value.length > 4096 || !path.isAbsolute(value) || path.normalize(value) !== value || /[\x00-\x1f]/.test(value)) fail(); }
function uuid(value) { if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)) fail(); }
function source(value, allowLoopbackSource) {
 // Save the exact host task URL, but only a canonical public ENA path source.
 // No query, fragment, credentials, arbitrary origin or URL normalization loss.
 if (typeof value !== 'string' || value.length > 2048) fail();
 const ena = /^(?:https?|ftp):\/\/ftp\.sra\.ebi\.ac\.uk\/vol1\/fastq\/[A-Za-z0-9_./-]+$/.test(value);
 const loopback = allowLoopbackSource === true && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/[A-Za-z0-9_./-]+$/.test(value);
 if (!ena && !loopback) fail();
 const url = new URL(value);
 if (url.href !== value || url.search || url.hash || url.username || url.pathname.includes('//') || url.pathname.split('/').some(p => p === '.' || p === '..')) fail();
 if (loopback && Number(url.port) > 65535) fail();
}
function validate(record, allowLoopbackSource) {
 const stage = record?.stage, n = STAGES.indexOf(stage); if (n < 0) fail();
 shape(record, ['stage', 'paths', 'binding', 'originalIdentity', 'candidateIdentity', 'reference', ...(n >= 1 ? ['backupIdentity', 'backupSha256'] : []), ...(n === 2 ? ['targetIdentity'] : [])]);
 shape(record.binding, TASK); uuid(record.binding.transactionId);
 const b = record.binding;
 if (typeof b.liveToken !== 'string' || !b.liveToken || b.liveToken.length > 256 || /[\x00-\x1f]/.test(b.liveToken) || !Number.isSafeInteger(b.originalIndex)) fail();
 source(b.url, allowLoopbackSource); absolute(b.targetDir);
 shape(record.paths, PATHS); for (const k of PATHS) absolute(record.paths[k]);
 if (new Set(Object.values(record.paths)).size !== PATHS.length || record.paths.receiptPath !== record.paths.intentPath + '.published') fail();
 for (const k of ['originalIdentity', 'candidateIdentity', ...(n >= 1 ? ['backupIdentity'] : []), ...(n === 2 ? ['targetIdentity'] : [])]) {
  shape(record[k], IDS); for (const f of IDS) if (!Number.isFinite(record[k][f]) || record[k][f] < 0 || (['dev', 'ino', 'size'].includes(f) && !Number.isSafeInteger(record[k][f]))) fail();
  if (record[k].size < 1 || record[k].size > 16777216) fail();
 }
 shape(record.reference, ['expectedSize', 'expectedMd5', 'gzip', 'required']); const r = record.reference;
 if (!Number.isSafeInteger(r.expectedSize) || r.expectedSize < 1 || r.expectedSize > 16777216 || typeof r.expectedMd5 !== 'string' || !/^[a-f0-9]{32}$/.test(r.expectedMd5) || r.gzip !== true || r.required !== true || record.originalIdentity.size >= r.expectedSize || record.candidateIdentity.size !== r.expectedSize) fail();
 if (n >= 1 && (typeof record.backupSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(record.backupSha256) || record.backupIdentity.size !== record.originalIdentity.size)) fail();
 if (n === 2 && record.targetIdentity.size !== r.expectedSize) fail();
 return record;
}
function createTailTransactionIndex({ directory, allowLoopbackSource = false } = {}) {
 absolute(directory); if (typeof allowLoopbackSource !== 'boolean') fail();
 if (!C.O_NOFOLLOW || !C.O_NONBLOCK || !C.O_DIRECTORY || typeof process.getuid !== 'function') fail();
 const safe = C.O_NOFOLLOW | C.O_NONBLOCK, parent = path.dirname(directory);
 const inode = (a, b) => a.dev === b.dev && a.ino === b.ino;
 async function dir(name, privateMode = false) {
  const s = await fs.lstat(name);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (privateMode ? (s.mode & 0o777) !== 0o700 : (s.mode & 0o022) !== 0) || await fs.realpath(name) !== name) fail();
  return s;
 }
 async function context(create) {
  const p = await dir(parent);
  if (create) { try { await fs.mkdir(directory, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
  const d = await dir(directory, true);
  const fence = async () => { if (!inode(p, await dir(parent)) || !inode(d, await dir(directory, true))) fail(); };
  async function sync(name, expected) {
   const h = await fs.open(name, C.O_RDONLY | C.O_DIRECTORY | safe);
   try { if (!inode(expected, await h.stat())) fail(); await h.sync(); await fence(); } finally { await h.close(); }
  }
  if (create) await sync(parent, p);
  return { fence, sync: () => sync(directory, d), directories: { profile: { dev: p.dev, ino: p.ino }, index: { dev: d.dev, ino: d.ino } } };
 }
 function filename(id, stage) { uuid(id); return path.join(directory, `${id}.${stage}.json`); }
 async function read(ctx, id, stage) {
  await ctx.check?.(); await ctx.fence(); const name = filename(id, stage), before = await fs.lstat(name);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || (before.mode & 0o777) !== 0o600 || before.nlink !== 1 || before.size < 1 || before.size > CAP) fail();
  if (before.size > (ctx.jsonCap ?? CAP)) throw Object.assign(Error('JSON cap'), { code: 'TAIL_INDEX_JSON_CAP' });
  ctx.spend?.(before.size);
  const h = await fs.open(name, C.O_RDONLY | safe);
  try {
   const stat = await h.stat(); if (!inode(before, stat) || stat.size !== before.size) fail();
   const raw = Buffer.alloc(before.size); let offset = 0;
   while (offset < raw.length) { await ctx.check?.(); const r = await h.read(raw, offset, raw.length - offset, offset); await ctx.check?.(); if (!r.bytesRead) fail(); offset += r.bytesRead; }
   const after = await h.stat(), named = await fs.lstat(name);
   if (!IDS.every(k => before[k] === after[k] && before[k] === named[k])) fail();
   await ctx.fence(); const value = JSON.parse(raw.toString('utf8')); if (!raw.equals(encode(value))) fail();
   shape(value, ['version', 'directories', 'previousSha256', 'checkpoint']); if (value.version !== 1) fail();
   shape(value.directories, ['profile', 'index']); for (const k of ['profile', 'index']) { shape(value.directories[k], ['dev', 'ino']); if (!equal(value.directories[k], ctx.directories[k])) fail(); }
   validate(value.checkpoint, allowLoopbackSource);
   if (value.checkpoint.stage !== stage || value.checkpoint.binding.transactionId !== id) fail();
   return { value, hash: digest(raw) };
  } finally { await h.close(); }
 }
 function relation(previous, next) {
  for (const k of Object.keys(previous)) if (k !== 'stage' && !equal(previous[k], next[k])) fail();
 }
 async function chain(ctx, id, count) {
  let previous, hash = null;
  for (const stage of STAGES.slice(0, count)) { const entry = await read(ctx, id, stage); if (entry.value.previousSha256 !== hash) fail(); if (previous) relation(previous, entry.value.checkpoint); previous = entry.value.checkpoint; hash = entry.hash; }
  return { previous, hash };
 }
 return Object.freeze({
  async listTransactions(options = {}) {
   const { maxTransactions = 100, maxDirectoryEntries = 400, maxJsonBytes = CAP, maxReadBytes = 128 * 1024 * 1024,
    maxDurationMs = 60000, maxUncompressedBytes = 64 * 1024 * 1024, maxTransactionUncompressedBytes = 1024 * 1024,
    signal: externalSignal, resolver, store } = options;
   for (const [n, max] of [[maxTransactions, 100], [maxDirectoryEntries, 1000], [maxJsonBytes, CAP], [maxReadBytes, 128 * 1024 * 1024],
    [maxDurationMs, 3600000], [maxUncompressedBytes, 64 * 1024 * 1024], [maxTransactionUncompressedBytes, 64 * 1024 * 1024]])
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new TypeError('Invalid discovery caps');
   const controller = new AbortController(), signal = controller.signal;
   const abort = () => controller.abort();
   if (externalSignal?.aborted) abort(); else externalSignal?.addEventListener('abort', abort, { once: true });
   const timer = setTimeout(abort, maxDurationMs);
   const deadline = performance.now() + maxDurationMs; let remaining = maxReadBytes, decoded = maxUncompressedBytes;
   const check = async () => { if (signal?.aborted) throw Object.assign(Error('Cancelled'), { code: 'ABORT_ERR' });
    if (performance.now() >= deadline) throw Object.assign(Error('Deadline'), { code: 'TAIL_INDEX_DEADLINE' }); };
   const spend = n => { if (n > remaining) throw Object.assign(Error('Read budget'), { code: 'TAIL_INDEX_READ_BUDGET' }); remaining -= n; };
   const reason = e => ['ABORT_ERR', 'TAIL_INDEX_DEADLINE', 'TAIL_INDEX_READ_BUDGET', 'TAIL_INDEX_JSON_CAP'].includes(e?.code) ? e.code : 'TAIL_INDEX_UNAVAILABLE_OR_INCOMPLETE';
   const unknown = (transactionId, code) => Object.freeze({ transactionId, status: 'unknown-retained', history: { status: 'unproven' }, reasons: [code], authorization: false, completion: false });
   const transactions = [], reasons = []; let truncated = false, ctx, handle;
   try {
    await check();
    try { ctx = await context(false); } catch (e) { if (e.code === 'ENOENT') return Object.freeze({ transactions, reasons, truncated, authorization: false, completion: false }); throw e; }
    ctx.check = check; ctx.spend = spend; ctx.jsonCap = maxJsonBytes;
    const ids = new Set(); handle = await fs.opendir(directory); let entries = 0;
    for (;;) {
     await check(); await ctx.fence(); const entry = await handle.read(); if (!entry) break;
     if (++entries > maxDirectoryEntries) { truncated = true; reasons.push('TAIL_INDEX_DIRECTORY_CAP'); break; }
     const match = /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.(capture|prepared|published)\.json$/.exec(entry.name);
     if (!match) { if (transactions.length + ids.size >= maxTransactions) { truncated = true; reasons.push('TAIL_INDEX_TRANSACTION_CAP'); break; }
      transactions.push(unknown(null, 'TAIL_INDEX_INVALID_ENTRY')); continue; }
     if (!ids.has(match[1]) && transactions.length + ids.size >= maxTransactions) { truncated = true; reasons.push('TAIL_INDEX_TRANSACTION_CAP'); break; }
     ids.add(match[1]);
    }
    await handle.close(); handle = null;
    for (const id of ids) {
     try {
      await check(); const initial = await chain(ctx, id, 3), r = initial.previous;
      // Reserve all downstream reads and decoded allowance across the whole list.
      const reserve = 2 * CAP + 4 * r.originalIdentity.size + 3 * r.reference.expectedSize;
      if (decoded < maxTransactionUncompressedBytes) throw Object.assign(Error('Decoded budget'), { code: 'TAIL_INDEX_READ_BUDGET' });
      spend(reserve); decoded -= maxTransactionUncompressedBytes;
      const result = await this.inspect(id, { resolver, store, signal, maxDurationMs: Math.max(1, Math.ceil(deadline - performance.now())),
       maxReadBytes: reserve, maxUncompressedBytes: maxTransactionUncompressedBytes, checkControl: check, [discoveryContext]: ctx });
      await check();
      transactions.push(Object.freeze({ transactionId: id, status: result.status, history: { status: result.history.status },
       reasons: result.reasons, authorization: false, completion: false }));
     } catch (e) { transactions.push(unknown(id, reason(e))); }
    }
    await check(); await ctx.fence();
   } catch (e) { reasons.push(reason(e)); truncated = true; }
   finally { clearTimeout(timer); externalSignal?.removeEventListener('abort', abort); if (handle) await handle.close(); }
   return Object.freeze({ transactions, reasons, truncated, authorization: false, completion: false });
  },
  async onCheckpoint(input) {
   // Snapshot only validated primitives; no receipt reads or getter execution.
   validate(input, allowLoopbackSource); const record = JSON.parse(JSON.stringify(input));
   const n = STAGES.indexOf(record.stage), id = record.binding.transactionId, ctx = await context(true);
   const prior = await chain(ctx, id, n); if (prior.previous) relation(prior.previous, record);
   const raw = encode({ version: 1, directories: ctx.directories, previousSha256: prior.hash, checkpoint: record }); if (raw.length > CAP) fail();
   await ctx.fence(); const h = await fs.open(filename(id, record.stage), C.O_RDWR | C.O_CREAT | C.O_EXCL | safe, 0o600);
   try {
    for (let offset = 0; offset < raw.length;) { const r = await h.write(raw, offset, raw.length - offset, offset); if (!r.bytesWritten) fail(); offset += r.bytesWritten; }
    await h.sync(); await ctx.fence();
   } finally { await h.close(); }
   await ctx.sync(); const saved = await read(ctx, id, record.stage); if (!equal(saved.value.checkpoint, record)) fail();
  },
  async inspect(transactionId, { resolver, store, ...options } = {}) {
   let timer, externalSignal, abort;
   try {
    let ctx = options[discoveryContext], deadline, downstream = options;
    if (!ctx) {
     const { maxReadBytes = 128 * 1024 * 1024, maxDurationMs = 60000, maxUncompressedBytes = 64 * 1024 * 1024,
      maxJsonBytes = CAP, checkControl = async () => {} } = options;
     for (const [n, max] of [[maxReadBytes, 128 * 1024 * 1024], [maxDurationMs, 3600000], [maxUncompressedBytes, 64 * 1024 * 1024], [maxJsonBytes, CAP]])
      if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new TypeError('Invalid bounded host inspection options');
     if (typeof checkControl !== 'function') throw new TypeError('Invalid bounded host inspection options');
     const controller = new AbortController(); externalSignal = options.signal;
     abort = () => controller.abort();
     if (externalSignal?.aborted) abort(); else externalSignal?.addEventListener('abort', abort, { once: true });
     deadline = performance.now() + maxDurationMs; timer = setTimeout(abort, maxDurationMs);
     let remaining = maxReadBytes;
     const fence = () => {
      if (externalSignal?.aborted) throw Object.assign(Error('Cancelled'), { code: 'ABORT_ERR' });
      if (performance.now() >= deadline) throw Object.assign(Error('Deadline'), { code: 'TAIL_INDEX_DEADLINE' });
      if (controller.signal.aborted) throw Object.assign(Error('Cancelled'), { code: 'ABORT_ERR' });
     };
     const check = async (phase = { phase: 'tail-index' }) => { fence(); await checkControl(phase); fence(); };
     await check(); ctx = await context(false);
     ctx.check = check; ctx.jsonCap = maxJsonBytes;
     ctx.spend = n => { if (n > remaining) throw Object.assign(Error('Read budget'), { code: 'TAIL_INDEX_READ_BUDGET' }); remaining -= n; };
     downstream = { ...options, signal: controller.signal, maxUncompressedBytes, checkControl: check };
    }
    await ctx.check?.(); const initial = await chain(ctx, transactionId, 3), r = initial.previous;
    if (!options[discoveryContext]) {
     // Reserve downstream compressed reads once; both chains spend on this ledger.
     // The downstream inspector enforces this same call's decoded allowance.
     const reserve = 2 * CAP + 4 * r.originalIdentity.size + 3 * r.reference.expectedSize;
     ctx.spend(reserve); await ctx.check();
     downstream = { ...downstream, maxReadBytes: reserve, maxDurationMs: Math.max(1, Math.ceil(deadline - performance.now())) };
    }
    const expectedTask = Object.fromEntries(TASK.filter(k => k !== 'transactionId').map(k => [k, r.binding[k]]));
    const expectedTransaction = Object.fromEntries(['originalIdentity', 'candidateIdentity', 'backupIdentity', 'targetIdentity', 'backupSha256', 'binding'].map(k => [k, r[k]]));
    const result = await require('./fastq-tail-adoption-inspect').createFastqTailAdoptionInspector({ resolver, store }).inspect(r.paths, { ...downstream, expectedTask, expectedTransaction });
    await ctx.check?.(); await ctx.fence(); if ((await chain(ctx, transactionId, 3)).hash !== initial.hash) fail(); await ctx.check?.(); return result;
   } catch (e) {
    const code = ['ABORT_ERR', 'TAIL_INDEX_DEADLINE', 'TAIL_INDEX_READ_BUDGET', 'TAIL_INDEX_JSON_CAP'].includes(e?.code) ? e.code : 'TAIL_INDEX_UNAVAILABLE_OR_INCOMPLETE';
    return Object.freeze({ status: 'unknown-retained', authorization: false, published: false, completion: false, reasons: [code], history: { status: 'unproven' } });
   } finally { clearTimeout(timer); externalSignal?.removeEventListener('abort', abort); }
  }
 });
}
module.exports = { createTailTransactionIndex };
