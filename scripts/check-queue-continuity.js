'use strict';
// Renderer function/DOM-double regression; no native window, IPC, network or user profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../renderer.js'), 'utf8');
const nodes = new Map();
const node = id => { if (!nodes.has(id)) nodes.set(id, {style:{}, children:[], value:'fixture', appendChild(n){this.children.push(n);}, replaceChildren(){this.children=[];}, setAttribute(){}, focus(){this.focused=true;}, scrollIntoView(){this.scrolled=true;}}); return nodes.get(id); };
const messages = [], calls = [];
const ctx = vm.createContext({console, URL, currentQueue:[], activeDownloads:[{originalIndex:100}], nextTransferId:100, currentDownloadType:'bioproject', tabStates:{bioproject:{queue:[]},links:{queue:[]}}, queueExcluded:new WeakSet(), queueStarted:new WeakSet(), isDownloading:false, activeDownloadBatches:0, isSubmittingDownload:false, formatBytes:n=>`${n} B`, renderQueue(){}, showToast:m=>messages.push(m), document:{getElementById:node,createElement:()=>node(Math.random()),querySelector:()=>null}, window:{api:{}}, switchTab:id=>calls.push(id), switchDownloadType:(_,type)=>{ctx.currentDownloadType=type;ctx.currentQueue=ctx.tabStates[type].queue;}});
function load(name, required=true) {
 const lines=source.split('\n'); const start=lines.findIndex(l=>new RegExp(`^(?:async )?function ${name}\\(`).test(l));
 if(start<0){if(required)assert.fail(`missing ${name}`);return;}
 const end=lines[start].trimEnd().endsWith('}')?start:lines.findIndex((l,i)=>i>start&&/^}\s*$/.test(l));
 vm.runInContext(lines.slice(start,end+1).join('\n'),ctx);
}
for(const name of ['isQueuePending','queueFileIdentity','appendQueueFiles','queueAppendMessage','queueSizeText','pendingQueueGroups','updateQueueSummary','returnToPendingQueue','markQueueStarted','allocateTransferId']) load(name,false);
load('setProjectQueue');
const a={name:'A.fastq.gz',run:'SRR1',format:'fastq',source:'ena',url:'https://a.invalid/A.fastq.gz',size:12};
ctx.setProjectQueue([a]); const first=ctx.currentQueue[0]; first.name='my-renamed.fastq.gz';ctx.queueExcluded.add(first);const id=first.originalIndex;
ctx.setProjectQueue([{...a,name:'B.fastq.gz',run:'SRR2',url:'https://a.invalid/B.fastq.gz',size:0}]);
assert.equal(ctx.currentQueue.length,2,'append B must preserve A');assert.equal(ctx.currentQueue[0],first);assert.equal(first.name,'my-renamed.fastq.gz');assert(ctx.queueExcluded.has(first));assert.equal(first.originalIndex,id);assert.notEqual(id,100);
ctx.setProjectQueue([a]);assert.equal(ctx.currentQueue.length,2,'repeated original filename after rename is duplicate');
ctx.setProjectQueue([{...a,source:'cncb',url:'ftp://other.invalid/A.fastq.gz',transport:'ftp'}]);assert.equal(ctx.currentQueue.length,2);assert.equal(first.url,a.url);assert.match(messages.at(-1),/保留.*来源|来源.*保留/);
ctx.setProjectQueue([{...a,format:'sra'}]);assert.equal(ctx.currentQueue.length,3,'different formats remain separate');
ctx.updateQueueSummary();assert.match(node('downloadBtn').innerText,/2.*12 B.*1.*未知/);
ctx.currentQueue.forEach(f=>ctx.queueExcluded.add(f));ctx.updateQueueSummary();assert.equal(node('downloadBtn').disabled,true);
ctx.queueExcluded.delete(first);ctx.updateQueueSummary();assert.equal(node('downloadBtn').disabled,false);
const clone = {...first};ctx.markQueueStarted(clone,555);ctx.updateQueueSummary();assert.equal(first.originalIndex,555,'login snapshot keeps original row bound to transfer ID');assert.equal(ctx.pendingQueueGroups()[0].files.length,2,'submitted clone marks original as started');
ctx.isDownloading=true;ctx.setProjectQueue([{name:'during',url:'https://during.invalid/'}]);assert.equal(first.originalIndex,555);ctx.updateQueueSummary();assert.equal(node('downloadBtn').disabled,false,'new pending files must stay submittable while another batch runs');ctx.isSubmittingDownload=true;ctx.updateQueueSummary();assert.equal(node('downloadBtn').disabled,true,'short submit lock prevents double-click');ctx.isSubmittingDownload=false;ctx.isDownloading=false;
ctx.tabStates.links.queue=[{name:'other',url:'https://b.invalid/',size:4,originalIndex:999}];ctx.updateQueueSummary();assert.match(node('pendingQueueSummary').textContent,/待开始 4/);ctx.returnToPendingQueue('links');assert.equal(ctx.currentDownloadType,'links');assert.equal(calls.at(-1),'download-hub');assert(node('queueList').scrolled);
load('checkSizes');
(async()=>{
 let resolve;ctx.window.api.checkSize=()=>new Promise(r=>resolve=r);ctx.currentDownloadType='links';ctx.currentQueue=ctx.tabStates.links.queue;const retained=ctx.currentQueue[0];const p=ctx.checkSizes();ctx.currentDownloadType='bioproject';ctx.currentQueue=ctx.tabStates.bioproject.queue;resolve([{name:'new',url:'https://new.invalid/'}]);await p;assert.equal(ctx.tabStates.links.queue[0],retained);assert.equal(ctx.tabStates.links.queue.length,2);assert.equal(ctx.currentQueue,ctx.tabStates.bioproject.queue);
 ctx.window.api.checkSize=async()=>{throw Error('offline');};const before=ctx.currentQueue.slice();await ctx.checkSizes();assert.deepEqual(ctx.currentQueue,before);assert.match(messages.at(-1),/原.*队列.*未变/);
 const isolated = [];ctx.currentDownloadType='links';ctx.currentQueue=isolated;ctx.tabStates.links.queue=isolated;
 ctx.setProjectQueue([{name:'same.gz',url:'https://one.invalid/same.gz'},{name:'same.gz',url:'https://two.invalid/same.gz'}]);assert.equal(isolated.length,2,'same basename alone cannot bind arbitrary URLs');
 ctx.currentQueue=[];ctx.tabStates.links.queue=ctx.currentQueue;ctx.tabStates.bioproject.queue=[];
 ctx.setProjectQueue(Array.from({length:8},(_,i)=>({name:`eight-${i}`,url:`https://eight.invalid/${i}`})));ctx.updateQueueSummary();assert.match(node('pendingQueueSummary').textContent,/待开始 8/);assert.equal(ctx.activeDownloads.length,1,'adoption never starts transfers');
 const beforeIds=ctx.currentQueue.map(f=>f.originalIndex);ctx.nextTransferId=beforeIds[0];assert(!beforeIds.includes(ctx.allocateTransferId()),'restored allocator cannot reuse another pending ID');
 load('openCompletedFile');ctx.window.api.openDownloadsFolder=async()=>{throw Error('missing');};await ctx.openCompletedFile('/fixture/file');assert.match(messages.at(-1),/打开所在位置失败/);
 const regressions=[];
 async function check(name,run){try{await run();console.log('PASS',name);}catch(error){console.error('FAIL',name,error.message);regressions.push(error);}}
 await check('completed A then append B submits only B',async()=>{
  load('startDownload');ctx.currentQueue=[];ctx.tabStates={links:{queue:ctx.currentQueue}};ctx.currentDownloadType='links';ctx.activeDownloads=[];ctx.completedDownloads=[];ctx.failedDownloads=[];ctx.defaultDir='/fixture';ctx.maxConcurrentDownloadsSetting=2;ctx.renderDownloadingList=()=>{};ctx.updateTransferCounts=()=>{};ctx.switchTransferSubTab=()=>{};
  const batches=[];ctx.window.api.startDownload=async files=>{batches.push(Array.from(files,f=>f.name));ctx.activeDownloads=[];return {success:true};};
  ctx.setProjectQueue([{name:'A',url:'https://fixture.invalid/A',size:10}]);await ctx.startDownload();ctx.setProjectQueue([{name:'B',url:'https://fixture.invalid/B',size:20}]);ctx.updateQueueSummary();
  assert.match(node('downloadBtn').innerText,/所选 1 个文件 · 20 B/);await ctx.startDownload();assert.deepEqual(batches,[['A'],['B']]);ctx.updateQueueSummary();assert.equal(node('downloadBtn').disabled,true);
 });
 await check('source query completion and generation own their buttons',async()=>{
  load('saveCurrentTabState');load('restoreTabState');ctx.currentDownloadType='links';ctx.currentQueue=[];ctx.tabStates={links:{queue:[]},ebi_raw:{queue:[]}};
  const pending=[];ctx.window.api.checkSize=()=>new Promise(resolve=>pending.push(resolve));
  const old=ctx.checkSizes();ctx.saveCurrentTabState();ctx.currentDownloadType='ebi_raw';ctx.restoreTabState('ebi_raw');const ebi=ctx.checkSizes();
  pending[0]([]);await old;assert.equal(ctx.tabStates.links.checkSizeBtnDisabled,false,'finished background source unlocks its saved state');assert.equal(node('checkSizeBtn').disabled,true,'background finally must not unlock current EBI query');
  ctx.saveCurrentTabState();ctx.currentDownloadType='links';ctx.restoreTabState('links');assert.equal(node('checkSizeBtn').disabled,false);
  const stale=ctx.checkSizes(),fresh=ctx.checkSizes();pending[2]([{name:'stale',url:'https://stale.invalid/'}]);await stale;assert.equal(node('checkSizeBtn').disabled,true,'old generation cannot unlock newer query');assert(!ctx.currentQueue.some(f=>f.name==='stale'));
  pending[3]([]);await fresh;assert.equal(node('checkSizeBtn').disabled,false);pending[1]([]);await ebi;
 });
 await check('login intent marks only after admission and consumes once',async()=>{
  ctx.currentDownloadType='links';ctx.currentQueue=[];ctx.tabStates={links:{queue:ctx.currentQueue}};ctx.activeDownloads=[];ctx.isDownloading=false;
  let admit,submissions=0;ctx.window.liteTransferIntent={request:run=>{admit=run;}};ctx.window.api.startDownload=async()=>{submissions++;ctx.activeDownloads=[];return {success:true};};
  ctx.setProjectQueue([{name:'login',url:'https://fixture.invalid/login'}]);const original=ctx.currentQueue[0];await ctx.startDownload();assert(ctx.isQueuePending(original),'waiting for login never marks file as submitted');
  ctx.queueExcluded.add(original);await admit();assert.equal(submissions,0);assert(ctx.isQueuePending(original));ctx.queueExcluded.delete(original);
  await ctx.startDownload();await admit();await admit();assert.equal(submissions,1);assert.equal(ctx.isQueuePending(original),false);delete ctx.window.liteTransferIntent;
 });
 assert.equal(regressions.length,0,'review blocking regressions');
 assert.match(fs.readFileSync(require.resolve('../index.html'),'utf8'),/id="pendingQueueSummary"/);
 console.log('PASS queue continuity: append/rename/exclusion/IDs, duplicate/source/format, selected size/unknown/disabled, pending navigation, started clone, async source ownership and failure preservation');
})().catch(e=>{console.error(e);process.exitCode=1;});
