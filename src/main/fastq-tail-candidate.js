'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
const {diagnoseShortPrefix}=require('./fastq-tail-diagnosis');
const {fetchRepairRange}=require('./fastq-repair-fetch');
const {verifyRepairedFastq}=require('./fastq-repair-final');
const {acquireRepairLock,checkRepairLock}=require('./fastq-repair-lock');
const {validMd5}=require('./download-integrity');
const keys=['dev','ino','size','mtimeMs','ctimeMs'];
function fail(code,message){throw Object.assign(Error(message),{code});}
// Bounded experimental reconstruction to a NEW file, never append/replace source.
// Official identity/source eligibility must be supplied by the trusted caller.
async function createTailCandidate({filename,candidatePath,sourceUrl,reference,etag,maxTotalBytes=1024*1024,timeoutMs=60000,maxDurationMs=60000,maxUncompressedBytes=64*1024*1024,signal,checkControl=async()=>{}}){
 if(!Number.isSafeInteger(reference?.expectedSize)||reference.expectedSize<1||!validMd5(reference?.expectedMd5))fail('REPAIR_FINAL_REFERENCE_REQUIRED','需要官方大小MD5');
 if(!Number.isSafeInteger(maxTotalBytes)||maxTotalBytes<1||maxTotalBytes>16*1024*1024||reference.expectedSize>maxTotalBytes)fail('TAIL_DIAGNOSIS_BUDGET','前缀比较与尾补总和超预算');
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>60000)fail('TAIL_DIAGNOSIS_INVALID','候选请求超时无效');
 if(!Number.isSafeInteger(maxUncompressedBytes)||maxUncompressedBytes<1||maxUncompressedBytes>1024*1024*1024)fail('TAIL_DIAGNOSIS_BUDGET','解压预算无效');
 reference={...reference,expectedMd5:validMd5(reference.expectedMd5)};
 if(!Number.isSafeInteger(maxDurationMs)||maxDurationMs<1||maxDurationMs>3600000)fail('TAIL_DIAGNOSIS_INVALID','候选事务时限无效');
 const started=performance.now();
 const remaining=()=>{const left=Math.ceil(maxDurationMs-(performance.now()-started));if(left<=0)fail('REPAIR_TIME_BUDGET_EXCEEDED','候选重建达到整体时限');return Math.min(timeoutMs,left);};
 const owned=await acquireRepairLock(filename);let primary,output,returnFence;
 try{
  const requestedParent=path.dirname(path.resolve(candidatePath));
  const parentStat=await fs.lstat(requestedParent);
  if(parentStat.isSymbolicLink()||!parentStat.isDirectory())fail('TAIL_CANDIDATE_DIRECTORY_CHANGED','候选父目录必须是普通目录');
  const parent=await fs.realpath(requestedParent);
  const checkParent=async()=>{const current=await fs.lstat(requestedParent);if(current.isSymbolicLink()||!current.isDirectory()||await fs.realpath(requestedParent)!==parent||current.dev!==parentStat.dev||current.ino!==parentStat.ino)fail('TAIL_CANDIDATE_DIRECTORY_CHANGED','候选父目录身份变化');};
  await checkParent();
  const checkResume=async()=>{for(const suffix of ['.aria2','.st','.biodl-part','.biodl-journal','.biodl.json'])try{await fs.lstat(filename+suffix);fail('TAIL_ORIGINAL_ENGINE_REQUIRED','已有下载断点或来源状态，请交回原引擎核对续传');}catch(error){if(error.code!=='ENOENT')throw error;}};
  await checkResume();
  const anchor=await fs.lstat(filename);
  const control=async()=>{checkRepairLock(owned.lease,filename);if(signal?.aborted)fail('ABORT_ERR','Cancelled');remaining();await checkControl();remaining();if(signal?.aborted)fail('ABORT_ERR','Cancelled');await checkParent();await checkResume();const current=await fs.lstat(filename);if(current.isSymbolicLink()||keys.some(key=>current[key]!==anchor[key]))fail('FASTQ_SOURCE_CHANGED','候选重建期间原文件变化');};
  await control();
  try { await fs.lstat(candidatePath); fail('EEXIST','候选路径已存在，禁止覆盖'); } catch(error) { if(error.code!=='ENOENT')throw error; }
  const diagnosis=await diagnoseShortPrefix({filename,sourceUrl,expectedSize:reference.expectedSize,etag,maxBytes:maxTotalBytes,timeoutMs:remaining(),signal,checkControl:control});
  if(diagnosis.kind!=='matching-prefix-observed')fail('TAIL_PREFIX_MISMATCH','前缀不是固定源版本，禁止尾补');
  await control();const input=await require('./fastq-tail-open').openTailSource(filename,anchor);let prefix,inputError;
  try{const stat=await input.stat();if(keys.some(key=>stat[key]!==anchor[key]))fail('FASTQ_SOURCE_CHANGED','原文件身份变化');prefix=Buffer.alloc(anchor.size);let offset=0;while(offset<prefix.length){await control();const read=await input.read(prefix,offset,prefix.length-offset,offset);if(!read.bytesRead)fail('FASTQ_SOURCE_CHANGED','原文件读取不足');offset+=read.bytesRead;}}catch(error){inputError=error;throw error;}finally{try{await input.close();}catch(error){if(inputError)inputError.cleanupErrors=[...(inputError.cleanupErrors||[]),error];else throw error;}}
  await control();const tail=await fetchRepairRange(sourceUrl,{start:anchor.size,end:reference.expectedSize,size:reference.expectedSize,etag,maxBytes:maxTotalBytes-anchor.size},{signal,timeoutMs:remaining()});await control();
  output=await fs.open(candidatePath,'wx',0o600);
  // Exclusive handle and bounded buffer, with no partial-write assumption.
  const bytes=Buffer.concat([prefix,tail]);let offset=0;
  while(offset<bytes.length){await control();const write=await output.write(bytes,offset,bytes.length-offset,offset);if(!write.bytesWritten)fail('TAIL_CANDIDATE_WRITE_FAILED','候选写入未前进');offset+=write.bytesWritten;}
  await output.sync();const identity=await output.stat();
  const verification=await verifyRepairedFastq(candidatePath,reference,{expectedIdentity:identity,checkControl:control,maxUncompressedBytes,safeOpen:true});await control();
  const [currentCandidate,openedCandidate]=await Promise.all([fs.lstat(candidatePath),output.stat()]);
  if(currentCandidate.isSymbolicLink()||!currentCandidate.isFile()||keys.some(key=>currentCandidate[key]!==identity[key]||openedCandidate[key]!==identity[key]))fail('FASTQ_SOURCE_CHANGED','验收后候选路径或文件身份变化');
  returnFence=async()=>{if(signal?.aborted)fail('ABORT_ERR','Cancelled');remaining();await checkParent();await checkResume();const [candidate,source]=await Promise.all([fs.lstat(candidatePath),fs.lstat(filename)]);if(candidate.isSymbolicLink()||!candidate.isFile()||source.isSymbolicLink()||keys.some(key=>candidate[key]!==identity[key]||source[key]!==anchor[key]))fail('FASTQ_SOURCE_CHANGED','清理期间源或候选身份变化');};
  return {status:'candidate-verified',candidatePath,verification,
    originalIdentity:Object.fromEntries(keys.map(key=>[key,anchor[key]])),
    candidateIdentity:Object.fromEntries(keys.map(key=>[key,identity[key]])),
    fetchedBytes:reference.expectedSize,sourceUnchanged:true,published:false};
 }catch(error){primary=error;if(output)error.tailCandidate={candidatePath,status:'unverified-retained',published:false};throw error;}finally{
  const cleanupErrors=[];
  try{await output?.close();}catch(error){cleanupErrors.push(error);}
  try{await owned.release();}catch(error){cleanupErrors.push(error);}
  if(!primary&&!cleanupErrors.length&&returnFence)try{await returnFence();}catch(error){cleanupErrors.push(error);}
  if(cleanupErrors.length){
   if(primary)primary.cleanupErrors=[...(primary.cleanupErrors||[]),...cleanupErrors];
   else{const error=cleanupErrors[0];error.cleanupErrors=cleanupErrors.slice(1);if(output)error.tailCandidate={candidatePath,status:'verification-not-returned',published:false};throw error;}
  }
 }
}
module.exports={createTailCandidate};
