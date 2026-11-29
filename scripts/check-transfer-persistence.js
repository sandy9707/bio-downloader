const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
const { createTransfersStore } = require('../src/main/transfers-store');
const root = path.resolve(__dirname, '..');
const renderer = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-transfers-test-'));
const filename = path.join(temp, 'data', 'transfers.json');
const store = createTransfersStore(filename);
const fixture = {
  completed: [{ name: 'done.sra', savePath: 'D:\\data\\done.sra' }],
  failed: [{ name: 'retry.sra', url: 'https://example.invalid/retry' }],
  active: [
    { name: 'running.sra', url: 'https://example.invalid/running', originalIndex: 0, status: 'downloading', percentage: 25, receivedBytes: 256, engine: 'native', networkMode: 'direct', targetDir: 'D:\\original', md5: '12345678901234567890123456789012' },
    { name: 'queued.sra', originalIndex: 1, status: 'waiting', targetDir: 'D:\\original' },
    { name: 'paused.sra', originalIndex: 2, status: 'paused', targetDir: 'D:\\original' }
  ],
  extraction: []
};

function harness(historyStore, cache = new Map()) {
  const events = {}, listeners = {}, messages = [];
  const context = vm.createContext({
    console: { error() {}, warn() {} }, Date, JSON, Object, Array,
    currentQueue: [], completedDownloads: [], failedDownloads: [], activeDownloads: [], defaultDir: 'C:\\new-default',
    localStorage: { getItem: key => cache.get(key) || null, setItem: (key, value) => cache.set(key, value) },
    setTimeout: fn => { events.timer = fn; return 1; }, clearTimeout: () => { delete events.timer; },
    document: { getElementById: () => null },
    showToast: (...args) => messages.push(args),
    renderCompletedList() {}, renderFailedList() {}, renderDownloadingList() {}, updateGlobalTotalSpeed() {},
    window: {
      addEventListener: (name, fn) => { events[name] = fn; },
      api: {
        getTransfersHistory: async () => historyStore.read(),
        saveTransfersHistory: async data => historyStore.save(JSON.parse(JSON.stringify(data))),
        flushTransfersHistory: data => historyStore.save(JSON.parse(JSON.stringify(data))),
        onDownloadStatus: fn => { listeners.status = fn; },
        onDownloadProgress: fn => { listeners.progress = fn; }
      }
    }
  });
  vm.runInContext(renderer.slice(renderer.indexOf('function transferProgressView('), renderer.indexOf('function matchesTransferSearch(')), context);
  vm.runInContext(renderer.slice(renderer.indexOf('const connectionSamples ='), renderer.indexOf('function renderDownloadingList()')), context);
  vm.runInContext(renderer.split('\n').find(line => line.startsWith('const transferPathKey =')), context);
  const start = renderer.indexOf('// Persist every transfer category');
  const end = renderer.indexOf('// 载入历史与并发数', start);
  vm.runInContext(renderer.slice(start, end), context);
  context.updateTransferCounts = () => context.syncTransfersToStorage();
  vm.runInContext(renderer.slice(renderer.indexOf('function handleDownloadStatus('), renderer.indexOf('// 绑定到 window 暴露给 HTML 属性')), context);
  return { context, events, listeners, cache, messages };
}

