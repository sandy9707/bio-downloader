'use strict';
const { performance } = require('node:perf_hooks');
const { fileUrl, refusalCode } = require('./hra-project');
const { sizeFromResponse } = require('./http-size');
const abortError = () => Object.assign(new Error('HRA 核验已取消或查询已更新'), {name:'AbortError'});

// FTP control connection only: anonymous login, binary TYPE and SIZE. Never RETR,
// PASV, LIST or a data connection; redirects and alternate hosts are not followed.
function ftpSize(url, {signal, timeout}) {
  const u = new URL(url), net = require('node:net');
  const pathname=decodeURIComponent(u.pathname);
  if(/[\x00-\x1f\x7f]/.test(pathname))return Promise.reject(new Error('无效 FTP 路径'));
  return new Promise((resolve,reject) => {
    signal.throwIfAborted();
    const socket = net.createConnection({host:u.hostname,port:21});
    let buffer='', multiline=null, stage='greeting', settled=false;
    const abort=()=>finish(signal.reason || abortError());
    function finish(error,value) { if(settled)return;settled=true;signal.removeEventListener('abort',abort);socket.destroy();error?reject(error):resolve(value); }
    function send(command,next) {stage=next;socket.write(command+'\r\n');}
    signal.addEventListener('abort',abort,{once:true});
    socket.setTimeout(timeout,()=>finish(Object.assign(new Error('FTP SIZE 超时'),{code:'HRA_PROBE_TIMEOUT'})));
    socket.on('error',error=>finish(error));
    socket.on('close',()=>{if(!settled)finish(new Error('FTP 控制连接提前关闭'));});
    socket.on('data',chunk=>{
      buffer+=chunk.toString('utf8');
      if(buffer.length>65536)return finish(new Error('FTP 响应过长'));
      let end;
      while((end=buffer.indexOf('\n'))>=0 && !settled){
        const line=buffer.slice(0,end).replace(/\r$/,'');buffer=buffer.slice(end+1);
        const m=/^(\d{3})([ -])(.*)$/.exec(line);if(!m)continue;
        if(multiline){if(m[1]!==multiline || m[2]!==' ')continue;multiline=null;}
        else if(m[2]==='-'){multiline=m[1];continue;}
        const code=+m[1];
        if([421,430,530,532].includes(code))return finish(null,{status:code===421?429:403});
        if(code>=400)return finish(null,{status:code===550?404:code});
        if(stage==='greeting' && code===220)send('USER anonymous','user');
        else if(stage==='user' && code===331)send('PASS anonymous@','pass');
        else if((stage==='user'||stage==='pass') && code===230)send('TYPE I','type');
        else if(stage==='type' && code===200)send('SIZE '+pathname,'size');
        else if(stage==='size' && code===213)finish(null,{status:200,headers:{'content-length':m[3].trim()}});
        else if(code!==120)finish(new Error('FTP 返回非预期状态 '+code));
      }
    });
  });
}

