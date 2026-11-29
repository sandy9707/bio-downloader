'use strict';
const { randomBytes } = require('node:crypto');
const { quotePlan } = require('./membership-policy.js');
const { calculateMembershipExpiry } = require('./membership-duration.js');
const days = Object.freeze({ month: 30, quarter: 90, year: 365, permanent: null });
const idPattern = /^LITE_[a-f0-9]{32}$/;
const error = (status, code, message) => Object.assign(new Error(message), { status, code });

// Always check the current account's Lite record, including when reopening a pending order.
const permanentGuard = `
local function permanentMember(entKey, uid)
 local raw=redis.call('GET',entKey)
 if not raw then return false end
 local ent=cjson.decode(raw)
 if ent.product~='lite' or ent.accountId~=uid then error('invalid Lite entitlement') end
 if ent.status~='permanent' then return false end
 if ent.expiresAt~=cjson.null then error('invalid permanent expiry') end
 return true
end`;
// One pending order per account/plan. Its identity survives retries and channel changes.
const createScript = `
local order=cjson.decode(ARGV[2])
if permanentMember(KEYS[4],order.accountId) then return 'permanent' end
local prev=redis.call('GET',KEYS[2])
if prev then
 local val=redis.call('GET',ARGV[1]..prev)
 if val and cjson.decode(val).status=='pending' then return val end
end
if order.plan=='month' and redis.call('EXISTS',KEYS[3])==0 then
 order.amountCents=tonumber(ARGV[3]); order.introductory=true
end
if order.plan=='permanent' then
 if redis.call('GET',KEYS[6])~='1' then return 'initializing' end
 order.amountCents=redis.call('ZCARD',KEYS[5])>=200 and 9900 or 3980
end
local record=cjson.encode(order)
redis.call('SET',KEYS[1],record)
redis.call('SET',KEYS[2],order.orderId)
return record`;
// All reads precede the writes. Compare both snapshots to handle racing renewals or grants.
const settleScript = `
if redis.call('GET',KEYS[1])~=ARGV[1] then return 'retry' end
if (redis.call('GET',KEYS[2]) or '')~=ARGV[2] then return 'retry' end
local used=redis.call('GET',KEYS[5]); if used and used~=ARGV[5] then return 'error' end
if ARGV[6]=='1' and redis.call('EXISTS',KEYS[3])==1 then return 'error' end
local pending=redis.call('GET',KEYS[4]);
if ARGV[7]~='' then
 if redis.call('GET',KEYS[7])~='1' then return 'locked' end
 local n=redis.call('ZCARD',KEYS[6]); if n<200 then redis.call('ZADD',KEYS[6],'NX',n+1,ARGV[7]) end
end
redis.call('MSET',KEYS[1],ARGV[3],KEYS[2],ARGV[4],KEYS[5],ARGV[5]);
if ARGV[6]=='1' then redis.call('SET',KEYS[3],ARGV[5]) end
if pending==ARGV[5] then redis.call('DEL',KEYS[4]) end
return 'credited'`;
function cents(value) {
  if (!/^[0-9]{1,7}(\.\d{1,2})?$/.test(String(value))) return null;
  const [whole, fraction=''] = String(value).split('.');
  return Number(whole)*100+Number(fraction.padEnd(2,'0'));
}
function register({app,redis,getRedisKey:key,apiLimiter,redisHealthCheck,buildEpayCheckoutUrl,queryEpayOrder}) {
  async function identity(req) {
    const match=/^Bearer ([\x21-\x7e]{1,8192})$/i.exec(req.get('authorization')||'');
    const denied=()=>error(401,'LITE_IDENTITY_REJECTED','请重新登录');
    if (!match) throw denied();
    const token=match[1];
    const session=JSON.parse(await redis.get(key('token:'+token)));
    if (!session || session.token!==token || typeof session.username!=='string' || !session.username) throw denied();
    const user=JSON.parse(await redis.get(key('user:'+session.username)));
    if (!user || user.token!==token || user.username!==session.username || !/^[1-9][0-9]{0,255}$/.test(String(user.uid)) || String(user.uid)!==req.get('x-lite-account-id')) throw denied();
    return String(user.uid);
  }
  function route(method,path,handler,allowAnonymous=false) {
    app[method](path,apiLimiter,redisHealthCheck,async(req,res)=>{
      res.set('Cache-Control','no-store');
      try {const uid=allowAnonymous && req.get('authorization')===undefined && req.get('x-lite-account-id')===undefined ? null : await identity(req); res.json(await handler(req,uid));}
      catch(e) {res.status(e.status||503).json({success:false,code:e.code||'LITE_ORDER_UNAVAILABLE',error:e.status?e.message:'订单服务暂不可用'});}
    });
  }
  require('./lite-vouchers.cjs').registerVouchers({route,redis,key});
  const ranks=key('lite:pioneer:ranks:v1'), ready=key('lite:pioneer:ready:v1');
  async function pioneer(uid) {
    const [initialized,claimed,score]=await redis.eval(`return {redis.call('GET',KEYS[1]) or '',redis.call('ZCARD',KEYS[2]),redis.call('ZSCORE',KEYS[2],ARGV[1]) or ''}`,2,ready,ranks,uid||'');
    if(initialized!=='1') throw error(503,'LITE_PRICING_UNAVAILABLE','永久套餐报价暂不可用');
    return {product:'lite',capacity:200,claimed,remaining:200-claimed,amountCents:claimed>=200?9900:3980,...(uid?{accountId:uid,isPioneer:Boolean(score),rank:score?Number(score):null}:{})};
  }
  route('get','/api/lite/pioneer',async(req,uid)=>pioneer(uid),true);
  const usedKey=uid=>key('lite:paid:first-month:'+uid);
  const pendingKey=(uid,plan)=>key('lite:pending:'+uid+':'+plan);
  const view=(o,payType=o.payType)=>({success:true,orderId:o.orderId,plan:o.plan,payType,amountCents:o.amountCents,status:o.status,...(o.status==='pending'?{checkoutUrl:buildEpayCheckoutUrl({...o,payType,price:o.amountCents/100})}:{})});
  async function settle(id,tradeNo,money) {
    if (!idPattern.test(id)||typeof tradeNo!=='string'||!tradeNo||tradeNo.length>160) return 'error';
    const orderKey=key('order:'+id);
    for(let i=0;i<10;i++) {
      const raw=await redis.get(orderKey);
      if (!raw) return 'missing_order';
      const o=JSON.parse(raw);
      if(o.orderType!=='lite_membership'||o.orderId!==id||!Object.hasOwn(days,o.plan)||!/^\d+$/.test(o.accountId)) return 'error';
      if(o.amountCents!==cents(money)||(o.plan==='permanent'?![3980,9900].includes(o.amountCents):o.amountCents!==quotePlan(o.plan,{firstMonthlyPurchaseAvailable:o.introductory===true}).priceCents)) return 'amount_mismatch';
      if(o.status==='paid') return o.tradeNo===tradeNo?'already_paid':'error';
      if(o.status!=='pending') return 'error';
      const entitlementKey=key('lite:entitlement:'+o.accountId);
      const original=await redis.get(entitlementKey), prev=JSON.parse(original);
      if(prev && (prev.accountId!==o.accountId || prev.product!=='lite' || !['expired','trial','active','permanent'].includes(prev.status) || !Object.hasOwn(prev,'expiresAt'))) return 'error';
      const now=new Date().toISOString();
      const next=calculateMembershipExpiry({plan:o.plan,serverNow:now,currentExpiresAt:prev?prev.expiresAt:null,currentPermanent:prev?.status==='permanent'});
      const record={...prev,accountId:o.accountId,product:'lite',status:next.permanent?'permanent':'active',expiresAt:next.expiresAt,revision:id};
      const paid={...o,status:'paid',tradeNo,paidAt:now};
      const result=await redis.eval(settleScript,7,orderKey,entitlementKey,usedKey(o.accountId),pendingKey(o.accountId,o.plan),key('lite:merchant-trade:'+tradeNo),ranks,ready,raw,original||'',JSON.stringify(paid),JSON.stringify(record),id,o.introductory?'1':'0',o.plan==='permanent'?o.accountId:'');
      if(result!=='retry')return result;
    }
    return 'locked';
  }
  const isPermanent = uid => redis.eval(`${permanentGuard}\nreturn permanentMember(KEYS[1],ARGV[1]) and 1 or 0`,1,key('lite:entitlement:'+uid),uid);
  route('get','/api/lite/plans',async(req,uid)=>{
    const firstMonthlyPurchaseAvailable=!(await redis.exists(usedKey(uid)));
    const offer=await pioneer(uid);
    const plans=Object.keys(days).map(plan=>{
      const quote=quotePlan(plan,{firstMonthlyPurchaseAvailable});
      return {plan,days:days[plan],amountCents:plan==='permanent'?offer.amountCents:quote.priceCents,
        ...(plan==='month'?{originalPriceCents:quote.originalPriceCents}:{})};
    });
    return {success:true,firstMonthlyPurchaseAvailable,plans};
  });
  route('post','/api/lite/orders',async(req,uid)=>{
    const b=req.body||{};
    if(Object.keys(b).some(k=>!['plan','planId','payType'].includes(k))) throw error(400,'INVALID_FIELDS','请只提交套餐和支付方式');
    let plan=b.plan??b.planId; if(plan==='lifetime')plan='permanent';
    const payType=b.payType;
    if(!Object.hasOwn(days,plan)||!['alipay','wxpay'].includes(payType))throw error(400,'INVALID_PLAN','套餐或支付方式无效');
    const id='LITE_'+randomBytes(16).toString('hex');
    const o={orderId:id,orderType:'lite_membership',accountId:uid,plan,payType,status:'pending',createdAt:new Date().toISOString(),amountCents:quotePlan(plan).priceCents};
    const raw=await redis.eval(`${permanentGuard}\n${createScript}`,6,key('order:'+id),pendingKey(uid,plan),usedKey(uid),key('lite:entitlement:'+uid),ranks,ready,key('order:'),JSON.stringify(o),quotePlan('month',{firstMonthlyPurchaseAvailable:true}).priceCents);
    if(raw==='permanent')throw error(409,'ALREADY_PERMANENT','此账号已开通永久会员');
    if(raw==='initializing')throw error(503,'LITE_PRICING_UNAVAILABLE','永久套餐报价暂不可用');
    return view(JSON.parse(raw),payType);
  });
  route('get','/api/lite/orders/:orderId',async(req,uid)=>{
    const id=req.params.orderId;
    const k=key('order:'+id);
    let o=idPattern.test(id)?JSON.parse(await redis.get(k)):null;
    if(!o||o.accountId!==uid)throw error(404,'ORDER_NOT_FOUND','订单不存在');
    if(o.status==='pending' && await redis.set(key('lite:check:'+id),'1','EX',10,'NX')) {
      const q=await queryEpayOrder(id);
      if(q.status==='TRADE_SUCCESS' && q.trade_no) {await settle(id,String(q.trade_no),q.money);o=JSON.parse(await redis.get(k));}
    }
    if(o.status==='pending' && await isPermanent(uid)) return view({...o,status:'closed'});
    return view(o);
  });
  require('./lite-checkout.cjs').registerCheckout({route,redis,key,createScript,permanentGuard,isPermanent,quotePlan,days,view,settle,queryEpayOrder});
  return {settle};
}
module.exports={register,idPattern};
