const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { parseEnaReport, enaIdentity, createEnaResolver, verifyFile } = require('../src/main/download-integrity');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-integrity-test-'));
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'forbidden-network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
require('./check-native-app'); // Guard only: rejects non-loopback DNS/HTTP/socket calls.
const assertOffline = () => assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '', 'Lite must not attempt production/account network access');

process.env.BIODL_TEST_PRIVATE_VALUE = 'must-not-appear-in-diagnostics';
const md5 = bytes => crypto.createHash('md5').update(bytes).digest('hex');
const good = require('zlib').gzipSync(crypto.randomBytes(32768)), bad = Buffer.from(good);
bad[50] ^= 0xff; // Same size, valid header/trailer; quick checks cannot prove middle content.
const badHeader = Buffer.from(good); badHeader[0] = 0;
const enaUrl = (run, mate = 1) => `https://ftp.sra.ebi.ac.uk/vol1/fastq/${run.slice(0, 6)}/${run}/${run}_${mate}.fastq.gz`;
const row = (run = 'SRR123456') => ({ run_accession: run, fastq_ftp: [enaUrl(run), enaUrl(run, 2)].join(';'), fastq_md5: `${md5(good)};${md5(bad)}`, fastq_bytes: `${good.length};${bad.length}` });
const axios = require('axios');
let metadataCalls = 0;
axios.get = async url => {
  assert.ok(url.startsWith('https://www.ebi.ac.uk/ena/portal/api/filereport?'), 'tests must never query production data');
  assert.ok(url.includes('fastq_md5,fastq_bytes'));
  metadataCalls++;
  const accession = new URL(url).searchParams.get('accession');
  if (accession === 'SRR999999') throw new Error('fixture metadata outage');
  return { data: [row(accession)] };
};
const charges = [];
axios.post = async (...args) => { charges.push(args); throw new Error('Lite forbids account API calls'); };
axios.create = () => axios; // Keep the explicit offline ENA fixture on the main instance.
// Transport is exercised against real HTTP/Axel in check-bio-transfer-guard.
// Keep these ENA metadata fixtures offline and focused on checksum policy.
require('../src/main/bio-transfer-guard').bioSource = () => null;
const runners = require('../src/main/download-engines'), realRunAria = runners.runAria;
runners.runAria = options => realRunAria({ ...options, url: options.url.includes('ftp.sra.ebi.ac.uk') ? `http://127.0.0.1:${server.address().port}/${options.url.includes('SRR123457')?'fixture-ena-bad':'fixture-ena'}` : options.url });
const engine = require('../main');
const events = [];
engine.eventBus.on('download-status', event => events.push(event));
const dest = path.join(temp, 'files');
fs.mkdirSync(dest);
const requests = [], requestDetails = [];
const server = http.createServer((req, res) => {
  requests.push(req.url);
  const detail = { at: Date.now(), monotonicMs: performance.now(), method: req.method, url: req.url, range: req.headers.range || null, remotePort: req.socket.remotePort };
  requestDetails.push(detail);
  res.once('finish', () => { detail.finishMs = performance.now(); });
  res.once('close', () => { detail.closeMs = performance.now(); });
  const bytes = req.url.includes('bad-header') ? badHeader : req.url.includes('bad') ? bad : good;
  let start = 0, end = bytes.length - 1;
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (range) {
    start = Number(range[1]);
    if (range[2]) end = Math.min(end, Number(range[2]));
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
  }
  res.setHeader('Content-Length', end - start + 1);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
});
let index = 100;
function start(file) {
  file.originalIndex = ++index;
  return engine.callIpcHandler('start-download', { files: [file], targetDir: dest, token: 'fixture-no-real-account', maxConcurrent: 1 });
}
const finalEvent = id => events.filter(e => e.index === id && ['completed', 'failed', 'cancelled'].includes(e.status)).at(-1);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  const files = parseEnaReport([row()]);
  assert.equal(files[0].md5, md5(good));
  assert.ok(files[0].url.startsWith('http://ftp.sra.ebi.ac.uk/'), 'use ENA documented HTTP archive transport');
  assert.equal(files[1].md5, md5(bad));
  assert.equal(files[1].size, bad.length);
  assert.equal(parseEnaReport([{ ...row(), fastq_md5: md5(good) }])[1].md5, null, 'misaligned arrays must not borrow another mate checksum');
  assert.equal(parseEnaReport([{ ...row(), fastq_md5: `;${md5(bad)}` }])[1].md5, md5(bad));
  assert.equal(parseEnaReport([{ ...row(), run_accession: 'SRR000000' }]).length, 0);
  assert.equal(enaIdentity(enaUrl('SRR123456').replace('ebi.ac.uk', 'ebi.ac.uk.example.com')), null);
  assert.equal(enaIdentity(enaUrl('SRR123456').replace(/_1.fastq.gz$/, '/SRR987654_1.fastq.gz')), null);
  let calls = 0;
  const resolver = createEnaResolver(async () => { calls++; await delay(5); return [row()]; });
  const refs = await Promise.all([1, 2].map(mate => resolver.reference({ url: enaUrl('SRR123456', mate).replace('https:', 'http:') }, { deep: true })));
  assert.equal(calls, 1, 'paired files must share one metadata request');
  assert.equal(refs[1].expectedMd5, md5(bad));
  assert.equal(refs[0].expectedSize, good.length);

  // Streaming checks must stop safely and detect changes during verification.
  const changed = path.join(dest, 'changed.bin');
  fs.writeFileSync(changed, good);
  await assert.rejects(verifyFile(changed, { expectedSize: good.length, expectedMd5: md5(good) }, {
    deep: true,
    onProgress: bytes => { if (!bytes) fs.appendFileSync(changed, 'changed'); }
  }), /校验期间文件被修改/);
  fs.unlinkSync(changed);

  engine.ensureBinaries();
  assert.equal(Boolean((await engine.callIpcHandler('get-settings')).deepIntegrityCheck), false, 'full MD5 must be opt-in');
  await engine.callIpcHandler('save-settings', { loggingEnabled: true, deepIntegrityCheck: true, downloadEngines: {http: 'aria2'} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function check(name, { size = good.length, expected = md5(good), existing, url = `${base}/${name}`, status = 'failed', verification, replacement = false } = {}) {
    const file = { name, url, size, md5: expected };
    if (existing) fs.writeFileSync(path.join(dest, name), existing);
    const beforeCharges = charges.length, beforeRequests = requests.length, checkStartedMs = performance.now();
    await start(file);
    const result = finalEvent(file.originalIndex);
    assert.ok(result, `${name}: missing final status`);
    assert.equal(result.status, status, name);
    if (verification) assert.equal(result.verification.status, verification, name);
    assert.equal(charges.length - beforeCharges, 0, `${name}: Lite must never attempt billing`);
    if (existing && replacement) {
      assert.ok(result.backupPath); assert.deepEqual(fs.readFileSync(result.backupPath), existing, 'replacement must preserve original bytes');
      assert.ok(requests.length > beforeRequests, 'mismatch must redownload once');
    } else if (existing) {
      assert.deepEqual(fs.readFileSync(path.join(dest, name)), existing, 'existing bytes must be preserved');
      if (result.backupPath) assert.deepEqual(fs.readFileSync(result.backupPath), existing, 'mismatch retry preserves original');
      else assert.equal(requests.length, beforeRequests, 'existing files must never be silently overwritten; extra requests: ' + JSON.stringify({ name, url, index: file.originalIndex, checkStartedMs, checkEndedMs: performance.now(), cursor: beforeRequests, extra: requestDetails.slice(beforeRequests), recent: requestDetails.slice(-8) }));
    }
    return result;
  }
  await check('existing-bad.fastq.gz', { existing: bad, verification: 'mismatch' });
  const badResult = await check('new-bad.fastq.gz', { verification: 'mismatch' });
  assert.deepEqual(fs.readFileSync(path.join(dest, 'new-bad.fastq.gz')), bad, 'mismatch must preserve downloaded bytes');
  await check('wrong-reference.fastq.gz', { expected: md5(bad), verification: 'mismatch' });
  await check('short.fastq.gz', { size: good.length * 2, verification: 'failed' });
  await check('valid.fastq.gz', { status: 'completed', verification: 'verified', replacement: true });
  await check('valid-existing.fastq.gz', { existing: good, status: 'completed', verification: 'verified' });
  await check('ordinary.bin', { expected: null, status: 'completed', verification: 'quick-checked', replacement: true });
  await check('unknown-size.bin', { expected: null, size: 0, status: 'completed', verification: 'unchecked', replacement: true });

  // Old histories/direct links without MD5 obtain the correct ENA mate reference.
  const enaStopped = await check('SRR123456_1.fastq.gz', { url: enaUrl('SRR123456'), expected: null, existing: bad, status: 'failed', verification: 'mismatch' });
  assert.equal(enaStopped.verification.repair.status, 'stopped', 'unlocalizable official mismatch must preserve bytes instead of silently redownloading');
  const persistedRepair = JSON.parse(fs.readFileSync(path.join(dest, 'SRR123456_1.fastq.gz.biodl-verification.json'), 'utf8'));
  assert.equal(persistedRepair.verification.repair.status, 'stopped', 'failed repair details must survive restart');
  const freshStopped=await check('SRR123457_1.fastq.gz',{url:enaUrl('SRR123457'),expected:null,status:'failed',verification:'mismatch'});
  assert.equal(freshStopped.verification.repair.status,'stopped','fresh downloaded mismatch must retain repair failure evidence');
  const freshSaved=JSON.parse(fs.readFileSync(path.join(dest,'SRR123457_1.fastq.gz.biodl-verification.json'),'utf8'));
  assert.equal(freshSaved.verification.repair.status,'stopped');
  const beforeFreshRetry=requests.length;
  const freshRetry=await check('SRR123457_1.fastq.gz',{url:enaUrl('SRR123457'),expected:null,status:'failed',verification:'mismatch'});
  assert.equal(freshRetry.verification.repair.status,'stopped');assert.equal(requests.length,beforeFreshRetry,'fresh failed repair retry must not download whole object');
  const beforeRepairRetry = requests.length;
  const retriedRepair = await check('SRR123456_1.fastq.gz', { url: enaUrl('SRR123456'), expected: null, existing: bad, status: 'failed', verification: 'mismatch' });
  assert.equal(retriedRepair.backupPath, null, 'old URL-only mismatch must not be moved before resolving official MD5');
  assert.equal(requests.length, beforeRepairRetry, 'retry keeps damaged original for local diagnosis, no full download');
  const metaBefore = metadataCalls;
  const secondMate = await check('SRR123456_2.fastq.gz', { url: enaUrl('SRR123456', 2), expected: null, existing: bad, status: 'completed', verification: 'verified' });
  assert.equal(metadataCalls, metaBefore, 'metadata must be cached across paired tasks');
  assert.equal(secondMate.md5, md5(bad));
  const unavailable = await check('SRR999999_1.fastq.gz', { url: enaUrl('SRR999999'), expected: null, existing: good, status: 'failed', verification: 'failed' });
  assert.equal(unavailable.errorCode, 'EXISTING_FILE_CONFLICT');
  assert.match(unavailable.speed, /缺少可信来源或 MD5/);
  await check('SRR999999_2.fastq.gz', { url: enaUrl('SRR999999', 2), expected: md5(good), existing: good, status: 'completed', verification: 'verified' });
  const listed = await engine.callIpcHandler('check-download-size', { type: 'ebi_raw', inputVal: 'SRR123456' });
  assert.equal(listed[0].md5, md5(good), 'EBI file discovery must retain checksums');

  // Pause and resume the same verification without downloading again or losing billing.
  const pausedFile = { name: 'pause-hash.bin', url: `${base}/pause-hash.bin`, size: good.length, md5: md5(good) };
  let pausedResolve;
  const paused = new Promise(resolve => { pausedResolve = resolve; });
  const pauseListener = event => {
    if (event.index === pausedFile.originalIndex && event.phase === 'verifying' && event.speed.includes('MD5')) {
      engine.eventBus.removeListener('download-status', pauseListener);
      pausedResolve(engine.callIpcHandler('pause-download', pausedFile.originalIndex));
    }
  };
  engine.eventBus.on('download-status', pauseListener);
  const beforePauseCharges = charges.length;
  const pending = start(pausedFile);
  assert.equal((await paused).suspended, true);
  assert.equal((await engine.callIpcHandler('get-transfers-history')).active.find(item => item.originalIndex === pausedFile.originalIndex).status, 'paused');
  const diskHistory = require('../src/main/transfers-store').createTransfersStore(path.join(require('../src/main/lite-profile').headlessProfile(), 'transfers.json')).read();
  assert.equal(diskHistory.active.find(item => item.originalIndex === pausedFile.originalIndex).status, 'paused', 'verification pause must persist independently of renderer');
  await delay(100);
  assert.equal(finalEvent(pausedFile.originalIndex), undefined, 'paused hashing must not complete or charge');
  assert.equal(charges.length, beforePauseCharges);
  assert.equal((await engine.callIpcHandler('resume-download', pausedFile.originalIndex)).resumed, true);
  await pending;
  assert.equal(finalEvent(pausedFile.originalIndex).verification.status, 'verified');
  assert.equal(charges.length, beforePauseCharges);

  for (const cancelAll of [false, true]) {
    const file = { name: `cancel-hash-${cancelAll}.bin`, url: `${base}/cancel.bin`, size: good.length, md5: md5(good) };
    fs.writeFileSync(path.join(dest, file.name), good);
    const listener = event => {
      if (event.index === file.originalIndex && event.phase === 'verifying') {
        engine.eventBus.removeListener('download-status', listener);
        engine.callIpcHandler('pause-download', file.originalIndex);
        engine.callIpcHandler('cancel-download', cancelAll ? undefined : file.originalIndex);
      }
    };
    engine.eventBus.on('download-status', listener);
    await start(file);
    assert.equal(finalEvent(file.originalIndex).status, 'cancelled');
    assert.deepEqual(fs.readFileSync(path.join(dest, file.name)), good);
  }

  // Default fast mode must not read/hash the full file or wait on MD5 metadata.
  await engine.callIpcHandler('save-settings', { deepIntegrityCheck: false });
  await check('known-md5-switch-off.fastq.gz', { status: 'completed', verification: 'quick-checked', replacement: true });
  const originalStream = fs.createReadStream;
  let fullReads = 0;
  fs.createReadStream = (...args) => { fullReads++; return originalStream(...args); };
  try {
    const quick = await check('quick-good.fastq.gz', { expected: null, status: 'completed', verification: 'quick-checked', replacement: true });
    assert.equal(quick.verification.actualMd5, null);
    assert.equal(quick.verification.sampledBytes, 18);
    await check('quick-bad-middle.fastq.gz', { expected: null, status: 'completed', verification: 'quick-checked', replacement: true });
    await check('quick-bad-header.fastq.gz', { expected: null, verification: 'failed' });
    await check('quick-short.fastq.gz', { expected: null, size: good.length * 2, verification: 'failed' });
    const callsBeforeQuick = metadataCalls;
    const noEvidence = await check('SRR888888_1.fastq.gz', { url: enaUrl('SRR888888'), expected: null, existing: good, status: 'failed', verification: 'failed' });
    assert.equal(noEvidence.errorCode, 'EXISTING_FILE_CONFLICT');
    assert.equal(metadataCalls, callsBeforeQuick, 'known-size fast checks need no extra MD5 API call');
    assert.equal(fullReads, 0, 'fast mode must never open a full-file read stream');
  } finally { fs.createReadStream = originalStream; }

  // Gzip tail fields can legitimately be zero or describe only the last member.
  for (const bytes of [require('zlib').gzipSync(Buffer.alloc(0)), Buffer.concat([good, require('zlib').gzipSync(Buffer.alloc(0))])]) {
    const p = path.join(dest, 'members.gz'); fs.writeFileSync(p, bytes);
    const quick = await verifyFile(p, { expectedSize: bytes.length, gzip: true });
    assert.equal(quick.status, 'quick-checked');
    assert.equal(quick.gzipTrailer.isizeModulo32, 0);
  }
  const withState = path.join(dest, 'state-remains.gz');
  fs.writeFileSync(withState, good); fs.writeFileSync(withState + '.st', 'unfinished');
  await assert.rejects(verifyFile(withState, { expectedSize: good.length, gzip: true }), /断点状态仍存在/);
  assert.deepEqual(fs.readFileSync(withState), good);

  // A full-size file + .st must enter the resume path, never the size-only skip.
  const partial = { name: 'preallocated.bin', url: `${base}/preallocated.bin`, size: good.length };
  fs.writeFileSync(path.join(dest, partial.name), good);
  fs.writeFileSync(path.join(dest, partial.name + '.st'), 'fixture-sidecar');
  let enteredDownload = false;
  const stopBeforeEngine = event => {
    if (event.index === partial.originalIndex && event.status === 'downloading') {
      enteredDownload = event.phase !== 'verifying';
      engine.eventBus.removeListener('download-status', stopBeforeEngine);
      engine.sendIpcSignal('cancel-all-downloads-signal');
    }
  };
  engine.eventBus.on('download-status', stopBeforeEngine);
  await start(partial);
  await delay(50);
  assert.equal(enteredDownload, true, 'resume metadata must prevent premature completion');
  assert.notEqual(finalEvent(partial.originalIndex)?.status, 'completed');
  assert.deepEqual(fs.readFileSync(path.join(dest, partial.name)), good);
  assert.equal(fs.readFileSync(path.join(dest, partial.name + '.st'), 'utf8'), 'fixture-sidecar');

  for (const httpEngine of ['aria2', 'native', 'axel']) for (const mode of ['single', 'batch']) {
  await engine.callIpcHandler('save-settings', { downloadEngines: { http: httpEngine } });
  const cancelBeforeConnect = { name: `cancel-before-connect-${httpEngine}-${mode}.bin`, url: `${base}/cancel-before-connect-${httpEngine}-${mode}.bin`, size: good.length };
  let cancellation;
  const cancelConnecting = event => {
    if (event.index === cancelBeforeConnect.originalIndex && event.phase === 'connecting') {
      engine.eventBus.removeListener('download-status', cancelConnecting);
      cancellation = engine.callIpcHandler('cancel-download', mode === 'single' ? event.index : undefined);
    }
  };
  engine.eventBus.on('download-status', cancelConnecting);
  await start(cancelBeforeConnect);
  await cancellation;
  assert.equal(finalEvent(cancelBeforeConnect.originalIndex).status, 'cancelled');
  assert(!requestDetails.some(item => item.url.includes(cancelBeforeConnect.name)), 'connecting cancellation must prevent engine HTTP requests');
  console.log('CONNECTING_CANCEL_NO_REQUEST_OK', httpEngine, mode);
  }
  await engine.callIpcHandler('save-settings', { downloadEngines: { http: 'aria2' } });
  for (const mode of ['single', 'batch']) {
    const deferredFile = { name: `cancel-during-aria-prepare-${mode}.bin`, url: `${base}/cancel-during-aria-prepare-${mode}.bin`, size: good.length };
    let deferredCancel;
    const listener = event => {
      if (event.index === deferredFile.originalIndex && event.phase === 'connecting') {
        engine.eventBus.removeListener('download-status', listener);
        deferredCancel = Promise.resolve().then(() => engine.callIpcHandler('cancel-download', mode === 'single' ? event.index : undefined));
      }
    };
    engine.eventBus.on('download-status', listener);
    await start(deferredFile); await deferredCancel;
    assert.equal(finalEvent(deferredFile.originalIndex).status, 'cancelled');
    assert(!requestDetails.some(item => item.url.includes(deferredFile.name)), 'aria preparation await must recheck deferred cancellation');
    console.log('ARIA_PREPARE_DEFERRED_CANCEL_OK', mode);
  }
  await delay(50); // Allow diagnostic streams to finish on Windows before cleanup.
  const logsDir = path.join(process.env.BIODL_LITE_DATA_DIR, 'download_logs');
  const logs = fs.readdirSync(logsDir).map(name => fs.readFileSync(path.join(logsDir, name), 'utf8')).join('\n');
  assert.ok(logs.includes('actualMd5') && logs.includes(md5(bad)) && logs.includes('版本:'));
  assert.ok(!logs.includes(process.env.BIODL_TEST_PRIVATE_VALUE), 'unrelated environment secrets must not be logged');
  assert.equal(charges.length, 0, 'Lite performs no consumption requests');
  assertOffline();
  assert.equal(engine.eventBus.listenerCount('cancel-all-downloads-signal'), 0, 'finished batches must release cancellation handlers');
  console.log('完整性回归通过：默认快速检查仅读18字节、不做全文MD5、不额外查询MD5；短文件/错误gzip头拦截；可选MD5差异提示、同名检查、断点保护、暂停恢复取消、Lite零计费与诊断脱敏');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  assert.equal(path.dirname(fs.realpathSync(temp)),fs.realpathSync(os.tmpdir()));assert(path.basename(temp).startsWith('biodl-integrity-test-'));fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
