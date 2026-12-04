'use strict';
// Install only from a trusted host with a private per-owner session. This does
// not expose the legacy API module or authorize renderer-supplied identities.
const CHANNELS=Object.freeze(['lite-identity-login','lite-identity-logout','lite-identity-state','lite-membership-status','lite-store','lite-cloud','lite-pioneer-status','lite-voucher-redeem','lite-upload-log','lite-account-profile']);
function registerLiteIdentityHandlers(ipc,{session,authorizeSender}){
 if(!session||typeof authorizeSender!=='function'||!ipc||typeof ipc.handle!=='function')throw Error('身份IPC宿主未配置');
 const state=()=>{const value=session.snapshot();return value?.authenticated===true&&typeof value.accountId==='string'&&value.accountId.length>0&&value.accountId.length<=256?{authenticated:true,accountId:value.accountId}:{authenticated:false};};
 const handlers={
  'lite-identity-login':async(_,input)=>{
   if(!input||typeof input.username!=='string'||!input.username.trim()||input.username.length>256||typeof input.password!=='string'||!input.password.length||input.password.length>1024)throw Object.assign(Error('登录参数无效'),{code:'IDENTITY_INPUT_INVALID'});
   await session.signIn({username:input.username,password:input.password});
   return state();
  },
  'lite-identity-logout':async()=>{session.logout();return state();},
  'lite-identity-state':async()=>state(),
  'lite-store':async(_,input)=>session.store(input),
  'lite-cloud':async(_,input)=>session.cloud(input),
  'lite-pioneer-status':async()=>session.pioneer(),
  'lite-account-profile':async()=>session.profile(),
  'lite-voucher-redeem':async(_,code)=>session.redeem(code),
  'lite-upload-log':async(_,input)=>session.uploadLog(input),
  'lite-membership-status':async(_,force)=>{
   const value=await session.authorize(force===true);
   // Explicit projection: a future adapter must not accidentally expose secrets.
   return {allowed:value.allowed===true,status:value.status,code:value.code||null,...(value.allowed===true?{accountId:value.accountId,revision:value.revision,expiresAt:value.expiresAt,remainingLeaseMs:value.remainingLeaseMs}:value.status==='expired' && typeof value.expiresAt==='string'?{expiresAt:value.expiresAt}:{})};
  }
 };
 const installed=[];let mutationEpoch=0;
 try{
  for(const channel of CHANNELS){
   ipc.handle(channel,async(event,input)=>{
    // Local IPC ownership is separate from membership authentication.
    const enteredEpoch=mutationEpoch;
    let owned=false;
    try{owned=await authorizeSender(event)===true;}catch(_){/* owner failure is denied, never leak policy details */}
    if(!owned)throw Object.assign(Error('无权访问该身份会话'),{code:'IDENTITY_SENDER_DENIED'});
    try{
     if(enteredEpoch!==mutationEpoch)throw Object.assign(Error('stale identity operation'),{code:'IDENTITY_SESSION_CHANGED'});
     if(channel==='lite-identity-login'||channel==='lite-identity-logout')mutationEpoch++;
     return await handlers[channel](event,input);
    }
    catch(error){if(channel==='lite-store') {
        const messages={LOGIN_REQUIRED:'请先登录账号',ORDER_CONFLICT:'订单状态已改变，请刷新商店后重试',ORDER_NOT_FOUND:'订单不存在或已失效',STORE_INVALID:'订单数据校验失败',IDENTITY_SESSION_CHANGED:'账号已切换，请重新选择套餐'};
        throw Error(messages[error?.code]||'暂时无法连接会员商店，请重试');
      }
      if(channel==='lite-cloud') {
        if(error?.code==='CLOUD_SERVER_ERROR'&&typeof error.serverMessage==='string'&&error.serverMessage.trim()){
          throw Error(error.serverMessage.trim().slice(0,200));
        }
        const messages={CLOUD_LOGIN_REQUIRED:'请先在「我的」中登录账号',CLOUD_INVALID:error?.message||'请求参数无效，请核对输入',IDENTITY_SESSION_CHANGED:'账号已切换，请刷新后重试'};
        throw Error(messages[error?.code]||'云下载服务暂不可用，请稍后重试');
      }
      if(channel==='lite-upload-log') {
        if(error?.code==='LOG_SERVER_ERROR'&&typeof error.serverMessage==='string'&&error.serverMessage.trim()){
          throw Error(error.serverMessage.trim().slice(0,200));
        }
        const messages={LOGIN_REQUIRED:'请先在「我的」中登录账号后再上传日志',LOG_INVALID:'日志文件名或内容无效（单文件不超过 1.5 MiB）',IDENTITY_SESSION_CHANGED:'账号已切换，请重新上传'};
        throw Error(messages[error?.code]||'日志上传服务暂不可用，请稍后重试');
      }
      const messages={IDENTITY_INPUT_INVALID:'登录请求未被接受，请核对账号和密码后重试',IDENTITY_SESSION_CHANGED:'身份会话已变化，请重新操作',IDENTITY_UNAVAILABLE:'身份服务暂不可用',IDENTITY_INVALID:'身份服务暂不可用',...(channel==='lite-identity-login'?{IDENTITY_REJECTED:'账号或密码不正确，请核对后重试',IDENTITY_TIMEOUT:'登录请求超时，请检查网络后重试'}:{})};
       const code=Object.hasOwn(messages,error?.code)?error.code:'IDENTITY_UNAVAILABLE';
       // Project fixed messages again at IPC; never forward adapter text. Rust
       // currently preserves only this message, so its exact safe wording matters.
       throw Object.assign(Error(messages[code]),{code});}
   });
   installed.push(channel);
  }
 }catch(error){for(const channel of installed)ipc.removeHandler?.(channel);throw error;}
 return ()=>{for(const channel of installed)ipc.removeHandler?.(channel);};
}
module.exports={registerLiteIdentityHandlers,CHANNELS};
