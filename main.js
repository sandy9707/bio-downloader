const isElectron = Boolean(process.versions && process.versions.electron) && process.env.BIODL_HEADLESS !== '1';
let electron = {};
try {
  if (isElectron) electron = require('electron');
} catch (e) {}

const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { spawn, spawnSync, exec } = require('child_process');
const axios = require('axios').create({
  proxy: false,
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30000 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 30000 })
});

function directEnvironment(source = process.env) {
  const env = { ...source };
  for (const key of Object.keys(env)) if (/^(http|https|ftp|all|no)_proxy$/i.test(key)) delete env[key];
  return env;
}
const cheerio = require('cheerio');
const os = require('os');
const liteProfile = require('./src/main/lite-profile');
const EventEmitter = require('events');
const { createEnaResolver, verifyFile } = require('./src/main/download-integrity');
const { bioSource, createBioTransferGuard } = require('./src/main/bio-transfer-guard');
const downloadFiles = require('./src/main/download-files');
const { errorDetails, formatDiagnostic, redact: redactDiagnostic } = require('./src/main/download-diagnostics');
const { resolveDownloadPlan, selectEngine, runAria, ariaEnvironment, migrateEngineSettings, storeEngineSettings } = require('./src/main/download-engines');
const enaIntegrity = createEnaResolver(async (accession, { singleAttempt = false } = {}) => {
  const url = `https://www.ebi.ac.uk/ena/portal/api/filereport?accession=${encodeURIComponent(accession)}&result=read_run&fields=run_accession,library_layout,fastq_ftp,fastq_md5,fastq_bytes&format=json`;
  // ENA regularly needs more than six seconds. Retry transient failures on
  // the same configured route; a failed metadata request must not disable MD5 forever.
  const proxy = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return (await axios.get(url, { timeout: 20000, proxy })).data; }
    catch (error) {
      const status = error.response?.status;
      if (singleAttempt || attempt || (status && ![408,429,500,502,503,504].includes(status))) throw error;
    }
  }
});

const eventBus = new EventEmitter();
const headlessHandlers = {};
const headlessListeners = {};

const app = electron.app || {
  getPath: (name) => {
    if (name === 'userData') return liteProfile.headlessProfile();
    if (name === 'downloads') return path.join(os.homedir(), 'Downloads');
    if (name === 'temp') return os.tmpdir();
    return os.homedir();
  },
  getVersion: () => {
    try { return require('./package.json').version; } catch(e) { return '2.0.37'; }
  },
  getAppPath: () => __dirname,
  isPackaged: false,
  on: () => {},
  whenReady: () => Promise.resolve(),
  exit: (code) => process.exit(code || 0),
  relaunch: () => {},
  quit: () => process.exit(0)
};

// Establish Lite identity before any profile-backed store is constructed.
if (isElectron) liteProfile.configureDesktop(app);
const cncbCooldownStore = require('./src/main/cncb-cooldown-store').createCooldownStore({ directory: app.getPath('userData') });
require('./src/main/direct-source-policy').acquireTransfer.configureStore(cncbCooldownStore);

const ipcMain = electron.ipcMain || {
  handle: (channel, fn) => { headlessHandlers[channel] = fn; },
  removeHandler: (channel) => { delete headlessHandlers[channel]; },
  on: (channel, fn) => { (headlessListeners[channel] = headlessListeners[channel] || []).push(fn); },
  emit: (channel, ...args) => {
    if (headlessListeners[channel]) headlessListeners[channel].forEach(fn => fn(...args));
  }
};

// Trusted module entry only: no settings hook or installer IPC. Packaged desktop
// startup supplies the fixed production host; other hosts remain explicit opt-in.
let installedLiteIdentity = null, liteIdentityInstallationGeneration = 0;
function installLiteIdentityRuntime(options) {
  if (installedLiteIdentity) throw Object.assign(new Error('身份运行时已安装'), { code: 'IDENTITY_RUNTIME_ALREADY_INSTALLED' });
  const reservation = {};
  installedLiteIdentity = reservation;
  liteIdentityInstallationGeneration++;
  let runtime;
  try {
    runtime = require('./src/main/lite-identity-runtime').createLiteIdentityRuntime({ ...options, ipc: ipcMain });
  } catch (error) {
    if (installedLiteIdentity === reservation) installedLiteIdentity = null;
    throw error;
  }
  reservation.authorizeDownload = event => runtime.authorizeDownload(event);
  reservation.authorizeControl = event => runtime.authorizeControl(event);
  let disposed = false;
  const handle = Object.freeze({ dispose() {
    if (disposed) return;
    // Invalidate acceptance before abort/remove callbacks can synchronously reenter.
    disposed = true;
    if (installedLiteIdentity === reservation) liteIdentityInstallationGeneration++;
    try { runtime.dispose(); }
    finally { if (installedLiteIdentity === reservation) installedLiteIdentity = null; }
  } });
  reservation.dispose = handle.dispose;
  return handle;
}

// Host-only explicit experimental installation; never called by IPC/settings.
let installedTailEvidence = null, tailEvidenceGeneration = 0;
function installTailEvidenceRuntime(options) {
  if (installedTailEvidence) throw Object.assign(new Error('Tail evidence runtime already installed'), { code: 'TAIL_RUNTIME_ALREADY_INSTALLED' });
  // Fixed main-private profile path; never consume an IPC/settings path.
  const runtime = require('./src/main/tail-evidence-runtime').createTailEvidenceRuntime({ ...options,
    transactionIndexDirectory: options?.config?.adopt === true ? path.join(fs.realpathSync(app.getPath('userData')), 'tail-transaction-index') : undefined });
  if (isElectron && options?.config?.adopt === true && !desktopTransferOwnership)
    desktopTransferOwnership = require('./src/main/tail-adoption-history').createDesktopOwnership(transfersStore);
  const installation = { runtime }; installedTailEvidence = installation; tailEvidenceGeneration++;
  let disposed = false;
  return Object.freeze({ dispose() {
    if (disposed) return; disposed = true;
    // Fence before abort callbacks/reentry; install/dispose ABA is not current.
    if (installedTailEvidence === installation) { installedTailEvidence = null; tailEvidenceGeneration++; }
    runtime.dispose();
  } });
}

// Explicit trusted MODULE adapters, not caller authentication or a sandbox.
// No IPC/settings/renderer route exposes this factory or discovery entry.
const tailInspectionResolvers = new WeakMap();
function createTailInspectionResolver({ list, timeoutMs = 10000, allowLoopbackSource = false, resolveLoopback } = {}) {
  if (typeof allowLoopbackSource !== 'boolean' || (allowLoopbackSource && typeof resolveLoopback !== 'function'))
    throw new TypeError('Explicit host loopback test adapter required');
  const official = require('./src/main/ena-repair-reference').createEnaRepairReference({ list, timeoutMs });
  const resolver = Object.freeze({ async resolve(input, { signal } = {}) {
    const loopback = allowLoopbackSource && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/[A-Za-z0-9_./-]+$/.test(input.url);
    if (!loopback) return official.resolve(input, { signal });
    let timer, abort;
    try {
      return await Promise.race([Promise.resolve().then(() => resolveLoopback(input, { signal })), new Promise((_, reject) => {
        abort = () => reject(Object.assign(new Error('Inspection cancelled'), { code: 'ABORT_ERR' }));
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(abort, timeoutMs);
      })]);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  } });
  tailInspectionResolvers.set(resolver, allowLoopbackSource);
  return resolver;
}
async function inspectTailTransactions({ resolver, ...caps } = {}) {
  if (!tailInspectionResolvers.has(resolver)) throw new TypeError('Host inspection resolver factory required');
  let profile;
  try { profile = fs.realpathSync(app.getPath('userData')); }
  catch (e) {
    if (e.code === 'ENOENT') return Object.freeze({ transactions: [], reasons: [], truncated: false, authorization: false, completion: false });
    return Object.freeze({ transactions: [], reasons: ['TAIL_INDEX_UNAVAILABLE_OR_INCOMPLETE'], truncated: true, authorization: false, completion: false });
  }
  const index = require('./src/main/tail-transaction-index').createTailTransactionIndex({
    directory: path.join(profile, 'tail-transaction-index'), allowLoopbackSource: tailInspectionResolvers.get(resolver) });
  return index.listTransactions({ ...caps, resolver, store: transfersStore });
}

// Main-private new-download admission shared by queue and session exports.
// Capture even null installations: install/dispose during an await invalidates it.
async function captureDownloadAuthorization(event) {
  const installation = installedLiteIdentity, generation = liteIdentityInstallationGeneration;
  const authorization = installation ? await installation.authorizeDownload(event) : null;
  const captured = { installation, generation, authorization };
  assertDownloadAuthorization(captured, false);
  return captured;
}
function assertDownloadAuthorization(captured, accept = true) {
  if (installedLiteIdentity !== captured.installation || liteIdentityInstallationGeneration !== captured.generation) throw Object.assign(new Error('身份运行时已变化，请重新开始下载'), { code: 'IDENTITY_SESSION_CHANGED' });
  if (accept) captured.authorization?.assertCurrent();
}

// Capture null too: transient install/dispose during any await is not the same
// authority generation. Control deliberately has no identity/entitlement lease.
async function captureControlAuthorization(event) {
  const installation = installedLiteIdentity, generation = liteIdentityInstallationGeneration;
  const authorization = installation ? await installation.authorizeControl(event) : null;
  const captured = { installation, generation, authorization };
  assertControlAuthorization(captured);
  return captured;
}
function assertControlAuthorization(captured) {
  assertDownloadAuthorization(captured, false);
  captured.authorization?.assertCurrent();
}

const BrowserWindow = electron.BrowserWindow || class {
  constructor() {
    this.webContents = {
      send: (channel, data) => eventBus.emit(channel, data)
    };
  }
  loadFile() {}
  on() {}
  isDestroyed() { return false; }
};

const dialog = electron.dialog || { showOpenDialog: async () => ({ canceled: true }) };
const shell = electron.shell || {
  showItemInFolder: (p) => console.log('[shell.showItemInFolder]', p),
  openPath: async (p) => console.log('[shell.openPath]', p),
  openExternal: async (url) => console.log('[shell.openExternal]', url)
};
const Menu = electron.Menu || { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) };

let mainWindow;
if (!isElectron) {
  mainWindow = new BrowserWindow();
}
let currentAxelProcess = null;
const activeAxelProcesses = new Map();
const activeNativeTransfers = new Map();
const { startNativeDownload } = require('./src/main/native-download');
const activeIntegrityChecks = new Map();
const pausedAxelFiles = new Set(); // 用户手动暂停的 fileIndex:kill 进程但保留 axel 断点(.st),进程退出不自动重试,状态回传 paused
const { fileLimit, createFileSlots } = require('./src/main/file-slots');
const { createVolumeDeliveryQueue, createStagingSpaceLedger } = require('./src/main/staging-queue');
const downloadSlots = createFileSlots();
const stagingDeliveryQueue = createVolumeDeliveryQueue();
const stagingSpaceLedger = createStagingSpaceLedger();
let downloadSlotsInitialized = false;
let standaloneCliConcurrencyOverride = null;
function syncDownloadSlotLimit(settingsObj) {
  const s = settingsObj || getSettings();
  const baseLimit = standaloneCliConcurrencyOverride || fileLimit(s.maxConcurrent);
  downloadSlots.setLimit(baseLimit);
  downloadSlotsInitialized = true;
  return baseLimit;
}
function setStandaloneCliConcurrency(value) {
  const n = Number(value);
  standaloneCliConcurrencyOverride = Number.isSafeInteger(n) && n > 0 ? n : null;
  syncDownloadSlotLimit();
}
const activeBatchCancels = new Set();
const ownedTransferIds = new Set();
const transferStatusSenders = new Map();
let nextHeadlessTransferId = -1;
ipcMain.on('cancel-all-downloads-signal', event => {
  // Electron send cannot await/return rejection to its sender. Catch the whole
  // asynchronous owner check as well as cancellation, without trusting payloads.
  void (async () => {
    const authorization = await captureControlAuthorization(event);
    assertControlAuthorization(authorization);
    const batches = [...activeBatchCancels];
    await Promise.all(batches.map(cancel => cancel()));
    assertControlAuthorization(authorization);
  })().catch(() => { /* denied/stale send has no renderer-facing response */ });
});
const pendingSourceFiles = new Set(); // Original pool tasks waiting for a source lease.
const cancelledFiles = new Set();  // 用户手动取消的 fileIndex:立即中止重试与 Node 保底,状态回传 cancelled

function killProcess(proc) {
  if (!proc) return;
  try {
    if (process.platform === 'win32') {
      exec(`taskkill /pid ${proc.pid} /T /F`, (err) => {
        if (err) {
          console.warn(`taskkill failed for pid ${proc.pid}, falling back to kill():`, err.message);
          proc.kill('SIGKILL');
        }
      });
    } else {
      proc.kill('SIGKILL');
    }
  } catch (e) {
    console.error(`Error killing process:`, e);
  }
}

function killAllAxelProcesses() {
  for (const task of activeNativeTransfers.values()) task.cancel();
  for (const [index, proc] of activeAxelProcesses.entries()) {
    if (proc) {
      console.log(`Terminating Axel process for index ${index}...`);
      killProcess(proc);
    }
  }
  activeAxelProcesses.clear();
}

function ensureExecutable(filePath) {
  if (!filePath || !path.isAbsolute(filePath)) return;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    console.log(`Binary is already executable: ${filePath}`);
  } catch (err) {
    try {
      fs.chmodSync(filePath, '755');
      console.log(`Successfully chmod executable: ${filePath}`);
    } catch (chmodErr) {
      console.warn(`Failed to chmod binary inside read-only volume: ${chmodErr.message}`);
    }
  }
}

const TRANSFERS_FILE = path.join(app.getPath('userData'), 'transfers.json');
const transfersStore = require('./src/main/transfers-store').createTransfersStore(TRANSFERS_FILE);
const transferLiveView = !isElectron ? require('./src/main/transfer-live-view').createTransferLiveView() : null;
let desktopTransferOwnership = null; // One-way host ownership; dispose never unlocks active history.

function getTransfersData() {
  const history = transfersStore.read();
  return transferLiveView ? transferLiveView.merge(history) : history;
}

function saveTransfersData(data) {
  const current = transfersStore.read();
  data = require('./src/main/transfer-evidence-policy').projectClientTransferHistory(data, current, transferLiveView ? transferLiveView.merge(current) : current);
  if (!transferLiveView) {
    if (!desktopTransferOwnership) return transfersStore.saveClient(data);
    const projection = desktopTransferOwnership.projectClient(data, current);
    return transfersStore.saveClient(projection.data, projection.options);
  }
  const next = { ...current };
  for (const field of ['completed', 'failed', 'active', 'extraction']) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      if (!Array.isArray(data[field])) throw new Error('Invalid transfer history: ' + field);
      next[field] = data[field].map(item => {
        if (!item || typeof item !== 'object') return item;
        const trusted = [...current.active, ...current.completed, ...current.failed].find(row => row.liveToken && row.liveToken === item.liveToken && row.url === item.url && row.targetDir === item.targetDir);
        if (Object.hasOwn(item, 'predecessorTokens') && JSON.stringify(item.predecessorTokens) !== JSON.stringify(trusted?.predecessorTokens)) throw new Error('Invalid predecessor proof');
        const { predecessorTokens, ...clean } = item;
        return { ...clean, ...(trusted?.predecessorTokens ? { predecessorTokens: trusted.predecessorTokens } : {}) };
      });
    }
  }
  const successors = [...current.active, ...current.completed, ...current.failed];
  next.active = (next.active || []).filter(item => !successors.some(row => row.liveToken !== item.liveToken && row.url === item.url && row.targetDir === item.targetDir && row.predecessorTokens?.includes(item.liveToken)));
  const removals = data.removeTerminals || [];
  if (!Array.isArray(removals)) throw new Error('Invalid terminal acknowledgements');
  const visible = transferLiveView.merge(current);
  const matches = (a, b) => a && b && a.originalIndex === b.originalIndex && a.url === b.url && a.targetDir === b.targetDir && a.liveToken === b.liveToken && a.status === b.status;
  if (removals.length && (data.expectedRevision === undefined || data.expectedRevision !== (current.revision || null))) {
    throw Object.assign(new Error('传输记录已更新，请重新读取后再清除'), { code: 'TRANSFER_HISTORY_CONFLICT' });
  }
  for (const ack of removals) {
    if (!ack?.liveToken || ![...visible.completed, ...visible.failed].some(item => matches(ack, item))) throw new Error('Invalid terminal acknowledgement');
  }
  const merged = transferLiveView.merge(next, removals.map(item => item.liveToken));
  for (const field of ['completed', 'failed', 'active']) merged[field] = merged[field].filter(item => !removals.some(ack => matches(ack, item)));
  const saved = transfersStore.saveClient(merged, { expectedRevision: data.expectedRevision });
  for (const ack of removals) transferLiveView.forgetTerminal(ack);
  return saved;
}

ipcMain.handle('get-transfers-history', () => {
  return getTransfersData();
});

ipcMain.handle('save-transfers-history', (event, data) => {
  return saveTransfersData(data);
});
ipcMain.on('flush-transfers-history', (event, data) => {
  try { saveTransfersData(data); event.returnValue = { success: true }; }
  catch (e) { event.returnValue = { success: false, error: e.message }; }
});

// ==========================================
// 【文件路径管理】
// ==========================================
// 针对打包和开发环境，获取 bin 资源文件夹的路径
const BIN_DIR = ((app.isPackaged || process.env.BIODL_HEADLESS === '1') && process.resourcesPath)
  ? path.join(process.resourcesPath, 'bin')
  : path.join(__dirname, 'bin');

// 获取用户空间中用于存放二进制可执行文件的目录（避免在 Windows Temp 临时目录下由于权限/杀毒软件拦截导致无法执行）
const USER_BIN_DIR = path.join(app.getPath('userData'), 'bin');
if (!fs.existsSync(USER_BIN_DIR)) {
  fs.mkdirSync(USER_BIN_DIR, { recursive: true });
}

// 拷贝加速器及多线程二进制可执行文件到用户空间以保障执行权限
function ensureBinaries() {
  const platform = os.platform();
  const arch = os.arch();
  const filesToCopy = [];

  if (platform === 'darwin') {
    // Keep the portable arm64 engine inside the signed patch so hot updates also repair old installs.
    const portableAxel = path.join(__dirname, 'src', 'bin', 'darwin', 'axel');
    filesToCopy.push(
      { src: arch === 'arm64' && fs.existsSync(portableAxel) ? portableAxel : path.join(BIN_DIR, 'darwin', 'axel'), dest: 'axel', fromAsar: true }
    );
  } else if (platform === 'win32') {
    filesToCopy.push(
      { src: path.join(BIN_DIR, 'win32', 'axel.exe'), dest: 'axel.exe' },
      { src: path.join(BIN_DIR, 'win32', 'msys-2.0.dll'), dest: 'msys-2.0.dll' },
      { src: path.join(BIN_DIR, 'win32', 'msys-crypto-3.dll'), dest: 'msys-crypto-3.dll' },
      { src: path.join(BIN_DIR, 'win32', 'msys-ssl-3.dll'), dest: 'msys-ssl-3.dll' }
    );
  } else if (platform === 'linux') {
    filesToCopy.push(
      { src: path.join(BIN_DIR, 'linux', 'axel'), dest: 'axel' }
    );
  }

  if (platform === 'darwin' && arch === 'arm64' || platform === 'win32') {
    filesToCopy.push({ src: path.join(__dirname, 'src', 'bin', platform, platform === 'win32' ? 'aria2c.exe' : 'aria2c'), dest: platform === 'win32' ? 'aria2c.exe' : 'aria2c', fromAsar: true });
  }
  if (platform === 'win32') {
    const ariaDir = path.join(__dirname, 'src', 'bin', 'win32');
    if (fs.existsSync(ariaDir)) for (const name of fs.readdirSync(ariaDir)) {
      if (/\.(dll|crt)$/i.test(name)) filesToCopy.push({ src: path.join(ariaDir, name), dest: name, fromAsar: true });
    }
  }
  for (const item of filesToCopy) {
    const destPath = path.join(USER_BIN_DIR, item.dest);
    if (fs.existsSync(item.src)) {
      if (!fs.existsSync(destPath) || fs.statSync(item.src).size !== fs.statSync(destPath).size) {
        try {
          if (item.fromAsar) fs.writeFileSync(destPath, fs.readFileSync(item.src));
          else fs.copyFileSync(item.src, destPath);
          console.log(`Successfully copied binary ${item.dest} to user space`);
        } catch (copyErr) {
          console.error(`Failed to copy binary ${item.dest}:`, copyErr.message);
        }
      }
      
      // Unix 系统上确保可执行权限
      if (platform !== 'win32') {
        try {
          fs.chmodSync(destPath, '755');
        } catch (chmodErr) {
          console.error(`Failed to chmod binary ${item.dest}:`, chmodErr.message);
        }
      }
    } else {
      console.warn(`Source binary not found at: ${item.src}`);
    }
  }
}

