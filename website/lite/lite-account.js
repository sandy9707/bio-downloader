'use strict';
const field = id => document.getElementById(id);
const storageKey = 'biodl-lite-web-session-v1';
let identity;
let sending = false;
function switchAuth() { field('authMessage').textContent = ''; }
async function request(url, options = {}) {
  const response = await fetch(url, { ...options, cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    if (url === '/api/lite/orders' && response.status === 409) {
      const reason = await response.json().catch(() => null);
      if (reason?.code === 'ALREADY_PERMANENT') throw Object.assign(new Error('已是永久会员，所有套餐均不可重复购买。'), {code:reason.code});
    }
    throw new Error(response.status === 401 || response.status === 403 ? '身份验证失败，请检查账号或重新登录。' : '服务暂时不可用，请稍后重试。');
  }
  const body = await response.json();
  if (body.success === false || body.error) throw new Error('请求未成功，请检查输入后重试。');
  return body;
}
let entitlementFlight;
function refreshEntitlement(beforePurchase = false) {
  const owner = identity, status = field('entitlement');
  if (!owner?.accountId) {
    if (owner) status.textContent = '服务未返回账号标识，暂时无法查询 Lite 权益。';
    return Promise.resolve(null);
  }
  // Display refreshes can share a request. Submission needs a lookup started after this click.
  if (entitlementFlight?.owner === owner) {
    if (beforePurchase !== true) return entitlementFlight.promise;
    return entitlementFlight.promise.then(() => identity === owner ? refreshEntitlement(true) : null);
  }
  window.dispatchEvent(new Event('lite-pioneer-refresh'));
  status.textContent = '正在查询…';
  const flight = {owner};
  flight.promise = request('/api/lite/entitlement', {headers:{Authorization:'Bearer ' + owner.token, 'X-Lite-Account-Id':String(owner.accountId)}})
    .then(record => {
      if (identity !== owner) return null;
      const labels = {trial:'试用中', active:'会员有效', expired:'未开通或已到期', permanent:'永久会员'};
      if (record.product !== 'lite' || record.accountId !== String(owner.accountId) || !Object.hasOwn(labels,record.status) ||
          (record.status === 'permanent' && record.expiresAt !== null)) throw Error('权益响应无法核对。');
      status.textContent = labels[record.status] + (record.expiresAt && Number.isFinite(Date.parse(record.expiresAt)) ? ' · 到期时间 ' + new Date(record.expiresAt).toLocaleString('zh-CN') : '');
      return record;
    }).catch(error => {
      if (identity === owner) status.textContent = error.message || '暂时无法查询权益。';
      return null;
    }).finally(() => { if (entitlementFlight === flight) entitlementFlight = null; });
  entitlementFlight = flight;
  return flight.promise;
}
function formatBytesGB(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0.00 GB';
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

async function refreshSharedAccountInfo() {
  const owner = identity;
  if (!owner?.token) return;
  try {
    const info = await request('/api/user/info?token=' + encodeURIComponent(owner.token));
    if (identity !== owner) return;
    const limit = Number(info.trafficLimit) || 0;
    const used = Number(info.trafficConsumed) || 0;
    const remain = Math.max(0, limit - used);
    if (field('sharedUid')) field('sharedUid').textContent = info.uid || owner.accountId || '—';
    if (field('sharedBalance')) field('sharedBalance').textContent = '¥' + (Number(info.balance) || 0).toFixed(2);
    if (field('sharedTrafficRemain')) field('sharedTrafficRemain').textContent = formatBytesGB(remain);
    if (field('sharedTrafficUsed')) field('sharedTrafficUsed').textContent = formatBytesGB(used);
    if (field('cloudQuotaText')) field('cloudQuotaText').textContent = `${formatBytesGB(remain / 2)}（按 2× 计费，当前剩余流量 ${formatBytesGB(remain)}）`;
    const code = info.inviteCode || '';
    if (field('sharedInviteCode')) field('sharedInviteCode').textContent = code || '—';
    if (field('sharedInviteLink')) field('sharedInviteLink').textContent = code ? `https://biodown.ye.aimeals.cn/downloads/lite/user.html?invite=${encodeURIComponent(code)}` : '—';
  } catch {
    // keep existing display on transient error
  }
}

function display() {
  field('authView').hidden = !!identity;
  field('appView').hidden = !identity;
  if (identity) {
    field('accountName').textContent = identity.username;
    refreshEntitlement();
    refreshSharedAccountInfo();
  }
  window.dispatchEvent(new Event('lite-account-changed'));
}
async function authenticate(register) {
  if (sending) return;
  const username = field(register ? 'regUsername' : 'loginUsername').value.trim();
  const secret = field(register ? 'regPassword' : 'loginPassword');
  if (!username || !secret.value || (register && secret.value.length < 6)) { field('authMessage').textContent = '请填写用户名和密码，注册密码至少六位。'; return; }
  sending = true;
  field('authMessage').textContent = register ? '正在注册…' : '正在登录…';
  try {
    const data = { username, password: secret.value, source: 'web' };
    if (register) data.inviteCode = field('regInvite').value.trim();
    const result = await request(register ? '/api/auth/register' : '/api/auth/login', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)});
    if (!result.token && !register) throw new Error('登录服务未返回会话。');
    if (register && (!result.token || !(result.accountId || result.uid))) {
      secret.value = ''; window.jQuery('#authTabs a[href="#login-pane"]').tab('show'); field('loginUsername').value = username; field('authMessage').textContent = '注册成功，请登录后查看 Lite 权益。'; return;
    }
    identity = {username, token:result.token, accountId:result.accountId || result.uid};
    sessionStorage.setItem(storageKey, JSON.stringify(identity)); secret.value = ''; field('authMessage').textContent = ''; display();
  } catch (error) { field('authMessage').textContent = error.message; }
  finally { sending = false; }
}
function doLogin() { return authenticate(false); }
function doRegister() { return authenticate(true); }
field('logoutButton').onclick = () => { sessionStorage.removeItem(storageKey); identity = null; field('accountName').textContent = ''; field('entitlement').textContent = ''; display(); };
field('refreshButton').onclick = () => { refreshEntitlement(); refreshSharedAccountInfo(); };

