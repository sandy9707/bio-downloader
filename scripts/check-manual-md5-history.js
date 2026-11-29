'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..'),source=fs.readFileSync(path.join(root,'main.js'),'utf8');
const {createTransferLiveView}=require('../src/main/transfer-live-view');
const {createTransfersStore}=require('../src/main/transfers-store');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-md5-history-'));
async function test(mode){
 const savePath=path.join(temp,mode+'.bin');fs.writeFileSync(savePath,'fixture bytes');
 const store=createTransfersStore(path.join(temp,mode+'.json'));let view=createTransferLiveView();
 view.register({originalIndex:12,url:'https://example.invalid/file',targetDir:temp,savePath});view.update({index:12,status:'completed',verification:{status:'quick-checked',tailEvidence:{status:'adopted',receipt:'synthetic'}}});store.save(view.merge(store.read()));
 const row=store.read().completed[0],handlers={};let calls=0;
 if(mode==='restart')view=createTransferLiveView();
 const manualMd5={verify:async()=>{calls++;if(mode==='file-change')fs.appendFileSync(savePath,'changed');if(mode==='live-change')view.register({...row,status:'waiting'});if(mode==='token-change'){const h=store.read();h.completed[0].liveToken='replacement-generation';store.save(h);}return {verification:{status:'computed',actualMd5:'synthetic-local-digest',actualSize:13}};}};
 const transfersStore=mode==='cas-failure'?{read:store.read,save(){throw Object.assign(Error('fixture CAS conflict'),{code:'TRANSFER_HISTORY_CONFLICT'});}}:store;
 const context=vm.createContext({manualMd5,transfersStore,transferLiveView:view,fs,path,require:p=>require(path.resolve(root,p)),ipcMain:{handle:(name,fn)=>handlers[name]=fn}});
 vm.runInContext(source.slice(source.indexOf("ipcMain.handle('verify-transfer-md5'"),source.indexOf("ipcMain.handle('cancel-transfer-md5'")),context);
 const payload={id:'synthetic-check',savePath,file:{url:row.url},transfer:{originalIndex:row.originalIndex,url:row.url,targetDir:row.targetDir,liveToken:mode==='forged-token'?'wrong':row.liveToken}};
 const run=()=>handlers['verify-transfer-md5']({sender:{send(){},isDestroyed:()=>false}},payload);
 if(mode==='normal'||mode==='restart'){
  const result=await run();assert.equal(result.verification.status,'computed');assert.equal(store.read().completed[0].verification.status,'computed','successful check must persist before returning');assert.equal(view.merge(store.read()).completed[0].verification.status,'computed','live projection must not restore quick-checked');assert.equal(store.read().completed[0].verification.tailEvidence.status,'adopted');if(mode==='normal')assert.equal(view.get(12).verification.tailEvidence.status,'adopted');store.save(view.merge(store.read()));assert.equal(store.read().completed[0].verification.status,'computed','next live merge/save must not revert manual result');
 }else {await assert.rejects(run);assert.equal(store.read().completed[0].verification.status,'quick-checked');assert.equal(view.get(12).verification.status,'quick-checked');if(mode==='forged-token')assert.equal(calls,0);}
 console.log('PASS_MANUAL_MD5_HISTORY',mode);
}
(async()=>{try{for(const mode of ['normal','restart','forged-token','file-change','token-change','live-change','cas-failure'])await test(mode);}finally{assert(temp.startsWith(path.join(os.tmpdir(),'biodl-md5-history-')));fs.rmSync(temp,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
