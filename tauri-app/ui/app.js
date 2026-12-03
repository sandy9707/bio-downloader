import { systemFileDrafts } from './system-file-protocol.mjs';
import { officialFtpDrafts } from './official-ftp.mjs';
import { chooseMeasuredSource } from './measured-source.mjs';
import { modes, queryIds, selectable, adopt } from './download-hub.mjs';
import {
  PAGE_SIZE, COMMANDS, STATES, sourceReason, probeErrorLabel, manifestDrafts, directDrafts,
  submitRequest, newQuery, queryReducer, removeSubmitted, newTransfers,
  transferReducer, controlReason, formatBytes, progress, accountAction,
  accountSucceeded, newAccount, accountReducer, httpUrl, createAccountQueue,
  uncertainBridgeError, validSnapshot, settlementText,
  destinationKey, requestDestination, findActiveDestinationConflict
} from './state.mjs';
import { acceptRates, projectRate, aggregateRates, rateText } from './rate.mjs';
import { taskErrorText, taskRetryText, taskPhaseText } from './error-detail.mjs';
import { newProbe, probeReason, beginProbe, finishProbe } from './probe.mjs';
import { createDirectoryPicker } from './directory.mjs';
import { createPreferences, createDownloadDefaults } from './preferences.mjs';
import { mountMigration } from './migration.mjs';
import { createAccountPortal } from './account-portal.mjs';
import { mountCloudWorkspace } from './cloud-workspace.mjs';
import { mountFirstRunGuide } from './first-run-guide.mjs';
import { mountSourceAuthorization } from './source-authorization.mjs';
import { mountLinuxWeb } from './linux-web.mjs';
import { mountGuidedExtraction } from './guided-extract.mjs';
import { createPurchase } from './purchase.mjs';

let probe = newProbe();
const $ = id => document.getElementById(id);
const native = window.__TAURI__;

let connected = false, listenerReady = false, query = newQuery(), drafts = [], draftPage = 1;
let transfers = newTransfers(), summary = null, summaryError = '', account = newAccount();
let submitBusy = false, saveBusy = false, logoutBusy = false, submitGeneration = 0, operation = 0;
let transferPage = 1, filter = 'active';
let summaryGeneration = 0, summaryChain = Promise.resolve(), unlisten = null, unlistenAcceleration = null, disposed = false;
let rates = new Map();
let acceleration = { supported: false, ready: false }, accelerationBusy = false;
let optimizePending = false, optimizeWasActive = false, optimizeDoneTimer = null;
let autoAccelAttemptedKey = '';
let osDefaultDownloadDirectory = '';
let toastTimer = null;

const SOURCE_EXAMPLES = {
  accession: 'PRJNA727404',
  raw: 'SRR390728',
  ebi: 'ERR164407',
  geo: 'GSE13575',
  links: 'https://ftp.ncbi.nlm.nih.gov/geo/series/GSE13nnn/GSE13575/matrix/GSE13575_series_matrix.txt.gz',
  zenodo: '10.5281/zenodo.10030251',
  huggingface: 'datasets/lhoestq/demo1',
  remoteFile: 'ftp://ftp.ncbi.nlm.nih.gov/geo/series/GSE13nnn/GSE13575/matrix/GSE13575_series_matrix.txt.gz',
  ftp: 'ftp://ftp.ncbi.nlm.nih.gov/geo/series/GSE13nnn/GSE13575/matrix/GSE13575_series_matrix.txt.gz'
};

const UNIFIED_EXAMPLES = [
  { id: 'PRJNA727404', tag: 'BioProject', desc: 'NCBI 项目（8 个 Run）' },
  { id: 'SRP318499', tag: 'SRP', desc: 'SRA Study 编号' },
  { id: 'SRR390728', tag: 'SRR', desc: '单个 SRA Run' },
  { id: 'HRA006275', tag: 'HRA', desc: 'CNCB GSA-Human 人类组学' },
  { id: 'CRA002390', tag: 'CRA', desc: 'CNCB GSA 国内项目' },
  { id: 'GSE13575', tag: 'GSE', desc: 'GEO 系列（Matrix + 补充文件）' },
  { id: 'GPL570', tag: 'GPL', desc: 'GEO 平台（Annot + Table）' },
  { id: 'GSM461177', tag: 'GSM', desc: 'GEO 样本（补充文件 + 关联 SRA）' }
];

const titles = {
  'download-hub': '下载中心',
  'transfers-tab': '传输列表',
  'store-tab': '流量商店',
  'cloud-tab': '云下载',
  'profile-tab': '我的',
  'plugins-tab': '扩展插件',
  'settings-tab': '设置'
};

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function showToast(text, error = false) {
  const banner = $('toast-banner');
  if (!banner || !text) return;
  banner.textContent = text;
  banner.classList.toggle('error', Boolean(error));
  banner.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { banner.hidden = true; }, 3200);
}

const message = (id, text, error = false) => {
  const element = $(id);
  if (!element) return;
  element.textContent = text;
  element.classList.toggle('error', Boolean(error));
  if (id === 'connection') element.hidden = !error;
};

function announce(text, error = false) {
  const el = $('global-message');
  if (el) {
    el.hidden = !text;
    message('global-message', text, error);
  }
  if (text) showToast(text, error);
}

function invoke(command, args = {}) {
  if (!connected) return Promise.reject(new Error('原生运行时未连接，请从 BioDownloader Pro 桌面应用启动'));
  return native.core.invoke(command, args).catch(error => {
    if (uncertainBridgeError(error)) {
      reduceTransfers({ type: 'sync-failure', generation: transfers.syncGeneration, message: '原生通信未确认；请点击同步确认状态' });
      message('connection', '原生通信连接异常，请点击「同步」重试或重启桌面客户端。', true);
      renderGates();
    }
    throw error;
  });
}

async function refreshAcceleration() {
  try {
    acceleration = await invoke('acceleration_status');
    message('acceleration-status', acceleration.message || '');
  } catch {
    acceleration = { supported: false, ready: false };
    message('acceleration-status', '加速状态未确认', true);
  }
  renderGates();
}

function hasValidTraffic(user) {
  if (!user) return false;
  const rem = Number(user.remainingTraffic ?? 0);
  if (!(rem > 0)) return false;
  if (user.isActive === true) return true;
  const permRem = Number.isFinite(user.permanentTrafficLimit) && Number.isFinite(user.permanentTrafficConsumed)
    ? Math.max(0, user.permanentTrafficLimit - user.permanentTrafficConsumed)
    : 0;
  if (permRem > 0) return true;
  if (user.expireAt) {
    const expiryMs = new Date(user.expireAt).getTime();
    if (Number.isFinite(expiryMs) && expiryMs > Date.now()) return true;
  }
  return false;
}

async function maybeAutoStartAcceleration() {
  if (!connected || disposed || accelerationBusy || acceleration.ready || !acceleration.supported) return;
  if (!hasValidTraffic(account.user)) return;
  const key = String(account.user.uid || account.user.username || 'user');
  if (autoAccelAttemptedKey === key) return;
  autoAccelAttemptedKey = key;
  await setAcceleration(true, { silent: true });
}

async function setAcceleration(enable, { silent = false } = {}) {
  if (!connected || accelerationBusy) return;
  accelerationBusy = true;
  acceleration.ready = false;
  renderGates();
  try {
    await invoke(enable ? 'enable_acceleration' : 'disable_acceleration');
    await refreshAcceleration();
    if (!silent) showToast(enable ? '海外下载加速器已开启，正在后台优选高速节点' : '加速器已关闭');
  } catch (error) {
    const originalError = String(error);
    await refreshAcceleration();
    acceleration.ready = false;
    const errText = `${originalError}${acceleration.message ? `（${acceleration.message}）` : ''}`;
    message('acceleration-status', errText, true);
    if (!silent) showToast(originalError, true);
  } finally {
    accelerationBusy = false;
    renderGates();
  }
}

function reduceTransfers(action) {
  const before = transfers;
  transfers = transferReducer(before, action);
  rates = acceptRates(rates, before, transfers, performance.now());
}

const requests = new Map();
const inputBySource = { accession: '', links: '' };
const downloadDefaults = createDownloadDefaults();
const systemTheme = window.matchMedia('(prefers-color-scheme: dark)');
let appliedTheme = 'system', themeTouched = false, themeInteractionEpoch = 0;

function applyTheme(theme) {
  appliedTheme = theme;
  const dark = theme === 'dark' || (theme === 'system' && systemTheme.matches);
  document.body.classList.toggle('dark-mode', dark);
  const btn = $('theme-toggle');
  if (btn) {
    btn.innerHTML = dark
      ? '<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg><span>浅色外观</span>'
      : '<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg><span>深色外观</span>';
    btn.setAttribute('aria-pressed', String(dark));
  }
}
systemTheme.addEventListener('change', () => { if (appliedTheme === 'system') applyTheme('system'); });

const preferences = createPreferences({
  invoke: (command, args) => native.core.invoke(command, args),
  render: () => renderPreferences(),
  captureThemeInteraction: () => themeInteractionEpoch,
  apply: (p, reason, capturedThemeEpoch) => {
    if (reason !== 'legacy' && (reason === 'save' ? capturedThemeEpoch === themeInteractionEpoch : !themeTouched)) {
      applyTheme(p.theme);
    }
    if (['load', 'save', 'legacy'].includes(reason)) {
      downloadDefaults.apply(
        p,
        value => { if ($('directory')) $('directory').value = value || osDefaultDownloadDirectory || ''; },
        value => { if ($('verify-md5')) $('verify-md5').checked = value; }
      );
      if ($('hub-advanced-options')) $('hub-advanced-options').hidden = !p.showAdvancedDownloadOptions;
      renderGates();
    }
  }
});

const settingsPicker = createDirectoryPicker({
  available: () => connected && !disposed && !preferences.state.busy,
  read: () => preferences.state.draft.defaultDownloadDirectory || '',
  write: value => preferences.edit({ defaultDownloadDirectory: value }),
  invoke: command => native.core.invoke(command),
  render: () => renderPreferences(),
  report: (text, error) => {
    preferences.state.error = error ? text : '';
    preferences.state.message = text;
    renderPreferences();
  }
});

function renderPreferences() {
  const s = preferences.state;
  if ($('settings-theme')) $('settings-theme').value = s.draft.theme;
  if ($('settings-directory')) {
    $('settings-directory').value = s.draft.defaultDownloadDirectory || '';
    $('settings-directory').placeholder = osDefaultDownloadDirectory ? `默认：${osDefaultDownloadDirectory}` : '未设置时将提示选择目录';
  }
  if ($('settings-concurrency')) $('settings-concurrency').value = String(s.draft.maxConcurrentFiles ?? 3);
  if ($('settings-md5')) $('settings-md5').checked = s.draft.verifyMd5Default;
  if ($('settings-advanced-options')) $('settings-advanced-options').checked = Boolean(s.draft.showAdvancedDownloadOptions);
  if ($('hub-advanced-options')) $('hub-advanced-options').hidden = !s.draft.showAdvancedDownloadOptions;
  for (const id of ['settings-theme', 'settings-concurrency', 'settings-md5', 'settings-advanced-options', 'settings-clear-directory', 'preferences-reload']) {
    if ($(id)) $(id).disabled = !connected || s.busy;
  }
  if ($('settings-choose-directory')) $('settings-choose-directory').disabled = !connected || s.busy || settingsPicker.busy;
  if ($('preferences-save')) {
    $('preferences-save').disabled = !connected || s.busy || settingsPicker.busy || !preferences.dirty();
    $('preferences-save').textContent = s.busy ? '正在保存…' : preferences.dirty() ? '保存设置（有未保存修改）' : '保存设置';
  }
  if ($('preferences-form')) $('preferences-form').setAttribute('aria-busy', String(s.busy || settingsPicker.busy));
  message('preferences-status', s.error ? `${s.message} ${s.error}` : s.message, !!s.error);
  if ($('legacy-settings-read')) $('legacy-settings-read').disabled = !connected || s.busy || settingsPicker.busy || !s.baseline || preferences.dirty();
  if ($('legacy-settings-preview')) $('legacy-settings-preview').hidden = !s.legacyPreview;
  if ($('legacy-settings-apply')) $('legacy-settings-apply').disabled = !connected || s.busy || preferences.dirty();
  if ($('legacy-settings-cancel')) $('legacy-settings-cancel').disabled = s.busy;
  if (s.legacyPreview) {
    const p = s.legacyPreview;
    $('legacy-settings-directory').textContent = p.defaultDirectory ?? '旧版未设置，保留当前目录';
    $('legacy-settings-md5').textContent = p.verifyMd5 === null ? '旧版未设置，保留当前开关' : p.verifyMd5 ? '开启参考 MD5 核验' : '关闭参考 MD5 核验';
    $('legacy-settings-engines').textContent = p.engines.length ? p.engines.map(e => `${e.protocol}: ${e.engine}`).join('；') : '没有已保存的引擎选择';
  }
}

const migration = $('migration-panel') ? mountMigration($('migration-panel'), { invoke: (command, args) => native.core.invoke(command, args), available: () => connected && !disposed }) : null;
const cloudWorkspace = mountCloudWorkspace({
  invoke,
  isConnected: () => connected && !disposed,
  isAuthenticated: () => Boolean(account.user),
  getUser: () => account.user,
  openProfile: () => showView('profile-tab'),
  showToast
});
mountFirstRunGuide();
const accountQueue = createAccountQueue(invoke);
const accountPortal = createAccountPortal({
  invoke: (command, args) => native.core.invoke(command, args),
  available: () => connected && !disposed,
  render: () => renderGates(),
  report: (text, error) => {
    message('account-portal-status', text, error);
    message('store-portal-status', text, error);
  }
});
const directoryPicker = createDirectoryPicker({
  available: () => connected && !disposed,
  read: () => $('directory').value,
  write: value => { $('directory').value = value; renderGates(); },
  invoke: command => native.core.invoke(command),
  render: () => renderGates(),
  report: (text, error = false) => message('directory-status', text, error)
});

function fault() {
  return summary?.persistenceFault || [...transfers.tasks.values()].find(t => t.persistence_fault)?.persistence_fault || null;
}

const linuxWebPanel = $('linux-web-tunnel');
let refreshLinuxWeb = null;
if (linuxWebPanel) {
  refreshLinuxWeb = mountLinuxWeb(linuxWebPanel, invoke);
}

let inspectingEngines = false;
async function refreshEngineResources() {
  if (inspectingEngines || !connected) return;
  inspectingEngines = true;
  if ($('plugins-recheck')) $('plugins-recheck').disabled = true;
  message('plugins-notice', '正在检测随包资源与授权路径…');
  try {
    const info = await invoke('inspect_engine_resources');
    for (const name of ['aria2', 'mihomo']) {
      message(`plugins-${name}`, info[name] ? '随包组件校验通过' : '资源未就绪或当前平台不支持');
    }
    await showEnginePaths();
    message('plugins-notice', '组件状态检测完成');
  } catch {
    for (const name of ['aria2', 'mihomo']) message(`plugins-${name}`, '状态待确认');
    message('plugins-notice', '无法读取安装资源，请稍后重试。', true);
  } finally {
    inspectingEngines = false;
    if ($('plugins-recheck')) $('plugins-recheck').disabled = !connected || disposed;
  }
}

$('plugins-recheck')?.addEventListener('click', refreshEngineResources);

for (const button of document.querySelectorAll('[data-engine-panel]')) {
  button.addEventListener('click', () => {
    const target = button.dataset.enginePanel;
    showView('download-hub');
    const panel = $(target);
    if (!panel) return;
    const details = panel.closest('details');
    if (details) details.open = true;
    panel.scrollIntoView({ block: 'center' });
    if (!panel.matches('textarea,input,button')) panel.tabIndex = -1;
    panel.focus({ preventScroll: true });
  });
}