function systemBinaryPath(binName) {
  const command = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = spawnSync(command, [binName], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  if (result.status !== 0) return '';
  return String(result.stdout || '').split(/\r?\n/).map((v) => v.trim()).find(Boolean) || '';
}

function toolCandidates(toolId) {
  const platform = os.platform(), settings = getSettings();
  const name = toolId === 'aria2' ? 'aria2c' : toolId;
  const binName = name + (platform === 'win32' ? '.exe' : '');
  const bundled = toolId === 'aria2'
    ? platform === 'linux' ? path.join(BIN_DIR, 'linux', 'aria2', 'aria2c') : path.join(USER_BIN_DIR, binName)
    : path.join(USER_BIN_DIR, binName);
  return [
    { path: settings[toolId + 'Path'] || '', source: 'custom' },
    { path: bundled, source: 'bundled' },
    { path: systemBinaryPath(binName), source: 'system' }
  ];
}

function probeToolVersion(binary, env) {
  const options = { encoding: 'utf8', timeout: 3000, env, windowsHide: true, cwd: process.platform === 'win32' ? path.dirname(binary) : undefined };
  let result = spawnSync(binary, ['--version'], options);
  // A freshly extracted Windows executable can be delayed by system scanning.
  // Retry only a timeout; real loader/version errors must remain failures.
  if (process.platform === 'win32' && result.error?.code === 'ETIMEDOUT') {
    console.warn('[Plugin] 下载器首次启动探测超时，正在重试');
    result = spawnSync(binary, ['--version'], { ...options, timeout: 15000 });
  }
  return result;
}
function toolCandidateWorks(toolId, candidate) {
  if (!candidate.path || !fs.existsSync(candidate.path)) return false;
  const env = toolId === 'aria2' ? ariaEnvironment(candidate.path, directEnvironment()) : directEnvironment();
  if (toolId === 'aria2' && process.platform === 'linux' && candidate.source === 'bundled') {
    env.LD_LIBRARY_PATH = [path.join(path.dirname(candidate.path), 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  const result = probeToolVersion(candidate.path, env);
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  return result.status === 0 && (toolId === 'axel' ? /Axel\s+[\d.]+/i : toolId === 'curl' ? /curl\s+[\d.]+/i : /aria2\s+version\s+[\d.]+/i).test(output);
}

function resolveToolBinary(toolId) {
  for (const candidate of toolCandidates(toolId)) {
    if (toolCandidateWorks(toolId, candidate)) {
      ensureExecutable(candidate.path);
      return candidate;
    }
  }
  return { path: '', source: '' };
}

function getAxelBinaryPath() {
  const resolved = resolveToolBinary('axel');
  if (resolved.path) return resolved.path;
  throw new Error('未找到 Axel。请在扩展插件中安装 Axel，或填写已安装程序的绝对路径。');
}

// ==========================================
// 【本地下载工具定位】
// Lite 使用内置或用户已配置的本地工具；此路径不联网安装插件。
// aria2 缺失时明确报错，不在传输期间自动拉取或静默切换协议引擎。
// ==========================================
const PLUGIN_DIR = path.join(app.getPath('userData'), 'plugins');
if (!fs.existsSync(PLUGIN_DIR)) {
  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
}

function getAria2BinaryPath() {
  return resolveToolBinary('aria2').path || null;
}

async function ensureAria2Plugin() {
  ensureBinaries();
  const existing = getAria2BinaryPath();
  if (existing) return existing;
  throw new Error('内置 aria2c 无法启动，请在插件中心查看诊断或指定可用的 aria2c 路径');
}

// ==========================================
// 【本地配置管理与日志系统】
// ==========================================
const SETTINGS_FILE = path.join(app.getPath('userData'), 'settings.json');
const LOG_DIR = path.join(app.getPath('userData'), 'download_logs');
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

// 自动清理 7 天前的日志文件
function cleanOldLogs() {
  try {
    if (!fs.existsSync(LOG_DIR)) return;
    const now = Date.now();
    const files = fs.readdirSync(LOG_DIR);
    files.forEach(file => {
      if (!file.endsWith('.log')) return;
      const filePath = path.join(LOG_DIR, file);
      const stats = fs.statSync(filePath);
      const ageInDays = (now - stats.mtimeMs) / (1000 * 60 * 60 * 24);
      if (ageInDays > 7) {
        fs.unlinkSync(filePath);
        console.log(`Auto-cleaned old log file: ${file}`);
      }
    });
  } catch (err) {
    console.error('Failed to clean old logs:', err);
  }
}
cleanOldLogs();

function resolveDefaultDownloadDir() {
  try {
    if (process.platform === 'win32') return app.getPath('desktop');
    return app.getPath('downloads');
  } catch (_) {
    return path.join(os.homedir(), process.platform === 'win32' ? 'Desktop' : 'Downloads');
  }
}

function getSettings() {
  let settings = {};
  if (fs.existsSync(SETTINGS_FILE)) {
    try {
      settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    } catch (e) {
      settings = {};
    }
  }
  delete settings.stableMode;
  settings = migrateEngineSettings(settings);
  settings.maxConcurrent = fileLimit(settings.maxConcurrent);
  settings.cncbRecoveryEnabled = settings.cncbRecoveryEnabled !== false;
  settings.cncbRecoveryConnections = Number.isInteger(settings.cncbRecoveryConnections) ? Math.max(2, Math.min(16, settings.cncbRecoveryConnections)) : 2;
  if (!settings.defaultDir) settings.suggestedDefaultDir = resolveDefaultDownloadDir();
  return settings;
}

function saveSettings(settings) {
  const current = getSettings();
  if (settings.cncbRecoveryEnabled !== undefined && typeof settings.cncbRecoveryEnabled !== 'boolean') throw new Error('CNCB recovery enabled 必须为布尔值');
  if (settings.cncbRecoveryConnections !== undefined && (!Number.isInteger(settings.cncbRecoveryConnections) || settings.cncbRecoveryConnections < 2 || settings.cncbRecoveryConnections > 16)) throw new Error('CNCB 恢复连接数必须为 2–16');
  const updated = { ...current, ...settings };
  delete updated.stableMode;
  delete updated.suggestedDefaultDir;
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(storeEngineSettings(updated), null, 2), 'utf8');
  if (settings.maxConcurrent !== undefined || settings.stagingEnabled !== undefined) syncDownloadSlotLimit(updated);
  return updated;
}

// ==========================================
// 【窗口生命周期】
// ==========================================
function createWindow() {
  const iconFile = process.platform === 'win32'
    ? path.join(__dirname, 'icons', 'icon.ico')
    : path.join(__dirname, 'icons', 'icon.icns');

  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 800,
    minHeight: 600,
    title: 'BioDownloader Lite',
    icon: iconFile,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true
    },
    frame: true,
    show: false,
    backgroundColor: '#0f172a'
  });

  // Register before loadFile can run renderer startup IPC. Keep one private
  // session across macOS close/reopen; owner policy always reads the current window.
  if (!installedLiteIdentity) require('./src/main/lite-production-host').installLiteProductionHost({
    app, isElectron, getMainWindow: () => mainWindow,
    indexPath: path.join(__dirname, 'index.html'), installRuntime: installLiteIdentityRuntime
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  if (!isElectron) return; // 无头模式下不创建原生窗口，由 Web Server / CLI 调度
  ensureBinaries();
  createWindow();
  const desktopCommand = require('./src/main/desktop-command');
  desktopCommand.startDesktopCommand({ directory: app.getPath('userData'),
    submit: payload => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) throw new Error('桌面尚未准备完成');
      return mainWindow.webContents.executeJavaScript(`acceptDesktopCommand(${JSON.stringify(payload)})`);
    },
    status: () => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) throw new Error('桌面尚未准备完成');
      return mainWindow.webContents.executeJavaScript('desktopCommandStatus()');
    }
  }).then(bridge => app.once('will-quit', () => bridge.close())).catch(error => console.error('CLI桌面桥接未启动:', error.message));
  buildAppMenu();           // 保留添加链接与标准编辑菜单

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  killAllAxelProcesses();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  try { installedLiteIdentity?.dispose(); }
  catch (_) { console.error('身份运行时退出清理失败'); }
  killAllAxelProcesses();
});

function fileNameFromUrl(url) {
  try {
    const noQuery = String(url).split('?')[0].split('#')[0];
    let name = noQuery.substring(noQuery.lastIndexOf('/') + 1);
    try { name = decodeURIComponent(name); } catch (e) { /* 解码失败则保留原样 */ }
    // 清洗跨平台非法字符,去掉首尾空白与开头的点
    name = name.replace(/[\\/:*?"<>|]/g, '_').trim().replace(/^\.+/, '');
    return name;
  } catch (e) {
    return '';
  }
}

// 清洗路径片段(文件名/目录名):去除各平台非法字符,作为保存路径的纵深防御,杜绝 Windows 下非法名崩溃
function sanitizePathSegment(seg) {
  if (seg === undefined || seg === null) return seg;
  // 若文件名末尾带有 URL 查询参数(如 .exe?v=2.0.20),剥除参数保留纯净文件名
  let s = String(seg);
  if (/\.(exe|dmg|tar|gz|zip|bz2|zst|sra|fastq|fq|bam|cram)\?[^/\\]+$/i.test(s)) {
    s = s.replace(/\?[^/\\]+$/, '');
  }
  return s
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .slice(0, 200);
}

// 检测本地文件是否为误下的 HTML 错误页(前 512 字节含 <!doctype html / <html)
function looksLikeHtmlError(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    const head = buf.slice(0, n).toString('utf8').trimStart().toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html');
  } catch (e) {
    return false;
  }
}

// 识别"依赖浏览器会话、独立下载器拿不到"的 NCBI 动态导出链接(如 sviewer/viewer.cgi?...&query_key=)
function isSessionBoundNcbiLink(url) {
  return /\/s?viewer\/viewer\.cgi/i.test(String(url)) && /query_key=/i.test(String(url));
}

// 字节格式化(main 进程侧,用于 cURL 下载进度)
function fmtBytes(bytes) {
  bytes = bytes || 0;
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(2) + ' GB';
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(2) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}

// ---------- 解析浏览器 "Copy as cURL" 命令(支持 bash 单引号 / cmd 双引号) ----------
function tokenizeCurl(s) {
  const tokens = [];
  let cur = '', quote = null, i = 0;
  while (i < s.length) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") {
        if (s[i + 1] === '\\' && s[i + 2] === "'" && s[i + 3] === "'") { cur += "'"; i += 4; continue; } // bash 内嵌单引号 '\''
        quote = null; i++; continue;
      }
      cur += c; i++; continue; // 单引号内其余皆字面(含反斜杠)
    }
    if (quote === '"') {
      if (c === '\\') { const n = s[i + 1]; if (n === undefined) { cur += c; i++; continue; } cur += n; i += 2; continue; }
      if (c === '"') { quote = null; i++; continue; }
      cur += c; i++; continue;
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { if (cur) { tokens.push(cur); cur = ''; } i++; continue; }
    if (c === "'" || c === '"') { quote = c; i++; continue; }
    if (c === '\\') { const n = s[i + 1]; if (n !== undefined) { cur += n; i += 2; continue; } }
    cur += c; i++;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function parseCurlCommand(text) {
  const tokens = tokenizeCurl(String(text || '').trim());
  if (!tokens.length || !/curl(\.exe)?$/i.test(tokens[0])) {
    throw new Error('不是有效的 curl 命令(应以 curl 开头)');
  }
  let url = null, method = null, cookie = null, data = null;
  const headers = [];
  const addHeader = (h) => { const idx = h.indexOf(':'); if (idx > 0) headers.push({ name: h.slice(0, idx).trim(), value: h.slice(idx + 1).trim() }); };
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    const next = () => tokens[++i];
    if (t === '-H' || t === '--header') { addHeader(next() || ''); }
    else if (t === '-b' || t === '--cookie') { const v = next() || ''; cookie = cookie ? cookie + '; ' + v : v; }
    else if (t === '-X' || t === '--request') { method = (next() || '').toUpperCase(); }
    else if (t === '-d' || t === '--data' || t === '--data-raw' || t === '--data-binary' || t === '--data-urlencode') { const v = next() || ''; data = data ? data + '&' + v : v; if (!method) method = 'POST'; }
    else if (t === '-A' || t === '--user-agent') { headers.push({ name: 'User-Agent', value: next() || '' }); }
    else if (t === '-e' || t === '--referer') { headers.push({ name: 'Referer', value: next() || '' }); }
    else if (t === '-L' || t === '--location') { /* 跟随重定向(下载时默认开启) */ }
    else if (t === '-o' || t === '--output') { next(); /* 输出名由本工具决定 */ }
    else if (t === '--compressed' || t === '-s' || t === '-S' || t === '-k' || t === '--insecure' || t === '-f' || t === '--fail' || t === '-#' || t === '--progress-bar' || t === '-O' || t === '--remote-name' || t === '-sS') { /* 忽略 */ }
    else if (typeof t === 'string' && t.startsWith('--') && t.includes('=')) { /* --key=val 忽略 */ }
    else if (typeof t === 'string' && !t.startsWith('-') && url === null) { url = t; }
    i++;
  }
  if (!url) throw new Error('未解析到下载 URL');
  try { new URL(url); } catch (e) { throw new Error('URL 格式无效: ' + url); }
  return { url, method: method || 'GET', headers, cookie: cookie || '', data: data || null };
}

async function headRequestSize(url) {
  // 针对 FTP 与 SFTP 协议,使用 curl 探测远程文件大小 (Content-Length)
  if (typeof url === 'string') {
    // 保留现有已知官方协议映射；探测与文件传输均不使用代理
    let targetUrl = url;
    if (targetUrl.startsWith('ftp://ftp.ncbi.nlm.nih.gov/') || targetUrl.startsWith('ftps://ftp.ncbi.nlm.nih.gov/')) {
      targetUrl = targetUrl.replace(/^ftps?:\/\/ftp\.ncbi\.nlm\.nih\.gov\//, 'https://ftp.ncbi.nlm.nih.gov/');
    }

    const isFtp = targetUrl.startsWith('ftp://') || targetUrl.startsWith('ftps://');
    const isSftp = targetUrl.startsWith('sftp://');
    if (isFtp || isSftp) {
      return new Promise((resolve) => {
        const cleanEnv = directEnvironment();
        delete cleanEnv.http_proxy;
        delete cleanEnv.https_proxy;
        delete cleanEnv.all_proxy;
        delete cleanEnv.HTTP_PROXY;
        delete cleanEnv.HTTPS_PROXY;
        delete cleanEnv.ALL_PROXY;

        // URL is data, never shell syntax (signed links may contain quotes/$()).
        require('child_process').execFile(resolveToolBinary('curl').path || 'curl',
          ['--noproxy', '*', '-sIL', '--max-time', isFtp ? '15' : '20', '--', targetUrl],
          { env: cleanEnv, windowsHide: true }, (err, stdout) => {
          if (!err && stdout) {
            const match = stdout.match(/(?:Content-Length|content-length):\s*(\d+)/i);
            if (match && parseInt(match[1], 10) > 0) {
              return resolve(parseInt(match[1], 10));
            }
          }
          resolve(0);
        });
      });
    }
    url = targetUrl;
  }

  return require('./src/main/http-size').httpSize(axios, url);
}

// ==========================================
// 【IPC 通信总线】
// ==========================================

// --- 系统设置 ---
ipcMain.handle('get-settings', () => require('./src/main/public-settings').publicSettings(getSettings()));
ipcMain.handle('save-settings', (event, data) => {
  const boundary = require('./src/main/public-settings');
  return boundary.publicSettings(saveSettings(boundary.validatePublicSettings(data)));
});
let sshTunnel;
function desktopTunnel() {
  if (!isElectron) throw new Error('请在 Mac 或 Windows 桌面客户端使用 SSH 插件');
  if (!sshTunnel) sshTunnel = new (require('./src/main/ssh-tunnel').SshTunnel)();
  return sshTunnel;
}
ipcMain.handle('ssh-tunnel-status', () => desktopTunnel().status());
ipcMain.handle('ssh-tunnel-stop', () => desktopTunnel().stop());
ipcMain.handle('ssh-select-key', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { title: '选择 SSH 私钥（仅本机使用）', properties: ['openFile'] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('select-plugin-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { title: '选择本地下载引擎可执行程序', properties: ['openFile'] });
  return result.canceled ? null : result.filePaths[0];
});
ipcMain.handle('ssh-tunnel-start', async (event, options) => {
  const tunnel = desktopTunnel();
  const hostId = JSON.stringify([String(options.host || '').trim(), Number(options.port || 22)]);
  const known = getSettings().sshHostKeys || {};
  const stored = Object.prototype.hasOwnProperty.call(known, hostId) ? known[hostId] : null;
  // New fingerprints require an explicit UI confirmation; changed known keys fail closed.
  const expected = stored || options.confirmedFingerprint;
  let privateKey;
  if (options.keyPath) {
    const stat = fs.statSync(options.keyPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('请选择有效的 SSH 私钥文件');
    privateKey = fs.readFileSync(options.keyPath);
  }
  try {
    const result = await tunnel.start({ ...options, privateKey }, expected);
    if (result.connected && !stored) saveSettings({ sshHostKeys: { ...known, [hostId]: result.fingerprint } });
    return result;
  } finally { if (privateKey) privateKey.fill(0); }
});
ipcMain.handle('ssh-tunnel-open', async () => {
  const state = desktopTunnel().status();
  if (!state.connected) throw new Error('请先建立 SSH 连接');
  await shell.openExternal(state.url); return true;
});
app.on('before-quit', () => sshTunnel?.stop());


ipcMain.handle('select-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory']
  });
  if (result.canceled) return null;
  return result.filePaths[0];
});

ipcMain.handle('inspect-storage-location', async (event, payload) => {
  const req = (payload && typeof payload === 'object') ? payload : { path: payload };
  const targetPath = typeof req.path === 'string' ? req.path.trim() : '';
  const compareTo = typeof req.compareTo === 'string' ? req.compareTo.trim() : null;
  if (!targetPath) return { path: '', isExternal: false, kind: 'unknown', volumeKey: '', volumeLabel: '', filesystem: '', busType: '', freeBytes: null, sameVolumeAs: null, reason: '' };
  return require('./src/main/storage-inspector').inspectStorageLocation(targetPath, compareTo);
});

function inspectTool(toolId) {
  const resolved = resolveToolBinary(toolId);
  if (!resolved.path) {
    const found = toolCandidates(toolId).find(candidate => candidate.path && fs.existsSync(candidate.path));
    return { installed: Boolean(found), usable: false, version: null, errorDetail: found ? '程序存在，但未能读取有效版本。请检查依赖或重新指定路径。' : '', path: found?.path || '', source: found?.source || '' };
  }
  const env = toolId === 'aria2' ? ariaEnvironment(resolved.path, directEnvironment()) : directEnvironment();
  if (toolId === 'aria2' && process.platform === 'linux' && resolved.source === 'bundled') {
    env.LD_LIBRARY_PATH = [path.join(path.dirname(resolved.path), 'lib'), env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  const result = probeToolVersion(resolved.path, env);
  const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
  const versionMatch = toolId === 'axel'
    ? output.match(/Axel\s+([\d.]+)/i)
    : output.match(toolId === 'curl' ? /curl\s+([\d.]+)/i : /aria2\s+version\s+([\d.]+)/i);
  return {
    installed: true,
    usable: result.status === 0 && !!versionMatch,
    version: versionMatch ? versionMatch[1] : null,
    errorDetail: result.status === 0 ? '' : (output || result.error?.message || `退出码 ${result.status}`),
    path: resolved.path,
    source: resolved.source
  };
}

ipcMain.handle('plugin-get-versions', () => require('./src/main/plugin-versions').getPluginVersions());

ipcMain.handle('plugin-get-status', async () => {
  ensureBinaries();
  const settings = getSettings();
  const platform = `${os.platform()} ${os.arch()}`;
  const axel = inspectTool('axel');
  const aria2 = inspectTool('aria2');
  const curl = inspectTool('curl');
  let sshVersion = '1.17.0';
  let sshModuleReady = false;
  try {
    sshVersion = require('ssh2/package.json').version || sshVersion;
    sshModuleReady = Boolean(require('ssh2'));
  } catch (_) {}
  const sshEnabled = Boolean(settings.sshPluginEnabled) && sshModuleReady;

  return {
    defaultEngine: settings.downloadEngines.http,
    plugins: [
      { id: 'native', name: '高速传输内核（BioDownloader-Engine / biodl-fetch）', description: '支持 curl-range 动态分段加速、持久断点与 BGZF / GZIP / SRA 原地局部坏块修复。', platform, installed: true, usable: true, version: app.getVersion(), source: 'bundled', internal: true },
      {
        id: 'aria2',
        name: 'aria2c 下载引擎',
        description: '用于 HTTP/HTTPS、EBI/NCBI、FTP/SFTP，支持多连接与断点续传。可在设置中按协议切换。',
        platform,
        ...aria2
      },
      {
        id: 'axel',
        name: 'Axel 多线程下载引擎',
        description: '用于 HTTP/HTTPS 及旧 .st 断点续传。优先使用用户指定路径。',
        platform,
        ...axel
      },
      { id: 'curl', name: 'curl 传输引擎', description: '使用系统安装的 curl，或指定支持 FTPS / FTP / SFTP 的版本。', platform, ...curl },
      {
        id: 'ssh',
        name: 'SSH 远程连接（连接 Linux Web）',
        description: '在本机安全打开服务器上的 BioDownloader 网页端，无需开放 43280 公网端口；使用普通 SSH 账号即可连接。',
        platform,
        installed: sshEnabled,
        usable: sshEnabled,
        version: sshVersion,
        source: sshEnabled ? 'bundled' : '',
        noCustomPath: true
      }
    ]
  };
});

// 手动触发插件安装/重装
ipcMain.handle('plugin-install', async (event, { pluginId }) => {
  if (pluginId === 'ssh') {
    try {
      require('ssh2');
    } catch (e) {
      throw new Error('当前环境缺少 SSH 组件: ' + e.message);
    }
    saveSettings({ sshPluginEnabled: true });
    return { success: true };
  }
  if (pluginId === 'curl') { const resolved = inspectTool('curl'); if (!resolved.usable) throw new Error('请安装 curl 并指定绝对路径'); return { success: true, path: resolved.path }; }
  if (pluginId === 'axel') {
    ensureBinaries();
    const resolved = inspectTool('axel');
    if (!resolved.usable) throw new Error('未找到可恢复的内置 Axel。请按教程安装 Axel 后填写绝对路径。');
    return { success: true, path: resolved.path };
  }
  if (pluginId === 'aria2') {
    const existing = inspectTool('aria2');
    if (existing.usable) return { success: true, path: existing.path };
    const binPath = await ensureAria2Plugin();
    return { success: true, path: binPath };
  }
  throw new Error('未知的插件 ID: ' + pluginId);
});

ipcMain.handle('plugin-set-path', async (event, { pluginId, binaryPath }) => {
  if (!['axel', 'aria2', 'curl'].includes(pluginId)) throw new Error('未知的插件 ID: ' + pluginId);
  const normalized = path.resolve(String(binaryPath || '').trim());
  if (!binaryPath || !fs.existsSync(normalized) || !fs.statSync(normalized).isFile()) {
    throw new Error('请输入存在的可执行文件绝对路径');
  }
  const key = pluginId + 'Path';
  if (!toolCandidateWorks(pluginId, { path: normalized, source: 'custom' })) {
    throw new Error(`该文件不是可用的 ${pluginId === 'axel' ? 'Axel' : pluginId === 'curl' ? 'curl' : 'aria2c'} 可执行程序`);
  }
  saveSettings({ [key]: normalized });
  const output = probeToolVersion(normalized, pluginId === 'aria2' ? ariaEnvironment(normalized, directEnvironment()) : directEnvironment()).stdout || '';
  const match = output.match(pluginId === 'axel' ? /Axel\s+([\d.]+)/i : pluginId === 'curl' ? /curl\s+([\d.]+)/i : /aria2\s+version\s+([\d.]+)/i);
  return { success: true, path: normalized, version: match ? match[1] : null };
});

function findExtractedPluginBinary(rootDir, exeBaseName) {
  if (!rootDir || !fs.existsSync(rootDir)) return null;
  const targets = process.platform === 'win32'
    ? [`${exeBaseName}.exe`.toLowerCase(), exeBaseName.toLowerCase()]
    : [exeBaseName.toLowerCase()];
  const stack = [rootDir];
  let visited = 0;
  while (stack.length && visited < 200) {
    const current = stack.pop();
    visited++;
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && targets.includes(entry.name.toLowerCase())) {
        return full;
      }
    }
  }
  return null;
}

