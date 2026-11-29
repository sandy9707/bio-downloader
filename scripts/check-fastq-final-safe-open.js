'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),zlib=require('node:zlib'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process');
(async()=>{
 if(process.argv[2]==='--child'){
  const filename=process.argv[3],cut=+process.argv[4],bytes=await fs.readFile(filename),originalOpen=fs.open;let opens=0,replaced=false;
  fs.open=async function(file,...args){if(file===filename&&++opens===cut){const saved=filename+'.saved';assert.equal(path.dirname(saved),path.dirname(filename));await fs.rename(filename,saved);const fifo=spawnSync('mkfifo',[filename],{encoding:'utf8',timeout:1000});assert.ifError(fifo.error);assert.equal(fifo.status,0,fifo.stderr);replaced=true;}return originalOpen.call(fs,file,...args);};
  try{await assert.rejects(require('../src/main/fastq-repair-final').verifyRepairedFastq(filename,{expectedSize:bytes.length,expectedMd5:crypto.createHash('md5').update(bytes).digest('hex')},{safeOpen:true}),error=>{assert.equal(error.code,'FASTQ_SOURCE_CHANGED');return true;});assert(replaced);assert.equal(opens,cut);console.log('FINAL_FIFO_CUT_OK '+cut);}finally{fs.open=originalOpen;}
  return;
 }
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-final-safe-open-'));
 try{
  for(const cut of [1,2,3]){const filename=path.join(root,'cut-'+cut+'.gz');await fs.writeFile(filename,zlib.gzipSync('@r\nACGT\n+\n!!!!\n'));const result=spawnSync(process.execPath,[__filename,'--child',filename,String(cut)],{encoding:'utf8',timeout:5000});assert.ifError(result.error);assert.equal(result.status,0,result.stderr);assert.match(result.stdout,new RegExp('FINAL_FIFO_CUT_OK '+cut));}
  console.log('FASTQ_FINAL_SAFE_OPEN_OK: actual FIFO replacement at gzip-header/MD5/decoder opens rejected in bounded separate processes; local POSIX only, not hostile parent-directory proof');
 }finally{const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-final-safe-open-'));await fs.rm(resolved,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
