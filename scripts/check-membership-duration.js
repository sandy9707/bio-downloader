'use strict';
const assert=require('node:assert/strict');
const {calculateMembershipExpiry}=require('../src/main/membership-duration');
const now='2026-11-09T00:00:00.000Z';
for(const [plan,days] of [['trial',3],['month',30],['quarter',90],['year',365]]){
 const value=calculateMembershipExpiry({plan,serverNow:now});assert.equal(Date.parse(value.expiresAt)-Date.parse(now),days*86400000);
}
const future='2026-12-01T00:00:00.000Z';assert.equal(calculateMembershipExpiry({plan:'month',serverNow:now,currentExpiresAt:future}).expiresAt,'2026-12-31T00:00:00.000Z');
assert.equal(calculateMembershipExpiry({plan:'month',serverNow:now,currentExpiresAt:'2025-01-01T00:00:00.000Z'}).expiresAt,'2026-12-09T00:00:00.000Z');
assert.equal(calculateMembershipExpiry({plan:'year',serverNow:'2024-02-29T00:00:00.000Z'}).expiresAt,'2025-02-28T00:00:00.000Z');
assert.deepEqual(calculateMembershipExpiry({plan:'month',serverNow:now,currentPermanent:true}),{permanent:true,expiresAt:null});
assert.deepEqual(calculateMembershipExpiry({plan:'permanent',serverNow:now}),{permanent:true,expiresAt:null});
for(const value of ['2026-02-30T00:00:00.000Z','2026-11-09','invalid',null])assert.throws(()=>calculateMembershipExpiry({plan:'month',serverNow:value}));
assert.throws(()=>calculateMembershipExpiry({plan:'month',serverNow:now,currentExpiresAt:'corrupt'}));assert.throws(()=>calculateMembershipExpiry({plan:'unknown',serverNow:now}));
assert.throws(()=>calculateMembershipExpiry({plan:'trial',serverNow:now,currentExpiresAt:future}),'trial is not a renewal plan');
const old=Date.now;Date.now=()=>0;try{assert.equal(calculateMembershipExpiry({plan:'month',serverNow:now}).expiresAt,'2026-12-09T00:00:00.000Z');}finally{Date.now=old;}
console.log('MEMBERSHIP_DURATION_OK: fixed3/30/90/365 UTC days, max(authority time,expiry) renewals, permanent never downgraded, invalid times/trial renewal refused; no grants or local clock');