ipcMain.handle('plugin-download-spec', async (_event, { pluginId }) => {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const specs = {
    aria2: isWin
      ? { fileName: 'aria2-1.37.0-win-64bit-build1.zip', url: 'https://gh-proxy.org/https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip', fallbackUrl: 'https://github.com/aria2/aria2/releases/download/release-1.37.0/aria2-1.37.0-win-64bit-build1.zip', autoInstall: true }
      : isMac
        ? { fileName: 'aria2-macos-arm64.tar.gz', url: 'https://biodown-pro.ye.aimeals.cn/downloads/plugins/aria2-macos-arm64.tar.gz', fallbackUrl: 'https://biodown-pro.ye.aimeals.cn/downloads/plugins/aria2-macos-arm64.tar.gz', autoInstall: true }
        : null,
    axel: isWin
      ? { fileName: 'axel-windows-x64.zip', url: 'https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-windows-x64.zip', fallbackUrl: 'https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-windows-x64.zip', autoInstall: true }
      : isMac
        ? { fileName: 'axel-macos-arm64.tar.gz', url: 'https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-macos-arm64.tar.gz', fallbackUrl: 'https://biodown-pro.ye.aimeals.cn/downloads/plugins/axel-macos-arm64.tar.gz', autoInstall: true }
        : null,
    curl: isWin
      ? { fileName: 'curl-win64-mingw.zip', url: 'https://curl.se/windows/latest.cgi?p=win64-mingw.zip', fallbackUrl: 'https://curl.se/windows/', autoInstall: true }
      : null,
    native: { fileName: 'biodl-engine-0.1.0.tgz', url: 'https://gh-proxy.org/https://github.com/sandy9707/BioDownloader-Engine/releases/download/v0.1.0/biodl-engine-0.1.0.tgz', fallbackUrl: 'https://github.com/sandy9707/BioDownloader-Engine/releases/download/v0.1.0/biodl-engine-0.1.0.tgz', autoInstall: false }
  };
  const spec = specs[pluginId];
  if (!spec) return { supported: false, pluginId };
  return { supported: true, pluginId, ...spec };
});

ipcMain.handle('plugin-install-archive', async (_event, { pluginId, archivePath }) => {
  if (!['axel', 'aria2', 'curl'].includes(pluginId)) {
    throw new Error('该插件不支持自动解压安装');
  }
  const src = path.resolve(String(archivePath || '').trim());
  if (!archivePath || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
    throw new Error('下载的插件压缩包不存在');
  }
  const targetDir = path.join(app.getPath('userData'), 'plugins', pluginId);
  if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  const lower = src.toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar.bz2')) {
    const out = spawnSync('tar', ['-xf', src, '-C', targetDir], { encoding: 'utf8', windowsHide: true });
    if (out.status !== 0) throw new Error('解压插件包失败: ' + (out.stderr || out.error?.message || `退出码 ${out.status}`));
  } else if (lower.endsWith('.zip')) {
    const cmd = process.platform === 'win32' ? 'tar' : 'unzip';
    const args = process.platform === 'win32' ? ['-xf', src, '-C', targetDir] : ['-o', src, '-d', targetDir];
    const out = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
    if (out.status !== 0) throw new Error('解压 ZIP 插件包失败: ' + (out.stderr || out.error?.message || `退出码 ${out.status}`));
  } else {
    throw new Error('暂不支持自动解压该格式的插件包');
  }
  const exeName = pluginId === 'aria2' ? 'aria2c' : pluginId;
  const binPath = findExtractedPluginBinary(targetDir, exeName);
  if (!binPath) throw new Error(`插件压缩包中未找到 ${exeName} 可执行文件`);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(binPath, 0o755); } catch (_) {}
  }
  if (!toolCandidateWorks(pluginId, { path: binPath, source: 'custom' })) {
    throw new Error(`解压后的 ${exeName} 无法正常运行`);
  }
  saveSettings({ [pluginId + 'Path']: binPath });
  const output = probeToolVersion(binPath, pluginId === 'aria2' ? ariaEnvironment(binPath, directEnvironment()) : directEnvironment()).stdout || '';
  const match = output.match(pluginId === 'axel' ? /Axel\s+([\d.]+)/i : pluginId === 'curl' ? /curl\s+([\d.]+)/i : /aria2\s+version\s+([\d.]+)/i);
  return { success: true, path: binPath, version: match ? match[1] : null };
});

ipcMain.handle('open-external-url', async (event, { url }) => {
  try {
    const target = new URL(url);
    if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) {
      return { success: false, message: '仅支持打开 HTTP/HTTPS 网页链接' };
    }
    await shell.openExternal(url);
    return { success: true };
  } catch (err) {
    console.error('Failed to open external url:', err.message);
    return { success: false, message: err.message };
  }
});

const { measureNetwork, measureDownloader } = require('./src/main/speedtest');
const speedtestSources = require('./shared/speedtest-sources');
const { createSpeedtestSessions, waitForSpeedtestAdmission } = require('./src/main/speedtest-sessions');
const speedtestSessions = createSpeedtestSessions();
const speedtestWindows = new Map();
const documentUrl = file => require('url').pathToFileURL(path.join(__dirname, file)).href;
function isLocalDocument(event, file) {
  return event.senderFrame && event.sender.mainFrame === event.senderFrame &&
    event.senderFrame.url === documentUrl(file) && event.sender.getURL() === documentUrl(file);
}
ipcMain.handle('open-speedtest-page', async event => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !isLocalDocument(event, 'index.html')) throw new Error('请从下载中心打开测速');
  const speedtestWindow = new BrowserWindow({
    width: 900,
    height: 620,
    title: '下载测速 · BioDownloader Lite',
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  });
  const contents = speedtestWindow.webContents;
  speedtestWindows.set(contents, event);
  const dispose = () => { void speedtestSessions.dispose(contents); };
  contents.on('did-start-navigation', (_e, _url, inPlace, mainFrame) => { if (!inPlace && mainFrame) dispose(); });
  contents.on('render-process-gone', dispose);
  contents.once('destroyed', () => { dispose(); speedtestWindows.delete(contents); });
  await speedtestWindow.loadFile(path.join(__dirname, 'speedtest.html'));
  return { success: true };
});

function speedtestOwner(event) {
  if (isElectron && (!speedtestWindows.has(event.sender) || !isLocalDocument(event, 'speedtest.html'))) throw new Error('请从下载中心打开测速');
  return event.speedtestOwner ?? event.sender;
}
function reportSpeedtest(event, requestId, testType, source, signal) {
  return data => {
    if (!event.sender.isDestroyed?.() && !signal.aborted) event.sender.send('speedtest-progress', { ...data, requestId, testType, source });
  };
}
ipcMain.handle('close-speedtest-page', async event => {
  const owner = speedtestOwner(event);
  await speedtestSessions.dispose(owner);
  BrowserWindow.fromWebContents(event.sender)?.close();
});
ipcMain.handle('speedtest-stop', (event, { requestId } = {}) => speedtestSessions.stop(speedtestOwner(event), requestId));
ipcMain.handle('speedtest-network', (event, { requestId, timeoutMs } = {}) => speedtestSessions.start(speedtestOwner(event), 'network', requestId, (signal, id) =>
  measureNetwork({ url: speedtestSources.network, timeoutMs, signal, onProgress: reportSpeedtest(event, id, 'network', null, signal) })));
ipcMain.handle('speedtest-downloader', (event, { requestId, source = 'sra', timeoutMs } = {}) => {
  if (!Object.hasOwn(speedtestSources.samples, source)) throw new Error('测速来源不可用');
  return speedtestSessions.start(speedtestOwner(event), source, requestId, async (signal, id) => {
    // Electron's exact main-document gate stays intact. Only its own local
    // speedtest child may borrow the opener's admission for this fixed sample.
    const downloadAuthorization = await waitForSpeedtestAdmission(
      captureDownloadAuthorization(isElectron ? speedtestWindows.get(event.sender) : event), signal);
    signal.throwIfAborted();
    const url = speedtestSources.samples[source].url;
    const engine = selectEngine({ url }, getSettings());
    const binary = engine === 'aria2' ? await ensureAria2Plugin() : engine === 'axel' ? getAxelBinaryPath() : null;
    signal.throwIfAborted(); assertDownloadAuthorization(downloadAuthorization, false);
    return measureDownloader({ url, engine, binary, timeoutMs, signal,
      beforeEngineStart: () => assertDownloadAuthorization(downloadAuthorization),
      onProgress: reportSpeedtest(event, id, 'downloader', source, signal) });
  });
});

ipcMain.handle('get-app-version', () => {
  return process.env.BIODL_SERVER_VERSION || app.getVersion();
});

const cncbPage = require('./src/main/cncb-source').createCncbPage((url, options) => options.method ? axios.request({url,...options}) : axios.get(url, options), { store: cncbCooldownStore });
const rawDiscoverCncbSource = require('./src/main/cncb-source').createCncbSource((url, options) => axios.get(url, options), cheerio.load, { page: cncbPage });

// Host-private authority: renderer provenance labels never authorize recovery.
const cncbOfficialManifests = new Map();
const craProjectCache = new Map();
const craRunFilesCache = new Map();
const crrToCraMeta = new Map();
const craMd5Loads = new Map();
const enaProjectPrefetched = new Map();

async function ensureCraMd5Loaded(cra, seg) {
  if (!cra || !seg) return;
  const key = `${cra}|${seg}`;
  if (craMd5Loads.has(key)) return craMd5Loads.get(key);
  const task = (async () => {
    try {
      const md5Resp = await axios.get(`https://download.cncb.ac.cn/${seg}/${cra}/md5sum.txt`, {
        headers: { 'User-Agent': 'BioDownloader/0.2' },
        responseType: 'text',
        timeout: 10000,
        proxy: false
      });
      const lineRx = new RegExp(`^([a-f0-9]{32})\\s+\\*?/?${cra}/(CRR\\d+)/([\\w.-]+)\\s*$`, 'i');
      const filesByRun = new Map();
      for (const line of String(md5Resp.data || '').split(/\r?\n/)) {
        const m = line.trim().match(lineRx);
        if (!m) continue;
        const md5 = m[1].toLowerCase();
        const run = m[2].toUpperCase();
        const name = m[3];
        const url = `https://download.cncb.ac.cn/${seg}/${cra}/${run}/${name}`;
        if (!filesByRun.has(run)) filesByRun.set(run, []);
        const arr = filesByRun.get(run);
        if (!arr.some(f => f.name === name)) {
          arr.push({ name, url, md5, format: 'fastq', manifestProvenance: 'cncb-official-manifest' });
        }
      }
      const expires = Date.now() + 15 * 60 * 1000;
      for (const [run, files] of filesByRun.entries()) {
        craRunFilesCache.set(run, { files, expires });
      }
    } catch { /* fallback to per-run CNCB discovery */ }
  })();
  craMd5Loads.set(key, task);
  await task;
}

function prefetchEnaProjectBatch(accession) {
  const proj = String(accession || '').trim().toUpperCase();
  if (!/^(?:PRJNA|PRJEB|PRJDB|SRP|ERP|DRP)\d+$/.test(proj)) return;
  const expires = enaProjectPrefetched.get(proj);
  if (expires && expires > Date.now()) return;
  enaProjectPrefetched.set(proj, Date.now() + 15 * 60 * 1000);
  const url = `https://www.ebi.ac.uk/ena/portal/api/filereport?accession=${encodeURIComponent(proj)}&result=read_run&fields=run_accession,library_layout,fastq_ftp,fastq_md5,fastq_bytes&format=json&limit=1000`;
  axios.get(url, { timeout: 15000, proxy: false })
    .then(resp => { if (Array.isArray(resp.data)) enaIntegrity.seedBatch(resp.data); })
    .catch(() => { enaProjectPrefetched.delete(proj); });
}

async function discoverCncbSource(run, options = {}) {
  const normalizedRun = String(run || '').trim().toUpperCase();
  const fastqOnly = Boolean(options?.fastqOnly);
  if (!fastqOnly || /^CRR\d+$/.test(normalizedRun)) {
    let cachedCra = craRunFilesCache.get(normalizedRun);
    if ((!cachedCra || cachedCra.expires <= Date.now()) && /^CRR\d+$/.test(normalizedRun)) {
      const meta = crrToCraMeta.get(normalizedRun);
      if (meta && meta.expires > Date.now() && meta.seg) {
        await ensureCraMd5Loaded(meta.cra, meta.seg);
        cachedCra = craRunFilesCache.get(normalizedRun);
      }
    }
    if (cachedCra && cachedCra.expires > Date.now() && cachedCra.files?.length) {
      return { state: 'official_file_link', files: cachedCra.files.map(f => ({ ...f })) };
    }
  }
  const result = await rawDiscoverCncbSource(run, { fastqOnly });
  if (result.state === 'official_file_link') for (const f of result.files || []) {
    if (f.format === 'fastq' && f.manifestProvenance === 'cncb-official-manifest' && f.size > 0 && /^[a-f0-9]{32}$/.test(f.md5)) {
      if (cncbOfficialManifests.size >= 10000) cncbOfficialManifests.delete(cncbOfficialManifests.keys().next().value);
      cncbOfficialManifests.set(f.url, Object.freeze({url:f.url,size:f.size,md5:f.md5,provenance:'cncb-official-manifest'}));
    }
  }
  return result;
}
const projectSources = require('./src/main/project-sources').createProjectSources({
  discover: discoverCncbSource, ena: enaIntegrity, head: (url, options) => axios.head(url, options), concurrency: 16
});

async function verifiedCncbFastq(run) {
  let files;
  if (/^CRR/.test(run)) {
    files = await projectSources.files([run], 'cncb');
    if (files.some(f => f.format !== 'fastq' || f.manifestProvenance !== 'cncb-official-manifest')) throw new Error('官方 GSA 清单未确认 FASTQ');
  } else {
    const { urls, state } = await rawDiscoverCncbSource(run, {fastqOnly:true});
    if (!urls?.length) throw new Error(`未核实 CNCB FASTQ 链接（${state}）`);
    const original = await enaIntegrity.list(run);
    if (!original.length || urls.length !== original.length) throw new Error('镜像与 ENA 完整文件清单不符');
    files = original.map(f => {
      const matching = urls.filter(url => new URL(url).pathname.split('/').pop() === f.name);
      if (matching.length !== 1 || !f.size || !f.md5) throw new Error('未确认同一 Run 的完整 FASTQ 文件、大小和 MD5');
      return {...f, url:matching[0], source:'cncb', format:'fastq', networkMode:'direct'};
    });
  }
  for (const file of files) await require('./src/main/fastq-source-choice').probeFastq(file, axios);
  return files;
}

