'use strict';
const { validateLiteEntitlement } = require('./lite-entitlement');

// Main-process construction only: endpoint/request are trusted host configuration,
// never renderer settings. No default URL, automatic wiring, or backend discovery.
// Local contract: GET the exact configured endpoint, Authorization: Bearer <token>,
// X-Lite-Account-Id: <stable login UID>. No query parameters or request body.
// The authority must implement this Lite-only response contract separately from Pro.
function createLiteEntitlementAdapter({ endpoint, request, timeoutMs = 10000, maxResponseBytes = 65536, allowLoopbackHttpForTests = false, pioneer = false, redeem = false } = {}) {
  const failure = (code = 'MEMBERSHIP_UNAVAILABLE', status) => Object.assign(
    Error(code === 'MEMBERSHIP_REJECTED' ? '权益认证被拒绝' : '权益服务暂不可用'),
    { code, ...(([401, 403].includes(status) || (redeem && [400,404,409,429].includes(status))) ? { status } : {}) }
  );
  let url;
  try {
    if (typeof endpoint !== 'string' || endpoint.trim() !== endpoint || /[\x00-\x20\x7f]/.test(endpoint)) throw failure();
    url = new URL(endpoint);
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(allowLoopbackHttpForTests === true && loopback && url.protocol === 'http:')) throw failure();
    // Also reject empty ?/# delimiters; credentials must never be part of a URL.
    if (url.username || url.password || /^[a-z]+:\/\/[^/]*@/i.test(endpoint) || /[?#]/.test(endpoint) || url.search || url.hash) throw failure();
    const path = decodeURIComponent(url.pathname).replace(/\/+$/, '').toLowerCase();
    if (path === '/api/user/info') throw failure(); // legacy read has write side effects
    if (typeof request !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000 || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 65536) throw failure();
  } catch (_) { throw failure('MEMBERSHIP_CONFIG_INVALID'); }
  const fixedEndpoint = url.href;
  const fields = ['accountId', 'product', 'status', 'serverNow', 'expiresAt', 'revision', 'validForMs'];
  async function fetchEntitlement({ accountId, token, signal, code } = {}) {
    // Printable ASCII headers only: reject CRLF, controls, non-ASCII, surrounding
    // whitespace and oversized values before calling even an injected transport.
    const header = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value);
    const anonymous = pioneer && accountId === null && token === null;
    if (!anonymous && (!header(accountId, 256) || !header(token, 8192))) throw failure('MEMBERSHIP_INPUT_INVALID');
    if (signal && (!(signal instanceof AbortSignal))) throw failure('MEMBERSHIP_INPUT_INVALID');
    if (signal?.aborted) throw failure('MEMBERSHIP_ABORTED');
    const controller = new AbortController();
    let timer, onAbort;
    const started = performance.now();
    const checkDeadline = () => {
      if (signal?.aborted || controller.signal.aborted) throw failure('MEMBERSHIP_ABORTED');
      if (performance.now() - started >= timeoutMs) throw failure('MEMBERSHIP_TIMEOUT');
    };
    try {
      const stopped = new Promise((_, reject) => {
        onAbort = () => { reject(failure('MEMBERSHIP_ABORTED')); controller.abort(); };
        signal?.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => { reject(failure('MEMBERSHIP_TIMEOUT')); controller.abort(); }, timeoutMs);
      });
      // Axios-compatible injected request. Its redirect policy MUST honor these
      // settings before making a next hop (not merely return its final response).
      // proxy:false prevents environment/system proxy forwarding of credentials.
      // Independent race/byte checks below also bound non-cooperating test doubles.
      const response = await Promise.race([Promise.resolve().then(() => {
        if (controller.signal.aborted) throw failure('MEMBERSHIP_ABORTED');
        return request({
          url: fixedEndpoint, method: redeem ? 'POST' : 'GET', ...(redeem ? {data:{code}} : {}),
          headers: { ...(!anonymous ? {Authorization: `Bearer ${token}`, 'X-Lite-Account-Id': accountId} : {}), Accept: 'application/json' },
          signal: controller.signal, timeout: timeoutMs, maxRedirects: 0,
          beforeRedirect: () => { throw failure(); }, proxy: false,
          maxContentLength: maxResponseBytes, maxBodyLength: redeem ? 256 : 0,
          responseType: 'text', transformResponse: [data => data],
          validateStatus: status => status >= 200 && status < 300
        });
      }), stopped]);
      checkDeadline();
      if (!Number.isInteger(response?.status) || response.status < 200 || response.status >= 300) throw failure('MEMBERSHIP_UNAVAILABLE', response?.status);
      let data = response.data;
      if (Buffer.isBuffer(data) || ArrayBuffer.isView(data)) {
        if (data.byteLength > maxResponseBytes) throw failure();
        data = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
      }
      if (typeof data === 'string') {
        if (Buffer.byteLength(data, 'utf8') > maxResponseBytes) throw failure();
        data = JSON.parse(data);
      } else {
        // An injected axios-like transport may have already parsed JSON.
        const serialized = JSON.stringify(data);
        if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > maxResponseBytes) throw failure();
        data = JSON.parse(serialized);
      }
      if (!data || typeof data !== 'object' || Array.isArray(data) || (data.success !== undefined && data.success !== true) || (data.ok !== undefined && data.ok !== true) || data.error || (data.code !== undefined && ![0, 200].includes(data.code))) throw failure();
      if (redeem) {
        if (data.success!==true || data.product!=='lite' || data.accountId!==accountId || !['month','quarter','year'].includes(data.plan) || typeof data.alreadyRedeemed!=='boolean') throw failure();
        return {success:true,plan:data.plan,alreadyRedeemed:data.alreadyRedeemed};
      }
      if (pioneer) {
        const parsed = require('../../shared/lite-pioneer').parse(data,accountId);
        if (!parsed) throw failure();
        return parsed;
      }
      const copy = Object.fromEntries(fields.map(key => [key, data[key]]));
      const validated = validateLiteEntitlement(copy, { accountId, elapsedMs: performance.now() - started });
      if (!validated.allowed && validated.code !== 'MEMBERSHIP_EXPIRED') throw failure();
      // Session needs original entitlement fields, NOT an authorization-result object.
      checkDeadline();
      return copy;
    } catch (error) {
      const status = error?.response?.status ?? error?.status;
      if ((redeem && [400,404,409,429].includes(status)) || status === 401 || status === 403) throw failure('MEMBERSHIP_REJECTED', status);
      if (error?.code === 'MEMBERSHIP_TIMEOUT' || error?.code === 'MEMBERSHIP_ABORTED') { controller.abort(); throw failure(error.code); }
      // Never forward axios text/config/body/cause, authority URL or abort reason.
      throw failure();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  return Object.freeze({ fetchEntitlement });
}
module.exports = { createLiteEntitlementAdapter };
