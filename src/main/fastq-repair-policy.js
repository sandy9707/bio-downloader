'use strict';
const {repairSource}=require('./fastq-repair-source');
// Only replace a mismatch with a verified repair result. A rejected repair stays a
// mismatch and is explicitly marked to prevent automatic whole-file replacement.
async function repairMismatch({file,filename,reference,verification,deep,checkControl,signal,onProgress,checkpointBinary,loadCheckpointBinary}){
 const source=repairSource(file,reference,{deep});
 if(verification?.status!=='mismatch'||!source)return verification;
 try{
  if(!checkpointBinary&&loadCheckpointBinary)checkpointBinary=await loadCheckpointBinary();
  const result=await require('./fastq-repair-auto').repairFastqAutomatically({filename,sourceUrl:source.url,reference,checkControl,signal,onProgress,checkpointBinary});
  return {...result,repair:{status:'verified',fetchedBytes:result.fetchedBytes,patches:result.patches.map(p=>({backupPath:p.backupPath,patchedBytes:p.patchedBytes}))}};
 }catch(error){
  error.verification={...verification,reason:error.message,repair:{status:['Cancelled','Paused'].includes(error.message)||error.code==='ABORT_ERR'?'interrupted':'stopped',code:error.code||null,...error.repair}};
  error.preserveMismatch=true;
  throw error;
 }
}
module.exports={repairMismatch};
