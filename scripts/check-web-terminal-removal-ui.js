'use strict';
const assert = require('assert/strict'), vm = require('vm'), fs = require('fs'), path = require('path');
const source = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8');
const item = { originalIndex: 9, url: 'https://example.test/file', targetDir: '/isolated', liveToken: 'fixture-id', status: 'completed' };
let submitted, fail = false;
const messages = [];
const context = vm.createContext({ completedDownloads: [item], failedDownloads: [], transferHistoryConflict: false, showToast: (...args) => messages.push(args), window: { api: { isElectron: false, saveTransfersHistory: async payload => { submitted = payload; if (fail) throw Object.assign(Error('conflict'), { code: 'TRANSFER_HISTORY_CONFLICT' }); } } } });
vm.runInContext(source.slice(source.indexOf('async function persistWebTerminalRemoval('), source.indexOf('async function confirmDeleteTransfer(')), context);
(async () => {
  assert.equal(await context.persistWebTerminalRemoval('completed', [item]), true);
  assert.equal(submitted.completed.length, 0); assert.equal(submitted.removeTerminals[0].liveToken, item.liveToken);
  assert.equal(context.completedDownloads.length, 1, 'helper must not erase UI state before caller commits');
  fail = true; assert.equal(await context.persistWebTerminalRemoval('completed', [item]), false);
  assert.equal(context.completedDownloads.length, 1); assert.equal(context.transferHistoryConflict, true);
  assert(messages.some(args => args[0].includes('均已保留')));
  for (const field of ['completed', 'failed']) for (const category of [field, 'all_' + field, 'selected_' + field]) {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const newer = { name: 'arrived-during-save' }, notices = [];
    const race = vm.createContext({ completedDownloads: field === 'completed' ? [item] : [], failedDownloads: field === 'failed' ? [item] : [], selectedTransferKeys: { completed: new Set([item]), failed: new Set([item]) }, currentDeleteTarget: null,
      document: { getElementById: () => null }, showToast: (...args) => notices.push(args), syncTransfersToStorage() {}, renderCompletedList() {}, renderFailedList() {}, updateTransferCounts() {},
      transferHistoryConflict: false, window: { api: { isElectron: false, saveTransfersHistory: () => gate } } });
    vm.runInContext(source.slice(source.indexOf('function openDeleteTransferModal('), source.indexOf('function deleteCompletedRecord(')), race);
    race.openDeleteTransferModal({ category, index: 0 });
    const deletion = race.confirmDeleteTransfer(false);
    const listKey = field + 'Downloads';
    race[listKey].unshift(newer); release(); await deletion;
    assert.equal(race[listKey].length, 1); assert.equal(race[listKey][0], newer);
    let fileDeletes = 0;
    race[listKey] = [{ ...item, savePath: '/must-stay' }];
    race.selectedTransferKeys[field] = new Set(race[listKey]);
    race.window.api.saveTransfersHistory = async () => { throw Error('injected disk error'); };
    race.window.api.deleteTransferFile = async () => { fileDeletes++; };
    race.openDeleteTransferModal({ category, index: 0 });
    await race.confirmDeleteTransfer(true);
    assert.equal(race[listKey].length, 1); assert.equal(fileDeletes, 0);
    race.window.api.saveTransfersHistory = async () => ({});
    race.window.api.deleteTransferFile = async () => { fileDeletes++; return { success: false, error: '仍被完成记录引用' }; };
    notices.length = 0;
    race.openDeleteTransferModal({ category, index: 0 }); await race.confirmDeleteTransfer(true);
    assert.equal(fileDeletes, 1); assert.equal(race[listKey].length, 0);
    assert(notices.some(args => args[1] === 'error' && args[0].includes('未删除')));
    assert(!notices.some(args => args[1] === 'success'), 'refused file deletion must never report success');
  }
  console.log('WEB_TERMINAL_REMOVAL_UI_OK: explicit acknowledgement submitted; conflict preserves records, no file deletion in helper.');
})().catch(error => { console.error(error); process.exitCode = 1; });
