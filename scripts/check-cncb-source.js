'use strict';
const assert = require('assert/strict');
const { createCncbSource, officialFile } = require('../src/main/cncb-source');
const load = require('cheerio').load;
const run = 'SRR20710520';
const search = `https://ngdc.cncb.ac.cn/gsa/search?searchTerm=${run}`;
const detail = `https://ngdc.cncb.ac.cn/gsa/browse/insdc/SRA1465176/${run}`;
const file = `https://download2.cncb.ac.cn/INSDC5/SRA/20/SRR20710/${run}//${run}.sra`;
function fixture(mode = '') {
  const calls = [];
  const resolve = createCncbSource(async (url, options) => {
    calls.push({ url, options }); assert.equal(options.proxy, false); assert.equal(options.maxRedirects, 0);
    if (mode === '503') throw Object.assign(new Error('HTTP 503'), { response: { status: 503, headers: { 'retry-after': '60' } } });
    if (mode === 'challenge') return { data: '<title>SecurityCheck</title>', status: 200 };
    if (url === search) return { data: mode === 'empty' ? '<html>No results</html>' : `<a href="${detail}">run</a>`, status: 200 };
    assert.equal(url, detail); assert.equal(options.headers.Referer, search);
    return { data: `<a href="${file}">download</a>${mode === 'ambiguous' ? `<a href="${file.replace('INSDC5', 'INSDC6')}">other</a>` : ''}`, status: 200 };
  }, load);
  return { calls, resolve };
}
(async () => {
  const f = fixture(); const result = await f.resolve(run);
  assert.equal(result.url, file); assert.equal(result.state, 'official_file_link'); assert.equal(f.calls.length, 2);
  for (const [mode, state] of [['challenge', 'verification_required'], ['empty', 'no_exact_run_link'], ['ambiguous', 'ambiguous_files'], ['503', 'rate_limited']]) {
    const f = fixture(mode); const result = await f.resolve(run); assert.equal(result.state, state); assert.equal(result.url, undefined);
    if (mode === '503') { assert.equal(f.calls.length, 1); assert.equal(result.retryAfter, '60'); }
  }
  let clock = 100000, limitedCalls = 0;
  const cooled = createCncbSource(async () => { limitedCalls++; throw Object.assign(new Error('429'), { response: { status: 429, headers: { 'retry-after': '60' } } }); }, load, { now: () => clock });
  await Promise.all([cooled(run), cooled('SRR2'), cooled('SRR3')]);
  assert.equal(limitedCalls, 1, 'queued Run discovery must respect shared cooldown');
  clock += 59000; assert.equal((await cooled(run)).state, 'rate_limited'); assert.equal(limitedCalls, 1);
  clock += 1001; await cooled(run); assert.equal(limitedCalls, 2, 'requests resume after cooldown');
  for (const header of [new Date(200000 + 30000).toUTCString(), undefined, 'invalid', '-1', '1.5', '2026-11-08', '1' + '0'.repeat(305), '1' + '0'.repeat(308)]) {
    let time = 200000, calls = 0;
    const expectedDelay = header?.includes('GMT') ? 30000 : 60000;
    const resolver = createCncbSource(async () => { calls++; throw Object.assign(new Error('503'), { response: { status: 503, headers: { 'retry-after': header } } }); }, load, { now: () => time });
    assert.equal((await resolver(run)).state, 'rate_limited');
    time += expectedDelay - 1;
    await resolver(run); await resolver('SRR2');
    assert.equal(calls, 1, 'cooldown calls must not extend or bypass deadline');
    time += 1; await resolver(run); assert.equal(calls, 2, 'date/default cooldown expires exactly');
  }
  let stored = 0, persistentCalls = 0, time = 100000;
  const store = { read: scope => { assert.equal(scope, 'discovery'); return stored; }, extend: (scope, deadline) => { assert.equal(scope, 'discovery'); return stored = Math.max(stored, deadline); } };
  const limitedGet = async () => { persistentCalls++; throw Object.assign(Error('503'), { response: { status: 503, headers: { 'retry-after': '2' } } }); };
  await createCncbSource(limitedGet, load, { store, now: () => time })(run);
  const restored = createCncbSource(limitedGet, load, { store, now: () => time });
  assert.equal((await restored(run)).state, 'rate_limited'); assert.equal(persistentCalls, 1);
  time = 102000; await restored(run); assert.equal(persistentCalls, 2);
  const localFailure = Object.assign(Error('bad local state'), { code: 'CNCB_COOLDOWN_STORE' });
  const broken = createCncbSource(limitedGet, load, { store: { read: () => { throw localFailure; } } });
  assert.equal((await broken(run)).state, 'local_cooldown_unavailable'); assert.equal(persistentCalls, 2);
  const writeBroken = createCncbSource(limitedGet, load, { store: { read: () => 0, extend: () => { throw localFailure; } } });
  assert.equal((await writeBroken(run)).state, 'local_cooldown_unavailable');
  assert.equal((await writeBroken(run)).state, 'local_cooldown_unavailable'); assert.equal(persistentCalls, 3);
  assert(officialFile(file, run));
  for (const bad of [file.replace('https:', 'http:'), file.replace('cncb.ac.cn', 'evil.example'), file + '?x=1', file.replace(run + '.sra', 'SRR999.sra'), file.replace('https://', 'https://user:pass@')]) assert.equal(officialFile(bad, run), false, bad);
  await assert.rejects(f.resolve('SRR1/../../evil'), /无效/);
  console.log('CNCB official discovery passed: actual Referer, double slash, source identity, challenge/rate limit/ambiguity (offline).');
})().catch(error => { console.error(error); process.exitCode = 1; });
