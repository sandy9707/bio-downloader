'use strict';
const {knownSize}=require('./download-integrity');
const {validateRepairHeaders}=require('./fastq-repair-range');
async function probeRepairSource(value,size,{signal,timeoutMs=60000}={}){
 const url=new URL(value);
 if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.hash||url.search||!knownSize(size)||!Number.isSafeInteger(timeoutMs)||timeoutMs<=0)throw Error('无效修复源探测参数');
 if(signal?.aborted)throw Object.assign(Error('Cancelled'),{code:'ABORT_ERR'});
 return new Promise((resolve,reject)=>{
  let timer,settled=false;
  const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);error?reject(error):resolve(result);};
  const abort=()=>req.destroy(Object.assign(Error('Cancelled'),{code:'ABORT_ERR'}));
  const req=require(url.protocol==='https:'?'node:https':'node:http').request(url,{method:'HEAD',agent:false,headers:{'Accept-Encoding':'identity'}},res=>{
   try{
    if(res.statusCode!==200||res.headers['content-length']!==String(size))throw Error('源状态或官方大小不匹配');
    const etag=res.headers.etag;
    validateRepairHeaders({start:0,end:1,size,etag,maxBytes:1},{status:206,headers:{etag,'content-range':`bytes 0-0/${size}`,'content-encoding':res.headers['content-encoding']}});
    res.resume();finish(null,{etag,size,url:url.href});
   }catch(cause){res.destroy();req.destroy();finish(Object.assign(Error('无法固定局部修复源版本：'+cause.message),{code:'REPAIR_SOURCE_UNSAFE',status:res.statusCode,retryAfter:res.headers['retry-after'],cause}));}
  });
  req.on('error',error=>finish(error));
  timer=setTimeout(()=>req.destroy(Object.assign(Error('修复源探测超时'),{code:'REPAIR_TIMEOUT'})),timeoutMs);
  signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();else req.end();
 });
}
module.exports={probeRepairSource};
