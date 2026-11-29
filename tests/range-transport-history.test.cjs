'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {resolveDownloadPlan}=require('../src/main/download-engines');
const source=fs.readFileSync(path.join(__dirname,'../renderer.js'),'utf8');
const url='https://download.cncb.ac.cn/gsa2/CRA000001/CRR000001/a.fastq.gz';
function harness(){
 const calls=[], noop=()=>{};let progress;
 const api={isElectron:true,resumeDownload:async()=>({success:true,resumed:false}),startDownload:async(...args)=>calls.push(args),onDownloadStatus:noop,onDownloadProgress:fn=>{progress=fn;}};
 const c=vm.createContext({console,Date,Set,WeakSet,Promise,Array,Math,window:{api},document:{getElementById:()=>null},defaultDir:'/fixture',maxConcurrentDownloadsSetting:2,currentQueue:[],tabStates:{},activeDownloads:[],failedDownloads:[],completedDownloads:[],transferHistoryConflict:false,transferEventRevision:0,transfersReady:false,manualMd5Run:null,
 showToast:noop,switchTab:noop,switchTransferSubTab:noop,renderDownloadingList:noop,renderFailedList:noop,renderCompletedList:noop,updateTransferCounts:noop,updateConnectionSample:noop,updateGlobalTotalSpeed:noop,scheduleTransferSave:noop,syncTransfersToStorage:noop,transferProgressView:()=>({percentage:0,total:100,received:0})});
 const load=(a,b)=>vm.runInContext(source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a))),c);
 load('let nextTransferId','// ---- 全部任务操作');
 load('let mismatchQueueBusy','// Manual MD5 checks');
 load('function transferSnapshot()','function syncTransfersToStorage()');
 load('async function loadTransferHistory(','// 载入历史与并发数');
 load('function sourceWaitingText(','// External engines may go silent');
 const task={name:'a.fastq.gz',url,originalIndex:1,targetDir:'/fixture',status:'waiting',size:100};c.activeDownloads.push(task);
 return {c,calls,progress:data=>progress(data),status:data=>c.handleDownloadStatus({index:1,...data})};
}
test('actual connecting/pause/snapshot/restore/resume retains curl without journal',async()=>{
 const h=harness();h.status({status:'downloading',phase:'connecting',engine:'native',rangeTransport:'curl-range'});h.status({status:'paused'});
 const history=JSON.parse(JSON.stringify(h.c.transferSnapshot()));assert.equal(history.active[0].rangeTransport,'curl-range');
 await h.c.loadTransferHistory({},history);const id=h.c.activeDownloads[0].originalIndex;await h.c.resumeSingleDownload(id);
 const file=h.calls[0][0][0];assert.equal(file.rangeTransport,'curl-range');assert.equal(resolveDownloadPlan(file).rangeTransport,'curl-range');assert.equal(file.nativeBinding,undefined);
});
test('actual failed terminal record and retry retain curl in both levels',async()=>{
 const h=harness();h.status({status:'failed',engine:'native',rangeTransport:'curl-range',savePath:'/fixture/a.fastq.gz'});
 assert.equal(h.c.failedDownloads[0].rangeTransport,'curl-range');assert.equal(h.c.failedDownloads[0].fileObj.rangeTransport,'curl-range');
 await h.c.retryFailedDownload(0);assert.equal(resolveDownloadPlan(h.calls[0][0][0]).rangeTransport,'curl-range');
});
test('actual completion and mismatch requeue retain transport including host top-level history',async()=>{
 for(const topOnly of [false,true]) {
  const h=harness();h.status({status:'completed',engine:'native',rangeTransport:'curl-range',savePath:'/fixture/a.fastq.gz',verification:{status:'mismatch',expectedMd5:'a'.repeat(32)}});
  const item=h.c.completedDownloads[0];assert.equal(item.rangeTransport,'curl-range');assert.equal(item.fileObj.rangeTransport,'curl-range');
  if(topOnly)delete item.fileObj.rangeTransport;
  await h.c.queueMismatches([item]);assert.equal(resolveDownloadPlan(h.calls[0][0][0]).rangeTransport,'curl-range');
 }
});
test('progress retains only allowed enum/null; missing old history remains axios and spoof URL rejects',async()=>{
 const h=harness();h.progress({index:1,engine:'native',rangeTransport:'curl-range'});assert.equal(h.c.activeDownloads[0].rangeTransport,'curl-range');
 h.progress({index:1,rangeTransport:'bad'});assert.equal(h.c.activeDownloads[0].rangeTransport,'curl-range');
 h.status({status:'downloading',engine:'aria2',rangeTransport:null});assert.equal(h.c.activeDownloads[0].rangeTransport,null);
 h.status({status:'downloading',rangeTransport:'bad'});assert.equal(h.c.activeDownloads[0].rangeTransport,null);
 const old=harness();old.c.activeDownloads[0].engine='native';old.c.activeDownloads[0].status='paused';await old.c.resumeSingleDownload(1);assert.equal(resolveDownloadPlan(old.calls[0][0][0]).rangeTransport,'axios');
 assert.throws(()=>resolveDownloadPlan({url:'https://evil.example/a',engine:'native',rangeTransport:'curl-range',source:'gsa'}),/URL/);
});
