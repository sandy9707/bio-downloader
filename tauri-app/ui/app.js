import { systemFileDrafts } from './system-file-protocol.mjs';
import { officialFtpDrafts } from './official-ftp.mjs';
import { chooseMeasuredSource } from './measured-source.mjs';
import { modes, queryIds, selectable, adopt } from './download-hub.mjs';
import {
  PAGE_SIZE, COMMANDS, STATES, sourceReason, probeErrorLabel, manifestDrafts, directDrafts,
  submitRequest, newQuery, queryReducer, removeSubmitted, newTransfers,
  transferReducer, controlReason, formatBytes, progress, accountAction,
  accountSucceeded, newAccount, accountReducer, httpUrl, createAccountQueue,
  uncertainBridgeError, validSnapshot, settlementText, safeComponent,
  destinationKey, requestDestination, findActiveDestinationConflict
} from './state.mjs';
import { acceptRates, projectRate, aggregateRates, rateText } from './rate.mjs';
import { taskErrorText, taskRetryText, taskPhaseText } from './error-detail.mjs';
import { newProbe, probeReason, beginProbe, finishProbe } from './probe.mjs';
import { createDirectoryPicker } from './directory.mjs';
import {
  shouldSuggestStaging,
  buildExternalDeviceSummary,
  stagingCandidateWarning,
  addDismissedVolume,
} from './external-staging.mjs';
import { createPreferences, createDownloadDefaults } from './preferences.mjs';
import { mountMigration } from './migration.mjs';
import { createAccountPortal } from './account-portal.mjs';
import { mountCloudWorkspace } from './cloud-workspace.mjs';
import { mountFirstRunGuide } from './first-run-guide.mjs';
import { mountSourceAuthorization } from './source-authorization.mjs';
import { mountLinuxWeb } from './linux-web.mjs';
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

const UNIFIED_EXAMPLE_REGIONS = [
  {
    title: '国际测序库 INSDC · 美 / 欧 / 日',
    groups: [
      {
        sub: '美国 NCBI（SRA）',
        items: [
          { id: 'PRJNA727404', tag: 'BioProject', level: 0, desc: 'NCBI 项目（8 个 Run）' },
          { id: 'SRP318499', tag: 'SRP', level: 0, desc: '同级 Study 编号' },
          { id: 'SRR14424777', tag: 'SRR', level: 1, tagClass: 'tag-child', desc: '子编号（单文件 / 反查项目）' }
        ]
      },
      {
        sub: '欧洲 ENA（EBI）',
        items: [
          { id: 'PRJEB1787', tag: 'BioProject', level: 0, desc: 'ENA 项目编号' },
          { id: 'ERP001736', tag: 'ERP', level: 0, desc: '同级 Study 编号' },
          { id: 'ERR164407', tag: 'ERR', level: 1, tagClass: 'tag-child', desc: '子编号（FASTQ / 反查项目）' }
        ]
      },
      {
        sub: '日本 DDBJ',
        items: [
          { id: 'PRJDB4000', tag: 'BioProject', level: 0, desc: 'DDBJ 项目编号' },
          { id: 'DRP003079', tag: 'DRP', level: 0, desc: '同级 Study 编号' },
          { id: 'DRR037768', tag: 'DRR', level: 1, tagClass: 'tag-child', desc: '子编号（Run / 反查项目）' }
        ]
      }
    ]
  },
  {
    title: '中国数据库 CNCB · GSA-Human / GSA',
    groups: [
      {
        sub: '',
        items: [
          { id: 'HRA006275', tag: 'HRA', level: 0, tagClass: 'tag-cn', desc: 'GSA-Human 人类测序项目（22 个 HRR）' },
          { id: 'HRR1476867', tag: 'HRR', level: 1, tagClass: 'tag-child', desc: 'HRA 子编号（可反查 HRA006275）' },
          { id: 'CRA002390', tag: 'CRA', level: 0, tagClass: 'tag-cn', desc: 'GSA 测序项目（12 个 CRR）' },
          { id: 'CRR119890', tag: 'CRR', level: 1, tagClass: 'tag-child', desc: 'CRA 子编号（可反查 CRA002390）' }
        ]
      }
    ]
  },
  {
    title: '基因表达数据库 NCBI GEO',
    groups: [
      {
        sub: '',
        items: [
          { id: 'GSE13575', tag: 'GSE', level: 0, tagClass: 'tag-geo', desc: 'GEO 系列（Matrix + 补充文件）' },
          { id: 'GSM341578', tag: 'GSM', level: 1, tagClass: 'tag-child', desc: 'GSE 样本子编号（可反查 GSE13575）' },
          { id: 'GPL570', tag: 'GPL', level: 0, tagClass: 'tag-geo', desc: '同级平台注释（Annot + Table）' }
        ]
      }
    ]
  }
];

const SOURCE_EXAMPLE_MENUS = {
  accession: { regions: UNIFIED_EXAMPLE_REGIONS },
  raw: [
    { id: 'SRR14424777', tag: 'SRR', desc: '默认 · NCBI SRA Run' },
    { id: 'ERR164407', tag: 'ERR', desc: 'ENA 欧洲库 Run' },
    { id: 'DRR037768', tag: 'DRR', desc: 'DDBJ 日本库 Run' },
    { id: 'CRR119890', tag: 'CRR', desc: 'CNCB GSA 国内 Run' },
    { id: 'HRR1476867', tag: 'HRR', desc: 'CNCB GSA-Human Run' },
    { id: 'HRA006275', tag: 'HRA', desc: 'CNCB GSA-Human 项目' }
  ],
  ebi: [
    { id: 'ERR164407', tag: 'ERR', desc: '默认 · ENA 单端 FASTQ' },
    { id: 'SRR14424777', tag: 'SRR', desc: 'NCBI 双端 FASTQ' },
    { id: 'DRR037768', tag: 'DRR', desc: 'DDBJ 双端 FASTQ' },
    { id: 'CRR119890', tag: 'CRR', desc: 'CNCB GSA FASTQ' },
    { id: 'PRJNA727404', tag: 'BioProject', desc: '整项目 FASTQ 列表' }
  ],
  geo: [
    { id: 'GSE13575', tag: 'GSE', desc: '默认 · Series Matrix + 补充文件' },
    { id: 'GSM341578', tag: 'GSM', desc: 'Sample 样本（可反查所属 GSE）' },
    { id: 'GPL570', tag: 'GPL', desc: 'Platform 注释 + Table 数据表' }
  ]
};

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

let lastTunWarnAt = 0;
function isTunConflictError(text) {
  return /TUN|tun_conflict|10013|wintun|WSEACCES|虚拟网卡|managed process exited early|managed startup timed out|address already in use|bind:/i.test(String(text || ''));
}
function maybeShowTunWarning(text) {
  const raw = String(text || '');
  if (!isTunConflictError(raw)) return false;
  const dialog = $('tun-warning-dialog');
  if (!dialog || dialog.open || Date.now() - lastTunWarnAt < 4000) return true;
  lastTunWarnAt = Date.now();
  if ($('tun-warning-detail')) $('tun-warning-detail').textContent = `错误详情：${raw}`;
  try { dialog.showModal?.(); } catch { /* ignore */ }
  return true;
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
    maybeShowTunWarning(errText);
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
  write: value => {
    preferences.edit({ defaultDownloadDirectory: value });
    void checkExternalStagingPrompt(value);
  },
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
  const concVal = Number(s.draft.maxConcurrentFiles ?? 5);
  const concSel = $('settings-concurrency');
  const concCustom = $('settings-concurrency-custom');
  if (concSel) {
    const isPreset = [1, 2, 3, 4, 5].includes(concVal);
    if (isPreset && concSel.value !== 'custom') {
      concSel.value = String(concVal);
      if (concCustom) concCustom.hidden = true;
    } else if (!isPreset) {
      concSel.value = 'custom';
      if (concCustom) {
        concCustom.hidden = false;
        concCustom.value = String(concVal);
      }
    } else if (concCustom) {
      concCustom.hidden = concSel.value !== 'custom';
    }
  }
  if ($('settings-md5')) $('settings-md5').checked = s.draft.verifyMd5Default;
  if ($('settings-staging-enabled')) $('settings-staging-enabled').checked = Boolean(s.draft.stagingEnabled);
  if ($('settings-staging-wrap')) $('settings-staging-wrap').hidden = !s.draft.stagingEnabled;
  if ($('settings-staging-dir')) $('settings-staging-dir').value = s.draft.stagingDir || '';
  const dismissedList = Array.isArray(s.baseline?.preferences?.dismissedStagingVolumes)
    ? s.baseline.preferences.dismissedStagingVolumes
    : [];
  if ($('settings-staging-reset-wrap')) {
    $('settings-staging-reset-wrap').hidden = dismissedList.length === 0;
    if ($('settings-staging-dismissed-info')) {
      $('settings-staging-dismissed-info').textContent = dismissedList.length
        ? `已忽略 ${dismissedList.length} 个外置磁盘的中转站提醒`
        : '';
    }
  }
  if ($('settings-logging')) $('settings-logging').checked = Boolean(s.draft.loggingEnabled);
  if ($('settings-preview-channel')) $('settings-preview-channel').checked = Boolean(s.draft.previewChannelEnabled);
  if ($('settings-advanced-options')) $('settings-advanced-options').checked = Boolean(s.draft.showAdvancedDownloadOptions);
  if ($('hub-advanced-options')) $('hub-advanced-options').hidden = !s.draft.showAdvancedDownloadOptions;
  for (const id of ['settings-theme', 'settings-concurrency', 'settings-concurrency-custom', 'settings-md5', 'settings-staging-enabled', 'settings-choose-staging', 'settings-clear-staging', 'settings-staging-reset-dismissed', 'settings-logging', 'settings-preview-channel', 'settings-advanced-options', 'settings-clear-directory', 'preferences-reload']) {
    if ($(id)) $(id).disabled = !connected || s.busy;
  }
  if ($('settings-choose-directory')) $('settings-choose-directory').disabled = !connected || s.busy || settingsPicker.busy;
  if ($('preferences-save')) {
    $('preferences-save').disabled = !connected || s.busy || settingsPicker.busy || !preferences.dirty();
    $('preferences-save').textContent = s.busy ? '正在保存…' : preferences.dirty() ? '保存设置（有未保存修改）' : '保存设置';
  }
  if ($('preferences-form')) $('preferences-form').setAttribute('aria-busy', String(s.busy || settingsPicker.busy));
  message('preferences-status', s.error ? `${s.message} ${s.error}` : s.message, !!s.error);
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
  write: value => {
    $('directory').value = value;
    renderGates();
    void checkExternalStagingPrompt(value);
  },
  invoke: command => native.core.invoke(command),
  render: () => renderGates(),
  report: (text, error = false) => message('directory-status', text, error)
});

const externalStagingPromptByVol = new Map();
let externalStagingModalChain = Promise.resolve();
const sessionDirectVolumes = new Set();

async function inspectStorageSafe(targetPath, compareTo = null) {
  const clean = String(targetPath || '').trim();
  if (!clean || !connected || disposed) return null;
  try {
    return await invoke('inspect_storage_location', {
      path: clean,
      compareTo: compareTo ? String(compareTo).trim() : null,
    });
  } catch {
    return null;
  }
}

async function refreshSettingsStagingHint(stagingDir) {
  const hintEl = $('settings-staging-hint');
  if (!hintEl) return;
  const clean = String(stagingDir || '').trim();
  if (!clean) {
    hintEl.hidden = true;
    hintEl.textContent = '';
    return;
  }
  const targetDir = $('directory')?.value?.trim() || preferences.state.draft.defaultDownloadDirectory || '';
  const info = await inspectStorageSafe(clean, targetDir || null);
  const warn = stagingCandidateWarning(info);
  hintEl.hidden = !warn;
  hintEl.textContent = warn;
}

async function checkExternalStagingPrompt(targetDir, { beforeDownload = false } = {}) {
  const cleanDir = String(targetDir || '').trim();
  if (!cleanDir || !connected || disposed) return { action: 'direct' };
  const dialog = $('external-staging-dialog');
  if (!dialog) return { action: 'direct' };
  const currentPrefs = preferences.state.baseline?.preferences || preferences.state.draft;
  if (currentPrefs?.stagingEnabled) return { action: 'already-enabled' };

  const inspection = await inspectStorageSafe(cleanDir);
  if (!shouldSuggestStaging(inspection, currentPrefs)) return { action: 'direct' };
  const volKey = String(inspection.volumeKey || cleanDir).trim();
  const volKeyNorm = volKey.toLowerCase();
  if (beforeDownload && sessionDirectVolumes.has(volKeyNorm)) {
    return { action: 'direct' };
  }
  if (externalStagingPromptByVol.has(volKeyNorm)) {
    return externalStagingPromptByVol.get(volKeyNorm);
  }

  const runPrompt = externalStagingModalChain.catch(() => {}).then(async () => {
    const latestPrefs = preferences.state.baseline?.preferences || preferences.state.draft;
    if (latestPrefs?.stagingEnabled) return { action: 'already-enabled' };
    if (!shouldSuggestStaging(inspection, latestPrefs)) return { action: 'direct' };
    const summary = buildExternalDeviceSummary(inspection, cleanDir);
    const devBox = $('external-staging-device');
    if (devBox) {
      devBox.innerHTML = `<strong>${escape(summary.title)}</strong><br><span>${escape(summary.detail)}</span><br><span style="font-size:0.78rem;opacity:0.85;word-break:break-all;">目标目录：${escape(summary.path)}</span>`;
    }
    const dirInput = $('external-staging-dir-input');
    const warnEl = $('external-staging-warn');
    const dontAsk = $('external-staging-dont-ask');
    const dontAskLabel = $('external-staging-dont-ask-label');
    const enableBtn = $('external-staging-enable');
    const directBtn = $('external-staging-direct');
    const closeBtn = $('external-staging-close');
    const pickBtn = $('external-staging-pick');

    let pickedDir = String(currentPrefs?.stagingDir || preferences.state.draft.stagingDir || '').trim();
    if (dirInput) dirInput.value = pickedDir;
    if (dontAsk) dontAsk.checked = false;
    if (dontAskLabel) dontAskLabel.textContent = `以后对此磁盘（${summary.title}）不再提醒`;

    const updateModalControls = async () => {
      if (enableBtn) {
        enableBtn.textContent = pickedDir
          ? (beforeDownload ? '开启中转并开始下载' : '开启中转站')
          : '选择本机目录并开启中转';
      }
      if (!pickedDir) {
        if (warnEl) { warnEl.hidden = true; warnEl.textContent = ''; }
        return;
      }
      const candInfo = await inspectStorageSafe(pickedDir, cleanDir);
      const warn = stagingCandidateWarning(candInfo);
      if (warnEl) {
        warnEl.hidden = !warn;
        warnEl.textContent = warn;
      }
    };
    await updateModalControls();

    const pickLocalDir = async () => {
      try {
        const chosen = await invoke('choose_download_directory');
        if (chosen && typeof chosen === 'string' && chosen.trim()) {
          pickedDir = chosen.trim();
          if (dirInput) dirInput.value = pickedDir;
          await updateModalControls();
          return pickedDir;
        }
      } catch (err) {
        showToast(`选择中转目录失败：${String(err)}`, true);
      }
      return '';
    };

    return await new Promise(resolve => {
      let settled = false;
      const done = result => {
        if (settled) return;
        settled = true;
        pickBtn?.removeEventListener('click', onPick);
        enableBtn?.removeEventListener('click', onEnable);
        directBtn?.removeEventListener('click', onDirect);
        closeBtn?.removeEventListener('click', onDirect);
        dialog.removeEventListener('cancel', onCancel);
        if (dialog.open) dialog.close();
        resolve(result);
      };
      const onPick = () => { void pickLocalDir(); };
      const onEnable = async () => {
        if (!pickedDir) {
          const chosen = await pickLocalDir();
          if (!chosen) return;
        }
        const saved = await preferences.savePatch({ stagingEnabled: true, stagingDir: pickedDir });
        if (saved) {
          showToast('已开启本机中转站，下载将并发暂存本机并单流顺序搬运至外置硬盘');
          void refreshSettingsStagingHint(pickedDir);
          done({ action: 'enabled', stagingDir: pickedDir });
        } else {
          showToast(preferences.state.error || '保存中转目录失败，请确认所选目录可访问', true);
        }
      };
      const onDirect = async () => {
        sessionDirectVolumes.add(volKeyNorm);
        if (dontAsk?.checked && volKey) {
          const nextDismissed = addDismissedVolume(
            preferences.state.baseline?.preferences?.dismissedStagingVolumes,
            volKey
          );
          await preferences.savePatch({ dismissedStagingVolumes: nextDismissed });
        }
        done({ action: 'direct' });
      };
      const onCancel = e => {
        e.preventDefault();
        void onDirect();
      };
      pickBtn?.addEventListener('click', onPick);
      enableBtn?.addEventListener('click', onEnable);
      directBtn?.addEventListener('click', onDirect);
      closeBtn?.addEventListener('click', onDirect);
      dialog.addEventListener('cancel', onCancel);
      dialog.showModal();
    });
  }).finally(() => {
    externalStagingPromptByVol.delete(volKeyNorm);
  });

  externalStagingPromptByVol.set(volKeyNorm, runPrompt);
  externalStagingModalChain = runPrompt.catch(() => {});
  return runPrompt;
}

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
  message('plugins-notice', '正在检测各传输内核与本地程序状态…');
  try {
    const tools = await invoke('external_inspect_tools');
    if (Array.isArray(tools)) {
      for (const t of tools) {
        const detailEl = $(`plugin-detail-${t.kind}`);
        const pathEl = $(`plugin-path-${t.kind}`);
        const statusBtn = document.querySelector(`[data-tool-status="${t.kind}"]`);
        if (detailEl) detailEl.textContent = t.detail || '';
        if (pathEl) {
          pathEl.textContent = t.path ? `路径：${t.path}` : '';
          pathEl.hidden = !t.path;
        }
        if (statusBtn) {
          statusBtn.classList.remove('is-ok', 'is-missing', 'is-checking');
          statusBtn.classList.add(t.available ? 'is-ok' : 'is-missing');
          const labelSpan = statusBtn.querySelector('span:last-child');
          if (labelSpan) labelSpan.textContent = t.available ? '可用' : '不可用';
        }
        if (t.kind === 'biodl-browser' && $('plugin-launch-browser')) {
          $('plugin-launch-browser').hidden = !t.available;
        }
      }
    }
    await showEnginePaths();
    message('plugins-notice', '引擎状态检测完成');
  } catch {
    message('plugins-notice', '无法读取引擎状态，请稍后重试。', true);
  } finally {
    inspectingEngines = false;
    if ($('plugins-recheck')) $('plugins-recheck').disabled = !connected || disposed;
  }
}