// --- 文件大小检验 ---
ipcMain.handle('check-download-size', async (event, { type, inputVal, source }) => {
  const ids = inputVal.split(/[\s,\n;]+/).map(x => x.trim()).filter(Boolean);
  if (ids.length === 0) {
    throw new Error('请输入正确的编号或链接');
  }

  const files = [];
  if (['ebi_raw','ena_raw'].includes(type)) {
    return require('./src/main/fastq-source-choice').chooseFastq(ids, source || 'ena', {
      cncb: verifiedCncbFastq,
      ena: source ? run => projectSources.files([run], 'ena') : async run => (await enaIntegrity.list(run)).map(f => ({...f, folder:run, source:'ena', format:'fastq'}))
    });
  }
  if (source) {
    if (!((type === 'sra_raw' && ['cncb', 'aws'].includes(source)) || (['ebi_raw', 'ena_raw'].includes(type) && source === 'ena'))) throw new Error('指定来源与文件格式不匹配');
    return projectSources.files(ids, source);
  }

  if (type === 'sra_raw') {
    // Resolve each official domestic link before considering the SRR archive
    // fallback. Size and validators belong only to the selected representation.
    for (const input of ids) {
      const acc = input.toUpperCase();
      if (!/^(SRR|ERR|DRR|CRR)\d+$/.test(acc)) throw new Error(`无效 SRA Run 编号：${input}`);
      if (/^CRR/.test(acc)) { files.push(...await projectSources.files([acc], 'cncb')); continue; }
      const domestic = await discoverCncbSource(acc);
      let url = domestic.url, source = 'cncb';
      if (!url) {
        if (!/^SRR\d+$/.test(acc)) throw new Error(`${acc} 未取得官方 SRA 链接（CNCB：${domestic.state}），不会猜测 AWS 路径`);
        const verified = await projectSources.files([acc], 'aws');
        files.push(...verified.map(file => ({ ...file, sourceDiscovery: domestic })));
        continue;
      }
      const size = await headRequestSize(url);
      files.push({ name: `${acc}.sra`, url, size, source, format: 'sra', networkMode: 'direct', sourceDiscovery: domestic });
    }
  } else if (type === 'geo_suppl') {
    const { resolveGeoAccession } = require('./src/main/geo-resolver');
    for (const acc of ids) {
      try {
        const resolved = await resolveGeoAccession(acc, { axios, cheerioLoad: cheerio.load, headRequestSize });
        files.push(...resolved.files);
      } catch (err) {
        throw new Error(`获取 GEO ${acc} 页面失败: ` + err.message);
      }
    }
  } else if (type === 'zenodo') {
    for (const rawId of ids) {
      try {
        const match = rawId.match(/(?:records?\/|zenodo\.|\b)(\d+)\b/i);
        if (!match) {
          throw new Error(`无法识别 Zenodo 记录编号: ${rawId}`);
        }
        const recordId = match[1];
        const apiUrl = `https://zenodo.org/api/records/${recordId}`;

        const res = await axios.get(apiUrl, { timeout: 15000, proxy: false });

        if (!res.data || !Array.isArray(res.data.files) || res.data.files.length === 0) {
          throw new Error(`[Zenodo ${recordId}] 未找到任何附件数据`);
        }

        const resolvedFiles = await Promise.all(res.data.files.map(async (fileItem) => {
          const fileUrl = fileItem.links?.content || fileItem.links?.self || `https://zenodo.org/records/${recordId}/files/${fileItem.key}/content`;
          const fileName = fileItem.key || fileItem.filename || fileUrl.substring(fileUrl.lastIndexOf('/') + 1);
          let size = typeof fileItem.size === 'number' ? fileItem.size : 0;
          if (size === 0) {
            size = await headRequestSize(fileUrl);
          }
          return { name: fileName, url: fileUrl, size, folder: 'zenodo_' + recordId };
        }));

        files.push(...resolvedFiles);
      } catch (err) {
        throw new Error(`获取 Zenodo 记录 [${rawId}] 失败: ` + err.message);
      }
    }
  } else if (type === 'huggingface') {
    for (const item of ids) {
      try {
        if (item.startsWith('http://') || item.startsWith('https://')) {
          const url = item;
          const fileName = url.substring(url.lastIndexOf('/') + 1) || 'hf_file_' + Date.now();
          const size = await headRequestSize(url);
          files.push({ name: fileName, url, size, folder: 'huggingface' });
          continue;
        }

        let repoId = item.trim().replace(/^https?:\/\/huggingface\.co\//i, '').replace(/^(datasets|models)\//i, '');
        let isDataset = item.toLowerCase().includes('/datasets/') || item.startsWith('datasets/');
        let finalRepoType = isDataset ? 'datasets' : 'models';

        // 递归请求树节点列表，过滤排除目录 tree 节点，仅保留真实的 file/blob 节点
        const fetchTreeFiles = async (rId, repoType, subPath = '') => {
          const treeUrl = subPath
            ? `https://huggingface.co/api/${repoType}/${rId}/tree/main/${subPath}`
            : `https://huggingface.co/api/${repoType}/${rId}/tree/main`;
          
          const res = await axios.get(treeUrl, { timeout: 15000, proxy: false });

          if (!res.data || !Array.isArray(res.data)) return [];

          const fileList = [];
          for (const node of res.data) {
            if (node.type === 'file' || node.type === 'blob') {
              fileList.push(node);
            } else if (node.type === 'directory' || node.type === 'tree') {
              const subFiles = await fetchTreeFiles(rId, repoType, node.path);
              fileList.push(...subFiles);
            }
          }
          return fileList;
        };

        let fileNodes = [];
        try {
          fileNodes = await fetchTreeFiles(repoId, finalRepoType);
        } catch (e1) {
          finalRepoType = finalRepoType === 'datasets' ? 'models' : 'datasets';
          fileNodes = await fetchTreeFiles(repoId, finalRepoType);
        }

        if (fileNodes.length === 0) {
          throw new Error(`[HF ${item}] 未找到任何可下载的数据文件`);
        }

        const resolvedFiles = await Promise.all(fileNodes.map(async (node) => {
          const rpath = node.path;
          const fileName = rpath.substring(rpath.lastIndexOf('/') + 1);
          const fileUrl = finalRepoType === 'datasets'
            ? `https://huggingface.co/datasets/${repoId}/resolve/main/${rpath}`
            : `https://huggingface.co/${repoId}/resolve/main/${rpath}`;
          
          let size = typeof node.size === 'number' && node.size > 0 ? node.size : 0;
          if (size === 0) {
            size = await headRequestSize(fileUrl);
          }
          const folderName = 'hf_' + repoId.replace(/\//g, '_');
          return { name: fileName, url: fileUrl, size, folder: folderName };
        }));

        files.push(...resolvedFiles);
      } catch (err) {
        throw new Error(`获取 Hugging Face 存储库 [${item}] 失败: ` + err.message);
      }
    }
  } else if (type === 'ftp' || type === 'sftp') {
    const promises = ids.map(async (link) => {
      const size = await headRequestSize(link);
      const name = fileNameFromUrl(link) || (`${type}_file_` + Date.now());
      const isFtp = type === 'ftp' || link.startsWith('ftp://') || link.startsWith('ftps://');
      const isSftp = type === 'sftp' || link.startsWith('sftp://');
      return { name, url: link, size, isFtp, isSftp };
    });
    const results = await Promise.all(promises);
    files.push(...results);
  } else if (type === 'links') {
    const promises = ids.map(async (link) => {
      // NCBI 动态导出链接依赖浏览器会话(Cookie),独立下载器拿不到,标记 blocked 交由前端弹窗说明,不入队
      if (isSessionBoundNcbiLink(link)) {
        return {
          name: fileNameFromUrl(link) || 'viewer.cgi',
          url: link,
          size: 0,
          blocked: true
        };
      }
      const size = await headRequestSize(link);
      const name = fileNameFromUrl(link) || ('file_' + Date.now());
      const isFtp = link.startsWith('ftp://') || link.startsWith('ftps://');
      const isSftp = link.startsWith('sftp://');
      return { name, url: link, size, isFtp, isSftp };
    });
    const results = await Promise.all(promises);
    files.push(...results);
  }

  return files;
});

// Full metadata enumeration does not choose the eventual file host or format.
const resolveNcbiRuns = require('./src/main/ncbi-runs').createNcbiRunResolver((url, options) => axios.get(url, options));
const resolveAccessionRuns = require('./src/main/accession-metadata').createAccessionResolver((url, options) => axios.get(url, options), cheerio.load, resolveNcbiRuns, { page: cncbPage });
const { mapProjects, studyRuns } = require('./src/main/project-accession');
const { queryHraProject } = require('./src/main/hra-project');
const hraEvidence = require('./src/main/hra-file-evidence').createHraFileEvidence();
const getHraFileEvidence = hraEvidence.get;
// Host-only observers invalidate admitted native transfers before another query
// can replace their access evidence. Cancellation still waits for worker close.
const hraNativeObservers = new Set();
const hraProbe = require('./src/main/hra-probe').createHraProbe({
  resolveRun: input => require('./src/main/hra-project').resolveHraRun(input, {page:cncbPage}),
  enrich: input => require('./src/main/hra-project').readHraEnrichment(input, {page:cncbPage})
});
const projectMetadataJobs = new Map();
ipcMain.handle('query-bioproject', async (event, { project, checkId, mode }) => {
  const key = projectCheckKey(event, checkId);
  const controller = new AbortController();
  if (key) projectMetadataJobs.set(key, controller);
  const queryMode = String(mode || 'files').trim().toLowerCase() === 'project' ? 'project' : 'files';
  try {
    const rawTokens = String(project || '').trim().toUpperCase().split(/[\s,，;；]+/).filter(Boolean);
    const tokens = [...new Set(rawTokens)];
    const accession = tokens[0] || '';
    if (!accession) throw new Error('请输入有效的项目或测序编号');

    const get = (url, options = {}) => axios.get(url, { signal: controller.signal, timeout: 15000, ...options });
    const parseCraRunsFast = async (cra) => {
      const cachedProj = craProjectCache.get(cra);
      if (cachedProj && cachedProj.expires > Date.now()) {
        return { ...cachedProj.result, runs: [...cachedProj.result.runs] };
      }
      const browseUrl = `https://ngdc.cncb.ac.cn/gsa/browse/${cra}`;
      const fetchCraPage = async (pageNo) => {
        try {
          const resp = await axios.post(browseUrl, `pageNo=${pageNo}&pageSize=500`, {
            signal: controller.signal,
            timeout: 12000,
            proxy: false,
            headers: {
              Referer: 'https://ngdc.cncb.ac.cn/gsa/browse/',
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': 'BioDownloader/0.2'
            },
            responseType: 'text'
          });
          return String(resp.data || '');
        } catch (err) {
          if (controller.signal.aborted || pageNo > 1) throw err;
          const resp = await get(browseUrl, {
            headers: { Referer: 'https://ngdc.cncb.ac.cn/gsa/browse/', 'User-Agent': 'BioDownloader/0.2' },
            responseType: 'text'
          });
          return String(resp.data || '');
        }
      };
      // Stage 1: single fast POST pageSize=500 (~500ms) returns ALL CRR IDs immediately
      // without blocking on download.cncb.ac.cn/.../md5sum.txt!
      const html = await fetchCraPage(1);
      const dlMatch = html.match(new RegExp(`https?://download(?:2)?\\.(?:cncb|big)\\.ac\\.cn/(gsa\\d*)/${cra}`, 'i'));
      const seg = dlMatch ? dlMatch[1] : null;
      const crrSet = new Set();
      const collectCrrs = (text) => {
        const rx = /\bCRR\d{5,}\b/gi;
        let m;
        while ((m = rx.exec(text)) !== null) crrSet.add(m[0].toUpperCase());
      };
      collectCrrs(html);
      const totalMatch = /Total\s+Items:\s*(?:&nbsp;|\s)*(\d+)/i.exec(html);
      const totalItems = totalMatch ? Number(totalMatch[1]) : 0;
      if (totalItems > 500) {
        const totalPages = Math.min(20, Math.ceil(totalItems / 500));
        const extraNums = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
        let idx = 0;
        await Promise.all(Array.from({ length: Math.min(4, extraNums.length) }, async () => {
          while (idx < extraNums.length) {
            const p = extraNums[idx++];
            try { collectCrrs(await fetchCraPage(p)); } catch { /* ignore extra page error */ }
          }
        }));
      }
      if (!crrSet.size && seg) {
        await ensureCraMd5Loaded(cra, seg);
        for (const [r] of craRunFilesCache.entries()) {
          if (/^CRR\d+$/.test(r)) crrSet.add(r);
        }
      }
      if (!crrSet.size) throw new Error(`${cra} 下未发现公开 CRR Run`);
      const expires = Date.now() + 15 * 60 * 1000;
      for (const run of crrSet) {
        crrToCraMeta.set(run, { cra, seg, expires });
      }
      const resObj = { project: cra, runs: [...crrSet], kind: 'cra', officialUrl: browseUrl };
      craProjectCache.set(cra, { result: resObj, expires });
      return resObj;
    };
    const lookupHrrParentHra = async (hrr) => {
      const resp = await get(`https://ngdc.cncb.ac.cn/gsa-human/browse/runDetail/${hrr}`, {
        headers: { Referer: 'https://ngdc.cncb.ac.cn/gsa-human/browse/', 'User-Agent': 'BioDownloader/0.2' },
        responseType: 'text'
      });
      const html = String(resp.data || '');
      const dlMatch = html.match(new RegExp(`https?://download(?:2)?\\.(?:cncb|big)\\.ac\\.cn/gsa-human/(HRA\\d+)/${hrr}/`, 'i'));
      if (dlMatch) return dlMatch[1].toUpperCase();
      const $ = cheerio.load(html);
      let crumbHra = '';
      $('ol.breadcrumb a[href]').each((_, el) => {
        const href = String($(el).attr('href') || '');
        const m = href.match(/\/gsa-human\/browse\/(HRA\d+)/i);
        if (m && !crumbHra) crumbHra = m[1].toUpperCase();
      });
      if (!crumbHra) throw new Error(`未找到 ${hrr} 对应的所属 HRA 项目`);
      return crumbHra;
    };
    const lookupCrrParentCra = async (crr) => {
      const resp = await get(`https://ngdc.cncb.ac.cn/gsa/search?searchTerm=${encodeURIComponent(crr)}`, {
        headers: { 'User-Agent': 'BioDownloader/0.2' },
        responseType: 'text'
      });
      const html = String(resp.data || '');
      const exact = html.match(new RegExp(`/gsa/browse/(CRA\\d+)/${crr}\\b`, 'i'));
      if (exact) return exact[1].toUpperCase();
      const all = [...new Set((html.match(/\/gsa\/browse\/(CRA\d+)/gi) || []).map(s => s.split('/').pop().toUpperCase()))];
      if (all.length === 1) return all[0];
      throw new Error(`未找到 ${crr} 对应的所属 CRA 项目`);
    };

    // Files mode with single/multiple child Runs (SRR/ERR/DRR/CRR): instant 0ms table for ONLY those entered child IDs!
    if (queryMode === 'files' && tokens.every(t => /^(?:[SED]RR|CRR)\d+$/.test(t))) {
      const allCrr = tokens.every(t => /^CRR\d+$/.test(t));
      return {
        project: tokens.join(' / '),
        runs: tokens,
        kind: allCrr ? 'cra' : 'runs',
        officialUrl: allCrr
          ? `https://ngdc.cncb.ac.cn/gsa/search?searchTerm=${encodeURIComponent(tokens[0])}`
          : `https://www.ebi.ac.uk/ena/browser/view/${encodeURIComponent(tokens[0])}`
      };
    }

    // CRA project (fast /gsa/browse + md5sum.txt skeleton)
    if (/^CRA\d+$/.test(accession)) {
      const res = await parseCraRunsFast(accession);
      controller.signal.throwIfAborted();
      return res;
    }

    // CRR child Run in Project mode -> reverse-lookup parent CRA -> full CRA skeleton
    if (/^CRR\d+$/.test(accession) && queryMode === 'project') {
      const parentCra = await lookupCrrParentCra(accession);
      controller.signal.throwIfAborted();
      return await parseCraRunsFast(parentCra);
    }

    // HRR child Run: reverse-lookup parent HRA (in Files mode filter to this HRR; in Project mode show full HRA!)
    if (/^HRR\d+$/.test(accession)) {
      const parentHra = await lookupHrrParentHra(accession);
      controller.signal.throwIfAborted();
      const recordEvidence = hraEvidence.begin(parentHra);
      if (typeof hraNativeObservers !== 'undefined') for (const notify of hraNativeObservers) notify();
      const recordProbe = hraProbe.begin(parentHra);
      const fullResult = await queryHraProject(parentHra, { signal: controller.signal, page: cncbPage });
      controller.signal.throwIfAborted();
      recordEvidence(fullResult);
      recordProbe(fullResult);
      if (queryMode === 'files' && Array.isArray(fullResult.files)) {
        const targetSet = new Set(tokens);
        const filtered = fullResult.files.filter(f => targetSet.has(String(f.run || '').toUpperCase()));
        if (filtered.length) return { ...fullResult, files: filtered, kind: 'hra' };
      }
      return { ...fullResult, kind: 'hra' };
    }

    // GEO: GSM in Project mode -> resolve parent GSE!
    if (/^(?:GSE|GPL|GSM)\d+$/.test(accession)) {
      let targetGeo = accession;
      if (queryMode === 'project' && /^GSM\d+$/.test(accession)) {
        const quickResp = await get(`https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=${encodeURIComponent(accession)}&targ=self&form=text&view=quick`, { responseType: 'text' });
        const m = String(quickResp.data || '').match(/^\s*!Sample_series_id\s*=\s*(GSE\d+)/m);
        if (m) targetGeo = m[1].toUpperCase();
      }
      const { resolveGeoAccession } = require('./src/main/geo-resolver');
      const result = await resolveGeoAccession(targetGeo, {
        axios,
        cheerioLoad: cheerio.load,
        headRequestSize,
        signal: controller.signal,
        mapRunsFromAccessions: async (linkedAcc, sig) => {
          const resolved = await resolveAccessionRuns(linkedAcc, sig);
          return Array.isArray(resolved?.runs) ? resolved.runs : [];
        }
      });
      controller.signal.throwIfAborted();
      return result;
    }

    if (/^HRA\d+$/.test(accession)) {
      const recordEvidence = hraEvidence.begin(accession);
      if (typeof hraNativeObservers !== 'undefined') for (const notify of hraNativeObservers) notify();
      const recordProbe = hraProbe.begin(accession);
      const result = await queryHraProject(accession, {
        signal: controller.signal, page: cncbPage
      });
      controller.signal.throwIfAborted();
      recordEvidence(result);
      recordProbe(result);
      return { ...result, kind:'hra' };
    }
    if (/^[SED]RP\d+$/.test(accession)) {
      prefetchEnaProjectBatch(accession);
      const result = await studyRuns(accession, get, controller.signal);
      controller.signal.throwIfAborted();
      return result;
    }
    // Multiple child IDs in Project mode -> merge all parent projects' Runs!
    if (queryMode === 'project' && tokens.length > 1) {
      const parentSet = new Set();
      const mergedRuns = [];
      const seenRun = new Set();
      for (const tok of tokens) {
        const projs = await mapProjects(tok, get, controller.signal);
        controller.signal.throwIfAborted();
        for (const p of projs.slice(0, 1)) {
          if (parentSet.has(p)) continue;
          parentSet.add(p);
          const sub = await resolveAccessionRuns(p, controller.signal);
          for (const r of (sub?.runs || [])) {
            if (!seenRun.has(r)) { seenRun.add(r); mergedRuns.push(r); }
          }
        }
      }
      return { project: [...parentSet].join(' / '), runs: mergedRuns };
    }
    const projects = await mapProjects(accession, get, controller.signal);
    controller.signal.throwIfAborted();
    if (projects.length > 1) return { projects, requiresSelection: true };
    prefetchEnaProjectBatch(projects[0]);
    const result = await resolveAccessionRuns(projects[0], controller.signal);
    controller.signal.throwIfAborted();
    return { ...result, project: projects[0] };
  } finally { if (key && projectMetadataJobs.get(key) === controller) projectMetadataJobs.delete(key); }
});
function projectCheckKey(event, id) {
  if (id == null) return undefined;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9:_-]{1,96}$/.test(id)) throw new Error('无效核验请求编号');
  return `${event?.sender?.id ?? 'loopback'}:${id}`;
}
ipcMain.handle('check-project-source', async (event, { runs, source, checkId, formatMode, forceRefresh }) => projectSources.check(runs, source, projectCheckKey(event, checkId), formatMode, Boolean(forceRefresh)));
ipcMain.handle('check-hra-source', async (event, input) => hraProbe.check(input, projectCheckKey(event, input.checkId)));
ipcMain.handle('cancel-project-check', async (event, { checkId }) => { const key = projectCheckKey(event, checkId); const metadata = projectMetadataJobs.get(key); metadata?.abort(); const hra = hraProbe.cancel(key); const ordinary = projectSources.cancel(key); return Boolean(metadata || hra || ordinary); });
ipcMain.handle('query-biosample', async (event, { biosample }) => {
  const acc = String(biosample || '').trim().toUpperCase();
  if (!/^(?:SAMN|SAMEA|SAMD)\d+$/.test(acc)) throw new Error('请输入有效的 BioSample 编号，例如 SAMN30029129');
  return { ...await resolveAccessionRuns(acc), biosample: acc };
});
ipcMain.handle('start-download', async (event, { files, targetDir, maxConcurrent }) => {
  if (!Array.isArray(files) || !files.length) throw new Error('下载队列为空，请先检验链接生成任务');
  const explicitIds = new Set();
  for (const file of files) {
    if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error('无效下载任务');
    if (file.isUpdate) throw new Error('Lite 不支持更新包任务，请使用普通直链下载并选择保存目录');
    if (file.originalIndex !== undefined) {
      if (!Number.isSafeInteger(file.originalIndex) || file.originalIndex < 0) throw new Error('任务编号必须为非负安全整数');
      if (explicitIds.has(file.originalIndex)) throw new Error('同一批次任务编号不能重复');
      explicitIds.add(file.originalIndex);
    }
  }
  if (typeof targetDir !== 'string' || !targetDir) throw new Error('请先选择下载保存目录');
  // Opt-in only. Capture installation identity before the first await, including
  // the uninstalled state: a new install during preparation must not inherit a
  // default-mode admission. No mkdir/history/worker/request precedes this gate.
  const tailInstallation = installedTailEvidence, tailGeneration = tailEvidenceGeneration;
  // Capture only host-owned records before any await or shared source-lane wait.
  // Never take an authorization capability from renderer task fields.
  const admittedHraRecords = new Map(files.map(file => [file.url, getHraFileEvidence(file.url)]));
  const downloadAuthorization = await captureDownloadAuthorization(event);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  const staging = getSettings().stagingEnabled ? getSettings().stagingDir : null;
  if (getSettings().stagingEnabled && !staging) throw new Error('请在设置中指定中转目录');
  if (staging) {
    fs.mkdirSync(staging, { recursive: true });
    const available = await require('./src/main/staging-delivery').available(staging);
    if (files.some(file => !(Number(file.size) > 0))) throw new Error('中转模式需要先检验文件大小，再开始下载');
    const largest = Math.max(...files.map(file => Number(file.size) || 0));
    if (available < largest + 64 * 1048576) throw new Error('中转空间不足以容纳单个最大文件及安全余量');
    const a = fs.statSync(staging), b = fs.statSync(targetDir);
    if (a.dev === b.dev && available < files.reduce((n,f)=>n+(Number(f.size)||0),0) + largest + 64*1048576) throw new Error('中转与最终目录位于同一磁盘，需要同时容纳最终文件和复制中的文件');
  }

  // Existing allocated data does not need to be reserved a second time.
  const { additionalSpace } = require('./src/main/download-space');
  const totalRequiredSpace = await additionalSpace(files, file => path.join(
    targetDir,
    sanitizePathSegment(file.folder) || '',
    sanitizePathSegment(file.name) || 'download'
  ));
  let freeSpace = null;
  try {
    const stats = await fs.promises.statfs(targetDir);
    freeSpace = Number(stats.bavail) * Number(stats.bsize);
  } catch (error) { console.warn('无法读取磁盘剩余空间:', error.message); }
  if (freeSpace !== null && freeSpace < totalRequiredSpace) {
    throw new Error(`磁盘可用空间不足！还需新增 ${(totalRequiredSpace / 1073741824).toFixed(2)} GB，可用 ${(freeSpace / 1073741824).toFixed(2)} GB。任务已保留，请释放空间或更换保存目录后重试`);
  }


  const outcomes = new Map(), acceptedGenerations = new Map();
  const desktopTailHistory = tailInstallation ? require('./src/main/desktop-tail-history') : null;
  const acceptedDesktopTasks = new Map(), desktopWorkerPaths = new Map(), desktopAdoptionCommitted = new Map();
  const ownsTransfer = id => transferStatusSenders.get(id) === sendStatus;
  function releaseTransfer(id) {
    // A retired batch must never clear a replacement task using the same ID.
    if (!ownsTransfer(id)) return;
    cancelledFiles.delete(id); pausedAxelFiles.delete(id);
    ownedTransferIds.delete(id); transferStatusSenders.delete(id);
  }
  function sendStatus(data) {
    if (!ownsTransfer(data.index)) return; // Late worker events cannot mutate a new generation.
    if (data.verification?.tailEvidence && (installedTailEvidence !== tailInstallation || tailEvidenceGeneration !== tailGeneration || data.status === 'cancelled' || cancelledFiles.has(data.index))) {
      const { tailEvidence, ...originalVerification } = data.verification;
      data = { ...data, verification: originalVerification };
    }
    if (transferLiveView) {
      const accepted = acceptedGenerations.get(data.index), current = transferLiveView.get(data.index);
      if (!accepted || !current || accepted !== current.liveToken) return;
      data = { ...data, liveToken: accepted };
    }
    if (desktopTransferOwnership && !transferLiveView)
      data = { ...data, ...desktopTransferOwnership.status(acceptedDesktopTasks.get(data.index), data.savePath) };
    if (desktopTailHistory && !transferLiveView && data.status === 'failed' && data.verification?.tailEvidence) {
      try {
        desktopTailHistory.persistFailure(transfersStore, acceptedDesktopTasks.get(data.index), desktopWorkerPaths.get(data.index), data);
      } catch (error) {
        console.error('保存桌面主机校验证据失败:', error.message);
        const { tailEvidence, ...originalVerification } = data.verification;
        data = { ...data, verification: tailEvidence.status === 'published-history-pending' ? { ...originalVerification, tailEvidence } : originalVerification, historySaveErrorCode: 'TAIL_EVIDENCE_PERSISTENCE_FAILED',
          historySaveError: '传输结果未能保存，请检查数据目录权限或剩余空间' };
      }
    }
    if (desktopTransferOwnership && !transferLiveView && ['completed', 'failed', 'cancelled'].includes(data.status) && !data.verification?.tailEvidence && !desktopAdoptionCommitted.has(data.index)) {
      const task = acceptedDesktopTasks.get(data.index), workerPath = desktopWorkerPaths.get(data.index);
      if (task && desktopTransferOwnership.status(task, workerPath).liveToken) {
        try { desktopTransferOwnership.retire(task, workerPath, data); }
        catch (error) {
          console.error('保存桌面主机终态失败:', error.message);
          // Persistence failure is not a transfer failure. Preserve the original
          // status/path/verification and explicitly report the retained active row.
          data = { ...data, historySaveErrorCode: 'DESKTOP_TERMINAL_PERSISTENCE_FAILED', historySaveError: '传输结果未能保存，主机活动记录已保留；请检查数据目录权限或剩余空间' };
        }
      }
    }
    if (data.status === 'completed' && desktopAdoptionCommitted.has(data.index)) {
      // The independent CAS is authoritative, including originalFailure/transaction
      // metadata. Project that exact terminal; never replace it on the next merge.
      data = { ...data, ...desktopAdoptionCommitted.get(data.index), index: data.index };
    }
    if (['completed', 'failed', 'cancelled', 'paused'].includes(data.status)) outcomes.set(data.index, data);
    const live = transferLiveView?.update(data);
    if (live) data = { ...data, liveToken: live.liveToken, targetDir: live.targetDir, originalIndex: live.originalIndex };
    if (transferLiveView && ['completed', 'failed', 'cancelled', 'paused'].includes(data.status) && !(data.status === 'completed' && data.verification?.tailEvidence?.status === 'adopted')) {
      try { transfersStore.save(transferLiveView.merge(transfersStore.read())); }
      catch (error) {
        console.error('保存服务端传输结果失败:', error.message);
        data = { ...data, historySaveError: '传输结果未能保存，请检查数据目录权限或剩余空间' };
      }
    }
    event.sender.send('download-status', data);
  }
  const MAX_RETRIES = 4; // initial attempt plus at most three network retries
  if (!downloadSlotsInitialized) syncDownloadSlotLimit();
  const explicitConcurrent = Number(maxConcurrent);
  const batchCap = Number.isSafeInteger(explicitConcurrent) && explicitConcurrent > 0 ? explicitConcurrent : Infinity;
  const currentEffectiveConcurrency = () => Math.max(1, Math.min(downloadSlots.getLimit(), batchCap, files.length));
  const lowPowerMode = Boolean(getSettings().lowPowerMode);
  const deepIntegrityCheck = Boolean(getSettings().deepIntegrityCheck);

  let activeCount = 0;
  let fileIndexInQueue = 0;
  let cancelled = false;

  // 保存每个正在下载的文件的取消控制器函数（防止中途取消）
  const cancelTokens = new Map();

  async function downloadSingleFile(file, fileIndex) {
    if (cancelled) return;
    file.networkMode = 'direct';
    const progressIdentity = transferLiveView?.get(fileIndex);
    const tailSourceURL = file.url; // Trusted accepted task closure, not later renderer fields.
    let tailAttempted = false, tailAdopted = false, tailOriginalFailure;
    const tailCurrent = () => installedTailEvidence === tailInstallation && tailEvidenceGeneration === tailGeneration &&
      !cancelled && !cancelledFiles.has(fileIndex) && (!transferLiveView || transferLiveView.get(fileIndex)?.liveToken === progressIdentity?.liveToken);
    let connectionPlan;
    const sendProgress = data => {
      if (!ownsTransfer(fileIndex)) return;
      if (transferLiveView && (!progressIdentity || acceptedGenerations.get(fileIndex) !== progressIdentity.liveToken || transferLiveView.get(fileIndex)?.liveToken !== progressIdentity.liveToken)) return;
      const sample = { ...connectionPlan, ...data, index: fileIndex, ...(progressIdentity ? { liveToken: progressIdentity.liveToken, targetDir: progressIdentity.targetDir } : {}) };
      if (transferLiveView && !transferLiveView.observeProgress(sample)) return;
      event.sender.send('download-progress', sample);
    };

    const safeFolder = sanitizePathSegment(file.folder);
    let fileDestFolder = safeFolder ? path.join(targetDir, safeFolder) : targetDir;

    if (!fs.existsSync(fileDestFolder)) {
      try { fs.mkdirSync(fileDestFolder, { recursive: true }); } catch (e) {}
    }

    // 纵深防御:保存前再清洗一次文件名,杜绝任何来源的非法字符导致 Windows 建文件崩溃
    const safeName = sanitizePathSegment(file.name) || (`download_${Date.now()}`);
    let savePath = path.join(fileDestFolder, safeName);
    // A directory with the same basename is user data, not a partial file.
    // Keep it untouched and use a stable filename so future retries resume it.
    if (fs.existsSync(savePath) && fs.lstatSync(savePath).isDirectory()) {
      const suffix = /^[SED]RR\d+$/i.test(safeName) ? '.sra' : '.download';
      let candidate = path.join(fileDestFolder, safeName + suffix);
      let n = 1;
      while (fs.existsSync(candidate) && fs.lstatSync(candidate).isDirectory()) {
        candidate = path.join(fileDestFolder, safeName + suffix + '.' + n++);
      }
      savePath = candidate;
    }

    if (cancelledFiles.has(fileIndex)) {
      // 任务在排队期间已被用户取消:直接回传取消状态,不再起下载进程
      cancelledFiles.delete(fileIndex);
      sendStatus({ index: fileIndex, fileName: file.name, status: 'cancelled', percentage: 0, speed: '已取消', savePath });
      return;
    }

    const finalSavePath = savePath;
    const recovery = require('./src/main/native-transfer/cncb-recovery');
    const journalDirectory = path.join(app.getPath('userData'), 'cncb-recovery-journals');
    const usingStaging = Boolean(staging && !recovery.hasOrdinaryState(finalSavePath) &&
      !recovery.hasEntry(recovery.recoveryJournalPath(finalSavePath, journalDirectory)));
    if (usingStaging) {
      const key = require('crypto').createHash('sha256').update(finalSavePath + '\n' + file.url).digest('hex');
      fileDestFolder = path.join(staging, key);
      fs.mkdirSync(fileDestFolder, { recursive: true });
      savePath = path.join(fileDestFolder, safeName);
    }
    if (desktopTailHistory) {
      // The adopter anchors the existing parent via realpath. Bind the worker to
      // that same actual path (not a /var alias or a renderer filename guess).
      savePath = path.join(fs.realpathSync(path.dirname(savePath)), path.basename(savePath));
      desktopWorkerPaths.set(fileIndex, savePath);
    }
    let bioGuard = null;
    let nativeResult = null;
    let diagnosticLogPath = null, activeDiagnosticStream = null;
    const pendingDiagnostics = [];
    const recordDiagnostic = record => {
      if (!getSettings().loggingEnabled) return;
      try {
        const line = formatDiagnostic(record);
        if (activeDiagnosticStream && !activeDiagnosticStream.writableEnded && !activeDiagnosticStream.destroyed) activeDiagnosticStream.write(line);
        else { pendingDiagnostics.push(line); if (pendingDiagnostics.length > 128) pendingDiagnostics.shift(); }
      } catch (_) { /* Diagnostics must not change the download result. */ }
    };
    let verification = null, releaseFile = null, releaseStagingReservation = null, backupPath = file.backupPath || null;
    let cncbRecoveryOptions = null;
    let engineForFile, axelBin, deepForFile = deepIntegrityCheck || Boolean(file.redownloadMismatch || file.backupPath);
    try {
    if (desktopTailHistory && transferLiveView) {
      require('./src/main/tail-adoption-history').bindActivePath(transfersStore, acceptedDesktopTasks.get(fileIndex), savePath, () => {
        if (!tailCurrent()) throw new Error('Host generation no longer current');
      });
    }
    if (desktopTransferOwnership && desktopTailHistory && !transferLiveView) {
      desktopTransferOwnership.register(acceptedDesktopTasks.get(fileIndex), savePath, () => {
        if (!tailCurrent()) throw new Error('Desktop host generation no longer current');
      });
    }
    if (usingStaging) {
      const reserveRes = await stagingSpaceLedger.tryReserve(
        fileIndex,
        staging,
        savePath,
        Number(file.size || 0),
        require('./src/main/staging-delivery').available
      );
      if (!reserveRes.ok) throw new Error('中转剩余空间不足，已保留断点');
      releaseStagingReservation = reserveRes.release;
    }
    releaseFile = downloadFiles.claimFile(savePath);
    const journalPath = recovery.recoveryJournalPath(savePath, journalDirectory);
    const hasRecoveryJournal = recovery.hasEntry(journalPath);
    const knownMismatch = await downloadFiles.priorMismatch(savePath, file.url);
    const repairEligible = Boolean(require('./src/main/fastq-repair-source').repairSource(file, { expectedSize: file.size, expectedMd5: file.md5 }, { deep: deepForFile, allowUnresolved: true }));
    if (!hasRecoveryJournal && !downloadFiles.hasResume(savePath) && file.repairOverwriteInPlace) {
      // One-click repair fallback: overwrite original file directly without creating duplicate backups.
      try { if (fs.existsSync(savePath) && fs.lstatSync(savePath).isFile()) fs.unlinkSync(savePath); } catch (_) {}
      deepForFile = true;
    } else if (!hasRecoveryJournal && !downloadFiles.hasResume(savePath) && (file.redownloadMismatch || (knownMismatch && !repairEligible))) {
      backupPath = await downloadFiles.preserveForRedownload(savePath);
      deepForFile = true;
    }
    const engineSettings = getSettings();
    // Old history/retry rows persist the observed engine. QTrans is automatic:
    // recheck its official evidence for this generation, including missing clients.
    if (file.engine === 'qtrans') delete file.engine;
    const nativeBinding = await require('./src/main/native-transfer/journal').readJournalBinding(
      hasRecoveryJournal ? journalPath : savePath + '.biodl-journal', { url: file.url });
    const downloadPlan = resolveDownloadPlan(file, engineSettings, savePath, { nativeBinding });
    const ordinaryEngine = downloadPlan.engine;
    engineForFile = ordinaryEngine;
    const curlRange = downloadPlan.rangeTransport === 'curl-range';
    const admittedHraEvidence = admittedHraRecords.get(file.url);
    const assertHraAccess = () => {
      if (admittedHraEvidence && !hraEvidence.isCurrent(admittedHraEvidence)) {
        throw Object.assign(new Error('HRA 访问授权已变更，请重新查询文件；现有数据已保留'), { code: 'HRA_ACCESS_REVOKED' });
      }
    };
    assertHraAccess();
    if (curlRange) {
      deepForFile = true;
      const official = getHraFileEvidence(file.url) || cncbOfficialManifests.get(file.url);
      if (official) {
        if ((file.md5 && official.md5 && String(file.md5).toLowerCase() !== String(official.md5).toLowerCase()) ||
            (file.size && official.size && Number(file.size) !== Number(official.size))) {
          throw Object.assign(new Error('文件参考值与官方清单不一致，已停止下载'), { code: 'RECOVERY_MANIFEST' });
        }
        if (official.md5) file.md5 = official.md5;
        if (official.size) file.size = official.size;
      }
    }
    // Fetch metadata alongside the transfer, including old saved tasks/direct ENA links.
    const referencePromise = enaIntegrity.reference(file, { deep: deepForFile });
    const checkControl = async (context = {}) => {
      assertHraAccess();
      if (context.signal?.aborted) throw context.signal.reason;
      if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
      // Keep the same task alive while hashing is paused, as with a suspended Axel.
      // Resuming must not start a second download or bypass integrity checks.
      while (pausedAxelFiles.has(fileIndex)) {
        await require('./src/main/integrity-pause').waitIntegrityResume(activeIntegrityChecks.get(fileIndex), context.signal);
        if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
      }
    };
    const deliverStagedSequentially = async () => {
      const { deliveryLockKeySync } = require('./src/main/storage-inspector');
      const { deliver } = require('./src/main/staging-delivery');
      const volKey = deliveryLockKeySync(path.dirname(finalSavePath));
      const isCancelledNow = () => cancelled || cancelledFiles.has(fileIndex);
      const releaseDelivery = await stagingDeliveryQueue.acquire(
        volKey,
        isCancelledNow,
        () => sendStatus({ index: fileIndex, status: 'downloading', phase: 'delivering', savePath, speed: '等待外置盘顺序搬运队列…' })
      );
      activeIntegrityChecks.set(fileIndex, { wake: () => {} });
      try {
        await deliver(savePath, finalSavePath, checkControl, {
          allowNoHardlinkFallback: true,
          onProgress: ({ phase, copiedBytes, totalBytes }) => {
            const pct = totalBytes > 0 ? Math.min(100, Math.floor((copiedBytes * 100) / totalBytes)) : 100;
            const msg = phase === 'verifying'
              ? `正在核验搬运文件：${pct}%`
              : `正在顺序搬运至目标盘：${pct}%`;
            sendStatus({ index: fileIndex, status: 'downloading', phase: 'delivering', savePath, speed: msg });
          }
        });
      } catch (error) {
        if (error.publishedPath === finalSavePath) savePath = finalSavePath;
        throw require('./src/main/staging-outcome').annotateDeliveryFailure(error, finalSavePath);
      } finally {
        activeIntegrityChecks.delete(fileIndex);
        releaseDelivery();
      }
      if (releaseStagingReservation) { releaseStagingReservation(); releaseStagingReservation = null; }
      savePath = finalSavePath;
      await downloadFiles.persistVerification(savePath, file.url, verification);
    };
    const integrityFields = () => ({ verification, md5: file.md5 || null, size: file.size, engine: engineForFile, rangeTransport: engineForFile === 'native' ? downloadPlan.rangeTransport || 'axios' : null, backupPath, ...(tailOriginalFailure ? { originalFailure: tailOriginalFailure } : {}) });
    async function checkIntegrity(existing = false) {
      activeIntegrityChecks.set(fileIndex, { wake: () => {} });
      let lastProgressAt = 0;
      try {
        await checkControl();
        sendStatus({ index: fileIndex, status: 'downloading', phase: 'verifying', speed: deepForFile ? '正在获取文件校验信息…' : '正在快速检查文件…', savePath });
        const reference = await referencePromise;
        await checkControl();
        if (bioGuard && !reference.expectedSize) reference.expectedSize = bioGuard.size;
        if (reference.expectedMd5) file.md5 = reference.expectedMd5;
        if (reference.expectedSize) file.size = reference.expectedSize;
        // A pre-existing same-size file is not evidence of this download. An
        // expected digest must be checked even when optional deep checks are off.
        // Guarded sources retain their existing remote/local sample verification.
        if (existing && reference.expectedMd5) deepForFile = true;
        if (existing && !reference.expectedMd5 && !bioGuard) {
          throw Object.assign(new Error('目标已有同名同大小文件，但缺少可信来源或 MD5 证据；已保留原文件，请改名或选择其他目录后重试'), { code: 'EXISTING_FILE_CONFLICT' });
        }
        // Guard source generation was fixed at preparation. Verify local samples
        // only after optional official-MD5 repair, never bypass them on success.
        let transport = null;
        verification = await verifyFile(savePath, reference, {
          deep: deepForFile, checkControl,
          onProgress: (bytes, total) => {
            const now = Date.now();
            if (now - lastProgressAt < 500 && bytes !== total) return;
            lastProgressAt = now;
            sendStatus({
              index: fileIndex, status: 'downloading', phase: 'verifying', savePath,
              speed: `正在校验 MD5：${total ? Math.floor(bytes * 100 / total) : 100}%`, md5: file.md5, size: file.size
            });
          }
        });
        if (verification.status === 'mismatch') {
          const repairController = new AbortController();
          activeIntegrityChecks.get(fileIndex).cancel = () => repairController.abort();
          const priorCancel = cancelTokens.get(fileIndex);
          cancelTokens.set(fileIndex, () => { repairController.abort(); if (priorCancel) priorCancel(); });
          try {
            verification = await require('./src/main/fastq-repair-policy').repairMismatch({
              file, filename: savePath, reference, verification, deep: deepForFile, checkControl,
              signal: repairController.signal,
              loadCheckpointBinary: () => require('./src/main/checkpoint-resources').loadCheckpointResources(BIN_DIR),
              onProgress: progress => {
                const now = Date.now(); if (now - lastProgressAt < 500) return; lastProgressAt = now;
                sendStatus({ index: fileIndex, status: 'downloading', phase: progress.phase || 'repair-scan', savePath,
                  speed: progress.phase === 'repair-fetch' ? '正在比对并局部补取损坏候选区段…' : progress.phase === 'repair-final-md5' ? '正在复核修补后官方 MD5…' : '正在扫描 FASTQ/gzip，定位或复核损坏…', md5: file.md5, size: file.size });
              }
            });
          } finally {
            if (activeIntegrityChecks.has(fileIndex)) delete activeIntegrityChecks.get(fileIndex).cancel;
            if (priorCancel) cancelTokens.set(fileIndex, priorCancel); else cancelTokens.delete(fileIndex);
          }
        }
        if (curlRange && (reference.gzip || /\.gz$/i.test(new URL(file.url).pathname)) && verification.status !== 'mismatch') {
          const gzip = await require('./src/main/curl-host-policy').verifyCurlGzip(savePath, checkControl);
          verification.gzipVerified = gzip.gzipVerified;
          if (nativeResult) Object.assign(nativeResult, gzip, { remoteChecksumVerified: verification.status === 'verified' });
        }
        if (bioGuard) transport = await bioGuard.verify({ existing });
        if (transport) verification.transport = transport;
        if (nativeResult) verification.transport = {
          status: 'range-verified', engine: 'native', boundaries: 'overlap-checked',
          remoteChecksumVerified: nativeResult.remoteChecksumVerified === true,
          ...(nativeResult.gzipVerified ? { gzipVerified: true } : {})
        };
        if (bioGuard) await bioGuard.complete(verification);
        await downloadFiles.persistVerification(savePath, file.url, verification);
        if (verification.status === 'mismatch') {
          const error = new Error('文件 MD5 与参考值不一致，已保留文件，未标记下载成功；请核对参考值或重新下载');
          error.verification = verification;
          throw error;
        }
        await checkControl();
        return verification;
      } catch (error) {
        // Only a real native/original verifyFile size exception may enter this
        // experiment, once per accepted task generation (not per network retry).
        if (tailInstallation && !tailAttempted && tailCurrent() && error.code === 'FILE_SIZE_MISMATCH' && error.verification?.status === 'failed') {
          tailAttempted = true;
          const controller = new AbortController(), active = activeIntegrityChecks.get(fileIndex);
          if (active) active.cancel = () => controller.abort();
          const control = async () => { await checkControl(); if (!tailCurrent()) throw Object.assign(new Error('Cancelled'), { code: 'ABORT_ERR' }); };
          let evidence;
          try {
            // Only host accepted generation fields enter adoption, never renderer input.
            const acceptedTask = acceptedDesktopTasks.get(fileIndex);
            const hostTask = acceptedTask && Object.freeze(Object.fromEntries(['liveToken', 'originalIndex', 'url', 'targetDir'].map(key => {
              const descriptor = Object.getOwnPropertyDescriptor(acceptedTask, key);
              return [key, descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined];
            })));
            evidence = await tailInstallation.runtime.attempt({ filename: path.resolve(savePath), sourceURL: tailSourceURL, hostTask,
              targetDir: path.dirname(finalSavePath), officialFailure: error, signal: controller.signal, checkControl: control,
              commitAdoption: adoption => {
                // Independent host completion CAS precedes terminal publication;
                // sendStatus must not overwrite it with a second blind save.
                if (!desktopTailHistory) throw new Error('Desktop host history required for adoption');
                const committed = require('./src/main/tail-adoption-history').commitCompleted(transfersStore, acceptedDesktopTasks.get(fileIndex), adoption,
                  () => { if (!tailCurrent() || controller.signal.aborted) throw Object.assign(new Error('Cancelled'), { code: 'ABORT_ERR' }); });
                desktopAdoptionCommitted.set(fileIndex, committed.completed.find(row => row.liveToken === hostTask.liveToken && row.originalIndex === fileIndex && row.savePath === adoption.published.paths.targetPath));
              } });
            if (evidence?.status === 'adopted') {
              savePath = evidence.savePath; tailAdopted = true; tailOriginalFailure = error.verification;
              verification = { ...evidence.verification, tailEvidence: evidence.evidence };
              return verification;
            }
          } catch (tailError) { evidence = require('./src/main/tail-evidence-runtime').failureProjection(tailError); }
          finally { if (active) delete active.cancel; }
          // Late runtime/cancel/generation results must not enter status/history.
          if (tailCurrent() && !controller.signal.aborted) error.verification = { ...error.verification, tailEvidence: evidence };
        }
        verification = error.verification || { status: ['Paused', 'Cancelled'].includes(error.message) ? 'interrupted' : 'failed', reason: error.message };
        if (error.preserveMismatch) {
          try { await downloadFiles.persistVerification(savePath, file.url, verification); }
          catch (storageError) { error.persistenceError = storageError; recordDiagnostic({ type: 'repair-result-persistence-failed', error: errorDetails(storageError) }); }
        }
        throw error;
      } finally {
        activeIntegrityChecks.delete(fileIndex);
        if (getSettings().loggingEnabled) {
          try {
            // Append after the engine log has closed, also logging existing-file checks.
            if (!diagnosticLogPath) diagnosticLogPath = path.join(LOG_DIR, `download_${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}_${Date.now()}.log`);
            fs.appendFileSync(diagnosticLogPath, `\n=== 完整性校验 ===\n版本: ${app.getVersion()}\n时间: ${new Date().toISOString()}\n文件名: ${file.name}\n${JSON.stringify(verification)}\n`);
          } catch (error) { console.warn('Failed to write integrity log:', error.message); }
        }
      }
    }

    const guardedUrl = bioSource(file.url);
    async function prepareGuard() {
    if (guardedUrl && engineForFile !== 'native') {
      activeIntegrityChecks.set(fileIndex, { wake: () => {} });
      try {
        sendStatus({ index: fileIndex, fileName: file.name, status: 'downloading', phase: 'verifying', speed: '正在核对源文件与断点…', savePath });
        bioGuard = await createBioTransferGuard({
          url: guardedUrl, filename: savePath, expectedSize: file.size, engine: engineForFile,
          proxy: false,
          checkControl,
          isPaused: () => pausedAxelFiles.has(fileIndex),
          onDiagnostic: recordDiagnostic,
          onFatal: () => { const proc = activeAxelProcesses.get(fileIndex); if (proc) killProcess(proc); }
        });
        file.size = bioGuard.size;
      } finally { activeIntegrityChecks.delete(fileIndex); }
    }

    }
    // Native recovery owns an existing journal. For a fresh destination,
    // explicit per-task and non-default HTTP/biological engine choices win.
    const config = engineSettings.downloadEngines;
    if (hasRecoveryJournal || (downloadPlan.allowAutomaticRoute && !file.engine && !file.isFtp && !file.transport && config.bio === 'inherit' && config.http === 'aria2')) {
      cncbRecoveryOptions = await recovery.selectRecovery({file, filename:savePath, settings:engineSettings, journalDirectory, journalExists:hasRecoveryJournal,
        lookupManifest: async (url, run) => {
          if (!cncbOfficialManifests.has(url)) await discoverCncbSource(run);
          return cncbOfficialManifests.get(url);
        }
      });
    }
    if (cncbRecoveryOptions) { fs.mkdirSync(journalDirectory, {recursive:true}); engineForFile = 'native'; }
    if (engineForFile === 'axel') axelBin = getAxelBinaryPath();
    sendStatus({ index: fileIndex, status: 'downloading', phase: 'preparing', savePath, engine: engineForFile, backupPath, redownloadPrepared: Boolean(backupPath), speed: backupPath ? '原文件已保留，正在重新下载…' : '正在准备下载…' });
    await prepareGuard();

    // A full-size file with an engine sidecar can still contain unwritten blocks.
    // Only consider a file without resume metadata for deduplication; verify before skipping.
    if (!hasRecoveryJournal && fs.existsSync(savePath) && !downloadFiles.hasResume(savePath) && !(engineForFile === 'native' && fs.existsSync(savePath + '.biodl-journal'))) {
      const localStats = fs.statSync(savePath);
      if (localStats.isFile() && file.size > 0 && localStats.size === Number(file.size)) {
        try {
          await checkIntegrity(true);
          if (usingStaging && !tailAdopted) {
            await deliverStagedSequentially();
          }
          sendStatus({
            index: fileIndex, fileName: file.name, status: 'completed', percentage: 100, savePath,
            speed: verification.status === 'verified' ? 'MD5 与参考值一致(跳过)' : verification.status === 'mismatch' ? '已保留（MD5 与参考值不一致，跳过）' : verification.status === 'unavailable' ? '已存在（MD5 未核验，跳过）' : '快速检查通过(跳过)',
            ...integrityFields()
          });
          return;
        } catch (error) {
          if (error.verification?.status === 'mismatch' && !error.preserveMismatch) {
            await checkControl();
            if (bioGuard) { await bioGuard.close(); bioGuard = null; }
            backupPath = await downloadFiles.preserveForRedownload(savePath);
            deepForFile = true;
            verification = null;
            await prepareGuard();
            sendStatus({ index: fileIndex, status: 'downloading', savePath, backupPath, engine: engineForFile, redownloadPrepared: true, speed: 'MD5 不一致，已保留原文件并重新下载…' });
          } else {
            const status = error.message === 'Paused' ? 'paused' : error.message === 'Cancelled' ? 'cancelled' : 'failed';
            sendStatus({ index: fileIndex, fileName: file.name, status, percentage: null, speed: error.message, errorCode: error.code || null, savePath, delivery: error.delivery || null, ...integrityFields() });
            return;
          }
        }
      }
    }

    let attempt = 0;
    let downloadSuccess = false;
    let lastErrorMsg = '';
    let preservePartialFile = false;

    const env = directEnvironment();
    async function downloadFileWithNodeStream(fileUrl, savePath, env, fileIndex, totalSize, logStream) {
      connectionPlan = { engine: 'node-stream', requestedConnections: 1, connectionLimit: 1 };
      sendStatus({ index: fileIndex, status: 'downloading', phase: 'connecting', ...connectionPlan, activeConnections: null });
      // Never turn sparse Axel data into a sequential overwrite, including the
      // immediate dynamic-library fallback and a race with another task.
      if (fs.existsSync(savePath + '.st') || (fs.existsSync(savePath) && fs.statSync(savePath).size > 0)) {
        throw new Error('原文件和 Axel 断点已保留，不能覆盖为单连接下载');
      }
      const controller = new AbortController();
      let response, downloadedBytes = 0, lastBytes = 0, lastEmitTime = Date.now();
      activeIntegrityChecks.set(fileIndex, { wake: () => {
        if (cancelled || cancelledFiles.has(fileIndex)) controller.abort();
      } });
      try {
        await checkControl();
        response = await axios({
          url: fileUrl, method: 'GET', responseType: 'stream', timeout: 30000,
          maxRedirects: 5, signal: controller.signal,
          headers: { 'Accept-Encoding': 'identity' }, decompress: false,
          validateStatus: status => status === 200,
          proxy: false
        });
        const ct = String(response.headers['content-type'] || '').toLowerCase();
        if (ct.includes('text/html') && !/\.(html?|xhtml)$/i.test(path.basename(savePath))) {
          throw new Error('服务器返回网页(错误页/需登录会话),非可下载文件');
        }
        if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
          throw new Error('服务器改变了下载内容编码，不能安全保存');
        }
        const headerLen = Number(response.headers['content-length']) || 0;
        const finalTotalSize = Number(totalSize) || headerLen;
        if (totalSize > 0 && headerLen > 0 && Number(totalSize) !== headerLen) {
          throw new Error(`下载大小与预期不一致: ${headerLen}/${totalSize} 字节`);
        }
        await checkControl();
        if (fs.existsSync(savePath)) {
          if (fs.statSync(savePath).size > 0) throw new Error('目标文件已存在，已保留原文件');
          fs.unlinkSync(savePath); // Axel may leave an empty file after a failed connection.
        }
        if (logStream) logStream.write('\n=== 启动 Node.js 备用下载引擎 ===\n');
        // pipeline closes BOTH streams before returning on error (including Windows
        // write handles). Backpressure, pause and cancellation remain in this task.
        await require('stream/promises').pipeline(response.data, async function* (source) {
          for await (const chunk of source) {
            await checkControl();
            downloadedBytes += chunk.length;
            if (finalTotalSize > 0 && downloadedBytes > finalTotalSize) throw new Error('下载数据超过预期大小');
            const now = Date.now();
            if (now - lastEmitTime >= 500) {
              sendProgress({
                index: fileIndex, activeConnections: 1,
                percentage: finalTotalSize > 0 ? Math.min(99, Math.floor(downloadedBytes * 100 / finalTotalSize)) : null,
                speed: ((downloadedBytes - lastBytes) / (now - lastEmitTime) * 1000 / 1024).toFixed(1) + ' KB/s',
                receivedBytes: downloadedBytes, totalBytes: finalTotalSize || null
              });
              lastBytes = downloadedBytes; lastEmitTime = now;
            }
            yield chunk;
          }
        }, fs.createWriteStream(savePath, { flags: 'wx' }));
        await checkControl();
        if (finalTotalSize > 0 && downloadedBytes !== finalTotalSize) throw new Error(`下载不完整: ${downloadedBytes}/${finalTotalSize} 字节`);
      } catch (error) {
        if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
        throw error;
      } finally {
        controller.abort();
        if (response) response.data.destroy();
        activeIntegrityChecks.delete(fileIndex);
        if (logStream && !logStream.writableEnded) logStream.end();
      }
    }

// ==========================================
// 【插件化 FTP / SFTP 协议下载引擎】
// 使用原引擎选择结果；本函数仅执行已选定的本地 curl，不负责安装或自动降级。
// ==========================================
async function downloadFileWithPlugin({ file, fileIndex, savePath, env, logStream, fileDestFolder, safeName, threads, selectedEngine }) {
  const cleanEnv = directEnvironment();
  for (const key of Object.keys(cleanEnv)) if (/^(http|https|ftp|all|no)_proxy$/i.test(key)) delete cleanEnv[key];
  // 保留原 curl 断点续传与进程控制路径。
  return new Promise((resolve, reject) => {
    if (cancelled) return reject(new Error('Cancelled'));
    const curlArgs = ['--fail', '-sL', '-C', '-', '--noproxy', '*'];

    curlArgs.push('-o', savePath, file.url);
    console.log('[Downloader] curl:', file.name);
    if (logStream) {
      logStream.write('=== 启动 curl 下载引擎 ===\n');
    }

    const proc = spawn(resolveToolBinary('curl').path || 'curl', curlArgs, { env: cleanEnv, windowsHide: true });
    activeAxelProcesses.set(fileIndex, proc);

    cancelTokens.set(fileIndex, () => {
      try { killProcess(proc); } catch (e) {}

    });

    proc.stderr.on('data', (data) => {
      if (logStream) logStream.write(`[curl stderr] ${data.toString()}`);
    });

    let lastBytes = 0;
    let lastTime = Date.now();
    const timer = setInterval(() => {
      let curBytes = 0;
      try { curBytes = fs.statSync(savePath).size; } catch (e) {}
      const now = Date.now();
      const diff = curBytes - lastBytes;
      lastBytes = curBytes;
      const speedBps = diff / ((now - lastTime || 1000) / 1000);
      lastTime = now;
      let speedStr = '0 B/s';
      if (speedBps > 1024 * 1024) speedStr = (speedBps / (1024 * 1024)).toFixed(2) + ' MB/s';
      else if (speedBps > 1024) speedStr = (speedBps / 1024).toFixed(1) + ' KB/s';
      else speedStr = Math.round(speedBps) + ' B/s';

      const pct = file.size > 0 ? Math.min(99, Math.floor((curBytes / file.size) * 100)) : 50;
      sendProgress({
        index: fileIndex,
        percentage: pct,
        speed: speedStr,
        receivedBytes: curBytes,
        totalBytes: file.size || null
      });
    }, 1000);

    proc.on('close', (code) => {
      clearInterval(timer);
      activeAxelProcesses.delete(fileIndex);
      if (code === 0) {
        sendProgress({
          index: fileIndex,
          percentage: 100,
          speed: '0 B/s',
          receivedBytes: file.size || (fs.existsSync(savePath) ? fs.statSync(savePath).size : null),
          totalBytes: file.size || null
        });
        resolve();
      } else {
        reject(new Error(`curl 退出码 ${code}`));
      }
    });

    proc.on('error', (err) => {
      clearInterval(timer);
      activeAxelProcesses.delete(fileIndex);
      reject(err);
    });
  });
}

    while (attempt < MAX_RETRIES && !downloadSuccess && !cancelled) {
      if (pausedAxelFiles.has(fileIndex)) break; // 重试间隙收到暂停请求:不再起新尝试,等待用户恢复
      attempt++;

      if (attempt > 1) {
        const backoffTime = Math.pow(2, attempt) * 1000;
        console.log(`Retrying download for ${file.name} in ${backoffTime}ms (Attempt ${attempt}/${MAX_RETRIES})`);
        sendStatus({
          index: fileIndex,
          fileName: file.name,
          status: 'downloading',
          percentage: null,
          speed: `网络波动重试中 (${attempt}/${MAX_RETRIES})...`,
          savePath
        });

        // 等待重试或被取消
        let sleepFinished = false;
        await Promise.race([
          new Promise(resolve => setTimeout(() => { sleepFinished = true; resolve(); }, backoffTime)),
          new Promise((resolve, reject) => {
            cancelTokens.set(fileIndex, () => {
              reject(new Error('Cancelled'));
            });
          })
        ]).catch(() => {
          lastErrorMsg = '任务已取消';
        });

        if (!sleepFinished) {
          break; // 已经被取消
        }
      }

      if (attempt === 1 && !['curl', 'native'].includes(engineForFile) && fs.existsSync(savePath) && fs.statSync(savePath).size > 0 && !downloadFiles.hasResume(savePath)) {
        preservePartialFile = true;
        lastErrorMsg = '已有部分文件缺少下载器断点信息，已保留文件；请恢复 .st / .aria2 文件或选择其他目录重新下载';
        break;
      }

      let threads = 16;
      if (file.size) {
        if (file.size < 500 * 1024) {
          threads = 1;
        } else if (file.size < 5 * 1024 * 1024) {
          threads = 4;
        } else if (file.size < 50 * 1024 * 1024) {
          threads = 8;
        } else if (file.size < 500 * 1024 * 1024) {
          threads = 16;
        } else if (file.size < 2 * 1024 * 1024 * 1024) {
          threads = 24;
        } else {
          threads = 32;
        }
      }
      // 正常模式追求速度：单文件可到32线程、全任务合计64连接。
      // 低功耗模式优先温度与响应：单文件最多16线程、全任务合计32连接。
      const perFileLimit = lowPowerMode ? 16 : 32;
      const totalConnectionLimit = lowPowerMode ? 32 : 64;
      const effectiveConcurrency = currentEffectiveConcurrency();
      threads = Math.max(1, Math.min(threads, perFileLimit, Math.floor(totalConnectionLimit / effectiveConcurrency)));
      if (downloadPlan.connections) threads = Math.max(1, Math.min(downloadPlan.connections, perFileLimit, Math.floor(totalConnectionLimit / effectiveConcurrency)));
      if (cncbRecoveryOptions) threads = cncbRecoveryOptions.connections;
      threads = require('./src/main/direct-source-policy').connectionLimit(file.url, threads, { ...(cncbRecoveryOptions || {}), downloadPlan });

      const nativeMax = curlRange ? 24 : 16;
      connectionPlan = { engine: engineForFile, rangeTransport: engineForFile === 'native' ? downloadPlan.rangeTransport || 'axios' : null, requestedConnections: threads,
        connectionLimit: ['native', 'aria2'].includes(engineForFile) ? Math.min(nativeMax, threads) : engineForFile === 'curl' ? 1 : threads };
      sendStatus({
        index: fileIndex,
        fileName: file.name,
        status: 'downloading',
        ...connectionPlan, activeConnections: null, percentage: null,
        phase: 'connecting',
        speed: '正在连接下载源…',
        savePath
      });


      const args = ['-n', threads.toString(), '-T', '20', '-U', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', '-k', '-o', savePath, bioGuard ? bioGuard.url : file.url];
      console.log(`[Downloader] ${engineForFile}, attempt ${attempt}: ${file.name}`);

      let logStream = null;
      const settings = getSettings();
      if (settings.loggingEnabled) {
        try {
          const logFileName = `download_${file.name.replace(/[^a-zA-Z0-9\._-]/g, '_')}_${Date.now()}.log`;
          const logFilePath = path.join(LOG_DIR, logFileName);
          diagnosticLogPath = logFilePath;
          logStream = fs.createWriteStream(logFilePath, { flags: 'a', encoding: 'utf8' });
          logStream.on('error', error => console.warn('下载日志写入失败:', error.message));
          logStream.write(`=== 下载任务诊断日志 ===\n`);
          logStream.write(`时间: ${new Date().toISOString()}\n`);
          logStream.write(`版本: ${app.getVersion()}\n`);
          logStream.write(`预期字节数: ${file.size || '未知'}\n预期 MD5: ${file.md5 || '待获取'}\n`);
          logStream.write(`文件名: ${file.name}\n`);
          logStream.write(`URL: ${redactDiagnostic(file.url)}\n`);
          logStream.write(`目标保存路径: ${savePath}\n`);
          logStream.write(`尝试次数: ${attempt}\n`);
          logStream.write(`线程数: ${threads}\n`);
          logStream.write(`网络模式: 国内直连（不使用代理）\n`);
          logStream.write(`引擎: ${engineForFile}\n\n`);
          activeDiagnosticStream = logStream;
          for (const line of pendingDiagnostics.splice(0)) logStream.write(line);
          recordDiagnostic({ type: 'attempt-start', engine: engineForFile, attempt, requestedConnections: threads, actualConnectionLimit: connectionPlan.connectionLimit });
        } catch (logErr) {
          console.error('Failed to create download log stream:', logErr);
        }
      }

      try {
        if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
        const isFtpProtocol = file.isFtp || String(file.url).startsWith('ftp://') || String(file.url).startsWith('ftps://');
        const isSftpProtocol = file.isSftp || String(file.url).startsWith('sftp://');

        if (engineForFile === 'native') {
          const curlBinary = curlRange ? require('./src/main/curl-host-policy').requireCurlBinary(
            resolveToolBinary('curl'), binary => probeToolVersion(binary, directEnvironment())) : undefined;
          const nativeConn = Math.min(curlRange ? 24 : 16, threads);
          const task = startNativeDownload({ url: file.url, filename: savePath, connections: nativeConn,
            rangeTransport: downloadPlan.rangeTransport || 'axios', ...(curlBinary ? { curlBinary } : {}),
            ...(curlRange ? { adaptiveSegments: downloadPlan.adaptiveSegments !== false } : {}),
            expectedSize: file.size || undefined,
            ...(cncbRecoveryOptions || {}), proxy: false }, data => {
            if (data.type === 'progress') sendProgress({ index: fileIndex, engine: 'native', ...data, connectionLimit: nativeConn, speed: (data.speedBps / 1024).toFixed(1) + ' KB/s' });
            if (data.type === 'state' && data.phase !== 'paused') sendStatus({ index: fileIndex, status: 'downloading', phase: data.phase === 'checking-local' ? 'verifying' : 'connecting', savePath,
              speed: data.phase === 'checking-local' ? '正在核对本地断点分块…' : data.phase === 'waiting-lock' ? '正在等待上次下载释放文件锁…' : '正在连接下载源…' });
            if (data.type === 'retry' && [429,502,503].includes(data.status)) require('./src/main/direct-source-policy').acquireTransfer.recordThrottle?.(file.url, {status:data.status,retryAfter:data.retryAfter});
            if (data.type === 'retry') sendStatus({ index: fileIndex, status: 'downloading', phase: 'connecting', savePath, speed: `连接中断，保留已完成分块，${Math.ceil(data.waitMs / 1000)} 秒后重试…` });
            if (data.type !== 'progress') recordDiagnostic({ source: 'native', engine: 'native', ...data });
          });
          activeNativeTransfers.set(fileIndex, task);
          cancelTokens.set(fileIndex, () => task.cancel());
          let accessFailure;
          const revokeNativeAccess = () => {
            try { assertHraAccess(); }
            catch (error) { accessFailure ||= error; task.cancel(); }
          };
          if (admittedHraEvidence) hraNativeObservers.add(revokeNativeAccess);
          revokeNativeAccess();
          try {
            try { nativeResult = await task.promise; }
            catch (error) { throw accessFailure || error; }
            if (accessFailure) throw accessFailure;
            assertHraAccess();
            file.size = nativeResult.size;
          } finally { hraNativeObservers.delete(revokeNativeAccess); activeNativeTransfers.delete(fileIndex); }
          if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
          if (looksLikeHtmlError(savePath)) throw new Error('服务器返回网页(错误页/需登录会话),非可下载文件');
        } else if (engineForFile === 'aria2') {
          const binary = await ensureAria2Plugin();
          if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
          const ariaEnv = { ...env };
          if (process.platform === 'linux') ariaEnv.LD_LIBRARY_PATH = [path.join(path.dirname(binary), 'lib'), ariaEnv.LD_LIBRARY_PATH].filter(Boolean).join(':');
          let lastAriaProgressLog = 0;
          await runAria({ binary, url: bioGuard ? bioGuard.url : file.url, filename: savePath, threads, env: ariaEnv,
            proxy: '',
            log: line => { if (logStream && !logStream.writableEnded) logStream.write(redactDiagnostic(line)); },
            onProcess: proc => {
              activeAxelProcesses.set(fileIndex, proc);
              cancelTokens.set(fileIndex, () => { killProcess(proc); });
            },
            onProgress: data => {
              sendProgress({ index: fileIndex, engine: 'aria2', ...data });
              if (logStream && !logStream.writableEnded && Date.now() - lastAriaProgressLog >= 5000) {
                lastAriaProgressLog = Date.now();
                logStream.write(`[aria2] received=${data.receivedBytes} total=${data.totalBytes} percentage=${data.percentage} speed=${data.speed}\n`);
              }
            }
          });
          activeAxelProcesses.delete(fileIndex);
          if (bioGuard?.error) throw bioGuard.error;
          if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
          if (looksLikeHtmlError(savePath)) throw new Error('服务器返回网页(错误页/需登录会话),非可下载文件');
        } else if (engineForFile === 'curl') {
          await downloadFileWithPlugin({ file, fileIndex, savePath, env, logStream, fileDestFolder, safeName, threads, selectedEngine: 'curl' });
        } else {
          await new Promise((resolve, reject) => {
          if (cancelled) {
            if (logStream) {
              logStream.write(`\n=== 任务启动前已被取消 ===\n`);
              logStream.end();
            }
            return reject(new Error('Cancelled'));
          }

          // 确保本地目标保存文件夹存在，防止 axel 报 Error opening local file
          try {
            const targetDir = path.dirname(savePath);
            if (!fs.existsSync(targetDir)) {
              fs.mkdirSync(targetDir, { recursive: true });
            }
          } catch (dirErr) {
            console.error('Failed to create target directory:', dirErr);
          }

          const engineEnv = { ...env };
          // Only the loopback hop bypasses proxies. The gateway retains the exact
          // upstream Mihomo route and never falls back to a direct connection.
          if (bioGuard) for (const key of Object.keys(engineEnv)) if (/^(http|https|all|no)_proxy$/i.test(key)) delete engineEnv[key];
          if (bioGuard) { engineEnv.no_proxy = '*'; engineEnv.NO_PROXY = '*'; }
          const proc = spawn(axelBin, args, { env: engineEnv });
          activeAxelProcesses.set(fileIndex, proc);

          // 注册当前文件任务的取消执行逻辑
          cancelTokens.set(fileIndex, () => {
            killProcess(proc);
            activeAxelProcesses.delete(fileIndex);
            if (logStream) {
              logStream.write(`\n=== 任务被用户手动取消 ===\n`);
              logStream.end();
            }
            reject(new Error('Cancelled'));
          });

          proc.on('error', (err) => {
            console.error('Axel spawn error:', err);
            if (logStream) {
              logStream.write(`\n=== 异常错误 ===\n${err.stack || err.message}\n`);
              logStream.end();
            }
            activeAxelProcesses.delete(fileIndex);
            reject(err);
          });

          let lastProgressHandledAt = 0;
          let lastProgressLoggedAt = 0;
          const axelFragments = new Map();
          let latestAxelPercentage = null, latestAxelSpeed = null;

          const handleAxelProgress = (data, streamName) => {
            const output = data.toString();
            const now = Date.now();
            const isTerminalMessage = /error|failed|cannot|denied|not found/i.test(output);
            // Parse every chunk before throttling UI updates. Dropping chunks
            // loses percentages when a pipe splits the progress line into dots,
            // speed and percentage, leaving the UI frozen until a later match.
            const fragment = (axelFragments.get(streamName) || '') + output;
            const pctMatches = [...fragment.matchAll(/\[\s*(\d+)%\]/g)];
            const speedMatches = [...fragment.matchAll(/\[\s*([\d.]+\s*[KMGT]*B\/s)\]/g)];
            if (pctMatches.length) latestAxelPercentage = +pctMatches.at(-1)[1];
            if (speedMatches.length) latestAxelSpeed = speedMatches.at(-1)[1];
            // Only carry an unfinished bracket across chunks, never old readings.
            const bracket = fragment.lastIndexOf('[');
            axelFragments.set(streamName, bracket > fragment.lastIndexOf(']') ? fragment.slice(bracket).slice(-100) : '');
            if (logStream && isTerminalMessage) logStream.write(`[${streamName}] ${output}`);
            if (now - lastProgressHandledAt < 1000) return;
            if (latestAxelPercentage === null && latestAxelSpeed === null) return;
            lastProgressHandledAt = now;
            const percentage = latestAxelPercentage, speed = latestAxelSpeed;
            if (percentage !== null || speed !== null) {
              if (logStream && (percentage === 100 || now - lastProgressLoggedAt >= 5000)) {
                lastProgressLoggedAt = now;
                logStream.write(`[${streamName}] progress=${percentage ?? '-'} speed=${speed || '-'}\n`);
              }
              // Axel writes disjoint ranges: file length is NOT downloaded bytes.
              // Its console reports whole percentages, so keep byte/ETA estimates
              // at that same precision instead of reading the sparse file length.
              const axelReceivedBytes = percentage !== null && file.size > 0 ? Math.floor(file.size * percentage / 100) : null;
              sendProgress({
                index: fileIndex, engine: 'axel',
                percentage,
                speed,
                receivedBytes: axelReceivedBytes, receivedBytesApproximate: true,
                totalBytes: file.size || null
              });
            }
          };

          // macOS Axel 通常把进度写到 stdout，Windows/MSYS2 构建可能写到 stderr。
          // 两边都解析，否则 Windows 会一直停在“正在高速下载”，实际已下载却没有速度与百分比。
          proc.stdout.on('data', (data) => handleAxelProgress(data, 'STDOUT'));

          let axelHasDyldError = false;

          proc.stderr.on('data', (data) => {
            const output = data.toString();
            if (output.includes('Library not loaded') || output.includes('dyld')) {
              axelHasDyldError = true;
            }
            handleAxelProgress(data, 'STDERR');
          });

          proc.on('close', (code) => {
            activeAxelProcesses.delete(fileIndex);
            if (logStream) {
              logStream.write(`\n=== 进程退出 ===\n状态码: ${code}\n`);
            }
            if (pausedAxelFiles.has(fileIndex)) {
              // 用户手动暂停:进程已终止,保留已下载部分与 .st 断点文件,恢复时从断点续传
              if (logStream) { logStream.write(`\n=== 任务被用户暂停,断点已保留(可随时恢复) ===\n`); logStream.end(); }
              return reject(new Error('Paused'));
            }
            if (bioGuard?.error) {
              if (logStream) { logStream.write(`分段保护: ${bioGuard.error.message}\n`); logStream.end(); }
              return reject(bioGuard.error);
            }
            if (code === 0 && !axelHasDyldError) {
              // 检测是否误下了 HTML 错误页(如 NCBI 会话型链接无浏览器会话时返回网页),避免把网页当文件"成功"
              if (looksLikeHtmlError(savePath)) {
                if (logStream) { logStream.write(`\n=== 检测到下载结果为 HTML 错误页,判定失败 ===\n`); logStream.end(); }
                try { fs.unlinkSync(savePath); } catch (e) {}
                try { fs.unlinkSync(savePath + '.st'); } catch (e) {}
                return reject(new Error('服务器返回网页(错误页/需登录会话),非可下载文件'));
              }
              if (logStream) logStream.end();
              resolve();
            } else if (axelHasDyldError) {
              if (bioGuard) {
                if (logStream) logStream.end();
                return reject(new Error('Axel 内核无法启动，已保留数据与断点，请修复内核后继续'));
              }
              if (fs.existsSync(savePath + '.st') || (fs.existsSync(savePath) && fs.statSync(savePath).size > 0)) {
                if (logStream) logStream.end();
                return reject(new Error('Axel 内核无法启动，原文件和断点已保留'));
              }
              // axel 二进制/动态库级错误,重试无意义,直接走 Node 保底引擎
              if (logStream) {
                logStream.write(`Axel 动态库缺失,触发纯 Node.js 保底下载引擎...\n`);
              }
              downloadFileWithNodeStream(file.url, savePath, env, fileIndex, file.size, logStream)
                .then(resolve)
                .catch(reject);
            } else {
              // 普通失败:交给外层重试循环重新用 axel(可断点续传),不立即降级到单连接 Node 引擎,避免断崖降速
              if (logStream) {
                logStream.write(`Axel 本次失败(code=${code}),将重试并保留断点...\n`);
                logStream.end();
              }
              reject(new Error(`Axel exited with code ${code}`));
            }
          });
        });
        }

        downloadSuccess = true;
        recordDiagnostic({ type: 'attempt-completed', engine: engineForFile, attempt });
      } catch (err) {
        require('./src/main/direct-source-policy').acquireTransfer.recordThrottle?.(file.url, bioGuard?.error || err);
        lastErrorMsg = bioGuard?.error?.message || err.message;
        recordDiagnostic({ type: 'attempt-failed', engine: engineForFile, attempt, error: errorDetails(bioGuard?.error || err), engineError: errorDetails(err), nativeError: err.diagnostic || null, guardStopped: Boolean(bioGuard?.error), paused: pausedAxelFiles.has(fileIndex), cancelled: cancelled || cancelledFiles.has(fileIndex) });
        activeAxelProcesses.delete(fileIndex);
        console.warn(`Attempt ${attempt} for ${file.name} failed: ${lastErrorMsg}`);
        if (engineForFile === 'native') {
          const hasNativeData = ['.biodl-part', '.biodl-journal'].some(suffix => fs.existsSync(savePath + suffix));
          const nativeErrCode = err.code || err.diagnostic?.code;
          const compatible = ['VALIDATOR_REQUIRED', 'RANGE_INVALID', 'UNSUPPORTED_URL', 'FILESYSTEM_UNSUPPORTED'].includes(nativeErrCode);
          const freshRecovery = !hasRecoveryJournal && !recovery.hasEntry(journalPath) && !recovery.hasOrdinaryState(savePath);
          if (!curlRange && compatible && !hasNativeData && (!cncbRecoveryOptions || freshRecovery) && !cancelled && !cancelledFiles.has(fileIndex) && !pausedAxelFiles.has(fileIndex)) {
            // A failed initial probe can use the ordinary guarded route. Once a
            // destination, part or profile journal exists, recovery keeps ownership.
            engineForFile = cncbRecoveryOptions && ordinaryEngine !== 'native' ? ordinaryEngine : 'aria2';
            if (cncbRecoveryOptions) deepForFile = true;
            cncbRecoveryOptions = null;
            if (engineForFile === 'axel') axelBin = getAxelBinaryPath();
            sendStatus({ index: fileIndex, status: 'downloading', engine: engineForFile, savePath, speed: `源站或磁盘不支持分段恢复，使用 ${engineForFile} 兼容下载…` });
            await prepareGuard(); attempt = 0;
          } else { preservePartialFile = true; break; }
        }
        if (bioGuard?.error) {
          const failure = bioGuard.error;
          const transient = failure.cause?.retryable || ['ECONNRESET','ECONNREFUSED','ECONNABORTED','ETIMEDOUT','EAI_AGAIN','EPIPE','EPROTO','ERR_STREAM_PREMATURE_CLOSE'].includes(failure.code);
          if (transient && attempt < MAX_RETRIES && !cancelled && !cancelledFiles.has(fileIndex) && !pausedAxelFiles.has(fileIndex)) {
            await bioGuard.close();bioGuard=null;
            await prepareGuard();
          } else { preservePartialFile = true; break; }
        }
        if (lastErrorMsg === 'Cancelled' || lastErrorMsg === 'Paused' || cancelledFiles.has(fileIndex)) {
          break; // 被取消/暂停时立即中断重试循环(暂停须保留断点,重试会破坏语义)
        }
        // aria2 reports HTTP rejection as "The response status is not successful. status=403".
        // Keep the existing terminal status allowlist: 429/5xx/timeouts still retry.
        if (/ENOSPC|EACCES|EPERM|UNSAFE_PATH|磁盘.*不足|\[HttpSkipResponseCommand\.cc:\d+\] (?:errorCode=24 Authorization failed\.|errorCode=3 Resource not found\b)|(?:status code |HTTP |The response status is not successful\. status=)(?:400|401|403|404|410)(?!\d)/i.test(lastErrorMsg)) break;
      } finally {
        // end() only schedules flushing. Wait for the Windows file handle to
        // close before this attempt is reported finished or another one starts.
        if (logStream) {
          if (!logStream.writableEnded) logStream.end();
          await require('stream/promises').finished(logStream).catch(() => {});
        }
        activeDiagnosticStream = null;
      }
    }

    cancelTokens.delete(fileIndex);

    // A sequential stream cannot resume Axel's sparse ranges. Keep any partial
    // data/checkpoint and retry with Axel; fallback is only safe for a fresh file.
    if (!downloadSuccess && engineForFile === 'axel' && !bioGuard && !preservePartialFile && !cancelled && lastErrorMsg !== 'Paused' && !pausedAxelFiles.has(fileIndex) && !cancelledFiles.has(fileIndex)) {
      const hasPartial = fs.existsSync(savePath + '.st') || (fs.existsSync(savePath) && fs.statSync(savePath).size > 0);
      if (hasPartial) {
        lastErrorMsg += '；原文件和 Axel 断点已保留，请重试继续下载';
      } else if (/^https?:/i.test(file.url)) {
        try {
          console.warn(`All axel retries failed for ${file.name}, final fallback to Node engine.`);
          await downloadFileWithNodeStream(file.url, savePath, env, fileIndex, file.size, null);
          downloadSuccess = true;
        } catch (nodeErr) {
          lastErrorMsg = nodeErr.message;
        }
      }
    }

    // Integrity errors never enter the network retry/fallback path: retain all bytes.
    if (downloadSuccess) {
      try { if (bioGuard) await bioGuard.transportFinished(); await checkIntegrity(); }
      catch (error) { downloadSuccess = false; lastErrorMsg = error.message; }
    }

    if (downloadSuccess) {
      if (usingStaging && !tailAdopted) {
        sendStatus({ index: fileIndex, status: 'downloading', phase: 'delivering', savePath, speed: '正在交付到最终目录…' });
        await deliverStagedSequentially();
        nativeResult = null;
      }
      pausedAxelFiles.delete(fileIndex); // 任务成功后清理暂停/取消标记,防止残留影响后续同下标任务
      cancelledFiles.delete(fileIndex);
      const completedSize = Number.isSafeInteger(verification?.actualSize) && verification.actualSize >= 0
        ? verification.actualSize : fs.statSync(savePath).size;
      sendStatus({
        index: fileIndex,
        fileName: file.name,
        status: 'completed',
        percentage: 100,
        speed: verification.status === 'verified' ? '已保存（MD5 与参考值一致）' : verification.status === 'mismatch' ? '已保存（MD5 与参考值不一致，需核对）' : verification.status === 'unavailable' ? '已保存（MD5 未核验）' : verification.status === 'quick-checked' ? '已保存（快速检查通过）' : '已保存',
        savePath, ...integrityFields(), size: completedSize, receivedBytes: completedSize, totalBytes: completedSize
      });
    } else {
      const wasPaused = pausedAxelFiles.has(fileIndex) || lastErrorMsg === 'Paused';
      const wasCancelled = cancelledFiles.has(fileIndex) || lastErrorMsg === 'Cancelled';
      pausedAxelFiles.delete(fileIndex);
      cancelledFiles.delete(fileIndex);

      if (wasPaused) {
        // 暂停:保留断点与传输列表卡片,等待用户恢复
        sendStatus({
          index: fileIndex,
          fileName: file.name,
          status: 'paused',
          percentage: null,
          speed: '已暂停',
          savePath, ...integrityFields()
        });
        return;
      }

      // 智能失败提示:识别 NCBI 会话型链接 / HTML 错误页 / HTTP 4xx,给出可操作说明(而非笼统"下载失败")
      let failReason = '下载失败';
      if (lastErrorMsg && !wasCancelled) {
        if (isSessionBoundNcbiLink(file.url)) {
          failReason = '该 NCBI 动态导出链接(viewer.cgi?query_key)依赖浏览器检索会话,独立下载无法获取。建议改用 accession 编号(如 NM_007482.3)经 EFetch 下载,或在浏览器 Network 中 Copy as cURL 提取直链。';
        } else if (/返回网页|错误页|需登录/i.test(lastErrorMsg)) {
          failReason = '服务器返回网页而非文件(链接可能需登录/已失效/为动态地址)。';
        } else if (/status code 4\d\d|Bad Request|Forbidden|Not Found/i.test(lastErrorMsg)) {
          const code = (lastErrorMsg.match(/status code (\d+)/) || [])[1] || '4xx';
          failReason = `服务器拒绝该链接(HTTP ${code}):链接可能已失效、需登录或为动态生成地址。`;
        } else {
          failReason = lastErrorMsg;
        }
      }
      sendStatus({
        index: fileIndex,
        fileName: file.name,
        status: wasCancelled ? 'cancelled' : 'failed',
        percentage: 0,
        speed: wasCancelled ? '已取消' : failReason,
        savePath, ...integrityFields()
      });
    }
    } catch (error) {
      try { require('./src/main/direct-source-policy').acquireTransfer.recordThrottle?.(file.url, error); }
      catch (storageError) {
        recordDiagnostic({ type: 'cooldown-persistence-failed', sourceError: errorDetails(error), error: errorDetails(storageError) });
        error = storageError;
      }
      const wasCancelled = cancelled || cancelledFiles.has(fileIndex) || error.message === 'Cancelled';
      if (getSettings().loggingEnabled && !wasCancelled) {
        try {
          diagnosticLogPath ||= path.join(LOG_DIR, `download_guard_${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}_${Date.now()}.log`);
          fs.appendFileSync(diagnosticLogPath, pendingDiagnostics.splice(0).join('') + formatDiagnostic({ type: 'task-failed', version: app.getVersion(), fileName: file.name, error: errorDetails(error) }));
        } catch (_) {}
      }
      sendStatus({ index: fileIndex, fileName: file.name, status: wasCancelled ? 'cancelled' : 'failed', speed: wasCancelled ? '已取消' : error.message, errorCode: error.code || null, savePath, verification: error.verification || (error.delivery ? verification : { status: 'failed', reason: error.message }), delivery: error.delivery || null, size: file.size, md5: file.md5 || null, backupPath, engine: engineForFile, redownloadPrepared: Boolean(backupPath) });
    } finally {
      if (bioGuard) await bioGuard.close().catch(error => console.warn('关闭分段保护失败:', error.message));
      if (getSettings().loggingEnabled) {
        try {
          const outcome = outcomes.get(fileIndex);
          if (outcome) {
            const filename = diagnosticLogPath || path.join(LOG_DIR, `download_${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}_${Date.now()}.log`);
            fs.appendFileSync(filename, pendingDiagnostics.splice(0).join('') + formatDiagnostic({ type: 'task-result', version: app.getVersion(), engine: engineForFile, fileName: file.name, status: outcome.status, reason: outcome.speed }));
          }
        } catch (_) {}
      }
      activeNativeTransfers.delete(fileIndex);
      activeIntegrityChecks.delete(fileIndex);
      activeAxelProcesses.delete(fileIndex);
      cancelTokens.delete(fileIndex);
      pausedAxelFiles.delete(fileIndex);
      cancelledFiles.delete(fileIndex);
      if (releaseStagingReservation) { releaseStagingReservation(); releaseStagingReservation = null; }
      if (releaseFile) releaseFile();
    }
  }

  // New-batch admission only; accepted/in-flight batches retain original control
  // behavior. No await may separate this fence from synchronous registration.
  assertDownloadAuthorization(downloadAuthorization);

  // Reserve IDs synchronously after preparation, before launching any worker.
  // Explicit renderer IDs are preserved; omitted CLI IDs use a separate range.
  files = files.map(file => ({ ...file, originalIndex: file.originalIndex ?? nextHeadlessTransferId-- }));
  const batchIds = files.map(file => file.originalIndex);
  if (new Set(batchIds).size !== batchIds.length || batchIds.some(id => ownedTransferIds.has(id))) {
    throw new Error('任务编号已被活动批次占用，请等待原任务结束后重试');
  }
  if (transferLiveView) {
    // Validate the whole batch before retiring any old terminal record.
    for (const file of files) transferLiveView.validateRegistration({ ...file, targetDir });
    const replacements = files.filter(file => file.replacesTerminal).map(file => file.replacesTerminal);
    const current = getTransfersData();
    const claimed = new Set();
    files = files.map(file => {
      if (Object.hasOwn(file, 'predecessorTokens')) throw new Error('Invalid predecessor proof');
      if (!file.liveToken) return file;
      const old = current.active.find(row => row.liveToken === file.liveToken && row.url === file.url && row.targetDir === targetDir);
      // Preserve the original single-page same-ID resubmit of a consumed paused
      // snapshot after completion; it establishes no active predecessor proof.
      if (!old && [...current.completed, ...current.failed].some(row => row.originalIndex === file.originalIndex && row.liveToken === file.liveToken && row.url === file.url && row.targetDir === targetDir)) {
        const { liveToken, ...fresh } = file; return fresh;
      }
      if (!old || (old.live === true && !(old.status === 'paused' && old.originalIndex === file.originalIndex)) || claimed.has(old.liveToken)) throw new Error('Invalid predecessor active token');
      claimed.add(old.liveToken);
      // Only this server-authenticated history relation may retire a prior active
      // generation. Never derive it from filename, restored ID, or client proof.
      return { ...file, predecessorTokens: [...new Set([...(old.predecessorTokens || []), old.liveToken])] };
    });
    const matches = (a, b) => a && b && a.originalIndex === b.originalIndex && a.url === b.url && a.targetDir === b.targetDir && a.liveToken === b.liveToken && a.status === b.status;
    for (const ack of replacements) {
      if (!ack?.liveToken || ![...current.completed, ...current.failed].some(item => matches(ack, item))) throw new Error('Invalid terminal acknowledgement');
    }
    // Accept new task metadata and retire old terminals in one history commit,
    // before workers launch. A failed save rolls back the in-memory projection.
    transferLiveView.registerBatch(files.map(file => ({ ...file, targetDir })), () => {
      const merged = transferLiveView.merge(current, replacements.map(item => item.liveToken));
      for (const field of ['active', 'completed', 'failed']) merged[field] = merged[field].filter(item => !replacements.some(ack => matches(ack, item)));
      transfersStore.save(merged, { expectedRevision: current.revision || null });
    });
    for (const ack of replacements) transferLiveView.forgetTerminal(ack);
  }
  // Replacement acknowledgements are one-shot commands, never task/checkpoint state.
  files = files.map(({ replacesTerminal, ...file }) => file);
  // Default desktop history remains renderer-owned. Only this opt-in accepted
  // batch captures host generations for terminal evidence; never renderer tokens.
  if (desktopTailHistory) for (const file of files) {
    const captured = desktopTailHistory.captureTask(file, targetDir);
    acceptedDesktopTasks.set(file.originalIndex, Object.freeze({ ...captured, ...(transferLiveView ? { liveToken: transferLiveView.get(file.originalIndex).liveToken } : {}) }));
  }
  for (const id of batchIds) { if (transferLiveView) acceptedGenerations.set(id, transferLiveView.get(id).liveToken); ownedTransferIds.add(id); transferStatusSenders.set(id, sendStatus); }
  // 开始并行执行队列池
  return new Promise((resolve) => {
    let settled = false, resolveCancellation;
    let unsubscribeSlots = () => {};
    const cancellationDone = new Promise(done => { resolveCancellation = done; });
    function finish(result) {
      if (settled) return;
      settled = true;
      unsubscribeSlots();
      activeBatchCancels.delete(cancelAll);
      for (const id of batchIds) releaseTransfer(id);
      const completed = [...outcomes.values()].filter(item => item.status === 'completed').length;
      resolve({ ...result, completed, outcomes: [...outcomes.values()] });
      resolveCancellation();
    }

    function pumpBatch() {
      if (settled) return;
      if (cancelled || fileIndexInQueue >= files.length) {
        if (activeCount === 0) {
          finish({ success: true, ...(cancelled ? { cancelled: true } : {}) });
        }
        return;
      }
      const cap = Math.min(downloadSlots.getLimit(), batchCap);
      while (!cancelled && activeCount < cap && fileIndexInQueue < files.length) {
        startNext();
      }
    }

    async function startNext() {
      if (cancelled || fileIndexInQueue >= files.length) {
        pumpBatch();
        return;
      }

      const fileIdx = fileIndexInQueue++;
      const file = files[fileIdx];
      const fileIndex = file.originalIndex !== undefined ? file.originalIndex : fileIdx;

      activeCount++;
      let releaseSource, releaseFile;
      pendingSourceFiles.add(fileIndex);
      try {
        releaseSource = await require('./src/main/direct-source-policy').acquireTransfer(file.url, () => cancelled || cancelledFiles.has(fileIndex) || pausedAxelFiles.has(fileIndex), notice => {
          sendStatus({ index: fileIndex, fileName: file.name, status: 'waiting', ...notice,
            speed: notice.phase === 'source-cooldown' ? 'CNCB 源站冷却中 · 可暂停或取消' : '等待 CNCB 同源任务 · 可暂停或取消' });
        });
        if (releaseSource) releaseFile = await downloadSlots.acquire(() => cancelled || cancelledFiles.has(fileIndex) || pausedAxelFiles.has(fileIndex));
        pendingSourceFiles.delete(fileIndex);
        if (!releaseFile) {
          sendStatus({ index: fileIndex, status: !cancelled && !cancelledFiles.has(fileIndex) && pausedAxelFiles.has(fileIndex) ? 'paused' : 'cancelled', fileName: file.name });
          return;
        }
        await downloadSingleFile(file, fileIndex);
      } catch (err) {
        console.error(`Task execution for ${file.name} finished:`, err.message);
        if (!outcomes.has(fileIndex)) sendStatus({ index: fileIndex, fileName: file.name, status: 'failed', speed: err.message, errorCode: err.code || 'TASK_PREPARATION_FAILED' });
      } finally {
        pendingSourceFiles.delete(fileIndex);
        cancelledFiles.delete(fileIndex);
        pausedAxelFiles.delete(fileIndex);
        if (releaseFile) releaseFile();
        if (releaseSource) releaseSource();
        // Only after every task finalizer and lease release has finished may a
        // paused/cancelled task be resubmitted while its siblings keep running.
        releaseTransfer(fileIndex);
        activeCount--;
        pumpBatch();
      }
    }

    // 注册全局取消钩子
    let cancelPromise;
    function cancelAll() {
      if (cancelPromise) return cancelPromise;
      cancelled = true;
      // Snapshot this batch's resources before any await. A later batch must
      // never become a target of an older cancellation operation.
      cancelPromise = cancellationDone;
      // Unallocated items have no worker/finalizer; terminate them here.
      for (let i = fileIndexInQueue; i < files.length; i++) {
        const idx = files[i].originalIndex !== undefined ? files[i].originalIndex : i;
        sendStatus({ index: idx, status: 'cancelled', fileName: files[i].name });
        cancelledFiles.delete(idx); pausedAxelFiles.delete(idx);
      }
      const ids = files.slice(0, fileIndexInQueue).map((file, i) => file.originalIndex !== undefined ? file.originalIndex : i);
      const nativeTasks = [];
      for (const idx of ids) {
        if (!ownsTransfer(idx)) continue;
        cancelledFiles.add(idx); pausedAxelFiles.delete(idx);
        activeIntegrityChecks.get(idx)?.cancel?.();
        activeIntegrityChecks.get(idx)?.wake();
        const task = activeNativeTransfers.get(idx); if (task) nativeTasks.push(task);
        const proc = activeAxelProcesses.get(idx); if (proc) killProcess(proc);
      }
      Promise.all(nativeTasks.map(task => task.cancel())).catch(error => console.error('取消下载失败:', error.message));
      if (activeCount === 0) finish({ success: true, cancelled: true });
      return cancelPromise;
    }
    activeBatchCancels.add(cancelAll);
    unsubscribeSlots = downloadSlots.onCapacity(pumpBatch);
    pumpBatch();
  });
});

