'use strict';
const assert=require('node:assert/strict');
const {validateLiteEntitlement}=require('../src/main/lite-entitlement');
const base={accountId:'account-1',product:'lite',status:'active',serverNow:'2026-11-09T05:00:00.000Z',expiresAt:'2026-12-09T05:00:00.000Z',revision:'rev1',validForMs:60000};
const valid=()=>validateLiteEntitlement(base,{accountId:'account-1',elapsedMs:100});
assert.equal(valid().allowed,true);assert.equal(valid().status,'active');
for(const status of ['trial','permanent'])assert.equal(validateLiteEntitlement({...base,status,expiresAt:status==='permanent'?null:base.expiresAt},{accountId:'account-1',elapsedMs:0}).allowed,true);
for(const status of ['expired','unavailable'])assert.equal(validateLiteEntitlement({...base,status},{accountId:'account-1',elapsedMs:0}).allowed,false);
for(const response of [null,{}, {isActive:true,expireAt:base.expiresAt},{...base,product:'pro'},{...base,accountId:'other'},{...base,revision:''},{...base,status:'unknown'},{...base,serverNow:'not-a-date'},{...base,expiresAt:'2026-11-09T05:00:00.000Z'},{...base,validForMs:Infinity},{...base,validForMs:86400000}])assert.equal(validateLiteEntitlement(response,{accountId:'account-1',elapsedMs:0}).allowed,false);
assert.equal(validateLiteEntitlement(base,{accountId:'account-1',elapsedMs:60000}).allowed,false);
assert.equal(validateLiteEntitlement(base,{accountId:'account-1',elapsedMs:-1}).allowed,false);
assert.equal(validateLiteEntitlement(base,{accountId:'account-1'}).allowed,false,'elapsed time cannot default to fresh');
assert.equal(validateLiteEntitlement({...base,expiresAt:'2026-11-09T05:00:00.050Z'},{accountId:'account-1',elapsedMs:100}).allowed,false,'expiry checked at current monotonic age');
const deniedDate = expiresAt => validateLiteEntitlement({...base,status:'expired',expiresAt},{accountId:base.accountId,elapsedMs:10});
assert.equal(deniedDate('2026-11-08T05:00:00.000Z').expiresAt,'2026-11-08T05:00:00.000Z');
for (const missing of [null,'not-a-date',base.expiresAt]) assert.equal(deniedDate(missing).expiresAt,undefined);
const old=Date.now;Date.now=()=>0;try{assert.equal(valid().allowed,true);}finally{Date.now=old;}
console.log('LITE_ENTITLEMENT_CONTRACT_OK: product/account binding, authority timestamps and bounded monotonic lease, legacy isActive rejected, incomplete/expired unavailable fail closed (not authentication or server implementation)');
