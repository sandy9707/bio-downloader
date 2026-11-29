'use strict';
const assert = require('assert/strict');
const { createCncbPage } = require('../src/main/cncb-source');
(async () => {
  let now = 100000, calls = 0, active = 0, peak = 0, unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const page = createCncbPage(async url => {
    calls++; active++; peak = Math.max(peak, active);
    try {
      if (url.endsWith('project')) await gate;
      if (url.endsWith('run')) throw Object.assign(Error('503'), { response: { status: 503, headers: { 'retry-after': '2' } } });
      return { status: 200, data: '<html>fixture</html>' };
    } finally { active--; }
  }, { now: () => now });
  const project = page('https://ngdc.cncb.ac.cn/gsa/search?searchTerm=project');
  const run = page('https://ngdc.cncb.ac.cn/gsa/search?searchTerm=run');
  const rejectedRun = assert.rejects(run, error => error.response.status === 503);
  await Promise.resolve(); assert.equal(calls, 1); unblock();
  assert.equal(await project, '<html>fixture</html>'); await rejectedRun;
  assert.equal(peak, 1);
  await assert.rejects(page('https://ngdc.cncb.ac.cn/gsa/search?searchTerm=sample'), error => error.response.status === 503);
  assert.equal(calls, 2, 'different callers must not bypass shared cooldown');
  now = 102000; await page('https://ngdc.cncb.ac.cn/gsa/search?searchTerm=sample'); assert.equal(calls, 3);
  const { createCncbSource } = require('../src/main/cncb-source');
  const { createAccessionResolver } = require('../src/main/accession-metadata');
  const { load } = require('cheerio');
  for (const first of ['project', 'run']) for (const status of [429, 503]) {
    let clock = 100000, received = 0;
    const shared = createCncbPage(async () => {
      received++;
      throw Object.assign(Error('fixture throttle'), { response: { status, headers: { 'retry-after': '2' } } });
    }, { now: () => clock });
    const discover = createCncbSource(() => { throw Error('unshared file GET'); }, load, { page: shared });
    const resolve = createAccessionResolver(() => { throw Error('unshared metadata GET'); }, load,
      async () => { await new Promise(resolve => setImmediate(resolve)); return {complete:true, runs:['SRR1'], count:1, metadataSource:'ncbi'}; }, { page: shared });
    const projectCall = async () => {
      const result = await resolve('PRJNA1');
      assert.equal(result.evidence[0].state, 'rate_limited'); assert.equal(result.evidence[0].status, status);
      assert.deepEqual(result.runs, ['SRR1']);
    };
    const runCall = async () => { const result = await discover('SRR1'); assert.equal(result.state, 'rate_limited'); assert.equal(result.status, status); };
    const initial = first === 'project' ? projectCall : runCall, other = first === 'project' ? runCall : projectCall;
    await initial(); await other(); assert.equal(received, 1);
    clock = 101999; await other(); assert.equal(received, 1);
    clock = 102000; await other(); assert.equal(received, 2);
  }
  console.log('CNCB_SHARED_PAGE_OK: project/run callers serialize and share exact cooldown deadline (offline).');
})().catch(error => { console.error(error); process.exitCode = 1; });
