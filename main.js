const { backendGet } = require('./src/main/backend-request');
const isElectron = Boolean(process.versions && process.versions.electron) && process.env.BIODL_HEADLESS !== '1';
let electron = {};
try {
  if (isElectron) electron = require('electron');
} catch (e) {}

const path = require('path');
const fs = require('fs');
const originalFs = isElectron ? require('original-fs') : fs;
const { spawn, spawnSync, exec } = require('child_process');
const axios = require('axios');
const cheerio = require('cheerio');
function loadJsYaml() {
  try { return require('js-yaml'); } catch (_) {}
  // 2.0.41 原地升级只同步 packages/，不保证带上新增的 node_modules 依赖。
  try { return require('./packages/vendor/node_modules/js-yaml'); } catch (_) {}
  throw new Error("Cannot find module 'js-yaml'");
}
const yaml = loadJsYaml();
const os = require('os');
const crypto = require('crypto');
const EventEmitter = require('events');
const { createEnaResolver, verifyFile } = require('./src/main/download-integrity');
const { bioSource, createBioTransferGuard } = require('./src/main/bio-transfer-guard');
const downloadFiles = require('./src/main/download-files');
const transferScheduler = require('./src/main/transfer-scheduler').createTransferScheduler();
const transferControlWaiters = new Map();
async function waitForTransferControl(id) {
  while (pausedAxelFiles.has(id) && !cancelledFiles.has(id)) {
    await new Promise(resolve => transferControlWaiters.set(id, resolve));
    transferControlWaiters.delete(id);
  }
  if (cancelledFiles.has(id)) throw new Error('Cancelled');
}
const { errorDetails, formatDiagnostic, redact: redactDiagnostic } = require('./src/main/download-diagnostics');
const { selectEngine, runAria, ariaEnvironment, migrateEngineSettings, storeEngineSettings } = require('./src/main/download-engines');
const enaIntegrity = createEnaResolver(async (accession) => {
  const url = `https://www.ebi.ac.uk/ena/portal/api/filereport?accession=${encodeURIComponent(accession)}&result=read_run&fields=run_accession,fastq_ftp,fastq_md5,fastq_bytes&format=json`;
  // ENA regularly needs more than six seconds. Retry transient failures on
  // the same configured route; a failed metadata request must not disable MD5 forever.
  const proxy = clashProcess !== null ? { protocol: 'http', host: '127.0.0.1', port: 43289 } : false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return (await axios.get(url, { timeout: 20000, proxy })).data; }
    catch (error) {
      const status = error.response?.status;
      if (attempt || (status && ![408,429,500,502,503,504].includes(status))) throw error;
    }
  }
});

const eventBus = new EventEmitter();
const headlessHandlers = {};
const headlessListeners = {};

