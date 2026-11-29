'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib');const {spawnSync}=require('node:child_process');
const {resolveCheckpointArtifact}=require('../src/main/checkpoint-artifact');const {scanWithCheckpoints}=require('../src/main/fastq-checkpoint-bridge');
(async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-artifact-real-'));
 try{
  const file='fastq-checkpoint-'+process.platform+'-'+process.arch,filename=path.join(root,file);
  const build=spawnSync('clang',['-std=c11','-O2','-Wall','-Wextra','-Werror',path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c'),'-lz','-o',filename],{encoding:'utf8'});assert.ifError(build.error);assert.equal(build.status,0,build.stderr);
  const bytes=await fs.readFile(filename),manifest={artifacts:{[process.platform+'-'+process.arch]:{file,size:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')}}};
  const binary=await resolveCheckpointArtifact({root,manifest});const input=path.join(root,'fixture.fastq.gz');await fs.writeFile(input,zlib.gzipSync(Buffer.from('@one\nACGT\n+\nIIII\n')));
  const result=await scanWithCheckpoints({binary,filename:input,onCandidate:async()=>{throw Error('pristine fixture cannot require patch');}});assert.equal(result.records,1);
  const changed=Buffer.from(bytes);changed[changed.length-1]^=1;await fs.writeFile(filename,changed);await assert.rejects(resolveCheckpointArtifact({root,manifest}),/摘要不符/);
  console.log('CHECKPOINT_ARTIFACT_REAL_OK: local C build → platform manifest → verified resolver → controlled original bridge gzip scan, same-size binary tamper rejected before spawn; no packaging');
 }finally{const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-artifact-real-'));await fs.rm(resolved,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
