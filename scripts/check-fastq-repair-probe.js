'use strict';
const assert=require('node:assert/strict'),http=require('node:http');
const {probeRepairSource}=require('../src/main/fastq-repair-probe');
let hits=0;
const server=http.createServer((req,res)=>{
 hits++;assert.equal(req.method,'HEAD');assert.equal(req.headers['accept-encoding'],'identity');
 if(req.url==='/redirect'){res.writeHead(302,{location:'/ok'});res.end();return;}
 if(req.url==='/hold')return;
 const headers={'content-length':req.url==='/size'?'13':'12',etag:req.url==='/weak'?'W/"v1"':'"v1"'};
 if(req.url==='/missing')delete headers.etag;
 if(req.url==='/encoded')headers['content-encoding']='gzip';
 res.writeHead(req.url==='/error'?503:200,headers);res.end();
});
(async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${server.address().port}`;
 assert.deepEqual(await probeRepairSource(base+'/ok',12),{etag:'"v1"',size:12,url:base+'/ok'});
 for(const name of ['redirect','size','weak','missing','encoded','error']){
  const before=hits;await assert.rejects(probeRepairSource(base+'/'+name,12),{code:'REPAIR_SOURCE_UNSAFE'});assert.equal(hits,before+1);
 }
 const controller=new AbortController();controller.abort();const before=hits;
 await assert.rejects(probeRepairSource(base+'/ok',12,{signal:controller.signal}),{code:'ABORT_ERR'});assert.equal(hits,before);
 await assert.rejects(probeRepairSource(base+'/hold',12,{timeoutMs:30}),{code:'REPAIR_TIMEOUT'});
 await assert.rejects(probeRepairSource(base+'/ok?token=x',12));
 assert.equal(hits,before+1,'invalid URL rejected before request');
 console.log('FASTQ_REPAIR_PROBE_OK: HEAD only, exact size+strong ETag+identity, redirect/version/encoding rejection, abort/timeout (loopback)');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
