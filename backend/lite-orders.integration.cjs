'use strict';
// Run against an empty disposable local Redis on an explicit mapped port.
const assert=require('node:assert/strict');
const express=require('express');
const Redis=require('ioredis');
const {register}=require('./lite-orders.cjs');
(async()=>{
 const socket=process.env.LITE_QA_REDIS_SOCKET, port=Number(process.env.LITE_QA_REDIS_PORT);
 assert(socket?.startsWith('/') || (Number.isInteger(port) && port>=1024 && port<=65535),'Specify a disposable local Redis');
 const redis=socket?new Redis(socket):new Redis(port,'127.0.0.1'); assert.equal(await redis.dbsize(),0);
 const app=express();app.use(express.json());const uid='800000001', token='fixture-token';
 await redis.mset('token:'+token,JSON.stringify({token,username:'fixture'}),'user:fixture',JSON.stringify({token,username:'fixture',uid}));
 const pass=(req,res,next)=>next();let reply={status:'NOT_PAID'};
 const {settle}=register({app,redis,getRedisKey:s=>s,apiLimiter:pass,redisHealthCheck:pass,buildEpayCheckoutUrl:()=> 'https://merchant.invalid/submit.php',queryEpayOrder:async()=>reply});
 const server=app.listen(0,'127.0.0.1');await new Promise(f=>server.once('listening',f));
 const api=async(path,body,account=uid)=>{const res=await fetch(`http://127.0.0.1:${server.address().port}/api/lite/`+path,{method:body?'POST':'GET',headers:{authorization:'Bearer '+token,'x-lite-account-id':account,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});return [res.status,await res.json()]};
 try{
 const {initializePioneers}=require('./pioneer-backfill.cjs');
 assert.equal((await api('pioneer'))[0],503);
 const hist=async(n,accountId,status)=>{const orderId='LITE_'+n.toString(16).padStart(32,'0'); const order={orderId,orderType:'lite_membership',accountId,status,plan:'permanent',amountCents:3980,paidAt:new Date(1700000000000+n).toISOString(),tradeNo:'historical-'+n}; await redis.set('order:'+orderId,JSON.stringify(order));if(status==='paid') await redis.set('lite:merchant-trade:'+order.tradeNo,orderId);return order;};
 await hist(1,'47001','paid'); await hist(2,'47001','paid'); await hist(3,'47002','pending');
 assert.deepEqual(await initializePioneers(redis,s=>s),{initialized:true,claimed:1});
 assert.deepEqual(await initializePioneers(redis,s=>s),{initialized:false,claimed:1});
 assert.equal((await api('pioneer'))[1].rank,null);
 assert.equal((await api('plans',null,'999999'))[0],401);
 const plans=(await api('plans'))[1].plans;assert.deepEqual(plans.map(x=>x.amountCents),[680,1980,3980,3980]);
 assert.equal((await api('orders',{plan:'month',payType:'wxpay',amountCents:1}))[0],400);
 const buy=async(plan)=>(await api('orders',{plan,payType:'alipay'}))[1];
 const pending=await Promise.all(Array.from({length:24},()=>buy('month')));assert.equal(new Set(pending.map(p=>p.orderId)).size,1);
 const o=pending[0];assert.equal(o.amountCents,680);assert.equal(await settle(o.orderId,'qa-1','6.7'),'amount_mismatch');
 const results=await Promise.all(Array.from({length:24},()=>settle(o.orderId,'qa-1','6.80')));assert.equal(results.filter(x=>x==='credited').length,1);assert.equal(results.filter(x=>x==='already_paid').length,23);
 assert.equal((await api('orders/'+o.orderId))[1].status,'paid');
 const renew=await buy('month');assert.equal(renew.amountCents,980);
 const quarter=await buy('quarter');const old=JSON.parse(await redis.get('lite:entitlement:'+uid));
 assert.equal(await settle(renew.orderId,'qa-1','9.80'),'error');
 const both=await Promise.all([settle(renew.orderId,'qa-renew','9.80'),settle(quarter.orderId,'qa-quarter','19.80')]);assert.deepEqual(both,['credited','credited']);
 assert.equal(Date.parse(JSON.parse(await redis.get('lite:entitlement:'+uid)).expiresAt)-Date.parse(old.expiresAt),120*86400000);
 const outstanding=await buy('year');
  const permanent=await buy('permanent');reply={status:'TRADE_SUCCESS',trade_no:'qa-permanent',money:'39.80'};
 assert.equal((await api('orders/'+permanent.orderId))[1].status,'paid');assert.equal(JSON.parse(await redis.get('lite:entitlement:'+uid)).status,'permanent');
 for (const plan of ['month','quarter','year','permanent']) {
   const [status, body] = await api('orders',{plan,payType:'alipay'});
   assert.equal(status,409); assert.equal(body.code,'ALREADY_PERMANENT'); assert.equal(body.checkoutUrl,undefined);
  }
  reply={status:'NOT_PAID'};
  const hidden = (await api('orders/'+outstanding.orderId))[1];
  assert.equal(hidden.status,'closed'); assert.equal(hidden.checkoutUrl,undefined);
  assert.equal((await api('orders/'+permanent.orderId))[1].status,'paid');
  assert.equal((await api('plans'))[1].plans[0].originalPriceCents,980);
 assert.equal((await api('pioneer'))[1].rank,2);
 const ledger='lite:pioneer:ranks:v1';for(let i=3;i<=199;i++)await redis.zadd(ledger,i,'seed-'+i);
 const boundary=await Promise.all(Array.from({length:8},(_,i)=>hist(10+i,String(48000+i),'pending')));
 const last=await Promise.all(boundary.map(o=>settle(o.orderId,o.tradeNo,'39.80')));
 assert(last.every(x=>x==='credited'));assert.equal(await redis.zcard(ledger),200);
 assert.equal((await api('plans'))[1].plans.find(p=>p.plan==='permanent').amountCents,9900);
 assert.equal((await api('pioneer'))[1].remaining,0);
 const anon=await fetch(`http://127.0.0.1:${server.address().port}/api/lite/pioneer`);assert.deepEqual(await anon.json(),{product:'lite',capacity:200,claimed:200,remaining:0,amountCents:9900});
 const newUid='800000002'; await redis.set('user:fixture',JSON.stringify({token,username:'fixture',uid:newUid}));
 const fullPrice=(await api('orders',{plan:'permanent',payType:'wxpay'},newUid))[1];assert.equal(fullPrice.amountCents,9900);assert.equal(await settle(fullPrice.orderId,'sold-out','39.80'),'amount_mismatch');assert.equal(await settle(fullPrice.orderId,'sold-out','99.00'),'credited');assert.equal((await api('pioneer',null,newUid))[1].isPioneer,false);
 console.log('PASS auth, prices, 24-way reserve, amount rejection, trade replay, 24-way settlement, renewal stacking, active reconciliation, permanent guard');
 }finally{server.close();await redis.quit();}
})().catch(e=>{console.error(e);process.exitCode=1});
