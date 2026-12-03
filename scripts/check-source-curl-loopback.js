'use strict';
// Actual main IPC -> selected GSA curl plan -> real worker/curl -> final checks.
// Only the executor's URL is redirected to loopback; production policy sees the
// unchanged official URL. No production route or TLS bypass is added.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto'),zlib=require('node:zlib');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'source-curl-loopback-'));
process.env.BIODL_HEADLESS='1';process.env.BIODL_LITE_DATA_DIR=path.join(root,'profile');
require('./check-native-app');
const data=zlib.gzipSync(crypto.randomBytes(5*1024*1024));
const md5=crypto.createHash('md5').update(data).digest('hex');let requests=0,base,options;
const server=http.createServer((req,res)=>{
 requests++;const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range||'');assert(range);
 const start=+range[1],end=Math.min(+range[2],data.length-1);
 res.writeHead(206,{'Content-Length':end-start+1,'Content-Range':`bytes ${start}-${end}/${data.length}`,ETag:'"curl-host-loopback"'});res.end(data.subarray(start,end+1));
});
const native=require('../src/main/native-download'),realStart=native.startNativeDownload;
native.startNativeDownload=(input,event)=>{options=input;return realStart({...input,url:base+'/file.fastq.gz'},event);};
const main=require('../main');
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));base=`http://127.0.0.1:${server.address().port}`;
 const result=await main.callIpcHandler('start-download',{files:[{url:'https://download.cncb.ac.cn/gsa/CRA1/CRR1/file.fastq.gz',name:'renamed.bin',size:data.length,md5,originalIndex:1}],targetDir:path.join(root,'files'),maxConcurrent:1});
 assert.equal(result.completed,1,JSON.stringify(result));assert.equal(options.rangeTransport,'curl-range');assert.equal(options.connections,24);assert.equal(options.adaptiveSegments,true);assert(path.isAbsolute(options.curlBinary));
 assert.deepEqual(fs.readFileSync(path.join(root,'files','renamed.bin')),data);
 assert.equal(result.outcomes[0].verification.status,'verified');assert.equal(result.outcomes[0].verification.gzipVerified,true);
 assert(requests>=3);console.log('SOURCE_CURL_LOOPBACK_OK',JSON.stringify({bytes:data.length,requests,engine:result.outcomes[0].engine,rangeTransport:options.rangeTransport,md5,gzip:true}));
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{
 await main.callIpcHandler('cancel-download');server.closeAllConnections();await new Promise(r=>server.close(r));
 assert(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('source-curl-loopback-'));fs.rmSync(root,{recursive:true,force:true});
});
