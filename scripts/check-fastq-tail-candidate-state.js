'use strict';
// Local synthetic fixtures only. No network, candidate creation or publication.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), zlib = require('node:zlib');
const { store, MAX_JSON_BYTES } = require('../src/main/fastq-tail-candidate-state');
(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-tail-state-'));
  const bytes = zlib.gzipSync(Buffer.from('@read\nACGT\n+\n!!!!\n'));
  const reference = { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') };
  let cases = 0;
  async function fixture(name) {
    const dir = path.join(root, name); await fs.mkdir(dir);
    const options = { filename: path.join(dir, 'short.gz'), candidatePath: path.join(dir, 'candidate.gz'),
      statePath: path.join(dir, 'state.json'), reference, verification: { status: 'verified', token: 'DO-NOT-PERSIST' },
      sourceUrl: 'https://fixture-user:fixture-secret@invalid.example/file?token=DO-NOT-PERSIST' };
    await fs.writeFile(options.filename, bytes.subarray(0, bytes.length - 5)); await fs.writeFile(options.candidatePath, bytes);
    return options;
  }
  async function rejected(promise, code) {
    await assert.rejects(promise, error => {
      if (code) assert.equal(error.code, code);
      assert.equal(error.tailCandidateState?.published, false);
      return true;
    }); cases++;
  }
  async function preserve(options) {
    assert.deepEqual(await fs.readFile(options.filename), bytes.subarray(0, bytes.length - 5));
    assert.deepEqual(await fs.readFile(options.candidatePath), bytes);
  }
  try {
    const good = await fixture('good');
    const captured = await store.capture(good); assert.equal(captured.status, 'candidate-verified-evidence');
    assert.equal(captured.authorization, false); assert.equal(captured.published, false);
    const wire = await fs.readFile(good.statePath, 'utf8');
    assert(!/DO-NOT-PERSIST|invalid.example|password|sourceUrl|token/.test(wire));
    assert.equal((await store.read(good)).evidence.verification.actualMd5, reference.expectedMd5); cases++;
    await assert.rejects(store.capture(good), { code: 'EEXIST' });
    assert.equal(await fs.readFile(good.statePath, 'utf8'), wire); await preserve(good); cases++;
    await assert.rejects(store.read({ ...good, reference: undefined }), { code: 'REPAIR_FINAL_REFERENCE_REQUIRED' }); cases++;
    await rejected(store.read({ ...good, reference: { ...reference, expectedMd5: '0'.repeat(32) } }), 'TAIL_STATE_INVALID');
    const wrong = await fixture('wrong');
    await rejected(store.capture({ ...wrong, reference: { ...reference, expectedMd5: '0'.repeat(32) } }), 'REPAIR_FINAL_MD5_MISMATCH');
    await assert.rejects(fs.stat(wrong.statePath), { code: 'ENOENT' }); await preserve(wrong);
    for (const mutation of ['old-schema', 'md5', 'summary', 'extra-secret', 'truncated', 'duplicate', 'oversized']) {
      const item = await fixture(mutation); await store.capture(item);
      const record = JSON.parse(await fs.readFile(item.statePath, 'utf8'));
      let data;
      if (mutation === 'old-schema') record.schemaVersion = 0;
      if (mutation === 'md5') { record.reference.expectedMd5 = '0'.repeat(32); record.verification.actualMd5 = '0'.repeat(32); }
      if (mutation === 'summary') record.verification.records++;
      if (mutation === 'extra-secret') record.token = 'bad';
      if (mutation === 'truncated') data = '{"schemaVersion":';
      if (mutation === 'duplicate') data = JSON.stringify(record).replace('{', '{"schemaVersion":0,') + '\n';
      if (mutation === 'oversized') data = ' '.repeat(MAX_JSON_BYTES + 1);
      await fs.writeFile(item.statePath, data || JSON.stringify(record) + '\n');
      await rejected(store.read(item), 'TAIL_STATE_INVALID'); await preserve(item);
      assert.equal(await fs.readFile(item.statePath, 'utf8'), data || JSON.stringify(record) + '\n');
    }
    for (const key of ['filename', 'candidatePath']) {
      const item = await fixture('replace-' + key); await store.capture(item);
      const retained = item[key] + '.retained'; assert.equal(path.dirname(retained), path.dirname(item[key]));
      await fs.rename(item[key], retained); await fs.copyFile(retained, item[key]);
      await rejected(store.read(item), 'FASTQ_SOURCE_CHANGED'); await preserve(item);
    }
    for (const key of ['filename', 'candidatePath', 'statePath']) {
      const item = await fixture('symlink-' + key); await store.capture(item);
      const retained = item[key] + '.retained'; assert.equal(path.dirname(retained), path.dirname(item[key]));
      await fs.rename(item[key], retained); await fs.symlink(retained, item[key]);
      await rejected(store.read(item)); assert.equal((await fs.lstat(item[key])).isSymbolicLink(), true);
    }
    const aliases = await fixture('aliases');
    await assert.rejects(store.capture({ ...aliases, statePath: aliases.filename }), { code: 'TAIL_STATE_ALIAS' });
    await preserve(aliases); cases++;
    const hard = await fixture('hard-alias'); const hardState = path.join(path.dirname(hard.filename), 'hard.json');
    await fs.link(hard.filename, hardState); await rejected(store.capture({ ...hard, statePath: hardState }), 'EEXIST'); await preserve(hard);
    const budget = await fixture('budget');
    await assert.rejects(store.capture({ ...budget, maxTotalBytes: bytes.length - 1 }), { code: 'TAIL_DIAGNOSIS_BUDGET' }); cases++;
    await rejected(store.capture({ ...budget, maxUncompressedBytes: 4 })); await preserve(budget);
    const abort = new AbortController(); abort.abort();
    await rejected(store.capture({ ...budget, signal: abort.signal }), 'ABORT_ERR');
    await rejected(store.capture({ ...budget, maxDurationMs: 1, checkControl: async () => { await new Promise(resolve => setTimeout(resolve, 5)); } }), 'REPAIR_TIME_BUDGET_EXCEEDED');
    const originalOpen = fs.open;
    for (const phase of ['file-sync', 'dir-sync', 'close', 'cancel-close', 'source-close-race']) {
      const item = await fixture(phase); let injected = false; const lateAbort = new AbortController();
      fs.open = async function (file, flags, ...args) {
        const handle = await originalOpen.call(fs, file, flags, ...args);
        if (file === item.statePath && (flags & constants.O_WRONLY)) {
          if (phase === 'file-sync') handle.sync = async () => { injected = true; throw Object.assign(Error('injected file sync'), { code: 'EIO' }); };
          if (['close', 'cancel-close', 'source-close-race'].includes(phase)) {
            const close = handle.close.bind(handle); handle.close = async () => {
              await close(); injected = true;
              if (phase === 'close') throw Object.assign(Error('injected close'), { code: 'EIO' });
              if (phase === 'cancel-close') lateAbort.abort();
              if (phase === 'source-close-race') {
                const retained = item.filename + '.retained'; assert.equal(path.dirname(retained), path.dirname(item.filename));
                await fs.rename(item.filename, retained); await fs.copyFile(retained, item.filename);
              }
            };
          }
        }
        if (phase === 'dir-sync' && file === path.dirname(item.statePath) && (flags & constants.O_DIRECTORY))
          handle.sync = async () => { injected = true; throw Object.assign(Error('injected dir sync'), { code: 'EIO' }); };
        return handle;
      };
      try { await rejected(store.capture({ ...item, signal: lateAbort.signal }), phase === 'cancel-close' ? 'ABORT_ERR' : phase === 'source-close-race' ? 'FASTQ_SOURCE_CHANGED' : 'EIO'); }
      finally { fs.open = originalOpen; }
      assert(injected); assert((await fs.stat(item.statePath)).isFile()); await preserve(item);
      // Interrupted durability has no transferable receipt; a later read must
      // independently reverify AND perform file/dir fsync before returning evidence.
      if (phase !== 'source-close-race') assert.equal((await store.read(item)).authorization, false);
    }
    const primary = await fixture('primary-cleanup'); let cleanupInjected = false;
    fs.open = async function (file, flags, ...args) {
      const handle = await originalOpen.call(fs, file, flags, ...args);
      if (file === primary.statePath && (flags & constants.O_WRONLY)) {
        handle.sync = async () => { throw Object.assign(Error('primary sync'), { code: 'ENOSPC' }); };
        const close = handle.close.bind(handle); handle.close = async () => {
          await close(); cleanupInjected = true; throw Object.assign(Error('secondary close'), { code: 'EIO' });
        };
      }
      return handle;
    };
    try {
      await assert.rejects(store.capture(primary), error => {
        assert.equal(error.code, 'ENOSPC'); assert.equal(error.cleanupErrors[0].code, 'EIO'); return true;
      }); cases++;
    } finally { fs.open = originalOpen; }
    assert(cleanupInjected); await preserve(primary);
    const forged = await fixture('forged-summary'); await store.capture(forged);
    const otherBytes = zlib.gzipSync(Buffer.from('@read\nTGCA\n+\n!!!!\n'));
    assert.equal(otherBytes.length, bytes.length); await fs.writeFile(forged.candidatePath, otherBytes);
    const forgedRecord = JSON.parse(await fs.readFile(forged.statePath, 'utf8'));
    const forgedStat = await fs.stat(forged.candidatePath);
    for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) forgedRecord.candidate[key] = forgedStat[key];
    // Even editing the identity to match cannot bypass the trusted official MD5.
    await fs.writeFile(forged.statePath, JSON.stringify(forgedRecord) + '\n');
    await rejected(store.read(forged), 'REPAIR_FINAL_MD5_MISMATCH');
    forgedRecord.reference.expectedMd5 = crypto.createHash('md5').update(otherBytes).digest('hex');
    forgedRecord.verification.actualMd5 = forgedRecord.reference.expectedMd5;
    await fs.writeFile(forged.statePath, JSON.stringify(forgedRecord) + '\n');
    await rejected(store.read(forged), 'TAIL_STATE_INVALID');
    const tamper = await fixture('content-tamper'); await store.capture(tamper);
    const changed = Buffer.from(bytes); changed[12] ^= 1; await fs.writeFile(tamper.candidatePath, changed);
    await rejected(store.read(tamper), 'FASTQ_SOURCE_CHANGED');
    const fifo = await fixture('fifo'); await store.capture(fifo);
    // A directory is rejected before reading; safe opens also use O_NONBLOCK
    // for FIFO/device swap races. Avoid spawning external fixture commands.
    const saved = fifo.statePath + '.saved'; assert.equal(path.dirname(saved), path.dirname(fifo.statePath));
    await fs.rename(fifo.statePath, saved); await fs.mkdir(fifo.statePath); await rejected(store.read(fifo), 'TAIL_STATE_INVALID');
    console.log(`FASTQ_TAIL_CANDIDATE_STATE_OK ${cases} cases: durable exclusive evidence, trusted-reference comparison, safe full revalidation, identity fences, fail-closed retained failures; no publication/network`);
  } finally {
    const resolved = await fs.realpath(root); assert.equal(path.dirname(resolved), await fs.realpath(os.tmpdir()));
    assert(path.basename(resolved).startsWith('biodl-tail-state-')); await fs.rm(resolved, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