const app = electron.app || {
  getPath: (name) => {
    if (name === 'userData') return process.env.BIODL_DATA_DIR || path.join(os.homedir(), '.bio-downloader');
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

// Share the CLI's explicit data-directory override for isolated desktop checks.
if (isElectron && process.env.BIODL_DATA_DIR) {
  fs.mkdirSync(process.env.BIODL_DATA_DIR, { recursive: true });
  app.setPath('userData', path.resolve(process.env.BIODL_DATA_DIR));
}

const ipcMain = electron.ipcMain || {
  handle: (channel, fn) => { headlessHandlers[channel] = fn; },
  on: (channel, fn) => { (headlessListeners[channel] = headlessListeners[channel] || []).push(fn); },
  emit: (channel, ...args) => {
    if (headlessListeners[channel]) headlessListeners[channel].forEach(fn => fn(...args));
  }
};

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

const BrowserView = electron.BrowserView || class {};
const dialog = electron.dialog || { showOpenDialog: async () => ({ canceled: true }) };
const shell = electron.shell || {
  showItemInFolder: (p) => console.log('[shell.showItemInFolder]', p),
  openPath: async (p) => console.log('[shell.openPath]', p),
  openExternal: async (url) => console.log('[shell.openExternal]', url)
};
const session = electron.session || { fromPartition: () => ({ webRequest: { onBeforeRequest: () => {} } }) };
const Menu = electron.Menu || { setApplicationMenu: () => {}, buildFromTemplate: () => ({}) };

// ===== 热更新签名验签 =====
// 内嵌的热更新补丁验签公钥(Ed25519)。私钥离线保管,仅在发布补丁时签名。
// 任何补丁必须 sha256 匹配、且签名通过该公钥验证,才会被应用;否则中止并保留当前版本。
const HOT_UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAdmJCuvTeFDhaU9DPSEP3yfSmf8OCCxnrt206d4L6VWY=
-----END PUBLIC KEY-----`;

// 计算文件 sha256(hex,小写)
function fileSha256(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// 校验补丁:sha256 必须匹配,且签名(对 sha256 十六进制串的 Ed25519 签名, base64)必须通过公钥验证
function verifyPatchFile(filePath, expectedSha256, signatureB64) {
  if (!expectedSha256 || !signatureB64) return false;
  const actual = fileSha256(filePath);
  if (actual !== String(expectedSha256).toLowerCase()) {
    console.error(`[HotPatch] sha256 不匹配: 期望 ${expectedSha256}, 实际 ${actual}`);
    return false;
  }
  try {
    const ok = crypto.verify(null, Buffer.from(actual), HOT_UPDATE_PUBLIC_KEY, Buffer.from(signatureB64, 'base64'));
    if (!ok) console.error('[HotPatch] 签名验证未通过');
    return ok;
  } catch (e) {
    console.error('[HotPatch] 签名验证异常:', e.message);
    return false;
  }
}

// 简易 semver 比较: a>b 返回 1, a<b 返回 -1, 相等 0(按数字段比较,用于防降级)
function compareVersions(a, b) {
  const [ca, ra] = String(a || '0').split('+')[0].split('-');
  const [cb, rb] = String(b || '0').split('+')[0].split('-');
  const pa = ca.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = cb.split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0, db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  if (ra === rb) return 0;
  if (!ra) return 1;
  if (!rb) return -1;
  const aa = ra.split('.'), bb = rb.split('.');
  for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
    if (aa[i] === bb[i]) continue;
    if (aa[i] === undefined) return -1;
    if (bb[i] === undefined) return 1;
    const na = /^\d+$/.test(aa[i]), nb = /^\d+$/.test(bb[i]);
    if (na && nb) return Number(aa[i]) > Number(bb[i]) ? 1 : -1;
    if (na !== nb) return na ? -1 : 1;
    return aa[i] > bb[i] ? 1 : -1;
  }
  return 0;
}

// 判断 URL 是否与 BACKEND_BASE_URL 同源(热更新补丁只允许来自官方后端)
function isSameOrigin(url) {
  try {
    return new URL(url).origin === new URL(BACKEND_BASE_URL).origin;
  } catch (e) {
    return false;
  }
}

// 加载 .env 配置文件 (兼容开发与打包环境)
function loadEnv() {
  const envPaths = [
    path.join(__dirname, '.env'),
    path.join(app.getAppPath(), '.env'),
    path.join(app.getAppPath(), '../.env') // 支持在主工程目录下本地调试
  ];
  for (const envPath of envPaths) {
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, 'utf8').split('\n');
      for (const line of lines) {
        const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/);
        if (match) {
          const key = match[1];
          let val = match[2].trim();
          if (val.startsWith('"') && val.endsWith('"')) {
            val = val.substring(1, val.length - 1);
          } else if (val.startsWith("'") && val.endsWith("'")) {
            val = val.substring(1, val.length - 1);
          }
          process.env[key] = val;
        }
      }
    }
  }
}

// 综合加载所有配置
let BACKEND_BASE_URL = 'https://biodown.ye.aimeals.cn';

function loadConfiguration() {
  loadEnv();
  if (process.env.BACKEND_BASE_URL) {
    BACKEND_BASE_URL = process.env.BACKEND_BASE_URL;
    return;
  }

  // 尝试从打包后的 config.json 中读取配置 (常用于 GHA 自动构建注入)
  try {
    const configPaths = [
      path.join(__dirname, 'config.json'),
      path.join(app.getAppPath(), 'config.json')
    ];
    for (const configPath of configPaths) {
      if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (config.BACKEND_BASE_URL) {
          BACKEND_BASE_URL = config.BACKEND_BASE_URL;
          console.log('Loaded BACKEND_BASE_URL from config.json:', BACKEND_BASE_URL);
          return;
        }
      }
    }
  } catch (e) {
    console.error('加载 config.json 失败:', e);
  }
}
loadConfiguration();

let mainWindow;
if (!isElectron) {
  mainWindow = new BrowserWindow();
}
let extractionWindow = null; // 引导式提取独立弹出窗口
let clashProcess = null;
let currentRealNodeCount = 0; // retained account aliases, not independent IPs
let currentPhysicalNodeCount = 0; // airport + route-name groups
let currentNodeVerified = false;
let clashLifecycleQueue = Promise.resolve();
let currentNodeTier = null; // 1: 一级高速节点(>=6.0Mbps), 2: 二级标准节点(>=2.0Mbps), 3: 三级保底节点
const CLASH_CONTROL_URL = 'http://127.0.0.1:43299';
const LOCAL_NODE_PREFILTER_TIMEOUT_MS = 2500;
const LOCAL_NODE_SPEED_TEST_URL = 'https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR390728/SRR390728';
const LOCAL_NODE_SPEED_SAMPLE_BYTES = 16 * 1024 * 1024;
const LOCAL_NODE_TEST_TIMEOUT_MS = 20000;
const LOCAL_NODE_TIER1_MBPS = 6.0;
const LOCAL_NODE_TIER2_MBPS = 2.0;
const LOCAL_NODE_TEST_CONCURRENCY = 5;
const LOCAL_NODE_BENCH_BASE_PORT = 43310;
const ACCOUNT_AIRPORTS = { 1: '一分机场', 2: '一分机场', 3: '一元机场', 4: '一元机场', 5: '一元机场', 6: 'iKuuu' };
let currentAxelProcess = null;
const activeAxelProcesses = new Map();
const activeNativeTransfers = new Map();
const { startNativeDownload, acknowledgeNativeDownload, nativeReceiptKey } = require('./src/main/native-download');
const activeIntegrityChecks = new Map();
const pausedAxelFiles = new Set(); // 用户手动暂停的 fileIndex:kill 进程但保留 axel 断点(.st),进程退出不自动重试,状态回传 paused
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

function getTransfersData() {
  return transfersStore.read();
}

function saveTransfersData(data) {
  return transfersStore.save(data);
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

// 获取 clash 配置存储的工作空间
const CLASH_WORK_DIR = path.join(app.getPath('userData'), 'clash');
if (!fs.existsSync(CLASH_WORK_DIR)) {
  fs.mkdirSync(CLASH_WORK_DIR, { recursive: true });
}

// 获取用户空间中用于存放二进制可执行文件的目录（避免在 Windows Temp 临时目录下由于权限/杀毒软件拦截导致无法执行）
const USER_BIN_DIR = path.join(app.getPath('userData'), 'bin');
if (!fs.existsSync(USER_BIN_DIR)) {
  fs.mkdirSync(USER_BIN_DIR, { recursive: true });
}

// 拷贝 Country.mmdb 和 GeoSite.dat 依赖到工作空间
function ensureClashDataFiles() {
  const mmdbSrc = path.join(BIN_DIR, 'Country.mmdb');
  const mmdbDest = path.join(CLASH_WORK_DIR, 'Country.mmdb');
  const datSrc = path.join(BIN_DIR, 'GeoSite.dat');
  const datDest = path.join(CLASH_WORK_DIR, 'GeoSite.dat');

  if (fs.existsSync(mmdbSrc) && (!fs.existsSync(mmdbDest) || fs.statSync(mmdbSrc).size !== fs.statSync(mmdbDest).size)) {
    fs.copyFileSync(mmdbSrc, mmdbDest);
    console.log('Copied Country.mmdb to user space');
  }
  if (fs.existsSync(datSrc) && (!fs.existsSync(datDest) || fs.statSync(datSrc).size !== fs.statSync(datDest).size)) {
    fs.copyFileSync(datSrc, datDest);
    console.log('Copied GeoSite.dat to user space');
  }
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
      { src: arch === 'arm64' && fs.existsSync(portableAxel) ? portableAxel : path.join(BIN_DIR, 'darwin', 'axel'), dest: 'axel', fromAsar: true },
      { src: path.join(BIN_DIR, 'darwin', 'mihomo_aarch64'), dest: 'mihomo_aarch64' },
      { src: path.join(BIN_DIR, 'darwin', 'mihomo_x86_64'), dest: 'mihomo_x86_64' }
    );
  } else if (platform === 'win32') {
    filesToCopy.push(
      { src: path.join(BIN_DIR, 'win32', 'axel.exe'), dest: 'axel.exe' },
      { src: path.join(BIN_DIR, 'win32', 'mihomo_windows_x86_64.exe'), dest: 'mihomo_windows_x86_64.exe' },
      { src: path.join(BIN_DIR, 'win32', 'msys-2.0.dll'), dest: 'msys-2.0.dll' },
      { src: path.join(BIN_DIR, 'win32', 'msys-crypto-3.dll'), dest: 'msys-crypto-3.dll' },
      { src: path.join(BIN_DIR, 'win32', 'msys-ssl-3.dll'), dest: 'msys-ssl-3.dll' }
    );
  } else if (platform === 'linux') {
    filesToCopy.push(
      arch === 'arm64'
        ? { src: path.join(BIN_DIR, 'linux', 'mihomo_linux_arm64'), dest: 'mihomo_linux_arm64' }
        : { src: path.join(BIN_DIR, 'linux', 'mihomo_linux_amd64'), dest: 'mihomo_linux_amd64' },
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

// 获取 Clash 执行路径
function getClashBinaryPath() {
  const platform = os.platform();
  const arch = os.arch();
  
  if (platform === 'darwin') {
    return arch === 'arm64' 
      ? path.join(USER_BIN_DIR, 'mihomo_aarch64')
      : path.join(USER_BIN_DIR, 'mihomo_x86_64');
  } else if (platform === 'win32') {
    return path.join(USER_BIN_DIR, 'mihomo_windows_x86_64.exe');
  } else if (platform === 'linux') {
    return path.join(USER_BIN_DIR, arch === 'arm64' ? 'mihomo_linux_arm64' : 'mihomo_linux_amd64');
  }
  throw new Error('不支持的操作系统平台: ' + platform);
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
  const env = toolId === 'aria2' ? ariaEnvironment(candidate.path) : { ...process.env };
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
// 【按需轻量插件管理器 (Plugin Manager)】
// 不将大体积第三方工具打包入基础 asar/安装包,零增加主程序体积。
// 当用户触发 FTP/SFTP 等协议时,按需自动拉取轻量单文件二进制插件。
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
  settings = migrateEngineSettings(settings);
  if (!settings.defaultDir) settings.suggestedDefaultDir = resolveDefaultDownloadDir();
  return settings;
}

function saveSettings(settings) {
  const current = getSettings();
  const updated = { ...current, ...settings };
  delete updated.suggestedDefaultDir;
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(storeEngineSettings(updated), null, 2), 'utf8');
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
    title: '生信数据多线程加速下载器',
    icon: iconFile,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true,
      // 2.0.0 引导式提取:允许渲染进程内嵌 <webview> 内置浏览器(独立分区会话)
      webviewTag: true
    },
    frame: true,
    show: false,
    backgroundColor: '#0f172a'
  });

  mainWindow.loadFile('index.html');
  hotUpdater.acknowledge(process.env.BIODL_UPDATE_RECEIPT, app.getVersion(), path.join(process.resourcesPath, 'app.asar'));
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (process.env.BIODL_UPDATE_FAILURE) {
      const reason = process.env.BIODL_UPDATE_FAILURE; delete process.env.BIODL_UPDATE_FAILURE;
      dialog.showErrorBox('更新未完成，已恢复原版本', reason + '\n请重试或使用完整安装包更新。');
    }
  });



  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  if (!isElectron) return; // 无头模式下不创建原生窗口，由 Web Server / CLI 调度
  ensureBinaries();
  ensureClashDataFiles();
  createWindow();
  const remoteFile = path.join(app.getPath('userData'), 'desktop-control-state.json');
  let remoteState;
  try { remoteState = JSON.parse(fs.readFileSync(remoteFile,'utf8')); } catch (_) { remoteState = { id: require('crypto').randomUUID(), seen: [] }; }
  const saveRemote = () => fs.writeFileSync(remoteFile, JSON.stringify(remoteState), { mode: 0o600 });
  saveRemote();
  let pollingDesktop = false, remoteNextPoll = 0, remoteFailures = 0;
  const remoteTimer = setInterval(async () => {
    if (pollingDesktop || Date.now()<remoteNextPoll || !getSettings().desktopRemoteEnabled || !mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) return;
    const token = getSettings().token;if (!token) return;
    pollingDesktop = true;
    try {
      const snapshot = await mainWindow.webContents.executeJavaScript('desktopCommandStatus()');
      if (!snapshot) return;
      if (remoteState.lastError) snapshot.remoteCommandError=remoteState.lastError;
      snapshot.active = snapshot.active.slice(0,50);
      if (snapshot.submission?.accession) snapshot.submission.accession = snapshot.submission.accession.slice(0,1000);
      const response = await axios.post(`${BACKEND_BASE_URL}/api/desktop-control/${remoteState.id}/heartbeat`, { name: os.hostname(), snapshot, ack: remoteState.ack }, { headers: { Authorization: 'Bearer ' + token }, proxy: false, timeout: 8000 });
      remoteFailures=0;
      const command = response.data?.command;
      if (command?.id && !remoteState.seen.includes(command.id)) {
        if (snapshot.busy) return; // keep queued command for a later heartbeat
        // Persist claim before dispatch: reconnect cannot create a duplicate task.
        // Crash at this boundary is reported as claimed, never silently replayed.
        remoteState.seen = [...remoteState.seen.slice(-99),command.id];remoteState.ack={id:command.id};saveRemote();
        try { await mainWindow.webContents.executeJavaScript(`acceptDesktopCommand(${JSON.stringify(command)})`); }
        catch(error) { remoteState.lastError={id:command.id,message:error.message};saveRemote(); }
      } else if (command?.id) { remoteState.ack={id:command.id};saveRemote(); }
    } catch (error) {
      remoteNextPoll=Date.now()+Math.min(120000,10000*2**Math.min(4,remoteFailures++));
      console.warn('网页设备控制暂不可用:', error.message);
    }
    finally { pollingDesktop = false; }
  }, 10000);
  app.once('will-quit', () => clearInterval(remoteTimer));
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
  setupExtractionBrowser(); // 2.0.0 引导式提取:初始化内置浏览器分区会话/下载拦截/资源嗅探
  buildAppMenu();           // 应用菜单:File 含「添加链接 / 打开引导式提取」

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  stopClash();
  killAllAxelProcesses();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('will-quit', () => {
  stopClash();
  killAllAxelProcesses();
});

// ==========================================
// 【Clash 运行控制模块与端口占用检测】
// ==========================================
const net = require('net');

function killExistingClashProcesses() {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      exec('taskkill /F /IM mihomo_windows_x86_64.exe', () => {
        resolve();
      });
    } else {
      exec('killall -9 mihomo_aarch64 mihomo_x86_64 mihomo_linux_amd64 mihomo 2>/dev/null', () => {
        resolve();
      });
    }
  });
}

function checkPortBusy(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
      .once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          resolve(true);
        } else {
          resolve(false);
        }
      })
      .once('listening', () => {
        server.close();
        resolve(false);
      })
      .listen(port, '127.0.0.1');
  });
}

function waitForPortReady(port, host = '127.0.0.1', timeoutMs = 4000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryConnect = () => {
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`加速核心端口 ${port} 启动超时，可能被安全软件拦截或端口冲突`));
      }
      const sock = new net.Socket();
      sock.setTimeout(400);
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        sock.destroy();
        setTimeout(tryConnect, 100);
      });
      sock.once('timeout', () => {
        sock.destroy();
        setTimeout(tryConnect, 100);
      });
      sock.connect(port, host);
    };
    tryConnect();
  });
}

// 【2.0.3 诊断】加速器日志:写入 LOG_DIR(即 设置→诊断日志 可查看/上传),便于回溯
const CLASH_LOG_FILE = path.join(LOG_DIR, 'clash.log');
function writeClashLog(msg) {
  try {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    fs.appendFileSync(CLASH_LOG_FILE, line, 'utf8');
    console.log(msg);
  } catch (e) {}
}
function hasRepeatedRouteGain(single, repeatedSingle, combined, repeatedCombined) {
  const values = [single, repeatedSingle, combined, repeatedCombined];
  return values.every(n => Number.isFinite(n) && n > 0)
    && Math.min(combined, repeatedCombined) > Math.max(single, repeatedSingle) * 1.2;
}

function getLocalNodePhysicalKey(name) {
  const value = String(name || '');
  const match = value.match(/\[账号(\d+)\]\s*$/);
  const airport = ACCOUNT_AIRPORTS[Number(match?.[1])] || `账号${match?.[1] || 0}`;
  return `${airport}@@${value.replace(/\s*\[账号\d+\]\s*$/, '').trim()}`;
}

function emitClashValidationProgress(sender, data) {
  if (sender && !sender.isDestroyed?.()) sender.send('clash-validation-progress', data);
}

async function reloadClashConfig(configPath) {
  // Mihomo's config API accepts JSON with a YAML payload, not a raw YAML body.
  const body = fs.readFileSync(configPath, 'utf8');
  const bodyRes = await axios.put(`${CLASH_CONTROL_URL}/configs?force=true`, { payload: body }, {
    proxy: false,
    timeout: 8000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    validateStatus: () => true
  });
  if (bodyRes.status < 400) return;
  writeClashLog(`[reloadClashConfig] body reload HTTP ${bodyRes.status}, fallback to path`);
  const pathRes = await axios.put(`${CLASH_CONTROL_URL}/configs?force=true`, { path: configPath }, {
    proxy: false,
    timeout: 8000,
    validateStatus: () => true
  });
  if (pathRes.status >= 400) {
    const detail = typeof pathRes.data === 'string' ? pathRes.data.slice(0, 120) : `body=${bodyRes.status}`;
    throw new Error(`配置重载失败(HTTP ${pathRes.status})：${detail}`);
  }
}

async function findFreeLocalPorts(count, startPort = 43310) {
  const ports = [];
  let candidate = startPort;
  while (ports.length < count && candidate < 45000) {
    const busy = await checkPortBusy(candidate);
    if (!busy) ports.push(candidate);
    candidate++;
  }
  if (ports.length < count) throw new Error('无法分配本地并发测速端口');
  return ports;
}

async function measureProxyThroughputMbps(proxyPort, testUrl, sampleBytes, timeoutMs) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    let response;
    let shouldRetry = false;
    let probeErrorCode = 'none';
    let firstByteAt = 0;
    let lastChunkAt = 0;
    let received = 0;
    const reqStarted = Date.now();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      response = await axios({
        url: testUrl,
        method: 'GET',
        responseType: 'stream',
        proxy: { protocol: 'http', host: '127.0.0.1', port: proxyPort },
        signal: controller.signal,
        timeout: timeoutMs,
        decompress: false,
        validateStatus: () => true,
        headers: { Range: `bytes=0-${sampleBytes - 1}`, 'Accept-Encoding': 'identity' }
      });
      if (response.status !== 206) {
        response.data?.destroy();
        shouldRetry = response.status === 429 || response.status >= 502;
      } else {
        for await (const chunk of response.data) {
          const t = Date.now();
          if (!firstByteAt) firstByteAt = t;
          lastChunkAt = t;
          received += chunk.length;
          if (received >= sampleBytes) break;
        }
      }
    } catch (err) {
      // 若在采样时间窗口到点前已经收到了真实 HTTPS 生信数据(>=64 KiB)，按已收字节算真实吞吐，不因超时中断归零！
      const code = err?.code || '';
      probeErrorCode = /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'REQUEST_FAILED';
      if (received < 65536) {
        shouldRetry = code !== 'EPROTO' && code !== 'ERR_CANCELED';
      }
    } finally {
      clearTimeout(timer);
      try { response?.data?.destroy(); } catch (_) {}
    }

    if (received >= 65536 && response?.status === 206) {
      const endAt = lastChunkAt || Date.now();
      const bodyElapsedSec = firstByteAt > 0 ? (endAt - firstByteAt) / 1000 : 0;
      const totalElapsedSec = Math.max(0.12, (endAt - reqStarted) / 1000);
      // Include connection costs consistently; never switch between body-only
      // and end-to-end denominators based on an arbitrary 80 ms boundary.
      return Number(((received * 8) / 1e6 / Math.max(totalElapsedSec, bodyElapsedSec)).toFixed(2));
    }
    // Never log full URLs, proxy names/configuration, or error objects here.
    writeClashLog(`[local-probe] port=${proxyPort} attempt=${attempt + 1} http=${Number(response?.status) || 0} error=${probeErrorCode} bytes=${received} timeoutMs=${timeoutMs}`);
    if (!shouldRetry) break;
  }
  return 0;
}

async function validateLocalClashNodes(configPath, sender) {
  const { selectLocalNodeGroups, enumerateLocalNodeCandidates } = require('./src/main/local-node-policy');
  const originalYaml = fs.readFileSync(configPath, 'utf8');
  const config = yaml.load(originalYaml) || {};
  const groups = Array.isArray(config['proxy-groups']) ? config['proxy-groups'] : [];
  let downloadPool = groups.find(group => group?.name === '⚡ 多账号并发下载池');
  const { primaryNames, candidateNames } = enumerateLocalNodeCandidates(config);
  if (!candidateNames.length) {
    writeClashLog('[local-validation] skip: download pool missing or empty');
    currentRealNodeCount = 0;
    currentPhysicalNodeCount = 0;
    currentNodeTier = null;
    currentNodeVerified = false;
    emitClashValidationProgress(sender, { completed: 0, total: 0, passed: 0, physicalNodeCount: 0, tier: null, verified: false, failed: true, done: true });
    throw new Error('本地测速没有候选节点，无法验证网络通道');
  }

  const physicalGroups = new Map();
  candidateNames.forEach(name => {
    const key = getLocalNodePhysicalKey(name);
    if (!physicalGroups.has(key)) physicalGroups.set(key, []);
    physicalGroups.get(key).push(name);
  });

  const entries = [...physicalGroups.values()];
  const primaryKeys = new Set(primaryNames.map(getLocalNodePhysicalKey));
  const primaryEntries = entries.filter(names => primaryKeys.has(getLocalNodePhysicalKey(names[0])));
  const secondaryEntries = entries.filter(names => !primaryKeys.has(getLocalNodePhysicalKey(names[0])));
  writeClashLog(`[local-validation] candidates=${candidateNames.length}, routeGroups=${entries.length}, primaryGroups=${primaryEntries.length}, secondaryGroups=${secondaryEntries.length}`);
  const tier1Mbps = typeof LOCAL_NODE_TIER1_MBPS === 'number' ? LOCAL_NODE_TIER1_MBPS : 6.0;
  const tier2Mbps = typeof LOCAL_NODE_TIER2_MBPS === 'number' ? LOCAL_NODE_TIER2_MBPS : 2.0;
  const testUrl = typeof LOCAL_NODE_SPEED_TEST_URL === 'string' ? LOCAL_NODE_SPEED_TEST_URL : 'https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR390728/SRR390728';
  const sampleBytes = typeof LOCAL_NODE_SPEED_SAMPLE_BYTES === 'number' ? LOCAL_NODE_SPEED_SAMPLE_BYTES : 1024 * 1024;
  const basePort = typeof LOCAL_NODE_BENCH_BASE_PORT === 'number' ? LOCAL_NODE_BENCH_BASE_PORT : 43310;

  let completed = 0;
  let fastCountSoFar = 0;
  const measuredGroups = [];
  emitClashValidationProgress(sender, { completed, total: entries.length, passed: 0 });

  // Pool candidates first; configured backups are tested only if fewer than
  // five primary route groups survive real throughput sampling and refinement.
  let benchTargets = primaryEntries;
  completed = 0;

  try {
  const workerCount = Math.min(typeof LOCAL_NODE_TEST_CONCURRENCY === 'number' ? LOCAL_NODE_TEST_CONCURRENCY : 4, entries.length);
  const benchPorts = await findFreeLocalPorts(workerCount, basePort);
  const allRepNames = entries.map(g => g[0]);
  const benchConfig = yaml.load(originalYaml) || {};
  benchConfig['proxy-groups'] = Array.isArray(benchConfig['proxy-groups']) ? benchConfig['proxy-groups'] : [];
  benchConfig.listeners = Array.isArray(benchConfig.listeners) ? benchConfig.listeners.filter(l => !String(l?.name || '').startsWith('__biodl_bench_')) : [];
  for (let w = 0; w < workerCount; w++) {
    const groupName = `__BIODL_BENCH_${w}`;
    benchConfig['proxy-groups'].push({ name: groupName, type: 'select', proxies: allRepNames });
    benchConfig.listeners.push({ name: `__biodl_bench_${w}`, type: 'mixed', port: benchPorts[w], listen: '127.0.0.1', proxy: groupName });
  }
  fs.writeFileSync(configPath, yaml.dump(benchConfig, { lineWidth: -1, noRefs: true }), 'utf8');
  await reloadClashConfig(configPath);
  // A successful controller reload is not proof that each newly-created mixed
  // listener is accepting connections (especially during Windows startup).
  const listenerResults = await Promise.allSettled(benchPorts.map(port => waitForPortReady(port, '127.0.0.1', 4000)));
  const listenerFailure = listenerResults.find(result => result.status === 'rejected');
  if (listenerFailure) {
    writeClashLog('[local-validation] bench-listener-not-ready');
    throw new Error('本地测速监听端口未就绪，请检查安全软件或端口冲突后重试');
  }

  async function sampleStage(targets, phase) {
  benchTargets = targets;
  let cursor = 0;
  const workers = Array.from({ length: workerCount }, async (_, w) => {
    const groupName = `__BIODL_BENCH_${w}`;
    const proxyPort = benchPorts[w];
    while (cursor < benchTargets.length) {
      const groupNames = benchTargets[cursor++];
      const representative = groupNames[0];
      let mbps = 0;
      try {
        await axios.put(`${CLASH_CONTROL_URL}/proxies/${encodeURIComponent(groupName)}`, { name: representative }, {
          proxy: false,
          timeout: 3000
        });
        mbps = await measureProxyThroughputMbps(proxyPort, testUrl, Math.min(sampleBytes, 4 * 1024 * 1024), 6000);
      } catch (error) {
        const code = /^[A-Z0-9_]{1,40}$/.test(error?.code || '') ? error.code : 'CONTROL_FAILED';
        writeClashLog(`[local-probe] controller-switch error=${code} http=${Number(error?.response?.status) || 0}`);
      }
      if (mbps > 0) {
        measuredGroups.push({ mbps, groupNames, representative });
        if (mbps >= tier1Mbps) fastCountSoFar++;
      }
      completed++;
      emitClashValidationProgress(sender, { completed, total: entries.length, passed: fastCountSoFar, physicalNodeCount: fastCountSoFar, phase, tier: phase === 'sampling-secondary' ? 2 : 1, verified: false });
    }
  });
  await Promise.all(workers);

  // Refine up to five leaders/near-threshold routes without repeating every slow
  // candidate. Two lower-contention workers, conservative mean across both rounds.
  measuredGroups.sort((a, b) => b.mbps - a.mbps);
  const finalists = measuredGroups.filter(item => !item.refined).slice(0, 5);
  let finalCursor = 0;
  const refinementResults = await Promise.allSettled(Array.from({ length: Math.min(2, workerCount, finalists.length) }, async (_, w) => {
    while (finalCursor < finalists.length) {
      const item = finalists[finalCursor++];
      await axios.put(`${CLASH_CONTROL_URL}/proxies/${encodeURIComponent(`__BIODL_BENCH_${w}`)}`, { name: item.representative }, { proxy: false, timeout: 3000 });
      const speed = await measureProxyThroughputMbps(benchPorts[w], testUrl, sampleBytes, 12000);
      item.firstMbps = item.mbps;
      item.mbps = Number(((item.mbps + speed) / 2).toFixed(2));
      item.refined = true;
      if (!speed) item.mbps = 0;
    }
  }));
  // Do not reload the rollback config while another refinement worker is active.
  const refinementFailure = refinementResults.find(result => result.status === 'rejected');
  if (refinementFailure) throw refinementFailure.reason;
  for (let i = measuredGroups.length - 1; i >= 0; i--) if (!measuredGroups[i].mbps) measuredGroups.splice(i, 1);
  }
  await sampleStage(primaryEntries, 'sampling');
  if (measuredGroups.filter(item => item.mbps >= tier1Mbps).length < 5 && secondaryEntries.length) {
    emitClashValidationProgress(sender, { completed, total: entries.length, passed: measuredGroups.length, phase: 'sampling-secondary', tier: 2, verified: false });
    await sampleStage(secondaryEntries, 'sampling-secondary');
  }

  const selection = selectLocalNodeGroups(measuredGroups, { tier1Mbps, tier2Mbps, candidateAliasCount: candidateNames.length });
  const { selectedGroups, selectedTier, tier1PhysicalCount, continuedToTier2 } = selection;
  const passedNames = new Set(selection.passedNames);
  emitClashValidationProgress(sender, { completed, total: entries.length, passed: selection.nodeCount,
    physicalNodeCount: selection.physicalNodeCount, tier1PhysicalCount, continuedToTier2,
    phase: 'selection', tier: selectedTier, verified: false });
  if (!selectedGroups.length) {
    throw new Error('本地 HTTPS 下载测速未找到可用节点；请检查网络或 TUN 代理冲突后重试');
  }

  // 基于干净的原始配置回写筛选结果（自动清除所有临时 __BIODL_BENCH 监听端口与组）
  // Ordered, throughput-ranked failover: all connections prefer the fastest
  // physical route. Slower candidates remain backups, never equal round-robin peers.
  if (!downloadPool) {
    downloadPool = { name: '⚡ 多账号并发下载池' };
    groups.push(downloadPool);
    config['proxy-groups'] = groups;
  }
  downloadPool.type = 'fallback';
  delete downloadPool.strategy;
  downloadPool.proxies = selectedGroups.flatMap(item => item.groupNames);
  downloadPool.url = testUrl;
  downloadPool['expected-status'] = '200/299';
  downloadPool.interval = 60;
  downloadPool.lazy = true;
  // A fast LAN can benefit from independent upstream quotas; a slower LAN can
  // suffer from equal round-robin. Compare locally rather than assuming either.
  const comparable = selectedGroups.filter(item => item.mbps >= selectedGroups[0].mbps * 0.65).slice(0, 3);
  if (comparable.length > 1) {
    const trial = yaml.load(originalYaml);
    trial['proxy-groups'] = trial['proxy-groups'].concat([
      { name: '__BIODL_SINGLE', type: 'select', proxies: [selectedGroups[0].representative] },
      { name: '__BIODL_COMBINED', type: 'load-balance', strategy: 'round-robin', proxies: comparable.map(item => item.representative), url: 'https://www.gstatic.com/generate_204', interval: 60, lazy: true },
      { name: '__BIODL_COMPARE', type: 'select', proxies: ['__BIODL_SINGLE', '__BIODL_COMBINED'] }
    ]);
    trial.listeners = [...(trial.listeners || []), { name: '__biodl_compare', type: 'mixed', listen: '127.0.0.1', port: benchPorts[0], proxy: '__BIODL_COMPARE' }];
    fs.writeFileSync(configPath, yaml.dump(trial, { lineWidth: -1, noRefs: true }));
    try {
      await reloadClashConfig(configPath);
      await waitForPortReady(benchPorts[0], '127.0.0.1', 4000);
      const aggregate = async name => {
        await axios.put(`${CLASH_CONTROL_URL}/proxies/__BIODL_COMPARE`, { name }, { proxy: false, timeout: 3000 });
        const started = Date.now();
        const counts = await Promise.all(Array.from({ length: 4 }, async (_, i) => {
          try {
            const begin = i * 4194304;
            const response = await axios({ url: testUrl, responseType: 'arraybuffer',
              proxy: { protocol: 'http', host: '127.0.0.1', port: benchPorts[0] }, timeout: 6000,
              maxContentLength: 4194304, headers: { Range: `bytes=${begin}-${begin + 4194303}`, 'Accept-Encoding': 'identity' } });
            if (response.status !== 206 || !String(response.headers['content-range']).startsWith(`bytes ${begin}-${begin + 4194303}/`)) return 0;
            return response.data.length === 4194304 ? response.data.length : 0;
          } catch (_) { return 0; }
        }));
        return counts.every(count => count > 0) ? counts.reduce((sum, count) => sum + count, 0) * 8 / 1e6 / Math.max(0.001, (Date.now() - started) / 1000) : 0;
      };
      const single = await aggregate('__BIODL_SINGLE');
      const combined = await aggregate('__BIODL_COMBINED');
      const combinedAgain = combined > single * 1.2 ? await aggregate('__BIODL_COMBINED') : 0;
      const singleAgain = combinedAgain ? await aggregate('__BIODL_SINGLE') : single;
      if (hasRepeatedRouteGain(single, singleAgain, combined, combinedAgain)) {
        const combinedName = 'BioDownloader 吞吐增益线路';
        groups.push({ name: combinedName, type: 'load-balance', strategy: 'round-robin', proxies: comparable.map(item => item.representative), url: 'https://www.gstatic.com/generate_204', interval: 60, lazy: true });
        downloadPool.proxies = [combinedName, ...downloadPool.proxies];
        writeClashLog(`[route-mode] measured-aggregate single=${single}/${singleAgain} combined=${combined}/${combinedAgain}`);
      } else writeClashLog(`[route-mode] fastest-first single=${single}/${singleAgain} combined=${combined}/${combinedAgain}`);
    } catch (error) { writeClashLog('[route-mode] comparison unavailable; fastest-first: ' + error.message); }
  }
  groups.forEach(group => {
    if (!Array.isArray(group?.proxies) || group === downloadPool) return;
    const filtered = group.proxies.filter(name => !candidateNames.includes(name) || passedNames.has(name));
    if (filtered.length > 0) group.proxies = filtered;
  });
  fs.writeFileSync(configPath, yaml.dump(config, { lineWidth: -1, noRefs: true }), 'utf8');
  await reloadClashConfig(configPath);
  currentNodeTier = selectedTier;
  currentRealNodeCount = passedNames.size;
  currentPhysicalNodeCount = selectedGroups.length;
  currentNodeVerified = true;
  const speedSummary = selectedGroups.slice(0, 5).map(g => `${g.representative}:${g.mbps}Mbps`).join(', ');
  writeClashLog(`[local-validation] tier=${selectedTier}, ${selectedGroups.length}/${entries.length} route-name groups selected (not verified egress IPs), ${passedNames.size}/${candidateNames.length} account aliases retained (${speedSummary})`);
  emitClashValidationProgress(sender, { completed, total: entries.length, passed: passedNames.size,
    physicalNodeCount: currentPhysicalNodeCount, tier1PhysicalCount, continuedToTier2,
    phase: 'done', tier: selectedTier, verified: true, done: true });
  return currentRealNodeCount;
  } catch (error) {
    // Never promote cloud candidates to a locally verified tier after a failure.
    // Restore the exact entry config, including removal of all temporary listeners.
    currentNodeTier = null;
    currentRealNodeCount = 0;
    currentPhysicalNodeCount = 0;
    currentNodeVerified = false;
    let rollbackError;
    try {
      fs.writeFileSync(configPath, originalYaml, 'utf8');
      await reloadClashConfig(configPath);
    } catch (err) { rollbackError = err; }
    writeClashLog('[local-validation] failed: ' + error.message + (rollbackError ? '; rollback failed: ' + rollbackError.message : '; original config restored'));
    emitClashValidationProgress(sender, { completed, total: entries.length, passed: 0,
      physicalNodeCount: 0, phase: 'failed', tier: null, verified: false, failed: true, done: true });
    if (rollbackError) throw new Error(`${error.message}；恢复原配置失败：${rollbackError.message}`);
    throw error;
  }
}

async function getClashOutboundInterfaces() {
  const selectedInterface = String(getSettings().clashOutboundInterface || '');
  if (process.platform !== 'win32') return { supported: false, selectedInterface: '', interfaces: [], tunDetected: false };
  const { listWindowsAdapters } = require('./src/main/clash-outbound-interface');
  const state = await listWindowsAdapters(require('child_process').execFile);
  return { supported: true, selectedInterface, ...state };
}

async function configureClashOutboundInterface(yamlContent) {
  const selected = String(getSettings().clashOutboundInterface || '');
  if (process.platform !== 'win32' || !selected) return yamlContent;
  const state = await getClashOutboundInterfaces();
  return require('./src/main/clash-outbound-interface').applyOutboundInterface(yamlContent, selected, state, process.platform);
}

async function clashOutboundFailureHint() {
  if (process.platform !== 'win32') return '';
  try {
    const state = await getClashOutboundInterfaces();
    if (state.tunDetected && !state.selectedInterface) return ' 检测到TUN虚拟网卡；可在加速器出站接口中显式选择物理网卡后重试（不修改系统网络或其他代理）。';
  } catch (_) { /* Diagnostic enumeration must not obscure the original failure. */ }
  return '';
}

async function startClash(token, sender) {
  writeClashLog('[startClash] begin');
  if (clashProcess && currentNodeVerified) {
    writeClashLog('[startClash] already running and verified, return true');
    return true;
  }

  stopClash(); // clear stale verification before any startup/preflight failure
  try {
  // 1. 强制清理残留后台 Clash 进程，释放加速端口
  await killExistingClashProcesses();
  writeClashLog('[startClash] killed existing clash processes');

  // 2. 检测 43289 端口是否被占用
  const isPortBusy = await checkPortBusy(43289);
  writeClashLog(`[startClash] port 43289 busy=${isPortBusy}`);
  if (isPortBusy) {
    const e = new Error('下载加速器启动失败：加速端口冲突，请关闭其他代理/加速器软件或重启电脑后重试。');
    writeClashLog('[startClash] FAIL port busy');
    throw e;
  }

    writeClashLog('[startClash] fetching /speedup subscription...');
    const subUrl = `${BACKEND_BASE_URL}/speedup?token=${token}`;
    let response;
    try {
      response = await backendGet(subUrl, { timeout: 8000, retryAttempts: 3, validateStatus: () => true });
    } catch (netErr) {
      writeClashLog('[startClash] /speedup network error: ' + netErr.message);
      throw new Error('下载加速器启动失败：无法连接订阅服务器（' + netErr.message + '），请检查网络。');
    }
    if (response.status >= 400) {
      const body = typeof response.data === 'string' ? response.data.slice(0, 200) : '';
      writeClashLog(`[startClash] /speedup HTTP ${response.status}: ${body}`);
      // 把服务端明文(订阅过期/流量用尽/Token不存在)透传给界面,不再只显示 "Request failed"
      const friendly = body.includes('Token 不存在') ? 'Token 不存在，请退出重新登录。'
        : body.includes('流量已用完') ? '高速流量已用完，请到流量商店购买。'
        : body.includes('已过期') ? '加速服务已过期，请到流量商店续费。'
        : ('订阅服务器返回 ' + response.status);
      throw new Error('下载加速器启动失败：' + friendly);
    }
    writeClashLog('[startClash] /speedup OK (' + String(response.data).length + ' bytes yaml)');
    
    // 动态修改 yaml 配置中的监听端口为 43289 (仅限根节点配置，避免破坏代理节点端口)
    let yamlContent = await configureClashOutboundInterface(response.data);
    yamlContent = yamlContent.replace(/^mixed-port:\s*\d+/gm, 'mixed-port: 43289');
    yamlContent = yamlContent.replace(/^port:\s*\d+/gm, 'port: 43289');
    yamlContent = yamlContent.replace(/^socks-port:\s*\d+/gm, 'socks-port: 43290');

    if (!yamlContent.includes('mixed-port: 43289') && !yamlContent.includes('port: 43289')) {
      yamlContent = 'mixed-port: 43289\n' + yamlContent;
    }

    // 设置外部控制端口 43299 (用于连接优化和清除活跃连接)
    yamlContent = yamlContent.replace(/^external-controller:\s*.*/gm, '');
    yamlContent = 'external-controller: 127.0.0.1:43299\n' + yamlContent;

    // 强制设置 log-level 为 warning，减少大量管道日志刷屏降低 CPU/发热
    yamlContent = yamlContent.replace(/^log-level:\s*.*/gm, '');
    yamlContent = 'log-level: warning\n' + yamlContent;

    // 保持 load-balance 轮询负载均衡模式，发挥多节点多账号多线程并发加速能力
    // 将 YAML 内所有 http://captive.apple.com 探针统一升级为 HTTPS 生信地址，杜绝部分节点只放行明文 HTTP 而拦截 HTTPS 导致的假存活
    yamlContent = yamlContent.replace(/http:\/\/captive\.apple\.com\/hotspot-detect\.html/g, LOCAL_NODE_SPEED_TEST_URL);
    yamlContent = yamlContent.replace(/max-failed-times:\s*\d+/g, 'max-failed-times: 1');
    yamlContent = yamlContent.replace(/interval:\s*\d+/g, 'interval: 15');
    // 健康检查超时 10s→3s + 开启 lazy:死/卡节点秒级懒摘除,不再被轮询喂给 axel(提升多线程下载速度)
    yamlContent = yamlContent.replace(/timeout:\s*10000/g, 'timeout: 3000');
    yamlContent = require('./src/main/clash-outbound-interface').setLazyProxyGroups(yamlContent);

    // 过滤上游订阅混入的「流量信息假节点」(如 剩余流量/套餐到期/距离下次/官网地址 等伪装成代理的文本节点)
    // 它们会排到 proxies 列表最前,主策略组默认选中它们导致所有下载走假节点 → 502 Bad Gateway
    yamlContent = stripFakeProxyNodes(yamlContent);

    // 主策略组(select 手动组)改为 url-test 自动测速选优:
    // 默认 select 会固定选中列表第一个节点,一旦该节点故障则所有下载 502;改为 url-test 后自动挑选延迟最低的健康节点,
    // 配合已设置的 max-failed-times:1 / interval:15 / timeout:3000 快速剔除故障节点,保证下载始终走可用节点。
    yamlContent = yamlContent.replace(/^(\s*- name: 一分机场\n)(\s*type:)\s*select/gm, '$1$2 url-test');

    // Subscription configuration is not evidence of locally usable nodes.
    currentRealNodeCount = 0;
    currentPhysicalNodeCount = 0;
    currentNodeTier = null;
    currentNodeVerified = false;

    // 保存 config.yaml 到用户工作空间
    const configPath = path.join(CLASH_WORK_DIR, 'config.yaml');
    fs.writeFileSync(configPath, yamlContent, 'utf8');

    const binaryPath = getClashBinaryPath();
    ensureExecutable(binaryPath);

    console.log(`Spawning Clash from ${binaryPath} with config at ${CLASH_WORK_DIR}`);
    writeClashLog('[startClash] spawning mihomo: ' + binaryPath);

    let spawnError = null;
    clashProcess = spawn(binaryPath, ['-d', CLASH_WORK_DIR]);
    const startedProcess = clashProcess;

    clashProcess.on('error', (err) => {
      console.error('Clash spawn error:', err);
      writeClashLog('[startClash] spawn error: ' + err.message);
      spawnError = err;
    });

    clashProcess.stdout.on('data', (data) => {
      console.log(`[Clash stdout] ${data}`);
    });

    clashProcess.stderr.on('data', (data) => {
      console.error(`[Clash stderr] ${data}`);
    });

    clashProcess.on('close', (code) => {
      console.log(`Clash process exited with code ${code}`);
      writeClashLog(`[Clash] process exited code=${code}`);
      // A delayed close from an older process must not clear a newer instance.
      if (clashProcess === startedProcess) {
        clashProcess = null;
        stopClash();
      }
    });

    // 主动探测端口 43289 是否真正就绪，并严格监听进程退出事件
    await new Promise((resolve, reject) => {
      let settled = false;
      const onProcClose = (code) => {
        if (!settled) {
          settled = true;
          reject(new Error(`加速核心异常退出(退出码 ${code})，可能被杀毒软件拦截或配置异常`));
        }
      };
      clashProcess.once('close', onProcClose);
      clashProcess.once('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      waitForPortReady(43289, '127.0.0.1', 4000)
        .then(() => {
          if (!settled) {
            settled = true;
            clashProcess.removeListener('close', onProcClose);
            resolve();
          }
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
    });
    await validateLocalClashNodes(configPath, sender);
    try { await axios.delete(`${CLASH_CONTROL_URL}/connections`, { timeout: 3000 }); } catch (_) {}
    return true;
  } catch (err) {
    console.error('Failed to start Clash:', err.message);
    writeClashLog('[startClash] FAIL: ' + err.message);
    stopClash();
    throw new Error('下载加速器启动失败: ' + err.message + await clashOutboundFailureHint());
  }
}

function stopClash() {
  currentRealNodeCount = 0;
  currentPhysicalNodeCount = 0;
  currentNodeTier = null;
  currentNodeVerified = false;
  if (clashProcess) {
    console.log('Terminating Clash process...');
    writeClashLog('[stopClash] terminating mihomo');
    killProcess(clashProcess);
    clashProcess = null;
    writeClashLog('[stopClash] done');
  }
}

async function optimizeClash(token, sender) {
  try {
  if (!token) {
    throw new Error('未检测到有效账户 Token，请注册登录后再试。');
  }

    console.log('Optimizing Clash connections');
    const subUrl = `${BACKEND_BASE_URL}/speedup?token=${token}`;
    const response = await backendGet(subUrl, { timeout: 8000, retryAttempts: 3, validateStatus: () => true });
    if (response.status >= 400) {
      const body = typeof response.data === 'string' ? response.data.slice(0, 200) : '';
      const friendly = body.includes('Token 不存在') ? 'Token 不存在，请退出重新登录。'
        : body.includes('流量已用完') ? '高速流量已用完，请到流量商店购买。'
        : body.includes('已过期') ? '加速服务已过期，请到流量商店续费。'
        : ('订阅服务器返回 ' + response.status);
      throw new Error(friendly);
    }

    let yamlContent = await configureClashOutboundInterface(response.data);
    yamlContent = yamlContent.replace(/^mixed-port:\s*\d+/gm, 'mixed-port: 43289');
    yamlContent = yamlContent.replace(/^port:\s*\d+/gm, 'port: 43289');
    yamlContent = yamlContent.replace(/^socks-port:\s*\d+/gm, 'socks-port: 43290');

    if (!yamlContent.includes('mixed-port: 43289') && !yamlContent.includes('port: 43289')) {
      yamlContent = 'mixed-port: 43289\n' + yamlContent;
    }

    yamlContent = yamlContent.replace(/^external-controller:\s*.*/gm, '');
    yamlContent = 'external-controller: 127.0.0.1:43299\n' + yamlContent;

    yamlContent = yamlContent.replace(/^log-level:\s*.*/gm, '');
    yamlContent = 'log-level: warning\n' + yamlContent;

    // 与 startClash 保持一致的健康检查调优(否则"优化网络通道"重载配置后会丢失这些加速设置)
    yamlContent = yamlContent.replace(/http:\/\/captive\.apple\.com\/hotspot-detect\.html/g, LOCAL_NODE_SPEED_TEST_URL);
    yamlContent = yamlContent.replace(/max-failed-times:\s*\d+/g, 'max-failed-times: 1');
    yamlContent = yamlContent.replace(/interval:\s*\d+/g, 'interval: 15');
    yamlContent = yamlContent.replace(/timeout:\s*10000/g, 'timeout: 3000');
    yamlContent = require('./src/main/clash-outbound-interface').setLazyProxyGroups(yamlContent);

    // 过滤流量信息假节点(与 startClash 一致)
    yamlContent = stripFakeProxyNodes(yamlContent);

    // 主策略组改为 url-test 自动测速选优(与 startClash 一致)
    yamlContent = yamlContent.replace(/^(\s*- name: 一分机场\n)(\s*type:)\s*select/gm, '$1$2 url-test');

    const configPath = path.join(CLASH_WORK_DIR, 'config.yaml');
    fs.writeFileSync(configPath, yamlContent, 'utf8');

    // 如果加速器在运行中，关断所有连接池，强制客户端/Axel重设最佳连接流
    if (clashProcess) {
      try {
        await reloadClashConfig(configPath);
      } catch (restErr) {
        console.log('Mihomo REST API call failed, gracefully restarting Clash process:', restErr.message);
        await stopClash();
        await startClash(token, sender);
        return { success: true, message: '网络通道优化成功，已重新拉取配置并刷新网络通道！' };
      }
      await validateLocalClashNodes(configPath, sender);
      try { await axios.delete(`${CLASH_CONTROL_URL}/connections`, { timeout: 3000 }); } catch (_) {}
      console.log('Successfully reloaded config and closed all Mihomo connections via REST API.');
    } else {
      await startClash(token, sender);
    }

    return { success: true, message: '网络通道优化成功，已重新拉取配置并刷新网络通道！' };
  } catch (err) {
    // The restored validation-entry config may be a new, unverified cloud
    // subscription, not the previous validated pool. Never leave it running.
    stopClash();
    emitClashValidationProgress(sender, { completed: 0, total: 0, passed: 0,
      physicalNodeCount: 0, tier: null, verified: false, failed: true, done: true });
    console.error('Failed to optimize Clash connection:', err.message);
    throw new Error((err.message || '优化连接失败') + '；加速器已停止，请重新启动或优化网络通道。' + await clashOutboundFailureHint());
  }
}

// ==========================================
// 【大小校验工具模块】
// ==========================================
// 从直链 URL 提取干净的文件名:去掉查询参数(?...)与片段(#...)、URL 解码、清洗非法字符。
// 修复:此前直链直接用 link.substring(lastIndexOf('/')+1),会把 presigned URL 的 ?X-Amz-Signature=... 一并带入文件名,
// 在 Windows 上因 '?' 为非法字符导致下载失败,在 macOS 上也是脏文件名。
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
    // 自动将已知原生支持 HTTPS 的 NCBI 与 EBI FTP 映射为 HTTPS 探测，既快速又走代理
    let targetUrl = url;
    if (targetUrl.startsWith('ftp://ftp.ncbi.nlm.nih.gov/') || targetUrl.startsWith('ftps://ftp.ncbi.nlm.nih.gov/')) {
      targetUrl = targetUrl.replace(/^ftps?:\/\/ftp\.ncbi\.nlm\.nih\.gov\//, 'https://ftp.ncbi.nlm.nih.gov/');
    } else if (targetUrl.startsWith('ftp://ftp.sra.ebi.ac.uk/') || targetUrl.startsWith('ftps://ftp.sra.ebi.ac.uk/')) {
      targetUrl = targetUrl.replace(/^ftps?:\/\/ftp\.sra\.ebi\.ac\.uk\//, 'http://ftp.sra.ebi.ac.uk/');
    }

    const isFtp = targetUrl.startsWith('ftp://') || targetUrl.startsWith('ftps://');
    const isSftp = targetUrl.startsWith('sftp://');
    if (isFtp || isSftp) {
      return new Promise((resolve) => {
        const cleanEnv = { ...process.env };
        delete cleanEnv.http_proxy;
        delete cleanEnv.https_proxy;
        delete cleanEnv.all_proxy;
        delete cleanEnv.HTTP_PROXY;
        delete cleanEnv.HTTPS_PROXY;
        delete cleanEnv.ALL_PROXY;

        const proxyArg = (clashProcess && isSftp)
          ? '--proxy "http://127.0.0.1:43289"'
          : '--noproxy "*"';
        const cmd = isFtp
          ? `curl ${proxyArg} -sIL --max-time 15 "${targetUrl}"`
          : `curl ${proxyArg} --insecure -sIL --max-time 20 "${targetUrl}"`;
        exec(cmd, { env: cleanEnv }, (err, stdout) => {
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

  const tryGetSizeFromHeaders = (headers) => {
    if (!headers) return 0;
    if (/text\/html|application\/xml|text\/xml/i.test(headers['content-type'] || '')) return 0;
    // 优先 content-range(Range 请求会带 /总大小,content-length 此时只是分段长度,如 2B)
    if (headers['content-range']) {
      const match = headers['content-range'].match(/\/(\d+)$/);
      if (match) {
        const len = parseInt(match[1], 10);
        if (!isNaN(len) && len > 0) return len;
      }
    }
    if (headers['content-length']) {
      const len = parseInt(headers['content-length'], 10);
      if (!isNaN(len) && len > 0) return len;
    }
    return 0;
  };

  // 校验大小只需极小的 HEAD / Range 请求, 直连通常远快于绕代理(代理走单节点延迟高,实测 4.7s vs 直连 0.9s)。
  // 因此顺序: 直连优先 → 代理兜底(加速器开启时, 若直连被墙/失败才走代理)。
  const directOptions = { timeout: 10000, maxRedirects: 5, proxy: false };
  const proxyOptions = { timeout: 10000, maxRedirects: 5,
    proxy: clashProcess ? { protocol: 'http', host: '127.0.0.1', port: 43289 } : false };

  // ---- 直连路径 ----
  // 1. 直连 HEAD
  try {
    const response = await axios.head(url, directOptions);
    const sz = tryGetSizeFromHeaders(response.headers);
    if (sz > 0) return sz;
  } catch (e) {}
  // 2. 直连轻量 Range GET (破除 CDN 重定向 / chunked)
  try {
    const res = await axios.get(url, { ...directOptions, headers: { Range: 'bytes=0-1' }, timeout: 12000 });
    const sz = tryGetSizeFromHeaders(res.headers);
    if (sz > 0) return sz;
  } catch (e) {
    // An HTTP error body's Content-Length is not the requested file size.
  }

  // ---- 代理兜底路径 (直连失败/被墙时) ----
  // 3. 代理 HEAD
  try {
    const response = await axios.head(url, proxyOptions);
    const sz = tryGetSizeFromHeaders(response.headers);
    if (sz > 0) return sz;
  } catch (e) {}
  // 4. 代理轻量 Range GET
  try {
    const res = await axios.get(url, { ...proxyOptions, headers: { Range: 'bytes=0-1' }, timeout: 12000 });
    const sz = tryGetSizeFromHeaders(res.headers);
    if (sz > 0) return sz;
  } catch (e) {
    // Keep unknown size rather than recording a 199-byte 403 error page.
  }

  return 0;
}

// ==========================================
// 【IPC 通信总线】
// ==========================================

// --- 系统设置 ---
ipcMain.handle('get-settings', () => getSettings());
ipcMain.handle('save-settings', (event, data) => saveSettings(data));
ipcMain.handle('set-usage-choice', (event, choice) => {
  if (!['accepted', 'declined'].includes(choice)) throw new Error('无效的声明选择');
  return saveSettings({ usageChoice: choice });
});
ipcMain.handle('get-backend-url', () => BACKEND_BASE_URL);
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

const { registerApiHandlers } = require('./src/main/api-client.js');
registerApiHandlers(ipcMain, BACKEND_BASE_URL, app);

function inspectTool(toolId) {
  const resolved = resolveToolBinary(toolId);
  if (!resolved.path) return { installed: false, usable: false, version: null, errorDetail: '', path: '', source: '' };
  const env = toolId === 'aria2' ? ariaEnvironment(resolved.path) : { ...process.env };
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
      { id: 'native', name: 'BioDownloader 专属内核（可选）', description: '分块下载、持久断点和相邻分块重叠核对。适用于支持 Range 与强 ETag 的 HTTP/HTTPS 文件。', platform, installed: true, usable: true, version: app.getVersion(), source: 'bundled', internal: true },
      {
        id: 'axel',
        name: 'Axel（可选引擎）',
        description: '用于 HTTP/HTTPS 及旧 .st 断点续传。优先使用用户指定路径。',
        platform,
        ...axel
      },
      {
        id: 'aria2',
        name: 'aria2c（补充引擎）',
        description: '用于 HTTP/HTTPS、EBI/NCBI、FTP/SFTP，支持多连接与断点续传。可在设置中按协议切换。',
        platform,
        ...aria2
      },
      { id: 'curl', name: 'curl（FTPS / 可选 FTP、SFTP）', description: '使用系统安装的 curl，或指定支持相应协议的版本。', platform, ...curl },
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
  const output = probeToolVersion(normalized, pluginId === 'aria2' ? ariaEnvironment(normalized) : process.env).stdout || '';
  const match = output.match(pluginId === 'axel' ? /Axel\s+([\d.]+)/i : pluginId === 'curl' ? /curl\s+([\d.]+)/i : /aria2\s+version\s+([\d.]+)/i);
  return { success: true, path: normalized, version: match ? match[1] : null };
});

function runClashSerial(task) {
  const next = clashLifecycleQueue.then(task, task);
  clashLifecycleQueue = next.catch(() => {});
  return next;
}

// --- Clash 控制（全部经串行队列互斥执行，严禁启动自动初始化与手动点击并发互踩 config.yaml） ---
ipcMain.handle('clash-start', async (event, { token }) => runClashSerial(async () => {
  await startClash(token, event.sender);
  setExtractionProxy();
  return { success: true, nodeCount: currentRealNodeCount, nodeTier: currentNodeTier, physicalNodeCount: currentPhysicalNodeCount, verified: currentNodeVerified };
}));

ipcMain.handle('clash-stop', () => runClashSerial(async () => {
  stopClash();
  setExtractionProxy();
  return true;
}));

ipcMain.handle('clash-optimize', async (event, { token }) => runClashSerial(async () => {
  const res = await optimizeClash(token, event.sender);
  return { ...res, nodeCount: currentRealNodeCount, nodeTier: currentNodeTier, physicalNodeCount: currentPhysicalNodeCount, verified: currentNodeVerified };
}));

ipcMain.handle('clash-get-outbound-interfaces', () => getClashOutboundInterfaces());
ipcMain.handle('clash-set-outbound-interface', async (event, { name = '' } = {}) => runClashSerial(async () => {
  if (typeof name !== 'string') throw new Error('请选择有效的出站接口');
  const state = await getClashOutboundInterfaces();
  if (name && (!state.supported || !state.interfaces.some(item => item.name === name))) throw new Error('所选加速器出站接口不存在或未连接，请重新选择。');
  saveSettings({ clashOutboundInterface: name });
  return { ...state, selectedInterface: name, restartRequired: !!clashProcess };
}));

ipcMain.handle('clash-get-node-count', () => {
  return { count: currentRealNodeCount, tier: currentNodeTier, physicalNodeCount: currentPhysicalNodeCount, verified: currentNodeVerified };
});

// 过滤上游订阅混入的「流量信息假节点」: 部分机场(如一分机场)会在 proxies 里插入
// name=剩余流量/套餐到期/距离下次重置/官网地址/套餐订阅已过期 等伪装成代理节点的文本,
// 它们排在 proxies 列表最前, 主策略组默认选中 → 所有下载流量走假节点 → 502 Bad Gateway。
// 做法: 用正则删除这些假节点的整个配置块, 并剔除策略组中对它们的引用行。
function stripFakeProxyNodes(yamlContent) {
  const FAKE_NAME_PATTERN = /剩余流量|套餐到期|距离下次|官网地址|套餐订阅已过期|请去官网/;
  const lines = yamlContent.split('\n');
  const out = [];
  let inFakeBlock = false;
  let fakeNames = new Set();

  for (const line of lines) {
    // 检测 proxies 区新节点的开始
    const nodeStart = line.match(/^\s*-\s*(?:\{\s*)?name:\s*(.+?)\s*$/);
    if (nodeStart) {
      const nodeName = nodeStart[1].trim().replace(/^["']|["']$/g, '');
      if (FAKE_NAME_PATTERN.test(nodeName)) {
        inFakeBlock = true;
        fakeNames.add(nodeName);
        continue; // 跳过假节点的 name 行
      } else {
        inFakeBlock = false;
        out.push(line);
        continue;
      }
    }
    if (inFakeBlock) {
      // 遇到 proxy-groups: 说明 proxies 区结束, 退出假节点块状态
      if (/^\s*proxy-groups:\s*$/.test(line)) {
        inFakeBlock = false;
        out.push(line);
        continue;
      }
      continue; // 跳过假节点块的属性行
    }
    // 剔除策略组中引用假节点的行(如 "  - 剩余流量：4.87 TB")
    if (/^\s*-\s*.+$/.test(line)) {
      const refName = line.replace(/^\s*-\s*/, '').trim().replace(/^["']|["']$/g, '');
      if (fakeNames.has(refName) || FAKE_NAME_PATTERN.test(refName)) {
        continue; // 跳过对假节点的引用
      }
    }
    out.push(line);
  }

  return out.join('\n');
}

// 判断某 URL 是否应走 clash 代理:境外(如 github.com、国外数据源)→ true;境内/后端主机 → false(直连)。
// 修复"更新/热更新下载慢":此前对境内后端的请求也绕 clash 代理(甚至可能被路由到境外节点),改为境内直连。
function shouldUseProxy(urlStr) {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    // 后端主机(境内)→ 直连
    try {
      if (host === new URL(BACKEND_BASE_URL).hostname.toLowerCase()) return false;
    } catch (e) {}
    // 境内域名后缀 → 直连
    if (/\.(cn|com\.cn|net\.cn|org\.cn|gov\.cn|edu\.cn)$/.test(host)) return false;
    // 常见境内域名 → 直连
    const domestic = ['aliyun.com', 'aliyuncs.com', 'qcloud.com', 'myqcloud.com', 'baidu.com', 'bdstatic.com',
      'qq.com', 'weixin.qq.com', '163.com', '126.com', 'jd.com', 'taobao.com', 'tmall.com', 'bilibili.com',
      'zhihu.com', 'gitee.com', 'yuque.com', 'meituan.com', 'douban.com', 'weibo.com'];
    if (domestic.some((d) => host === d || host.endsWith('.' + d))) return false;
    return true; // 其余(github.com、国外 CDN/数据源等)→ 走代理
  } catch (e) {
    return false; // 解析失败保守直连
  }
}

// 返回某 URL 对应的 axios 代理配置:走代理则返回代理对象;否则返回 false(强制直连,忽略系统代理)
function axiosProxyFor(urlStr) {
  if (clashProcess && shouldUseProxy(urlStr)) {
    return { protocol: 'http', host: '127.0.0.1', port: 43289 };
  }
  return false;
}

const { updateSources, downloadUpdate: downloadVerifiedUpdate } = require('./src/main/update-download');
const hotUpdater = require('./src/main/hot-update');
async function applyHotPatch(patchUrl, onProgress = () => {}) {
  if (!isElectron || !app.isPackaged) throw new Error('请在已安装的桌面客户端中更新');
  if (process.platform === 'win32' && process.env.PORTABLE_EXECUTABLE_FILE) throw new Error('便携版请使用完整安装包更新');
  if (!patchUrl) {
    throw new Error('未提供有效热更新补丁地址');
  }

  // 1) 同源校验:补丁只允许来自官方后端,杜绝被指向任意外部主机
  const fullUrl = patchUrl.startsWith('http') ? patchUrl : `${BACKEND_BASE_URL}${patchUrl}`;
  if (!isSameOrigin(fullUrl)) {
    throw new Error('补丁地址不受信任(必须来自官方后端),已拒绝。');
  }

  // 2) 从官方后端拉取可信清单(sha256 + 签名),不信任渲染进程传入的任何校验值
  let manifest = null;
  try {
    // 通道隔离:预览补丁(含 -preview)取 P2 清单校验;2.x 补丁取 2.x 清单;否则取 1.x
    const pm = String(patchUrl).match(/patch-(\d+)\./);
    let verifyChannel = pm && parseInt(pm[1], 10) >= 2 ? 2 : 1;
    if (/preview/i.test(patchUrl)) verifyChannel = 'P2';
    const mres = await axios.get(`${BACKEND_BASE_URL}/api/client/version?channel=${verifyChannel}`, { timeout: 8000, proxy: axiosProxyFor(`${BACKEND_BASE_URL}/api/client/version`) });
    manifest = mres.data || null;
  } catch (e) {
    throw new Error('无法获取更新清单,热更新中止:' + e.message);
  }
  if (!manifest || !manifest.sha256 || !manifest.signature) {
    throw new Error('更新清单缺少签名信息,为安全起见中止热更新。');
  }
  if (new URL(manifest.patchUrl, BACKEND_BASE_URL).pathname !== new URL(fullUrl).pathname) {
    throw new Error('更新清单已变化，请重新检查更新');
  }

  // 3) 下载补丁
  const tempPatchPath = path.join(app.getPath('userData'), 'patch_download.tmp');
  await downloadVerifiedUpdate({ sources: updateSources(fullUrl, BACKEND_BASE_URL, !!clashProcess),
    filename: tempPatchPath, binary: await ensureAria2Plugin(), expectedSha256: manifest.sha256, onProgress });

  const stat = fs.statSync(tempPatchPath);
  if (stat.size < 500) {
    try { fs.unlinkSync(tempPatchPath); } catch(e){}
    throw new Error('下载的热更新补丁损坏或无效 (文件过小)');
  }

  // 4) 验签:sha256 + Ed25519 签名都必须通过,否则中止(保留当前版本)
  if (!verifyPatchFile(tempPatchPath, manifest.sha256, manifest.signature)) {
    try { fs.unlinkSync(tempPatchPath); } catch(e){}
    throw new Error('热更新补丁未通过签名校验,可能已被篡改,已拒绝应用。');
  }
  console.log('[HotPatch] 补丁签名校验通过');

  // Prepare and verify a separate updater before asking the app to quit.
  const prepared = hotUpdater.prepare({ patch: tempPatchPath, manifest,
    resources: process.resourcesPath, userData: app.getPath('userData'), executable: process.execPath });
  if (mainWindow && !mainWindow.isDestroyed()) {
    await mainWindow.webContents.executeJavaScript('prepareTransfersForUpdate()');
  }
  await Promise.all([...activeNativeTransfers.values()].map(task => task.pause()));
  await hotUpdater.launchHelper(prepared);
  try { originalFs.unlinkSync(tempPatchPath); } catch (e) {}
  return { success: true, restartPending: true, message: '补丁已验证，程序退出后将安装并重新启动。' };
}

// 执行 Linux 自更新流程（下载新 tar.gz -> 校验 sha256 -> 就地安全解压覆盖代码 -> 保留用户数据）
async function performLinuxSelfUpdate(tarballUrl, expectedSha256, version, onProgress = () => {}) {
  if (process.platform !== 'linux') throw new Error('仅支持在 Linux 系统执行此更新');
  const fullUrl = tarballUrl.startsWith('http') ? tarballUrl : `${BACKEND_BASE_URL}${tarballUrl}`;
  const appRoot = path.resolve(__dirname);
  const linuxUpdater = require('./src/main/linux-update');
  linuxUpdater.assertNoOtherServer(appRoot);
  const tempDir = path.join(os.tmpdir(), `biodl_update_${Date.now()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  const downloadPath = path.join(tempDir, 'update.tar.gz');

  try {
    console.log('[LinuxUpdate] 正在下载最新程序包:', fullUrl);
    await downloadVerifiedUpdate({ sources: updateSources(fullUrl, BACKEND_BASE_URL, !!clashProcess),
      filename: downloadPath, binary: await ensureAria2Plugin(), expectedSha256, onProgress });

    // 校验 sha256
    if (expectedSha256) {
      const actualSha = fileSha256(downloadPath);
      if (actualSha.toLowerCase() !== String(expectedSha256).toLowerCase()) {
        throw new Error(`更新包校验失败: 期望 ${expectedSha256}, 实际 ${actualSha}`);
      }
      console.log('[LinuxUpdate] sha256 校验通过');
    }

    // 解压到临时目录
    const extractDir = path.join(tempDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });
    const listing = spawnSync('tar', ['-tzf', downloadPath], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
    if (listing.status !== 0 || listing.stdout.trim().split('\n').some(name => name.startsWith('/') || name.split('/').includes('..'))) throw new Error('Linux 更新包路径无效');
    const tarRes = spawnSync('tar', ['-xzf', downloadPath, '-C', extractDir], { timeout: 30000 });
    if (tarRes.status !== 0) {
      throw new Error('解压更新包失败: ' + (tarRes.stderr || tarRes.stdout || '未知错误'));
    }

    // 识别解压出的顶级目录
    const entries = fs.readdirSync(extractDir);
    const rootName = entries.find(e => fs.statSync(path.join(extractDir, e)).isDirectory()) || '';
    const newSourceDir = rootName ? path.join(extractDir, rootName) : extractDir;

    const installed = linuxUpdater.install({ source: newSourceDir, root: appRoot, version,
      userData: app.getPath('userData') });
    console.log('[LinuxUpdate] 程序文件已更新，旧版备份:', installed.backup);
    return { success: true, installedVersion: version, restartRequired: true,
      message: `程序文件已更新至 ${version}，请重新启动 Linux 服务以加载新版。` };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
  }
}

let linuxUpdateBusy = false;
ipcMain.handle('linux-self-update', async (event, { url, channel } = {}) => {
  if (linuxUpdateBusy) throw new Error('更新正在进行，请勿重复启动');
  if (process.platform !== 'linux') throw new Error('仅支持在 Linux 系统执行此更新');
  if (activeAxelProcesses.size || activeNativeTransfers.size || activeIntegrityChecks.size) throw new Error('请先结束当前下载和校验任务，再更新程序');
  linuxUpdateBusy = true;
  try {
    // Always obtain the digest from the official manifest, never from the renderer.
    const selected = channel === 'P2' || /preview/i.test(url || app.getVersion()) ? 'P2' : '2';
    const vRes = await backendGet(`${BACKEND_BASE_URL}/api/client/version?channel=${selected}&platform=linux`);
    const manifest = vRes.data || {};
    // The older stable platform=linux endpoint returns its tarball digest as
    // sha256; preview manifests carry the distinct linuxSha256 field.
    const digest = manifest.linuxSha256 || manifest.sha256;
    if (!manifest.linuxUrl || !digest || !manifest.version) throw new Error('官方清单缺少 Linux 版本、下载地址或 SHA256');
    const targetUrl = new URL(manifest.linuxUrl, BACKEND_BASE_URL).href;
    if (url && new URL(url, BACKEND_BASE_URL).pathname !== new URL(targetUrl).pathname) throw new Error('更新清单已变化，请重新检查更新');
    const res = await performLinuxSelfUpdate(targetUrl, digest, manifest.version, updateProgress(event));
    setTimeout(() => {
      console.log('[LinuxUpdate] 程序文件已更新；退出旧进程，请按原启动方式重新启动服务。');
      process.exit(0);
    }, 1200);
    return res;
  } catch (e) { linuxUpdateBusy = false; throw e; }
});

function updateProgress(event) {
  return data => { if (!event.sender.isDestroyed?.()) event.sender.send('update-download-progress', data); };
}
let hotPatchBusy = false;
ipcMain.handle('apply-hot-patch', async (event, { patchUrl }) => {
  if (hotPatchBusy) throw new Error('更新正在进行，请勿重复启动');
  hotPatchBusy = true;
  let res;
  try { res = await applyHotPatch(patchUrl, updateProgress(event)); }
  catch (e) { hotPatchBusy = false; throw e; }
  setTimeout(() => {
    // The independent helper waits for this process to exit, then replaces
    // app.asar and launches the same installed executable. No early relaunch.
    app.quit();
  }, 1200);
  return res;
});

// --- 自动更新与外部链接 ---
ipcMain.handle('check-for-updates', async (event, { advancedMode } = {}) => {
  try {
    const currentVersion = app.getVersion();
    const absoluteUpdateUrl = value => value ? new URL(value, BACKEND_BASE_URL).href : null;
    // 【通道隔离】按主版本号请求各自通道:1.x → channel=1,2.x → channel=2。
    // 高级模式(advancedMode)额外请求 channel=P2(Preview 预览版独立通道),用于"稳定版 + 预览版"双选。
    const major = parseInt(String(currentVersion).split('.')[0], 10) || 1;
    const versionUrl = `${BACKEND_BASE_URL}/api/client/version?channel=${major}&platform=${encodeURIComponent(process.platform)}`;
    // 后端是境内服务 → 直连(axiosProxyFor 对境内返回 false,强制直连并忽略系统代理),避免绕代理变慢
    const res = await backendGet(versionUrl);
    const latestVersion = res.data.version || currentVersion;

    // semver 比较:仅当服务端版本严格高于本地时才提示更新(防止被回滚/降级覆盖)
    const hasUpdate = compareVersions(latestVersion, currentVersion) > 0;

    // 最低支持版本开关:用于未来"集中弃用旧版本"(当前设得很低,不强制任何旧版本)
    const minClientVersion = res.data.minClientVersion || '1.0.0';
    const forceUpdate = compareVersions(currentVersion, minClientVersion) < 0;

    // 当前客户端是否为预览版(版本含 -preview)
    const isPreviewClient = /preview/i.test(String(currentVersion));

    // 【预览版回滚正式版】当前客户端是预览版且开启高级模式时,即使正式版版本低于当前预览版,
    // 也把正式版清单作为"稳定版可回滚选项"返回,供用户随时回滚到正式版。
    // 普通(非高级模式)预览版用户仍只跟随预览版,不显示回滚(避免打扰)。
    let stableRollback = null;
    if (isPreviewClient && advancedMode && res.data && res.data.patchUrl) {
      stableRollback = {
        version: latestVersion,
        releaseNotes: res.data.releaseNotes || '正式稳定版',
        patchUrl: String(res.data.patchUrl).startsWith('http') ? res.data.patchUrl : `${BACKEND_BASE_URL}${res.data.patchUrl}`,
        winUrl: absoluteUpdateUrl(res.data.winUrl),
        macUrl: absoluteUpdateUrl(res.data.macUrl),
        linuxUrl: absoluteUpdateUrl(res.data.linuxUrl),
        sha256: res.data.linuxSha256 || res.data.sha256 || null
      };
    }

    // 2.x 升级桥接(可选):1.x 清单若含 upgrade2x 且可热更新,则在常规更新之后额外展示"升级到 2.x"卡片
    let upgrade2x = null;
    const u = res.data.upgrade2x;
    if (major === 1 && u && u.version && u.patchUrl && u.hotUpdatable !== false) {
      upgrade2x = {
        version: u.version,
        releaseNotes: u.releaseNotes || '',
        patchUrl: String(u.patchUrl).startsWith('http') ? u.patchUrl : `${BACKEND_BASE_URL}${u.patchUrl}`
      };
    }

    // 【Preview 预览版】请求 P2 独立清单的条件:
    //   - 高级模式(advancedMode)开启:正式版用户也能看到预览版(双选)
    //   - 当前客户端本身是预览版(版本含 -preview):自动跟随预览版通道(无需手动开高级模式)
    // 正式版客户端未开高级模式 → 不请求 P2,预览版更新对其完全不可见(不污染正式版)
    let preview = null;
    if (advancedMode || isPreviewClient) {
      try {
        const pUrl = `${BACKEND_BASE_URL}/api/client/version?channel=P2`;
        const pRes = await backendGet(pUrl);
        const pv = pRes.data && pRes.data.version;
        if (pv && (!isPreviewClient || compareVersions(pv, latestVersion) > 0)) {
          preview = {
            version: pv,
            releaseNotes: pRes.data.releaseNotes || '',
            patchUrl: pRes.data.patchUrl ? (pRes.data.patchUrl.startsWith('http') ? pRes.data.patchUrl : `${BACKEND_BASE_URL}${pRes.data.patchUrl}`) : null,
            winUrl: absoluteUpdateUrl(pRes.data.winUrl),
            macUrl: absoluteUpdateUrl(pRes.data.macUrl),
            linuxUrl: absoluteUpdateUrl(pRes.data.linuxUrl),
            sha256: pRes.data.linuxSha256 || null,
            platform: process.platform,
            // 预览版有更新(版本高于当前)则提示
            hasUpdate: compareVersions(pv, currentVersion) > 0
          };
        }
      } catch (e) {
        console.error('Check preview updates failed:', e.message);
      }
    }

    return {
      success: true,
      currentVersion,
      latestVersion: isPreviewClient && preview ? preview.version : latestVersion,
      hasUpdate: isPreviewClient && preview ? preview.hasUpdate : hasUpdate,
      forceUpdate,
      minClientVersion,
      isPreviewClient,
      patchUrl: isPreviewClient && preview ? preview.patchUrl : absoluteUpdateUrl(res.data.patchUrl),
      winUrl: isPreviewClient && preview ? preview.winUrl : absoluteUpdateUrl(res.data.winUrl),
      macUrl: isPreviewClient && preview ? preview.macUrl : absoluteUpdateUrl(res.data.macUrl),
      linuxUrl: isPreviewClient && preview ? preview.linuxUrl : absoluteUpdateUrl(res.data.linuxUrl),
      sha256: isPreviewClient && preview ? preview.sha256 : (res.data.linuxSha256 || res.data.sha256 || null),
      platform: process.platform,
      releaseNotes: isPreviewClient && preview ? preview.releaseNotes : res.data.releaseNotes,
      upgrade2x,
      preview,
      stableRollback
    };
  } catch (err) {
    console.error('Check for updates failed:', err.message);
    return {
      success: false,
      message: `无法连接版本服务（${err.code || 'NETWORK_ERROR'}）。请检查网络后重试；Linux 可执行 ./biodl doctor。`,
      currentVersion: app.getVersion()
    };
  }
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

ipcMain.handle('open-speedtest-page', async () => {
  const speedtestWindow = new BrowserWindow({
    width: 900,
    height: 620,
    title: 'Speed Test - BioDownloader',
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  });
  speedtestWindow.loadFile('speedtest.html');
  return { success: true };
});

const { measureNetwork, measureDownloader } = require('./src/main/speedtest');
const speedtestSources = require('./shared/speedtest-sources');
ipcMain.handle('speedtest-network', (event, options = {}) => measureNetwork({ url: speedtestSources.network, ...options,
  onProgress: data => { if (!event.sender.isDestroyed?.()) event.sender.send('speedtest-progress', { ...data, requestId: options.requestId, testType: 'network' }); }
}));
ipcMain.handle('speedtest-downloader', async (event, options = {}) => {
  if (!clashProcess) return { success: false, error: '请先在主窗口开启加速器，再测试 SRR 高速下载' };
  const url = options.url || speedtestSources.downloader;
  const engine = selectEngine({ url }, getSettings());
  return measureDownloader({ ...options, url, engine,
    binary: engine === 'native' ? null : engine === 'aria2' ? await ensureAria2Plugin() : getAxelBinaryPath(),
    proxy: { protocol: 'http', host: '127.0.0.1', port: 43289 },
    onProgress: data => { if (!event.sender.isDestroyed?.()) event.sender.send('speedtest-progress', { ...data, requestId: options.requestId, testType: 'downloader' }); }
  });
});

ipcMain.handle('download-app-update', async (event, { url, fileName }) => {
  const downloadsDir = app.getPath('downloads');
  const savePath = path.join(downloadsDir, fileName);

  // 清除旧文件或残余断点信息
  if (fs.existsSync(savePath)) {
    try { fs.unlinkSync(savePath); } catch(e) {}
  }
  if (fs.existsSync(savePath + '.st')) {
    try { fs.unlinkSync(savePath + '.st'); } catch(e) {}
  }

  // 区分平台二进制路径
  let axelBin = path.join(BIN_DIR, 'darwin', 'axel');
  if (process.platform === 'win32') {
    axelBin = path.join(BIN_DIR, 'win32', 'axel.exe');
  }

  // 按目标主机决定代理:境内后端 → 直连(清除代理变量);境外(如 github)→ 走 clash 代理
  const env = { ...process.env };
  if (clashProcess && shouldUseProxy(url)) {
    env.http_proxy = 'http://127.0.0.1:43289';
    env.https_proxy = 'http://127.0.0.1:43289';
    env.all_proxy = 'http://127.0.0.1:43289';
  } else {
    delete env.http_proxy; delete env.https_proxy; delete env.all_proxy;
    delete env.HTTP_PROXY; delete env.HTTPS_PROXY; delete env.ALL_PROXY;
  }

  const args = ['-n', '16', '-T', '20', '-U', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', '-k', '-o', savePath, url];
  console.log(`Running Axel for Update: ${axelBin} ${args.join(' ')}`);

  return new Promise((resolve, reject) => {
    const updateAxel = spawn(axelBin, args, { env });

    updateAxel.stdout.on('data', (data) => {
      const output = data.toString();
      const pctMatch = output.match(/\[\s*(\d+)%\]/);
      const speedMatch = output.match(/\[\s*([\d\.]+\s*[KMGT]*B\/s)\]/);

      let percentage = pctMatch ? parseInt(pctMatch[1]) : null;
      let speed = speedMatch ? speedMatch[1] : null;

      if (percentage !== null || speed !== null) {
        mainWindow.webContents.send('update-progress', { percentage, speed });
      }
    });

    updateAxel.on('error', (err) => {
      reject(err);
    });

    updateAxel.on('close', (code) => {
      if (code === 0) {
        // 打开下载目录并选中该文件
        shell.showItemInFolder(savePath);
        resolve({ success: true, savePath });
      } else {
        reject(new Error(`退出状态码: ${code}`));
      }
    });
  });
});

ipcMain.handle('clash-status', () => {
  return clashProcess !== null;
});

ipcMain.handle('get-app-version', () => {
  return process.env.BIODL_SERVER_VERSION || app.getVersion();
});

// --- 文件大小检验 ---
ipcMain.handle('check-download-size', async (event, { type, inputVal }) => {
  const ids = inputVal.split(/[\s,\n;]+/).map(x => x.trim()).filter(Boolean);
  if (ids.length === 0) {
    throw new Error('请输入正确的编号或链接');
  }

  const files = [];
  
  if (type === 'sra_raw') {
    const promises = ids.map(async (acc) => {
      const url = `https://sra-pub-run-odp.s3.amazonaws.com/sra/${acc}/${acc}`;
      const size = await headRequestSize(url);
      return { name: acc, url, size };
    });
    const results = await Promise.all(promises);
    files.push(...results);
  } else if (type === 'ebi_raw' || type === 'ena_raw') {
    const promises = ids.map(async (acc) => {
      const run = acc.toUpperCase();
      if (!/^[SED]RR\d+$/.test(run)) throw new Error(`${acc} 不是有效的 SRR、ERR 或 DRR 编号`);
      try {
        const enaFiles = await enaIntegrity.list(run);
        if (!enaFiles.length) throw new Error('官方尚未返回 FASTQ 文件清单');
        if (enaFiles.some(file => file.folder !== run)) throw new Error('官方文件与所查 Run 归属不符');
        return await Promise.all(enaFiles.map(async file => ({
          ...file, folder: run, size: file.size || await headRequestSize(file.url)
        })));
      } catch (error) {
        throw new Error(`${run} 的 ENA FASTQ 查询失败（${error.message}）。请重试检验下载大小，或明确改选 SRA 容器后重新检验。`);
      }
    });
    const results = await Promise.all(promises);
    results.forEach(subList => files.push(...subList));
  } else if (type === 'geo_suppl') {
    for (const acc of ids) {
      try {
        const match = acc.match(/(\d+)/);
        if (!match) continue;
        const numPart = match[1];
        const stubNum = numPart.length <= 3 ? 'nnn' : numPart.slice(0, -3) + 'nnn';
        const stub = acc.replace(numPart, stubNum);
        const geoUrl = `https://ftp.ncbi.nlm.nih.gov/geo/series/${stub}/${acc}/suppl/`;

        // 请求页面并解析链接 (优先走加速代理，失败则回退直连)
        let res;
        try {
          res = await axios.get(geoUrl, {
            timeout: 15000,
            proxy: { protocol: 'http', host: '127.0.0.1', port: 43289 }
          });
        } catch (proxyErr) {
          console.warn(`Failed to fetch GEO page via proxy: ${proxyErr.message}, falling back to direct connection`);
          res = await axios.get(geoUrl, { timeout: 12000 });
        }
        const $ = cheerio.load(res.data);
        const links = $('a');
        const candidateLinks = [];

        for (let i = 0; i < links.length; i++) {
          const href = $(links[i]).attr('href');
          if (href && !href.startsWith('/') && !href.startsWith('?') && href.toLowerCase() !== 'filelist.txt') {
            // 过滤外链与协议前缀，只解析该目录下的相对路径文件
            if (href.includes('://') || href.startsWith('http') || href.startsWith('ftp') || href.startsWith('mailto')) {
              continue;
            }
            const fileUrl = new URL(href, geoUrl).href;
            candidateLinks.push({ name: href, url: fileUrl });
          }
        }

        if (candidateLinks.length === 0) {
          throw new Error(`[${acc}] 页面上未发现可下载的补充文件`);
        }

        // 并行校验该系列号下的全部补充文件体积
        const sizePromises = candidateLinks.map(async (link) => {
          const size = await headRequestSize(link.url);
          return { name: link.name, url: link.url, size, folder: acc };
        });
        const resolvedFiles = await Promise.all(sizePromises);
        files.push(...resolvedFiles);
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

        let res;
        try {
          res = await axios.get(apiUrl, {
            timeout: 15000,
            proxy: { protocol: 'http', host: '127.0.0.1', port: 43289 }
          });
        } catch (proxyErr) {
          console.warn(`Failed to fetch Zenodo API via proxy: ${proxyErr.message}, falling back to direct connection`);
          res = await axios.get(apiUrl, { timeout: 12000 });
        }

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
          
          let res;
          try {
            res = await axios.get(treeUrl, {
              timeout: 15000,
              proxy: clashProcess ? { protocol: 'http', host: '127.0.0.1', port: 43289 } : false
            });
          } catch (proxyErr) {
            res = await axios.get(treeUrl, { timeout: 12000 });
          }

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

const projectService = require('./packages/cli/project-sources').createProjectService(
  project => require('./src/main/project-lookup').lookupProject(project, {
    get: async (url, options) => {
      if (clashProcess) {
        try {
          return await axios.request({ url, ...options, proxy: { protocol: 'http', host: '127.0.0.1', port: 43289 } });
        } catch (error) {
          if (options?.signal?.aborted || error.response) throw error;
        }
      }
      return axios.request({ url, ...options, proxy: false });
    }
  })
);
ipcMain.handle('query-bioproject', (_event, { project }) => projectService.query(project));
ipcMain.handle('probe-project-page', (_event, payload) => projectService.probe(payload));

ipcMain.handle('query-biosample', (_event, { biosample }) => {
  const proxy = clashProcess ? {protocol:'http', host:'127.0.0.1', port:43289} : false;
  return require('./src/main/biosample-runs').lookupBioSample(biosample, {
    get: (url, options) => axios.get(url, {...options, proxy})
  });
});
ipcMain.handle('start-download', async (event, { files, targetDir, token, maxConcurrent }) => {
  if (!Array.isArray(files) || !files.length) throw new Error('下载队列为空，请先检验链接生成任务');
  if (typeof targetDir !== 'string' || !targetDir) throw new Error('请先选择下载保存目录');
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  const staging = getSettings().stagingEnabled ? getSettings().stagingDir : null;
  if (getSettings().stagingEnabled && !staging) throw new Error('请在设置中指定中转目录');
  const outcomes = new Map();
  function sendTransferEvent(channel, data) {
    const sender = event.sender;
    if (sender.isDestroyed?.()) return;
    try { sender.send(channel, data); }
    catch (error) {
      // WebContents can disappear between the check and send. Only ignore that
      // lifecycle race, not unrelated IPC/test-listener or transfer failures.
      if (!sender.isDestroyed?.()) throw error;
    }
  }
  const sendProgress = data => sendTransferEvent('download-progress', data);
  function sendStatus(data) {
    if (['completed', 'failed', 'cancelled', 'paused'].includes(data.status)) outcomes.set(data.index, data);
    sendTransferEvent('download-status', data);
  }
  const maxConcurrentCount = staging ? 1 : Math.max(1, parseInt(maxConcurrent, 10) || 3);
  const cancelTokens = new Map();
  const cancelled = false; // Cancellation is task-scoped, never a mutable batch/global flag.
  const batch = transferScheduler.reserve(files.map((file, i) => {
    const id = file.originalIndex !== undefined ? file.originalIndex : i;
    return { id, run: () => downloadSingleFile(file, id),
      cancel: () => cancelRunningTransfer(id, cancelTokens.get(id)),
      onQueuedCancel: () => {
        pausedAxelFiles.delete(id);
        cancelledFiles.delete(id);
        sendStatus({ index: id, fileName: file.name, status: 'cancelled', percentage: 0, speed: '已取消' });
      }
    };
  }), maxConcurrentCount);
  // Legacy headless callers emit on eventBus; Electron uses ipcMain below.
  if (!isElectron && !eventBus.listenerCount('cancel-all-downloads-signal')) eventBus.on('cancel-all-downloads-signal', cancelAllTransfersSignal);
  for (const [i, file] of files.entries()) {
    const id = file.originalIndex !== undefined ? file.originalIndex : i;
    if (cancelledFiles.has(id)) void transferScheduler.cancel(id);
  }
  try {
  if (staging) {
    fs.mkdirSync(staging, { recursive: true });
    const available = await require('./src/main/staging-delivery').available(staging);
    if (files.some(file => !file.isUpdate && !(Number(file.size) > 0))) throw new Error('中转模式需要先检验文件大小，再开始下载');
    const largest = Math.max(...files.map(file => Number(file.size) || 0));
    if (available < largest + 64 * 1048576) throw new Error('中转空间不足以容纳单个最大文件及安全余量');
    const a = fs.statSync(staging), b = fs.statSync(targetDir);
    if (a.dev === b.dev && available < files.reduce((n,f)=>n+(Number(f.size)||0),0) + largest + 64*1048576) throw new Error('中转与最终目录位于同一磁盘，需要同时容纳最终文件和复制中的文件');
  }

  // Existing allocated data does not need to be reserved a second time.
  const { additionalSpace } = require('./src/main/download-space');
  const totalRequiredSpace = await additionalSpace(files, file => path.join(
    file.isUpdate ? app.getPath('downloads') : targetDir,
    file.isUpdate ? '' : (sanitizePathSegment(file.folder) || ''),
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


  } catch (error) {
    batch.fail(error);
    if (!isElectron && !transferScheduler.ids().length) eventBus.removeListener('cancel-all-downloads-signal', cancelAllTransfersSignal);
    throw error;
  }
  const MAX_RETRIES = 4; // initial attempt plus at most three network retries
  const actualConcurrentCount = Math.max(1, Math.min(maxConcurrentCount, files.length));
  const lowPowerMode = Boolean(getSettings().lowPowerMode);
  const stableMode = Boolean(getSettings().stableMode);
  const deepIntegrityCheck = Boolean(getSettings().deepIntegrityCheck);


  async function downloadSingleFile(file, fileIndex) {
    if (cancelled) return;
    const directDownload = file.networkMode === 'direct';

    let fileDestFolder;
    if (file.isUpdate) {
      fileDestFolder = app.getPath('downloads');
    } else {
      const safeFolder = sanitizePathSegment(file.folder);
      fileDestFolder = safeFolder ? path.join(targetDir, safeFolder) : targetDir;
    }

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
    const usingStaging = Boolean(staging && !file.isUpdate && !downloadFiles.hasResume(finalSavePath) && !fs.existsSync(finalSavePath));
    if (usingStaging) {
      const key = require('crypto').createHash('sha256').update(finalSavePath + '\n' + file.url).digest('hex');
      fileDestFolder = path.join(staging, key);
      fs.mkdirSync(fileDestFolder, { recursive: true });
      savePath = path.join(fileDestFolder, safeName);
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
    let verification = null, releaseFile = null, backupPath = file.backupPath || null;
    let engineForFile, axelBin, deepForFile = deepIntegrityCheck || Boolean(file.redownloadMismatch || file.backupPath);
    try {
    const {transferRoute, pinSelectedFile} = require('./src/main/bio-transfer-guard');
    const route = transferRoute(file, Boolean(clashProcess));
    const proxy = route.proxy;
    if (usingStaging && await require('./src/main/staging-delivery').available(staging) < Number(file.size) + 64*1048576) throw new Error('中转剩余空间不足，已保留断点');
    releaseFile = downloadFiles.claimFile(savePath);
    const knownMismatch = await downloadFiles.priorMismatch(savePath, file.url);
    if (!downloadFiles.hasResume(savePath) && (file.redownloadMismatch || knownMismatch)) {
      // Eligible FASTQ mismatches get the same bounded local repair opportunity
      // before any whole-file replacement. Explicit redownload remains opt-in.
      const repairCandidate = !file.redownloadMismatch && require('./src/main/fastq-repair-policy').repairSource(file, { expectedSize: Number(file.size), expectedMd5: file.md5 }, { deep: true });
      if (!repairCandidate) backupPath = await downloadFiles.preserveForRedownload(savePath);
      deepForFile = true;
    }
    engineForFile = selectEngine(file, getSettings(), savePath);
    if (engineForFile === 'axel') axelBin = getAxelBinaryPath();
    sendStatus({ index: fileIndex, status: 'downloading', phase: 'preparing', savePath, engine: engineForFile, backupPath, redownloadPrepared: Boolean(backupPath), speed: backupPath ? '原文件已保留，正在重新下载…' : '正在准备下载…' });
    // Fetch metadata alongside the transfer, including old saved tasks/direct ENA links.
    const referencePromise = enaIntegrity.reference(file, { deep: deepForFile });
    const checkControl = async () => {
      if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
      // Keep the same task alive while hashing is paused, as with a suspended Axel.
      // Resuming must not start a second download or bypass consumption reporting.
      while (pausedAxelFiles.has(fileIndex)) {
        await new Promise(resolve => { activeIntegrityChecks.get(fileIndex).wake = resolve; });
        if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
      }
    };
    const integrityFields = () => ({ verification, md5: file.md5 || null, size: file.size, engine: engineForFile, backupPath });
    async function checkIntegrity(existing = false) {
      const repairController = new AbortController();
      activeIntegrityChecks.set(fileIndex, { wake: () => {}, abort: () => repairController.abort() });
      let lastProgressAt = 0;
      try {
        await checkControl();
        sendStatus({ index: fileIndex, status: 'downloading', phase: 'verifying', speed: deepForFile ? '正在获取文件校验信息…' : '正在快速检查文件…', savePath });
        const reference = await referencePromise;
        await checkControl();
        if (bioGuard && !reference.expectedSize) reference.expectedSize = bioGuard.size;
        if (reference.expectedMd5) file.md5 = reference.expectedMd5;
        if (reference.expectedSize) file.size = reference.expectedSize;
        const transport = bioGuard ? await bioGuard.verify({ existing }) : null;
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
        // Persist the diagnosed mismatch before any repair can be interrupted.
        // Unknown/unfinished repair must never make a later quick-mode skip clean.
        if (verification.status === 'mismatch') await downloadFiles.persistVerification(savePath, file.url, verification);
        if (verification.status === 'mismatch' && !file.redownloadMismatch) {
          // Do not infer bad offsets from a whole-file digest. The repair policy
          // only fetches independently located, bounded ENA FASTQ candidates.
          verification = await require('./src/main/fastq-repair-policy').repairMismatch({
            file, filename: savePath, reference, verification, deep: deepForFile, checkControl, signal: repairController.signal,
            proxy,
            onProgress: progress => {
              const labels = { 'repair-scan': '正在定位可修复区段…', 'repair-fetch': '正在补取损坏区段…',
                'repair-final-md5': '正在复核修复后的全文 MD5…', 'repair-final-gzip': '正在复核文件结构…' };
              sendStatus({ index: fileIndex, status: 'downloading', phase: 'verifying', savePath,
                speed: labels[progress.phase] || '正在尝试局部修复…' });
            }
          });
        }
        if (transport) verification.transport = transport;
        if (nativeResult) verification.transport = { status: 'range-verified', engine: 'native', boundaries: 'overlap-checked', remoteChecksumVerified: false };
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
        verification = error.verification || { status: ['Paused', 'Cancelled'].includes(error.message) ? 'interrupted' : 'failed', reason: error.message };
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

    const guardedUrl = route.selected ? route.guardedUrl : bioSource(file.url);
    async function prepareGuard() {
    if (route.selected && !guardedUrl && engineForFile !== 'native') await pinSelectedFile(savePath, file.url, engineForFile);
    if (guardedUrl && !file.isUpdate && engineForFile !== 'native') {
      activeIntegrityChecks.set(fileIndex, { wake: () => {} });
      try {
        sendStatus({ index: fileIndex, fileName: file.name, status: 'downloading', phase: 'verifying', speed: '正在核对源文件与断点…', savePath });
        bioGuard = await createBioTransferGuard({
          url: guardedUrl, identityUrl: route.selected ? bioSource(file.url) || file.url : guardedUrl, filename: savePath, expectedSize: file.size, engine: engineForFile,
          proxy,
          checkControl,
          isPaused: () => pausedAxelFiles.has(fileIndex),
          onDiagnostic: recordDiagnostic,
          onFatal: () => { const proc = activeAxelProcesses.get(fileIndex); if (proc) killProcess(proc); }
        });
        file.size = bioGuard.size;
      } finally { activeIntegrityChecks.delete(fileIndex); }
    }

    }
    await prepareGuard();

    // A full-size file with an engine sidecar can still contain unwritten blocks.
    // Only consider a file without resume metadata for deduplication; verify before skipping.
    if (fs.existsSync(savePath) && !downloadFiles.hasResume(savePath) && !(engineForFile === 'native' && fs.existsSync(savePath + '.biodl-journal'))) {
      const localStats = fs.statSync(savePath);
      if (localStats.isFile() && file.size > 0 && localStats.size === Number(file.size)) {
        try {
          await checkIntegrity(true);
          if (usingStaging) {
            activeIntegrityChecks.set(fileIndex, { wake: () => {} });
            try { await require('./src/main/staging-delivery').deliver(savePath, finalSavePath, checkControl); }
            finally { activeIntegrityChecks.delete(fileIndex); }
            savePath = finalSavePath;
            await downloadFiles.persistVerification(savePath, file.url, verification);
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
            sendStatus({ index: fileIndex, fileName: file.name, status, percentage: null, speed: error.message, savePath, ...integrityFields() });
            return;
          }
        }
      }
    }

    let attempt = 0;
    let downloadSuccess = false;
    let lastErrorMsg = '';
    let preservePartialFile = false;

    const env = { ...process.env };
    if (proxy) {
      if (route.accelerated) { delete env.no_proxy; delete env.NO_PROXY; }
      const address = `${proxy.protocol}://${proxy.host}:${proxy.port}`;
      env.http_proxy = address;
      env.https_proxy = address;
      env.all_proxy = address;
      env.HTTP_PROXY = address;
      env.HTTPS_PROXY = address;
      env.ALL_PROXY = address;
    } else {
      delete env.http_proxy;
      delete env.https_proxy;
      delete env.all_proxy;
      delete env.HTTP_PROXY;
      delete env.HTTPS_PROXY;
      delete env.ALL_PROXY;
      console.warn('⚠️ [Downloader] 加速内核未启动(clashProcess=null)，当前任务正在使用【直连】下载，未启用高速加速节点。');
    }


    async function downloadFileWithNodeStream(fileUrl, savePath, env, fileIndex, totalSize, logStream) {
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
          proxy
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
                index: fileIndex,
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
// 优先使用 aria2c 插件进行多连接加速下载，未就绪时自动拉取插件或使用 curl 兜底
// ==========================================
async function downloadFileWithPlugin({ file, fileIndex, savePath, env, logStream, fileDestFolder, safeName, threads, selectedEngine }) {
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) if (/^(http|https|ftp|all|no)_proxy$/i.test(key)) delete cleanEnv[key];
  // 2) 针对 aria2 未就绪时，降级使用 curl 兜底断点续传
  return new Promise((resolve, reject) => {
    if (cancelled || cancelledFiles.has(fileIndex)) return reject(new Error('Cancelled'));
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
      try { await waitForTransferControl(fileIndex); }
      catch (_) { lastErrorMsg = 'Cancelled'; break; }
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

        // Wake immediately on cancel; do not leave a retry timer or spawn behind.
        await new Promise(resolve => {
          const timer = setTimeout(resolve, backoffTime);
          cancelTokens.set(fileIndex, () => { clearTimeout(timer); resolve(); });
          if (cancelledFiles.has(fileIndex)) { clearTimeout(timer); resolve(); }
        });
        cancelTokens.delete(fileIndex);
      }
      try { await waitForTransferControl(fileIndex); }
      catch (_) { lastErrorMsg = 'Cancelled'; break; }

      if (attempt === 1 && !['curl', 'native'].includes(engineForFile) && fs.existsSync(savePath) && fs.statSync(savePath).size > 0 && !downloadFiles.hasResume(savePath)) {
        preservePartialFile = true;
        lastErrorMsg = '已有部分文件缺少下载器断点信息，已保留文件；请恢复 .st / .aria2 文件或选择其他目录重新下载';
        break;
      }

      sendStatus({
        index: fileIndex,
        fileName: file.name,
        status: 'downloading',
        percentage: null,
        phase: 'connecting',
        speed: '正在连接下载源…',
        savePath
      });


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
      // 稳定模式：强制所有任务单线程单连接。
      const perFileLimit = stableMode ? 1 : (lowPowerMode ? 16 : 32);
      const totalConnectionLimit = stableMode ? actualConcurrentCount : (lowPowerMode ? 32 : 64);
      threads = Math.max(1, Math.min(threads, perFileLimit, Math.floor(totalConnectionLimit / actualConcurrentCount)));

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
          logStream.write(`代理环境: ${JSON.stringify(Object.fromEntries(['http_proxy', 'https_proxy', 'all_proxy'].filter(key => env[key]).map(key => [key, redactDiagnostic(env[key])])))}\n`);
          logStream.write(`引擎: ${engineForFile}\n\n`);
          activeDiagnosticStream = logStream;
          for (const line of pendingDiagnostics.splice(0)) logStream.write(line);
          recordDiagnostic({ type: 'attempt-start', engine: engineForFile, attempt, requestedConnections: threads, actualConnectionLimit: engineForFile === 'aria2' ? Math.min(16, threads) : engineForFile === 'native' ? Math.min(16, threads) : threads });
        } catch (logErr) {
          console.error('Failed to create download log stream:', logErr);
        }
      }

      try {
        await waitForTransferControl(fileIndex);
        const isFtpProtocol = (!route.selected && file.isFtp) || String(file.url).startsWith('ftp://') || String(file.url).startsWith('ftps://');
        const isSftpProtocol = (!route.selected && file.isSftp) || String(file.url).startsWith('sftp://');

        if (engineForFile === 'native') {
          const task = startNativeDownload({ url: file.url, filename: savePath, connections: Math.min(16, threads),
            expectedSize: file.size || undefined,
            proxy }, data => {
            if (data.type === 'progress') sendProgress({ index: fileIndex, engine: 'native', ...data, connectionLimit: Math.min(16, threads), speed: (data.speedBps / 1024).toFixed(1) + ' KB/s' });
            if (data.type === 'state' && data.phase !== 'paused') sendStatus({ index: fileIndex, status: 'downloading', phase: data.phase === 'checking-local' ? 'verifying' : 'connecting', savePath,
              speed: data.phase === 'checking-local' ? '正在核对本地断点分块…' : data.phase === 'waiting-lock' ? '正在等待上次下载释放文件锁…' : '正在连接下载源…' });
            if (data.type === 'retry') sendStatus({ index: fileIndex, status: 'downloading', phase: 'connecting', savePath, speed: `连接中断，保留已完成分块，${Math.ceil(data.waitMs / 1000)} 秒后重试…` });
            if (data.type !== 'progress') recordDiagnostic({ source: 'native', engine: 'native', ...data });
          });
          activeNativeTransfers.set(fileIndex, task);
          cancelTokens.set(fileIndex, () => task.cancel());
          try { nativeResult = await task.promise; file.size = nativeResult.size; }
          finally { activeNativeTransfers.delete(fileIndex); }
          if (cancelled || cancelledFiles.has(fileIndex)) throw new Error('Cancelled');
          if (looksLikeHtmlError(savePath)) throw new Error('服务器返回网页(错误页/需登录会话),非可下载文件');
        } else if (engineForFile === 'aria2') {
          const binary = await ensureAria2Plugin();
          await waitForTransferControl(fileIndex);
          const ariaEnv = { ...env };
          if (process.platform === 'linux') ariaEnv.LD_LIBRARY_PATH = [path.join(path.dirname(binary), 'lib'), ariaEnv.LD_LIBRARY_PATH].filter(Boolean).join(':');
          let lastAriaProgressLog = 0;
          await runAria({ binary, url: bioGuard ? bioGuard.url : file.url, filename: savePath, threads, env: ariaEnv,
            proxy: bioGuard || (!route.accelerated && (isFtpProtocol || isSftpProtocol)) ? '' : env.http_proxy || '',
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
          if (cancelled || cancelledFiles.has(fileIndex)) {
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
        lastErrorMsg = bioGuard?.error?.message || err.message;
        recordDiagnostic({ type: 'attempt-failed', engine: engineForFile, attempt, error: errorDetails(bioGuard?.error || err), engineError: errorDetails(err), nativeError: err.diagnostic || null, guardStopped: Boolean(bioGuard?.error), paused: pausedAxelFiles.has(fileIndex), cancelled: cancelled || cancelledFiles.has(fileIndex) });
        activeAxelProcesses.delete(fileIndex);
        console.warn(`Attempt ${attempt} for ${file.name} failed: ${lastErrorMsg}`);
        if (engineForFile === 'native') {
          const hasNativeData = ['.biodl-part', '.biodl-journal'].some(suffix => fs.existsSync(savePath + suffix));
          const nativeErrCode = err.code || err.diagnostic?.code;
          if (!hasNativeData && ['VALIDATOR_REQUIRED', 'RANGE_INVALID', 'UNSUPPORTED_URL', 'FILESYSTEM_UNSUPPORTED'].includes(nativeErrCode) && !cancelledFiles.has(fileIndex) && !pausedAxelFiles.has(fileIndex)) {
            engineForFile = 'aria2';
            sendStatus({ index: fileIndex, status: 'downloading', engine: 'aria2', savePath, speed: '源站或磁盘不支持专属内核，使用 aria2c 兼容下载…' });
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
        if (/ENOSPC|EACCES|EPERM|UNSAFE_PATH|磁盘.*不足|status code (?:400|401|403|404|410)|HTTP (?:400|401|403|404|410)/i.test(lastErrorMsg)) break;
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
      try { await checkIntegrity(); }
      catch (error) { downloadSuccess = false; lastErrorMsg = error.message; }
    }

    if (downloadSuccess) {
      if (usingStaging) {
        sendStatus({ index: fileIndex, status: 'downloading', phase: 'delivering', savePath, speed: '正在交付到最终目录…' });
        activeIntegrityChecks.set(fileIndex, { wake: () => {} });
        try { await require('./src/main/staging-delivery').deliver(savePath, finalSavePath, checkControl); }
        finally { activeIntegrityChecks.delete(fileIndex); }
        savePath = finalSavePath;
        await downloadFiles.persistVerification(savePath, file.url, verification);
        nativeResult = null;
      }
      pausedAxelFiles.delete(fileIndex); // 任务成功后清理暂停/取消标记,防止残留影响后续同下标任务
      cancelledFiles.delete(fileIndex);
      if (!file.isUpdate && !directDownload && !nativeResult?.receiptAccounts?.includes(nativeReceiptKey(token))) {
        try {
          // 上报【实际下载字节数】(落盘文件大小)而非预估 file.size——直链未知大小时 file.size=0 会漏计;
          // 更新包(isUpdate)与"检验下载大小"均不走此处,故只有真实数据下载计费,与服务端 /speedup 闸门统一。
          let consumedBytes = file.size || 0;
          try {
            const st = fs.statSync(savePath);
            if (st && st.size > 0) consumedBytes = st.size;
          } catch (e) {}
          console.log(`Download success. Reporting consumed bytes: ${consumedBytes} (预估 file.size=${file.size})`);
          const consumed = await axios.post(`${BACKEND_BASE_URL}/api/user/consume`, {
            token, bytes: consumedBytes, ...(nativeResult ? { dedupeKey: 'native:' + nativeResult.transferId } : {})
          });
          if (nativeResult && consumed.data?.success) await acknowledgeNativeDownload(savePath, nativeResult.transferId, token);
        } catch (e) {
          console.error('Failed to report traffic consume:', e.message);
        }
      } else if (file.isUpdate) {
        try {
          shell.showItemInFolder(savePath);
        } catch (e) {
          console.error('Failed to show update package in folder:', e.message);
        }
      }

      sendStatus({
        index: fileIndex,
        fileName: file.name,
        status: 'completed',
        percentage: 100,
        speed: file.isUpdate ? '已下载(更新包)' : verification.status === 'verified' ? '已保存（MD5 与参考值一致）' : verification.status === 'mismatch' ? '已保存（MD5 与参考值不一致，需核对）' : verification.status === 'unavailable' ? '已保存（MD5 未核验）' : verification.status === 'quick-checked' ? '已保存（快速检查通过）' : '已保存',
        savePath, ...integrityFields()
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
        } else if (/ECONNREFUSED/i.test(lastErrorMsg) && /43289/.test(lastErrorMsg)) {
          failReason = '本地加速内核连接中断(可能被360/火绒/Defender拦截)，请在设置中重新开启加速器或添加杀软信任。';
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
      const wasCancelled = cancelled || cancelledFiles.has(fileIndex) || error.message === 'Cancelled';
      if (getSettings().loggingEnabled && !wasCancelled) {
        try {
          diagnosticLogPath ||= path.join(LOG_DIR, `download_guard_${safeName.replace(/[^a-zA-Z0-9._-]/g, '_')}_${Date.now()}.log`);
          fs.appendFileSync(diagnosticLogPath, pendingDiagnostics.splice(0).join('') + formatDiagnostic({ type: 'task-failed', version: app.getVersion(), fileName: file.name, error: errorDetails(error) }));
        } catch (_) {}
      }
      sendStatus({ index: fileIndex, fileName: file.name, status: wasCancelled ? 'cancelled' : 'failed', speed: wasCancelled ? '已取消' : error.message, savePath, verification: { status: 'failed', reason: error.message }, size: file.size, md5: file.md5 || null, backupPath, engine: engineForFile, redownloadPrepared: Boolean(backupPath) });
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
      if (releaseFile) releaseFile();
    }
  }

  try {
  batch.start();
  await batch.promise; // Preserve the existing full-batch IPC completion contract.
  return { success: true, completed: files.length, outcomes: [...outcomes.values()] };
  } finally {
    if (!isElectron && !transferScheduler.ids().length) eventBus.removeListener('cancel-all-downloads-signal', cancelAllTransfersSignal);
  }
});

async function cancelRunningTransfer(id, cancelToken) {
  cancelledFiles.add(id);
  pausedAxelFiles.delete(id);
  transferControlWaiters.get(id)?.();
  const check = activeIntegrityChecks.get(id);
  check?.abort?.(); check?.wake();
  if (cancelToken) await cancelToken();
  else if (activeNativeTransfers.has(id)) await activeNativeTransfers.get(id).cancel();
  const proc = activeAxelProcesses.get(id);
  if (proc) killProcess(proc);
}
function cancelAllTransfersSignal() {
  // Snapshot synchronously: later submissions are not part of this command.
  return transferScheduler.cancelSnapshot().catch(error => console.warn('取消传输失败:', error.message));
}
ipcMain.on('cancel-all-downloads-signal', () => { void cancelAllTransfersSignal(); });
ipcMain.handle('cancel-all-downloads-signal', () => cancelAllTransfersSignal());
ipcMain.handle('cancel-download', async (_event, fileIndex) => {
  if (fileIndex === undefined || fileIndex === null) {
    await transferScheduler.cancelSnapshot();
  } else if (transferScheduler.has(fileIndex)) {
    await transferScheduler.cancel(fileIndex);
  } else {
    // A cancel arriving before registration/preflight must survive until start.
    await cancelRunningTransfer(fileIndex);
  }
  return true;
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

// 排队暂停不启动 worker；running 暂停保守占用原 slot，直到恢复/取消/清理完成。
ipcMain.handle('pause-download', async (event, fileIndex) => {
  if (cancelledFiles.has(fileIndex)) return { success: false, error: '该任务正在取消' };
  if (transferScheduler.pause(fileIndex)) return { success: true, suspended: true, queued: true };
  if (activeNativeTransfers.has(fileIndex)) {
    pausedAxelFiles.add(fileIndex);
    await activeNativeTransfers.get(fileIndex).pause();
    return { success: true, suspended: true };
  }
  if (activeIntegrityChecks.has(fileIndex)) {
    pausedAxelFiles.add(fileIndex);
    return { success: true, suspended: true };
  }
  const proc = activeAxelProcesses.get(fileIndex);
  if (proc && !proc.killed) {
    if (!(await pauseProcess(proc))) return { success:false, error:'无法暂停下载进程，请重试' };
    if (activeAxelProcesses.get(fileIndex) !== proc || cancelledFiles.has(fileIndex)) return { success: false, error: '任务已结束或正在取消' };
    pausedAxelFiles.add(fileIndex);
    return { success: true, suspended: true };
  }
  // 准备/退避期间保留原任务，由启动检查点等待恢复，不能再提交同 ID。
  pausedAxelFiles.add(fileIndex);
  return { success: true, suspended: transferScheduler.has(fileIndex) };
});

// 恢复单个下载任务:优先唤醒被挂起的进程(原任务原地继续);无挂起进程时由渲染层重新发起下载走断点续传
ipcMain.handle('resume-download', async (event, fileIndex) => {
  if (cancelledFiles.has(fileIndex)) return { success: false, resumed: false, error: '该任务正在取消' };
  if (transferScheduler.isQueued(fileIndex)) return { success: true, resumed: transferScheduler.resume(fileIndex), queued: true };
  if (activeNativeTransfers.has(fileIndex)) {
    const resumed = activeNativeTransfers.get(fileIndex).resume();
    if (resumed) pausedAxelFiles.delete(fileIndex);
    return { success: resumed, resumed };
  }
  if (activeIntegrityChecks.has(fileIndex)) {
    pausedAxelFiles.delete(fileIndex);
    activeIntegrityChecks.get(fileIndex).wake();
    return { success: true, resumed: true };
  }
  const proc = activeAxelProcesses.get(fileIndex);
  if (proc && !proc.killed) {
    if (!(await resumeProcess(proc))) return { success:false, error:'无法恢复下载进程，请重试' };
    if (activeAxelProcesses.get(fileIndex) !== proc || cancelledFiles.has(fileIndex)) return { success: false, resumed: false, error: '任务已结束或正在取消' };
    pausedAxelFiles.delete(fileIndex);
    return { success: true, resumed: true };
  }
  pausedAxelFiles.delete(fileIndex);
  transferControlWaiters.get(fileIndex)?.();
  return { success: true, resumed: transferScheduler.resume(fileIndex) };
});

const manualMd5 = require('./src/main/manual-md5').createManualMd5(enaIntegrity.reference, {
  getRepairProxy: file => {
    if (file?.networkMode === 'direct') return false;
    if (!clashProcess) throw new Error('加速连接未启动，未进行局部补取；请先连接或明确选择直连');
    return { protocol: 'http', host: '127.0.0.1', port: 43289 };
  }
});
ipcMain.handle('verify-transfer-md5', (event, payload) => manualMd5.verify(payload, data => {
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
    const probe = await axios.get(buildEfetchUrl({ db, queryKey, webEnv, rettype, retstart: 999999999, retmax: 1 }), { headers: reqHeaders, timeout: 60000, validateStatus: () => true, maxRedirects: 5 });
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
        const resp = await axios.get(buildEfetchUrl({ db, queryKey, webEnv, rettype, retstart, retmax: PAGE }), { headers: reqHeaders, timeout: 600000, validateStatus: () => true, maxRedirects: 5 });
        const text = typeof resp.data === 'string' ? resp.data : String(resp.data || '');
        if (resp.status >= 400) {
          if (/error|invalid|out of range|cannot|empty|no items/i.test(text.slice(0, 400))) return null; // 越界/空集 → 正常结束
          lastErr = new Error('HTTP ' + resp.status); await sleep(3000); continue;
        }
        if (!text || text.length < 2) return null;
        if (/^<\?xml|<!doctype|<html/i.test(text.slice(0, 80)) && !/^LOCUS|^>/.test(text)) { lastErr = new Error('返回非数据(会话可能过期)'); await sleep(3000); continue; }
        return text;
      } catch (e) { lastErr = e; await sleep(3000 * attempt); }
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
      const ws = fs.createWriteStream(finalPath);
      ws.on('error', reject);
      let i = 0;
      const pipeNext = () => {
        if (i >= chunkFiles.length) { ws.end(); return; }
        const rs = fs.createReadStream(chunkFiles[i++]);
        rs.on('error', reject);
        rs.pipe(ws, { end: false });
        rs.on('end', pipeNext);
      };
      ws.on('finish', resolve);
      pipeNext();
    });

    let warn = '';
    if (total > 0 && isGenbankLike && records !== total) warn = ` 警告:记录数 ${records} ≠ 官方总数 ${total},请核查。`;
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
  const send = (d) => { try { mainWindow.webContents.send('curl-download-progress', d); } catch (e) {} };
  try {
    if (!parsed || !parsed.url) throw new Error('缺少解析结果');
    const dir = saveDir || app.getPath('downloads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // NCBI 会话式导出链接:转换为 efetch 分页下载(稳健、可逐页重试),而非直接拉一次性大流
    if (isSessionBoundNcbiLink(parsed.url) && queryParam(parsed.url, 'query_key') && extractCookieValue(parsed.cookie, 'WebEnv')) {
      return await downloadNcbiPaginated(parsed, dir, send);
    }

    const headers = {};
    for (const h of (parsed.headers || [])) { if (h && h.name) headers[h.name] = h.value; }
    if (parsed.cookie) headers['Cookie'] = parsed.cookie;

    const axiosOptions = {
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
    if (response.status >= 400) throw new Error(`服务器返回 HTTP ${response.status}(会话可能已失效或链接无效)`);

    // 文件名:优先 Content-Disposition,否则从 URL 取,最后清洗非法字符
    let name = '';
    const cd = String(response.headers['content-disposition'] || '');
    const mcd = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)"?/i) || cd.match(/filename="?([^";]+)"?/i);
    if (mcd) { try { name = decodeURIComponent(mcd[1].trim()); } catch (e) { name = mcd[1].trim(); } }
    if (!name) name = fileNameFromUrl(parsed.url);
    name = sanitizePathSegment(name) || ('download_' + Date.now());
    const savePath = path.join(dir, name);

    const total = parseInt(response.headers['content-length'] || '0', 10) || 0;
    const writer = fs.createWriteStream(savePath);
    return await new Promise((resolve, reject) => {
      let downloaded = 0, lastB = 0, timer = null, firstChunk = true, done = false;
      const finish = (err) => {
        if (done) return; done = true;
        if (timer) clearInterval(timer);
        try { writer.destroy(); } catch (e) {}
        if (err) {
          try { fs.unlinkSync(savePath); } catch (e) {}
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

// ============================================================================
// 【2.0.0 引导式提取 (User-Guided Extraction)】
// 内置浏览器(webview 独立分区会话) + 下载拦截 + 资源嗅探 + 代码框。
// 拦截/嗅探到的真实下载统一交给本程序下载引擎(带 Cookie、断点续传),
// 并通过 'extraction-event' 回传到渲染进程的「传输列表」与侧边栏。
// ============================================================================
const BROWSER_PARTITION = 'persist:biodl-browser';
let browserSessionReady = false;
let extractionJobSeq = 1;
const extractionAborters = new Map(); // id -> AbortController(支持暂停引导式提取下载)
const extractionNativeDownloads = new Map(); // id -> DownloadItem(原生下载引擎接管,支持原生暂停/恢复)
const extractionCancelled = new Set(); // 用户手动取消的提取任务 id:回传 cancelled 状态并清理未完成文件,不计入失败列表

function getBrowserSession() {
  return session.fromPartition(BROWSER_PARTITION);
}

// 站点适配器:把某类 URL 判定为「重要资源」(侧边栏加粗红色置顶)
function classifyResource(url) {
  const u = String(url || '');
  if (/ncbi\.nlm\.nih\.gov/i.test(u)) {
    if (/efetch\.fcgi|viewer\.cgi|\/sendto|query_key=/i.test(u)) return { site: 'ncbi', important: true, label: 'NCBI 批量导出' };
    return { site: 'ncbi', important: false, label: 'NCBI' };
  }
  if (/singlecell\.broadinstitute\.org/i.test(u)) {
    if (/bulk_download|generate_curl_config|\/download/i.test(u)) return { site: 'broad', important: true, label: 'Broad 单细胞批量下载' };
    return { site: 'broad', important: false, label: 'Broad Single Cell' };
  }
  return { site: 'generic', important: false, label: '' };
}

function sendExtraction(payload) {
  const send = (w) => { try { if (w && !w.isDestroyed()) w.webContents.send('extraction-event', payload); } catch (e) {} };
  send(mainWindow);       // 传输列表(下载事件)
  send(extractionWindow); // 嗅探侧边栏/拦截提示(资源/日志事件)
}

// 内置浏览器代理:加速器开启时走 mihomo,否则直连。Chromium 不读 http_proxy 环境变量,必须对分区会话显式 setProxy,否则境外站点(如 NCBI/Broad)全部打不开
function setExtractionProxy() {
  try {
    // 注意:Chromium 的 proxyRules 是 PAC 风格,不能带 scheme://。
    // 直连必须用 "direct"(不是 "direct://"),否则整个 webview 会话请求会被代理层卡死→任何网站白屏。
    const rules = (clashProcess !== null) ? 'http=127.0.0.1:43289;https=127.0.0.1:43289' : 'direct';
    writeClashLog('[extraction] setExtractionProxy rules=' + rules);
    getBrowserSession().setProxy({ proxyRules: rules }).catch((e) => writeClashLog('[extraction] setProxy error: ' + e.message));
  } catch (e) { writeClashLog('[extraction] setExtractionProxy throw: ' + e.message); }
}

// 【2.0.7】引导式提取改用原生 BrowserView 内嵌网页(替代 <webview> 标签)。
// <webview> 在本窗口始终无法生成 guest 进程(即便无 partition,getWebContentsId 仍抛
// 'must be attached',导致任何网站白屏)。BrowserView 是 Electron 官方受支持的页面嵌入方式,
// 且同样使用 persist:biodl-browser 分区会话,下载拦截/资源嗅探/代理等既有 hook 自动生效。
let extractionBrowserView = null; // 当前弹窗对应的 BrowserView

function openExtractionWindow() {
  if (extractionWindow && !extractionWindow.isDestroyed()) { extractionWindow.focus(); return; }

  // 1. 先创建"壳窗口"(放地址栏/侧边栏/代码框),webPreferences 不再依赖 webviewTag
  extractionWindow = new BrowserWindow({
    width: 1180, height: 800, minWidth: 920, minHeight: 620,
    title: '引导式提取 · User-Guided Extraction',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
    backgroundColor: '#f0f4f8'
  });
  extractionWindow.loadFile('extraction.html');
  extractionWindow.on('closed', () => {
    if (extractionBrowserView) { try { extractionBrowserView.destroy(); } catch (e) {} extractionBrowserView = null; }
    extractionWindow = null;
  });

  // 2. 创建内嵌浏览器视图,使用既有分区会话(下载拦截/嗅探/代理自动生效)
  extractionBrowserView = new BrowserView({
    webPreferences: { partition: 'persist:biodl-browser', contextIsolation: true, nodeIntegration: false, sandbox: false }
  });
  extractionWindow.setBrowserView(extractionBrowserView);

  // 3. 首次显示:先放到壳窗口右下区域(避免遮挡),渲染进程就绪后会通过 IPC 告知精确位置
  const [sw, sh] = extractionWindow.getSize();
  extractionBrowserView.setBounds({ x: 0, y: 0, width: Math.max(100, sw - 320), height: Math.max(100, sh) });

  const bv = extractionBrowserView.webContents;
  // 接管 target="_blank" 或 window.open 弹窗请求：阻止打开独立窗口，改为在当前内嵌视图直接导航
  bv.setWindowOpenHandler((details) => {
    if (details.url && details.url !== 'about:blank') {
      setImmediate(() => {
        try { bv.loadURL(details.url); } catch (e) {}
      });
    }
    return { action: 'deny' };
  });

  // 4. 同步导航/加载状态回壳窗口(渲染进程经 IPC 查询或事件推送)
  const emitNav = () => {
    try { extractionWindow.webContents.send('extraction-nav', { url: bv.getURL(), title: bv.getTitle() }); } catch (e) {}
  };
  bv.on('did-navigate', emitNav);
  bv.on('did-navigate-in-page', emitNav);
  bv.on('page-title-updated', emitNav);
  bv.on('did-fail-load', (e, code, desc, url) => {
    if (code !== -3) {
      const hint = (code === -105 || code === -106 || code === -118 || code === -102) ? ' 境外站点请确认主窗口「加速器」已开启。' : '';
      try { extractionWindow.webContents.send('extraction-nav', { url, failed: true, desc: desc + hint, code }); } catch (err) {}
    }
  });

  // 5. 默认加载起始页(about:blank),用户点击站点/输入网址后由渲染进程经 IPC 导航
  bv.loadURL('about:blank');
}

// 渲染进程 → 主进程:导航请求 / 尺寸更新 / 前进后退刷新
ipcMain.handle('extraction-browser-nav', (event, { url }) => {
  const bv = extractionBrowserView;
  if (!bv) return { success: false, error: 'no browser view' };
  try { bv.webContents.loadURL(url); return { success: true }; } catch (e) { return { success: false, error: e.message }; }
});
ipcMain.handle('extraction-browser-resize', (event, { width, height, x, y }) => {
  const bv = extractionBrowserView;
  if (!bv) return false;
  try { bv.setBounds({ x: Math.max(0, x || 0), y: Math.max(0, y || 0), width: Math.max(80, width || 100), height: Math.max(80, height || 100) }); return true; } catch (e) { return false; }
});
ipcMain.handle('extraction-browser-control', (event, { action }) => {
  const bv = extractionBrowserView;
  if (!bv) return false;
  try {
    if (action === 'back') { if (bv.webContents.canGoBack()) bv.webContents.goBack(); }
    else if (action === 'forward') { if (bv.webContents.canGoForward()) bv.webContents.goForward(); }
    else if (action === 'reload') bv.webContents.reload();
    else if (action === 'stop') bv.webContents.stop();
    else if (action === 'home') bv.webContents.loadURL('about:blank');
    return true;
  } catch (e) { return false; }
});

// 应用菜单:File 提供「添加链接 / 打开引导式提取」;保留标准 Edit(否则输入框 Cmd+C/V 失效)
function buildAppMenu() {
  const tpl = [
    { label: app.name, submenu: [ { role: 'about' }, { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' } ] },
    { label: 'File', submenu: [
      { label: '添加链接…', accelerator: 'CmdOrCtrl+N', click: () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); mainWindow.webContents.send('menu-add-link'); } } },
      { label: '打开引导式提取', accelerator: 'CmdOrCtrl+E', click: () => openExtractionWindow() },
      { type: 'separator' },
      { role: 'close' }
    ] },
    { label: 'Edit', submenu: [ { role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' } ] },
    { label: 'View', submenu: [ { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' } ] },
    { label: 'Window', submenu: [ { role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' } ] },
    { label: 'Help', submenu: [ { label: '官方网站', click: () => shell.openExternal('https://biodown.ye.aimeals.cn/') } ] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

// 取内置浏览器分区会话里某 URL 的 Cookie 串
async function cookiesForUrl(url) {
  try {
    const list = await getBrowserSession().cookies.get({ url });
    return (list || []).map((c) => `${c.name}=${c.value}`).join('; ');
  } catch (e) { return ''; }
}

// 通用流式下载(带 Cookie/请求头 + 断点续传),进度经 extraction-event 回传
async function streamDownloadToDisk({ id, url, name, headers, cookie, saveDir, sizeHint }) {
  const dir = saveDir || app.getPath('downloads');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const reqHeaders = Object.assign({}, headers || {});
  if (cookie) reqHeaders['Cookie'] = cookie;
  if (!reqHeaders['User-Agent']) reqHeaders['User-Agent'] = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

  let finalName = sanitizePathSegment(name || fileNameFromUrl(url)) || ('download_' + Date.now());
  let savePath = path.join(dir, finalName);
  // 断点续传:已有部分文件则从断点续传
  let start = 0;
  try { const st = fs.statSync(savePath); if (st && st.size > 0) start = st.size; } catch (e) {}
  if (start > 0) reqHeaders['Range'] = 'bytes=' + start + '-';

  sendExtraction({ type: 'download', id, status: 'progress', percentage: 0, speed: '连接中…' });
  // 与主下载器一致:加速器开启且目标为境外站时走 mihomo 代理(否则直连,境外数据会被限速到几十 KB/s)
  const proxy = shouldUseProxy(url) && clashProcess
    ? { protocol: 'http', host: '127.0.0.1', port: 43289 }
    : false;
  // 暂停支持:注册中止控制器,暂停时中断流但保留已下载部分(下次经 Range 断点续传)
  const ac = new AbortController();
  extractionAborters.set(id, ac);
  let response;
  try {
    response = await axios({ url, method: 'GET', headers: reqHeaders, responseType: 'stream', maxRedirects: 8, timeout: 30 * 60 * 1000, validateStatus: () => true, proxy, signal: ac.signal });
  } catch (err) {
    extractionAborters.delete(id);
    if (err && err.name === 'CanceledError') {
      if (extractionCancelled.has(id)) {
        // 用户取消:删除未完成的部分文件,抛出取消标记(渲染层移除卡片,不进失败列表)
        try { if (fs.existsSync(savePath)) fs.unlinkSync(savePath); } catch (e) {}
        const e = new Error('CANCELLED');
        e.isCancelled = true;
        throw e;
      }
      // 用户暂停:保留已下载部分,抛出明确标记(渲染层把状态置为"已暂停")
      const e = new Error('PAUSED');
      e.isPaused = true;
      throw e;
    }
    throw err;
  }
  if (response.status >= 400) { extractionAborters.delete(id); throw new Error(`服务器返回 HTTP ${response.status}(链接无效或会话已失效)`); }

  const resumed = (start > 0 && response.status === 206); // 服务器支持断点
  if (!resumed) start = 0;                                // 否则从头覆盖

  // 文件名:Content-Disposition 优先(仅当调用方未显式命名)
  if (!name) {
    const cd = String(response.headers['content-disposition'] || '');
    const mcd = cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)"?/i) || cd.match(/filename="?([^";]+)"?/i);
    if (mcd) { try { finalName = sanitizePathSegment(decodeURIComponent(mcd[1].trim())) || finalName; } catch (e) {} savePath = path.join(dir, finalName); }
  }

  const contentRange = String(response.headers['content-range'] || '');
  const crTotal = contentRange.match(/\/(\d+)\s*$/);
  const total = (crTotal ? parseInt(crTotal[1], 10) : (parseInt(response.headers['content-length'] || '0', 10) + start)) || (sizeHint || 0);

  sendExtraction({ type: 'download', id, status: 'progress', name: finalName, saveDir: dir, received: start, total });

  const writer = fs.createWriteStream(savePath, { flags: resumed ? 'a' : 'w' });
  return await new Promise((resolve, reject) => {
    let downloaded = start, lastB = start, timer = null, firstChunk = true, done = false;
    const finish = (err) => {
      if (done) return; done = true;
      if (timer) clearInterval(timer);
      extractionAborters.delete(id); // 结束即注销,避免内存泄漏
      try { writer.destroy(); } catch (e) {}
      if (err) {
        sendExtraction({ type: 'download', id, status: 'failed', message: err.message });
        reject(err);
      } else {
        sendExtraction({ type: 'download', id, status: 'completed', name: finalName, savePath, size: downloaded });
        resolve({ success: true, savePath, name: finalName, size: downloaded });
      }
    };
    writer.on('error', finish);
    response.data.on('error', finish);
    timer = setInterval(() => {
      const diff = downloaded - lastB; lastB = downloaded;
      const bps = diff / 0.5;
      const speedStr = bps > 1048576 ? (bps / 1048576).toFixed(2) + ' MB/s' : bps > 1024 ? (bps / 1024).toFixed(1) + ' KB/s' : Math.round(bps) + ' B/s';
      const pct = total > 0 ? Math.min(99, Math.floor(downloaded / total * 100)) : null;
      // received/total/speedBps 为数值字段,供渲染层计算剩余时间(ETA)
      sendExtraction({ type: 'download', id, status: 'progress', percentage: pct, received: downloaded, total, speedBps: Math.round(bps), speed: speedStr });
    }, 500);
    response.data.on('data', (chunk) => {
      downloaded += chunk.length;
      if (firstChunk) {
        firstChunk = false;
        const head = chunk.slice(0, 1024).toString('utf8').trimStart().toLowerCase();
        if ((head.startsWith('<!doctype html') || head.startsWith('<html')) && !/\.(html?|xhtml)$/i.test(finalName)) {
          return finish(new Error('服务器返回网页(错误页/会话失效),非可下载文件。请刷新页面或重新获取链接。'));
        }
      }
    });
    response.data.pipe(writer);
    writer.on('finish', () => {
      if (total > 0 && downloaded < total) return finish(new Error(`下载不完整 ${downloaded}/${total} 字节,请重试(支持断点续传)`));
      finish(null);
    });
  });
}

// 统一入口:把一个资源(拦截/嗅探点击/代码框解析)交给下载引擎,并回传传输列表
async function runExtractionDownload({ url, name, headers, cookie, saveDir, size, replacesId }, jobTitle) {
  const id = 'ex' + (extractionJobSeq++);
  const dir = saveDir || app.getPath('downloads');
  const cookieStr = cookie || (await cookiesForUrl(url));
  sendExtraction({ type: 'download', id, status: 'started', url, name: name || fileNameFromUrl(url), size: size || 0, saveDir: dir, replacesId, title: jobTitle || '' });
  try {
    // NCBI 会话式链接 → efetch 分页下载(逐页重试 + 记录数完整性校验)
    if (isSessionBoundNcbiLink(url) && queryParam(url, 'query_key') && extractCookieValue(cookieStr, 'WebEnv')) {
      const parsed = { url, method: 'GET', headers: headers || [], cookie: cookieStr, data: null };
      const send2 = (d) => sendExtraction(Object.assign({ type: 'download', id }, d));
      return await downloadNcbiPaginated(parsed, dir, send2, () => extractionCancelled.has(id));
    }
    return await streamDownloadToDisk({ id, url, name, headers: headers || {}, cookie: cookieStr, saveDir: dir, sizeHint: size || 0 });
  } catch (e) {
    if (e && e.isCancelled) {
      extractionCancelled.delete(id);
      sendExtraction({ type: 'download', id, status: 'cancelled' });
      return { success: false, cancelled: true };
    }
    sendExtraction({ type: 'download', id, status: 'failed', message: e.message });
    return { success: false, error: e.message };
  }
}

// Broad singlecell「curl -K 配置」批量下载(含断点续传)
async function downloadBroadConfig(code, saveDir) {
  const dir = saveDir || app.getPath('downloads');
  // 1) 取出 generate_curl_config 链接
  const m = String(code).match(/https?:\/\/[^\s"']+generate_curl_config[^\s"']*/i);
  if (!m) throw new Error('未识别到 generate_curl_config 链接,请粘贴完整的 Broad 下载代码。');
  const configUrl = m[0].replace(/["']+$/, '');
  const cookie = await cookiesForUrl(configUrl);
  sendExtraction({ type: 'log', message: '正在获取 Broad 下载配置…' });
  const cfgResp = await axios.get(configUrl, { headers: cookie ? { Cookie: cookie } : {}, timeout: 60000, validateStatus: () => true, maxRedirects: 5 });
  if (cfgResp.status === 401 || cfgResp.status === 403) throw new Error('auth_code 已过期或无效:请回到网页重新点 Download,重新复制代码。');
  if (cfgResp.status >= 400) throw new Error('获取配置失败 HTTP ' + cfgResp.status);
  const cfgText = typeof cfgResp.data === 'string' ? cfgResp.data : String(cfgResp.data || '');
  // 2) 解析 curl -K 配置:成对的 url="..." 与 output/-o "..."
  const lines = cfgText.split(/\r?\n/);
  const jobs = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const mu = line.match(/^(?:-{1,2}url|url)\s*=?\s*"?([^"\s]+)"?/i) || (/^https?:\/\//i.test(line) ? [null, line.replace(/^"?|"?$/g, '')] : null);
    if (mu) { if (cur) jobs.push(cur); cur = { url: mu[1].trim(), name: '' }; continue; }
    const mo = line.match(/^(?:-{1,2}output|output|-o)\s*=?\s*"?([^"\s]+)"?/i);
    if (mo && cur) cur.name = mo[1].trim();
  }
  if (cur) jobs.push(cur);
  if (!jobs.length) throw new Error('配置里未解析到任何下载条目。');
  sendExtraction({ type: 'log', message: `Broad 配置解析到 ${jobs.length} 个文件,开始下载…` });
  // 3) 逐个下载(各自断点续传);单个失败不中断整批,auth 过期则提前终止
  const results = [];
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i];
    const id = 'ex' + (extractionJobSeq++);
    const nm = j.name || fileNameFromUrl(j.url);
    sendExtraction({ type: 'download', id, status: 'started', url: j.url, name: nm, size: 0, saveDir: dir, title: `Broad ${i + 1}/${jobs.length}` });
    try {
      results.push(await streamDownloadToDisk({ id, url: j.url, name: nm, headers: {}, cookie, saveDir: dir, sizeHint: 0 }));
    } catch (e) {
      results.push({ success: false, name: nm, error: e.message });
      if (/HTTP (401|403)/.test(e.message)) throw new Error('auth_code 已过期:请回到网页重新点 Download 并重新复制代码。');
    }
  }
  return { success: true, count: results.filter((r) => r && r.success).length, total: jobs.length, results };
}

// 初始化:分区会话 + 下载拦截 + 资源嗅探
function setupExtractionBrowser() {
  if (browserSessionReady) return;
  browserSessionReady = true;
  const bs = getBrowserSession();

  bs.setPermissionRequestHandler((wc, permission, callback) => callback(true));

  // 初始化内置浏览器代理(随加速器状态在 clash-start/stop 中刷新)
  setExtractionProxy();

  // 下载拦截:取消 Electron 原生保存,改用本程序下载引擎(多线程/断点/进传输列表)
  // 下载拦截(2.0.10):不再取消+重放,而是用 Electron 原生下载引擎接管同一请求。
  // 关键:网页里的签名直链(如 Box zip_download)是一次性 token,若 cancel 后用 axios 重放会失效 → 必失败。
  // 原生 item 继续用浏览器那次有效请求,天然带上 cookie/签名;进度/暂停/恢复走原生 API。
  bs.on('will-download', (event, item) => {
    const url = item.getURL();
    const name = item.getFilename() || fileNameFromUrl(url);
    const size = (item.getTotalBytes && item.getTotalBytes()) || 0;
    // 不 preventDefault —— 让原生下载继续,但我们接管保存路径与状态上报
    const id = 'ex' + (extractionJobSeq++);
    const saved = getSettings() || {};
    const saveDir = saved.defaultDir || resolveDefaultDownloadDir();
    const savePath = path.join(saveDir, sanitizePathSegment(name) || ('download_' + Date.now()));
    try { item.setSavePath(savePath); } catch (e) { writeClashLog('[will-download] setSavePath err: ' + e.message); }
    sendExtraction({ type: 'download', id, status: 'started', url, name, size, saveDir, title: '网页拦截' });

    item.on('updated', () => {
      try {
        const recv = item.getReceivedBytes();
        const total = item.getTotalBytes() || size || 0;
        const pct = total > 0 ? Math.min(99, Math.floor(recv / total * 100)) : null;
        const speed = (item.getCurrentSpeed && item.getCurrentSpeed()) || 0;
        const speedStr = speed > 1048576 ? (speed / 1048576).toFixed(2) + ' MB/s' : speed > 1024 ? (speed / 1024).toFixed(1) + ' KB/s' : Math.round(speed) + ' B/s';
        // received/total/speedBps 为数值字段,供渲染层计算剩余时间(ETA)
        sendExtraction({ type: 'download', id, status: 'progress', percentage: pct, received: recv, total, speedBps: Math.round(speed), speed: speedStr });
      } catch (e) {}
    });
    item.once('done', (e, state) => {
      try {
        if (state === 'completed') {
          sendExtraction({ type: 'download', id, status: 'completed', name: item.getFilename() || name, savePath, size: item.getReceivedBytes() });
        } else if (state === 'cancelled' || extractionCancelled.has(id)) {
          // 用户主动取消:回传 cancelled,渲染层直接移除卡片(不进失败列表)
          extractionCancelled.delete(id);
          sendExtraction({ type: 'download', id, status: 'cancelled' });
        } else {
          sendExtraction({ type: 'download', id, status: 'failed', message: state === 'interrupted' ? '下载中断(可重试续传)' : '下载失败' });
        }
      } catch (err) {}
    });
    extractionNativeDownloads.set(id, item);
    item.once('done', () => extractionNativeDownloads.delete(id));
  });

  // 资源嗅探:按类型/站点分类后回传侧边栏(重要资源加粗红字置顶)
  const seen = new Set();
  bs.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    try {
      const rt = details.resourceType;
      const url = details.url;
      const cls = classifyResource(url);
      const isMedia = (rt === 'image' || rt === 'media');
      // 通用"文件样"URL(带扩展名)
      const looksFile = /\.(gz|zip|tar|fastq|fq|fasta|fa|gb|gff|csv|tsv|txt|h5|h5ad|loom|bam|cram|sra|pdf|mp4|png|jpe?g)(\?|$)/i.test(url);
      // 常见网盘/分享站的"直链/签名下载"导航(如 Box zip_download、带 download/authcode/hmac 的链接)
      const looksDownloadNav = /zip_download|dl\.boxcloud|\/download|authcode|hmac|auth_code|download=1|response-content-disposition|alt=media|download\.box/i.test(url);
      // 子资源一律按原有规则;mainFrame/subFrame 仅当它是"文件样/下载样"导航才收录(否则是普通网页跳转,不嗅探)
      const isNav = (rt === 'mainFrame' || rt === 'subFrame');
      if (!isNav && (isMedia || cls.important || looksFile)) {
        const key = url.slice(0, 300);
        if (!seen.has(key) && seen.size < 2000) {
          seen.add(key);
          sendExtraction({ type: 'resource', url, resourceType: rt, important: cls.important, site: cls.site, label: cls.label, name: fileNameFromUrl(url) });
        }
      } else if (isNav && (looksFile || looksDownloadNav)) {
        // 文件/直链导航:收进嗅探列表(点击即下),但 webview 仍正常跳转,由用户选择
        const key = url.slice(0, 300);
        if (!seen.has(key) && seen.size < 2000) {
          seen.add(key);
          sendExtraction({ type: 'resource', url, resourceType: 'download-link', important: true, site: cls.site, label: '直链下载', name: fileNameFromUrl(url) });
        }
      }
    } catch (e) {}
    callback({});
  });
}

// ---- 引导式提取 IPC ----
ipcMain.handle('open-extraction', () => { openExtractionWindow(); return true; });
ipcMain.handle('extraction-sync-proxy', () => { setExtractionProxy(); return true; });
ipcMain.handle('extraction-pause', (event, { id }) => {
  // 原生下载引擎拦截的 → 原生暂停/恢复
  const item = extractionNativeDownloads.get(id);
  if (item) {
    try {
      if (item.isPaused()) item.resume();
      else item.pause();
      return { success: true, paused: item.isPaused() };
    } catch (e) { return { success: false, error: e.message }; }
  }
  // axios 流式下载的 → 中断流(保留断点)
  const ac = extractionAborters.get(id);
  if (!ac) return { success: false, error: 'no active download' };
  ac.abort();
  return { success: true };
});
ipcMain.handle('extraction-cancel', (event, { id }) => {
  // 取消提取下载任务:原生下载走 item.cancel();axios/NCBI 走 abort/标记。未完成的部分文件一并删除
  extractionCancelled.add(id);
  const item = extractionNativeDownloads.get(id);
  if (item) {
    let savePath = '';
    try { savePath = item.getSavePath(); } catch (e) {}
    try { item.cancel(); } catch (e) {}
    try { if (savePath && fs.existsSync(savePath)) fs.unlinkSync(savePath); } catch (e) {}
    extractionNativeDownloads.delete(id);
    return { success: true };
  }
  const ac = extractionAborters.get(id);
  if (ac) {
    try { ac.abort(); } catch (e) {}
    return { success: true };
  }
  // NCBI 分页下载无 AbortController:标记位会在每页循环开头被检查;这里不删除标记,由任务结束时清理
  return { success: true };
});
ipcMain.handle('extraction-download', async (event, { url, name, headers, cookie, saveDir, size, replacesId }) => {
  return await runExtractionDownload({ url, name, headers: headers || {}, cookie, saveDir, size, replacesId }, '嗅探下载');
});
ipcMain.handle('extraction-run-code', async (event, { code, saveDir }) => {
  const dir = saveDir || app.getPath('downloads');
  try {
    if (/generate_curl_config|bulk_download/i.test(code)) {
      const r = await downloadBroadConfig(code, dir);
      sendExtraction({ type: 'log', message: `Broad 批量下载完成 ${r.count}/${r.total}` });
      return { success: true, mode: 'broad', count: r.count, total: r.total };
    }
    // 否则按 cURL 解析(自动识别 NCBI 会话链接 → efetch 分页)
    const parsed = parseCurlCommand(code);
    const r = await runExtractionDownload({ url: parsed.url, headers: parsed.headers, cookie: parsed.cookie, saveDir: dir }, '代码框');
    return { success: !!(r && r.success), mode: 'curl' };
  } catch (e) {
    sendExtraction({ type: 'log', message: '代码框执行失败:' + e.message });
    return { success: false, error: e.message };
  }
});
ipcMain.handle('extraction-cookies-for', async (event, { url }) => ({ cookie: await cookiesForUrl(url) }));
ipcMain.handle('extraction-clear-session', async () => {
  try { await getBrowserSession().clearStorageData(); return { success: true }; } catch (e) { return { success: false, error: e.message }; }
});

// ==========================================
// 【诊断测速与日志管理 IPC 接口 (v1.4.5)】
// ==========================================

// 测试连通性与节点测速
ipcMain.handle('test-node-connection', async () => {
  const testUrl = 'https://www.ncbi.nlm.nih.gov/';
  
  // 1. 代理诊断
  let proxyOk = false;
  let proxyTime = 0;
  try {
    const start = Date.now();
    await axios.get(testUrl, {
      timeout: 5000,
      proxy: { protocol: 'http', host: '127.0.0.1', port: 43289 }
    });
    proxyTime = Date.now() - start;
    proxyOk = true;
  } catch (e) {
    console.warn('Proxy node diagnostics failed:', e.message);
  }

  // 2. 直连诊断
  let directOk = false;
  let directTime = 0;
  try {
    const start = Date.now();
    await axios.get(testUrl, { timeout: 5000 });
    directTime = Date.now() - start;
    directOk = true;
  } catch (e) {
    console.warn('Direct connection diagnostics failed:', e.message);
  }

  return {
    proxy: { ok: proxyOk, time: proxyTime },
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

// 上传日志到数据库
ipcMain.handle('upload-log-content', async (event, { token, filename, content }) => {
  try {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/upload-log`, {
      token,
      filename,
      content
    }, { timeout: 10000 });
    return res.data;
  } catch (err) {
    console.error('Failed to upload log to server:', err.message);
    return { success: false, error: err.response?.data?.error || err.message };
  }
});

// ==========================================
// 【导出无头服务调度器 (支持 Web Server & CLI 100% 逻辑复用)】
// ==========================================
module.exports = {
  isElectron,
  eventBus,
  headlessHandlers,
  headlessListeners,
  ensureBinaries,
  ensureClashDataFiles,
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
