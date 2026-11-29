import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeErrorDetail, errorDetailText, taskErrorText, taskRetryText } from '../error-detail.mjs';
import { validSnapshot, newTransfers, transferReducer, controlReason, retryText } from '../state.mjs';
const categories = ['tls','timeout','unexpected_eof','connection_refused','connection_reset','connection_aborted','broken_pipe','transport_unknown','http_status','size_mismatch','md5_mismatch','resume_rejected','destination_exists','destination_busy','journal_invalid','invalid_request','filesystem'];
const codes = {tls_certificate_validation:'tls',tls_no_peer_certificate:'tls',tls_peer_alert:'tls',tls_peer_incompatible:'tls',tls_peer_misbehaved:'tls',tls_other:'tls',io_timeout:'timeout',io_unexpected_eof:'unexpected_eof',io_connection_refused:'connection_refused',io_connection_reset:'connection_reset',io_connection_aborted:'connection_aborted',io_broken_pipe:'broken_pipe'};
const labels = ['TLS连接失败','网络操作超时','网络响应意外结束','连接被拒绝','连接被重置','连接中止','连接写入中断','网络传输失败（原因未明确）','HTTP状态：503','响应大小不匹配','参考MD5不匹配','安全续传检查未通过','目标已存在，未覆盖','目标被其他传输占用','传输记录无效','传输请求无效','文件系统操作失败'];
const detail=(category='tls',transport_code=null)=>({version:1,category,http_status:category==='http_status'?503:null,transport_code});
const snap=(extra={})=>({process_epoch:'A',key:{id:'a',generation:1},sequence:1,attempt:1,state:'failed',name:'fixture',bytes:1,received_bytes:1,total:10,store_revision:1,bytes_per_second:0,error:'安全旧错误',...extra});
const retry={budget:{attempts:1,max_attempts:3,waited_ms:0,max_wait_ms:10000},reservation:{reservation_id:'r',delay_ms:2000,not_before_unix_ms:5000},last_failure:'timeout'};
export const invalidDetails = [undefined,null,[],true,1,'tls',{}, {...detail(),version:'1'},{...detail(),version:2},{...detail(),category:'future'}, {...detail(),extra:'SYNTHETIC_MARKER'}, {...detail(),transport_code:'future'}, {...detail(),http_status:401}, {...detail('http_status'),transport_code:'io_timeout'}, ...[null,99,600,200.5,'401',true,NaN,Infinity].map(http_status=>({...detail('http_status'),http_status}))];
test('all 17 fixed categories and 12 codes: complete compatibility matrix',()=>{
 assert.equal(categories.length,17); assert.equal(Object.keys(codes).length,12);
 for(const [i,category] of categories.entries()) {
  const input=Object.freeze(detail(category)); assert.deepEqual(decodeErrorDetail(input),input); assert.equal(errorDetailText(input),labels[i]);
  for(const [code,owner] of Object.entries(codes)) { const d=detail(category,code); assert.equal(decodeErrorDetail(d)!==null,owner===category,`${category}/${code}`); }
 }
 const tlsSub=['证书校验失败','对端未提供证书','收到对端TLS警报','TLS兼容性问题','TLS协议交互异常','其他TLS错误'];
 for(const [i,[code,owner]] of Object.entries(codes).entries()) assert.equal(errorDetailText(detail(owner,code)),owner==='tls'?`TLS连接失败：${tlsSub[i]}`:labels[categories.indexOf(owner)]);
 assert.equal(errorDetailText(detail('tls','tls_certificate_validation')),'TLS连接失败：证书校验失败');
});
test('strict shape/types/status; no accessor execution or arbitrary marker output',()=>{
 for(const d of invalidDetails) assert.equal(decodeErrorDetail(d),null);
 for(const value of [undefined,null,true,{},[],1,NaN,Infinity,'future']) for(const key of ['version','category','transport_code']) {
  if ((key==='version' && value===1) || (key==='transport_code' && value===null)) continue;
  assert.equal(decodeErrorDetail({...detail(),[key]:value}),null);
 }
 for(const category of categories.filter(c=>c!=='http_status')) for(const http_status of [100,599,'200',undefined,false]) assert.equal(decodeErrorDetail({...detail(category),http_status}),null);
 for(const key of Object.keys(detail())) {const missing=detail();delete missing[key];assert.equal(decodeErrorDetail(missing),null);}
 for(const status of [100,401,403,429,599]) { const d={...detail('http_status'),http_status:status}; assert.ok(decodeErrorDetail(d)); assert.match(errorDetailText(d),new RegExp(String(status))); }
 assert.match(errorDetailText({...detail('http_status'),http_status:401}),/认证/);
 assert.match(errorDetailText({...detail('http_status'),http_status:403}),/拒绝/);
 const marker='SYNTHETIC_MARKER https://fixture.invalid/?q=sample <b>sample</b> /fixture/path';
 for(const field of ['category','transport_code','version','http_status','message']) { const d={...detail(),[field]:marker}; assert.equal(errorDetailText(d),''); assert.equal(taskErrorText(snap({error_detail:d})),'安全旧错误'); }
 for(const key of Object.keys(detail())) { const d=detail(); Object.defineProperty(d,key,{get(){throw Error('getter executed');}}); assert.equal(decodeErrorDetail(d),null); }
 const symbol=detail();symbol[Symbol('extra')]=1;assert.equal(decodeErrorDetail(symbol),null);
 const missing=detail();delete missing.http_status;assert.equal(decodeErrorDetail(missing),null);
 assert.equal(decodeErrorDetail(Object.assign(Object.create({}),detail())),null);
});
test('state gating and retry merge preserve countdown, last_failure and budget verbatim',()=>{
 for(const state of ['failed','retrywaiting']) {const t=snap({state,error_detail:detail('timeout','io_timeout'),retry});assert.equal(taskErrorText(t),'网络操作超时');assert.equal(taskRetryText(t,1000),`${retryText(t,1000)}；已知诊断：网络操作超时`);}
 for(const state of ['queued','preparing','running','paused','cancelled','completed']) {const t=snap({state,error_detail:detail(),retry});assert.equal(taskErrorText(t),t.error);assert.equal(taskRetryText(t,1000),retryText(t,1000));}
 for(const control of ['pause','cancel',null,'future']) assert.equal(taskErrorText(snap({control,error_detail:detail()})),'安全旧错误');
 assert.equal(taskErrorText(snap({control:'continue',error_detail:detail()})),'TLS连接失败');
 const t=snap({retry:{...retry,last_failure:'网络操作超时'},error_detail:detail('timeout')});assert.equal(taskRetryText(t,1000),retryText(t,1000));
 const exhausted=snap({retry:{...retry,reservation:null,last_failure:'wait_budget'},error_detail:detail()});assert.ok(taskRetryText(exhausted,1000).startsWith(retryText(exhausted,1000)));
});
test('detail never changes snapshot acceptance, confidence, controls, pending, selection or retry budget',()=>{
 for(const error_detail of [undefined,detail(),...invalidDetails]) {
  const a=snap({retry}),b={...a,error_detail}; assert.equal(validSnapshot(a),validSnapshot(b));
  for(const state of ['failed','retrywaiting','paused','cancelled','completed','running']) for(const action of ['pause','resume','cancel','retry','authorize']) for(const options of [{},{fault:true},{ready:false},{busy:true},{hasRequest:true}]) assert.equal(controlReason({...a,state},action,options),controlReason({...b,state},action,options));
  let x=transferReducer(newTransfers(),{type:'sync-start'}),y=transferReducer(newTransfers(),{type:'sync-start'});
  x=transferReducer(x,{type:'sync-success',generation:1,envelope:{process_epoch:'A',tasks:[a]}});y=transferReducer(y,{type:'sync-success',generation:1,envelope:{process_epoch:'A',tasks:[b]}});
  const strip=s=>({...s,tasks:[...s.tasks].map(([id,t])=>{const {error_detail,...rest}=t;return [id,rest];})}); assert.deepEqual(strip(x),strip(y));assert.equal(retryText(a,1000),retryText(b,1000));
  assert.equal(transferReducer(y,{type:'snapshot',snapshot:{...b,sequence:0}}),y);
 }
});
test('accepted identity only: null/new attempt/new generation/stale/retired/buffer boundaries',()=>{
 let s=transferReducer(newTransfers(),{type:'sync-start'});s=transferReducer(s,{type:'sync-success',generation:1,envelope:{process_epoch:'A',tasks:[snap({error_detail:detail()})]}});
 const send=t=>{s=transferReducer(s,{type:'snapshot',snapshot:t});}; const text=()=>taskErrorText(s.tasks.get('a'));
 send(snap({sequence:2,error_detail:null}));assert.equal(text(),'安全旧错误');send(snap({sequence:1,error_detail:detail()}));assert.equal(text(),'安全旧错误');
 send(snap({sequence:3,attempt:2,state:'queued',error_detail:detail()}));assert.equal(text(),'安全旧错误');
 send(snap({sequence:1,key:{id:'a',generation:2},error_detail:null}));send(snap({sequence:99,error_detail:detail()}));assert.equal(text(),'安全旧错误');
 send(snap({process_epoch:'B',error_detail:detail()}));assert.equal(text(),'安全旧错误');assert.equal(s.buffered.length,1);
 s=transferReducer(s,{type:'sync-start'});s=transferReducer(s,{type:'sync-success',generation:s.syncGeneration,envelope:{process_epoch:'C',tasks:[snap({process_epoch:'C'})]}});send(snap({sequence:100,error_detail:detail()}));assert.equal(text(),'安全旧错误');
});
