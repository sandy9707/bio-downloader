'use strict';
// Private local fixtures; real ledger and adopter, no public network or inspector mocks.
const assert = require('node:assert/strict'), fs = require('node:fs/promises'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto'), zlib = require('node:zlib');
const { createTailTransactionIndex } = require('../src/main/tail-transaction-index');
const { createFastqTailAdopter } = require('../src/main/fastq-tail-adoption');
const url = 'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR123/001/SRR123001/SRR123001_1.fastq.gz';
const bytes = zlib.gzipSync(Buffer.from('@tiny\nACGT\n+\nIIII\n'));
const reference = { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') };
const resolver = { resolve: async () => ({ reference }) };
let root, tests = 0, failures = 0;
async function test(name, run) {
 try { await run(); tests++; console.log('DIRECT_BUDGET_OK', name); }
 catch (e) { failures++; console.error('DIRECT_BUDGET_FAIL', name, e); }
}
async function fixture(name, real = false) {
 const dir = path.join(root, name), profile = path.join(dir, 'profile'), artifacts = path.join(dir, 'artifacts');
 await fs.mkdir(dir); await fs.mkdir(profile, { mode: 0o700 }); await fs.mkdir(artifacts);
 const paths = Object.fromEntries(['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath'].map(k => [k, path.join(artifacts, k)]));
 paths.receiptPath = paths.intentPath + '.published';
 const directory = path.join(profile, 'tail-transaction-index'), index = createTailTransactionIndex({ directory });
 const hostTask = { liveToken: 'direct-budget-generation', originalIndex: 7, url, targetDir: artifacts };
 let id, published;
 if (real) {
  await fs.writeFile(paths.filename, bytes.subarray(0, 12)); await fs.writeFile(paths.candidatePath, bytes);
  const adopter = createFastqTailAdopter({ resolver, onCheckpoint: index.onCheckpoint });
  const token = await adopter.capture({ ...paths, source: { url }, hostTask }); id = token.binding.transactionId;
  published = await adopter.adopt(token); assert.equal(published.status, 'published-history-pending');
 } else {
  id = crypto.randomUUID();
  const identity = (ino, size) => ({ dev: 1, ino, size, mtimeMs: 1, ctimeMs: 1 });
  const record = { stage: 'capture', paths, binding: { transactionId: id, ...hostTask }, originalIdentity: identity(1, 12),
   candidateIdentity: identity(2, bytes.length), reference: { ...reference, gzip: true, required: true } };
  await index.onCheckpoint(record);
  record.stage = 'prepared'; record.backupIdentity = identity(3, 12); record.backupSha256 = 'a'.repeat(64); await index.onCheckpoint(record);
  record.stage = 'published'; record.targetIdentity = identity(2, bytes.length); await index.onCheckpoint(record);
 }
 const ledgerBytes = (await Promise.all(['capture', 'prepared', 'published'].map(s => fs.stat(path.join(directory, `${id}.${s}.json`))))).reduce((a, s) => a + s.size, 0);
 return { index, id, paths, hostTask, directory, ledgerBytes, published };
}
async function measured(f, options, hook = async () => {}) {
 const original = fs.open, stats = { reads: 0, bytes: 0, ledgerReads: 0 };
 fs.open = async function(name, ...args) {
  const h = await original.call(this, name, ...args), read = h.read;
  h.read = async function(...readArgs) {
   const result = await read.apply(this, readArgs); stats.reads++; stats.bytes += result.bytesRead;
   if (path.dirname(String(name)) === f.directory) stats.ledgerReads++;
   await hook(stats, name); return result;
  }; return h;
 };
 try { return { result: await f.index.inspect(f.id, { resolver, ...options }), stats }; }
 finally { fs.open = original; }
}
function unknown(result, reason) {
 assert.equal(result.status, 'unknown-retained'); assert(result.reasons.includes(reason), JSON.stringify(result));
 assert.equal(result.authorization, false); assert.equal(result.completion, false);
}
(async () => {
 root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-index-direct-budget-')));
 console.log('DIRECT_BUDGET_ROOT', root);
 try {
  const f = await fixture('legal-chain-missing-artifacts');
  await test('read limit 1 rejects lstat size before any actual read', async () => {
   const { result, stats } = await measured(f, { maxReadBytes: 1 });
   console.log('DIRECT_LIMIT1_ACTUAL', JSON.stringify(stats)); assert.equal(stats.bytes, 0); unknown(result, 'TAIL_INDEX_READ_BUDGET');
  });
  await test('preaborted signal performs zero reads', async () => {
   const { result, stats } = await measured(f, { signal: AbortSignal.abort() }); assert.equal(stats.bytes, 0); unknown(result, 'ABORT_ERR');
  });
  await test('deadline after first read stops initial chain', async () => {
   const { result, stats } = await measured(f, { maxDurationMs: 50 }, async () => { await new Promise(r => setTimeout(r, 75)); });
   console.log('DIRECT_DEADLINE_ACTUAL', JSON.stringify(stats)); assert(stats.reads <= 1); unknown(result, 'TAIL_INDEX_DEADLINE');
  });
  await test('abort during first read stops initial chain', async () => {
   const controller = new AbortController();
   const { result, stats } = await measured(f, { signal: controller.signal }, async () => controller.abort());
   assert.equal(stats.reads, 1); unknown(result, 'ABORT_ERR');
  });
  await test('downstream reservation rejects before second chain', async () => {
   const { result, stats } = await measured(f, { maxReadBytes: f.ledgerBytes });
   assert.equal(stats.ledgerReads, 3); unknown(result, 'TAIL_INDEX_READ_BUDGET');
  });
  await test('abort during final chain does not continue', async () => {
   const controller = new AbortController();
   const { result, stats } = await measured(f, { signal: controller.signal }, async stats => { if (stats.ledgerReads === 4) controller.abort(); });
   assert.equal(stats.ledgerReads, 4); unknown(result, 'ABORT_ERR');
  });
  await test('deadline during final chain does not continue', async () => {
   const { result, stats } = await measured(f, { maxDurationMs: 200 }, async stats => { if (stats.ledgerReads === 4) await new Promise(r => setTimeout(r, 250)); });
   assert.equal(stats.ledgerReads, 4); unknown(result, 'TAIL_INDEX_DEADLINE');
  });
  await test('final chain also spends read budget', async () => {
   const reserve = 2 * 32768 + 4 * 12 + 3 * bytes.length;
   const { result, stats } = await measured(f, { maxReadBytes: f.ledgerBytes + reserve });
   assert.equal(stats.ledgerReads, 3); unknown(result, 'TAIL_INDEX_READ_BUDGET');
  });
  const good = await fixture('real-published', true);
  await test('real published files remain consistent', async () => {
   const { result } = await measured(good, {}); assert.equal(result.status, 'transaction-files-consistent', JSON.stringify(result));
  });
  await test('real published history remains consistent', async () => {
   const history = { active: [], failed: [], completed: [{ ...good.hostTask, savePath: good.paths.targetPath, status: 'completed',
    originalFailure: { status: 'failed', actualSize: 12, ...reference }, verification: { status: 'verified', actualSize: bytes.length, actualMd5: reference.expectedMd5,
     tailEvidence: { transactionId: good.id, liveToken: good.hostTask.liveToken, status: 'adopted', published: true, authorization: false } } }] };
   const { result } = await measured(good, { store: { read: async () => history } }); assert.equal(result.status, 'transaction-and-history-consistent', JSON.stringify(result));
  });
  await test('shared control uses phase contract across both chains and inspector', async () => {
   const phases = [];
   const { result } = await measured(good, { checkControl: async ({ phase }) => { phases.push(phase); } });
   assert.equal(result.status, 'transaction-files-consistent', JSON.stringify(result)); assert(phases.includes('tail-index')); assert(phases.includes('target-full-verify'));
  });
  await test('abort in downstream control cannot become ordinary unknown reason', async () => {
   const controller = new AbortController();
   const { result, stats } = await measured(good, { signal: controller.signal, checkControl: async ({ phase }) => { if (phase === 'start') controller.abort(); } });
   assert.equal(stats.ledgerReads, 3); unknown(result, 'ABORT_ERR');
  });
  await test('direct JSON cap rejects before reading', async () => {
   const { result, stats } = await measured(good, { maxJsonBytes: 1 }); assert.equal(stats.bytes, 0); unknown(result, 'TAIL_INDEX_JSON_CAP');
  });
  await test('decoded cap remains enforced downstream', async () => {
   const { result } = await measured(good, { maxUncompressedBytes: 1 }); assert.equal(result.status, 'unknown-retained'); assert(!result.status.includes('consistent'));
  });
  await test('list global budget is not reset for inspect', async () => {
   const result = await good.index.listTransactions({ resolver, maxReadBytes: 1 }); assert(result.transactions.length); assert(result.transactions.every(t => t.status === 'unknown-retained' && t.reasons.includes('TAIL_INDEX_READ_BUDGET')));
  });
  console.log('TAIL_INDEX_DIRECT_BUDGET_RESULT', JSON.stringify({ passed: tests, failed: failures })); if (failures) process.exitCode = 1;
 } finally {
  assert.equal(path.dirname(root), await fs.realpath(os.tmpdir())); assert(path.basename(root).startsWith('biodl-index-direct-budget-'));
  const exact = path.resolve(root); assert.equal(exact, root); await fs.rm(exact, { recursive: true, force: true });
  await assert.rejects(fs.lstat(exact), { code: 'ENOENT' }); console.log('TAIL_INDEX_DIRECT_BUDGET_CLEANUP', exact, 'removed; jobs=0 children=0');
 }
})().catch(e => { console.error(e); process.exitCode = 1; });
