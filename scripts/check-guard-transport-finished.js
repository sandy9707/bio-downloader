'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),crypto=require('node:crypto');
const {createBioTransferGuard}=require('../src/main/bio-transfer-guard');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-guard-finished-')),bytes=crypto.randomBytes(16384);
const server=http.createServer((req,res)=>{const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);const start=+a,end=+b;res.writeHead(206,{'content-range':`bytes ${start}-${end}/${bytes.length}`,'content-length':end-start+1,etag:'"v1"'});res.end(bytes.subarray(start,end+1));});
(async()=>{let guard;
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const filename=path.join(temp,'reads.gz');fs.writeFileSync(filename,bytes);
  const args={url:`http://127.0.0.1:${server.address().port}/data`,filename,expectedSize:bytes.length,engine:'axel',proxy:false};
  guard=await createBioTransferGuard(args);
  const state=Buffer.alloc(26);state.writeUInt16LE(1);state.writeBigInt64LE(8192n,2);state.writeBigInt64LE(8192n,10);state.writeBigInt64LE(BigInt(bytes.length),18);
  fs.writeFileSync(filename+'.st',state);await guard.checkpoint();
  const statePath=filename+'.st';assert.equal(path.dirname(statePath),temp);fs.unlinkSync(statePath);
  await guard.transportFinished();await guard.close();guard=null;
  const saved=JSON.parse(fs.readFileSync(filename+'.biodl.json','utf8'));assert.equal(saved.transportFinished,true);assert.equal(saved.completed,false);assert.equal(saved.resume,undefined);
  guard=await createBioTransferGuard(args);assert.equal(fs.existsSync(statePath),false,'ended transfer must not resurrect old checkpoint');await guard.close();guard=null;
  console.log('GUARD_TRANSPORT_FINISHED_OK: actual checkpoint retained until explicit transport success, then retired without marking content verified; restart never recreates old state');
 }finally{if(guard)await guard.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));const absolute=fs.realpathSync(temp);assert.equal(path.dirname(absolute),fs.realpathSync(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-guard-finished-'));fs.rmSync(absolute,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
