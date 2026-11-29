'use strict';
// Offline original-main acceptance and renderer VM: no browser or remote requests.
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
require('./check-native-app');
const source = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8');
const row = { originalIndex: 7, name: 'fixture.bin', url: 'https://example.invalid/fixture', targetDir: '/isolated', liveToken: 'old-token', status: 'downloading' };
const history = (active = [], completed = [], failed = []) => ({ exists: true, revision: 'revision', active, completed, failed });
function page() {
  let read = history([row]), reads = 0;
  const c = vm.createContext({ console, setTimeout, clearTimeout, activeDownloads: [], completedDownloads: [], failedDownloads: [], currentQueue: [], defaultDir: '/isolated', document: { getElementById: () => null }, localStorage: { getItem: () => null, setItem() {} }, window: { addEventListener() {}, api: { isElectron: false, getTransfersHistory: async () => { reads++; return typeof read === 'function' ? read() : read; }, onDownloadStatus() {}, onDownloadProgress(fn) { this.progress = fn; } } }, renderDownloadingList() {}, renderCompletedList() {}, renderFailedList() {}, updateTransferCounts() {}, showToast() {} });
  vm.runInContext(source.slice(source.indexOf('// Persist every transfer category'), source.indexOf('// 载入历史与并发数')), c);
  vm.runInContext(source.slice(source.indexOf('function handleDownloadStatus('), source.indexOf('// External engines may go silent')), c);
  return { c, set: value => { read = value; }, reads: () => reads };
}
async function rendererTests() {
  const p = page(); await p.c.loadTransferHistory(); const old = p.c.activeDownloads[0];
  const next = { ...row, originalIndex: 900, liveToken: 'new-token', predecessorTokens: ['old-token'], status: 'completed' };
  p.set(history([], [next])); p.c.handleDownloadStatus({ index: 900, liveToken: 'new-token', status: 'completed' });
  assert(p.c.transferRecovery, 'unknown cross-page ID must trigger controlled authoritative recovery'); await p.c.transferRecovery;
  assert.equal(p.c.activeDownloads.length, 0); assert.equal(p.c.completedDownloads[0].liveToken, 'new-token'); assert.equal(p.c.transferHistoryConflict, false);
  // An old event must not regress a newly confirmed generation, even with reused ID.
  p.c.activeDownloads = [{ ...next, status: 'downloading' }]; p.set(history([{ ...next, live: true, status: 'downloading' }]));
  p.c.handleDownloadStatus({ index: 900, liveToken: 'old-token', status: 'paused' }); await p.c.transferRecovery;
  assert.equal(p.c.activeDownloads[0].liveToken, 'new-token'); assert.equal(p.c.activeDownloads[0].status, 'downloading');
  p.c.window.api.progress({ index: 900, liveToken: 'old-token', percentage: 1, receivedBytes: 1 }); await p.c.transferRecovery;
  assert.equal(p.c.activeDownloads[0].receivedBytes, undefined, 'late old-token progress must not touch reused-ID generation');
  for (const variant of ['local', 'terminal', 'scope', 'no-proof']) {
    const q = page(); await q.c.loadTransferHistory(); const retained = q.c.activeDownloads[0];
    if (variant === 'local') q.c.activeDownloads.push({ originalIndex: 89, url: 'local', targetDir: '/isolated', status: 'waiting' });
    if (variant === 'terminal') q.c.completedDownloads.push({ ...row, liveToken: 'old-terminal', status: 'completed' });
    q.set(history([], [{ ...next, ...(variant === 'scope' ? { targetDir: '/other' } : {}), ...(variant === 'no-proof' ? { predecessorTokens: undefined } : {}) }]));
    await q.c.recoverTransferHistory(); assert(q.c.activeDownloads.includes(retained)); assert.equal(q.c.transferHistoryConflict, true, variant);
  }
  const race = page(); await race.c.loadTransferHistory(); let calls = 0;
  race.set(() => { if (++calls === 1) { race.c.transferEventRevision++; return history([row]); } return history([], [next]); });
  await race.c.recoverTransferHistory(); assert.equal(calls, 2); assert.equal(race.c.activeDownloads.length, 0);
  assert.equal(old.liveToken, 'old-token'); console.log('RESTART_PREDECESSOR_VM_OK');
}
async function mainTests() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-predecessor-'));
  process.env.BIODL_HEADLESS = '1'; process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
  const storeModule = require('../src/main/transfers-store'), create = storeModule.createTransfersStore; let saves = 0, failSave = false;
  storeModule.createTransfersStore = (...args) => { const store = create(...args), save = store.save; store.save = (...input) => { if (failSave) throw Object.assign(Error('fixture ENOSPC'), { code: 'ENOSPC' }); saves++; return save(...input); }; return store; };
  const lane = require('../src/main/direct-source-policy').acquireTransfer;
  const main = require('../main');
  try {
    const dir = path.join(temp, 'files'), old = { ...row, targetDir: dir };
    await main.callIpcHandler('save-transfers-history', history([old]));
    const before = await main.callIpcHandler('get-transfers-history'), count = saves;
    const file = { ...old, originalIndex: 900, engine: 'native', predecessorTokens: ['forged'] };
    await assert.rejects(main.callIpcHandler('start-download', { files: [file], targetDir: dir }), /predecessor/i);
    assert.equal(saves, count, 'forged proof fails before acceptance commit');
    await assert.rejects(main.callIpcHandler('save-transfers-history', { active: [{ ...old, predecessorTokens: ['forged'] }], expectedRevision: before.revision }), /predecessor/i);
    assert.equal(saves, count, 'generic snapshot must not mint proof');
    // Pause at original source lease: acceptance is durable, but zero network/worker.
    let entered, release; const gate = new Promise(r => { release = r; }), ready = new Promise(r => { entered = r; });
    require('../src/main/direct-source-policy').acquireTransfer = async () => { entered(); await gate; return null; };
    const { predecessorTokens, ...resume } = file;
    failSave = true;
    await assert.rejects(main.callIpcHandler('start-download', { files: [resume], targetDir: dir }), { code: 'ENOSPC' });
    assert.deepEqual(await main.callIpcHandler('get-transfers-history'), before, 'failed accept rolls back projection and preserves old token'); failSave = false;
    const pending = main.callIpcHandler('start-download', { files: [resume], targetDir: dir }); await ready;
    const accepted = await main.callIpcHandler('get-transfers-history');
    assert.equal(saves, count + 1, 'exactly one original-store acceptance save');
    assert.equal(accepted.active.length, 1, 'old active must not remain beside accepted generation');
    assert.notEqual(accepted.active[0].liveToken, old.liveToken); assert.deepEqual(accepted.active[0].predecessorTokens, [old.liveToken]);
    assert.notEqual(accepted.revision, before.revision);
    const disk = create(path.join(temp, 'profile', 'transfers.json')).read();
    assert.equal(disk.active.length, 1); assert.deepEqual(disk.active[0].predecessorTokens, [old.liveToken]);
    const fresh = require('../src/main/transfer-live-view').createTransferLiveView().merge(disk);
    assert.deepEqual(fresh.active[0].predecessorTokens, [old.liveToken], 'new process retains committed proof but not live ownership'); assert.equal(fresh.active[0].live, undefined);
    await assert.rejects(main.callIpcHandler('start-download', { files: [{ ...resume, originalIndex: 901 }], targetDir: dir }), /predecessor/i);
    await assert.rejects(main.callIpcHandler('start-download', { files: [{ ...resume, originalIndex: 902 }], targetDir: path.join(temp, 'other') }), /predecessor/i);
    await assert.rejects(main.callIpcHandler('save-transfers-history', { ...before, expectedRevision: before.revision }), e => e.code === 'TRANSFER_HISTORY_CONFLICT');
    await main.callIpcHandler('save-transfers-history', { active: [{ ...old, originalIndex: 333 }], expectedRevision: accepted.revision });
    assert.equal((await main.callIpcHandler('get-transfers-history')).active.length, 1, 'stale row with new revision cannot resurrect predecessor');
    release(); await pending;
    console.log('RESTART_PREDECESSOR_MAIN_OK');
  } finally {
    require('../src/main/direct-source-policy').acquireTransfer = lane;
    const real = fs.realpathSync(temp); assert(path.dirname(real) === fs.realpathSync(os.tmpdir()) && path.basename(real).startsWith('biodl-predecessor-')); fs.rmSync(real, { recursive: true, force: true });
  }
}
(async () => { if (process.argv.includes('--main')) await mainTests(); else await rendererTests(); })().catch(e => { console.error(e); process.exitCode = 1; });