ipcMain.handle('cancel-download', async (event, fileIndex) => {
  const authorization = await captureControlAuthorization(event);
  assertControlAuthorization(authorization);
  if (fileIndex !== undefined && fileIndex !== null) {
    // 标记取消:无论进程是否正在跑(排队中同样生效),重试循环与保底引擎见到标记立即终止
    pausedAxelFiles.delete(fileIndex);
    cancelledFiles.add(fileIndex);
    if (activeIntegrityChecks.has(fileIndex)) {
      activeIntegrityChecks.get(fileIndex).cancel?.();
      activeIntegrityChecks.get(fileIndex).wake();
    }
    if (activeNativeTransfers.has(fileIndex)) await activeNativeTransfers.get(fileIndex).cancel();
    assertControlAuthorization(authorization);
    const proc = activeAxelProcesses.get(fileIndex);
    if (proc) {
      console.log(`Cancelling single task at index: ${fileIndex}`);
      killProcess(proc);
      activeAxelProcesses.delete(fileIndex);
    }
    return true;
  } else {
    console.log('Cancelling all active downloads...');
    const batches = [...activeBatchCancels];
    await Promise.all(batches.map(cancel => cancel()));
    assertControlAuthorization(authorization);
    return true;
  }
});

// Confirm the operating-system pause/resume operation before updating the UI.
const { controlProcess } = require('./src/main/process-control');
async function pauseProcess(proc) {
  try { return await controlProcess(proc, true); }
  catch (e) { console.warn('暂停进程失败:', e.message); return false; }
}
async function resumeProcess(proc) {
  try { return await controlProcess(proc, false); }
  catch (e) { console.warn('恢复进程失败:', e.message); return false; }
}

