'use strict';
require('./hra-test-network-guard.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createProjectSources } = require('../src/main/project-sources');
const root = path.join(__dirname, '..');
const text = file => fs.readFileSync(path.join(root, file), 'utf8');
const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { promise, resolve }; };
(async () => {
  const { mapProjects } = require('../src/main/project-accession');
  const pooled = [{ sample_accession:'SAMN9;SAMN1', study_accession:'PRJNA20', run_accession:'SRR2' },
    { sample_accession:'SAMN1', study_accession:'PRJNA10', run_accession:'SRR1' }];
  const get = (rows, count) => async url => ({ data:url.includes('/count?') ? {count:String(count)} : rows });
  // All six entry forms resolve to the same exact project. Pooled BioSamples
  // still expose all candidates for selection before enumeration.
  const row = {study_accession:'PRJNA10',run_accession:'SRR1',secondary_study_accession:'SRP1',experiment_accession:'SRX1',secondary_sample_accession:'SRS1',sample_accession:'SAMN1'};
  for (const [field, accession] of Object.entries(row)) {
    const projects = await mapProjects(` ${accession.toLowerCase()} `, async url => {
      assert.notEqual(field,'study_accession','an exact BioProject needs no mapping request');
      const target = new URL(url);
      assert.equal(target.searchParams.get('query'),`${field}="${accession}"`);
      return {data:target.pathname.endsWith('/count') ? {count:'1'} : [row]};
    });
    assert.deepEqual(projects,['PRJNA10']);
  }
  assert.deepEqual(await mapProjects('samn1',get(pooled,2)),['PRJNA10','PRJNA20']);
  await assert.rejects(mapProjects('SAMN1',get(pooled,3)),/完整/);
  await assert.rejects(mapProjects('SAMN11',get(pooled,2)),/匹配/);
  await assert.rejects(mapProjects('SRRbad',get([],0)),/有效/);
  let domestic = { state: 'official_file_link', url: 'https://download2.cncb.ac.cn/real.sra' };
  let status = 200, enaError = false, active = 0, peak = 0;
  const probes = [];
  const sources = createProjectSources({ discover: async () => domestic,
    ena: { list: async run => { if (enaError) throw new Error('ENA timeout'); return [{ name: run + '.fastq.gz', url: 'https://ebi.invalid/' + run, md5: 'a'.repeat(32) }]; } },
    head: async (url, options) => { probes.push(url); assert.equal(options.timeout, 8000); active++; peak = Math.max(peak, active); await Promise.resolve(); active--; return { status, headers: { 'content-length': '123' } }; }
  });
  const runs = Array.from({ length: 205 }, (_, i) => `SRR${i + 1}`);
  const rows = await sources.inspect(runs);
  assert.equal(probes.length, 3); assert(rows.every(r => r.checked === 1 && r.total === 205));
  status = 404; assert.equal((await sources.resolve('SRR1', 'aws')).state, 'notfound');
  status = 403; assert.equal((await sources.resolve('SRR1', 'aws')).state, 'unknown');
  domestic = { state: 'verification_required' }; assert.equal((await sources.resolve('SRR1', 'cncb')).state, 'unknown');
  domestic = { state: 'no_exact_run_link' }; assert.equal((await sources.resolve('SRR1', 'cncb')).state, 'notfound');
  domestic = { state: 'query_unavailable' }; assert.equal((await sources.resolve('SRR1', 'cncb')).state, 'error');
  enaError = true; assert.equal((await sources.resolve('SRR1', 'ena')).state, 'error'); enaError = false;
  await assert.rejects(sources.check(runs, 'ena'), /100/);
  await assert.rejects(sources.check(['SRR1'], 'invalid'), /来源/);
  probes.length = 0;
  await assert.rejects(sources.files(['SRR1'], 'cncb'), /不会自动更换来源或文件格式/); assert.equal(probes.length, 0);
  status = 200;
  const checked = await sources.check(runs.slice(0,100), 'aws');
  assert.equal(checked.length, 100); assert(checked.every(r => r.files[0].size === 123)); assert(peak <= 4);
  const main = text('main.js'), handlers = {};
  const context = { ipcMain: { handle: (name, fn) => handlers[name] = fn }, projectSources: sources, AbortController, projectMetadataJobs:new Map(), mapProjects:require('../src/main/project-accession').mapProjects,
    resolveAccessionRuns: async () => ({ runs, count: runs.length, complete: true }) };
  vm.runInNewContext(main.slice(main.indexOf("ipcMain.handle('query-bioproject'"), main.indexOf("ipcMain.handle('query-biosample'")), context);
  probes.length = 0;
  const query = await handlers['query-bioproject']({}, { project: 'prjna1' });
  assert.equal(query.runs.length, 205); assert.equal(probes.length, 0, 'query must return IDs without source IO');
  assert.equal((await handlers['check-project-source']({}, { runs:['SRR1'], source:'aws' }))[0].files[0].source, 'aws');

  function element() { return { value:'', style:{}, children:[], disabled:false, textContent:'', appendChild(c) { this.children.push(c); }, replaceChildren() { this.children=[]; } }; }
  const elements = Object.fromEntries(['bioProjectToolbar','bioProjectSelected','bioProjectPage','bioProjectPrev','bioProjectNext','bioProjectSources','bioProjectChoices','bioProjectInput','bioProjectResult','bioProjectRunsInput','downloadBtn','totalQueueSize'].map(id => [id,element()]));
  elements.bioProjectInput.value = 'PRJNA1';
  const cancels = [];
  const calls = []; let block = null, failRun = null, rowActive = 0, rowPeak = 0, nativeFastq = false, slowAWS, cncbFails = false;
  const rctx = { window: { api: {
    queryBioProject: async () => ({ runs, count: runs.length }),
    cancelProjectCheck: async id => { cancels.push(id); },
    checkProjectSource: async (list, source, checkId) => {
      assert(checkId); calls.push({ list, source, checkId });
      const visible = elements.bioProjectSources.children[0].children[1].children.length;
      assert(visible > 0 && visible <= 8, 'paged Run table already visible before source calls');
      rowActive++; rowPeak = Math.max(rowPeak, rowActive);
      if (source === 'aws' && slowAWS) await slowAWS.promise;
      if (block) await block.promise;
      await Promise.resolve(); rowActive--;
      return list.map(run => (run === failRun || (cncbFails && source === 'cncb')) ? { run, state:'notfound' } : { run, state:'available', latencyMs:source === 'aws' ? 25 : 75, files:[{ name:run, run, url:`https://${source}.invalid/${run}`, source, format:source === 'ena' || (nativeFastq && source === 'cncb') ? 'fastq' : 'sra', size:123 }] });
    }
  } }, document:{ getElementById:id => elements[id], createElement:element },
    BioDownloadSources:{ applyRuns:(target,list) => { target.value=list.join('\n'); return list; } },
    showToast:()=>{}, currentQueue:[], currentDownloadType:'bioproject', tabStates:{bioproject:{queue:[]}}, allocateTransferId:(()=>{let id=100;return ()=>++id;})(), renderQueue:()=>{}, formatBytes:String, setTimeout, Map };
  vm.createContext(rctx);
  for (const file of ['index.html', 'packages/web/index.html']) {
    const html = text(file);
    assert.match(html, /id="bioProjectSources"/);
    assert.doesNotMatch(html, /bioProjectCheckAll|checkAllBioProjectSources|校验全部来源/, `${file}: the project only offers per-source checks`);
  }
  const renderer = text('renderer.js');
  vm.runInContext(renderer.slice(renderer.indexOf('// Source inspection'), renderer.indexOf('// BioSample 查询:')), rctx);
  // Flatten semantic sections only for historical row-index assertions; tag-aware suite checks the actual tags.
  const table = () => ({children:elements.bioProjectSources.children[0].children.flatMap(section=>section.children)});
  const column = index => table().children.at(-1).children[index];
  const tick = () => new Promise(r => setTimeout(r, 0));
  slowAWS = deferred();
  const firstQuery = rctx.queryBioProject();
  for (let n=0;n<80 && !calls.some(c => c.source === 'cncb');n++) await tick();
  assert.deepEqual(calls.slice(0,3).map(c=>c.source),['cncb','aws','ena']);
  // Historical 2026-11-20 expected automatic 205 calls. Superseded 11-21: first-row recommendation only.
  assert.equal(calls.filter(c=>c.source==='cncb').length,1,'CNCB must not scan all Runs while AWS pending');
  assert.equal(column(1).children[2].disabled,false,'CNCB usable before slow first-row probe completes');
  slowAWS.resolve(); slowAWS = null; await firstQuery;
  assert.deepEqual(['cncb','aws','ena'].map(id => calls.filter(call => call.source === id).length), [1,1,1], 'no recommended source gets automatic whole-column checks');
  assert.equal(typeof rctx.checkAllBioProjectSources, 'undefined');
  assert.equal(table().children[0].children[1].children[0].textContent,'推荐');
  assert.equal(column(1).children[1].disabled,false);
  assert.equal(column(1).children[1].textContent,'全部校验');
  await column(1).children[1].onclick();
  assert.equal(calls.filter(c=>c.source==='cncb').length,205,'explicit click verifies the remaining 204');
  assert.match(column(1).children[2].className,/project-first-choice/);
  assert.doesNotMatch(column(2).children[2].className,/project-first-choice/);
  assert.equal(column(2).children.length,3,'unchecked rows have only the column check, without retry');
  assert.equal(rctx.currentQueue.length,0);
  rctx.selectBioProjectRuns('none');
  function toggle(row) { const box=table().children[row].children[0].children[0].children[0];box.checked=!box.checked;box.onchange(); }
  const firstRow = table().children[1];
  const firstCheckbox = firstRow.children[0].children[0].children[0];
  firstCheckbox.click = () => toggle(1);
  rctx.window.getSelection = () => '';
  firstRow.onclick({target:{closest:() => firstCheckbox}});
  assert.equal(firstCheckbox.checked,false,'the label and checkbox use their native toggle only');
  firstRow.onclick({target:{closest:() => null}});
  assert.equal(table().children[1].children[0].children[0].children[0].checked,true,'clicking a data cell selects the Run');
  rctx.turnBioProjectPage(1); toggle(1);rctx.turnBioProjectPage(-1);
  assert.equal(table().children[1].children[0].children[0].children[0].checked,true);
  rctx.adoptBioProjectRuns('cncb');assert.deepEqual(Array.from(rctx.currentQueue,f=>f.name),['SRR1','SRR9']);
  rctx.selectBioProjectRuns('invert'); assert(elements.bioProjectSelected.textContent.includes('203 / 205'));
  for(let n=0;n<27;n++)rctx.turnBioProjectPage(1);
  assert.equal(table().children.length,7); assert.equal(elements.bioProjectNext.disabled,true);
  rctx.selectBioProjectRuns('all'); calls.length=0;failRun='SRR2';rowPeak=0;
  await rctx.checkBioProjectColumn('ena'); assert.equal(calls.length,204);assert.equal(rowPeak,4);
  const originalRows = [...rctx.currentQueue];
  rctx.adoptBioProjectRuns('ena');assert.equal(rctx.currentQueue.length,206);
  assert(originalRows.every(row=>rctx.currentQueue.includes(row)&&row.source==='cncb'&&row.format==='sra'));
  assert.equal(rctx.currentQueue.filter(row=>row.source==='ena'&&row.format==='fastq').length,204);
  rctx.adoptBioProjectRuns('ena');assert.equal(rctx.currentQueue.length,206,'same column does not duplicate rows');
  const oldAdopt=column(3).children[2].onclick;
  block=deferred();const pending=rctx.checkBioProjectColumn('aws');
  rctx.cancelBioProjectCheck();block.resolve();block=null;await pending;
  assert.equal(cancels.at(-1),calls.at(-1).checkId);oldAdopt();assert.equal(rctx.currentQueue.length,206);
  block=deferred();const pending2=rctx.checkBioProjectColumn('aws'); const oldId=calls.at(-1).checkId;
  const blocker=block;block=null;cncbFails=true; const newQuery=rctx.queryBioProject();blocker.resolve();await Promise.all([pending2,newQuery]);
  assert.equal(cancels.at(-1),oldId);assert.notEqual(calls.at(-1).checkId,oldId);
  assert.equal(table().children[0].children[2].children[0].textContent,'推荐','fastest available when CNCB fails');
  assert.equal(elements.bioProjectPage.textContent,'第 1 / 26 页');
  cncbFails=false; nativeFastq=true; calls.length=0;rctx.selectBioProjectRuns('none');
  await column(1).children[1].onclick();
  assert.equal(calls.length,204,'manual source selection verifies every pending run in the chosen column');
  assert(calls.every(call => call.source === 'cncb'), 'manual checking must not trigger another source');
  assert.equal(column(1).children[1].textContent,'来源检查完成');
  assert.equal(column(1).children[1].disabled,true);
  rctx.adoptBioProjectRuns('cncb');
  assert.equal(rctx.currentQueue.length,206,'an empty selection preserves the prior queue');
  rctx.selectBioProjectRuns('all');rctx.adoptBioProjectRuns('cncb');
  assert.equal(rctx.currentQueue.length,206);
  assert(originalRows.every(row=>rctx.currentQueue.includes(row)));
  assert.equal(rctx.currentQueue.filter(f=>f.source==='ena'&&f.format==='fastq').length,204,'manual new source preserves previously chosen source');
  assert.equal(rctx.currentQueue.filter(f=>f.source==='cncb'&&f.format==='fastq').length,0,'same FASTQ keeps prior ENA; missing SRR2 is still unavailable');
  const originalQuery = rctx.window.api.queryBioProject;
  calls.length = 0;
  rctx.window.api.queryBioProject = async acc => acc === 'SAMN1' ? {projects:['PRJNA1','PRJNA2'],requiresSelection:true} : originalQuery(acc);
  elements.bioProjectInput.value = 'SAMN1'; await rctx.queryBioProject();
  assert.equal(calls.length,0); assert.deepEqual(elements.bioProjectChoices.children.map(el=>el.textContent), ['PRJNA1','PRJNA2']);
  await elements.bioProjectChoices.children[1].onclick(); assert.equal(calls.length,3);
  const server = text('packages/cli/server.js');
  const allow = vm.runInNewContext(server.slice(server.indexOf('const WEB_CHANNELS'), server.indexOf('const LOOPBACK')) + '\nWEB_CHANNELS');
  assert(allow.has('check-project-source')); assert(!allow.has('arbitrary-ipc')); assert(!allow.has('read-any-file'));
  const serverContext = { require: name => name === '../../main' ? { callIpcHandler: async (channel, payload) => { assert.equal(channel,'check-project-source'); return payload; } } : require(name), module: { exports:{} }, __dirname:path.join(root,'packages/cli'), URL, console };
  vm.runInNewContext(server, serverContext);
  const web = Object.create(serverContext.module.exports.BiodlServer.prototype);
  web.parseBody = async req => req.body;
  async function request(channel, origin = 'http://127.0.0.1:43281') {
    let code, body;
    await web.handleRequest({ url:'/api/ipc', method:'POST', headers:{ host:'127.0.0.1:43281', origin, 'content-type':'application/json' }, body:{channel,payload:{runs:['SRR1'],source:'cncb'}} }, { writeHead:value => code=value, end:value => body=JSON.parse(value) });
    return {code,body};
  }
  const allowed = await request('check-project-source'); assert.equal(allowed.code,200); assert.equal(allowed.body.result.source,'cncb');
  assert.equal((await request('arbitrary-ipc')).code,403);
  assert.equal((await request('check-project-source','https://untrusted.invalid')).code,403);
  const bridge = text('packages/web/web-bridge.js');
  const mapping = vm.runInNewContext('({' + bridge.slice(bridge.indexOf('checkSize: ('), bridge.indexOf('queryBioSample:', bridge.indexOf('checkSize: ('))) + '})');
  assert.equal(mapping.checkSize('sra_raw','SRR1','cncb').payload.source,'cncb');
  const mapped = mapping.checkProjectSource(['SRR1'],'ena');
  assert.equal(mapped.channel,'check-project-source'); assert.equal(mapped.payload.source,'ena'); assert.equal(mapped.payload.runs[0],'SRR1');
  console.log('PASS project sources: 8-row pages before IO; CNCB recommendation only, slow AWS, fastest fallback, cross-page selection, no automatic whole column and independent manual columns; blue excluded; full-column progress; exact failures/sizes; four concurrent Run checks; cancellation/new-query fencing; Web source/format preserved');
})().catch(error => { console.error(error); process.exitCode = 1; });
