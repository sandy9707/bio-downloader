'use strict';
// Replay an existing completed task in an isolated native sidecar profile. Only
// the test redirects the public fixture object's network destination to localhost.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),http=require('node:http'),assert=require('node:assert/strict');
const root=path.resolve(process.argv[2]); const fixture=path.resolve(process.argv[3]);
const source=new URL('http://ftp.sra.ebi.ac.uk/vol1/fastq/SRR001/SRR001234/SRR001234.fastq.gz');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'lite-copy-dispatch-'));process.env.BIODL_LITE_DATA_DIR=path.join(directory,'profile');
const bytes=fs.readFileSync(path.join(fixture,'origin.fastq.gz')), broken=fs.readFileSync(path.join(fixture,'broken.fastq.gz'));
const task={originalIndex:712,url:source.href,targetDir:directory,name:'sample.fastq.gz',savePath:path.join(directory,'sample.fastq.gz'),size:bytes.length,md5:crypto.createHash('md5').update(bytes).digest('hex'),status:'completed'};
fs.writeFileSync(task.savePath,broken);
require(path.join(root,'src/main/transfers-store')).createTransfersStore(path.join(process.env.BIODL_LITE_DATA_DIR,'transfers.json')).save({completed:[task],active:[],failed:[]});
const axios=require(path.join(root,'node_modules/axios/dist/node/axios.cjs'));
axios.defaults.adapter=async config=>{
  if(config.url.endsWith('/api/auth/login')) return {status:200,data:{uid:'fixture',token:'fixture'}};
  if(config.url.endsWith('/api/lite/entitlement'))return {status:200,data:JSON.stringify({accountId:'fixture',product:'lite',status:'active',revision:'r1',serverNow:'2026-11-01T00:00:00.000Z',expiresAt:'2026-12-01T00:00:00.000Z',validForMs:30000})};
  throw Error('unexpected fixture request');
};
const events=[],gets=[];
const server=http.createServer((req,res)=>{const head={etag:'"fixture-v1"'};if(req.method==='HEAD') return res.writeHead(200,{...head,'content-length':bytes.length}).end();const [,a,b]=req.headers.range.match(/^bytes=(\d+)-(\d+)$/).map(Number); assert.equal(req.headers['if-match'],head.etag);gets.push([a,b]);res.writeHead(206,{...head,'content-length':b-a+1,'content-range':`bytes ${a}-${b}/${bytes.length}`});res.end(bytes.subarray(a,b+1));});
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r)); const funcs={request:http.request,get:http.get};
 for(const [key,fn] of Object.entries(funcs))http[key]=function(url,...args){if(String(url)!==source.href)throw Error('unexpected fixture URL');return fn.call(http,new URL(`http://127.0.0.1:${server.address().port}/object`),...args);};
 const d=require(path.join(root,'../dispatch.cjs')).createDispatcher({appRoot:root,emit:(type,data)=>events.push([type,data])});
 try {await assert.rejects(d.call('repair-transfer-gzip',712),{code:'LOGIN_REQUIRED'});await d.call('lite-identity-login',{username:'fixture',password:'fixture'});await assert.rejects(d.call('repair-transfer-gzip',{url:source.href}),/编号/);
 const result=await d.call('repair-transfer-gzip',712);assert.equal(result.status,'repaired');assert.equal(result.fetchedBytes,4194304);assert(!JSON.stringify(events.filter(x=>x[0]==='gzip-copy-progress')).includes(source.href));assert(events.some(([t])=>t==='gzip-copy-progress'));assert.deepEqual(fs.readFileSync(task.savePath),broken);assert.deepEqual(fs.readFileSync(path.join(directory,result.output)),bytes);console.log(JSON.stringify({entry:'packaged native sidecar',gets,...result}));}
 finally {await d.close();Object.assign(http,funcs);await new Promise(r=>server.close(r));if(path.basename(directory).startsWith('lite-copy-dispatch-'))fs.rmSync(directory,{recursive:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
