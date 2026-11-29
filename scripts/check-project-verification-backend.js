'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createProjectSources } = require('../src/main/project-sources');
const ok = { status: 200, headers: { 'content-length': '128' } };
const runs = Array.from({ length: 12 }, (_, i) => `SRR${i + 1}`);

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { wait, open };
}

test('four global slots across batches, queue time excluded, duplicate input preserved', async () => {
  let active = 0, peak = 0, calls = 0, time = 10;
  const hold = gate();
  const backend = createProjectSources({ clock: () => time, head: async () => {
    ++calls; peak = Math.max(peak, ++active);
    await hold.wait; active--; return ok;
  } });
  const first = backend.check(runs.slice(0, 4), 'aws');
  const second = backend.check([runs[4], runs[4]], 'aws');
  assert.equal(calls, 4); time += 120; hold.open();
  const [firstRows, secondRows] = await Promise.all([first, second]);
  assert.equal(peak, 4); assert.equal(calls, 5);
  assert.deepEqual(firstRows.map(r => r.latencyMs), [120,120,120,120]);
  assert.deepEqual(secondRows.map(r => r.latencyMs), [0,0]);
  assert.equal((await backend.resolve('CRR1', 'aws')).latencyMs, undefined);
});

test('one retry for failed stage only, transient delay included even on terminal error', async () => {
  const files = ['a','b'].map(url => ({url}));
  let time = 0, listCalls = 0; const trace = [];
  const backend = createProjectSources({ clock: () => time, random: () => 0,
    sleep: async ms => { time += ms; }, ena: { list: async () => { listCalls++; return files; } },
    head: async url => { trace.push(url); time += 10; return url === 'b' ? {status:503} : ok; } });
  const r = await backend.resolve('SRR1','ena');
  assert.equal(r.state,'error'); assert.equal(r.latencyMs,280);
  assert.deepEqual(trace,['a','b','b']); assert.equal(listCalls,1);
});

test('transient metadata failure refreshes ENA once and spends entire row retry budget', async () => {
  const listOpts = []; let heads = 0;
  const backend = createProjectSources({ sleep: async () => {}, ena:{ list: async (_, opts) => {
    listOpts.push(opts.refresh); if (!opts.refresh) throw Object.assign(new Error('timeout'),{code:'ETIMEDOUT'});
    return [{url:'a'}]; } }, head:async () => { heads++; return {status:502}; } });
  assert.equal((await backend.resolve('SRR1','ena')).state,'error');
  assert.deepEqual(listOpts,[false,true]); assert.equal(heads,1);
});

test('production ENA cache and transport share the single Project retry budget', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { createEnaResolver } = require('../src/main/download-integrity');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  let requests = 0;
  const axios = { get: async () => { requests++; throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); } };
  const ena = vm.runInNewContext(main.slice(main.indexOf('const enaIntegrity ='), main.indexOf('const eventBus =')) + '\nenaIntegrity', { axios, createEnaResolver });
  const backend = createProjectSources({ ena, sleep: async () => {} });
  assert.equal((await backend.resolve('SRR1', 'ena')).state, 'error');
  assert.equal(requests, 2);
});

test('CNCB cooldown and terminal outcomes are preserved; Retry-After respected', async () => {
  const waits = []; let discoveries=0, heads=0;
  const backend = createProjectSources({ discover:async () => {discoveries++;return {state:'rate_limited'};},
    sleep:async ms => {waits.push(ms);}, head:async () => {heads++;return ok;} });
  const r = await backend.resolve('SRR1','cncb'); assert.equal(r.discovery.state,'rate_limited');
  assert.equal(discoveries,1); assert.equal(heads,0);
  for (const [status, header, expectedCalls] of [[403,null,1],[404,null,1],[429,'5',1],[429,'1',2]]) {
    let n=0;
    const source=createProjectSources({sleep:async ms=>{waits.push(ms);},head:async()=>{n++;return {status,headers:{'retry-after':header}};}});
    await source.resolve('SRR1','aws'); assert.equal(n,expectedCalls);
  }
  assert.deepEqual(waits,[1000]);
});

test('cancel queued, in-flight and backoff groups without starting more requests', async () => {
  let n=0; const hold=gate();
  const backend=createProjectSources({head:async (_, {signal})=>{
    ++n; if(n<=4) await new Promise((_, reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    return ok;
  }});
  const active=backend.check(runs,'aws','active'); const queued=backend.check(runs,'aws','queued');
  backend.cancel('queued'); await assert.rejects(queued,{name:'AbortError'}); assert.equal(n,4);
  backend.cancel('active'); await assert.rejects(active,{name:'AbortError'}); assert.equal(n,4);
  assert.equal((await backend.check(['SRR1'],'aws'))[0].state,'available');
  let attempts=0;
  const second=createProjectSources({head:async()=>{attempts++;return {status:503};},sleep:async (_,__,{signal})=>{
    hold.open(); await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});
  const pending=second.check(['SRR2'],'aws','old'); await hold.wait; second.cancel('old');
  await assert.rejects(pending,{name:'AbortError'}); assert.equal(attempts,1);
});