function showView(id) {
  if (id !== 'transfers-tab') sourceAuthorization.close();
  if (id !== 'cloud-tab') cloudWorkspace.leave();
  for (const section of document.querySelectorAll('.tab-view')) section.hidden = section.id !== id;
  for (const button of document.querySelectorAll('[data-view]')) {
    const active = button.dataset.view === id;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  if ($('page-title')) $('page-title').textContent = titles[id] || '下载中心';
  if (id === 'plugins-tab') {
    void refreshEngineResources();
    if (refreshLinuxWeb) refreshLinuxWeb();
  }
  if (id === 'transfers-tab' && connected && listenerReady && !transfers.syncing) {
    void syncTransfers();
  }
  if (id === 'cloud-tab') void cloudWorkspace.enter();
  if (id === 'store-tab' && !storeLoaded) void loadStore();
  if (id === 'settings-tab') void loadEngineAssignments();
}

let candidates = [], resultPage = 1, remainingRuns = [], archiveChoices = [], followupBusy = false, candidateBatch = 0;
let measureSerial = 0, measuring = false;

function effectiveSelectedItems() {
  const staged = drafts.filter(d => d.selected);
  if (staged.length) return staged;
  return candidates.filter(d => d.selected && selectable(d));
}

function renderGates() {
  const toggle = $('sidebar-acceleration');
  const dot = $('accel-dot');
  const label = $('accel-label');
  if (toggle) {
    toggle.checked = Boolean(acceleration.ready);
    toggle.disabled = !connected || accelerationBusy || Boolean(account.user && !acceleration.supported && !acceleration.ready);
  }
  if (dot) {
    dot.classList.toggle('active', Boolean(acceleration.ready));
    dot.classList.toggle('warning', Boolean(accelerationBusy));
  }
  if (label) {
    label.textContent = accelerationBusy ? '正在切换…' : acceleration.ready ? '加速器已开启' : '加速器已关闭';
  }
  const totalNodes = Number(acceleration.totalNodeCount ?? acceleration.parsedNodeCount ?? 0);
  const activeNodes = Number(acceleration.activeNodeCount ?? totalNodes);
  const prefCount = Number(acceleration.preferredNodeCount ?? 0);
  const secCount = Number(acceleration.secondaryNodeCount ?? 0);
  const fbCount = Number(acceleration.fallbackNodeCount ?? 0);
  const isOptimizing = Boolean(acceleration.optimizing);
  const optActive = Boolean(accelerationBusy || optimizePending || isOptimizing);
  const testedNodes = Number(acceleration.testedNodeCount || 0);
  const tierShort = acceleration.tier === 'preferred' ? '优选' : acceleration.tier === 'secondary' ? '次选' : acceleration.tier === 'fallback' ? '保底' : '全量';
  const optBtn = $('btn-optimize-conn');
  const optProgress = $('optimize-btn-progress');
  const optLabel = $('optimize-btn-label');
  const optCount = $('optimize-node-count');
  if (optimizeWasActive && !optActive && acceleration.ready && optBtn) {
    optBtn.classList.add('is-done');
    if (optimizeDoneTimer) clearTimeout(optimizeDoneTimer);
    optimizeDoneTimer = setTimeout(() => {
      optimizeDoneTimer = null;
      $('btn-optimize-conn')?.classList.remove('is-done');
    }, 1600);
  } else if (optActive && optBtn) {
    optBtn.classList.remove('is-done');
  }
  optimizeWasActive = optActive;

  let optPct = 0;
  if (accelerationBusy) {
    optPct = 18;
  } else if (optimizePending) {
    optPct = 10;
  } else if (isOptimizing) {
    optPct = totalNodes > 0
      ? Math.min(98, Math.max(12, Math.round((testedNodes / totalNodes) * 100)))
      : 24;
  }
  if (optProgress?.style) {
    optProgress.style.width = optActive ? `${optPct}%` : '0%';
  }
  if (optLabel) {
    optLabel.textContent = accelerationBusy
      ? '正在连接…'
      : (optimizePending || isOptimizing)
        ? '正在优化…'
        : '优化连接';
  }
  if (optCount) {
    if (accelerationBusy) {
      optCount.hidden = false;
      optCount.textContent = '启动中…';
    } else if (optimizePending || (acceleration.ready && isOptimizing)) {
      optCount.hidden = false;
      optCount.textContent = totalNodes > 0 ? `测速 ${testedNodes}/${totalNodes}` : '测速中…';
    } else if (acceleration.ready && totalNodes > 0) {
      optCount.hidden = false;
      optCount.textContent = `${tierShort} ${activeNodes}/${totalNodes}`;
    } else {
      optCount.hidden = true;
      optCount.textContent = '';
    }
  }
  if (optBtn) {
    optBtn.classList.toggle('is-optimizing', optActive);
    optBtn.disabled = !connected || optActive;
    optBtn.setAttribute('aria-busy', String(optActive));
    optBtn.title = optActive
      ? (totalNodes > 0 ? `正在测速优选节点（${testedNodes}/${totalNodes}）…` : '正在连接并异步优选高速节点…')
      : acceleration.ready && totalNodes > 0
        ? `当前 ${acceleration.tierLabel || '全量节点'}（${activeNodes}/${totalNodes}）：优选节点 ${prefCount} · 次选节点 ${secCount} · 保底节点 ${fbCount}。点击重新异步优选`
        : '开启加速并自动在后台优选高速节点池';
  }

  const blocked = !connected || !listenerReady || !transfers.ready || !!fault() || !!summaryError || saveBusy || summary?.readyForDownloads !== true;
  if ($('choose-directory')) {
    $('choose-directory').disabled = !connected || disposed || directoryPicker.busy;
    $('choose-directory').textContent = directoryPicker.busy ? '正在打开…' : '选择文件夹';
    $('choose-directory').setAttribute('aria-busy', String(directoryPicker.busy));
  }
  if ($('query-button')) {
    $('query-button').disabled = !connected || query.busy;
    $('query-button').textContent = query.busy
      ? '正在查询…'
      : query.source === 'links' || query.source === 'remoteFile'
        ? '加入队列'
        : query.source === 'ftp'
          ? '核验镜像并入队'
          : '查询文件';
  }
  if ($('cancel-query')) {
    $('cancel-query').disabled = !query.busy;
    $('cancel-query').hidden = !query.busy;
  }

  const chosen = effectiveSelectedItems();
  const selected = chosen.length;
  const hasSystemProto = chosen.some(d => d.sources[d.sourceIndex]?.systemProtocol);
  const accelDisabled = hasSystemProto || blocked || submitBusy || !!probe.busy || !selected || accelerationBusy;

  const accelText = submitBusy ? '正在提交…' : accelerationBusy ? '正在开启加速器…' : `加速下载已选 ${selected} 项`;
  const accelHint = !selected
    ? '请先在上方查询并勾选至少 1 个文件'
    : !account.user
      ? '请先登录账号后再开始加速下载（点击将跳转登录页）'
      : !acceleration.ready
        ? '点击后将自动开启加速器并开始高速下载'
        : hasSystemProto
          ? 'FTP/SFTP 协议仅支持 Lite 本地直连'
          : '走专属高速加速通道下载，成功后按文件大小结算流量';

  for (const id of ['submit-accelerated', 'hub-submit-accelerated']) {
    const btn = $(id);
    if (btn) {
      btn.disabled = accelDisabled;
      btn.textContent = accelText;
      btn.title = accelHint;
    }
  }

  if ($('enable-acceleration')) $('enable-acceleration').disabled = !connected || !account.user || !acceleration.supported || accelerationBusy || acceleration.ready;
  if ($('disable-acceleration')) $('disable-acceleration').disabled = !connected || (!acceleration.ready && !accelerationBusy);
  if ($('refresh-transfers')) $('refresh-transfers').disabled = !connected || !listenerReady || transfers.syncing;
  if ($('retry-persistence')) {
    $('retry-persistence').disabled = !connected || saveBusy;
    $('retry-persistence').textContent = saveBusy ? '正在恢复保存…' : '重试保存状态';
  }
  if ($('persistence-warning')) $('persistence-warning').hidden = !fault();
  if ($('persistence-detail')) $('persistence-detail').textContent = String(fault() || '');

  const authDisabled = !connected || account.busy || accountQueue.sessionUnknown;
  for (const id of ['account-submit', 'register-submit', 'forgot-submit', 'send-reset-code']) {
    if ($(id)) $(id).disabled = authDisabled;
  }
  if ($('logout')) $('logout').disabled = !connected || logoutBusy;
  $('account-portal-open').disabled = !connected || disposed || accountPortal.busy;
  if ($('account-portal-open')) {
    $('account-portal-open').textContent = accountPortal.busy ? '正在打开浏览器…' : '在浏览器管理套餐与订单';
    $('account-portal-open').setAttribute('aria-busy', String(accountPortal.busy));
  }
  if ($('store-open')) $('store-open').disabled = !connected || disposed || accountPortal.busy;
  if ($('store-refresh')) $('store-refresh').disabled = !connected || storeBusy;
  if ($('store-orders')) $('store-orders').disabled = authDisabled;
  if ($('header-checkin')) $('header-checkin').disabled = !connected || account.busy || accountQueue.sessionUnknown;
  for (const button of document.querySelectorAll('[data-account]')) button.disabled = authDisabled;
}

const RUN_PAGE_SIZE = 12;
const COLUMN_ORDER = ['cncb', 'aws', 'ena', 'https', 'ftp', 'other'];
const COLUMN_LABELS = {
  cncb: 'CNCB / GSA',
  aws: 'AWS / SRA',
  ena: 'EBI / ENA',
  https: 'HTTPS',
  ftp: 'FTP',
  other: '其他来源'
};
let queryFormat = 'sra';

function itemFormat(d) {
  return String(d?.filename || d?.name || '').toLowerCase().endsWith('.sra') ? 'sra' : 'fastq';
}

function sourceColumnId(source) {
  try {
    const u = new URL(source.url);
    const isHttp = u.protocol === 'https:' || u.protocol === 'http:';
    if (isHttp && ['download.cncb.ac.cn', 'download2.cncb.ac.cn', 'download.big.ac.cn'].includes(u.hostname)) return 'cncb';
    if (isHttp && u.hostname === 'sra-pub-run-odp.s3.amazonaws.com') return 'aws';
    if (isHttp && u.hostname === 'ftp.sra.ebi.ac.uk') return 'ena';
    if (isHttp) return 'https';
    if (u.protocol === 'ftp:' || u.protocol === 'sftp:') return 'ftp';
  } catch { /* ignore */ }
  return 'other';
}

function syncFormatButtons() {
  const bar = $('query-format-bar');
  // SRA tab queries only .sra; EBI FASTQ tab queries only EBI FASTQ; only Unified Query shows format filter.
  if (bar) bar.hidden = query.source !== 'accession';
  for (const btn of document.querySelectorAll('[data-query-format]')) {
    const active = btn.dataset.queryFormat === queryFormat;
    btn.classList.toggle('selected', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

function applyFormatSelection(items = candidates) {
  for (const d of items) {
    if (query.source === 'huggingface') { d.selected = false; continue; }
    if (!selectable(d)) { d.selected = false; continue; }
    if (queryFormat === 'all') d.selected = true;
    else d.selected = itemFormat(d) === queryFormat;
  }
}

function stopMeasurements() { measureSerial++; measuring = false; }
function resetResults() {
  stopMeasurements();
  if ($('result-probe-status')) $('result-probe-status').textContent = '';
  candidates = [];
  remainingRuns = [];
  archiveChoices = [];
  followupBusy = false;
  resultPage = 1;
  renderCandidates();
}

function addManifestFiles(manifest) {
  const batchId = `q${query.generation}-${++candidateBatch}`;
  let rows = manifestDrafts(manifest, batchId);
  for (const row of rows) {
    // Keep only HTTP(S) or explicit systemProtocol sources so legacy ftp:// duplicates never clutter Pro UI.
    const httpOnly = (row.sources || []).filter(s => httpUrl(s.url) || s.systemProtocol);
    if (httpOnly.length) row.sources = httpOnly;
    const idx = row.sources.findIndex(s => httpUrl(s.url));
    if (idx >= 0) row.sourceIndex = idx;
  }
  if (query.source === 'raw') {
    rows = rows.filter(r => itemFormat(r) === 'sra');
  } else if (query.source === 'ebi') {
    rows = rows.filter(r => itemFormat(r) === 'fastq');
  }
  const hasSraRuns = new Set(rows.filter(r => itemFormat(r) === 'sra').map(r => r.run));
  if (manifest.access === 'public' && query.source !== 'ebi') {
    for (const run of manifest.runs || []) {
      if (/^[SED]RR\d+$/.test(run) && !hasSraRuns.has(run)) {
        const sraUrl = `https://sra-pub-run-odp.s3.amazonaws.com/sra/${run}/${run}`;
        rows.push({
          id: `${batchId}:sra:${run}`,
          accession: manifest.accession,
          run,
          filename: `${run}.sra`,
          name: `${run}.sra`,
          access: 'public',
          size: null,
          md5: null,
          sources: [{ sourceName: 'AWS / SRA', url: sraUrl, protocol: 'https', pending: true, available: false }],
          sourceIndex: 0,
          selected: false
        });
      }
    }
  }
  applyFormatSelection(rows);
  candidates.push(...rows);
  for (const run of manifest.remainingRuns || []) if (!remainingRuns.includes(run)) remainingRuns.push(run);
  const files = new Set(rows.map(row => row.run));
  if (query.source !== 'ebi' && (manifest.access === 'public' || manifest.access === 'unavailable')) {
    for (const run of manifest.runs || []) {
      if (/^[SED]RR\d+$/.test(run) && !files.has(run) && !archiveChoices.includes(run)) archiveChoices.push(run);
    }
  }
}

async function loadFollowup(raw) {
  const pool = raw ? archiveChoices : remainingRuns;
  if (!pool.length || followupBusy || query.busy) return;
  const generation = query.generation, batch = pool.slice(0, 25);
  followupBusy = true;
  renderCandidates();
  try {
    for (const run of batch) {
      const manifest = await invoke('resolve_accession', { accession: raw ? 'RAW' + run : run });
      if (generation !== query.generation) return;
      if (!manifest.files.length && raw) throw Error(`${run} 没有公开 SRA 对象`);
      addManifestFiles(manifest);
      pool.splice(pool.indexOf(run), 1);
      renderCandidates();
    }
    message('query-status', `已继续读取 ${batch.length} 个 Run。`);
  } catch (error) {
    if (generation === query.generation) message('query-status', String(error), true);
  } finally {
    if (generation === query.generation) {
      followupBusy = false;
      renderCandidates();
    }
  }
}

$('result-more')?.addEventListener('click', () => loadFollowup(false));
$('result-raw')?.addEventListener('click', () => loadFollowup(true));

function groupedCandidateRows() {
  const map = new Map();
  for (const d of candidates) {
    const key = d.run || d.filename || d.id;
    if (!map.has(key)) map.set(key, { key, items: [] });
    map.get(key).items.push(d);
  }
  return [...map.values()];
}

function visibleRunRows() {
  return groupedCandidateRows().slice((resultPage - 1) * RUN_PAGE_SIZE, resultPage * RUN_PAGE_SIZE);
}

const resultSlice = () => visibleRunRows().flatMap(r => r.items);

function activeTableColumns() {
  const present = new Set();
  for (const d of candidates) {
    for (const s of d.sources || []) present.add(sourceColumnId(s));
  }
  return COLUMN_ORDER.filter(id => present.has(id)).map(id => ({ id, label: COLUMN_LABELS[id] }));
}

function columnAdoptItems(colId, rows = groupedCandidateRows()) {
  const picked = [];
  for (const row of rows) {
    const rowChecked = row.items.some(d => d.selected);
    if (!rowChecked) continue;
    const colItems = row.items.filter(d => (d.sources || []).some(s => sourceColumnId(s) === colId));
    const fmtMatch = queryFormat === 'all' ? colItems : colItems.filter(d => itemFormat(d) === queryFormat);
    const chosen = fmtMatch.length ? fmtMatch : colItems;
    for (const d of chosen) {
      const idx = d.sources.findIndex(s =>
        sourceColumnId(s) === colId
        && (httpUrl(s.url) || s.systemProtocol)
        && !(s.pending === false && s.available === false)
      );
      if (idx >= 0) picked.push({ item: d, sourceIndex: idx });
    }
  }
  return picked;
}

function renderCandidates() {
  if (!$('hub-results')) return;
  $('hub-results').hidden = !candidates.length;
  $('result-stop').hidden = !measuring;
  $('result-probe').disabled = measuring || query.busy || followupBusy || !resultSlice().some(d => d.selected);
  $('hub-followups').hidden = !remainingRuns.length && !archiveChoices.length;
  for (const [id, pool, label] of [['result-more', remainingRuns, '继续读取后续 Run'], ['result-raw', archiveChoices, '查询原始 .sra 文件']]) {
    const btn = $(id);
    if (!btn) continue;
    btn.hidden = !pool.length;
    btn.disabled = query.busy || followupBusy;
    btn.textContent = `${label}（剩余 ${pool.length}）`;
  }
  const allRows = groupedCandidateRows();
  const pages = Math.max(1, Math.ceil(allRows.length / RUN_PAGE_SIZE));
  resultPage = Math.min(resultPage, pages);
  const pageRows = visibleRunRows();
  $('result-prev').disabled = resultPage <= 1;
  $('result-next').disabled = resultPage >= pages;
  const selectedRows = allRows.filter(r => r.items.some(d => d.selected)).length;
  const count = candidates.filter(d => d.selected).length;
  $('result-count').textContent = `第 ${resultPage} / ${pages} 页 · 已选 ${selectedRows} / ${allRows.length} 个 Run（${count} 个文件）`;
  $('result-adopt').disabled = !count || measuring;
  $('result-adopt').textContent = `将已选 ${count} 项加入清单`;

  const cols = activeTableColumns();
  if (!allRows.length || !cols.length) {
    $('hub-result-rows').innerHTML = '';
    renderGates();
    return;
  }

  const colStats = id => {
    let total = 0, verified = 0;
    for (const r of pageRows) {
      for (const d of r.items) {
        const srcs = (d.sources || []).filter(s => sourceColumnId(s) === id);
        if (srcs.length) {
          total++;
          if (srcs.some(s => s.pending === false)) verified++;
        }
      }
    }
    return { total, verified };
  };

  const thead = `<thead><tr><th>Run 编号 / 文件</th>${cols.map(col => {
    const st = colStats(col.id);
    return `<th scope="col"><div class="col-head"><div class="col-head-top"><span>${escape(col.label)}</span><button type="button" class="btn-sm col-probe-btn" data-col-probe="${escape(col.id)}" ${measuring || !st.total ? 'disabled' : ''}>校验全部</button></div><span class="col-stats">本页已核 ${st.verified}/${st.total}</span></div></th>`;
  }).join('')}</tr></thead>`;

  const tbody = `<tbody>${pageRows.map(row => {
    const rowChecked = row.items.some(d => d.selected);
    const cells = cols.map(col => {
      const entries = [];
      for (const d of row.items) {
        (d.sources || []).forEach((s, idx) => {
          if (sourceColumnId(s) === col.id) entries.push({ d, s, idx });
        });
      }
      if (!entries.length) return `<td><span class="cell-meta">无此源</span></td>`;
      return `<td><div class="cell-source-list">${entries.map(({ d, s, idx }) => {
        const fmt = itemFormat(d);
        const active = d.selected && d.sourceIndex === idx;
        const failed = s.pending === false && s.available === false;
        const sizeVal = s.observedSize ?? d.size;
        const sizeText = sizeVal != null ? formatBytes(sizeVal) : '大小待核验';
        const stateText = s.latencyMs != null
          ? `${s.latencyMs} ms`
          : s.pending === false
            ? (s.available ? '可用' : `不可用 · ${probeErrorLabel(s.probeError, s.httpStatus)}`)
            : '待核验';
        return `<button type="button" class="cell-source-btn ${active ? 'is-active' : ''} ${failed ? 'is-failed' : ''}" data-pick-item="${escape(d.id)}" data-pick-source="${idx}" title="${escape(s.url)}">
          <span class="cell-title"><span class="fmt-badge fmt-${fmt}">${fmt.toUpperCase()}</span>${escape(d.filename)}</span>
          <span class="cell-meta">${escape(sizeText)} · ${escape(stateText)}</span>
        </button>`;
      }).join('')}</div></td>`;
    }).join('');
    return `<tr><td><label class="row-label"><input type="checkbox" data-row-check="${escape(row.key)}" ${rowChecked ? 'checked' : ''}><span>${escape(row.key)}</span></label></td>${cells}</tr>`;
  }).join('')}</tbody>`;

  const tfoot = `<tfoot><tr><td><strong>加入清单</strong></td>${cols.map(col => {
    const items = columnAdoptItems(col.id);
    return `<td><button type="button" class="btn-sm primary col-adopt-btn" data-col-adopt="${escape(col.id)}" ${!items.length || measuring ? 'disabled' : ''}>加入清单 (${items.length})</button></td>`;
  }).join('')}</tr></tfoot>`;

  $('hub-result-rows').innerHTML = `<table class="project-table">${thead}${tbody}${tfoot}</table>`;
  renderGates();
}

function renderQuery() {
  message('query-status', query.message || '', query.error);
  const m = query.manifest;
  if ($('manifest-info')) {
    $('manifest-info').hidden = !m;
    if (m) {
      const access = { public: '公开可下载', controlled: '受控访问（需向提供方申请授权）', withdrawn: '数据已撤回', unavailable: '暂无公开文件', unknown: '访问状态待确认' }[m.access] || '状态待确认';
      const link = (url, text) => httpUrl(url) ? `<p style="margin-top:0.3rem;">${escape(text)}：<span class="reference selectable">${escape(url)}</span></p>` : '';
      $('manifest-info').innerHTML = `<strong>${escape(m.accession)} · ${escape(access)}</strong><p style="margin-top:0.25rem;">解析到 ${(m.files || []).length} 个文件${m.partial ? '（大型项目分批返回，可点击下方继续读取）' : ''}。</p>${(m.warnings || []).length ? `<ul style="margin:0.35rem 0 0; padding-left:1.2rem;">${m.warnings.map(w => `<li>${escape(w)}</li>`).join('')}</ul>` : ''}${link(m.officialUrl, '官方数据页')}${link(m.applicationUrl, '受控申请入口')}`;
    }
  }
  renderGates();
}

function visibleDrafts() { return drafts.slice((draftPage - 1) * PAGE_SIZE, draftPage * PAGE_SIZE); }

function renderDrafts() {
  if (!$('draft-rows')) return;
  const pages = Math.max(1, Math.ceil(drafts.length / PAGE_SIZE));
  draftPage = Math.min(draftPage, pages);
  const selected = drafts.filter(d => d.selected);
  const known = selected.reduce((n, d) => n + (d.size ?? 0), 0);
  const unknown = selected.filter(d => d.size == null).length;
  $('draft-count').textContent = `共 ${drafts.length} 项 · 已勾选 ${selected.length} 项 · 预计 ${formatBytes(known)}${unknown ? `（另 ${unknown} 项待检验大小）` : ''}`;
  $('draft-empty').hidden = drafts.length > 0;
  $('draft-rows').innerHTML = visibleDrafts().map(d => {
    const curSrc = d.sources[d.sourceIndex];
    const reason = sourceReason(d.access, curSrc);
    let badgeClass = 'status-ready';
    let badgeText = curSrc?.headerVerified
      ? '已核验可用'
      : curSrc?.systemProtocol
        ? 'FTP/SFTP 直连协议'
        : d.accession === '直接链接'
          ? '直链就绪 · 可直接下载'
          : '已就绪 · 可直接下载';
    if (reason) {
      if (curSrc && curSrc.pending === false && curSrc.available === false) {
        badgeClass = 'status-error';
        badgeText = `不可用 · ${probeErrorLabel(curSrc.probeError, curSrc.httpStatus)}`;
      } else if (curSrc && curSrc.pending !== false) {
        badgeClass = 'status-pending';
        badgeText = '待核验（下载时自动核验）';
      } else {
        badgeClass = 'status-error';
        badgeText = reason;
      }
    }
    return `<tr data-draft="${escape(d.id)}" class="${d.selected ? 'is-selected' : ''}"><td><input type="checkbox" data-field="selected" aria-label="选择 ${escape(d.name)}" ${d.selected ? 'checked' : ''} ${selectable(d) ? '' : 'disabled'}></td><td><strong class="queue-filename">${escape(d.filename)}</strong><span class="file-meta">${escape(d.accession)}${d.run ? ` · ${escape(d.run)}` : ''}</span><label class="sr-only" for="name-${escape(d.id)}">保存文件名</label><input id="name-${escape(d.id)}" type="text" data-field="name" value="${escape(d.name)}" aria-label="${escape(d.filename)} 的保存文件名" spellcheck="false"></td><td><select data-field="sourceIndex" aria-label="${escape(d.filename)} 的来源">${d.sources.length ? d.sources.map((s, i) => `<option value="${i}" ${i === d.sourceIndex ? 'selected' : ''}>${escape(s.sourceName || '官方源')} · ${escape(s.protocol || 'http')}</option>`).join('') : '<option>无可用源</option>'}</select><span class="source-reason ${badgeClass}">${escape(badgeText)}</span><button type="button" class="btn-sm" data-probe="${escape(d.id)}" ${!connected || probeReason(probe, d) ? 'disabled' : ''}>${probe.busy?.draftId === d.id ? '检验中…' : '检验大小'}</button></td><td><strong class="queue-size">${formatBytes(d.size)}</strong><span class="file-meta">MD5: <span class="reference selectable">${escape(d.md5 || '未提供')}</span></span></td></tr>`;
  }).join('');
  $('draft-page').textContent = `第 ${draftPage} / ${pages} 页`;
  $('draft-prev').disabled = draftPage <= 1;
  $('draft-next').disabled = draftPage >= pages;
  for (const id of ['select-all', 'select-page', 'select-none', 'queue-invert', 'queue-probe', 'queue-remove']) {
    if ($(id)) $(id).disabled = !drafts.length;
  }
  renderGates();
}

function invalidateQuery(text = '') {
  resetResults();
  query = queryReducer(query, { type: 'invalidate', input: $('query-input')?.value || '', message: text });
  renderQuery();
}

async function runQuery(event) {
  event.preventDefault();
  if (!connected || query.busy) return;
  const input = $('query-input').value.trim();
  if (!input) {
    message('query-status', '请先输入生信编号或下载链接。', true);
    $('query-input').focus();
    return;
  }
  query = queryReducer(query, { type: 'start' });
  const generation = query.generation, source = query.source;
  resetResults();
  renderQuery();
  try {
    if (source === 'remoteFile') {
      const fresh = adopt(drafts, systemFileDrafts(input, generation));
      drafts.push(...fresh);
      query = queryReducer(query, { type: 'success', generation, message: `已加入 ${fresh.length} 个 FTP/SFTP 文件（FTP/SFTP 请使用 BioDownloader Lite 进行本地直连）。` });
    } else if (source === 'ftp') {
      const files = await officialFtpDrafts(input, generation, request => invoke('probe_source', { request }), () => generation === query.generation);
      if (generation !== query.generation) return;
      const fresh = adopt(drafts, files);
      drafts.push(...fresh);
      query = queryReducer(query, { type: 'success', generation, message: `已核验 ${files.length} 个官方镜像文件（新增 ${fresh.length} 项入队），请选择目录开始下载。` });
    } else if (source === 'links') {
      const fresh = adopt(drafts, directDrafts(input, `q${generation}`));
      drafts.push(...fresh);
      query = queryReducer(query, { type: 'success', generation, message: `已将 ${fresh.length} 条下载链接加入队列，选择保存目录后即可开始下载。` });
    } else {
      const ids = queryIds(input, source);
      let last = null;
      for (const accession of ids) {
        const manifest = await invoke('resolve_accession', { accession });
        if (generation !== query.generation) return;
        addManifestFiles(manifest);
        renderCandidates();
        if (!manifest.files?.length && manifest.access !== 'controlled' && manifest.access !== 'withdrawn') {
          throw Error(`${accession.replace(/^RAW/, '')} 没有返回公开可下载文件，请核对编号或尝试切换 SRA / EBI 来源。`);
        }
        last = manifest;
        if (manifest.access !== 'public') break;
      }
      if (['geo', 'zenodo'].includes(source) && candidates.length && !remainingRuns.length && !archiveChoices.length) {
        const fresh = adopt(drafts, candidates);
        drafts.push(...fresh);
        candidates = [];
        query = queryReducer(query, { type: 'success', generation, manifest: last, message: `查询成功，已将 ${fresh.length} 个文件加入待下载队列，选择目录后即可开始下载。` });
      } else {
        const modeHint = source === 'raw'
          ? `已查到 ${candidates.length} 个 SRA 原始归档文件，可点击「加入清单」或下方「加速下载」。`
          : source === 'ebi'
            ? `已查到 ${candidates.length} 个 EBI FASTQ 文件，可点击「校验全部」「加入清单」或下方「加速下载」。`
            : `已生成多来源对照表（共 ${groupedCandidateRows().length} 个 Run / ${candidates.length} 个文件），可点各列上方「校验全部」或底部「加入清单」。`;
        query = queryReducer(query, { type: 'success', generation, manifest: last, message: modeHint });
      }
    }
    renderDrafts();
  } catch (error) {
    query = queryReducer(query, { type: 'failure', generation, message: String(error) });
  } finally {
    if (generation === query.generation) {
      renderQuery();
      renderCandidates();
    }
  }
}

function absorb(snapshot) {
  const previousEpoch = transfers.epoch;
  reduceTransfers({ type: 'snapshot', snapshot });
  if (previousEpoch !== transfers.epoch) requests.clear();
  renderTransfers();
  if (transfers.resync && !transfers.syncing) void syncTransfers();
}

async function refreshSummary() {
  const generation = ++summaryGeneration;
  summaryChain = summaryChain.catch(() => {}).then(async () => {
    if (!connected || disposed) return;
    try {
      const result = await invoke('transfer_summary');
      if (generation !== summaryGeneration || disposed) return;
      summary = result;
      summaryError = '';
      if ($('engine-summary')) {
        $('engine-summary').textContent = `运行中 ${result.running} · 并发上限 ${result.maxRunning} · ${result.readyForDownloads ? '引擎就绪' : '暂停接收新任务'}`;
      }
    } catch (error) {
      if (generation === summaryGeneration) {
        summaryError = String(error);
        if ($('engine-summary')) $('engine-summary').textContent = `摘要异常：${summaryError}`;
      }
    }
    renderTransfers();
  });
  return summaryChain;
}

async function syncTransfers() {
  if (!connected || !listenerReady) return;
  reduceTransfers({ type: 'sync-start' });
  const generation = transfers.syncGeneration;
  renderTransfers();
  try {
    const envelope = await invoke('list_transfer_snapshot');
    const priorEpoch = transfers.epoch;
    reduceTransfers({ type: 'sync-success', generation, envelope });
    if (priorEpoch !== transfers.epoch) requests.clear();
  } catch (error) {
    reduceTransfers({ type: 'sync-failure', generation, message: String(error) });
  }
  if (generation === transfers.syncGeneration) {
    renderTransfers();
    await refreshSummary();
  }
}

function engineChoice(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const bio = ['ebi.ac.uk', 'ncbi.nlm.nih.gov', 'ngdc.cncb.ac.cn', 'cncb.ac.cn'].some(domain => host === domain || host.endsWith('.' + domain));
    const bioVal = $('engine-bio')?.value || 'inherit';
    const httpVal = $('engine-http')?.value || 'native';
    return (bio && bioVal !== 'inherit' ? bioVal : httpVal) || 'native';
  } catch {
    return 'native';
  }
}

async function loadEngineAssignments() {
  if (!connected) return;
  try {
    const map = await invoke('external_engine_assignments');
    for (const [slot, id] of [['http', 'engine-http'], ['bio', 'engine-bio']]) {
      const select = $(id);
      const val = map?.[slot];
      if (select && val && [...select.options].some(o => o.value === val)) select.value = val;
    }
  } catch {
    // Optional on test harness stubs
  }
}

for (const [slot, id] of [['http', 'engine-http'], ['bio', 'engine-bio']]) {
  $(id)?.addEventListener('change', async event => {
    try {
      await invoke('external_set_engine_assignment', { slot, engine: event.target.value });
      message('engine-assign-status', '引擎分配已保存至本地配置。');
    } catch (error) {
      message('engine-assign-status', String(error), true);
    }
  });
}

async function showEnginePaths() {
  try {
    const paths = await invoke('external_tool_paths');
    const entries = Object.entries(paths || {});
    message('external-paths', entries.length ? `已绑定本机程序：${entries.map(([k, p]) => `${k} → ${p}`).join(' ｜ ')}` : '尚未绑定自定义外部下载器（默认使用内置高速原生引擎）。');
  } catch (error) {
    message('external-paths', String(error), true);
  }
}

for (const button of document.querySelectorAll('[data-choose-tool]')) {
  button.addEventListener('click', async () => {
    try {
      const chosen = await invoke('external_choose_tool', { kind: button.dataset.chooseTool });
      await showEnginePaths();
      if (chosen) showToast(`已授权 ${button.dataset.chooseTool}：${chosen}`);
    } catch (error) {
      message('external-paths', String(error), true);
      showToast(String(error), true);
    }
  });
}

$('external-settings-link')?.addEventListener('click', () => { showView('settings-tab'); $('engine-http')?.focus(); });
$('engine-path-link')?.addEventListener('click', () => { showView('plugins-tab'); });

let cancelExternalBatch = false;
$('external-cancel')?.addEventListener('click', async () => {
  cancelExternalBatch = true;
  try { await invoke('external_stop'); } catch (error) { message('external-progress', String(error), true); }
});

async function runExternalBatch(batch) {
  cancelExternalBatch = false;
  showView('transfers-tab');
  $('external-tasks').hidden = false;
  $('external-cancel').hidden = false;
  try {
    for (const entry of batch) {
      if (cancelExternalBatch) break;
      message('external-progress', `${entry.engine} 正在加速下载 ${entry.request.name}…`);
      const item = document.createElement('li');
      try {
        const bytes = await invoke('external_direct', { kind: entry.engine, request: entry.request });
        item.textContent = `${entry.request.name} · ${entry.engine} · 已完成（${formatBytes(bytes)}）`;
        drafts = removeSubmitted(drafts, [entry.id]);
        renderDrafts();
      } catch (error) {
        item.textContent = `${entry.request.name} · ${entry.engine} · ${String(error)}`;
      }
      $('external-receipts').prepend(item);
    }
  } finally {
    $('external-cancel').hidden = true;
    message('external-progress', cancelExternalBatch ? '外部引擎下载已停止' : '外部引擎批次执行完毕');
  }
}

async function submit(mode = 'accelerated') {
  const triggerBtn = $('submit-accelerated');
  if (triggerBtn?.disabled || submitBusy) return;
  if (!account.user) {
    message('submit-status', '请先登录账号后再开始加速下载。', true);
    showToast('请先登录账号', true);
    showView('profile-tab');
    return;
  }
  if (!$('directory').value.trim()) {
    message('submit-status', '请先选择「下载目标位置」文件夹后再开始下载。', true);
    showToast('请先选择保存文件夹', true);
    $('directory').focus();
    return;
  }
  submitBusy = true;
  const generation = ++submitGeneration;
  renderGates();
  try {
    if (mode === 'accelerated' && !acceleration.ready) {
      message('submit-status', '正在自动开启下载加速器…');
      await setAcceleration(true);
      if (generation !== submitGeneration) return;
      if (!acceleration.ready) {
        message('submit-status', $('acceleration-status')?.textContent || '加速器启动失败，请检查账号流量或网络状态。', true);
        return;
      }
    }
    if (!drafts.some(d => d.selected) && candidates.some(d => d.selected && selectable(d))) {
      const fresh = adopt(drafts, candidates);
      drafts.push(...fresh);
      candidates = [];
      renderCandidates();
      renderDrafts();
    }
    // If acceleration is now ready, retry items that previously failed only because direct probing timed out.
    if (mode === 'accelerated' && acceleration.ready) {
      for (const d of drafts) {
        if (!d.selected) continue;
        const cur = d.sources[d.sourceIndex];
        if (cur && cur.pending === false && cur.available === false && ['timeout', 'transport'].includes(cur.probeError)) {
          cur.pending = true;
          cur.probeError = null;
          cur.httpStatus = null;
        }
      }
    }
    const pendingSelected = drafts.filter(d => d.selected && d.sources[d.sourceIndex]?.pending !== false && !probeReason(probe, d));
    if (pendingSelected.length) {
      message('submit-status', `正在核验 ${pendingSelected.length} 个文件来源可用性…`);
      for (const d of pendingSelected) {
        await verifyDraft(d);
        if (generation !== submitGeneration) return;
      }
    }
    let batch = [];
    const skippedUnavailable = [];
    const skippedActive = [];
    const skippedBatchDup = [];
    const seenDest = new Set();
    try {
      const selectedDrafts = drafts.filter(d => d.selected);
      for (const d of selectedDrafts) {
        const cur = d.sources[d.sourceIndex];
        const badReason = sourceReason(d.access, cur);
        if (badReason) {
          const detail = cur && cur.pending === false && cur.available === false
            ? probeErrorLabel(cur.probeError, cur.httpStatus)
            : badReason;
          skippedUnavailable.push(`${d.filename}（${detail}）`);
          d.selected = false;
          continue;
        }
        const request = submitRequest(d, $('directory').value.trim(), $('folder').value.trim(), $('verify-md5').checked, mode);
        const existing = findActiveDestinationConflict(transfers.tasks, request);
        if (existing) {
          skippedActive.push({ name: d.name, state: STATES[existing.state] || existing.state });
          continue;
        }
        const destKey = destinationKey(requestDestination(request));
        if (destKey && seenDest.has(destKey)) {
          skippedBatchDup.push(d.name);
          continue;
        }
        if (destKey) seenDest.add(destKey);
        batch.push({
          id: d.id,
          repairMd5: d.md5 || null,
          request
        });
      }
      if (skippedUnavailable.length) renderDrafts();
      if (!batch.length && skippedActive.length) {
        const msg = skippedActive.length === 1
          ? `「${skippedActive[0].name}」已在传输列表中（${skippedActive[0].state}），请直接在传输列表继续或取消后再重新下载`
          : `${skippedActive.length} 个所选文件已在传输列表中，请直接在传输列表继续或取消后再重新下载`;
        message('submit-status', msg, true);
        showToast(msg, true);
        filter = 'active';
        for (const tab of document.querySelectorAll('[data-filter]')) {
          const isAct = tab.dataset.filter === 'active';
          tab.classList.toggle('selected', isAct);
          tab.setAttribute('aria-pressed', String(isAct));
        }
        showView('transfers-tab');
        return;
      }
      if (!batch.length) {
        throw new Error(skippedUnavailable.length
          ? `所选文件均无法下载：${skippedUnavailable.slice(0, 3).join('；')}${skippedUnavailable.length > 3 ? ` 等 ${skippedUnavailable.length} 项` : ''}`
          : '请至少勾选 1 个可下载文件');
      }
      if (batch.length > 1000) throw new Error('单批最多提交 1000 个文件');
    } catch (error) {
      message('submit-status', String(error), true);
      showToast(String(error), true);
      return;
    }

    const epoch = transfers.epoch, syncGeneration = transfers.syncGeneration;
    message('submit-status', '正在创建下载任务…');
    try {
      if (mode === 'direct' && $('engine-http')) {
        batch.forEach(entry => { entry.engine = engineChoice(entry.request.url); });
        const external = batch.filter(entry => entry.engine !== 'native');
        if (external.length) {
          await runExternalBatch(external);
          batch = batch.filter(entry => entry.engine === 'native');
          if (!batch.length || cancelExternalBatch) return;
        }
      }
      const snapshots = await invoke('submit_transfers', {
        requests: batch.map(b => b.request),
        repairMd5: batch.map(b => b.repairMd5)
      });
      if (generation !== submitGeneration) return;
      if (!Array.isArray(snapshots) || snapshots.some(s => !validSnapshot(s))) {
        throw new Error('提交回执异常，请先前往传输列表核对任务状态');
      }
      if ((epoch && transfers.epoch !== epoch) || snapshots.some(s => transfers.retired.has(s.process_epoch))) {
        message('submit-status', '进程状态已刷新，请先在传输列表核对任务。', true);
        await syncTransfers();
        return;
      }
      for (const snapshot of snapshots) absorb(snapshot);
      if (transfers.epoch && (epoch === null || epoch === transfers.epoch) && syncGeneration === transfers.syncGeneration && snapshots.length === batch.length) {
        snapshots.forEach((s, i) => {
          if (s.process_epoch === transfers.epoch) requests.set(`${s.process_epoch}:${s.key.id}`, structuredClone(batch[i].request));
        });
      }
      drafts = removeSubmitted(drafts, batch.map(b => b.id));
      const notes = [];
      if (skippedActive.length) notes.push(`跳过 ${skippedActive.length} 个已在传输中`);
      if (skippedBatchDup.length) notes.push(`忽略 ${skippedBatchDup.length} 个重复项`);
      if (skippedUnavailable.length) notes.push(`跳过 ${skippedUnavailable.length} 个不可用`);
      const skipNote = notes.length ? `（${notes.join('，')}）` : '';
      message('submit-status', `已开始下载 ${batch.length} 个文件，正在传输列表显示实时进度。${skipNote}`);
      showToast(`已开始下载 ${batch.length} 个文件${skipNote}`);
      renderDrafts();
      filter = 'active';
      for (const tab of document.querySelectorAll('[data-filter]')) {
        const isAct = tab.dataset.filter === 'active';
        tab.classList.toggle('selected', isAct);
        tab.setAttribute('aria-pressed', String(isAct));
      }
      showView('transfers-tab');
      await refreshSummary();
    } catch (error) {
      message('submit-status', `提交失败：${String(error)}`, true);
      announce(`提交未确认：${String(error)}`, true);
      await syncTransfers();
    }
  } finally {
    if (generation === submitGeneration) {
      submitBusy = false;
      renderGates();
    }
  }
}

const transferSelection = new Map();
let selectionEpoch = null, batchBusy = false, historyScan = null, historyStop = false, repairBusy = false;

function filteredTasks() {
  const search = ($('transfer-search')?.value || '').trim().toLocaleLowerCase();
  return [...transfers.tasks.values()].filter(t =>
    (filter === 'active' ? !['completed', 'failed', 'cancelled'].includes(t.state) : t.state === filter) &&
    String(t.name).toLocaleLowerCase().includes(search)
  );
}

function taskOptions(task) {
  return {
    connected,
    ready: transfers.ready && listenerReady,
    fault: !!fault(),
    busy: transfers.pending.has(task.key.id) || saveBusy,
    hasRequest: requests.has(`${transfers.epoch}:${task.key.id}`)
  };
}

const sourceAuthorization = mountSourceAuthorization({
  panel: $('source-authorization-panel'),
  form: $('source-authorization-form'),
  input: $('source-authorization-url'),
  cancel: $('source-authorization-cancel'),
  label: $('source-authorization-label'),
  current: id => transfers.tasks.get(id),
  allowed: task => !disposed && !controlReason(task, 'authorize', taskOptions(task)),
  invoke,
  sync: syncTransfers,
  report: announce
});

function renderTransfers() {
  sourceAuthorization.reconcile();
  const activeElement = document.activeElement;
  const focusedAction = activeElement?.dataset?.action, focusedId = activeElement?.closest?.('[data-task]')?.dataset?.task;
  const all = [...transfers.tasks.values()], matched = filteredTasks();
  const pages = Math.max(1, Math.ceil(matched.length / PAGE_SIZE));
  transferPage = Math.min(transferPage, pages);
  const totals = { active: 0, completed: 0, failed: 0, cancelled: 0 };
  const labels = { active: '正在下载', completed: '已完成', failed: '下载失败', cancelled: '已取消' };
  for (const t of all) totals[['completed', 'failed', 'cancelled'].includes(t.state) ? t.state : 'active']++;

  if ($('transfer-count')) {
    $('transfer-count').textContent = String(totals.active);
    $('transfer-count').hidden = totals.active === 0;
  }
  for (const tab of document.querySelectorAll('[data-filter]')) {
    tab.textContent = `${labels[tab.dataset.filter]} (${totals[tab.dataset.filter]})`;
  }

  if (selectionEpoch !== transfers.epoch) { transferSelection.clear(); selectionEpoch = transfers.epoch; }
  for (const [id, generation] of transferSelection) {
    if (transfers.tasks.get(id)?.key.generation !== generation) transferSelection.delete(id);
  }
  const selected = matched.filter(t => transferSelection.get(t.key.id) === t.key.generation);
  const selectAll = $('transfer-select-matches');
  if (selectAll) {
    selectAll.checked = !!matched.length && matched.length === selected.length;
    selectAll.indeterminate = selected.length > 0 && selected.length < matched.length;
    selectAll.disabled = batchBusy || !transfers.ready || !matched.length;
  }
  const scope = selected.length ? selected : matched;
  if ($('history-stop')) {
    $('history-stop').hidden = !historyScan;
    $('history-stop').disabled = historyStop;
  }
  const mismatches = scope.filter(t => t.redownloadable_mismatch);
  if ($('history-redownload')) {
    $('history-redownload').hidden = filter !== 'completed' || !mismatches.length;
    $('history-redownload').disabled = batchBusy || repairBusy || !connected || !transfers.ready || !!fault() || !mismatches.length;
    $('history-redownload').textContent = `一键重下 MD5 不一致文件 (${mismatches.length})`;
  }
  for (const [id, visible] of [['history-md5', filter === 'completed'], ['history-cancel', filter === 'active'], ['history-forget', filter !== 'active']]) {
    const button = $(id);
    if (!button) continue;
    button.hidden = !visible;
    button.disabled = batchBusy || repairBusy || !connected || !transfers.ready || !!fault() || !scope.length;
    if (visible) {
      button.textContent = id === 'history-md5'
        ? `校验 MD5 (${scope.length})`
        : id === 'history-forget'
          ? `清空记录 (${scope.length})`
          : `取消任务 (${scope.length})`;
    }
  }
  if ($('transfer-selection-count')) {
    $('transfer-selection-count').textContent = matched.length ? `已选 ${selected.length} / ${matched.length} 项` : '';
  }
  for (const button of document.querySelectorAll('[data-transfer-bulk]')) {
    const action = button.dataset.transferBulk;
    button.hidden = action === 'retry' ? !['failed', 'cancelled'].includes(filter) : filter !== 'active';
    button.disabled = batchBusy || !selected.some(t => !controlReason(t, action, taskOptions(t)));
  }

  message(
    'transfer-status',
    !connected
      ? '原生运行时未连接。'
      : transfers.syncing
        ? '正在同步任务列表…'
        : transfers.error
          ? `同步异常：${transfers.error}`
          : summaryError
            ? `任务摘要读取异常：${summaryError}`
            : `共 ${all.length} 项记录 · 当前列表 ${matched.length} 项`,
    !!transfers.error || !!summaryError
  );

  const names = { pause: '暂停', resume: '继续', cancel: '取消', retry: '重试', authorize: '重供链接' };
  const emptyIcons = { active: '', completed: '', failed: '', cancelled: '' };
  const emptyTexts = { active: '暂无正在下载的任务', completed: '暂无已完成的下载记录', failed: '暂无下载失败的任务', cancelled: '暂无已取消的任务' };

  const listEl = $('transfer-list');
  if (listEl) {
    listEl.innerHTML = matched.length
      ? matched.slice((transferPage - 1) * PAGE_SIZE, transferPage * PAGE_SIZE).map(t => {
        const pct = progress(t), options = taskOptions(t);
        const actions = ['failed', 'cancelled'].includes(t.state)
          ? ['retry']
          : t.state === 'completed'
            ? []
            : [t.state === 'paused' ? 'resume' : 'pause', 'cancel'];
        if (t.needs_authorization) actions.unshift('authorize');
        return `<article class="transfer-item" data-task="${escape(t.key.id)}"><div class="tl-body"><label class="transfer-name"><input type="checkbox" data-select-transfer aria-label="选择 ${escape(t.name)}" ${transferSelection.get(t.key.id) === t.key.generation ? 'checked' : ''} ${batchBusy || !transfers.ready ? 'disabled' : ''}> ${escape(t.name)}</label><div class="transfer-progress-row">${pct === null ? '<span>正在获取文件总大小…</span>' : `<progress max="100" value="${pct}" aria-label="${escape(t.name)} 下载进度"></progress><span>${pct.toFixed(1)}%</span>`}</div><div class="transfer-meta"><span>${formatBytes(t.bytes)} / ${formatBytes(t.total)}</span><span data-rate>—</span><span class="state">${escape(t.state === 'running' ? taskPhaseText(t) || STATES[t.state] : STATES[t.state])}</span><span>${t.md5_verified ? 'MD5 已核验一致' : t.redownloadable_mismatch ? 'MD5 不一致' : 'MD5 未核验'}</span></div><p class="task-detail">保存位置：${escape(t.destination)}</p><p class="task-detail">${escape(settlementText(t))}</p><p class="task-detail retry-text"></p>${t.needs_authorization ? `<p class="auth-warning">重启后恢复此任务需点击右侧「重供链接」确认原始地址，再点击「继续」。</p>` : ''}<p class="task-error" data-error-text hidden></p></div><div class="tl-actions">${actions.map(action => { const reason = controlReason(t, action, options); return `<button data-action="${action}" ${reason ? 'disabled' : ''} title="${escape(reason || names[action])}" aria-label="${names[action]} ${escape(t.name)}">${names[action]}</button>`; }).join('')}${t.state === 'completed' ? `<button data-action="md5one" ${!connected || !transfers.ready || batchBusy ? 'disabled' : ''}>校验 MD5</button>` : ''}${t.state === 'completed' && /\.(?:fq|fastq)\.gz$/i.test(t.name) ? `<button data-action="repair" ${!connected || !transfers.ready || repairBusy ? 'disabled' : ''} title="扫描全部 gzip 块，损坏时定向修复生成新副本">校验并修复</button>` : ''}<button data-action="folder" ${!connected || !transfers.ready ? 'disabled' : ''}>打开目录</button></div></article>`;
      }).join('')
      : `<div class="empty-state"><div class="empty-icon">${emptyIcons[filter]}</div><p>${emptyTexts[filter]}</p></div>`;

    for (const row of listEl.querySelectorAll('[data-task]')) {
      const task = transfers.tasks.get(row.dataset.task);
      const error = row.querySelector('[data-error-text]');
      if (error && task) {
        error.textContent = taskErrorText(task);
        error.hidden = !error.textContent;
      }
      const retryNode = row.querySelector('.retry-text');
      if (retryNode && task) retryNode.textContent = taskRetryText(task);
    }
    if (focusedAction && focusedId) {
      const row = [...listEl.querySelectorAll('[data-task]')].find(el => el.dataset.task === focusedId);
      row?.querySelector(`[data-action="${focusedAction}"]`)?.focus({ preventScroll: true });
    }
  }
  if ($('transfer-page')) $('transfer-page').textContent = `第 ${transferPage} / ${pages} 页`;
  if ($('transfer-prev')) $('transfer-prev').disabled = transferPage <= 1;
  if ($('transfer-next')) $('transfer-next').disabled = transferPage >= pages;
  renderRates();
  renderGates();
}

function renderRates() {
  if (disposed) return;
  const now = performance.now(), trusted = connected && listenerReady && transfers.ready && !fault() && !summaryError;
  const listEl = $('transfer-list');
  if (listEl) {
    for (const row of listEl.querySelectorAll('[data-task]')) {
      const task = transfers.tasks.get(row.dataset.task), node = row.querySelector('[data-rate]');
      if (node && task) node.textContent = rateText(projectRate(task, rates.get(row.dataset.task), now, trusted));
    }
  }
  const total = aggregateRates(transfers.tasks, rates, now, trusted);
  const anyRunning = [...transfers.tasks.values()].some(t => t.state === 'running');
  if ($('total-speed')) {
    $('total-speed').textContent = total.bps !== null
      ? `${formatBytes(total.bps)}/s`
      : anyRunning || total.unknown
        ? '速率待确认'
        : '0 B/s';
  }
}

function invalidateVisibleRates() {
  if (document.visibilityState === 'visible') {
    rates.clear();
    renderRates();
  }
}
document.addEventListener('visibilitychange', invalidateVisibleRates);

async function startRepair(task) {
  if (repairBusy || !connected || !transfers.ready) return;
  repairBusy = true;
  const panel = $('fastq-repair-status');
  panel.hidden = false;
  panel.textContent = `正在扫描校验 ${task.name}…`;
  renderTransfers();
  try {
    await invoke('start_fastq_repair', { key: task.key });
    while (!disposed) {
      const r = await invoke('fastq_repair_status');
      panel.textContent = `${task.name} · ${r.phase} · 已扫描 ${formatBytes(r.scanned)} / ${formatBytes(r.total)} · 补取 ${formatBytes(r.fetched)} · 修补 ${r.patched} 块${r.verified_md5 ? ' · 全文 MD5 通过' : ''}${r.output ? ` · 输出：${r.output}` : ''}`;
      if (!r.busy) break;
      await new Promise(resolve => setTimeout(resolve, 650));
    }
  } catch (e) {
    panel.textContent = `校验修复结果：${String(e)}`;
  } finally {
    repairBusy = false;
    if (!disposed) renderTransfers();
  }
}

async function verifySingleTaskMd5(task) {
  if (batchBusy || !connected || !transfers.ready) return;
  batchBusy = true;
  renderTransfers();
  showToast(`正在校验 ${task.name} 的 MD5…`);
  let token = null;
  try {
    token = await invoke('begin_history_md5');
    const status = await invoke('verify_transfer_md5', { epoch: transfers.epoch, key: task.key, token });
    await syncTransfers();
    if (status === 'match') showToast(`${task.name} 全文 MD5 校验一致！`);
    else if (status === 'no_reference') showToast(`ℹ️ ${task.name} 无官方参考 MD5，已完成本地文件检查`);
    else showToast(`${task.name} 与参考 MD5 不一致，原文件已保留`, true);
  } catch (error) {
    showToast(`校验失败：${String(error)}`, true);
  } finally {
    if (token) await invoke('stop_history_md5', { token }).catch(() => {});
    batchBusy = false;
    if (!disposed) renderTransfers();
  }
}

async function control(id, action) {
  const task = transfers.tasks.get(id);
  if (!task) return;
  if (action === 'folder') {
    if (!connected || !transfers.ready) return;
    try { await invoke('open_transfer_directory', { key: task.key, epoch: transfers.epoch }); }
    catch (error) { announce(`打开目录失败：${String(error)}`, true); }
    return;
  }
  if (action === 'md5one') {
    if (task.state === 'completed') await verifySingleTaskMd5(task);
    return;
  }
  if (action === 'repair') {
    if (task.state === 'completed') await startRepair(task);
    return;
  }
  if (!COMMANDS[action]) return;
  const reason = controlReason(task, action, taskOptions(task));
  if (reason) { announce(reason, true); return; }
  if (action === 'authorize') { sourceAuthorization.open(task); return; }
  sourceAuthorization.close();
  const epoch = transfers.epoch, key = { id: task.key.id, generation: task.key.generation }, opId = ++operation;
  reduceTransfers({ type: 'op-start', id, opId });
  renderTransfers();
  try {
    const args = { key };
    const snapshot = await invoke(COMMANDS[action], args);
    if (epoch !== transfers.epoch || transfers.tasks.get(id)?.key.generation !== key.generation) return;
    if (snapshot) absorb(snapshot);
    await refreshSummary();
    return true;
  } catch (error) {
    if (epoch === transfers.epoch && transfers.tasks.get(id)?.key.generation === key.generation) {
      announce(`操作失败：${String(error)}`, true);
      await syncTransfers();
    }
  } finally {
    reduceTransfers({ type: 'op-end', id, epoch, generation: key.generation, opId });
    renderTransfers();
  }
}

async function retryPersistence() {
  if (!connected || saveBusy) return;
  saveBusy = true;
  renderTransfers();
  try {
    await invoke('retry_transfer_persistence');
    await syncTransfers();
    announce(fault() ? '存储故障仍未解除，请检查磁盘后重试。' : '状态保存已恢复。', !!fault());
  } catch (error) {
    announce(`重试保存失败：${String(error)}`, true);
  } finally {
    saveBusy = false;
    renderTransfers();
  }
}

/* ==================== 商店与购买 ==================== */
let storeLoaded = false, storeBusy = false, storeCatalog = [], checkout = null;

function resetCheckout() {
  checkout = null;
  if ($('checkout-form')) $('checkout-form').hidden = false;
  for (const id of ['checkout-pay', 'checkout-review', 'checkout-next', 'checkout-orders']) {
    if ($(id)) $(id).hidden = true;
  }
  if ($('checkout-orders')) $('checkout-orders').textContent = '';
  message('checkout-status', '');
}

function closePurchaseDialog() {
  resetCheckout();
  $('purchase-dialog')?.close();
}

function updatePurchaseTotal() {
  if (!checkout) return;
  const quantity = $('checkout-quantity').valueAsNumber;
  const valid = Number.isInteger(quantity) && quantity > 0 && quantity <= 99;
  const amount = valid ? `¥${(quantity * checkout.pkg.price).toFixed(2)}` : '—';
  $('checkout-total').textContent = `应付合计：${amount}`;
  $('checkout-submit').textContent = $('checkout-method').value === 'balance' ? `使用余额支付 ${amount}` : `创建支付宝订单 (${amount})`;
  $('checkout-submit').disabled = !valid || !$('checkout-method').value || checkout.flow.stage !== 'idle';
}

function renderPackageCard(p, index) {
  const validity = p.permanent ? '永久有效 · 不过期' : Number.isFinite(p.days) ? `有效期 ${p.days} 天` : '周期会员套餐';
  const price = Number.isFinite(p.price) ? `¥${p.price.toFixed(2)}` : '官网查看';
  return `<div class="package-card"><div class="package-title">${escape(p.name)}</div><div class="package-price">${price}</div><div class="package-meta">${escape(validity)} · <strong>${formatBytes(p.trafficBytes)}</strong></div><button type="button" class="primary" data-buy-package="${index}">立即选购</button></div>`;
}

async function loadStore() {
  if (!connected || storeBusy) return;
  storeBusy = true;
  renderGates();
  message('store-status', '正在加载套餐列表…');
  try {
    const response = await invoke('account_action', { action: { action: 'packages' } });
    if (!accountSucceeded(response) || !Array.isArray(response.packages)) throw new Error('套餐读取失败');
    storeCatalog = response.packages;
    const periodic = [], perm = [];
    storeCatalog.forEach((p, index) => {
      (p.permanent ? perm : periodic).push(renderPackageCard(p, index));
    });
    if ($('store-packages')) $('store-packages').innerHTML = periodic.join('') || '<p class="muted">暂无周期套餐</p>';
    if ($('store-packages-perm')) $('store-packages-perm').innerHTML = perm.join('') || '<p class="muted">暂无永久流量包</p>';
    if ($('store-perm-card')) $('store-perm-card').hidden = perm.length === 0;
    storeLoaded = true;
    message('store-status', '');
  } catch {
    message('store-status', '套餐读取失败，请点击右上角「刷新套餐」重试。', true);
  } finally {
    storeBusy = false;
    renderGates();
  }
}

/* ==================== 账户认证与个人中心 (2.3.3 一致，无下拉选择器) ==================== */
let currentAuthTab = 'login';
function switchAuthTab(tab) {
  currentAuthTab = tab;
  for (const btn of document.querySelectorAll('[data-auth-tab]')) {
    const active = btn.dataset.authTab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  if ($('login-form')) $('login-form').hidden = tab !== 'login';
  if ($('register-form')) $('register-form').hidden = tab !== 'register';
  if ($('forgot-form')) $('forgot-form').hidden = tab !== 'forgot';
  message('account-status', '');
  const firstInput = $(tab === 'login' ? 'login-username' : tab === 'register' ? 'reg-username' : 'forgot-email');
  firstInput?.focus();
}

for (const btn of document.querySelectorAll('[data-auth-tab]')) {
  btn.addEventListener('click', () => switchAuthTab(btn.dataset.authTab));
}

function userFrom(response) {
  const u = response?.user || response?.data?.user || response?.data || response || {};
  return {
    uid: u.uid || '',
    username: u.username || u.email || '已登录用户',
    email: u.email || '',
    inviteCode: u.inviteCode || '',
    balance: Number.isFinite(u.balance) ? u.balance : 0,
    remainingTraffic: u.remainingTraffic,
    trafficLimit: u.trafficLimit,
    trafficConsumed: u.trafficConsumed,
    permanentTrafficLimit: u.permanentTrafficLimit,
    permanentTrafficConsumed: u.permanentTrafficConsumed,
    maxDevices: u.maxDevices,
    expireAt: u.expireAt,
    isActive: u.isActive
  };
}

function renderAccount() {
  if (checkout && (!account.user || checkout.owner !== account.user.username)) closePurchaseDialog();
  cloudWorkspace.syncAuth();
  const u = account.user;

  if ($('auth-card')) $('auth-card').hidden = Boolean(u);
  if ($('logged-in-profile')) $('logged-in-profile').hidden = !u;

  if ($('header-username')) {
    $('header-username').textContent = u ? `${u.username}` : '未登录 · 点击登录';
  }
  if ($('header-traffic-wrap')) {
    $('header-traffic-wrap').hidden = !u;
    if (u) {
      const permRem = Number.isFinite(u.permanentTrafficLimit) && Number.isFinite(u.permanentTrafficConsumed)
        ? Math.max(0, u.permanentTrafficLimit - u.permanentTrafficConsumed)
        : 0;
      const rem = Number.isFinite(u.remainingTraffic) ? u.remainingTraffic : permRem;
      const total = Math.max(rem, (Number(u.trafficLimit) || 0) + permRem, 1);
      const pct = Math.max(0, Math.min(100, (rem / total) * 100));
      $('header-traffic-text').textContent = formatBytes(rem);
      $('header-traffic-fill').style.width = `${pct.toFixed(1)}%`;
    }
  }

  if (u) {
    const permRem = Number.isFinite(u.permanentTrafficLimit) && Number.isFinite(u.permanentTrafficConsumed)
      ? Math.max(0, u.permanentTrafficLimit - u.permanentTrafficConsumed)
      : 0;
    const expiry = u.expireAt ? new Date(u.expireAt) : null;
    if ($('account-summary')) $('account-summary').textContent = u.username;
    if ($('prof-username')) $('prof-username').textContent = u.username;
    if ($('prof-email')) $('prof-email').textContent = u.email || '未绑定（建议在下方绑定）';
    if ($('prof-expiry')) $('prof-expiry').textContent = expiry && Number.isFinite(expiry.getTime()) ? expiry.toLocaleString() : '无有效周期套餐';
    if ($('prof-traffic')) $('prof-traffic').textContent = Number.isFinite(u.remainingTraffic) ? formatBytes(u.remainingTraffic) : '0 B';
    if ($('prof-perm-traffic')) $('prof-perm-traffic').textContent = formatBytes(permRem);
    if ($('prof-devices-max')) $('prof-devices-max').textContent = u.maxDevices ? `${u.maxDevices} 台` : '默认 2 台';
    if ($('prof-balance')) $('prof-balance').textContent = Number(u.balance || 0).toFixed(2);
    if ($('bind-email-hint')) {
      $('bind-email-hint').textContent = u.email ? `当前已绑定：${u.email}（输入新邮箱可更换绑定）` : '未绑定安全邮箱，绑定后支持邮箱登录与找回密码。';
    }
    const code = u.inviteCode || '';
    if ($('account-invite')) $('account-invite').hidden = !code;
    if ($('prof-invite-code')) $('prof-invite-code').textContent = code || '-';
    if ($('invite-code-readonly')) $('invite-code-readonly').value = code ? `https://biodown.ye.aimeals.cn/user?invite=${encodeURIComponent(code)}` : '';
  }

  const statusText = accountQueue.sessionUnknown
    ? `${account.message} 会话状态待确认，请点击注销退出后重新登录。`
    : account.message;
  message(u ? 'profile-action-status' : 'account-status', statusText, account.error || accountQueue.sessionUnknown);
  renderGates();
}

async function runAccount(action, fields = {}, { silent = false } = {}) {
  if (!connected || account.busy || accountQueue.sessionUnknown) return null;
  let args;
  try {
    args = accountAction(action, fields);
  } catch (error) {
    message(account.user ? 'profile-action-status' : 'account-status', String(error), true);
    showToast(String(error), true);
    return null;
  }
  const clear = ['login', 'register'].includes(action);
  account = accountReducer(account, { type: 'start', clear });
  const generation = account.generation;
  renderAccount();
  try {
    const response = await accountQueue.action(args);
    if (generation !== account.generation) return null;
    if (!accountSucceeded(response)) throw new Error(response?.message || response?.error || '操作未成功，请核对输入');
    let user;
    if (clear || action === 'resetToken' || action === 'redeem' || action === 'confirmEmailBind' || action === 'checkin') {
      const info = await accountQueue.action(accountAction('info'));
      if (generation !== account.generation) return null;
      if (accountSucceeded(info)) user = userFrom(info);
      else if (clear) throw new Error(info?.message || '登录成功但读取账户详情失败，请点击刷新');
    } else if (action === 'info') {
      user = userFrom(response);
    }
    const msg = response.message || (clear ? '登录成功' : '操作成功');
    account = accountReducer(account, { type: 'success', generation, user, result: response, message: silent ? '' : msg });
    if (!silent && msg) showToast(msg);
    if (action === 'checkin') {
      const reward = response.rewardText || (Number.isFinite(response.rewardBytes) ? `+${formatBytes(response.rewardBytes)}` : msg);
      if ($('checkin-reward')) $('checkin-reward').textContent = reward;
      if ($('checkin-detail')) $('checkin-detail').textContent = response.message || '签到奖励已自动计入永久流量！';
      $('checkin-dialog')?.showModal();
    }
    if (action === 'confirmPasswordReset') {
      switchAuthTab('login');
      message('account-status', '密码重置成功，请使用新密码登录。');
    }
    return response;
  } catch (error) {
    const errMsg = String(error?.message || error).replace(/^Error:\s*/, '');
    account = accountReducer(account, { type: 'failure', generation, message: silent ? '' : errMsg });
    if (!silent) showToast(errMsg, true);
    return null;
  } finally {
    await refreshAcceleration();
    if (generation === account.generation) renderAccount();
    if (account.user && (action === 'info' || action === 'login')) {
      void maybeAutoStartAcceleration();
    }
  }
}

async function logout() {
  if (!connected || logoutBusy) return;
  logoutBusy = true;
  autoAccelAttemptedKey = '';
  account = accountReducer(account, { type: 'logout' });
  const generation = account.generation;
  renderAccount();
  try {
    await accountQueue.logout();
    account = accountReducer(account, { type: 'success', generation, user: null, message: '已安全退出登录。' });
    showToast('已退出登录');
  } catch (error) {
    account = accountReducer(account, { type: 'failure', generation, message: `退出异常：${String(error)}` });
  } finally {
    logoutBusy = false;
    await refreshAcceleration();
    renderAccount();
  }
}

$('login-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const username = $('login-username').value.trim();
  const password = $('login-password').value;
  $('login-password').value = '';
  void runAccount('login', { username, password });
});

$('register-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const username = $('reg-username').value.trim();
  const password = $('reg-password').value;
  const email = $('reg-email').value.trim();
  const inviteCode = $('reg-invite').value.trim();
  $('reg-password').value = '';
  void runAccount('register', { username, password, email, inviteCode });
});

$('send-reset-code')?.addEventListener('click', () => {
  const email = $('forgot-email').value.trim();
  if (!email) { message('account-status', '请先输入已绑定的邮箱地址', true); $('forgot-email').focus(); return; }
  void runAccount('requestPasswordReset', { email });
});

$('forgot-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const email = $('forgot-email').value.trim();
  const code = $('forgot-code').value.trim();
  const newPassword = $('forgot-password').value;
  $('forgot-password').value = '';
  void runAccount('confirmPasswordReset', { email, code, newPassword });
});

$('redeem-submit')?.addEventListener('click', async () => {
  const code = $('redeem-code-input').value.trim().toUpperCase();
  if (!code) { showToast('请输入兑换码', true); $('redeem-code-input').focus(); return; }
  const ok = await runAccount('redeem', { code });
  if (ok) $('redeem-code-input').value = '';
});

$('send-bind-code')?.addEventListener('click', () => {
  const email = $('bind-email-input').value.trim();
  if (!email) { showToast('请先输入邮箱地址', true); $('bind-email-input').focus(); return; }
  void runAccount('requestEmailBindCode', { email });
});

$('confirm-bind-email')?.addEventListener('click', async () => {
  const email = $('bind-email-input').value.trim();
  const code = $('bind-code-input').value.trim();
  if (!email || !code) { showToast('请填写邮箱地址和 6 位验证码', true); return; }
  const ok = await runAccount('confirmEmailBind', { email, code });
  if (ok) $('bind-code-input').value = '';
});

$('reset-token-btn')?.addEventListener('click', () => void runAccount('resetToken'));
$('logout')?.addEventListener('click', logout);

function triggerCheckin() {
  if (!account.user) {
    showView('profile-tab');
    switchAuthTab('login');
    message('account-status', '请先登录账号，再领取每日签到流量奖励。');
    showToast('请先登录账号');
    return;
  }
  void runAccount('checkin');
}
$('header-checkin')?.addEventListener('click', triggerCheckin);
$('profile-checkin')?.addEventListener('click', triggerCheckin);

/* 充值弹窗 */
let pendingRechargeOrderId = null;
$('open-recharge-btn')?.addEventListener('click', () => {
  pendingRechargeOrderId = null;
  if ($('recharge-pay-open')) $('recharge-pay-open').hidden = true;
  message('recharge-status', '');
  $('recharge-dialog')?.showModal();
});
for (const btn of document.querySelectorAll('[data-recharge-preset]')) {
  btn.addEventListener('click', () => {
    $('recharge-amount').value = btn.dataset.rechargePreset;
  });
}
$('recharge-submit')?.addEventListener('click', async () => {
  const amount = Number($('recharge-amount').value);
  if (!Number.isFinite(amount) || amount < 1 || amount > 1000) {
    message('recharge-status', '请输入 1 至 1000 之间的充值金额', true);
    return;
  }
  message('recharge-status', '正在创建充值订单…');
  try {
    const res = await accountQueue.action({ action: { action: 'balanceRecharge', amount } });
    if (!accountSucceeded(res)) throw new Error(res?.error || res?.message || '充值单创建失败');
    const id = res.orderId || (res.checkoutUrl ? new URL(res.checkoutUrl).searchParams.get('out_trade_no') : null);
    if (id && /^ORD_[A-Za-z0-9_]{1,76}$/.test(id)) {
      pendingRechargeOrderId = id;
      $('recharge-pay-open').hidden = false;
      await invoke('open_order_cashier', { orderId: id });
      message('recharge-status', `订单 ${id} 已生成并打开浏览器收银台，支付完成后点击账户「刷新」即可查看新余额。`);
    } else {
      message('recharge-status', res.message || '充值订单已创建，请在我的订单查看。');
    }
  } catch (error) {
    message('recharge-status', String(error?.message || error), true);
  }
});
$('recharge-pay-open')?.addEventListener('click', async () => {
  if (!pendingRechargeOrderId) return;
  try { await invoke('open_order_cashier', { orderId: pendingRechargeOrderId }); }
  catch (error) { message('recharge-status', String(error), true); }
});

/* 订单记录弹窗 */
let cachedOrders = [], ordersFilter = 'all';
function renderOrdersModal() {
  const body = $('orders-list-body');
  if (!body) return;
  const rows = cachedOrders.filter(o => ordersFilter === 'all' ? true : o.status === ordersFilter);
  if (!rows.length) {
    body.textContent = '当前筛选下暂无订单记录。';
    return;
  }
  body.innerHTML = rows.slice(0, 60).map(o => {
    const statusText = o.status === 'paid' ? '已支付' : o.status === 'pending' ? '⏳ 待支付' : escape(o.status || '未知');
    const canPay = o.status === 'pending' && /^ORD_[A-Za-z0-9_]{1,76}$/.test(o.orderId || '');
    return `<div class="modal-row"><div><strong>${escape(o.name || '流量订单')}</strong><div class="file-meta">${escape(o.orderId || '')} · ${escape(o.createdAt || '')}</div></div><div class="toolbar"><strong>¥${Number(o.amount || 0).toFixed(2)}</strong><span>${statusText}</span>${canPay ? `<button type="button" class="btn-sm primary" data-pay-order="${escape(o.orderId)}">去付款</button>` : ''}</div></div>`;
  }).join('');
}
async function openOrdersModal() {
  if (!account.user) {
    showView('profile-tab');
    switchAuthTab('login');
    message('account-status', '请先登录账号，再查看订单记录。');
    return;
  }
  $('orders-dialog')?.showModal();
  if ($('orders-list-body')) $('orders-list-body').textContent = '正在加载订单…';
  try {
    const res = await accountQueue.action(accountAction('orders'));
    cachedOrders = Array.isArray(res?.orders) ? res.orders : [];
    renderOrdersModal();
  } catch (error) {
    if ($('orders-list-body')) $('orders-list-body').textContent = `读取失败：${String(error)}`;
  }
}
$('open-orders-btn')?.addEventListener('click', openOrdersModal);
$('orders-refresh')?.addEventListener('click', openOrdersModal);
for (const btn of document.querySelectorAll('[data-order-filter]')) {
  btn.addEventListener('click', () => {
    ordersFilter = btn.dataset.orderFilter;
    for (const b of document.querySelectorAll('[data-order-filter]')) b.classList.toggle('selected', b === btn);
    renderOrdersModal();
  });
}
$('orders-list-body')?.addEventListener('click', async event => {
  const btn = event.target.closest('[data-pay-order]');
  if (!btn) return;
  try {
    await invoke('open_order_cashier', { orderId: btn.dataset.payOrder });
    showToast('已在浏览器打开支付宝收银台');
  } catch (error) {
    showToast(String(error), true);
  }
});

/* 设备与登录记录弹窗 */
$('open-devices-btn')?.addEventListener('click', async () => {
  if (!account.user) return;
  $('devices-dialog')?.showModal();
  $('devices-list-body').textContent = '正在加载设备…';
  $('login-log-body').textContent = '正在加载登录记录…';
  try {
    const devRes = await accountQueue.action(accountAction('devices'));
    const devs = Array.isArray(devRes?.devices) ? devRes.devices : [];
    $('devices-list-body').innerHTML = devs.length
      ? devs.map(d => `<div class="modal-row"><div><strong>${escape(d.deviceName || d.deviceId || '客户端设备')}</strong><div class="file-meta">${escape(d.deviceId || '')}</div></div><span class="muted">${escape(d.lastSeen || '')}</span></div>`).join('')
      : '暂无已登记客户端设备';
  } catch (e) { $('devices-list-body').textContent = String(e); }
  try {
    const logRes = await accountQueue.action(accountAction('loginLog'));
    const logs = Array.isArray(logRes?.logs || logRes?.records) ? (logRes.logs || logRes.records) : [];
    $('login-log-body').innerHTML = logs.length
      ? logs.slice(0, 30).map(l => `<div class="modal-row"><span>${escape(l.source || 'desktop')} · ${escape(l.ip || '')}</span><span class="muted">${escape(l.loginTime || l.time || '')}</span></div>`).join('')
      : '暂无最近登录记录';
  } catch (e) { $('login-log-body').textContent = String(e); }
});

/* ==================== 导航、下载中心与全局事件绑定 ==================== */
function toggleTheme() { themeTouched = true; ++themeInteractionEpoch; applyTheme(document.body.classList.contains('dark-mode') ? 'light' : 'dark'); }

for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => showView(button.dataset.view));
}

