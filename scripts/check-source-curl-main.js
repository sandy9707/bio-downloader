'use strict';
// Real main IPC/selection/settings/lane/final checks; injected transfer executor,
// not a claim of real curl transport (that has independent loopback tests).
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib'),crypto=require('node:crypto');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'source-curl-main-'));
process.env.BIODL_HEADLESS='1';process.env.BIODL_LITE_DATA_DIR=path.join(root,'profile');
require('./check-native-app');
const bytes=zlib.gzipSync(Buffer.from('@read\nAAAA\n+\nIIII\n'));
const md5=b=>crypto.createHash('md5').update(b).digest('hex');
let calls=[],failure=null,body=bytes,qtransCalls=0,emitThrottle=false;
require('../src/main/qtrans').eligible=()=>{qtransCalls++;throw Error('automatic QTrans stole plan');};
require('../src/main/native-download').startNativeDownload=(options,onEvent)=>{
 calls.push(options);
 return {cancel(){},promise:Promise.resolve().then(()=>{
  if(emitThrottle)onEvent({type:'retry',status:429,retryAfter:'1',waitMs:1000});
  if(failure)throw Object.assign(Error(failure),{code:failure});
  fs.writeFileSync(options.filename,body);onEvent({type:'progress',receivedBytes:body.length,totalBytes:body.length,speedBps:1024});
  return {size:body.length};
 })};
};
const main=require('../main');
const events=[];main.eventBus.on('download-status',e=>events.push(e));
const submit=(id,extra={})=>main.callIpcHandler('start-download',{files:[{url:`https://download.cncb.ac.cn/gsa/CRA1/CRR1/file${id}.fastq.gz`,name:`file${id}.fastq.gz`,source:'cncb',size:body.length,md5:md5(body),originalIndex:id,...extra}],targetDir:path.join(root,'files'),maxConcurrent:1});
(async()=>{
 const initial=await main.callIpcHandler('get-settings');assert.equal(initial.downloadEngineSchema,3);
 let r=await submit(1);assert.equal(r.completed,1,JSON.stringify(r));
 assert.equal(calls[0].rangeTransport,'curl-range');assert.equal(calls[0].connections,24);assert.equal(calls[0].adaptiveSegments,true);assert(path.isAbsolute(calls[0].curlBinary));
 assert.equal(r.outcomes[0].verification.status,'verified');assert.equal(r.outcomes[0].verification.gzipVerified,true);assert.equal(qtransCalls,0);
 for(const code of ['VALIDATOR_REQUIRED','RANGE_INVALID','UNSUPPORTED_URL','CURL_BINARY_REQUIRED']){
  failure=code;const id=calls.length+10;r=await submit(id);assert.equal(r.completed,0);assert.equal(calls.at(-1).rangeTransport,'curl-range');assert(!events.some(e=>e.index===id&&e.engine==='aria2'));
 }
 failure=null;
 // Profile journals (including published targets with no adjacent part) outrank
 // the fresh source default. Preserve the old recovery selector and options.
 const recovery=require('../src/main/native-transfer/cncb-recovery');
 const oldSelect=recovery.selectRecovery;
 const profileFile=path.join(root,'files','file29.fastq.gz');
 const directory=path.join(root,'profile','cncb-recovery-journals');fs.mkdirSync(directory,{recursive:true});
 const {Journal,digest}=require('../src/main/native-transfer/journal');
 const j=await Journal.open(recovery.recoveryJournalPath(profileFile,directory),true);
 await j.append({type:'header',version:2,sourceKey:digest('https://download.cncb.ac.cn/gsa/CRA1/CRR1/file29.fastq.gz'),size:bytes.length,etag:'"test"',blockSize:8*1024*1024,transferId:crypto.randomUUID()});await j.close();
 recovery.selectRecovery=async options=>{assert(options.journalExists);return {connections:2,journalDirectory:directory};};
 r=await submit(29);assert.equal(r.completed,1,JSON.stringify(r));assert.equal(calls.at(-1).rangeTransport,'axios');assert.equal(calls.at(-1).journalDirectory,directory);
 recovery.selectRecovery=oldSelect;
 await main.callIpcHandler('save-settings',{sourceDownloadPolicies:{gsa:{mode:'custom',engine:'native',rangeTransport:'axios'}}});
 r=await submit(30);assert.equal(r.completed,1);assert.equal(calls.at(-1).rangeTransport,'axios');assert.equal(qtransCalls,0);
 await main.callIpcHandler('save-settings',{sourceDownloadPolicies:{gsa:{mode:'default'}}});
 body=Buffer.from(bytes);body[body.length-8]^=1;r=await submit(31);assert.equal(r.completed,0);assert(fs.existsSync(path.join(root,'files','file31.fastq.gz')));
 await assert.rejects(main.callIpcHandler('save-settings',{sourceDownloadPolicies:{gsa:{mode:'custom',engine:'curl'}}}));
 await main.callIpcHandler('save-settings',{downloadEngines:{http:'native',bio:'inherit'},downloadEngineModes:{http:'custom'}});
 await main.callIpcHandler('save-settings',{downloadEngines:{http:'aria2',bio:'inherit'},downloadEngineModes:{http:'custom'}});
 const saved=await main.callIpcHandler('get-settings');assert.equal(saved.downloadEngines.http,'aria2');assert.equal(saved.downloadEngineModes.http,'custom');
 body=bytes;emitThrottle=true;
 await main.callIpcHandler('save-settings',{downloadEngineModes:{http:'default'}});
 r=await submit(40);assert.equal(r.completed,1);emitThrottle=false;
 const cooldown=require('../src/main/cncb-cooldown-store').createCooldownStore({directory:path.join(root,'profile')});assert(cooldown.read('transfer')>Date.now(),'internal retry persists shared source cooldown without recovery');
 console.log('PASS real main IPC: curl default/options, custom axios, no QTrans/recovery steal, no compatibility aria fallback, full gzip failure preserves file, schema save validation');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{
 await main.callIpcHandler('cancel-download');assert(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('source-curl-main-'));fs.rmSync(root,{recursive:true,force:true});
});
