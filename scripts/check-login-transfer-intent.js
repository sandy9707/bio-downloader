'use strict';
// Isolated renderer + fixed identity preload contract. Use the actual UI handlers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../renderer.js'), 'utf8');
const slice = (from, to) => source.slice(source.indexOf(from), to ? source.indexOf(to, source.indexOf(from)) : undefined);
const nodes = new Map(), listeners = new Map(), tabs = [], submissions = [];
function element(id) {
  if (!nodes.has(id)) nodes.set(id, { style: {}, dataset: {}, value: '', addEventListener(name, fn) { this[name] = fn; }, focus() { this.focused = true; } });
  return nodes.get(id);
}
let signed = false, mode = 'active', sequence = 100;
const window = { addEventListener: (name, fn) => { const before = listeners.get(name); listeners.set(name,before ? async (...args)=>{ await before(...args); await fn(...args); } : fn); }, dispatchEvent: e => listeners.get(e.type)?.(), api: {
  isElectron: true,
  liteIdentityState: async () => ({ authenticated: signed, accountId: signed ? 'fixture' : undefined }),
  liteIdentityLogin: async () => { signed = true; return { authenticated: true, accountId: 'fixture' }; },
  liteIdentityLogout: async () => { signed = false; },
  liteMembershipStatus: async () => {
    if (mode === 'offline') throw Error('fixture transport error');
    if (!signed) return { allowed: false, code: 'LOGIN_REQUIRED', status: 'unavailable' };
    if (mode === 'expired') return { allowed: false, code: 'MEMBERSHIP_EXPIRED', status: 'expired' };
    return { allowed: true, accountId:'fixture', status: 'permanent', expiresAt: null };
  },
  startDownload: async (files, dir) => { submissions.push({ files: files.map(f => ({ ...f })), dir }); return { success: true }; },
  resumeDownload: async () => ({ success: true, resumed: false })
} };
const noop = () => {};
const ctx = vm.createContext({ MutationObserver:class {observe(){}}, window, document: { getElementById: element, addEventListener:noop, querySelectorAll:()=>[] }, Event, console,
  renderDownloadingList: noop, renderFailedList: noop, updateTransferCounts: noop, switchTransferSubTab: noop,
  showToast: noop, switchTab: tab => tabs.push(tab), allocateTransferId: () => ++sequence,
  currentQueue: [{ name: 'A', url: 'A' }, { name: 'B', url: 'B' }], defaultDir: '/original', queueExcluded: new WeakSet(),
  activeDownloads: [], failedDownloads: [], completedDownloads: [], maxConcurrentDownloadsSetting: 2,
  isDownloading: false, resumingTransferIds: new Set(), selectedTransferKeys: { downloading: new Set(), failed: new Set() }
});
vm.runInContext(slice('async function startDownload(', 'let desktopSubmission'), ctx);
vm.runInContext(slice('const resolvingFailedRetries', 'function cancelSingleDownload'), ctx);
vm.runInContext(slice('async function resumeSingleDownload(', 'async function cancelAllDownloads('), ctx);
vm.runInContext(slice('// tests must not depend on identity availability.'), ctx);
const tick = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  await listeners.get('DOMContentLoaded')();
  await Promise.all([ctx.startDownload(), ctx.startDownload()]);
  assert.equal(submissions.length, 0); assert.equal(ctx.activeDownloads.length, 0);
  assert.equal(tabs.at(-1), 'profile-tab'); assert(element('liteAccountUsername').focused);
  ctx.queueExcluded.add(ctx.currentQueue[1]);
  ctx.currentQueue = [{ name:'C', url:'C' }]; ctx.defaultDir = '/changed';
  element('liteAccountUsername').value = 'test'; element('liteAccountPassword').value = 'fixture';
  await element('liteAccountForm').submit({ preventDefault: noop }); await tick();
  await element('liteAccountRefresh').click(); await tick();
  assert.equal(submissions.length, 1); assert.deepEqual(submissions[0].files.map(f => f.name).join(','), 'A'); assert.equal(submissions[0].dir, '/original');
  const paused = { originalIndex: 9, name: 'paused', targetDir: '/old', downloadedBytes: 831, percentage: 64, status: 'paused' };
  ctx.activeDownloads = [paused, { ...paused, originalIndex: 10 }]; ctx.selectedTransferKeys.downloading.add('9');
  mode = 'expired'; await ctx.resumeAllDownloads(); assert.equal(paused.status, 'paused'); assert.equal(submissions.length, 1);
  ctx.selectedTransferKeys.downloading.clear(); mode = 'active'; await element('liteAccountRefresh').click(); await tick();
  assert.equal(submissions.length, 2); assert.equal(submissions[1].dir, '/old'); assert.equal(submissions[1].files[0].downloadedBytes, 831); assert.equal(submissions[1].files[0].originalIndex, 9);
  const a = { name:'failedA', targetDir:'/oldA' }, b = { name:'failedB', targetDir:'/oldB' };
  ctx.failedDownloads = [a,b]; ctx.selectedTransferKeys.failed.add(b); mode='offline';
  await ctx.retryAllFailedDownloads(); assert.equal(ctx.failedDownloads.length,2); ctx.failedDownloads.reverse(); mode='active';
  await element('liteAccountRefresh').click(); await tick(); assert.equal(submissions.length,3); assert.equal(submissions[2].files[0].name,'failedB');
  mode='expired'; await ctx.retryFailedDownload(0); await element('liteAccountLogout').click(); mode='active'; signed=true;
  await element('liteAccountRefresh').click(); await tick(); assert.equal(submissions.length,3);
  console.log('PASS login -> original batch once, same resume ID/bytes/directory, selected retry after outage, repeated refresh and logout cancellation');
})().catch(error => { console.error(error); process.exitCode = 1; });
