'use strict';
const {randomBytes,createHash} = require('node:crypto');
const durations = {month:30,quarter:90,year:365};
const digest = code => createHash('sha256').update(code).digest('hex');
const fail = (status,code,message) => Object.assign(new Error(message),{status,code});
const commit = `
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
if (redis.call('GET',KEYS[2]) or '')~=ARGV[2] then return 0 end
redis.call('MSET',KEYS[1],ARGV[3],KEYS[2],ARGV[4]);return 1`;
async function issue({redis,key,plan,accountId=null,validUntil=null}) {
  if (!Object.hasOwn(durations,plan) || (accountId!==null && !/^\d+$/.test(accountId)) || (validUntil!==null && !(Date.parse(validUntil)>Date.now()))) throw Error('券参数无效');
  const code='LITE-'+randomBytes(16).toString('hex').toUpperCase();
  const ok=await redis.set(key('lite:voucher:'+digest(code)),JSON.stringify({product:'lite',plan,accountId,validUntil,status:'issued'}),'NX');
  if (!ok) throw Error('请重试签发');
  return code;
}
function registerVouchers({route,redis,key}) {
  route('post','/api/lite/redeem',async(req,uid)=>{
    const b=req.body||{};
    if(Object.keys(b).length!==1 || typeof b.code!=='string' || !/^LITE-[0-9A-F]{32}$/i.test(b.code.trim())) throw fail(400,'LITE_VOUCHER_TYPE','请输入 Lite 时长券；Pro 流量或余额码仅可在 Pro 使用');
    const hash=digest(b.code.trim().toUpperCase()), couponKey=key('lite:voucher:'+hash), entKey=key('lite:entitlement:'+uid);
    for(let i=0;i<8;i++) {
      const [raw,previous]=await redis.mget(couponKey,entKey);
      const v=JSON.parse(raw), e=JSON.parse(previous), now=Date.now();
      if(!v || v.product!=='lite' || !Object.hasOwn(durations,v.plan) || (v.accountId!==null && v.accountId!==uid)) throw fail(404,'LITE_VOUCHER_INVALID','兑换券无效或不属于当前账号');
      if(v.status==='used' && v.usedBy===uid) return {success:true,product:'lite',accountId:uid,plan:v.plan,alreadyRedeemed:true};
      if(v.status!=='issued' || (v.validUntil!==null && !(Date.parse(v.validUntil)>now))) throw fail(409,'LITE_VOUCHER_SPENT','兑换券已使用或已过期');
      if(e && (e.product!=='lite'||e.accountId!==uid||!['active','permanent','trial','expired'].includes(e.status))) throw fail(503,'LITE_RECORD_INVALID','会员记录暂不可用');
      if(e?.status==='permanent') throw fail(409,'LITE_PERMANENT','您已是永久会员，兑换券仍可用');
      const expiry=e?.expiresAt?Date.parse(e.expiresAt):0;
      if(!Number.isFinite(expiry)) throw fail(503,'LITE_RECORD_INVALID','会员有效期暂不可用');
      const expiresAt=new Date(Math.max(expiry,now)+durations[v.plan]*86400000).toISOString();
      const record={...e,product:'lite',accountId:uid,status:'active',expiresAt,revision:'VOUCHER_'+hash.slice(0,32)};
      const spent={...v,status:'used',usedBy:uid,usedAt:new Date(now).toISOString()};
      if(await redis.eval(commit,2,couponKey,entKey,raw,previous||'',JSON.stringify(spent),JSON.stringify(record))) return {success:true,product:'lite',accountId:uid,plan:v.plan,alreadyRedeemed:false};
    }
    throw fail(409,'LITE_VOUCHER_BUSY','会员状态正在更新，请重试');
  });
}
module.exports={registerVouchers,issue};
