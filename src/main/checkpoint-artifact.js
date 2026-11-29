'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
// Manifest must be shipped with the application, never read from user settings
// or supplied alongside a user-selected executable. Hashes are build evidence,
// not signatures; this cannot defend against replacement of the application.
async function resolveCheckpointArtifact({root,manifest,platform=process.platform,arch=process.arch}){
 const entry=manifest?.artifacts?.[platform+'-'+arch];
 if(!entry)return null;
 if(!path.isAbsolute(root)||typeof entry.file!=='string'||!/^fastq-checkpoint-[a-z0-9_-]+(?:\.exe)?$/.test(entry.file)||! /^[a-f0-9]{64}$/.test(entry.sha256)||!Number.isSafeInteger(entry.size)||entry.size<1||entry.size>16*1024*1024)throw Error('检查点组件清单无效');
 const filename=path.join(root,entry.file),stat=await fs.lstat(filename);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==entry.size)throw Error('检查点组件文件无效');
 if(platform!=='win32'&&(stat.mode&0o111)===0)throw Error('检查点组件不可执行');
 const handle=await fs.open(filename,'r');
 try{
  const opened=await handle.stat();if(opened.dev!==stat.dev||opened.ino!==stat.ino||opened.size!==stat.size)throw Error('检查点组件已变化');
  // A concurrently growing file must not turn readFile into unbounded memory.
  const bytes=Buffer.alloc(entry.size+1);let received=0;
  while(received<bytes.length){const {bytesRead}=await handle.read(bytes,received,bytes.length-received,received);if(!bytesRead)break;received+=bytesRead;}
  if(received!==entry.size||crypto.createHash('sha256').update(bytes.subarray(0,received)).digest('hex')!==entry.sha256)throw Error('检查点组件摘要不符');
  const after=await fs.lstat(filename);if(!after.isFile()||after.isSymbolicLink()||after.dev!==opened.dev||after.ino!==opened.ino||after.size!==opened.size||after.mtimeMs!==opened.mtimeMs||after.ctimeMs!==opened.ctimeMs)throw Error('检查点组件已变化');
 }finally{await handle.close();}
 // The spawn pathname can still race a hostile application-directory writer.
 return filename;
}
module.exports={resolveCheckpointArtifact};