const moreSources = $('more-sources');
const secondarySources = $('secondary-sources');
moreSources?.addEventListener('click', () => {
  secondarySources.hidden = !secondarySources.hidden;
  moreSources.setAttribute('aria-expanded', String(!secondarySources.hidden));
});

const guidedToggle = $('guided-toggle');
const guidedPanel = $('guided-panel');
guidedToggle?.addEventListener('click', () => {
  guidedPanel.hidden = !guidedPanel.hidden;
  guidedToggle.classList.toggle('selected', !guidedPanel.hidden);
  guidedToggle.setAttribute('aria-expanded', String(!guidedPanel.hidden));
});
$('guided-close')?.addEventListener('click', () => {
  guidedPanel.hidden = true;
  guidedToggle?.classList.remove('selected');
  guidedToggle?.setAttribute('aria-expanded', 'false');
});

for (const button of document.querySelectorAll('[data-source]')) {
  button.addEventListener('click', () => {
    const secondary = secondarySources?.contains(button);
    if (secondarySources) secondarySources.hidden = !secondary;
    if (moreSources) {
      moreSources.setAttribute('aria-expanded', String(Boolean(secondary)));
      moreSources.textContent = secondary ? `其他数据源 · ${button.textContent} ▾` : '其他数据源 ▾';
      moreSources.classList.toggle('selected', Boolean(secondary));
    }
    inputBySource[query.source] = $('query-input').value;
    const source = button.dataset.source;
    $('query-input').value = inputBySource[source] || '';
    query = queryReducer(query, { type: 'invalidate', source, input: $('query-input').value });
    for (const tab of document.querySelectorAll('[data-source]')) {
      tab.classList.toggle('selected', tab === button);
      tab.setAttribute('aria-pressed', String(tab === button));
    }
    if (modes[source]) {
      [$('query-label').textContent, $('query-input').placeholder, $('query-help').textContent] = modes[source];
    }
    if ($('fill-example')) {
      const ex = SOURCE_EXAMPLES[source] || '';
      $('fill-example').textContent = source === 'accession'
        ? `填入示例：${ex} ▾`
        : `填入示例：${ex.length > 26 ? ex.slice(0, 24) + '…' : ex}`;
    }
    if ($('fill-example-wrap')) {
      $('fill-example-wrap').classList.toggle('has-menu', source === 'accession');
    }
    if (source === 'ebi') queryFormat = 'fastq';
    else if (source === 'accession' || source === 'raw') queryFormat = 'sra';
    syncFormatButtons();
    resetResults();
    renderQuery();
  });
}

