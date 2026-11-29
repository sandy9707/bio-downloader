'use strict';
require('./hra-test-network-guard.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {queryHraProject}=require('../src/main/hra-project');
const {createHraProbe}=require('../src/main/hra-probe');
const {createCncbPage}=require('../src/main/cncb-source');
const acc='HRA006275',site='https://ngdc.cncb.ac.cn/gsa-human/',archive=`https://download.cncb.ac.cn/gsa-human/${acc}/`;
const rows=Array.from({length:44},(_,i)=>({runAcc:`HRR${1476867+Math.floor(i/2)}`,runFileName:`file${i}.fq.gz`,studyAcc:acc}));
const calls=[], probes=[];
const page=createCncbPage(async(url,options)=>{
 calls.push({url,method:options.method||'GET'});assert.notEqual(options.method,'HEAD');
 let data;
 if(url===site+'browse/'+acc)data=`<html><input id="idacc" value="${acc}"><div class="col-md-2"><b>访问方式：</b></div><div>Open access</div><div class="panel"><div class="panel-heading">数据下载</div><a href="${archive}">HTTPS</a></div></html>`;
 else if(url.includes('runinstudy')){const p=+new URL(url).searchParams.get('pageNo');data=JSON.stringify({accession:acc,pageNo:p,pageSize:20,totalCount:44,runViews:rows.slice((p-1)*20,p*20)});}
 else if(url.includes('runDetail')){const run=url.split('/').pop();data=`<html><ol class="breadcrumb"><li><a href="${site}browse/${acc}">${acc}</a></li><li class="active">${run}</li></ol><table><tr><th>文件名称</th><th>下载</th></tr>${rows.filter(r=>r.runAcc===run).map(r=>`<tr><td>${r.runFileName}</td><td><a href="${archive}${run}/${r.runFileName}">HTTPS</a><a href="ftp://download.big.ac.cn/gsa-human/${acc}/${run}/${r.runFileName}">FTP</a></td></tr>`).join('')}</table></html>`;}
 else if(url===archive)data=`<html><h1>Index of /gsa-human/${acc}/</h1><pre>${[...new Set(rows.map(r=>r.runAcc))].map(r=>`<a href="${r}/">${r}/</a>`).join('')}</pre></html>`;
 else throw Error('unexpected metadata '+url);
 return {status:200,headers:{},data};
});
const transport=async(url,options)=>{probes.push({url,method:options.method});return {status:200,headers:{'content-length':'123'}};};
const hraProbe=createHraProbe({https:transport,ftp:transport,resolveRun:input=>require('../src/main/hra-project').resolveHraRun(input,{page})}), handlers={};
const main=fs.readFileSync(require.resolve('../main.js'),'utf8');
const ctx={AbortController,queryHraProject,cncbPage:page,hraProbe,hraEvidence:require('../src/main/hra-file-evidence').createHraFileEvidence(),projectMetadataJobs:new Map(),projectSources:{cancel:()=>false},ipcMain:{handle:(n,f)=>handlers[n]=f}};
vm.runInNewContext(main.slice(main.indexOf("ipcMain.handle('query-bioproject'"),main.indexOf("ipcMain.handle('query-biosample'")),ctx);
(async()=>{
 const event={sender:{id:9}}, result=await handlers['query-bioproject'](event,{project:acc,checkId:'query'});
 assert.equal(result.files.length,44);assert.equal(probes.length,0);assert.equal(calls.length,4, 'first table only project and three metadata pages');
 const queryMetadataRequests=calls.length;
 assert(result.metadataComplete);assert(result.files.every(f=>f.needsSourceResolution && !f.httpsUrl && !f.ftpUrl));
 const first=result.files[0].fileKey;
 for(const protocol of ['https','ftp']){const r=await handlers['check-hra-source'](event,{accession:acc,fileKeys:[first],protocol,checkId:'first'});assert.equal(r[0].state,'available');}
 assert.equal(calls.length,5,'two protocols reuse one Run metadata request');
 assert.equal(probes.length,2);assert(probes.every(p=>p.url.endsWith(rows[0].runFileName)));
 await handlers['check-hra-source'](event,{accession:acc,fileKeys:result.files.slice(1).map(f=>f.fileKey),protocol:'https',checkId:'manual'});
 assert.equal(probes.length,45);
 const bridge=fs.readFileSync(require.resolve('../preload.js'),'utf8');let api;
 vm.runInNewContext(bridge,{require:()=>({contextBridge:{exposeInMainWorld:(_n,a)=>api=a},ipcRenderer:{invoke:(channel,payload)=>({channel,payload})}})});
 assert.equal(api.checkHraSource({accession:acc}).channel,'check-hra-source');
 for(const file of ['../packages/cli/server.js','../desktop-tauri/sidecar/dispatch.cjs','../packages/web/web-bridge.js'])assert(fs.readFileSync(require.resolve(file),'utf8').includes("'check-hra-source'"));
 console.log(JSON.stringify({kind:'real-main-handlers-real-parser-synthetic-transport',files:44,runs:22,queryMetadataRequests,totalMetadataAfterManualCheck:calls.length,queryFileProbes:0,firstRowProbes:2,manualRemainingHttps:43,previousAuditedMetadataRequests:49}));
})().catch(e=>{console.error(e);process.exitCode=1;});
