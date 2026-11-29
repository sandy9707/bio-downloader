'use strict';
// Real renderer actions + verbatim main admission + live-view; synthetic history, no network/GUI.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const renderer=fs.readFileSync(path.join(__dirname,'../renderer.js'),'utf8');
const main=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
const {createTransferLiveView}=require('../src/main/transfer-live-view');
const admission=main.slice(main.indexOf('  if (transferLiveView) {\n    // Validate the whole batch'),main.indexOf('  // Default desktop history remains renderer-owned.'));
assert(admission.includes('Invalid predecessor active token'));
async function scenario(inheritedProof=false,batch=false){
 const view=createTransferLiveView();let history={active:[],completed:[],failed:[]};const submitted=[],toasts=[];
 const old={originalIndex:17,name:'retry.bin',url:'https://example.invalid/retry',targetDir:'/synthetic',status:'waiting',size:100};
 view.register(old);view.update({index:17,status:'failed'});history=view.merge(history);const failed=history.failed[0],oldToken=failed.liveToken;
 if(inheritedProof)failed.fileObj={...failed,predecessorTokens:['old-active-proof']};
 const c=vm.createContext({console,Date,Set,Promise,Array,Math,defaultDir:'/synthetic',maxConcurrentDownloadsSetting:2,currentQueue:[],tabStates:{},activeDownloads:[],failedDownloads:[failed],transferHistoryConflict:false,window:{api:{}},document:{getElementById:()=>null},showToast:(...x)=>toasts.push(x),switchTab(){},switchTransferSubTab(){},renderDownloadingList(){},renderFailedList(){},updateTransferCounts(){}});
 const api=c.window.api;
 api.startDownload=async(files,targetDir)=>{
  submitted.push(files.map(f=>({...f})));
  const b=vm.createContext({files,targetDir,transferLiveView:view,getTransfersData:()=>history,transfersStore:{save:value=>{history=value;}}});
  vm.runInContext(admission,b);
  for(const file of files){const row=view.get(file.originalIndex);const local=c.activeDownloads.find(x=>x.originalIndex===row.originalIndex);Object.assign(local,{liveToken:row.liveToken,status:'downloading'});}
  return {success:true};
 };
 api.pauseDownload=async id=>{view.update({index:id,status:'paused',receivedBytes:40});history=view.merge(history);return {success:true,suspended:true};};
 api.resumeDownload=async()=>({success:true,resumed:false});
 vm.runInContext(renderer.slice(renderer.indexOf('let nextTransferId'),renderer.indexOf('// ---- 全部任务操作')),c);
 const beforeRetry=JSON.stringify(history);
 await assert.rejects(api.startDownload([{...old,originalIndex:99,replacesTerminal:{...failed,liveToken:'invalid-terminal-capability'}}],'/synthetic'),/Invalid terminal acknowledgement/);
 assert.equal(JSON.stringify(history),beforeRetry,'rejected retry cannot erase original failure');submitted.length=0;
 if(batch)await c.retryAllFailedDownloads();else await c.retryFailedDownload(0);
 assert.equal(c.activeDownloads[0]?.status,'downloading',JSON.stringify(toasts));
 const task=c.activeDownloads[0],id=task.originalIndex,newToken=task.liveToken;
 assert.notEqual(id,17);assert.notEqual(newToken,oldToken);
 assert.equal(submitted[0][0].liveToken,undefined,'fresh retry must not inherit terminal active-token claim');
 assert.equal(submitted[0][0].predecessorTokens,undefined,'client must never inherit server predecessor proofs');
 assert.equal(submitted[0][0].replacesTerminal.liveToken,oldToken);
 assert.equal(history.failed.length,0,'accepted replacement retires exact old failure');assert.equal(view.get(17),undefined);
 await c.pauseSingleDownload(id);assert.equal(task.status,'paused');await c.resumeSingleDownload(id);
 assert.equal(task.status,'downloading',JSON.stringify(toasts));assert.equal(submitted[1][0].liveToken,newToken);assert.equal(submitted[1][0].replacesTerminal,undefined);assert.equal(submitted[1][0].predecessorTokens,undefined);
 assert.equal(history.active.length,1);assert.equal(history.failed.length,0);
 // Reject replayed terminal capabilities and forged active capabilities, preserving history.
 const before=JSON.stringify(history);
 for(const bad of [{...old,originalIndex:id+50,liveToken:oldToken},{...old,originalIndex:id+51,replacesTerminal:submitted[0][0].replacesTerminal},{...old,originalIndex:id+52,predecessorTokens:[newToken]}]){
  await assert.rejects(api.startDownload([bad],'/synthetic'),/Invalid (predecessor|terminal)/);assert.equal(JSON.stringify(history),before);
 }
 console.log('PASS_FAILED_RETRY_PAUSE_RESUME',batch?'batch':'single',inheritedProof?'nested-old-proof':'terminal-token', 'old failure retired; forged/replayed capabilities rejected');
}
(async()=>{for(const batch of [false,true]){await scenario(false,batch);await scenario(true,batch);}})().catch(e=>{console.error(e);process.exitCode=1;});