function initUnifiedExampleMenu() {
  const wrap = $('fill-example-wrap');
  const menu = $('fill-example-menu');
  if (!wrap || !menu || typeof menu.appendChild !== 'function' || typeof document.createElement !== 'function') return;
  wrap.classList?.toggle?.('has-menu', query.source === 'accession');
  const head = menu.querySelector?.('.example-picker-head');
  if (typeof menu.replaceChildren === 'function') menu.replaceChildren();
  if (head) menu.appendChild(head);
  for (const item of UNIFIED_EXAMPLES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'example-picker-item';
    btn.setAttribute('role', 'menuitem');
    btn.innerHTML = `<span class="example-picker-left"><span class="example-picker-tag">${escape(item.tag)}</span><span class="example-picker-code">${escape(item.id)}</span></span><span class="example-picker-desc">${escape(item.desc)}</span>`;
    btn.addEventListener('click', () => {
      $('query-input').value = item.id;
      invalidateQuery();
      $('query-input').focus();
    });
    menu.appendChild(btn);
  }
}
initUnifiedExampleMenu();

$('fill-example')?.addEventListener('click', () => {
  const ex = SOURCE_EXAMPLES[query.source];
  if (!ex) return;
  $('query-input').value = ex;
  invalidateQuery();
  $('query-input').focus();
});

