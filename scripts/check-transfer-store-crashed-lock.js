'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{fork}=require('node:child_process');
const {createTransfersStore}=require('../src/main/transfers-store');
if(process.argv[2]==='--hold'){
 require('proper-lockfile').lockSync(process.argv[3],{realpath:false,retries:0,stale:30000});process.send({locked:true});setInterval(()=>{},1000);
}else (async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-crashed-store-lock-'));let child,timer;
 try{
  const filename=path.join(root,'transfers.json'),store=createTransfersStore(filename),initial=store.save({active:[{name:'original'}]});const original=fs.readFileSync(filename);
  child=fork(__filename,['--hold',filename],{stdio:['ignore','ignore','pipe','ipc']});let errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
  await new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(Error('lock child timeout')),10000);child.once('error',reject);child.once('exit',code=>reject(Error('lock child exited early '+code+' '+errors)));child.once('message',message=>message.locked?resolve():reject(Error('unexpected child response')));});clearTimeout(timer);
  const stopped=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));child.kill('SIGKILL');assert.equal((await stopped).signal,'SIGKILL');assert(fs.existsSync(filename+'.lock'));
  assert.throws(()=>store.save({active:[{name:'too-early'}]},{expectedRevision:initial.revision}),{code:'TRANSFER_HISTORY_CONFLICT'});assert.deepEqual(fs.readFileSync(filename),original);
  // Only age this isolated dead child's lock; do not touch a live lease.
  const past=new Date(Date.now()-60000);fs.utimesSync(filename+'.lock',past,past);
  const saved=store.save({active:[{name:'after-expiry'}]},{expectedRevision:initial.revision});assert.equal(store.read().revision,saved.revision);assert.equal(store.read().active[0].name,'after-expiry');assert(!fs.existsSync(filename+'.lock'));
  const beforeStale=fs.readFileSync(filename);assert.throws(()=>store.save({active:[]},{expectedRevision:initial.revision}),{code:'TRANSFER_HISTORY_CONFLICT'});assert.deepEqual(fs.readFileSync(filename),beforeStale);assert(!fs.existsSync(filename+'.lock'));
  console.log('TRANSFER_STORE_CRASHED_LEASE_OK: actual holder SIGKILL leaves lease, fresh lease blocks writes, aged dead lease reclaimed and stale revision still rejected; expiry simulated not wall-clock wait or live long-transaction proof');
 }finally{clearTimeout(timer);if(child&&child.exitCode===null&&child.signalCode===null){const stopped=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await stopped;}const resolved=fs.realpathSync(root);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-crashed-store-lock-'));fs.rmSync(resolved,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
