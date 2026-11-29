'use strict';
const assert=require('node:assert/strict');
const auto=require('../src/main/fastq-repair-auto'),original=auto.repairFastqAutomatically;
const {repairMismatch}=require('../src/main/fastq-repair-policy');
(async()=>{
 let calls=0;
 const base={file:{url:'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz'},filename:'/fixture/file',reference:{expectedSize:12,expectedMd5:'a'.repeat(32)},verification:{status:'mismatch'},deep:true};
 try{
  auto.repairFastqAutomatically=async()=>{calls++;return {status:'verified',fetchedBytes:4,patches:[{backupPath:'/fixture/backup',patchedBytes:4}]};};
  assert.equal((await repairMismatch(base)).repair.status,'verified');assert.equal(calls,1);
  for(const options of [{deep:false},{verification:{status:'verified'}},{file:{url:'https://example.org/file.gz'}}]){await repairMismatch({...base,...options});assert.equal(calls,1);}
  let loads=0;const loadCheckpointBinary=async()=>{loads++;return '/fixture/trusted-helper';};
  for(const options of [{deep:false},{verification:{status:'verified'}},{file:{url:'https://example.org/file.gz'}}])await repairMismatch({...base,...options,loadCheckpointBinary});assert.equal(loads,0,'ineligible source must never load executable resources');
  auto.repairFastqAutomatically=async options=>{calls++;assert.equal(options.checkpointBinary,'/fixture/trusted-helper');return {status:'verified',fetchedBytes:0,patches:[]};};
  await repairMismatch({...base,loadCheckpointBinary});assert.equal(loads,1);
  const beforeBadResource=calls;await assert.rejects(repairMismatch({...base,loadCheckpointBinary:async()=>{throw Object.assign(Error('bad bundled artifact'),{code:'CHECKPOINT_ARTIFACT_INVALID'});}}),error=>error.preserveMismatch===true&&error.verification.status==='mismatch'&&error.verification.repair.code==='CHECKPOINT_ARTIFACT_INVALID');assert.equal(calls,beforeBadResource,'bad declared artifact must not silently use JS scanner');
  console.log('FASTQ_REPAIR_POLICY_RESOURCE_BOUNDARY_OK');
  auto.repairFastqAutomatically=async()=>{throw Object.assign(Error('cannot localize'),{code:'REPAIR_CANDIDATE_REQUIRED'});};
  await assert.rejects(repairMismatch(base),e=>e.preserveMismatch===true&&e.verification.status==='mismatch'&&e.verification.repair.status==='stopped');
  console.log('FASTQ_REPAIR_POLICY_OK: eligible MD5 mismatch only, verified output, repair failure preserves mismatch and forbids automatic full redownload (isolated stub)');
 }finally{auto.repairFastqAutomatically=original;}
})().catch(error=>{console.error(error);process.exitCode=1;});