for (const btn of document.querySelectorAll('[data-query-format]')) {
  btn.addEventListener('click', () => {
    queryFormat = btn.dataset.queryFormat || 'sra';
    syncFormatButtons();
    if (candidates.length) {
      applyFormatSelection(candidates);
      renderCandidates();
    }
  });
}

for (const btn of document.querySelectorAll('[data-result-select]')) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.resultSelect;
    const scope = mode === 'page' || mode === 'invert' ? resultSlice() : candidates;
    if (mode === 'none') {
      for (const d of scope) d.selected = false;
    } else if (mode === 'invert') {
      for (const d of scope) d.selected = selectable(d) && !d.selected;
    } else {
      applyFormatSelection(scope);
    }
    renderCandidates();
  });
}

async function probeColumn(colId) {
  if (measuring || query.busy || followupBusy) return;
  const serial = ++measureSerial, generation = query.generation;
  const current = () => serial === measureSerial && generation === query.generation;
  const pageRows = visibleRunRows();
  const targets = [];
  for (const row of pageRows) {
    for (const d of row.items) {
      (d.sources || []).forEach((s, idx) => {
        if (sourceColumnId(s) === colId && httpUrl(s.url)) targets.push({ d, s, idx });
      });
    }
  }
  if (!targets.length) return;
  measuring = true;
  renderCandidates();
  let okCount = 0;
  try {
    for (const { d, s } of targets) {
      if (!current()) return;
      message('result-probe-status', `正在校验 ${COLUMN_LABELS[colId] || colId} · ${d.filename}…`);
      const t0 = performance.now();
      const res = await invoke('probe_source', {
        request: {
          queryGeneration: generation,
          sourceIdentity: `${d.id}:${s.url}`,
          url: s.url,
          access: d.access || 'public',
          expectedSize: d.size ?? null
        }
      });
      if (!current()) return;
      const ms = Math.max(1, Math.round(performance.now() - t0));
      s.pending = false;
      s.available = Boolean(res?.available);
      s.probeError = res?.error || null;
      s.httpStatus = res?.httpStatus ?? null;
      s.headerVerified = s.available;
      const observed = res?.observedSize ?? res?.size;
      if (observed != null) {
        s.observedSize = observed;
        if (d.size == null) d.size = observed;
      }
      if (s.available) {
        s.latencyMs = ms;
        okCount++;
      } else {
        s.latencyMs = null;
        if (d.sources[d.sourceIndex] === s) {
          const altIdx = d.sources.findIndex(other => other !== s && httpUrl(other.url) && !(other.pending === false && other.available === false));
          if (altIdx >= 0) d.sourceIndex = altIdx;
          else d.selected = false;
        }
      }
      renderCandidates();
    }
    message('result-probe-status', `${COLUMN_LABELS[colId] || colId} 校验完成：${okCount} / ${targets.length} 项可用。`);
  } catch (error) {
    if (current()) message('result-probe-status', String(error), true);
  } finally {
    if (current()) { measuring = false; renderCandidates(); }
  }
}

