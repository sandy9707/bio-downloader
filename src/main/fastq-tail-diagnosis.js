'use strict';
const fs=require('node:fs/promises');
const {validateRepairHeaders}=require('./fastq-repair-range');
const {fetchRepairRange}=require('./fastq-repair-fetch');
const keys=['dev','ino','size','mtimeMs','ctimeMs'];
function fail(code,message){throw Object.assign(Error(message),{code});}
// One bounded, read-only full-prefix comparison. The result is diagnostic data,
// never a transferable capability to append; any future mutation must revalidate
// within the same owned transaction and still verify official MD5/size/gzip.
async function diagnoseShortPrefix({filename,sourceUrl,expectedSize,etag,maxBytes=1024*1024,timeoutMs=60000,signal,checkControl=async()=>{}}){
 if(!Number.isSafeInteger(expectedSize)||expectedSize<1||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>16*1024*1024)fail('TAIL_DIAGNOSIS_INVALID','缺少固定版本、官方大小或有效预算');
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>60000)fail('TAIL_DIAGNOSIS_INVALID','诊断请求超时无效');
 validateRepairHeaders({start:0,end:1,size:expectedSize,etag,maxBytes},{status:206,headers:{etag,'content-range':`bytes 0-0/${expectedSize}`}});
 const control=async()=>{if(signal?.aborted)fail('ABORT_ERR','Cancelled');await checkControl();if(signal?.aborted)fail('ABORT_ERR','Cancelled');};
 await control();const identity=await fs.lstat(filename);
 if(!identity.isFile()||identity.isSymbolicLink()||identity.size<=0||identity.size>=expectedSize)fail('TAIL_DIAGNOSIS_NOT_SHORT','需要非空短普通文件');
 if(identity.size>maxBytes)fail('TAIL_DIAGNOSIS_BUDGET','完整前缀比较超出诊断预算');
 const handle=await require('./fastq-tail-open').openTailSource(filename,identity);let primary;
 try{
  const fence=async()=>{await control();const [current,opened]=await Promise.all([fs.lstat(filename),handle.stat()]);if(current.isSymbolicLink()||keys.some(key=>current[key]!==identity[key]||opened[key]!==identity[key]))fail('FASTQ_SOURCE_CHANGED','比较期间文件发生变化');};
  await fence();const local=Buffer.alloc(identity.size);let offset=0;
  while(offset<local.length){await fence();const read=await handle.read(local,offset,Math.min(65536,local.length-offset),offset);if(!read.bytesRead)fail('FASTQ_SOURCE_CHANGED','前缀读取不足');offset+=read.bytesRead;}
  await fence();const remote=await fetchRepairRange(sourceUrl,{start:0,end:identity.size,size:expectedSize,etag,maxBytes},{signal,timeoutMs});await fence();
  return {kind:local.equals(remote)?'matching-prefix-observed':'unknown-internal-loss',comparedBytes:identity.size,missingBytes:expectedSize-identity.size,automaticMutation:false,appendAuthorized:false};
 }catch(error){primary=error;throw error;}finally{try{await handle.close();}catch(error){if(primary)primary.cleanupErrors=[...(primary.cleanupErrors||[]),error];else throw error;}}
}
module.exports={diagnoseShortPrefix};
