'use strict';
// One-shot authorized public-source QA. No product writes, retries or file bodies.
const fs = require('node:fs');
const path = require('node:path');
const {performance} = require('node:perf_hooks');
const root = path.resolve(__dirname, '../../..');
const axios = require('axios');
const {queryHraProject,resolveHraRun,readHraEnrichment} = require(path.join(root,'src/main/hra-project'));
const {createCncbPage} = require(path.join(root,'src/main/cncb-source'));
const {createHraProbe} = require(path.join(root,'src/main/hra-probe'));
const output = path.join(__dirname,'live-readonly-result.json');
if (fs.existsSync(output)) throw new Error('One-shot evidence already exists; refusing rerun');
const started = performance.now();
const ms = start => Math.round((performance.now()-start)*100)/100;
const errorInfo = e => ({name:e?.name,code:e?.code,message:e?.message,status:e?.response?.status,providerBlocked:Boolean(e?.providerBlocked)});
const report = {startedAt:new Date().toISOString(),accession:'HRA006275',measurement:'Actual source API network timing, NOT native first-screen pixel/render timing',policy:{queryInvocations:1,resolveFiles:'omitted (default false)',queryTotalTimeoutMs:60000,probeTimeoutMs:8000,enrichMetadata:'omitted (default false)',fileBodyDownloads:0,authenticatedLogin:false,ftp:'Unmodified default ftpSize: anonymous control handshake and SIZE only, no RETR/data connection',retryByHarness:false},requests:[],probeChecks:[]};
let phase='query';
const persist = () => fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');
async function counted(method,url,options,invoke){
  const start=performance.now();
  const event={sequence:report.requests.length+1,phase,method,url,startedOffsetMs:ms(started)};
  report.requests.push(event);
  try {const response=await invoke();event.status=response.status;return response;}
  catch(error){event.error=errorInfo(error);throw error;}
  finally{event.durationMs=ms(start);persist();}
}
const page=createCncbPage((url,config)=>counted(config.method||'GET',url,config,()=>axios({url,...config})));
const probe=createHraProbe({resolveRun:async x=>{const files=await resolveHraRun(x,{page});report.firstRunPublishedSources=files.map(f=>({fileKey:`${f.run}/${f.name}`,httpsUrl:f.httpsUrl,ftpUrl:f.ftpUrl}));return files;},enrich:x=>readHraEnrichment(x,{page}),https:(url,options)=>counted('HEAD',url,options,()=>axios.head(url,options))});
(async()=>{
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(Object.assign(new Error('Query overall 60000ms timeout'),{name:'AbortError',code:'QA_QUERY_TIMEOUT'})),60000);
  let result;const queryStart=performance.now();
  try{
    result=await queryHraProject('HRA006275',{page,signal:controller.signal});
    report.query={state:'returned',durationMs:ms(queryStart),access:result.access,files:result.files.length,expectedFileCount:result.expectedFileCount,metadataComplete:result.metadataComplete,partial:result.partial,warnings:result.warnings,firstFile:result.files[0],requestCount:report.requests.length};
    report.firstTableDataReadyMs=report.query.durationMs;
    report.firstTablePixelMs=null;
  }catch(error){report.query={state:'failed',durationMs:ms(queryStart),error:errorInfo(error),requestCount:report.requests.length};report.firstTableDataReadyMs=null;report.probeSkipped='Query failed; no probe permitted';}
  finally{clearTimeout(timer);persist();}
  if(result && result.access==='open' && result.metadataComplete && !result.partial && result.files.length){
    probe.begin(result.accession)(result);
    const fileKey=result.files[0].fileKey;
    for(const protocol of ['https','ftp']){
      phase='probe-'+protocol;const start=performance.now();
      const item={protocol,fileKey,timeoutMs:8000,startedOffsetMs:ms(started)};report.probeChecks.push(item);
      try{item.results=await probe.check({accession:result.accession,fileKeys:[fileKey],protocol,checkId:'readonly-first-'+protocol});}
      catch(error){item.error=errorInfo(error);}
      finally{item.durationMs=ms(start);persist();}
      if(item.error?.providerBlocked || item.results?.some(row=>row.providerBlocked)) {report.stoppedOnProviderBlock=true;break;}
    }
  }else if(result)report.probeSkipped='No complete open metadata result; no probe attempted';
  report.finishedAt=new Date().toISOString();report.totalDurationMs=ms(started);
  report.counts={axiosTransportCalls:report.requests.length,metadataTransportCalls:report.requests.filter(x=>x.method!=='HEAD').length,httpsHeadCalls:report.requests.filter(x=>x.method==='HEAD').length,ftpCheckInvocations:report.probeChecks.filter(x=>x.protocol==='ftp').length};
  report.ftpInstrumentation='Default FTP implementation untouched; check invocation/result measured, individual control commands not independently counted. Do not equate FTP check invocation with SIZE sent.';
  persist();console.log(JSON.stringify(report,null,2));
})().catch(error=>{report.harnessError=errorInfo(error);report.finishedAt=new Date().toISOString();persist();console.error(JSON.stringify(report.harnessError));process.exitCode=1;});