$('hub-result-rows')?.addEventListener('change', e => {
  const rowKey = e.target.dataset.rowCheck;
  if (rowKey !== undefined) {
    const row = groupedCandidateRows().find(r => r.key === rowKey);
    if (!row) return;
    if (e.target.checked) applyFormatSelection(row.items);
    else for (const d of row.items) d.selected = false;
    renderCandidates();
  }
});

$('hub-result-rows')?.addEventListener('click', e => {
  const colProbeBtn = e.target.closest('[data-col-probe]');
  if (colProbeBtn && !colProbeBtn.disabled) {
    void probeColumn(colProbeBtn.dataset.colProbe);
    return;
  }
  const colAdoptBtn = e.target.closest('[data-col-adopt]');
  if (colAdoptBtn && !colAdoptBtn.disabled) {
    const picked = columnAdoptItems(colAdoptBtn.dataset.colAdopt);
    for (const { item, sourceIndex } of picked) {
      item.sourceIndex = sourceIndex;
      item.selected = true;
      const s = item.sources[sourceIndex];
      if (s?.observedSize != null && item.size == null) item.size = s.observedSize;
    }
    const fresh = adopt(drafts, picked.map(p => p.item));
    drafts.push(...fresh);
    message('submit-status', `已从 ${COLUMN_LABELS[colAdoptBtn.dataset.colAdopt] || colAdoptBtn.dataset.colAdopt} 加入 ${fresh.length} 项到下载清单。`);
    showToast(`已加入 ${fresh.length} 项到清单`);
    renderDrafts();
    return;
  }
  const pickBtn = e.target.closest('[data-pick-item]');
  if (pickBtn) {
    const d = candidates.find(x => x.id === pickBtn.dataset.pickItem);
    const idx = Number(pickBtn.dataset.pickSource);
    if (!d || !Number.isInteger(idx) || !d.sources[idx]) return;
    d.sourceIndex = idx;
    d.selected = selectable(d);
    renderCandidates();
  }
});

$('result-stop')?.addEventListener('click', () => {
  stopMeasurements();
  renderCandidates();
  message('result-probe-status', '已停止核验。');
});