const pendingPluginInstalls = new Map();

async function downloadPluginInApp(kind) {
  if (!connected || disposed) return;
  try {
    message('plugins-notice', `正在准备 ${kind} 下载任务（软件内免流量高速下载）…`);
    const spec = await invoke('external_plugin_download_spec', { kind });
    const useUrl = acceleration.ready ? spec.url : (spec.mirrorUrl || spec.url);
    const task = await invoke('submit_official_download', {
      request: {
        url: useUrl,
        name: spec.fileName,
        directory: spec.downloadDir,
        folder: null,
        size: null
      }
    });
    if (task?.key?.id && spec.autoInstall) {
      pendingPluginInstalls.set(task.key.id, { kind, fileName: spec.fileName });
    }
    const modeLabel = acceleration.ready ? '已走加速器高速下载（免扣流量）' : '已加入下载队列（直连免流量）';
    message('plugins-notice', `${kind} ${modeLabel}，下载完成后将自动安装。`);
    showToast(`${kind} ${modeLabel}`);
    filter = 'active';
    for (const tab of document.querySelectorAll('[data-filter]')) {
      const isAct = tab.dataset.filter === 'active';
      tab.classList.toggle('selected', isAct);
      tab.setAttribute('aria-pressed', String(isAct));
    }
    showView('transfers-tab');
    await syncTransfers();
  } catch (error) {
    message('plugins-notice', `插件下载启动失败：${String(error)}`, true);
    showToast(String(error), true);
  }
}

async function openRealExtractionBrowser() {
  if (!connected || disposed) return;
  try {
    const theme = document.body.classList.contains('dark-mode') ? 'dark' : 'light';
    const res = await invoke('launch_extraction_browser', { theme });
    if (!res?.installed) {
      showView('plugins-tab');
      const card = document.querySelector('[data-plugin-card="biodl-browser"]');
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.style.outline = '2px solid var(--primary, #2563eb)';
        setTimeout(() => { card.style.outline = ''; }, 3200);
      }
      const msg = res?.message || '请先在扩展插件下载并安装「内置浏览器（引导式提取）」插件（走加速器免流量）';
      message('plugins-notice', msg);
      showToast(msg);
      return;
    }
    showToast(res.proxyActive ? '已启动内置浏览器（已同步加速器代理，下载将自动送入下载中心）' : '已启动内置浏览器（下载将自动送入下载中心）');
  } catch (error) {
    showToast(`启动内置浏览器失败：${String(error)}`, true);
  }
}

