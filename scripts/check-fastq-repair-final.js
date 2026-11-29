'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib'),crypto=require('node:crypto');
const {verifyRepairedFastq}=require('../src/main/fastq-repair-final');
const md5=b=>crypto.createHash('md5').update(b).digest('hex');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-final-'));
 try{
  const filename=path.join(temp,'reads.fastq.gz'),valid=zlib.gzipSync('@r\nACGT\n+\n!!!!\n');await fs.writeFile(filename,valid);
  const reference={expectedSize:valid.length,expectedMd5:md5(valid)};
  const result=await verifyRepairedFastq(filename,reference);assert.equal(result.status,'verified');assert.equal(result.gzip,'passed');assert.equal(result.records,1);
  await assert.rejects(verifyRepairedFastq(filename,{...reference,expectedMd5:'0'.repeat(32)}),{code:'REPAIR_FINAL_MD5_MISMATCH'});
  await assert.rejects(verifyRepairedFastq(filename,{...reference,expectedMd5:null}),{code:'REPAIR_FINAL_REFERENCE_REQUIRED'});
  for(const expectedMd5 of [reference.expectedMd5.toUpperCase(),' '+reference.expectedMd5+' ']){const normalized=await verifyRepairedFastq(filename,{...reference,expectedMd5});assert.equal(normalized.status,'verified');assert.equal(normalized.expectedMd5,reference.expectedMd5);}
  const anchor=await fs.lstat(filename);
  const alternate=path.join(temp,'replacement.fastq.gz');await fs.writeFile(alternate,valid);
  assert.equal(path.dirname(alternate),temp);assert.equal(path.dirname(filename),temp);
  await fs.rename(alternate,filename);
  await assert.rejects(verifyRepairedFastq(filename,reference,{expectedIdentity:anchor}),{code:'FASTQ_SOURCE_CHANGED'},'same official bytes in a replaced inode must not inherit patch identity');
  const broken=Buffer.from(valid);broken[broken.length-8]^=1;await fs.writeFile(filename,broken);
  await assert.rejects(verifyRepairedFastq(filename,{expectedSize:broken.length,expectedMd5:md5(broken)}),{code:'FASTQ_GZIP_INVALID'},'even matching digest must not bypass gzip verification');
  const malformed=zlib.gzipSync('@r\nACGT\n+\n!!!\n');await fs.writeFile(filename,malformed);
  await assert.rejects(verifyRepairedFastq(filename,{expectedSize:malformed.length,expectedMd5:md5(malformed)}),{code:'FASTQ_STRUCTURE_INVALID'});
  assert.deepEqual(await fs.readFile(filename),malformed,'final verifier does not mutate repaired file');
  console.log('FASTQ_REPAIR_FINAL_OK: official size+MD5 and complete gzip/FASTQ required; no reference/mismatch/CRC/structure cannot pass');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-final-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
