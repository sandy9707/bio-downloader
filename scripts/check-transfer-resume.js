const assert=require('node:assert/strict'), fs=require('fs'), vm=require('vm'), path=require('path');
const source=fs.readFileSync(path.join(__dirname,'../renderer.js'),'utf8');
function harness(overrides={}) {
  const calls=[];
  const api={resumeDownload:async()=>({success:true,resumed:false}),
    startDownload:async(...args)=>calls.push(['download',...args]),...overrides};
  const context=vm.createContext({Date,Set,Promise,Array,Math,console,defaultDir:'new-default',
    maxConcurrentDownloadsSetting:2,currentQueue:[],tabStates:{},activeDownloads:[],failedDownloads:[],transferHistoryConflict:false,
    window:{api},document:{getElementById:()=>null},showToast:(...args)=>calls.push(['toast',...args]),
    switchTab(){},switchTransferSubTab(){},renderDownloadingList(){},renderFailedList(){},updateTransferCounts(){}});
  vm.runInContext(source.slice(source.indexOf('let nextTransferId'),source.indexOf('// ---- 全部任务操作')),context);
  vm.runInContext(source.slice(source.indexOf('async function resumeAllDownloads()'),source.indexOf('async function cancelAllDownloads()')),context);
  return {context,calls,api};
}
(async()=>{
  const published=harness();const delivered={name:'delivered.bin',url:'https://example.invalid/delivered',savePath:'/final/delivered.bin',delivery:{status:'published-cleanup-failed',automaticRedownload:false}};published.context.failedDownloads.push(delivered);
  await published.context.retryFailedDownload(0);await published.context.retryAllFailedDownloads();
  assert.equal(published.calls.filter(call=>call[0]==='download').length,0,'published cleanup failure must not resubmit transfer');assert.equal(published.context.failedDownloads[0],delivered);assert(published.calls.some(call=>call[0]==='toast'&&call[1].includes('已交付')));
  console.log('DELIVERY_CLEANUP_RETRY_BLOCKED_OK');
  const h=harness(), task={name:'partial.sra',url:'https://example.invalid/a',originalIndex:9,status:'paused',targetDir:'original-dir',engine:'native',networkMode:'direct',receivedBytes:100,md5:'12345678901234567890123456789012'};
  task.replacesTerminal={liveToken:'consumed-old-ack'};
  h.context.activeDownloads.push(task);
  await Promise.all([h.context.resumeSingleDownload(9),h.context.resumeSingleDownload(9)]);
  const starts=h.calls.filter(x=>Array.isArray(x)&&x[0]==='download');
  assert.equal(starts.length,1,'rapid double click must start only one transfer');
  assert.equal(starts[0][1][0].replacesTerminal,undefined,'resume cannot repeat consumed replacement acknowledgement');
  assert.equal(starts[0][2],'original-dir');
  assert.equal(starts[0][1][0].md5,task.md5,'resume must retain checksum across application restarts');
  assert.equal(starts[0][1][0].engine,'native','resume must keep the original engine');
  assert.equal(starts[0][1][0].networkMode,'direct');
  assert.equal(starts[0][3],'','resume must not supply a production account token');
  assert.equal(starts[0][4],2,'parallelism must retain its API argument position');
  h.api.startDownload=async()=>{throw Error('fixture startup failure');};task.status='paused';
  await h.context.resumeSingleDownload(9);
  assert.equal(task.status,'paused');assert.equal(task.receivedBytes,100);
  h.api.resumeDownload=async()=>({success:false,error:'OS resume failed'});
  await h.context.resumeSingleDownload(9);assert.equal(task.status,'paused');
  const f={name:'failed.sra',url:'https://example.invalid/b',targetDir:'failed-dir',fileObj:{md5:task.md5,engine:'aria2',targetDir:'failed-original-dir'}};
  h.context.failedDownloads.push(f);
  await h.context.retryFailedDownload(0);
  assert.equal(h.context.failedDownloads.length,0);
  assert.equal(h.context.activeDownloads[1].name,'failed.sra');
  assert.equal(h.context.activeDownloads[1].url,f.url);
  assert.equal(h.context.activeDownloads[1].targetDir,'failed-original-dir','per-task original path takes precedence over record/default path');
  assert.equal(h.context.activeDownloads[1].engine,'aria2');
  assert.equal(h.context.activeDownloads[1].networkMode,'direct');
  assert.equal(h.context.activeDownloads[1].md5,task.md5,'retry must retain the expected checksum');
  assert.equal(h.context.activeDownloads[1].status,'paused');
  const webRetry=harness({isElectron:false,startDownload:async(...args)=>{webRetry.calls.push(['submitted',...args]);throw Error('response lost');}});
  const webFailed={...f,originalIndex:777,liveToken:'fixture-retry-token',status:'failed'};
  webRetry.context.failedDownloads.push(webFailed); await webRetry.context.retryFailedDownload(0);
  assert.equal(webRetry.context.activeDownloads.length,0,'unknown Web acceptance must not create paused duplicate');
  assert.equal(webRetry.context.failedDownloads[0],webFailed);
  const submitted=webRetry.calls.find(call=>call[0]==='submitted')[1][0];
  assert.equal(submitted.replacesTerminal.liveToken,webFailed.liveToken);
  assert.equal(submitted.replacesTerminal.originalIndex,777);
  assert(webRetry.calls.some(call=>call[0]==='toast'&&call[1].includes('不要重复提交')));
  assert.equal(webRetry.context.transferHistoryConflict,true,'unknown accepted retry freezes old snapshots');
  await webRetry.context.retryFailedDownload(0); await webRetry.context.retryAllFailedDownloads();
  assert.equal(webRetry.calls.filter(call=>call[0]==='submitted').length,1,'unknown acceptance must block single and batch resubmission');
  const migrated=harness({isElectron:false,startDownload:async()=>{throw Error('response lost');}});
  migrated.context.failedDownloads.push({...f});await migrated.context.retryFailedDownload(0);
  assert.equal(migrated.context.transferHistoryConflict,true);assert.equal(migrated.context.activeDownloads.length,0);
  assert.equal(migrated.context.failedDownloads.length,1,'no-token legacy failures need the same acceptance protection');
  const awaiting=harness({isElectron:false});awaiting.context.failedDownloads.push({...f});
  awaiting.context.transferHistoryConflict=true;
  await awaiting.context.retryFailedDownload(0);
  assert.equal(awaiting.calls.filter(call=>call[0]==='download').length,0,'existing history conflict must prevent submission');
  const webSra=harness({isElectron:false,checkSize:async()=>[{name:'ERR123.sra',url:'https://download2.cncb.ac.cn/official',format:'sra'}],startDownload:async()=>{throw Error('response lost');}});
  webSra.context.failedDownloads.push({name:'ERR123.sra',url:'https://sra-pub-run-odp.s3.amazonaws.com/sra/ERR123/ERR123',targetDir:'old-dir'});
  await webSra.context.retryFailedDownload(0);
  assert.equal(webSra.context.transferHistoryConflict,true);assert.equal(webSra.context.activeDownloads.length,0);
  assert.equal(webSra.context.failedDownloads.length,1);
  assert(webSra.calls.some(call=>call[0]==='toast'&&call[1].includes('不要重复提交')));
  const querying=harness({isElectron:false,checkSize:async()=>{querying.context.transferHistoryConflict=true;return [{name:'ERR123.sra',url:'https://download2.cncb.ac.cn/official',format:'sra'}];}});
  const queryRecord={...webSra.context.failedDownloads[0]};querying.context.failedDownloads.push(queryRecord);
  await querying.context.retryFailedDownload(0);
  assert.equal(querying.calls.filter(call=>call[0]==='download').length,0,'freeze during source query must stop submission');
  assert.equal(querying.context.failedDownloads[0],queryRecord);assert.equal(querying.context.activeDownloads.length,0);
  const legacy=harness({checkSize:async(type)=>{assert.equal(type,'sra_raw');return [{name:'ERR123.sra',url:'https://download2.cncb.ac.cn/official',format:'sra'}];},startDownload:async()=>{throw Error('startup rejected');}});
  const legacyRecord={name:'ERR123.sra',url:'https://sra-pub-run-odp.s3.amazonaws.com/sra/ERR123/ERR123',fileObj:{targetDir:'old-dir'}};
  legacy.context.failedDownloads.push(legacyRecord);
  await legacy.context.retryFailedDownload(0);
  assert.equal(legacy.context.failedDownloads.length,1);
  assert.equal(legacy.context.activeDownloads.length,0,'rejected legacy SRA retry must not leave waiting ghosts');
  await legacy.context.retryFailedDownload(0);
  assert.equal(legacy.context.failedDownloads.length,1);assert.equal(legacy.context.activeDownloads.length,0);
  legacy.api.checkSize=async()=>[{name:'ERR123.fastq.gz',format:'fastq'}];
  await legacy.context.retryFailedDownload(0);
  assert.equal(legacy.context.failedDownloads.length,1,'different-format result must retain original SRA failure');
  assert.equal(legacy.context.activeDownloads.length,0);
  let queries=0, release;
  const gate=new Promise(resolve=>{release=resolve;});
  const double=harness({checkSize:async()=>{queries++;await gate;return [{name:'ERR123.sra',format:'sra',url:'https://download2.cncb.ac.cn/official'}];}});
  double.context.failedDownloads.push({...legacyRecord,originalIndex:778,liveToken:'fixture-sra-token',status:'failed',targetDir:'old-dir'});
  const first=double.context.retryFailedDownload(0), second=double.context.retryFailedDownload(0);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(queries,1,'double retry must not issue duplicate metadata queries');
  release(); await Promise.all([first,second]);
  assert.equal(double.calls.filter(call=>call[0]==='download').length,1);
  const replacement=double.calls.find(call=>call[0]==='download')[1][0].replacesTerminal;
  assert.equal(replacement.originalIndex,778);assert.equal(replacement.status,'failed');
  assert.equal(double.context.activeDownloads.length,1);assert.equal(double.context.failedDownloads.length,0);
  // Live suspended processes resume in place without submitting a duplicate batch.
  const live=harness({resumeDownload:async()=>({success:true,resumed:true})});
  live.context.activeDownloads.push({...task,status:'paused'});
  await live.context.resumeSingleDownload(9);
  assert.equal(live.context.activeDownloads[0].status,'downloading');
  assert.equal(live.calls.filter(x=>Array.isArray(x)&&x[0]==='download').length,0);

  // Deferred control rejection must never mutate a replacement or resubmit it.
  for (const action of ['pause', 'resume']) {
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    const rejected=harness({[action+'Download']:()=>gate});
    const original={...task,status:action==='pause'?'downloading':'paused'};
    const replacement={...task,name:'new-generation.sra',status:'waiting',liveToken:'new-generation'};
    rejected.context.activeDownloads.push(original);
    const pending=action==='pause'?rejected.context.pauseSingleDownload(9):rejected.context.resumeSingleDownload(9);
    rejected.context.activeDownloads.splice(0,1,replacement);
    release({success:false,error:'任务已结束或已被替换'});
    await pending;
    assert.equal(rejected.context.activeDownloads[0],replacement);
    assert.equal(replacement.status,'waiting');
    assert.equal(original.status,action==='pause'?'downloading':'paused');
    assert.equal(rejected.calls.filter(call=>call[0]==='download').length,0,'stale control rejection cannot resubmit');
    assert(rejected.calls.some(call=>call[0]==='toast'&&call[1]==='任务已结束或已被替换'&&call[2]==='error'));
    console.log('RENDERER_STALE_CONTROL_REJECTED_OK',action);
  }

  // The original resume-all action respects selection and each task's own path/engine.
  const all=harness();
  const resumed=Array.from({length:3},(_,i)=>({...task,originalIndex:30+i,status:'paused',targetDir:'dir-'+i,engine:['native','aria2','axel'][i]}));
  all.context.activeDownloads.push(...resumed);
  vm.runInContext("selectedTransferKeys.downloading.add('31')",all.context);
  await all.context.resumeAllDownloads();
  await new Promise(resolve=>setImmediate(resolve));
  let allStarts=all.calls.filter(x=>Array.isArray(x)&&x[0]==='download');
  assert.equal(allStarts.length,1,'resume-all must limit itself to selected paused tasks');
  assert.equal(allStarts[0][2],'dir-1');assert.equal(allStarts[0][1][0].engine,'aria2');
  assert.equal(resumed[0].status,'paused');assert.equal(resumed[2].status,'paused');
  vm.runInContext('selectedTransferKeys.downloading.clear()',all.context);
  await all.context.resumeAllDownloads();
  await new Promise(resolve=>setImmediate(resolve));
  allStarts=all.calls.filter(x=>Array.isArray(x)&&x[0]==='download');
  assert.equal(allStarts.length,3,'unselected resume-all must resume every remaining paused task exactly once');
  assert.deepEqual(new Set(allStarts.map(call=>call[2])),new Set(['dir-0','dir-1','dir-2']));
  assert.deepEqual(new Set(allStarts.map(call=>call[1][0].engine)),new Set(['native','aria2','axel']));
  assert.ok(allStarts.every(call=>call[1][0].networkMode==='direct'&&call[3]===''&&call[4]===2));

  let running=0,peak=0;
  const many=harness({startDownload:async()=>{running++;peak=Math.max(peak,running);await new Promise(r=>setTimeout(r,10));running--;}});
  many.context.failedDownloads.push(...Array.from({length:5},(_,i)=>({name:'file'+i,url:'https://example.invalid/'+i})));
  await many.context.retryAllFailedDownloads();assert.equal(peak,2);assert.equal(many.context.failedDownloads.length,0);
  assert.equal(new Set(many.context.activeDownloads.map(x=>x.originalIndex)).size,5);
  console.log('恢复下载回归通过: 直连免账号、原目录与原引擎、重复点击、启动失败保留、使用声明拒绝保留、批量重试并发');
})().catch(error=>{console.error(error);process.exitCode=1;});