function createHraProbe({https=(url,options)=>require('axios').head(url,options),ftp=ftpSize,
  resolveRun=input=>require('./hra-project').resolveHraRun(input),
  enrich=input=>require('./hra-project').readHraEnrichment(input),
  timeoutMs=8000, now=Date.now, clock=()=>performance.now(), ttlMs=30*60_000}={}) {
  const projects=new Map(), jobs=new Map();
  function begin(accession) {
    const previous=projects.get(accession);
    if(previous)for(const controller of previous.controllers)controller.abort(abortError());
    const entry={files:new Map(),resolvedRuns:new Set(),available:new Map(),controllers:new Set(),expires:0,blocked:null,lane:Promise.resolve(),enrichmentAttempted:false};
    projects.delete(accession);projects.set(accession,entry);
    if(projects.size>12){const key=projects.keys().next().value;for(const c of projects.get(key).controllers)c.abort(abortError());projects.delete(key);}
    return result=>{
      if(projects.get(accession)!==entry || result.accession!==accession || result.access!=='open')return;
      for(const file of result.files || []){
        const fileKey=`${file.run}/${file.name}`;
        entry.files.set(fileKey,Object.freeze({...file,fileKey,
          httpsUrl:fileUrl(file.httpsUrl,accession,file.run,file.name),ftpUrl:fileUrl(file.ftpUrl,accession,file.run,file.name)}));
      }
      entry.metadataReference=result.metadataReference ? {...result.metadataReference} : {};
      entry.expires=now()+ttlMs;
    };
  }
  function cancel(key) {const group=jobs.get(key);if(!group)return false;for(const c of group)c.abort(abortError());return true;}
  async function check({accession,fileKeys,protocol,checkId,enrichMetadata=false},key=checkId) {
    if(!/^HRA\d{6}$/.test(accession) || !['https','ftp'].includes(protocol) || !Array.isArray(fileKeys) || !fileKeys.length || fileKeys.length>100 || fileKeys.some(k=>typeof k!=='string'))throw new Error('无效 HRA 文件核验参数');
    const entry=projects.get(accession), controller=new AbortController(), signal=controller.signal;
    if(!entry || entry.expires<=now())throw new Error('HRA 官方来源证据已过期，请重新查询');
    entry.controllers.add(controller);
    let group=jobs.get(key);if(!group){group=new Set();jobs.set(key,group);}group.add(controller);
    const current=()=>{signal.throwIfAborted();if(projects.get(accession)!==entry)throw abortError();};
    const row=(fileKey,state,extra={})=>({fileKey,protocol,state,availability:state,...extra});
    // Serialize across UI workers and protocol columns. A refusal is observed before
    // admitting another request; pending batches cannot escape the generation latch.
    const operation=entry.lane.then(async()=>{
      const results=[];
      for(const fileKey of fileKeys){
        current();
        if(entry.blocked){results.push(row(fileKey,'blocked',entry.blocked));continue;}
        let file=entry.files.get(fileKey), url=file?.[protocol+'Url'];
        if(!file){results.push(row(fileKey,'unavailable',{code:'HRA_NO_OFFICIAL_URL'}));continue;}
        const started=clock(), requestController=new AbortController();
        const abort=()=>requestController.abort(signal.reason || abortError());signal.addEventListener('abort',abort,{once:true});
        const timer=setTimeout(()=>requestController.abort(Object.assign(new Error('来源核验超时'),{code:'HRA_PROBE_TIMEOUT'})),timeoutMs);
        let removeAbort;
        try{
          const response=await Promise.race([
            Promise.resolve().then(async()=>{
              current();requestController.signal.throwIfAborted();
              if(file.needsSourceResolution && !entry.resolvedRuns.has(file.run)){
                const resolved=await resolveRun({accession,run:file.run,files:[...entry.files.values()].filter(f=>f.run===file.run),signal:requestController.signal});
                current();requestController.signal.throwIfAborted();
                for(const item of resolved){const k=`${item.run}/${item.name}`;if(!entry.files.has(k))throw new Error('Run 来源含未登记文件');entry.files.set(k,Object.freeze({...item,fileKey:k,needsSourceResolution:false,
                  httpsUrl:fileUrl(item.httpsUrl,accession,item.run,item.name),ftpUrl:fileUrl(item.ftpUrl,accession,item.run,item.name)}));}
                entry.resolvedRuns.add(file.run);
                file=entry.files.get(fileKey);url=file?.[protocol+'Url'];
              }
              current();requestController.signal.throwIfAborted();
              if(enrichMetadata && !entry.enrichmentAttempted){
                entry.enrichmentAttempted=true;
                entry.metadataWarning='官方校验元数据尚未取得；可重新查询后重试';
                try{const metadata=await enrich({accession,metadataReference:entry.metadataReference,signal:requestController.signal});current();requestController.signal.throwIfAborted();entry.enrichment=metadata;delete entry.metadataWarning;}
                catch(error){current();requestController.signal.throwIfAborted();if(error.providerBlocked)throw error;entry.metadataWarning='官方校验元数据暂不可获取；未进行 MD5 计算';}
              }
              if(entry.enrichment){
                try{
                  const enriched=require('./hra-project').applyHraEnrichment(entry.enrichment,accession,[...entry.files.values()].filter(f=>!f.needsSourceResolution));
                  for(const item of enriched)entry.files.set(item.fileKey,Object.freeze(item));
                }catch(error){entry.metadataWarning='官方校验元数据格式未确认；未使用未知摘要';}
                file=entry.files.get(fileKey);url=file?.[protocol+'Url'];
              }
              current();requestController.signal.throwIfAborted();
              if(enrichMetadata && entry.available.has(fileKey+':'+protocol))return {...entry.available.get(fileKey+':'+protocol),cached:true};
              if(!url || !url.startsWith(protocol+':'))return {status:404,missingOfficialUrl:true};
              const probeOnce=()=> (protocol==='https'?https:ftp)(url,{signal:requestController.signal,timeout:timeoutMs,method:'HEAD',proxy:false,maxRedirects:0,maxContentLength:0,decompress:false,headers:{'Accept-Encoding':'identity'},validateStatus:()=>true});
              let res=await probeOnce();
              if(protocol==='https' && /^https:\/\/download2?\.cncb\.ac\.cn\//i.test(url)){
                for(let retry=0; retry<3 && res?.status===404 && /text\/html/i.test(res.headers?.['content-type']||''); retry++){
                  await new Promise(r=>setTimeout(r,350));
                  current();requestController.signal.throwIfAborted();
                  res=await probeOnce();
                }
              }
              return res;
            }),
            new Promise((_,reject)=>{const fail=()=>reject(requestController.signal.reason);removeAbort=()=>requestController.signal.removeEventListener('abort',fail);requestController.signal.addEventListener('abort',fail,{once:true});if(requestController.signal.aborted)fail();})
          ]).catch(error=>{if(error.response)return error.response;throw error;});
          current();
          const code=refusalCode(response.data,response.status,response.headers);
          const responseMs=Math.max(0,Math.round(clock()-started));
          if(code){entry.blocked={code,providerBlocked:true,error:'官方来源拒绝、限流或要求验证；本查询的协议核验已停止，请稍后重新查询'};entry.files.clear();entry.resolvedRuns.clear();results.push(row(fileKey,'blocked',{...entry.blocked,responseMs}));continue;}
          const size=sizeFromResponse(response);
          const available=response.status===200 && !/\b(?:text|json|xml)\b/i.test(response.headers?.['content-type']||'') && !(file.size>0 && size>0 && file.size!==size);
          if(available)entry.available.set(fileKey+':'+protocol,{status:200,headers:{'content-length':String(size||0)},responseMs:response.cached?response.responseMs:responseMs});
          const metadataByFile=enrichMetadata?[...entry.files.values()].filter(f=>/^[a-f\d]{32}$/i.test(f.md5||'')).map(f=>({fileKey:f.fileKey,md5:f.md5})):undefined;
          results.push(row(fileKey,available?'available':response.missingOfficialUrl?'unavailable':'failed',{responseMs:response.cached?response.responseMs:responseMs,
            ...(metadataByFile?{metadataByFile}:{}),...(entry.metadataWarning?{metadataWarning:entry.metadataWarning}:{}),
            ...(available?{url,...(size>0?{size}:{}),...(/^[a-f\d]{32}$/i.test(file.md5||'')?{md5:file.md5}:{})}:{code:'HRA_PROBE_UNAVAILABLE',error:'来源未确认可用或大小冲突'})}));
        }catch(error){current();
          if(error.providerBlocked || ['HRA_DENIED','HRA_RATE_LIMITED','HRA_VERIFICATION_REQUIRED'].includes(error.code)){
            entry.blocked={code:error.code,providerBlocked:true,error:'官方来源拒绝或要求验证；请稍后重新查询'};
            entry.files.clear();entry.resolvedRuns.clear();results.push(row(fileKey,'blocked',entry.blocked));
          }else results.push(row(fileKey,'failed',{code:error.code||'HRA_PROBE_FAILED',error:error.message,responseMs:Math.max(0,Math.round(clock()-started))}));}
        finally{clearTimeout(timer);removeAbort?.();signal.removeEventListener('abort',abort);}
      }
      return results;
    });
    entry.lane=operation.catch(()=>{});
    let onCancel;
    const cancelled=new Promise((_,reject)=>{onCancel=()=>reject(signal.reason || abortError());signal.addEventListener('abort',onCancel,{once:true});if(signal.aborted)onCancel();});
    try{return await Promise.race([operation,cancelled]);}finally{signal.removeEventListener('abort',onCancel);entry.controllers.delete(controller);group.delete(controller);if(!group.size && jobs.get(key)===group)jobs.delete(key);}
  }
  return {begin,check,cancel};
}
module.exports={createHraProbe,ftpSize};
