'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),crypto=require('node:crypto'),zlib=require('node:zlib');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-repair-main-'));
process.env.BIODL_HEADLESS='1';process.env.BIODL_LITE_DATA_DIR=path.join(temp,'profile');
process.env.BIODL_TEST_NETWORK_AUDIT=path.join(temp,'forbidden.log');fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'');
require('./check-native-app');
require('../src/main/bio-transfer-guard').bioSource=url=>url.includes('ftp.sra.ebi.ac.uk')?`http://127.0.0.1:${server.address().port}/guard`:null;
const payload=zlib.gzipSync(Buffer.from('@r\nACGT\n+\n!!!!\n'.repeat(20000)),{level:0});
const expectedMd5=crypto.createHash('md5').update(payload).digest('hex');let heads=0,ranges=0,whole=0,hold=false,rangeReady;
let heldResponse;
const server=http.createServer((req,res)=>{
 if(!['/guard','/reads'].includes(req.url)){console.log('MAIN_REPAIR_UNRELATED_REQUEST',req.method,req.url);res.writeHead(404);res.end();return;}
 if(req.url==='/guard'){
  const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);const start=+a,end=+b;
  res.writeHead(206,{etag:'"v1"','content-range':`bytes ${start}-${end}/${payload.length}`,'content-length':end-start+1});res.end(payload.subarray(start,end+1));return;
 }
 if(req.method==='HEAD'){heads++;res.writeHead(200,{etag:'"v1"','content-length':String(payload.length)});res.end();return;}
 if(!req.headers.range){whole++;res.writeHead(500);res.end();return;}
 ranges++;assert.equal(req.headers['if-match'],'"v1"');const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);const start=+a,end=+b;
 res.writeHead(206,{etag:'"v1"','content-range':`bytes ${start}-${end}/${payload.length}`});if(hold){heldResponse=res;res.flushHeaders();rangeReady();return;}res.end(payload.subarray(start,end+1));
});
const probe=require('../src/main/fastq-repair-probe'),fetcher=require('../src/main/fastq-repair-fetch');
const realProbe=probe.probeRepairSource,realFetch=fetcher.fetchRepairRange;
const mapUrl=url=>{assert.equal(url,'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz');return `http://127.0.0.1:${server.address().port}/reads`;};
probe.probeRepairSource=(url,...args)=>realProbe(mapUrl(url),...args);
fetcher.fetchRepairRange=(url,...args)=>realFetch(mapUrl(url),...args);
let checkpointCalls=0,pauseExercise,ariaStarts=0;
if(process.argv.includes('--fresh')){
 const runners=require('../src/main/download-engines'),run=runners.runAria;
 runners.runAria=async options=>{
  ariaStarts++;const result=await run(options);
  const fd=fs.openSync(options.filename,'r+');try{const offset=payload.indexOf(Buffer.from('@r\nACGT\n+\n!!!!'));fs.writeSync(fd,Buffer.from('!'),0,1,offset);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  return result;
 };
}
if(process.argv.includes('--checkpoint')){
 const binary=path.join(temp,'helper');const build=require('node:child_process').spawnSync('clang',['-std=c11','-O2','-Wall','-Wextra','-Werror',path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c'),'-lz','-o',binary],{encoding:'utf8'});assert.equal(build.status,0,build.stderr);
 if(process.argv.includes('--resources')){
  process.resourcesPath=path.join(temp,'resources');const resourceDir=path.join(process.resourcesPath,'bin','checkpoint');fs.mkdirSync(resourceDir,{recursive:true});
  const file='fastq-checkpoint-'+process.platform+'-'+process.arch,bytes=fs.readFileSync(binary);fs.copyFileSync(binary,path.join(resourceDir,file));fs.chmodSync(path.join(resourceDir,file),0o700);
  fs.writeFileSync(path.join(resourceDir,'manifest.json'),JSON.stringify({formatVersion:1,protocolVersion:2,capabilities:['host-max-output','cumulative-output-bytes-including-replay'],sourceSha256:crypto.createHash('sha256').update(fs.readFileSync(path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c'))).digest('hex'),artifacts:{[process.platform+'-'+process.arch]:{file,size:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')}}}));
 }
 const policy=require('../src/main/fastq-repair-policy'),original=policy.repairMismatch;
 policy.repairMismatch=options=>{checkpointCalls++;return original({...options,...(process.argv.includes('--resources')?{}:{checkpointBinary:binary}),onProgress:progress=>{
  options.onProgress?.(progress);
  if(checkpointCalls===1&&progress.type==='progress'&&!pauseExercise){
   pauseExercise=(async()=>{
    assert.equal((await engine.callIpcHandler('pause-download',12345)).suspended,true);
    const before=heads+ranges;await new Promise(resolve=>setTimeout(resolve,150));
    assert.equal(heads+ranges,before,'paused checkpoint scan must not fetch candidates');
    assert.equal(events.some(e=>e.index===12345&&e.status==='completed'),false);
    assert.equal((await engine.callIpcHandler('resume-download',12345)).resumed,true);
   })();
  }
 }});};
}
const engine=require('../main'),events=[];engine.eventBus.on('download-status',event=>events.push(event));
(async()=>{
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  await engine.callIpcHandler('save-settings',{deepIntegrityCheck:true,loggingEnabled:true});
  const dest=path.join(temp,'files');fs.mkdirSync(dest);const name='SRR31022532_1.fastq.gz',filename=path.join(dest,name),bad=Buffer.from(payload);
  bad[bad.indexOf(Buffer.from('@r\nACGT\n+\n!!!!'))]=33;if(!process.argv.includes('--fresh'))fs.writeFileSync(filename,bad);
  const result=await engine.callIpcHandler('start-download',{files:[{name,url:'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz',size:payload.length,md5:expectedMd5,originalIndex:12345}],targetDir:dest,maxConcurrent:1});
  if(process.argv.includes('--checkpoint')){assert(pauseExercise,'checkpoint pause must be exercised');await pauseExercise;assert(events.some(e=>e.index===12345&&e.status==='paused'));console.log('FASTQ_REPAIR_MAIN_CHECKPOINT_IPC_PAUSE_RESUME_OK');}
  assert.equal(result.completed,1);const terminal=events.filter(e=>e.index===12345&&['completed','failed'].includes(e.status)).at(-1);
  assert.equal(terminal.status,'completed');assert.equal(terminal.verification.status,'verified');assert.equal(terminal.verification.repair.status,'verified');assert.equal(terminal.verification.transport.status,'sampled','repair success must still pass real guard samples');assert.equal(terminal.savePath,filename);
  assert.deepEqual(fs.readFileSync(filename),payload);assert.equal(heads,1);assert.equal(ranges,1);assert.equal(whole,0);
  const record=JSON.parse(fs.readFileSync(filename+'.biodl-verification.json','utf8'));assert.equal(record.verification.repair.status,'verified');
  if(process.argv.includes('--fresh')){assert.equal(ariaStarts,1);const guardRecord=JSON.parse(fs.readFileSync(filename+'.biodl.json','utf8'));assert.equal(guardRecord.transportFinished,true);assert.equal(guardRecord.completed,true);assert.equal(guardRecord.resume,undefined);console.log('FASTQ_REPAIR_MAIN_FRESH_ARIA_GUARD_CHECKPOINT_OK');}
  for(const mode of ['single','batch']){
  const taskId=mode==='single'?12346:12347;
  hold=true;const waiting=new Promise(resolve=>{rangeReady=resolve;});
  const cancelledName=mode+'-cancelled.fastq.gz',cancelledFile=path.join(dest,cancelledName);fs.writeFileSync(cancelledFile,bad);
  const pending=engine.callIpcHandler('start-download',{files:[{name:cancelledName,url:'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz',size:payload.length,md5:expectedMd5,originalIndex:taskId}],targetDir:dest,maxConcurrent:1});
  await waiting;
  const cancellation=engine.callIpcHandler('cancel-download',mode==='single'?taskId:undefined);
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{heldResponse.destroy();reject(Error('repair cancellation did not abort held Range'));},1500);});
  let cancelResult;try{cancelResult=await Promise.race([pending,timeout]);}finally{clearTimeout(timer);heldResponse.destroy();await pending;await cancellation;}
  assert.equal(cancelResult.completed,0);assert.equal(events.filter(e=>e.index===taskId&&['completed','failed','cancelled'].includes(e.status)).at(-1).status,'cancelled');
  assert.deepEqual(fs.readFileSync(cancelledFile),bad);assert.equal(whole,0);
  const unlock=await require('proper-lockfile').lock(cancelledFile,{realpath:false,retries:0});await unlock();
  console.log('FASTQ_REPAIR_MAIN_HELD_RANGE_CANCEL_OK',mode);
  }
  if(process.argv.includes('--checkpoint')){assert.equal(checkpointCalls,3);assert.equal(terminal.verification.checkpointScan.status,'structure-complete');console.log('FASTQ_REPAIR_MAIN_CHECKPOINT_REAL_GUARD_OK');}
  if(process.argv.includes('--resources')){
   hold=false;const resourceFile=path.join(process.resourcesPath,'bin','checkpoint','fastq-checkpoint-'+process.platform+'-'+process.arch),damagedBinary=fs.readFileSync(resourceFile);damagedBinary[damagedBinary.length-1]^=1;fs.writeFileSync(resourceFile,damagedBinary);
   const badResourceFile=path.join(dest,'bad-resource.fastq.gz');fs.writeFileSync(badResourceFile,bad);const requestsBefore=heads+ranges;
   const rejected=await engine.callIpcHandler('start-download',{files:[{name:'bad-resource.fastq.gz',url:'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz',size:payload.length,md5:expectedMd5,originalIndex:12348}],targetDir:dest,maxConcurrent:1});
   assert.equal(rejected.completed,0);assert.deepEqual(fs.readFileSync(badResourceFile),bad);assert.equal(heads+ranges,requestsBefore);assert.equal(whole,0);
   const failure=events.filter(e=>e.index===12348&&e.status==='failed').at(-1);assert(failure);assert.equal(failure.verification.status,'mismatch');assert.equal(failure.verification.repair.status,'stopped');assert.match(failure.verification.reason,/摘要不符/);
   const persisted=JSON.parse(fs.readFileSync(badResourceFile+'.biodl-verification.json','utf8'));assert.equal(persisted.verification.repair.status,'stopped');
   console.log('FASTQ_REPAIR_MAIN_TAMPERED_RESOURCE_ZERO_FETCH_OK');
  }
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'utf8'),'');
  console.log('FASTQ_REPAIR_MAIN_REAL_SUCCESS_OK: original start-download locally repairs existing FASTQ, official MD5/gzip pass, original task completes and persists, no whole download (loopback mapped source)');
 }finally{probe.probeRepairSource=realProbe;fetcher.fetchRepairRange=realFetch;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));const absolute=fs.realpathSync(temp);assert.equal(path.dirname(absolute),fs.realpathSync(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-main-'));fs.rmSync(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
