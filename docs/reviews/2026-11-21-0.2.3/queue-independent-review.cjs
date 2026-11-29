'use strict';
// Read-only renderer function replay. No GUI/network/profile; --expect-fixed asserts remediation.
const fs=require('fs'),vm=require('vm'),assert=require('assert/strict'),path=require('path');
const source=fs.readFileSync(path.resolve(__dirname,'../../../renderer.js'),'utf8');
const fixed=process.argv.includes('--expect-fixed'),nodes=new Map();
const el=id=>{if(!nodes.has(id))nodes.set(id,{disabled:false,style:{},value:'fixture',innerHTML:'',appendChild(){},replaceChildren(){}});return nodes.get(id)};
const calls=[];
const c=vm.createContext({console,currentQueue:[],tabStates:{links:{queue:[]},ebi_raw:{queue:[],checkSizeBtnDisabled:false}},currentDownloadType:'links',activeDownloads:[],completedDownloads:[],failedDownloads:[],queueExcluded:new WeakSet(),queueStarted:new WeakSet(),isDownloading:false,defaultDir:'/fixture',maxConcurrentDownloadsSetting:2,nextTransferId:100,document:{getElementById:el},window:{api:{startDownload:async batch=>{calls.push(batch.map(x=>x.name));c.activeDownloads=[];return {success:true};}}},showToast(){},renderQueue(){},renderDownloadingList(){},updateTransferCounts(){},switchTab(){},switchTransferSubTab(){},handleDownloadStatus(){},formatBytes:String});
function load(name){const lines=source.split('\n'),a=lines.findIndex(x=>new RegExp('^(?:async )?function '+name+'\\(').test(x));assert(a>=0,name);const b=lines[a].trimEnd().endsWith('}')?a:lines.findIndex((x,i)=>i>a&&/^}\s*$/.test(x));vm.runInContext(lines.slice(a,b+1).join('\n'),c);}
if(source.includes('function isQueuePending('))load('isQueuePending');
for(const name of ['queueFileIdentity','appendQueueFiles','markQueueStarted','allocateTransferId','startDownload','pendingQueueGroups','checkSizes','saveCurrentTabState','restoreTabState'])load(name);
(async()=>{
 c.appendQueueFiles([{name:'A',url:'https://example.invalid/a',size:5}]);await c.startDownload();
 c.appendQueueFiles([{name:'B',url:'https://example.invalid/b',size:5}]);
 console.log('PENDING_BEFORE_SECOND_START',JSON.stringify(c.pendingQueueGroups().map(g=>g.files.map(f=>f.name))));
 await c.startDownload();console.log('ACTUAL_SUBMITTED_BATCHES',JSON.stringify(calls));
 assert.deepEqual(calls.map(x=>Array.from(x)),fixed?[['A'],['B']]:[['A'],['A','B']]);
 let release;c.window.api.checkSize=()=>new Promise(r=>release=r);
 const pending=c.checkSizes();c.saveCurrentTabState();c.currentDownloadType='ebi_raw';c.restoreTabState('ebi_raw');
 release([]);await pending;
 console.log('COMPLETED_BACKGROUND_TAB_FLAG',c.tabStates.links.checkSizeBtnDisabled,'VISIBLE_FLAG',el('checkSizeBtn').disabled);
 c.currentDownloadType='links';c.restoreTabState('links');
 console.log('RETURNED_SOURCE_QUERY_DISABLED',el('checkSizeBtn').disabled);
 assert.equal(el('checkSizeBtn').disabled,!fixed);
 if(fixed){
  // Unstarted sibling stays eligible while an already-started task remains paused.
  c.appendQueueFiles([{name:'C',url:'https://example.invalid/c',size:5},{name:'D',url:'https://example.invalid/d',size:5}]);
  const pausedOrigin=c.currentQueue.find(f=>f.name==='C'),eligible=c.currentQueue.find(f=>f.name==='D');
  c.markQueueStarted(pausedOrigin);c.activeDownloads=[{...pausedOrigin,targetDir:'/fixture',status:'paused'}];
  assert.equal(c.isQueuePending(eligible),true);await c.startDownload();assert.deepEqual(Array.from(calls.at(-1)),['D']);
  console.log('PASS_ACTIVE_PAUSED_NOT_RESUBMITTED_PENDING_SIBLING_SUBMITTED');
  // A previous background source cannot unlock the current source's newer query.
  const releases=[];c.window.api.checkSize=()=>new Promise(r=>releases.push(r));
  const old=c.checkSizes();c.saveCurrentTabState();c.currentDownloadType='ebi_raw';c.restoreTabState('ebi_raw');const newer=c.checkSizes();
  releases[0]([]);await old;assert.equal(el('checkSizeBtn').disabled,true);assert.equal(c.tabStates.links.checkSizeBtnDisabled,false);
  releases[1]([]);await newer;assert.equal(el('checkSizeBtn').disabled,false);
  // Same-source generation fencing retains latest ownership during out-of-order returns.
  const first=c.checkSizes(),second=c.checkSizes();releases[2]([]);await first;assert.equal(el('checkSizeBtn').disabled,true);releases[3]([]);await second;assert.equal(el('checkSizeBtn').disabled,false);
  console.log('PASS_CROSS_TAB_AND_SAME_TAB_QUERY_GENERATIONS');
 }
 console.log(fixed?'PASS_FIXED_EXPECTATIONS':'CONFIRMED_TWO_REGRESSIONS');
})().catch(e=>{console.error(e);process.exitCode=1;});
