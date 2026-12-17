const assert = require('node:assert/strict');
const fs = require('fs'), vm = require('vm'), path = require('path'), os = require('os'), http = require('http');
const source = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8');
function harness(startDownload) {
  const elements = new Map(), messages = [], calls = [];
  const el = id => { if (!elements.has(id)) elements.set(id, { style: {}, disabled: false, hidden: true }); return elements.get(id); };
  let id = 10000;
  const context = vm.createContext({ console, Set, Date,
    defaultDir: 'G:\\batch03-https', currentQueue: [{name:'a',url:'https://example.invalid/a',size:100}], activeDownloads: [], completedDownloads: [], failedDownloads: [],
    maxConcurrentDownloadsSetting: 3, isDownloading: false, activeDownloadBatches: 0, isSubmittingDownload: false, window: { api: {startDownload} }, document: {getElementById:el},
    allocateTransferId:()=>++id, formatBytes:String,
    switchTab:tab=>calls.push(tab), switchTransferSubTab(){}, renderDownloadingList(){}, updateTransferCounts(){}, handleDownloadStatus(){},
    showToast:(...m)=>messages.push(m) });
  vm.runInContext(source.slice(source.indexOf('async function startDownload('),source.indexOf('let desktopSubmission')),context);
  return {context,elements,messages,calls};
}
(async()=>{
  const failure=harness(async()=>{throw Error('fixture IPC startup failure');});
  await failure.context.startDownload();
  assert.equal(failure.context.activeDownloads.length,1);
  assert.equal(failure.context.activeDownloads[0].status,'paused');
  assert.match(failure.messages.at(-1)[0],/fixture IPC startup failure/);
  assert.equal(failure.messages.at(-1)[1],'error');
  assert.equal(failure.elements.get('transferBatchError').hidden,false);
  assert.equal(failure.context.isDownloading,false);
  assert.equal(failure.elements.get('downloadBtn').disabled,false);
  let starts=0, releases=[];
  const ok=harness(async (files,dir,token,conc)=>{starts++; assert.equal(files[0].networkMode,'direct'); assert.equal(token,'','Lite batch must not require an account token'); assert.equal(conc,undefined,'GUI batch must follow live global settings'); await new Promise(r=>releases.push(r));});
  const pending1=ok.context.startDownload();
  await ok.context.startDownload(); // double click on same queue must not dispatch twice
  assert.equal(starts,1,'same-queue double click must be deduplicated');
  ok.context.currentQueue=[{name:'b',url:'https://example.invalid/b',size:200}];
  const pending2=ok.context.startDownload(); // distinct batch 2 MUST enqueue while batch 1 is running
  assert.equal(starts,2,'distinct second batch must submit while first batch runs');
  assert.equal(ok.context.isDownloading,true);
  await new Promise(r=>setImmediate(r));
  releases[0](); await pending1;
  assert.equal(ok.context.isDownloading,true,'finishing batch 1 must keep isDownloading true while batch 2 runs');
  releases[1](); await pending2;
  assert.equal(ok.context.isDownloading,false,'isDownloading clears once all batches settle');
  assert.ok(ok.context.activeDownloads[0].originalIndex>9999);
  const empty=harness(async()=>{throw Error('must not start');});empty.context.currentQueue=[];await empty.context.startDownload();assert.equal(empty.calls.length,0);

  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-batch-'));
  process.env.BIODL_LITE_DATA_DIR=path.join(temp,'profile');
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'forbidden-network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
require('./check-native-app'); // Guard only: rejects non-loopback DNS/HTTP/socket calls.
const assertOffline = () => assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '', 'Lite must not attempt production/account network access');

  let charges=0; // Production requests are rejected and audited by the loopback guard.
  const engine=require('../main');engine.ensureBinaries();
  const payload=Buffer.alloc(65536,42), events=[];
  const server=http.createServer((req,res)=>{
    let start=0,end=payload.length-1;
    const range=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');
    if(range){start=Number(range[1]);if(range[2])end=Math.min(Number(range[2]),end);res.statusCode=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${payload.length}`);}
    res.setHeader('Content-Length',end-start+1);res.end(req.method==='HEAD'?undefined:payload.subarray(start,end+1));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  engine.eventBus.on('download-status',e=>events.push(e));
  const statfs=fs.promises.statfs;
  try {
    const dest=path.join(temp,'files'),files=Array.from({length:3},(_,i)=>({name:`file${i}.bin`,url:`http://127.0.0.1:${server.address().port}/${i}`,size:payload.length,originalIndex:10000+i}));
    await assert.rejects(engine.callIpcHandler('start-download',{files:[],targetDir:dest}),/队列为空/);
    fs.promises.statfs=async()=>({bavail:0,bsize:4096});
    await assert.rejects(engine.callIpcHandler('start-download',{files,targetDir:dest}),/可用空间不足/);
    assert.equal(charges,0);assert.equal(events.length,0);
    fs.promises.statfs=statfs;
    await engine.callIpcHandler('cancel-download',0); // stale legacy ID cannot cancel this batch
    await engine.callIpcHandler('start-download',{files,targetDir:dest,token:'fixture',maxConcurrent:2});
    assert.equal(events.filter(e=>e.status==='completed').length,3);assert.equal(charges,0);
    for(const file of files)assert.deepEqual(fs.readFileSync(path.join(dest,file.name)),payload);
    const {additionalSpace}=require('../src/main/download-space');
    assert.equal(await additionalSpace(files,f=>path.join(dest,f.name)),0);
    events.length=0;
    fs.promises.statfs=async()=>({bavail:0,bsize:4096});
    const conflict=await engine.callIpcHandler('start-download',{files,targetDir:dest,token:'fixture',maxConcurrent:-2});
    assert.equal(conflict.completed,0,'size-only existing files must not be accepted');
    assert.equal(conflict.outcomes.length,3);assert(conflict.outcomes.every(item=>item.status==='failed'&&item.errorCode==='EXISTING_FILE_CONFLICT'));
    for(const file of files)assert.deepEqual(fs.readFileSync(path.join(dest,file.name)),payload);
    const expectedMd5=require('crypto').createHash('md5').update(payload).digest('hex');
    events.length=0;
    await engine.callIpcHandler('start-download',{files:files.map(file=>({...file,md5:expectedMd5})),targetDir:dest,token:'fixture',maxConcurrent:-2});
    assert.equal(events.filter(e=>e.status==='completed').length,3,'verified existing files need no duplicate free space and invalid concurrency cannot hang');
    assert(events.filter(e=>e.status==='completed').every(e=>e.verification.status==='verified'));
    assert.equal(charges,0,'Lite skips do not bill');
    fs.promises.statfs=statfs;
    const staging=path.join(temp,'staging'), delivered=path.join(temp,'delivered');
    await engine.callIpcHandler('save-settings',{stagingEnabled:true,stagingDir:staging});
    const staged={name:'staged-default.bin',folder:'nested',url:`http://127.0.0.1:${server.address().port}/staged`,size:payload.length,originalIndex:11000,engine:'aria2'};
    const outcome=await engine.callIpcHandler('start-download',{files:[staged],targetDir:delivered,maxConcurrent:1});
    assert.equal(outcome.completed,1,'staging must execute the original worker and delivery path');
    const finalPath=path.join(delivered,'nested',staged.name);
    assert.deepEqual(fs.readFileSync(finalPath),payload);
    const status=events.filter(event=>event.index===staged.originalIndex&&event.status==='completed').at(-1);
    assert.equal(status.savePath,finalPath,'archive must reference final destination, not staging');
    const key=require('crypto').createHash('sha256').update(finalPath+'\n'+staged.url).digest('hex');
    assert(!fs.existsSync(path.join(staging,key,staged.name)),'delivered staging file must be removed');
    const cleanupFile={...staged,name:'staged-cleanup-denied.bin',originalIndex:11001};
    const cleanupFinal=path.join(delivered,'nested',cleanupFile.name);
    const cleanupKey=require('crypto').createHash('sha256').update(cleanupFinal+'\n'+cleanupFile.url).digest('hex');
    const cleanupSource=path.join(staging,cleanupKey,cleanupFile.name), originalUnlink=fs.promises.unlink;
    fs.promises.unlink=async function(filename,...args){
      if(filename===cleanupSource)throw Object.assign(Error('fixture staging source cleanup denied'),{code:'EACCES'});
      return originalUnlink.call(this,filename,...args);
    };
    let cleanupOutcome;
    try { cleanupOutcome=await engine.callIpcHandler('start-download',{files:[cleanupFile],targetDir:delivered,maxConcurrent:1}); }
    finally {fs.promises.unlink=originalUnlink;}
    assert.equal(cleanupOutcome.completed,0,'cleanup failure is not ordinary successful completion');
    const cleanupStatus=events.filter(event=>event.index===cleanupFile.originalIndex&&['failed','completed'].includes(event.status)).at(-1);
    assert.equal(cleanupStatus.status,'failed');
    assert.equal(cleanupStatus.savePath,cleanupFinal,'post-publication error must point to actual published bytes');
    assert.deepEqual(fs.readFileSync(cleanupFinal),payload);
    assert.deepEqual(fs.readFileSync(cleanupSource),payload);
    assert.equal(cleanupStatus.delivery.status,'published-cleanup-failed');assert.equal(cleanupStatus.delivery.automaticRedownload,false);assert.notEqual(cleanupStatus.verification.status,'failed');assert.match(cleanupStatus.speed,/已校验并交付.*勿重复下载/);
    console.log('MAIN_STAGING_POST_PUBLICATION_ERROR_PATH_OK');
    const existing={...staged,name:'existing-staging-cleanup.bin',originalIndex:11002,md5:expectedMd5};
    const existingFinal=path.join(delivered,'nested',existing.name);
    const existingKey=require('crypto').createHash('sha256').update(existingFinal+'\n'+existing.url).digest('hex');
    const existingSource=path.join(staging,existingKey,existing.name);
    fs.mkdirSync(path.dirname(existingSource),{recursive:true});fs.writeFileSync(existingSource,payload);
    let networkHits=0;const observe=()=>networkHits++;server.on('request',observe);
    fs.promises.unlink=async function(filename,...args){
      if(filename===existingSource)throw Object.assign(Error('fixture existing staging cleanup denied'),{code:'EACCES'});
      return originalUnlink.call(this,filename,...args);
    };
    let existingOutcome;
    try {existingOutcome=await engine.callIpcHandler('start-download',{files:[existing],targetDir:delivered,maxConcurrent:1});}
    finally {fs.promises.unlink=originalUnlink;server.off('request',observe);}
    assert.equal(existingOutcome.completed,0);
    const existingStatus=events.filter(event=>event.index===existing.originalIndex&&['failed','completed'].includes(event.status)).at(-1);
    assert.equal(existingStatus.status,'failed');assert.equal(existingStatus.savePath,existingFinal);
    assert.deepEqual(fs.readFileSync(existingFinal),payload);assert.deepEqual(fs.readFileSync(existingSource),payload);
    assert.equal(networkHits,0,'complete staging file must be verified locally and not downloaded again');
    assert.equal(existingStatus.delivery.status,'published-cleanup-failed');assert.equal(existingStatus.delivery.automaticRedownload,false);assert.match(existingStatus.speed,/已校验并交付.*勿重复下载/);
    console.log('MAIN_EXISTING_STAGING_ERROR_PATH_NO_DOWNLOAD_OK');
    await engine.callIpcHandler('save-settings',{stagingEnabled:false});
    console.log('DEFAULT_STAGING_DELIVERY_OK');
    assertOffline();
  } finally {fs.promises.statfs=statfs;server.closeAllConnections();await new Promise(r=>server.close(r));assert.equal(path.dirname(fs.realpathSync(temp)),fs.realpathSync(os.tmpdir()));assert(path.basename(temp).startsWith('biodl-batch-'));fs.rmSync(temp, {recursive:true,force:true});}
  console.log('批量启动回归通过：真实三文件传输、并发、旧取消标记、启动报错保留、重复点击、切换队列、已有文件空间、空队列');
})().catch(e=>{console.error(e);process.exitCode=1;});
