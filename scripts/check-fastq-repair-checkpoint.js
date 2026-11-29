'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),http=require('node:http'),zlib=require('node:zlib'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');
const {repairFastqAutomatically}=require('../src/main/fastq-repair-auto');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-checkpoint-'));let server;
 try{
  const binary=path.join(temp,'helper');const build=spawnSync('clang',['-std=c11','-O2','-Wall','-Wextra','-Werror',path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c'),'-lz','-o',binary],{encoding:'utf8'});assert.equal(build.status,0,build.stderr);
  const raw=Buffer.from('@read\nACGTACGT\n+\n!!!!!!!!\n'.repeat(400000)),good=zlib.gzipSync(raw,{level:0}),bad=Buffer.from(good);
  const positions=[2,5,8].map(m=>bad.indexOf(Buffer.from('@read\n'),m*1024*1024));for(const position of positions){assert(position>0);bad[position]=33;}
  let heads=0,ranges=0,holdRange=false,rangeEntered,heldResponse;const requests=[];
  server=http.createServer((req,res)=>{
   requests.push({method:req.method,url:req.url,headers:req.headers});
   if(req.url!=='/reads'){console.log('CHECKPOINT_FIXTURE_UNRELATED_REQUEST',JSON.stringify(requests.at(-1)));res.writeHead(404);res.end();return;}
   if(req.method==='HEAD'){heads++;res.writeHead(200,{etag:'"v1"','content-length':good.length});res.end();return;}
   ranges++;assert.equal(req.headers['if-match'],'"v1"');const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);const start=+a,end=+b;res.writeHead(206,{etag:'"v1"','content-range':`bytes ${start}-${end}/${good.length}`,'content-length':end-start+1});if(holdRange){heldResponse=res;res.flushHeaders();rangeEntered();return;}res.end(good.subarray(start,end+1));
  });await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const filename=path.join(temp,'reads.fastq.gz');await fs.writeFile(filename,bad);
  const result=await repairFastqAutomatically({filename,checkpointBinary:binary,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference:{expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')}});
  assert.equal(result.status,'verified');assert.equal(result.gzip,'passed');assert.equal(result.patches.length,3);assert.equal(heads,1,JSON.stringify(requests));assert.equal(ranges,3,JSON.stringify(requests));assert.deepEqual(await fs.readFile(filename),good);
  assert(result.checkpointScan.inputBytes<good.length+2*1024*1024);assert.equal(result.checkpointScan.records,400000);
  for(const patch of result.patches)assert.equal(JSON.parse(await fs.readFile(path.join(patch.backupPath,'verified.json'),'utf8')).state,'verified');
  const changedFile=path.join(temp,'changed.fastq.gz');await fs.writeFile(changedFile,bad);let changed=false,changeWrite;const beforeRequests=heads+ranges;
  await assert.rejects(repairFastqAutomatically({filename:changedFile,checkpointBinary:binary,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference:{expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')},onProgress:progress=>{if(progress.phase==='repair-scan'&&!changed){changed=true;changeWrite=fs.open(changedFile,'r+').then(async handle=>{try{await handle.write(Buffer.from([42]),0,1,100);await handle.sync();}finally{await handle.close();}});}},checkControl:async()=>{if(changeWrite)await changeWrite;}}),{code:'FASTQ_SOURCE_CHANGED'});
  assert.equal(changed,true);assert.equal(heads+ranges,beforeRequests,'external edit must stop before source fetch');
  const unlock=await require('proper-lockfile').lock(changedFile,{realpath:false,retries:0});await unlock();
  const cancelledFile=path.join(temp,'cancelled.fastq.gz');await fs.writeFile(cancelledFile,bad);
  holdRange=true;const waiting=new Promise(resolve=>{rangeEntered=resolve;});const abort=new AbortController();
  const pending=repairFastqAutomatically({filename:cancelledFile,checkpointBinary:binary,signal:abort.signal,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference:{expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')}});
  const rejected=assert.rejects(pending,error=>error.code==='ABORT_ERR'&&error.repair.patches.length===0);
  let watchdog;try{
   await waiting;abort.abort();
   await Promise.race([rejected,new Promise((_,reject)=>{watchdog=setTimeout(()=>{heldResponse.destroy();reject(Error('checkpoint held Range cancellation stalled'));},2000);})]);
  }finally{clearTimeout(watchdog);heldResponse?.destroy();await rejected;}
  assert.deepEqual(await fs.readFile(cancelledFile),bad);const releaseCancelled=await require('proper-lockfile').lock(cancelledFile,{realpath:false,retries:0});await releaseCancelled();
  const timeoutFile=path.join(temp,'timeout.fastq.gz');await fs.writeFile(timeoutFile,bad);let timedRange=false;rangeEntered=()=>{timedRange=true;};
  try{await assert.rejects(repairFastqAutomatically({filename:timeoutFile,checkpointBinary:binary,maxDurationMs:5000,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference:{expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')}}),error=>['REPAIR_TIME_BUDGET_EXCEEDED','REPAIR_TIMEOUT'].includes(error.code)&&error.repair.patches.length===0);}finally{heldResponse?.destroy();}
  assert.equal(timedRange,true,'timeout fixture reached actual Range');assert.deepEqual(await fs.readFile(timeoutFile),bad);const releaseTimeout=await require('proper-lockfile').lock(timeoutFile,{realpath:false,retries:0});await releaseTimeout();
  const candidatePauseFile=path.join(temp,'candidate-pause.fastq.gz'),firstBad=Buffer.from(good);firstBad[firstBad.indexOf(Buffer.from('@read\n'))]=33;await fs.writeFile(candidatePauseFile,firstBad);
  let signalledChecks=0,waitingCandidate=false,wokeCandidate=false;const requestsBeforePause=heads+ranges;
  let releaseWatchdog;try{
   await assert.rejects(repairFastqAutomatically({filename:candidatePauseFile,checkpointBinary:binary,maxDurationMs:3000,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference:{expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')},checkControl:async context=>{
    if(!context?.signal)return;
    if(++signalledChecks===3){waitingCandidate=true;await new Promise(resolve=>{if(context.signal.aborted)return resolve();context.signal.addEventListener('abort',resolve,{once:true});releaseWatchdog=setTimeout(resolve,6000);});wokeCandidate=context.signal.aborted;}
   }}),{code:'REPAIR_TIME_BUDGET_EXCEEDED'});
  }finally{clearTimeout(releaseWatchdog);}
  assert.equal(waitingCandidate,true);assert.equal(wokeCandidate,true,'candidate pause must receive internal timeout signal');assert.equal(heads+ranges,requestsBeforePause);
  assert.deepEqual(await fs.readFile(candidatePauseFile),firstBad);const releaseCandidate=await require('proper-lockfile').lock(candidatePauseFile,{realpath:false,retries:0});await releaseCandidate();
  const legalSubstitution=Buffer.from(good);const sequenceOffset=legalSubstitution.indexOf(Buffer.from('ACGTACGT\n'));assert(sequenceOffset>0);legalSubstitution[sequenceOffset]=67;
  const reference={expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')};
  const beforeUnlocalizable=heads+ranges;
  for(const [label,content,code] of [['legal-base',legalSubstitution,'REPAIR_HELPER_GZIP_INVALID'],['short',good.subarray(0,good.length-1),'FILE_SIZE_MISMATCH'],['extra',Buffer.concat([good,Buffer.from([0])]),'FILE_SIZE_MISMATCH']]){
   const unsafeFile=path.join(temp,label+'.fastq.gz');await fs.writeFile(unsafeFile,content);
   await assert.rejects(repairFastqAutomatically({filename:unsafeFile,checkpointBinary:binary,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference}),error=>error.code===code&&error.repair.patches.length===0&&error.repair.fetchedBytes===0);
   assert.deepEqual(await fs.readFile(unsafeFile),content);const releaseUnsafe=await require('proper-lockfile').lock(unsafeFile,{realpath:false,retries:0});await releaseUnsafe();
  }
  assert.equal(heads+ranges,beforeUnlocalizable,'no remote guesses for structurally legal substitution or size mismatch');
  console.log('FASTQ_REPAIR_CHECKPOINT_UNLOCALIZABLE_SIZE_ZERO_FETCH_OK');
  console.log('FASTQ_REPAIR_CHECKPOINT_CANDIDATE_PAUSE_TIMEOUT_OK');
  console.log('FASTQ_REPAIR_CHECKPOINT_HELD_RANGE_TIMEOUT_OK');
  console.log('FASTQ_REPAIR_CHECKPOINT_HELD_RANGE_CANCEL_OK');
  console.log('FASTQ_REPAIR_CHECKPOINT_EXTERNAL_EDIT_STOP_OK');
  console.log('FASTQ_REPAIR_CHECKPOINT_END_TO_END_OK',JSON.stringify({compressed:good.length,scan:result.checkpointScan.inputBytes,rewound:result.checkpointScan.rewoundBytes,fetched:result.fetchedBytes,patches:result.patches.length}));
 }finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-checkpoint-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
