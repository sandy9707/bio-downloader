const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert'),http=require('http'),crypto=require('crypto');
const root=process.cwd(),appRoot=process.env.BIODL_TEST_ASAR?path.resolve(process.env.BIODL_TEST_ASAR):root,dir=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-electron-batch-'));process.env.BIODL_LITE_DATA_DIR=path.join(dir,'profile');
fs.mkdirSync(process.env.BIODL_LITE_DATA_DIR,{recursive:true});fs.writeFileSync(path.join(process.env.BIODL_LITE_DATA_DIR,'settings.json'),JSON.stringify({loggingEnabled:true,token:'synthetic-'+ 'identity-marker',usageChoice:'accepted'}));
const {app,BrowserWindow,ipcMain,session}=require('electron');app.setAppPath(appRoot);app.getVersion=()=>require(path.join(appRoot,'package.json')).version;
if(appRoot!==root){Object.defineProperty(app,'isPackaged',{value:true});Object.defineProperty(process,'resourcesPath',{value:path.dirname(appRoot)});assert.equal(process.resourcesPath,path.dirname(appRoot));}
// Exercise real axios.create; reject non-loopback traffic before any socket opens.
const externalRequests=[];
function isLoopback(host){return ['127.0.0.1','localhost','::1','[::1]'].includes(String(host).toLowerCase());}
for(const protocol of ['http','https']){
 const transport=require(protocol),original=transport.request;
 transport.request=function(...args){const value=args[0],options=typeof value==='string'||value instanceof URL?new URL(value):value||{};const host=options.hostname||String(options.host||'localhost').replace(/:\d+$/,'');if(!isLoopback(host)){externalRequests.push(protocol+'://'+host+(options.path||options.pathname||''));throw Error('OFFLINE_TEST_BLOCKED: '+externalRequests.at(-1));}return original.apply(this,args);};
 transport.get=function(...args){const request=transport.request(...args);request.end();return request;};
}
for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])delete process.env[key];
process.env.NO_PROXY=process.env.no_proxy='*';
const errors=[];
app.on('web-contents-created',(_,contents)=>{contents.on('console-message',(_,level,message)=>{if(level>=2)errors.push(message)});contents.on('render-process-gone',(_,details)=>errors.push('render-process-gone: '+JSON.stringify(details)));});
app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{let blocked=false;try{const url=new URL(details.url);blocked=['http:','https:','ws:','wss:'].includes(url.protocol)&&!isLoopback(url.hostname);}catch(_){}if(blocked)externalRequests.push(details.url);callback({cancel:blocked});}));
const mode='lite-local';
// Electron does not initialize NODE_PATH consistently; resolve the shared read-only dependencies explicitly.
if(process.env.NODE_PATH) require('module').Module._initPaths();
// Native downloads run worker_threads: give each test worker the same dependency initialization
// and loopback boundary without altering production modules or creating dependency symlinks.
const workerThreads=require('worker_threads'),OriginalWorker=workerThreads.Worker;
workerThreads.Worker=class OfflineTestWorker extends OriginalWorker {
 constructor(filename,options={}){
  const bootstrap=`require('module').Module._initPaths();
    const allowed=${isLoopback.toString()};
    for(const name of ['http','https']){const transport=require(name),original=transport.request;
      transport.request=function(...args){const input=args[0],o=typeof input==='string'||input instanceof URL?new URL(input):input||{};
        const host=o.hostname||String(o.host||'localhost').replace(/:\\d+$/,'');
        if(!allowed(host))throw Error('OFFLINE_TEST_WORKER_BLOCKED: '+host);return original.apply(this,args);};
      transport.get=function(...args){const request=transport.request(...args);request.end();return request;};}
    require(${JSON.stringify(String(filename))});`;
  super(bootstrap,{...options,eval:true});
 }
};
// Slow only the isolated hash fixture's cooperative checkpoints so real UI
// buttons can act before a small local file finishes. No production timing edits.
const integrityFixture=require(path.join(appRoot,'src/main/download-integrity')),originalVerifyFile=integrityFixture.verifyFile;
let hashFixtureProgress=0,hashFixtureStarted=false;
integrityFixture.verifyFile=(filename,reference,options={})=>originalVerifyFile(filename,reference,filename.endsWith('gui-hash-pause.bin')?{...options,checkControl:async()=>{await options.checkControl?.();await new Promise(resolve=>setTimeout(resolve,25));await options.checkControl?.();},onProgress:(done,total)=>{hashFixtureStarted=true;hashFixtureProgress=done;options.onProgress?.(done,total);}}:options);
require(path.join(appRoot,'main.js'));
let slowTransfer=true;
const slowBytes=Buffer.alloc(32*1024*1024,42);
const bytes=Buffer.alloc(32768,42),server=http.createServer((req,res)=>{const bytes=req.url==='/slow'?slowBytes:Buffer.alloc(32768,42);let start=0,end=bytes.length-1;const range=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');if(range){start=Number(range[1]);if(range[2])end=Math.min(Number(range[2]),end);res.statusCode=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${bytes.length}`);}res.setHeader('Content-Length',end-start+1);res.setHeader('ETag','"desktop-fixture"');if(req.url==='/slow'&&req.method!=='HEAD'){let timer,at=start;const send=()=>{if(res.destroyed)return;const next=Math.min(end+1,at+(slowTransfer?4096:65536));res.write(bytes.subarray(at,next));at=next;if(at>end)res.end();else timer=setTimeout(send,slowTransfer?200:1);};res.on('close',()=>clearTimeout(timer));send();}else res.end(req.method==='HEAD'?undefined:bytes.subarray(start,end+1));});
const timeout=setTimeout(()=>{console.error('SMOKE_TIMEOUT');app.exit(2)},120000);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 await app.whenReady();
 const win=BrowserWindow.getAllWindows()[0];win.webContents.setBackgroundThrottling(false); if(win.webContents.isLoading())await new Promise(r=>win.webContents.once('did-finish-load',r));
 const privateSettingsBefore=JSON.parse(fs.readFileSync(path.join(process.env.BIODL_LITE_DATA_DIR,'settings.json'),'utf8')).token;
 const settingsBoundary=await win.webContents.executeJavaScript(`(async()=>{const values=[await window.api.getSettings(),await window.api.saveSettings({loggingEnabled:true})];let rejected=false;try{await window.api.saveSettings({token:'forged'});}catch(_){rejected=true;}return {hidden:values.every(value=>!Object.hasOwn(value,'token')),rejected};})()`);
 assert.deepEqual(settingsBoundary,{hidden:true,rejected:true});assert.equal(JSON.parse(fs.readFileSync(path.join(process.env.BIODL_LITE_DATA_DIR,'settings.json'),'utf8')).token,privateSettingsBefore);console.log('ELECTRON_PUBLIC_SETTINGS_SECRET_BOUNDARY_OK');
 await new Promise(r=>setTimeout(r,1000));
 const files=Array.from({length:3},(_,i)=>({name:`test${i}.bin`,url:`http://127.0.0.1:${server.address().port}/${i}`,size:bytes.length,md5:crypto.createHash('md5').update(bytes).digest('hex')}));
 await win.webContents.executeJavaScript(`defaultDir=${JSON.stringify(path.join(dir,'下载 files'))};currentQueue=${JSON.stringify(files)};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
 let state;
 for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,200));state=await win.webContents.executeJavaScript(`({downloading:isDownloading,active:activeDownloads.map(f=>({name:f.name,status:f.status})),completed:completedDownloads.length,failed:failedDownloads.length,toast:document.getElementById('notificationToast').innerText})`);if(state.completed===3||!state.downloading)break;}
 assert.equal(state.completed,3,JSON.stringify({state,errors}));
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.every(f=>f.engine==='aria2')`),true);assert.equal(externalRequests.length,0,JSON.stringify(externalRequests));assert.match(state.toast,/完成 3/);
 if(mode==='lite-local'){
  await win.webContents.executeJavaScript(`switchTransferSubTab('completed');verifyAllCompletedMd5();`);
  for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`manualMd5Run===null`))break;}
  const verified=await win.webContents.executeJavaScript(`completedDownloads.map(f=>f.verification?.status)`);assert(verified.every(s=>s==='verified'),JSON.stringify(verified));assert.equal(externalRequests.length,0,JSON.stringify(externalRequests));
 }
 const single={...files[0],name:'single.bin'};
 await win.webContents.executeJavaScript(`currentQueue=${JSON.stringify([single])};renderQueue();document.getElementById('btn-single-dl-0').click();`);
 let singleCount=0;
 for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,100));singleCount=await win.webContents.executeJavaScript(`completedDownloads.length`);if(singleCount===4)break;}
 assert.equal(singleCount,4,'single-file button must still complete');assert.equal(externalRequests.length,0,JSON.stringify(externalRequests));
 // Native Electron: both user-requested entry points must actually download.
 for (const i of [0,1]) fs.writeFileSync(path.join(dir,'下载 files',files[i].name),Buffer.alloc(bytes.length,99));
 await win.webContents.executeJavaScript(`runCompletedMd5(completedDownloads.filter(f=>['test0.bin','test1.bin'].includes(f.name)))`);
 assert.equal(await win.webContents.executeJavaScript(`completedDownloads.filter(f=>f.verification?.status==='mismatch').length`),2);
 await win.webContents.executeJavaScript(`switchTransferSubTab('completed');document.getElementById('btnRedownloadMismatched').click();`);
 for(let i=0;i<150;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`!mismatchQueueBusy`))break;}
 assert.equal(externalRequests.length,0,'re-download must not access production services');
 let records=await win.webContents.executeJavaScript(`completedDownloads`);
 assert.equal(records.length,4,'replacement updates existing records');
 for(const file of files.slice(0,2)){const record=records.find(r=>r.name===file.name);assert.equal(record.verification.status,'verified');assert(record.backupPath);assert.deepEqual(fs.readFileSync(record.backupPath),Buffer.alloc(bytes.length,99));assert.deepEqual(fs.readFileSync(record.savePath),bytes);}
 fs.writeFileSync(path.join(dir,'下载 files',files[0].name),Buffer.alloc(bytes.length,77));
 await win.webContents.executeJavaScript(`verifyCompletedMd5(completedDownloads.findIndex(f=>f.name===${JSON.stringify(files[0].name)}))`);
 await win.webContents.executeJavaScript(`currentQueue=${JSON.stringify(files)};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
 for(let i=0;i<150;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`!isDownloading`))break;}
 assert.equal(externalRequests.length,0,'re-download must not access production services');
 records=await win.webContents.executeJavaScript(`completedDownloads`);assert.equal(records.length,4);
 const replaced=records.find(r=>r.name===files[0].name);assert.equal(replaced.verification.status,'verified');assert.deepEqual(fs.readFileSync(replaced.backupPath),Buffer.alloc(bytes.length,77));
 await win.webContents.executeJavaScript(`switchTab('settings-tab');document.getElementById('configureDownloaders').click();`);
 assert.equal(await win.webContents.executeJavaScript(`currentTab`),'download-engines-tab');
 assert.equal(await win.webContents.executeJavaScript(`document.querySelectorAll('#download-engines-tab select').length`),5);
 fs.mkdirSync(path.join(root,'.evidence'),{recursive:true});
 await win.webContents.executeJavaScript(`document.getAnimations().forEach(a=>a.finish())`);
 await new Promise(r=>setTimeout(r,600));
 fs.writeFileSync(path.join(root,'.evidence','settings-engines-'+process.platform+'.png'),(await win.webContents.capturePage()).toPNG());
 await win.webContents.executeJavaScript(`document.getElementById('engine-http').value='axel';saveDownloadEngines()`);
 assert.equal(await win.webContents.executeJavaScript(`window.api.getSettings().then(s=>s.downloadEngines.http)`),'axel');
  await win.webContents.executeJavaScript(`document.getElementById('engine-http').value='aria2';saveDownloadEngines()`);
   assert.equal(await win.webContents.executeJavaScript(`window.api.getSettings().then(s=>s.downloadEngines.http)`),'aria2');
 fs.mkdirSync(path.join(root,'.evidence'),{recursive:true});
 await win.webContents.executeJavaScript(`document.getElementById('backToSettings').click();document.getElementById('settingsDeepIntegrityToggle').scrollIntoView({block:'center'});`);
 assert.equal(await win.webContents.executeJavaScript(`currentTab`),'settings-tab');
 const toggleSizes=await win.webContents.executeJavaScript(`['settingsDeepIntegrityToggle','settingsLowPowerToggle','settingsLoggingToggle'].map(id=>{const r=document.getElementById(id).parentElement.getBoundingClientRect();return [r.width,r.height];})`);
 assert(toggleSizes.every(([w,h])=>w===44&&h===24),JSON.stringify(toggleSizes));
 await win.webContents.executeJavaScript(`document.getAnimations().forEach(a=>a.finish())`);
 await new Promise(r=>setTimeout(r,600));
 fs.writeFileSync(path.join(root,'.evidence','settings-md5-'+process.platform+'.png'),(await win.webContents.capturePage()).toPNG());
 await win.webContents.executeJavaScript(`switchTab('transfers-tab');switchTransferSubTab('completed');`);
 await new Promise(r=>setTimeout(r,200));
 fs.writeFileSync(path.join(root,'.evidence','desktop-'+process.platform+'.png'),(await win.webContents.capturePage()).toPNG());
 await win.webContents.executeJavaScript(`switchTab('plugins-tab');refreshPluginsList()`);
 if(appRoot!==root){const bundled=await win.webContents.executeJavaScript(`window.api.getPluginStatus().then(r=>r.plugins.filter(p=>['axel','aria2'].includes(p.id)).map(p=>({id:p.id,source:p.source,usable:p.usable})))`);assert.equal(bundled.length,2);assert(bundled.every(p=>p.source==='bundled'&&p.usable),JSON.stringify(bundled));}
 for (const engine of ['axel','aria2','native']) {
  await win.webContents.executeJavaScript(`document.querySelector('[data-primary-engine="${engine}"]').click()`);
  for(let i=0;i<50;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`document.querySelector('[data-primary-engine="${engine}"]')?.disabled===true`))break;}
  assert.equal(await win.webContents.executeJavaScript(`window.api.getSettings().then(s=>s.downloadEngines.http)`),engine);
 }

   assert.equal(await win.webContents.executeJavaScript(`window.api.getSettings().then(s=>s.downloadEngines.http)`),'native');
 assert.equal(await win.webContents.executeJavaScript(`document.getElementById('pluginPath-native')===null`),true);
 fs.writeFileSync(path.join(root,'.evidence','settings-plugins-'+process.platform+'.png'),(await win.webContents.capturePage()).toPNG());
 // Exercise the actual renderer while the native engine receives ranges slowly.
 const slowFile={name:'slow-progress.bin',url:`http://127.0.0.1:${server.address().port}/slow`,size:slowBytes.length};
 await win.webContents.executeJavaScript(`currentQueue=${JSON.stringify([slowFile])};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
 let visible;
 for(let i=0;i<100;i++){
  await new Promise(r=>setTimeout(r,100));
  visible=await win.webContents.executeJavaScript(`(()=>{const f=activeDownloads.find(f=>f.name==='slow-progress.bin');return f&&{...f};})()`);
  if(visible?.percentage>0)break;
 }
 assert(visible?.receivedBytes>0,'native engine must update the real UI before completion');
 assert(visible.percentage>0&&visible.percentage<10,JSON.stringify(visible));
 assert.equal(await win.webContents.executeJavaScript(`document.getElementById('status-text-0').innerText`),'正在高速下载');
 const displayed=await win.webContents.executeJavaScript(`(()=>{
  const f=activeDownloads.find(f=>f.name==='slow-progress.bin'),id=f.originalIndex;
  const read=()=>['trans-pct-','trans-size-','trans-eta-'].map(p=>document.getElementById(p+id).innerText);
  const before=read();renderDownloadingList();const after=read();
  return {before,after,expected:[transferProgressView(f).percentage+'%',formatBytes(f.receivedBytes)+' / '+formatBytes(f.totalBytes),computeEta(f.totalBytes-f.receivedBytes,f.speed)]};
 })()`);
 assert.deepEqual(displayed.before,displayed.after,'re-render must not change progress, bytes or ETA');
 assert.deepEqual(displayed.after,displayed.expected,'all three indicators must use the same counters');
 await win.webContents.executeJavaScript(`document.getAnimations().forEach(a=>a.finish())`);
 fs.writeFileSync(path.join(root,'.evidence','progress-'+process.platform+'.png'),(await win.webContents.capturePage()).toPNG());
 slowTransfer=false;
 for(let i=0;i<200;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`!isDownloading`))break;}
 assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(f=>f.name==='slow-progress.bin')`),true);
  assert.deepEqual(fs.readFileSync(path.join(dir,'下载 files',slowFile.name)),slowBytes);
  const controls = await win.webContents.executeJavaScript(`(async()=>{
    completedDownloads=Array.from({length:121},(_,i)=>({name:'page-'+i,size:10}));
    switchTransferSubTab('completed');renderCompletedList();updateTransferPaginationUI(121);
    changeTransferPage(2);updateTransferPaginationUI(121);updateTransferPaginationUI(121);
    const top=document.getElementById('transferPaginationTop'),bottom=document.getElementById('transferPagination');
    const result={top:top.style.display,bottom:bottom.style.display,page:getTransferCurrentPage('completed'),jumps:document.querySelectorAll('[aria-label="跳转页码"]').length};
    activeDownloads=[{originalIndex:9999,name:'stalled',status:'downloading',speed:'20 MB/s',lastSpeedUpdateAt:Date.now()-5000}];
    renderDownloadingList();await new Promise(r=>setTimeout(r,1200));result.staleSpeed=activeDownloads[0].speed;
    return result;
  })()`);
  assert.deepEqual(controls,{top:'flex',bottom:'flex',page:2,jumps:2,staleSpeed:'0 B/s'});
  const waitingView=await win.webContents.executeJavaScript(`(()=>{
    const savedQueue=currentQueue,savedActive=activeDownloads;
    try {
      currentQueue=[{originalIndex:9998,name:'cncb-wait.sra',url:'https://download.cncb.ac.cn/fixture',size:100}];
      activeDownloads=[{...currentQueue[0],status:'waiting',percentage:0}];
      switchTransferSubTab('downloading');renderQueue();renderDownloadingList();
      const checks=[];
      for(const phase of ['source-cooldown','source-queue']) {
        handleDownloadStatus({index:9998,fileName:'cncb-wait.sra',status:'waiting',phase,speed:'可暂停或取消'});
        const queue=document.getElementById('status-text-0').innerText;
        const live=document.getElementById('trans-status-9998').innerText;
        renderDownloadingList();
        checks.push({phase,queue,live,rendered:document.getElementById('trans-status-9998').innerText,eta:document.getElementById('trans-eta-9998').innerText});
      }
      return checks;
    } finally {currentQueue=savedQueue;activeDownloads=savedActive;renderQueue();renderDownloadingList();}
  })()`);
  for(const check of waitingView){const text=check.phase==='source-cooldown'?'CNCB 源站冷却中':'等待 CNCB 同源任务';assert.equal(check.queue,text);assert.equal(check.live,text);assert.equal(check.rendered,text);assert.equal(check.eta,'');}
  console.log('ELECTRON_SOURCE_WAITING_VIEW_OK',JSON.stringify(waitingView));
  const historyWarning=await win.webContents.executeJavaScript(`(()=>{
    const savedQueue=currentQueue,savedActive=activeDownloads,savedCompleted=completedDownloads,savedWarning=transferSaveErrorShown;
    try {
      transferSaveErrorShown=false;
      currentQueue=[{originalIndex:9997,name:'history-warning.bin',url:'http://127.0.0.1/fixture',size:10}];
      activeDownloads=[{...currentQueue[0],status:'downloading'}];
      handleDownloadStatus({index:9997,status:'completed',savePath:'/fixture/history-warning.bin',historySaveError:'fixture ENOSPC'});
      return {toast:document.getElementById('notificationToast').innerText,completed:completedDownloads.some(item=>item.originalIndex===9997),failed:failedDownloads.some(item=>item.originalIndex===9997)};
    } finally {currentQueue=savedQueue;activeDownloads=savedActive;completedDownloads=savedCompleted;transferSaveErrorShown=savedWarning;renderQueue();renderDownloadingList();renderCompletedList();syncTransfersToStorage();}
  })()`);
  assert.match(historyWarning.toast,/未能持久保存/);assert.match(historyWarning.toast,/不要重复下载/);assert.equal(historyWarning.completed,true);assert.equal(historyWarning.failed,false);
  console.log('ELECTRON_HISTORY_WARNING_VIEW_OK',JSON.stringify(historyWarning));
  const deliveryWarning=await win.webContents.executeJavaScript(`(async()=>{
    const savedQueue=currentQueue,savedActive=activeDownloads,savedFailed=failedDownloads;
    try {
      currentQueue=[{originalIndex:9996,name:'delivery-cleanup.bin',url:'http://127.0.0.1/should-not-download',size:10}];
      activeDownloads=[{...currentQueue[0],status:'downloading'}];failedDownloads=[];
      handleDownloadStatus({index:9996,status:'failed',savePath:'/fixture/final/delivery-cleanup.bin',speed:'文件已校验并交付到最终目录，但中转清理失败；勿重复下载',verification:{status:'verified'},delivery:{status:'published-cleanup-failed',publishedPath:'/fixture/final/delivery-cleanup.bin',contentVerified:true,automaticRedownload:false}});
      switchTransferSubTab('failed');renderFailedList();
      const text=document.getElementById('transferFailedList').innerText;
      const button=document.querySelector('#transferFailedList button[onclick="retryFailedDownload(0)"]');
      if(!button)throw Error('original retry button absent');button.click();await new Promise(resolve=>setTimeout(resolve,100));
      return {text,toast:document.getElementById('notificationToast').innerText,failed:failedDownloads.length,active:activeDownloads.length,path:failedDownloads[0]?.savePath,verification:failedDownloads[0]?.verification.status};
    } finally {currentQueue=savedQueue;activeDownloads=savedActive;failedDownloads=savedFailed;renderQueue();renderDownloadingList();renderFailedList();syncTransfersToStorage();}
  })()`);
  assert.match(deliveryWarning.text,/已交付 · 清理待处理/);assert(!deliveryWarning.text.includes('下载失败:'));assert.match(deliveryWarning.text,/已校验并交付/);assert.match(deliveryWarning.toast,/已交付.*勿重复下载/);assert.equal(deliveryWarning.failed,1);assert.equal(deliveryWarning.active,0);assert.equal(deliveryWarning.verification,'verified');assert.equal(deliveryWarning.path,'/fixture/final/delivery-cleanup.bin');
  console.log('ELECTRON_DELIVERY_WARNING_RETRY_BLOCKED_OK',JSON.stringify(deliveryWarning));
  const queueCheck=await win.webContents.executeJavaScript(`(()=>{
    currentQueue=Array.from({length:1501},(_,i)=>({name:'q'+i,url:'https://example.test/'+i,size:100}));
    renderQueue();const first=document.querySelectorAll('#queueList .queue-item').length;
    queueSelection('none');changeQueuePage(2);selectQueueItem(8,true);queueSelection('invert');if(!queueExcluded.has(currentQueue[8])) throw Error('invert failed');
    return {first,remaining:currentQueue.length,cards:document.querySelectorAll('#queueList .queue-item').length};
  })()`);
  assert.deepEqual(queueCheck,{first:8,remaining:1501,cards:8});
  console.log('ELECTRON_QUEUE_1500_OK',JSON.stringify(queueCheck));
   const hashFile=path.join(dir,'下载 files','gui-hash-pause.bin'),hashBytes=Buffer.alloc(16*1024*1024,73);fs.writeFileSync(hashFile,hashBytes);
   const hashTask={name:'gui-hash-pause.bin',url:`http://127.0.0.1:${server.address().port}/hash`,size:hashBytes.length,md5:crypto.createHash('md5').update(hashBytes).digest('hex')};
   await win.webContents.executeJavaScript(`(async()=>{await window.api.saveSettings({deepIntegrityCheck:true});currentQueue=[${JSON.stringify(hashTask)}];renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();})()`);
   for(let i=0;i<100&&!hashFixtureStarted;i++)await new Promise(resolve=>setTimeout(resolve,20));assert(hashFixtureStarted);
   const hashId=await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.name==='gui-hash-pause.bin')?.originalIndex`);assert.notEqual(hashId,undefined);
   await win.webContents.executeJavaScript(`switchTab('transfers-tab');switchTransferSubTab('downloading');const hashPause=document.querySelector('[onclick="pauseSingleDownload(${hashId})"]');if(!hashPause)throw Error('hash pause button missing');hashPause.click();`);
   for(let i=0;i<100;i++){await new Promise(resolve=>setTimeout(resolve,20));if(await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.originalIndex===${hashId})?.status==='paused'`))break;}
   assert.equal(await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.originalIndex===${hashId})?.status`),'paused');await new Promise(resolve=>setTimeout(resolve,75));const pausedHashBytes=hashFixtureProgress;await new Promise(resolve=>setTimeout(resolve,150));assert.equal(hashFixtureProgress,pausedHashBytes);
   await win.webContents.executeJavaScript(`const hashResume=document.querySelector('[onclick="resumeSingleDownload(${hashId})"]');if(!hashResume)throw Error('hash resume button missing');hashResume.click();`);
   for(let i=0;i<200;i++){await new Promise(resolve=>setTimeout(resolve,20));if(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name==='gui-hash-pause.bin'&&item.verification?.status==='verified')`))break;}
   assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name==='gui-hash-pause.bin'&&item.verification?.status==='verified')`),true);assert.deepEqual(fs.readFileSync(hashFile),hashBytes);console.log('ELECTRON_REAL_HASH_PAUSE_RESUME_OK');
  await win.webContents.executeJavaScript(`window.api.saveSettings({stagingEnabled:true,stagingDir:${JSON.stringify(path.join(dir,'stage'))}})`);
  const staged={name:'staged.bin',url:`http://127.0.0.1:${server.address().port}/stage`,size:bytes.length,originalIndex:777};
  await win.webContents.executeJavaScript(`window.api.startDownload([${JSON.stringify(staged)}],${JSON.stringify(path.join(dir,'external'))},'',3)`);
  assert.deepEqual(fs.readFileSync(path.join(dir,'external','staged.bin')),bytes);
  const stagingRoot=path.join(dir,'stage');
  assert(fs.readdirSync(stagingRoot).every(folder=>!fs.existsSync(path.join(stagingRoot,folder,'staged.bin'))));
  console.log('ELECTRON_STAGING_END_TO_END_OK');
  const bridgeApi=require(path.join(appRoot,'src/main/desktop-command'));
  for(let i=0;i<50&&!fs.existsSync(path.join(process.env.BIODL_LITE_DATA_DIR,'desktop-command.json'));i++)await new Promise(r=>setTimeout(r,100));
  const guiDir=path.join(dir,'cli-visible');
  const receipt=await bridgeApi.callDesktop(process.env.BIODL_LITE_DATA_DIR,'submit',{type:'links',accession:`http://127.0.0.1:${server.address().port}/bridge`,output:guiDir});
  assert.equal(receipt.accepted,true);
  let shared;
  for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,100));shared=await bridgeApi.callDesktop(process.env.BIODL_LITE_DATA_DIR,'status');if(['finished','failed'].includes(shared.submission?.state))break;}
  assert.equal(shared.submission.state,'finished',JSON.stringify(shared));
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.savePath&&item.savePath.startsWith(${JSON.stringify(guiDir)}))`),true);
  console.log('ELECTRON_CLI_GUI_SHARED_OK',JSON.stringify({accepted:receipt.accepted,state:shared.submission.state,completed:shared.completed}));
  await win.webContents.executeJavaScript(`(async()=>{await window.api.saveSettings({stagingEnabled:false});currentQueue=[{name:'direct.bin',url:'http://127.0.0.1:${server.address().port}/direct',size:32768}];await startDownload();})()`);
   assert.equal(externalRequests.length,0,'Lite downloads must not request production accounts, billing or cloud');
   assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name==='direct.bin')`),true);
   console.log('ELECTRON_DIRECT_NO_CONSUME_OK');
   slowTransfer=true;
   const cancelFiles=Array.from({length:3},(_,i)=>({name:`button-cancel-${i}.bin`,url:`http://127.0.0.1:${server.address().port}/slow`,size:slowBytes.length,engine:'native'}));
   await win.webContents.executeJavaScript(`maxConcurrentDownloadsSetting=1;currentQueue=${JSON.stringify(cancelFiles)};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
   for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(await win.webContents.executeJavaScript(`activeDownloads.some(item=>item.name==='button-cancel-0.bin'&&item.receivedBytes>0)`))break;}
   assert.equal(await win.webContents.executeJavaScript(`activeDownloads.filter(item=>item.name.startsWith('button-cancel-')).length`),3);
   await win.webContents.executeJavaScript(`switchTransferSubTab('downloading');selectedTransferKeys.downloading.clear();document.getElementById('btnCancelAll').click();`);
   for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(await win.webContents.executeJavaScript(`!isDownloading&&activeDownloads.length===0`))break;}
   assert.equal(await win.webContents.executeJavaScript(`!isDownloading&&activeDownloads.length===0`),true);
   assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name.startsWith('button-cancel-'))`),false);
   for(const name of ['button-cancel-1.bin','button-cancel-2.bin'])assert(!fs.existsSync(path.join(dir,'下载 files',name)), 'unallocated cancelled item must not publish');
   console.log('ELECTRON_CANCEL_ALL_BUTTON_OK');
  slowTransfer=true;
  const selectedFiles=Array.from({length:2},(_,i)=>({name:`selected-cancel-${i}.bin`,url:`http://127.0.0.1:${server.address().port}/slow`,size:slowBytes.length,engine:'native'}));
  await win.webContents.executeJavaScript(`maxConcurrentDownloadsSetting=2;currentQueue=${JSON.stringify(selectedFiles)};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
  for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(await win.webContents.executeJavaScript(`activeDownloads.filter(item=>item.name.startsWith('selected-cancel-')&&item.receivedBytes>0).length===2`))break;}
  await win.webContents.executeJavaScript(`selectedTransferKeys.downloading.clear();selectedTransferKeys.downloading.add(String(activeDownloads.find(item=>item.name==='selected-cancel-0.bin').originalIndex));renderDownloadingList();document.getElementById('btnCancelAll').click();`);
  assert.equal(await win.webContents.executeJavaScript(`activeDownloads.some(item=>item.name==='selected-cancel-1.bin')`),true,'unselected task must remain');
  slowTransfer=false;
  for(let i=0;i<200;i++){await new Promise(r=>setTimeout(r,50));if(await win.webContents.executeJavaScript(`!isDownloading&&completedDownloads.some(item=>item.name==='selected-cancel-1.bin')`))break;}
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name==='selected-cancel-1.bin')`),true);
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name==='selected-cancel-0.bin')`),false);
  assert.deepEqual(fs.readFileSync(path.join(dir,'下载 files','selected-cancel-1.bin')),slowBytes);
  assert.equal(externalRequests.length,0);
  console.log('ELECTRON_CANCEL_SELECTED_BUTTON_OK');
  slowTransfer=true;
  const pauseFile={name:'button-pause-resume.bin',url:`http://127.0.0.1:${server.address().port}/slow`,size:slowBytes.length,engine:'native'};
  await win.webContents.executeJavaScript(`currentQueue=${JSON.stringify([pauseFile])};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
  for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(await win.webContents.executeJavaScript(`activeDownloads.some(item=>item.name==='button-pause-resume.bin'&&item.receivedBytes>0)`))break;}
  const pauseId=await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.name==='button-pause-resume.bin').originalIndex`);
  await win.webContents.executeJavaScript(`document.querySelector('[onclick="pauseSingleDownload(${pauseId})"]').click()`);
  for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,50));if(await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.originalIndex===${pauseId})?.status==='paused'`))break;}
  assert.equal(await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.originalIndex===${pauseId})?.status`),'paused');
  const pausedPart=path.join(dir,'下载 files','button-pause-resume.bin.biodl-part');
  const pausedMtime=fs.statSync(pausedPart).mtimeMs;
  await new Promise(r=>setTimeout(r,300));assert.equal(fs.statSync(pausedPart).mtimeMs,pausedMtime,'paused native writer must remain closed');
  slowTransfer=false;
  await win.webContents.executeJavaScript(`document.querySelector('[onclick="resumeSingleDownload(${pauseId})"]').click()`);
  for(let i=0;i<200;i++){await new Promise(r=>setTimeout(r,50));if(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name==='button-pause-resume.bin')`))break;}
  assert.deepEqual(fs.readFileSync(path.join(dir,'下载 files','button-pause-resume.bin')),slowBytes);
  assert.equal(externalRequests.length,0);
  console.log('ELECTRON_PAUSE_RESUME_BUTTON_OK');
  console.log('ELECTRON_PAGINATION_STALL_OK',JSON.stringify(controls));
 console.log('ELECTRON_PROGRESS_OK',JSON.stringify(displayed));
 console.log('ELECTRON_SMOKE',JSON.stringify({mode,state,errors,externalRequests}));
})().catch(async e=>{console.error('ELECTRON_SMOKE_ERROR',e.stack||e.message);console.error('BLOCKED_EXTERNAL_REQUESTS',JSON.stringify(externalRequests));fs.mkdirSync(path.join(root,'.evidence'),{recursive:true});const win=BrowserWindow.getAllWindows()[0];if(win&&!win.isDestroyed()){try{fs.writeFileSync(path.join(root,'.evidence','desktop-failure-'+process.platform+'.png'),(await win.webContents.capturePage()).toPNG());}catch(_) {}}process.exitCode=1}).finally(()=>{clearTimeout(timeout);server.closeAllConnections();server.close();app.exit(process.exitCode||0)});
