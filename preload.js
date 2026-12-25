const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  isElectron: true,
  // Fixed Lite identity calls only; transport, endpoint and ownership stay in main.
  liteIdentityLogin: ({ username, password } = {}) => ipcRenderer.invoke('lite-identity-login', { username, password }),
  liteIdentityLogout: () => ipcRenderer.invoke('lite-identity-logout'),
  liteIdentityState: () => ipcRenderer.invoke('lite-identity-state'),
  liteRedeemVoucher: code => ipcRenderer.invoke('lite-voucher-redeem',code),
  liteAccountProfile: () => ipcRenderer.invoke('lite-account-profile'),
  liteStore: input => ipcRenderer.invoke('lite-store', input),
  liteCloud: input => ipcRenderer.invoke('lite-cloud', input),
  litePioneerStatus: () => ipcRenderer.invoke('lite-pioneer-status'),
  liteMembershipStatus: force => ipcRenderer.invoke('lite-membership-status',force===true),
  sshTunnelStatus: () => ipcRenderer.invoke('ssh-tunnel-status'),
  sshTunnelStart: options => ipcRenderer.invoke('ssh-tunnel-start', options),
  sshTunnelStop: () => ipcRenderer.invoke('ssh-tunnel-stop'),
  sshTunnelOpen: () => ipcRenderer.invoke('ssh-tunnel-open'),
  sshSelectKey: () => ipcRenderer.invoke('ssh-select-key'),
  // 系统设置与文件夹选择
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (settings) => ipcRenderer.invoke('save-settings', settings),
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  inspectStorageLocation: (targetPath, compareTo) => ipcRenderer.invoke('inspect-storage-location', { path: targetPath, compareTo: compareTo || null }),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),


  // 下载管理
  checkSize: (type, inputVal, source) => ipcRenderer.invoke('check-download-size', { type, inputVal, source }),
  queryBioProject: (project, checkId, mode) => ipcRenderer.invoke('query-bioproject', { project, checkId, mode }),
  checkHraSource: (input) => ipcRenderer.invoke('check-hra-source', input),
  checkProjectSource: (runs, source, checkId, formatMode, forceRefresh) => ipcRenderer.invoke('check-project-source', { runs, source, checkId, formatMode, forceRefresh }),
  cancelProjectCheck: (checkId) => ipcRenderer.invoke('cancel-project-check', { checkId }),
  queryBioSample: (biosample) => ipcRenderer.invoke('query-biosample', { biosample }),
  startDownload: (files, targetDir, token, maxConcurrent) => ipcRenderer.invoke('start-download', { files, targetDir, token, maxConcurrent }),
  repairTransferGzip: id => ipcRenderer.invoke('repair-transfer-gzip', id),
  onGzipCopyProgress: callback => ipcRenderer.on('gzip-copy-progress', (_event, data) => callback(data)),
  repairTransferFile: payload => ipcRenderer.invoke('repair-transfer-file', payload),
  onFileRepairProgress: callback => {
    ipcRenderer.removeAllListeners('file-repair-progress');
    ipcRenderer.on('file-repair-progress', (_event, data) => callback(data));
  },
  verifyTransferMd5: (request) => ipcRenderer.invoke('verify-transfer-md5', request),
  cancelTransferMd5: (id) => ipcRenderer.invoke('cancel-transfer-md5', id),
  onMd5VerificationProgress: (callback) => {
    ipcRenderer.removeAllListeners('md5-verification-progress');
    ipcRenderer.on('md5-verification-progress', (_event, data) => callback(data));
  },
  cancelDownload: (fileIndex) => ipcRenderer.invoke('cancel-download', fileIndex),
  pauseDownload: (fileIndex) => ipcRenderer.invoke('pause-download', fileIndex),
  resumeDownload: (fileIndex) => ipcRenderer.invoke('resume-download', fileIndex),
  openDownloadsFolder: (folderPath) => ipcRenderer.invoke('open-downloads-folder', folderPath),
  deleteTransferFile: (filePath) => ipcRenderer.invoke('delete-transfer-file', filePath),
  cancelAllDownloadsSignal: () => ipcRenderer.send('cancel-all-downloads-signal'),

  // 粘贴 cURL 下载(解析 + 带会话下载)
  parseCurl: (text) => ipcRenderer.invoke('parse-curl', { text }),
  downloadCurl: (payload) => ipcRenderer.invoke('download-curl', payload),


  openExternalUrl: (url) => ipcRenderer.invoke('open-external-url', { url }),

  // 测速 (v2.1.0)
  openSpeedtestPage: () => ipcRenderer.invoke('open-speedtest-page'),
  closeSpeedtestPage: () => ipcRenderer.invoke('close-speedtest-page'),
  stopSpeedtest: requestId => ipcRenderer.invoke('speedtest-stop', { requestId }),
  speedtestNetwork: (options) => ipcRenderer.invoke('speedtest-network', options),
  speedtestDownloader: (options) => ipcRenderer.invoke('speedtest-downloader', options),

  // 诊断与诊断日志 (v1.4.5)
  getLogsList: () => ipcRenderer.invoke('get-logs-list'),
  readLogContent: (filename) => ipcRenderer.invoke('read-log-content', filename),
  deleteLog: (filename) => ipcRenderer.invoke('delete-log', filename),
  uploadLog: (filename, content) => ipcRenderer.invoke('lite-upload-log', { filename, content }),

  // 扩展插件生态 (FTP / SFTP 等)
  getPluginVersions: () => ipcRenderer.invoke('plugin-get-versions'),
  getPluginStatus: () => ipcRenderer.invoke('plugin-get-status'),
  installPlugin: (pluginId) => ipcRenderer.invoke('plugin-install', { pluginId }),
  setPluginPath: (pluginId, binaryPath) => ipcRenderer.invoke('plugin-set-path', { pluginId, binaryPath }),
  getPluginDownloadSpec: (pluginId) => ipcRenderer.invoke('plugin-download-spec', { pluginId }),
  installPluginArchive: (pluginId, archivePath) => ipcRenderer.invoke('plugin-install-archive', { pluginId, archivePath }),
  selectPluginFile: () => ipcRenderer.invoke('select-plugin-file'),

  // 传输记录物理文件持久化 (防止重启/便携版解压后丢记录)
  getTransfersHistory: () => ipcRenderer.invoke('get-transfers-history'),
  saveTransfersHistory: (data) => ipcRenderer.invoke('save-transfers-history', data),
  flushTransfersHistory: (data) => ipcRenderer.sendSync('flush-transfers-history', data),

  // 事件监听器
  onDownloadStatus: (callback) => {
    ipcRenderer.removeAllListeners('download-status');
    ipcRenderer.on('download-status', (event, data) => callback(data));
  },
  onDownloadProgress: (callback) => {
    ipcRenderer.removeAllListeners('download-progress');
    ipcRenderer.on('download-progress', (event, data) => callback(data));
  },
  onCurlProgress: (callback) => {
    ipcRenderer.removeAllListeners('curl-download-progress');
    ipcRenderer.on('curl-download-progress', (event, data) => callback(data));
  },
  onSpeedtestProgress: (callback) => {
    ipcRenderer.removeAllListeners('speedtest-progress');
    ipcRenderer.on('speedtest-progress', (event, data) => callback(data));
  },
  onMenuAddLink: (callback) => {
    ipcRenderer.removeAllListeners('menu-add-link');
    ipcRenderer.on('menu-add-link', () => callback());
  },
});
