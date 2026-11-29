'use strict';
// Offline real adopter -> fresh inspector process. Host anchors never read from JSON.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const crypto = require('node:crypto'), zlib = require('node:zlib'), { fork } = require('node:child_process');
const { createFastqTailAdopter } = require('../src/main/fastq-tail-adoption');
const { createFastqTailAdoptionInspector } = require('../src/main/fastq-tail-adoption-inspect');
const bytes = zlib.gzipSync(Buffer.from('@tiny\nACGT\n+\nIIII\n'));
const url = 'https://binding-fixture.invalid/tiny.fastq.gz';
const reference = { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') };
const resolver = { async resolve(source) { assert.deepEqual(source, { url }); return { reference }; } };
if (process.argv[2] === '--main-regression') {
 // Observe actual runtime capture without replacing adopter/resolver/aria behavior.
 const module = require('../src/main/fastq-tail-adoption'), factory = module.createFastqTailAdopter;
 let captures = 0, publications = 0;
 module.createFastqTailAdopter = options => {
  const adopter = factory(options);
  return Object.freeze({ async capture(input, options) {
   assert.equal(Object.isFrozen(input.hostTask), true);
   assert.deepEqual(Object.keys(input.hostTask).sort(), ['liveToken', 'originalIndex', 'url', 'targetDir'].sort());
   assert.equal(input.hostTask.url, input.source.url); assert.equal(typeof input.hostTask.liveToken, 'string');
   const token = await adopter.capture(input, options); assert.deepEqual(token.binding, { transactionId: token.binding.transactionId, ...input.hostTask }); captures++; return token;
  }, async adopt(token, options) {
   const result = await adopter.adopt(token, options); assert.deepEqual(result.binding, token.binding); publications++;
   const intent = JSON.parse(await fs.readFile(result.paths.intentPath, 'utf8')), receipt = JSON.parse(await fs.readFile(result.paths.receiptPath, 'utf8'));
   assert.equal(intent.version, 2); assert.equal(receipt.version, 2); assert.deepEqual(intent.binding, token.binding); assert.deepEqual(receipt.binding, token.binding); return result;
  } });
 };
 process.on('exit', () => { if (captures < 3 || publications < 3) { console.error('MAIN_V2_OBSERVATIONS_MISSING', captures, publications); process.exitCode = 1; } else console.log('MAIN_V2_REAL_RUNTIME_BINDING_OK', captures, publications); });
 require('./check-main-tail-adoption');
} else if (process.argv[2] === '--inspect') {
 process.once('message', async payload => {
  try { const result = await createFastqTailAdoptionInspector({ resolver: payload.reference ? { resolve: async () => ({ reference: payload.reference }) } : resolver, store: { read: () => payload.history } }).inspect(payload.input, payload.options); process.send({ result }); }
  catch (e) { console.error(e); process.exitCode = 1; }
  finally { process.disconnect(); }
 });
} else {
 let root, passed = 0; const children = new Set();
 async function fresh(payload) {
  return new Promise((resolve, reject) => {
   const p = fork(__filename, ['--inspect'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); children.add(p);
   let message; const timer = setTimeout(() => p.kill('SIGKILL'), 15000);
   p.on('message', m => { message = m; }); p.once('error', reject);
   p.once('exit', (code, signal) => { clearTimeout(timer); children.delete(p); if (signal || code !== 0 || !message?.result) reject(Error(JSON.stringify({ code, signal, message }))); else resolve(message.result); });
   p.send(payload);
  });
 }
 async function fixture(name, v1 = false, index = -7) {
  const dir = path.join(root, name); await fs.mkdir(dir);
  const input = Object.fromEntries(['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath'].map(k => [k, path.join(dir, k)]));
  await fs.writeFile(input.filename, bytes.subarray(0, 12)); await fs.writeFile(input.candidatePath, bytes);
  const task = Object.freeze({ liveToken: 'host-generation', originalIndex: index, url, targetDir: dir });
  const adopter = createFastqTailAdopter({ resolver });
  const captured = await adopter.capture({ ...input, source: { url }, ...(v1 ? {} : { hostTask: task }) });
  await assert.rejects(adopter.adopt(JSON.parse(JSON.stringify(captured))), { code: 'ADOPTION_CAPTURE' });
  const result = await adopter.adopt(captured);
  const host = { originalIdentity: captured.originalIdentity, candidateIdentity: captured.candidateIdentity,
   backupIdentity: result.backupIdentity, targetIdentity: result.targetIdentity, backupSha256: result.backupSha256,
   ...(v1 ? {} : { binding: captured.binding }) };
  if (v1) assert.equal(Object.hasOwn(captured, 'binding'), false); else assert.equal(Object.isFrozen(captured.binding), true);
  return { dir, input, options: { expectedTask: task, expectedTransaction: host }, history: { active: [], failed: [], completed: [{ ...task, status: 'completed', savePath: input.targetPath }] } };
 }
 async function inspect(f, status = 'transaction-files-consistent', local = false) {
  const names = (await fs.readdir(f.dir)).sort(), before = await Promise.all(names.map(n => fs.readFile(path.join(f.dir, n))));
  const r = local ? await createFastqTailAdoptionInspector({ resolver }).inspect(f.input, f.options) : await fresh(f);
  assert.equal(r.status, status, JSON.stringify(r)); assert.equal(r.authorization, false); assert.equal(r.completion, false); assert.equal(r.published, false); assert.equal(r.history.status, 'unproven');
  assert.deepEqual((await fs.readdir(f.dir)).sort(), names);
  assert.deepEqual(await Promise.all(names.map(n => fs.readFile(path.join(f.dir, n)))), before);
  return r;
 }
 async function mutate(f, change) { for (const name of [f.input.intentPath, f.input.intentPath + '.published']) { const r = JSON.parse(await fs.readFile(name, 'utf8')); change(r); await fs.writeFile(name, JSON.stringify(r) + '\n'); } }
 async function test(name, work) { await work(); console.log('PASS', name); passed++; }
 (async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-tail-binding-'))); console.log('FIXTURE_ROOT', root);
  try {
   await test('real v2 private capture binding retained independently -> fresh full inspector', async () => {
    const f = await fixture('success'); const r = await inspect(f); assert.equal(r.verification.gzip, 'passed');
    for (const name of [f.input.intentPath, f.input.intentPath + '.published']) { const record = JSON.parse(await fs.readFile(name, 'utf8')); assert.equal(record.version, 2); assert.deepEqual(record.binding, f.options.expectedTransaction.binding); }
   });
   await test('independent anchor rejects both-record transaction and token tampering', async () => {
    for (const field of ['transactionId', 'liveToken']) { const f = await fixture(field); await mutate(f, r => { r.binding[field] = field === 'transactionId' ? crypto.randomUUID() : 'forged-generation'; }); await inspect(f, 'unknown-retained'); }
   });
   await test('v2 still requires fresh official reference and independent inode/hash anchors', async () => {
    const f = await fixture('fresh-ref'); await inspect({ ...f, reference: { ...reference, expectedMd5: '0'.repeat(32) } }, 'unknown-retained');
    const g = await fixture('backup-bytes'); await fs.writeFile(g.input.backupPath, Buffer.alloc(12)); await inspect(g, 'unknown-retained');
    const h = await fixture('target-bytes'); await fs.writeFile(h.input.targetPath, Buffer.alloc(bytes.length)); await inspect(h, 'unknown-retained');
   });
   await test('same originalIndex new generation cannot claim old transaction', async () => {
    const f = await fixture('aba'); f.options.expectedTask = { ...f.options.expectedTask, liveToken: 'new-generation' }; await inspect(f, 'unknown-retained');
   });
   await test('missing independent binding, missing v2 field, version conflict all unknown', async () => {
    const f = await fixture('missing-host'); delete f.options.expectedTransaction.binding; await inspect(f, 'unknown-retained');
    const g = await fixture('missing-json'); await mutate(g, r => { delete r.binding; }); await inspect(g, 'unknown-retained');
    const h = await fixture('version'); const name = h.input.intentPath; const r = JSON.parse(await fs.readFile(name, 'utf8')); r.version = 1; delete r.binding; await fs.writeFile(name, JSON.stringify(r) + '\n'); await inspect(h, 'unknown-retained');
   });
   await test('intent vs receipt binding conflict is not repaired by host', async () => {
    const f = await fixture('conflict'), name = f.input.intentPath; const r = JSON.parse(await fs.readFile(name, 'utf8')); r.binding.liveToken = 'other'; await fs.writeFile(name, JSON.stringify(r) + '\n'); await inspect(f, 'unknown-retained');
   });
   await test('v1 remains field-free, files-only, no upgrade from extra binding', async () => {
    const f = await fixture('v1', true); await inspect(f, 'published-files-consistent'); await mutate(f, r => { r.binding = { transactionId: crypto.randomUUID(), ...f.options.expectedTask }; }); await inspect(f, 'unknown-retained');
   });
   await test('positive and negative safeinteger indices; random UUID per capture', async () => {
    const f = await fixture('positive', false, 7), g = await fixture('negative', false, -7); await inspect(f); await inspect(g); assert.notEqual(f.options.expectedTransaction.binding.transactionId, g.options.expectedTransaction.binding.transactionId);
   });
   await test('capture rejects getter, inherited fields, coercion and nonprimitive without invoking', async () => {
    const f = await fixture('strict-base'), task = f.options.expectedTask; let calls = 0;
    const adopter = createFastqTailAdopter({ resolver });
    for (const field of Object.keys(task)) {
     const getter = { ...task }; Object.defineProperty(getter, field, { get() { calls++; throw Error('GETTER'); }, enumerable: true });
     const boxed = { ...task, [field]: { toString() { calls++; throw Error('COERCION'); }, valueOf() { calls++; throw Error('COERCION'); } } };
     for (const bad of [getter, boxed]) await assert.rejects(adopter.capture({ ...f.input, source: { url }, hostTask: bad }), { code: 'ADOPTION_HOST_TASK' });
    }
    for (const bad of [Object.create(task), { ...task, originalIndex: 1.5 }, { ...task, originalIndex: Number.MAX_SAFE_INTEGER + 1 }, { ...task, url: url + '?other' }]) await assert.rejects(adopter.capture({ ...f.input, source: { url }, hostTask: bad }), { code: 'ADOPTION_HOST_TASK' });
    const input = { ...f.input, source: { url } }; Object.defineProperty(input, 'hostTask', { get() { calls++; } }); await assert.rejects(adopter.capture(input), { code: 'ADOPTION_HOST_TASK' }); assert.equal(calls, 0);
   });
   await test('inspector refuses own getters and coercion without executing them', async () => {
    const f = await fixture('strict-inspect'); let calls = 0;
    for (const field of Object.keys(f.options.expectedTransaction.binding)) {
     const bad = { ...f.options.expectedTransaction.binding }; Object.defineProperty(bad, field, { get() { calls++; throw Error('GETTER'); }, enumerable: true });
     await inspect({ ...f, options: { ...f.options, expectedTransaction: { ...f.options.expectedTransaction, binding: bad } } }, 'unknown-retained', true);
     const boxed = { ...f.options.expectedTransaction.binding, [field]: { toString() { calls++; throw Error('COERCION'); } } };
     await inspect({ ...f, options: { ...f.options, expectedTransaction: { ...f.options.expectedTransaction, binding: boxed } } }, 'unknown-retained', true);
    }
    assert.equal(calls, 0);
   });
   console.log('BINDING_TESTS_PASSED', passed);
  } finally {
   for (const p of children) p.kill('SIGKILL'); if (children.size) await Promise.all([...children].map(p => new Promise(r => p.once('exit', r))));
   assert.equal(children.size, 0); assert.equal(path.dirname(root), await fs.realpath(os.tmpdir())); assert.ok(path.basename(root).startsWith('biodl-tail-binding-')); assert.equal(await fs.realpath(root), root);
   await fs.rm(root, { recursive: true, force: true }); console.log('FIXTURE_CLEANED', root, 'CHILDREN', children.size);
  }
 })().catch(e => { console.error(e); process.exitCode = 1; });
}
