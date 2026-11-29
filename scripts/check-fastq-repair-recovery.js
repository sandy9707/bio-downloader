'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {applyRepairPatch}=require('../src/main/fastq-repair-patch');
const {inspectRepairTransaction}=require('../src/main/fastq-repair-recovery');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-recovery-'));
 try{
  const filename=path.join(temp,'reads.gz');await fs.writeFile(filename,'abcdefghijkl');
  const expected={start:4,end:8,size:12,etag:'"v1"',maxBytes:4};
  const patched=await applyRepairPatch({filename,sourceUrl:'https://ftp.sra.ebi.ac.uk/a',expected,response:{status:206,headers:{etag:'"v1"','content-range':'bytes 4-7/12'},data:Buffer.from('EFGH')}});
  let info=await inspectRepairTransaction(filename,patched.backupPath);assert.equal(info.action,'verify-whole-file');assert.equal(info.bytes,'replacement');
  const completed=path.join(patched.backupPath,'patched-unverified.json');
  // Verified explicit fixture file; removing this simulates a kill before completion marker.
  assert.equal(path.dirname(completed),patched.backupPath);await fs.unlink(completed);
  info=await inspectRepairTransaction(filename,patched.backupPath);assert.equal(info.action,'recover-or-verify');
  await fs.writeFile(filename,'abcdEFghijkl');
  info=await inspectRepairTransaction(filename,patched.backupPath);assert.equal(info.action,'recovery-required');assert.equal(info.bytes,'mixed-or-unknown');
  await fs.writeFile(filename,'abcdefghijkl');
  info=await inspectRepairTransaction(filename,patched.backupPath);assert.equal(info.action,'original-intact');
  await fs.writeFile(path.join(patched.backupPath,'original.bin'),'XXXX');
  await assert.rejects(inspectRepairTransaction(filename,patched.backupPath),{code:'REPAIR_EVIDENCE_INVALID'});
  assert.equal(await fs.readFile(filename,'utf8'),'abcdefghijkl','inspection never patches source');
  console.log('FASTQ_REPAIR_RECOVERY_INSPECTION_OK: completed/prepared/mixed/original classification, damaged evidence rejected, source read-only');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-recovery-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
