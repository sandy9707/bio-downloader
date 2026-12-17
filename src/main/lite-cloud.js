'use strict';

const ALLOWED_TYPES = new Set([
  'bioproject', 'sra_raw', 'ebi_raw', 'ena_raw', 'geo_suppl', 'links',
  'zenodo', 'huggingface', 'ftp', 'sftp',
  'bioproject_runs', 'bioproject_ebi_runs'
]);
const PAY_TYPES = new Set(['balance', 'alipay', 'wxpay']);
const CONVERT_FASTQ_MODES = new Set(['none', 'split3', 'include_technical']);
const SAFE_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_KEY = /^[A-Za-z0-9_-]{1,128}$/;
const PROJECT_ID = /^(?:PRJNA|PRJEB|PRJDB)\d+$/i;
const FILE_SIGNATURE_RE = /^[a-f0-9]{64}$/;
const SSO_TICKET_RE = /^csso_[a-f0-9]{48}$/;
const FILE_STRING_FIELDS = new Set([
  'name', 'url', 'folder', 'md5', 'checksum', 'accession', 'source', 'contentType', 'signature'
]);

function projectCloudFile(f) {
  if (!f || typeof f !== 'object') return null;
  const out = {};
  for (const key of Object.keys(f)) {
    const val = f[key];
    if (val === undefined || val === null) continue;
    if (key === 'size') {
      const n = Number(val);
      if (Number.isSafeInteger(n) && n >= 0) out.size = n;
    } else if (key === 'acceptRanges') {
      if (typeof val === 'boolean') out.acceptRanges = val;
    } else if (FILE_STRING_FIELDS.has(key) && typeof val === 'string') {
      if (key === 'signature' && !FILE_SIGNATURE_RE.test(val)) continue;
      out[key] = val;
    }
  }
  if (!out.name || !out.url || !out.name.trim() || !out.url.trim() || out.name.length > 500 || out.url.length > 2048) return null;
  if (out.size === undefined) out.size = 0;
  return out;
}

function makeError(code, message) {
  return Object.assign(Error(message || '云下载请求失败'), { code });
}

function sanitizeText(raw, token) {
  let text = String(raw || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (token && text.includes(token)) text = text.split(token).join('[REDACTED]');
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  return text.slice(0, 200);
}

function sanitizeTask(task) {
  if (!task || typeof task !== 'object') return null;
  const out = {
    id: typeof task.id === 'string' ? task.id : '',
    accessKey: typeof task.accessKey === 'string' ? task.accessKey : '',
    taskName: typeof task.taskName === 'string' ? task.taskName : '',
    projectName: typeof task.projectName === 'string' ? task.projectName : '',
    type: typeof task.type === 'string' ? task.type : '',
    convertFastqMode: CONVERT_FASTQ_MODES.has(task.convertFastqMode) ? task.convertFastqMode : 'none',
    status: typeof task.status === 'string' ? task.status : '',
    createdAt: task.createdAt || null,
    updatedAt: task.updatedAt || null,
    completedAt: task.completedAt || null,
    averageDownloadSpeed: Number(task.averageDownloadSpeed) || 0,
    totalBytes: Number(task.totalBytes) || 0,
    billedBytes: Number(task.billedBytes) || 0,
    shareLink: typeof task.shareLink === 'string' ? task.shareLink : '',
    shareError: typeof task.shareError === 'string' ? task.shareError : '',
    localDeleted: Boolean(task.localDeleted),
    remoteDeleted: Boolean(task.remoteDeleted),
    files: Array.isArray(task.files) ? task.files.map((f, idx) => ({
      index: Number.isSafeInteger(f?.index) ? f.index : idx,
      name: typeof f?.name === 'string' ? f.name : '',
      status: typeof f?.status === 'string' ? f.status : '',
      size: Number(f?.size) || 0,
      totalBytes: Number(f?.totalBytes) || Number(f?.size) || 0,
      receivedBytes: Number(f?.receivedBytes) || 0,
      percentage: Number(f?.percentage) || 0,
      bytesPerSecond: Number(f?.bytesPerSecond) || 0,
      speed: typeof f?.speed === 'string' ? f.speed : '',
      remotePath: typeof f?.remotePath === 'string' ? f.remotePath : '',
      outputTotalBytes: Number(f?.outputTotalBytes) || 0,
      convertedOutputs: Array.isArray(f?.convertedOutputs) ? f.convertedOutputs.map(o => ({
        name: typeof o?.name === 'string' ? o.name : '',
        size: Number(o?.size) || 0,
        uploaded: Boolean(o?.uploaded),
        remotePath: typeof o?.remotePath === 'string' ? o.remotePath : '',
        remoteStatus: typeof o?.remoteStatus === 'string' ? o.remoteStatus : ''
      })).filter(o => o.name) : [],
      error: typeof f?.error === 'string' ? f.error : ''
    })) : []
  };
  return out.id ? out : null;
}

function parseJsonBody(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) return JSON.parse(raw);
  return {};
}

