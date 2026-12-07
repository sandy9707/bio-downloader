const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const main = require('../../main');

// Lite exposes the existing IPC bridge only on loopback. No Pro login/session.
const WEB_CHANNELS = new Set([
  'lite-identity-login', 'lite-identity-logout', 'lite-identity-state', 'lite-membership-status',
  'lite-pioneer-status', 'lite-store', 'lite-cloud', 'lite-voucher-redeem', 'lite-upload-log', 'lite-account-profile',
  'get-app-version', 'get-settings', 'save-settings',
  'get-transfers-history', 'save-transfers-history', 'check-download-size',
  'query-bioproject', 'check-hra-source', 'check-project-source', 'cancel-project-check', 'query-biosample', 'start-download', 'pause-download',
  'resume-download', 'cancel-download', 'cancel-all-downloads-signal',
  'verify-transfer-md5', 'cancel-transfer-md5', 'repair-transfer-gzip', 'repair-transfer-file', 'delete-transfer-file',
  'parse-curl', 'download-curl', 'get-logs-list', 'read-log-content', 'delete-log',
  'plugin-get-status', 'plugin-get-versions', 'plugin-install', 'plugin-set-path',
  'plugin-download-spec', 'plugin-install-archive',
  'speedtest-network', 'speedtest-downloader', 'speedtest-stop',
  'ssh-tunnel-status', 'ssh-tunnel-start', 'ssh-tunnel-stop',
  'ssh-tunnel-open', 'ssh-select-key'
]);
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

class BiodlServer {
  constructor(options = {}) {
    this.host = options.host || '127.0.0.1';
    if (!LOOPBACK.has(this.host)) throw new Error('Lite Web 仅允许回环监听；远程请使用 SSH 转发');
    this.port = options.port ?? 43281;
    if (!Number.isInteger(this.port) || this.port < 0 || this.port > 65535) throw new Error('Web 端口必须为0–65535的整数');
    this.webDir = options.webDir || path.join(__dirname, '../web');
    this.enableIdentity = options.enableIdentity === true;
    this.identityRequest = options.identityRequest || null;
    this.identitySessionDir = options.identitySessionDir || null;
    this.identityRuntime = null;
    this.stopped = false;
    this.sseClients = new Set();
    this.speedtestPages = new Map();
    this.server = null;
    this.trustedSender = Object.freeze({
      id: 'loopback',
      isDestroyed: () => this.stopped || !this.server,
      send: (ch, data) => main.eventBus.emit(ch, data),
      on: (ch, listener) => main.eventBus.on(ch, listener),
      once: (ch, listener) => main.eventBus.once(ch, listener),
      removeListener: (ch, listener) => main.eventBus.removeListener(ch, listener)
    });
    this.trustedEvent = Object.freeze({ sender: this.trustedSender });

    // 绑定 main.js 的事件总线，通过 SSE 实时推送到浏览器
    const forwardEvents = [
      'download-status',
      'md5-verification-progress',
      'gzip-copy-progress',
      'file-repair-progress',
      'download-progress',
      'curl-download-progress',
      'toast-message',
      'speedtest-progress'
    ];
    this.forwardListeners = new Map(forwardEvents.map(ev => [ev, data => this.broadcastSSE(ev, data)]));
    this.forwarding = false;

    // 自动初始化二进制与依赖（无头模式下替代 Electron app.whenReady）
    try {
      if (typeof main.ensureBinaries === 'function') main.ensureBinaries();
    } catch (e) {}
  }