$('result-probe')?.addEventListener('click', async () => {
  if (measuring || query.busy || followupBusy) return;
  const serial = ++measureSerial, generation = query.generation, page = resultSlice().filter(d => d.selected);
  const current = () => serial === measureSerial && generation === query.generation;
  measuring = true;
  renderCandidates();
  let confirmed = 0;
  try {
    for (const row of page) {
      if (!current()) return;
      const supplied = row.sourceIndex;
      message('result-probe-status', `正在核验 ${row.filename}…`);
      const result = await chooseMeasuredSource(row, $('result-strategy').value, generation, invoke, current);
      if (!current()) return;
      if (result.stopped) {
        const batch = row.id.split(':')[0];
        for (const d of [...candidates, ...drafts]) if (d.id.split(':')[0] === batch) { d.access = 'unknown'; d.selected = false; }
        renderDrafts();
        message('result-probe-status', '源站要求浏览器验证或访问受限，已停止后续探测。', true);
        return;
      }
      if (row.sourceIndex !== supplied) continue;
      row.sources = result.sources;
      if (result.index < 0) { row.selected = false; continue; }
      row.sourceIndex = result.index;
      row.size = result.sources[result.index].observedSize;
      confirmed++;
    }
    message('result-probe-status', `已核实 ${confirmed} / ${page.length} 个可用文件。`);
  } catch (error) {
    if (current()) message('result-probe-status', String(error), true);
  } finally {
    if (current()) { measuring = false; renderCandidates(); }
  }
});

$('result-prev')?.addEventListener('click', () => { resultPage--; renderCandidates(); });
$('result-next')?.addEventListener('click', () => { resultPage++; renderCandidates(); });
$('result-adopt')?.addEventListener('click', () => {
  const fresh = adopt(drafts, candidates);
  drafts.push(...fresh);
  message('submit-status', `已将 ${fresh.length} 项加入待下载队列。`);
  showToast(`已加入 ${fresh.length} 个文件到队列`);
  renderDrafts();
});

$('queue-invert')?.addEventListener('click', () => { for (const d of visibleDrafts()) d.selected = !d.selected && selectable(d); renderDrafts(); });
$('queue-remove')?.addEventListener('click', () => { drafts = drafts.filter(d => !d.selected); renderDrafts(); });
$('queue-probe')?.addEventListener('click', async () => {
  const generation = query.generation;
  for (const entry of drafts.filter(d => d.selected)) {
    const d = drafts.find(row => row.id === entry.id);
    if (!d) continue;
    if (disposed || !connected || generation !== query.generation || probe.busy || probe.stopped.has(d.id.split(':')[0])) break;
    if (!drafts.includes(d) || probeReason(probe, d)) continue;
    await verifyDraft(d);
  }
});

$('choose-directory').addEventListener('click', () => { downloadDefaults.touchDirectory(); void directoryPicker.choose(); });
$('directory')?.addEventListener('input', () => { downloadDefaults.touchDirectory(); directoryPicker.invalidate(); message('directory-status', ''); renderGates(); });
$('query-input')?.addEventListener('input', () => invalidateQuery());

if ($('guided-read')) {
  mountGuidedExtraction({
    readPage: url => invoke('read_guided_public_page', { url }),
    enqueue(urls) {
      const fresh = adopt(drafts, directDrafts(urls.join('\n'), `guided${crypto.randomUUID()}`));
      drafts.push(...fresh);
      renderDrafts();
      showToast(`已从引导提取加入 ${fresh.length} 个文件`);
      return fresh.length;
    }
  });
}

$('query-form')?.addEventListener('submit', runQuery);
$('cancel-query')?.addEventListener('click', () => invalidateQuery('已取消等待当前查询。'));

$('draft-rows')?.addEventListener('change', event => {
  const row = event.target.closest('[data-draft]'), field = event.target.dataset.field;
  const draft = drafts.find(d => d.id === row?.dataset.draft);
  if (!draft || !field) return;
  if (field === 'selected') draft.selected = event.target.checked && selectable(draft);
  if (field === 'name') draft.name = event.target.value;
  if (field === 'sourceIndex') {
    draft.selectionRevision = (draft.selectionRevision || 0) + 1;
    draft.sourceIndex = Number(event.target.value);
    if (sourceReason(draft.access, draft.sources[draft.sourceIndex])) draft.selected = false;
  }
  renderDrafts();
});

$('draft-rows')?.addEventListener('click', event => {
  const btn = event.target.closest('[data-probe]');
  const d = drafts.find(x => x.id === btn?.dataset.probe);
  if (d && !btn.disabled) void verifyDraft(d);
});

async function verifyDraft(draft) {
  let started;
  try { started = beginProbe(probe, draft, query.generation); }
  catch (error) { announce(String(error), true); return; }
  probe = started.state;
  renderDrafts();
  try {
    const result = await invoke('probe_source', { request: started.request });
    const finished = finishProbe(probe, drafts, started.capture, result, query.generation);
    probe = finished.state;
    drafts = finished.drafts;
  } catch (error) {
    const finished = finishProbe(probe, drafts, started.capture, null, query.generation, String(error));
    probe = finished.state;
    drafts = finished.drafts;
  } finally {
    renderDrafts();
    if (query.generation === started.capture.queryGeneration) message('submit-status', probe.message);
  }
}

$('select-all')?.addEventListener('click', () => { drafts.forEach(d => { d.selected = selectable(d); }); renderDrafts(); });
$('select-page')?.addEventListener('click', () => { visibleDrafts().forEach(d => { d.selected = selectable(d); }); renderDrafts(); });
$('select-none')?.addEventListener('click', () => { drafts.forEach(d => { d.selected = false; }); renderDrafts(); });
$('draft-prev')?.addEventListener('click', () => { draftPage--; renderDrafts(); });
$('draft-next')?.addEventListener('click', () => { draftPage++; renderDrafts(); });

for (const id of ['submit-accelerated', 'hub-submit-accelerated']) $(id)?.addEventListener('click', () => submit('accelerated'));

$('sidebar-acceleration')?.addEventListener('change', async () => {
  if (!account.user) {
    renderGates();
    showView('profile-tab');
    switchAuthTab('login');
    message('account-status', '请先登录账号，再开启海外下载加速器。');
    showToast('请先登录后再开启加速器');
    return;
  }
  await setAcceleration(!acceleration.ready);
});

$('btn-optimize-conn')?.addEventListener('click', async () => {
  if (!account.user) {
    showView('profile-tab');
    switchAuthTab('login');
    showToast('请先登录账号以优化加速通道');
    return;
  }
  if (!acceleration.ready) {
    await setAcceleration(true);
    return;
  }
  if (optimizePending || acceleration.optimizing) return;
  optimizePending = true;
  renderGates();
  try {
    acceleration = await invoke('optimize_acceleration');
    message('acceleration-status', acceleration.message || '');
  } catch (error) {
    showToast(String(error), true);
  } finally {
    optimizePending = false;
    renderGates();
  }
});

$('enable-acceleration')?.addEventListener('click', () => setAcceleration(true));
$('disable-acceleration')?.addEventListener('click', async () => {
  acceleration.ready = false;
  await invoke('disable_acceleration').catch(error => message('acceleration-status', String(error), true));
  await refreshAcceleration();
});

$('open-default-folder')?.addEventListener('click', async () => {
  const matched = filteredTasks();
  const firstTask = matched[0] || [...transfers.tasks.values()][0];
  if (firstTask && transfers.ready) {
    await control(firstTask.key.id, 'folder');
    return;
  }
  const dir = $('directory')?.value.trim() || preferences.state.draft.defaultDownloadDirectory || osDefaultDownloadDirectory || '';
  if (!dir) {
    showToast('当前尚无任务记录，请先在下载中心或设置中选择下载目录', true);
    return;
  }
  try {
    await invoke('open_directory_path', { path: dir });
  } catch (error) {
    showToast(String(error), true);
  }
});

for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    transferSelection.clear();
    filter = button.dataset.filter;
    transferPage = 1;
    for (const tab of document.querySelectorAll('[data-filter]')) {
      tab.classList.toggle('selected', tab === button);
      tab.setAttribute('aria-pressed', String(tab === button));
    }
    renderTransfers();
  });
}

$('transfer-search')?.addEventListener('input', () => { transferSelection.clear(); transferPage = 1; renderTransfers(); });
$('transfer-prev')?.addEventListener('click', () => { transferPage--; renderTransfers(); });
$('transfer-next')?.addEventListener('click', () => { transferPage++; renderTransfers(); });

$('transfer-select-matches')?.addEventListener('change', event => {
  if (batchBusy || !transfers.ready) return;
  for (const t of filteredTasks()) {
    if (event.target.checked) transferSelection.set(t.key.id, t.key.generation);
    else transferSelection.delete(t.key.id);
  }
  renderTransfers();
});

$('transfer-list')?.addEventListener('change', event => {
  if (batchBusy || !transfers.ready || !event.target.matches('[data-select-transfer]')) return;
  const row = event.target.closest('[data-task]'), task = transfers.tasks.get(row?.dataset.task);
  if (!task) return;
  if (event.target.checked) transferSelection.set(task.key.id, task.key.generation);
  else transferSelection.delete(task.key.id);
  renderTransfers();
});

$('history-stop')?.addEventListener('click', async () => {
  if (!historyScan || historyStop) return;
  historyStop = true;
  $('history-stop').disabled = true;
  try { await invoke('stop_history_md5', { token: historyScan }); }
  catch (error) { announce(`停止校验未确认：${String(error)}`, true); }
});

$('history-redownload')?.addEventListener('click', async () => {
  if ($('history-redownload').disabled || batchBusy) return;
  const epoch = transfers.epoch, matched = filteredTasks();
  const selected = matched.filter(t => transferSelection.get(t.key.id) === t.key.generation);
  const targets = (selected.length ? selected : matched).filter(t => t.redownloadable_mismatch);
  const result = $('transfer-batch-result');
  batchBusy = true;
  result.hidden = false;
  let done = 0;
  try {
    renderTransfers();
    for (const t of targets) {
      if (disposed || !transfers.ready || epoch !== transfers.epoch || fault()) break;
      await invoke('redownload_mismatch', { epoch, key: t.key });
      done++;
    }
    result.textContent = `已建立 ${done} / ${targets.length} 个重下任务，原文件已保留。`;
  } catch (error) {
    result.textContent = `已确认 ${done} 个重下任务：${String(error)}`;
  } finally {
    await syncTransfers();
    batchBusy = false;
    if (!disposed) renderTransfers();
  }
});

for (const id of ['history-md5', 'history-cancel', 'history-forget']) {
  $(id)?.addEventListener('click', async () => {
    if ($(id).disabled || disposed || batchBusy || !transfers.ready || fault()) return;
    const epoch = transfers.epoch, matched = filteredTasks();
    const selected = matched.filter(t => transferSelection.get(t.key.id) === t.key.generation);
    const targets = (selected.length ? selected : matched).map(t => ({ key: { ...t.key }, name: t.name }));
    if (!targets.length) return;
    const result = $('transfer-batch-result');
    batchBusy = true;
    try {
      renderTransfers();
      if (id !== 'history-md5') {
        const dialog = $('history-confirm');
        dialog.returnValue = '';
        $('history-confirm-text').textContent = id === 'history-forget'
          ? `确认清空这 ${targets.length} 条传输历史记录吗？您已下载到本地磁盘的文件将完整保留。`
          : `确认取消这 ${targets.length} 项正在进行的下载任务吗？`;
        const accepted = new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'apply'), { once: true }));
        dialog.showModal();
        if (!await accepted) return;
      }
      if (disposed || epoch !== transfers.epoch || !transfers.ready || fault()) return;
      result.hidden = false;
      if (id === 'history-forget') {
        const keys = targets.map(t => t.key);
        await invoke('forget_transfer_history', { epoch, keys });
        reduceTransfers({ type: 'history-forgotten', epoch, keys });
        result.textContent = `已清空 ${keys.length} 条记录，本地磁盘文件完整保留。`;
        return;
      }
      if (id === 'history-md5') {
        historyStop = false;
        historyScan = await invoke('begin_history_md5');
        renderTransfers();
      }
      let ok = 0, skipped = 0;
      const failures = [];
      for (const [index, { key, name }] of targets.entries()) {
        if (historyStop || disposed || epoch !== transfers.epoch || !transfers.ready || fault()) break;
        const task = transfers.tasks.get(key.id);
        if (task?.key.generation !== key.generation) { skipped++; continue; }
        result.textContent = `正在处理 ${index + 1} / ${targets.length} · ${name}`;
        if (id === 'history-cancel') {
          if (controlReason(task, 'cancel', taskOptions(task))) { skipped++; continue; }
          if (!await control(key.id, 'cancel')) break;
          ok++;
        } else {
          try {
            const status = await invoke('verify_transfer_md5', { epoch, key, token: historyScan });
            if (status === 'stopped') break;
            if (status === 'match') ok++;
            else if (status === 'no_reference') skipped++;
            else failures.push(`${name}（MD5 不一致）`);
          } catch (error) {
            failures.push(`${name}（${String(error)}）`);
          }
        }
      }
      if (id === 'history-md5') await syncTransfers();
      result.textContent = `${historyStop ? '已停止校验。' : ''}${id === 'history-md5' ? 'MD5 核验一致' : '已取消'} ${ok} 项，无参考值或跳过 ${skipped} 项${failures.length ? `，异常 ${failures.length} 项：${failures.join('；')}` : '。'}`;
    } catch (error) {
      result.hidden = false;
      result.textContent = `操作未完成：${String(error)}`;
    } finally {
      if (historyScan) await invoke('stop_history_md5', { token: historyScan }).catch(() => {});
      historyScan = null;
      historyStop = false;
      batchBusy = false;
      if (!disposed) renderTransfers();
    }
  });
}

for (const button of document.querySelectorAll('[data-transfer-bulk]')) {
  button.addEventListener('click', async () => {
    if (batchBusy || button.disabled) return;
    const action = button.dataset.transferBulk, epoch = transfers.epoch;
    const targets = filteredTasks().filter(t => transferSelection.get(t.key.id) === t.key.generation && !controlReason(t, action, taskOptions(t))).map(t => ({ ...t.key }));
    if (!targets.length) return;
    const result = $('transfer-batch-result');
    result.hidden = false;
    let done = 0, skipped = 0;
    batchBusy = true;
    try {
      for (const key of targets) {
        if (disposed || transfers.epoch !== epoch || !transfers.ready) break;
        const task = transfers.tasks.get(key.id);
        if (task?.key.generation !== key.generation || controlReason(task, action, taskOptions(task))) { skipped++; continue; }
        result.textContent = `${button.textContent} · ${done + skipped + 1} / ${targets.length}`;
        if (!await control(key.id, action)) break;
        done++;
        transferSelection.delete(key.id);
      }
    } finally {
      batchBusy = false;
      result.textContent = `${button.textContent}完成：成功 ${done} 项${skipped ? `，跳过 ${skipped} 项` : ''}。`;
      if (!disposed) renderTransfers();
    }
  });
}

$('transfer-list')?.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (button && !button.disabled) void control(button.closest('[data-task]').dataset.task, button.dataset.action);
});

$('refresh-transfers')?.addEventListener('click', () => void syncTransfers());
$('retry-persistence')?.addEventListener('click', retryPersistence);
$('theme-toggle')?.addEventListener('click', toggleTheme);
$('sidebar-toggle')?.addEventListener('click', () => document.body.classList.toggle('sidebar-collapsed'));
const onProKeydown = event => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
  const key = (event.key || '').toLowerCase();
  if (key === 'k') {
    event.preventDefault();
    const hubBtn = document.querySelector('.nav-item[data-view="download-hub"]');
    if (hubBtn) hubBtn.click();
    const inp = $('query-input');
    if (inp) { inp.focus(); inp.select?.(); }
  } else if (key === ',') {
    event.preventDefault();
    const setBtn = document.querySelector('.nav-item[data-view="settings-tab"]');
    if (setBtn) setBtn.click();
  } else if (key >= '1' && key <= '7') {
    const order = ['download-hub', 'transfers-tab', 'cloud-tab', 'store-tab', 'profile-tab', 'plugins-tab', 'settings-tab'];
    const target = order[Number(key) - 1];
    const navBtn = target && document.querySelector(`.nav-item[data-view="${target}"]`);
    if (navBtn) { event.preventDefault(); navBtn.click(); }
  }
};
document.addEventListener('keydown', onProKeydown);
$('verify-md5')?.addEventListener('change', () => downloadDefaults.touchMd5());

$('settings-theme')?.addEventListener('change', () => preferences.edit({ theme: $('settings-theme').value }));
$('settings-concurrency')?.addEventListener('change', () => preferences.edit({ maxConcurrentFiles: Number($('settings-concurrency').value) }));
$('settings-md5')?.addEventListener('change', () => preferences.edit({ verifyMd5Default: $('settings-md5').checked }));
$('settings-advanced-options')?.addEventListener('change', () => {
  const show = $('settings-advanced-options').checked;
  if ($('hub-advanced-options')) $('hub-advanced-options').hidden = !show;
  preferences.edit({ showAdvancedDownloadOptions: show });
});
$('settings-choose-directory')?.addEventListener('click', () => void settingsPicker.choose());
$('settings-clear-directory')?.addEventListener('click', () => { settingsPicker.invalidate(); preferences.edit({ defaultDownloadDirectory: null }); });
$('preferences-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  await preferences.save();
  if (!preferences.state.error) showToast('设置已保存');
});
$('preferences-reload')?.addEventListener('click', () => { settingsPicker.invalidate(); preferences.cancelLegacy(); void preferences.load(); });
$('legacy-settings-read')?.addEventListener('click', () => { if (!settingsPicker.busy) void preferences.chooseLegacy(); });
$('legacy-settings-cancel')?.addEventListener('click', () => preferences.cancelLegacy());
$('legacy-settings-apply')?.addEventListener('click', () => void preferences.applyLegacy());