(async () => {
  assert.equal(store.read().exists, false);
  const deliveryUi=harness(store);await deliveryUi.context.loadTransferHistory({});deliveryUi.context.activeDownloads=[{name:'delivered.bin',url:'https://example.invalid/delivered',originalIndex:909,targetDir:'/final'}];
  const delivery={status:'published-cleanup-failed',publishedPath:'/final/delivered.bin',contentVerified:true,automaticRedownload:false};
  deliveryUi.listeners.status({index:909,status:'failed',savePath:'/final/delivered.bin',speed:'文件已校验并交付；清理失败，勿重复下载',verification:{status:'verified'},delivery});
  assert.equal(deliveryUi.context.failedDownloads[0].delivery.status,'published-cleanup-failed');assert.equal(deliveryUi.context.failedDownloads[0].verification.status,'verified');
  assert(deliveryUi.messages.some(args=>args[0].includes('已交付，清理待处理')&&args[1]==='warning'));
  deliveryUi.events.beforeunload();
  assert.equal(store.read().failed[0].delivery.automaticRedownload,false);
  const deliveryReload=harness(store);await deliveryReload.context.loadTransferHistory({});assert.equal(deliveryReload.context.failedDownloads[0].delivery.publishedPath,'/final/delivered.bin');
  console.log('RENDERER_DELIVERY_CLEANUP_HISTORY_OK');
  store.save({active:[],completed:[],failed:[],extraction:[]});
  const webFixture = harness({ read: () => ({ exists: true, active: [
    { name: 'live', originalIndex: 77, live: true, status: 'downloading', targetDir: '/live' },
    { name: 'old', originalIndex: 78, status: 'downloading', targetDir: '/old' }
  ] }) });
  webFixture.context.window.api.isElectron = false;
  await webFixture.context.loadTransferHistory({});
  assert.equal(webFixture.context.activeDownloads[0].originalIndex, 77);
  assert.equal(webFixture.context.activeDownloads[0].status, 'downloading');
  assert.equal(webFixture.context.activeDownloads[0].restored, false);
  assert.equal(webFixture.context.activeDownloads[1].status, 'paused');
  assert.notEqual(webFixture.context.activeDownloads[1].originalIndex, 78);
  const samePath = harness({ read: () => ({ exists: true, completed: [{ name: 'same.bin', savePath: '/live/same.bin', liveToken: 'old-completion' }], active: [
    { name: 'same.bin', url: 'https://example.test/same', originalIndex: 79, live: true, status: 'downloading', targetDir: '/live', liveToken: 'new-completion' }
  ] }), save: () => ({}) });
  samePath.context.window.api.isElectron = false; await samePath.context.loadTransferHistory({});
  samePath.listeners.status({ index: 79, status: 'completed', savePath: '/live/same.bin', liveToken: 'new-completion' });
  assert.equal(samePath.context.completedDownloads.length, 2, 'Web must not silently remove distinct terminal identities by path');
  assert.equal(samePath.context.completedDownloads[0].liveToken, 'new-completion');
  assert.equal(samePath.context.completedDownloads[1].liveToken, 'old-completion');
  let conflictWrites = 0;
  const conflictUi = harness({ read: () => ({ exists: true, active: [] }), save: () => { conflictWrites++; throw Object.assign(Error('updated'), { code: 'TRANSFER_HISTORY_CONFLICT' }); } });
  await conflictUi.context.loadTransferHistory({});
  conflictUi.context.syncTransfersToStorage(); await Promise.resolve(); await Promise.resolve();
  assert(conflictUi.messages.some(args => args[0].includes('刷新页面')));
  assert(!conflictUi.messages.some(args => args[0].includes('剩余空间')));
  conflictUi.context.syncTransfersToStorage(); conflictUi.events.beforeunload();
  assert.equal(conflictWrites, 1, 'conflicted renderer must stop autosave and unload writes');
  const recoveryUi = harness({ read: () => ({ exists: true, active: [], completed: [{ name: 'server-result' }], failed: [] }), save: () => ({}) });
  recoveryUi.context.window.api.isElectron = false;
  recoveryUi.context.transferHistoryConflict = true;
  await recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.transferHistoryConflict, false);
  assert.equal(recoveryUi.context.completedDownloads[0].name, 'server-result');
  let releaseRead;
  // The first read races the event. The stable-read loop then requests a fresh snapshot.
  recoveryUi.context.window.api.getTransfersHistory = () => releaseRead
    ? Promise.resolve({ active: [], completed: [], failed: [] })
    : new Promise(resolve => { releaseRead = resolve; });
  recoveryUi.context.transferHistoryConflict = true;
  const racingRecovery = recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.recoverTransferHistory(), racingRecovery, 'concurrent recovery must share one read');
  recoveryUi.context.transferEventRevision++;
  releaseRead({ active: [], completed: [], failed: [] }); await racingRecovery;
  assert.equal(recoveryUi.context.transferHistoryConflict, true);
  assert.equal(recoveryUi.context.completedDownloads[0].name, 'server-result', 'racing read must not overwrite newer UI state');
  recoveryUi.context.window.api.getTransfersHistory = async () => { throw Error('fixture disconnected'); };
  await recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.transferHistoryConflict, true, 'failed authority read must not unfreeze writes');
  assert.equal(recoveryUi.context.completedDownloads[0].name, 'server-result');
  assert.equal(recoveryUi.context.transferRecovery, null, 'failed read releases single-flight slot without retrying snapshot');
  assert(recoveryUi.messages.some(args => args[0].includes('刷新页面')));
  const localPending = { originalIndex: 808, name: 'not-accepted.bin', url: 'https://example.test/pending', targetDir: '/pending', status: 'paused', startupError: 'request rejected' };
  recoveryUi.context.completedDownloads = [];
  recoveryUi.context.activeDownloads.push(localPending);
  recoveryUi.context.window.api.getTransfersHistory = async () => ({ active: [], completed: [], failed: [] });
  await recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.activeDownloads[0], localPending, 'authority recovery must preserve unacknowledged local task objects');
  assert(recoveryUi.messages.at(-1)[0].includes('保留当前页面'));
  assert(recoveryUi.messages.at(-1)[0].includes('暂勿刷新或重复提交'));
  assert.equal(recoveryUi.context.transferHistoryConflict, true);
  recoveryUi.context.window.api.getTransfersHistory = async () => ({ active: [{ ...localPending, status: 'waiting' }], completed: [], failed: [] });
  await recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.activeDownloads[0], localPending, 'disk-only pending is not proof of pool acceptance and must not be re-IDed');
  assert.equal(recoveryUi.context.transferHistoryConflict, true);
  recoveryUi.context.window.api.getTransfersHistory = async () => ({ active: [], completed: [{ ...localPending, status: 'completed', liveToken: 'server-accepted' }], failed: [] });
  await recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.activeDownloads.length, 0);
  assert.equal(recoveryUi.context.completedDownloads[0].originalIndex, 808);
  assert.equal(recoveryUi.context.transferHistoryConflict, false, 'matching server terminal safely replaces local pending');
  const acceptedLocal = { ...localPending, status: 'downloading', liveToken: 'accepted-generation-a' };
  recoveryUi.context.completedDownloads = [];
  recoveryUi.context.activeDownloads = [acceptedLocal]; recoveryUi.context.transferHistoryConflict = true;
  recoveryUi.context.window.api.getTransfersHistory = async () => ({ active: [{ ...acceptedLocal, live: true, liveToken: 'accepted-generation-b' }], completed: [], failed: [] });
  await recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.activeDownloads[0], acceptedLocal, 'same numeric ID cannot authorize replacement by different task generation');
  assert.equal(recoveryUi.context.transferHistoryConflict, true);
  recoveryUi.context.window.api.getTransfersHistory = async () => ({ active: [{ ...acceptedLocal, live: true }], completed: [], failed: [] });
  await recoveryUi.context.recoverTransferHistory();
  assert.equal(recoveryUi.context.activeDownloads[0].originalIndex, acceptedLocal.originalIndex);
  assert.equal(recoveryUi.context.activeDownloads[0].liveToken, acceptedLocal.liveToken);
  assert.equal(recoveryUi.context.transferHistoryConflict, false);
  recoveryUi.context.activeDownloads = [];
  for (const field of ['completed', 'failed']) {
    const localTerminal = { name: 'unsaved.bin', url: 'https://example.test/unsaved', savePath: '/unsaved.bin', liveToken: 'unsaved-' + field };
    recoveryUi.context[field + 'Downloads'] = [localTerminal]; recoveryUi.context.transferHistoryConflict = true;
    recoveryUi.context.window.api.getTransfersHistory = async () => ({ active: [], completed: [], failed: [] });
    await recoveryUi.context.recoverTransferHistory();
    assert.equal(recoveryUi.context[field + 'Downloads'][0], localTerminal, 'unsaved local terminal must survive authoritative recovery');
    assert.equal(recoveryUi.context.transferHistoryConflict, true);
    recoveryUi.context.window.api.getTransfersHistory = async () => ({ active: [], completed: [], failed: [], [field]: [{ ...localTerminal }] });
    await recoveryUi.context.recoverTransferHistory();
    assert.equal(recoveryUi.context.transferHistoryConflict, false);
    recoveryUi.context[field + 'Downloads'] = [];
  }
  // Two independent processes use the actual disk store, including Windows destination strings.
  const modulePath = path.join(root, 'src/main/transfers-store.js');
  execFileSync(process.execPath, ['-e', `require(${JSON.stringify(modulePath)}).createTransfersStore(process.argv[1]).save(JSON.parse(require('fs').readFileSync(0,'utf8')))`, filename], { input: JSON.stringify(fixture) });
  const restarted = JSON.parse(execFileSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(modulePath)}).createTransfersStore(process.argv[1]).read()))`, filename], { encoding: 'utf8' }));
  assert.equal(restarted.active.length, 3);
  assert.equal(restarted.extraction.length, 0, 'Lite retains an empty compatibility category, not Extraction jobs');
  assert.equal(restarted.active[0].engine, 'native');
  assert.equal(restarted.completed.length, 1);
  assert.equal(restarted.failed.length, 1);

  const h = harness(store);
  h.context.syncTransfersToStorage();
  assert.equal(store.read().active.length, 3, 'an uninitialized renderer must not erase disk history');
  await h.context.loadTransferHistory({ defaultDir: 'C:\\new-default' });
  assert.ok(h.context.activeDownloads.every(t => t.status === 'paused' && t.originalIndex > 9999));
  assert.equal(h.context.activeDownloads[0].targetDir, 'D:\\original');
  assert.equal(h.context.activeDownloads[0].engine, 'native', 'restart must preserve the original engine');
  assert.ok(h.context.activeDownloads.every(task => task.networkMode === 'direct'), 'restored Lite tasks must remain direct');

  const active = h.context.activeDownloads[0];
  assert.equal(active.md5, fixture.active[0].md5, 'checksum must survive history recovery');
  const progress = { index: active.originalIndex, percentage: 50, speed: '1 MB/s', receivedBytes: 512, totalBytes: 1024 };
  h.listeners.progress(progress);
  assert.equal(active.receivedBytes, 256, 'restored paused tasks ignore stale progress');
  h.listeners.status({ index: active.originalIndex, status: 'downloading' });
  h.listeners.progress(progress);
  h.events.beforeunload();
  assert.equal(store.read().active[0].receivedBytes, 512, 'quit must flush progress without waiting for debounce');
  h.listeners.status({ index: active.originalIndex, status: 'completed', historySaveError: 'injected history ENOSPC', liveToken: 'test-live-token', targetDir: active.targetDir, savePath: 'D:\\original\\running.sra', verification: { status: 'verified', actualMd5: active.md5 } });
  assert(h.messages.some(args => args[0].includes('未能持久保存') && args[0].includes('不要重复下载')));
  assert.equal(store.read().active.length, 2);
  assert.equal(store.read().completed.length, 2, 'terminal event must persist only one final category');
  assert.equal(store.read().completed[0].verification.status, 'verified');
  assert.equal(store.read().completed[0].originalIndex, active.originalIndex);
  assert.equal(store.read().completed[0].targetDir, active.targetDir);
  assert.equal(store.read().completed[0].liveToken, 'test-live-token');
  assert.equal(store.read().completed[0].status, 'completed');
  assert.equal(store.read().completed[0].fileObj.md5, active.md5);
  assert.equal(store.read().completed[0].fileObj.engine, active.engine);
  assert.equal(store.read().completed[0].fileObj.networkMode, 'direct');
  const pending = h.context.activeDownloads[0];
  pending.source = 'cncb'; pending.format = 'sra'; pending.engine = 'aria2';
  pending.sourceDiscovery = { state: 'official_file_link', url: pending.url };
  h.listeners.status({ index: pending.originalIndex, status: 'failed', savePath: 'D:\\original\\bad.fastq.gz', md5: active.md5, verification: { status: 'failed', actualMd5: 'bad-checksum' } });
  assert.equal(store.read().failed[0].fileObj.md5, active.md5);
  assert.equal(store.read().failed[0].fileObj.engine, 'aria2');
  assert.equal(store.read().failed[0].fileObj.source, 'cncb');
  assert.equal(store.read().failed[0].fileObj.format, 'sra');
  assert.equal(store.read().failed[0].fileObj.sourceDiscovery.state, 'official_file_link');
  assert.equal(store.read().failed[0].fileObj.url, pending.url);
  assert.equal(store.read().failed[0].verification.actualMd5, 'bad-checksum');
  assert.equal(store.read().failed[0].savePath, 'D:\\original\\bad.fastq.gz');

  const hraIdentity = { hraAccession:'HRA000001', run:'HRR123456', source:'cncb', format:'fastq', folder:'HRR123456' };
  for (const [status, transport, isFtp] of [['failed','ftp',true],['completed','auto',false]]) {
    const url = `${isFtp ? 'ftp://download.big.ac.cn' : 'https://download.cncb.ac.cn'}/gsa-human/HRA000001/HRR123456/sample.fq.gz`;
    const entry = { ...hraIdentity, url, transport, isFtp, originalIndex:707, name:'sample.fq.gz', targetDir:'/fixture' };
    h.context.activeDownloads = [entry];
    h.listeners.status({index:707,status,savePath:'/fixture/HRR123456/sample.fq.gz'});
    const retry = store.read()[status][0].fileObj;
    for (const key of ['url','hraAccession','run','source','format','transport','isFtp']) assert.equal(retry[key],entry[key]);
  }

  // Persisted verification warnings must remain visible in the completed list.
  const cards = [];
  const ui = vm.createContext({
    completedDownloads: [{ name: 'unverified.fastq.gz', verification: { status: 'unavailable' } }, { name: 'old.bin', skip: true }, { name: 'mismatch.gz', verification: { status: 'mismatch' } }, { name: 'quick.gz', verification: { status: 'quick-checked' } }],
    document: {
      getElementById: id => id === 'transferCompletedList' ? { querySelectorAll: () => [], appendChild: card => cards.push(card) } : null,
      createElement: () => ({ dataset: {} })
    },
    matchesTransferSearch: () => true, getFileTypeIcon: () => '', transferSourceLabel: () => '', formatBytes: () => '', escapeHtml: value => value
  });
  vm.runInContext(renderer.slice(renderer.indexOf('function renderCompletedList()'), renderer.indexOf('function renderFailedList()')), ui);
  ui.renderCompletedList();
  assert.match(cards[0].innerHTML, /MD5 未核验/);
  assert.match(cards[1].innerHTML, /大小匹配/);
  assert.ok(!cards[1].innerHTML.includes('已校验'), 'old size-only skips must not claim checksum verification');
  assert.match(cards[2].innerHTML, /与参考值不一致，需核对/);
  assert.match(cards[3].innerHTML, /快速检查通过（未做 MD5）/);

  // Existing empty histories are not repopulated from stale browser cache.
  store.save({ completed: [], failed: [], active: [], extraction: [] });
  const cleared = harness(store, new Map([['completed_downloads', JSON.stringify(fixture.completed)]]));
  await cleared.context.loadTransferHistory();
  assert.equal(cleared.context.completedDownloads.length, 0);
  // Migration retains 2.0.41 completed/failed files and localStorage-only histories.
  const legacyPath = path.join(temp, 'legacy.json');
  fs.writeFileSync(legacyPath, JSON.stringify({ completed: fixture.completed, failed: fixture.failed }));
  const legacy = createTransfersStore(legacyPath);
  legacy.save({ active: fixture.active });
  assert.equal(legacy.read().completed.length, 1);
  const migrated = harness(createTransfersStore(path.join(temp, 'new.json')), new Map([['failed_downloads', JSON.stringify(fixture.failed)]]));
  await migrated.context.loadTransferHistory();
  assert.equal(migrated.context.failedDownloads.length, 1);
  migrated.context.syncTransfersToStorage();

  const oldEmptyPath=path.join(temp,'old-empty.json');
  fs.writeFileSync(oldEmptyPath,JSON.stringify({completed:[],failed:[]}));
  const oldEmpty=harness(createTransfersStore(oldEmptyPath),new Map([['failed_downloads',JSON.stringify(fixture.failed)]]));
  await oldEmpty.context.loadTransferHistory();
  assert.equal(oldEmpty.context.failedDownloads.length,1,'2.0.41 empty disk file must migrate legacy browser records');

  // Corrupt primary recovers from a readable backup; two corrupt files remain untouched.
  store.save(fixture);
  store.save(fixture);
  fs.writeFileSync(filename, '{}');
  assert.equal(createTransfersStore(filename).read().active.length, 3);
  store.save({ failed: [] });
  assert.equal(store.read().active.length, 3);
  assert.equal(JSON.parse(fs.readFileSync(filename+'.bak')).active.length,3);
  fs.writeFileSync(filename, '{broken');
  fs.writeFileSync(filename + '.bak', '{broken-backup');
  assert.throws(() => store.save({ completed: [] }));
  assert.equal(fs.readFileSync(filename, 'utf8'), '{broken');

  const boot = renderer.slice(renderer.indexOf("window.addEventListener('DOMContentLoaded', async () => {"), renderer.indexOf('// 【主题切换】'));
  assert.ok(boot.includes('await initTransfersAndSettings'), 'Lite must initialize local history at startup');
  assert.ok(!/verifyToken|currentUser|initExtraction|startClash|loadPackages/.test(boot), 'local startup must not depend on account, Extraction, store or proxy initialization');
  assert.ok(renderer.includes('const dir = file.targetDir || defaultDir'), 'resuming must use the original destination');
  console.log('传输持久化回归通过：跨进程重启、下载/排队/暂停恢复、原引擎与直连模式、关闭刷新、完成归档、旧记录迁移、清空不复活、损坏备份恢复');
})().finally(() => fs.rmSync(temp, { recursive: true, force: true })).catch(error => { console.error(error); process.exitCode = 1; });
