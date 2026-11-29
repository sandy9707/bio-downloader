'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {verifyFile}=require('../src/main/download-integrity');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-size-diagnosis-'));
 try{
  const filename=path.join(temp,'file.bin');await fs.writeFile(filename,'abcdef');
  for(const [expectedSize,action] of [[12,'diagnose-short-file'],[3,'diagnose-extra-bytes']]){
   await assert.rejects(verifyFile(filename,{expectedSize,gzip:false}),error=>error.code==='FILE_SIZE_MISMATCH'&&error.verification.sizeDiagnosis.action===action&&error.verification.sizeDiagnosis.automaticMutation===false);
   assert.equal(await fs.readFile(filename,'utf8'),'abcdef');
  }
  console.log('INTEGRITY_SIZE_DIAGNOSIS_OK: original verifier exposes short/extra classification and no automatic mutation, bytes preserved');
 }finally{const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-size-diagnosis-'));await fs.rm(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
