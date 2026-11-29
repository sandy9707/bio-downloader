'use strict';
// Real main queue + aria2 + actual strict resolver/coordinator/adopter. Loopback only.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), http = require('node:http'), crypto = require('node:crypto'), zlib = require('node:zlib');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-main-adoption-'));
process.env.BIODL_HEADLESS = '1'; process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log'); fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
const guard = path.resolve(__dirname, 'check-native-app.js'); require(guard); process.execArgv.push('--require', guard);
const payload = zlib.gzipSync(Buffer.from('@r\nACGT\n+\n!!!!\n'.repeat(120)), { level: 0 }), short = payload.subarray(0, payload.length - 8);
const md5 = crypto.createHash('md5').update(payload).digest('hex'); let heads = 0, ranges = 0;
const server = http.createServer((req, res) => {
 const data = req.url.startsWith('/original') ? short : payload;
 if (req.method === 'HEAD') heads++; if (req.headers.range) ranges++;
 const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || ''), start = m ? +m[1] : 0, end = m && m[2] ? +m[2] : data.length - 1;
 res.writeHead(m ? 206 : 200, { etag: '"tail-v1"', 'accept-ranges': 'bytes', 'content-length': end - start + 1,
  ...(m ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) });
 res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
});
const integrity = require('../src/main/download-integrity'), originalResolver = integrity.createEnaResolver;
integrity.createEnaResolver = () => ({ reference: async () => ({ expectedSize: payload.length, expectedMd5: md5, gzip: true }) });
const main = require('../main'); integrity.createEnaResolver = originalResolver;
const { createFastqTailCoordinator } = require('../src/main/fastq-tail-coordinator');
const { createEnaRepairReference } = require('../src/main/ena-repair-reference');
const { createTransfersStore } = require('../src/main/transfers-store');
const events = []; main.eventBus.on('download-status', event => events.push(event));
let base, handle, next = 84000;
function install({ adopt = true, factory = createFastqTailCoordinator, maxDurationMs = 60000 } = {}) {
 const official = 'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz';
 const strict = createEnaRepairReference({ list: async () => [{ url: official, size: payload.length, md5 }] });
 const resolver = { resolve: async (_input, options) => ({ ...await strict.resolve({ url: official }, options), sourceURL: base + '/evidence' }) };
 handle = main.installTailEvidenceRuntime({ createFastqTailCoordinator: factory, resolver, allowLoopbackSource: true, config: { adopt, maxDurationMs } }); return handle;
}
async function download(label, options = {}) {
 const id = next++, dir = path.join(temp, label); fs.mkdirSync(dir);
 const result = await main.callIpcHandler('start-download', { files: [{ url: base + '/original', name: 'reads.fastq.gz', engine: 'aria2', size: short.length, originalIndex: id,
  adopt: true, targetPath: '/renderer-forged', ...options }], targetDir: dir, maxConcurrent: 1 });
 const terminal = events.filter(e => e.index === id && ['completed', 'failed', 'cancelled'].includes(e.status)).at(-1);
 return { result, terminal, dir, id };
}
(async () => {
 try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`;
  await main.callIpcHandler('save-settings', { loggingEnabled: false });
  install({ adopt: false }); const evidenceOnly = await download('evidence-only'); handle.dispose();
  assert.equal(evidenceOnly.result.completed, 0); assert.equal(evidenceOnly.terminal.verification.tailEvidence.status, 'candidate-evidence-recorded');
  install(); const adopted = await download('adopted'); handle.dispose();
  assert.equal(adopted.result.completed, 1, JSON.stringify(adopted.terminal)); assert.equal(adopted.terminal.status, 'completed');
  assert.equal(adopted.terminal.verification.status, 'verified'); assert.equal(adopted.terminal.verification.actualMd5, md5);
  assert.equal(path.dirname(adopted.terminal.savePath), fs.realpathSync(adopted.dir)); assert.match(path.basename(adopted.terminal.savePath), /^repaired-[a-f0-9]{32}\.fastq\.gz$/);
  assert.deepEqual(fs.readFileSync(adopted.terminal.savePath), payload); assert.deepEqual(fs.readFileSync(path.join(adopted.dir, 'reads.fastq.gz')), short);
  const artifactDir = fs.readdirSync(adopted.dir).find(name => name.startsWith('.biodl-tail-evidence-'));
  const receipt = JSON.parse(fs.readFileSync(path.join(adopted.dir, artifactDir, 'adoption.json.published'), 'utf8'));
  assert.equal(receipt.status, 'published-history-pending'); assert.deepEqual(fs.readFileSync(receipt.paths.backupPath), short);
  const history = await main.callIpcHandler('get-transfers-history'); const row = history.completed.find(row => row.originalIndex === adopted.id);
  assert.equal(row.savePath, adopted.terminal.savePath); assert.equal(row.originalFailure.actualSize, short.length);
  assert(!JSON.stringify(row).includes('original.backup')); assert(!JSON.stringify(row).includes('adoption.json'));
  await assert.rejects(main.callIpcHandler('save-transfers-history', history), error => error.code === 'TRANSFER_EVIDENCE_PROTECTED');
  const historyFiles = fs.readdirSync(path.join(temp, 'profile')).filter(name => /transfer.*\.json$/.test(name)); assert.equal(historyFiles.length, 1);
  const reopened = createTransfersStore(path.join(temp, 'profile', historyFiles[0])).read(); assert.equal(reopened.completed.find(row => row.originalIndex === adopted.id).savePath, row.savePath);
  console.log('MAIN_ARIA_REAL_STRICT_ADOPTION_HISTORY_REOPEN_OK', JSON.stringify({ heads, ranges, size: payload.length }));
  // Force a real host CAS failure only after full publication, without replacing
  // store/main/verifier: make the existing store lock held by another writer.
  const properLock = require('proper-lockfile'); let releaseLock;
  const actual = createFastqTailCoordinator;
  install({ factory: dependencies => { const coordinator = actual(dependencies); return { run: async options => {
   const result = await coordinator.run(options); releaseLock = properLock.lockSync(path.join(temp, 'profile', historyFiles[0]), { realpath: false }); return result;
  } }; } });
  const failed = await download('history-failure'); handle.dispose(); releaseLock();
  assert.equal(failed.result.completed, 0); assert.equal(failed.terminal.status, 'failed');
  assert.equal(failed.terminal.verification.tailEvidence.status, 'published-history-pending');
  assert.deepEqual(fs.readFileSync(path.join(failed.dir, 'reads.fastq.gz')), short);
  assert(fs.readdirSync(failed.dir).some(name => /^repaired-/.test(name)));
  assert(!createTransfersStore(path.join(temp, 'profile', historyFiles[0])).read().completed.some(row => row.originalIndex === failed.id));
  console.log('MAIN_ADOPTION_HISTORY_FAILURE_NO_COMPLETION_OK');
  const stagingDir = path.join(temp, 'staging'); fs.mkdirSync(stagingDir);
  await main.callIpcHandler('save-settings', { stagingEnabled: true, stagingDir });
  install(); const staged = await download('staged-adoption'); handle.dispose();
  assert.equal(staged.result.completed, 1); assert.deepEqual(fs.readFileSync(staged.terminal.savePath), payload);
  assert.equal(path.dirname(staged.terminal.savePath), fs.realpathSync(staged.dir));
  assert(!fs.existsSync(path.join(staged.dir, 'reads.fastq.gz')), 'old short staging must not be delivered');
  assert(!events.some(event => event.index === staged.id && event.phase === 'delivering'));
  const stageFolder = fs.readdirSync(stagingDir)[0]; assert.deepEqual(fs.readFileSync(path.join(stagingDir, stageFolder, 'reads.fastq.gz')), short);
  await main.callIpcHandler('save-settings', { stagingEnabled: false });
  console.log('MAIN_ADOPTION_STAGING_OLD_SHORT_NOT_DELIVERED_OK');
  for (const mode of ['cancel', 'aba', 'deadline']) {
   let entered, release, runtimeSignal;
   const ready = new Promise(resolve => { entered = resolve; }), barrier = new Promise(resolve => { release = resolve; });
   const bounded = async (promise, phase) => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`${mode}: ${phase} exceeded 5s`)), 5000); })]); }
    finally { clearTimeout(timer); }
   };
   const held = install({ maxDurationMs: mode === 'deadline' ? 100 : 60000, factory: dependencies => {
    const coordinator = actual(dependencies); return { run: async options => {
     // Deadline readiness must not depend on a real network experiment fitting
     // inside 100ms. Enter the host barrier before coordinator work instead.
     if (mode === 'deadline') { runtimeSignal = options.signal; entered(); await barrier; return coordinator.run(options); }
     const result = await coordinator.run(options); entered(); await barrier; return result;
    } };
   } });
   const id = next, pending = download(mode);
   try {
    await bounded(Promise.race([ready, pending.then(() => { throw Error(`${mode}: task settled before barrier`); })]), 'barrier readiness');
    if (mode === 'cancel') await main.callIpcHandler('cancel-download', id);
    if (mode === 'aba') { held.dispose(); install(); }
    if (mode === 'deadline') await bounded(runtimeSignal.aborted ? Promise.resolve() : new Promise(resolve => runtimeSignal.addEventListener('abort', resolve, { once: true })), 'runtime deadline signal');
    release(); const late = await bounded(pending, 'terminal settlement');
    assert.equal(late.result.completed, 0); assert.notEqual(late.terminal.status, 'completed');
    assert(!fs.readdirSync(late.dir).some(name => /^repaired-/.test(name)));
    console.log('MAIN_ADOPTION_FENCE_NO_COMPLETION_OK', mode);
   } finally { release(); handle.dispose(); held.dispose(); }
  }
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
 } finally {
  handle?.dispose(); await main.callIpcHandler('cancel-download'); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const absolute = fs.realpathSync(temp); assert.equal(path.dirname(absolute), fs.realpathSync(os.tmpdir())); assert(path.basename(absolute).startsWith('biodl-main-adoption-')); fs.rmSync(absolute, { recursive: true, force: true });
 }
})().catch(error => { console.error(error); process.exitCode = 1; });
