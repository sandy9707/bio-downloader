'use strict';
// Independent read-only product review. Synthetic identity; loopback only; no GUI.
const fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),crypto=require('crypto'),assert=require('assert/strict');
const repo=path.resolve(__dirname,'../../..');
const guard=path.join(repo,'scripts/check-native-app.js');
require(guard);process.execArgv.push('--require',guard);
const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'biodl-review-ipc-'));
process.env.BIODL_HEADLESS='1';process.env.BIODL_LITE_DATA_DIR=path.join(temp,'profile');
process.env.BIODL_TEST_NETWORK_AUDIT=path.join(temp,'network.log');fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'');
const root='/Applications/BioDownloader Lite.app/Contents/Resources/resources/app';
process.resourcesPath=path.dirname(root);
const main=require(root+'/main.js'),events=[],wakers=new Set();
const owner={sender:{send(c,d){events.push({c,d});wakers.forEach(f=>f());}}};
const call=(c,p)=>main.headlessHandlers[c](owner,p);
const wait=pred=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>{wakers.delete(check);reject(Error('event timeout'));},20000);const check=()=>{if(pred()){clearTimeout(timer);wakers.delete(check);resolve();}};wakers.add(check);check();});
const data=Buffer.alloc(2*1024*1024,82);let hits=0,held=[];
const server=http.createServer((req,res)=>{
 hits++;const match=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
 const start=match?+match[1]:0,end=Math.min(data.length-1,match?.[2]?+match[2]:data.length-1);
 res.writeHead(match?206:200,{'Content-Length':end-start+1,'Accept-Ranges':'bytes','ETag':'"review1"','Content-Type':'application/octet-stream',...(match?{'Content-Range':`bytes ${start}-${end}/${data.length}`}:{})});
 if(req.method==='HEAD')return res.end();
 if(req.url==='/slow'&&end-start>65536){res.write(data.subarray(start,start+32768));held.push(()=>{if(!res.destroyed)res.end(data.subarray(start+32768,end+1));});}
 else res.end(data.subarray(start,end+1));
});
let runtime,batch;
const watchdog=setTimeout(()=>{console.error('TIMEOUT: inspect isolated test process before rerunning');process.exit(2)},90000);
const print=(tag,value)=>console.log(tag,JSON.stringify(value));
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
 // Trusted test-host adapter, not a real account and never a production request.
 runtime=main.installLiteIdentityRuntime({identityBaseUrl:'https://identity.example.invalid/',entitlementEndpoint:'https://identity.example.invalid/lite/status',authorizeSender:e=>e===owner,request:async req=>req.method==='POST'?{status:200,data:{uid:'review-user',token:crypto.randomBytes(24).toString('hex')}}:{status:200,data:{accountId:'review-user',product:'lite',status:'permanent',revision:'review-r1',serverNow:new Date().toISOString(),expiresAt:null,validForMs:300000}}});
 await call('lite-identity-login',{username:'synthetic',password:crypto.randomBytes(24).toString('hex')});
 const dest=path.join(temp,'out');fs.mkdirSync(dest);fs.writeFileSync(path.join(dest,'same.txt'),'WRONG');const before=hits;
 const skip=await call('start-download',{files:[{name:'same.txt',url:base+'/right',size:5,md5:crypto.createHash('md5').update('RIGHT').digest('hex'),originalIndex:100,engine:'native'}],targetDir:dest,maxConcurrent:2});
 print('F1_ACTUAL_IPC',{result:skip,content:fs.readFileSync(path.join(dest,'same.txt'),'utf8'),requests:hits-before});
 const file=(name,id)=>({name:name+'.bin',url:base+'/'+name,size:data.length,originalIndex:id,engine:'native'});
 let settled=false;
 batch=call('start-download',{files:[file('slow',101),file('fast',102),file('queued',103)],targetDir:dest,maxConcurrent:2}).finally(()=>{settled=true});
 await wait(()=>events.some(e=>e.c==='download-status'&&e.d.index===101&&e.d.status==='downloading'));
 print('F3_PAUSE',await call('pause-download',103));
 await wait(()=>events.some(e=>e.c==='download-status'&&e.d.index===103&&e.d.status==='paused'));
 print('F3_BEFORE_RESUME',{settled,fastCompleted:events.some(e=>e.d.index===102&&e.d.status==='completed')});
 print('F3_RESUME',await call('resume-download',103));
 try{await call('start-download',{files:[file('queued',103)],targetDir:dest,maxConcurrent:2});print('F3_RESUBMIT','accepted unexpectedly');}
 catch(e){print('F3_RESUBMIT_ERROR',e.message);}
 print('F4_PAUSE_LIVE',await call('pause-download',101));
 print('F4_START_PROMISE_AFTER_PAUSE',{settled,last:events.filter(e=>e.d.index===101&&e.c==='download-status').at(-1)});
 await call('cancel-download',101);held.forEach(f=>f());
 print('BATCH_FINAL',await batch);print('EXTERNAL_AUDIT',fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT,'utf8'));
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{
 for(const fn of main.headlessListeners['cancel-all-downloads-signal']||[])fn(owner);
 held.forEach(f=>f());if(batch)await batch.catch(()=>{});runtime?.dispose();
 server.closeAllConnections();await new Promise(r=>server.close(r));clearTimeout(watchdog);
 const resolved=fs.realpathSync(temp);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-review-ipc-'));
 fs.rmSync(resolved,{recursive:true});console.log('TEMP_CLEANED');
});
