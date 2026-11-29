'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8');
const controlled = '传输记录包含主机校验证据，禁止客户端覆盖，请使用主机受控管理入口';
function harness(error, flushResult) {
  const calls = { save: 0, flush: 0, files: 0, reads: 0 }, messages = [], events = {}, timers = new Map();
  let timerId = 0;
  const c = vm.createContext({ console: { error() {}, warn() {} },
    completedDownloads: [], failedDownloads: [{ name: 'reads.gz', status: 'failed', savePath: '/must-stay' }], activeDownloads: [], defaultDir: '/isolated',
    selectedTransferKeys: { completed: new Set(), failed: new Set() },
    document: { getElementById: () => null }, localStorage: { setItem() {}, getItem() { return null; } },
    showToast: (...args) => messages.push(args), renderCompletedList() {}, renderFailedList() {}, renderDownloadingList() {}, updateTransferCounts() {},
    setTimeout: fn => { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => timers.delete(id),
    window: { addEventListener: (name, fn) => { events[name] = fn; }, api: { isElectron: true,
      saveTransfersHistory: async () => { calls.save++; if (error) throw error; },
      flushTransfersHistory: () => { calls.flush++; return flushResult || { success: true }; },
      getTransfersHistory: async () => { calls.reads++; return { completed: [], failed: [], active: [] }; },
      deleteTransferFile: async () => { calls.files++; return { success: true }; }
    } }
  });
  vm.runInContext(source.slice(source.indexOf('// Persist every transfer category'), source.indexOf('// 载入历史与并发数')), c);
  vm.runInContext(source.slice(source.indexOf('let currentDeleteTarget = null;'), source.indexOf('function deleteCompletedRecord(')), c);
  c.transfersReady = true;
  return { c, calls, messages, events, timers };
}
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
function protectedState(h) {
  assert.equal(h.c.transferEvidenceProtected, true, 'host protection needs its own state');
  assert.equal(h.c.transferHistoryConflict, false, 'not a CAS conflict/recovery loop');
  assert.equal(h.c.transferSaveErrorShown, false, 'not a disk failure');
  assert(h.messages.some(([text]) => /宿主校验证据.*当前受保护.*证据未删除/.test(text)), JSON.stringify(h.messages));
  assert(!h.messages.some(([text]) => /权限|剩余空间|重新下载/.test(text)));
  assert.equal(h.calls.reads, 0);
}
(async () => {
  for (const error of [Object.assign(Error('controlled'), { code: 'TRANSFER_EVIDENCE_PROTECTED' }), Error(controlled),
    Error("Error invoking remote method 'save-transfers-history': Error: " + controlled)]) {
    const h = harness(error); h.c.scheduleTransferSave(); h.c.syncTransfersToStorage(); await settle(); protectedState(h);
    h.c.failedDownloads.push({ name: 'later' });
    h.c.syncTransfersToStorage(); h.c.scheduleTransferSave(); h.events.beforeunload(); await settle();
    assert.equal(h.calls.save, 1); assert.equal(h.calls.flush, 0); assert.equal(h.timers.size, 0);
  }
  for (const message of ['disk full', '主机校验证据', controlled + ' extra', "Error invoking remote method 'other-channel': Error: " + controlled]) {
    const h = harness(Error(message)); h.c.syncTransfersToStorage(); await settle();
    assert.equal(h.c.transferEvidenceProtected, false, 'arbitrary messages must not become evidence protection');
    assert.equal(h.c.transferSaveErrorShown, true);
  }
  const flush = harness(null, { success: false, error: controlled }); flush.events.beforeunload(); protectedState(flush);
  flush.events.beforeunload(); assert.equal(flush.calls.flush, 1);
  for (const field of ['failed', 'completed']) for (const category of [field, 'all_' + field, 'selected_' + field]) {
    const h = harness(Error(controlled));
    h.c.completedDownloads = field === 'completed' ? h.c.failedDownloads : [];
    if (field === 'completed') h.c.failedDownloads = [];
    h.c.selectedTransferKeys[field] = new Set(h.c[field + 'Downloads']);
    h.c.openDeleteTransferModal({ category, index: 0 }); await h.c.confirmDeleteTransfer(true);
    protectedState(h); assert.equal(h.c[field + 'Downloads'].length, 1); assert.equal(h.calls.files, 0);
    const count = h.calls.save;
    h.c.openDeleteTransferModal({ category, index: 0 }); await h.c.confirmDeleteTransfer(true);
    assert.equal(h.calls.save, count, 'protected delete entry must not resubmit');
    assert(!h.messages.some(([, kind]) => kind === 'success'));
  }
  const normal = harness(null); normal.c.syncTransfersToStorage(); await settle(); normal.events.beforeunload();
  assert.equal(normal.c.transferEvidenceProtected, false); assert.equal(normal.calls.flush, 1);
  normal.c.openDeleteTransferModal({ category: 'failed', index: 0 }); await normal.c.confirmDeleteTransfer(false);
  assert.equal(normal.c.failedDownloads.length, 0); assert(normal.messages.some(([, kind]) => kind === 'success'));
  const disk = harness(Object.assign(Error('ENOSPC'), { code: 'ENOSPC' }));
  disk.c.openDeleteTransferModal({ category: 'failed', index: 0 }); await disk.c.confirmDeleteTransfer(true);
  assert.equal(disk.c.failedDownloads.length, 1); assert.equal(disk.calls.files, 0); assert.equal(disk.c.transferEvidenceProtected, false);
  assert(disk.messages.some(([text]) => /均已保留/.test(text)));
  const race = harness(null); let release, submitted;
  race.c.window.api.saveTransfersHistory = payload => { submitted = payload; return new Promise(resolve => { release = resolve; }); };
  race.c.openDeleteTransferModal({ category: 'failed', index: 0 }); const pending = race.c.confirmDeleteTransfer(true);
  assert.equal(race.c.failedDownloads.length, 1); assert.equal(race.calls.files, 0, 'file deletion waits for save acknowledgement');
  race.c.failedDownloads.push({ name: 'new-arrival' }); assert.equal(submitted.failed.length, 0, 'proposed payload is detached');
  release(); await pending; assert.equal(race.c.failedDownloads.length, 1); assert.equal(race.c.failedDownloads[0].name, 'new-arrival');
  assert.equal(race.calls.files, 1);
  console.log('TRANSFER_EVIDENCE_UI_OK: real renderer source, exact IPC errors, independent save/flush freeze, terminal deletion retained, ordinary path preserved');
})().catch(error => { console.error(error); process.exitCode = 1; });
