'use strict';
// Local-only budget regression: compile outside the worktree, never provision it.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),zlib=require('node:zlib'),crypto=require('node:crypto'),http=require('node:http'),{spawnSync}=require('node:child_process');
const {scanWithCheckpoints}=require('../src/main/fastq-checkpoint-bridge');
const {repairFastqAutomatically}=require('../src/main/fastq-repair-auto');
(async()=>{
 const temp=await fs.mkdtemp(path.join(os.tmpdir(),'biodl-output-budget-'));let server;
 try{
  const binary=path.join(temp,'helper'),build=spawnSync('clang',['-std=c11','-O2','-Wall','-Wextra','-Werror',path.resolve(__dirname,'../src/main/fastq-checkpoint-helper.c'),'-lz','-o',binary],{encoding:'utf8',timeout:60000});assert.equal(build.status,0,build.stderr);
  const raw=Buffer.from(Array.from({length:22000},(_,i)=>`@budget-${i}\nACGTACGT\n+\n!!!!!!!!\n`).join(''));assert(raw.length<=2*1024*1024);
  const good=zlib.gzipSync(raw,{level:0}),filename=path.join(temp,'reads.gz');await fs.writeFile(filename,good);
  const options={binary,filename,onCandidate:async()=>{throw Error('unexpected candidate');}};
  await assert.rejects(scanWithCheckpoints({...options,maxUncompressedBytes:raw.length-1}),{code:'REPAIR_HELPER_FASTQ_RESOURCE_LIMIT'});
  const exact=await scanWithCheckpoints({...options,maxUncompressedBytes:raw.length});assert.equal(exact.outputBytes,raw.length);
  for(const args of [[filename],[filename,'--controlled']]){const result=spawnSync(binary,args,{input:'next\n'.repeat(10),encoding:'utf8',timeout:5000});assert.equal(result.status,0,result.stdout);assert.equal(JSON.parse(result.stdout.trim().split('\n').at(-1)).outputBytes,raw.length);}
  for(const value of ['0','-1','+1','1.0','1e3',' 1','1 ','NaN','Infinity','1099511627777','18446744073709551616','']){const run=spawnSync(binary,[filename,'--controlled',`--max-output=${value}`],{input:'next\n',encoding:'utf8',timeout:5000});assert.equal(run.status,1,value);assert.equal(JSON.parse(run.stdout.trim()).code,'USAGE_MAX_OUTPUT',value);}
  const bad=Buffer.from(good);for(const record of [3000,11000,19000]){const marker=Buffer.from(`@budget-${record}\n`),offset=good.indexOf(marker);assert(offset>0);assert.equal(good.indexOf(marker,offset+1),-1);bad[offset]=33;}
  let ranges=0;server=http.createServer((req,res)=>{if(req.url!=='/reads'){res.writeHead(404);res.end();return;}if(req.method==='HEAD'){res.writeHead(200,{etag:'"budget-v1"','content-length':good.length});res.end();return;}assert.equal(req.headers['if-match'],'"budget-v1"');const match=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);assert(match);const start=+match[1],end=+match[2];ranges++;res.writeHead(206,{etag:'"budget-v1"','content-range':`bytes ${start}-${end}/${good.length}`,'content-length':end-start+1});res.end(good.subarray(start,end+1));});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const reference={expectedSize:good.length,expectedMd5:crypto.createHash('md5').update(good).digest('hex')},auto={filename,checkpointBinary:binary,sourceUrl:`http://127.0.0.1:${server.address().port}/reads`,reference};
  await fs.writeFile(filename,bad);const repaired=await repairFastqAutomatically({...auto,maxUncompressedBytes:2*1024*1024});assert.equal(repaired.status,'verified');assert.equal(repaired.gzip,'passed');assert.equal(repaired.patches.length,3);assert.equal(ranges,3);assert.deepEqual(await fs.readFile(filename),good);assert.deepEqual(zlib.gunzipSync(await fs.readFile(filename)),raw);assert(repaired.checkpointScan.outputBytes>raw.length,'replay is cumulative');
  const work=repaired.checkpointScan.outputBytes;
  const exactFile=path.join(temp,'exact.gz');await fs.writeFile(exactFile,bad);assert.equal((await repairFastqAutomatically({...auto,filename:exactFile,maxUncompressedBytes:work})).checkpointScan.outputBytes,work);
  const lowFile=path.join(temp,'replay-low.gz');await fs.writeFile(lowFile,bad);await assert.rejects(repairFastqAutomatically({...auto,filename:lowFile,maxUncompressedBytes:raw.length}),{code:'REPAIR_HELPER_FASTQ_RESOURCE_LIMIT'});
  const wrongFile=path.join(temp,'wrong-md5.gz');await fs.writeFile(wrongFile,good);await assert.rejects(repairFastqAutomatically({...auto,filename:wrongFile,reference:{...reference,expectedMd5:'0'.repeat(32)},maxUncompressedBytes:raw.length}),{code:'REPAIR_FINAL_MD5_MISMATCH'});
  const sentinel=path.join(temp,'spawned'),fake=path.join(temp,'fake');await fs.writeFile(fake,`#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(sentinel)},'spawned');\n`,{mode:0o700});
  for(const value of [0,NaN,Infinity,-1,1.5,'1',null,{},new Number(1),2**40+1])await assert.rejects(scanWithCheckpoints({...options,binary:fake,maxUncompressedBytes:value}));
  let getterCalls=0;const getterOptions={...options,binary:fake};Object.defineProperty(getterOptions,'maxUncompressedBytes',{get(){getterCalls++;return 1;}});await assert.rejects(scanWithCheckpoints(getterOptions));
  const inherited=Object.assign(Object.create(Object.defineProperty({},'maxUncompressedBytes',{get(){getterCalls++;return 1;}})),options,{binary:fake});await assert.rejects(scanWithCheckpoints(inherited));
  const autoGetter={...auto,checkpointBinary:fake};Object.defineProperty(autoGetter,'maxUncompressedBytes',{get(){getterCalls++;return 1;}});await assert.rejects(repairFastqAutomatically(autoGetter));assert.equal(getterCalls,0);await assert.rejects(fs.stat(sentinel),{code:'ENOENT'});
  // Verify fixed argv, default and auto's 4 TiB -> helper 1 TiB clamp without
  // inflating a huge fixture. This executable is a local protocol fixture only.
  const argvFile=path.join(temp,'argv.json');await fs.writeFile(fake,`#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(argvFile)},JSON.stringify(process.argv.slice(2)));console.log(JSON.stringify({type:'complete',inputBytes:0,outputBytes:0,rewoundBytes:0,records:1}));\n`,{mode:0o700});
  await scanWithCheckpoints({...options,binary:fake});assert.deepEqual(JSON.parse(await fs.readFile(argvFile,'utf8')),[filename,'--controlled','--max-output=1099511627776']);
  await repairFastqAutomatically({...auto,checkpointBinary:fake});assert.deepEqual(JSON.parse(await fs.readFile(argvFile,'utf8')),[filename,'--controlled','--max-output=1099511627776']);
  for(const events of [
   [{type:'complete',inputBytes:1,rewoundBytes:0,records:1}],
   [{type:'progress',inputBytes:0,outputBytes:11}],
   [{type:'progress',inputBytes:0,outputBytes:5},{type:'complete',inputBytes:1,outputBytes:4,rewoundBytes:0,records:1}],
   [{type:'candidate',start:0,end:1,checkpoint:0,inputBytes:1,outputBytes:11,records:0}],
   [{type:'fatal',code:'FAKE',outputBytes:11}],
   [{type:'progress',inputBytes:0,outputBytes:NaN}]
  ]){const script=events.map(e=>`console.log(${JSON.stringify(JSON.stringify(e))});`).join('');await fs.writeFile(fake,`#!/usr/bin/env node\n${script}\nsetInterval(()=>{},1000);\n`,{mode:0o700});await assert.rejects(scanWithCheckpoints({...options,binary:fake,maxDurationMs:2000,maxUncompressedBytes:10,onCandidate:async()=>{throw Error('unvalidated candidate reached callback');}}),{code:'REPAIR_HELPER_PROTOCOL'});}
  console.log('CHECKPOINT_OUTPUT_BUDGET_OK',JSON.stringify({raw:raw.length,compressed:good.length,outputBytes:work,patches:3,exact:true,replayLimited:true,telemetryFailClosed:true}));
 }finally{if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}const absolute=await fs.realpath(temp);assert.equal(path.dirname(absolute),await fs.realpath(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-output-budget-'));await fs.rm(absolute,{recursive:true,force:false});console.log('CHECKPOINT_OUTPUT_BUDGET_TEMP_CLEANED');}
})().catch(error=>{console.error(error);process.exitCode=1;});
