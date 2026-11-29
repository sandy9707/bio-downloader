'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {verifyFile}=require('../src/main/download-integrity');
(async()=>{const root=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-md5-normalization-'));try{
 const file=path.join(root,'content.bin'),bytes=Buffer.from('content'),digest=crypto.createHash('md5').update(bytes).digest('hex');await fs.writeFile(file,bytes);
 for(const expectedMd5 of [digest,digest.toUpperCase(),' '+digest+' ']){const reference={expectedSize:bytes.length,expectedMd5};const result=await verifyFile(file,reference,{deep:true});assert.equal(result.status,'verified');assert.equal(result.expectedMd5,digest);assert.equal(reference.expectedMd5,expectedMd5,'caller input unchanged');}
 for(const expectedMd5 of ['invalid','0'.repeat(32)])assert.equal((await verifyFile(file,{expectedSize:bytes.length,expectedMd5},{deep:true,computeWithoutReference:true})).status,'mismatch','invalid supplied reference must not become computed/verified');
 assert.equal((await verifyFile(file,{expectedSize:bytes.length,expectedMd5:null},{deep:true,computeWithoutReference:true})).status,'computed');
 console.log('INTEGRITY_MD5_NORMALIZATION_OK: shared verifier accepts canonical/case/space without input mutation; invalid reference remains mismatch, absent remains computed');
 }finally{const resolved=await fs.realpath(root);assert.equal(path.dirname(resolved),await fs.realpath(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-md5-normalization-'));await fs.rm(resolved,{recursive:true,force:true});}})().catch(error=>{console.error(error);process.exitCode=1;});
