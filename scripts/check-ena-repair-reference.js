'use strict';
const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');

// Entire suite is injected/offline; even accidental networking must fail.
let networkCalls = 0;
const restorers = [];
function deny(object, key) {
  const original = object[key];
  object[key] = () => { networkCalls++; throw new Error('Network forbidden in reference unit tests'); };
  restorers.push(() => { object[key] = original; });
}
for (const name of ['node:http', 'node:https']) {
  const transport = require(name);
  deny(transport, 'request'); deny(transport, 'get');
}
deny(require('node:net'), 'connect');
deny(require('node:net'), 'createConnection');
deny(require('node:net').Socket.prototype, 'connect');
deny(require('node:dns'), 'lookup');
if (globalThis.fetch) deny(globalThis, 'fetch');

const { createEnaRepairReference } = require('../src/main/ena-repair-reference');
const { parseEnaReport, createEnaResolver } = require('../src/main/download-integrity');
const run = 'SRR31022532';
const key = `ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/${run}/${run}_1.fastq.gz`;
const url = `https://${key}`;
const hash = 'a'.repeat(32);
const row = () => ({ url, size: 1234, md5: hash });
const request = { url };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const code = async (promise, expected) => {
  await assert.rejects(promise, error => {
    assert.equal(error.code, expected);
    assert.equal(error.cause, undefined);
    assert.deepEqual(Object.keys(error), ['code']);
    assert.ok(!JSON.stringify(error).includes(key));
    assert.ok(!error.message.includes('private-fixture'));
    return true;
  });
};
const unavailable = async rows => code(createEnaRepairReference({ list: async () => rows }).resolve(request), 'ENA_REPAIR_UNAVAILABLE');