$('plugins-recheck')?.addEventListener('click', refreshEngineResources);
$('plugin-launch-browser')?.addEventListener('click', () => void openRealExtractionBrowser());
for (const btn of document.querySelectorAll('[data-tool-status]')) {
  btn.addEventListener('click', () => void refreshEngineResources());
}
for (const btn of document.querySelectorAll('[data-download-tool]')) {
  btn.addEventListener('click', () => void downloadPluginInApp(btn.dataset.downloadTool));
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
let projectTable = null;
let hraMd5LoadedFor = '';
let measureSerial = 0, measuring = false;

function effectiveSelectedItems() {
  const staged = drafts.filter(d => d.selected);
  if (staged.length) return staged;
  if (projectTable) {
    const col = preferredProjectColumn();
    if (col) return buildProjectColumnDrafts(col);
    return [];
  }
  return visibleCandidates().filter(d => d.selected && selectable(d));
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
  if ($('query-project-button')) {
    const showProjectBtn = ['accession', 'raw', 'ebi', 'geo'].includes(query.source);
    $('query-project-button').hidden = !showProjectBtn;
    $('query-project-button').disabled = !connected || query.busy || !showProjectBtn;
  }
  if ($('cancel-query')) {
    $('cancel-query').disabled = !query.busy;
    $('cancel-query').hidden = !query.busy;
  }

  const chosen = effectiveSelectedItems();
  const selected = chosen.length;
  const hasSystemProto = chosen.some(d => d.sources[d.sourceIndex]?.systemProtocol);
  const allSystemProto = selected > 0 && chosen.every(d => d.sources[d.sourceIndex]?.systemProtocol);
  const accelDisabled = blocked || submitBusy || !!probe.busy || !selected || accelerationBusy;

  const accelText = submitBusy
    ? '正在提交…'
    : accelerationBusy
      ? '正在开启加速器…'
      : allSystemProto
        ? `直连下载已选 ${selected} 项 (FTP/SFTP)`
        : hasSystemProto
          ? `下载已选 ${selected} 项（含 FTP 直连）`
          : `加速下载已选 ${selected} 项`;
  const accelHint = !selected
    ? '请先在上方查询并勾选至少 1 个文件'
    : allSystemProto
      ? 'FTP / SFTP 文件将通过系统直连协议下载，不消耗加速流量'
      : !account.user
        ? '请先登录账号后再开始加速下载（点击将跳转登录页）'
        : !acceleration.ready
          ? '点击后将自动开启加速器并开始高速下载'
          : hasSystemProto
            ? 'HTTP(S) 文件走专属高速加速通道，FTP/SFTP 文件自动走直连协议'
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

const RUN_PAGE_SIZE = 8;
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

function effectiveFormatMode() {
  if (query.source === 'raw') return 'sra';
  if (query.source === 'ebi') return 'fastq';
  return queryFormat;
}

function itemFormat(d) {
  const name = String(d?.filename || d?.name || '').toLowerCase();
  if (name.endsWith('.sra')) return 'sra';
  if (/\.(?:fastq|fq)(?:\.gz)?$/.test(name)) return 'fastq';
  return 'other';
}

function ordinaryColumnsForFormat(fmt = effectiveFormatMode()) {
  // Pro routes all downloads through overseas proxy nodes, so ordinary INSDC projects
  // use native AWS/SRA and EBI/ENA directly (CNCB is reserved for China-only CRA/CRR/HRA/HRR).
  if (fmt === 'sra') return ['aws'];
  if (fmt === 'fastq') return ['ena'];
  return ['aws', 'ena'];
}

function projectTableFormat(pt = projectTable) {
  if (pt?.kind === 'hra' || pt?.kind === 'cra') return 'fastq';
  return effectiveFormatMode();
}

function projectTableColumns(pt = projectTable, fmt = projectTableFormat(pt)) {
  if (pt?.kind === 'hra' || pt?.kind === 'cra') return ['cncb'];
  return ordinaryColumnsForFormat(fmt);
}

function projectTableColLabel(colId, pt = projectTable) {
  if (colId === 'cncb' && pt?.kind === 'hra') return 'CNCB / GSA-Human';
  if (colId === 'cncb' && pt?.kind === 'cra') return 'CNCB / GSA';
  return COLUMN_LABELS[colId] || colId;
}

function projectTableIdLabel(pt = projectTable) {
  if (pt?.kind === 'hra') return 'HRR 编号';
  if (pt?.kind === 'cra') return 'CRR 编号';
  return 'Run 编号';
}

let ptColWidths = new Map();

function computeAutoIdColWidth(rows) {
  const maxLen = rows.reduce((m, s) => Math.max(m, String(s || '').length), 10);
  return Math.min(185, Math.max(132, maxLen * 8.6 + 52));
}

function buildTableColgroup(colKeys, idAutoWidth) {
  const colsHtml = colKeys.map((key, idx) => {
    const saved = ptColWidths.get(key);
    if (saved) return `<col data-col-key="${escape(key)}" style="width:${Math.round(saved)}px;">`;
    if (idx === 0) return `<col data-col-key="${escape(key)}" style="width:${Math.round(idAutoWidth)}px;">`;
    return `<col data-col-key="${escape(key)}">`;
  }).join('');
  return `<colgroup>${colsHtml}</colgroup>`;
}

function projectCellKey(run, colId, fmt = projectTableFormat()) {
  return `${run}|${colId}|${fmt}`;
}

function getProjectCell(run, colId, fmt = projectTableFormat()) {
  if (!projectTable) return { state: 'pending' };
  return projectTable.cells.get(projectCellKey(run, colId, fmt)) || { state: 'pending' };
}

function computeRecommendedColumn(fmt = projectTableFormat()) {
  if (!projectTable || !projectTable.runs.length) return null;
  const firstRun = projectTable.runs[0];
  const cols = projectTableColumns(projectTable, fmt);
  const avail = cols
    .map(colId => ({ colId, cell: getProjectCell(firstRun, colId, fmt) }))
    .filter(x => x.cell.state === 'available');
  if (!avail.length) return null;
  avail.sort((a, b) => (a.cell.latencyMs ?? 1e9) - (b.cell.latencyMs ?? 1e9));
  return avail[0].colId;
}

function preferredProjectColumn(fmt = projectTableFormat()) {
  if (!projectTable) return null;
  const rec = computeRecommendedColumn(fmt);
  if (rec && buildProjectColumnDrafts(rec, fmt).length) return rec;
  for (const colId of projectTableColumns(projectTable, fmt)) {
    if (buildProjectColumnDrafts(colId, fmt).length) return colId;
  }
  return null;
}

function buildProjectColumnDrafts(colId, fmt = projectTableFormat()) {
  if (!projectTable) return [];
  const out = [];
  for (const run of projectTable.runs) {
    if (!projectTable.selectedRuns.has(run)) continue;
    const cell = getProjectCell(run, colId, fmt);
    if (cell.state !== 'available' || !Array.isArray(cell.files) || !cell.files.length) continue;
    for (const f of cell.files) {
      if (fmt === 'fastq' && f.format === 'sra') continue;
      if (fmt === 'sra' && f.format === 'fastq') continue;
      out.push({
        id: `pt:${query.generation}:${colId}:${run}:${f.filename}`,
        access: 'public',
        accession: projectTable.accession || run,
        run,
        filename: f.filename,
        name: f.filename,
        size: f.size ?? null,
        md5: f.md5 ?? null,
        sources: [{
          sourceName: f.sourceName || projectTableColLabel(colId),
          url: f.url,
          protocol: f.protocol || 'https',
          pending: false,
          available: true,
          headerVerified: true,
          observedSize: f.size ?? null,
          latencyMs: cell.latencyMs ?? null
        }],
        sourceIndex: 0,
        selected: true
      });
    }
  }
  return out;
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

function visibleCandidates() {
  const fmt = effectiveFormatMode();
  if (fmt === 'all') return candidates;
  const hasSra = candidates.some(d => itemFormat(d) === 'sra');
  const hasFastq = candidates.some(d => itemFormat(d) === 'fastq');
  // Native GSA / HRA projects only publish FASTQ; never blank them out when default tab format is SRA.
  if (fmt === 'sra' && !hasSra && hasFastq && candidates.every(d => /^(?:HRA|CRA|CRR|PRJCA)/i.test(d.accession || '') || /^HRR|^CRR/i.test(d.run || ''))) {
    return candidates;
  }
  return candidates.filter(d => {
    const f = itemFormat(d);
    return f === 'other' || f === fmt;
  });
}

function applyFormatSelection(items = candidates) {
  const fmt = effectiveFormatMode();
  const visibleSet = new Set(visibleCandidates());
  for (const d of items) {
    if (query.source === 'huggingface') { d.selected = false; continue; }
    if (!selectable(d)) { d.selected = false; continue; }
    if (fmt === 'all') d.selected = true;
    else d.selected = visibleSet.has(d);
  }
}

let ptSingleProbeCount = 0;
let ptSingleProbeSerial = 0;

function stopMeasurements() {
  measureSerial++;
  measuring = false;
  ptSingleProbeCount = 0;
  ptSingleProbeSerial = 0;
  if (projectTable) {
    projectTable.colBusy.clear();
    for (const [key, cell] of projectTable.cells.entries()) {
      if (cell?.state === 'checking') projectTable.cells.set(key, { state: 'pending' });
    }
  }
  for (const d of candidates) {
    for (const s of d.sources || []) {
      if (s?.checking) s.checking = false;
    }
  }
}

function resetResults() {
  stopMeasurements();
  if ($('result-probe-status')) $('result-probe-status').textContent = '';
  candidates = [];
  projectTable = null;
  hraMd5LoadedFor = '';
  remainingRuns = [];
  archiveChoices = [];
  followupBusy = false;
  resultPage = 1;
  renderCandidates();
}

function addManifestFiles(manifest) {
  const batchId = `q${query.generation}-${++candidateBatch}`;
  const fmt = effectiveFormatMode();
  let rows = manifestDrafts(manifest, batchId);
  for (const row of rows) {
    // Keep only HTTP(S) or explicit systemProtocol sources so legacy ftp:// duplicates never clutter Pro UI.
    const httpOnly = (row.sources || []).filter(s => httpUrl(s.url) || s.systemProtocol);
    if (httpOnly.length) row.sources = httpOnly;
    const idx = row.sources.findIndex(s => httpUrl(s.url));
    if (idx >= 0) row.sourceIndex = idx;
  }
  if (query.source === 'raw') {
    const hasNativeGsa = rows.some(r => /^(?:HRA|CRA|CRR|PRJCA)/i.test(r.accession || '') || /^HRR|^CRR/i.test(r.run || ''));
    if (!hasNativeGsa) rows = rows.filter(r => itemFormat(r) === 'sra');
  } else if (query.source === 'ebi') {
    rows = rows.filter(r => itemFormat(r) === 'fastq');
  }
  // Never synthesize AWS .sra reference sources when FASTQ format or EBI tab is selected.
  const hasSraRuns = new Set(rows.filter(r => itemFormat(r) === 'sra').map(r => r.run));
  if (manifest.access === 'public' && query.source !== 'ebi' && fmt !== 'fastq') {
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
  candidates.push(...rows);
  applyFormatSelection(candidates);
  for (const run of manifest.remainingRuns || []) if (!remainingRuns.includes(run)) remainingRuns.push(run);
  const files = new Set(rows.map(row => row.run));
  if (query.source !== 'ebi' && fmt !== 'fastq' && (manifest.access === 'public' || manifest.access === 'unavailable')) {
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
  const list = visibleCandidates();
  const isHra = list.length > 0 && list.every(d => /^HRA\d+$/i.test(d.accession || ''));
  if (isHra) {
    return list.map(d => ({ key: d.filename, labelSub: d.run, items: [d] }));
  }
  const map = new Map();
  for (const d of list) {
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
  for (const d of visibleCandidates()) {
    for (const s of d.sources || []) present.add(sourceColumnId(s));
  }
  return COLUMN_ORDER.filter(id => present.has(id)).map(id => ({ id, label: COLUMN_LABELS[id] }));
}

function columnAdoptItems(colId, rows = groupedCandidateRows()) {
  const fmt = effectiveFormatMode();
  const picked = [];
  for (const row of rows) {
    const rowChecked = row.items.some(d => d.selected);
    if (!rowChecked) continue;
    const colItems = row.items.filter(d => (d.sources || []).some(s => sourceColumnId(s) === colId));
    const chosen = fmt === 'all'
      ? colItems
      : colItems.filter(d => {
          const f = itemFormat(d);
          if (f === 'other' || f === fmt) return true;
          return fmt === 'sra' && f === 'fastq' && (/^(?:HRA|CRA|CRR|PRJCA)/i.test(d.accession || '') || /^HRR|^CRR/i.test(d.run || ''));
        });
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

function renderProjectTable() {
  const fmt = projectTableFormat();
  const cols = projectTableColumns(projectTable, fmt);
  const totalRuns = projectTable.runs.length;
  const pages = Math.max(1, Math.ceil(totalRuns / RUN_PAGE_SIZE));
  resultPage = Math.max(1, Math.min(resultPage, pages));
  const start = (resultPage - 1) * RUN_PAGE_SIZE;
  const pageRuns = projectTable.runs.slice(start, start + RUN_PAGE_SIZE);
  const recCol = computeRecommendedColumn(fmt);
  const idLabel = projectTableIdLabel();
  const unitLabel = projectTable.kind === 'hra' ? 'HRR' : projectTable.kind === 'cra' ? 'CRR' : 'Run';

  $('hub-results').hidden = totalRuns === 0;
  $('hub-results').classList?.add?.('is-project-mode');
  if ($('hub-project-toolbar')) $('hub-project-toolbar').hidden = totalRuns === 0;
  if ($('hub-results-legacy-head')) $('hub-results-legacy-head').hidden = true;
  if ($('hub-results-legacy-tools')) $('hub-results-legacy-tools').hidden = true;
  if ($('hub-results-legacy-foot')) $('hub-results-legacy-foot').hidden = true;
  if ($('pt-stop')) $('pt-stop').hidden = !measuring;
  $('hub-followups').hidden = true;

  const selRuns = projectTable.runs.filter(r => projectTable.selectedRuns.has(r)).length;
  if ($('pt-selected-count')) $('pt-selected-count').textContent = `已选 ${selRuns} / ${totalRuns} 个 ${unitLabel}`;
  if ($('pt-page-text')) $('pt-page-text').textContent = `第 ${resultPage} / ${pages} 页`;
  if ($('pt-prev')) $('pt-prev').disabled = resultPage <= 1;
  if ($('pt-next')) $('pt-next').disabled = resultPage >= pages;

  const colStats = colId => {
    let checked = 0, avail = 0, retryable = 0;
    for (const run of projectTable.runs) {
      const c = getProjectCell(run, colId, fmt);
      if (c.state !== 'pending' && c.state !== 'checking') checked++;
      if (c.state === 'available') avail++;
      if (c.state === 'error' || c.state === 'stopped') retryable++;
    }
    return { checked, avail, retryable, total: totalRuns };
  };

  const colKeys = [`pt:id:${projectTable.kind}`, ...cols.map(colId => `pt:${projectTable.kind}:${colId}`)];
  const colgroup = buildTableColgroup(colKeys, computeAutoIdColWidth(projectTable.runs));

  const thead = `<thead><tr><th scope="col" data-col-key="${escape(colKeys[0])}">${escape(idLabel)}<span class="col-resizer" data-col-resize="0" title="拖动调整列宽 · 双击恢复自适应"></span></th>${cols.map((colId, idx) => {
    const recBadge = recCol === colId
      ? `<span class="col-rec-badge" title="${colId === 'cncb' ? '首行 CNCB 可用；不代表下载速度排名。' : '首行可用来源中响应最快；不代表下载速度排名。'}">推荐</span>`
      : '';
    return `<th scope="col" data-col-key="${escape(colKeys[idx + 1])}">${escape(projectTableColLabel(colId))}${recBadge}<span class="col-resizer" data-col-resize="${idx + 1}" title="拖动调整列宽 · 双击恢复自适应"></span></th>`;
  }).join('')}</tr></thead>`;

  const tbody = `<tbody>${pageRuns.map(run => {
    const rowChecked = projectTable.selectedRuns.has(run);
    const cellsHtml = cols.map(colId => {
      const c = getProjectCell(run, colId, fmt);
      if (c.state === 'pending') {
        return `<td class="pt-source-cell"><button type="button" class="pt-cell-btn" data-pt-cell-probe="${escape(run)}" data-pt-col="${escape(colId)}" title="点击校验此来源，或点列底「全部校验」"><span class="pt-cell-dash">—</span></button></td>`;
      }
      if (c.state === 'checking') {
        return `<td class="pt-source-cell is-checking"><span class="pt-cell-checking">核验中…</span></td>`;
      }
      if (c.state === 'available') {
        const files = c.files || [];
        const fCount = files.length;
        const hasMd5 = files.some(f => Boolean(f.md5));
        const sizeText = c.totalSize != null ? formatBytes(c.totalSize) : (hasMd5 ? '官方清单已确认' : '大小已确认');
        const fmtTags = [...new Set(files.map(f => (f.format || '').toUpperCase()).filter(Boolean))];
        const fmtLabel = fmtTags.length ? fmtTags.join('/') : (colId === 'ena' || projectTable.kind !== 'ordinary' ? 'FASTQ' : 'SRA');
        const mainText = fCount > 1 ? `${sizeText} · ${fmtLabel} (${fCount})` : `${sizeText} · ${fmtLabel}`;
        const fileNames = files.map(f => f.filename).filter(Boolean);
        const fileLineHtml = fileNames.length
          ? `<span class="pt-cell-files">${escape(fileNames.join(' · '))}</span>`
          : '';
        const timingText = `${c.latencyMs != null ? `来源检查响应 ${c.latencyMs} ms` : '来源检查可用'}${hasMd5 ? ' · 含 MD5' : ''}`;
        const titleTip = files.map(f => `${f.filename}${f.size ? ` (${formatBytes(f.size)})` : ''}${f.md5 ? ` · MD5 ${f.md5}` : ''}`).join('\n') + '\n点击勾选/取消勾选此行（入队请点列底「加入队列」）';
        return `<td class="pt-source-cell is-available"><button type="button" class="pt-cell-btn" data-pt-cell-toggle="${escape(run)}" data-pt-col="${escape(colId)}" title="${escape(titleTip)}"><span class="pt-cell-main">${escape(mainText)}</span>${fileLineHtml}<span class="pt-cell-timing">${escape(timingText)}</span></button></td>`;
      }
      if (c.state === 'no_format') {
        const label = c.reason || '本来源无此格式';
        return `<td class="pt-source-cell"><button type="button" class="pt-cell-btn" data-pt-cell-probe="${escape(run)}" data-pt-col="${escape(colId)}" title="${escape(label)} · 点击重新校验"><span class="pt-cell-muted">${escape(label)}</span></button></td>`;
      }
      if (c.state === 'notfound') {
        const label = c.reason || '本来源无已核实文件';
        return `<td class="pt-source-cell"><button type="button" class="pt-cell-btn" data-pt-cell-probe="${escape(run)}" data-pt-col="${escape(colId)}" title="${escape(label)} · 点击重新校验"><span class="pt-cell-muted">本来源无已核实文件</span></button></td>`;
      }
      const errLabel = c.reason || (c.state === 'stopped' ? '源站暂不可访问' : '查询失败');
      return `<td class="pt-source-cell"><button type="button" class="pt-cell-btn" data-pt-cell-probe="${escape(run)}" data-pt-col="${escape(colId)}" title="${escape(errLabel)} · 点击重新校验"><span class="pt-cell-error">${escape(errLabel)}</span></button></td>`;
    }).join('');
    return `<tr class="project-run" data-pt-row="${escape(run)}"><td class="pt-id-cell" data-pt-id-toggle="${escape(run)}" title="点击勾选/取消勾选此行"><label class="row-label"><input type="checkbox" data-pt-row-check="${escape(run)}" ${rowChecked ? 'checked' : ''}><span>${escape(run)}</span></label></td>${cellsHtml}</tr>`;
  }).join('')}</tbody>`;

  const tfoot = `<tfoot><tr><td></td>${cols.map(colId => {
    const st = colStats(colId);
    const busy = projectTable.colBusy.has(colId);
    const prog = projectTable.colProgress?.get(colId);
    const ready = buildProjectColumnDrafts(colId, fmt);
    const isRec = recCol === colId;
    const allChecked = st.checked === st.total && st.retryable === 0;
    const checkLabel = busy && prog
      ? `检查中 ${prog.done}/${prog.total}`
      : busy
        ? '检查中…'
        : allChecked
          ? '来源检查完成'
          : '全部校验';
    const retryBtn = st.retryable > 0 && !busy
      ? `<button type="button" class="btn-sm" data-pt-col-retry="${escape(colId)}" ${measuring ? 'disabled' : ''}>重试失败 (${st.retryable})</button>`
      : '';
    return `<td><div class="pt-foot-stats">已核 ${st.checked} / ${st.total} · 待核 ${st.total - st.checked}\n可用 ${st.avail} · 未获文件 ${Math.max(0, st.checked - st.avail)}</div><div class="pt-foot-actions"><button type="button" class="btn-sm" data-pt-col-probe="${escape(colId)}" ${measuring || busy || allChecked ? 'disabled' : ''}>${escape(checkLabel)}</button><button type="button" class="btn-sm ${isRec && ready.length ? 'primary' : ''}" data-pt-col-adopt="${escape(colId)}" ${!ready.length || measuring ? 'disabled' : ''}>加入队列 (${ready.length})</button>${retryBtn}</div></td>`;
  }).join('')}</tr></tfoot>`;

  $('hub-result-rows').innerHTML = `<table class="project-table">${colgroup}${thead}${tbody}${tfoot}</table>`;
  renderGates();
}

function renderCandidates() {
  if (!$('hub-results')) return;
  if (projectTable) {
    renderProjectTable();
    return;
  }
  $('hub-results').classList.remove('is-project-mode');
  if ($('hub-project-toolbar')) $('hub-project-toolbar').hidden = true;
  if ($('hub-results-legacy-head')) $('hub-results-legacy-head').hidden = false;
  if ($('hub-results-legacy-tools')) $('hub-results-legacy-tools').hidden = false;
  if ($('hub-results-legacy-foot')) $('hub-results-legacy-foot').hidden = false;
  if ($('result-probe')) $('result-probe').hidden = false;
  const visList = visibleCandidates();
  $('hub-results').hidden = !visList.length;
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
  resultPage = Math.max(1, Math.min(resultPage, pages));
  const pageRows = visibleRunRows();
  $('result-prev').disabled = resultPage <= 1;
  $('result-next').disabled = resultPage >= pages;
  const selectedRows = allRows.filter(r => r.items.some(d => d.selected)).length;
  const count = visList.filter(d => d.selected).length;
  $('result-count').textContent = `第 ${resultPage} / ${pages} 页 · 已选 ${selectedRows} / ${allRows.length} 项（${count} 个文件 · 每页 ${RUN_PAGE_SIZE} 行）`;
  $('result-adopt').disabled = !count || measuring;
  $('result-adopt').textContent = `将已选 ${count} 项加入清单`;

  const cols = activeTableColumns();
  if (!allRows.length || !cols.length) {
    $('hub-result-rows').innerHTML = '';
    renderGates();
    return;
  }

  const colStats = id => {
    let total = 0, verified = 0, avail = 0;
    for (const r of allRows) {
      for (const d of r.items) {
        const srcs = (d.sources || []).filter(s => sourceColumnId(s) === id);
        if (srcs.length) {
          total++;
          if (srcs.some(s => s.pending === false)) verified++;
          if (srcs.some(s => s.pending === false && s.available)) avail++;
        }
      }
    }
    return { total, verified, avail };
  };

  const thead = `<thead><tr><th>Run 编号 / 文件</th>${cols.map(col => {
    const st = colStats(col.id);
    return `<th scope="col"><div class="col-head"><div class="col-head-top"><span>${escape(col.label)}</span><button type="button" class="btn-sm col-probe-btn" data-col-probe="${escape(col.id)}" ${measuring || !st.total ? 'disabled' : ''}>校验全部</button></div><span class="col-stats">全表已核 ${st.verified}/${st.total} · 可用 ${st.avail}</span></div></th>`;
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
        const officialManifestReady = s.pending === false && s.available && Boolean(d.md5);
        const sizeText = sizeVal != null ? formatBytes(sizeVal) : (officialManifestReady ? '官方清单已确认' : '大小待核验');
        const stateText = s.checking
          ? '核验中…'
          : s.latencyMs != null
            ? `${s.latencyMs} ms`
            : s.pending === false
              ? (s.available ? (d.md5 ? '可用 · 含 MD5' : '可用') : `不可用 · ${probeErrorLabel(s.probeError, s.httpStatus)}`)
              : '待核验';
        const verifiedAvail = s.pending === false && s.available === true;
        const tipSuffix = s.checking ? '正在校验…' : verifiedAvail ? '点击勾选/取消勾选此行' : '点击校验/重新校验此来源';
        return `<button type="button" class="cell-source-btn ${active ? 'is-active' : ''} ${failed ? 'is-failed' : ''}" data-pick-item="${escape(d.id)}" data-pick-source="${idx}" title="${escape(`${s.url}\n${tipSuffix}`)}">
          <span class="cell-title"><span class="fmt-badge fmt-${fmt}">${fmt.toUpperCase()}</span>${escape(d.filename)}</span>
          <span class="cell-meta">${escape(sizeText)} · ${escape(stateText)}</span>
        </button>`;
      }).join('')}</div></td>`;
    }).join('');
    const subTag = row.labelSub ? `<span class="cell-meta" style="display:block;font-weight:400;">${escape(row.labelSub)}</span>` : '';
    return `<tr><td class="pt-id-cell" data-row-id-toggle="${escape(row.key)}" title="点击勾选/取消勾选此行"><label class="row-label"><input type="checkbox" data-row-check="${escape(row.key)}" ${rowChecked ? 'checked' : ''}><span>${escape(row.key)}${subTag}</span></label></td>${cells}</tr>`;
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
  const infoEl = $('manifest-info');
  if (infoEl) {
    const extLink = (url, text) => httpUrl(url)
      ? `<a href="${escape(url)}" class="external-link selectable" data-external-url="${escape(url)}" title="点击在默认浏览器中打开">${escape(url)}</a>`
      : '';
    if (!m) {
      infoEl.hidden = true;
      infoEl.classList?.remove?.('manifest-info-compact');
    } else if (projectTable) {
      const hasOfficial = httpUrl(m.officialUrl);
      infoEl.hidden = !hasOfficial;
      infoEl.classList?.add?.('manifest-info-compact');
      infoEl.innerHTML = hasOfficial ? `<span>官方数据页：${extLink(m.officialUrl, '官方数据页')}</span>` : '';
    } else {
      infoEl.hidden = false;
      infoEl.classList?.remove?.('manifest-info-compact');
      const access = { public: '公开可下载', controlled: '受控访问（需向提供方申请授权）', withdrawn: '数据已撤回', unavailable: '暂无公开文件', unknown: '访问状态待确认' }[m.access] || '状态待确认';
      const linkLine = (url, text) => httpUrl(url) ? `<p style="margin-top:0.3rem;">${escape(text)}：${extLink(url, text)}</p>` : '';
      const summaryLine = `解析到 ${(m.files || []).length} 个文件${m.partial ? '（大型项目分批返回，可点击下方继续读取）' : ''}。`;
      infoEl.innerHTML = `<strong>${escape(m.accession)} · ${escape(access)}</strong><p style="margin-top:0.25rem;">${summaryLine}</p>${(m.warnings || []).length ? `<ul style="margin:0.35rem 0 0; padding-left:1.2rem;">${m.warnings.map(w => `<li>${escape(w)}</li>`).join('')}</ul>` : ''}${linkLine(m.officialUrl, '官方数据页')}${linkLine(m.applicationUrl, '受控申请入口')}`;
    }
  }
  renderGates();
}

function visibleDrafts() { return drafts.slice((draftPage - 1) * PAGE_SIZE, draftPage * PAGE_SIZE); }

function renderDrafts() {
  if (!$('draft-rows')) return;
  const pages = Math.max(1, Math.ceil(drafts.length / PAGE_SIZE));
  draftPage = Math.max(1, Math.min(draftPage, pages));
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

async function runQuery(event, queryMode = 'files') {
  event?.preventDefault?.();
  if (!connected || query.busy) return;
  const input = $('query-input').value.trim();
  if (!input) {
    message('query-status', '请先输入生信编号或下载链接。', true);
    $('query-input').focus();
    return;
  }
  const mode = queryMode === 'project' ? 'project' : 'files';
  query = queryReducer(query, { type: 'start' });
  const generation = query.generation, source = query.source;
  resetResults();
  renderQuery();
  try {
    if (source === 'remoteFile') {
      const fresh = adopt(drafts, systemFileDrafts(input, generation));
      drafts.push(...fresh);
      query = queryReducer(query, { type: 'success', generation, message: `已加入 ${fresh.length} 个 FTP/SFTP 文件，选择保存目录后即可点击下载（通过系统直连协议，不消耗加速流量）。` });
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
      const skeletonRuns = [];
      const skeletonRunSet = new Set();
      const skeletonAccessions = [];
      for (const accession of ids) {
        const manifest = await invoke('resolve_project_index', { accession, mode });
        if (generation !== query.generation) return;
        last = manifest;
        if (manifest.access !== 'public') {
          if (manifest.access !== 'controlled' && manifest.access !== 'withdrawn') {
            throw Error(`${accession} 没有返回公开可下载文件，请核对编号或尝试切换来源。`);
          }
          break;
        }
        if (manifest.runs?.length && (!manifest.files || !manifest.files.length)) {
          const accName = manifest.accession || accession;
          if (!skeletonAccessions.includes(accName)) skeletonAccessions.push(accName);
          for (const r of manifest.runs) {
            if (!skeletonRunSet.has(r)) {
              skeletonRunSet.add(r);
              skeletonRuns.push(r);
            }
          }
        } else {
          addManifestFiles(manifest);
          if (!manifest.files?.length) {
            throw Error(`${accession} 没有返回公开可下载文件，请核对编号或尝试切换 SRA / EBI 来源。`);
          }
        }
      }
      if (skeletonRuns.length && !candidates.length) {
        const allHrr = skeletonRuns.every(r => /^HRR\d+$/i.test(r));
        const allCrr = skeletonRuns.every(r => /^CRR\d+$/i.test(r));
        const tableKind = allHrr ? 'hra' : allCrr ? 'cra' : 'ordinary';
        projectTable = {
          kind: tableKind,
          accession: skeletonAccessions.join(' / ') || ids[0],
          access: 'public',
          runs: skeletonRuns,
          selectedRuns: new Set(skeletonRuns),
          cells: new Map(),
          colBusy: new Set(),
          colStopped: new Set(),
          colProgress: new Map()
        };
        const fmt = projectTableFormat(projectTable);
        const fmtLabel = fmt === 'fastq' ? 'FASTQ' : fmt === 'sra' ? 'SRA' : '全部格式';
        const unitLabel = tableKind === 'hra' ? 'HRR' : tableKind === 'cra' ? 'CRR' : 'Run';
        const modeTag = mode === 'project' ? '（已按项目展开）' : '';
        query = queryReducer(query, {
          type: 'success',
          generation,
          manifest: last,
          message: `${projectTable.accession}${modeTag} · 已获取 ${skeletonRuns.length} 个 ${unitLabel}（${fmtLabel}），正在探测首行…`
        });
        renderQuery();
        renderCandidates();
        // Yield a frame so the full skeleton table paints immediately before Row-1 probe.
        setTimeout(() => { if (generation === query.generation) void probeProjectFirstRow(generation); }, 0);
      } else if (['geo', 'zenodo'].includes(source) && candidates.length && !remainingRuns.length && !archiveChoices.length) {
        const fresh = adopt(drafts, visibleCandidates());
        drafts.push(...fresh);
        candidates = [];
        query = queryReducer(query, { type: 'success', generation, manifest: last, message: `查询成功，已将 ${fresh.length} 个文件加入待下载队列，选择目录后即可开始下载。` });
      } else {
        const visList = visibleCandidates();
        const visCount = visList.length;
        const rowCount = groupedCandidateRows().length;
        const allManifestConfirmed = visCount > 0 && visList.every(d => d.sources?.some(s => s.pending === false && s.available));
        const modeHint = allManifestConfirmed
          ? `已通过官方清单一次性确认全部 ${visCount} 个文件链接${visList.some(d => d.md5) ? '与 MD5' : ''}，可直接加入清单下载；如需查看精确大小可点击「校验全部」。`
          : source === 'raw'
            ? `已获取 ${rowCount} 项文件清单（共 ${visCount} 个文件），正在自动探测首行…`
            : source === 'ebi'
              ? `已获取 ${rowCount} 项 EBI FASTQ 清单（共 ${visCount} 个文件），正在自动探测首行…`
              : `已秒建多来源对照表（共 ${rowCount} 行 / ${visCount} 个文件），正在自动探测首行…`;
        query = queryReducer(query, { type: 'success', generation, manifest: last, message: modeHint });
        renderQuery();
        renderCandidates();
        if (visCount > 0 && (!allManifestConfirmed || visList.some(d => d.size == null))) {
          setTimeout(() => { if (generation === query.generation) void probeCandidateFirstRow(generation); }, 0);
        }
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
  const prior = snapshot?.key?.id ? transfers.tasks.get(snapshot.key.id) : null;
  reduceTransfers({ type: 'snapshot', snapshot });
  if (previousEpoch !== transfers.epoch) requests.clear();
  if (
    snapshot?.state === 'failed'
    && snapshot?.error
    && (prior?.state !== 'failed' || prior?.key?.generation !== snapshot?.key?.generation)
  ) {
    maybeShowTunWarning(snapshot.error);
  }
  if (snapshot?.state === 'completed' && snapshot?.key?.id && pendingPluginInstalls.has(snapshot.key.id)) {
    const info = pendingPluginInstalls.get(snapshot.key.id);
    pendingPluginInstalls.delete(snapshot.key.id);
    void invoke('external_install_downloaded_plugin', { kind: info.kind, archivePath: snapshot.destination })
      .then(async installedPath => {
        showToast(`${info.kind} 插件已自动安装就绪！`);
        message('plugins-notice', `${info.kind} 已自动解压并授权完成：${installedPath}`);
        await refreshEngineResources();
      })
      .catch(err => {
        showToast(`${info.kind} 自动安装失败：${String(err)}`, true);
        message('plugins-notice', `${info.kind} 自动安装失败：${String(err)}`, true);
      });
  }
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

const enginePrevValues = { http: 'native', bio: 'inherit' };

async function loadEngineAssignments() {
  if (!connected) return;
  try {
    const map = await invoke('external_engine_assignments');
    for (const [slot, id] of [['http', 'engine-http'], ['bio', 'engine-bio']]) {
      const select = $(id);
      const val = map?.[slot];
      if (select && val && [...select.options].some(o => o.value === val)) {
        select.value = val;
        enginePrevValues[slot] = val;
      }
    }
  } catch {
    // Optional on test harness stubs
  }
}

for (const [slot, id] of [['http', 'engine-http'], ['bio', 'engine-bio']]) {
  $(id)?.addEventListener('change', async event => {
    const prev = enginePrevValues[slot] || (slot === 'bio' ? 'inherit' : 'native');
    const next = event.target.value;
    try {
      await invoke('external_set_engine_assignment', { slot, engine: next });
      enginePrevValues[slot] = next;
      message('engine-assign-status', '引擎分配已保存至本地配置。');
    } catch (error) {
      event.target.value = prev;
      message('engine-assign-status', String(error), true);
      showToast(String(error), true);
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
      await refreshEngineResources();
      if (chosen) showToast(`已选择 ${button.dataset.chooseTool}：${chosen}`);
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
      const via = entry.request.network_mode?.mode === 'accelerated' ? '加速通道' : '直连';
      message('external-progress', `${entry.engine} 正在通过${via}下载 ${entry.request.name}…`);
      const item = document.createElement('li');
      try {
        const bytes = await invoke('external_direct', { kind: entry.engine, request: entry.request });
        item.textContent = `${entry.request.name} · ${entry.engine}（${via}）· 已完成（${formatBytes(bytes)}）`;
        drafts = removeSubmitted(drafts, [entry.id]);
        renderDrafts();
      } catch (error) {
        const errStr = String(error);
        maybeShowTunWarning(errStr);
        item.textContent = `${entry.request.name} · ${entry.engine}（${via}）· ${errStr}`;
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
  if (!$('directory').value.trim()) {
    message('submit-status', '请先选择「下载目标位置」文件夹后再开始下载。', true);
    showToast('请先选择保存文件夹', true);
    $('directory').focus();
    return;
  }
  await checkExternalStagingPrompt($('directory').value.trim(), { beforeDownload: true });
  const chosenPreview = effectiveSelectedItems();
  const needsAccel = mode === 'accelerated' && chosenPreview.some(d => !d.sources[d.sourceIndex]?.systemProtocol);
  if (needsAccel && !account.user) {
    message('submit-status', '请先登录账号后再开始加速下载。', true);
    showToast('请先登录账号', true);
    showView('profile-tab');
    return;
  }
  submitBusy = true;
  const generation = ++submitGeneration;
  renderGates();
  try {
    if (needsAccel && !acceleration.ready) {
      message('submit-status', '正在自动开启下载加速器…');
      await setAcceleration(true);
      if (generation !== submitGeneration) return;
      if (!acceleration.ready) {
        message('submit-status', $('acceleration-status')?.textContent || '加速器启动失败，请检查账号流量或网络状态。', true);
        return;
      }
    }
    if (!drafts.some(d => d.selected)) {
      if (projectTable) {
        const col = preferredProjectColumn();
        if (col) {
          const built = buildProjectColumnDrafts(col);
          const fresh = adopt(drafts, built);
          drafts.push(...fresh);
          renderDrafts();
        }
      } else if (visibleCandidates().some(d => d.selected && selectable(d))) {
        const fresh = adopt(drafts, visibleCandidates());
        drafts.push(...fresh);
        candidates = [];
        renderCandidates();
        renderDrafts();
      }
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
        const itemMode = cur?.systemProtocol ? 'direct' : mode;
        const request = submitRequest(d, $('directory').value.trim(), $('folder').value.trim(), $('verify-md5').checked, itemMode);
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
      if ($('engine-http')) {
        batch.forEach(entry => {
          const isHttp = /^https?:\/\//i.test(entry.request.url);
          entry.engine = isHttp ? engineChoice(entry.request.url) : 'native';
        });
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
  transferPage = Math.max(1, Math.min(transferPage, pages));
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
  const repairable = scope.filter(t => t.state === 'completed');
  if ($('history-repair-all')) {
    $('history-repair-all').hidden = filter !== 'completed';
    $('history-repair-all').disabled = batchBusy || repairBusy || !connected || !transfers.ready || !!fault() || !repairable.length;
    $('history-repair-all').textContent = repairable.length ? `一键校验修复 (${repairable.length})` : '一键校验修复';
  }
  const unverifiedMd5 = scope.filter(t => !t.md5_verified);
  for (const [id, visible] of [
    ['history-md5', filter === 'completed'],
    ['history-cancel', filter === 'active'],
    ['history-forget', filter !== 'active'],
    ['history-forget-files', filter !== 'active']
  ]) {
    const button = $(id);
    if (!button) continue;
    button.hidden = !visible;
    button.disabled = batchBusy || repairBusy || !connected || !transfers.ready || !!fault() || !scope.length;
    if (visible) {
      button.textContent = id === 'history-md5'
        ? (unverifiedMd5.length ? `校验未核验 MD5 (${unverifiedMd5.length})` : `重验 MD5 (${scope.length})`)
        : id === 'history-forget'
          ? `清空记录 (${scope.length})`
          : id === 'history-forget-files'
            ? `清空记录和文件 (${scope.length})`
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
    const pageItems = matched.slice((transferPage - 1) * PAGE_SIZE, transferPage * PAGE_SIZE);
    const describeTaskRow = t => {
      const pct = progress(t), options = taskOptions(t);
      const actions = ['failed', 'cancelled'].includes(t.state)
        ? ['retry']
        : t.state === 'completed'
          ? []
          : [t.state === 'paused' ? 'resume' : 'pause', 'cancel'];
      const canReauthorize = Boolean(t.needs_authorization && ['paused', 'failed', 'cancelled'].includes(t.state));
      if (canReauthorize) actions.unshift('authorize');
      const disabledMask = actions.map(a => controlReason(t, a, options) ? '1' : '0').join('');
      const settleState = t.settlement ? (t.settlement.confirmed ? 2 : 1) : 0;
      const sig = `${t.key.id}:${t.key.generation}:${t.state}:${t.control || ''}:${disabledMask}:${pct !== null ? 1 : 0}:${canReauthorize ? 1 : 0}:${t.md5_verified ? 1 : 0}:${t.redownloadable_mismatch ? 1 : 0}:${t.billing_exempt ? 1 : 0}:${settleState}:${connected ? 1 : 0}:${transfers.ready ? 1 : 0}:${batchBusy ? 1 : 0}:${repairBusy ? 1 : 0}`;
      return { t, pct, options, actions, canReauthorize, sig };
    };
    const rowsMeta = pageItems.map(describeTaskRow);
    const nextSig = rowsMeta.length ? rowsMeta.map(r => r.sig).join('|') : `empty:${filter}`;
    const existingRows = listEl.querySelectorAll('[data-task]');
    if (rowsMeta.length && listEl.dataset.rowSig === nextSig && existingRows.length === rowsMeta.length) {
      // Patch live progress/bytes/text in place so clicking Pause/Cancel/Checkbox never gets dropped by innerHTML rebuilds.
      rowsMeta.forEach(({ t, pct }, idx) => {
        const row = existingRows[idx];
        const chk = row.querySelector('[data-select-transfer]');
        if (chk) {
          chk.checked = transferSelection.get(t.key.id) === t.key.generation;
          chk.disabled = batchBusy || !transfers.ready;
        }
        if (pct !== null) {
          const bar = row.querySelector('progress');
          if (bar) bar.value = pct;
          const pctEl = row.querySelector('[data-pct]');
          if (pctEl) pctEl.textContent = `${pct.toFixed(1)}%`;
        }
        const bytesEl = row.querySelector('[data-bytes]');
        if (bytesEl) bytesEl.textContent = `${formatBytes(t.bytes)} / ${formatBytes(t.total)}`;
        const stateEl = row.querySelector('.state');
        if (stateEl) {
          stateEl.textContent = t.state === 'running' && t.control === 'pause'
            ? '正在暂停…'
            : t.state === 'running'
              ? taskPhaseText(t) || STATES[t.state]
              : STATES[t.state];
        }
        const settleEl = row.querySelector('[data-settlement-text]');
        if (settleEl) settleEl.textContent = settlementText(t);
        const error = row.querySelector('[data-error-text]');
        if (error) {
          error.textContent = taskErrorText(t);
          error.hidden = !error.textContent;
        }
        const retryNode = row.querySelector('.retry-text');
        if (retryNode) retryNode.textContent = taskRetryText(t);
      });
    } else {
      listEl.dataset.rowSig = nextSig;
      listEl.innerHTML = rowsMeta.length
        ? rowsMeta.map(({ t, pct, options, actions, canReauthorize }) => {
          const nextActionLabel = t.state === 'paused' ? '继续' : '重试';
          const stateLabel = t.state === 'running' && t.control === 'pause'
            ? '正在暂停…'
            : t.state === 'running'
              ? taskPhaseText(t) || STATES[t.state]
              : STATES[t.state];
          const progressHtml = pct === null
            ? `<span>${['running', 'preparing', 'queued'].includes(t.state) ? '正在获取文件总大小…' : '大小未知'}</span>`
            : `<progress max="100" value="${pct}" aria-label="${escape(t.name)} 下载进度"></progress><span data-pct>${pct.toFixed(1)}%</span>`;
          const isTerminal = ['completed', 'failed', 'cancelled'].includes(t.state);
          return `<article class="transfer-item" data-task="${escape(t.key.id)}"><div class="tl-body"><label class="transfer-name"><input type="checkbox" data-select-transfer aria-label="选择 ${escape(t.name)}" ${transferSelection.get(t.key.id) === t.key.generation ? 'checked' : ''} ${batchBusy || !transfers.ready ? 'disabled' : ''}> ${escape(t.name)}</label><div class="transfer-progress-row">${progressHtml}</div><div class="transfer-meta"><span data-bytes>${formatBytes(t.bytes)} / ${formatBytes(t.total)}</span><span data-rate>—</span><span class="state">${escape(stateLabel)}</span><span>${t.md5_verified ? 'MD5 已核验一致' : t.redownloadable_mismatch ? 'MD5 不一致' : 'MD5 未核验'}</span></div><p class="task-detail">保存位置：${escape(t.destination)}</p><p class="task-detail" data-settlement-text>${escape(settlementText(t))}</p><p class="task-detail retry-text"></p>${canReauthorize ? `<p class="auth-warning">该带凭证/非公开直链未落盘保存，请先点击右侧「重供链接」确认原始地址，再点击「${nextActionLabel}」。</p>` : ''}<p class="task-error" data-error-text hidden></p></div><div class="tl-actions">${actions.map(action => { const reason = controlReason(t, action, options); return `<button data-action="${action}" ${reason ? 'disabled' : ''} title="${escape(reason || names[action])}" aria-label="${names[action]} ${escape(t.name)}">${names[action]}</button>`; }).join('')}${t.state === 'completed' ? `<button data-action="md5one" ${!connected || !transfers.ready || batchBusy ? 'disabled' : ''}>校验 MD5</button><button data-action="repair" ${!connected || !transfers.ready || repairBusy ? 'disabled' : ''} title="校验完整性与 MD5，损坏或不一致时自动局部修补或原位重下替换">一键校验修复</button>` : ''}<button data-action="folder" ${!connected || !transfers.ready ? 'disabled' : ''}>打开目录</button>${isTerminal ? `<button data-action="deleteone" class="btn-danger" ${!connected || !transfers.ready || batchBusy ? 'disabled' : ''} title="删除此条记录（可选保留或删除本地文件）">删除</button>` : ''}</div></article>`;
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
  }
  if ($('transfer-page')) $('transfer-page').textContent = `第 ${transferPage} / ${pages} 页`;
  if ($('transfer-first')) $('transfer-first').disabled = transferPage <= 1;
  if ($('transfer-prev')) $('transfer-prev').disabled = transferPage <= 1;
  if ($('transfer-next')) $('transfer-next').disabled = transferPage >= pages;
  if ($('transfer-last')) $('transfer-last').disabled = transferPage >= pages;
  if ($('transfer-jump-input')) {
    $('transfer-jump-input').max = String(pages);
    $('transfer-jump-input').disabled = pages <= 1;
  }
  if ($('transfer-jump-go')) $('transfer-jump-go').disabled = pages <= 1;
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
  panel.classList?.remove?.('error');
  panel.textContent = `正在校验 ${task.name}…`;
  renderTransfers();
  let lastReport = null;
  try {
    await invoke('start_fastq_repair', { key: task.key });
    while (!disposed) {
      const r = await invoke('fastq_repair_status');
      lastReport = r;
      const md5Ok = Boolean(r.verifiedMd5 ?? r.verified_md5);
      const errSuffix = r.error ? ` · ${r.error}` : '';
      panel.textContent = `${task.name} · ${r.phase} · 已扫描 ${formatBytes(r.scanned)} / ${formatBytes(r.total)} · 补取 ${formatBytes(r.fetched)} · 修补 ${r.patched} 块${md5Ok ? ' · 全文 MD5 通过' : ''}${errSuffix}`;
      if (!r.busy) break;
      await new Promise(resolve => setTimeout(resolve, 600));
    }
    if (lastReport) {
      const ok = lastReport.ok === true;
      panel.classList?.toggle?.('error', !ok);
      if (ok && lastReport.repaired) showToast(`${task.name} 已原地修复完成`);
      else if (ok) showToast(`${task.name} 完整性校验通过，无需修复`);
      else {
        const errMsg = lastReport.error || lastReport.phase || '修复失败';
        maybeShowTunWarning(errMsg);
        showToast(`${task.name} 校验修复失败：${errMsg}`, true);
      }
      await syncTransfers();
    }
  } catch (e) {
    panel.classList?.add?.('error');
    const errMsg = String(e);
    panel.textContent = `校验修复失败：${errMsg}`;
    maybeShowTunWarning(errMsg);
    showToast(errMsg, true);
  } finally {
    repairBusy = false;
    if (!disposed) renderTransfers();
  }
}

async function startBatchRepair(tasks) {
  if (repairBusy || batchBusy || !connected || !transfers.ready || !tasks.length) return;
  repairBusy = true;
  const panel = $('fastq-repair-status');
  panel.hidden = false;
  panel.classList?.remove?.('error');
  let healthy = 0, repaired = 0, failed = 0;
  renderTransfers();
  try {
    for (let i = 0; i < tasks.length && !disposed; i++) {
      const task = tasks[i];
      panel.textContent = `一键校验修复 (${i + 1}/${tasks.length})：正在校验 ${task.name}…`;
      try {
        await invoke('start_fastq_repair', { key: task.key });
        let lastReport = null;
        while (!disposed) {
          const r = await invoke('fastq_repair_status');
          lastReport = r;
          panel.textContent = `一键校验修复 (${i + 1}/${tasks.length}) · ${task.name} · ${r.phase} · 已扫描 ${formatBytes(r.scanned)} / ${formatBytes(r.total)} · 补取 ${formatBytes(r.fetched)} · 修补 ${r.patched} 块`;
          if (!r.busy) break;
          await new Promise(resolve => setTimeout(resolve, 600));
        }
        if (lastReport?.ok === true) {
          if (lastReport.repaired || lastReport.patched > 0) repaired++;
          else healthy++;
        } else {
          failed++;
          if (lastReport?.error) maybeShowTunWarning(lastReport.error);
        }
      } catch (e) {
        failed++;
        const errMsg = String(e);
        maybeShowTunWarning(errMsg);
        panel.textContent = `一键校验修复 (${i + 1}/${tasks.length}) · ${task.name} 异常：${errMsg}`;
      }
    }
    const summaryText = `一键校验修复完成：共检查 ${tasks.length} 项（健康 ${healthy} · 已修复 ${repaired} · 失败 ${failed}）`;
    panel.classList?.toggle?.('error', failed > 0);
    panel.textContent = summaryText;
    showToast(summaryText, failed > 0);
    await syncTransfers();
  } finally {
    repairBusy = false;
    if (!disposed) renderTransfers();
  }
}

$('history-repair-all')?.addEventListener('click', () => {
  const matched = filteredTasks();
  const selected = matched.filter(t => transferSelection.get(t.key.id) === t.key.generation);
  const scope = (selected.length ? selected : matched).filter(t => t.state === 'completed');
  if (!scope.length) {
    showToast('当前列表没有已完成的下载文件');
    return;
  }
  void startBatchRepair(scope);
});

async function deleteSingleTask(task) {
  if (!task || batchBusy || !connected || !transfers.ready || fault()) return;
  if (!['completed', 'failed', 'cancelled'].includes(task.state)) {
    showToast('仅支持删除已完成、失败或已取消的记录', true);
    return;
  }
  const dialog = $('single-delete-dialog');
  if (!dialog) return;
  if ($('single-delete-name')) $('single-delete-name').textContent = task.name || task.key.id;
  if ($('single-delete-path')) $('single-delete-path').textContent = task.destination ? `保存路径：${task.destination}` : '';
  dialog.returnValue = '';
  const choice = new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true }));
  dialog.showModal();
  const picked = await choice;
  if (!['record', 'files'].includes(picked)) return;
  const epoch = transfers.epoch;
  if (disposed || !transfers.ready || fault()) return;
  batchBusy = true;
  renderTransfers();
  try {
    const keys = [{ ...task.key }];
    if (picked === 'record') {
      await invoke('forget_transfer_history', { epoch, keys });
      reduceTransfers({ type: 'history-forgotten', epoch, keys });
      showToast(`已删除「${task.name}」的记录，本地文件完整保留`);
    } else {
      const report = await invoke('forget_transfer_history_and_files', { epoch, keys });
      reduceTransfers({ type: 'history-forgotten', epoch, keys });
      const deleted = report?.deletedFiles ?? 0;
      const failed = Array.isArray(report?.failedFiles) ? report.failedFiles : [];
      showToast(
        failed.length
          ? `已删除记录，但本地文件删除失败：${failed[0]}`
          : `已删除「${task.name}」的记录${deleted ? '及本地文件' : '（本地文件已不存在）'}`,
        failed.length > 0
      );
    }
  } catch (error) {
    showToast(`删除失败：${String(error)}`, true);
  } finally {
    batchBusy = false;
    if (!disposed) renderTransfers();
  }
}

let contextTaskId = null;
function closeTransferContextMenu() {
  const menu = $('transfer-context-menu');
  if (menu) menu.hidden = true;
  contextTaskId = null;
}

function openTransferContextMenu(task, clientX, clientY) {
  const menu = $('transfer-context-menu');
  if (!menu || !task) return;
  contextTaskId = task.key.id;
  const reqUrl = requests.get(`${transfers.epoch}:${task.key.id}`)?.url || '';
  const copyUrlBtn = menu.querySelector('[data-ctx-action="copy-url"]');
  if (copyUrlBtn) copyUrlBtn.disabled = !reqUrl;
  const copyPathBtn = menu.querySelector('[data-ctx-action="copy-path"]');
  if (copyPathBtn) copyPathBtn.disabled = !task.destination;
  const repairBtn = menu.querySelector('[data-ctx-action="repair"]');
  if (repairBtn) {
    repairBtn.hidden = task.state !== 'completed';
    repairBtn.disabled = !connected || !transfers.ready || repairBusy;
  }
  const delBtn = menu.querySelector('[data-ctx-action="delete-one"]');
  if (delBtn) {
    const isTerminal = ['completed', 'failed', 'cancelled'].includes(task.state);
    delBtn.hidden = !isTerminal;
    delBtn.disabled = !connected || !transfers.ready || batchBusy || !isTerminal;
  }
  menu.hidden = false;
  const mw = menu.offsetWidth || 184;
  const mh = menu.offsetHeight || 190;
  const x = Math.max(8, Math.min(clientX, (window.innerWidth || 1000) - mw - 8));
  const y = Math.max(8, Math.min(clientY, (window.innerHeight || 700) - mh - 8));
  if (menu.style) {
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
  }
}

$('transfer-list')?.addEventListener('contextmenu', event => {
  const row = event.target?.closest?.('[data-task]');
  if (!row) return;
  const task = transfers.tasks.get(row.dataset.task);
  if (!task) return;
  event.preventDefault();
  openTransferContextMenu(task, event.clientX, event.clientY);
});

$('transfer-context-menu')?.addEventListener('click', async event => {
  const btn = event.target?.closest?.('[data-ctx-action]');
  if (!btn || btn.disabled) return;
  const id = contextTaskId;
  closeTransferContextMenu();
  const task = id ? transfers.tasks.get(id) : null;
  if (!task) return;
  const act = btn.dataset.ctxAction;
  if (act === 'copy-url') {
    const reqUrl = requests.get(`${transfers.epoch}:${task.key.id}`)?.url || '';
    if (!reqUrl) { showToast('此历史任务未保留内存下载链接', true); return; }
    try { await navigator.clipboard.writeText(reqUrl); showToast('已复制下载链接'); }
    catch { showToast('复制失败，请检查剪贴板权限', true); }
  } else if (act === 'copy-path') {
    if (!task.destination) return;
    try { await navigator.clipboard.writeText(task.destination); showToast('已复制保存路径'); }
    catch { showToast('复制失败，请检查剪贴板权限', true); }
  } else if (act === 'folder') {
    void control(task.key.id, 'folder');
  } else if (act === 'repair') {
    void control(task.key.id, 'repair');
  } else if (act === 'delete-one') {
    void deleteSingleTask(task);
  }
});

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
  if (action === 'deleteone') {
    await deleteSingleTask(task);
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
    const curGen = transfers.tasks.get(id)?.key.generation;
    if (epoch !== transfers.epoch) return;
    if (action === 'retry') {
      if (curGen !== key.generation && curGen !== snapshot?.key?.generation) return;
    } else if (curGen !== key.generation) {
      return;
    }
    if (snapshot) absorb(snapshot);
    await refreshSummary();
    return true;
  } catch (error) {
    if (epoch === transfers.epoch && transfers.tasks.get(id)?.key.generation === key.generation) {
      const errStr = String(error);
      maybeShowTunWarning(errStr);
      announce(`操作失败：${errStr}`, true);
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
guidedToggle?.addEventListener('click', () => {
  void openRealExtractionBrowser();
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
      const cfg = SOURCE_EXAMPLE_MENUS[source];
      const hasMenu = Boolean(cfg && (Array.isArray(cfg.regions) || (Array.isArray(cfg) && cfg.length > 1)));
      $('fill-example').textContent = hasMenu
        ? `填入示例：${ex} ▾`
        : `填入示例：${ex.length > 26 ? ex.slice(0, 24) + '…' : ex}`;
    }
    initSourceExampleMenu(source);
    if (source === 'ebi') queryFormat = 'fastq';
    else if (source === 'accession' || source === 'raw') queryFormat = 'sra';
    syncFormatButtons();
    resetResults();
    renderQuery();
  });
}

function initSourceExampleMenu(source = query.source) {
  const wrap = $('fill-example-wrap');
  const menu = $('fill-example-menu');
  if (!wrap || !menu || typeof menu.appendChild !== 'function' || typeof document.createElement !== 'function') return;
  const cfg = SOURCE_EXAMPLE_MENUS[source];
  const isHierarchical = Boolean(cfg && Array.isArray(cfg.regions));
  const list = Array.isArray(cfg) ? cfg : [];
  const hasMenu = isHierarchical || list.length > 1;
  wrap.classList?.toggle?.('has-menu', hasMenu);
  menu.classList?.toggle?.('is-hierarchical', isHierarchical);
  const head = menu.querySelector?.('.example-picker-head');
  if (typeof menu.replaceChildren === 'function') menu.replaceChildren();
  if (head) menu.appendChild(head);
  const makeItemBtn = item => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `example-picker-item${item.level === 1 ? ' level-1' : ' level-0'}`;
    btn.setAttribute('role', 'menuitem');
    const branch = item.level === 1 ? '<span class="example-branch" aria-hidden="true">└</span>' : '';
    const tagCls = item.tagClass ? ` ${item.tagClass}` : '';
    btn.innerHTML = `<span class="example-picker-left">${branch}<span class="example-picker-tag${tagCls}">${escape(item.tag)}</span><span class="example-picker-code">${escape(item.id)}</span></span><span class="example-picker-desc">${escape(item.desc)}</span>`;
    btn.addEventListener('click', () => {
      $('query-input').value = item.id;
      invalidateQuery();
      $('query-input').focus();
    });
    return btn;
  };
  if (isHierarchical) {
    for (const region of cfg.regions) {
      const box = document.createElement('div');
      box.className = 'example-region';
      const title = document.createElement('div');
      title.className = 'example-region-title';
      title.textContent = region.title;
      box.appendChild(title);
      for (const grp of region.groups || []) {
        if (grp.sub) {
          const sub = document.createElement('div');
          sub.className = 'example-subregion';
          sub.textContent = grp.sub;
          box.appendChild(sub);
        }
        for (const item of grp.items || []) box.appendChild(makeItemBtn(item));
      }
      menu.appendChild(box);
    }
    return;
  }
  for (const item of list) {
    menu.appendChild(makeItemBtn(item));
  }
}
initSourceExampleMenu('accession');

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
    if (projectTable) {
      renderCandidates();
      const generation = query.generation;
      setTimeout(() => { if (generation === query.generation) void probeProjectFirstRow(generation); }, 0);
    } else if (candidates.length) {
      applyFormatSelection(candidates);
      renderCandidates();
    }
  });
}

for (const btn of document.querySelectorAll('[data-result-select]')) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.resultSelect;
    if (projectTable) {
      const start = (resultPage - 1) * RUN_PAGE_SIZE;
      const pageRuns = projectTable.runs.slice(start, start + RUN_PAGE_SIZE);
      if (mode === 'none') {
        projectTable.selectedRuns.clear();
      } else if (mode === 'all') {
        for (const r of projectTable.runs) projectTable.selectedRuns.add(r);
      } else if (mode === 'page') {
        for (const r of pageRuns) projectTable.selectedRuns.add(r);
      } else if (mode === 'invert') {
        for (const r of projectTable.runs) {
          if (projectTable.selectedRuns.has(r)) projectTable.selectedRuns.delete(r);
          else projectTable.selectedRuns.add(r);
        }
      }
      renderCandidates();
      return;
    }
    const scope = mode === 'page' || mode === 'invert' ? resultSlice() : visibleCandidates();
    if (mode === 'none') {
      for (const d of candidates) d.selected = false;
    } else if (mode === 'invert') {
      for (const d of scope) d.selected = selectable(d) && !d.selected;
    } else {
      applyFormatSelection(scope);
    }
    renderCandidates();
  });
}

let renderCandidatesRaf = 0;
function scheduleRenderCandidates() {
  if (typeof requestAnimationFrame !== 'function') {
    renderCandidates();
    return;
  }
  if (renderCandidatesRaf) return;
  renderCandidatesRaf = requestAnimationFrame(() => {
    renderCandidatesRaf = 0;
    renderCandidates();
  });
}

async function probeProjectCell(run, colId, generation = query.generation, serial = measureSerial) {
  if (!projectTable || generation !== query.generation) return null;
  const fmt = projectTableFormat();
  const key = projectCellKey(run, colId, fmt);
  projectTable.cells.set(key, { state: 'checking' });
  scheduleRenderCandidates();
  try {
    const projectAccession = projectTable.accession && !projectTable.accession.includes('/') ? projectTable.accession : null;
    const res = await invoke('check_run_source', { run, sourceCol: colId, formatMode: fmt, projectAccession });
    if (!projectTable || generation !== query.generation || serial !== measureSerial) return null;
    projectTable.cells.set(key, {
      state: res?.state || 'error',
      latencyMs: res?.latencyMs ?? null,
      totalSize: res?.totalSize ?? null,
      files: Array.isArray(res?.files) ? res.files : [],
      reason: res?.reason || null,
      stopQuery: Boolean(res?.stopQuery)
    });
    if (res?.stopQuery) projectTable.colStopped.add(colId);
    scheduleRenderCandidates();
    return res;
  } catch (error) {
    if (!projectTable || generation !== query.generation || serial !== measureSerial) return null;
    projectTable.cells.set(key, { state: 'error', reason: String(error) });
    scheduleRenderCandidates();
    return null;
  }
}

function updateProjectStatusLine(fmt = projectTableFormat()) {
  if (!projectTable) return;
  const rec = computeRecommendedColumn(fmt);
  const firstRun = projectTable.runs[0];
  const unitLabel = projectTable.kind === 'hra' ? 'HRR' : projectTable.kind === 'cra' ? 'CRR' : 'Run';
  let text;
  if (rec) {
    const c = getProjectCell(firstRun, rec, fmt);
    const lat = c.latencyMs != null ? ` ${c.latencyMs} ms` : '';
    const colName = projectTableColLabel(rec);
    text = projectTable.runs.length > 1
      ? `${projectTable.accession} · 推荐 ${colName}（首行响应${lat}）；点击列底「全部校验」才检查其他 ${unitLabel}。`
      : `${projectTable.accession} · 推荐 ${colName}（响应${lat}）；点击列底「加入队列」即可下载。`;
    query = { ...query, message: text, error: false };
    message('query-status', text, false);
  } else {
    text = `${projectTable.accession} · 当前格式首行暂未发现可用源，可切换格式或点击单元格重试。`;
    query = { ...query, message: text, error: true };
    message('query-status', text, true);
  }
}

async function probeProjectFirstRow(generation) {
  if (!projectTable || !projectTable.runs.length || generation !== query.generation) return;
  const fmt = projectTableFormat();
  const firstRun = projectTable.runs[0];
  const cols = projectTableColumns(projectTable, fmt).filter(colId => {
    const c = getProjectCell(firstRun, colId, fmt);
    return c.state === 'pending';
  });
  if (!cols.length) {
    updateProjectStatusLine(fmt);
    return;
  }
  const serial = ++measureSerial;
  measuring = true;
  const probingMsg = `${projectTable.accession} · 正在并行探测首行 ${firstRun}（${cols.map(c => projectTableColLabel(c)).join(' / ')}）…`;
  query = { ...query, message: probingMsg, error: false };
  message('query-status', probingMsg, false);
  renderCandidates();
  try {
    await Promise.all(cols.map(colId => probeProjectCell(firstRun, colId, generation, serial)));
    if (!projectTable || generation !== query.generation || serial !== measureSerial) return;
    updateProjectStatusLine(fmt);
  } finally {
    if (generation === query.generation && serial === measureSerial) {
      measuring = false;
      renderCandidates();
    }
  }
}

async function probeProjectColumn(colId, explicitRuns = null) {
  if (!projectTable || measuring || query.busy || followupBusy) return;
  const fmt = projectTableFormat();
  const colName = projectTableColLabel(colId);
  const unitLabel = projectTable.kind === 'hra' ? 'HRR' : projectTable.kind === 'cra' ? 'CRR' : 'Run';
  const generation = query.generation;
  const serial = ++measureSerial;
  const current = () => Boolean(projectTable) && generation === query.generation && serial === measureSerial;
  const targets = Array.isArray(explicitRuns)
    ? explicitRuns.slice()
    : projectTable.runs.filter(run => {
        const st = getProjectCell(run, colId, fmt).state;
        return st === 'pending' || st === 'error' || st === 'stopped';
      });
  if (!targets.length) {
    message('query-status', `${colName} 整列已完成核验，可直接点击列底「加入队列」。`);
    return;
  }
  projectTable.colStopped.delete(colId);
  measuring = true;
  projectTable.colBusy.add(colId);
  let doneCount = 0;
  projectTable.colProgress.set(colId, { done: 0, total: targets.length });
  renderCandidates();
  // High-concurrency verification: Pro routes every probe through multi-node round-robin proxy + ENA batch prefetch.
  const workers = colId === 'cncb' ? 4 : colId === 'ena' ? 16 : 20;
  let nextIdx = 0;
  let stopped = false;
  try {
    await Promise.all(Array.from({ length: Math.min(workers, targets.length) }, async () => {
      while (current() && !stopped) {
        const idx = nextIdx++;
        if (idx >= targets.length) break;
        const run = targets[idx];
        message('query-status', `${projectTable.accession} · 正在校验 ${colName}（${doneCount + 1}/${targets.length}）· ${run}…`);
        const res = await probeProjectCell(run, colId, generation, serial);
        doneCount++;
        if (current()) {
          projectTable.colProgress.set(colId, { done: doneCount, total: targets.length });
        }
        if (res?.stopQuery) {
          stopped = true;
          break;
        }
      }
    }));
    if (!current()) return;
    let availCount = 0;
    for (const run of projectTable.runs) {
      if (getProjectCell(run, colId, fmt).state === 'available') availCount++;
    }
    const doneMsg = stopped
      ? `${colName} 触发上游访问限制，已停止后续探测（当前可用 ${availCount}/${projectTable.runs.length}）。`
      : `${projectTable.accession} · ${colName} 全列校验完成：${availCount} / ${projectTable.runs.length} 个 ${unitLabel} 可用。`;
    query = { ...query, message: doneMsg, error: stopped };
    message('query-status', doneMsg, stopped);
  } catch (error) {
    if (current()) message('query-status', String(error), true);
  } finally {
    if (current()) {
      projectTable.colBusy.delete(colId);
      projectTable.colProgress.delete(colId);
      measuring = false;
      renderCandidates();
    }
  }
}

async function probeOneCandidateSource(d, s, generation, current) {
  const wasOfficialConfirmed = s.pending === false && s.available === true && Boolean(d.md5);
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
  if (!current()) return { stopped: false, available: false };
  const ms = Math.max(1, Math.round(performance.now() - t0));
  const terminalRefusal = Boolean(res?.stopQuery) || [401, 403].includes(Number(res?.httpStatus));
  const ok = Boolean(res?.available);
  s.pending = false;
  if (ok) {
    s.available = true;
    s.probeError = null;
    s.httpStatus = res?.httpStatus ?? 200;
    s.headerVerified = true;
    s.latencyMs = ms;
  } else if (wasOfficialConfirmed && !terminalRefusal) {
    // Preserve official md5sum.txt / exportExcelFile confirmation when an optional HEAD
    // size probe hits a transient CNCB burst throttle or proxy timeout.
    s.available = true;
    s.probeError = null;
    s.latencyMs = null;
  } else {
    s.available = false;
    s.probeError = res?.error || null;
    s.httpStatus = res?.httpStatus ?? null;
    s.headerVerified = false;
    s.latencyMs = null;
    if (d.sources[d.sourceIndex] === s) {
      const altIdx = d.sources.findIndex(other => other !== s && httpUrl(other.url) && !(other.pending === false && other.available === false));
      if (altIdx >= 0) d.sourceIndex = altIdx;
      else d.selected = false;
    }
  }
  const observed = res?.observedSize ?? res?.size;
  if (observed != null) {
    s.observedSize = observed;
    if (d.size == null) d.size = observed;
  }
  renderCandidates();
  return { stopped: Boolean(res?.stopQuery), available: s.available, latencyMs: ms };
}

async function probeCandidateFirstRow(generation) {
  const rows = groupedCandidateRows();
  if (!rows.length || generation !== query.generation || measuring) return;
  const firstRow = rows[0];
  const targets = [];
  for (const d of firstRow.items) {
    for (const s of d.sources || []) {
      const needProbe = s.pending !== false || (s.available && (s.observedSize ?? d.size) == null);
      if (needProbe && httpUrl(s.url)) targets.push({ d, s });
    }
  }
  if (!targets.length) return;
  const serial = ++measureSerial;
  const current = () => serial === measureSerial && generation === query.generation;
  measuring = true;
  message('result-probe-status', `正在快速探测首行 ${firstRow.key}…`);
  renderCandidates();
  try {
    const results = await Promise.all(targets.map(({ d, s }) => probeOneCandidateSource(d, s, generation, current)));
    if (!current()) return;
    const ok = results.find(r => r.available);
    if (ok) {
      message('result-probe-status', `首行可用（${ok.latencyMs} ms）；点击列顶「校验全部」可核验全部 ${rows.length} 行精确大小。`);
    } else {
      message('result-probe-status', '首行暂不可用，可查看状态或点击「校验全部」核验其余项。', true);
    }
  } finally {
    if (current()) {
      measuring = false;
      renderCandidates();
    }
  }
}

async function probeColumn(colId) {
  if (measuring || query.busy || followupBusy) return;
  const serial = ++measureSerial, generation = query.generation;
  const current = () => serial === measureSerial && generation === query.generation;
  const allRows = groupedCandidateRows();
  const targets = [];
  for (const row of allRows) {
    for (const d of row.items) {
      (d.sources || []).forEach((s, idx) => {
        const fullyVerified = s.pending === false && s.available === true && (s.observedSize ?? d.size) != null;
        if (sourceColumnId(s) === colId && httpUrl(s.url) && !fullyVerified) {
          targets.push({ d, s, idx });
        }
      });
    }
  }
  if (!targets.length) {
    message('result-probe-status', `${COLUMN_LABELS[colId] || colId} 全列均已核验可用。`);
    return;
  }
  // Lazy official MD5 fetch for HRA projects only when full-column verify starts and MD5 is missing.
  const hraAcc = candidates.find(d => /^HRA\d+$/i.test(d.accession || '') && !d.md5)?.accession;
  if (hraAcc && hraMd5LoadedFor !== hraAcc) {
    hraMd5LoadedFor = hraAcc;
    void invoke('fetch_hra_md5', { accession: hraAcc }).then(map => {
      if (!map || generation !== query.generation) return;
      for (const d of candidates) {
        const key = `${d.run}/${d.filename}`;
        if (!d.md5 && map[key]) d.md5 = map[key];
      }
      renderCandidates();
    }).catch(() => { /* optional official md5 enrichment */ });
  }
  measuring = true;
  renderCandidates();
  let nextIdx = 0;
  let stopped = false;
  // CNCB download host burst-throttles concurrent HEAD probes; verify CNCB serially with pacing.
  const workerCount = colId === 'cncb' ? 1 : Math.min(4, targets.length);
  try {
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (current() && !stopped) {
        const idx = nextIdx++;
        if (idx >= targets.length) break;
        const { d, s } = targets[idx];
        message('result-probe-status', `正在${workerCount === 1 ? '串行' : '并发'}校验 ${COLUMN_LABELS[colId] || colId}（${idx + 1}/${targets.length}）· ${d.filename}…`);
        const outcome = await probeOneCandidateSource(d, s, generation, current);
        if (outcome.stopped) {
          stopped = true;
          break;
        }
        if (colId === 'cncb' && idx + 1 < targets.length && current()) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
    }));
    if (!current()) return;
    let totalCol = 0, okTotal = 0;
    for (const row of allRows) {
      for (const d of row.items) {
        for (const s of d.sources || []) {
          if (sourceColumnId(s) === colId) {
            totalCol++;
            if (s.pending === false && s.available) okTotal++;
          }
        }
      }
    }
    if (stopped) {
      message('result-probe-status', `${COLUMN_LABELS[colId] || colId} 触发源站限制，已停止后续探测（可用 ${okTotal}/${totalCol}）。`, true);
    } else {
      message('result-probe-status', `${COLUMN_LABELS[colId] || colId} 全列校验完成：${okTotal} / ${totalCol} 项可用。`);
    }
  } catch (error) {
    if (current()) message('result-probe-status', String(error), true);
  } finally {
    if (current()) { measuring = false; renderCandidates(); }
  }
}

$('hub-result-rows')?.addEventListener('change', e => {
  const ptRun = e.target.dataset.ptRowCheck;
  if (ptRun !== undefined && projectTable) {
    if (e.target.checked) projectTable.selectedRuns.add(ptRun);
    else projectTable.selectedRuns.delete(ptRun);
    renderCandidates();
    return;
  }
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
  const ptColProbe = e.target.closest('[data-pt-col-probe]');
  if (ptColProbe && !ptColProbe.disabled) {
    void probeProjectColumn(ptColProbe.dataset.ptColProbe);
    return;
  }
  const ptColRetry = e.target.closest('[data-pt-col-retry]');
  if (ptColRetry && !ptColRetry.disabled && projectTable) {
    const colId = ptColRetry.dataset.ptColRetry;
    const fmt = projectTableFormat();
    const retryRuns = projectTable.runs.filter(run => {
      const st = getProjectCell(run, colId, fmt).state;
      return st === 'error' || st === 'stopped';
    });
    void probeProjectColumn(colId, retryRuns);
    return;
  }
  const ptColAdopt = e.target.closest('[data-pt-col-adopt]');
  if (ptColAdopt && !ptColAdopt.disabled) {
    const colId = ptColAdopt.dataset.ptColAdopt;
    const built = buildProjectColumnDrafts(colId);
    const fresh = adopt(drafts, built);
    drafts.push(...fresh);
    message('submit-status', `已从 ${COLUMN_LABELS[colId] || colId} 加入 ${fresh.length} 个文件到下载队列。`);
    showToast(`已加入 ${fresh.length} 个文件到队列`);
    renderDrafts();
    return;
  }
  const ptCellProbe = e.target.closest('[data-pt-cell-probe]');
  if (ptCellProbe && !ptCellProbe.disabled && projectTable) {
    const run = ptCellProbe.dataset.ptCellProbe;
    const colId = ptCellProbe.dataset.ptCol;
    const fmt = projectTableFormat();
    if (projectTable.colBusy.has(colId)) return;
    if (getProjectCell(run, colId, fmt).state === 'checking') return;
    if (measuring && ptSingleProbeCount === 0) return;
    if (ptSingleProbeCount === 0) {
      ptSingleProbeSerial = ++measureSerial;
    }
    const serial = ptSingleProbeSerial;
    const generation = query.generation;
    ptSingleProbeCount++;
    measuring = true;
    void probeProjectCell(run, colId, generation, serial).finally(() => {
      if (serial === ptSingleProbeSerial) {
        ptSingleProbeCount = Math.max(0, ptSingleProbeCount - 1);
        if (ptSingleProbeCount === 0 && serial === measureSerial) {
          measuring = false;
          if (projectTable && generation === query.generation) updateProjectStatusLine(projectTableFormat());
        }
        renderCandidates();
      }
    });
    return;
  }
  const ptCellToggle = e.target.closest('[data-pt-cell-toggle]');
  if (ptCellToggle && projectTable) {
    if (window.getSelection?.()?.toString()) return;
    const run = ptCellToggle.dataset.ptCellToggle;
    if (projectTable.selectedRuns.has(run)) projectTable.selectedRuns.delete(run);
    else projectTable.selectedRuns.add(run);
    renderCandidates();
    return;
  }
  const ptIdCell = e.target.closest('td[data-pt-id-toggle]');
  if (ptIdCell && projectTable && !e.target.closest('label, input')) {
    if (window.getSelection?.()?.toString()) return;
    const run = ptIdCell.dataset.ptIdToggle;
    if (projectTable.selectedRuns.has(run)) projectTable.selectedRuns.delete(run);
    else projectTable.selectedRuns.add(run);
    renderCandidates();
    return;
  }
  const rowIdCell = e.target.closest('td[data-row-id-toggle]');
  if (rowIdCell && !projectTable && !e.target.closest('label, input')) {
    if (window.getSelection?.()?.toString()) return;
    const row = groupedCandidateRows().find(r => r.key === rowIdCell.dataset.rowIdToggle);
    if (row) {
      const next = !row.items.some(d => d.selected);
      for (const d of row.items) d.selected = next && selectable(d);
      renderCandidates();
    }
    return;
  }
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
    if (window.getSelection?.()?.toString()) return;
    const d = candidates.find(x => x.id === pickBtn.dataset.pickItem);
    const idx = Number(pickBtn.dataset.pickSource);
    const s = d && Number.isInteger(idx) ? d.sources[idx] : null;
    if (!d || !s || s.checking) return;
    if (s.pending === false && s.available === true) {
      const wasSameActive = d.selected && d.sourceIndex === idx;
      d.sourceIndex = idx;
      d.selected = wasSameActive ? false : selectable(d);
      renderCandidates();
      return;
    }
    if (!httpUrl(s.url)) return;
    if (measuring && ptSingleProbeCount === 0) return;
    if (ptSingleProbeCount === 0) {
      ptSingleProbeSerial = ++measureSerial;
    }
    const serial = ptSingleProbeSerial;
    const generation = query.generation;
    const current = () => serial === measureSerial && generation === query.generation;
    ptSingleProbeCount++;
    measuring = true;
    s.checking = true;
    renderCandidates();
    void probeOneCandidateSource(d, s, generation, current).finally(() => {
      s.checking = false;
      if (serial === ptSingleProbeSerial) {
        ptSingleProbeCount = Math.max(0, ptSingleProbeCount - 1);
        if (ptSingleProbeCount === 0 && serial === measureSerial) measuring = false;
      }
      renderCandidates();
    });
  }
});

$('result-stop')?.addEventListener('click', () => {
  stopMeasurements();
  renderCandidates();
  message('result-probe-status', '已停止核验。');
});
$('pt-stop')?.addEventListener('click', () => {
  stopMeasurements();
  renderCandidates();
  message('query-status', '已停止核验；已完成结果已保留。');
});
$('pt-reset-cols')?.addEventListener('click', () => {
  ptColWidths.clear();
  renderCandidates();
});
$('hub-result-rows')?.addEventListener('mousedown', e => {
  const handle = e.target?.closest?.('.col-resizer');
  if (!handle) return;
  const th = handle.closest('th');
  const table = handle.closest('table');
  if (!th || !table) return;
  e.preventDefault();
  e.stopPropagation();
  const idx = Number(handle.dataset.colResize);
  const colKey = th.dataset.colKey || `col:${idx}`;
  const cols = [...table.querySelectorAll('colgroup col')];
  const col = cols[idx];
  if (!col) return;
  const startX = e.clientX;
  const startW = th.getBoundingClientRect().width;
  const minW = idx === 0 ? 110 : 150;
  handle.classList?.add?.('is-resizing');
  document.body?.classList?.add?.('is-col-resizing');
  const onMove = ev => {
    const nextW = Math.max(minW, Math.round(startW + (ev.clientX - startX)));
    col.style.width = `${nextW}px`;
    ptColWidths.set(colKey, nextW);
  };
  const onUp = () => {
    handle.classList?.remove?.('is-resizing');
    document.body?.classList?.remove?.('is-col-resizing');
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
});
$('hub-result-rows')?.addEventListener('dblclick', e => {
  const handle = e.target?.closest?.('.col-resizer');
  if (!handle) return;
  const th = handle.closest('th');
  const colKey = th?.dataset?.colKey;
  if (colKey) ptColWidths.delete(colKey);
  else ptColWidths.clear();
  renderCandidates();
});
$('pt-prev')?.addEventListener('click', () => { resultPage--; renderCandidates(); });
$('pt-next')?.addEventListener('click', () => { resultPage++; renderCandidates(); });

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
  if (projectTable) {
    const col = preferredProjectColumn();
    if (!col) return;
    const built = buildProjectColumnDrafts(col);
    const fresh = adopt(drafts, built);
    drafts.push(...fresh);
    message('submit-status', `已将 ${COLUMN_LABELS[col] || col} 的 ${fresh.length} 个文件加入待下载队列。`);
    showToast(`已加入 ${fresh.length} 个文件到队列`);
    renderDrafts();
    return;
  }
  const fresh = adopt(drafts, visibleCandidates());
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
$('query-input')?.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!$('query-button')?.disabled) {
    void runQuery(event);
  }
});

const onExternalLinkClick = event => {
  if (!event.target?.closest?.('#transfer-context-menu')) closeTransferContextMenu();
  const anchor = event.target?.closest?.('a[data-external-url]');
  if (!anchor) return;
  event.preventDefault();
  const url = anchor.getAttribute('data-external-url') || anchor.getAttribute('href') || '';
  if (!httpUrl(url)) return;
  void invoke('open_external_url', { url }).catch(error => {
    showToast(`无法打开浏览器：${error}`, true);
  });
};
document.addEventListener('click', onExternalLinkClick);

$('query-form')?.addEventListener('submit', e => runQuery(e, 'files'));
$('query-project-button')?.addEventListener('click', e => runQuery(e, 'project'));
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
$('transfer-first')?.addEventListener('click', () => { transferPage = 1; renderTransfers(); });
$('transfer-prev')?.addEventListener('click', () => { transferPage = Math.max(1, transferPage - 1); renderTransfers(); });
$('transfer-next')?.addEventListener('click', () => { transferPage++; renderTransfers(); });
$('transfer-last')?.addEventListener('click', () => {
  transferPage = Math.max(1, Math.ceil(filteredTasks().length / PAGE_SIZE));
  renderTransfers();
});
const jumpTransferPage = () => {
  const inp = $('transfer-jump-input');
  if (!inp) return;
  const pages = Math.max(1, Math.ceil(filteredTasks().length / PAGE_SIZE));
  const raw = Math.trunc(Number(inp.value));
  if (!Number.isFinite(raw) || raw < 1) return;
  transferPage = Math.max(1, Math.min(raw, pages));
  inp.value = '';
  renderTransfers();
};
$('transfer-jump-go')?.addEventListener('click', jumpTransferPage);
$('transfer-jump-input')?.addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); jumpTransferPage(); }
});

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

for (const id of ['history-md5', 'history-cancel', 'history-forget', 'history-forget-files']) {
  $(id)?.addEventListener('click', async () => {
    if ($(id).disabled || disposed || batchBusy || !transfers.ready || fault()) return;
    const epoch = transfers.epoch, matched = filteredTasks();
    const selected = matched.filter(t => transferSelection.get(t.key.id) === t.key.generation);
    let pool = selected.length ? selected : matched;
    if (id === 'history-md5') {
      const unverified = pool.filter(t => !t.md5_verified);
      if (unverified.length) pool = unverified;
    }
    const targets = pool.map(t => ({ key: { ...t.key }, name: t.name, destination: t.destination || '' }));
    if (!targets.length) return;
    const result = $('transfer-batch-result');
    batchBusy = true;
    try {
      renderTransfers();
      if (id !== 'history-md5') {
        const dialog = $('history-confirm');
        dialog.returnValue = '';
        const titleEl = $('history-confirm-title');
        const filesEl = $('history-confirm-files');
        const applyBtn = $('history-confirm-apply');
        if (titleEl) {
          titleEl.textContent = id === 'history-forget-files'
            ? '确认永久删除记录和本地文件'
            : id === 'history-forget'
              ? '确认清空记录'
              : '确认取消任务';
        }
        if (applyBtn) {
          applyBtn.textContent = id === 'history-forget-files' ? '确认永久删除' : '确认执行';
        }
        $('history-confirm-text').textContent = id === 'history-forget-files'
          ? `确认清空这 ${targets.length} 条记录，并永久删除对应的本地已下载文件与临时断点文件吗？此操作不可恢复。`
          : id === 'history-forget'
            ? `确认清空这 ${targets.length} 条传输历史记录吗？您已下载到本地磁盘的文件将完整保留。`
            : `确认取消这 ${targets.length} 项正在进行的下载任务吗？`;
        if (filesEl) {
          if (id === 'history-forget-files') {
            const paths = targets.map(t => t.destination || t.name).filter(Boolean);
            const preview = paths.slice(0, 6);
            filesEl.innerHTML = preview.map(p => `<li>${escape(p)}</li>`).join('')
              + (paths.length > 6 ? `<li>…以及其余 ${paths.length - 6} 个文件</li>` : '');
            filesEl.hidden = paths.length === 0;
          } else {
            filesEl.hidden = true;
            filesEl.innerHTML = '';
          }
        }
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
      if (id === 'history-forget-files') {
        const keys = targets.map(t => t.key);
        const report = await invoke('forget_transfer_history_and_files', { epoch, keys });
        reduceTransfers({ type: 'history-forgotten', epoch, keys });
        const removed = report?.removedRecords ?? keys.length;
        const deleted = report?.deletedFiles ?? 0;
        const missing = report?.missingFiles ?? 0;
        const failed = Array.isArray(report?.failedFiles) ? report.failedFiles : [];
        result.textContent = `已清空 ${removed} 条记录，永久删除 ${deleted} 个本地文件${missing ? `（${missing} 个已不存在）` : ''}${failed.length ? `，删除失败 ${failed.length} 个：${failed.slice(0, 2).join('；')}` : '。'}`;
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

$('retry-persistence')?.addEventListener('click', retryPersistence);
$('theme-toggle')?.addEventListener('click', toggleTheme);
$('sidebar-toggle')?.addEventListener('click', () => document.body.classList.toggle('sidebar-collapsed'));
const onProKeydown = event => {
  if (event.key === 'Escape') {
    closeTransferContextMenu();
    if ($('support-qr-lightbox') && !$('support-qr-lightbox').hidden) {
      $('support-qr-lightbox').hidden = true;
      return;
    }
  }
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
$('settings-concurrency')?.addEventListener('change', () => {
  const sel = $('settings-concurrency');
  const custom = $('settings-concurrency-custom');
  if (sel.value === 'custom') {
    if (custom) {
      custom.hidden = false;
      const cur = Number(preferences.state.draft.maxConcurrentFiles ?? 5);
      const next = cur > 5 && cur <= 32 ? cur : Math.max(1, Math.min(32, Math.trunc(Number(custom.value)) || 8));
      custom.value = String(next);
      custom.focus();
      preferences.edit({ maxConcurrentFiles: next });
    }
  } else {
    if (custom) custom.hidden = true;
    preferences.edit({ maxConcurrentFiles: Number(sel.value) });
  }
});
$('settings-concurrency-custom')?.addEventListener('change', () => {
  const custom = $('settings-concurrency-custom');
  if (!custom) return;
  const n = Math.max(1, Math.min(32, Math.trunc(Number(custom.value)) || 5));
  custom.value = String(n);
  preferences.edit({ maxConcurrentFiles: n });
});
$('support-qr-trigger')?.addEventListener('click', () => {
  const lb = $('support-qr-lightbox');
  if (lb) lb.hidden = false;
});
$('support-qr-lightbox')?.addEventListener('click', e => {
  if (e.target === $('support-qr-lightbox')) $('support-qr-lightbox').hidden = true;
});
$('settings-md5')?.addEventListener('change', () => preferences.edit({ verifyMd5Default: $('settings-md5').checked }));
$('settings-staging-enabled')?.addEventListener('change', () => {
  const enabled = $('settings-staging-enabled').checked;
  if ($('settings-staging-wrap')) $('settings-staging-wrap').hidden = !enabled;
  preferences.edit({ stagingEnabled: enabled });
});
$('settings-choose-staging')?.addEventListener('click', async () => {
  try {
    const dir = await invoke('choose_download_directory');
    if (dir) {
      preferences.edit({ stagingDir: dir, stagingEnabled: true });
      void refreshSettingsStagingHint(dir);
    }
  } catch (error) {
    showToast(String(error), true);
  }
});
$('settings-clear-staging')?.addEventListener('click', () => {
  preferences.edit({ stagingDir: null, stagingEnabled: false });
  void refreshSettingsStagingHint('');
});
$('settings-staging-reset-dismissed')?.addEventListener('click', async () => {
  const saved = await preferences.savePatch({ dismissedStagingVolumes: [] });
  if (saved) showToast('已恢复所有外置硬盘的中转站自动提醒');
});
$('settings-logging')?.addEventListener('change', async () => {
  const checked = $('settings-logging').checked;
  const saved = await preferences.savePatch({ loggingEnabled: checked });
  if (saved) {
    showToast(checked ? '已开启详细下载诊断日志' : '已关闭详细下载诊断日志');
    if (!checked) {
      try {
        const logs = await invoke('get_logs_list');
        if (Array.isArray(logs) && logs.length > 0 && confirm('检测到您刚刚关闭了诊断日志。是否打开日志管理器查看并一键上传刚刚捕获的错误日志？')) {
          void openLogManagerDialog();
        }
      } catch { /* ignore */ }
    }
  }
});
$('settings-preview-channel')?.addEventListener('change', async () => {
  const checked = $('settings-preview-channel').checked;
  const saved = await preferences.savePatch({ previewChannelEnabled: checked });
  if (saved) {
    showToast(checked ? '已开启高级模式（将同时检查预览版更新）' : '已切换回仅接收正式稳定版更新');
  }
});
$('settings-reset-all')?.addEventListener('click', async () => {
  if (!confirm('确定要重置本地所有配置并退出登录吗？\n\n您的本地偏好设置与登录凭据将被清除，已下载的数据文件和历史记录不会被删除。')) return;
  try {
    const snap = await invoke('reset_local_settings');
    preferences.applyReset(snap);
    account = newAccount();
    acceleration.ready = false;
    renderAccount();
    await refreshAcceleration();
    showToast('已重置本地所有配置并退出登录');
  } catch (error) {
    showToast(`重置失败：${String(error)}`, true);
  }
});

// ---- 诊断日志管理与一键上传弹窗 ----
let localLogs = [];
const checkedLogNames = new Set();
let selectedLogName = '';
let uploadingLogs = false;

function renderLogList() {
  const body = $('log-list-body');
  if (!body) return;
  if (!localLogs.length) {
    body.innerHTML = '<div style="padding:1rem;text-align:center;color:var(--muted);">暂无捕获的下载诊断日志（请先开启上方诊断日志开关并复现问题）</div>';
    return;
  }
  body.innerHTML = localLogs.map(log => {
    const dt = log.time ? new Date(log.time).toLocaleString() : '';
    const checked = checkedLogNames.has(log.name) ? 'checked' : '';
    return `<div class="modal-row" style="display:flex;align-items:center;gap:0.5rem;justify-content:space-between;">
      <label style="display:flex;align-items:center;gap:0.45rem;flex:1;min-width:0;cursor:pointer;">
        <input type="checkbox" data-log-check="${escape(log.name)}" ${checked}>
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escape(log.name)}</span>
      </label>
      <span class="muted" style="font-size:0.75rem;white-space:nowrap;">${formatBytes(log.size)} · ${escape(dt)}</span>
      <div style="display:flex;gap:0.35rem;flex-shrink:0;">
        <button type="button" class="btn-sm" data-log-view="${escape(log.name)}">查看</button>
        <button type="button" class="btn-sm btn-danger" data-log-del="${escape(log.name)}">删除</button>
      </div>
    </div>`;
  }).join('');
}

async function refreshLogList() {
  message('log-manager-status', '正在读取本地诊断日志…');
  try {
    const list = await invoke('get_logs_list');
    localLogs = Array.isArray(list) ? list : [];
    for (const name of [...checkedLogNames]) {
      if (!localLogs.some(l => l.name === name)) checkedLogNames.delete(name);
    }
    renderLogList();
    message('log-manager-status', `共找到 ${localLogs.length} 份诊断日志（保留最近 7 天）`);
  } catch (error) {
    message('log-manager-status', `读取日志失败：${String(error)}`, true);
  }
}

async function openLogManagerDialog() {
  if ($('log-preview-wrap')) $('log-preview-wrap').hidden = true;
  selectedLogName = '';
  $('log-manager-dialog')?.showModal();
  await refreshLogList();
}

async function uploadLogsBatch(minutes) {
  if (uploadingLogs) return;
  if (!account.user) {
    showToast('上报日志前请先在「我的」中登录您的账户', true);
    message('log-manager-status', '上报日志前请先登录账户', true);
    return;
  }
  const now = Date.now();
  const targets = minutes
    ? localLogs.filter(l => now - Number(l.time || 0) <= minutes * 60000)
    : localLogs.filter(l => checkedLogNames.has(l.name));
  if (!targets.length) {
    message('log-manager-status', minutes ? `近 ${minutes >= 1440 ? '一天' : `${minutes} 分钟`}内没有诊断日志` : '请先勾选要上传的日志文件', true);
    return;
  }
  uploadingLogs = true;
  let uploaded = 0, failed = 0, skipped = 0;
  message('log-manager-status', `正在上传 ${targets.length} 份日志…`);
  try {
    for (const log of targets) {
      try {
        const content = await invoke('read_log_content', { filename: log.name });
        if (minutes && !/attempt-failed|error|失败|timeout|reset/i.test(content)) {
          skipped++;
          continue;
        }
        await invoke('upload_log_content', { filename: log.name, content });
        uploaded++;
      } catch {
        failed++;
      }
    }
    const summaryMsg = `日志上传完成：成功 ${uploaded} 份${skipped ? `，无报错跳过 ${skipped} 份` : ''}${failed ? `，失败 ${failed} 份` : ''}`;
    message('log-manager-status', summaryMsg, failed > 0);
    showToast(summaryMsg, failed > 0);
  } finally {
    uploadingLogs = false;
  }
}

$('open-log-manager')?.addEventListener('click', () => void openLogManagerDialog());
$('log-refresh')?.addEventListener('click', () => void refreshLogList());
$('log-select-all')?.addEventListener('click', () => { localLogs.forEach(l => checkedLogNames.add(l.name)); renderLogList(); });
$('log-select-none')?.addEventListener('click', () => { checkedLogNames.clear(); renderLogList(); });
$('log-upload-checked')?.addEventListener('click', () => void uploadLogsBatch(0));
$('log-upload-30m')?.addEventListener('click', () => void uploadLogsBatch(30));
$('log-upload-24h')?.addEventListener('click', () => void uploadLogsBatch(1440));
$('log-preview-hide')?.addEventListener('click', () => { if ($('log-preview-wrap')) $('log-preview-wrap').hidden = true; });
$('log-preview-upload')?.addEventListener('click', async () => {
  if (!selectedLogName || uploadingLogs) return;
  if (!account.user) { showToast('上报日志前请先登录账户', true); return; }
  uploadingLogs = true;
  const btn = $('log-preview-upload');
  if (btn) { btn.disabled = true; btn.textContent = '上传中…'; }
  try {
    const content = $('log-preview-content')?.textContent || '';
    await invoke('upload_log_content', { filename: selectedLogName, content });
    showToast('诊断日志已成功上报，感谢您的反馈！');
    message('log-manager-status', `已成功上传 ${selectedLogName}`);
  } catch (error) {
    showToast(`日志上报失败：${String(error)}`, true);
    message('log-manager-status', `日志上报失败：${String(error)}`, true);
  } finally {
    uploadingLogs = false;
    if (btn) { btn.disabled = false; btn.textContent = '上传日志至云端'; }
  }
});
$('log-list-body')?.addEventListener('change', event => {
  const box = event.target.closest('[data-log-check]');
  if (!box) return;
  if (box.checked) checkedLogNames.add(box.dataset.logCheck);
  else checkedLogNames.delete(box.dataset.logCheck);
});
$('log-list-body')?.addEventListener('click', async event => {
  const viewBtn = event.target.closest('[data-log-view]');
  if (viewBtn) {
    selectedLogName = viewBtn.dataset.logView;
    try {
      const content = await invoke('read_log_content', { filename: selectedLogName });
      if ($('log-preview-name')) $('log-preview-name').textContent = `日志内容预览 (${selectedLogName})`;
      if ($('log-preview-content')) $('log-preview-content').textContent = content || '（空日志）';
      if ($('log-preview-wrap')) $('log-preview-wrap').hidden = false;
    } catch (error) {
      message('log-manager-status', `读取失败：${String(error)}`, true);
    }
    return;
  }
  const delBtn = event.target.closest('[data-log-del]');
  if (delBtn) {
    const fname = delBtn.dataset.logDel;
    try {
      await invoke('delete_log', { filename: fname });
      checkedLogNames.delete(fname);
      if (selectedLogName === fname && $('log-preview-wrap')) $('log-preview-wrap').hidden = true;
      await refreshLogList();
    } catch (error) {
      message('log-manager-status', `删除失败：${String(error)}`, true);
    }
  }
});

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
      const modeTag = r.accelerated ? '加速器实测' : '直连实测';
      const speedMiB = (r.bytesPerSecond / (1024 * 1024)).toFixed(2);
      message(outId, `${modeTag} · ${speedMiB} MiB/s（读取 ${formatBytes(r.bytes)}，耗时 ${r.elapsedSeconds.toFixed(1)} 秒）`);
    } catch (error) {
      const errStr = String(error);
      maybeShowTunWarning(errStr);
      message(outId, errStr, true);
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
let unlistenBrowserEnqueue = null;
let backgroundUpdateTimer = null;
let preparedReleaseVersion = '';
let latestCheckedRelease = null;
let updateBannerDismissed = false;

function formatUpdateMb(bytes) {
  const mb = (Number(bytes) || 0) / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function formatReleaseRoute(info) {
  if (!info || typeof info !== 'object') return '';
  const source = info.sourceLabel || info.source || '';
  const mode = info.accessMode || info.mode || '';
  if (!source) return '';
  const channel = mode ? `${source} · ${mode}` : source;
  return info.usedFallback ? `已自动回退至「${channel}」` : `来源：${channel}`;
}

function showUpdateBannerPrompt(version, text, allowApply = true) {
  if (updateBannerDismissed) return;
  const ver = version ? `v${version}` : '';
  if ($('update-banner')) $('update-banner').hidden = false;
  if ($('update-banner-text') && text) $('update-banner-text').textContent = text;
  if ($('update-banner-apply')) {
    $('update-banner-apply').hidden = !allowApply;
    $('update-banner-apply').disabled = !allowApply;
    if (ver) $('update-banner-apply').textContent = `立即更新至 ${ver} 并打开新版`;
  }
}

function handleUpdateProgress(payload) {
  if (!payload || typeof payload !== 'object') return;
  const ver = payload.version ? `v${payload.version}` : '';
  const route = payload.source
    ? `${payload.source}${payload.mode ? ` · ${payload.mode}` : ''}`
    : '';
  let text = '';
  if (payload.stage === 'checking' || payload.stage === 'checksum' || payload.stage === 'fallback') {
    text = payload.detail || (payload.stage === 'checksum' ? '正在获取更新包 SHA-256 校验文件…' : '正在检查最新版本…');
  } else if (payload.stage === 'downloading') {
    const pct = Number(payload.percent) || 0;
    const detail = payload.total > 0
      ? `${pct}%（${formatUpdateMb(payload.downloaded)} / ${formatUpdateMb(payload.total)}）`
      : formatUpdateMb(payload.downloaded);
    const via = route ? `（${route}）` : '';
    text = `正在下载 ${ver} 更新包${via}：${detail}…`;
  } else if (payload.stage === 'verifying') {
    text = `正在校验 ${ver} 更新包完整性（SHA-256）…`;
  } else if (payload.stage === 'ready') {
    preparedReleaseVersion = payload.version || preparedReleaseVersion;
    const via = route ? `（${route}）` : '';
    text = `新版本 ${ver} 已下载并校验完成${via}，可一键静默安装并自动打开新版。`;
  } else if (payload.stage === 'applying') {
    text = `正在后台静默安装 ${ver} 并自动打开新版本窗口，请稍候…`;
  }
  if (!text) return;
  message('release-status', text);
  if (payload.stage !== 'checking' && $('update-banner-text')) {
    $('update-banner-text').textContent = text;
  }
  if (payload.stage === 'ready') {
    showUpdateBannerPrompt(payload.version || preparedReleaseVersion, text, true);
    if ($('release-install')) {
      $('release-install').hidden = false;
      $('release-install').textContent = `立即静默更新至 ${ver} 并打开新版`;
    }
  }
}

async function runSilentBackgroundUpdateCheck() {
  if (!connected || disposed) return;
  try {
    const release = await invoke('check_pro_release', { silent: true });
    if (!release?.available || disposed) return;
    latestCheckedRelease = release;
    const route = formatReleaseRoute(release);
    const noteSuffix = release.notes ? ` · ${release.notes}` : '';
    const foundMsg = `发现新版本 v${release.latest}（当前 v${release.current}${route ? `，${route}` : ''}）${noteSuffix}，正在后台静默准备更新包…`;
    if ($('release-install')) {
      $('release-install').hidden = false;
      $('release-install').textContent = `立即静默更新至 v${release.latest} 并打开新版`;
    }
    if ($('release-download-inapp') && release.downloadUrl && release.fileName) {
      $('release-download-inapp').hidden = false;
      $('release-download-inapp').textContent = `在下载中心高速下载 v${release.latest} 安装包（免流量）`;
    }
    message('release-status', foundMsg);
    showUpdateBannerPrompt(release.latest, foundMsg, true);
    try {
      const prep = await invoke('prepare_pro_release');
      if (prep?.ready && !disposed) {
        preparedReleaseVersion = prep.latest || release.latest;
        const readyMsg = `新版本 v${preparedReleaseVersion} 已在后台下载校验完成，点击立即静默安装并自动打开新版。`;
        showUpdateBannerPrompt(preparedReleaseVersion, readyMsg, true);
        message('release-status', readyMsg);
      }
    } catch {
      if (!disposed) {
        const retryMsg = `发现新版本 v${release.latest}，后台预下载暂未完成，可点击「立即更新」重试。`;
        showUpdateBannerPrompt(release.latest, retryMsg, true);
        message('release-status', retryMsg);
      }
    }
  } catch {
    // 后台静默检查失败不打扰正常使用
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
    : '正在后台检查并下载更新包（支持自动多源回退与 SHA-256 校验），完成后自动静默更新并打开新版…');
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
  const includePreview = Boolean(preferences.state.draft.previewChannelEnabled);
  message('release-status', includePreview ? '正在检查正式版与预览版更新…' : '正在检查更新（首选源 · 正常访问）…');
  try {
    const release = await invoke('check_pro_release', { silent: false, includePreview });
    latestCheckedRelease = release;
    const installBtn = $('release-install');
    const inAppBtn = $('release-download-inapp');
    const kindLabel = release.channel === 'preview' ? '预览版' : '正式版';
    if (installBtn) {
      installBtn.hidden = !release.available;
      if (release.available) installBtn.textContent = `立即静默更新至 ${kindLabel} v${release.latest}`;
    }
    if (inAppBtn) {
      inAppBtn.hidden = !(release.downloadUrl && release.fileName);
      inAppBtn.textContent = release.available
        ? `在下载中心高速下载 v${release.latest} 安装包（免流量）`
        : `在下载中心重下 v${release.latest} 安装包（免流量）`;
    }
    const route = formatReleaseRoute(release);
    const routeSuffix = route ? `（${route}）` : '';
    const noteSuffix = release.available && release.notes ? ` · ${release.notes}` : '';
    const msg = release.available
      ? `发现新${kindLabel} v${release.latest}（当前 v${release.current}）${routeSuffix}${noteSuffix}，可一键静默更新，或点击在下载中心免流量高速下载安装包。`
      : `当前已是最新${kindLabel}（v${release.current}）${routeSuffix}。`;
    message('release-status', msg);
    if (release.available) {
      updateBannerDismissed = false;
      showUpdateBannerPrompt(release.latest, msg, true);
    }
    showToast(msg);
  } catch (error) {
    const errText = String(error);
    message('release-status', errText, true);
    showToast(errText, true);
  } finally {
    $('release-check').disabled = false;
  }
});

$('release-download-inapp')?.addEventListener('click', async () => {
  if (!latestCheckedRelease?.downloadUrl || !latestCheckedRelease?.fileName) {
    showToast('请先点击「检查更新」获取安装包地址', true);
    return;
  }
  try {
    const useUrl = acceleration.ready
      ? latestCheckedRelease.downloadUrl
      : (latestCheckedRelease.mirrorUrl || latestCheckedRelease.downloadUrl);
    await invoke('submit_official_download', {
      request: {
        url: useUrl,
        name: latestCheckedRelease.fileName,
        directory: null,
        folder: null,
        size: null
      }
    });
    const label = acceleration.ready ? '已通过加速器加入传输列表（免扣流量）' : '已加入传输列表（直连免流量）';
    message('release-status', `安装包 ${latestCheckedRelease.fileName} ${label}。`);
    showToast(`${latestCheckedRelease.fileName} ${label}`);
    filter = 'active';
    for (const tab of document.querySelectorAll('[data-filter]')) {
      const isAct = tab.dataset.filter === 'active';
      tab.classList.toggle('selected', isAct);
      tab.setAttribute('aria-pressed', String(isAct));
    }
    showView('transfers-tab');
    await syncTransfers();
  } catch (error) {
    message('release-status', `提交安装包下载失败：${String(error)}`, true);
    showToast(String(error), true);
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
  document.removeEventListener?.('click', onExternalLinkClick);
  window.removeEventListener?.('focus', onProWindowFocus);
  rates.clear();
  unlisten?.();
  unlistenAcceleration?.();
  unlistenUpdateProgress?.();
  unlistenBrowserEnqueue?.();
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
      unlistenBrowserEnqueue = await native.event.listen('browser-enqueue', event => {
        const payload = event?.payload;
        if (!payload || typeof payload !== 'object') return;
        const items = Array.isArray(payload.items) ? payload.items : (payload.url ? [payload] : []);
        if (!items.length) return;
        let added = 0;
        const existingUrls = new Set(drafts.flatMap(d => (d.sources || []).map(s => s.url)));
        for (const item of items) {
          const url = String(item.url || '').trim();
          if (!/^https?:\/\//i.test(url) || existingUrls.has(url)) continue;
          let rawName = String(item.name || '').trim();
          if (!rawName) {
            try {
              rawName = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
            } catch {
              rawName = '';
            }
          }
          const cleanedName = rawName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
          const name = safeComponent(cleanedName) ? cleanedName : 'browser_download';
          existingUrls.add(url);
          drafts.push({
            id: `browser:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
            access: 'public',
            accession: '内置浏览器提取',
            run: '',
            filename: name,
            name,
            size: Number.isSafeInteger(Number(item.size)) && Number(item.size) > 0 ? Number(item.size) : null,
            md5: null,
            sources: [{ sourceName: '内置浏览器', url, protocol: url.startsWith('https') ? 'https' : 'http', available: true, pending: false }],
            sourceIndex: 0,
            selected: true
          });
          added++;
        }
        if (added > 0) {
          renderDrafts();
          showView('download-hub');
          showToast(`已从内置浏览器加入 ${added} 个文件到下载中心队列`);
        }
      }).catch(() => null);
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
    migration?.controller?.capabilities(null);
    message('connection', `原生服务初始化异常：${String(error)}`, true);
  }
  renderTransfers();
  renderAccount();
  renderQuery();
  renderDrafts();
  migration?.render();
}
void boot();
