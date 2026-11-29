'use strict';
const fs=require('node:fs/promises'),{constants}=require('node:fs');
const keys=['dev','ino','size','mtimeMs','ctimeMs'];
async function openTailSource(filename,identity){
 if(!constants.O_NONBLOCK||!constants.O_NOFOLLOW)throw Object.assign(Error('本平台尚无安全短文件诊断打开实现'),{code:'TAIL_OPEN_UNSUPPORTED'});
 const handle=await fs.open(filename,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
 try{const stat=await handle.stat();if(!stat.isFile()||keys.some(key=>stat[key]!==identity[key]))throw Object.assign(Error('源文件打开时身份变化'),{code:'FASTQ_SOURCE_CHANGED'});return handle;}
 catch(error){try{await handle.close();}catch(cleanup){error.cleanupErrors=[...(error.cleanupErrors||[]),cleanup];}throw error;}
}
module.exports={openTailSource};
