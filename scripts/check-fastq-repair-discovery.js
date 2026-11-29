'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {applyRepairPatch}=require('../src/main/fastq-repair-patch');
const {discoverRepairTransactions}=require('../src/main/fastq-repair-recovery');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-discovery-'));
 try{
  const filename=path.join(temp,'reads.gz');await fs.writeFile(filename,'abcdefghijkl');
  assert.deepEqual(await discoverRepairTransactions(filename),[]);
  const result=await applyRepairPatch({filename,sourceUrl:'https://ftp.sra.ebi.ac.uk/a',expected:{start:4,end:8,size:12,etag:'"v1"',maxBytes:4},response:{status:206,headers:{etag:'"v1"','content-range':'bytes 4-7/12'},data:Buffer.from('EFGH')}});
  let found=await discoverRepairTransactions(filename);assert.equal(found.length,1);assert.equal(found[0].action,'verify-whole-file');
  assert.deepEqual(await discoverRepairTransactions(path.join(temp,'other.gz')),[],'unrelated target evidence must not be attached');
  const marker=path.join(result.backupPath,'patched-unverified.json');assert.equal(path.dirname(marker),result.backupPath);await fs.unlink(marker);
  await fs.writeFile(filename,'abcdEFghijkl');found=await discoverRepairTransactions(filename);assert.equal(found[0].action,'recovery-required');
  await assert.rejects(discoverRepairTransactions(filename,{maxTransactions:0}),{code:'REPAIR_EVIDENCE_LIMIT'});
  assert.equal(await fs.readFile(filename,'utf8'),'abcdEFghijkl');
  console.log('FASTQ_REPAIR_DISCOVERY_OK: target-bound transaction discovery, pending mixed bytes identified, bounded evidence count, read-only');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-discovery-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
