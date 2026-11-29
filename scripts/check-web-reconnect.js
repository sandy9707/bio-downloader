'use strict';
// Offline VM integration only: no HTTP server, browser, worker, or download process.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const bridge = fs.readFileSync(path.join(__dirname, '../packages/web/web-bridge.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '../renderer.js'), 'utf8');
const row = { originalIndex: 7, name: 'fixture.bin', url: 'https://example.invalid/fixture', targetDir: '/isolated-fixture', liveToken: 'fixture-generation', live: true, status: 'downloading' };
const history = (active = [], completed = []) => ({ exists: true, revision: 'fixture-revision', active, completed, failed: [] });
function harness() {
  const streams = [], calls = [], toasts = [];
  let read = async () => history([row]);
  const context = vm.createContext({ console, TextEncoder, setTimeout, clearTimeout,
    activeDownloads: [], completedDownloads: [], failedDownloads: [], defaultDir: '/isolated-fixture',
    localStorage: { getItem: () => null, setItem() {} },
    window: { addEventListener() {} },
    renderDownloadingList() {}, renderCompletedList() {}, renderFailedList() {}, updateTransferCounts() {},
    showToast: (...args) => toasts.push(args),
    EventSource: class {
      constructor() { this.events = {}; this.readyState = 1; streams.push(this); }
      addEventListener(name, callback) { this.events[name] = callback; }
      close() { this.readyState = 2; }
    },
    fetch: async (_url, options) => {
      const call = JSON.parse(options.body); calls.push(call);
      const result = call.channel === 'get-transfers-history' ? await read() : { revision: 'saved' };
      return { json: async () => ({ result }) };
    }
  });
  vm.runInContext(bridge, context);
  const loadRenderer = () => vm.runInContext(renderer.slice(renderer.indexOf('// Persist every transfer category'), renderer.indexOf('// 载入历史与并发数')), context);
  return { context, calls, toasts, loadRenderer, setRead: fn => { read = fn; }, open: () => streams[0].events.open(), streams };
}
(async () => {
  const h = harness();
  assert.equal(typeof h.context.window.api.onTransferConnectionOpen, 'function', 'SSE open must notify the existing renderer history recovery');
  // Open may precede renderer subscription; the first open must not be lost.
  h.open(); h.loadRenderer();
  await h.context.loadTransferHistory();
  assert.equal(h.context.activeDownloads.length, 1);
  // Repeated open on the SAME EventSource: missed completion reconciles without refresh.
  h.setRead(async () => history([], [{ ...row, live: false, status: 'completed', savePath: '/isolated-fixture/fixture.bin' }]));
  h.open(); await h.context.transferRecovery;
  assert.equal(h.context.activeDownloads.length, 0);
  assert.equal(h.context.completedDownloads.length, 1);
  assert.equal(h.context.transferHistoryConflict, false);
  assert.equal(h.streams.length, 1, 'native EventSource reconnect must not create another queue or stream');

  // An event during an HTTP snapshot read invalidates that read; retry, never overwrite it.
  const race = harness(); race.loadRenderer(); await race.context.loadTransferHistory();
  let reads = 0;
  race.setRead(async () => {
    if (++reads === 1) {
      race.context.transferEventRevision++;
      race.context.activeDownloads = [];
      race.context.completedDownloads = [{ ...row, status: 'completed' }];
      return history([row]);
    }
    return history([], [{ ...row, status: 'completed' }]);
  });
  race.open(); await race.context.transferRecovery;
  assert.equal(reads, 2); assert.equal(race.context.activeDownloads.length, 0);
  assert.equal(race.context.completedDownloads.length, 1); assert.equal(race.context.transferHistoryConflict, false);

  // Repeated opens while a read is in flight coalesce into the existing recovery.
  const duplicate = harness(); duplicate.loadRenderer(); await duplicate.context.loadTransferHistory();
  let duplicateReads = 0;
  duplicate.setRead(async () => { if (++duplicateReads === 1) duplicate.open(); return history([row]); });
  duplicate.open(); await duplicate.context.transferRecovery;
  assert.equal(duplicateReads, 2); assert.equal(duplicate.context.transferHistoryConflict, false);
  // A continuously changing stream has a finite retry budget and retains old rows.
  const busy = harness(); busy.loadRenderer(); await busy.context.loadTransferHistory();
  const retained = busy.context.activeDownloads[0]; let busyReads = 0;
  busy.setRead(async () => { busyReads++; busy.context.transferEventRevision++; return history([]); });
  busy.open(); await busy.context.transferRecovery;
  assert.equal(busyReads, 3); assert.equal(busy.context.activeDownloads[0], retained);
  assert.equal(busy.context.transferHistoryConflict, true);

  // Local, not-yet-acknowledged work is retained and saves/submission remain frozen.
  const local = harness(); local.loadRenderer(); await local.context.loadTransferHistory();
  const pending = { ...row, originalIndex: 88, url: 'https://example.invalid/local', liveToken: undefined, status: 'waiting' };
  local.context.activeDownloads.push(pending); local.open(); await local.context.transferRecovery;
  assert(local.context.activeDownloads.includes(pending)); assert.equal(local.context.transferHistoryConflict, true);
  const before = local.calls.length; local.context.syncTransfersToStorage();
  assert.equal(local.calls.length, before); assert(local.toasts.some(t => t[0].includes('未确认')));

  // Disk active rows after server restart are not live and MUST become paused, not resubmitted.
  const restart = harness(); restart.loadRenderer(); await restart.context.loadTransferHistory();
  restart.setRead(async () => history([{ ...row, live: false }]));
  restart.open(); await restart.context.transferRecovery;
  assert.equal(restart.context.transferHistoryConflict, false);
  assert.equal(restart.context.activeDownloads[0].status, 'paused');
  assert.equal(restart.context.activeDownloads[0].live, false);
  restart.open(); await restart.context.transferRecovery;
  assert.equal(restart.context.transferHistoryConflict, false, 'restored IDs must not defeat repeated reconciliation of the same token');
  assert(restart.calls.every(c => ['get-transfers-history', 'save-transfers-history'].includes(c.channel)));

  // The bridge itself rejects a queued pre-open write before any RPC is sent.
  const queued = harness(); await queued.context.window.api.getTransfersHistory();
  const staleSave = queued.context.window.api.saveTransfersHistory({ active: [row] });
  queued.open();
  await assert.rejects(staleSave, error => error.code === 'TRANSFER_HISTORY_SUPERSEDED');
  assert.equal(queued.calls.filter(c => c.channel === 'save-transfers-history').length, 0);

  // Initial load also rejects a stale snapshot when an event arrives while reading.
  const initial = harness(); initial.loadRenderer(); let initialReads = 0;
  initial.setRead(async () => { if (++initialReads === 1) { initial.context.transferEventRevision++; return history([row]); } return history([], [{ ...row, status: 'completed' }]); });
  await initial.context.loadTransferHistory();
  assert.equal(initialReads, 2); assert.equal(initial.context.activeDownloads.length, 0);
  console.log('WEB_RECONNECT_VM_OK: first/repeated SSE open, stale read retry, local retention/freeze, restart non-live paused; no real-browser/cross-process claim.');
})().catch(error => { console.error(error); process.exitCode = 1; });
