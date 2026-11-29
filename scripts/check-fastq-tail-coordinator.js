'use strict';
// Synthetic gzip and IPv4 loopback only. Factory adapters/paths are HOST authority,
// not renderer setters. No application wiring, tasks, public data or publication.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path'), os = require('node:os'), http = require('node:http');
const zlib = require('node:zlib'), crypto = require('node:crypto');
const { createFastqTailCoordinator } = require('../src/main/fastq-tail-coordinator');
const { createEnaRepairReference } = require('../src/main/ena-repair-reference');
const { probeRepairSource } = require('../src/main/fastq-repair-probe');
const { validateRepairHeaders } = require('../src/main/fastq-repair-range');
const { store } = require('../src/main/fastq-tail-candidate-state');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'biodl-tail-coordinator-'));
  const raw = Buffer.from('@read\nACGT\n+\n!!!!\n'), bytes = zlib.gzipSync(raw), prefix = bytes.subarray(0, bytes.length - 5);
  const md5 = crypto.createHash('md5').update(bytes).digest('hex');
  const officialURL = 'ftp://ftp.sra.ebi.ac.uk/vol1/fastq/SRR123/SRR123456/SRR123456.fastq.gz';
  let requests = 0, heads = 0, fetched = 0, resolutions = 0, listCalls = 0, cases = 0, etag = '"fixed-v1"';
  const server = http.createServer((req, res) => {
    requests++;
    if (req.method === 'HEAD') {
      heads++; assert.equal(req.headers['accept-encoding'], 'identity');
      res.writeHead(200, { etag, 'content-length': bytes.length }); res.end(); return;
    }
    assert.equal(req.method, 'GET'); assert.equal(req.headers['if-match'], '"fixed-v1"');
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || ''); assert(range);
    const start = Number(range[1]), inclusiveEnd = Number(range[2]);
    assert(start <= inclusiveEnd && inclusiveEnd < bytes.length);
    fetched += inclusiveEnd - start + 1;
    res.writeHead(206, { etag, 'content-range': `bytes ${start}-${inclusiveEnd}/${bytes.length}`, 'content-length': inclusiveEnd - start + 1 });
    res.end(bytes.subarray(start, inclusiveEnd + 1));
  });
  const strict = createEnaRepairReference({ list: async (run, options) => {
    listCalls++; assert.equal(run, 'SRR123456'); assert.equal(options.refresh, true); assert(options.signal);
    return [{ url: officialURL, size: bytes.length, md5 }];
  } });
  const reference = { expectedSize: bytes.length, expectedMd5: md5 };
  const resolver = { async resolve(input, options) {
    resolutions++; assert.deepEqual(Object.keys(input), ['url']);
    const selected = await strict.resolve(input, options);
    assert.equal(selected.sourceURL, officialURL.replace('ftp:', 'https:'));
    // Only this trusted host test adapter maps canonical production URL to loopback.
    return { ...selected, sourceURL: `http://127.0.0.1:${server.address().port}/fixed` };
  } };
  const coordinator = createFastqTailCoordinator({ resolver });
  async function absent(file) { await assert.rejects(fs.lstat(file), { code: 'ENOENT' }); }
  async function fixture(name, data = prefix) {
    const dir = path.join(root, name); await fs.mkdir(dir);
    const item = { filename: path.join(dir, 'short.gz'), candidatePath: path.join(dir, 'candidate.gz'), statePath: path.join(dir, 'state.json'),
      sourceURL: officialURL, officialFailure: { code: 'FILE_SIZE_MISMATCH', verification: { status: 'failed', actualSize: -999, expectedSize: -1 } },
      maxTotalBytes: bytes.length, maxUncompressedBytes: raw.length * 2, maxDurationMs: 5000 };
    await fs.writeFile(item.filename, data); return item;
  }
  async function reject(item, overrides, code, factory = coordinator) {
    let observed;
    await assert.rejects(factory.run({ ...item, ...overrides }), error => {
      observed = error; if (code) assert.equal(error.code, code);
      assert.notEqual(error.tailCoordinator?.published, true); assert.notEqual(error.tailCoordinator?.authorization, true); return true;
    }); cases++; return observed;
  }
  async function untouched(item, data = prefix) {
    assert.deepEqual(await fs.readFile(item.filename), data);
    await absent(item.candidatePath); await absent(item.statePath); await absent(item.filename + '.lock');
  }
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    assert.throws(() => createFastqTailCoordinator({ resolver: {} }), TypeError); cases++;
    const good = await fixture('good'), beforeFetch = fetched, beforeHeads = heads;
    const result = await coordinator.run(good);
    assert.equal(result.status, 'candidate-evidence-recorded'); assert.equal(result.published, false); assert.equal(result.authorization, false);
    assert.equal(result.officialMismatch.status, 'failed'); assert.equal(result.officialMismatch.actualSize, prefix.length);
    assert.equal(result.officialMismatch.expectedSize, bytes.length); assert.equal(result.officialMismatch.method, 'quick');
    assert.equal(result.experiment.state.evidence.verification.actualMd5, md5);
    assert.equal(result.experiment.state.evidence.verification.gzip, 'passed');
    assert.equal(result.experiment.transaction.atomic, false); assert.equal(result.experiment.transaction.unlockedGap, true);
    assert.equal(fetched - beforeFetch, bytes.length); assert.equal(heads - beforeHeads, 1);
    assert.deepEqual(await fs.readFile(good.filename), prefix); assert.deepEqual(await fs.readFile(good.candidatePath), bytes);
    await store.read({ ...good, reference }); await absent(good.filename + '.lock'); cases++;
    for (const data of [bytes, Buffer.concat([bytes, Buffer.from('x')]), Buffer.alloc(0)]) {
      const item = await fixture('not-short-' + cases, data), count = requests;
      await reject(item, {}, 'TAIL_NOT_SHORT'); assert.equal(requests, count); await untouched(item, data);
    }
    const fake = await fixture('renderer-flags'), count = requests, resolveCount = resolutions;
    await reject(fake, { officialFailure: { code: 'OK', verification: { status: 'verified' } }, trusted: true, reference, etag: '"fixed-v1"' }, 'TAIL_OFFICIAL_FAILURE_REQUIRED');
    assert.equal(requests, count); assert.equal(resolutions, resolveCount); await untouched(fake);
    const unavailable = createFastqTailCoordinator({ resolver: createEnaRepairReference({ list: async () => [] }) });
    const forged = await fixture('forged-reference');
    await reject(forged, { trusted: true, reference, officialReference: reference }, 'ENA_REPAIR_UNAVAILABLE', unavailable); await untouched(forged);
    for (const suffix of ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json']) {
      const item = await fixture('sidecar-' + cases), before = resolutions, network = requests;
      await fs.writeFile(item.filename + suffix, 'original-state');
      await reject(item, {}, 'TAIL_ORIGINAL_ENGINE_REQUIRED'); assert.equal(resolutions, before); assert.equal(requests, network);
      assert.equal(await fs.readFile(item.filename + suffix, 'utf8'), 'original-state'); await untouched(item);
    }
    const budget = await fixture('budget'), network = requests;
    await reject(budget, { maxTotalBytes: bytes.length - 1 }, 'TAIL_DIAGNOSIS_BUDGET'); assert.equal(requests, network); await untouched(budget);
    const weak = await fixture('weak'); etag = 'W/"fixed-v1"';
    await reject(weak, {}, 'REPAIR_SOURCE_UNSAFE'); etag = '"fixed-v1"'; await untouched(weak);
    for (const fixed of [{ size: bytes.length, url: 'http://wrong/', etag: '"v"' }, { size: bytes.length + 1, etag: '"v"' },
      { size: bytes.length, etag: 'W/"v"' }]) {
      const item = await fixture('shape-' + cases);
      const adapter = createFastqTailCoordinator({ resolver, probe: async url => ({ url, ...fixed }), experiment: async () => { throw Error('must not run'); } });
      await reject(item, {}, 'REPAIR_SOURCE_UNSAFE', adapter); await untouched(item);
    }
    // Wrong independent MD5 can produce retained evidence, never success/task completion.
    const wrong = await fixture('wrong-md5');
    const wrongRef = createFastqTailCoordinator({ resolver: { resolve: async (...args) => {
      const value = await resolver.resolve(...args); return { ...value, reference: { ...reference, expectedMd5: '0'.repeat(32) } };
    } } });
    await reject(wrong, {}, 'REPAIR_FINAL_MD5_MISMATCH', wrongRef);
    assert.deepEqual(await fs.readFile(wrong.filename), prefix); await absent(wrong.statePath); await absent(wrong.filename + '.lock');
    // Range API end is EXCLUSIVE; only the real wire header is inclusive.
    assert.equal(validateRepairHeaders({ start: 2, end: 5, size: 10, etag: '"v"', maxBytes: 3 },
      { status: 206, headers: { etag: '"v"', 'content-range': 'bytes 2-4/10' } }), 3);
    assert.throws(() => validateRepairHeaders({ start: 2, end: 5, size: 10, etag: '"v"', maxBytes: 3 },
      { status: 206, headers: { etag: '"v"', 'content-range': 'bytes 2-5/10' } }), { code: 'REPAIR_RANGE_UNSAFE' }); cases++;
    for (const stage of ['resolver', 'probe', 'control']) {
      const item = await fixture('timeout-' + stage); let signal, settled = false;
      const noncooperative = async options => { signal = options.signal; await delay(100); settled = true; return {}; };
      const factory = createFastqTailCoordinator({ resolver: stage === 'resolver' ? { resolve: (_, options) => noncooperative(options) } : resolver,
        probe: stage === 'probe' ? (_, __, options) => noncooperative(options) : probeRepairSource });
      await reject(item, { maxDurationMs: 30, ...(stage === 'control' ? { checkControl: noncooperative } : {}) }, 'REPAIR_TIME_BUDGET_EXCEEDED', factory);
      assert.equal(signal.aborted, true); assert.equal(settled, false); await delay(110); assert(settled); await untouched(item);
    }
    const aborted = await fixture('abort'), ac = new AbortController();
    await reject(aborted, { signal: ac.signal, checkControl: async ({ phase }) => { if (phase === 'probe') ac.abort(); } }, 'ABORT_ERR'); await untouched(aborted);
    const replaced = await fixture('replace'); let changed = false;
    await reject(replaced, { checkControl: async ({ phase }) => {
      if (phase === 'probe' && !changed) {
        changed = true; const retained = replaced.filename + '.retained';
        assert.equal(path.dirname(retained), path.dirname(replaced.filename));
        await fs.rename(replaced.filename, retained); await fs.copyFile(retained, replaced.filename);
      }
    } }, 'FASTQ_SOURCE_CHANGED'); assert(changed); await untouched(replaced);
    const exists = await fixture('existing'); await fs.writeFile(exists.candidatePath, 'do-not-overwrite');
    const before = resolutions; await reject(exists, {}, 'EEXIST'); assert.equal(resolutions, before);
    assert.equal(await fs.readFile(exists.candidatePath, 'utf8'), 'do-not-overwrite');
    // An injected noncooperative experiment cannot be force-killed: await cleanup,
    // retain failure, and NEVER accept its late success. No hard cleanup deadline claim.
    const cleanup = await fixture('cleanup'); let entered = false, cleaned = false;
    const slow = createFastqTailCoordinator({ resolver, experiment: async ({ signal }) => {
      entered = true; await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      await delay(30); cleaned = true; return { status: 'candidate-evidence-recorded', published: false, authorization: false };
    } });
    await reject(cleanup, { maxDurationMs: 150 }, 'REPAIR_TIME_BUDGET_EXCEEDED', slow);
    assert(entered && cleaned); await untouched(cleanup);
    assert.equal(listCalls, resolutions); // all trusted adapter calls use the independent list
    console.log(`FASTQ_TAIL_COORDINATOR_OK ${cases} cases; real HEAD/range/candidate/state; independent strict list + verifyFile mismatch; original preserved; no tasks/publish/authorization`);
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    const resolved = await fs.realpath(root); assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert(path.basename(resolved).startsWith('biodl-tail-coordinator-')); await fs.rm(resolved, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