// 暂停单个下载任务:挂起 axel 进程(原地冻结,断点/连接全保留);排队/重试间隙的任务打标记,由重试循环检查点退出
ipcMain.handle('pause-download', async (event, fileIndex) => {
  const authorization = await captureControlAuthorization(event);
  assertControlAuthorization(authorization);
  if (cancelledFiles.has(fileIndex)) return { success: false, error: '该任务正在取消' };
  if (activeNativeTransfers.has(fileIndex)) {
    pausedAxelFiles.add(fileIndex);
    await activeNativeTransfers.get(fileIndex).pause();
    assertControlAuthorization(authorization);
    transferStatusSenders.get(fileIndex)?.({ index: fileIndex, status: 'paused', speed: '' });
    return { success: true, suspended: true };
  }
  if (activeIntegrityChecks.has(fileIndex)) {
    pausedAxelFiles.add(fileIndex);
    transferStatusSenders.get(fileIndex)?.({ index: fileIndex, status: 'paused', speed: '' });
    return { success: true, suspended: true };
  }
  const proc = activeAxelProcesses.get(fileIndex);
  if (proc && !proc.killed) {
    const owner = transferStatusSenders.get(fileIndex);
    const controlled = await pauseProcess(proc);
    assertControlAuthorization(authorization);
    if (cancelledFiles.has(fileIndex)) return { success: false, error: '该任务正在取消' };
    if (!owner || transferStatusSenders.get(fileIndex) !== owner || activeAxelProcesses.get(fileIndex) !== proc) return { success: false, error: '任务已结束或已被替换' };
    if (!controlled) return { success:false, error:'无法暂停下载进程，请重试' };
    pausedAxelFiles.add(fileIndex);
    transferStatusSenders.get(fileIndex)?.({ index: fileIndex, status: 'paused', speed: '' });
    return { success: true, suspended: true };
  }
  // 无运行中的进程(排队中或重试退避间隙):标记暂停,重试循环顶部检测到后回传 paused
  pausedAxelFiles.add(fileIndex);
  return { success: true, suspended: false };
});

