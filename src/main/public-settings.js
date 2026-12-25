'use strict';
// Identity and entitlement are main-process authority, never generic settings.
// Only top-level reserved fields are recognized; nested plugin configuration is
// not interpreted as identity and must never be consulted for authorization.
const reserved=new Set(['token','accounttoken','accesstoken','refreshtoken','session','sessiontoken','identity','currentuser','accountid','membership','entitlement','isactive','ispermanent','expireat','expiresat','trialendsat']);
const canonical=key=>key.replace(/[-_]/g,'').toLowerCase();
function publicSettings(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return {};
 return Object.fromEntries(Object.entries(value).filter(([key])=>!reserved.has(canonical(key))&&!['__proto__','constructor','prototype'].includes(key)));
}
function validatePublicSettings(value){
 if(!value||typeof value!=='object'||Array.isArray(value))throw Object.assign(Error('设置必须为对象'),{code:'INVALID_SETTINGS'});
 if(Object.keys(value).some(key=>reserved.has(canonical(key))||['__proto__','constructor','prototype'].includes(key)))throw Object.assign(Error('账号凭据与会员权限不能通过通用设置写入'),{code:'PRIVATE_SETTINGS_FIELD'});
 // Validate only supplied download fields, without filling defaults into a
 // partial save (which would overwrite unrelated existing settings).
 const policyKeys=['downloadEngineSchema','downloadEngines','nativeDownloadEngines','downloadEngineModes','sourceDownloadPolicies','curlRangeSegments'];
 if(policyKeys.some(key=>Object.prototype.hasOwnProperty.call(value,key))) {
  const fields=Object.fromEntries(policyKeys.filter(key=>Object.prototype.hasOwnProperty.call(value,key)).map(key=>[key,value[key]]));
  require('../../shared/download-engine-policy').normalizeEngineSettings(fields);
 }
 if(Object.prototype.hasOwnProperty.call(value,'dismissedStagingVolumes')) {
  const list=value.dismissedStagingVolumes;
  if(!Array.isArray(list)||list.length>64||list.some(v=>typeof v!=='string'||!v.trim()||v.length>512||v.includes('\0'))) {
   throw Object.assign(Error('忽略提醒磁盘列表格式无效'),{code:'INVALID_SETTINGS'});
  }
 }
 return value;
}
module.exports={publicSettings,validatePublicSettings};
