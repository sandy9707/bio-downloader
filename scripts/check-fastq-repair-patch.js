'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {applyRepairPatch}=require('../src/main/fastq-repair-patch');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-repair-patch-'));
 try{
  const filename=path.join(temp,'reads.gz');await fs.writeFile(filename,'abcdefghijkl');
  const args={filename,sourceUrl:'https://ftp.sra.ebi.ac.uk/a',expected:{start:4,end:8,size:12,etag:'"v1"',maxBytes:4},response:{status:206,headers:{etag:'"v1"','content-range':'bytes 4-7/12'},data:Buffer.from('EFGH')}};
  const result=await applyRepairPatch(args);assert.equal(result.status,'patched-unverified');
  assert.equal(await fs.readFile(filename,'utf8'),'abcdEFGHijkl');
  assert.equal(await fs.readFile(path.join(result.backupPath,'original.bin'),'utf8'),'efgh');
  assert.equal(await fs.readFile(path.join(result.backupPath,'replacement.bin'),'utf8'),'EFGH');
  for(const state of ['prepared','patched-unverified'])assert.equal(JSON.parse(await fs.readFile(path.join(result.backupPath,state+'.json'),'utf8')).state,state);
  await fs.writeFile(filename,'abcdefghijkl');
  const originalOpen=fs.open;let injected=false;
  fs.open=async function(file,...rest){const h=await originalOpen.call(this,file,...rest);if(file===filename&&rest[0]==='r+'){
   const write=h.write.bind(h);h.write=async(...a)=>{if(!injected){injected=true;await write(a[0],a[1],2,a[3]);throw Object.assign(Error('fixture partial write'),{code:'EIO'});}return write(...a);};
  }return h;};
  try{await assert.rejects(applyRepairPatch(args),e=>e.code==='EIO'&&e.rollback==='restored'&&Boolean(e.backupPath));}finally{fs.open=originalOpen;}
  assert.equal(await fs.readFile(filename,'utf8'),'abcdefghijkl','partial patch must restore original bytes');
  let checks=0;
  await assert.rejects(applyRepairPatch({...args,checkControl:async()=>{if(++checks===2)throw Object.assign(Error('Cancelled'),{code:'ABORT_ERR'});}}),{code:'ABORT_ERR'});
  assert.equal(await fs.readFile(filename,'utf8'),'abcdefghijkl','cancel after backup must not write');
  const saved=path.join(temp,'original-inode.gz');
  fs.open=async function(file,...rest){const h=await originalOpen.call(this,file,...rest);if(file===filename&&rest[0]==='r+'){
   const sync=h.sync.bind(h);let once=false;h.sync=async()=>{await sync();if(!once){once=true;
    // Verified absolute fixture paths only; emulate external pathname replacement.
    assert.equal(path.dirname(filename),temp);assert.equal(path.dirname(saved),temp);
    await fs.rename(filename,saved);await fs.writeFile(filename,'replacement!');
   }};
  }return h;};
  try{await assert.rejects(applyRepairPatch(args),e=>e.code==='FASTQ_PATCH_IDENTITY_CHANGED'&&e.rollback==='restored');}finally{fs.open=originalOpen;}
  assert.equal(await fs.readFile(filename,'utf8'),'replacement!','replacement path must never be overwritten by rollback');
  assert.equal(await fs.readFile(saved,'utf8'),'abcdefghijkl','original descriptor rollback retains original content');
  assert(!(await fs.readdir(temp)).some(n=>n.endsWith('.lock')));
  console.log('FASTQ_REPAIR_PATCH_OK: locked exact patch, durable original evidence, readback, partial-write rollback; not whole-file verification');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-repair-patch-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
