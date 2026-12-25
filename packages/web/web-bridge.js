// 为浏览器环境提供动态通用的 IPC 映射层 (100% 对齐 preload.js)
(function () {
  if (window.api) return;

  if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('DOMContentLoaded', () => {
    const versionField = document.getElementById('settingsAppVersion');
    if (versionField && !window.__TAURI_INTERNALS__ && !document.getElementById('checkLinuxWebUpdate')) {
      const controls = document.createElement('div');
      controls.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:.55rem;margin-top:.55rem';
      versionField.parentElement.after(controls);
      const makeBtn = (id, text, cls = 'btn btn-secondary') => {
        const el = document.createElement('button');
        Object.assign(el, { id, type: 'button', className: cls, textContent: text });
        controls.append(el);
        return el;
      };
      const checkBtn = makeBtn('checkLinuxWebUpdate', '检查更新');
      const copyCmdBtn = makeBtn('copyLinuxUpgradeCmd', '复制升级命令', 'btn btn-primary');
      const dlDebBtn = makeBtn('downloadLinuxDebInApp', '在下载中心下载 DEB');
      const pageBtn = makeBtn('openLiteDownloadPageWeb', '前往官网下载页');
      copyCmdBtn.hidden = dlDebBtn.hidden = true;
      const status = document.createElement('div');
      status.id = 'linuxWebUpdateStatus';
      status.setAttribute('role', 'status');
      status.style.cssText = 'flex-basis:100%;font-size:.84rem;color:var(--text-muted);line-height:1.5';
      const cmdBox = document.createElement('pre');
      cmdBox.id = 'linuxWebUpgradeCmd';
      cmdBox.hidden = true;
      cmdBox.style.cssText = 'flex-basis:100%;margin:.25rem 0 0;padding:.55rem .7rem;border-radius:6px;background:var(--bg-card,#fff);border:1px solid var(--border-color);font-size:.76rem;white-space:pre-wrap;word-break:break-all;user-select:all';
      controls.append(status, cmdBox);
      let latestInfo = null;
      pageBtn.onclick = () => window.api.openExternalUrl('https://biodown.ye.aimeals.cn/downloads/lite/download.html');
      copyCmdBtn.onclick = async () => {
        if (!latestInfo?.upgradeCommand) return;
        try {
          await navigator.clipboard.writeText(latestInfo.upgradeCommand);
          status.textContent = `已复制 v${latestInfo.latestVersion} 覆盖升级命令（解压后重启 biodl start 即可，历史与文件均保留）。`;
        } catch (_) {
          status.textContent = '无法自动写入剪贴板，请直接选中下方命令复制。';
        }
      };
      dlDebBtn.onclick = async () => {
        if (!latestInfo?.debUrl) return;
        if (typeof window.enqueueDirectDownloadInLite === 'function') {
          await window.enqueueDirectDownloadInLite({
            name: latestInfo.debName || `biodownloader-lite_${latestInfo.latestVersion}_amd64.deb`,
            url: latestInfo.mirrorUrl || latestInfo.debUrl,
            sourceLabel: 'Linux 安装包'
          });
        } else {
          window.api.openExternalUrl(latestInfo.debUrl);
        }
      };
      checkBtn.onclick = async () => {
        checkBtn.disabled = true;
        status.textContent = '正在检查 Linux 最新版本…';
        try {
          const resp = await fetch('/api/public/linux-update', { cache: 'no-store', credentials: 'omit' });
          const data = await resp.json();
          if (!resp.ok || data.error) throw new Error(data.error || '检查更新失败');
          latestInfo = data;
          if (data.hasUpdate) {
            copyCmdBtn.hidden = dlDebBtn.hidden = cmdBox.hidden = false;
            cmdBox.textContent = data.upgradeCommand;
            status.textContent = `发现新版 Linux v${data.latestVersion}（当前 v${data.currentVersion}，来源：${data.source || '官网'}）。${data.notes || ''}`;
          } else {
            copyCmdBtn.hidden = dlDebBtn.hidden = cmdBox.hidden = true;
            status.textContent = `当前已是最新 Linux 正式版（v${data.currentVersion}，来源：${data.source || '官网'}）。`;
          }
        } catch (err) {
          status.textContent = String(err?.message || err || '检查更新失败，请前往官网下载页查看。');
        } finally {
          checkBtn.disabled = false;
        }
      };
    }

    const tab = document.getElementById('store-tab'), stock = document.getElementById('webPioneerStock');
    if (!tab || !stock) return;
    let pending = false;
    async function refreshOffer() {
      if (pending || !tab.classList.contains('active') || document.hidden) return;
      pending = true;
      try {
        const response = await fetch('/api/public/pioneer', {cache:'no-store', credentials:'omit'});
        if (!response.ok) throw Error();
        const {remaining,amountCents} = await response.json();
        document.getElementById('webPermanentPrice').textContent = amountCents === 9900 ? '¥99' : '¥39.80';
        document.getElementById('webRegularPrice').hidden = remaining === 0;
        stock.textContent = remaining ? `先锋名额剩余 ${remaining} / 200` : '先锋名额已满';
      } catch {stock.textContent = '库存暂时无法更新，请在官网查看当前价格。';}
      finally {pending = false;}
    }
    new MutationObserver(refreshOffer).observe(tab,{attributes:true,attributeFilter:['class']});
    document.addEventListener('visibilitychange',refreshOffer);
    window.setInterval(refreshOffer,60000);
  });

  const listeners = {
    downloadStatus: [],
    md5Progress: [],
    gzipCopyProgress: [],
    fileRepairProgress: [],
    downloadProgress: [],
    curlProgress: [],
    speedtestProgress: [],
    menuAddLink: [],
    transferConnectionOpen: [],
  };

  // Existing event bridge, now local-only and independent of Pro accounts.
  let sse = null, connectionOpens = 0;
  function connectSse() {
    if (sse && sse.readyState !== 2) return;
    if (sse) sse.close();
    sse = new EventSource('/api/events');
    sse.addEventListener('open', () => {
      connectionOpens++;
      // EventSource reuses this object on reconnect. Invalidate queued snapshots
      // immediately; only a fresh history read may establish the next baseline.
      historyGeneration++;
      historyConflict = true;
      listeners.transferConnectionOpen.forEach(fn => fn());
    });
    sse.addEventListener('speedtest-progress', (e) => {
      try { listeners.speedtestProgress.forEach(fn => fn(JSON.parse(e.data))); } catch (_) {}
    });
    sse.addEventListener('md5-verification-progress', (e) => {
      try { listeners.md5Progress.forEach(fn => fn(JSON.parse(e.data))); } catch (_) {}
    });
    sse.addEventListener('gzip-copy-progress', (e) => {
      try { listeners.gzipCopyProgress.forEach(fn => fn(JSON.parse(e.data))); } catch (_) {}
    });
    sse.addEventListener('file-repair-progress', (e) => {
      try { listeners.fileRepairProgress.forEach(fn => fn(JSON.parse(e.data))); } catch (_) {}
    });
    sse.addEventListener('download-status', (e) => {
      try {
        const data = JSON.parse(e.data);
        listeners.downloadStatus.forEach(fn => fn(data));
      } catch (err) {}
    });
    sse.addEventListener('download-progress', (e) => {
      try {
        const data = JSON.parse(e.data);
        listeners.downloadProgress.forEach(fn => fn(data));
      } catch (err) {}
    });
    sse.addEventListener('curl-download-progress', (e) => {
      try {
        const data = JSON.parse(e.data);
        listeners.curlProgress.forEach(fn => fn(data));
      } catch (err) {}
    });
  }
  connectSse();

  let speedtestPage;
  const pageId = () => speedtestPage ||= globalThis.crypto.getRandomValues(new Uint32Array(4)).join('-');

  // 2. 通用 IPC 调用映射表 (对齐 preload.js 全部桌面接口)
  const channelMap = {
    liteIdentityLogin: ({ username, password } = {}) => ({ channel: 'lite-identity-login', payload: { username, password } }),
    liteIdentityLogout: 'lite-identity-logout',
    liteIdentityState: 'lite-identity-state',
    liteRedeemVoucher: (code) => ({ channel: 'lite-voucher-redeem', payload: code }),
    liteAccountProfile: 'lite-account-profile',
    liteStore: (input) => ({ channel: 'lite-store', payload: input }),
    liteCloud: (input) => ({ channel: 'lite-cloud', payload: input }),
    litePioneerStatus: 'lite-pioneer-status',
    liteMembershipStatus: (force) => ({ channel: 'lite-membership-status', payload: force === true }),

    getSettings: 'get-settings',
    saveSettings: (settings) => ({ channel: 'save-settings', payload: settings }),
    selectDirectory: 'select-directory',
    inspectStorageLocation: (targetPath, compareTo) => ({ channel: 'inspect-storage-location', payload: { path: targetPath, compareTo: compareTo || null } }),
    getAppVersion: 'get-app-version',

    checkSize: (type, inputVal, source) => ({ channel: 'check-download-size', payload: { type, inputVal, source } }),
    queryBioProject: (project, checkId, mode) => ({ channel: 'query-bioproject', payload: { project, checkId, mode } }),
    checkHraSource: (payload) => ({ channel: 'check-hra-source', payload }),
    checkProjectSource: (runs, source, checkId, formatMode, forceRefresh) => ({ channel: 'check-project-source', payload: { runs, source, checkId, formatMode, forceRefresh } }),
    cancelProjectCheck: (checkId) => ({ channel: 'cancel-project-check', payload: { checkId } }),
    queryBioSample: (biosample) => ({ channel: 'query-biosample', payload: { biosample } }),
    verifyTransferMd5: (payload) => ({ channel: 'verify-transfer-md5', payload }),
    cancelTransferMd5: (payload) => ({ channel: 'cancel-transfer-md5', payload }),
    repairTransferGzip: (id) => ({ channel: 'repair-transfer-gzip', payload: id }),
    repairTransferFile: (payload) => ({ channel: 'repair-transfer-file', payload }),
    startDownload: (files, targetDir, token, maxConcurrent) => ({ channel: 'start-download', payload: { files, targetDir, token, maxConcurrent } }),
    cancelDownload: (idx) => ({ channel: 'cancel-download', payload: idx }),
    pauseDownload: (idx) => ({ channel: 'pause-download', payload: idx }),
    resumeDownload: (idx) => ({ channel: 'resume-download', payload: idx }),
    openDownloadsFolder: (dir) => ({ channel: 'open-downloads-folder', payload: dir }),
    deleteTransferFile: (filePath) => ({ channel: 'delete-transfer-file', payload: filePath }),
    cancelAllDownloadsSignal: () => ({ channel: 'cancel-all-downloads-signal', isSignal: true }),

    parseCurl: (text) => ({ channel: 'parse-curl', payload: { text } }),
    downloadCurl: (payload) => ({ channel: 'download-curl', payload }),

    openExternalUrl: (url) => ({ channel: 'open-external-url', payload: { url } }),

    openSpeedtestPage: 'open-speedtest-page',
    closeSpeedtestPage: 'close-speedtest-page',
    speedtestNetwork: (opts) => ({ channel: 'speedtest-network', payload: { ...opts, pageId: pageId() } }),
    speedtestDownloader: (opts) => ({ channel: 'speedtest-downloader', payload: { ...opts, pageId: pageId() } }),
    stopSpeedtest: requestId => ({ channel: 'speedtest-stop', payload: { requestId, pageId: pageId() } }),

    getLogsList: 'get-logs-list',
    readLogContent: (f) => ({ channel: 'read-log-content', payload: f }),
    deleteLog: (f) => ({ channel: 'delete-log', payload: f }),
    uploadLog: (filename, content) => ({ channel: 'lite-upload-log', payload: { filename, content } }),

    getPluginVersions: 'plugin-get-versions',
    getPluginStatus: 'plugin-get-status',
    installPlugin: (id) => ({ channel: 'plugin-install', payload: { pluginId: id } }),
    setPluginPath: (id, binaryPath) => ({ channel: 'plugin-set-path', payload: { pluginId: id, binaryPath } }),
    getPluginDownloadSpec: (id) => ({ channel: 'plugin-download-spec', payload: { pluginId: id } }),
    installPluginArchive: (id, archivePath) => ({ channel: 'plugin-install-archive', payload: { pluginId: id, archivePath } }),
    selectPluginFile: 'select-plugin-file',

    sshTunnelStatus: 'ssh-tunnel-status',
    sshTunnelStart: options => ({ channel: 'ssh-tunnel-start', payload: options }),
    sshTunnelStop: 'ssh-tunnel-stop',
    sshTunnelOpen: 'ssh-tunnel-open',
    sshSelectKey: 'ssh-select-key',

    getTransfersHistory: 'get-transfers-history',
    saveTransfersHistory: (data) => ({ channel: 'save-transfers-history', payload: data }),
    flushTransfersHistory: (data) => ({ channel: 'save-transfers-history', payload: data })
  };

  let historyRevision, historyConflict = false, historyGeneration = 0;
  let historyWrites = Promise.resolve();
  function historyRpc(channel, payload, closing) {
    const capturedGeneration = historyGeneration;
    const removal = channel === 'save-transfers-history' && Object.prototype.hasOwnProperty.call(payload || {}, 'removeTerminals');
    const operation = historyWrites.then(async () => {
      if (channel === 'save-transfers-history' && capturedGeneration !== historyGeneration) throw Object.assign(new Error('旧传输快照已被最新读取或删除操作取代'), { code: 'TRANSFER_HISTORY_SUPERSEDED' });
      if (channel === 'save-transfers-history' && historyConflict) throw Object.assign(new Error('传输记录已更新，请重新读取后再保存'), { code: 'TRANSFER_HISTORY_CONFLICT' });
      if (channel === 'save-transfers-history' && historyRevision === undefined) {
        // Establish a baseline, but never bless an unseen caller snapshot.
        // The renderer must load current history before a subsequent save.
        await invokeRpc('get-transfers-history');
        throw Object.assign(new Error('请先重新读取传输记录后再保存'), { code: 'TRANSFER_HISTORY_NOT_LOADED' });
      }
      const versioned = channel === 'save-transfers-history' && historyRevision !== undefined
        ? { ...payload, expectedRevision: historyRevision } : payload;
      try {
        const result = await invokeRpc(channel, versioned, closing);
        historyRevision = result?.revision || null;
        if (removal || channel === 'get-transfers-history') historyGeneration++;
        if (channel === 'get-transfers-history') historyConflict = false;
        return result;
      } catch (error) {
        if (error.code === 'TRANSFER_HISTORY_CONFLICT') historyConflict = true;
        throw error;
      }
    });
    historyWrites = operation.catch(() => {});
    return operation;
  }

  async function invokeRpc(channel, payload, closing = false) {
    const body = JSON.stringify({ channel, payload });
    // Browser keepalive has a shared ~64 KiB budget. Larger histories retain
    // normal periodic saves; do not make oversized unload requests fail outright.
    const keepalive = closing && new TextEncoder().encode(body).byteLength <= 48 * 1024;
    const headers = { 'Content-Type': 'application/json' };
    let res;
    try { res = await fetch('/api/ipc', {
      method: 'POST',
      headers,
      body,
      keepalive
    }); } catch (_) { throw new Error('与Linux服务的连接已中断，请检查服务日志/反向代理超时后重试；不要重复提交同一下载'); }
    const json = await res.json();
    if (json && json.error) throw Object.assign(new Error(json.error), typeof json.code === 'string' ? { code: json.code } : {});
    return json ? json.result : undefined;
  }

  // 3. 构建动态 window.api Proxy 代理
  window.api = new Proxy({}, {
    get(target, prop) {
      if (prop === 'isElectron') return false;
      // 监听器
      if (prop === 'onMd5VerificationProgress') return (cb) => listeners.md5Progress.push(cb);
      if (prop === 'onGzipCopyProgress') return (cb) => listeners.gzipCopyProgress.push(cb);
      if (prop === 'onFileRepairProgress') return (cb) => { listeners.fileRepairProgress = [cb]; };
      if (prop === 'onDownloadStatus') return (cb) => listeners.downloadStatus.push(cb);
      if (prop === 'onDownloadProgress') return (cb) => listeners.downloadProgress.push(cb);
      if (prop === 'onCurlProgress') return (cb) => listeners.curlProgress.push(cb);
      if (prop === 'onSpeedtestProgress') return (cb) => { listeners.speedtestProgress = [cb]; };
      if (prop === 'onMenuAddLink') return (cb) => listeners.menuAddLink.push(cb);
      if (prop === 'onTransferConnectionOpen') return (cb) => {
        listeners.transferConnectionOpen.push(cb);
        if (connectionOpens) cb(); // The bridge can open before renderer startup.
      };
      if (prop === 'removeAllListeners') return () => {
        for (const k in listeners) listeners[k] = [];
      };

      // 特殊浏览器处理
      if (prop === 'openSpeedtestPage') {
        return () => { window.open('/speedtest.html', '_blank', 'noopener'); return Promise.resolve({ success: true }); };
      }
      if (prop === 'closeSpeedtestPage') {
        return () => {
          try { window.close(); } catch (_) {}
          if (typeof window !== 'undefined' && window.location && window.location.pathname === '/speedtest.html') {
            window.location.href = '/';
          }
          return Promise.resolve({ success: true });
        };
      }
      if (prop === 'selectDirectory') {
        return async () => {
          const p = prompt('请输入保存目录路径 (例如 /home/user/downloads):');
          return p ? p.trim() : null;
        };
      }
      if (prop === 'selectPluginFile') {
        return async () => {
          const p = prompt('请输入服务器上的插件压缩包或可执行文件绝对路径 (例如 /home/user/aria2c):');
          return p ? p.trim() : null;
        };
      }
      if (prop === 'openDownloadsFolder') {
        return (dir) => alert(`文件已保存在服务器路径:\n${dir}`);
      }
      if (prop === 'openExternalUrl') {
        return (url) => {
          const opened = window.open(url, '_blank', 'noopener');
          return Promise.resolve({ success: opened !== null });
        };
      }

      // 常规方法映射
      if (!Object.prototype.hasOwnProperty.call(channelMap, prop)) return undefined;
      return async (...args) => {
        const mapping = channelMap[prop];
        if (!mapping) return undefined;
        let channel = prop;
        let payload = args[0];

        if (typeof mapping === 'function') {
          const res = mapping(...args);
          channel = res.channel;
          payload = res.payload;
        } else if (typeof mapping === 'string') {
          channel = mapping;
          payload = args[0];
        }

        if (['get-transfers-history', 'save-transfers-history'].includes(channel)) return await historyRpc(channel, payload, prop === 'flushTransfersHistory');
        return await invokeRpc(channel, payload, prop === 'stopSpeedtest');
      };
    }
  });
})();
