'use strict';
require('./hra-test-network-guard.cjs');
const assert = require('node:assert/strict');
const { createHraProbe } = require('../src/main/hra-probe');
const accession='HRA006275', run='HRR1476867';
const files=['a.fq.gz','b.fq.gz'].map(name=>({run,name,fileKey:`${run}/${name}`,httpsUrl:`https://download.cncb.ac.cn/gsa-human/${accession}/${run}/${name}`,ftpUrl:`ftp://download.big.ac.cn/gsa-human/${accession}/${run}/${name}`}));
const input=(file=files[0],protocol='https',checkId='c')=>({accession,fileKeys:[file.fileKey],protocol,checkId});
const publish=p=>p.begin(accession)({accession,access:'open',files});
(async()=>{
 const {fileUrl}=require('../src/main/hra-project');
 for(const name of ['bad%0d%0aRETR x','bad%00name','bad\r\nname','bad\u007fname'])assert.equal(fileUrl(`ftp://download.big.ac.cn/gsa-human/${accession}/${run}/${name}`,accession,run,name),null);
 let calls=[]; const p=createHraProbe({https:async(url,o)=>{calls.push([url,o]);return {status:200,headers:{'content-length':'12'}};},ftp:async(url,o)=>{calls.push([url,o]);return {status:200,headers:{'content-length':'13'}};}}); publish(p);
 assert.equal(calls.length,0);
 const a=await p.check(input()); assert.equal(a[0].state,'available');assert.equal(a[0].size,12);assert(Number.isFinite(a[0].responseMs));assert(!('md5' in a[0]));
 assert.equal((await p.check(input(files[0],'ftp')))[0].size,13);assert.equal(calls.length,2);
 assert.equal((await p.check({...input(),fileKeys:['evil'],url:'https://evil.invalid'}))[0].state,'unavailable');assert.equal(calls.length,2);
 for(const status of [401,403,429,503]){let n=0;const x=createHraProbe({https:async()=>{n++;return {status};},ftp:async()=>{n++;return {status:200};}});publish(x);const b=await x.check({...input(),fileKeys:files.map(f=>f.fileKey)});assert(b.every(r=>r.providerBlocked));assert.equal(n,1);assert.equal((await x.check(input(files[1],'ftp')))[0].state,'blocked');assert.equal(n,1);publish(x);await x.check(input());assert.equal(n,2);}
 let release;const stale=createHraProbe({https:()=>new Promise(r=>{release=r;})});publish(stale);const old=stale.check(input());await new Promise(setImmediate);publish(stale);release({status:403});await assert.rejects(old);const fresh=stale.check(input());await new Promise(setImmediate);release({status:200,headers:{}});assert.equal((await fresh)[0].state,'available');
 let signal;const cancel=createHraProbe({https:(_u,o)=>{signal=o.signal;return new Promise(()=>{});},timeoutMs:30});publish(cancel);const pending=cancel.check(input());await new Promise(setImmediate);assert(cancel.cancel('c'));await assert.rejects(pending);assert(signal.aborted);
 const timeout=createHraProbe({https:()=>new Promise(()=>{}),timeoutMs:10});publish(timeout);assert.equal((await timeout.check(input()))[0].code,'HRA_PROBE_TIMEOUT');
 for(const code of ['HRA_DENIED','HRA_RATE_LIMITED','HRA_VERIFICATION_REQUIRED']){
  let metadata=0, heads=0;const lazy=createHraProbe({resolveRun:async()=>{metadata++;throw Object.assign(Error('refused'),{code,providerBlocked:true});},https:async()=>{heads++;return {status:200};}});
  lazy.begin(accession)({accession,access:'open',files:files.map(f=>({...f,httpsUrl:null,ftpUrl:null,needsSourceResolution:true}))});
  const r=await lazy.check({...input(),fileKeys:files.map(f=>f.fileKey)});assert(r.every(x=>x.providerBlocked));assert.equal(metadata,1);assert.equal(heads,0);assert.equal((await lazy.check(input(files[0],'ftp')))[0].state,'blocked');assert.equal(metadata,1);
 }
 let unlock, queuedCalls=0;
 const queue=createHraProbe({https:()=>{queuedCalls++;return new Promise(r=>{unlock=r;});}});publish(queue);
 const first=queue.check(input(files[0],'https','active'));await new Promise(setImmediate);
 const queued=queue.check(input(files[1],'https','queued'));assert(queue.cancel('queued'));await assert.rejects(queued);assert.equal(queuedCalls,1);
 unlock({status:200,headers:{}});await first;await new Promise(setImmediate);assert.equal(queuedCalls,1);
 // Exercise the production FTP control adapter with an in-memory socket: no data
 // connection or file body, and abort/timeout must destroy the actual socket.
 const net=require('node:net'), original=net.createConnection, {EventEmitter}=require('node:events');
 const sockets=[];net.createConnection=()=>{const s=new EventEmitter();s.commands=[];s.write=x=>s.commands.push(x);s.destroy=()=>{s.destroyed=true;};s.setTimeout=(_ms,fn)=>{s.expire=fn;};sockets.push(s);return s;};
 try{
  const {ftpSize}=require('../src/main/hra-probe'), c=new AbortController();
  const f=ftpSize(files[0].ftpUrl,{signal:c.signal,timeout:10}), s=sockets.at(-1);
  for(const line of ['220 ready','331 anonymous','230 ok','200 binary','213 123'])s.emit('data',Buffer.from(line+'\r\n'));
  assert.equal((await f).headers['content-length'],'123');assert(s.destroyed);assert(s.commands.every(x=>!/RETR|PASV|LIST/.test(x)));assert(s.commands.at(-1).startsWith('SIZE '));
  const c2=new AbortController(), f2=ftpSize(files[0].ftpUrl,{signal:c2.signal,timeout:10});c2.abort();await assert.rejects(f2);assert(sockets.at(-1).destroyed);
  const f3=ftpSize(files[0].ftpUrl,{signal:new AbortController().signal,timeout:10});sockets.at(-1).expire();await assert.rejects(f3,{code:'HRA_PROBE_TIMEOUT'});assert(sockets.at(-1).destroyed);
 }finally{net.createConnection=original;}
 console.log('HRA probe contracts passed: two protocols, whitelist, generation, cancellation, timeout, provider latch, production FTP control socket close');
})().catch(e=>{console.error(e);process.exitCode=1;});
