'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto'),zlib=require('node:zlib');
const {spawnSync}=require('node:child_process');
const {resolveCheckpointArtifact}=require('../src/main/checkpoint-artifact');
const {scanWithCheckpoints}=require('../src/main/fastq-checkpoint-bridge');
const {CHECKPOINT_PROTOCOL_VERSION,CHECKPOINT_REQUIRED_CAPABILITIES}=require('../src/main/checkpoint-resources');
async function buildCheckpointHelper(output){
 if(!['darwin','linux'].includes(process.platform)||!['arm64','x64'].includes(process.arch))throw Error('当前平台检查点构建尚未适配');
 if(typeof output!=='string'||!path.isAbsolute(output))throw Error('必须明确提供绝对路径新输出目录');
 // Nonrecursive mkdir is the no-overwrite gate, before compiler execution.
 await fs.mkdir(output,{mode:0o700});
 const key=process.platform+'-'+process.arch,file='fastq-checkpoint-'+key,filename=path.join(output,file);
 const sourceBytes=await fs.readFile(path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c'));
 const source=path.join(output,'source.c');
 await fs.writeFile(source,sourceBytes,{flag:'wx',mode:0o400});
 const compiled=spawnSync('cc',['-std=c11','-O2','-Wall','-Wextra','-Werror',source,'-lz','-o',filename],{encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
 if(compiled.error||compiled.status!==0)throw Error('检查点编译失败；保留输出目录供检查：'+(compiled.error?.code||compiled.status));
 if(!(await fs.readFile(source)).equals(sourceBytes))throw Error('检查点编译源码快照已变化');
 const binary=await fs.readFile(filename);const manifest={formatVersion:1,sourceSha256:crypto.createHash('sha256').update(sourceBytes).digest('hex'),artifacts:{[key]:{file,size:binary.length,sha256:crypto.createHash('sha256').update(binary).digest('hex')}}};
 const executable=await resolveCheckpointArtifact({root:output,manifest});
 const fixture=path.join(output,'smoke.fastq.gz');
 await fs.writeFile(fixture,zlib.gzipSync(Buffer.from('@build-smoke\nACGT\n+\nIIII\n')),{flag:'wx',mode:0o600});
 const result=await scanWithCheckpoints({binary:executable,filename:fixture,maxDurationMs:10000,onCandidate:async()=>{throw Error('构件冒烟样本不应需要修补');}});
 if(result.records!==1)throw Error('检查点构件冒烟失败');
 manifest.protocolVersion=CHECKPOINT_PROTOCOL_VERSION;
 manifest.capabilities=[...CHECKPOINT_REQUIRED_CAPABILITIES];
 // Publish manifest only after successful controlled scan. Keep smoke input as
 // local build evidence, avoiding cleanup that could target substituted paths.
 await fs.writeFile(path.join(output,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
 return {platform:key,file,sha256:manifest.artifacts[key].sha256,smokeRecords:result.records};
}
if(require.main===module){
 if(process.argv.length!==3){console.error('Usage: node scripts/build-checkpoint-helper.js /absolute/new/output');process.exitCode=1;}
 else buildCheckpointHelper(process.argv[2]).then(value=>console.log('CHECKPOINT_LOCAL_BUILD_OK',JSON.stringify(value))).catch(error=>{console.error(error.message);process.exitCode=1;});
}
module.exports={buildCheckpointHelper};
