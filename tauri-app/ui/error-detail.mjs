// Display-only protocol. Never contributes to snapshot acceptance or controls.
import { retryText } from './state.mjs';
const labels = Object.freeze({
  tls:'TLS连接失败', timeout:'网络操作超时', unexpected_eof:'网络响应意外结束',
  connection_refused:'连接被拒绝', connection_reset:'连接被重置', connection_aborted:'连接中止', broken_pipe:'连接写入中断',
  transport_unknown:'网络传输失败（原因未明确）', http_status:'HTTP状态', size_mismatch:'响应大小不匹配', md5_mismatch:'参考MD5不匹配',
  resume_rejected:'安全续传检查未通过', destination_exists:'目标已存在，未覆盖', destination_busy:'目标被其他传输占用',
  journal_invalid:'传输记录无效', invalid_request:'传输请求无效', filesystem:'文件系统操作失败'
});
const codes = Object.freeze({
  tls_certificate_validation:['tls','证书校验失败'], tls_no_peer_certificate:['tls','对端未提供证书'],
  tls_peer_alert:['tls','收到对端TLS警报'], tls_peer_incompatible:['tls','TLS兼容性问题'],
  tls_peer_misbehaved:['tls','TLS协议交互异常'], tls_other:['tls','其他TLS错误'],
  io_timeout:['timeout',''], io_unexpected_eof:['unexpected_eof',''], io_connection_refused:['connection_refused',''],
  io_connection_reset:['connection_reset',''], io_connection_aborted:['connection_aborted',''], io_broken_pipe:['broken_pipe','']
});
const keys = ['version','category','http_status','transport_code'];
export function decodeErrorDetail(value) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return null;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || keys.some(key => !own.includes(key))) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (keys.some(key => !Object.hasOwn(descriptors[key], 'value'))) return null;
  const { version, category, http_status, transport_code } = value;
  if (version !== 1 || typeof category !== 'string' || !Object.hasOwn(labels, category)) return null;
  if (category === 'http_status' ? !Number.isInteger(http_status) || http_status < 100 || http_status > 599 : http_status !== null) return null;
  if (transport_code !== null && (typeof transport_code !== 'string' || !Object.hasOwn(codes, transport_code) || codes[transport_code][0] !== category)) return null;
  return { version:1, category, http_status, transport_code };
}
export function errorDetailText(value) {
  const detail = decodeErrorDetail(value);
  if (!detail) return '';
  if (detail.category === 'http_status') {
    const suffix = {401:'认证未通过',403:'请求被拒绝',429:'请求受到限流'}[detail.http_status];
    return `HTTP状态：${detail.http_status}${suffix ? `（${suffix}）` : ''}`;
  }
  const sub = detail.transport_code === null ? '' : codes[detail.transport_code][1];
  return labels[detail.category] + (sub ? `：${sub}` : '');
}
function knownReason(task) {
  // Host emits continue/pause/cancel; missing control is compatibility-only.
  // This gates diagnostic display, never authorization or task controls.
  if (!task || !['failed','retrywaiting'].includes(task.state) || ('control' in task && task.control !== 'continue')) return '';
  return errorDetailText(task.error_detail);
}
const phases = Object.freeze({
  waiting_data:'等待文件数据', receiving:'正在接收文件数据',
  staging_waiting:'等待外置盘顺序搬运队列',
  staging_copying:'正在顺序搬运至目标盘',
  connect_timeout:'连接阶段超时（可能包含握手）',
  request_timeout:'等待服务器响应或数据超时',
  interrupted:'下载中断，可查看任务后重试'
});
export function taskPhaseText(task) {
  if (!task || ('control' in task && task.control !== 'continue')) return '';
  const phase = task.transfer_phase;
  if (typeof phase !== 'string' || !Object.hasOwn(phases, phase)) return '';
  const active = ['waiting_data','receiving','staging_waiting','staging_copying'].includes(phase);
  return (active ? task.state === 'running' : ['failed','retrywaiting'].includes(task.state)) ? phases[phase] : '';
}
export function taskErrorText(task) {
  return (['failed','retrywaiting'].includes(task?.state) ? taskPhaseText(task) : '') || knownReason(task) || task?.error || '';
}
export function taskRetryText(task, now = Date.now()) {
  const original = retryText(task, now), reason = knownReason(task);
  // Do not recreate last_failure, budget, reservation or countdown semantics.
  return !original || !reason || original.includes(reason) ? original : `${original}；已知诊断：${reason}`;
}
