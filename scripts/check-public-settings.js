'use strict';
const assert=require('node:assert/strict');const {publicSettings,validatePublicSettings}=require('../src/main/public-settings');
const saved={defaultDir:'/data',token:'private',access_token:'private',membership:{permanent:true},isActive:true,theme:'dark'};
assert.deepEqual(publicSettings(saved),{defaultDir:'/data',theme:'dark'});assert.equal(saved.token,'private','read projection does not mutate disk data');
for(const key of ['token','accountToken','access_token','refresh-token','sessionToken','identity','currentUser','accountId','membership','entitlement','isActive','isPermanent','expireAt','expires_at','trialEndsAt','__proto__','constructor']){
 const value=Object.fromEntries([[key,'forged']]);assert.throws(()=>validatePublicSettings(value),{code:'PRIVATE_SETTINGS_FIELD'});assert.deepEqual(publicSettings(value),{});
}
assert.deepEqual(validatePublicSettings({deepIntegrityCheck:true,theme:'dark'}),{deepIntegrityCheck:true,theme:'dark'});
console.log('PUBLIC_SETTINGS_IDENTITY_BOUNDARY_OK: reserved identity/entitlement keys omitted and writes rejected; ordinary settings preserved, no secret migration');
