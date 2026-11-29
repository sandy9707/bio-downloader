'use strict';

const plans = new Set(['month', 'quarter', 'year', 'permanent']);
const methods = new Set(['wxpay', 'alipay']);
const orderId = /^LITE_[a-f0-9]{32}$/;
const sessionId = /^[A-Za-z0-9_-]{1,96}$/;
const statuses = new Set(['pending', 'paid', 'expired', 'closed', 'failed']);
const invalid = () => Object.assign(Error('订单数据无效'), {code:'STORE_INVALID'});

function createLiteStore(base, request) {
  return async function perform(owner, input = {}) {
    if (!owner) throw Object.assign(Error('请先登录'), {code:'LOGIN_REQUIRED'});
    const {action, id, plan, payType, requestId, previousSessionId} = input;
    // A stale dialog must not place a payable order on the newly signed-in account.
    if (input.expectedAccountId !== undefined && input.expectedAccountId !== owner.accountId) {
      throw Object.assign(Error('账号已切换'), {code:'IDENTITY_SESSION_CHANGED'});
    }
    let path, method = 'GET', data;
    if (action === 'plans') path = '/api/lite/plans';
    else if (action === 'create' && plans.has(plan) && methods.has(payType) && /^[a-f0-9-]{36}$/i.test(requestId) && (!previousSessionId || sessionId.test(previousSessionId))) {
      path = '/api/lite/checkout'; method = 'POST'; data = {plan, payType, requestId, ...(previousSessionId ? {previousSessionId} : {})};
    } else if (typeof id === 'string' && sessionId.test(id) && ['query', 'close'].includes(action)) {
      path = '/api/lite/checkout/' + id + (action === 'close' ? '/close' : '');
      if (action === 'close') method = 'POST';
    } else throw invalid();
    let result;
    try {
      const response = await request({url:new URL(path, base).href, method, data,
        headers:{Authorization:'Bearer ' + owner.token, 'X-Lite-Account-Id':owner.accountId}});
      result = typeof response.data === 'string' ? JSON.parse(response.data) : response.data;
    } catch (error) {
      const status = error?.response?.status;
      throw Object.assign(Error('订单请求失败'), {code:status === 401 ? 'LOGIN_REQUIRED' : status === 404 ? 'ORDER_NOT_FOUND' : status === 409 ? 'ORDER_CONFLICT' : 'STORE_UNAVAILABLE'});
    }
    if (result?.success !== true) throw invalid();
    if (action === 'plans') {
      if (!Array.isArray(result.plans)) throw invalid();
      const rows = result.plans.map(({plan, amountCents, originalPriceCents}) => {
        if (!plans.has(plan) || !Number.isSafeInteger(amountCents) || amountCents <= 0) throw invalid();
        if (plan === 'month' && result.firstMonthlyPurchaseAvailable === true) {
          if (Number.isSafeInteger(originalPriceCents) && originalPriceCents > amountCents) return {plan, amountCents, originalPriceCents};
        }
        return {plan, amountCents};
      });
      if (new Set(rows.map(r=>r.plan)).size !== 4 || rows.length !== 4) throw invalid();
      return {accountId:owner.accountId, plans:rows};
    }
    if (!orderId.test(result.orderId) || !sessionId.test(result.sessionId) || (id && id !== result.sessionId) || !plans.has(result.plan) ||
      (plan && result.plan !== plan) || !methods.has(result.payType) || (payType && result.payType !== payType) || !statuses.has(result.status) ||
      !Number.isSafeInteger(result.amountCents) || result.amountCents <= 0) throw invalid();
    const record = {accountId:owner.accountId, orderId:result.orderId, sessionId:result.sessionId, plan:result.plan, payType:result.payType, amountCents:result.amountCents, status:result.status};
    if (result.status === 'closed' && result.purchaseBlocked === 'permanent') record.purchaseBlocked = 'permanent';
    if (result.status === 'pending') {
      const url = new URL(result.checkoutUrl);
      if (url.origin !== 'https://zpayz.cn' || url.pathname !== '/submit.php' || url.username || url.password || url.hash || url.searchParams.get('out_trade_no') !== record.orderId || url.searchParams.get('type') !== record.payType || Math.round(Number(url.searchParams.get('money'))*100) !== record.amountCents) throw invalid();
      record.checkoutUrl = url.href;
    }
    if (typeof result.expiresAt === 'string' && Number.isFinite(Date.parse(result.expiresAt))) record.expiresAt = result.expiresAt;
    return record;
  };
}
module.exports = {createLiteStore};
