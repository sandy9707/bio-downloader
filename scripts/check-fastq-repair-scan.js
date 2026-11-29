'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const {scanFastqGzip}=require('../src/main/fastq-repair-scan');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-scan-'));
 try{
  const filename=path.join(temp,'test.fastq.gz'), a=zlib.gzipSync('@r\nACGT\n+\n!!!!\n'), b=zlib.gzipSync('@s\nTGCA\n+\n####');
  await fs.writeFile(filename,Buffer.concat([a,b]));
  const valid=await scanFastqGzip(filename);assert.equal(valid.status,'scan-complete');assert.equal(valid.records,2);
  const bad=Buffer.from(b);bad[bad.length-8]^=1;await fs.writeFile(filename,Buffer.concat([a,bad]));
  await assert.rejects(scanFastqGzip(filename),e=>e.code==='FASTQ_GZIP_INVALID'&&e.candidate===null,'second member CRC must be checked, not labeled tail damage');
  await fs.writeFile(filename,a.subarray(0,-4));await assert.rejects(scanFastqGzip(filename),{code:'FASTQ_GZIP_INVALID'});
  await fs.writeFile(filename,zlib.gzipSync('@r\nACGT\n+\n!!!\n'));
  await assert.rejects(scanFastqGzip(filename),{code:'FASTQ_STRUCTURE_INVALID'});
  // Seeded, poorly compressible records put a parser fault far from both ends.
  let seed=0x12345678;
  function random(){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return seed>>>0;}
  function records(count,offset=0){
   const lines=[];
   for(let i=0;i<count;i++){
    let sequence='',quality='';
    for(let j=0;j<150;j++){sequence+='ACGT'[random()%4];quality+=String.fromCharCode(33+random()%60);}
    lines.push(`@read-${offset+i}\n${sequence}\n+\n${quality}\n`);
   }
   return Buffer.from(lines.join(''));
  }
  const prefixRaw=records(18000),suffixRaw=records(18000,18000);
  const prefix=zlib.gzipSync(prefixRaw),suffix=zlib.gzipSync(suffixRaw);
  assert(prefix.length>2*1024*1024);assert(suffix.length>2*1024*1024);
  for(const [record,code] of [['@broken\nACGT\n-\n!!!!\n','FASTQ_STRUCTURE_INVALID'],['@profile\nACGX\n+\n!!!!\n','FASTQ_PROFILE_UNSUPPORTED']]){
   const fault=zlib.gzipSync(record),large=Buffer.concat([prefix,fault,suffix]);
   await fs.writeFile(filename,large);const progress=[];
   await assert.rejects(scanFastqGzip(filename,{onProgress:p=>progress.push(p)}),error=>{
    assert.equal(error.code,code);
    const candidate=error.candidate;assert(candidate,'parser failures need a candidate comparison');
    assert.equal(candidate.heuristic,true);assert(Number.isSafeInteger(candidate.start));assert(Number.isSafeInteger(candidate.end));
    assert(candidate.start>0);assert(candidate.start<=prefix.length);assert(candidate.end>=prefix.length+fault.length);
    assert(candidate.end<large.length,'no prefetch to EOF');assert(candidate.end-candidate.start<=1024*1024+2*65536);
    assert(candidate.start>=0&&candidate.end<=large.length);return true;
   });
   assert(progress.length>1);assert(progress.every((p,i)=>p.compressedBytes<=large.length&&(!i||p.compressedBytes>=progress[i-1].compressedBytes)));
   assert.deepEqual(await fs.readFile(filename),large,'candidate diagnosis never writes source');
  }
  // Also exercise a fault inside one continuous member (no member-boundary aid).
  const single=zlib.gzipSync(Buffer.concat([prefixRaw,Buffer.from('@bad\nACGT\n-\n!!!!\n'),suffixRaw]));
  await fs.writeFile(filename,single);
  await assert.rejects(scanFastqGzip(filename),e=>e.code==='FASTQ_STRUCTURE_INVALID'&&e.candidate?.heuristic===true&&e.candidate.start>0&&e.candidate.end<single.length&&e.candidate.end-e.candidate.start<=1024*1024+2*65536);
  await fs.writeFile(filename,zlib.gzipSync('@x\nA\n+\n!\n'.repeat(300000)));
  let outputChecks=0,progressCalls=0;
  await assert.rejects(scanFastqGzip(filename,{checkControl:async()=>{
   await new Promise(resolve=>setImmediate(resolve));
   if(++outputChecks===8)throw Object.assign(Error('Paused then cancelled'),{code:'ABORT_ERR'});
  },onProgress:()=>progressCalls++}),{code:'ABORT_ERR'});
  assert.equal(outputChecks,8);assert.equal(progressCalls,0,'cancel during output expansion before another input');
  const crcOnly=Buffer.concat([prefix,suffix]);crcOnly[crcOnly.length-8]^=1;
  await fs.writeFile(filename,crcOnly);
  await assert.rejects(scanFastqGzip(filename),e=>e.code==='FASTQ_GZIP_INVALID'&&e.candidate===null,'large CRC-only failure cannot guess a tail candidate');
  const invalidHeader=Buffer.from(a);invalidHeader[0]=0;await fs.writeFile(filename,invalidHeader);
  await assert.rejects(scanFastqGzip(filename),e=>e.code==='FASTQ_GZIP_INVALID'&&e.candidate===null,'Z_DATA_ERROR cannot locate a parser anomaly');
  const short=zlib.gzipSync('@r\nACGT\n+\n!!!\n');await fs.writeFile(filename,short);
  await assert.rejects(scanFastqGzip(filename),e=>e.candidate?.start===0&&e.candidate.end===short.length&&e.candidate.heuristic===true,'candidate clamps to source size');
  const incomplete=zlib.gzipSync('@unfinished\nACGT\n+');await fs.writeFile(filename,incomplete);
  await assert.rejects(scanFastqGzip(filename),e=>e.code==='FASTQ_STRUCTURE_INVALID'&&e.candidate?.start===0&&e.candidate.end===incomplete.length,'parser.end failures also receive a clamped candidate');
  await fs.writeFile(filename,a);let checks=0;
  await assert.rejects(scanFastqGzip(filename,{checkControl:async()=>{checks++;throw Object.assign(Error('Cancelled'),{code:'ABORT_ERR'});}}),{code:'ABORT_ERR'});assert.equal(checks,1);
  await assert.rejects(scanFastqGzip(filename,{maxUncompressedBytes:4}),e=>e.code==='FASTQ_RESOURCE_LIMIT'&&e.candidate===undefined,'resource limits are not a repair location');
  await assert.rejects(scanFastqGzip(filename,{maxLineBytes:2}),{code:'FASTQ_RESOURCE_LIMIT'});
  assert.deepEqual(await fs.readFile(filename),a,'diagnosis never writes source');
  console.log('FASTQ_REPAIR_SCAN_OK: sequential 64KiB input, bounded heuristic structure/profile candidates (single/multi-member), CRC/Z_DATA_ERROR null candidates, EOF, async pause/cancel and resource bounds; no source writes');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-scan-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
