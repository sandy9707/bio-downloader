'use strict';
// Explicit QA account only. Creates and closes unpaid real orders, never contacts wallet checkout URLs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const {createLiteIdentityRuntime} = require('../src/main/lite-identity-runtime');
const {createProductionRequest} = require('../src/main/lite-production-host');
const qr = require('../shared/payment-qrcode');
async function main() {
 const credentials = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
 assert.match(credentials.username,/^qa[_-]/);
 const handlers = new Map(), base = 'https://biodown.ye.aimeals.cn';
 const runtime = createLiteIdentityRuntime({identityBaseUrl:base, entitlementEndpoint:base+'/api/lite/entitlement', request:createProductionRequest(), authorizeSender:()=>true, ipc:{handle:(k,v)=>handlers.set(k,v), removeHandler:k=>handlers.delete(k)}});
 const invoke=(key,data)=>handlers.get(key)({},data);
 const store=input=>invoke('lite-store',input);
 try {
   const offer=await invoke('lite-pioneer-status');assert.equal(offer.product,'lite');
   await invoke('lite-identity-login',credentials);
   const state=await invoke('lite-membership-status');
   const {plans}=await store({action:'plans'});assert.equal(plans.length,4);
   for(const [payType,plan] of [['wxpay','month'],['alipay','quarter']]) {
     const options={action:'create',plan,payType,requestId:crypto.randomUUID()};
     const created=await store(options);assert.equal(created.status,'pending');
     const matrix=qr(0,'M');matrix.addData(created.checkoutUrl);matrix.make();const image=matrix.createDataURL(4,16);assert.match(image,/^data:image\/gif;base64,/);
     const decoded=require('node:child_process').spawnSync('zbarimg',['--quiet','--raw','-'],{input:Buffer.from(image.split(',')[1],'base64'),encoding:'utf8'});
     assert.equal(decoded.status,0);assert.ok(decoded.stdout.trim()===created.checkoutUrl,'QR must decode to the full original signed checkout URL');
     assert.equal((await store(options)).sessionId,created.sessionId);
     assert.equal((await store({action:'query',id:created.sessionId})).status,'pending');
     assert.equal((await store({action:'close',id:created.sessionId})).status,'closed');
     const reopened=await store({...options, requestId:crypto.randomUUID(), previousSessionId:created.sessionId});
     assert.equal(reopened.status,'pending');assert.notEqual(reopened.sessionId,created.sessionId);
     assert.equal((await store({action:'close',id:reopened.sessionId})).status,'closed');
     console.log(payType,plan,created.amountCents,'pending → closed → reopened → closed; QR',matrix.getModuleCount());
   }
   assert.equal((await invoke('lite-membership-status')).status,state.status);
 } finally {runtime.dispose();}
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
