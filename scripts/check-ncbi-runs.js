'use strict';
const assert = require('assert/strict');
const { createNcbiRunResolver } = require('../src/main/ncbi-runs');
function fixture(total = 205, mode = '') {
  const calls = [];
  const get = async (url, options) => {
    const u = new URL(url); calls.push(u);
    assert.equal(options.proxy, false);
    if (mode === '429') throw Object.assign(new Error('HTTP 429 Retry-After: 60'), { status: 429 });
    if (u.pathname.endsWith('esearch.fcgi')) {
      const start = Number(u.searchParams.get('retstart')), size = Number(u.searchParams.get('retmax'));
      let ids = Array.from({ length: Math.min(size, total - start) }, (_, i) => String(start + i + 1));
      if (mode === 'repeat' && start) ids[0] = '1';
      if (mode === 'short' && start) ids.pop();
      return { data: { esearchresult: { count: String(mode === 'changed' && start ? total + 1 : total), retstart: String(start), idlist: ids } } };
    }
    const ids = u.searchParams.get('id').split(',');
    const result = { uids: mode === 'missing' ? ids.slice(1) : ids };
    for (const id of ids) {
      const second = ({malformed:'<Run acc="BAD"/>',truncated:'<Run acc="SRR9"',duplicate:`<Run acc="SRR${id}"/>`})[mode] || `<Run acc='ERR${id}'/>`;
      result[id] = { runs: mode === 'norun' ? '' : `<Runs><Run spots="1" acc="SRR${id}"/>${second}</Runs>` };
    }
    return { data: { result } };
  };
  return { calls, resolve: createNcbiRunResolver(get) };
}
(async () => {
  for (const options of [{ pageSize: 0 }, { pageSize: -1 }, { summarySize: 0 }, { summarySize: 51 }]) assert.throws(() => createNcbiRunResolver(async () => {}, options), /分页参数/);
  const f = fixture(); const result = await f.resolve('samn30029129');
  assert.equal(result.recordCount, 205); assert.equal(result.count, 410); assert.equal(result.complete, true);
  assert.deepEqual(f.calls.filter(u => u.pathname.endsWith('esearch.fcgi')).map(u => u.searchParams.get('retstart')), ['0', '200']);
  assert.equal(f.calls.filter(u => u.pathname.endsWith('esummary.fcgi')).length, 5);
  assert.equal(f.calls[0].searchParams.get('term'), 'SAMN30029129[BioSample]');
  const project = fixture(0);
  const empty = await project.resolve('PRJNA727404'); assert.equal(empty.count, 0); assert.equal(empty.complete, true);
  assert.equal(project.calls[0].searchParams.get('term'), 'PRJNA727404[BioProject]');
  for (const invalid of ['SAM1', 'SAMNA1', 'SAMDA1', 'SAME1', 'SAMN1 OR all[filter]']) {
    const f = fixture(0); await assert.rejects(f.resolve(invalid), /无效/); assert.equal(f.calls.length, 0);
  }
  for (const valid of ['SAMEA1', 'SAMD1']) {
    const f = fixture(0); await f.resolve(valid); assert.equal(f.calls[0].searchParams.get('term'), valid + '[BioSample]');
  }
  for (const [mode, pattern] of [['repeat', /重复/], ['short', /截断/], ['changed', /变化/], ['missing', /缺少/], ['norun', /部分/], ['429', /429/]]) {
    await assert.rejects(fixture(205, mode).resolve('SAMN30029129'), pattern);
  }
  for (const [mode, pattern] of [['malformed', /无效/], ['truncated', /截断/], ['duplicate', /重复/]]) await assert.rejects(fixture(1, mode).resolve('SAMN1'), pattern);
  const cancelled = fixture(1), control = new AbortController();
  const pending = cancelled.resolve('SAMN1', control.signal); control.abort();
  await assert.rejects(pending, {name:'AbortError'}); assert.equal(cancelled.calls.length,0);
  await assert.rejects(fixture().resolve('SAMN1 OR all[filter]'), /无效/);
  for (const data of [null, '<html>SecurityCheck</html>', { error: 'rate limited' }, { esearchresult: { count: 'unknown', idlist: [] } }]) {
    await assert.rejects(createNcbiRunResolver(async () => ({ data }))('SAMN30029129'));
  }
  console.log('NCBI complete metadata checks passed: 205 records, 410 runs, pagination and six fail-closed cases (offline).');
})().catch(error => { console.error(error); process.exitCode = 1; });
