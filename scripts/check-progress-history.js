'use strict';
// Real loopback HTTP + native worker + IPC + temporary authoritative history.
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),crypto=require('crypto'),assert=require('assert/strict');
const guard=path.join(__dirname,'check-native-app.js');require(guard);process.execArgv.push('--require',guard);
const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'biodl-progress-history-'));
process.env.BIODL_HEADLESS='1';process.env.BIODL_LITE_DATA_DIR=path.join(temp,'profile');process.env.BIODL_TEST_NETWORK_AUDIT=path.join(temp,'network.log');fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'');
const main=require('../main'),events=[],waiters=new Set(),batches=new Set(),held=[];let runtime,failures=0,available=false,releaseSlow=false;
const owner={sender:{send(c,d){events.push({c,d});for(const f of waiters)f();}}};const call=(c,p)=>main.headlessHandlers[c](owner,p);
const engine=process.env.BIODL_PROGRESS_ENGINE || 'native';
const body=Buffer.alloc(1024*1024,81),server=http.createServer((req,res)=>{
 if(req.url==='/unknown'&&!available){res.writeHead(404);return res.end();}
 const m=/bytes=(\d+)-(\d*)/.exec(req.headers.range||''),start=m?+m[1]:0,end=Math.min(body.length-1,m?.[2]?+m[2]:body.length-1);
 res.writeHead(m?206:200,{'Content-Length':end-start+1,'Accept-Ranges':'bytes',ETag:'"fixture"',...(m?{'Content-Range':`bytes ${start}-${end}/${body.length}`}:{})});if(req.method==='HEAD')return res.end();
 if(req.url==='/slow'&&!releaseSlow&&end-start>65536){res.write(body.subarray(start,start+32768));held.push(()=>{if(!res.destroyed)res.end(body.subarray(start+32768,end+1));});}else res.end(body.subarray(start,end+1));
});
const wait=pred=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>{waiters.delete(check);reject(Error('progress timeout'));},20000);function check(){if(pred()){clearTimeout(timer);waiters.delete(check);resolve();}}waiters.add(check);check();});
const test=async(name,fn)=>{try{await fn();console.log('PASS',name);}catch(e){failures++;console.error('FAIL',name,e.stack);}};
const watchdog=setTimeout(()=>{console.error('WATCHDOG');process.exit(2);},60000);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`,dest=path.join(temp,'out');fs.mkdirSync(dest);
 runtime=main.installLiteIdentityRuntime({identityBaseUrl:'https://identity.example.invalid/',entitlementEndpoint:'https://identity.example.invalid/lite',authorizeSender:e=>e===owner,request:async req=>req.method==='POST'?{status:200,data:{uid:'fixture-user',token:crypto.randomBytes(24).toString('hex')}}:{status:200,data:{accountId:'fixture-user',product:'lite',status:'permanent',revision:'fixture',serverNow:new Date().toISOString(),expiresAt:null,validForMs:300000}}});
 await call('lite-identity-login',{username:'fixture',password:crypto.randomBytes(24).toString('hex')});
 const start=files=>{const p=call('start-download',{files,targetDir:dest,maxConcurrent:1});batches.add(p);p.then(()=>batches.delete(p),()=>batches.delete(p));return p;};
 await test('pause preserves authoritative observed bytes on disk and readback',async()=>{
  const running=start([{name:'slow.bin',url:base+'/slow',size:body.length,originalIndex:71,engine}]);
  await wait(()=>events.some(e=>e.c==='download-progress'&&e.d.index===71&&e.d.receivedBytes>0));await call('pause-download',71);
  const h=await call('get-transfers-history'),disk=JSON.parse(fs.readFileSync(path.join(process.env.BIODL_LITE_DATA_DIR,'transfers.json'),'utf8'));
  for(const row of [h.active.find(x=>x.originalIndex===71),disk.active.find(x=>x.originalIndex===71)]){assert.equal(row.status,'paused');assert(row.receivedBytes>0,'host pause must retain measured bytes');assert.equal(row.totalBytes,body.length);assert.equal(row.activeConnections,null);assert.equal(row.speed,'');}
  console.log('PAUSE_BYTES',h.active.find(x=>x.originalIndex===71).receivedBytes,'TOTAL',body.length,'ENGINE',engine);
  releaseSlow=true;await call('resume-download',71);held.splice(0).forEach(fn=>fn());assert.equal((await running).completed,1);assert.deepEqual(fs.readFileSync(path.join(dest,'slow.bin')),body);
 });
 // Ensure cleanup of a red pause assertion cannot block the next batch.
 await call('cancel-download',71);held.splice(0).forEach(fn=>fn());await Promise.allSettled([...batches]);
 await test('unknown size failure retry publishes actual completed size',async()=>{
  const failed=await start([{name:'unknown.bin',url:base+'/unknown',size:0,originalIndex:72,engine}]);assert.equal(failed.outcomes[0].status,'failed');
  const old=(await call('get-transfers-history')).failed.find(x=>x.originalIndex===72);available=true;
  const result=await start([{name:'unknown.bin',url:base+'/unknown',size:0,originalIndex:73,engine,replacesTerminal:{originalIndex:old.originalIndex,url:old.url,targetDir:old.targetDir,liveToken:old.liveToken,status:old.status}}]);assert.equal(result.completed,1);
  const h=await call('get-transfers-history'),disk=JSON.parse(fs.readFileSync(path.join(process.env.BIODL_LITE_DATA_DIR,'transfers.json'),'utf8'));
  for(const row of [h.completed.find(x=>x.originalIndex===73),disk.completed.find(x=>x.originalIndex===73)]){assert.equal(row.size,body.length);assert.equal(row.receivedBytes,body.length);assert.equal(row.totalBytes,body.length);assert.notEqual(row.verification.status,'verified');}
  assert.deepEqual(fs.readFileSync(path.join(dest,'unknown.bin')),body);console.log('COMPLETED_BYTES',body.length,'SHA256',crypto.createHash('sha256').update(fs.readFileSync(path.join(dest,'unknown.bin'))).digest('hex'),'ENGINE',engine);assert.equal(h.failed.some(x=>x.originalIndex===72),false);
 });
 assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'utf8'),'');console.log('EXTERNAL_NETWORK_ATTEMPTS 0');process.exitCode=failures?1:0;
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{for(const fn of main.headlessListeners['cancel-all-downloads-signal']||[])fn(owner);held.forEach(fn=>fn());await Promise.allSettled([...batches]);runtime?.dispose();server.closeAllConnections();await new Promise(r=>server.close(r));clearTimeout(watchdog);const resolved=fs.realpathSync(temp);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-progress-history-'));fs.rmSync(resolved,{recursive:true,force:true});console.log('TEMP_CLEANED');});
