'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib'),crypto=require('node:crypto'),http=require('node:http');
const {repairFastqCandidates}=require('../src/main/fastq-repair-session');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-session-'));
 const good=zlib.gzipSync('@r\nACGT\n+\n!!!!\n');let hits=0,beforeResponse=async()=>{};
 const server=http.createServer(async(req,res)=>{hits++;console.log('REPAIR_FIXTURE_REQUEST',req.method,req.url,JSON.stringify(req.headers));assert.equal(req.headers['if-match'],'"v1"');const m=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);const start=Number(m[1]),end=Number(m[2]);await beforeResponse();res.writeHead(206,{etag:'"v1"','content-range':`bytes ${start}-${end}/${good.length}`});res.end(good.subarray(start,end+1));});
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const filename=path.join(temp,'reads.fastq.gz'),bad=Buffer.from(good);bad[bad.length-8]^=1;await fs.writeFile(filename,bad);
  const args={filename,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,etag:'"v1"',reference:{expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')},candidates:[{start:good.length-8,end:good.length}],maxTotalBytes:8,maxPatches:1};
  await assert.rejects(repairFastqCandidates({...args,maxTotalBytes:7}),{code:'REPAIR_BUDGET_EXCEEDED'});assert.equal(hits,0);
  await assert.rejects(repairFastqCandidates({...args,candidates:[]}),{code:'REPAIR_CANDIDATE_REQUIRED'});assert.equal(hits,0);
  beforeResponse=async()=>{await assert.rejects(require('proper-lockfile').lock(filename,{realpath:false,retries:0}),{code:'ELOCKED'},'whole repair session must hold target lock while fetching');};
  const result=await repairFastqCandidates(args);assert.equal(result.status,'verified');assert.equal(result.fetchedBytes,8);assert.equal(result.patches.length,1);assert.equal(hits,1);assert.deepEqual(await fs.readFile(filename),good);
  const unchanged=await repairFastqCandidates(args);assert.equal(unchanged.status,'verified');assert.equal(unchanged.fetchedBytes,0);assert.equal(hits,1,'already matching official MD5 must not fetch');
  await fs.writeFile(filename,bad);
  const changed=Buffer.from(bad);changed[10]^=1;
  beforeResponse=async()=>{await fs.writeFile(filename,changed);const stamp=new Date(Date.now()+10000);await fs.utimes(filename,stamp,stamp);};
  await assert.rejects(repairFastqCandidates(args),{code:'FASTQ_PATCH_IDENTITY_CHANGED'});
  assert.deepEqual(await fs.readFile(filename),changed,'network-time modification must not receive an old candidate');
  beforeResponse=async()=>{};
  const twoBad=Buffer.from(bad);twoBad[10]^=1;await fs.writeFile(filename,twoBad);
  const multiple=await repairFastqCandidates({...args,candidates:[{start:10,end:11},...args.candidates],maxTotalBytes:9,maxPatches:2});
  assert.equal(multiple.status,'verified');assert.equal(multiple.fetchedBytes,9);assert.equal(multiple.patches.length,2);
  assert(multiple.patches.every(p=>p.identity&&Number.isFinite(p.identity.ctimeMs)));
  assert.deepEqual(await fs.readFile(filename),good);
  const pendingFile=path.join(temp,'pending.fastq.gz');await fs.writeFile(pendingFile,bad);
  const candidate=args.candidates[0];
  const pendingPatch=await require('../src/main/fastq-repair-patch').applyRepairPatch({filename:pendingFile,sourceUrl:args.sourceUrl,expected:{...candidate,size:good.length,etag:args.etag,maxBytes:8},response:{status:206,headers:{etag:args.etag,'content-range':`bytes ${candidate.start}-${candidate.end-1}/${good.length}`},data:good.subarray(candidate.start,candidate.end)}});
  const marker=path.join(pendingPatch.backupPath,'patched-unverified.json');assert.equal(path.dirname(marker),pendingPatch.backupPath);await fs.unlink(marker);
  // Emulate a write interrupted before any differing byte was restored: replacement
  // bytes without a completion marker also require recovery/verification first.
  const unresolved=Buffer.from(bad);unresolved[candidate.start]=good[candidate.start];
  unresolved[candidate.start+1]^=1;await fs.writeFile(pendingFile,unresolved);
  const beforePending=hits;
  await assert.rejects(repairFastqCandidates({...args,filename:pendingFile}),error=>error.code==='REPAIR_RECOVERY_REQUIRED'&&error.transactions.includes(pendingPatch.backupPath));
  assert.equal(hits,beforePending,'unresolved patch must block all new Range requests');
  assert.deepEqual(await fs.readFile(pendingFile),unresolved,'pending guard never modifies interrupted bytes');
  console.log('FASTQ_REPAIR_PENDING_SESSION_ZERO_FETCH_OK');
  console.log('FASTQ_REPAIR_SESSION_OK: MD5 mismatch -> explicit bounded candidate -> conditional Range -> durable patch -> official final validation; matching file zero fetch');
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-session-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
