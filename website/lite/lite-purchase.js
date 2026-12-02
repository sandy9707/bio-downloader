'use strict';
(() => {
  const planNames = { month:'月会员', quarter:'季会员', year:'年会员', permanent:'永久会员' };
  const plan = field('purchasePlan'), channel = field('purchaseChannel'), pay = field('purchasePay');
  const submit = field('purchaseCreate'), check = field('purchaseCheck'), state = field('purchaseState');
  const initialPlan = new URLSearchParams(location.search).get('plan');
  let order, prices = new Map(), timer, busy = false, checking = false, generation = 0;
  const money = cents => '¥' + (cents / 100).toFixed(2);
  const storage = owner => 'lite-pending-order:' + owner.accountId;
  const headers = owner => ({Authorization:'Bearer ' + owner.token, 'X-Lite-Account-Id':String(owner.accountId)});
  const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
  const isCurrent = (owner, epoch) => identity === owner && generation === epoch;
  let eligibility = 'checking', suspended = false;
  const membershipNotice = field('purchaseEligibility');
  const messages = {checking:'正在核对购买资格…', permanent:'已是永久会员，所有套餐均不可重复购买。', unavailable:'暂时无法确认购买资格，请点击上方的「刷新权益」。'};
  function hidePayment() { pay.hidden = true; pay.removeAttribute('href'); }
  function controls() {
    const isPerm = eligibility === 'permanent';
    const permitted = eligibility === 'eligible';
    const locked = busy || !!order || !permitted;
    if (field('purchasePromo')) field('purchasePromo').hidden = isPerm;
    if (field('purchaseForm')) field('purchaseForm').hidden = isPerm;
    for (const option of plan.options) option.disabled = !permitted || !prices.has(option.value);
    submit.textContent = isPerm ? '不可重复购买' : '生成订单';
    submit.disabled = locked || !prices.has(plan.value) || !channel.value;
    plan.disabled = channel.disabled = locked;
    if (membershipNotice) {
      membershipNotice.textContent = identity ? (messages[eligibility] || '') : '';
      membershipNotice.hidden = !membershipNotice.textContent;
    }
    if (!permitted) hidePayment();
    check.hidden = isPerm || !order;
    check.disabled = checking;
    field('purchaseBack').hidden = isPerm || !order;
    field('purchaseBack').disabled = checking || busy;
  }
  async function refreshEligibility(owner, epoch, beforePurchase = false) {
    if (!owner?.accountId || !isCurrent(owner,epoch)) return false;
    const record = await refreshEntitlement(beforePurchase);
    if (!isCurrent(owner,epoch)) return false;
    eligibility = record ? (record.status === 'permanent' ? 'permanent' : 'eligible') : 'unavailable';
    controls();
    return eligibility === 'eligible';
  }
  function renderOrder(record) {
    hidePayment();
    state.textContent = `${planNames[record.plan]} · ${money(record.amountCents)} · 订单 ${record.orderId} · ${eligibility === 'eligible' ? '等待支付' : '可查询支付结果'}`;
    if (eligibility === 'eligible' && record.checkoutUrl) {
      const url = new URL(record.checkoutUrl, location.origin);
      if (url.protocol !== 'https:' || url.username || url.password || !trustedCheckout(url)) throw Error('收银台地址无法核实，请查询订单。');
      pay.href = url.href; pay.hidden = false;
    }
  }
  function trustedCheckout(url) {
    return url.origin === 'https://zpayz.cn' && url.pathname === '/submit.php';
  }
  function validate(record) {
    if (record.success !== true || !validId(record.orderId) || !Object.hasOwn(planNames,record.plan) || !Number.isSafeInteger(record.amountCents) || record.amountCents <= 0 || !['pending','paid','closed','expired','failed'].includes(record.status)) throw Error('无法确认订单，请重新查询。');
  }
  function schedule() {
    clearTimeout(timer);
    if (order && !suspended && !document.hidden) timer = setTimeout(query, 5000);
  }
  async function query() {
    const owner = identity, epoch = generation, id = order;
    if (!owner || !id || checking) return;
    checking = true; controls();
    try {
      const record = await request('/api/lite/orders/' + encodeURIComponent(id), {headers:headers(owner)});
      if (!isCurrent(owner,epoch)) return;
      validate(record);
      if (record.orderId !== id) throw Error('订单编号不匹配，请重新查询。');
      suspended = record.status === 'closed';
      if (record.status === 'pending') renderOrder(record);
      else if (suspended) {
        hidePayment();
        state.textContent = `订单 ${id} 已关闭付款入口，仍可查询支付结果。`;
        await refreshEligibility(owner,epoch);
      } else {
        order = null; sessionStorage.removeItem(storage(owner)); hidePayment();
        if (record.status === 'paid') {
          state.textContent = `${planNames[record.plan]} · 已支付 ${money(record.amountCents)} · 订单 ${id}`;
          await Promise.all([refreshEligibility(owner,epoch), loadPlans(owner,epoch).catch(() => {})]);
        } else state.textContent = '该订单已结束。';
      }
    } catch (e) { if (isCurrent(owner,epoch)) state.textContent = e.message; }
    finally { if (isCurrent(owner,epoch)) { checking = false; controls(); schedule(); } }
  }
  async function loadPlans(owner,epoch) {
    const {plans} = await request('/api/lite/plans',{headers:headers(owner)});
    if (!isCurrent(owner,epoch)) return;
    if (!Array.isArray(plans)) throw Error('套餐暂不可用，请刷新页面。');
    prices = new Map();
    for (const option of plan.options) {
      const item = plans.find(p => p.plan === option.value && Number.isSafeInteger(p.amountCents) && p.amountCents > 0);
      option.disabled = !item;
      if (!item) continue;
      prices.set(item.plan,item.amountCents);
      option.textContent = `${planNames[item.plan]} · ${item.plan === 'permanent' ? '永久有效' : item.days + ' 天'} · ${money(item.amountCents)}`;
    }
    if (!prices.has(plan.value) && prices.size) plan.value = prices.keys().next().value;
    controls();
  }
  async function attach() {
    const owner = identity, epoch = ++generation;
    clearTimeout(timer); order = null; busy = checking = suspended = false; eligibility = 'checking'; prices.clear(); state.textContent = ''; hidePayment();
    field('purchaseOwner').textContent = owner ? `权益将开通到 ${owner.username}（UID ${owner.accountId}）` : '';
    controls();
    if (!owner?.accountId) return;
    if (Object.hasOwn(planNames, initialPlan)) plan.value = initialPlan;
    const saved = sessionStorage.getItem(storage(owner));
    if (validId(saved)) order = saved;
    controls();
    await Promise.all([refreshEligibility(owner,epoch),loadPlans(owner,epoch).catch(e => {
      if (isCurrent(owner,epoch) && !order) state.textContent = e.message;
    })]);
    if (isCurrent(owner,epoch) && order) await query();
  }
  field('purchaseForm').addEventListener('submit',async event => {
    event.preventDefault();
    const owner = identity, epoch = generation, selected = plan.value;
    if (!owner?.accountId || eligibility !== 'eligible' || busy || order || !prices.has(selected) || !['wxpay','alipay'].includes(channel.value)) return;
    const payType = channel.value;
    busy = true; controls();
    try {
      if (!(await refreshEligibility(owner,epoch,true))) return;
      state.textContent = '正在生成订单…';
      const record = await request('/api/lite/orders',{method:'POST',headers:{...headers(owner),'Content-Type':'application/json'},body:JSON.stringify({plan:selected,payType})});
      if (!isCurrent(owner,epoch)) return;
      validate(record);
      if (record.plan !== selected) throw Error('订单与所选套餐不符。');
      order = record.orderId; sessionStorage.setItem(storage(owner),order);
      if (record.status === 'pending') renderOrder(record); else await query();
    } catch(e) {
      if (isCurrent(owner,epoch)) {
        if (e.code === 'ALREADY_PERMANENT') { eligibility = 'permanent'; state.textContent = ''; }
        else state.textContent = e.message;
      }
    } finally { if (isCurrent(owner,epoch)) { busy = false; controls(); schedule(); } }
  });
  field('purchaseBack').addEventListener('click', () => {
    if (checking || busy || !order || !identity) return;
    clearTimeout(timer);
    sessionStorage.removeItem(storage(identity));
    order = null; suspended = false; hidePayment();
    state.textContent = eligibility === 'eligible' ? '可以重新选择套餐。若已付款，请先刷新权益。' : '';
    controls();
  });
  async function refreshPurchase() {
    const owner = identity, epoch = generation;
    if (!owner?.accountId) return;
    await refreshEligibility(owner,epoch);
    if (!isCurrent(owner,epoch)) return;
    if (!prices.size) await loadPlans(owner,epoch).catch(e => { if (isCurrent(owner,epoch) && !order) state.textContent = e.message; });
    if (isCurrent(owner,epoch) && order) await query();
  }
  plan.addEventListener('change', controls); check.addEventListener('click',query);
  field('refreshButton').addEventListener('click',refreshPurchase);
  document.addEventListener('visibilitychange', () => document.hidden ? clearTimeout(timer) : refreshPurchase());
  window.addEventListener('focus',refreshPurchase);
  window.addEventListener('lite-account-changed',attach);
  attach();
})();
