import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Offline DOM/bridge stub: execute the real app module; no server or browser.
test('real app error detail preserves controls and timer/invoke counts', async () => {
 const globals = new Map(['window','document','performance','setInterval','clearInterval'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 let now=0, callback, intervalCount=0, clearCount=0, eventSink, unlistenCount=0, doc;
 const invokes=[], listeners=new Map(), windowListeners=new Map();
 class Node {
  constructor(id='') { this.id=id; this.ownerDocument=doc; this.dataset={}; this.value=''; this.textContent=''; this.children=[]; this.handlers=new Map(); this.classList={toggle(){},contains(){return false;}}; this.selectedOptions=[{textContent:'登录'}]; this.writes=0; }
  set innerHTML(value) { this.html=value; this.writes++; if(this.id==='transfer-list') { this.rows=[...value.matchAll(/<article class="transfer-item" data-task="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)].map(m=>{const row=new Node(); row.dataset.task=m[1]; row.rate=new Node(); row.retry=new Node(); row.error=new Node(); row.button=new Node(); row.button.disabled=/<button data-action="pause"[^>]*\bdisabled\b/.test(m[2]); row.button.dataset.action='pause'; row.button.closest=()=>row; row.querySelector=s=>s==='[data-rate]'?row.rate:s==='.retry-text'?row.retry:s==='[data-error-text]'?row.error:s.includes('data-action')?row.button:null; return row;}); } }
  get innerHTML(){return this.html||'';}
  querySelectorAll(s){return s==='[data-task]'?this.rows||[]:[];}
  querySelector(){return null;}
  setAttribute(){} removeAttribute(){} getAttribute(){return null;}
  append(n){this.children.push(n);} replaceChildren(){this.children=[];} contains(){return false;}
  addEventListener(k,f){this.handlers.set(k,f);} focus(){doc.activeElement=this;}
 }
 const nodes=new Map();
 doc={visibilityState:'visible',activeElement:null,getElementById(id){if(!nodes.has(id))nodes.set(id,new Node(id)); return nodes.get(id);},querySelectorAll(){return [];},createElement(){return new Node();},addEventListener(k,f){listeners.set(k,f);},removeEventListener(k,f){assert.equal(listeners.get(k),f);listeners.delete(k);}};
 doc.body=new Node();
 doc.getElementById('account-mode').value='login';
 const meta={version:1,window_ms:4000,bucket_ms:250,sample_age_ms:0,last_progress_age_ms:0,status:'fresh'};
 const snapshot=(extra={})=>({process_epoch:'A',key:{id:'a',generation:1},sequence:1,attempt:1,state:'retrywaiting',name:'fixture',bytes:1,received_bytes:1,total:10,store_revision:1,bytes_per_second:1024,rate_sample:meta,error:'安全旧错误',error_detail:{version:1,category:'tls',http_status:null,transport_code:'tls_certificate_validation'},retry:{budget:{attempts:1,max_attempts:3,waited_ms:0,max_wait_ms:10000},reservation:{reservation_id:'r',delay_ms:2000,not_before_unix_ms:Date.now()+100000},last_failure:'timeout'},...extra});
 const bridge={core:{async invoke(command){invokes.push(command); if(command==='runtime_info')return {runtime:'stub',version:'test'}; if(command==='list_transfer_snapshot')return {process_epoch:'A',tasks:[snapshot()]}; if(command==='transfer_summary')return {running:1,readyForDownloads:true}; if(command==='get_preferences')return {}; throw Error(`Unexpected command: ${command}`);}},event:{async listen(name,fn){assert.equal(name,'transfer-snapshot');eventSink=fn;return ()=>unlistenCount++;}}};
 try {
  for(const [key,value] of Object.entries({document:doc,window:{__TAURI__:bridge,matchMedia:()=>({matches:false,addEventListener(){}}),addEventListener(k,f){windowListeners.set(k,f);}},performance:{now:()=>now},setInterval(fn,ms){assert.equal(ms,1000);intervalCount++;callback=fn;return 42;},clearInterval(id){assert.equal(id,42);clearCount++;}}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  const url=new URL('../app.js',import.meta.url); const source=(await readFile(url,'utf8')).replace(/from '(\.\/[^']+)'/g,(_,p)=>`from '${new URL(p,url).href}'`);
  await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  for(let i=0;i<30;i++)await Promise.resolve();
  assert.equal(intervalCount,1);assert.ok(eventSink);const list=nodes.get('transfer-list');
  assert.equal(list.rows[0].error.textContent,'TLS连接失败：证书校验失败');assert.equal(list.rows[0].button.disabled,false);
  assert.match(list.rows[0].retry.textContent,/秒后等待调度.*重试 1\/3.*原因：timeout.*已知诊断：TLS连接失败/);
  assert.doesNotMatch(list.innerHTML,/证书校验失败/);assert.match(list.innerHTML,/data-error-text/);
  assert.equal(list.rows[0].error.hidden,false);
  const count=invokes.length,writes=list.writes,row=list.rows[0];row.button.focus();callback();assert.equal(list.writes,writes);assert.equal(doc.activeElement,row.button);assert.match(row.retry.textContent,/已知诊断/);
  for(const [i,d] of [null,undefined,{version:99},{version:1,category:'tls',http_status:null,transport_code:null,extra:'SYNTHETIC_MARKER'}].entries()) {
   eventSink({payload:snapshot({sequence:i+2,error_detail:d})});assert.equal(list.rows[0].error.textContent,'安全旧错误');assert.equal(list.rows[0].button.disabled,false);assert.doesNotMatch(list.rows[0].retry.textContent,/已知诊断|SYNTHETIC_MARKER/);
  }
  eventSink({payload:snapshot({sequence:1})});assert.equal(list.rows[0].error.textContent,'安全旧错误');
  eventSink({payload:snapshot({sequence:6})});assert.match(list.rows[0].error.textContent,/证书校验失败/);
  eventSink({payload:snapshot({sequence:7,persistence_fault:'fixture保存故障',needs_authorization:true})});assert.equal(list.rows[0].button.disabled,true);assert.match(list.rows[0].error.textContent,/证书校验失败/);assert.equal(nodes.get('persistence-warning').hidden,false);
  for(const [i,state] of ['queued','preparing','running','paused'].entries()) {eventSink({payload:snapshot({sequence:8+i,state})});assert.equal(list.rows[0].error.textContent,'安全旧错误');}
  eventSink({payload:snapshot({sequence:1,key:{id:'a',generation:2},error_detail:null})});assert.equal(list.rows[0].error.textContent,'安全旧错误');eventSink({payload:snapshot({sequence:99})});assert.equal(list.rows[0].error.textContent,'安全旧错误');
  assert.equal(invokes.length,count);assert.equal(intervalCount,1);windowListeners.get('beforeunload')();assert.equal(clearCount,1);assert.equal(unlistenCount,1);
 } finally {for(const [key,descriptor] of globals) {if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}}
});
