'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),{spawnSync}=require('node:child_process');
const {openTailSource}=require('../src/main/fastq-tail-open');
(async()=>{const root=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-tail-open-'));try{
 const file=path.join(root,'source'),saved=path.join(root,'saved');await fs.writeFile(file,'prefix');const identity=await fs.lstat(file);const handle=await openTailSource(file,identity);await handle.close();await fs.rename(file,saved);
 const fifo=spawnSync('mkfifo',[file],{encoding:'utf8',timeout:1000});assert.ifError(fifo.error);assert.equal(fifo.status,0,fifo.stderr);
 await assert.rejects(openTailSource(file,identity),{code:'FASTQ_SOURCE_CHANGED'});
 const link=path.join(root,'link');await fs.symlink(saved,link);await assert.rejects(openTailSource(link,identity),error=>['ELOOP','EMLINK'].includes(error.code));
 console.log('FASTQ_TAIL_OPEN_OK: real FIFO replacement opens nonblocking then rejected, symlink not followed, original regular handle accepted; local POSIX only');
 }finally{const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-tail-open-'));await fs.rm(resolved,{recursive:true,force:true});}})().catch(error=>{console.error(error);process.exitCode=1;});
