const axios = require('axios');
let appRef = null;

// 从主进程获取 BACKEND_BASE_URL, 需要依赖外部注入
function getBackendUrl(BACKEND_BASE_URL) {
  return BACKEND_BASE_URL;
}

function registerApiHandlers(ipcMain, BACKEND_BASE_URL, app) {
  appRef = app;
  
  ipcMain.handle('api-register', async (event, { username, password, email, inviteCode }) => {
    try {
      const res = await axios.post(`${BACKEND_BASE_URL}/api/auth/register`, { username, password, email, inviteCode, source: 'desktop' }, { timeout: 10000 });
      return res.data;
    } catch (err) {
      if (err.response && err.response.data) return err.response.data;
      return { error: `连接服务器失败: ${err.message}` };
    }
  });

  ipcMain.handle('api-login', async (event, { username, password }) => {
    try {
      const res = await axios.post(`${BACKEND_BASE_URL}/api/auth/login`, { username, password, source: 'desktop' }, { timeout: 10000 });
      return res.data;
    } catch (err) {
      if (err.response && err.response.data) return err.response.data;
      return { error: `连接服务器失败: ${err.message}` };
    }
  });

  ipcMain.handle('api-get-user-info', async (event, { token }) => {
    try {
      const clientVersion = process.env.BIODL_SERVER_VERSION || appRef.getVersion();
      const res = await axios.get(`${BACKEND_BASE_URL}/api/user/info?token=${encodeURIComponent(token)}&version=${encodeURIComponent(clientVersion)}`);
      return res.data;
    } catch (err) {
      if (err.response && err.response.data) return err.response.data;
      return { error: `连接服务器失败: ${err.message}` };
    }
  });

  ipcMain.handle('api-redeem', async (event, { token, code }) => {
    try {
      const res = await axios.post(`${BACKEND_BASE_URL}/api/user/redeem`, { token, code }, { timeout: 15000 });
      return res.data;
    } catch (err) {
      if (err.response && err.response.data) return err.response.data;
      return { error: `连接服务器失败: ${err.message}` };
    }
  });

  ipcMain.handle('api-request-email-bind-code', async (event, { token, email }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/email/request-code`, { token, email });
    return res.data;
  });

  ipcMain.handle('api-confirm-email-bind', async (event, { token, email, code }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/email/confirm`, { token, email, code });
    return res.data;
  });

  ipcMain.handle('api-request-password-reset', async (event, { email }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/auth/password-reset/request`, { email });
    return res.data;
  });

  ipcMain.handle('api-confirm-password-reset', async (event, { email, code, newPassword }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/auth/password-reset/confirm`, { email, code, newPassword });
    return res.data;
  });

  ipcMain.handle('api-get-packages', async () => {
    const res = await axios.get(`${BACKEND_BASE_URL}/api/pay/packages`);
    return res.data;
  });

  ipcMain.handle('api-create-order', async (event, { token, packageId, payType, quantity }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/pay/create`, { token, packageId, payType, quantity });
    return res.data;
  });

  ipcMain.handle('api-checkin', async (event, { token }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/checkin`, { token });
    return res.data;
  });

  ipcMain.handle('api-balance-recharge', async (event, { token, amount }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/balance/recharge`, { token, amount });
    return res.data;
  });

  ipcMain.handle('api-get-orders', async (event, { token }) => {
    const res = await axios.get(`${BACKEND_BASE_URL}/api/user/orders?token=${encodeURIComponent(token)}`);
    return res.data;
  });

  ipcMain.handle('api-get-devices', async (event, { token }) => {
    const res = await axios.get(`${BACKEND_BASE_URL}/api/user/device?token=${encodeURIComponent(token)}`);
    return res.data;
  });

  ipcMain.handle('api-get-login-log', async (event, { token }) => {
    const res = await axios.get(`${BACKEND_BASE_URL}/api/user/login-log?token=${encodeURIComponent(token)}`);
    return res.data;
  });

  ipcMain.handle('api-reset-token', async (event, { token }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/token/reset`, { token });
    return res.data;
  });

  ipcMain.handle('api-update-device', async (event, { token, deviceId, deviceName }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/device`, { token, deviceId, deviceName });
    return res.data;
  });

  ipcMain.handle('api-report-device', async (event, { token, deviceId, deviceName }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/device`, { token, deviceId, deviceName });
    return res.data;
  });

  ipcMain.handle('api-invite-copy', async (event, { token }) => {
    const res = await axios.post(`${BACKEND_BASE_URL}/api/user/invite/copy`, { token });
    return res.data;
  });
}

// Reuse original identity routes without registering the legacy billing surface.
// No default backend: configuration must come from the trusted application host.
function createIdentityAdapter({ baseUrl, request }) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() !== baseUrl || /[\x00-\x20\x7f?#]/.test(baseUrl) || /^[a-z]+:\/\/[^/]*@/i.test(baseUrl)) throw Error('身份服务必须使用明确的 HTTPS 根地址');
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') throw Error('身份服务必须使用明确的 HTTPS 根地址');
  if (typeof request !== 'function') throw Error('身份网络适配器未配置');
  const routes = {
    login: ['/api/auth/login', ['username', 'password']],
    register: ['/api/auth/register', ['username', 'password', 'email']],
    requestPasswordReset: ['/api/auth/password-reset/request', ['email']],
    confirmPasswordReset: ['/api/auth/password-reset/confirm', ['email', 'code', 'newPassword']]
  };
  const adapter = {};
  for (const [name, [route, fields]] of Object.entries(routes)) adapter[name] = async (input, { signal } = {}) => {
    const data = {};
    for (const field of fields) {
      const value = input?.[field];
      if (typeof value !== 'string' || !value.length || value.length > 1024) throw Object.assign(Error('身份请求参数无效'), { code: 'IDENTITY_INPUT_INVALID' });
      data[field] = value;
    }
    if (name === 'login' || name === 'register') data.source = 'desktop';
    try {
      const response = await request({ url: new URL(route, base).href, method: 'POST', data, signal, timeout: 10000, maxRedirects: 0, maxContentLength: 65536, maxBodyLength: 16384 });
      if (!Number.isInteger(response?.status) || response.status < 200 || response.status >= 300) throw Object.assign(Error('身份响应状态无效'), { response: { status: response?.status } });
      if (!response.data || typeof response.data !== 'object' || Array.isArray(response.data)) throw Error('身份响应格式无效');
      if (response.data.success === false || response.data.error) throw Error('身份服务拒绝请求');
      return response.data;
    } catch (error) {
      // Never expose axios error text/config containing passwords or tokens.
      const status = error?.response?.status;
      const code = name === 'login' && status === 400 ? 'IDENTITY_INPUT_INVALID' : status === 401 || status === 403 ? 'IDENTITY_REJECTED' : 'IDENTITY_UNAVAILABLE';
      throw Object.assign(Error(code === 'IDENTITY_INPUT_INVALID' ? '登录请求未被接受，请核对账号和密码后重试' : code === 'IDENTITY_REJECTED' ? '身份认证被拒绝' : '身份服务暂不可用'), { code, ...(Number.isInteger(status) ? { status } : {}) });
    }
  };
  return Object.freeze(adapter);
}
module.exports = { registerApiHandlers, createIdentityAdapter };
