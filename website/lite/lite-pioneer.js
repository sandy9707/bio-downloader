// Read-only presentation. This contract is separate from download authorization.
(function () {
  'use strict';
  const fields = ['product', 'capacity', 'claimed', 'remaining', 'amountCents'];
  function parse(data, owner = null) {
    const keys = owner === null ? fields : [...fields, 'accountId', 'rank', 'isPioneer'];
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== keys.length || !keys.every(k => Object.hasOwn(data,k))) return null;
    const {capacity,claimed,remaining,amountCents,isPioneer,rank} = data;
    if (data.product !== 'lite' || capacity !== 200 || !Number.isInteger(claimed) || claimed < 0 || claimed > capacity || remaining !== capacity-claimed || amountCents !== (remaining ? 3980 : 9900)) return null;
    if (owner !== null && (typeof owner !== 'string' || !owner || data.accountId !== owner || typeof isPioneer !== 'boolean' || (isPioneer ? !(Number.isInteger(rank) && rank >= 1 && rank <= claimed) : rank !== null))) return null;
    return Object.fromEntries(keys.map(k => [k,data[k]]));
  }
  function draw(data, root = document) {
    const set = (selector,text) => root.querySelectorAll(selector).forEach(el => { el.textContent = text; });
    set('[data-pioneer-price]', data ? (data.amountCents === 3980 ? '¥39.80' : '¥99.00') : '以订单报价为准');
    set('[data-pioneer-stock]', data ? (data.remaining ? `先锋名额还剩 ${data.remaining} / 200 个` : '先锋名额已满 · 新购永久会员 ¥99.00') : '名额暂未确认，请以购买页实时信息为准。');
    root.querySelectorAll('[data-pioneer-badge]').forEach(el => {el.hidden = !data?.isPioneer; el.textContent = data?.isPioneer ? `先锋 VIP · 第 ${data.rank} 位` : '';});
  }
  const api = Object.freeze({parse,draw});
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else globalThis.LitePioneer = api;
})();