  broadcastSSE(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try { res.write(payload); } catch (e) { this.sseClients.delete(res); }
    }
  }

  async start() {
    if (this.server || this.starting) throw new Error('Web 服务已启动或正在启动');
    this.starting = true;
    this.stopped = false;
    const startup = { cancelled: false }; this.startup = startup;
    const checkStartup = () => { if (startup.cancelled) throw new Error('Web 服务启动已取消'); };
    try {
    const settings = await main.callIpcHandler('get-settings');
    checkStartup();
    if (!settings.defaultDir || /^\/tmp\/biodl(?:-|\/|$)/.test(settings.defaultDir)) {
      const downloadsDir = path.join(os.homedir(), 'Downloads');
      fs.mkdirSync(downloadsDir, { recursive: true });
      await main.callIpcHandler('save-settings', { defaultDir: downloadsDir });
      checkStartup();
    }

    return await new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handleRequest(req, res));
      this.server.listen(this.port, this.host, () => {
        if (startup.cancelled) { reject(new Error('Web 服务启动已取消')); return; }
        if (this.enableIdentity && typeof main.installLiteIdentityRuntime === 'function') {
          try {
            const { createProductionRequest } = require('../../src/main/lite-production-host');
            const { createLiteSessionStore } = require('../../src/main/lite-session-store');
            const { headlessProfile } = require('../../src/main/lite-profile');
            const base = 'https://biodown.ye.aimeals.cn';
            const profileDir = this.identitySessionDir || headlessProfile();
            const sessionStore = createLiteSessionStore({ directory: profileDir });
            this.identityRuntime = main.installLiteIdentityRuntime({
              identityBaseUrl: base,
              entitlementEndpoint: base + '/api/lite/entitlement',
              request: this.identityRequest || createProductionRequest(),
              sessionStore,
              authorizeSender: candidate => !this.stopped && Boolean(this.server) && (
                candidate === this.trustedEvent ||
                (typeof candidate?.speedtestOwner === 'string' && this.speedtestPages.get(candidate.speedtestOwner)?.event === candidate)
              )
            });
          } catch (error) {
            const srv = this.server;
            this.server = null;
            srv.close(() => reject(error));
            return;
          }
        }
        for (const [event, listener] of this.forwardListeners) main.eventBus.on(event, listener);
        this.forwarding = true;
        const address = this.server.address();
        const actualPort = address && typeof address === 'object' ? address.port : this.port;
        console.log(`[BioDownloader Lite Web] 运行中: http://${this.host === '::1' ? '[::1]' : this.host}:${actualPort}`);
        resolve();
      });
      this.server.on('error', error => {
        if (!this.forwarding) this.server = null;
        reject(error);
      });
    });
    } finally { this.starting = false; this.startup = null; }
  }

  stop() {
    this.stopped = true;
    if (this.startup) this.startup.cancelled = true;
    for (const [event, listener] of this.forwardListeners) main.eventBus.removeListener(event, listener);
    this.forwarding = false;
    if (this.identityRuntime) {
      try { this.identityRuntime.dispose(); } catch (_) {}
      this.identityRuntime = null;
    }
    const closingSamples = [...this.speedtestPages.values()].map(entry =>
      main.disposeSpeedtestOwner(entry.event ? (entry.event.speedtestOwner ?? entry.event.sender) : entry.sender)
    );
    return Promise.all([Promise.allSettled(closingSamples), new Promise((resolve) => {
      if (this.server) {
        for (const client of this.sseClients) client.end();
        this.sseClients.clear();
        this.server.close(() => { this.server = null; resolve(); });
      } else {
        resolve();
      }
    })]);
  }

  async speedtest(channel, payload, res) {
    const { pageId, requestId } = payload || {};
    if (typeof pageId !== 'string' || !/^[a-zA-Z0-9-]{20,80}$/.test(pageId)) throw new Error('测速页面已失效，请刷新');
    let entry = this.speedtestPages.get(pageId);
    if (channel === 'speedtest-stop') {
      return entry ? main.headlessHandlers[channel](entry.event, { requestId }) : { stopped: false };
    }
    if (!entry) {
      const event = Object.freeze({
        sender: {
          isDestroyed: () => this.stopped || !this.server,
          send: (name, data) => this.broadcastSSE(name, data)
        },
        speedtestOwner: pageId
      });
      entry = { event, active: 0 };
      this.speedtestPages.set(pageId, entry);
    }
    entry.active++;
    const disconnect = () => {
      if (requestId) {
        Promise.resolve(main.headlessHandlers['speedtest-stop'](entry.event, { requestId })).catch(() => {});
      } else {
        void main.disposeSpeedtestOwner(entry.event.speedtestOwner);
      }
    };
    res.once('close', disconnect);
    try {
      return await main.headlessHandlers[channel](entry.event, payload);
    } finally {
      res.off('close', disconnect);
      entry.active--;
      if (entry.active <= 0 && this.speedtestPages.get(pageId) === entry) {
        this.speedtestPages.delete(pageId);
      }
    }
  }

  async parseBody(req) {
    return new Promise((resolve, reject) => {
      const limit = 16 * 1024 * 1024;
      let chunks = [], bytes = 0, failed = false;
      const fail = (message, statusCode) => {
        if (failed) return;
        failed = true; chunks = [];
        reject(Object.assign(new Error(message), { statusCode }));
      };
      if (Number(req.headers['content-length']) > limit) fail('IPC request body exceeds 16 MiB', 413);
      req.on('data', chunk => {
        if (failed) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes > limit) { fail('IPC request body exceeds 16 MiB', 413); return; }
        chunks.push(Buffer.from(chunk));
      });
      req.on('error', () => fail('IPC request interrupted', 400));
      req.on('aborted', () => fail('IPC request interrupted', 400));
      req.on('end', () => {
        if (failed) return;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid object');
          resolve(body);
        } catch (_) { fail('Invalid IPC JSON object', 400); }
      });
    });
  }

  sendJson(res, statusCode, data) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  async handleRequest(req, res) {
    // Reject DNS rebinding and cross-origin requests before dispatching any IPC.
    // Transparent SSH forwarding changes the browser-side port. Only exact
    // loopback hosts are allowed, but their valid port need not be ours.
    const hostMatch = /^(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})$/.exec(req.headers.host || '');
    if (!hostMatch || Number(hostMatch[2]) > 65535) return this.sendJson(res, 403, { error: 'Invalid local host' });
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
      return this.sendJson(res, 403, { error: 'Cross-origin access denied' });
    }
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/api/public/pioneer' && req.method === 'GET') {
      try {
        // Public stock only. The official website owns each visitor's payment session.
        if (!this.publicOffer || this.publicOffer.until <= Date.now()) {
          this.publicOfferRequest ||= (async () => {
            const {data} = await require('axios').get('https://biodown.ye.aimeals.cn/api/lite/pioneer', {
              timeout:5000, maxRedirects:0, maxContentLength:4096, proxy:false
            });
            if (data.capacity !== 200 || !Number.isInteger(data.remaining) || data.remaining < 0 || data.remaining > 200 || data.amountCents !== (data.remaining ? 3980 : 9900)) throw Error('Invalid public offer');
            this.publicOffer = {until:Date.now()+15000, value:{remaining:data.remaining, amountCents:data.amountCents}};
          })().finally(() => {this.publicOfferRequest = null;});
          await this.publicOfferRequest;
        }
        return this.sendJson(res, 200, this.publicOffer.value);
      } catch {return this.sendJson(res, 503, {error:'库存暂时无法更新'});}
    }

    // 1. SSE 实时事件长连接
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write('retry: 3000\n\n');
      this.sseClients.add(res);
      const heartbeat=setInterval(()=>{try{res.write(': heartbeat\n\n');}catch(_){}},15000);
      res.on('close', () => { clearInterval(heartbeat);this.sseClients.delete(res); });
      return;
    }

    // Preserve the original bridge, but expose only retained Lite operations.
    if (pathname === '/api/ipc' && req.method === 'POST') {
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
        return this.sendJson(res, 415, { error: 'JSON required' });
      }
      try {
        const { channel, payload } = await this.parseBody(req);
        if (!WEB_CHANNELS.has(channel)) return this.sendJson(res, 403, { error: 'Unsupported Lite operation' });
        if (channel === 'save-transfers-history' && (!payload || !Object.prototype.hasOwnProperty.call(payload, 'expectedRevision') || !(payload.expectedRevision === null || typeof payload.expectedRevision === 'string'))) {
          return this.sendJson(res, 409, { success: false, error: '请先读取当前传输记录后再保存', code: 'TRANSFER_HISTORY_CONFLICT' });
        }
        if (channel === 'speedtest-network' || channel === 'speedtest-downloader' || channel === 'speedtest-stop') {
          const result = await this.speedtest(channel, payload, res);
          return this.sendJson(res, 200, { success: true, result });
        }
        if (channel === 'cancel-all-downloads-signal') {
          if (this.trustedEvent && main.headlessListeners && Array.isArray(main.headlessListeners[channel])) {
            for (const fn of main.headlessListeners[channel]) fn(this.trustedEvent, payload);
            return this.sendJson(res, 200, { success: true, result: null });
          }
          const result = main.sendIpcSignal(channel, payload);
          return this.sendJson(res, 200, { success: true, result });
        }
        const result = (this.trustedEvent && main.headlessHandlers && typeof main.headlessHandlers[channel] === 'function')
          ? await main.headlessHandlers[channel](this.trustedEvent, payload)
          : await main.callIpcHandler(channel, payload);
        return this.sendJson(res, 200, { success: true, result });
      } catch (err) {
        const statusCode = err.statusCode || (err.code === 'TRANSFER_HISTORY_CONFLICT' ? 409 : 200);
        const safeCode = typeof err.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(err.code) ? err.code : undefined;
        return this.sendJson(res, statusCode, { success: false, error: err.message, ...(safeCode ? { code: safeCode } : {}) });
      }
    }
    if (pathname.startsWith('/api/')) return this.sendJson(res, 404, { error: 'Not found' });

    // 3. 静态页面与资源托管
    this.serveStatic(pathname, res);
  }

  serveStatic(reqPath, res) {
    let safePath = path.posix.normalize(reqPath.replace(/\\/g, "/")).replace(/^(\.\.[\/\\])+/, '');
    if (safePath === '/' || safePath === '') safePath = '/index.html';
    
    let filePath = path.join(this.webDir, safePath);
    if (safePath.startsWith('/shared/')) {
      filePath = path.join(__dirname, '../../shared', safePath.replace('/shared/', ''));
    } else if (safePath.startsWith('/img/')) {
      filePath = path.join(__dirname, '../../img', safePath.replace('/img/', ''));
    } else if (safePath === '/renderer.js') {
      filePath = path.join(__dirname, '../../renderer.js');
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(this.webDir, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.webp': 'image/webp',
      '.ico': 'image/x-icon',
      '.json': 'application/json'
    };

    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(filePath).pipe(res);
  }
}

module.exports = {
  BiodlServer
};
