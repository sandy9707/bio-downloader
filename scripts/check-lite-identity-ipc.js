'use strict';
const assert=require('node:assert/strict');const {registerLiteIdentityHandlers,CHANNELS}=require('../src/main/lite-identity-ipc');const {createLiteIdentitySession}=require('../src/main/lite-identity-session');
(async()=>{
 const handlers=new Map(),ipc={handle:(name,fn)=>{if(handlers.has(name))throw Error('duplicate');handlers.set(name,fn);},removeHandler:name=>handlers.delete(name)};let logins=0;
 const session=createLiteIdentitySession({login:async input=>{logins++;assert.deepEqual(Object.keys(input).sort(),['password','username']);return {accountId:'a',token:'private-secret'};},fetchEntitlement:async()=>({isActive:true,token:'private-secret'})});
 const owner={},remove=registerLiteIdentityHandlers(ipc,{session,authorizeSender:event=>event.sender===owner});
 assert.deepEqual([...handlers.keys()],CHANNELS);assert.equal(handlers.has('api-create-order'),false);
 const call=(name,input,sender=owner)=>handlers.get(name)({sender},input);
 await assert.rejects(call('lite-identity-login',{username:'u',password:'p'},{}),{code:'IDENTITY_SENDER_DENIED'});assert.equal(logins,0);
 const result=await call('lite-identity-login',{username:'u',password:'p',token:'forged',accountId:'other',membership:{permanent:true}});assert.deepEqual(result,{authenticated:true,accountId:'a'});assert(!JSON.stringify(result).includes('private-secret'));
 const permission=await call('lite-membership-status',{token:'forged',allowed:true});assert.equal(permission.allowed,false);assert(!JSON.stringify(permission).includes('private-secret'));
 assert.equal((await call('lite-identity-state')).authenticated,true);await call('lite-identity-logout');assert.equal((await call('lite-identity-state')).authenticated,false);
 remove();assert.equal(handlers.size,0);
 const failing={snapshot:()=>({}),signIn:async()=>{throw Error('private-secret in adapter error');}};registerLiteIdentityHandlers(ipc,{session:failing,authorizeSender:()=>true});await assert.rejects(call('lite-identity-login',{username:'u',password:'p'}),error=>!error.message.includes('private-secret')&&error.code==='IDENTITY_UNAVAILABLE');
 for(const name of [...handlers.keys()])ipc.removeHandler(name);
 const noisy={snapshot:()=>({authenticated:true,accountId:'safe',token:'private-secret',nested:{password:'private-secret'}}),signIn:async()=>{},logout:()=>{},authorize:async()=>({allowed:false,status:'unavailable'})};
 const removeNoisy=registerLiteIdentityHandlers(ipc,{session:noisy,authorizeSender:()=>true});
 for(const name of ['lite-identity-login','lite-identity-state','lite-identity-logout']){const value=await call(name,{username:'u',password:'p'});assert.deepEqual(value,{authenticated:true,accountId:'safe'});}
 removeNoisy();const preexisting=()=>{};handlers.set('lite-identity-state',preexisting);
 assert.throws(()=>registerLiteIdentityHandlers(ipc,{session,authorizeSender:()=>true}),/duplicate/);assert.equal(handlers.size,1);assert.equal(handlers.get('lite-identity-state'),preexisting);
 handlers.clear();registerLiteIdentityHandlers(ipc,{session,authorizeSender:async()=>{throw Error('private-secret in sender policy');}});
 await assert.rejects(call('lite-identity-state'),error=>error.code==='IDENTITY_SENDER_DENIED'&&!error.message.includes('private-secret'));
 handlers.clear();let releaseGate;const delayedSender={};registerLiteIdentityHandlers(ipc,{session,authorizeSender:event=>event.sender===delayedSender?new Promise(resolve=>{releaseGate=resolve;}):true});
 const delayedLogin=call('lite-identity-login',{username:'u',password:'p'},delayedSender);const staleLogin=assert.rejects(delayedLogin,{code:'IDENTITY_SESSION_CHANGED'});
 await call('lite-identity-logout');releaseGate(true);await staleLogin;assert.equal(session.snapshot().authenticated,false,'late owner gate cannot resurrect login after logout');
 console.log('LITE_IDENTITY_IPC_OK: four minimal channels, owner gate before login, input identity ignored, private response/error projection, unregister (isolated host, no live registration)');
})().catch(error=>{console.error(error);process.exitCode=1;});
