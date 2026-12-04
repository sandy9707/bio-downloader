// Pure UI contracts. Native snapshots remain the only transfer authority.
export const PAGE_SIZE = 50;
export const COMMANDS = Object.freeze({ pause: 'pause_transfer', resume: 'resume_transfer', cancel: 'cancel_transfer', retry: 'retry_transfer', authorize: 'authorize_transfer' });
export const STATES = Object.freeze({ preparing: '准备中', queued: '排队中', running: '正在下载', retrywaiting: '等待重试', paused: '已暂停', completed: '已完成', failed: '下载失败', cancelled: '已取消' });
export function httpUrl(value) {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u : null; } catch { return null; }
}
export function normalizeDirectUrl(value) {
  try {
    const u = new URL(value);
    if (u.username || u.password) return value;
    const host = u.hostname.toLowerCase();
    // ENA ftp.sra.ebi.ac.uk only serves HTTP (port 80); port 443 drops packets.
    if (host === 'ftp.sra.ebi.ac.uk' && !u.port && ['https:', 'ftp:'].includes(u.protocol)) {
      return `http://${u.hostname}${u.pathname}${u.search}`;
    }
    if (host === 'ftp.ncbi.nlm.nih.gov' && !u.port && u.protocol === 'ftp:') {
      return `https://${u.hostname}${u.pathname}${u.search}`;
    }
  } catch { /* fall through */ }
  return value;
}
export function probeErrorLabel(code, httpStatus = null) {
  const map = {
    timeout: '连接超时',
    transport: '网络连接失败',
    refused: httpStatus ? `源站拒绝 (HTTP ${httpStatus})` : '源站拒绝访问',
    challenge: '触发源站安全验证',
    authorizationRequired: '需要身份授权',
    unsupportedContent: '源站返回网页而非文件',
    unverifiedResponse: '响应头异常',
    redirectDenied: '跳转地址被拒绝',
    httpStatus: httpStatus === 404 ? '文件不存在 (HTTP 404)' : httpStatus ? `源站错误 (HTTP ${httpStatus})` : '源站返回错误',
    rangeIgnored: '源站不支持分段探测',
    invalidRange: '分段响应异常',
    sizeMismatch: '文件大小与元数据不一致',
    unsupportedProtocol: '协议不支持',
    accessNotPublic: '非公开访问数据',
    invalidRequest: '链接格式无效'
  };
  return map[code] || (httpStatus ? `HTTP ${httpStatus}` : code || '不可用');
}
export function sourceReason(access, source) {
  if (source?.systemProtocol && /^(ftp|sftp):\/\//.test(source.url)) return '';
  if (access !== 'public') return ({ controlled: '受控访问，请向数据提供方申请', withdrawn: '数据已撤回', unavailable: '数据不可用', unknown: '访问权限尚未确认' })[access] || '访问权限尚未确认';
  if (!source) return '没有来源';
  if (source.pending !== false) return '来源待确认，不能提交';
  if (source.available !== true) return '来源不可用';
  if (!httpUrl(source.url)) return '当前仅支持不含账号密码的 HTTP(S) 链接';
  return '';
}
export function safeComponent(value) {
  return typeof value === 'string' && value.length > 0 && !/[\x00-\x1f<>:"/\\|?*]/.test(value) && !/[. ]$/.test(value) && !['.', '..'].includes(value) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
}
export function absoluteDirectory(value) { return typeof value === 'string' && !/[\x00-\x1f]/.test(value) && (/^\//.test(value) || /^[a-z]:[\\/]/i.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)); }
export function settlementText(task) {
  if (task?.billing_exempt) return '官方组件 / 安装包 · 加速下载免扣流量';
  if (!task.settlement) return '';
  return task.settlement.confirmed ? '文件已完成，流量结算已确认' : '文件已完成，流量结算待核实';
}
export function submitRequest(draft, directory, folder = '', verifyMd5 = false, mode = 'direct') {
  if (!['direct', 'accelerated'].includes(mode)) throw new Error('请选择明确的下载方式');
  if (draft.sources[draft.sourceIndex]?.systemProtocol && mode!=='direct') throw Error('FTP/SFTP 请选择直连下载');
  const reason = sourceReason(draft.access, draft.sources[draft.sourceIndex]);
  if (reason) throw new Error(reason);
  if (!absoluteDirectory(directory)) throw new Error('请手动输入已存在的绝对下载目录');
  if (!safeComponent(draft.name)) throw new Error('本地文件名必须是安全的单个文件名，不能包含路径或保留字符');
  if (folder && !safeComponent(folder)) throw new Error('子文件夹必须是单个安全目录名');
  const md5 = verifyMd5 ? draft.md5 ?? null : null;
  if (md5 !== null && !/^[a-f0-9]{32}$/i.test(md5)) throw new Error('参考 MD5 格式无效');
  if (draft.size != null && (!Number.isSafeInteger(draft.size) || draft.size < 0)) throw new Error('文件大小不是有效的非负安全整数');
  return { url: draft.sources[draft.sourceIndex].url, directory, folder: folder || null, name: draft.name, size: draft.size ?? null, md5, network_mode: { mode } };
}
export function manifestDrafts(manifest, batch) {
  return (manifest.files || []).map((file, index) => {
    const sources = (file.sources || []).map(s => ({ sourceName: s.sourceName, url: s.url, protocol: s.protocol, pending: s.pending, available: s.available }));
    const available = sources.findIndex(s => !sourceReason(manifest.access, s));
    return { id: `${batch}:${index}`, access: manifest.access, accession: manifest.accession, run: file.run, filename: file.filename, name: file.filename, size: file.size ?? null, md5: file.md5 ?? null, sources, sourceIndex: Math.max(0, available), selected: available >= 0 };
  });
}
export function directDrafts(text, batch) {
  const lines = text.trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!lines.length || lines.length > 1000) throw new Error('请输入 1–1000 条 HTTP(S) 链接，每行一条');
  return lines.map((raw, index) => {
    const url = normalizeDirectUrl(raw);
    const parsed = httpUrl(url);
    if (!parsed) throw new Error(`第 ${index + 1} 行不是有效的无凭据 HTTP(S) 链接`);
    let name; try { name = decodeURIComponent(parsed.pathname.split('/').pop()); } catch { name = ''; }
    return { id: `${batch}:${index}`, access: 'public', accession: '直接链接', run: '', filename: name || 'download', name: name || 'download', size: null, md5: null, sources: [{ sourceName: '用户提供', url, protocol: parsed.protocol.slice(0, -1), available: true, pending: false }], sourceIndex: 0, selected: true };
  });
}
export const newQuery = () => ({ generation: 0, source: 'accession', input: '', busy: false, message: '', error: false, manifest: null });
export function queryReducer(state, action) {
  if (action.type === 'invalidate') return { ...state, generation: state.generation + 1, source: action.source ?? state.source, input: action.input ?? state.input, busy: false, message: action.message || '', error: false, manifest: null };
  if (action.type === 'start') return { ...state, generation: state.generation + 1, busy: true, message: '正在查询文件清单…', error: false, manifest: null };
  if (action.generation !== state.generation) return state;
  if (action.type === 'success') return { ...state, busy: false, manifest: action.manifest, message: action.message || '', error: false };
  if (action.type === 'failure') return { ...state, busy: false, message: action.message, error: true };
  return state;
}
export function removeSubmitted(drafts, ids) { const submitted = new Set(ids); return drafts.filter(d => !submitted.has(d.id)); }
export const newTransfers = () => ({ epoch: null, retired: new Set(), tasks: new Map(), buffered: [], syncing: false, syncGeneration: 0, ready: false, resync: false, pending: new Map(), selection: new Set(), error: '' });
export const safeUnsigned = value => Number.isSafeInteger(value) && value >= 0;
export function validSnapshot(s) {
  if (!s || typeof s.process_epoch !== 'string' || !s.process_epoch || !s.key || typeof s.key.id !== 'string' || !s.key.id || !safeUnsigned(s.key.generation) || !safeUnsigned(s.sequence) || !Object.hasOwn(STATES, s.state)) return false;
  for (const key of ['bytes', 'received_bytes', 'attempt']) if (!safeUnsigned(s[key])) return false;
  for (const key of ['total', 'store_revision']) if (s[key] !== null && !safeUnsigned(s[key])) return false;
  if (!Number.isFinite(s.bytes_per_second) || s.bytes_per_second < 0) return false;
  if (s.retry) {
    const b = s.retry.budget, r = s.retry.reservation;
    if (!b || ['attempts','max_attempts','waited_ms','max_wait_ms'].some(k => !safeUnsigned(b[k]))) return false;
    if (r && (typeof r.reservation_id !== 'string' || !safeUnsigned(r.delay_ms) || !Number.isSafeInteger(r.not_before_unix_ms))) return false;
  }
  return true;
}
const snapshotFailure = state => ({ ...state, syncing:false, ready:false, confidenceLost:true, resync:false, error:'任务快照无效或数值超出安全精度范围；已禁用控制，请更新原生接口后重新启动界面' });
function mergeOne(state, snapshot) {
  if (state.forgotten?.get(snapshot.key.id) >= snapshot.key.generation) return state;
  const prior = state.tasks.get(snapshot.key.id);
  if (prior && (snapshot.key.generation < prior.key.generation || (snapshot.key.generation === prior.key.generation && snapshot.sequence <= prior.sequence))) return state;
  const tasks = new Map(state.tasks); tasks.set(snapshot.key.id, snapshot);
  const pending = new Map(state.pending), selection = new Set(state.selection);
  if (prior && snapshot.key.generation > prior.key.generation) { pending.delete(snapshot.key.id); selection.delete(snapshot.key.id); }
  return { ...state, tasks, pending, selection };
}
export function transferReducer(state, action) {
  if (action.type === 'history-forgotten' && state.epoch === action.epoch) {
    const tasks = new Map(state.tasks), forgotten = new Map(state.forgotten);
    for (const key of action.keys) {
      forgotten.set(key.id, Math.max(key.generation, forgotten.get(key.id) ?? 0));
      if (tasks.get(key.id)?.key.generation === key.generation) tasks.delete(key.id);
    }
    return { ...state, tasks, forgotten };
  }
  if (action.type === 'sync-start') return { ...state, syncing: true, ready: false, syncGeneration: state.syncGeneration + 1, resync: false, error: '' };
  if (action.type === 'sync-failure') return action.generation === state.syncGeneration ? { ...state, syncing: false, ready: false, confidenceLost:true, error: action.message } : state;
  if (action.type === 'sync-success') {
    if (action.generation !== state.syncGeneration) return state;
    const envelope = action.envelope;
    const hasEnvelope = envelope !== undefined;
    if (hasEnvelope && (!envelope || typeof envelope.process_epoch !== 'string' || !envelope.process_epoch || !Array.isArray(envelope.tasks))) return snapshotFailure(state);
    const list = hasEnvelope ? envelope.tasks : action.snapshots;
    if (!Array.isArray(list) || list.some(s => !validSnapshot(s))) return snapshotFailure(state);
    // Legacy empty arrays carry no process identity and must never restore confidence.
    if (!hasEnvelope && !list.length) return { ...state, syncing:false, ready:false, confidenceLost:true, error:'连接身份尚未重新确认，旧版空列表不能恢复控制；请重新启动界面或更新原生接口' };
    const epochs = [...new Set(list.map(s => s.process_epoch))];
    const epoch = hasEnvelope ? envelope.process_epoch : epochs[0];
    if (epochs.some(e => e !== epoch) || state.retired.has(epoch)) return { ...state, syncing: false, ready: false, confidenceLost:true, error: '快照进程身份冲突，请重新同步' };
    let next = state;
    if (epoch && epoch !== state.epoch) {
      const retired = new Set(state.retired); if (state.epoch) retired.add(state.epoch);
      next = { ...state, epoch, retired, forgotten:new Map(), tasks: new Map(), pending: new Map(), selection: new Set() };
    }
    const unresolved = state.buffered.filter(s => s.process_epoch !== epoch && !next.retired.has(s.process_epoch));
    for (const s of [...list, ...state.buffered]) if (s.process_epoch === epoch) next = mergeOne(next, s);
    return { ...next, buffered: unresolved, syncing: false, confidenceLost:unresolved.length > 0, ready: unresolved.length === 0, resync: false, error: unresolved.length ? '列表无法确认新进程，控制已禁用；若同步仍无有效任务，请重新启动界面' : '' };
  }
  if (action.type === 'snapshot') {
    const s = action.snapshot;
    if (!validSnapshot(s)) return snapshotFailure(state);
    if (state.retired.has(s.process_epoch)) return state;
    if (s.process_epoch === state.epoch) return mergeOne(state, s);
    return { ...state, buffered: [...state.buffered, s], ready: false, resync: !state.syncing };
  }
  if (action.type === 'op-start') {
    const task = state.tasks.get(action.id);
    if (!state.ready || state.pending.has(action.id) || !task) return state;
    const pending = new Map(state.pending); pending.set(action.id, { epoch: state.epoch, generation: task.key.generation, opId: action.opId });
    return { ...state, pending };
  }
  if (action.type === 'op-end') {
    const current = state.pending.get(action.id);
    if (!current || current.epoch !== action.epoch || current.generation !== action.generation || current.opId !== action.opId) return state;
    const pending = new Map(state.pending); pending.delete(action.id); return { ...state, pending };
  }
  return state;
}
export function controlReason(task, action, { connected = true, ready = true, fault = false, busy = false, hasRequest = false } = {}) {
  if (!connected) return '原生运行时未连接';
  if (!ready) return '任务状态正在同步或同步失败';
  if (fault || task.persistence_fault) return '任务状态写入失败，请先恢复保存';
  if (busy) return '此任务操作尚未返回';
  const active = ['preparing', 'queued', 'running', 'retrywaiting', 'paused'];
  if (action === 'authorize') return !['paused', 'failed', 'cancelled'].includes(task.state) ? '当前状态不支持重供来源' : !task.needs_authorization ? '无需重新授权' : '';
  if (action === 'pause') return active.includes(task.state) && task.state !== 'paused' && task.control !== 'pause' ? '' : task.control === 'pause' ? '正在暂停中' : '此状态不能暂停';
  if (action === 'cancel') return active.includes(task.state) ? '' : '任务已结束';
  if (task.needs_authorization) return '需重新提供原下载来源；登录不能解除此状态';
  if (action === 'resume') {
    if (task.state !== 'paused') return '只有暂停任务可以恢复';
    if (task.retry?.last_failure === 'wait_budget' && !task.retry?.reservation) return '等待时间超过自动重试预算，当前恢复操作不可用';
    return '';
  }
  if (action === 'retry') {
    if (!['failed', 'cancelled'].includes(task.state)) return '仅失败或取消的任务可以重试';
    const b = task.retry?.budget;
    if (b && (b.attempts >= b.max_attempts || b.waited_ms >= b.max_wait_ms)) return '重试预算已耗尽';
    return '';
  }
  return '未知操作';
}
export function retryText(task, now = Date.now()) {
  const retry = task.retry;
  if (!retry) return '';
  const b = retry.budget;
  const budget = b ? `重试 ${b.attempts}/${b.max_attempts} · 已等待 ${Math.round(b.waited_ms / 1000)}/${Math.round(b.max_wait_ms / 1000)} 秒` : '';
  const r = retry.reservation;
  let detail = '';
  if (r?.status === 'suspended') detail = `恢复后重新等待 ${Math.ceil(r.delay_ms / 1000)} 秒`;
  else if (task.state === 'retrywaiting' && r) detail = r.not_before_unix_ms > now ? `${Math.ceil((r.not_before_unix_ms - now) / 1000)} 秒后等待调度` : '等待调度';
  if (retry.last_failure === 'wait_budget' && !r) detail = '等待时间超过自动重试预算，当前恢复操作不可用';
  return [detail, budget, retry.last_failure && `原因：${retry.last_failure}`].filter(Boolean).join('；');
}
export const ACCOUNT_FIELDS = Object.freeze({ login: ['username', 'password'], register: ['username', 'password', 'email', 'inviteCode'], info: [], redeem: ['code'], requestEmailBindCode: ['email'], confirmEmailBind: ['email', 'code'], requestPasswordReset: ['email'], confirmPasswordReset: ['email', 'code', 'newPassword'], checkin: [], orders: [], devices: [], loginLog: [], resetToken: [], inviteCopy: [] });
export function accountAction(action, fields = {}) {
  if (!Object.hasOwn(ACCOUNT_FIELDS, action)) throw new Error('此账号操作未接入');
  const result = { action };
  for (const key of ACCOUNT_FIELDS[action]) { const value = fields[key]; if (['email', 'inviteCode'].includes(key) && action === 'register' && !value) { result[key] = null; continue; } if (typeof value !== 'string' || !value) throw new Error('请填写完整账号信息'); result[key] = value; }
  return { action: result };
}
export function accountSucceeded(response) { return response?.success === true; }
// Only explicit bridge failures affect connection confidence; HTTP/business failures do not.
export function uncertainBridgeError(error) { return /\b(?:ipc|bridge|webview|channel closed|runtime unavailable|connection lost)\b|原生运行时.*(?:断开|不可用|未连接)/i.test(String(error)); }
export function createAccountQueue(invoke) {
  let tail = Promise.resolve(), sessionUnknown = false;
  const queue = operation => { const result = tail.then(operation); tail = result.catch(() => {}); return result; };
  return {
    get sessionUnknown() { return sessionUnknown; },
    action(args) {
      if (sessionUnknown) return Promise.reject(new Error('账号会话状态未知，请先再次显式退出成功'));
      return queue(async () => {
        if (sessionUnknown) throw new Error('账号会话状态未知，请先再次显式退出成功');
        try { return await invoke('account_action', args); }
        catch (error) { if (uncertainBridgeError(error)) sessionUnknown = true; throw error; }
      });
    },
    logout() { return queue(async () => { try { await invoke('account_logout', {}); sessionUnknown = false; } catch (error) { sessionUnknown = true; throw error; } }); }
  };
}
export const newAccount = () => ({ generation: 0, busy: false, user: null, result: null, message: '', error: false });
export function accountReducer(state, action) {
  if (action.type === 'start') return { ...state, generation: state.generation + 1, busy: true, user: action.clear ? null : state.user, result: null, message: '正在请求账号服务…', error: false };
  if (action.type === 'logout') return { ...newAccount(), generation: state.generation + 1, busy: true, message: '正在退出…' };
  if (action.generation !== state.generation) return state;
  if (action.type === 'success') return { ...state, busy: false, user: action.user === undefined ? state.user : action.user, result: action.result ?? null, message: action.message || '操作成功', error: false };
  if (action.type === 'failure') return { ...state, busy: false, message: action.message, error: true };
  return state;
}
export function formatBytes(value) { if (value == null || !Number.isFinite(value)) return '大小未知'; if (value < 0 || value > Number.MAX_SAFE_INTEGER) return '超出安全精度范围'; if (value === 0) return '0 B'; const i = Math.min(4, Math.max(0, Math.floor(Math.log(value) / Math.log(1024)))); return `${(value / 1024 ** i).toFixed(i ? 2 : 0)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][i]}`; }
export function progress(task) { return task.total > 0 ? Math.max(0, Math.min(100, task.bytes / task.total * 100)) : null; }
export function destinationKey(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  const unc = /^(?:\\\\|\/\/)/.test(s);
  const leading = !unc && (s.startsWith('/') || s.startsWith('\\'));
  const body = s.replace(/^[\\/]+/, '').replace(/[\\/]+/g, '/');
  const raw = unc ? `//${body}` : (leading ? `/${body}` : body);
  const trimmed = raw.length > 1 && !(raw.length === 3 && raw[1] === ':') ? raw.replace(/\/+$/, '') : raw;
  return /^[a-z]:/i.test(trimmed) || trimmed.startsWith('//') ? trimmed.toLowerCase() : trimmed;
}
export function requestDestination(request) {
  const dir = String(request?.directory || '').trim().replace(/[\\/]+$/, '');
  const parts = [dir];
  if (request?.folder) parts.push(String(request.folder).trim());
  if (request?.name) parts.push(String(request.name).trim());
  const sep = /^[a-z]:/i.test(dir) || /^\\\\/.test(dir) ? '\\' : '/';
  return parts.filter(Boolean).join(sep);
}
export function findActiveDestinationConflict(tasks, request) {
  const target = destinationKey(requestDestination(request));
  if (!target || !tasks) return null;
  const list = tasks instanceof Map ? tasks.values() : tasks;
  for (const task of list) {
    if (!task || ['completed', 'failed', 'cancelled'].includes(task.state)) continue;
    if (destinationKey(task.destination) === target) return task;
  }
  return null;
}
