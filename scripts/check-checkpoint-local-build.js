'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {buildCheckpointHelper}=require('./build-checkpoint-helper');const {resolveCheckpointArtifact}=require('../src/main/checkpoint-artifact');
(async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-local-helper-build-'));
 try{
  const {loadCheckpointResources}=require('../src/main/checkpoint-resources');
  const key=process.platform+'-'+process.arch,legacyBin=path.join(root,'legacy-bin'),legacyRoot=path.join(legacyBin,'checkpoint');await fs.mkdir(legacyRoot,{recursive:true});
  const sentinel=path.join(root,'spawn-sentinel'),legacyFile='fastq-checkpoint-legacy',legacyBytes=Buffer.from('#!'+process.execPath+'\nrequire("node:fs").writeFileSync('+JSON.stringify(sentinel)+',"spawned");\n');
  await fs.writeFile(path.join(legacyRoot,legacyFile),legacyBytes,{mode:0o700});
  const legacyManifest={formatVersion:1,sourceSha256:'a'.repeat(64),artifacts:{[key]:{file:legacyFile,size:legacyBytes.length,sha256:require('node:crypto').createHash('sha256').update(legacyBytes).digest('hex')}}};
  // Integrity alone accepts this self-consistent executable; the normal
  // loader-to-bridge path must reject it before the spawn sentinel can run.
  assert.equal(await resolveCheckpointArtifact({root:legacyRoot,manifest:legacyManifest}),path.join(legacyRoot,legacyFile));
  async function incompatible(manifest){
   await fs.writeFile(path.join(legacyRoot,'manifest.json'),JSON.stringify(manifest));
   await assert.rejects(async()=>{const binary=await loadCheckpointResources(legacyBin);await require('../src/main/fastq-checkpoint-bridge').scanWithCheckpoints({binary,filename:path.join(root,'unused.gz'),maxDurationMs:1000,onCandidate:async()=>{}});},{code:'CHECKPOINT_PROTOCOL_INCOMPATIBLE'});
   await assert.rejects(fs.lstat(sentinel),{code:'ENOENT'});
  }
  await incompatible(legacyManifest);
  const compatible={...legacyManifest,protocolVersion:2,capabilities:['host-max-output','cumulative-output-bytes-including-replay']};
  for(const protocolVersion of [undefined,1,3,'2',null])await incompatible({...compatible,protocolVersion});
  for(const capabilities of [undefined,[],['host-max-output'],['cumulative-output-bytes-including-replay'],'host-max-output'])await incompatible({...compatible,capabilities});
  await fs.writeFile(path.join(legacyRoot,'manifest.json'),JSON.stringify({...legacyManifest,artifacts:{}}));assert.equal(await loadCheckpointResources(legacyBin),null,'missing current platform retains unavailable policy even for legacy metadata');
  const output=path.join(root,'checkpoint'),result=await buildCheckpointHelper(output);assert.equal(result.smokeRecords,1);
  const manifest=JSON.parse(await fs.readFile(path.join(output,'manifest.json'),'utf8'));assert.equal(manifest.formatVersion,1);assert.equal(manifest.protocolVersion,2);assert.deepEqual(manifest.capabilities,['host-max-output','cumulative-output-bytes-including-replay']);assert.equal(manifest.sourceSha256.length,64);assert.equal(path.basename(await resolveCheckpointArtifact({root:output,manifest})),result.file);
  const snapshot=await fs.readFile(path.join(output,'source.c'));assert.equal(require('node:crypto').createHash('sha256').update(snapshot).digest('hex'),manifest.sourceSha256);assert.deepEqual(snapshot,await fs.readFile(path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c')));
  const before=await fs.readFile(path.join(output,'manifest.json'));await assert.rejects(buildCheckpointHelper(output),{code:'EEXIST'});assert.deepEqual(await fs.readFile(path.join(output,'manifest.json')),before);
  await assert.rejects(buildCheckpointHelper('relative-directory'),/绝对路径/);
  assert.equal(await loadCheckpointResources(root),path.join(output,result.file));assert.equal(await loadCheckpointResources(path.join(root,'absent')),null);
  const rebuiltMetadata={...manifest,sourceSha256:'b'.repeat(64),capabilities:[...manifest.capabilities,'future-optional-capability']};await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(rebuiltMetadata));assert.equal(await loadCheckpointResources(root),path.join(output,result.file),'source digest is evidence, not a current-source lock; extra capabilities remain compatible');await fs.writeFile(path.join(output,'manifest.json'),before);
  const incompleteBin=path.join(root,'incomplete-bin');await fs.mkdir(path.join(incompleteBin,'checkpoint'),{recursive:true});await assert.rejects(loadCheckpointResources(incompleteBin),/清单缺失/);
  const linkedBin=path.join(root,'linked-bin');await fs.mkdir(linkedBin);await fs.symlink(output,path.join(linkedBin,'checkpoint'));await assert.rejects(loadCheckpointResources(linkedBin),/目录无效/);
  await fs.writeFile(path.join(output,'manifest.json'),'{corrupt');await assert.rejects(loadCheckpointResources(root));
  await fs.writeFile(path.join(output,'manifest.json'),before);const changed=JSON.parse(before);changed.artifacts[process.platform+'-'+process.arch].sha256='0'.repeat(64);await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(changed));await assert.rejects(loadCheckpointResources(root),/摘要不符/);
  console.log('CHECKPOINT_LOCAL_BUILD_TEST_OK: real current-platform compiler, controlled smoke before manifest, source digest, existing directory unchanged; no product packaging');
 }finally{const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-local-helper-build-'));await fs.rm(resolved,{recursive:true,force:true});await assert.rejects(fs.lstat(resolved),{code:'ENOENT'});console.log('CHECKPOINT_LOCAL_BUILD_CLEANUP_OK');}
})().catch(error=>{console.error(error);process.exitCode=1;});
