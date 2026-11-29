'use strict';
// Only for responses returned by a trusted authenticated backend adapter.
// Not an IPC payload parser and not proof of Lite entitlement.
function normalizeSharedIdentity(value){
 const invalid=()=>{throw Object.assign(Error('共享账号响应缺少稳定身份'),{code:'IDENTITY_INVALID'});};
 if(!value||typeof value!=='object'||value.success===false||value.error)return invalid();
 const validId=id=>typeof id==='string'&&id.length>0&&id.length<=256&&id.trim()===id;
 const accountId=value.accountId??value.uid;
 if(!validId(accountId)||typeof value.token!=='string'||!value.token||value.token.length>8192)return invalid();
 if(value.uid!==undefined&&(!validId(value.uid)||value.uid!==accountId))return invalid();
 return {accountId,token:value.token};
}
module.exports={normalizeSharedIdentity};
