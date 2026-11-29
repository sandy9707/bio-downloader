'use strict';
// Renderer DOM contract: real renderer loaders/probes run; only IPC/network boundary is fixture-driven.
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
// Fail closed before loading host modules: these fixtures need no sockets or subprocesses.
// This is a Node-process guard, not an OS-level network audit.
const networkAttempts=[];
function denyNetwork(kind) { return function(){ networkAttempts.push(kind); throw new Error(`Fixture forbids external operation: ${kind}`); }; }
for (const name of ['http','https']) for (const method of ['request','get']) require(`node:${name}`)[method]=denyNetwork(`${name}.${method}`);
for (const method of ['connect','createConnection']) require('node:net')[method]=denyNetwork(`net.${method}`);
require('node:net').Socket.prototype.connect=denyNetwork('Socket.connect');
require('node:tls').connect=denyNetwork('tls.connect');
global.fetch=denyNetwork('fetch');
for (const method of ['spawn','exec','execFile','spawnSync','execSync','execFileSync']) require('node:child_process')[method]=denyNetwork(`child_process.${method}`);
test.after(()=>{assert.deepEqual(networkAttempts,[],'no blocked outbound attempts, including swallowed failures');console.log('UI fixture Node network guard: external attempts=0');});
class Element {
  constructor(tag='div') { this.tagName=tag.toUpperCase(); this.children=[]; this.style={}; this.textContent=''; this.value=''; }
  appendChild(el) { el.parentElement=this; this.children.push(el); return el; }
  replaceChildren(...els) { this.children=[]; els.forEach(el=>this.appendChild(el)); }
  setAttribute(k,v) { this[k]=v; }
  querySelectorAll(tag) { return this.children.flatMap(el=>[...(el.tagName===tag.toUpperCase()?[el]:[]),...el.querySelectorAll(tag)]); }
  click() { if(this.disabled)return; if(this.type==='checkbox'){this.checked=!this.checked;return this.onchange?.();} return this.onclick?.(); }
}
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
function harness() {
  const elements=new Proxy({}, {get:(o,k)=>o[k] ||= new Element()});
  const calls=[], cancels=[];
  const files=Array.from({length:44},(_,i)=>{const run=`HRR${100+Math.floor(i/2)}`,name=`${run}_${i%2+1}.fq.gz`;return {fileKey:`${run}/${name}`,run,name,size:123,md5:'a'.repeat(32),httpsUrl:`https://download.cncb.ac.cn/gsa-human/HRA123/${run}/${name}`,ftpUrl:`ftp://download.big.ac.cn/gsa-human/HRA123/${run}/${name}`};});
  const api={queryBioProject:async()=>({kind:'hra',accession:'HRA123',access:'open',files}),cancelProjectCheck:async id=>cancels.push(id),checkProjectSource:()=>assert.fail('HRA cannot call INSDC'),checkHraSource:async request=>{calls.push(request); return request.fileKeys.map(fileKey=>({fileKey,protocol:request.protocol,state:'available',responseMs:request.protocol==='https'?30:80,size:124}));}};
  const ctx={window:{api},document:{createElement:tag=>new Element(tag),getElementById:id=>elements[id]},BioDownloadSources:{applyRuns:(_,runs)=>runs},currentQueue:[],currentDownloadType:'bioproject',tabStates:{bioproject:{queue:[]}},allocateTransferId:(()=>{let i=0;return()=>++i;})(),renderQueue:()=>{},showToast:()=>{},formatBytes:String,setTimeout,URL};
  vm.createContext(ctx); const source=fs.readFileSync(require('node:path').join(__dirname,'../renderer.js'),'utf8');vm.runInContext(source.slice(source.indexOf('// Source inspection'),source.indexOf('// BioSample 查询:')),ctx);
  const table=()=>elements.bioProjectSources.children[0];
  const body=()=>table().querySelectorAll('tbody')[0];
  const foot=()=>table().querySelectorAll('tfoot')[0].children[0];
  return {ctx,api,elements,files,calls,cancels,table,body,foot};
}
test('HRA metadata paints 8 pending rows; first file only; six pages never probe; manual all preserves 43 selected',async()=>{
 const h=harness(), gate=deferred();const probe=h.api.checkHraSource;
 h.api.checkHraSource=async r=>{assert.equal(h.body().children.length,8);assert.equal(h.table().querySelectorAll('thead')[0].children[0].children.length,3);return gate.promise.then(()=>probe(r));};
 const query=h.ctx.queryBioProject('HRA123');await new Promise(r=>setTimeout(r,5));
 assert.equal(h.body().children.length,8);assert.match(h.body().children[1].children[1].textContent,/待核验/);assert.equal(h.ctx.currentQueue.length,0);
 gate.resolve();await query;assert.equal(h.calls.length,2);assert(h.calls.every(r=>r.fileKeys[0]===h.files[0].fileKey));
 for(let i=0;i<5;i++)h.ctx.turnBioProjectPage(1);assert.equal(h.body().children.length,4);assert.equal(h.calls.length,2);assert.equal(h.elements.bioProjectPage.textContent,'第 6 / 6 页');
 h.body().children[3].querySelectorAll('input')[0].click();assert.match(h.elements.bioProjectSelected.textContent,/43 \/ 44/);
 h.api.checkHraSource=probe;
 await h.foot().children[1].querySelectorAll('button')[0].click();assert.equal(h.calls.filter(r=>r.protocol==='https').length,44);assert.equal(h.calls.filter(r=>r.protocol==='ftp').length,1);assert.equal(h.ctx.currentQueue.length,0);
 h.foot().children[1].querySelectorAll('button')[1].click();assert.equal(h.ctx.currentQueue.length,43);assert(!h.ctx.currentQueue.some(f=>f.name===h.files[43].name));assert(h.ctx.currentQueue.every(f=>f.transport==='https'&&f.size===124&&f.md5==='a'.repeat(32)));
});
test('ordinary 205 Runs probe only first complete source group, domestic preferred, real tfoot',async()=>{
 const h=harness(), calls=[];h.api.queryBioProject=async()=>({runs:Array.from({length:205},(_,i)=>`SRR${i+1}`)});
 h.api.checkProjectSource=async(runs,id)=>{calls.push({runs,id});return runs.map(run=>({run,state:'available',latencyMs:id==='cncb'?90:10,files:[1,2].map(i=>({run,name:`${run}_${i}.fq.gz`,format:'fastq',source:id,size:12}))}));};
 await h.ctx.queryBioProject('PRJNA1');assert.equal(calls.length,3);assert.equal(h.body().children.length,8);assert.equal(h.foot().children.length,4);assert.equal(h.table().querySelectorAll('thead')[0].children[0].children[1].children[0].textContent,'推荐');
 await h.foot().children[1].querySelectorAll('button')[0].click();assert.equal(calls.filter(r=>r.id==='cncb').length,205);assert.equal(h.ctx.currentQueue.length,0);
});
test('HRA all-column reports each item, cancel fences late success and stale add handlers',async()=>{
 const h=harness();await h.ctx.queryBioProject('HRA123');const first=h.ctx.currentQueue.length;
 const gate=deferred(), probe=h.api.checkHraSource;let n=0;
 h.api.checkHraSource=async r=>{if(++n===2)await gate.promise;return probe(r);};
 const job=h.foot().children[1].querySelectorAll('button')[0].click();
 await new Promise(r=>setTimeout(r,0));assert.match(h.foot().children[1].children[0].textContent,/已核 2 \/ 44 · 可用 2/);
 const staleAdd=h.foot().children[1].querySelectorAll('button')[1].onclick;
 h.ctx.cancelBioProjectCheck();gate.resolve();await job;staleAdd();assert.equal(h.ctx.currentQueue.length,first);
 assert.match(h.elements.bioProjectResult.textContent,/已取消/);assert.match(h.foot().children[1].children[0].textContent,/已核 2 \/ 44/);
 h.api.checkHraSource=probe;const beforeResume=h.calls.length;await h.ctx.checkHraColumn('https');assert.equal(h.calls.length-beforeResume,42,'resume checks only unfinished keys; cancelled checking key is pending again');assert.match(h.foot().children[1].children[0].textContent,/已核 44 \/ 44/);
});
for(const status of [403,429])test(`HRA real host probe ${status} stops both protocols and clears earlier availability`,async()=>{
 const h=harness(), {createHraProbe}=require('../src/main/hra-probe');
 h.files.forEach(file=>{file.httpsUrl=file.httpsUrl.replace('HRA123','HRA000123');file.ftpUrl=file.ftpUrl.replace('HRA123','HRA000123');});
 let requests=0;const transport=async()=>({status:++requests===3?status:200,headers:{'content-length':'123'}});
 const host=createHraProbe({enrich:async()=>{throw new Error('No workbook in this isolated fixture');},https:transport,ftp:transport});
 h.api.queryBioProject=async()=>{const reply={kind:'hra',accession:'HRA000123',access:'open',files:h.files};host.begin(reply.accession)(reply);return reply;};
 h.api.checkHraSource=request=>host.check(request);h.api.cancelProjectCheck=id=>Promise.resolve(host.cancel(id));
 await h.ctx.queryBioProject('HRA000123');assert.equal(requests,2);const stale=h.foot().children[1].querySelectorAll('button')[1].onclick;
 await h.ctx.checkHraColumn('https');assert.equal(requests,3);stale();assert.equal(h.ctx.currentQueue.length,0);
 for(const col of h.foot().children.slice(1)){assert.equal(col.querySelectorAll('button')[0].disabled,true);assert.equal(col.querySelectorAll('button')[1].disabled,true);assert.match(col.children[0].textContent,/可用 0/);}
 await h.ctx.checkHraColumn('ftp');assert.equal(requests,3);assert.equal(h.elements.bioProjectChoices.children[0].tagName,'A');
});
test('HRA newer controlled query remains authoritative over delayed first probe',async()=>{
 const h=harness(), gate=deferred();h.api.checkHraSource=async({fileKeys,protocol})=>{await gate.promise;return [{fileKey:fileKeys[0],protocol,state:'available'}];};
 const old=h.ctx.queryBioProject('HRA123');await new Promise(r=>setTimeout(r,0));
 h.api.queryBioProject=async()=>({kind:'hra',accession:'HRA999',access:'controlled',files:[]});await h.ctx.queryBioProject('HRA999');
 gate.resolve();await old;assert.match(h.elements.bioProjectResult.textContent,/受控/);assert.equal(h.elements.bioProjectSources.children.length,0);assert.equal(h.ctx.currentQueue.length,0);
});
test('44-file path uses real host probe controller: metadata, two first probes, manual 43 remaining, add 43',async()=>{
 const h=harness(),{createHraProbe}=require('../src/main/hra-probe');let requests=0;
 const host=createHraProbe({enrich:async()=>{throw new Error('No workbook in this isolated fixture');},https:async()=>{requests++;return {status:200,headers:{'content-length':'123'}};},ftp:async()=>{requests++;return {status:200,headers:{'content-length':'123'}};}});
 h.files.forEach(file=>{file.httpsUrl=file.httpsUrl.replace('HRA123','HRA000123');file.ftpUrl=file.ftpUrl.replace('HRA123','HRA000123');});
 h.api.queryBioProject=async()=>{const response={kind:'hra',accession:'HRA000123',access:'open',files:h.files};host.begin(response.accession)(response);assert.equal(requests,0);return response;};
 h.api.checkHraSource=request=>host.check(request);await h.ctx.queryBioProject('HRA000123');assert.equal(requests,2);
 for(let i=0;i<5;i++)h.ctx.turnBioProjectPage(1);h.body().children[3].querySelectorAll('input')[0].click();assert.equal(requests,2);
 await h.foot().children[1].querySelectorAll('button')[0].click();assert.equal(requests,45);assert.equal(h.ctx.currentQueue.length,0);
 h.foot().children[1].querySelectorAll('button')[1].click();assert.equal(h.ctx.currentQueue.length,43);
});
test('ordinary recommendation requires actual complete mates; failed R2 prevents domestic adoption',async()=>{
 const h=harness(),{createProjectSources}=require('../src/main/project-sources'), seen=[];
 const pair=source=>[1,2].map(i=>({name:`SRR1_${i}.fq.gz`,run:'SRR1',url:`https://${source}.invalid/${i}`,format:'fastq',size:12}));
 const host=createProjectSources({discover:async()=>({files:pair('cncb')}),ena:{list:async()=>pair('ena')},head:async url=>{seen.push(url);return {status:url==='https://cncb.invalid/2'?404:200,headers:{'content-length':'12'}};}});
 h.api.queryBioProject=async()=>({runs:['SRR1','SRR2']});h.api.checkProjectSource=(runs,source,id)=>host.check(runs,source,id);
 await h.ctx.queryBioProject('PRJNA1');assert(seen.includes('https://cncb.invalid/2'));assert(seen.includes('https://ena.invalid/2'));assert.equal(seen.length,5);h.ctx.adoptBioProjectRuns('cncb');assert.equal(h.ctx.currentQueue.length,0);
 const header=h.table().querySelectorAll('thead')[0].children[0];assert.equal(header.children[1].children.length,0);assert.equal(header.children.slice(2).flatMap(el=>el.children).filter(el=>el.textContent==='推荐').length,1);
 h.ctx.adoptBioProjectRuns('ena');assert.equal(h.ctx.currentQueue.length,2);
});
test('unresolved metadata keeps 44 candidates pending; host-returned URL alone permits adoption',async()=>{
 const h=harness();h.files.forEach(f=>{delete f.httpsUrl;delete f.ftpUrl;f.candidateState='unresolved';f.candidateSources={};});
 h.api.checkHraSource=async r=>{h.calls.push(r);return r.fileKeys.map(fileKey=>({fileKey,protocol:r.protocol,state:'available',size:0,url:`${r.protocol}://official.example.invalid/${fileKey}`,responseMs:10}));};
 await h.ctx.queryBioProject('HRA123');assert.equal(h.calls.length,2);assert.match(h.elements.bioProjectResult.textContent,/协议待核验/);assert.doesNotMatch(h.elements.bioProjectResult.textContent,/HTTPS 0|FTP 0/);
 assert.match(h.body().children[1].children[1].textContent,/待解析/);assert.match(h.body().children[0].children[1].textContent,/可用 · 0/);
 h.foot().children[1].querySelectorAll('button')[1].click();assert.equal(h.ctx.currentQueue.length,1);assert.equal(h.ctx.currentQueue[0].url,`https://official.example.invalid/${h.files[0].fileKey}`);assert.equal(h.ctx.currentQueue[0].size,0);
});
test('failed HRA candidates require explicit retry, never silently re-probe completed files',async()=>{
 const h=harness();let failed=true;h.api.checkHraSource=async r=>{h.calls.push(r);return r.fileKeys.map(fileKey=>({fileKey,protocol:r.protocol,state:failed&&fileKey===h.files[1].fileKey?'failed':'available'}));};
 await h.ctx.queryBioProject('HRA123');await h.ctx.checkHraColumn('https');assert.equal(h.calls.length,45);
 const retry=h.foot().children[1].querySelectorAll('button')[2];assert.match(retry.textContent,/重试失败项/);assert.equal(retry.disabled,false);
 failed=false;await retry.click();assert.equal(h.calls.length,46);assert.equal(h.calls.at(-1).fileKeys[0],h.files[1].fileKey);assert.match(h.foot().children[1].children[0].textContent,/可用 44/);
});
test('only explicit column checks enrich official metadata; per-file MD5 never crosses mates',async()=>{
 const h=harness();h.files.forEach(file=>delete file.md5);
 h.api.checkHraSource=async r=>{h.calls.push(r);return r.fileKeys.map(fileKey=>({fileKey,protocol:r.protocol,state:'available',...(r.enrichMetadata?{md5:fileKey===h.files[1].fileKey?'b'.repeat(32):'c'.repeat(32),metadataByFile:[{fileKey:h.files[0].fileKey,md5:'c'.repeat(32)},{fileKey:h.files[1].fileKey,md5:'b'.repeat(32)}]}:{})}));};
 await h.ctx.queryBioProject('HRA123');assert(h.calls.every(call=>!call.enrichMetadata));await h.ctx.checkHraColumn('https');assert(h.calls.slice(2).every(call=>call.enrichMetadata===true));
 h.ctx.adoptHraFiles('https');assert.equal(h.ctx.currentQueue.length,44);assert.equal(h.ctx.currentQueue[0].md5,'c'.repeat(32),'first file gains only its host-authenticated metadata reference');assert.equal(h.ctx.currentQueue[1].md5,'b'.repeat(32));assert.equal(h.ctx.currentQueue[2].md5,'c'.repeat(32));
});
test('single available file keeps manual enrichment enabled without extra initial metadata IO',async()=>{
 const h=harness();h.files.splice(1);delete h.files[0].md5;
 h.api.checkHraSource=async r=>{h.calls.push(r);return [{fileKey:h.files[0].fileKey,protocol:r.protocol,state:'available',...(r.enrichMetadata?{metadataByFile:[{fileKey:h.files[0].fileKey,md5:'d'.repeat(32)}]}:{})}];};
 await h.ctx.queryBioProject('HRA123');assert.equal(h.calls.length,2);const check=h.foot().children[1].querySelectorAll('button')[0];assert.equal(check.disabled,false);await check.click();assert.equal(h.calls.length,3);assert.equal(h.calls[2].enrichMetadata,true);
 h.ctx.adoptHraFiles('https');assert.equal(h.ctx.currentQueue[0].md5,'d'.repeat(32));assert.equal(h.foot().children[1].querySelectorAll('button')[0].disabled,true);
});
module.exports={harness,deferred};
