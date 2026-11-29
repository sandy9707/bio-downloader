'use strict';
// Synthetic tiny gzip + actual fixed-ETag IPv4 loopback only. Never public data.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), { constants } = require('node:fs');
const path = require('node:path'), os = require('node:os'), http = require('node:http');
const zlib = require('node:zlib'), crypto = require('node:crypto');
const { runTailExperiment } = require('../src/main/fastq-tail-experiment');
const { store } = require('../src/main/fastq-tail-candidate-state');
(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-tail-experiment-'));
  const raw = Buffer.from('@read\nACGT\n+\n!!!!\n'), bytes = zlib.gzipSync(raw), prefix = bytes.subarray(0, bytes.length - 5);
  const reference = { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') };
  let requests = 0, served = 0, cases = 0;
  const server = http.createServer((req, res) => {
    requests++;
    assert.equal(req.headers['if-match'], '"fixed-v1"');
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || ''); assert(match);
    const start = Number(match[1]), end = Number(match[2]); assert(end < bytes.length && start <= end);
    served += end - start + 1;
    res.writeHead(206, { etag: '"fixed-v1"', 'content-range': `bytes ${start}-${end}/${bytes.length}`, 'content-length': end - start + 1 });
    res.end(bytes.subarray(start, end + 1));
  });
  async function absent(file) { await assert.rejects(fs.lstat(file), { code: 'ENOENT' }); }
  async function fixture(name) {
    const dir = path.join(root, name); await fs.mkdir(dir);
    const options = { filename: path.join(dir, 'short.gz'), candidatePath: path.join(dir, 'candidate.gz'),
      statePath: path.join(dir, 'state.json'), reference: { ...reference },
      sourceUrl: `http://127.0.0.1:${server.address().port}/fixed`, etag: '"fixed-v1"',
      maxTotalBytes: bytes.length, maxUncompressedBytes: raw.length * 2, maxDurationMs: 5000 };
    await fs.writeFile(options.filename, prefix); return options;
  }
  async function preserved(item, candidate = true) {
    assert.deepEqual(await fs.readFile(item.filename), prefix);
    if (candidate) assert.deepEqual(await fs.readFile(item.candidatePath), bytes);
    await absent(item.filename + '.lock');
  }
  async function reject(item, overrides, code, phase) {
    let observed;
    await assert.rejects(runTailExperiment({ ...item, ...overrides }), error => {
      observed = error; if (code) assert.equal(error.code, code);
      assert.equal(error.tailExperiment.published, false); assert.equal(error.tailExperiment.authorization, false);
      assert.equal(error.tailExperiment.status, 'failed-retained');
      if (phase) assert.equal(error.tailExperiment.phase, phase);
      return true;
    }); cases++; return observed;
  }
  const originalOpen = fs.open;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const good = await fixture('good'), before = served;
    const result = await runTailExperiment(good);
    assert.equal(result.status, 'candidate-evidence-recorded'); assert.equal(result.published, false); assert.equal(result.authorization, false);
    assert.equal(result.transaction.atomic, false); assert.equal(result.transaction.unlockedGap, true);
    assert.equal(result.budget.fetchedBytes, bytes.length); assert.equal(served - before, bytes.length);
    assert.equal(result.budget.decodedBytes, raw.length * 2);
    assert.equal(result.state.evidence.verification.gzip, 'passed');
    assert.equal(result.state.evidence.verification.actualMd5, reference.expectedMd5);
    assert.deepEqual(result.candidate.originalIdentity, result.state.evidence.original);
    assert.deepEqual(result.candidate.candidateIdentity, result.state.evidence.candidate);
    await preserved(good); cases++;
    // Same independent reference is snapshotted, not read again from mutable input.
    const snapshot = await fixture('reference-snapshot');
    await runTailExperiment({ ...snapshot, checkControl: async ({ phase }) => {
      if (phase === 'between-phases') snapshot.reference.expectedMd5 = '0'.repeat(32);
    } }); await preserved(snapshot); cases++;
    for (const md5 of [new String(reference.expectedMd5), {toString(){throw Error('must not coerce caller object');}}]) {
      const invalid = await fixture('nonprimitive-md5-'+cases), beforeRequests=requests;
      await assert.rejects(runTailExperiment({...invalid,reference:{...reference,expectedMd5:md5}}),{code:'TAIL_DIAGNOSIS_INVALID'});
      assert.equal(requests,beforeRequests);await preserved(invalid,false);await absent(invalid.candidatePath);await absent(invalid.statePath);cases++;
    }
    for (const suffix of ['.aria2', '.st', '.biodl-part', '.biodl-journal', '.biodl.json']) {
      const item = await fixture('resume-' + suffix), state = item.filename + suffix;
      await fs.writeFile(state, 'engine-state'); const count = requests;
      await reject(item, {}, 'TAIL_ORIGINAL_ENGINE_REQUIRED', 'candidate'); assert.equal(requests, count);
      assert.equal(await fs.readFile(state, 'utf8'), 'engine-state'); await absent(item.candidatePath); await preserved(item, false);
    }
    const network = await fixture('network-budget'), count = requests;
    await reject(network, { maxTotalBytes: bytes.length - 1 }, 'TAIL_DIAGNOSIS_BUDGET', 'candidate');
    assert.equal(requests, count); await preserved(network, false);
    const aborted = await fixture('abort-gap'), ac = new AbortController();
    await reject(aborted, { signal: ac.signal, checkControl: async ({ phase }) => {
      if (phase === 'between-phases') { await absent(aborted.filename + '.lock'); ac.abort(); }
    } }, 'ABORT_ERR', 'between-phases'); await preserved(aborted); await absent(aborted.statePath);
    // Both phases share the same deadline; state cannot get a fresh 500ms.
    const deadline = await fixture('deadline'); let delayed = false;
    const started = performance.now();
    await reject(deadline, { maxDurationMs: 500, checkControl: async ({ phase }) => {
      if (phase === 'between-phases') await new Promise(resolve => setTimeout(resolve, 350));
      if (phase === 'state' && !delayed) { delayed = true; await new Promise(resolve => setTimeout(resolve, 200)); }
    } }, 'REPAIR_TIME_BUDGET_EXCEEDED');
    assert(delayed); assert(performance.now() - started < 1500); await preserved(deadline); await absent(deadline.statePath);
    for (const allowance of [raw.length, raw.length * 2 - 1]) {
      const item = await fixture('decoded-' + allowance);
      await reject(item, { maxUncompressedBytes: allowance }, undefined, allowance === raw.length ? 'between-phases' : 'state');
      await preserved(item); await absent(item.statePath);
    }
    for (const key of ['filename', 'candidatePath']) {
      const item = await fixture('replace-' + key); let replaced = false, stateOpened = false;
      fs.open = async function (file, ...args) {
        if (file === item[key] && replaced) stateOpened = true;
        return originalOpen.call(fs, file, ...args);
      };
      try {
        await reject(item, { checkControl: async ({ phase }) => {
          if (phase === 'between-phases') {
            await absent(item.filename + '.lock');
            const retained = item[key] + '.retained'; assert.equal(path.dirname(retained), path.dirname(item[key]));
            await fs.rename(item[key], retained); await fs.copyFile(retained, item[key]); replaced = true;
          }
        } }, 'FASTQ_SOURCE_CHANGED', 'state');
      } finally { fs.open = originalOpen; }
      assert(replaced); assert.equal(stateOpened, false, 'replacement rejected before opening replaced source/candidate');
      await preserved(item); await absent(item.statePath);
    }
    for (const fault of ['file-sync', 'dir-sync', 'primary-cleanup']) {
      const item = await fixture(fault); let injected = false;
      fs.open = async function (file, flags, ...args) {
        const handle = await originalOpen.call(fs, file, flags, ...args);
        if ((file === item.statePath && (flags & constants.O_WRONLY)) ||
            (fault === 'dir-sync' && file === path.dirname(item.statePath) && (flags & constants.O_DIRECTORY))) {
          if (fault !== 'dir-sync' || file !== item.statePath) handle.sync = async () => {
            injected = true; throw Object.assign(Error('injected fsync primary'), { code: 'ENOSPC' });
          };
          if (fault === 'primary-cleanup') {
            const close = handle.close.bind(handle); handle.close = async () => { await close(); throw Object.assign(Error('injected cleanup'), { code: 'EIO' }); };
          }
        }
        return handle;
      };
      let error;
      try { error = await reject(item, {}, 'ENOSPC', 'state'); } finally { fs.open = originalOpen; }
      assert(injected); if (fault === 'primary-cleanup') assert.equal(error.cleanupErrors[0].code, 'EIO');
      assert.equal(error.tailCandidateState.status, 'unknown-retained');
      assert.equal(error.tailExperiment.candidateStatus, 'verified-before-gap');
      assert((await fs.stat(item.statePath)).isFile()); await preserved(item);
    }
    // Existing state capture/read remain strict about malformed optional bindings.
    const binding = { original: result.candidate.originalIdentity, candidate: result.candidate.candidateIdentity };
    for (const malformed of [{ original: {}, candidate: binding.candidate },
      { ...binding, original: { ...binding.original, ino: NaN } }, { ...binding, extra: 1 }]) {
      await assert.rejects(store.capture({ ...good, expectedIdentities: malformed }), { code: 'TAIL_STATE_INVALID' });
      await assert.rejects(store.read({ ...good, expectedIdentities: malformed }), { code: 'TAIL_STATE_INVALID' }); cases++;
    }
    await assert.rejects(store.read({ ...good, expectedIdentities: { ...binding, candidate: { ...binding.candidate, ino: binding.candidate.ino + 1 } } }), { code: 'FASTQ_SOURCE_CHANGED' }); cases++;
    console.log(`FASTQ_TAIL_EXPERIMENT_OK ${cases} cases; loopback fixed ETag only; shared deadline/network/decoded budgets, independent locks+explicit gap, bound identities, retained failures; no publish/adoption`);
  } finally {
    fs.open = originalOpen;
    await new Promise(resolve => server.close(resolve));
    const resolved = await fs.realpath(root); assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert(path.basename(resolved).startsWith('biodl-tail-experiment-')); await fs.rm(resolved, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
