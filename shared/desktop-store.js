'use strict';
window.addEventListener('DOMContentLoaded', () => {
  const el = name => document.getElementById('store' + name);
  const dialog = el('Checkout');
  if (!dialog) return;
  const api = window.api;
  const names = {month:'月会员', quarter:'季会员', year:'年会员', permanent:'永久会员'};
  const channels = {wxpay:'微信', alipay:'支付宝'};
  const money = cents => '¥' + (cents / 100).toFixed(2).replace(/\.00$/, '');
  const msg = error => String(error?.message || error || '连接超时，请重试');
  const tab = document.getElementById('store-tab');
  let epoch = 0, owner = '', selected = '', record, timer, pending = false, request, attemptedId, quoteGeneration = 0;
  const key = () => 'lite-checkout:' + owner + ':' + selected;
  const tell = text => { el('Status').textContent = text; };
  const planButtons = Array.from(tab.querySelectorAll('[data-store-plan]'));
  const reference = {month:680,quarter:1980,year:3980,permanent:3980};
  const permanentMessage = '已是永久会员，所有套餐均不可重复购买。';
  function price(plan, cents, regular) {
    tab.querySelector(`[data-store-price="${plan}"]`).textContent = money(cents);
    if (plan === 'permanent') el('RegularPrice').hidden = cents >= 9900;
    if (plan === 'month') {
      const discounted = Number.isSafeInteger(regular) && regular > cents;
      el('MonthRegular').hidden = !discounted;
      if (discounted) el('MonthRegular').textContent = money(regular);
      el('MonthTerm').textContent = discounted ? '30 天 · 首购价' : '30 天';
    }
  }
  function referencePrices() { for (const [plan,cents] of Object.entries(reference)) price(plan,cents); }
  let locked = false;
  function lockPlans(permanent) {
    locked = permanent;
    if (dialog.open) {
      controls();
      if (locked && record?.status !== 'paid') {
        el('Qr').hidden = true; el('Qr').removeAttribute('src'); tell(permanentMessage);
      }
    }
    for (const button of planButtons) {
      button.disabled = permanent;
      button.textContent = permanent ? '不可重复购买' : '选择' + names[button.dataset.storePlan];
    }
  }
  async function confirmedPermanent(accountId) {
    const value = await api.liteMembershipStatus(true);
    return value?.allowed === true && value.status === 'permanent' && value.expiresAt === null && value.accountId === accountId;
  }
  async function quote() {
    const generation = ++quoteGeneration;
    const current = () => generation === quoteGeneration;
    el('Refresh').disabled = true;
    try {
      const identity = await api.liteIdentityState();
      if (!current()) return;
      if (dialog.open && identity.accountId !== owner) dialog.close();
      if (!identity.authenticated) {
        lockPlans(false); referencePrices(); el('Feedback').textContent = '登录后可查看本账号的首购价格。';
        const publicOffer = await api.litePioneerStatus();
        if (current()) price('permanent', publicOffer.amountCents);
        return;
      }
      // The quote can fail independently of the entitlement lookup (and vice versa).
      const offers = api.liteStore({action:'plans'}).then(offer => {
        if (current() && offer.accountId === identity.accountId) for (const row of offer.plans) price(row.plan,row.amountCents,row.originalPriceCents);
      }).catch(() => { if (current()) referencePrices(); return '正在显示套餐参考价，支付前会核对本单金额。'; });
      const locked = await confirmedPermanent(identity.accountId).catch(() => false);
      if (current()) { lockPlans(locked); el('Feedback').textContent = locked ? permanentMessage : ''; }
      const notice = await offers;
      if (current() && notice && !locked) el('Feedback').textContent = notice;
    } catch {
      if (current()) { lockPlans(false); referencePrices(); el('Feedback').textContent = '暂时无法获取套餐，请刷新重试。'; }
    } finally { if (current()) el('Refresh').disabled = false; }
  }
  function controls() {
    const waiting = record?.status === 'pending';
    el('Query').hidden = el('Cancel').hidden = !waiting;
    el('Reopen').hidden = !record || waiting || record.status === 'paid';
    el('Methods').style.display = record ? 'none' : 'flex';
    for (const b of dialog.querySelectorAll('button:not(#storeDismiss)')) {
      b.disabled = pending || (locked && (b.hasAttribute('data-store-pay') || b === el('Reopen')));
    }
  }
  function display(value) {
    if (value.accountId !== owner || value.plan !== selected) throw Error('账号或套餐已变更，请返回商店。');
    record = value;
    el('Qr').hidden = value.status !== 'pending';
    el('Qr').style.display = value.status === 'pending' ? 'block' : 'none';
    el('Amount').textContent = names[selected] + ' · ' + money(value.amountCents);
    el('OrderRef').textContent = '订单号 ' + value.orderId;
    if (value.status === 'pending') {
      sessionStorage.setItem(key(), value.sessionId);
      if (locked) { el('Qr').hidden = true; el('Qr').removeAttribute('src'); tell(permanentMessage); return; }
      const qr = qrcode(0, 'M');
      qr.addData(value.checkoutUrl); qr.make();
      el('Qr').src = qr.createDataURL(4, 16);
      el('Qr').width = Math.min(300, (qr.getModuleCount()+8)*4);
      el('Qr').alt = channels[value.payType] + '付款码';
      tell('请使用' + channels[value.payType] + '扫一扫' + (value.expiresAt ? '，有效至 ' + new Date(value.expiresAt).toLocaleTimeString() : '') + '。');
    } else {
      el('Qr').removeAttribute('src'); sessionStorage.removeItem(key());
      if (value.purchaseBlocked === 'permanent') {
        lockPlans(true); el('Feedback').textContent = permanentMessage; return;
      }
      tell(value.status === 'paid' ? '付款成功，会员权益已刷新。' : value.status === 'expired' ? '付款码已过期，可以重新生成。' : '订单已关闭，可以重新生成付款码。');
      if (value.status === 'paid') {
        el('Feedback').textContent = '付款成功。可前往「我的」查看会员权益。';
        document.getElementById('liteAccountRefresh')?.click(); quote();
      }
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (dialog.open && !document.hidden && record?.status === 'pending') timer = setTimeout(() => run({action:'query', id:record.sessionId}), 5000);
  }
  async function run(input) {
    if (pending || !dialog.open) return;
    const generation = epoch;
    clearTimeout(timer); pending = true; controls();
    if (input.action === 'create') tell('正在生成付款码…');
    try {
      // A retry can return an already-paid receipt. Always let the server reconcile it.
      if (input.action === 'create' && !input.previousSessionId && attemptedId !== input.requestId) {
        const permanent = await confirmedPermanent(owner).catch(() => false);
        if (generation !== epoch) return;
        if (permanent) { lockPlans(true); el('Feedback').textContent = permanentMessage; dialog.close(); return; }
      }
      if (input.action === 'create') attemptedId = input.requestId;
      const value = await api.liteStore({...input, expectedAccountId:owner});
      if (generation === epoch) {display(value); request = null;}
    } catch (error) {
      if (generation === epoch) { tell(msg(error)); if (input.action === 'create') quote(); }
    } finally { if (generation === epoch) {pending = false; controls(); schedule();} }
  }
  async function open(plan) {
    const generation = ++epoch;
    try {
      const identity = await api?.liteIdentityState?.();
      if (generation !== epoch) return;
      if (!identity?.authenticated) {
        el('Feedback').textContent = '请先登录，再选择会员套餐。';
        if (typeof switchTab === 'function') switchTab('profile-tab');
        return;
      }
      const permanent = await confirmedPermanent(identity.accountId).catch(() => false);
      if (generation !== epoch) return;
      lockPlans(permanent);
      if (permanent) { el('Feedback').textContent = permanentMessage; return; }
      owner = identity.accountId; selected = plan; record = request = null; pending = false;
      el('Heading').textContent = '购买' + names[plan];
      el('Amount').textContent = names[plan] + ' · ' + tab.querySelector(`[data-store-price="${plan}"]`).textContent;
      el('OrderRef').textContent = ''; el('Qr').style.display = 'none'; el('Qr').removeAttribute('src');
      tell('选择支付方式'); controls(); dialog.showModal();
      const existing = sessionStorage.getItem(key());
      if (existing) await run({action:'query', id:existing});
    } catch (error) { if (generation === epoch) el('Feedback').textContent = msg(error); }
  }
  function create(payType) {
    if (pending || !dialog.open) return;
    if (!request || request.payType !== payType) request = {action:'create',plan:selected,payType,requestId:crypto.randomUUID(),...(record ? {previousSessionId:record.sessionId} : {})};
    run(request);
  }
  for (const b of planButtons) b.onclick = () => { if (!b.disabled) open(b.dataset.storePlan); };
  el('Refresh').onclick = quote;
  window.addEventListener('focus', () => { if (tab.classList.contains('active')) quote(); });
  for (const b of dialog.querySelectorAll('[data-store-pay]')) b.onclick = () => create(b.dataset.storePay);
  el('Query').onclick = () => run({action:'query', id:record.sessionId});
  el('Cancel').onclick = () => run({action:'close', id:record.sessionId});
  el('Reopen').onclick = () => create(record.payType);
  el('Dismiss').onclick = () => dialog.close();
  dialog.addEventListener('close', () => { ++epoch; clearTimeout(timer); record = request = null; pending = false; el('Qr').removeAttribute('src'); });
  new MutationObserver(() => {
    if (tab.classList.contains('active')) quote();
    else { ++epoch; ++quoteGeneration; if (dialog.open) dialog.close(); }
  }).observe(tab,{attributes:true,attributeFilter:['class']});
  document.addEventListener('visibilitychange', () => { if (!document.hidden && tab.classList.contains('active')) quote(); schedule(); });
  if (tab.classList.contains('active')) quote();
});
