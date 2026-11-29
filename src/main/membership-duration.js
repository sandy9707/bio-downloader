'use strict';
const DAYS=Object.freeze({trial:3,month:30,quarter:90,year:365});
function timestamp(text){
 if(typeof text!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text)||!Number.isFinite(Date.parse(text))||new Date(text).toISOString()!==text)throw Error('服务端权益时间无效');
 return Date.parse(text);
}
// Arithmetic only. Call inside an authoritative, idempotent purchase/redeem
// transaction; this function cannot prove payment, trial eligibility or coupons.
function calculateMembershipExpiry({plan,serverNow,currentExpiresAt=null,currentPermanent=false}){
 const now=timestamp(serverNow);
 if(!Object.hasOwn(DAYS,plan)&&plan!=='permanent')throw Error('未知会员时长');
 if(typeof currentPermanent!=='boolean')throw Error('永久状态无效');
 const prior=currentExpiresAt===null?null:timestamp(currentExpiresAt);
 if(plan==='trial'&&(currentPermanent||prior!==null))throw Error('试用不能作为续费叠加');
 if(plan==='permanent'||currentPermanent)return {permanent:true,expiresAt:null};
 const expiry=Math.max(now,prior===null?now:prior)+DAYS[plan]*86400000;
 if(!Number.isSafeInteger(expiry)||!Number.isFinite(new Date(expiry).getTime()))throw Error('会员到期时间超出范围');
 return {permanent:false,expiresAt:new Date(expiry).toISOString()};
}
module.exports={calculateMembershipExpiry};
