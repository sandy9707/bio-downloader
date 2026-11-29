'use strict';
// Run after the new settlement handler is live. It blocks new permanent settlements until ready.
async function initializePioneers(redis,key) {
  const ready=key('lite:pioneer:ready:v1'), ranks=key('lite:pioneer:ranks:v1');
  if(await redis.get(ready)==='1') return {initialized:false,claimed:await redis.zcard(ranks)};
  const orders=new Map(); let cursor='0';
  do {
    let keys; [cursor,keys]=await redis.scan(cursor,'MATCH',key('order:LITE_*'),'COUNT',200);
    for(const k of keys) {
      const o=JSON.parse(await redis.get(k));
      if(!o || o.orderType!=='lite_membership' || o.status!=='paid' || o.plan!=='permanent') continue;
      if(!/^LITE_[a-f0-9]{32}$/.test(o.orderId) || k!==key('order:'+o.orderId) || !/^[1-9][0-9]*$/.test(o.accountId) || ![3980,9900].includes(o.amountCents) || !Number.isFinite(Date.parse(o.paidAt)) || !o.tradeNo || await redis.get(key('lite:merchant-trade:'+o.tradeNo))!==o.orderId) throw Error('Paid permanent order requires reconciliation before initialization');
      orders.set(o.orderId,o);
    }
  } while(cursor!=='0');
  const byTime=[...orders.values()].sort((a,b)=>Date.parse(a.paidAt)-Date.parse(b.paidAt)||a.orderId.localeCompare(b.orderId));
  const uids=[...new Set(byTime.map(o=>String(o.accountId)))].slice(0,200);
  const result=await redis.eval(`if redis.call('GET',KEYS[1])=='1' then return 0 end
    if redis.call('EXISTS',KEYS[2])~=0 then return redis.error_reply('Uninitialized ledger is not empty') end
    for i,uid in ipairs(ARGV) do redis.call('ZADD',KEYS[2],i,uid) end
    redis.call('SET',KEYS[1],'1');return 1`,2,ready,ranks,...uids);
  return {initialized:result===1,claimed:await redis.zcard(ranks)};
}
module.exports={initializePioneers};
