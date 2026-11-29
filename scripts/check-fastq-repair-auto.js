'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict'),http=require('node:http'),zlib=require('node:zlib'),crypto=require('node:crypto');
const {repairFastqAutomatically}=require('../src/main/fastq-repair-auto');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-auto-'));
 const raw=Buffer.from('@r\nACGT\n+\n!!!!\n'.repeat(20000)),good=zlib.gzipSync(raw,{level:0});let gets=0,heads=0,mode='good';
 const server=http.createServer((req,res)=>{
  if(req.method==='HEAD'){heads++;res.writeHead(200,{etag:'"v1"','content-length':String(good.length)});res.end();return;}
  gets++;assert.equal(req.headers['if-match'],'"v1"');const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);const start=+a,end=+b;
  res.writeHead(206,{etag:mode==='changed'?'"v2"':'"v1"','content-range':`bytes ${start}-${end}/${good.length}`});
   const content=mode==='unchanged'?Buffer.from(good):good;if(mode==='unchanged')content[content.indexOf(Buffer.from('@r\nACGT\n+\n!!!!'))]=33;
   res.end(content.subarray(start,end+1));
 });
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const filename=path.join(temp,'reads.fastq.gz'),bad=Buffer.from(good);const index=bad.indexOf(Buffer.from('@r\nACGT\n+\n!!!!'));assert(index>0);bad[index]=33;await fs.writeFile(filename,bad);
  const options={filename,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference:{expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')}};
  const result=await repairFastqAutomatically(options);assert.equal(result.status,'verified');assert.equal(result.patches.length,1);assert(result.fetchedBytes<good.length);assert.equal(gets,1);assert.equal(heads,1);assert.deepEqual(await fs.readFile(filename),good);
  const prior=gets+heads;assert.equal((await repairFastqAutomatically(options)).fetchedBytes,0);assert.equal(gets+heads,prior,'matching file no source request');
  const crc=Buffer.from(good);crc[crc.length-8]^=1;await fs.writeFile(filename,crc);
  await assert.rejects(repairFastqAutomatically(options),{code:'REPAIR_CANDIDATE_REQUIRED'});assert.equal(gets,1,'CRC-only must never guess a Range');
  const failureFile=path.join(temp,'failure.fastq.gz'),failureOptions={...options,filename:failureFile};await fs.writeFile(failureFile,bad);
  const beforeBudget=gets+heads;
  await assert.rejects(repairFastqAutomatically({...failureOptions,maxTotalBytes:1}),{code:'REPAIR_BUDGET_EXCEEDED'});assert.equal(gets+heads,beforeBudget);
  for(const [setting,code] of [['changed','REPAIR_RANGE_UNSAFE'],['unchanged','REPAIR_CANDIDATE_UNCHANGED']]){
   mode=setting;const before=gets;await assert.rejects(repairFastqAutomatically(failureOptions),{code});assert.equal(gets,before+1);assert.deepEqual(await fs.readFile(failureFile),bad);
  }
  mode='good';const abort=new AbortController();abort.abort();const beforeAbort=gets+heads;
  await assert.rejects(repairFastqAutomatically({...failureOptions,signal:abort.signal}),{code:'ABORT_ERR'});assert.equal(gets+heads,beforeAbort);assert.deepEqual(await fs.readFile(failureFile),bad);
  const beforeLimits=gets+heads;
  await assert.rejects(repairFastqAutomatically({...failureOptions,maxUncompressedBytes:4}),{code:'FASTQ_RESOURCE_LIMIT'});
  await assert.rejects(repairFastqAutomatically({...failureOptions,maxDurationMs:1,checkControl:async()=>{await new Promise(resolve=>setTimeout(resolve,5));}}),{code:'REPAIR_TIME_BUDGET_EXCEEDED'});
  assert.equal(gets+heads,beforeLimits);assert.deepEqual(await fs.readFile(failureFile),bad);
  const release=await require('proper-lockfile').lock(failureFile,{realpath:false,retries:0});await release();
  const differentBad=Buffer.from(good);const secondTitle=differentBad.indexOf(Buffer.from('@r\nACGT\n+\n!!!!'),index+1);differentBad[secondTitle]=33;
  await fs.writeFile(filename,differentBad);const beforeRepeat=gets;
  const repeated=await repairFastqAutomatically(options);assert.equal(repeated.status,'verified');assert.equal(gets,beforeRepeat+1);
  const sealed=JSON.parse(await fs.readFile(path.join(repeated.patches[0].backupPath,'verified.json'),'utf8'));
  assert.equal(sealed.expectedMd5,options.reference.expectedMd5);assert.equal(sealed.state,'verified');
  console.log('FASTQ_REPAIR_REPEATED_CORRUPTION_OK');
  console.log('FASTQ_REPAIR_AUTO_RESOURCE_LIMITS_OK');
  console.log('FASTQ_REPAIR_AUTO_FAILURE_BOUNDARIES_OK');
  console.log('FASTQ_REPAIR_AUTO_OK: real structural corruption automatically localized/compared/patched, whole-file official digest restored; CRC-only no guessed fetch');
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-auto-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
