'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
function failure(code,message){return Object.assign(Error(message),{code});}
// Binary is provisioned/verified by the application, never by an untrusted URL.
// Helper owns no writes; controller must commit a durable same-inode patch before
// explicitly acknowledging a candidate. Exit success is structure-only, NOT MD5.
async function scanWithCheckpoints(options){
 // Never invoke a caller's accessor/coercion to obtain an execution budget.
 const descriptor=Object.getOwnPropertyDescriptor(options,'maxUncompressedBytes');
 if((!descriptor&&'maxUncompressedBytes' in options)||(descriptor&&!Object.hasOwn(descriptor,'value')))throw failure('REPAIR_BUDGET_EXCEEDED','检查点输出预算无效');
 const maxUncompressedBytes=descriptor?.value===undefined?1024**4:descriptor.value;
 if(typeof maxUncompressedBytes!=='number'||!Number.isSafeInteger(maxUncompressedBytes)||maxUncompressedBytes<1||maxUncompressedBytes>1024**4)throw failure('REPAIR_BUDGET_EXCEEDED','检查点输出预算无效');
 const {binary,filename,onCandidate,signal,checkControl=async()=>{},onProgress=()=>{},maxDurationMs=6*60*60*1000}=options;
 if(!path.isAbsolute(binary)||!path.isAbsolute(filename)||typeof onCandidate!=='function')throw Error('检查点扫描参数无效');
 if(!Number.isSafeInteger(maxDurationMs)||maxDurationMs<1||maxDurationMs>24*60*60*1000)throw Error('检查点扫描时长无效');
 if(signal?.aborted)throw failure('ABORT_ERR','Cancelled');
 const child=spawn(binary,[filename,'--controlled',`--max-output=${maxUncompressedBytes}`],{stdio:['pipe','pipe','pipe'],windowsHide:true,shell:false});
 let buffer='',stderr='',primaryError,completed,candidates=0,processing=Promise.resolve(),closed=false,queued=0,outputBytes=0;
 const operation=new AbortController();
 const stop=error=>{if(!primaryError)primaryError=error;operation.abort(primaryError);if(!closed){child.stdin.destroy();child.kill('SIGKILL');}};
 const abort=()=>stop(failure('ABORT_ERR','Cancelled'));
 const timer=setTimeout(()=>stop(failure('REPAIR_TIME_BUDGET_EXCEEDED','检查点扫描超时')),maxDurationMs);
 signal?.addEventListener('abort',abort,{once:true});
 child.stdin.on('error',error=>{if(error.code!=='EPIPE')stop(error);});
 child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-4096);});
 const exit=new Promise(resolve=>{
  child.once('error',error=>{if(!primaryError)primaryError=error;});
  child.once('close',(code,exitSignal)=>{closed=true;resolve({code,signal:exitSignal});});
 });
 async function event(line){
  if(primaryError)return;
  let data;try{data=JSON.parse(line);}catch(_){throw failure('REPAIR_HELPER_PROTOCOL','辅助进程输出不是JSON');}
  if(completed)throw failure('REPAIR_HELPER_PROTOCOL','完成后仍有输出');
  if(!data||typeof data!=='object'||Array.isArray(data))throw failure('REPAIR_HELPER_PROTOCOL','辅助进程事件无效');
   // Terminal errors may omit work; any supplied counter must still be valid.
   if(['progress','candidate','complete'].includes(data.type)||Object.hasOwn(data,'outputBytes')){
    if(!Number.isSafeInteger(data.outputBytes)||data.outputBytes<outputBytes||data.outputBytes>maxUncompressedBytes)throw failure('REPAIR_HELPER_PROTOCOL','输出累计计数无效或超预算');
    outputBytes=data.outputBytes;
   }
   if(data.type==='progress'){
   for(const key of ['inputBytes','outputBytes'])if(!Number.isSafeInteger(data[key])||data[key]<0)throw failure('REPAIR_HELPER_PROTOCOL','扫描进度无效');
   await checkControl({signal:operation.signal});
   if(primaryError||signal?.aborted)return;
   onProgress(data);
   // A progress listener may synchronously pause the original task.
   await checkControl({signal:operation.signal});
   if(primaryError||signal?.aborted)return;
   child.stdin.write('next\n');
  }else if(data.type==='candidate'){
   if(++candidates>64||!Number.isSafeInteger(data.start)||!Number.isSafeInteger(data.end)||data.start<0||data.end<=data.start||data.end-data.start>1024*1024||data.checkpoint!==data.start)throw failure('REPAIR_HELPER_PROTOCOL','候选范围或次数无效');
   const result=await onCandidate({...data,heuristic:true},{signal:operation.signal});
   if(primaryError||signal?.aborted)return;
   if(result?.patched!==true)throw failure('REPAIR_CANDIDATE_NOT_APPLIED','未确认候选补丁，禁止继续扫描');
   if(closed)throw failure('REPAIR_HELPER_PROTOCOL','辅助进程已退出');
   child.stdin.write('resume\n');
  }else if(data.type==='complete'){
   for(const key of ['inputBytes','rewoundBytes','records'])if(!Number.isSafeInteger(data[key])||data[key]<0)throw failure('REPAIR_HELPER_PROTOCOL','完成计数无效');
   completed={...data,status:'structure-complete',candidates};
  }else if(data.type==='fatal')throw failure('REPAIR_HELPER_'+String(data.code||'FAILED'),'检查点扫描失败：'+String(data.code));
  else throw failure('REPAIR_HELPER_PROTOCOL','未知辅助进程事件');
 }
 child.stdout.on('data',chunk=>{
  if(primaryError)return;
  buffer+=chunk.toString('utf8');
  if(buffer.length>65536){stop(failure('REPAIR_HELPER_PROTOCOL','辅助进程协议缓冲超限'));return;}
  let end;
  while((end=buffer.indexOf('\n'))>=0){
   if(++queued>4){stop(failure('REPAIR_HELPER_PROTOCOL','辅助进程待处理消息超限'));return;}
   const line=buffer.slice(0,end);buffer=buffer.slice(end+1);
   processing=processing.then(()=>event(line)).catch(stop).finally(()=>{queued--;});
  }
 });
 try{
  if(signal?.aborted)abort();
  const result=await exit;
  // Abort kills the reader immediately, but a patch may be in its protected
  // commit/rollback section. Join it before the outer session releases its lease.
  await processing;
  if(primaryError)throw primaryError;
  if(buffer||result.code!==0||result.signal||!completed)throw Object.assign(failure('REPAIR_HELPER_EXIT','辅助进程未完整结束'),{exitCode:result.code,stderr});
  return completed;
 }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);if(!closed)child.kill('SIGKILL');}
}
module.exports={scanWithCheckpoints};
