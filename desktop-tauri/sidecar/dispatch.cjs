'use strict';
const path = require('node:path');
const { createRequire } = require('node:module');

const allowed = new Set([
  'lite-identity-login', 'lite-identity-logout', 'lite-identity-state', 'lite-membership-status', 'lite-pioneer-status', 'lite-store', 'lite-cloud', 'lite-voucher-redeem', 'lite-upload-log', 'lite-account-profile',
  'get-settings', 'save-settings', 'inspect-storage-location', 'get-app-version', 'check-download-size', 'query-bioproject',
  'check-hra-source', 'check-project-source', 'cancel-project-check', 'query-biosample', 'start-download',
  'repair-transfer-gzip', 'repair-transfer-file', 'verify-transfer-md5', 'cancel-transfer-md5', 'cancel-download', 'pause-download', 'resume-download',
  'delete-transfer-file', 'parse-curl', 'download-curl', 'speedtest-network', 'speedtest-downloader', 'speedtest-stop', 'speedtest-dispose',
  'get-logs-list', 'read-log-content', 'delete-log', 'plugin-get-status', 'plugin-get-versions', 'plugin-install',
  'plugin-set-path', 'plugin-download-spec', 'plugin-install-archive', 'get-transfers-history', 'save-transfers-history', 'flush-transfers-history',
  'cancel-all-downloads-signal', 'ssh-tunnel-status', 'ssh-tunnel-start', 'ssh-tunnel-stop', 'ssh-tunnel-open'
]);
const events = ['download-status', 'download-progress', 'curl-download-progress',
  'gzip-copy-progress', 'file-repair-progress', 'md5-verification-progress', 'speedtest-progress', 'menu-add-link'];

function createDispatcher({ emit, appRoot }) {
  if (typeof emit !== 'function' || !path.isAbsolute(appRoot)) throw new TypeError('Invalid sidecar host');
  const load = createRequire(path.join(appRoot, 'package.json'));
  process.env.BIODL_HEADLESS = '1';
  const main = load('./main.js');
  if (main.isElectron) throw new Error('Sidecar requires headless main');
  const { createProductionRequest } = load('./src/main/lite-production-host.js');
  const fs = require('node:fs');
  const profile = load('./src/main/lite-profile').desktopProfile();
  const { SshTunnel } = load('./src/main/ssh-tunnel');
  const tunnel = new SshTunnel();
  function readOptional(filename) {
    try { return fs.readFileSync(filename, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
  }
  async function startTunnel(options = {}) {
    const id = JSON.stringify([String(options.host || '').trim(), Number(options.port ?? 22)]);
    const fingerprintDir = path.join(profile, 'ssh-host-keys');
    const pinPath = path.join(fingerprintDir, require('node:crypto').createHash('sha256').update(id).digest('hex'));
    const settings = JSON.parse(readOptional(path.join(profile, 'settings.json')) ?? '{}');
    const desktopPin = settings.sshHostKeys?.[id];
    const pin = readOptional(pinPath);
    if (desktopPin && pin && desktopPin !== pin) throw new Error('SSH 服务器指纹记录不一致，请核对');
    let key;
    try {
      if (options.keyPath) {
        const fd = fs.openSync(options.keyPath, 'r');
        try {
          const stat = fs.fstatSync(fd);
          if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('请选择有效的 SSH 私钥文件');
          key = fs.readFileSync(fd);
        } finally { fs.closeSync(fd); }
      }
      const state = await tunnel.start({ ...options, privateKey: key }, pin || desktopPin || options.confirmedFingerprint);
      if (state.connected && !pin && !desktopPin) {
        try {
          fs.mkdirSync(fingerprintDir, { recursive: true, mode: 0o700 });
          fs.writeFileSync(pinPath, state.fingerprint, { flag: 'wx', mode: 0o600 });
        } catch (error) {
          if (error.code !== 'EEXIST' || readOptional(pinPath) !== state.fingerprint) { tunnel.stop(); throw error; }
        }
      }
      return state;
    } finally { key?.fill(0); }
  }
  let closed = false;
  const send = (channel, data) => { if (!closed && events.includes(channel)) emit(channel, data); };
  const sender = Object.freeze({ id: 1, isDestroyed: () => closed, send });
  const event = Object.freeze({ sender });
  let retiredSpeedtest = 0;
  const speedEvents = new Map();
  async function retireSpeedtests(generation) {
    retiredSpeedtest = Math.max(retiredSpeedtest, generation);
    const closing = [];
    for (const [id, owner] of speedEvents) if (id <= retiredSpeedtest) {
      speedEvents.delete(id);
      closing.push(main.disposeSpeedtestOwner(owner.speedtestOwner));
    }
    await Promise.all(closing);
  }
  const base = 'https://biodown.ye.aimeals.cn';
  const sessionStore = load('./src/main/lite-session-store').createLiteSessionStore({ directory: profile });
  const identity = main.installLiteIdentityRuntime({ identityBaseUrl: base,
    entitlementEndpoint: base + '/api/lite/entitlement', request: createProductionRequest(),
    sessionStore,
    authorizeSender: candidate => !closed && candidate?.sender === sender &&
      (candidate === event || speedEvents.get(candidate.speedtestOwner) === candidate) });
  const listeners = events.map(channel => {
    const listener = data => send(channel, data);
    main.eventBus.on(channel, listener);
    return [channel, listener];
  });
  return Object.freeze({
    async call(channel, payload) {
      if (closed) throw Object.assign(new Error('Sidecar closed'), { code: 'SIDECAR_CLOSED' });
      if (!allowed.has(channel)) throw Object.assign(new Error('Unsupported sidecar channel'), { code: 'CHANNEL_DENIED' });
      if (channel.startsWith('speedtest-')) {
        const generation = payload?.generation;
        if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('测速窗口已失效');
        if (channel === 'speedtest-dispose') return retireSpeedtests(generation);
        if (generation <= retiredSpeedtest) throw new Error('测速窗口已关闭');
        if (!speedEvents.has(generation)) speedEvents.set(generation, Object.freeze({ sender, speedtestOwner: generation }));
        return main.headlessHandlers[channel](speedEvents.get(generation), payload.input || {});
      }
      if (channel === 'ssh-tunnel-status') return tunnel.status();
      if (channel === 'ssh-tunnel-start') return startTunnel(payload);
      if (channel === 'ssh-tunnel-stop') return tunnel.stop();
      if (channel === 'ssh-tunnel-open') {
        const state = tunnel.status();
        if (!state.connected) throw new Error('请先建立 SSH 连接');
        return { url: state.url };
      }
      if (channel === 'flush-transfers-history') return main.headlessHandlers['save-transfers-history'](event, payload);
      if (channel === 'cancel-all-downloads-signal') {
        for (const fn of main.headlessListeners[channel]) fn(event);
        return null;
      }
      return main.headlessHandlers[channel](event, payload);
    },
    async close() {
      if (closed) return;
      closed = true;
      const closingTests = retireSpeedtests(Number.MAX_SAFE_INTEGER);
      tunnel.stop();
      for (const [channel, listener] of listeners) main.eventBus.off(channel, listener);
      identity.dispose();
      await closingTests;
    }
  });
}
module.exports = { createDispatcher };
