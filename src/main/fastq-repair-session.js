'use strict';
const fs=require('node:fs/promises');
const {verifyFile,validMd5,knownSize}=require('./download-integrity');
const {verifyRepairedFastq}=require('./fastq-repair-final');
const {validateRepairHeaders}=require('./fastq-repair-range');
const {fetchRepairRange}=require('./fastq-repair-fetch');
const {applyRepairPatch}=require('./fastq-repair-patch');
function fail(code,message){throw Object.assign(Error(message),{code});}
// Explicit candidates only: this orchestrator does not infer corrupt offsets from
// a whole-file digest or a terminal CRC failure. Source policy remains caller-owned.
async function repairFastqCandidates({filename,sourceUrl,etag,reference,candidates,maxTotalBytes=16*1024*1024,maxPatches=8,checkControl=async()=>{},signal,onProgress=()=>{}}){
 if(!validMd5(reference?.expectedMd5)||!knownSize(reference?.expectedSize))fail('REPAIR_FINAL_REFERENCE_REQUIRED','需要官方 MD5 与大小');
 if(!Number.isSafeInteger(maxTotalBytes)||maxTotalBytes<=0||maxTotalBytes>64*1024*1024||!Number.isSafeInteger(maxPatches)||maxPatches<=0||maxPatches>30)fail('REPAIR_BUDGET_EXCEEDED','修补预算无效');
 if(!Array.isArray(candidates)||!candidates.length)fail('REPAIR_CANDIDATE_REQUIRED','尚未定位可比较的候选范围');
 if(candidates.length>maxPatches)fail('REPAIR_BUDGET_EXCEEDED','候选数量超过预算');
 let planned=0;
 const ranges=candidates.map(({start,end})=>{
  const expected={start,end,size:reference.expectedSize,etag,maxBytes:Math.min(maxTotalBytes,16*1024*1024)};
  if(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&end-start>expected.maxBytes)fail('REPAIR_BUDGET_EXCEEDED','单候选超过补取预算');
  validateRepairHeaders(expected,{status:206,headers:{etag,'content-range':`bytes ${start}-${end-1}/${expected.size}`}});
  planned+=end-start;return expected;
 });
 if(planned>maxTotalBytes)fail('REPAIR_BUDGET_EXCEEDED','总补取字节超过预算');
 const {acquireRepairLock,checkRepairLock}=require('./fastq-repair-lock');
 if(signal?.aborted)fail('ABORT_ERR','Cancelled');
 const owned=await acquireRepairLock(filename);let primaryError;
 async function control(){checkRepairLock(owned.lease,filename);if(signal?.aborted)fail('ABORT_ERR','Cancelled');await checkControl();}
 try{
 await control();
 let expectedIdentity=await fs.lstat(filename);
 const initial=await verifyFile(filename,{...reference,gzip:true},{deep:true,checkControl:control});
 if(initial.status==='verified')return {...await verifyRepairedFastq(filename,reference,{checkControl:control,onProgress,expectedIdentity}),fetchedBytes:0,patches:[]};
 if(initial.status!=='mismatch')fail('REPAIR_NOT_APPLICABLE','当前文件不符合局部修复前提');
 const transactions=await require('./fastq-repair-recovery').discoverRepairTransactions(filename);
 const pending=transactions.filter(item=>['recovery-required','recover-or-verify'].includes(item.action));
 if(pending.length)throw Object.assign(Error('存在未完成修补事务，请先恢复或核对后继续'),{code:'REPAIR_RECOVERY_REQUIRED',transactions:pending.map(item=>item.directory)});
 let fetchedBytes=0;const patches=[];
 for(const expected of ranges){
  await control();onProgress({phase:'repair-fetch',fetchedBytes,start:expected.start,end:expected.end});
  const data=await fetchRepairRange(sourceUrl,expected,{signal});fetchedBytes+=data.length;
  const response={status:206,headers:{etag,'content-range':`bytes ${expected.start}-${expected.end-1}/${expected.size}`},data};
  const patch=await applyRepairPatch({filename,sourceUrl,expected,response,expectedIdentity,lease:owned.lease,checkControl:control});patches.push(patch);
  expectedIdentity=patch.identity;
 }
 try{
  const verified=await verifyRepairedFastq(filename,reference,{checkControl:control,onProgress,expectedIdentity});
  await control();await require('./fastq-repair-seal').sealRepairPatches(patches,verified,expectedIdentity);
  return {...verified,fetchedBytes,patches};
 }
 catch(error){error.repair={fetchedBytes,patches};throw error;}
 }catch(error){primaryError=error;throw error;}
 finally{try{await owned.release();}catch(error){if(primaryError)primaryError.cleanupErrors=[...(primaryError.cleanupErrors||[]),error];else throw error;}}
}
module.exports={repairFastqCandidates};
