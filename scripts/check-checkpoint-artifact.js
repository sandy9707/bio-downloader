'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');const {resolveCheckpointArtifact}=require('../src/main/checkpoint-artifact');
(async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-checkpoint-artifact-'));
 try{
  const file='fastq-checkpoint-fixture',filename=path.join(root,file),bytes=Buffer.from('fixture-not-an-executable');await fs.writeFile(filename,bytes,{mode:0o700});
  const entry={file,size:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')},manifest={artifacts:{'darwin-arm64':entry}};
  assert.equal(await resolveCheckpointArtifact({root,manifest,platform:'darwin',arch:'arm64'}),filename);assert.equal(await resolveCheckpointArtifact({root,manifest,platform:'linux',arch:'x64'}),null);
  for(const changed of [{file:'../escape'},{sha256:'0'.repeat(64)},{size:bytes.length+1}])await assert.rejects(resolveCheckpointArtifact({root,manifest:{artifacts:{'darwin-arm64':{...entry,...changed}}},platform:'darwin',arch:'arm64'}));
  await fs.chmod(filename,0o600);await assert.rejects(resolveCheckpointArtifact({root,manifest,platform:'darwin',arch:'arm64'}),/不可执行/);await fs.chmod(filename,0o700);
  const link='fastq-checkpoint-link';await fs.symlink(filename,path.join(root,link));await assert.rejects(resolveCheckpointArtifact({root,manifest:{artifacts:{'darwin-arm64':{...entry,file:link}}},platform:'darwin',arch:'arm64'}),/文件无效/);
  const realOpen=fs.open;let allocated=0;
  fs.open=async(...args)=>{const handle=await realOpen(...args),realRead=handle.read.bind(handle);let grew=false;handle.read=async(buffer,...rest)=>{allocated=Math.max(allocated,buffer.length);if(!grew){grew=true;await fs.appendFile(filename,Buffer.alloc(1024*1024));}return realRead(buffer,...rest);};return handle;};
  try{await assert.rejects(resolveCheckpointArtifact({root,manifest,platform:'darwin',arch:'arm64'}),/摘要不符/);assert.equal(allocated,bytes.length+1,'bounded allocation independent of concurrent growth');}finally{fs.open=realOpen;}
  console.log('CHECKPOINT_ARTIFACT_OK: platform-specific missing returns unavailable, exact bounded manifest/hash/size/mode, traversal and symlink rejection (fixture only, not distributed helper)');
 }finally{const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-checkpoint-artifact-'));await fs.rm(resolved,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
