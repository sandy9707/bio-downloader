'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {startNativeDownload}=require(path.join(process.cwd(),'src/main/native-download'));
(async()=>{
 const root=process.cwd(); assert.equal(root,'C:\\Users\\we\\AppData\\Local\\Temp\\biodl-curl-20261122-2037-8f5c2a');
 const filename=path.join(root,'tmp','observed-output'); const bytes=Buffer.alloc(3*65536+333,123),live=new Set(),spawned=[],closed=[];
 const server=http.createServer((req,res)=>{const m=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);assert.ok(m);const a=+m[1],b=+m[2];res.writeHead(206,{'Content-Range':`bytes ${a}-${b}/${bytes.length}`,'Content-Length':b-a+1,ETag:'"v1"'});res.flushHeaders();const timer=setTimeout(()=>res.end(bytes.subarray(a,b+1)),a>0?250:0);res.on('close',()=>clearTimeout(timer));});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 try {
 let ready;const open=new Promise(r=>ready=r);
 const handle=startNativeDownload({url:`http://127.0.0.1:${server.address().port}/bytes`,filename,proxy:false,rangeTransport:'curl-range',curlBinary:path.join(process.env.SystemRoot,'System32','curl.exe'),blockSize:65536,connections:4,timeoutMs:1000,retryBudgetMs:3000},e=>{if(e.type==='curl-child'){if(e.phase==='spawned'){live.add(e.pid);spawned.push(e.pid);}else{live.delete(e.pid);closed.push(e.pid);}if(live.size>=2)ready();}});
 await open;await handle.pause();assert.equal(live.size,0);assert.equal(handle.state,'paused');
 console.log('PAUSE_RESULT',JSON.stringify({state:handle.state,liveChildren:live.size,spawned,closed}));
 assert.equal(handle.resume(),true);assert.equal((await handle.promise).status,'completed');const actual=await fs.readFile(filename);assert.deepEqual(actual,bytes);assert.equal(live.size,0);
 console.log('ACTUAL_RESULT',JSON.stringify({size:actual.length,sha256:crypto.createHash('sha256').update(actual).digest('hex'),expectedSha256:crypto.createHash('sha256').update(bytes).digest('hex'),liveChildren:live.size,spawned,closed}));
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
})().catch(e=>{console.error(e);process.exitCode=1;});
