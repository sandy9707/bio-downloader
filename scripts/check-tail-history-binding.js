'use strict';
// Offline real publication -> host commit -> reopened store -> fresh inspector.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const crypto = require('node:crypto'), zlib = require('node:zlib'), { fork } = require('node:child_process');
const { createFastqTailAdopter } = require('../src/main/fastq-tail-adoption');
const { createFastqTailAdoptionInspector } = require('../src/main/fastq-tail-adoption-inspect');
const { commitCompleted } = require('../src/main/tail-adoption-history');
const { createTransfersStore } = require('../src/main/transfers-store');
const bytes = zlib.gzipSync(Buffer.from('@tiny\nACGT\n+\nIIII\n'));
const url = 'https://history-fixture.invalid/tiny.fastq.gz';
const reference = { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') };
const resolver = { resolve: async () => ({ reference }) };
if (process.argv[2] === '--main-regression') {
 const adopterModule = require('../src/main/fastq-tail-adoption'), factory = adopterModule.createFastqTailAdopter;
 const captures = new Map(), committed = new Map(); let commits = 0, terminals = 0, reopened = 0;
 adopterModule.createFastqTailAdopter = options => {
  const adopter = factory(options);
  return { async capture(input, options) { const token = await adopter.capture(input, options); captures.set(token.binding.transactionId, token.binding); return token; }, adopt: adopter.adopt.bind(adopter) };
 };
 function observe(row) {
  const tail = row.verification?.tailEvidence;
  if (tail?.status !== 'adopted') return false;
  const binding = captures.get(tail.transactionId); assert(binding, 'transaction must come from actual capture');
  assert.equal(tail.liveToken, binding.liveToken);
  for (const key of ['liveToken', 'originalIndex', 'url', 'targetDir']) assert.equal(row[key], binding[key]);
  for (const key of ['binding', 'paths', 'backupPath', 'sourceURL', 'url', 'targetDir']) assert.equal(Object.hasOwn(tail, key), false);
  return true;
 }
 const storeModule = require('../src/main/transfers-store'), storeFactory = storeModule.createTransfersStore;
 storeModule.createTransfersStore = filename => {
  const store = storeFactory(filename);
  return { ...store, save(data, options) { const result = store.save(data, options); for (const row of result.completed) if (observe(row)) { commits++; committed.set(row.verification.tailEvidence.transactionId, structuredClone(row.verification.tailEvidence)); } return result; },
   read() { const result = store.read(); for (const row of result.completed) if (observe(row)) reopened++; return result; } };
 };
 require('./check-main-tail-adoption');
 const main = require('../main'), call = main.callIpcHandler;
 main.callIpcHandler = function(channel, data, ...args) {
  if (channel === 'start-download') data = { ...data, files: data.files.map(file => ({ ...file,
   tailEvidence: { transactionId: 'renderer-forged', liveToken: 'renderer-forged' },
   verification: { status: 'verified', tailEvidence: { status: 'adopted', transactionId: 'renderer-forged', liveToken: 'renderer-forged' } } })) };
  return call.call(this, channel, data, ...args);
 };
 main.eventBus.on('download-status', event => {
  if (event.status === 'completed' && event.verification?.tailEvidence?.status === 'adopted') {
   const tail = event.verification.tailEvidence, binding = captures.get(tail.transactionId);
   assert(binding); assert.equal(tail.liveToken, binding.liveToken); assert.deepEqual(tail, committed.get(tail.transactionId), 'terminal must retain exact committed evidence after live merge'); terminals++;
  }
 });
 process.on('exit', () => { if (commits < 2 || terminals < 2 || reopened < 1) { console.error('MAIN_HISTORY_OBSERVATIONS_MISSING', { commits, terminals, reopened }); process.exitCode = 1; }
  else console.log('MAIN_CAPTURE_STORE_TERMINAL_TRANSACTION_OK', { commits, terminals, reopened }); });
} else if (process.argv[2] === '--inspect') {
 process.once('message', async payload => {
  try {
   const result = await createFastqTailAdoptionInspector({ resolver: payload.badReference ? { resolve: async () => ({ reference: { ...reference, expectedMd5: '0'.repeat(32) } }) } : resolver,
    store: createTransfersStore(payload.historyPath) }).inspect(payload.input, payload.options);
   process.send({ result });
  } catch (e) { console.error(e); process.exitCode = 1; } finally { process.disconnect(); }
 });
} else {
 let root; const children = new Set(); let passed = 0;
 function fresh(payload) {
  return new Promise((resolve, reject) => {
   const child = fork(__filename, ['--inspect'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); children.add(child);
   let message; const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
   child.on('message', value => { message = value; }); child.once('error', reject);
   child.once('exit', (code, signal) => { clearTimeout(timer); children.delete(child); if (code || signal || !message) reject(Error(JSON.stringify({ code, signal }))); else resolve(message.result); });
   child.send(payload);
  });
 }
 async function fixture(name) {
  const dir = path.join(root, name); fs.mkdirSync(dir);
  const input = Object.fromEntries(['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath'].map(key => [key, path.join(dir, key)]));
  fs.writeFileSync(input.filename, bytes.subarray(0, 12)); fs.writeFileSync(input.candidatePath, bytes);
  const task = Object.freeze({ liveToken: crypto.randomUUID(), originalIndex: -7, url, targetDir: dir });
  const adopter = createFastqTailAdopter({ resolver }), token = await adopter.capture({ ...input, source: { url }, hostTask: task });
  const published = await adopter.adopt(token);
  const originalFailure = { status: 'failed', actualSize: 12, expectedSize: reference.expectedSize, expectedMd5: reference.expectedMd5 };
  const historyPath = path.join(root, name + '-history.json'), store = createTransfersStore(historyPath);
  const evidence = { status: 'adopted', published: true, authorization: false, transactionId: 'renderer-forged', liveToken: 'renderer-forged', paths: { secret: 'NO' }, sourceURL: 'NO' };
  commitCompleted(store, task, { published, evidence, originalFailure }, () => {});
  const row = createTransfersStore(historyPath).read().completed[0];
  assert.equal(row.verification.tailEvidence.transactionId, token.binding.transactionId); assert.equal(row.verification.tailEvidence.liveToken, task.liveToken);
  assert.deepEqual(Object.keys(row.verification.tailEvidence).sort(), ['authorization', 'liveToken', 'published', 'status', 'transactionId']);
  return { dir, input, historyPath, store, task, published, evidence, originalFailure,
   options: { expectedTask: task, expectedTransaction: { binding: token.binding, originalIdentity: token.originalIdentity, candidateIdentity: token.candidateIdentity,
    backupIdentity: published.backupIdentity, targetIdentity: published.targetIdentity, backupSha256: published.backupSha256 } } };
 }
 async function inspect(f, status = 'transaction-and-history-consistent') {
  const names = fs.readdirSync(f.dir), before = names.map(n => fs.readFileSync(path.join(f.dir, n)));
  const historyBefore = fs.readFileSync(f.historyPath), result = await fresh(f);
  assert.equal(result.status, status, JSON.stringify(result)); assert.equal(result.authorization, false); assert.equal(result.completion, false); assert.equal(result.published, false);
  assert.equal(result.history.status, status === 'transaction-and-history-consistent' ? 'consistent' : 'unproven');
  assert.deepEqual(fs.readdirSync(f.dir), names); assert.deepEqual(names.map(n => fs.readFileSync(path.join(f.dir, n))), before); assert.deepEqual(fs.readFileSync(f.historyPath), historyBefore);
 }
 function mutate(f, change) { const data = f.store.read(); change(data); f.store.save(data, { expectedRevision: data.revision }); }
 async function test(name, work) { await work(); passed++; console.log('PASS', name); }
 (async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-tail-history-binding-')));
  try {
   await test('real adopter host commit and fresh inspector store reopen', async () => { await inspect(await fixture('good')); });
   await test('missing txn legacy history never upgraded', async () => { const f = await fixture('missing'); mutate(f, d => { delete d.completed[0].verification.tailEvidence.transactionId; }); await inspect(f, 'transaction-files-consistent'); });
   await test('same ID wrong token remains unproven', async () => { const f = await fixture('token'); mutate(f, d => { d.completed[0].verification.tailEvidence.liveToken = 'other'; }); await inspect(f, 'transaction-files-consistent'); });
   await test('duplicate ID across generations remains unproven', async () => { const f = await fixture('duplicate'); mutate(f, d => { d.completed.push({ ...structuredClone(d.completed[0]), liveToken: 'other' }); }); await inspect(f, 'transaction-files-consistent'); });
   await test('original failure and generation relation required', async () => {
    for (const key of ['originalFailure', 'liveToken', 'savePath']) { const f = await fixture('relation-' + key); mutate(f, d => { if (key === 'originalFailure') d.completed[0].originalFailure.actualSize++; else d.completed[0][key] = 'other'; }); await inspect(f, 'transaction-files-consistent'); }
   });
   await test('client forged fields never trusted and original policy unchanged', async () => {
    const f = await fixture('client'), current = f.store.read();
    const forged = structuredClone(current); forged.completed[0].verification.tailEvidence.transactionId = crypto.randomUUID();
    assert.throws(() => f.store.saveClient(forged), { code: 'TRANSFER_EVIDENCE_PROTECTED' }); await inspect(f);
    const before = fs.readFileSync(f.historyPath);
    for (const key of ['liveToken', 'originalIndex', 'url', 'targetDir']) assert.throws(() => commitCompleted(f.store, { ...f.task, [key]: key === 'originalIndex' ? 10 : 'other' }, f, () => {}), /binding mismatch/);
    assert.deepEqual(fs.readFileSync(f.historyPath), before);
   });
   await test('fresh reference and independent binding/inode anchors mandatory', async () => {
    const f = await fixture('ref'); await inspect({ ...f, badReference: true }, 'unknown-retained');
    const g = await fixture('anchor'); delete g.options.expectedTransaction.targetIdentity; await inspect(g, 'unknown-retained');
    const h = await fixture('binding'); delete h.options.expectedTransaction.binding; await inspect(h, 'unknown-retained');
   });
   console.log('TAIL_HISTORY_BINDING_TESTS_PASSED', passed);
  } finally {
   for (const child of children) child.kill('SIGKILL'); if (children.size) await Promise.all([...children].map(c => new Promise(r => c.once('exit', r))));
   assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir())); assert(path.basename(root).startsWith('biodl-tail-history-binding-')); assert.equal(fs.realpathSync(root), root); fs.rmSync(root, { recursive: true, force: true });
  }
 })().catch(e => { console.error(e); process.exitCode = 1; });
}
