'use strict';
// Real main admission + native worker + real verifyFile. Host-only fixtures never
// replace verifyFile, native transfer, task queue, or main's trusted path closure.
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const os = require('node:os'), http = require('node:http'), crypto = require('node:crypto'), zlib = require('node:zlib');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-main-tail-'));
process.env.BIODL_HEADLESS = '1'; process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log'); fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
const guard = path.resolve(__dirname, 'check-native-app.js'); require(guard); process.execArgv.push('--require', guard);
const payload = zlib.gzipSync(Buffer.from('@r\nACGT\n+\n!!!!\n'.repeat(120)), { level: 0 });
const short = payload.subarray(0, payload.length - 8), md5 = crypto.createHash('md5').update(payload).digest('hex');
let originalGets = 0, evidenceGets = 0, heads = 0, calls = 0, paths = [], handles = [];
const server = http.createServer((req, res) => {
 const original = req.url.startsWith('/original'), data = original ? short : payload;
 if (req.method === 'HEAD') heads++; else if (original) originalGets++; else evidenceGets++;
 const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
 const start = match ? +match[1] : 0, end = match && match[2] ? +match[2] : data.length - 1;
 if (req.headers['if-match']) assert.equal(req.headers['if-match'], '"tail-v1"');
 res.writeHead(match ? 206 : 200, { etag: '"tail-v1"', 'accept-ranges': 'bytes', 'content-type': 'application/octet-stream',
  'content-length': end - start + 1, ...(match ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) });
 res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
});
// Host official-reference fixture only: independently larger than native's actual
// short Content-Length. The original main verifyFile must discover the mismatch.
const integrity = require('../src/main/download-integrity'), realResolver = integrity.createEnaResolver;
integrity.createEnaResolver = () => ({ reference: async () => ({ expectedSize: payload.length, expectedMd5: md5, gzip: true }) });
const main = require('../main'); integrity.createEnaResolver = realResolver;
const { createFastqTailCoordinator } = require('../src/main/fastq-tail-coordinator');
const { createEnaRepairReference } = require('../src/main/ena-repair-reference');
const events = []; main.eventBus.on('download-status', event => events.push(event));
let base, next = 73000;
function install(extra = {}) {
 const officialURL = 'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz';
 const strict = createEnaRepairReference({ list: async () => [{ url: officialURL, size: payload.length, md5 }] });
 const resolver = { resolve: async (_input, options) => {
  // Trusted host loopback adapter, not renderer reference or URL authority.
  const resolved = await strict.resolve({ url: officialURL }, options);
  return { ...resolved, sourceURL: base + '/evidence' };
 } };
 const factory = dependencies => {
  const actual = createFastqTailCoordinator(dependencies);
  return { run: async options => { calls++; paths.push(options); try { return await actual.run(options); } catch (error) { console.error('HOST_COORDINATOR_FIXTURE_FAILURE', error.code, error.message); throw error; } } };
 };
 const handle = main.installTailEvidenceRuntime({ createFastqTailCoordinator: factory, resolver, ...extra }); handles.push(handle); return handle;
}
async function download(label, selectedEngine = 'native') {
 const id = next++, dir = path.join(temp, label); fs.mkdirSync(dir);
 const result = await main.callIpcHandler('start-download', { files: [{ url: base + '/original?label=' + label, name: 'reads.fastq.gz', engine: selectedEngine, size: short.length, originalIndex: id,
  tailEvidence: { status: 'forged' }, candidatePath: '/renderer-forged', statePath: '/renderer-forged' }], targetDir: dir, maxConcurrent: 1 });
 const terminal = events.filter(e => e.index === id && ['failed', 'completed', 'cancelled'].includes(e.status)).at(-1);
 assert.equal(result.completed, 0); assert.equal(terminal.status, 'failed'); assert.equal(terminal.verification.status, 'failed');
 assert.equal(terminal.verification.actualSize, short.length); assert.equal(terminal.verification.expectedSize, payload.length);
 assert.equal(terminal.verification.sizeDiagnosis.action, 'diagnose-short-file');
 assert.match(terminal.speed, /文件大小不符/); assert.deepEqual(fs.readFileSync(path.join(dir, 'reads.fastq.gz')), short);
 assert.equal(events.some(e => e.index === id && (e.status === 'completed' || e.phase === 'delivering')), false);
 return { terminal, dir, id };
}
(async () => {
 try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`;
  await main.callIpcHandler('save-settings', { loggingEnabled: false });
  const before = await download('uninstalled'); assert.equal(before.terminal.verification.tailEvidence, undefined); assert.equal(evidenceGets, 0);
  console.log('MAIN_TAIL_DEFAULT_COMPAT_REAL_VERIFY_OK');
  const actualHandle = install(); const actual = await download('actual-native-journal');
  assert.equal(actual.terminal.verification.tailEvidence.code, 'TAIL_ORIGINAL_ENGINE_REQUIRED');
  assert.equal(calls, 1); assert.equal(evidenceGets, 0); assert(fs.existsSync(path.join(actual.dir, 'reads.fastq.gz.biodl-journal')));
  actualHandle.dispose();
  console.log('MAIN_TAIL_ACTUAL_FACTORY_NATIVE_JOURNAL_FAILCLOSED_OK');
  const hostResult = () => ({ status: 'candidate-evidence-recorded', published: false, authorization: false,
   experiment: { state: { evidence: { verification: { status: 'verified', actualSize: payload.length, actualMd5: md5, gzip: 'passed', records: 120, uncompressedBytes: 1800, secret: 'DO_NOT_PROJECT' } } },
    budget: { fetchedBytes: payload.length, decodedBytes: 3600 } }, sourceURL: base, secret: 'DO_NOT_PROJECT' });
  const handle = install({ createFastqTailCoordinator: () => ({ run: async options => {
   calls++; paths.push(options); await fs.promises.writeFile(options.candidatePath, payload, { flag: 'wx' }); await fs.promises.writeFile(options.statePath, 'host-test-evidence', { flag: 'wx' }); return hostResult();
  } }) }); const good = await download('installed');
  const evidence = good.terminal.verification.tailEvidence; assert.equal(evidence.status, 'candidate-evidence-recorded');
  assert.equal(evidence.published, false); assert.equal(evidence.authorization, false); assert.match(evidence.evidenceId, /^[a-f0-9]{32}$/);
  assert.equal(evidence.verification.status, 'verified'); assert.equal(evidence.verification.actualMd5, md5);
  assert.equal(evidence.nonAtomic, true); assert.equal(evidence.budget.maxTotalBytes, 1048576); assert.equal(calls, 2);
  assert.equal(evidenceGets, 0); assert.equal(originalGets, 9, 'native uses range probes plus data once, no task/network retry');
  const own = paths[1]; assert.equal(path.dirname(own.candidatePath), path.dirname(own.statePath));
  assert.equal(path.dirname(path.dirname(own.candidatePath)), fs.realpathSync(good.dir));
  assert.match(path.basename(path.dirname(own.candidatePath)), /^\.biodl-tail-evidence-/);
  assert.equal(fs.statSync(path.dirname(own.candidatePath)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readFileSync(own.candidatePath), payload); assert(fs.existsSync(own.statePath));
  const json = JSON.stringify(evidence); for (const forbidden of [temp, base, 'sourceURL', 'candidatePath', 'statePath', 'officialMismatch', 'reason']) assert(!json.includes(forbidden), forbidden);
  const history = await main.callIpcHandler('get-transfers-history'); assert(JSON.stringify(history).includes(evidence.evidenceId));
  await assert.rejects(main.callIpcHandler('save-transfers-history', history), error => error.code === 'TRANSFER_EVIDENCE_PROTECTED');
  handle.dispose();
  console.log('MAIN_TAIL_HOST_INJECTED_PROJECTION_HISTORY_OK_NOT_REPAIR_SUCCESS');
  const ariaHandle = install();
  const aria = await download('actual-aria', 'aria2');
  assert.equal(aria.terminal.verification.tailEvidence.status, 'candidate-evidence-recorded', JSON.stringify(aria.terminal.verification.tailEvidence));
  assert(evidenceGets > 0); assert.equal(calls, 3); assert(!fs.existsSync(path.join(aria.dir, 'reads.fastq.gz.aria2')));
  const actualPaths = paths[2]; assert.deepEqual(fs.readFileSync(actualPaths.candidatePath), payload); assert(fs.existsSync(actualPaths.statePath));
  assert.equal(aria.terminal.verification.tailEvidence.budget.fetchedBytes, payload.length, 'full official prefix+tail fetched, not tail-only');
  console.log('MAIN_TAIL_ACTUAL_REQUESTS', JSON.stringify({ originalGets, evidenceGets, heads, fetchedBytes: aria.terminal.verification.tailEvidence.budget.fetchedBytes, officialBytes: payload.length }));
  ariaHandle.dispose();
  console.log('MAIN_TAIL_ACTUAL_ARIA_STRICT_HEAD_RANGE_EXPERIMENT_OK_ORIGINAL_STILL_FAILED');
  for (const mode of ['dispose-aba', 'cancel', 'secret-failure']) {
   let entered, release; const ready = new Promise(resolve => { entered = resolve; }); const barrier = new Promise(resolve => { release = resolve; });
   let localCalls = 0;
   const held = install({ createFastqTailCoordinator: () => ({ run: async () => {
    localCalls++; entered(); await barrier;
    if (mode === 'secret-failure') throw Object.assign(Error('DO_NOT_PROJECT ' + temp + ' ' + base), { code: 'SECRET_' + temp });
    return hostResult();
   } }) });
   const id = next; const pending = download(mode); await ready;
   if (mode === 'dispose-aba') { held.dispose(); install(); }
   if (mode === 'cancel') await main.callIpcHandler('cancel-download', id);
   release();
   let terminal;
   if (mode === 'cancel') {
    // Download helper expects failed; cancellation is intentionally terminal cancelled.
    await assert.rejects(pending, error => error.code === 'ERR_ASSERTION');
    terminal = events.filter(e => e.index === id && e.status === 'cancelled').at(-1); assert(terminal);
   } else terminal = (await pending).terminal;
   if (mode === 'secret-failure') {
    assert.equal(terminal.verification.tailEvidence.code, 'TAIL_EVIDENCE_FAILED');
    assert(!JSON.stringify(terminal.verification.tailEvidence).includes('DO_NOT_PROJECT'));
   } else {
    assert.equal(terminal.verification.tailEvidence, undefined);
    const disk = await main.callIpcHandler('get-transfers-history');
    const rows = [...disk.active, ...disk.failed, ...disk.completed].filter(row => row.originalIndex === id);
    assert(rows.every(row => !row.verification?.tailEvidence));
   }
   assert.equal(localCalls, 1); for (const h of handles) h.dispose();
   console.log('MAIN_TAIL_LATE_FENCE_OK', mode);
  }
  assert.throws(() => main.installTailEvidenceRuntime({ createFastqTailCoordinator, resolver: { resolve() {} }, config: { maxTotalBytes: 16777217 } }), TypeError);
  assert.throws(() => main.installTailEvidenceRuntime({ createFastqTailCoordinator, resolver: { resolve() {} }, config: { maxTotalBytes: () => 1 } }), TypeError);
  assert.equal(main.headlessHandlers['install-tail-evidence-runtime'], undefined);
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
 } finally {
  for (const handle of handles) handle.dispose(); await main.callIpcHandler('cancel-download'); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const absolute = fs.realpathSync(temp); assert.equal(path.dirname(absolute), fs.realpathSync(os.tmpdir())); assert(path.basename(absolute).startsWith('biodl-main-tail-')); fs.rmSync(absolute, { recursive: true, force: true });
 }
})().catch(error => { console.error(error); process.exitCode = 1; });