// 恢复单个下载任务:优先唤醒被挂起的进程(原任务原地继续);无挂起进程时由渲染层重新发起下载走断点续传
ipcMain.handle('resume-download', async (event, fileIndex) => {
  const authorization = await captureControlAuthorization(event);
  assertControlAuthorization(authorization);
  if (cancelledFiles.has(fileIndex)) return { success: false, error: '该任务正在取消' };
  if (activeNativeTransfers.has(fileIndex)) {
    const resumed = activeNativeTransfers.get(fileIndex).resume();
    if (resumed) {
      pausedAxelFiles.delete(fileIndex);
      transferStatusSenders.get(fileIndex)?.({ index: fileIndex, status: 'downloading', speed: '', phase: 'connecting' });
    }
    return { success: resumed, resumed };
  }
  if (activeIntegrityChecks.has(fileIndex)) {
    pausedAxelFiles.delete(fileIndex);
    activeIntegrityChecks.get(fileIndex).wake();
    transferStatusSenders.get(fileIndex)?.({ index: fileIndex, status: 'downloading', speed: '', phase: 'verifying' });
    return { success: true, resumed: true };
  }
  const proc = activeAxelProcesses.get(fileIndex);
  if (proc && !proc.killed) {
    const owner = transferStatusSenders.get(fileIndex);
    const controlled = await resumeProcess(proc);
    assertControlAuthorization(authorization);
    if (cancelledFiles.has(fileIndex)) return { success: false, error: '该任务正在取消' };
    if (!owner || transferStatusSenders.get(fileIndex) !== owner || activeAxelProcesses.get(fileIndex) !== proc) return { success: false, error: '任务已结束或已被替换' };
    if (!controlled) return { success:false, error:'无法恢复下载进程，请重试' };
    pausedAxelFiles.delete(fileIndex);
    transferStatusSenders.get(fileIndex)?.({ index: fileIndex, status: 'downloading', speed: '', phase: 'connecting' });
    return { success: true, resumed: true };
  }
  pausedAxelFiles.delete(fileIndex);
  return { success: true, resumed: false };
});

