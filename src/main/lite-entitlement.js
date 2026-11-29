'use strict';
// Validates a response obtained by a trusted main-process identity adapter.
// This does NOT authenticate JSON and must never be exposed as a renderer setter.
// elapsedMs includes request round-trip + age, measured using a monotonic clock.
function validateLiteEntitlement(value,{accountId,elapsedMs}={}){
 const unavailable=()=>({allowed:false,status:'unavailable',code:'MEMBERSHIP_UNAVAILABLE'});
 if(!value||typeof value!=='object'||typeof accountId!=='string'||!accountId||value.accountId!==accountId||value.product!=='lite')return unavailable();
 if(!Number.isFinite(elapsedMs)||elapsedMs<0||!Number.isSafeInteger(value.validForMs)||value.validForMs<1||value.validForMs>300000||elapsedMs>=value.validForMs)return unavailable();
 if(typeof value.revision!=='string'||!value.revision.trim()||value.revision.length>256)return unavailable();
 const timestamp=text=>typeof text==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text)&&Number.isFinite(Date.parse(text))&&new Date(text).toISOString()===text?Date.parse(text):NaN;
 const serverNow=timestamp(value.serverNow);if(!Number.isFinite(serverNow))return unavailable();
 const expired=()=>({allowed:false,status:'expired',code:'MEMBERSHIP_EXPIRED',
  ...(timestamp(value.expiresAt)<=serverNow+elapsedMs ? {expiresAt:value.expiresAt} : {})});
 if(value.status==='expired')return expired();
 if(!['trial','active','permanent'].includes(value.status))return unavailable();
 if(value.status==='permanent'){
  if(value.expiresAt!==null)return unavailable();
 }else{
  const expiresAt=timestamp(value.expiresAt);if(!Number.isFinite(expiresAt))return unavailable();
  if(expiresAt<=serverNow+elapsedMs)return expired();
 }
 return {allowed:true,status:value.status,accountId,revision:value.revision,expiresAt:value.expiresAt,remainingLeaseMs:Math.max(0,value.validForMs-elapsedMs)};
}
module.exports={validateLiteEntitlement};
