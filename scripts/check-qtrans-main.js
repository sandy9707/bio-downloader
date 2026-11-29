'use strict';
// Current host contract: fresh GSA uses curl, explicit source choices cannot be
// stolen by automatic QTrans. QTrans adapter lifecycle remains in check-qtrans.test.js.
require('./check-native-app');require('./source-test-process-guard.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib');
async function regression(){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'qtrans-route-policy-'))),out=path.join(root,'out');
 process.env.BIODL_HEADLESS='1';process.env.BIODL_LITE_DATA_DIR=path.join(root,'profile');
 const data=zlib.gzipSync('@fixture\nAAAA\n+\nIIII\n'),md5=crypto.createHash('md5').update(data).digest('hex');let base,options=[],hold=false,release,started;
 const server=http.createServer((req,res)=>{
  const send=()=>{if(res.headersSent||res.destroyed)return;const m=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');const a=m?+m[1]:0,b=m?.[2]?+m[2]:data.length-1;res.writeHead(m?206:200,{'Content-Length':b-a+1,ETag:'"route"',...(m?{'Content-Range':`bytes ${a}-${b}/${data.length}`}:{})});res.end(req.method==='HEAD'?undefined:data.subarray(a,b+1));};
  if(hold){hold=false;release=send;started?.();}else send();
 });let main;
 try{
  await new Promise(r=>server.listen(0,'127.0.0.1',r));base=`http://127.0.0.1:${server.address().port}`;
  const axios=require('axios'),adapter=axios.getAdapter('http');axios.defaults.adapter=c=>{const u=new URL(c.url);assert.equal(u.hostname,'download.cncb.ac.cn');return adapter({...c,url:base+u.pathname,proxy:false,httpsAgent:undefined,httpAgent:undefined});};
  const threads=require('node:worker_threads'),RealWorker=threads.Worker;threads.Worker=class extends RealWorker{constructor(entry,opts){super(entry,{...opts,execArgv:['--require',require.resolve('./check-native-app'),'--require',require.resolve('./source-test-process-guard.cjs')]});}};
  const native=require('../src/main/native-download'),start=native.startNativeDownload;native.startNativeDownload=(input,event)=>{options.push(input);return start({...input,url:base+new URL(input.url).pathname},event);};
  const engines=require('../src/main/download-engines'),aria=engines.runAria;let ftpUrl;
  engines.runAria=async input=>{if(input.url.startsWith('ftp://')){ftpUrl=input.url;fs.writeFileSync(input.filename,data,{flag:'wx'});return;}return aria(input);};
  require('../src/main/qtrans').attempt=()=>{throw Error('automatic QTrans stole explicit/default source plan');};
  const source=run=>({name:run+'.fastq.gz',url:`https://download.cncb.ac.cn/gsa/CRA1/${run}/${run}.fastq.gz`,size:data.length,md5,source:'cncb',format:'fastq',manifestProvenance:'cncb-official-manifest'});
  require('../src/main/cncb-source').createCncbSource=()=>async run=>({state:'official_file_link',files:[source(run)]});
  const human={accession:'HRA1',run:'HRR1',name:'HRR1.fastq.gz',size:data.length,md5,httpsUrl:'https://download.cncb.ac.cn/gsa-human/HRA1/HRR1/HRR1.fastq.gz',ftpUrl:'ftp://download.big.ac.cn/gsa-human/HRA1/HRR1/HRR1.fastq.gz'};let access='open';
  require('../src/main/hra-project').queryHraProject=async accession=>({access,accession,files:access==='open'?[human]:[]});
  main=require('../main');const call=(name,args)=>main.callIpcHandler(name,args),submit=(file,id)=>call('start-download',{files:[{...file,originalIndex:id}],targetDir:out,maxConcurrent:1});
  const get=async run=>(await call('check-download-size',{type:'ebi_raw',inputVal:run,source:'cncb-fastq'}))[0];
  const check=async(promise,engine)=>{const r=await promise;assert.equal(r.completed,1,JSON.stringify(r));assert.equal(r.outcomes[0].engine,engine);assert.deepEqual(fs.readFileSync(r.outcomes[0].savePath),data);return r;};
  await check(submit(await get('CRR1'),1),'native');assert.equal(options.at(-1).rangeTransport,'curl-range');
  await check(submit({...await get('CRR2'),engine:'aria2'},2),'aria2');
  await call('save-settings',{sourceDownloadPolicies:{gsa:{mode:'custom',engine:'aria2'}}});await check(submit(await get('CRR3'),3),'aria2');
  await call('save-settings',{sourceDownloadPolicies:{gsa:{mode:'default'}}});await check(submit({...await get('CRR4'),engine:'qtrans'},4),'native');
  await call('query-bioproject',{project:'HRA1'});const hra={name:human.name,url:human.httpsUrl,hraAccession:'HRA1',size:data.length,md5,source:'cncb',format:'fastq'};
  await check(submit({...hra,name:'explicit-https.gz',transport:'https'},5),'native');
  await check(submit({...hra,name:'explicit-ftp.gz',url:human.ftpUrl,transport:'ftp',isFtp:true},6),'aria2');assert.equal(ftpUrl,human.ftpUrl);
  // Preserve the previous live HRA access-revocation contract on the new route.
  const began=new Promise(r=>{started=r;});hold=true;const pending=submit({...hra,name:'revoked.gz'},7);await began;
  access='controlled';await call('query-bioproject',{project:'HRA1'});
  let timeout;const denied=await Promise.race([pending,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('revocation did not terminate held curl within 3 seconds')),3000);})]).finally(()=>clearTimeout(timeout));
  assert.equal(denied.completed,0,'HRA access revoked during curl must not complete');assert.match(denied.outcomes[0].speed,/授权|访问|撤销/);assert.equal(denied.outcomes[0].status,'failed');assert(!fs.existsSync(path.join(out,'revoked.gz')),'held probe must not publish a destination');
  access='open';await call('query-bioproject',{project:'HRA1'});
  const lane=require('../src/main/direct-source-policy').acquireTransfer;const releaseLane=await lane(hra.url);const before=options.length;
  const queuedNotice=new Promise(resolve=>{const listener=e=>{if(e.index===8&&e.phase==='source-queue'){main.eventBus.off('download-status',listener);resolve();}};main.eventBus.on('download-status',listener);});
  const queued=submit({...hra,name:'queued-revoked.gz'},8);await queuedNotice;access='controlled';await call('query-bioproject',{project:'HRA1'});releaseLane();
  const queueDenied=await queued;assert.equal(queueDenied.completed,0,'queue admission evidence cannot disappear while waiting for source lane');assert.equal(options.length,before,'revoked queued task must not start native IO');
  console.log('PASS actual host default curl/custom aria/task aria/HRA protocol choices and live source revocation; QTrans cannot steal plan');
 }finally{release?.();await main?.callIpcHandler('cancel-download');server.closeAllConnections();await new Promise(r=>server.close(r));assert(path.dirname(root)===fs.realpathSync(os.tmpdir())&&path.basename(root).startsWith('qtrans-route-policy-'));fs.rmSync(root,{recursive:true,force:true});}
}
if(require.main===module)regression().catch(e=>{console.error(e);process.exitCode=1;});
