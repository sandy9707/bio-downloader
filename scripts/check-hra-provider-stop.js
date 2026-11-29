'use strict';
require('./hra-test-network-guard.cjs');
const assert = require('node:assert/strict');
const { queryHraProject } = require('../src/main/hra-project');
const { createCncbPage } = require('../src/main/cncb-source');
const acc='HRA999991', base='https://ngdc.cncb.ac.cn/gsa-human/', official=base+'browse/'+acc;
const archive='https://download.cncb.ac.cn/gsa-human/'+acc+'/';
const runs=['HRR999991','HRR999992'];
const challenge='<html><title>SecurityCheck</title>Verifying your browser</html>';
const rows=Array.from({length:21},(_,i)=>({runAcc:runs[i===20?1:0],runFileName:`f${i}.fq.gz`,studyAcc:acc}));
const index=(path,links)=>`<html><h1>Index of ${new URL(path).pathname}</h1><pre>${links.map(l=>`<a href="${l}">${l}</a>`).join('\n')}</pre></html>`;
function fixture(at, denial, transport=false) {
  const calls=[]; let refused=-1;
  function stage(url,method) {
    if(method==='HEAD') return url.includes('/'+runs[1]+'/')?'head2':'head1';
    if(url===official) return 'project';
    if(url.includes('downLoadFilterFiles'))return 'catalogue';
    if(url.includes('runinstudy'))return 'table'+new URL(url).searchParams.get('pageNo');
    if(url.includes('runDetail'))return url.endsWith(runs[1])?'detail2':'detail1';
    if(url.includes('exportExcelFile'))return 'workbook';
    if(url===archive)return 'archive';
    if(url.endsWith('md5sum.txt'))return 'manifest';
    return url.includes(runs[1])?'directory2':'directory1';
  }
  async function get(url,options={}) {
    const step=stage(url,options.method); calls.push(step);
    if(refused>=0)throw Error('request after refusal');
    if(step===at){refused=calls.length-1;
      if(typeof denial==='number')return {status:denial,data:'',headers:{}};
      if(denial==='header')return {status:200,data:'',headers:{'cf-mitigated':'challenge'}};
      const data=denial==='html'?challenge:denial==='json'?{status:403,message:'access denied'}:denial==='nested'?{success:false,error:{code:429,message:'too many requests'}}:denial==='buffer'?Buffer.from('{"code":"403","message":"Forbidden"}'):JSON.stringify({code:403,message:'access denied'});
      return {status:200,data,headers:{}};
    }
    if(step==='project' && at==='catalogue')throw Error('temporary network failure');
    if(step==='project')return {data:`<html><input id="idacc" value="${acc}"><div class="col-md-2"><b>访问方式：</b></div><div>Open access</div><div class="panel"><div class="panel-heading">数据下载</div><a href="${archive}">HTTPS</a></div>${at==='workbook'?`<a id="csvHumanFile_open" onclick="downHumanExcel('/data/human/${acc}/${acc}.xlsx');">${acc}.xlsx</a><script>var study_id='1';var requestFlag='0';var url='/gsa-human/file/exportExcelFile?fileName=';</script>`:''}</html>`};
    if(step.startsWith('table')){const q=new URL(url).searchParams,p=+q.get('pageNo');return {data:JSON.stringify({accession:acc,pageNo:p,pageSize:20,totalCount:21,runViews:rows.slice((p-1)*20,p*20)})};}
    if(step.startsWith('detail') && at.startsWith('directory'))throw Error('temporary network failure');
    if(step==='manifest' && at.startsWith('directory'))return {data:''};
    if(step.startsWith('detail')){const run=step==='detail1'?runs[0]:runs[1];return {data:`<html><ol class="breadcrumb"><li><a href="${official}">${acc}</a></li><li class="active">${run}</li></ol><table><tr><th>文件名称</th><th>下载</th></tr>${rows.filter(r=>r.runAcc===run).map(r=>`<tr><td>${r.runFileName}</td><td><a href="${archive}${run}/${r.runFileName}">HTTPS</a></td></tr>`).join('')}</table></html>`};}
    if(step==='archive')return {data:index(archive,['md5sum.txt',...runs.map(r=>r+'/')])};
    if(step==='manifest')return {data:rows.map(r=>'a'.repeat(32)+` /${acc}/${r.runAcc}/${r.runFileName}`).join('\n')};
    if(step.startsWith('directory'))return {data:index(url,[])};
    if(step.startsWith('head'))return {status:200,headers:{'content-type':'application/octet-stream','content-length':'10'}};
    throw Error('temporary network failure');
  }
  const page=transport?createCncbPage(async(url,config)=>{const r=await get(url,config);return {status:200,headers:{},...r};}):async(url,_h,o)=>{const r=await get(url,o);if(r.status>=400)throw Object.assign(Error('HTTP '+r.status),{response:r});return r.data;};
  return {calls,refused:()=>refused,query:async()=>{
    const result=await queryHraProject(acc,{page,resolveFiles:true});
    if(!at.startsWith('head'))return result;
    const probe=require('../src/main/hra-probe').createHraProbe({https:async(url,config)=>get(url,config)});
    probe.begin(acc)(result);
    const checked=await probe.check({accession:acc,fileKeys:result.files.map(f=>f.fileKey),protocol:'https'});
    const blocked=checked.find(r=>r.providerBlocked);
    if(blocked)throw Object.assign(Error('来源拒绝，请稍后重试'),{code:blocked.code,providerBlocked:true,access:'unknown',files:[],runs:[],officialUrl:official,retryable:true});
    return result;
  }};
}
async function main(){
 const results=[];
 for(const stage of ['project','catalogue','table1','table2','detail1','detail2','workbook','archive','manifest','directory1','directory2','head1','head2']) {
  for(const denial of ['html',401,403,429,503,'json','text','buffer','nested',...(stage.startsWith('head')?['header']:[])]){
   const f=fixture(stage,denial); let error;
   try {await f.query();} catch(e){error=e;}
   try{assert(f.refused()>=0,'denial reached');assert.equal(f.calls.length,f.refused()+1,'no further request');assert(error?.providerBlocked,'terminal error');assert.equal(error.access,'unknown');assert.deepEqual(error.files,[]);assert.deepEqual(error.runs,[]);assert.equal(error.officialUrl,official);assert(error.retryable);assert.match(error.message,/重试/);results.push({stage,denial,pass:true});}
   catch(e){results.push({stage,denial,pass:false,reason:e.message,calls:f.calls,error:error?.code});}
  }
 }
 for(const denial of ['html','text','buffer','header']){const f=fixture('project',denial,true);let error;try{await f.query();}catch(e){error=e;}results.push({stage:'transport',denial,pass:!!error?.providerBlocked&&f.calls.length===1});}
 for(const denial of [403,429,'header']){const f=fixture('head2',denial,true);let error;try{await f.query();}catch(e){error=e;}results.push({stage:'transport-head2',denial,pass:!!error?.providerBlocked&&f.calls.length===f.refused()+1});}
 const healthy=fixture('never',null); const open=await healthy.query();
 assert.equal(open.access,'open');assert.equal(open.files.length,21);
 const again=fixture('never',null);assert.equal((await again.query()).files.length,21,'fresh user query is not poisoned');
 const authPage=createCncbPage(async()=>({status:200,headers:{'www-authenticate':'Bearer'},data:'valid metadata'}));
 assert.equal(await authPage(official),'valid metadata','an advertisement alone is not a refusal');
 console.log(JSON.stringify({kind:'offline-source-functions',total:results.length,passed:results.filter(r=>r.pass).length,results},null,2));
 if(results.some(r=>!r.pass))process.exitCode=1;
}
main().catch(e=>{console.error(e);process.exitCode=1;});
