'use strict';
const assert=require('node:assert/strict');const {createLiteIdentitySession}=require('../src/main/lite-identity-session');
(async()=>{
 let session,newLogin;
 session=createLiteIdentitySession({login:async input=>({accountId:input.username,token:'fixture-private'}),fetchEntitlement:({signal})=>{signal.addEventListener('abort',()=>{newLogin=session.signIn({username:'newer'});},{once:true});return new Promise(()=>{});}});
 await session.signIn({username:'original'});const access=session.authorize();const stopped=assert.rejects(access,{code:'IDENTITY_SESSION_CHANGED'});
 const older=session.signIn({username:'older'});await assert.rejects(older,{code:'IDENTITY_SESSION_CHANGED'});await newLogin;await stopped;
 assert.equal(session.snapshot().accountId,'newer','abort callback newer login owns independent generation');
 let nested,queries=0,reentrant;
 const response={accountId:'a',product:'lite',status:'active',serverNow:'2026-11-09T05:00:00.000Z',expiresAt:'2026-12-09T05:00:00.000Z',revision:'r',validForMs:1000};
 reentrant=createLiteIdentitySession({clock:()=>0,login:async()=>({accountId:'a',token:'fixture'}),fetchEntitlement:()=>{queries++;nested=reentrant.authorize();nested.catch(()=>{});return Promise.resolve(response);}});
 await reentrant.signIn({});assert.equal((await reentrant.authorize()).allowed,true);assert.equal((await nested).allowed,true);assert.equal(queries,1,'synchronous reentry shares fully initialized promise');
 console.log('LITE_IDENTITY_REENTRY_OK: synchronous abort callback cannot let older login claim new generation');
})().catch(error=>{console.error(error);process.exitCode=1;});