(async () => {
  assert.throws(() => createEnaRepairReference(), TypeError);
  for (const timeoutMs of [0, -1, 10001, Infinity, '10', 1.1]) assert.throws(() => createEnaRepairReference({ list() {}, timeoutMs }), TypeError);
  let calls = 0;
  const rows = [row()];
  const resolver = createEnaRepairReference({ list: async (accession, options) => {
    calls++;
    assert.equal(accession, run);
    assert.equal(options.refresh, true);
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(Object.keys(options).sort(), ['refresh', 'signal']);
    return rows;
  } });
  const malicious = {
    url: url.replace('https:', 'ftp:'), run: 'ERR999999', accession: 'ERR999999',
    trusted: true, size: 999, md5: 'b'.repeat(32),
    reference: { expectedSize: 999, expectedMd5: 'b'.repeat(32), trusted: true }
  };
  for (const field of ['paths', 'token']) Object.defineProperty(malicious, field, { get() { throw new Error('must not read renderer secrets'); } });
  const result = await resolver.resolve(malicious);
  assert.equal(calls, 1);
  assert.deepEqual(result.reference, { expectedSize: 1234, expectedMd5: hash, required: true, gzip: true });
  assert.equal(result.sourceURL, url);
  assert.deepEqual(result.sourceIdentity, { run, key });
  assert.equal(result.provenance.kind, 'injected-official-resolver');
  assert.match(result.provenance.freshness, /cache-or-inflight/);
  for (const object of [resolver, result, result.reference, result.sourceIdentity, result.provenance]) assert.ok(Object.isFrozen(object));
  rows[0].size = 999; rows[0].md5 = 'b'.repeat(32); rows[0].url = 'https://private-fixture.invalid';
  rows[0] = row();
  assert.equal(result.reference.expectedSize, 1234);
  assert.equal(result.reference.expectedMd5, hash);
  assert.equal(result.sourceURL, url);

  const invalidURLs = [undefined, null, {}, new String(url), key, url + '?', url + '?token=private-fixture', url + '#',
    url.replace('https:', 'file:'), url.replace('ftp.sra.ebi.ac.uk', 'mirror.invalid'),
    url.replace('ftp.sra.ebi.ac.uk', 'ftp.sra.ebi.ac.uk.evil.invalid'),
    url.replace('ftp.sra.ebi.ac.uk', 'u:p@ftp.sra.ebi.ac.uk'),
    url.replace('ftp.sra.ebi.ac.uk', 'ftp.sra.ebi.ac.uk:443'),
    url.replace('https:', 'http:').replace('ftp.sra.ebi.ac.uk', 'ftp.sra.ebi.ac.uk:80'),
    url.replace('https:', 'ftp:').replace('ftp.sra.ebi.ac.uk', 'ftp.sra.ebi.ac.uk:21'),
    url.replace('/032/', '/./032/'), url.replace('/032/', '/a/../032/'), url.replace('/032/', '//032/'),
    url.replace('/032/', '/%30%33%32/'), url.replace('_1.fastq.gz', '.sra'),
    url.replace(`${run}_1`, 'SRR999999_1'), ' ' + url, url + '\n'];
  const before = calls;
  for (const invalid of invalidURLs) await code(resolver.resolve({ url: invalid }), 'ENA_REPAIR_INPUT');
  assert.equal(calls, before);
  for (const scheme of ['http:', 'https:', 'ftp:']) {
    const transportURL = url.replace('https:', scheme);
    const accepted = await createEnaRepairReference({ list: async () => [{ ...row(), url: transportURL }] }).resolve({ url: transportURL });
    assert.equal(accepted.sourceURL, url);
  }
  for (const invalid of invalidURLs) await unavailable([{ ...row(), url: invalid }]);
  await unavailable([{ ...row(), url: url.replaceAll(run, 'SRR31022533') }]);
  await unavailable([{ ...row(), url: url.replace('/032/', '/033/') }]);
  await unavailable([]);
  await unavailable(null);
  await unavailable([row(), row()]);
  await unavailable([row(), { ...row(), md5: 'b'.repeat(32) }]);
  await unavailable([row(), { ...row(), size: 0 }]);
  await unavailable(Array(1025).fill(row()));
  for (const size of [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, '1234', new Number(1234), { valueOf() { throw new Error('private-fixture'); } }]) await unavailable([{ ...row(), size }]);
  for (const md5 of [undefined, null, '', hash.toUpperCase(), ` ${hash}`, new String(hash), { toString() { throw new Error('private-fixture'); } }]) await unavailable([{ ...row(), md5 }]);
  const accessor = row();
  Object.defineProperty(accessor, 'size', { get() { throw new Error('private-fixture'); } });
  await unavailable([accessor]);
  await unavailable([Object.create(row())]);
  await code(createEnaRepairReference({ list() { throw new Error('private-fixture URL and request secrets'); } }).resolve(request), 'ENA_REPAIR_UNAVAILABLE');
  await code(createEnaRepairReference({ list: async () => { throw { rows, secret: 'private-fixture' }; } }).resolve(request), 'ENA_REPAIR_UNAVAILABLE');

  // Existing parser/list integration is still purely injected, not a request.
  const report = { run_accession: run, fastq_ftp: key, fastq_bytes: '1234', fastq_md5: hash };
  assert.equal(parseEnaReport([report])[0].url, `http://${key}`);
  const official = createEnaResolver(async () => [report]);
  assert.equal((await createEnaRepairReference({ list: official.list }).resolve(request)).reference.expectedSize, 1234);
  const missing = createEnaResolver(async () => [{ ...report, fastq_md5: '' }]);
  await code(createEnaRepairReference({ list: missing.list }).resolve(malicious), 'ENA_REPAIR_UNAVAILABLE');

  const already = new AbortController(); already.abort();
  await code(resolver.resolve(request, { signal: already.signal }), 'ENA_REPAIR_CANCELLED');
  const pending = deferred(), started = deferred(), cancel = new AbortController();
  let adapterSignal;
  const cancelled = createEnaRepairReference({ list: (_, options) => { adapterSignal = options.signal; started.resolve(); return pending.promise; } }).resolve(request, { signal: cancel.signal });
  await started.promise; cancel.abort();
  await code(cancelled, 'ENA_REPAIR_CANCELLED');
  assert.equal(adapterSignal.aborted, true);
  pending.resolve([row()]); // Ignored late successful response.
  await Promise.resolve();
  const late = deferred();
  const timed = createEnaRepairReference({ timeoutMs: 10, list: (_, options) => { adapterSignal = options.signal; return late.promise; } }).resolve(request);
  await code(timed, 'ENA_REPAIR_TIMEOUT');
  assert.equal(adapterSignal.aborted, true);
  late.reject(new Error('private-fixture late upstream rejection'));
  await new Promise(resolve => setImmediate(resolve)); // Race observes late rejection; no unhandled rejection.

  // Timer callbacks cannot run during synchronous work: deadline fence must win.
  await code(createEnaRepairReference({ timeoutMs: 5, list: () => {
    const until = performance.now() + 15;
    while (performance.now() < until) { /* deliberate bounded fixture */ }
    return [row()];
  } }).resolve(request), 'ENA_REPAIR_TIMEOUT');
  const lastCancel = new AbortController();
  const cancellingRow = new Proxy(row(), { getOwnPropertyDescriptor(target, property) {
    if (property === 'md5') lastCancel.abort();
    return Reflect.getOwnPropertyDescriptor(target, property);
  } });
  await code(createEnaRepairReference({ list: async () => [cancellingRow] }).resolve(request, { signal: lastCancel.signal }), 'ENA_REPAIR_CANCELLED');
  assert.equal(networkCalls, 0);
  console.log('ENA_REPAIR_REFERENCE_OK: host-only injected list; strict full-key HTTPS snapshot; duplicates/coercion/secrets rejected; cancellation, timeout and late-result fences; no network');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { for (const restore of restorers.reverse()) restore(); });
