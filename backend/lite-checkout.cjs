'use strict';
const { randomBytes } = require('node:crypto');
const sessionPattern = /^CS_[a-f0-9]{32}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const lifetime = 15 * 60 * 1000;
const fail = (status,code,message) => Object.assign(new Error(message),{status,code});
function registerCheckout({route,redis,key,createScript,permanentGuard,isPermanent,quotePlan,days,view,settle,queryEpayOrder}) {
  const sessionKey = id => key('lite:checkout:session:'+id);
  const open = `${permanentGuard}
    local existing = redis.call('GET',KEYS[8]);
    if existing then
      local saved = cjson.decode(redis.call('GET',ARGV[4]..existing));
      if saved.plan~=ARGV[5] or saved.payType~=ARGV[6] or saved.previous~=ARGV[8] then return 'conflict' end
      return existing
    end
    local prior = ARGV[8]; local order
    if prior~='' then
      local raw = redis.call('GET',ARGV[4]..prior); if not raw then return 'missing' end
      local s = cjson.decode(raw)
      if s.accountId~=ARGV[7] or s.plan~=ARGV[5] then return 'missing' end
      order = redis.call('GET',ARGV[1]..s.orderId); if not order then return 'missing' end
    else
      local function reserve() ${createScript} end
      order=reserve(); if order=='initializing' or order=='permanent' then return order end
    end
    local o=cjson.decode(order)
    if o.accountId~=ARGV[7] or o.plan~=ARGV[5] then return 'missing' end
    if prior~='' and o.status=='pending' and permanentMember(KEYS[4],ARGV[7]) then return 'permanent' end
    local s=cjson.decode(ARGV[9]); s.orderId=o.orderId
    local latest=redis.call('GET',KEYS[9]); if latest then
      local raw=redis.call('GET',ARGV[4]..latest); if raw then
        local old=cjson.decode(raw); old.closed=true; redis.call('SET',ARGV[4]..latest,cjson.encode(old))
      end
    end
    redis.call('MSET',KEYS[7],cjson.encode(s),KEYS[8],s.sessionId,KEYS[9],s.sessionId)
    return s.sessionId`;
  async function resolve(id,uid,close=false) {
    if(!sessionPattern.test(id)) throw fail(404,'CHECKOUT_NOT_FOUND','收银会话不存在');
    const sk=sessionKey(id);
    const raw=await redis.get(sk), session=JSON.parse(raw);
    if(!session || session.accountId!==uid) throw fail(404,'CHECKOUT_NOT_FOUND','收银会话不存在');
    if(close) await redis.eval(`local s=cjson.decode(redis.call('GET',KEYS[1]));s.closed=true;redis.call('SET',KEYS[1],cjson.encode(s))`,1,sk);
    const ok=key('order:'+session.orderId);
    const order=JSON.parse(await redis.get(ok));
    if(order?.accountId!==uid || order.plan!==session.plan)throw fail(503,'CHECKOUT_UNAVAILABLE','订单暂不可读');
    if(order.status==='pending' && await redis.set(key('lite:check:'+order.orderId),'1','EX',10,'NX')) {
      const q=await queryEpayOrder(order.orderId);
      if(q.status==='TRADE_SUCCESS') {
        const result=await settle(order.orderId,String(q.trade_no),q.money);
        if(!['credited','already_paid'].includes(result))throw fail(503,'PAYMENT_RECONCILING','支付结果核对中');
      }
    }
    const [current,latest]= (await redis.mget(ok,sk)).map(JSON.parse);
    let status=current.status==='paid'?'paid':latest.closed?'closed':Date.now()>=latest.deadline?'expired':'pending';
    // Reconcile first: an already paid receipt stays readable, even for permanent members.
    const blocked = status==='pending' && await isPermanent(uid);
    if(blocked) status='closed';
    const response={success:true,sessionId:id,orderId:current.orderId,plan:current.plan,payType:latest.payType,amountCents:current.amountCents,status,expiresAt:new Date(latest.deadline).toISOString(),...(blocked?{purchaseBlocked:'permanent'}:{})};
    if(status==='pending')response.checkoutUrl=view(current,latest.payType).checkoutUrl;
    return response;
  }
  route('post','/api/lite/checkout',async(req,uid)=>{
    const b=req.body||{}, {plan,payType,requestId,previousSessionId=''}=b;
    if(Object.keys(b).some(k=>!['plan','payType','requestId','previousSessionId'].includes(k)) || !Object.hasOwn(days,plan) || !['wxpay','alipay'].includes(payType) || typeof requestId!=='string' || !uuid.test(requestId) || (previousSessionId!==''&&!sessionPattern.test(previousSessionId)))throw fail(400,'INVALID_CHECKOUT','无效的收银请求');
    const oid='LITE_'+randomBytes(16).toString('hex'),sid='CS_'+randomBytes(16).toString('hex');
    const order={orderId:oid,orderType:'lite_membership',accountId:uid,plan,payType,status:'pending',createdAt:new Date().toISOString(),amountCents:quotePlan(plan).priceCents};
    const session={sessionId:sid,accountId:uid,plan,payType,previous:previousSessionId,deadline:Date.now()+lifetime};
    const id=await redis.eval(open,9,key('order:'+oid),key('lite:pending:'+uid+':'+plan),key('lite:paid:first-month:'+uid),key('lite:entitlement:'+uid),key('lite:pioneer:ranks:v1'),key('lite:pioneer:ready:v1'),sessionKey(sid),key('lite:checkout:req:'+uid+':'+requestId.toLowerCase()),key('lite:checkout:last:'+uid+':'+plan),key('order:'),JSON.stringify(order),quotePlan('month',{firstMonthlyPurchaseAvailable:true}).priceCents,key('lite:checkout:session:'),plan,payType,uid,previousSessionId,JSON.stringify(session));
    if(id==='permanent')throw fail(409,'ALREADY_PERMANENT','此账号已开通永久会员');
    if(id==='initializing')throw fail(503,'LITE_PRICING_UNAVAILABLE','永久套餐报价暂不可用');
    if(id==='missing')throw fail(404,'CHECKOUT_NOT_FOUND','原收银会话不存在');
    if(id==='conflict')throw fail(409,'CHECKOUT_REQUEST_CONFLICT','此请求编号已用于另一次操作');
    return resolve(id,uid);
  });
  route('get','/api/lite/checkout/:sessionId',(req,uid)=>resolve(req.params.sessionId,uid));
  route('post','/api/lite/checkout/:sessionId/close',(req,uid)=>resolve(req.params.sessionId,uid,true));
}
module.exports={registerCheckout};