let selectedRechargeAmt = 10;
document.getElementById('rechargeOptions')?.addEventListener('click', e => {
  const opt = e.target.closest('.recharge-opt');
  if (!opt) return;
  for (const el of document.querySelectorAll('#rechargeOptions .recharge-opt')) el.classList.remove('selected');
  opt.classList.add('selected');
  selectedRechargeAmt = Number(opt.dataset.amt) || 10;
});

field('rechargeBtn') && (field('rechargeBtn').onclick = async () => {
  if (!identity?.token) return;
  const st = field('rechargeState');
  st.textContent = '正在生成充值订单…';
  try {
    const payType = field('rechargeChannel')?.value || 'alipay';
    const data = await request('/api/balance/recharge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: identity.token, amount: selectedRechargeAmt, payType })
    });
    if (data.checkoutUrl) {
      st.innerHTML = `订单已生成（${data.orderId}），<a href="${data.checkoutUrl}" target="_blank" rel="noopener noreferrer">点击前往支付</a>`;
      window.open(data.checkoutUrl, '_blank', 'noopener,noreferrer');
    } else {
      st.textContent = '订单生成成功，请刷新余额。';
    }
  } catch (err) {
    st.textContent = '充值下单失败：' + (err.message || '请稍后重试');
  }
});

field('copyInviteBtn') && (field('copyInviteBtn').onclick = async () => {
  const link = field('sharedInviteLink')?.textContent || '';
  if (!link || link === '—') return;
  try {
    await navigator.clipboard.writeText(link);
    field('copyInviteBtn').textContent = '已复制';
    setTimeout(() => { if (field('copyInviteBtn')) field('copyInviteBtn').textContent = '复制邀请链接'; }, 1500);
  } catch {}
});

try {
  const inv = new URLSearchParams(location.search).get('invite');
  if (inv && field('regInvite')) field('regInvite').value = inv;
} catch {}
for (const id of ['loginPassword','regPassword']) field(id).onkeydown = event => { if (event.key === 'Enter') authenticate(id === 'regPassword'); };
try { identity = JSON.parse(sessionStorage.getItem(storageKey)); if (!identity?.token || !identity?.username) identity = null; } catch { identity = null; }
display();
