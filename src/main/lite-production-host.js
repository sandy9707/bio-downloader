'use strict';
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const IDENTITY_BASE_URL = 'https://biodown.ye.aimeals.cn';
const ENTITLEMENT_ENDPOINT = IDENTITY_BASE_URL + '/api/lite/entitlement';
const LOGIN_ENDPOINT = IDENTITY_BASE_URL + '/api/auth/login';
const failure = status => Object.assign(Error('账号服务暂不可用'), {
  code: 'IDENTITY_UNAVAILABLE', ...(Number.isInteger(status) ? { response: { status } } : {})
});

// Fixed main-only transport, not a general request/URL capability. A fresh axios
// instance avoids the download client's proxy/settings/interceptors and defaults.
function createProductionRequest(transport) {
  const send = transport || require('axios').create({ proxy: false, maxRedirects: 0 }).request;
  if (typeof send !== 'function') throw failure();
  return async input => {
    try {
      const login = input?.url === LOGIN_ENDPOINT && input?.method === 'POST';
      const entitlement = input?.url === ENTITLEMENT_ENDPOINT && input?.method === 'GET';
      const url = input?.url || '';
      const pioneer = url === IDENTITY_BASE_URL + '/api/lite/pioneer' && input.method === 'GET';
      const redeem = url === IDENTITY_BASE_URL + '/api/lite/redeem' && input.method === 'POST';
      const plans = url === IDENTITY_BASE_URL + '/api/lite/plans' && input.method === 'GET';
      const create = url === IDENTITY_BASE_URL + '/api/lite/checkout' && input.method === 'POST';
      const orderPath = url.startsWith(IDENTITY_BASE_URL + '/') ? url.slice(IDENTITY_BASE_URL.length) : '';
      const order = /^\/api\/lite\/checkout\/[A-Za-z0-9_-]{1,96}$/.test(orderPath) && input.method === 'GET';
      const close = /^\/api\/lite\/checkout\/[A-Za-z0-9_-]{1,96}\/close$/.test(orderPath) && input.method === 'POST';
      const userInfo = input?.cloud === true && input.method === 'GET' && /^\/api\/user\/info\?token=[A-Za-z0-9%._~+-]{1,512}$/.test(orderPath);
      const cloudProjectRuns = input?.cloud === true && input.method === 'POST' && orderPath === '/api/cloud/project/runs';
      const cloudResolve = input?.cloud === true && input.method === 'POST' && orderPath === '/api/cloud/resolve';
      const cloudStart = input?.cloud === true && input.method === 'POST' && orderPath === '/api/cloud/download/start';
      const cloudTasks = input?.cloud === true && input.method === 'POST' && orderPath === '/api/cloud/tasks/list';
      const cloudTaskAccess = input?.cloud === true && input.method === 'GET' && /^\/api\/cloud\/task\/[A-Za-z0-9_-]{1,96}\/access\/[A-Za-z0-9_-]{1,128}$/.test(orderPath);
      const cloudRetry = input?.cloud === true && input.method === 'POST' && /^\/api\/cloud\/task\/[A-Za-z0-9_-]{1,96}\/file\/\d{1,4}\/retry$/.test(orderPath);
      const cloudCancel = input?.cloud === true && input.method === 'POST' && /^\/api\/cloud\/task\/[A-Za-z0-9_-]{1,96}\/cancel$/.test(orderPath);
      const cloudRefreshShare = input?.cloud === true && input.method === 'POST' && /^\/api\/cloud\/task\/[A-Za-z0-9_-]{1,96}\/share\/refresh$/.test(orderPath);
      const cloudSsoTicket = input?.cloud === true && input.method === 'POST' && orderPath === '/api/user/cloud-sso-ticket';
      const payPackages = input?.cloud === true && input.method === 'GET' && orderPath === '/api/pay/packages';
      const payCreate = input?.cloud === true && input.method === 'POST' && orderPath === '/api/pay/create';
      const uploadLog = input?.logUpload === true && input.method === 'POST' && orderPath === '/api/user/upload-log';
      const cloudRoute = userInfo || cloudProjectRuns || cloudResolve || cloudStart || cloudTasks || cloudTaskAccess || cloudRetry || cloudCancel || cloudRefreshShare || cloudSsoTicket || payPackages || payCreate || uploadLog;
      if (!(login || entitlement || pioneer || redeem || plans || create || order || close || cloudRoute)) throw failure();
      if (cloudRoute) {
        const config = {
          url, method: input.method,
          proxy: false, maxRedirects: 0,
          timeout: (cloudResolve || cloudProjectRuns || cloudRefreshShare) ? 180000 : 30000,
          beforeRedirect() { throw failure(); },
          maxContentLength: 4 * 1024 * 1024,
          maxBodyLength: input.method === 'POST' ? 2 * 1024 * 1024 : 0,
          signal: input.signal,
          responseType: 'text',
          headers: { Accept: 'application/json', ...(input.method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
          ...(input.method === 'POST' ? { data: input.data } : {}),
          transformResponse: [data => data],
          validateStatus: status => status >= 200 && status < 300
        };
        try {
          const response = await send(config);
          if (!Number.isInteger(response?.status) || response.status < 200 || response.status >= 300) throw failure(response?.status);
          return { status: response.status, data: response.data };
        } catch (error) {
          const err = failure(error?.response?.status);
          try {
            const raw = error?.response?.data;
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (parsed && typeof parsed.error === 'string' && parsed.error.trim()) {
              err.serverMessage = parsed.error.trim().slice(0, 200);
            }
          } catch (_) {}
          throw err;
        }
      }
      const config = {
        url, method: input.method,
        proxy: false, maxRedirects: 0, timeout: 10000,
        beforeRedirect() { throw failure(); },
        maxContentLength: 65536, maxBodyLength: login ? 16384 : create || close || redeem ? 512 : 0,
        signal: input.signal, responseType: login ? 'json' : 'text',
        validateStatus: status => status >= 200 && status < 300
      };
      if (login) {
        config.data = { username: input.data?.username, password: input.data?.password, source: 'desktop' };
        config.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
      } else {
        config.headers = { Authorization: input.headers?.Authorization,
          'X-Lite-Account-Id': input.headers?.['X-Lite-Account-Id'], Accept: 'application/json' };
        if (redeem) {
          if(typeof input.data?.code!=='string'||!/^LITE-[A-F0-9]{32}$/.test(input.data.code))throw failure();
          config.data={code:input.data.code};config.headers['Content-Type']='application/json';
        }
        if (create) {
          config.data = { plan:input.data.plan, payType:input.data.payType, requestId:input.data.requestId, ...(input.data.previousSessionId ? {previousSessionId:input.data.previousSessionId} : {}) };
          config.headers['Content-Type'] = 'application/json';
        }
        config.transformResponse = [data => data];
      }
      const response = await send(config);
      if (!Number.isInteger(response?.status) || response.status < 200 || response.status >= 300) throw failure(response?.status);
      // Never return axios config/request objects (which contain credentials).
      return { status: response.status, data: response.data };
    } catch (error) {
      if (error?.serverMessage) throw error;
      throw failure(error?.response?.status);
    }
  };
}

// Only packaged native desktop apps are composed automatically. Plain Electron
// scripts, development runs, CLI and Web keep their existing opt-in test contract.
// No environment variable can disable the production gate in a packaged app.
function installLiteProductionHost({ app, isElectron, getMainWindow, indexPath, installRuntime, request } = {}) {
  if (isElectron !== true || app?.isPackaged !== true) return null;
  if (typeof getMainWindow !== 'function' || typeof installRuntime !== 'function' ||
      typeof indexPath !== 'string' || !path.isAbsolute(indexPath)) throw failure();
  const documentUrl = pathToFileURL(path.resolve(indexPath)).href;
  const authorizeSender = event => {
    try {
      const window = getMainWindow();
      if (!window || window.isDestroyed()) return false;
      const contents = window.webContents;
      if (!contents || contents.isDestroyed() || event?.sender !== contents ||
          !contents.mainFrame || event.senderFrame !== contents.mainFrame) return false;
      // Identity IPC and new admissions are denied after navigation, from an
      // iframe, popup, different webContents, about:blank, query or fragment URL.
      return contents.getURL() === documentUrl && event.senderFrame.url === documentUrl;
    } catch (_) { return false; }
  };
  let sessionStore = null;
  try {
    const dir = typeof app?.getPath === 'function' ? app.getPath('userData') : '';
    if (dir && path.isAbsolute(dir)) {
      sessionStore = require('./lite-session-store').createLiteSessionStore({ directory: dir });
    }
  } catch (_) {}
  return installRuntime({ identityBaseUrl: IDENTITY_BASE_URL,
    entitlementEndpoint: ENTITLEMENT_ENDPOINT,
    request: createProductionRequest(request), authorizeSender, ...(sessionStore ? { sessionStore } : {}) });
}
module.exports = { installLiteProductionHost, createProductionRequest };
