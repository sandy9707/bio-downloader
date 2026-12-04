'use strict';
const {validateLiteEntitlement}=require('./lite-entitlement');
// Private main-process session, not a renderer-controlled settings object.
// Adapters must authenticate with the existing authority; no production URL here.
function createLiteIdentitySession({login,fetchEntitlement,fetchPioneer,fetchStore,fetchCloud,redeemVoucher,uploadLog:uploadLogAdapter=null,sessionStore=null,clock=()=>performance.now(),queryTimeoutMs=10000}){
 if(typeof login!=='function'||typeof fetchEntitlement!=='function')throw Error('身份适配器未配置');
 if(!Number.isSafeInteger(queryTimeoutMs)||queryTimeoutMs<1||queryTimeoutMs>60000)throw Error('权益查询超时配置无效');
 let username="",generation=0,identity=null,cached=null,inflight=null,loginController=null;
 if(sessionStore&&typeof sessionStore.load==='function'){
  try{
   const saved=sessionStore.load();
   if(saved&&saved.accountId&&saved.token){
    identity=require('./shared-identity').normalizeSharedIdentity({accountId:saved.accountId,token:saved.token});
    username=typeof saved.username==='string'?saved.username.trim():'';
   }
  }catch(_){identity=null;username="";}
 }
 const stale=()=>Object.assign(Error('身份会话已变化，请重新操作'),{code:'IDENTITY_SESSION_CHANGED'});
 function snapshot(){return identity?{authenticated:true,accountId:identity.accountId}:{authenticated:false};}
 function invalidate(){
  const expected=++generation;
  const previous=inflight,previousLogin=loginController;
  username="";identity=null;cached=null;inflight=null;loginController=null;
  // External abort callbacks may synchronously start a newer operation.
  previous?.controller.abort(stale());previousLogin?.abort(stale());
  return expected;
 }
 function logout(options){
  invalidate();
  if(options?.persistClear!==false&&sessionStore&&typeof sessionStore.clear==='function'){try{sessionStore.clear();}catch(_){}}
  return snapshot();
 }
 async function signIn(credentials){
  const loginName=credentials?.username;
  const expected=invalidate();if(expected!==generation)throw stale();
  const controller=new AbortController();loginController=controller;let response,timer,abortListener;
  try{
   const cancelled=new Promise((_,reject)=>{abortListener=()=>reject(controller.signal.reason);controller.signal.addEventListener('abort',abortListener,{once:true});});
   const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{const error=Object.assign(Error('登录请求超时'),{code:'IDENTITY_TIMEOUT'});reject(error);controller.abort(error);},queryTimeoutMs);});
   response=await Promise.race([login(credentials,{signal:controller.signal}),cancelled,deadline]);
  }catch(error){
   if(expected!==generation)throw stale();
   const messages={IDENTITY_INPUT_INVALID:'登录请求未被接受，请核对账号和密码后重试',IDENTITY_REJECTED:'账号或密码不正确，请核对后重试',IDENTITY_TIMEOUT:'登录请求超时，请检查网络后重试'};
   const code=Object.hasOwn(messages,error?.code)?error.code:'IDENTITY_UNAVAILABLE';
   throw Object.assign(Error(messages[code]||'登录服务暂不可用，请稍后重试'),{code});
  }
  finally{clearTimeout(timer);controller.signal.removeEventListener('abort',abortListener);if(loginController===controller)loginController=null;}
  if(expected!==generation)throw stale();
  identity=require('./shared-identity').normalizeSharedIdentity(response);username=typeof loginName==='string'?loginName.trim():'';
  if(sessionStore&&typeof sessionStore.save==='function'){try{sessionStore.save({accountId:identity.accountId,token:identity.token,username});}catch(_){}}
  return snapshot();
 }
 async function authorize(force=false){
  if(force===true){if(inflight)await inflight.promise;cached=null;}
  if(!identity)return {allowed:false,status:'unavailable',code:'LOGIN_REQUIRED'};
  const owner=identity,expected=generation,now=clock();
  if(cached){const age=now-cached.started;const result=validateLiteEntitlement(cached.response,{accountId:owner.accountId,elapsedMs:age});if(result.allowed)return result;cached=null;}
  if(inflight&&inflight.owner===owner){const result=await inflight.promise;if(result.allowed&&(expected!==generation||identity!==owner))throw stale();return {...result};}
  let resolveQuery,rejectQuery;
  const pending={owner,promise:new Promise((resolve,reject)=>{resolveQuery=resolve;rejectQuery=reject;}),controller:new AbortController()};
  // Publish a complete promise before the adapter can synchronously reenter.
  inflight=pending;
  query(owner,expected,pending.controller).then(resolveQuery,rejectQuery);
  try{const result=await pending.promise;if(result.allowed&&(expected!==generation||identity!==owner))throw stale();return {...result};}finally{if(inflight===pending)inflight=null;}
 }
 async function query(owner,expected,controller){
  const started=clock();let response,timer,abortListener;
  try{
   const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{const error=Object.assign(Error('权益查询超时'),{code:'MEMBERSHIP_TIMEOUT'});reject(error);controller.abort(error);},queryTimeoutMs);});
   const cancelled=new Promise((_,reject)=>{abortListener=()=>reject(controller.signal.reason);controller.signal.addEventListener('abort',abortListener,{once:true});if(controller.signal.aborted)abortListener();});
   response=await Promise.race([fetchEntitlement({accountId:owner.accountId,token:owner.token,signal:controller.signal}),deadline,cancelled]);
  }
  catch(error){
   if(expected!==generation||identity!==owner)throw stale();
   if(error?.status===401||error?.status===403){logout();return {allowed:false,status:'unavailable',code:'LOGIN_REQUIRED'};}
   return {allowed:false,status:'unavailable',code:'MEMBERSHIP_UNAVAILABLE'};
  }finally{clearTimeout(timer);controller.signal.removeEventListener('abort',abortListener);}
  if(expected!==generation||identity!==owner)throw stale();
  const result=validateLiteEntitlement(response,{accountId:owner.accountId,elapsedMs:clock()-started});
  // Store a copy: an adapter retaining the response cannot extend our cached lease.
  if(result.allowed)cached={response:{accountId:response.accountId,product:response.product,status:response.status,serverNow:response.serverNow,expiresAt:response.expiresAt,revision:response.revision,validForMs:response.validForMs},started};
  return result;
 }
 // Host-only synchronous admission fence. Capture before any owner-policy await;
 // validate the same session and cached authority lease without a second request.
 function captureAuthorization(){
  const expected=generation,owner=identity;
  return ()=>{
   if(expected!==generation||identity!==owner)throw stale();
   if(!owner||!cached)return false;
   return validateLiteEntitlement(cached.response,{accountId:owner.accountId,elapsedMs:clock()-cached.started}).allowed===true;
  };
 }
 async function store(input){
   const expected=generation, owner=identity;
   const value=await fetchStore(owner,input);
   if(expected!==generation || owner!==identity) throw stale();
   if(value.status==='paid') {
     if(inflight) await inflight.promise.catch(()=>{});
     if(expected!==generation || owner!==identity) throw stale();
     cached=null;
     await authorize();
   }
   return value;
 }
 async function pioneer(){
   const expected=generation, owner=identity;
   const value=await fetchPioneer({accountId:owner?.accountId ?? null,token:owner?.token ?? null});
   if(expected!==generation||identity!==owner)throw stale();
   return value;
  }
  async function redeem(code){
    const owner=identity,expected=generation;
    if(!owner)return {success:false,message:'请先登录'};
    if(typeof code!=='string'||!/^LITE-[0-9a-f]{32}$/i.test(code.trim()))return {success:false,message:'请输入 Lite 月、季或年会员券。Pro 兑换码请在 Pro 使用。'};
    try {
      const result=await redeemVoucher({accountId:owner.accountId,token:owner.token,code:code.trim().toUpperCase()});
      if(expected!==generation||owner!==identity)throw stale();
      cached=null;
      return result;
    } catch(error) {
      if(expected!==generation||owner!==identity)throw stale();
      const messages={401:'登录已失效，请重新登录',404:'兑换券无效或不属于当前账号',409:'此券暂不可兑换，请刷新权益并核对有效期和使用状态',429:'操作过于频繁，请稍后再试'};
      return {success:false,message:messages[error.status]||'未能确认兑换结果，请刷新后用同一张券重试'};
    }
  }
  async function cloud(input){
    if(typeof fetchCloud!=='function')throw Object.assign(Error('云下载服务暂不可用'),{code:'CLOUD_UNAVAILABLE'});
    const expected=generation, owner=identity;
    const value=await fetchCloud(owner,input);
    if(expected!==generation || owner!==identity) throw stale();
    return value;
  }
  async function uploadLog(input){
    if(typeof uploadLogAdapter!=='function')throw Object.assign(Error('日志上传服务暂不可用'),{code:'LOG_UNAVAILABLE'});
    const expected=generation, owner=identity;
    if(!owner||!owner.token)throw Object.assign(Error('请先登录账号'),{code:'LOGIN_REQUIRED'});
    const filename=typeof input?.filename==='string'?input.filename.trim():'';
    const content=typeof input?.content==='string'?input.content:'';
    if(!filename||filename.length>256||/[\\/]/.test(filename)||!content||content.length>1572864){
      throw Object.assign(Error('日志文件名或内容无效'),{code:'LOG_INVALID'});
    }
    const value=await uploadLogAdapter({accountId:owner.accountId,token:owner.token,filename,content});
    if(expected!==generation || owner!==identity) throw stale();
    return value;
  }
  const profile=()=>identity?{username,accountId:identity.accountId}:null;
  return {snapshot,signIn,logout,authorize,captureAuthorization,store,cloud,pioneer,redeem,uploadLog,profile};
}
module.exports={createLiteIdentitySession};
