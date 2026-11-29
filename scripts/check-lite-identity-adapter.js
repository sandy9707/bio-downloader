'use strict';
const assert=require('node:assert/strict');const {createIdentityAdapter}=require('../src/main/api-client');
(async()=>{
 const calls=[];const adapter=createIdentityAdapter({baseUrl:'https://identity.example.invalid/',request:async config=>{calls.push(config);return {status:200,data:{ok:true}};}});
 assert.deepEqual(Object.keys(adapter).sort(),['confirmPasswordReset','login','register','requestPasswordReset'].sort());
 await adapter.login({username:'user',password:'private-password',token:'must-not-forward',packageId:'old-pay'});
 assert.equal(calls[0].url,'https://identity.example.invalid/api/auth/login');assert.deepEqual(Object.keys(calls[0].data).sort(),['username','password','source'].sort());assert.equal(calls[0].maxRedirects,0);assert.equal(calls[0].timeout,10000);
 await adapter.register({username:'user',password:'private-password',email:'u@example.invalid',inviteCode:'ignored'});assert.equal(calls[1].data.inviteCode,undefined);
 await adapter.requestPasswordReset({email:'u@example.invalid'});await adapter.confirmPasswordReset({email:'u@example.invalid',code:'1234',newPassword:'new-password'});
 assert(calls.every(c=>! /consume|speedup|pay|redeem|balance|checkin/.test(c.url)));
 const before=calls.length;await assert.rejects(adapter.login({username:'u',password:''}),{code:'IDENTITY_INPUT_INVALID'});assert.equal(calls.length,before);
 const denied=createIdentityAdapter({baseUrl:'https://identity.example.invalid/',request:async()=>{throw {message:'private-password',response:{status:401,data:{token:'private'}}};}});
 await assert.rejects(denied.login({username:'u',password:'private-password'}),error=>error.status===401&&!JSON.stringify(error).includes('private')&&!error.message.includes('private'));
 for(const baseUrl of ['http://identity.example.invalid/','https://user:pass@identity.example.invalid/','https://identity.example.invalid/path','https://identity.example.invalid/?token=secret'])assert.throws(()=>createIdentityAdapter({baseUrl,request:async()=>{}}));
 for(const baseUrl of ['https://@identity.example.invalid/','https://identity.example.invalid/?','https://identity.example.invalid/#',' https://identity.example.invalid/','https://identity.example.invalid/\n',undefined,{toString:()=> 'https://identity.example.invalid/'}])assert.throws(()=>createIdentityAdapter({baseUrl,request:async()=>{}}));
 for(const status of [undefined,302,401,500]){const badStatus=createIdentityAdapter({baseUrl:'https://identity.example.invalid/',request:async()=>({status,data:{accountId:'a',token:'must-not-accept'}})});await assert.rejects(badStatus.login({username:'u',password:'p'}));}
 for(const data of [{success:false,accountId:'a',token:'forged'},{success:true,error:'refused',accountId:'a',token:'forged'}]){const refused=createIdentityAdapter({baseUrl:'https://identity.example.invalid/',request:async()=>({status:200,data})});await assert.rejects(refused.login({username:'u',password:'p'}),{code:'IDENTITY_UNAVAILABLE'});}
 let receivedSignal;const linkedAdapter=createIdentityAdapter({baseUrl:'https://identity.example.invalid/',request:async config=>{receivedSignal=config.signal;return {status:200,data:{accountId:'a',token:'fixture-only'}};}});
 const session=require('../src/main/lite-identity-session').createLiteIdentitySession({login:linkedAdapter.login,fetchEntitlement:async()=>({isActive:true})});
 assert.equal((await session.signIn({username:'u',password:'p'})).accountId,'a');assert(receivedSignal instanceof AbortSignal);assert(!JSON.stringify(session.snapshot()).includes('fixture-only'));assert.equal((await session.authorize()).allowed,false,'old successful identity is not Lite entitlement');
 console.log('LITE_IDENTITY_ADAPTER_OK: reused original auth routes only, explicit HTTPS authority, no redirects or old billing routes, bounded requests and redacted errors (injected network)');
})().catch(error=>{console.error(error);process.exitCode=1;});
