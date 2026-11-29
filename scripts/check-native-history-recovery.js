'use strict';
const fs=require('fs'),vm=require('vm'),assert=require('assert/strict');
const renderer=fs.readFileSync(require.resolve('../renderer.js'),'utf8');
const bridge=fs.readFileSync(require.resolve('../desktop-tauri/scripts/bridge-prefix.js'),'utf8');
const {createTransferLiveView}=require('../src/main/transfer-live-view');
async function run(){
 let live=createTransferLiveView();let revision='r1',disk={active:[],completed:[],failed:[],extraction:[]};
 const ctx={console,setTimeout,clearTimeout,Error,Map,Promise,JSON,localStorage:{setItem(){}},document:{getElementById(){return null;}},completedDownloads:[],failedDownloads:[],activeDownloads:[],defaultDir:'/tmp/test',renderDownloadingList(){},renderCompletedList(){},renderFailedList(){},updateTransferCounts(){},showToast(){},scheduleTransferSave(){},loadTransferHistory(_old,h){ctx.activeDownloads=h.active;ctx.completedDownloads=h.completed;ctx.failedDownloads=h.failed;},allocateTransferId:()=>1};
 ctx.window={__TAURI_INTERNALS__:{async invoke(_c,{channel,payload}={}){
  if(channel==='get-transfers-history')return {...live.merge(disk),revision};
  if(channel==='save-transfers-history'){if(payload.expectedRevision!==revision)throw '传输记录已更新，请重新读取后再保存';disk=payload;revision+='x';return {...disk,revision};}
 }},__TAURI__:{event:{listen(){}}}};
 vm.createContext(ctx);vm.runInContext(bridge,ctx);ctx.window.api={isElectron:true,getTransfersHistory:()=>vm.runInContext("ipcRenderer.invoke('get-transfers-history')",ctx),saveTransfersHistory:s=>{ctx.payload=s;return vm.runInContext("ipcRenderer.invoke('save-transfers-history',payload)",ctx);}};
 vm.runInContext(renderer.slice(renderer.indexOf('var transfersReady = false;'),renderer.indexOf('\nfunction scheduleTransferSave',renderer.indexOf('var transfersReady = false;'))),ctx);
 vm.runInContext(renderer.slice(renderer.indexOf('async function loadTransferHistory('),renderer.indexOf('// 载入历史与并发数')),ctx);
 vm.runInContext('transfersReady=true',ctx);await ctx.window.api.getTransfersHistory();
 live.register({originalIndex:1,url:'https://example.test/f',targetDir:'/tmp/test',name:'f'});live.update({index:1,status:'completed',savePath:'/tmp/test/f',verification:{status:'quick'}});disk=live.merge(disk);revision='r2';ctx.completedDownloads=disk.completed;
 vm.runInContext('syncTransfersToStorage()',ctx);for(let i=0;i<20;i++)await Promise.resolve();
 assert.equal(vm.runInContext('transferHistoryConflict',ctx),false,'native conflict must recover instead of permanently freezing');
 assert.equal(ctx.completedDownloads.length,1);
 // A local unconfirmed task cannot be silently dropped by recovery.
 ctx.activeDownloads=[{originalIndex:99,url:'https://example.test/local',targetDir:'/tmp/test'}];await vm.runInContext('recoverTransferHistory()',ctx);
 assert.equal(vm.runInContext('transferHistoryConflict',ctx),true);assert.equal(ctx.activeDownloads.length,1);
 // Startup waiting row has no token yet; recovery must not discard it. A later
 // host-confirmed generation makes a subsequent explicit bounded recovery safe.
 const waiting=ctx.activeDownloads[0];
 live.register({...waiting,name:'local'});disk=live.merge(disk);revision='r2-confirmed';
 ctx.activeDownloads=[disk.active.find(t=>t.originalIndex===99)];
 await vm.runInContext('recoverTransferHistory()',ctx);
 assert.equal(vm.runInContext('transferHistoryConflict',ctx),false);assert.equal(ctx.activeDownloads[0].originalIndex,99);
 assert.equal(ctx.activeDownloads[0].status,'waiting');assert.equal(ctx.activeDownloads[0].restored,false);
 // Actual loader -> actual status event must consume the retained native ID.
 ctx.currentQueue=[];ctx.updateConnectionSample=()=>{};ctx.transferPathKey=String;
 vm.runInContext(renderer.slice(renderer.indexOf('function handleDownloadStatus('),renderer.indexOf('window.api.onDownloadStatus(handleDownloadStatus)')),ctx);
 const accepted=ctx.activeDownloads[0];
 ctx.handleDownloadStatus({index:99,status:'downloading',liveToken:accepted.liveToken});
 assert.equal(ctx.activeDownloads[0].status,'downloading');
 ctx.handleDownloadStatus({index:99,status:'completed',liveToken:accepted.liveToken,savePath:'/tmp/test/local'});
 assert.equal(ctx.activeDownloads.length,0);assert.equal(ctx.completedDownloads[0].originalIndex,99);assert.equal(ctx.completedDownloads[0].liveToken,accepted.liveToken);
 ctx.activeDownloads=[{...accepted,status:'waiting',liveToken:'replacement'}];vm.runInContext('transfersReady=false',ctx);
 ctx.handleDownloadStatus({index:99,status:'completed',liveToken:accepted.liveToken,savePath:'/tmp/test/local'});
 assert.equal(ctx.activeDownloads[0].status,'waiting','stale native status must not mutate replacement');
 await ctx.loadTransferHistory({}, {active:[{...accepted,live:false,status:'downloading'}],completed:[],failed:[]});
 assert.equal(ctx.activeDownloads[0].status,'paused');assert.notEqual(ctx.activeDownloads[0].originalIndex,99);assert.equal(ctx.activeDownloads[0].restored,true);
 ctx.completedDownloads=disk.completed;
 console.log('NATIVE_ACTUAL_LOADER_EVENTS_OK: live ID/status retained, completion consumed, stale token rejected, disk-only remains paused');
 // Host-persisted computed verification and unrelated tasks survive safe recovery.
 ctx.activeDownloads=[];live=createTransferLiveView();disk={...disk,completed:disk.completed.map(t=>({...t,verification:{status:'computed',actualMd5:'a'.repeat(32)}})),failed:[{originalIndex:2,name:'other',url:'https://example.test/other',savePath:'/tmp/test/other',status:'failed'}]};revision='r3';await vm.runInContext('recoverTransferHistory()',ctx);
 assert.equal(vm.runInContext('transferHistoryConflict',ctx),false);assert.equal(ctx.completedDownloads[0].verification.status,'computed');assert.equal(ctx.failedDownloads.length,1);
 // Exercise the actual manual MD5 function: host acknowledgement advances CAS,
 // client reads it back without submitting a stale completion snapshot.
 vm.runInContext(renderer.slice(renderer.indexOf('var manualMd5Run = null;'),renderer.indexOf('if (window.api.onMd5VerificationProgress')),ctx);
 let verifiedCalls=0;
 ctx.window.api.verifyTransferMd5=async request=>{
  verifiedCalls++;assert.equal(request.transfer.liveToken,disk.completed[0].liveToken);
  disk={...disk,completed:disk.completed.map(t=>({...t,verification:{status:'computed',actualMd5:'b'.repeat(32)}}))};revision='r4';
  return {verification:disk.completed[0].verification};
 };
 await vm.runInContext('runCompletedMd5(completedDownloads.slice())',ctx);
 assert.equal(verifiedCalls,1);assert.equal(ctx.completedDownloads[0].verification.actualMd5,'b'.repeat(32));
 assert.equal(ctx.failedDownloads.length,1);assert.equal(vm.runInContext('transferHistoryConflict',ctx),false);
 console.log('NATIVE_HISTORY_RECOVERY_OK: real bridge conflict, live projection, native recovery, unconfirmed task fence, manual MD5 acknowledgement/reload and unrelated tasks');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
