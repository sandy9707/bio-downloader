'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {applyRepairPatch}=require('../src/main/fastq-repair-patch');
const {restoreRepairTransaction}=require('../src/main/fastq-repair-recovery');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-restore-'));
 try{
  const filename=path.join(temp,'reads.gz');await fs.writeFile(filename,'abcdefghijkl');
  const result=await applyRepairPatch({filename,sourceUrl:'https://ftp.sra.ebi.ac.uk/a',expected:{start:4,end:8,size:12,etag:'"v1"',maxBytes:4},response:{status:206,headers:{etag:'"v1"','content-range':'bytes 4-7/12'},data:Buffer.from('EFGH')}});
  await fs.writeFile(filename,'abcdEFghijkl');
  assert.equal((await restoreRepairTransaction(filename,result.backupPath)).status,'restored-original');
  assert.equal(await fs.readFile(filename,'utf8'),'abcdefghijkl');
  assert.equal(JSON.parse(await fs.readFile(path.join(result.backupPath,'restored-original.json'),'utf8')).state,'restored-original');
  assert.equal((await restoreRepairTransaction(filename,result.backupPath)).status,'original-intact','idempotent recovery');
  await fs.writeFile(filename,'abcdXfghijkl');
  await assert.rejects(restoreRepairTransaction(filename,result.backupPath),{code:'REPAIR_EVIDENCE_INVALID'});
  assert.equal(await fs.readFile(filename,'utf8'),'abcdXfghijkl','unknown byte must never be overwritten');
  assert(!(await fs.readdir(temp)).some(name=>name.endsWith('.lock')));
  console.log('FASTQ_REPAIR_RESTORE_OK: locked original restoration, persistent state, idempotence, unknown-byte refusal');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-restore-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
