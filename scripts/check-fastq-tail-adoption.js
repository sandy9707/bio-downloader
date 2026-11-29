'use strict';
// Local-only actual gzip fixtures, independent host resolver. No network/main.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { createFastqTailAdopter } = require('../src/main/fastq-tail-adoption');
const bytes = zlib.gzipSync(Buffer.from('@tiny\nACGT\n+\nIIII\n'));
const md5 = crypto.createHash('md5').update(bytes).digest('hex');
const fields = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const id = s => Object.fromEntries(fields.map(k => [k, s[k]]));
let root, passed = 0;
async function fixture(name, options = {}) {
 const dir = path.join(root, name); await fs.mkdir(dir);
 const input = Object.fromEntries(['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath'].map(k => [k, path.join(dir, k)]));
 input.source = { url: 'https://host-fixture.invalid/tiny.fastq.gz' };
 const short = bytes.subarray(0, 12); await fs.writeFile(input.filename, short); await fs.writeFile(input.candidatePath, options.badGzip || bytes);
 const original = id(await fs.lstat(input.filename)); let resolves = 0;
 const resolver = { async resolve(source) { assert.deepEqual(source, input.source); resolves++; return { reference: options.ref ? options.ref(resolves) : { expectedSize: bytes.length, expectedMd5: md5 } }; } };
 const adopter = createFastqTailAdopter({ resolver });
 const unchanged = async () => { assert.deepEqual(await fs.readFile(input.filename), short); assert.deepEqual(id(await fs.lstat(input.filename)), original); assert.equal(await fs.lstat(input.filename + '.lock').then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; }), false); };
 return { input, adopter, short, unchanged, get resolves() { return resolves; } };
}
async function rejects(work, predicate = () => true) { await assert.rejects(work, e => { assert.notEqual(e.adoption?.status, 'completed'); assert.notEqual(e.adoption?.authorization, true); return predicate(e); }); }
async function test(name, work) { await work(); passed++; console.log('PASS', name); }
(async () => {
 root = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-tail-adoption-'));
 console.log('FIXTURE_ROOT', root);
 try {
  await test('factory requires resolver / JSON token cannot authorize', async () => {
   assert.throws(() => createFastqTailAdopter(), TypeError);
   const f = await fixture('json'); const token = await f.adopter.capture(f.input);
   await rejects(() => f.adopter.adopt(JSON.parse(JSON.stringify(token))), e => e.code === 'ADOPTION_CAPTURE'); await f.unchanged();
  });
  await test('tiny gzip adoption / full independent backup / original unchanged / durable phases', async () => {
   const f = await fixture('success'), token = await f.adopter.capture(f.input);
   const result = await f.adopter.adopt(token); assert.equal(result.status, 'published-history-pending'); assert.equal(result.authorization, false); assert.equal(result.candidateConsumed, true); assert.equal(f.resolves, 2);
   assert.deepEqual(await fs.readFile(f.input.backupPath), f.short); assert.deepEqual(await fs.readFile(f.input.targetPath), bytes);
   assert.notEqual((await fs.lstat(f.input.backupPath)).ino, (await fs.lstat(f.input.filename)).ino);
   assert.equal(JSON.parse(await fs.readFile(f.input.intentPath, 'utf8')).status, 'intent'); assert.equal(JSON.parse(await fs.readFile(f.input.intentPath + '.published', 'utf8')).status, result.status);
   assert.equal(await fs.lstat(f.input.candidatePath).then(() => true, () => false), false); await f.unchanged();
   await rejects(() => f.adopter.adopt(token), e => e.code === 'ADOPTION_CAPTURE');
  });
  await test('fresh reference changed / primitive strict / bounded size', async () => {
   const f = await fixture('ref', { ref: n => ({ expectedSize: bytes.length, expectedMd5: n === 1 ? md5 : '0'.repeat(32) }) });
   await rejects(() => f.adopter.capture({ ...f.input, targetPath: f.input.filename }), e => e.code === 'ADOPTION_PATH');
   const token = await f.adopter.capture(f.input); await rejects(() => f.adopter.adopt(token), e => e.code === 'ADOPTION_REFERENCE'); await f.unchanged();
   for (const [name, size, digest] of [['coerce', String(bytes.length), md5], ['huge', 16777217, md5], ['boxed', bytes.length, new String(md5)]]) { const g = await fixture(name, { ref: () => ({ expectedSize: size, expectedMd5: digest }) }); await rejects(() => g.adopter.capture(g.input), e => e.code === 'ADOPTION_REFERENCE'); await g.unchanged(); }
  });
  await test('candidate and original stale identities rejected', async () => {
   for (const k of ['filename', 'candidatePath']) { const f = await fixture('identity-' + k), token = await f.adopter.capture(f.input); await fs.appendFile(f.input[k], 'x'); await rejects(() => f.adopter.adopt(token), e => e.code === 'ADOPTION_IDENTITY'); assert.equal(await fs.lstat(f.input.targetPath).then(() => true, () => false), false); if (k !== 'filename') await f.unchanged(); }
  });
  await test('all engine sidecars refused and preserved', async () => {
   for (const suffix of ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json']) { const f = await fixture('sidecar' + suffix), token = await f.adopter.capture(f.input); await fs.writeFile(f.input.filename + suffix, 'old-breakpoint'); await rejects(() => f.adopter.adopt(token), e => e.code === 'EEXIST'); assert.equal(await fs.readFile(f.input.filename + suffix, 'utf8'), 'old-breakpoint'); await f.unchanged(); }
  });
  await test('existing target, backup, intent, receipt never overwritten', async () => {
   for (const k of ['targetPath', 'backupPath', 'intentPath', 'receipt']) { const f = await fixture('exists-' + k), token = await f.adopter.capture(f.input), dest = k === 'receipt' ? f.input.intentPath + '.published' : f.input[k]; await fs.writeFile(dest, 'retain'); await rejects(() => f.adopter.adopt(token), e => e.code === 'EEXIST'); assert.equal(await fs.readFile(dest, 'utf8'), 'retain'); await f.unchanged(); }
  });
  await test('wrong official MD5 refuses candidate before publish', async () => {
   const f = await fixture('md5', { ref: () => ({ expectedSize: bytes.length, expectedMd5: '1'.repeat(32) }) }), t = await f.adopter.capture(f.input); await rejects(() => f.adopter.adopt(t)); assert.equal(await fs.lstat(f.input.targetPath).then(() => true, () => false), false); assert.deepEqual(await fs.readFile(f.input.backupPath), f.short); await f.unchanged();
  });
  await test('actual gzip but malformed FASTQ rejected', async () => {
   const bad = zlib.gzipSync(Buffer.from('@bad\nACGT\n+\nI\n'));
   const f = await fixture('fastq', { badGzip: bad, ref: () => ({ expectedSize: bad.length, expectedMd5: crypto.createHash('md5').update(bad).digest('hex') }) }); const t = await f.adopter.capture(f.input); await rejects(() => f.adopter.adopt(t)); assert.equal(await fs.lstat(f.input.targetPath).then(() => true, () => false), false); await f.unchanged();
  });
  await test('cancel before publication retains original and backup / releases lock', async () => {
   const f = await fixture('cancel'), t = await f.adopter.capture(f.input), controller = new AbortController();
   await rejects(() => f.adopter.adopt(t, { signal: controller.signal, checkControl: ({ phase }) => { if (phase === 'candidate-verified') controller.abort(); } }), e => e.code === 'ABORT_ERR'); await f.unchanged(); assert.deepEqual(await fs.readFile(f.input.backupPath), f.short);
  });
  await test('deadline covers resolver and cleanup', async () => {
   const f = await fixture('deadline'), t = await f.adopter.capture(f.input);
   await rejects(() => f.adopter.adopt(t, { maxDurationMs: 1, checkControl: async () => { await new Promise(r => setTimeout(r, 3)); } }), e => e.code === 'ADOPTION_DEADLINE'); await f.unchanged();
  });
  await test('real FileHandle fsync injection before intent keeps files', async () => {
   const f = await fixture('fsync'), t = await f.adopter.capture(f.input), open = fs.open;
   fs.open = async function (...args) { const h = await open.apply(this, args); if (args[0] === t.paths.backupPath) h.sync = async () => { throw Object.assign(Error('injected fsync failure'), { code: 'EIO' }); }; return h; };
   try { await rejects(() => f.adopter.adopt(t), e => e.code === 'EIO'); } finally { fs.open = open; }
   await f.unchanged(); assert.equal(await fs.lstat(f.input.targetPath).then(() => true, () => false), false);
  });
  await test('post-publication receipt fsync failure is unknown-retained / no auto retry', async () => {
   const f = await fixture('receipt-fsync'), t = await f.adopter.capture(f.input), open = fs.open;
   fs.open = async function (...args) { const h = await open.apply(this, args); if (args[0] === t.paths.intentPath + '.published') h.sync = async () => { throw Object.assign(Error('receipt fsync failure'), { code: 'EIO' }); }; return h; };
   try { await rejects(() => f.adopter.adopt(t), e => e.code === 'EIO' && e.adoption.status === 'unknown-retained' && e.adoption.candidateConsumed === true); } finally { fs.open = open; }
   assert.deepEqual(await fs.readFile(f.input.targetPath), bytes); await f.unchanged(); await rejects(() => f.adopter.capture(f.input));
  });
  await test('post-delivery cancellation retains final as unknown, never deletes', async () => {
   const f = await fixture('post-cancel'), t = await f.adopter.capture(f.input), c = new AbortController();
   await rejects(() => f.adopter.adopt(t, { signal: c.signal, checkControl: ({ phase }) => { if (phase === 'target-verify') c.abort(); } }), e => e.adoption.status === 'unknown-retained');
   assert.deepEqual(await fs.readFile(f.input.targetPath), bytes); await f.unchanged();
  });
  await test('directory fsync failure before candidate publication retains original', async () => {
   const f = await fixture('directory-fsync'), t = await f.adopter.capture(f.input), open = fs.open;
   fs.open = async function (...args) { const h = await open.apply(this, args); if (args[0] === path.dirname(t.paths.backupPath)) h.sync = async () => { throw Object.assign(Error('directory fsync failure'), { code: 'EIO' }); }; return h; };
   try { await rejects(() => f.adopter.adopt(t), e => e.code === 'EIO'); } finally { fs.open = open; }
   assert.equal(await fs.lstat(f.input.targetPath).then(() => true, () => false), false); await f.unchanged();
  });
  await test('symlink and FIFO sources fail closed without blocking', async () => {
   for (const kind of ['symlink', 'fifo']) { const f = await fixture(kind), token = await f.adopter.capture(f.input); const renamed = f.input.candidatePath + '.saved'; await fs.rename(f.input.candidatePath, renamed);
    if (kind === 'symlink') await fs.symlink(renamed, f.input.candidatePath); else require('node:child_process').execFileSync('/usr/bin/mkfifo', [f.input.candidatePath]);
    await rejects(() => f.adopter.adopt(token), e => e.code === 'ADOPTION_IDENTITY'); await f.unchanged();
    await rejects(() => f.adopter.capture(f.input), e => e.code === 'ADOPTION_IDENTITY');
   }
  });
  console.log('ADOPTION_TESTS_PASSED', passed);
 } finally {
  // Validate the absolute temporary target before recursive cleanup.
  assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('biodl-tail-adoption-'));
  await fs.rm(root, { recursive: true, force: true });
  assert.equal(await fs.lstat(root).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; }), false);
  console.log('FIXTURE_CLEANED', root);
 }
})().catch(error => { console.error(error); process.exitCode = 1; });
