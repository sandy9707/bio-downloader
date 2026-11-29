'use strict';
// Actual child kill + fresh main-process reopen of persisted task metadata.
// Does not prove byte resume, surviving browser reconciliation or power loss.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),{fork}=require('node:child_process');
// This file doubles as a diagnostic-only preload for the original child/worker.
// Match inbound peer ports to outbound local ports; do not infer ownership from UA.
function installOutboundAudit(){

 const {threadId}=require('node:worker_threads');let sequence=0;
 for(const name of ['http','https']){const protocol=require(name),request=protocol.request;protocol.request=function(...args){
  const stack=new Error('crash fixture outbound origin').stack,req=request.apply(this,args),id=`${process.pid}:${threadId}:${++sequence}`;
  const audit=(event,extra={})=>console.log('WEB_CRASH_OUTBOUND',JSON.stringify({event,id,pid:process.pid,threadId,role:process.env.BIODL_CRASH_ROLE,time:new Date().toISOString(),method:req.method,url:req.path,host:req.getHeader('host'),range:req.getHeader('range')||null,stack,...extra}));
  audit('request');req.on('socket',socket=>{const connected=()=>audit('socket-connected',{local:{address:socket.localAddress,port:socket.localPort},peer:{address:socket.remoteAddress,port:socket.remotePort}});if(socket.connecting)socket.once('connect',connected);else connected();});return req;
 };}
}
if(require.main!==module){require('./check-native-app');installOutboundAudit();
 const threads=require('node:worker_threads');if(threads.isMainThread){const Worker=threads.Worker;threads.Worker=class extends Worker{constructor(file,options={}){const execArgv=[...(options.execArgv||process.execArgv)];if(!execArgv.includes(__filename))execArgv.push('--require',__filename);console.log('WEB_CRASH_WORKER',JSON.stringify({pid:process.pid,file,execArgv}));super(file,{...options,execArgv});}};}
 // The child uses this same file as its entry point after --require.
 delete require.cache[__filename];
}else if(process.argv.includes('--reopen')){
 require('./check-native-app');process.env.BIODL_HEADLESS='1';
 (async()=>{const {BiodlServer}=require('../packages/cli/server');const web=new BiodlServer({host:'127.0.0.1',port:0});try{await web.start();const response=await fetch(`http://127.0.0.1:${web.server.address().port}/api/ipc`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:'get-transfers-history'})});assert.equal(response.status,200);const json=await response.json();assert(json.result);process.send({history:json.result,httpReopened:true},()=>{web.stop();process.exit(0);});}catch(error){web.stop();throw error;}})().catch(error=>{console.error(error);process.exit(1);});
}else if(process.argv.includes('--child')){
 require('./check-native-app');process.env.BIODL_HEADLESS='1';
 const main=require('../main');main.callIpcHandler('save-settings',{usageChoice:'accepted'});
 const replacement=process.env.BIODL_CRASH_REPLACEMENT==='1'?{replacesTerminal:JSON.parse(fs.readFileSync(path.join(process.env.BIODL_LITE_DATA_DIR,'transfers.json'),'utf8')).completed[0]}:{};
 (async()=>{const {BiodlServer}=require('../packages/cli/server');const web=new BiodlServer({host:'127.0.0.1',port:0});await web.start();const response=await fetch(`http://127.0.0.1:${web.server.address().port}/api/ipc`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:'start-download',payload:{files:[{name:'active.bin',url:process.env.BIODL_CRASH_FIXTURE_URL,size:262144,engine:'native',originalIndex:901,...replacement}],targetDir:process.env.BIODL_CRASH_TARGET,maxConcurrent:1}})});const result=await response.json();throw Error('gated download unexpectedly returned '+JSON.stringify(result));})().catch(error=>{process.send?.({error:error.message});});
}else (async()=>{
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-web-crash-diagnostic-'));let child,timer,originRequests=0,phase='fixture-start';const requests=[],sockets=new Set();let entered;
  const mark=value=>{phase=value;console.log('WEB_CRASH_PHASE',JSON.stringify({phase,time:new Date().toISOString(),pid:process.pid,childPid:child?.pid,originRequests}));};
  const capture=(processChild,role)=>{console.log('WEB_CRASH_CHILD',JSON.stringify({role,pid:processChild.pid,time:new Date().toISOString()}));processChild.stdout.on('data',chunk=>process.stdout.write(chunk));processChild.stderr.on('data',chunk=>process.stderr.write(chunk));processChild.once('exit',(code,signal)=>console.log('WEB_CRASH_CHILD_EXIT',JSON.stringify({role,pid:processChild.pid,code,signal,time:new Date().toISOString()})));};
 const bodyEntered=new Promise(resolve=>{entered=resolve;});
  const childExecArgv=[...process.execArgv];if(!childExecArgv.includes(__filename))childExecArgv.push('--require',__filename);
 const server=http.createServer((req,res)=>{originRequests++;const observed={count:originRequests,method:req.method,url:req.url,range:req.headers.range||null,userAgent:req.headers['user-agent']||null,peer:{address:req.socket.remoteAddress,port:req.socket.remotePort},local:{address:req.socket.localAddress,port:req.socket.localPort},time:new Date().toISOString(),phase};requests.push(observed);console.log('WEB_CRASH_SOURCE_REQUEST',JSON.stringify(observed));const match=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range||'');if(!match){res.writeHead(200,{'content-length':262144,etag:'"crash"','accept-ranges':'bytes'});res.end();return;}const start=+match[1],end=+match[2];res.writeHead(206,{'content-range':`bytes ${start}-${end}/262144`,'content-length':end-start+1,etag:'"crash"'});if(end===start)res.end(Buffer.from([73]));else{res.flushHeaders();res.write(Buffer.alloc(Math.min(1024,end-start+1),73));entered();}});
 server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const profile=path.join(temp,'profile'),target=path.join(temp,'files');
  if(process.argv.includes('--replacement')){fs.mkdirSync(profile,{recursive:true});require('../src/main/transfers-store').createTransfersStore(path.join(profile,'transfers.json')).save({completed:[{originalIndex:900,name:'old.bin',url:`http://127.0.0.1:${server.address().port}/active`,targetDir:target,status:'completed',liveToken:'old-completed-token'}]});}
  mark('transfer-start');child=fork(__filename,['--child'],{execArgv:childExecArgv,env:{...process.env,BIODL_CRASH_ROLE:'transfer',BIODL_LITE_DATA_DIR:profile,BIODL_CRASH_TARGET:target,BIODL_CRASH_REPLACEMENT:process.argv.includes('--replacement')?'1':'0',BIODL_CRASH_FIXTURE_URL:`http://127.0.0.1:${server.address().port}/active`},stdio:['ignore','pipe','pipe','ipc']});
  capture(child,'transfer');let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk.toString();});
  const early=new Promise((_,reject)=>{child.once('exit',code=>reject(Error('child exited before kill '+code+' '+stderr)));child.on('message',message=>{if(message.error)reject(Error(message.error));});});
  try{await Promise.race([bodyEntered,early,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('actual transfer did not enter body '+stderr)),15000);})]);}finally{clearTimeout(timer);}
  mark('body-entered-kill');const stopped=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));child.kill('SIGKILL');assert.equal((await stopped).signal,'SIGKILL');mark('transfer-killed');
  const historyFile=path.join(profile,'transfers.json'),history=fs.existsSync(historyFile)?JSON.parse(fs.readFileSync(historyFile,'utf8')):{active:[]};
  const durable=history.active?.some(item=>item.originalIndex===901)===true;
  assert.equal(durable,true,'original headless pool must commit active metadata before starting transport');
  const beforeReopenRequests=originRequests,beforeReopenHistory=fs.readFileSync(historyFile);
  mark('fresh-main-reopen');child=fork(__filename,['--reopen'],{execArgv:childExecArgv,env:{...process.env,BIODL_CRASH_ROLE:'reopen',BIODL_LITE_DATA_DIR:profile},stdio:['ignore','pipe','pipe','ipc']});capture(child,'reopen');let reopened,httpReopened=false,reopenErrors='';child.stderr.on('data',chunk=>{reopenErrors+=chunk;});child.on('message',message=>{reopened=message.history;httpReopened=message.httpReopened===true;});
  const reopenedExit=await new Promise((resolve,reject)=>{timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('fresh main reopen timeout'));},10000);child.once('exit',code=>resolve(code));});clearTimeout(timer);assert.equal(reopenedExit,0,reopenErrors);
  mark('fresh-main-exited');console.log('WEB_CRASH_SOURCE_SUMMARY',JSON.stringify({beforeReopenRequests,originRequests,requests}));assert.equal(originRequests,beforeReopenRequests,'restart/history query must not issue source requests');assert.deepEqual(fs.readFileSync(historyFile),beforeReopenHistory,'restart/history query must not rewrite accepted metadata');
  assert.equal(httpReopened,true);const task=reopened.active.find(item=>item.originalIndex===901);assert(task);assert.equal(task.url,`http://127.0.0.1:${server.address().port}/active`);assert.equal(task.targetDir,target);assert.equal(task.engine,'native');assert.equal(task.name,'active.bin');assert.equal(task.live,undefined,'new process must not claim old task is live');assert.equal(reopened.completed.length,0);
  console.log('WEB_CRASH_FRESH_MAIN_REOPEN_OK',JSON.stringify({replacement:process.argv.includes('--replacement'),httpStartRpc:true,actualBodyStarted:true,actualSigkill:true,durableActive:true,freshProcessRead:true,httpRpcRead:true,oldTaskNotLive:true,automaticNetworkResume:false,fullCrashMatrixPassed:false}));
 }finally{clearTimeout(timer);if(child&&child.exitCode===null&&child.signalCode===null){const stopped=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await stopped;}for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve));const resolved=fs.realpathSync(temp);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-web-crash-diagnostic-'));fs.rmSync(resolved,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
