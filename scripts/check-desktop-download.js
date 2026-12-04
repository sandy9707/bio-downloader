const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert'),http=require('http'),crypto=require('crypto');
const root=process.cwd(),appRoot=process.env.BIODL_TEST_ASAR?path.resolve(process.env.BIODL_TEST_ASAR):root,dir=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-electron-batch-'));
process.env.HOME=dir;process.env.BIODL_DATA_DIR=path.join(dir,'profile');
const output=process.env.BIODL_TEST_EVIDENCE || path.join(root,'.evidence');fs.mkdirSync(output,{recursive:true});
const safety={pid:process.pid,profile:process.env.BIODL_DATA_DIR,home:dir,externalBlocked:[],cancelSignals:[],mockChecks:0,realBillingRequests:0};
// Fail closed before loading application dependencies: only fixture loopback HTTP is allowed.
const https=require('https');
for(const transport of [http,https]) for(const method of ['request','get']) {
 const original=transport[method];transport[method]=function(...args){
  const first=args[0];let host;
  try{host=typeof first==='string'||first instanceof URL?new URL(first).hostname:(first.hostname||first.host||'localhost').replace(/:\d+$/,'');}catch{}
  if(!['127.0.0.1','localhost','::1','[::1]'].includes(host)){safety.externalBlocked.push(String(host));throw Error('Offline fixture blocked external network: '+host);}
  return original.apply(this,args);
 };
}
if(global.fetch){const original=global.fetch;global.fetch=(url,...args)=>{if(!['127.0.0.1','localhost','[::1]'].includes(new URL(typeof url==='string'?url:url.url).hostname))throw Error('Offline fixture blocked fetch');return original(url,...args);};}
fs.mkdirSync(process.env.BIODL_DATA_DIR,{recursive:true});fs.writeFileSync(path.join(process.env.BIODL_DATA_DIR,'settings.json'),JSON.stringify({loggingEnabled:true,token:null,usageChoice:'accepted'}));
const {app,BrowserWindow,ipcMain,session}=require('electron');app.setPath('userData',process.env.BIODL_DATA_DIR);app.setPath('home',dir);app.setPath('downloads',path.join(dir,'downloads'));app.commandLine.appendSwitch('use-mock-keychain');app.setAppPath(appRoot);app.getVersion=()=>require(path.join(appRoot,'package.json')).version;
app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{const url=new URL(details.url);callback({cancel:!['file:','data:','devtools:'].includes(url.protocol)&&!['127.0.0.1','localhost','[::1]'].includes(url.hostname)});}));
if(appRoot!==root){Object.defineProperty(app,'isPackaged',{value:true});Object.defineProperty(process,'resourcesPath',{value:path.dirname(appRoot)});assert.equal(process.resourcesPath,path.dirname(appRoot));}
const axios=require(path.join(appRoot,'node_modules/axios/dist/node/axios.cjs'));axios.get=async()=>({data:{success:false,error:'Offline test fixture'}});let charges=0,remoteCommand=null,remoteAck=false;axios.post=async(url,body)=>{if(url.includes('/api/desktop-control/')){if(body.ack?.id===remoteCommand?.id){remoteAck=true;return {data:{success:true,command:null}};}return {data:{success:true,command:remoteCommand}};}assert(url.endsWith('/api/user/consume'));charges++;return {data:{success:true}}};
const mode='fixed';
// Simulate the app proxy inside the test process only. Forward exclusively to
// the ephemeral fixture origin, using the same explicit proxy path as production.
const proxied = new Set();
const proxyServer = http.createServer((req, res) => {
 let dest;
 try { dest = new URL(req.url); } catch { res.writeHead(400).end(); return; }
 if (dest.origin !== `http://127.0.0.1:${server.address().port}`) { res.writeHead(403).end(); return; }
 proxied.add(dest.pathname);
 const upstream = http.request(dest,{method:req.method,headers:req.headers}, reply => {
   res.writeHead(reply.statusCode, reply.headers); reply.pipe(res);
 });
 upstream.on('error', () => res.destroy()); res.on('close', () => upstream.destroy()); req.pipe(upstream);
});
const guard = require(path.join(appRoot,'src/main/bio-transfer-guard.js'));
const normalRoute = guard.transferRoute;
guard.transferRoute = (file, running) => {
 const local = new URL(file.url).origin === `http://127.0.0.1:${server.address().port}`;
 const route = normalRoute(file, running || local);
 if (local && route.proxy) route.proxy = {...route.proxy,port:proxyServer.address().port};
 return route;
};
const originalHandle=ipcMain.handle.bind(ipcMain);let releaseHubCheck;
ipcMain.handle=(channel,handler)=>originalHandle(channel,(event,args)=>{
 if(channel==='cancel-download')safety.cancelSignals.push(args??null);
 if(channel==='check-download-size'&&args.type==='sra_raw'&&args.inputVal==='SRR999999999'){safety.mockChecks++;return new Promise(resolve=>{releaseHubCheck=resolve;});}
 return handler(event,args);
});
require(path.join(appRoot,'main.js'));
ipcMain.removeHandler('clash-status');ipcMain.handle('clash-status',()=>true);
let slowTransfer=true;
const slowBytes=Buffer.alloc(32*1024*1024,42);
const bytes=Buffer.alloc(32768,42),server=http.createServer((req,res)=>{const bytes=req.url==='/slow'?slowBytes:Buffer.alloc(32768,42);let start=0,end=bytes.length-1;const range=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');if(range){start=Number(range[1]);if(range[2])end=Math.min(Number(range[2]),end);res.statusCode=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${bytes.length}`);}res.setHeader('Content-Length',end-start+1);res.setHeader('ETag','"desktop-fixture"');if(req.url==='/slow'&&req.method!=='HEAD'){let timer,at=start;const send=()=>{if(res.destroyed)return;const next=Math.min(end+1,at+(slowTransfer?4096:65536));res.write(bytes.subarray(at,next));at=next;if(at>end)res.end();else timer=setTimeout(send,slowTransfer?200:1);};res.on('close',()=>clearTimeout(timer));send();}else res.end(req.method==='HEAD'?undefined:bytes.subarray(start,end+1));});
function cleanupProfile(){
 const resolved=fs.realpathSync(dir);assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));assert(path.basename(resolved).startsWith('biodl-electron-batch-'));
 fs.rmSync(resolved,{recursive:true,force:true});safety.profileCleaned=!fs.existsSync(resolved);
 fs.writeFileSync(path.join(output,'desktop-download-safety.json'),JSON.stringify(safety,null,2));
}
app.on('quit',cleanupProfile);
const timeout=setTimeout(()=>{console.error('SMOKE_TIMEOUT');app.exit(2)},90000);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 await new Promise(r=>proxyServer.listen(0,'127.0.0.1',r));
 await app.whenReady();
 const win=BrowserWindow.getAllWindows()[0];win.webContents.setBackgroundThrottling(false); await new Promise(r=>win.webContents.once('did-finish-load',r));
 await new Promise(r=>setTimeout(r,1000));
 const errors=[];win.webContents.on('console-message',(_,level,message)=>{if(level>=2)errors.push(message)});
 const files=Array.from({length:3},(_,i)=>({name:`test${i}.bin`,url:`http://127.0.0.1:${server.address().port}/${i}`,size:bytes.length,md5:crypto.createHash('md5').update(bytes).digest('hex')}));
 await win.webContents.executeJavaScript(`currentUser={token:'fixture',trafficLimit:1e12,trafficConsumed:0};defaultDir=${JSON.stringify(path.join(dir,'下载 files'))};currentQueue=${JSON.stringify(files)};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
 let state;
 for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,200));state=await win.webContents.executeJavaScript(`({submitting:isSubmittingTransfers,active:activeDownloads.map(f=>({name:f.name,status:f.status})),completed:completedDownloads.length,failed:failedDownloads.length,reasons:failedDownloads.map(f=>f.failedReason),toast:document.getElementById('notificationToast').innerText})`);if(state.completed===3||state.failed)break;}
 assert.equal(state.completed,3,JSON.stringify({state,errors}));
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.every(f=>f.engine==='aria2')`),true);assert.equal(charges,3);assert.match(state.toast,/完成 3/);
 if(mode==='fixed'){
  await win.webContents.executeJavaScript(`switchTransferSubTab('completed');verifyAllCompletedMd5();`);
  for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`manualMd5Run===null`))break;}
  const verified=await win.webContents.executeJavaScript(`completedDownloads.map(f=>f.verification?.status)`);assert(verified.every(s=>s==='verified'),JSON.stringify(verified));assert.equal(charges,3);
 }
 const single={...files[0],name:'single.bin'};
 await win.webContents.executeJavaScript(`currentQueue=${JSON.stringify([single])};renderQueue();document.getElementById('btn-single-dl-0').click();`);
 let singleCount=0;
 for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,100));singleCount=await win.webContents.executeJavaScript(`completedDownloads.length`);if(singleCount===4)break;}
 assert.equal(singleCount,4,'single-file button must still complete');assert.equal(charges,4);
 // Native Electron: both user-requested entry points must actually download.
 for (const i of [0,1]) fs.writeFileSync(path.join(dir,'下载 files',files[i].name),Buffer.alloc(bytes.length,99));
 await win.webContents.executeJavaScript(`runCompletedMd5(completedDownloads.filter(f=>['test0.bin','test1.bin'].includes(f.name)))`);
 assert.equal(await win.webContents.executeJavaScript(`completedDownloads.filter(f=>f.verification?.status==='mismatch').length`),2);
 await win.webContents.executeJavaScript(`switchTransferSubTab('completed');document.getElementById('btnRedownloadMismatched').click();`);
 for(let i=0;i<150;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`!mismatchQueueBusy`))break;}
 assert.equal(charges,6,'one-click must redownload only two mismatches');
 let records=await win.webContents.executeJavaScript(`completedDownloads`);
 assert.equal(records.length,4,'replacement updates existing records');
 for(const file of files.slice(0,2)){const record=records.find(r=>r.name===file.name);assert.equal(record.verification.status,'verified');assert(record.backupPath);assert.deepEqual(fs.readFileSync(record.backupPath),Buffer.alloc(bytes.length,99));assert.deepEqual(fs.readFileSync(record.savePath),bytes);}
 fs.writeFileSync(path.join(dir,'下载 files',files[0].name),Buffer.alloc(bytes.length,77));
 await win.webContents.executeJavaScript(`verifyCompletedMd5(completedDownloads.findIndex(f=>f.name===${JSON.stringify(files[0].name)}))`);
 await win.webContents.executeJavaScript(`currentQueue=${JSON.stringify(files)};renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
 for(let i=0;i<150;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`completedDownloads.find(f=>f.name==='test0.bin')?.verification?.status==='verified' && !activeDownloads.some(f=>f.name==='test0.bin')`))break;}
 assert.equal(charges,7,'repaste all links redownloads only confirmed mismatch');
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
 assert.equal(await win.webContents.executeJavaScript(`currentQueue.length`),0,'handed-off draft disappears from hub');
  assert.equal(await win.webContents.executeJavaScript(`Boolean(document.getElementById('trans-status-'+activeDownloads.find(f=>f.name==='slow-progress.bin').originalIndex))`),true,'progress belongs to transfers');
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
 // Real window + localhost A transfer; only the SRA metadata B reply is mocked.
  await win.webContents.executeJavaScript(`switchTab('download-hub');document.querySelector('[data-type="sra_raw"]').click();document.getElementById('accInput-sra_raw').value='SRR999999999';document.getElementById('checkSizeBtn').click();`);
  for(let i=0;i<50&&!releaseHubCheck;i++)await new Promise(r=>setTimeout(r,50));
  assert(releaseHubCheck,'SRA check must reach mock IPC while A still runs');
  assert.equal(await win.webContents.executeJavaScript(`document.getElementById('checkSizeBtn').disabled`),true);
  await new Promise(r=>setTimeout(r,350));
  await win.webContents.executeJavaScript(`document.getAnimations().forEach(a=>a.finish())`);
  fs.writeFileSync(path.join(output,'hub-sra-check-A-running.png'),(await win.webContents.capturePage()).toPNG());
  const beforeCancel=await win.webContents.executeJavaScript(`activeDownloads.find(f=>f.originalIndex===${visible.originalIndex}).receivedBytes`);
  await win.webContents.executeJavaScript(`document.getElementById('cancelBtn').click()`);
  releaseHubCheck([{name:'STALE-B.sra',url:'https://example.invalid/stale',size:100}]);
  let afterCancel;
  for(let i=0;i<50;i++){await new Promise(r=>setTimeout(r,100));afterCancel=await win.webContents.executeJavaScript(`({task:activeDownloads.find(f=>f.originalIndex===${visible.originalIndex}),queue:currentQueue.length,checkDisabled:document.getElementById('checkSizeBtn').disabled})`);if(afterCancel.task?.receivedBytes>beforeCancel)break;}
  assert.equal(afterCancel.task?.status,'downloading');assert(afterCancel.task.receivedBytes>beforeCancel,'A bytes continue after B cancellation');
  assert.equal(afterCancel.queue,0,'cancelled B late result cannot enter hub');assert.equal(afterCancel.checkDisabled,false);assert.deepEqual(safety.cancelSignals,[]);
  fs.writeFileSync(path.join(output,'hub-sra-cancelled-A-running.png'),(await win.webContents.capturePage()).toPNG());
  await win.webContents.executeJavaScript(`document.getElementById('navTransfers').click()`);
  await new Promise(r=>setTimeout(r,350));
  await win.webContents.executeJavaScript(`switchTransferSubTab('downloading');document.getElementById('transferDownloadingList').scrollIntoView({block:'center'});document.getAnimations().forEach(a=>a.finish())`);
  await new Promise(r=>setTimeout(r,150));
  fs.writeFileSync(path.join(output,'hub-A-progress-after-cancel.png'),(await win.webContents.capturePage()).toPNG());
  safety.hubCancellation={transferId:visible.originalIndex,beforeBytes:beforeCancel,afterBytes:afterCancel.task.receivedBytes,mockChecks:safety.mockChecks,globalCancels:safety.cancelSignals.length};
  console.log('ELECTRON_HUB_CANCEL_ISOLATION_OK',JSON.stringify(safety.hubCancellation));
  slowTransfer=false;
 for(let i=0;i<200;i++){await new Promise(r=>setTimeout(r,100));if(await win.webContents.executeJavaScript(`completedDownloads.some(f=>f.fileObj?.originalIndex===${visible.originalIndex})`))break;}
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
  const queueCheck=await win.webContents.executeJavaScript(`(()=>{
    currentQueue=Array.from({length:1501},(_,i)=>({name:'q'+i,url:'https://example.test/'+i,size:100}));
    renderQueue();const first=document.querySelectorAll('#queueList .queue-item').length;
    queueSelection(false,'all');const zero=['downloadBtn','directDownloadBtn'].every(id=>document.getElementById(id).disabled);
    if(!zero) throw Error('撤销全部勾选后，两种批量下载均应停用');
    queueSelection(true);changeQueuePage(2);selectQueueItem(50,true);
    if(!document.getElementById('downloadBtn').textContent.includes('51')) throw Error('跨页仅选中了 51 项');
    removeQueueSelected();
    return {first,remaining:currentQueue.length,cards:document.querySelectorAll('#queueList .queue-item').length};
  })()`);
  assert.deepEqual(queueCheck,{first:50,remaining:1450,cards:50});
  console.log('ELECTRON_QUEUE_1500_OK',JSON.stringify(queueCheck));
  await win.webContents.executeJavaScript(`window.api.saveSettings({stagingEnabled:true,stagingDir:${JSON.stringify(path.join(dir,'stage'))}})`);
  const staged={name:'staged.bin',url:`http://127.0.0.1:${server.address().port}/stage`,size:bytes.length,originalIndex:777};
  await win.webContents.executeJavaScript(`window.api.startDownload([${JSON.stringify(staged)}],${JSON.stringify(path.join(dir,'external'))},'fixture',3)`);
  assert.deepEqual(fs.readFileSync(path.join(dir,'external','staged.bin')),bytes);
  const stagingRoot=path.join(dir,'stage');
  assert(fs.readdirSync(stagingRoot).every(folder=>!fs.existsSync(path.join(stagingRoot,folder,'staged.bin'))));
  console.log('ELECTRON_STAGING_END_TO_END_OK');
  const bridgeApi=require(path.join(appRoot,'src/main/desktop-command'));
  for(let i=0;i<50&&!fs.existsSync(path.join(process.env.BIODL_DATA_DIR,'desktop-command.json'));i++)await new Promise(r=>setTimeout(r,100));
  const guiDir=path.join(dir,'cli-visible');
  const receipt=await bridgeApi.callDesktop(process.env.BIODL_DATA_DIR,'submit',{type:'links',accession:`http://127.0.0.1:${server.address().port}/bridge`,output:guiDir});
  assert.equal(receipt.accepted,true);
  let shared;
  for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,100));shared=await bridgeApi.callDesktop(process.env.BIODL_DATA_DIR,'status');if(['finished','failed'].includes(shared.submission?.state))break;}
  assert.equal(shared.submission.state,'finished',JSON.stringify(shared));
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.savePath&&item.savePath.startsWith(${JSON.stringify(guiDir)}))`),true);
  console.log('ELECTRON_CLI_GUI_SHARED_OK',JSON.stringify({accepted:receipt.accepted,state:shared.submission.state,completed:shared.completed}));
  const remoteDir=path.join(dir,'website-visible');
  remoteCommand={id:crypto.randomUUID(),type:'links',accession:`http://127.0.0.1:${server.address().port}/website`,output:remoteDir};
  await win.webContents.executeJavaScript(`window.api.saveSettings({desktopRemoteEnabled:true,token:'fixture'})`);
  for(let i=0;i<250&&!remoteAck;i++)await new Promise(r=>setTimeout(r,100));
  assert.equal(remoteAck,true,'desktop polling must acknowledge website command');
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.savePath&&item.savePath.startsWith(${JSON.stringify(remoteDir)}))`),true);
  await win.webContents.executeJavaScript('window.api.saveSettings({desktopRemoteEnabled:false})');
  console.log('ELECTRON_WEBSITE_GUI_SHARED_OK');
  const beforeDirectCharges=charges;
  await win.webContents.executeJavaScript(`(async()=>{await window.api.saveSettings({stagingEnabled:false});currentQueue=[{name:'direct.bin',url:'http://127.0.0.1:${server.address().port}/direct',size:32768}];renderQueue();const oldQuota=currentUser.trafficLimit;currentUser.trafficLimit=0;try{await startDownload(true);}finally{currentUser.trafficLimit=oldQuota;}})()`);
  assert.equal(charges,beforeDirectCharges,'explicit direct download must not consume acceleration traffic');
  assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name==='direct.bin')`),true);
  const restoredDir=path.join(dir,'restored-direct');
   const restored={name:'renamed.bin',sourceName:'original.bin',url:`http://127.0.0.1:${server.address().port}/restored`,size:bytes.length,md5:crypto.createHash('md5').update(bytes).digest('hex'),folder:'run',targetDir:restoredDir,networkMode:'direct',engine:'aria2',originalIndex:9117,status:'paused'};
   const receiptRestored=await win.webContents.executeJavaScript(`(async()=>{activeDownloads.push(${JSON.stringify(restored)});await Promise.all([resumeSingleDownload(9117),resumeSingleDownload(9117)]);return completedDownloads.filter(row=>row.fileObj?.originalIndex===9117)})()`);
   assert.equal(receiptRestored.length,1);assert.equal(receiptRestored[0].engine,'aria2');assert.equal(receiptRestored[0].fileObj.networkMode,'direct');
   assert.equal(receiptRestored[0].fileObj.sourceName,restored.sourceName);assert.equal(charges,beforeDirectCharges);
   assert.deepEqual(fs.readFileSync(path.join(restoredDir,'run','renamed.bin')),bytes);
   console.log('ELECTRON_DIRECT_NO_CONSUME_OK');
   const integrityUI=await win.webContents.executeJavaScript(`(()=>{completedDownloads=[{name:'SRR-no-reference.sra',size:32768,completedAt:'fixture',verification:{status:'quick-checked',method:'quick',md5Requested:false}},{name:'mismatch.bin',size:32768,completedAt:'fixture',verification:{status:'mismatch',method:'md5',expectedMd5:'0'.repeat(32)}}];switchTransferSubTab('completed');renderCompletedList();return [...document.querySelectorAll('#transferCompletedList .transfer-item')].map(e=>e.innerText);})()`);
   assert(!/未做 MD5|未核验|校验 MD5/.test(integrityUI[0]));assert(/不一致/.test(integrityUI[1]));
   if(process.env.BIODL_UI_CAPTURE)fs.writeFileSync(process.env.BIODL_UI_CAPTURE,(await win.webContents.capturePage()).toPNG());
   console.log('ELECTRON_OPTIONAL_MD5_UI_OK',JSON.stringify(integrityUI));
  console.log('ELECTRON_PAGINATION_STALL_OK',JSON.stringify(controls));
 console.log('ELECTRON_PROGRESS_OK',JSON.stringify(displayed));
 assert(['/0','/1','/2','/slow'].every(p=>proxied.has(p)),JSON.stringify([...proxied]));
 assert(!proxied.has('/direct') && !proxied.has('/restored'),'direct transfers must bypass the fixture proxy');
 console.log('ELECTRON_SMOKE',JSON.stringify({mode,state,errors,charges}));
})().catch(e=>{console.error('ELECTRON_SMOKE_ERROR',e.message);process.exitCode=1}).finally(()=>{clearTimeout(timeout);proxyServer.closeAllConnections();proxyServer.close();server.closeAllConnections();server.close();app.exit(process.exitCode||0)});
