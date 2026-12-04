'use strict';
// Opt-in trusted-main host composition only. Importing this module installs nothing.
const { createIdentityAdapter } = require('./api-client');
const { createLiteEntitlementAdapter } = require('./lite-entitlement-adapter');
const { createLiteIdentitySession } = require('./lite-identity-session');
const { registerLiteIdentityHandlers } = require('./lite-identity-ipc');

function createLiteIdentityRuntime(options = {}) {
  const invalid = () => Object.assign(Error('身份运行时宿主配置无效'), { code: 'IDENTITY_RUNTIME_CONFIG_INVALID' });
  const stale = () => Object.assign(Error('身份运行时已关闭或尚未就绪'), { code: 'IDENTITY_SESSION_CHANGED' });
  let config;
  try {
    // Copy primitives and bind host capabilities once. Later settings/IPC mutations
    // must not retarget credentials or replace the owner policy of this runtime.
    const { identityBaseUrl, entitlementEndpoint, request, authorizeSender, ipc,
      sessionStore = null,
      queryTimeoutMs = 10000, entitlementTimeoutMs = 10000,
      maxResponseBytes = 65536 } = options;
    if (typeof identityBaseUrl !== 'string' || identityBaseUrl.trim() !== identityBaseUrl ||
        /[\x00-\x20\x7f?#]/.test(identityBaseUrl) || typeof entitlementEndpoint !== 'string' ||
        typeof request !== 'function' || typeof authorizeSender !== 'function' ||
        !ipc || typeof ipc.handle !== 'function' || typeof ipc.removeHandler !== 'function') throw invalid();
    config = Object.freeze({ identityBaseUrl, entitlementEndpoint, request, authorizeSender,
      sessionStore,
      handle: ipc.handle.bind(ipc), removeHandler: ipc.removeHandler.bind(ipc),
      queryTimeoutMs, entitlementTimeoutMs, maxResponseBytes });
  } catch (_) { throw invalid(); }

  let session;
  try {
    const identity = createIdentityAdapter({ baseUrl: config.identityBaseUrl,
      request: input => config.request({ ...input, proxy: false }) });
    const entitlement = createLiteEntitlementAdapter({ endpoint: config.entitlementEndpoint,
      request: config.request, timeoutMs: config.entitlementTimeoutMs,
      maxResponseBytes: config.maxResponseBytes });
    const pioneer = createLiteEntitlementAdapter({ endpoint: new URL('/api/lite/pioneer',config.entitlementEndpoint).href, request: config.request, pioneer: true, timeoutMs: config.entitlementTimeoutMs, maxResponseBytes:config.maxResponseBytes });
    const redeem = createLiteEntitlementAdapter({ endpoint:new URL('/api/lite/redeem',config.entitlementEndpoint).href,request:config.request,redeem:true,timeoutMs:config.entitlementTimeoutMs,maxResponseBytes:config.maxResponseBytes });
    const uploadLog = async ({ token, filename, content }) => {
      try {
        const resp = await config.request({
          url: new URL('/api/user/upload-log', config.identityBaseUrl).href,
          method: 'POST',
          logUpload: true,
          data: { token, filename, content }
        });
        const body = typeof resp?.data === 'string' && resp.data.trim() ? JSON.parse(resp.data) : (resp?.data || {});
        if (body?.success === false || body?.error) {
          const msg = String(body.error || body.message || '日志上传失败').split(token).join('[REDACTED]').slice(0, 200);
          throw Object.assign(Error(msg), { code: 'LOG_SERVER_ERROR', serverMessage: msg });
        }
        return { success: true, message: typeof body?.message === 'string' ? body.message.slice(0, 120) : '日志上传成功' };
      } catch (err) {
        if (err?.code === 'LOG_SERVER_ERROR') throw err;
        if (err?.response?.status === 401 || err?.response?.status === 403) {
          throw Object.assign(Error('登录状态已失效，请重新登录'), { code: 'LOGIN_REQUIRED' });
        }
        const serverMsg = typeof err?.serverMessage === 'string' ? err.serverMessage.split(token).join('[REDACTED]').slice(0, 200) : '';
        if (serverMsg) throw Object.assign(Error(serverMsg), { code: 'LOG_SERVER_ERROR', serverMessage: serverMsg });
        throw Object.assign(Error('日志上传服务暂不可用'), { code: 'LOG_UNAVAILABLE' });
      }
    };
    session = createLiteIdentitySession({ redeemVoucher:redeem.fetchEntitlement, fetchPioneer:pioneer.fetchEntitlement, fetchStore:require('./lite-store').createLiteStore(config.identityBaseUrl, config.request), fetchCloud:require('./lite-cloud').createLiteCloud(config.identityBaseUrl, config.request), uploadLog, login: identity.login,
      fetchEntitlement: entitlement.fetchEntitlement, sessionStore: config.sessionStore, queryTimeoutMs: config.queryTimeoutMs });
  } catch (_) { throw invalid(); }

  let disposed = false, ready = false, generation = 0, unregister;
  const installed = new Set();
  const check = expected => {
    if (disposed || !ready || expected !== generation) throw stale();
  };
  // The existing registrar owns rollback. Tracking only registrations that really
  // succeeded prevents deleting a pre-existing handler when handle() rejects it.
  const guardedIpc = Object.freeze({
    handle(channel, handler) {
      config.handle(channel, async (event, input) => {
        const expected = generation;
        check(expected);
        const result = await handler(event, input);
        check(expected);
        return result;
      });
      installed.add(channel);
    },
    removeHandler(channel) {
      installed.delete(channel);
      config.removeHandler(channel);
    }
  });
  function dispose() {
    if (disposed) return;
    // Invalidate before abort/remove callbacks: reentrancy and saved closures fail
    // closed, even when a host policy or transport ignores AbortSignal.
    // Preserve on-disk session across clean app restart/update; explicit logout clears it.
    disposed = true; ready = false; generation++;
    session.logout({ persistClear: false });
    let failed = false;
    try { unregister?.(); } catch (_) { failed = true; }
    // Registrar rollback/disposer may already have removed entries. Never remove
    // those twice; continue remaining removals if one host removal throws.
    for (const channel of [...installed]) {
      try { guardedIpc.removeHandler(channel); } catch (_) { failed = true; }
    }
    if (failed) throw Object.assign(Error('身份运行时注销失败'), { code: 'IDENTITY_RUNTIME_DISPOSE_FAILED' });
  }
  try {
    // Check at the actual session entry too: disposal can occur in the microtask
    // gap between the async owner policy resolving and the registrar resuming.
    const guardedSession = Object.freeze(Object.fromEntries(
      ['snapshot', 'signIn', 'logout', 'authorize','store','cloud','pioneer','redeem','uploadLog','profile'].map(name => [name, (...args) => {
        check(generation);
        return session[name](...args);
      }])
    ));
    unregister = registerLiteIdentityHandlers(guardedIpc, {
      session: guardedSession,
      authorizeSender: async event => {
        const expected = generation;
        check(expected);
        const owned = await config.authorizeSender(event);
        check(expected);
        return owned === true;
      }
    });
    ready = true;
  } catch (_) {
    try { dispose(); } catch (_) { /* preserve a redacted construction failure */ }
    throw Object.assign(Error('身份运行时安装失败'), { code: 'IDENTITY_RUNTIME_INSTALL_FAILED' });
  }
  // Trusted-main capability only, never registered as IPC or returned by main's
  // installation handle. Every new batch checks the same owner policy as login.
  async function authorizeDownload(event) {
    const expected = generation;
    check(expected);
    const validLease = session.captureAuthorization();
    let owned = false;
    try { owned = await config.authorizeSender(event) === true; } catch (_) { /* fail closed */ }
    check(expected);
    if (!owned) throw Object.assign(Error('无权访问该身份会话'), { code: 'IDENTITY_SENDER_DENIED' });
    // Detect logout/sign-in even while the owner policy was awaiting. A missing
    // cache is not a denial here: authorize() will fetch its first lease below.
    validLease();
    const result = await session.authorize();
    check(expected);
    if (result.allowed !== true) throw Object.assign(Error('当前身份或 Lite 会员不可受理新下载'), {
      code: ['LOGIN_REQUIRED', 'MEMBERSHIP_EXPIRED', 'MEMBERSHIP_UNAVAILABLE'].includes(result.code) ? result.code : 'MEMBERSHIP_UNAVAILABLE'
    });
    let consumed = false;
    return Object.freeze({ allowed: true, assertCurrent() {
      check(expected);
      if (consumed) throw stale();
      if (!validLease()) throw Object.assign(Error('Lite 会员授权租约已失效，请重新开始'), { code: 'MEMBERSHIP_UNAVAILABLE' });
      consumed = true;
    } });
  }
  // Accepted work is owner-controlled independently of login/membership. This
  // host-only capability must never call session.authorize or capture its lease.
  async function authorizeControl(event) {
    const expected = generation;
    check(expected);
    let owned = false;
    try { owned = await config.authorizeSender(event) === true; } catch (_) { /* fail closed */ }
    check(expected);
    if (!owned) throw Object.assign(Error('无权访问该身份会话'), { code: 'IDENTITY_SENDER_DENIED' });
    return Object.freeze({ assertCurrent() { check(expected); } });
  }
  // No session, token, login setter, configuration or authority is renderer-facing.
  return Object.freeze({ dispose, authorizeDownload, authorizeControl });
}
module.exports = { createLiteIdentityRuntime };
