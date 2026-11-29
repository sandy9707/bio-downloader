'use strict';
const {randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');
const Redis=require('ioredis');
const express=require('express');
const {register}=require('./lite-orders.cjs');
(async()=>{
 const socket=process.env.LITE_QA_REDIS_SOCKET, port=Number(process.env.LITE_QA_REDIS_PORT);
 assert(socket?.startsWith('/') || (Number.isInteger(port) && port>=1024 && port<=65535),'Specify a disposable local Redis');
 const redis=socket?new Redis(socket):new Redis(port,'127.0.0.1');
 assert.equal(await redis.dbsize(),0);
 const app=express();app.use(express.json());
 const uid='9000001',pass=(req,res,next)=>next();
 await redis.mset('lite:pioneer:ready:v1','1','user:qa',JSON.stringify({uid,username:'qa',token:'fixture'}),'token:fixture',JSON.stringify({username:'qa',token:'fixture'}));
 const {settle}=register({app,redis,getRedisKey:x=>x,apiLimiter:pass,redisHealthCheck:pass,buildEpayCheckoutUrl:o=>'https://test.invalid/'+o.orderId,queryEpayOrder:async()=>({status:'NOT_PAID'})});
 const server=app.listen(0,'127.0.0.1');await new Promise(done=>server.once('listening',done));
 async function call(path,body){const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/lite/checkout'+path,{method:body?'POST':'GET',headers:{authorization:'Bearer fixture','x-lite-account-id':uid,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});const data=await res.json(); return {...data,serviceCode:data.code,code:res.status};}
 try {
 const request={requestId:randomUUID(),plan:'month',payType:'wxpay'};
 const simultaneous=await Promise.all(Array.from({length:12},()=>call('',request)));const a=simultaneous[0];assert.equal(a.code,200);assert.equal(a.status,'pending');assert(simultaneous.every(s=>s.sessionId===a.sessionId && s.orderId===a.orderId));
 assert.equal((await call('',{...request,payType:'alipay'})).code,409);
 assert.equal((await call('/'+a.sessionId+'/close',{})).status,'closed');assert.equal((await call('',request)).checkoutUrl,undefined);
 const reopen={...request,requestId:randomUUID(),previousSessionId:a.sessionId,payType:'alipay'};const b=await call('',reopen);assert.equal(b.orderId,a.orderId);assert.notEqual(b.sessionId,a.sessionId);assert.equal(b.status,'pending');
 const sk='lite:checkout:session:'+b.sessionId;const s=JSON.parse(await redis.get(sk));s.deadline=Date.now()-1;await redis.set(sk,JSON.stringify(s));const expired=await call('/'+b.sessionId);assert.equal(expired.status,'expired');assert.equal(expired.checkoutUrl,undefined);
 assert.equal(await settle(a.orderId,'fixture_trade','6.80'),'credited');assert.equal(await settle(a.orderId,'fixture_trade','6.80'),'already_paid');assert.equal((await call('/'+a.sessionId)).status,'paid');assert.equal((await call('/'+b.sessionId)).status,'paid');
 const late=await call('',{...reopen,requestId:randomUUID(),previousSessionId:b.sessionId});assert.equal(late.status,'paid');assert.equal(late.checkoutUrl,undefined);assert.equal(late.orderId,a.orderId);
 const key = 'lite:entitlement:'+uid;
  const active = JSON.parse(await redis.get(key));
  const next = {requestId:randomUUID(),plan:'year',payType:'alipay'};
  const awaiting = await call('',next);
  await redis.set(key,JSON.stringify({...active,status:'permanent',expiresAt:null}));
  for (const plan of ['month','quarter','year','permanent']) {
    const blocked=await call('',{...next,plan,requestId:randomUUID()});
    assert.equal(blocked.code,409);assert.equal(blocked.serviceCode,'ALREADY_PERMANENT');assert.equal(blocked.checkoutUrl,undefined);
  }
  const resume = {...next,requestId:randomUUID(),previousSessionId:awaiting.sessionId};
  assert.equal((await call('',resume)).code,409);
  assert.equal((await call('',next)).checkoutUrl,undefined);
  const suppressed=await call('/'+awaiting.sessionId);
   assert.equal(suppressed.status,'closed'); assert.equal(suppressed.purchaseBlocked,'permanent'); assert.equal(suppressed.checkoutUrl,undefined);
  assert.equal((await call('',request)).status,'paid');
  assert.equal((await call('',{...resume,requestId:randomUUID(),plan:'month',previousSessionId:a.sessionId})).status,'paid');
  await redis.set(key,JSON.stringify({...active,status:'expired',expiresAt:'2020-01-01T00:00:00.000Z'}));
  const retry = await call('',resume);
  assert.equal(retry.status,'pending'); assert.equal(retry.orderId,awaiting.orderId);
  console.log('PASS concurrent checkout, conflict, channel change, expiry, late payment, permanent blocks all new/payable reopens, paid replays and eligibility changes');
 } finally {server.close();await redis.quit();}
})().catch(e=>{console.error(e);process.exitCode=1});
