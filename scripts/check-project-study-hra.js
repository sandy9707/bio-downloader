'use strict';
require('./hra-test-network-guard.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { studyRuns } = require('../src/main/project-accession');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

const studyRow = { secondary_study_accession: 'SRP123', study_accession: 'PRJNA42', run_accession: 'SRR1' };
test('Study returns only exact study rows even when its BioProject contains other studies', async () => {
  const get = async url => {
    const request = new URL(url);
    assert.equal(request.searchParams.get('query'), 'secondary_study_accession="SRP123"');
    return { data: request.pathname.endsWith('/count') ? { count: '2' } : [studyRow, { ...studyRow, run_accession: 'SRR2' }] };
  };
  const result = await studyRuns(' srp123 ', get);
  assert.deepEqual(result.runs, ['SRR1', 'SRR2']);
  assert.deepEqual(result.projects, ['PRJNA42']);
  assert.equal(result.complete, true);
  await assert.rejects(studyRuns('SRP123', async url => ({ data: url.includes('/count?') ? {count:'1'} : [{...studyRow, secondary_study_accession:'SRP999'}] })), /匹配/);
});

test('query IPC keeps access evidence host-side and ignores a cancelled reply', async () => {
  const { createHraFileEvidence } = require('../src/main/hra-file-evidence');
  let time = 0;
  const store = createHraFileEvidence({ now:()=>time, ttlMs:500 });
  const handlers = {}, project = 'HRA000001';
  const file = { run:'HRR123456', name:'sample.fq.gz', httpsUrl:`https://download.cncb.ac.cn/gsa-human/${project}/HRR123456/sample.fq.gz` };
  const open = { accession:project, access:'open', files:[file] };
  let reply = async () => open;
  const ctx = { ipcMain:{handle:(name, callback)=>{handlers[name]=callback;}}, projectMetadataJobs:new Map(),
    projectSources:{cancel:()=>true}, hraProbe:require('../src/main/hra-probe').createHraProbe(), hraEvidence:store, queryHraProject:(id, options)=>reply(id,options), cncbPage:()=>{}, AbortController };
  const main = read('main.js');
  vm.runInNewContext(main.slice(main.indexOf("ipcMain.handle('query-bioproject'"),main.indexOf("ipcMain.handle('query-biosample'")),ctx);
  const query = id=>handlers['query-bioproject']({sender:{id:1}}, {project,checkId:id});
  assert.equal((await query('first')).kind, 'hra');
  assert.equal(store.get(file.httpsUrl).name,file.name);
  assert.equal(store.get(file.httpsUrl+'?other'),undefined);
  let finish, signal;
  reply = (_,options) => new Promise(resolve=>{finish=resolve;signal=options.signal;});
  const request = query('pending');
  assert.equal(store.get(file.httpsUrl),undefined,'a refresh clears old access evidence');
  await handlers['cancel-project-check']({sender:{id:1}},{checkId:'pending'});
  assert.equal(signal.aborted,true); finish(open); await assert.rejects(request,{name:'AbortError'});
  assert.equal(store.get(file.httpsUrl),undefined);
  const oldReply = store.begin(project);
  store.begin(project)({accession:project,access:'controlled',files:[]});
  oldReply(open); assert.equal(store.get(file.httpsUrl),undefined);
  store.begin(project)(open);
  const admitted = store.get(file.httpsUrl);
  time=501; assert.equal(store.get(file.httpsUrl),undefined);
  assert.equal(store.isCurrent(admitted),true,'expiry alone does not invalidate a running transfer');
  store.begin(project)({accession:project,access:'controlled',files:[]});
  assert.equal(store.isCurrent(admitted),false);
});

function element() {
  return { value:'', style:{}, children:[], textContent:'', hidden:false, disabled:false,
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...children) { this.children = children; } };
}
function harness() {
  const ids = ['bioProjectToolbar','bioProjectSelected','bioProjectPage','bioProjectPrev','bioProjectNext','bioProjectSources','bioProjectChoices','bioProjectInput','bioProjectResult','bioProjectRunsInput','downloadBtn','totalQueueSize','bioProjectCancelBtn'];
  const elements = Object.fromEntries(ids.map(id => [id, element()]));
  const api = { checkProjectSource: () => assert.fail('HRA must not query INSDC sources'), cancelProjectCheck: async () => {}, checkHraSource:async ({fileKeys,protocol})=>fileKeys.map(fileKey=>({fileKey,protocol,state:'available',responseMs:12})) };
  const ctx = { window:{api}, document:{getElementById:id=>elements[id],createElement:element}, BioDownloadSources:require('../shared/download-sources'), showToast:()=>{}, currentQueue:[], currentDownloadType:'bioproject', tabStates:{bioproject:{queue:[]}}, allocateTransferId:(()=>{let id=100;return ()=>++id;})(), renderQueue:()=>{}, formatBytes:String, setTimeout, URL };
  vm.createContext(ctx);
  const source = read('renderer.js');
  vm.runInContext(source.slice(source.indexOf('// Source inspection'),source.indexOf('// BioSample 查询:')),ctx);
  return {ctx, elements, api};
}
const makeFile = (i, mate) => {
  const run = `HRR${100+i}`, name = `${run}_${mate}.fq.gz`;
  const relative = `/gsa-human/HRA123/${run}/${name}`;
  return { run, name, httpsUrl:'https://download.cncb.ac.cn'+relative, ftpUrl:'ftp://download.big.ac.cn'+relative, size:123, md5:'a'.repeat(32) };
};
const files = Array.from({length:6},(_,i)=>['f1','r2'].map(m=>makeFile(i,m))).flat();
test('HRA requires explicit protocol verification, keeps mates distinct and queues across pages', async () => {
  const {ctx,elements,api} = harness();
  api.queryBioProject = async () => ({ kind:'hra',accession:'HRA123',access:'open',files,partial:false });
  await ctx.queryBioProject('hra123');
  const table = () => ({children:elements.bioProjectSources.children[0].children.flatMap(section=>section.children)});
  assert.deepEqual(table().children[0].children.map(c=>c.textContent), ['文件','HTTPS','FTP']);
  assert.equal(table().children[1].children[1].title, files[0].httpsUrl);
  assert.equal(table().children[1].children[2].title, files[0].ftpUrl);
   // Historical direct-URL adoption is superseded: URL candidates are not verified files.
   assert.equal(table().children[2].children[2].textContent,'待核验');
  ctx.selectBioProjectRuns('none');
  const toggle = row => { const box=table().children[row].children[0].children[0].children[0]; box.checked=true;box.onchange(); };
  toggle(1); ctx.turnBioProjectPage(1); toggle(2);
  const addFtp=()=>table().children.at(-1).children[2].children.at(-1).onclick();
  await ctx.checkHraColumn('ftp');
   addFtp(); assert.deepEqual(Array.from(ctx.currentQueue,f=>f.url),[files[0].ftpUrl,files[9].ftpUrl]);
  assert(ctx.currentQueue.every(f=>f.transport==='ftp' && f.isFtp && f.source==='cncb' && f.folder===f.run));
  ctx.selectBioProjectRuns('all'); await ctx.checkHraColumn('https'); table().children.at(-1).children[1].children.at(-1).onclick();
  assert.equal(ctx.currentQueue.length,files.length);
  assert.deepEqual(Array.from(ctx.currentQueue.slice(0,2),f=>f.url),[files[0].ftpUrl,files[9].ftpUrl],'HTTPS adoption retains explicitly chosen FTP');
  assert(ctx.currentQueue.slice(2).every(f=>f.transport==='https' && !f.isFtp && f.md5==='a'.repeat(32)));
  const adopted = [...ctx.currentQueue];
  // Historical auto-adopt button removed: explicit verified HTTPS adoption is idempotent.
   table().children.at(-1).children[1].children.at(-1).onclick();
  assert(ctx.currentQueue.every(f=>f.hraAccession==='HRA123'));
  assert.equal(ctx.currentQueue.length,files.length);
  assert(adopted.every((file,index)=>ctx.currentQueue[index]===file),'auto does not replace manual protocols or duplicate');
});
test('partial HRA leaves an unpublished protocol blank, controlled results and stale replies expose no files', async () => {
  const {ctx,elements,api} = harness();
  const file = {...files[0],ftpUrl:null};
  api.queryBioProject=async()=>({kind:'hra',accession:'HRA123',access:'open',files:[file],partial:true});
  api.checkHraSource=async({fileKeys,protocol})=>fileKeys.map(fileKey=>({fileKey,protocol,state:protocol==='ftp'?'unavailable':'available'}));
  await ctx.queryBioProject('HRA123');
  const table={children:elements.bioProjectSources.children[0].children.flatMap(section=>section.children)}; assert.match(table.children[1].children[2].textContent,/未取得官方链接/);
  assert.equal(table.children.at(-1).children[2].children[2].disabled,true,'unavailable protocol cannot be adopted; explicit retry is separate');
  const stale=table.children.at(-1).children[1].children.at(-1).onclick;
  let finish;
  api.queryBioProject = id => id==='HRA2' ? new Promise(resolve=>{finish=resolve;}) : Promise.resolve({kind:'hra',accession:'HRA3',access:'controlled',files:[],projectUrl:'https://ngdc.cncb.ac.cn/gsa-human/browse/HRA3'});
  const previous=ctx.queryBioProject('HRA2'); await ctx.queryBioProject('HRA3');
  finish({kind:'hra',accession:'HRA2',access:'open',files}); await previous; stale();
  assert.equal(elements.bioProjectSources.children.length,0); assert.equal(ctx.currentQueue.length,0); assert.match(elements.bioProjectResult.textContent,/受控/);
});
