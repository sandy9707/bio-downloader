'use strict';
// Offline, explicit input/output only. Never import the production server/config.
const fs=require('node:fs/promises'),path=require('node:path');
const {previewMembershipMigration}=require('../src/main/membership-preview');
async function run(argv){
 const gift=argv[0]==='--gift-proposal';if(gift)argv=argv.slice(1);
 if(argv.length!==2||argv.some(arg=>arg.startsWith('--')))throw Error('用法: node scripts/membership-preview.js [--gift-proposal] <输入.json> <新预览.json>');
 const input=path.resolve(argv[0]),output=path.resolve(argv[1]);
 const stat=await fs.lstat(input);
 if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024)throw Error('输入必须为不超过16MiB的普通JSON文件，不接受符号链接');
 // Bound the actual descriptor read too; lstat size alone is subject to changes.
 const handle=await fs.open(input,'r');let value;
 try{
  const actual=await handle.stat();if(actual.dev!==stat.dev||actual.ino!==stat.ino)throw Error('读取前输入身份变化');
  const bytes=Buffer.alloc(16*1024*1024+1);let n=0;
  while(n<bytes.length){const part=await handle.read(bytes,n,bytes.length-n,n);if(!part.bytesRead)break;n+=part.bytesRead;}
  const after=await handle.stat();if(n>16*1024*1024||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs)throw Error('输入过大或读取期间发生变化');
  value=JSON.parse(bytes.subarray(0,n).toString('utf8'));
 }finally{await handle.close();}
 const result=gift?require('../src/main/legacy-gift-preview').previewLegacyGifts(value):previewMembershipMigration(value);
 // Publish complete bytes only. link is atomic non-replacement; unsupported
 // filesystems fail closed rather than using an overwriting rename fallback.
 const temporary=path.join(path.dirname(output),'.membership-preview-'+require('node:crypto').randomUUID()+'.tmp');
 let owned=false,primaryError;
 try{
  const dest=await fs.open(temporary,'wx',0o600);owned=true;
  try{await dest.writeFile(JSON.stringify(result,null,2)+'\n');await dest.sync();}finally{await dest.close();}
  await fs.link(temporary,output);
 }catch(error){primaryError=error;throw error;}
 finally{
  if(owned){
   const absolute=path.resolve(temporary);
   if(path.dirname(absolute)!==path.dirname(output)||!/^\.membership-preview-[0-9a-f-]{36}\.tmp$/.test(path.basename(absolute)))throw Error('临时预览路径校验失败');
   try{await fs.unlink(absolute);}catch(error){if(primaryError)primaryError.cleanupError=error;else throw error;}
  }
 }
 const counts={};for(const row of result.rows){const kind=gift?row.proposedKind:row.kind;counts[kind]=(counts[kind]||0)+1;}
 // No account/order IDs, amounts, paths or input payload on stdout.
 console.log(JSON.stringify({mode:gift?'gift-proposal-only':'preview-only',accounts:result.rows.length,counts}));
}
if(require.main===module)run(process.argv.slice(2)).catch(error=>{
 // Error details may include customer identifiers/path names. Do not echo them.
 console.error(JSON.stringify({error:'会员预览未完成，原输入与已有输出不覆盖',code:error.code||'PREVIEW_FAILED'}));process.exitCode=1;
});
module.exports={run};
