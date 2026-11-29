'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
if(process.argv[2]==='child'){
 const filename=process.argv[3],open=fs.open;
 fs.open=async function(file,...args){const h=await open.call(this,file,...args);if(file===filename&&args[0]==='r+'){
  const write=h.write.bind(h);h.write=async(...a)=>{const result=await write(a[0],a[1],2,a[3]);await h.sync();setInterval(()=>{},1000);process.send({phase:'partial-written',written:result.bytesWritten});await new Promise(()=>{});};
 }return h;};
 require('../src/main/fastq-repair-patch').applyRepairPatch({filename,sourceUrl:'https://ftp.sra.ebi.ac.uk/a',expected:{start:4,end:8,size:12,etag:'"v1"',maxBytes:4},response:{status:206,headers:{etag:'"v1"','content-range':'bytes 4-7/12'},data:Buffer.from('EFGH')}}).catch(error=>{console.error(error);process.exit(1);});
}else{
 (async()=>{
  const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-kill-'));let child;
  try{
   const filename=path.join(temp,'reads.gz');await fs.writeFile(filename,'abcdefghijkl');
   child=require('node:child_process').fork(__filename,['child',filename],{stdio:['ignore','pipe','pipe','ipc']});
   let errors='';child.stderr.on('data',chunk=>{errors+=chunk;});
   await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill('SIGKILL');reject(Error('child checkpoint timed out: '+errors));},10000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',(code,signal)=>{clearTimeout(timer);reject(Error(`premature child exit ${code}/${signal}: ${errors}`));});
    child.once('message',message=>{clearTimeout(timer);try{assert.equal(message.phase,'partial-written');assert.equal(message.written,2);resolve();}catch(error){reject(error);}});
   });
   const folders=(await fs.readdir(temp)).filter(name=>name.startsWith('.biodl-repair-'));assert.equal(folders.length,1);
   const directory=path.join(temp,folders[0]);
   assert.equal(JSON.parse(await fs.readFile(path.join(directory,'prepared.json'),'utf8')).state,'prepared');
   assert.equal(await fs.readFile(path.join(directory,'original.bin'),'utf8'),'efgh');
   assert.equal(await fs.readFile(filename,'utf8'),'abcdEFghijkl');
   const exited=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));child.kill('SIGKILL');
   const result=await exited;assert.equal(result.signal,'SIGKILL');
   const info=await require('../src/main/fastq-repair-recovery').inspectRepairTransaction(filename,directory);
   assert.equal(info.action,'recovery-required');assert.equal(info.bytes,'mixed-or-unknown');
   assert.equal(await fs.readFile(path.join(directory,'replacement.bin'),'utf8'),'EFGH');
   assert.equal(await fs.readFile(filename,'utf8'),'abcdEFghijkl','inspection must not silently overwrite interrupted bytes');
   const {restoreRepairTransaction}=require('../src/main/fastq-repair-recovery');
   const lock=filename+'.lock';assert.equal(path.dirname(lock),temp);assert.equal((await fs.lstat(lock)).isDirectory(),true);
   console.log('FIXTURE_LOCK_AGE_MS',Date.now()-(await fs.stat(lock)).mtimeMs);
   await assert.rejects(restoreRepairTransaction(filename,directory),{code:'ELOCKED'},'fresh abandoned lock must not be force-deleted');
   const stale=new Date(Date.now()-120000);await fs.utimes(lock,stale,stale);
   assert.equal((await restoreRepairTransaction(filename,directory)).status,'restored-original');
   assert.equal(await fs.readFile(filename,'utf8'),'abcdefghijkl');
   assert.equal((await require('../src/main/fastq-repair-recovery').inspectRepairTransaction(filename,directory)).action,'original-intact');
   console.log('FASTQ_REPAIR_KILL_STALE_LOCK_RESTORE_OK: fresh lock rejected, expired fixture lock reclaimed by proper-lockfile, original bytes restored');
   console.log('FASTQ_REPAIR_REAL_KILL_OK: synced half-write child SIGKILL leaves durable prepared/original/replacement evidence; mixed bytes detected without writes (not power-loss test)');
  }finally{
   if(child&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await exited;}
   const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-kill-'));await fs.rm(absolute,{recursive:true,force:true});
  }
 })().catch(error=>{console.error(error);process.exitCode=1;});
}
