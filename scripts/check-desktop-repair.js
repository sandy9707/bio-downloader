'use strict';
// Run with the real Electron binary and shared read-only NODE_PATH. No packaging,
// production profile, public network, replacement scanner, or fake progress.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),crypto=require('node:crypto'),zlib=require('node:zlib');
const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),temp=fs.mkdtempSync(path.join(os.tmpdir(),'biodl-electron-repair-'));
assert.equal(process.cwd(),root,'run from the rebuild workspace');
process.env.BIODL_LITE_DATA_DIR=path.join(temp,'profile');
delete process.env.BIODL_HEADLESS;
for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])delete process.env[key];
process.env.NO_PROXY=process.env.no_proxy='*';
if(process.env.NODE_PATH)require('module').Module._initPaths();
const {app,BrowserWindow,session}=require('electron');
app.setAppPath(root);app.getVersion=()=>require(path.join(root,'package.json')).version;
// Select main's original packaged-resource BIN_DIR, but create only temporary
// test resources. This is not a product build or an ASAR/package acceptance.
Object.defineProperty(app,'isPackaged',{value:true});
Object.defineProperty(process,'resourcesPath',{value:path.join(temp,'resources')});
const resourceDir=path.join(process.resourcesPath,'bin','checkpoint');fs.mkdirSync(resourceDir,{recursive:true});
const source=path.join(root,'src/main/fastq-checkpoint-helper.c'),artifact='fastq-checkpoint-'+process.platform+'-'+process.arch,binary=path.join(resourceDir,artifact);
const build=spawnSync('clang',['-std=c11','-O2','-Wall','-Wextra','-Werror',source,'-lz','-o',binary],{encoding:'utf8'});
assert.equal(build.status,0,build.stderr);fs.chmodSync(binary,0o700);
const sha256=bytes=>crypto.createHash('sha256').update(bytes).digest('hex'),binaryBytes=fs.readFileSync(binary);
fs.writeFileSync(path.join(resourceDir,'manifest.json'),JSON.stringify({formatVersion:1,sourceSha256:sha256(fs.readFileSync(source)),artifacts:{[process.platform+'-'+process.arch]:{file:artifact,size:binaryBytes.length,sha256:sha256(binaryBytes)}}}));
console.log('ELECTRON_REPAIR_HELPER_COMPILED',JSON.stringify({platform:process.platform,arch:process.arch,size:binaryBytes.length,sha256:sha256(binaryBytes)}));
fs.mkdirSync(process.env.BIODL_LITE_DATA_DIR,{recursive:true});
fs.writeFileSync(path.join(process.env.BIODL_LITE_DATA_DIR,'settings.json'),JSON.stringify({loggingEnabled:true,usageChoice:'accepted',deepIntegrityCheck:true}));
const externalRequests=[],errors=[];
const isLoopback=host=>['127.0.0.1','localhost','::1','[::1]'].includes(String(host).toLowerCase());
for(const protocol of ['http','https']){
 const transport=require(protocol),original=transport.request;
 transport.request=function(...args){const input=args[0],o=typeof input==='string'||input instanceof URL?new URL(input):input||{},host=o.hostname||String(o.host||'localhost').replace(/:\d+$/,'');if(!isLoopback(host)){externalRequests.push(protocol+'://'+host+(o.path||o.pathname||''));throw Error('OFFLINE_TEST_BLOCKED: '+externalRequests.at(-1));}return original.apply(this,args);};
 transport.get=function(...args){const request=transport.request(...args);request.end();return request;};
}
app.on('web-contents-created',(_,contents)=>{contents.on('console-message',(_,level,message)=>{if(level>=2)errors.push(message);});contents.on('render-process-gone',(_,details)=>errors.push(JSON.stringify(details)));});
app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest((details,callback)=>{let blocked=false;try{const url=new URL(details.url);blocked=['http:','https:','ws:','wss:'].includes(url.protocol)&&!isLoopback(url.hostname);}catch(_){}if(blocked)externalRequests.push(details.url);callback({cancel:blocked});}));
const officialUrl='https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR310/032/SRR31022532/SRR31022532_1.fastq.gz';
// Synthetic bytes use the official-source identity solely for product eligibility;
// expected MD5 is the pristine fixture reference, NOT a public ENA-file checksum.
const record=Buffer.from('@r\nACGT\n+\n!!!!\n'),payload=zlib.gzipSync(Buffer.from(record.toString().repeat(300000)),{level:0}),expectedMd5=crypto.createHash('md5').update(payload).digest('hex');
const bad=Buffer.from(payload),damageAt=bad.indexOf(record,2*1024*1024);assert(damageAt>0);bad[damageAt]=33;
let heads=0,ranges=0,whole=0,guardRanges=0;const requests=[];
const server=http.createServer((req,res)=>{
 if(!['/guard','/reads'].includes(req.url)){console.log('ELECTRON_REPAIR_UNRELATED_REQUEST',req.method,req.url);res.writeHead(404);res.end();return;}
 try{
  requests.push({method:req.method,path:req.url,range:req.headers.range||null});
  assert(['/guard','/reads'].includes(req.url),'unexpected loopback URL '+req.url);
  if(req.url==='/reads'&&req.method==='HEAD'){heads++;res.writeHead(200,{etag:'"v1"','content-length':String(payload.length)});res.end();return;}
  if(!req.headers.range){whole++;res.writeHead(500);res.end();return;}
  const match=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);assert(match);const start=+match[1],end=+match[2];assert(start<=end&&end<payload.length);
  if(req.url==='/reads'){ranges++;assert.equal(req.headers['if-match'],'"v1"');}else guardRanges++;
  res.writeHead(206,{etag:'"v1"','content-range':`bytes ${start}-${end}/${payload.length}`,'content-length':end-start+1});res.end(payload.subarray(start,end+1));
 }catch(error){errors.push(error.stack);res.writeHead(500);res.end();}
});
require('../src/main/bio-transfer-guard').bioSource=url=>{assert.equal(url,officialUrl);return `http://127.0.0.1:${server.address().port}/guard`;};
const probe=require('../src/main/fastq-repair-probe'),fetcher=require('../src/main/fastq-repair-fetch'),realProbe=probe.probeRepairSource,realFetch=fetcher.fetchRepairRange;
const mapUrl=url=>{assert.equal(url,officialUrl);return `http://127.0.0.1:${server.address().port}/reads`;};
probe.probeRepairSource=(url,...args)=>realProbe(mapUrl(url),...args);
fetcher.fetchRepairRange=(url,...args)=>realFetch(mapUrl(url),...args);
let policyCalls=0,helperProgress=[],observationReady=false,resumed=false,loaderCalls=0,loadedBinary;
const loader=require('../src/main/checkpoint-resources'),realLoad=loader.loadCheckpointResources;
loader.loadCheckpointResources=async binDir=>{loaderCalls++;assert.equal(binDir,path.join(process.resourcesPath,'bin'));loadedBinary=await realLoad(binDir);assert.equal(loadedBinary,binary);return loadedBinary;};
const policy=require('../src/main/fastq-repair-policy'),realRepair=policy.repairMismatch;
policy.repairMismatch=options=>{
 policyCalls++;assert.equal(options.checkpointBinary,undefined,'main must resolve its own fixed resources');
 return realRepair({...options,checkControl:async context=>{
  await options.checkControl(context);
  // A bounded fixture-only observation window at a REAL helper progress tick.
  // Neither scanner nor progress is replaced. Recheck the original control after
  // delay so the actual row button can suspend the helper before its next ack.
  if(observationReady&&!resumed)await new Promise(resolve=>setTimeout(resolve,75));
  await options.checkControl(context);
 },onProgress:progress=>{if(progress.type==='progress'){helperProgress.push({...progress});if(progress.inputBytes>=1024*1024)observationReady=true;}options.onProgress?.(progress);}});
};
require('../main.js');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test,label,timeout=20000){const end=Date.now()+timeout;while(Date.now()<end){if(await test())return;await delay(20);}throw Error('Timed out: '+label);}
let win;
const timeout=setTimeout(()=>{console.error('ELECTRON_REPAIR_TIMEOUT',JSON.stringify({heads,ranges,guardRanges,helperProgress,externalRequests,errors}));app.exit(2);},90000);
(async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));await app.whenReady();
 win=BrowserWindow.getAllWindows()[0];assert(win);win.webContents.setBackgroundThrottling(false);
 if(win.webContents.isLoading())await new Promise(resolve=>win.webContents.once('did-finish-load',resolve));
 await delay(500);
 const dest=path.join(temp,'下载 files');fs.mkdirSync(dest);const name='SRR31022532_1.fastq.gz',filename=path.join(dest,name);fs.writeFileSync(filename,bad);
 const task={name,url:officialUrl,size:payload.length,md5:expectedMd5};
 await win.webContents.executeJavaScript(`defaultDir=${JSON.stringify(dest)};currentQueue=[${JSON.stringify(task)}];renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
 await until(()=>observationReady,'real helper progress before damaged record');
 assert.equal(policyCalls,1);assert.equal(loaderCalls,1);assert.equal(loadedBinary,binary);assert.equal(ranges,0,'pause must precede candidate fetch');
 const id=await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.name===${JSON.stringify(name)})?.originalIndex`);assert.notEqual(id,undefined);
 await win.webContents.executeJavaScript(`switchTab('transfers-tab');switchTransferSubTab('downloading');const button=document.querySelector('[onclick="pauseSingleDownload(${id})"]');if(!button)throw Error('original pause button missing');button.click();`);
 await until(()=>win.webContents.executeJavaScript(`activeDownloads.find(item=>item.originalIndex===${id})?.status==='paused'`),'original row paused');
 // Allow a prior UI event/control to settle, then require a stable 300ms window.
 await delay(100);const paused={heads,ranges,progress:helperProgress.length,bytes:fs.readFileSync(filename)};await delay(300);
 assert.equal(heads,paused.heads);assert.equal(ranges,paused.ranges,'paused repair must issue no source Range');assert.equal(helperProgress.length,paused.progress,'paused helper must not advance acknowledged scan');assert.deepEqual(fs.readFileSync(filename),paused.bytes);
 assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name===${JSON.stringify(name)})`),false);
 console.log('ELECTRON_REPAIR_REAL_HELPER_ROW_PAUSED_OK',JSON.stringify({heads,ranges,helperTicks:helperProgress.length,lastTick:helperProgress.at(-1),stableMs:300}));
 resumed=true;
 await win.webContents.executeJavaScript(`(()=>{const button=document.querySelector('[onclick="resumeSingleDownload(${id})"]');if(!button)throw Error('original resume button missing');button.click();})()`);
 await until(()=>win.webContents.executeJavaScript(`!isDownloading`),'repair completion',30000);
 const state=await win.webContents.executeJavaScript(`({completed:completedDownloads,failed:failedDownloads,active:activeDownloads})`);
 const completed=state.completed.find(item=>item.name===name);assert(completed,JSON.stringify({state,errors}));
 const verification=completed.verification;assert.equal(verification.status,'verified');assert.equal(verification.repair.status,'verified');assert.equal(verification.gzip,'passed');assert.equal(verification.checkpointScan.status,'structure-complete');assert.equal(verification.transport.status,'sampled');
 assert.deepEqual(fs.readFileSync(filename),payload);assert.equal(crypto.createHash('md5').update(fs.readFileSync(filename)).digest('hex'),expectedMd5);assert.deepEqual(zlib.gunzipSync(fs.readFileSync(filename)),Buffer.from(record.toString().repeat(300000)));
 const persisted=JSON.parse(fs.readFileSync(filename+'.biodl-verification.json','utf8'));assert.equal(persisted.verification.repair.status,'verified');assert.equal(persisted.verification.transport.status,'sampled');
 assert.equal(heads,1);assert.equal(ranges,1);assert.equal(whole,0);assert(guardRanges>0);assert(helperProgress.length>paused.progress);assert.equal(externalRequests.length,0,JSON.stringify(externalRequests));
 assert.equal(state.failed.length,0);assert.equal(errors.filter(message=>!message.includes('Insecure Content-Security-Policy')).length,0,JSON.stringify(errors));
 console.log('ELECTRON_REPAIR_REAL_HELPER_ROW_RESUME_MD5_GZIP_GUARD_OK',JSON.stringify({size:payload.length,expectedMd5,damageAt,heads,ranges,whole,guardRanges,helperTicks:helperProgress.length,verification,externalRequests,errors}));
 resumed=false;observationReady=false;const ticksBeforeCancel=helperProgress.length;
 const cancelledName='cancel-repair.fastq.gz',cancelledFile=path.join(dest,cancelledName);fs.writeFileSync(cancelledFile,bad);
 await win.webContents.executeJavaScript(`currentQueue=[${JSON.stringify({...task,name:cancelledName})}];renderQueue();document.getElementById('downloadBtn').disabled=false;document.getElementById('downloadBtn').click();`);
 await until(()=>observationReady&&helperProgress.length>ticksBeforeCancel,'second real helper scan');
 const cancelId=await win.webContents.executeJavaScript(`activeDownloads.find(item=>item.name===${JSON.stringify(cancelledName)})?.originalIndex`);assert.notEqual(cancelId,undefined);
 await win.webContents.executeJavaScript(`(()=>{const button=document.querySelector('[onclick="pauseSingleDownload(${cancelId})"]');if(!button)throw Error('second pause button missing');button.click();})()`);
 await until(()=>win.webContents.executeJavaScript(`activeDownloads.find(item=>item.originalIndex===${cancelId})?.status==='paused'`),'second scan paused');
 const beforeCancellation={heads,ranges};
 await win.webContents.executeJavaScript(`(()=>{const button=document.querySelector('[onclick="cancelSingleDownload(${cancelId})"]');if(!button)throw Error('paused cancel button missing');button.click();})()`);
 await win.webContents.executeJavaScript(`document.querySelector('[onclick="confirmDeleteTransfer(false)"]').click()`);
 await until(()=>win.webContents.executeJavaScript(`!isDownloading&&!activeDownloads.some(item=>item.originalIndex===${cancelId})`),'paused helper cancelled');
 assert.equal(heads,beforeCancellation.heads);assert.equal(ranges,beforeCancellation.ranges);assert.deepEqual(fs.readFileSync(cancelledFile),bad);
 assert.equal(await win.webContents.executeJavaScript(`completedDownloads.some(item=>item.name===${JSON.stringify(cancelledName)})`),false);
 const unlock=await require('proper-lockfile').lock(cancelledFile,{realpath:false,retries:0});await unlock();assert.equal(externalRequests.length,0);
 console.log('ELECTRON_REPAIR_PAUSED_CANCEL_ZERO_FETCH_LOCK_RELEASED_OK');
 console.log('ELECTRON_REPAIR_SUCCESS');
})().catch(async error=>{process.exitCode=1;console.error('ELECTRON_REPAIR_ERROR',error.stack||error);console.error('ELECTRON_REPAIR_DIAGNOSTICS',JSON.stringify({heads,ranges,whole,guardRanges,requests,helperProgress,externalRequests,errors}));if(win&&!win.isDestroyed()){try{console.error('ELECTRON_REPAIR_UI_STATE',JSON.stringify(await win.webContents.executeJavaScript(`({active:activeDownloads,completed:completedDownloads,failed:failedDownloads,toast:document.getElementById('notificationToast').innerText})`)));}catch(_) {}}}).finally(async()=>{
 clearTimeout(timeout);probe.probeRepairSource=realProbe;fetcher.fetchRepairRange=realFetch;loader.loadCheckpointResources=realLoad;policy.repairMismatch=realRepair;
 server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
 // Close the real window/bridge before deleting only our verified temp tree.
 if(win&&!win.isDestroyed())win.destroy();
 const absolute=fs.realpathSync(temp);assert.equal(path.dirname(absolute),fs.realpathSync(os.tmpdir()));assert(path.basename(absolute).startsWith('biodl-electron-repair-'));fs.rmSync(absolute,{recursive:true,force:true});
 app.exit(process.exitCode||0);
});