function createLiteCloud(base, request) {
  return async function perform(owner, input = {}) {
    if (!input || typeof input !== 'object') throw makeError('CLOUD_INVALID', '请求参数无效');
    if (input.expectedAccountId !== undefined && owner && input.expectedAccountId !== owner.accountId) {
      throw makeError('IDENTITY_SESSION_CHANGED', '账号已切换');
    }
    const action = input.action;
    const requireAuth = () => {
      if (!owner || !owner.token) throw makeError('CLOUD_LOGIN_REQUIRED', '请先登录账号');
      return owner;
    };

    let urlPath = '';
    let method = 'POST';
    let data;
    let query = '';
    let tokenToRedact = owner?.token || '';

    if (action === 'quota') {
      const auth = requireAuth();
      method = 'GET';
      urlPath = '/api/user/info';
      query = '?token=' + encodeURIComponent(auth.token);
    } else if (action === 'ssoTicket') {
      const auth = requireAuth();
      urlPath = '/api/user/cloud-sso-ticket';
      data = { token: auth.token };
    } else if (action === 'projectRuns') {
      const project = String(input.project || '').trim().toUpperCase().replace(/\s+/g, '');
      if (!PROJECT_ID.test(project)) throw makeError('CLOUD_INVALID', '请输入正确的 BioProject 编号（PRJNA / PRJEB / PRJDB）');
      urlPath = '/api/cloud/project/runs';
      data = { project };
    } else if (action === 'resolve') {
      const type = String(input.type || '').trim();
      if (!ALLOWED_TYPES.has(type)) throw makeError('CLOUD_INVALID', '不支持的数据源类型');
      const ids = Array.isArray(input.ids) ? input.ids.map(v => String(v || '').trim()).filter(Boolean) : [];
      if (!ids.length || ids.length > 500) throw makeError('CLOUD_INVALID', '请提供 1 到 500 条有效编号或链接');
      const project = String(input.project || '').trim().toUpperCase().replace(/\s+/g, '');
      if (project && !PROJECT_ID.test(project)) throw makeError('CLOUD_INVALID', 'BioProject 编号格式无效');
      urlPath = '/api/cloud/resolve';
      data = { type, ids, project };
    } else if (action === 'start') {
      const auth = requireAuth();
      const type = String(input.type || '').trim();
      if (!ALLOWED_TYPES.has(type)) throw makeError('CLOUD_INVALID', '不支持的数据源类型');
      if (!Array.isArray(input.files) || !input.files.length || input.files.length > 500) {
        throw makeError('CLOUD_INVALID', '请至少勾选 1 个有效文件');
      }
      const concurrent = Math.min(5, Math.max(1, Number.parseInt(input.concurrent, 10) || 3));
      const files = input.files.map(projectCloudFile).filter(Boolean);
      if (!files.length) throw makeError('CLOUD_INVALID', '选中的文件信息不完整');
      const rawConvertMode = input.convertFastqMode === undefined || input.convertFastqMode === null || input.convertFastqMode === ''
        ? 'none'
        : String(input.convertFastqMode).trim().toLowerCase();
      if (!CONVERT_FASTQ_MODES.has(rawConvertMode)) {
        throw makeError('CLOUD_INVALID', '不支持的云端转 FASTQ 模式');
      }
      urlPath = '/api/cloud/download/start';
      data = {
        type,
        files,
        concurrent,
        token: auth.token,
        ...(rawConvertMode !== 'none' ? { convertFastqMode: rawConvertMode } : {})
      };
    } else if (action === 'tasks') {
      const auth = requireAuth();
      urlPath = '/api/cloud/tasks/list';
      data = { token: auth.token };
    } else if (action === 'taskStatus') {
      requireAuth();
      const taskId = String(input.taskId || '').trim();
      const key = String(input.key || '').trim();
      if (!SAFE_ID.test(taskId) || !SAFE_KEY.test(key)) throw makeError('CLOUD_INVALID', '任务标识无效');
      method = 'GET';
      urlPath = `/api/cloud/task/${encodeURIComponent(taskId)}/access/${encodeURIComponent(key)}`;
    } else if (action === 'retryFile') {
      const auth = requireAuth();
      const taskId = String(input.taskId || '').trim();
      const key = String(input.key || '').trim();
      const index = Number(input.index);
      if (!SAFE_ID.test(taskId) || !SAFE_KEY.test(key) || !Number.isSafeInteger(index) || index < 0 || index > 5000) {
        throw makeError('CLOUD_INVALID', '重试参数无效');
      }
      urlPath = `/api/cloud/task/${encodeURIComponent(taskId)}/file/${index}/retry`;
      data = { token: auth.token, key };
    } else if (action === 'cancelTask') {
      const auth = requireAuth();
      const taskId = String(input.taskId || '').trim();
      const key = String(input.key || '').trim();
      if (!SAFE_ID.test(taskId) || !SAFE_KEY.test(key)) throw makeError('CLOUD_INVALID', '任务标识无效');
      urlPath = `/api/cloud/task/${encodeURIComponent(taskId)}/cancel`;
      data = { token: auth.token, key };
    } else if (action === 'refreshShare') {
      const auth = requireAuth();
      const taskId = String(input.taskId || '').trim();
      const key = String(input.key || '').trim();
      if (!SAFE_ID.test(taskId) || !SAFE_KEY.test(key)) throw makeError('CLOUD_INVALID', '任务标识无效');
      urlPath = `/api/cloud/task/${encodeURIComponent(taskId)}/share/refresh`;
      data = { token: auth.token, key };
    } else if (action === 'packages') {
      method = 'GET';
      urlPath = '/api/pay/packages';
    } else if (action === 'buyPackage') {
      const auth = requireAuth();
      const packageId = input.packageId;
      const payType = String(input.payType || '').trim();
      const quantity = Number.parseInt(input.quantity, 10) || 1;
      if ((typeof packageId !== 'string' && typeof packageId !== 'number') || !String(packageId).trim()) {
        throw makeError('CLOUD_INVALID', '套餐参数无效');
      }
      if (!PAY_TYPES.has(payType) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
        throw makeError('CLOUD_INVALID', '支付方式或数量无效');
      }
      urlPath = '/api/pay/create';
      data = { token: auth.token, packageId, payType, quantity };
    } else {
      throw makeError('CLOUD_INVALID', '未知云下载操作');
    }

    let result;
    try {
      const response = await request({
        url: new URL(urlPath + query, base).href,
        method,
        data,
        cloud: true
      });
      result = parseJsonBody(response.data);
    } catch (error) {
      const status = error?.response?.status;
      if (status === 401) throw makeError('CLOUD_LOGIN_REQUIRED', '登录状态已失效，请重新登录');
      const serverMsg = sanitizeText(error?.serverMessage || '', tokenToRedact);
      if (serverMsg) {
        const err = makeError('CLOUD_SERVER_ERROR', serverMsg);
        err.serverMessage = serverMsg;
        throw err;
      }
      throw makeError('CLOUD_UNAVAILABLE', '云下载服务暂不可用，请稍后重试');
    }

    if (result?.success === false || result?.ok === false || result?.error) {
      const serverMsg = sanitizeText(result.error || result.message || '操作失败', tokenToRedact);
      const err = makeError('CLOUD_SERVER_ERROR', serverMsg);
      err.serverMessage = serverMsg;
      throw err;
    }

    if (action === 'quota') {
      const remainingTraffic = Math.max(0, Number(result.remainingTraffic) || 0);
      const limitedLimit = Number(result.limitedTrafficLimit) || 0;
      const limitedConsumed = Number(result.limitedTrafficConsumed) || 0;
      const permLimit = Number(result.permanentTrafficLimit) || 0;
      const permConsumed = Number(result.permanentTrafficConsumed) || 0;
      return {
        accountId: owner.accountId,
        username: typeof result.username === 'string' ? result.username : '',
        uid: typeof result.uid === 'string' ? result.uid : owner.accountId,
        balance: Number(result.balance) || 0,
        remainingTraffic,
        actualCloudBytes: Math.floor(remainingTraffic / 2),
        limitedRemaining: Math.max(0, limitedLimit - limitedConsumed),
        permanentRemaining: Math.max(0, permLimit - permConsumed),
        expireAt: result.expireAt || null,
        isActive: Boolean(result.isActive)
      };
    }

    if (action === 'ssoTicket') {
      const ticket = typeof result.ticket === 'string' ? result.ticket.trim() : '';
      if (!SSO_TICKET_RE.test(ticket)) {
        throw makeError('CLOUD_SERVER_ERROR', '云下载一次性票据格式无效');
      }
      return {
        ok: true,
        accountId: owner.accountId,
        ticket,
        expiresIn: Math.max(5, Math.min(120, Number(result.expiresIn) || 30))
      };
    }

    if (action === 'projectRuns') {
      return {
        project: String(result.project || input.project || '').toUpperCase(),
        runs: Array.isArray(result.runs) ? result.runs.map(String) : [],
        cached: Boolean(result.cached)
      };
    }

    if (action === 'resolve') {
      return {
        resolvedType: typeof result.resolvedType === 'string' ? result.resolvedType : String(input.type),
        totalBytes: Number(result.totalBytes) || 0,
        files: Array.isArray(result.files) ? result.files.map(projectCloudFile).filter(Boolean) : []
      };
    }

    if (action === 'start') {
      return {
        taskId: typeof result.taskId === 'string' ? result.taskId : '',
        accessKey: typeof result.accessKey === 'string' ? result.accessKey : '',
        status: typeof result.status === 'string' ? result.status : 'pending'
      };
    }

    if (action === 'tasks') {
      return {
        tasks: Array.isArray(result.tasks) ? result.tasks.map(sanitizeTask).filter(Boolean) : []
      };
    }

    if (action === 'taskStatus') {
      return { task: sanitizeTask(result.task) };
    }

    if (action === 'refreshShare') {
      const link = typeof result.link === 'string' ? result.link : (typeof result.shareLink === 'string' ? result.shareLink : '');
      return { ok: true, link };
    }

    if (action === 'packages') {
      return {
        packages: Array.isArray(result.packages) ? result.packages.map(p => ({
          id: p.id,
          name: String(p.name || ''),
          price: Number(p.price) || 0,
          days: Number(p.days) || 0,
          trafficBytes: Number(p.trafficBytes) || 0,
          maxDevices: Number(p.maxDevices) || 2,
          permanent: Boolean(p.permanent)
        })) : []
      };
    }

    if (action === 'buyPackage') {
      let checkoutUrl = '';
      if (typeof result.checkoutUrl === 'string' && result.checkoutUrl) {
        try {
          const parsed = new URL(result.checkoutUrl);
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
            checkoutUrl = parsed.href;
          }
        } catch (_) {}
      }
      return {
        isBalancePay: Boolean(result.isBalancePay),
        orderId: typeof result.orderId === 'string' ? result.orderId : '',
        checkoutUrl,
        message: sanitizeText(result.message || '', tokenToRedact)
      };
    }

    return { ok: true };
  };
}

module.exports = { createLiteCloud };
