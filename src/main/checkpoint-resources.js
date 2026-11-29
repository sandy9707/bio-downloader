'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
const {resolveCheckpointArtifact}=require('./checkpoint-artifact');
// Stable helper/host contract, separate from the unchanged manifest schema.
const CHECKPOINT_PROTOCOL_VERSION=2;
const CHECKPOINT_REQUIRED_CAPABILITIES=Object.freeze(['host-max-output','cumulative-output-bytes-including-replay']);
// Host supplies its fixed application BIN_DIR, never a settings/IPC path.
async function loadCheckpointResources(binDir){
 if(typeof binDir!=='string'||!path.isAbsolute(binDir))throw Error('检查点资源根目录无效');
 const root=path.join(binDir,'checkpoint'),filename=path.join(root,'manifest.json');
 let directory;
 try{directory=await fs.lstat(root);}catch(error){if(error.code==='ENOENT')return null;throw error;}
 if(!directory.isDirectory()||directory.isSymbolicLink())throw Error('检查点资源目录无效');
 let stat;
 try{stat=await fs.lstat(filename);}catch(error){if(error.code==='ENOENT')throw Object.assign(Error('已安装检查点资源目录但清单缺失'),{code:'CHECKPOINT_MANIFEST_MISSING'});throw error;}
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size<2||stat.size>65536)throw Error('检查点资源清单文件无效');
 const handle=await fs.open(filename,'r');let manifest;
 try{
  const opened=await handle.stat();if(opened.dev!==stat.dev||opened.ino!==stat.ino||opened.size!==stat.size)throw Error('检查点资源清单已变化');
  const buffer=Buffer.alloc(stat.size+1);let count=0;
  while(count<buffer.length){const {bytesRead}=await handle.read(buffer,count,buffer.length-count,count);if(!bytesRead)break;count+=bytesRead;}
  if(count!==stat.size)throw Error('检查点资源清单已变化');
  manifest=JSON.parse(buffer.subarray(0,count).toString('utf8'));
  const after=await fs.lstat(filename);if(after.isSymbolicLink()||after.dev!==opened.dev||after.ino!==opened.ino||after.size!==opened.size||after.mtimeMs!==opened.mtimeMs||after.ctimeMs!==opened.ctimeMs)throw Error('检查点资源清单已变化');
 }finally{await handle.close();}
 if(manifest?.formatVersion!==1||!manifest.artifacts||typeof manifest.artifacts!=='object'||Array.isArray(manifest.artifacts)||typeof manifest.sourceSha256!=='string'||!/^[a-f0-9]{64}$/.test(manifest.sourceSha256))throw Error('检查点资源清单格式无效');
 // Missing this platform still means unavailable, not an installed old helper.
 // For a present entry, fail explicitly before any executable is returned.
 if(manifest.artifacts[process.platform+'-'+process.arch]&&(manifest.protocolVersion!==CHECKPOINT_PROTOCOL_VERSION||!Array.isArray(manifest.capabilities)||!CHECKPOINT_REQUIRED_CAPABILITIES.every(capability=>manifest.capabilities.includes(capability))))throw Object.assign(Error('检查点组件协议不兼容'),{code:'CHECKPOINT_PROTOCOL_INCOMPATIBLE'});
 const binary=await resolveCheckpointArtifact({root,manifest});
 const afterDirectory=await fs.lstat(root);
 if(!afterDirectory.isDirectory()||afterDirectory.isSymbolicLink()||afterDirectory.dev!==directory.dev||afterDirectory.ino!==directory.ino)throw Error('检查点资源目录已变化');
 return binary;
}
module.exports={loadCheckpointResources,CHECKPOINT_PROTOCOL_VERSION,CHECKPOINT_REQUIRED_CAPABILITIES};
