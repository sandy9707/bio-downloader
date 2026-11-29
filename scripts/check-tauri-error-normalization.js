'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const prefix=fs.readFileSync(require.resolve('../desktop-tauri/scripts/bridge-prefix.js'),'utf8');
const preload=fs.readFileSync(require.resolve('../preload.js'),'utf8');
const renderer=fs.readFileSync(require.resolve('../renderer.js'),'utf8');
let failure='Invalid predecessor active token',success;
const notices=[],file={originalIndex:42,name:'fixture',status:'paused',targetDir:'/fixture',liveToken:'fixture'};
const window={__TAURI_INTERNALS__:{invoke:async(_,{channel})=>{if(channel==='resume-download')return {resumed:false};if(failure!==undefined)throw failure;return success;}},__TAURI__:{event:{listen(){}}}};
const ctx=vm.createContext({window,console,require:()=>({contextBridge:{exposeInMainWorld:(key,value)=>window[key]=value},ipcRenderer:null}),activeDownloads:[file],defaultDir:'/fixture',maxConcurrentDownloadsSetting:1,showToast:m=>notices.push(m),renderDownloadingList(){},updateTransferCounts(){}});
vm.runInContext(prefix+'\n globalThis.testIpc=ipcRenderer;',ctx);
ctx.require=()=>({contextBridge:{exposeInMainWorld:(key,value)=>window[key]=value},ipcRenderer:ctx.testIpc});
vm.runInContext('(function(){'+preload+'})()',ctx);
const start=renderer.indexOf('async function resumeTransferFile('),end=renderer.indexOf('\n}',start)+2;vm.runInContext(renderer.slice(start,end),ctx);
(async()=>{
 await ctx.resumeTransferFile(42);assert.match(notices.at(-1),/Invalid predecessor active token/);assert.doesNotMatch(notices.at(-1),/undefined/);assert.equal(file.status,'paused');
 for(const value of ['safe string',{message:'structured safe',code:'KNOWN_CODE'},new Error('existing'),null,{private:'NEVER_RENDER'},42]){
  failure=value;try{await window.api.startDownload([], '/fixture');assert.fail('must reject');}catch(error){assert.equal(error.name,'Error');assert.equal(typeof error.message,'string');assert(error.message.length>0);assert(!error.message.includes('NEVER_RENDER'));if(value?.code)assert.equal(error.code,value.code);}
 }
 failure=undefined;for(const value of [{success:false,error:'business refusal'},{success:true},null]){success=value;assert.equal(await window.api.startDownload([], '/fixture'),value,'resolved refusal/success unchanged');}
 console.log('PASS real bridge-prefix + preload + renderer resume string error, paused retention, structured code, opaque error safety and unchanged resolved semantics');
})().catch(e=>{console.error(e);process.exitCode=1;});
