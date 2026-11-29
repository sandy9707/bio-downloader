'use strict';
const fs=require('node:fs');
function checkLinuxRuntime(filename){
 const fd=fs.openSync(filename,'r');
 try{
  const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.size<64||(stat.mode&0o111)===0)throw Error('Linux运行时必须为可执行普通文件');
  const header=Buffer.alloc(64);if(fs.readSync(fd,header,0,64,0)!==64)throw Error('Linux运行时头不完整');
  if(header.subarray(0,4).toString('hex')!=='7f454c46'||header[4]!==2||header[5]!==1||header[6]!==1||![0,3].includes(header[7])||header.readUInt16LE(18)!==62||![2,3].includes(header.readUInt16LE(16))||header.readUInt32LE(20)!==1||header.readUInt16LE(52)!==64)throw Error('Linux运行时必须为x64小端ELF可执行程序');
  const phoff=header.readBigUInt64LE(32),phsize=header.readUInt16LE(54),phcount=header.readUInt16LE(56);
  if(phoff<64n||phsize!==56||phcount<1||phoff+BigInt(phsize)*BigInt(phcount)>BigInt(stat.size))throw Error('Linux运行时程序头无效');
  return {dev:stat.dev,ino:stat.ino,size:stat.size};
 }finally{fs.closeSync(fd);}
}
module.exports={checkLinuxRuntime};
