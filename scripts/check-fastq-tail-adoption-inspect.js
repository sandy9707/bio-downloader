'use strict';
// No network. Actual adopter outputs, fresh process inspector, real SIGKILL
// publication-before-receipt fixture. This is NOT a power-loss recovery test.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { fork, execFileSync } = require('node:child_process');
const MODULE = require.resolve('../src/main/fastq-tail-adoption-inspect');
const { createFastqTailAdopter } = require('../src/main/fastq-tail-adoption');
const bytes = zlib.gzipSync(Buffer.from('@tiny\nACGT\n+\nIIII\n'));
const digest = b => crypto.createHash('md5').update(b).digest('hex');
const ref = { expectedSize: bytes.length, expectedMd5: digest(bytes) };
const keys = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const id = s => Object.fromEntries(keys.map(k => [k, s[k]]));
const url = 'https://host-fixture.invalid/tiny.fastq.gz';
function resolver(reference = ref) { return { async resolve(source) { assert.deepEqual(source, { url }); return { reference }; } }; }
function inputAt(dir) { return Object.fromEntries(['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath'].map(k => [k, path.join(dir, k)])); }
function taskAt(dir) { return { liveToken: 'host-generation-fixture', originalIndex: 7, url, targetDir: dir }; }
function hostFrom(receipt) { return Object.fromEntries(['originalIdentity', 'candidateIdentity', 'backupIdentity', 'targetIdentity', 'backupSha256'].map(k => [k, receipt[k]])); }
async function runInspect(payload) {
 const { createFastqTailAdoptionInspector } = require(MODULE);
 const store = payload.history ? { read() { return payload.history; }, save() { throw Error('MUST NOT WRITE'); } } : undefined;
 return createFastqTailAdoptionInspector({ resolver: resolver(payload.reference || ref), store }).inspect(payload.input, payload.options);
}
if (process.argv[2] === '--inspect') {
 process.once('message', async payload => { try { process.send({ result: await runInspect(payload) }); } catch (e) { process.send({ error: e.stack }); process.exitCode = 1; } finally { process.disconnect(); } });
} else if (process.argv[2] === '--kill-adopter') {
 (async () => {
  const input = inputAt(process.argv[3]), adopter = createFastqTailAdopter({ resolver: resolver() });
  const capture = await adopter.capture({ ...input, source: { url } });
  await adopter.adopt(capture, { checkControl: async ({ phase }) => {
   // staging-delivery has consumed candidate and released target lock, but no
   // published receipt has been opened. IPC blocks here until actual SIGKILL.
   if (phase === 'target-verify') { process.send({ atPublicationWindow: true }); await new Promise(() => {}); }
  } });
 })().catch(e => { console.error(e); process.exitCode = 1; });
} else {
 let root, passed = 0, fixtureCorrections = 0;
 const children = new Set();
 async function child(payload) {
  return new Promise((resolve, reject) => {
   const p = fork(__filename, ['--inspect'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); children.add(p);
   let message; const timer = setTimeout(() => { p.kill('SIGKILL'); reject(Error('Inspector child timeout')); }, 15000);
   p.on('message', m => { message = m; }); p.once('error', reject);
   p.once('exit', (code, signal) => { children.delete(p); clearTimeout(timer); if (code !== 0 || signal || message?.error || !message?.result) reject(Error(JSON.stringify({ code, signal, message }))); else resolve(message.result); });
   p.send(payload);
  });
 }
 async function fixture(name) {
  const dir = path.join(root, name); await fs.mkdir(dir); const input = inputAt(dir);
  await fs.writeFile(input.filename, bytes.subarray(0, 12)); await fs.writeFile(input.candidatePath, bytes);
  const adopter = createFastqTailAdopter({ resolver: resolver() });
  const captured = await adopter.capture({ ...input, source: { url } }); await adopter.adopt(captured);
  const receipt = JSON.parse(await fs.readFile(input.intentPath + '.published', 'utf8'));
  return { dir, input, receipt, options: { expectedTask: taskAt(dir), expectedTransaction: hostFrom(receipt) } };
 }
 async function snapshot(dir) {
  const out = {};
  for (const name of (await fs.readdir(dir)).sort()) {
   const s = await fs.lstat(path.join(dir, name));
   out[name] = { identity: id(s), type: s.isFile() ? 'file' : s.isSymbolicLink() ? 'symlink' : s.isFIFO() ? 'fifo' : 'other' };
   if (s.isFile()) out[name].sha256 = crypto.createHash('sha256').update(await fs.readFile(path.join(dir, name))).digest('hex');
  }
  return out;
 }
 async function inspect(f, additions = {}, freshProcess = true) {
  const before = await snapshot(f.dir), payload = { input: f.input, options: f.options, ...additions };
  const result = freshProcess ? await child(payload) : await runInspect(payload);
  assert.deepEqual(await snapshot(f.dir), before, 'Inspector must not change bytes/identities or leave locks');
  assert.equal(result.authorization, false); assert.equal(result.completion, false); assert.equal(result.published, false);
  assert.ok(result.reasons.length < 12); return result;
 }
 async function unknown(f, reason, additions = {}, freshProcess = true) {
  const result = await inspect(f, additions, freshProcess); assert.equal(result.status, 'unknown-retained', JSON.stringify(result));
  if (reason) assert.ok(result.reasons.includes(reason), JSON.stringify(result)); return result;
 }
 async function test(name, work) { await work(); passed++; console.log('PASS', name); }
 (async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-tail-inspect-'))); fixtureCorrections++; console.log('FIXTURE_ROOT', root);
  try {
   await test('requires explicit host resolver; no JSON token capability', async () => {
    const { createFastqTailAdoptionInspector } = require(MODULE); assert.throws(() => createFastqTailAdoptionInspector(), TypeError);
    const f = await fixture('no-host'); await unknown(f, 'INSPECT_HOST_TRANSACTION_REQUIRED', { options: { expectedTask: f.options.expectedTask } });
    await unknown(f, 'INSPECT_SCHEMA', { options: {} });
   });
   await test('real adopter -> fresh process full verification, retained consumed state', async () => {
    const f = await fixture('success'), r = await inspect(f);
    assert.equal(r.status, 'published-files-consistent', JSON.stringify(r)); assert.equal(r.verification.gzip, 'passed');
    assert.equal(r.observed.originalConsumed, false); assert.equal(r.observed.candidateConsumed, true);
    assert.equal(r.history.status, 'unproven');
   });
   await test('trusted store exact generation/newtarget still cannot bind v1 receipt txn', async () => {
    const f = await fixture('history');
    const row = { ...f.options.expectedTask, status: 'completed', savePath: f.input.targetPath };
    for (const [name, rows, exact] of [['exact', [row], true], ['forged-token', [{ ...row, liveToken: 'unrelated' }], false], ['old-path', [{ ...row, savePath: f.input.filename }], false], ['duplicate', [row, row], false]]) {
     const r = await inspect(f, { history: { active: [], failed: [], completed: rows } });
     assert.equal(r.status, 'published-files-consistent', name); assert.equal(r.history.status, 'unproven'); assert.equal(r.history.exactGenerationTargetObserved, exact);
    }
   });
   await test('fresh official reference independent of rewritten receipt/ref/target', async () => {
    const f = await fixture('fresh-wrong'); await unknown(f, 'INSPECT_FRESH_REFERENCE_MISMATCH', { reference: { ...ref, expectedMd5: '0'.repeat(32) } });
    for (const name of [f.input.intentPath, f.input.intentPath + '.published']) { const r = JSON.parse(await fs.readFile(name, 'utf8')); r.reference.expectedMd5 = '1'.repeat(32); await fs.writeFile(name, JSON.stringify(r) + '\n'); }
    await unknown(f, 'INSPECT_FRESH_REFERENCE_MISMATCH');
    const altered = Buffer.from(bytes); altered[altered.length - 1] ^= 1; await fs.writeFile(f.input.targetPath, altered);
    const targetIdentity = id(await fs.lstat(f.input.targetPath)); f.options.expectedTransaction.targetIdentity = targetIdentity;
    for (const name of [f.input.intentPath, f.input.intentPath + '.published']) { const r = JSON.parse(await fs.readFile(name, 'utf8')); r.reference.expectedMd5 = digest(altered); if (name.endsWith('.published')) r.targetIdentity = targetIdentity; await fs.writeFile(name, JSON.stringify(r) + '\n'); }
    await unknown(f, 'INSPECT_FRESH_REFERENCE_MISMATCH');
   });
   await test('missing published receipt with existing official target is unknown', async () => {
    const f = await fixture('missing'); await fs.unlink(f.input.intentPath + '.published'); const r = await unknown(f, 'INSPECT_PUBLISHED_RECEIPT_REQUIRED'); assert.equal(r.observed.targetPath, 'present-regular');
   });
   await test('old schema, truncation, duplicate keys, oversized JSON fail closed', async () => {
    for (const variant of ['old', 'truncated', 'duplicate', 'oversize']) {
     const f = await fixture('json-' + variant), name = f.input.intentPath + '.published';
     let raw = await fs.readFile(name, 'utf8');
     if (variant === 'old') { const r = JSON.parse(raw); r.version = 0; raw = JSON.stringify(r) + '\n'; }
     if (variant === 'truncated') raw = raw.slice(0, -8);
     if (variant === 'duplicate') raw = raw.replace('{', '{"version":1,');
     if (variant === 'oversize') raw += ' '.repeat(32768);
     await fs.writeFile(name, raw); await unknown(f);
    }
   });
   await test('FIFO and symlink receipt refuse without blocking; nofollow target', async () => {
    for (const variant of ['fifo', 'symlink', 'target-symlink']) {
     const f = await fixture(variant), name = variant === 'target-symlink' ? f.input.targetPath : f.input.intentPath + '.published';
     // Exact fixture-owned absolute name checked before destructive mutation.
     assert.equal(path.dirname(name), f.dir); await fs.unlink(name);
     if (variant === 'fifo') execFileSync('/usr/bin/mkfifo', [name]); else await fs.symlink(f.input.filename, name);
     await unknown(f);
    }
   });
   await test('new inode even equal bytes; changed backup; original consumed', async () => {
    for (const variant of ['inode', 'backup', 'original-consumed']) {
     const f = await fixture(variant);
     if (variant === 'inode') { const target = f.input.targetPath; await fs.writeFile(target + '.replacement', bytes); assert.equal(path.dirname(target), f.dir); await fs.rename(target + '.replacement', target); }
     if (variant === 'backup') await fs.writeFile(f.input.backupPath, Buffer.alloc(12));
     if (variant === 'original-consumed') { assert.equal(path.dirname(f.input.filename), f.dir); await fs.unlink(f.input.filename); }
     const r = await unknown(f); if (variant === 'original-consumed') assert.equal(r.observed.originalConsumed, true);
    }
   });
   await test('full backup hash catches corruption with separately updated tuples', async () => {
    const f = await fixture('hash'); await fs.writeFile(f.input.backupPath, Buffer.alloc(12)); const changed = id(await fs.lstat(f.input.backupPath));
    for (const name of [f.input.intentPath, f.input.intentPath + '.published']) { const r = JSON.parse(await fs.readFile(name, 'utf8')); r.backupIdentity = changed; await fs.writeFile(name, JSON.stringify(r) + '\n'); }
    f.options.expectedTransaction.backupIdentity = changed; await unknown(f, 'INSPECT_BACKUP_SHA256');
   });
   await test('official MD5 with malformed FASTQ cannot bypass full structure scan', async () => {
    const f = await fixture('malformed'), bad = zlib.gzipSync(Buffer.from('@tiny\nACGT\n+\nI\n'));
    await fs.writeFile(f.input.targetPath, bad); await fs.writeFile(f.input.filename, bad.subarray(0, 12)); await fs.writeFile(f.input.backupPath, bad.subarray(0, 12));
    const official = { expectedSize: bad.length, expectedMd5: digest(bad) };
    const updates = { originalIdentity: id(await fs.lstat(f.input.filename)), backupIdentity: id(await fs.lstat(f.input.backupPath)), targetIdentity: id(await fs.lstat(f.input.targetPath)), backupSha256: crypto.createHash('sha256').update(bad.subarray(0, 12)).digest('hex') };
    updates.candidateIdentity = { ...f.receipt.candidateIdentity, size: bad.length };
    for (const name of [f.input.intentPath, f.input.intentPath + '.published']) { const r = JSON.parse(await fs.readFile(name, 'utf8')); for (const [k, v] of Object.entries(updates)) if (k !== 'targetIdentity' || name.endsWith('.published')) r[k] = v; r.reference = { ...official, gzip: true, required: true }; await fs.writeFile(name, JSON.stringify(r) + '\n'); }
    f.options.expectedTransaction = updates; await unknown(f, 'FASTQ_STRUCTURE_INVALID', { reference: official });
   });
   await test('cooperative cancellation, overall deadline, compressed/decode budgets', async () => {
    const f = await fixture('budget'), controller = new AbortController(); controller.abort();
    await unknown(f, 'ABORT_ERR', { options: { ...f.options, signal: controller.signal } }, false);
    await unknown(f, 'INSPECT_DEADLINE', { options: { ...f.options, maxDurationMs: 1, checkControl: async () => { await new Promise(r => setTimeout(r, 3)); } } }, false);
    await unknown(f, 'INSPECT_READ_BUDGET', { options: { ...f.options, maxReadBytes: 1 } });
    await unknown(f, undefined, { options: { ...f.options, maxUncompressedBytes: 1 } });
   });
   await test('real SIGKILL target published / candidate consumed / receipt absent -> unknown', async () => {
    const dir = path.join(root, 'sigkill'); await fs.mkdir(dir); const input = inputAt(dir);
    await fs.writeFile(input.filename, bytes.subarray(0, 12)); await fs.writeFile(input.candidatePath, bytes);
    const outcome = await new Promise((resolve, reject) => {
     const p = fork(__filename, ['--kill-adopter', dir], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); children.add(p); let window = false;
     const timer = setTimeout(() => { p.kill('SIGKILL'); reject(Error('Publication window timeout')); }, 15000);
     p.on('message', m => { if (m.atPublicationWindow) { window = true; p.kill('SIGKILL'); } }); p.once('error', reject);
     p.once('exit', (code, signal) => { children.delete(p); clearTimeout(timer); resolve({ code, signal, window }); });
    });
    assert.deepEqual(outcome, { code: null, signal: 'SIGKILL', window: true }); console.log('CHILD_EXIT', JSON.stringify(outcome));
    const f = { dir, input, options: { expectedTask: taskAt(dir) } }, r = await unknown(f, 'INSPECT_PUBLISHED_RECEIPT_REQUIRED');
    assert.equal(r.observed.targetPath, 'present-regular'); assert.equal(r.observed.candidateConsumed, true);
    assert.deepEqual(await fs.readFile(input.targetPath), bytes);
   });
   console.log('INSPECT_TESTS_PASSED', passed, 'FIXTURE_CORRECTIONS', fixtureCorrections);
  } finally {
   for (const p of children) p.kill('SIGKILL');
   if (children.size) await Promise.all([...children].map(p => new Promise(r => p.once('exit', r))));
   assert.equal(children.size, 0);
   assert.equal(path.dirname(root), await fs.realpath(os.tmpdir())); assert.ok(path.basename(root).startsWith('biodl-tail-inspect-')); assert.equal(await fs.realpath(root), root);
   await fs.rm(root, { recursive: true, force: true });
   assert.equal(await fs.lstat(root).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; }), false);
   console.log('FIXTURE_CLEANED', root, 'CHILDREN', children.size);
  }
 })().catch(e => { console.error(e); process.exitCode = 1; });
}