$('account-badge')?.addEventListener('click', () => {
  showView('profile-tab');
  if (!account.user) {
    switchAuthTab('login');
    $('login-username')?.focus();
  }
});

$('speedtest-open')?.addEventListener('click', () => $('speedtest-panel')?.showModal());
for (const button of document.querySelectorAll('[data-speed-target]')) {
  button.addEventListener('click', async () => {
    const outId = button.dataset.out || 'speedtest-result';
    const controls = document.querySelectorAll('[data-speed-target]');
    for (const c of controls) c.disabled = true;
    message(outId, `正在实测${button.textContent}…`);
    try {
      const r = await invoke('measure_direct_speed', { target: button.dataset.speedTarget });
      const extra = button.dataset.speedTarget === 'sra' && acceleration.ready ? ' · 加速器当前已启用' : '';
      message(outId, `${(r.bytesPerSecond / 1000000).toFixed(2)} MB/s（读取 ${formatBytes(r.bytes)}，耗时 ${r.elapsedSeconds.toFixed(1)} 秒）${extra}`);
    } catch (error) {
      message(outId, String(error), true);
    } finally {
      for (const c of controls) c.disabled = false;
    }
  });
}

async function copyInvitation(link) {
  const code = account.user?.inviteCode;
  if (!code) return;
  const value = link ? `https://biodown.ye.aimeals.cn/user?invite=${encodeURIComponent(code)}` : code;
  if (link) void accountQueue.action(accountAction('inviteCopy')).catch(() => {});
  try {
    await navigator.clipboard.writeText(value);
    message('invite-feedback', link ? '专属邀请链接已复制到剪贴板' : '邀请码已复制到剪贴板');
    showToast(link ? '邀请链接已复制' : '邀请码已复制');
  } catch {
    $('invite-code-readonly').value = value;
    $('invite-code-readonly').select();
    message('invite-feedback', '请按 Ctrl+C / Cmd+C 复制已选中的内容。');
  }
}
$('copy-invite-code')?.addEventListener('click', () => void copyInvitation(false));
$('copy-invite-link')?.addEventListener('click', () => void copyInvitation(true));

let unlistenUpdateProgress = null;
let backgroundUpdateTimer = null;
let preparedReleaseVersion = '';
let updateBannerDismissed = false;

function formatUpdateMb(bytes) {
  const mb = (Number(bytes) || 0) / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function handleUpdateProgress(payload) {
  if (!payload || typeof payload !== 'object') return;
  const ver = payload.version ? `v${payload.version}` : '';
  let text = '';
  if (payload.stage === 'checking') {
    text = '正在后台检查最新版本…';
  } else if (payload.stage === 'downloading') {
    const pct = Number(payload.percent) || 0;
    const detail = payload.total > 0
      ? `${pct}%（${formatUpdateMb(payload.downloaded)} / ${formatUpdateMb(payload.total)}）`
      : formatUpdateMb(payload.downloaded);
    text = `正在后台静默下载 ${ver} 更新包：${detail}…`;
  } else if (payload.stage === 'verifying') {
    text = `正在校验 ${ver} 更新包完整性（SHA-256）…`;
  } else if (payload.stage === 'ready') {
    preparedReleaseVersion = payload.version || preparedReleaseVersion;
    text = `新版本 ${ver} 已在后台下载校验完成，可一键静默安装并自动打开新版。`;
  } else if (payload.stage === 'applying') {
    text = `正在后台静默安装 ${ver} 并自动打开新版本窗口，请稍候…`;
  }
  if (!text) return;
  message('release-status', text);
  if ($('update-banner-text')) $('update-banner-text').textContent = text;
  if (payload.stage === 'ready' && !updateBannerDismissed) {
    if ($('update-banner')) $('update-banner').hidden = false;
    if ($('update-banner-apply')) {
      $('update-banner-apply').hidden = false;
      $('update-banner-apply').disabled = false;
      $('update-banner-apply').textContent = `立即更新至 ${ver} 并打开新版`;
    }
    if ($('release-install')) {
      $('release-install').hidden = false;
      $('release-install').textContent = `立即静默更新至 ${ver} 并打开新版`;
    }
  }
}

async function runSilentBackgroundUpdateCheck() {
  if (!connected || disposed) return;
  try {
    const release = await invoke('check_pro_release');
    if (!release?.available || disposed) return;
    if ($('release-install')) {
      $('release-install').hidden = false;
      $('release-install').textContent = `立即静默更新至 v${release.latest} 并打开新版`;
    }
    message('release-status', `发现新版本 v${release.latest}，正在后台静默下载更新包…`);
    const prep = await invoke('prepare_pro_release');
    if (prep?.ready && !disposed) {
      preparedReleaseVersion = prep.latest || release.latest;
      if (!updateBannerDismissed && $('update-banner')) {
        $('update-banner').hidden = false;
        if ($('update-banner-text')) {
          $('update-banner-text').textContent = `新版本 v${preparedReleaseVersion} 已在后台静默下载校验完成，点击立即无感升级并打开新版。`;
        }
        if ($('update-banner-apply')) {
          $('update-banner-apply').hidden = false;
          $('update-banner-apply').disabled = false;
          $('update-banner-apply').textContent = `立即更新至 v${preparedReleaseVersion} 并打开新版`;
        }
      }
      message('release-status', `新版本 v${preparedReleaseVersion} 已在后台就绪，点击下方按钮立即静默安装并自动打开新版。`);
    }
  } catch {
    // 后台静默检查/预下载失败不打扰正常使用
  }
}

async function applySilentUpdate() {
  const btn = $('release-install');
  const bannerBtn = $('update-banner-apply');
  if (btn) btn.disabled = true;
  if (bannerBtn) bannerBtn.disabled = true;
  if ($('release-check')) $('release-check').disabled = true;
  message('release-status', preparedReleaseVersion
    ? `正在应用已校验的 v${preparedReleaseVersion} 更新并自动重启，请稍候…`
    : '正在后台下载更新包并校验 SHA-256，完成后自动静默更新并打开新版…');
  try {
    const res = await invoke('install_pro_release');
    if (res?.upToDate) {
      if (btn) btn.hidden = true;
      if ($('update-banner')) $('update-banner').hidden = true;
      message('release-status', `当前已是最新版本（v${res.current}）。`);
    } else if (res?.action === 'launched_installer' || res?.action === 'replaced_and_relaunching') {
      const msg = `已校验 v${res.version} 更新包，正在后台静默安装并自动打开新版本窗口，请稍候…`;
      message('release-status', msg);
      if ($('update-banner-text')) $('update-banner-text').textContent = msg;
    } else if (res?.action === 'opened_dmg') {
      message('release-status', `已下载并校验 v${res.version}（目标目录无写入权限），请在弹出的磁盘映像窗口中拖入“应用程序”。`);
    } else {
      message('release-status', `更新包已下载至：${res?.path || ''}`);
    }
  } catch (error) {
    message('release-status', `软件内更新失败：${String(error)}`, true);
    showToast(String(error), true);
  } finally {
    if (btn) btn.disabled = false;
    if (bannerBtn) bannerBtn.disabled = false;
    if ($('release-check')) $('release-check').disabled = false;
  }
}

$('release-check')?.addEventListener('click', async () => {
  $('release-check').disabled = true;
  message('release-status', '正在连接官网检查最新版本…');
  try {
    const release = await invoke('check_pro_release');
    const installBtn = $('release-install');
    if (installBtn) {
      installBtn.hidden = !release.available;
      if (release.available) installBtn.textContent = `立即静默更新至 v${release.latest} 并打开新版`;
    }
    const msg = release.available
      ? `发现新版本 v${release.latest}（当前 v${release.current}），点击「立即静默更新」将在后台完成安装并自动打开新版。`
      : `当前已是最新版本（v${release.current}）。`;
    message('release-status', msg);
    showToast(msg);
  } catch (error) {
    message('release-status', String(error), true);
  } finally {
    $('release-check').disabled = false;
  }
});

$('release-install')?.addEventListener('click', () => void applySilentUpdate());
$('update-banner-apply')?.addEventListener('click', () => void applySilentUpdate());
$('update-banner-dismiss')?.addEventListener('click', () => {
  updateBannerDismissed = true;
  if ($('update-banner')) $('update-banner').hidden = true;
});

$('release-download')?.addEventListener('click', async () => {
  try {
    await invoke('open_pro_downloads', { request: {} });
    message('release-status', '已在浏览器打开 BioDownloader Pro 官网下载页。');
  } catch (error) {
    message('release-status', String(error), true);
  }
});

function handleBuyClick(event) {
  const button = event.target.closest('[data-buy-package]');
  if (!button) return;
  if (!account.user || accountQueue.sessionUnknown) {
    showView('profile-tab');
    switchAuthTab('login');
    message('account-status', '请先登录账号，再返回流量商店选购套餐。');
    showToast('请先登录账号');
    return;
  }
  if (account.busy || (checkout && checkout.flow.stage !== 'idle')) return;
  const pkg = storeCatalog[Number(button.dataset.buyPackage)];
  if (!pkg || !Number.isFinite(pkg.price) || pkg.price <= 0) return;
  resetCheckout();
  checkout = { pkg, owner: account.user.username, flow: createPurchase(args => accountQueue.action(args)) };
  $('checkout-form').reset();
  $('checkout-item').textContent = `${pkg.name} · 单价 ¥${pkg.price.toFixed(2)}（购买账号：${checkout.owner}）`;
  updatePurchaseTotal();
  $('purchase-dialog')?.showModal();
}
$('store-packages')?.addEventListener('click', handleBuyClick);
$('store-packages-perm')?.addEventListener('click', handleBuyClick);
$('checkout-method')?.addEventListener('change', updatePurchaseTotal);
$('checkout-quantity')?.addEventListener('input', updatePurchaseTotal);
$('checkout-cancel')?.addEventListener('click', closePurchaseDialog);
$('checkout-close')?.addEventListener('click', closePurchaseDialog);

$('checkout-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const intent = checkout;
  if (!intent || intent.flow.stage !== 'idle' || account.busy || accountQueue.sessionUnknown || account.user?.username !== intent.owner) return;
  const quantity = $('checkout-quantity').valueAsNumber, method = $('checkout-method').value;
  if (!$('checkout-form').reportValidity()) return;
  $('checkout-form').hidden = true;
  message('checkout-status', '正在创建订单…');
  const result = await intent.flow.submit(intent.pkg.id, quantity, method);
  if (intent !== checkout || !result) return;
  intent.id = result.id;
  message('checkout-status', result.message);
  $('checkout-review').hidden = false;
  $('checkout-pay').hidden = !intent.id;
  $('checkout-next').hidden = intent.flow.stage !== 'paid';
  if (intent.flow.stage === 'paid') {
    showToast('余额购买成功，流量已到账');
    void runAccount('info', {}, { silent: true });
  }
});

$('checkout-pay')?.addEventListener('click', async () => {
  const intent = checkout;
  if (!intent?.id) return;
  try {
    await invoke('open_order_cashier', { orderId: intent.id });
    if (checkout === intent) message('checkout-status', '已在系统浏览器打开收银台，完成支付后点击「我已付款，刷新到账状态」。');
  } catch (error) {
    if (checkout === intent) message('checkout-status', String(error), true);
  }
});

$('checkout-review')?.addEventListener('click', async () => {
  const intent = checkout;
  if (!intent || account.user?.username !== intent.owner) return;
  try {
    const response = await accountQueue.action({ action: { action: 'orders' } });
    if (checkout !== intent) return;
    if (!response?.success || !Array.isArray(response.orders)) throw new Error('订单读取失败，请稍后重试');
    const orders = intent.id ? response.orders.filter(o => o.orderId === intent.id) : response.orders.slice(0, 10);
    const listNode = $('checkout-orders');
    listNode.hidden = !orders.length;
    listNode.replaceChildren(...orders.map(o => {
      const row = document.createElement('div');
      row.className = 'modal-row';
      row.textContent = `${o.name || '套餐'} · ${o.orderId || '—'} · ${o.status === 'paid' ? '已支付' : '⏳ 待支付'} · ¥${Number(o.amount).toFixed(2)}`;
      return row;
    }));
    if (intent.id && orders.some(o => o.status === 'paid')) {
      $('checkout-pay').hidden = true;
      message('checkout-status', '订单已支付成功，正在同步最新流量额度！');
      void runAccount('info', {}, { silent: true });
    } else {
      message('checkout-status', orders.length ? '已刷新订单状态，如刚完成付款请稍候几秒再核对。' : '暂未查到订单记录。');
    }
    $('checkout-next').hidden = false;
  } catch {
    if (checkout === intent) message('checkout-status', '订单查询失败，请稍后重试。', true);
  }
});

$('checkout-next')?.addEventListener('click', closePurchaseDialog);
$('store-refresh')?.addEventListener('click', () => void loadStore());
$('store-open').addEventListener('click', () => void accountPortal.open());
$('store-orders')?.addEventListener('click', openOrdersModal);
$('account-portal-open').addEventListener('click', () => void accountPortal.open());

for (const button of document.querySelectorAll('[data-account]')) {
  button.addEventListener('click', () => void runAccount(button.dataset.account));
}

const timer = setInterval(() => {
  renderRates();
  const listEl = $('transfer-list');
  if (listEl) {
    for (const row of listEl.querySelectorAll('[data-task]')) {
      const t = transfers.tasks.get(row.dataset.task);
      const node = row.querySelector('.retry-text');
      if (t && node) node.textContent = taskRetryText(t);
    }
  }
}, 1000);

const onProWindowFocus = () => {
  if (!disposed && connected && listenerReady && !transfers.syncing && !$('transfers-tab')?.hidden) {
    void syncTransfers();
  }
};
window.addEventListener('focus', onProWindowFocus);

window.addEventListener('beforeunload', () => {
  disposed = true;
  sourceAuthorization.close();
  ++summaryGeneration;
  clearInterval(timer);
  if (backgroundUpdateTimer) { clearTimeout(backgroundUpdateTimer); backgroundUpdateTimer = null; }
  document.removeEventListener?.('visibilitychange', invalidateVisibleRates);
  document.removeEventListener?.('keydown', onProKeydown);
  window.removeEventListener?.('focus', onProWindowFocus);
  rates.clear();
  unlisten?.();
  unlistenAcceleration?.();
  unlistenUpdateProgress?.();
  requests.clear();
});

applyTheme('system');
renderPreferences();
renderAccount();
renderQuery();
renderDrafts();
renderTransfers();

async function boot() {
  if (!native?.core?.invoke || !native?.event?.listen) {
    message('connection', '未检测到桌面原生运行环境，请从 BioDownloader Pro 应用程序启动。', true);
    return;
  }
  try {
    const info = await native.core.invoke('runtime_info');
    connected = true;
    message('connection', '');
    if ($('sidebar-version') && info.version) $('sidebar-version').textContent = `v${info.version}`;
    if ($('runtime')) $('runtime').textContent = `BioDownloader Pro v${info.version} (${info.os || ''}/${info.arch || ''})`;
    osDefaultDownloadDirectory = info?.defaultDownloadDirectory || '';
    if ($('directory') && !$('directory').value && osDefaultDownloadDirectory) {
      $('directory').value = osDefaultDownloadDirectory;
    }
    await refreshAcceleration();
    migration?.controller?.capabilities(info?.migrationCapabilities);
    void preferences.load();
    if (info?.runtime === 'tauri-rust') void loadEngineAssignments();
    reduceTransfers({ type: 'sync-start' });
    unlisten = await native.event.listen('transfer-snapshot', event => absorb(event.payload));
    if (info?.runtime === 'tauri-rust') {
      unlistenUpdateProgress = await native.event.listen('pro-update-progress', event => handleUpdateProgress(event.payload)).catch(() => null);
      unlistenAcceleration = await native.event.listen('acceleration-status-changed', event => {
        if (event?.payload && typeof event.payload === 'object') {
          acceleration = event.payload;
          message('acceleration-status', acceleration.message || '');
          renderGates();
        }
      }).catch(() => null);
    }
    listenerReady = true;
    await syncTransfers();
    if (info?.hasAccountSession === true) {
      void runAccount('info', {}, { silent: true });
    }
    if (info?.runtime === 'tauri-rust') {
      backgroundUpdateTimer = setTimeout(() => {
        backgroundUpdateTimer = null;
        void runSilentBackgroundUpdateCheck();
      }, 3500);
    }
  } catch (error) {
    connected = false;
    migration.controller.capabilities(null);
    message('connection', `原生服务初始化异常：${String(error)}`, true);
  }
  renderTransfers();
  renderAccount();
  renderQuery();
  renderDrafts();
  migration.render();
}
void boot();
