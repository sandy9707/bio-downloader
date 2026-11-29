'use strict';
// Create a genuine pre-curl axios recovery journal, then resume through current
// main IPC under the fresh GSA curl default. All HTTP is loopback-only.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),crypto=require('node:crypto'),zlib=require('node:zlib'),assert=require('node:assert/strict');
const {isMainThread}=require('node:worker_threads');
function redirect(base){
 require('./check-native-app');const axios=require('axios'),adapter=axios.getAdapter('http');
 axios.defaults.adapter=config=>{const url=new URL(config.url);assert.equal(url.hostname,'download.cncb.ac.cn');return adapter({...config,url:base+url.pathname,proxy:false,httpsAgent:undefined,httpAgent:undefined});};
}
if(!isMainThread)redirect(process.env.BIODL_LEGACY_RECOVERY_LOOPBACK);
async function run(){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'curl-legacy-recovery-'))),profile=path.join(root,'profile'),out=path.join(root,'files');fs.mkdirSync(out);fs.mkdirSync(profile);
 process.env.BIODL_HEADLESS='1';process.env.BIODL_LITE_DATA_DIR=profile;
 const data=zlib.gzipSync(Buffer.from('@fixture\nAAAA\n+\nIIII\n')),url='https://download.cncb.ac.cn/gsa/CRA1/CRR1/file.fastq.gz',filename=path.join(out,'file.fastq.gz'),md5=crypto.createHash('md5').update(data).digest('hex');let requests=0;
 const server=http.createServer((req,res)=>{requests++;const match=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');const lo=match?+match[1]:0,hi=match?.[2]?+match[2]:data.length-1;res.writeHead(match?206:200,{'Content-Length':hi-lo+1,ETag:'"legacy"',...(match?{'Content-Range':`bytes ${lo}-${hi}/${data.length}`}:{})});res.end(req.method==='HEAD'?undefined:data.subarray(lo,hi+1));});
 let main;
 try{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;process.env.BIODL_LEGACY_RECOVERY_LOOPBACK=base;redirect(base);
  const threads=require('node:worker_threads'),RealWorker=threads.Worker;
  threads.Worker=class extends RealWorker{constructor(entry,options){super(entry,{...options,execArgv:['--require',__filename]});}};
  const recovery=require('../src/main/native-transfer/cncb-recovery'),manifest={url,size:data.length,md5,provenance:'cncb-official-manifest'},journalDirectory=path.join(profile,'cncb-recovery-journals');fs.mkdirSync(journalDirectory);
  const opts=recovery.buildCncbRecoveryOptions({url,manifest,connections:2,journalDirectory});
  const seed=await require('../src/main/native-download').startNativeDownload({url,filename,rangeTransport:'axios',proxy:false,...opts}).promise;
  assert(seed.remoteChecksumVerified&&seed.gzipVerified);const journal=recovery.recoveryJournalPath(filename,journalDirectory),saved=fs.readFileSync(journal);
  require('../src/main/cncb-source').createCncbSource=()=>async()=>({state:'official_file_link',files:[{url,name:'file.fastq.gz',size:data.length,md5,format:'fastq',source:'cncb',manifestProvenance:'cncb-official-manifest'}]});
  main=require('../main');
  const file=(await main.callIpcHandler('check-download-size',{type:'ebi_raw',inputVal:'CRR1',source:'cncb-fastq'}))[0];
  assert.equal(require('../src/main/download-engines').resolveDownloadPlan(file,await main.callIpcHandler('get-settings')).rangeTransport,'curl-range');
  const submit=id=>main.callIpcHandler('start-download',{files:[{...file,folder:'',originalIndex:id}],targetDir:out,maxConcurrent:1});
  const r=await submit(1);assert.equal(r.completed,1,JSON.stringify(r));assert.equal(r.outcomes[0].rangeTransport,'axios');assert(r.outcomes[0].verification.transport.remoteChecksumVerified);assert(r.outcomes[0].verification.transport.gzipVerified);assert.deepEqual(fs.readFileSync(filename),data);
  await main.callIpcHandler('save-settings',{cncbRecoveryEnabled:false});const before=fs.readFileSync(journal);const disabled=await submit(2);assert.equal(disabled.completed,0);assert.equal(disabled.outcomes[0].errorCode,'RECOVERY_STATE');assert.deepEqual(fs.readFileSync(journal),before);assert.deepEqual(fs.readFileSync(filename),data);assert(saved.length>0);
  console.log('SOURCE_CURL_LEGACY_RECOVERY_OK',JSON.stringify({requests,oldTransport:'axios',freshTransport:'curl-range',md5,gzip:true,optOutPreserved:true}));
 }finally{await main?.callIpcHandler('cancel-download');server.closeAllConnections();await new Promise(r=>server.close(r));assert(path.dirname(root)===fs.realpathSync(os.tmpdir())&&path.basename(root).startsWith('curl-legacy-recovery-'));fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module&&isMainThread)run().catch(e=>{console.error(e);process.exitCode=1;});
