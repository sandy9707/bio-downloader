'use strict';
// Actual account listener in a VM; synthetic rejected calls only. No network/login/profile writes.
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../renderer.js'),'utf8');
async function harness(error,login){ 
 const nodes=new Map(),listeners=new Map(),opened=[];
 const el=id=>{if(!nodes.has(id))nodes.set(id,{style:{},dataset:{},value:'',classList:{contains:()=>false},addEventListener(name,fn){this[name]=fn;},focus(){}});return nodes.get(id);};
 const window={addEventListener:(name,fn)=>{const old=listeners.get(name);listeners.set(name,old?async()=>{await old();await fn();}:fn);},api:{liteIdentityState:async()=>({authenticated:false}),liteIdentityLogin:login|| (async()=>{throw error;}),liteIdentityLogout:async()=>{},liteMembershipStatus:async()=>({allowed:false}),openExternalUrl:async url=>{opened.push(url);return {success:true};}}};
 const ctx=vm.createContext({window,document:{getElementById:el,querySelectorAll:()=>[],addEventListener(){}},MutationObserver:class{observe(){}},showToast(){},URL});
 vm.runInContext(source.slice(source.indexOf('// tests must not depend on identity availability.')),ctx);
 await listeners.get('DOMContentLoaded')();el('liteAccountUsername').value='synthetic';el('liteAccountPassword').value='not-a-real-credential';
 await el('liteAccountForm').submit({preventDefault(){}});
 return {status:el('liteAccountStatus').textContent,el,opened,window};
}
(async()=>{
 for(const [error,expected] of [[{code:'IDENTITY_TIMEOUT',message:'RAW_SECRET'},/超时.*网络/],[{code:'IDENTITY_REJECTED',message:'RAW_SECRET'},/账号或密码不正确/],[{message:'账号或密码不正确，请核对后重试'},/账号或密码不正确/],['登录请求超时，请检查网络后重试',/超时.*网络/],[{code:'UNKNOWN',message:'RAW_SECRET'},/服务暂不可用/],[{message:'prefix 登录请求超时，请检查网络后重试 RAW_SECRET'},/服务暂不可用/]]){
  const h=await harness(error);assert.match(h.status,expected);assert.doesNotMatch(h.status,/RAW_SECRET/);assert.equal(h.el('liteAccountPassword').value,'');
 }
 // Actual session -> IPC -> sidecar JSON -> Rust message projection -> renderer.
 const {createLiteIdentitySession}=require('../src/main/lite-identity-session');
 const {registerLiteIdentityHandlers}=require('../src/main/lite-identity-ipc');
 const rust=fs.readFileSync(require.resolve('../desktop-tauri/src-tauri/src/bridge.rs'),'utf8');
 assert(rust.includes('frame["error"]["message"].as_str()'),'projection must follow current Rust bridge');
 for(const [code,message,expected] of [
  ['IDENTITY_REJECTED','RAW_SECRET',/账号或密码不正确/],
  ['IDENTITY_TIMEOUT','RAW_SECRET',/超时.*网络/],
  ['UNKNOWN','prefix 登录请求超时，请检查网络后重试 RAW_SECRET',/服务暂不可用/],
  [undefined,'账号或密码不正确，请核对后重试 RAW_SECRET',/服务暂不可用/]
 ]){
  const handlers=new Map();const session=createLiteIdentitySession({login:async()=>{throw Object.assign(Error(message),{code});},fetchEntitlement:async()=>{throw Error('must not query');}});
  registerLiteIdentityHandlers({handle:(name,fn)=>handlers.set(name,fn)},{session,authorizeSender:()=>true});
  const integrated=await harness(null,async credentials=>{
   try{return await handlers.get('lite-identity-login')({},{...credentials});}
   catch(error){const frame=JSON.parse(JSON.stringify({error:{message:error.message,code:error.code}}));throw frame.error.message;}
  });
  assert.match(integrated.status,expected,`session/IPC/Rust/renderer ${code}`);assert.doesNotMatch(integrated.status,/RAW_SECRET|prefix/);
 }
 const {createIdentityAdapter}=require('../src/main/api-client');
 for(const httpStatus of [400,401,403,429,500,200]){
  const adapter=createIdentityAdapter({baseUrl:'https://fixture.invalid',request:async()=>{if(httpStatus===200)return {status:200,data:{success:false,error:'RAW_SECRET'}};throw Object.assign(Error('RAW_SECRET'),{response:{status:httpStatus,data:{error:'RAW_SECRET'}}});}});
  const session=createLiteIdentitySession({login:adapter.login,fetchEntitlement:async()=>{throw Error('must not query');}}),handlers=new Map();
  registerLiteIdentityHandlers({handle:(n,f)=>handlers.set(n,f)},{session,authorizeSender:()=>true});
  const h=await harness(null,async credentials=>{try{return await handlers.get('lite-identity-login')({},{...credentials});}catch(e){throw JSON.parse(JSON.stringify({message:e.message,code:e.code})).message;}});
  assert.match(h.status,httpStatus===400?/登录请求未被接受，请核对账号和密码后重试/:httpStatus===401||httpStatus===403?/账号或密码不正确/:/服务暂不可用/,`HTTP ${httpStatus} full chain`);assert.doesNotMatch(h.status,/RAW_SECRET/);
 }
 const h=await harness(Error('offline'));await h.el('liteAccountRegister').click();assert.deepEqual(h.opened,['https://biodown.ye.aimeals.cn/downloads/lite/user.html']);
 h.window.api.openExternalUrl=async()=>{throw Error('RAW_SECRET');};await h.el('liteAccountRegister').click();assert.match(h.el('liteAccountStatus').textContent,/无法打开.*biodown/);assert.doesNotMatch(h.el('liteAccountStatus').textContent,/RAW_SECRET/);
 const html=fs.readFileSync(require.resolve('../index.html'),'utf8');assert.match(html,/Pro.*账号.*登录/);assert.match(html,/注册/);assert.doesNotMatch(html,/忘记密码|找回密码/);
 console.log('PASS safe login code/message classification, redaction, credential clearing and official registration external action');
})().catch(e=>{console.error(e);process.exitCode=1;});