let activeCopyRepair = false;
ipcMain.handle('repair-transfer-gzip', async (event, id) => {
  if (!Number.isSafeInteger(id)) throw Error('无效任务编号');
  if (activeCopyRepair) throw Error('已有文件正在校验修复');
  activeCopyRepair = true;
  try {
    const authority = await captureDownloadAuthorization(event);
    const readTask = () => {
      const rows = transfersStore.read().completed.filter(row => row.originalIndex === id);
      if (rows.length !== 1 || !rows[0].savePath) throw Error('任务记录已变化，请刷新后重试');
      return rows[0];
    };
    const row = readTask();
    const file = row.fileObj || {};
    assertDownloadAuthorization(authority); // Consume the admission lease once, as for a new transfer.
    const owner = await captureControlAuthorization(event);
    const check = () => { assertControlAuthorization(owner); if (event.sender?.isDestroyed?.()) throw Error('校验窗口已关闭'); };
    const controls = () => {
      check();
      const next = readTask();
      if (next.url !== row.url || next.savePath !== row.savePath || next.liveToken !== row.liveToken) throw Error('原任务已变化');
    };
    controls();
    const ref = row.verification || {};
    return await require('./src/main/gzip-copy-repair').repairCopy({filename:row.savePath, sourceUrl:row.url,
      size:ref.expectedSize || row.size || file.size, md5:ref.expectedMd5 || row.md5 || file.md5, sha256:ref.expectedSha256 || file.sha256,
      storedEtag:row.etag || file.etag, check, checkTask:controls,
      progress:data => event.sender?.send('gzip-copy-progress',{id,...data})});
  } finally { activeCopyRepair = false; }
});
let activeInPlaceRepair = false;
ipcMain.handle('repair-transfer-file', async (event, payload) => {
  const id = typeof payload === 'object' && payload !== null ? payload.id : payload;
  if (!Number.isSafeInteger(id)) throw Error('无效任务编号');
  if (activeInPlaceRepair || activeCopyRepair) throw Error('已有文件正在校验修复');
  activeInPlaceRepair = true;
  try {
    const authority = await captureDownloadAuthorization(event);
    const readTask = () => {
      const rows = transfersStore.read().completed.filter(row => row.originalIndex === id);
      if (rows.length === 1 && rows[0].savePath) return rows[0];
      if (payload && typeof payload === 'object' && payload.savePath && payload.url) {
        return {
          originalIndex: id,
          savePath: payload.savePath,
          url: payload.url,
          size: payload.size,
          md5: payload.md5,
          etag: payload.etag,
          verification: payload.verification || {},
          fileObj: payload.fileObj || {}
        };
      }
      throw Error('任务记录已变化或缺少保存路径，请刷新后重试');
    };
    const row = readTask();
    const file = row.fileObj || {};
    assertDownloadAuthorization(authority);
    const owner = await captureControlAuthorization(event);
    const check = () => {
      assertControlAuthorization(owner);
      if (event.sender?.isDestroyed?.()) throw Error('校验窗口已关闭');
    };
    check();
    let curlBinary = null;
    try {
      curlBinary = require('./src/main/curl-host-policy').requireCurlBinary(
        resolveToolBinary('curl'), binary => probeToolVersion(binary, directEnvironment()));
    } catch (_) {}
    const ref = row.verification || {};
    return await require('./src/main/inplace-file-repair').repairFileInPlace({
      filename: row.savePath,
      sourceUrl: row.url || file.url,
      expectedSize: ref.expectedSize || row.size || file.size,
      md5: ref.expectedMd5 || row.md5 || file.md5,
      sha256: ref.expectedSha256 || file.sha256,
      storedEtag: row.etag || file.etag,
      curlBinary,
      check,
      progress: data => event.sender?.send('file-repair-progress', { id, ...data })
    });
  } finally { activeInPlaceRepair = false; }
});
const manualMd5 = require('./src/main/manual-md5').createManualMd5(enaIntegrity.reference);
ipcMain.handle('verify-transfer-md5', (event, payload) => require('./src/main/manual-md5-history').verifyWithHistory({ manualMd5, store: transfersStore, liveView: transferLiveView }, payload, data => {
  if (!event.sender.isDestroyed?.()) event.sender.send('md5-verification-progress', data);
}));
ipcMain.handle('cancel-transfer-md5', (_event, id) => manualMd5.cancel(id));

ipcMain.handle('open-downloads-folder', (event, folderPath) => {
  let target = folderPath;
  if (!target || typeof target !== 'string' || !fs.existsSync(target)) {
    target = app.getPath('downloads');
  }
  if (!fs.existsSync(target)) {
    try { fs.mkdirSync(target, { recursive: true }); } catch (e) {}
  }
  if (fs.existsSync(target)) {
    // 文件 → 在文件夹中定位(避免用默认程序打开几十GB的数据文件);目录 → 直接打开
    try {
      if (fs.statSync(target).isFile()) {
        shell.showItemInFolder(target);
      } else {
        shell.openPath(target);
      }
    } catch (e) {
      shell.openPath(target);
    }
    return true;
  }
  return false;
});

ipcMain.handle('delete-transfer-file', (event, filePath) => {
  if (!filePath || typeof filePath !== 'string') return { success: false, error: '文件路径为空' };
  try {
    const resolvedTarget = path.resolve(filePath);
    if (transferLiveView) {
      const history = getTransfersData();
      const references = [...history.active, ...history.completed];
      const referenced = references.some(item => {
        const candidate = item.savePath || (item.targetDir && item.name ? path.join(item.targetDir, sanitizePathSegment(item.folder) || '', sanitizePathSegment(item.name) || 'download') : null);
        return candidate && require('./src/main/transfer-path-reference').pathsReferToSameFile(candidate, resolvedTarget);
      });
      if (referenced) return { success: false, error: '该路径仍被活动任务或完成记录引用，请先核对并移除对应记录', code: 'TRANSFER_FILE_REFERENCED' };
    }
    // Resolve once and verify references before deleting this exact target.
    filePath = resolvedTarget;
    let deletedCount = 0;
    // 1. 删除主文件(如果存在)
    if (fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      if (!st.isFile()) return { success: false, error: '目标不是普通文件，已拒绝删除' };
      fs.unlinkSync(filePath);
      deletedCount++;
    }
    // 2. 彻底清理分片、断点与未完成缓存文件 (.st / .aria2 / .aria2c / .tmp / .part)
    for (const suffix of ['.st', '.biodl.json', '.biodl-verification.json', '.aria2', '.aria2c', '.tmp', '.part', '.biodl-part', '.biodl-journal']) {
      const partialPath = filePath + suffix;
      try {
        if (fs.existsSync(partialPath)) {
          fs.unlinkSync(partialPath);
          deletedCount++;
        }
      } catch (e) {}
    }
    return { success: true, deletedCount };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ---------- 粘贴 cURL 下载:解析 + 带会话(Cookie/请求头)流式下载 ----------
// ---------- NCBI 会话式导出 → efetch 分页下载(把一次性大流拆成可逐页重试的小请求) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ncbiReportToRettype(report) {
  const r = String(report || '').toLowerCase();
  return ({ genbank: 'gb', gb: 'gb', gbwithparts: 'gbwithparts', gbc: 'gbc', gff: 'gff3', gff3: 'gff3', fasta: 'fasta', fa: 'fasta', docsum: 'docsum', acc: 'acc', accession: 'acc' })[r] || 'gb';
}
function ncbiRettypeExt(rettype) {
  if (rettype === 'fasta') return 'fa';
  if (rettype === 'docsum') return 'xml';
  if (rettype === 'gff3') return 'gff3';
  return 'gb';
}
function extractCookieValue(cookie, name) {
  for (const p of String(cookie || '').split(/;\s*/)) {
    const eq = p.indexOf('=');
    if (eq > 0 && p.slice(0, eq).trim() === name) return p.slice(eq + 1).trim();
  }
  return '';
}
function queryParam(url, name) {
  try { return new URL(url).searchParams.get(name) || ''; } catch (e) { return ''; }
}
function termFromHeaders(headers) {
  const ref = (headers || []).find((h) => h && h.name && h.name.toLowerCase() === 'referer');
  if (ref) { const m = String(ref.value).match(/[?&]term=([^&]+)/); if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } } }
  return '';
}
function buildEfetchUrl({ db, queryKey, webEnv, rettype, retstart, retmax }) {
  return 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?' + [
    'db=' + encodeURIComponent(db),
    'query_key=' + encodeURIComponent(queryKey),
    'WebEnv=' + webEnv, // 保留 cookie 中的编码形式(如 %40),不二次编码
    'rettype=' + encodeURIComponent(rettype),
    'retmode=text',
    'retstart=' + retstart,
    'retmax=' + retmax
  ].join('&');
}

async function downloadNcbiPaginated(parsed, saveDir, send, shouldCancel) {
  const url = parsed.url;
  const db = queryParam(url, 'db') || 'nuccore';
  const queryKey = queryParam(url, 'query_key') || queryParam(url, 'QueryKey');
  const report = queryParam(url, 'report') || 'genbank';
  const webEnv = extractCookieValue(parsed.cookie, 'WebEnv');
  if (!queryKey || !webEnv) throw new Error('缺少 query_key 或 WebEnv,无法转换。请确认粘贴的 cURL 含完整 Cookie。');
  const rettype = ncbiReportToRettype(report);
  const ext = ncbiRettypeExt(rettype);
  const isGenbankLike = (rettype === 'gb' || rettype === 'gbwithparts' || rettype === 'gbc' || rettype === 'gff3');

  const reqHeaders = {
    'User-Agent': ((parsed.headers || []).find((h) => h && h.name && h.name.toLowerCase() === 'user-agent') || {}).value || 'Mozilla/5.0',
    'Cookie': parsed.cookie || ''
  };
  const PAGE = 100;

  // 1) 总数探针:越界 retstart 让 NCBI 自报总数;失败则改用增量分页(进度不显示总数)
  let total = 0;
  try {
    const probe = await axios.get(buildEfetchUrl({ db, queryKey, webEnv, rettype, retstart: 999999999, retmax: 1 }), { proxy: false, headers: reqHeaders, timeout: 60000, validateStatus: () => true, maxRedirects: 5 });
    const body = typeof probe.data === 'string' ? probe.data : String(probe.data || '');
    const m = body.match(/History\s+includes\s+([\d,]+)/i) || body.match(/(\d[\d,]*)\s*(?:identifiers?|sequences?|records?|IDs?)/i);
    if (m) total = parseInt(m[1].replace(/,/g, ''), 10) || 0;
  } catch (e) {}

  const tmpDir = path.join(saveDir, '.ncbi_chunks_' + Date.now());
  fs.mkdirSync(tmpDir, { recursive: true });
  const chunkFiles = [];
  let cleaned = false;
  const cleanup = () => { if (cleaned) return; cleaned = true; try { for (const f of chunkFiles) fs.unlinkSync(f); fs.rmdirSync(tmpDir); } catch (e) {} };

  const fetchPage = async (retstart) => {
    let lastErr = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        const resp = await axios.get(buildEfetchUrl({ db, queryKey, webEnv, rettype, retstart, retmax: PAGE }), { proxy: false, headers: reqHeaders, timeout: 600000, validateStatus: () => true, maxRedirects: 5 });
        const text = typeof resp.data === 'string' ? resp.data : String(resp.data || '');
        if (resp.status >= 400) {
          const error = new Error('NCBI 分页 HTTP ' + resp.status + '；未确认完整导出，不能以错误页作为正常结束');
          error.stopExport = true; throw error;
        }
        if (!text || text.length < 2) return null;
        if (/^<\?xml|<!doctype|<html/i.test(text.slice(0, 80)) && !/^LOCUS|^>/.test(text)) { lastErr = new Error('返回非数据(会话可能过期)'); await sleep(3000); continue; }
        return text;
      } catch (e) { if (e.stopExport) throw e; lastErr = e; await sleep(3000 * attempt); }
    }
    throw lastErr || new Error('分页下载失败 retstart=' + retstart);
  };

  try {
    let retstart = 0, records = 0, pageIdx = 0;
    const totalPages = total > 0 ? Math.ceil(total / PAGE) : null;
    while (true) {
      if (shouldCancel && shouldCancel()) {
        const e = new Error('CANCELLED');
        e.isCancelled = true;
        throw e; // 外层 catch 负责清理临时分片
      }
      const text = await fetchPage(retstart);
      if (!text) break;
      const chunkPath = path.join(tmpDir, 'chunk_' + String(retstart).padStart(9, '0') + '.' + ext);
      fs.writeFileSync(chunkPath, text, 'utf8');
      chunkFiles.push(chunkPath);
      const pageRec = isGenbankLike ? (text.match(/^LOCUS/gm) || []).length : (rettype === 'fasta' ? (text.match(/^>/gm) || []).length : 1);
      records += pageRec;
      pageIdx++;
      send({ status: 'progress', percentage: totalPages ? Math.min(99, Math.floor(pageIdx / totalPages * 100)) : null, speed: `第 ${pageIdx}${totalPages ? '/' + totalPages : ''} 页 · 累计 ${records} 条` });
      if (pageRec < PAGE) break;                 // 本页不满 → 到末尾
      if (total > 0 && retstart + PAGE >= total) break;
      retstart += PAGE;
      await sleep(400);                          // 无 API key 限速约 3 请求/秒
    }
    if (chunkFiles.length === 0) throw new Error('未获取到任何记录:会话可能已过期,或 query_key 与 WebEnv 不匹配。请重新 Copy as cURL。');

    const term = termFromHeaders(parsed.headers);
    const base = sanitizePathSegment(term ? `${term}_qk${queryKey}` : `ncbi_${db}_qk${queryKey}`) || ('ncbi_' + Date.now());
    const finalName = `${base}.${ext}`;
    const finalPath = path.join(saveDir, finalName);
    await new Promise((resolve, reject) => {
      // Session exports never overwrite an existing result (or an unfinished
      // previous export). A failed merge leaves its partial file for inspection.
      const ws = fs.createWriteStream(finalPath, { flags: 'wx' });
      let activeReader;
      ws.on('error', error => { activeReader?.destroy(); reject(error); });
      let i = 0;
      const pipeNext = () => {
        if (i >= chunkFiles.length) { ws.end(); return; }
        const rs = fs.createReadStream(chunkFiles[i++]); activeReader = rs;
        rs.on('error', error => { ws.destroy(); reject(error); });
        rs.pipe(ws, { end: false });
        rs.on('end', pipeNext);
      };
      ws.on('finish', resolve);
      pipeNext();
    });

    let warn = '';
    if (total > 0 && isGenbankLike && records !== total) throw new Error(`导出记录数 ${records} ≠ 官方总数 ${total}；文件保留，未标记完成`);
    cleanup();
    const size = fs.statSync(finalPath).size;
    send({ status: 'completed', name: finalName, savePath: finalPath, downloaded: size, warn });
    return { success: true, savePath: finalPath, name: finalName };
  } catch (e) {
    cleanup();
    throw e;
  }
}

ipcMain.handle('parse-curl', (event, { text }) => {
  try {
    const parsed = parseCurlCommand(text);
    return {
      success: true,
      parsed,
      preview: { url: parsed.url, method: parsed.method, headerCount: parsed.headers.length, hasCookie: !!parsed.cookie, hasData: !!parsed.data }
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('download-curl', async (event, { parsed, saveDir }) => {
  const send = (d) => { try { event.sender.send('curl-download-progress', d); } catch (e) {} };
  try {
    if (!parsed || !parsed.url) throw new Error('缺少解析结果');
    const downloadAuthorization = await captureDownloadAuthorization(event);
    const dir = saveDir || app.getPath('downloads');
    // No await between final session/lease + installation fence and admission.
    // Gate the entire entry, before mkdir, ordinary HTTP or NCBI's first probe.
    assertDownloadAuthorization(downloadAuthorization);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // NCBI 会话式导出链接:转换为 efetch 分页下载(稳健、可逐页重试),而非直接拉一次性大流
    if (isSessionBoundNcbiLink(parsed.url) && queryParam(parsed.url, 'query_key') && extractCookieValue(parsed.cookie, 'WebEnv')) {
      return await downloadNcbiPaginated(parsed, dir, send);
    }

    const headers = {};
    for (const h of (parsed.headers || [])) { if (h && h.name) headers[h.name] = h.value; }
    if (parsed.cookie) headers['Cookie'] = parsed.cookie;

    const axiosOptions = {
      proxy: false,
      url: parsed.url,
      method: (parsed.method || 'GET').toUpperCase(),
      headers,
      responseType: 'stream',
      maxRedirects: 8,
      timeout: 30 * 60 * 1000,
      validateStatus: () => true,
      data: parsed.data || undefined
    };

    send({ status: 'progress', percentage: 0, speed: '连接中…' });
    const response = await axios(axiosOptions);
    if (response.status !== 200) {
      response.data.destroy();
      throw new Error(`服务器返回 HTTP ${response.status}（完整会话下载需要 200；不会将未核对的分段当作全文）`);
    }

    // 文件名:优先 Content-Disposition,否则从 URL 取,最后清洗非法字符
    let name = '';
    const cd = String(response.headers['content-disposition'] || '');
    const mcd = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)"?/i) || cd.match(/filename="?([^";]+)"?/i);
    if (mcd) { try { name = decodeURIComponent(mcd[1].trim()); } catch (e) { name = mcd[1].trim(); } }
    if (!name) name = fileNameFromUrl(parsed.url);
    name = sanitizePathSegment(name) || ('download_' + Date.now());
    const savePath = path.join(dir, name);

    const total = parseInt(response.headers['content-length'] || '0', 10) || 0;
    const writer = fs.createWriteStream(savePath, { flags: 'wx' });
    return await new Promise((resolve, reject) => {
      let downloaded = 0, lastB = 0, timer = null, firstChunk = true, done = false;
      const finish = (err) => {
        if (done) return; done = true;
        if (timer) clearInterval(timer);
        try { writer.destroy(); } catch (e) {}
        try { response.data.destroy(); } catch (e) {}
        if (err) {
          // Never unlink a user file on EEXIST, nor destroy partial evidence.
          // Exclusive creation ensures this attempt could not overwrite it.
          send({ status: 'failed', message: err.message });
          reject(err);
        } else {
          send({ status: 'completed', name, savePath, downloaded });
          resolve({ success: true, savePath, name });
        }
      };
      writer.on('error', (e) => finish(e));
      response.data.on('error', (e) => finish(e));
      timer = setInterval(() => {
        const diff = downloaded - lastB; lastB = downloaded;
        const bps = diff / 0.5;
        const speedStr = bps > 1048576 ? (bps / 1048576).toFixed(2) + ' MB/s' : bps > 1024 ? (bps / 1024).toFixed(1) + ' KB/s' : Math.round(bps) + ' B/s';
        const pct = total > 0 ? Math.min(99, Math.floor(downloaded / total * 100)) : null;
        send({ status: 'progress', percentage: pct, speed: speedStr + '  ' + fmtBytes(downloaded) + (total > 0 ? '/' + fmtBytes(total) : '') });
      }, 500);
      response.data.on('data', (chunk) => {
        downloaded += chunk.length;
        if (firstChunk) {
          firstChunk = false;
          const head = chunk.slice(0, 1024).toString('utf8').trimStart().toLowerCase();
          if ((head.startsWith('<!doctype html') || head.startsWith('<html')) && !/\.(html?|xhtml)$/i.test(name)) {
            return finish(new Error('服务器返回网页(错误页/会话失效),非可下载文件。请重新 Copy as cURL(会话可能已过期)。'));
          }
        }
      });
      response.data.pipe(writer);
      writer.on('finish', () => {
        if (total > 0 && downloaded !== total) return finish(new Error(`下载不完整 ${downloaded}/${total} 字节`));
        finish(null);
      });
    });
  } catch (e) {
    send({ status: 'failed', message: e.message });
    throw e;
  }
});

function buildAppMenu() {
  const tpl = [
    { label: app.name, submenu: [ { role: 'about' }, { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' } ] },
    { label: 'File', submenu: [
      { label: '添加链接…', accelerator: 'CmdOrCtrl+N', click: () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); mainWindow.webContents.send('menu-add-link'); } } },
      { type: 'separator' },
      { role: 'close' }
    ] },
    { label: 'Edit', submenu: [ { role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' } ] },
    { label: 'View', submenu: [ { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' } ] },
    { label: 'Window', submenu: [ { role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' } ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}


// ==========================================
// 【诊断测速与日志管理 IPC 接口 (v1.4.5)】
// ==========================================

// 测试连通性与节点测速
ipcMain.handle('test-node-connection', async () => {
  const testUrl = 'https://www.ncbi.nlm.nih.gov/';
  
  // 2. 直连诊断
  let directOk = false;
  let directTime = 0;
  try {
    const start = Date.now();
    await axios.get(testUrl, { timeout: 5000, proxy: false });
    directTime = Date.now() - start;
    directOk = true;
  } catch (e) {
    console.warn('Direct connection diagnostics failed:', e.message);
  }

  return {
    direct: { ok: directOk, time: directTime }
  };
});

// 获取本地诊断日志列表
ipcMain.handle('get-logs-list', async () => {
  try {
    if (!fs.existsSync(LOG_DIR)) return [];
    const files = fs.readdirSync(LOG_DIR);
    const logs = [];
    files.forEach(file => {
      if (!file.endsWith('.log')) return;
      const filePath = path.join(LOG_DIR, file);
      const stats = fs.statSync(filePath);
      logs.push({
        name: file,
        size: stats.size,
        time: stats.mtimeMs
      });
    });
    // 按修改时间倒序
    logs.sort((a, b) => b.time - a.time);
    return logs;
  } catch (err) {
    console.error('Failed to get logs list:', err);
    return [];
  }
});

// 读取特定的日志内容
ipcMain.handle('read-log-content', async (event, filename) => {
  try {
    const safeName = path.basename(filename);
    const filePath = path.join(LOG_DIR, safeName);
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath, 'utf8');
    }
    return '';
  } catch (err) {
    console.error('Failed to read log content:', err);
    return '';
  }
});

// 删除特定的本地日志
ipcMain.handle('delete-log', async (event, filename) => {
  try {
    const safeName = path.basename(filename);
    const filePath = path.join(LOG_DIR, safeName);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  } catch (err) {
    console.error('Failed to delete log file:', err);
    return false;
  }
});

// ==========================================
// 【导出无头服务调度器 (支持 Web Server & CLI 100% 逻辑复用)】
// ==========================================
module.exports = {
  disposeSpeedtestOwner: speedtestSessions.dispose,
  installTailEvidenceRuntime,
  createTailInspectionResolver,
  inspectTailTransactions,
  installLiteIdentityRuntime,
  setStandaloneCliConcurrency,
  getDownloadSlotsStatus: () => downloadSlots.status(),
  getStagingDeliveryStatus: () => stagingDeliveryQueue.status(),
  isElectron,
  eventBus,
  headlessHandlers,
  headlessListeners,
  ensureBinaries,
  callIpcHandler: async (channel, payload) => {
    const fn = headlessHandlers[channel];
    if (!fn) throw new Error(`Handler not found for channel: ${channel}`);
    const sender = {
      isDestroyed: () => false,
      send: (ch, data) => eventBus.emit(ch, data),
      on: (ch, listener) => eventBus.on(ch, listener),
      once: (ch, listener) => eventBus.once(ch, listener),
      removeListener: (ch, listener) => eventBus.removeListener(ch, listener)
    };
    return await fn({ sender }, payload);
  },
  sendIpcSignal: (channel, ...args) => {
    ipcMain.emit(channel, { sender: { send: (ch, data) => eventBus.emit(ch, data) } }, ...args);
  }
};
