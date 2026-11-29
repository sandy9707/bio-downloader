import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Offline DOM/bridge stub: execute the real app module; no server or browser.
test('real app timer changes only rate/retry text, never invokes; visibility and unload clean up', async () => {
 const globals = new Map(['window','document','performance','setInterval','clearInterval'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
 let now=0, callback, intervalCount=0, clearCount=0, eventSink, unlistenCount=0, doc;
 const invokes=[], listeners=new Map(), windowListeners=new Map();
 class Node {
  constructor(id='') { this.id=id; this.ownerDocument=doc; this.dataset={}; this.value=''; this.textContent=''; this.children=[]; this.handlers=new Map(); this.classList={toggle(){},contains(){return false;}}; this.selectedOptions=[{textContent:'登录'}]; this.writes=0; }
  set innerHTML(value) { this.html=value; this.writes++; if(this.id==='transfer-list') { this.rows=[...value.matchAll(/<article class="transfer-item" data-task="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)].map(m=>{const row=new Node(); row.dataset.task=m[1]; row.rate=new Node(); row.retry=new Node(); row.button=new Node(); row.button.disabled=/<button data-action="pause"[^>]*\bdisabled\b/.test(m[2]); row.button.dataset.action='pause'; row.button.closest=()=>row; row.querySelector=s=>s==='[data-rate]'?row.rate:s==='.retry-text'?row.retry:s.includes('data-action')?row.button:null; return row;}); } }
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
 const snapshot=(extra={})=>({process_epoch:'A',key:{id:'a',generation:1},sequence:1,attempt:1,state:'running',name:'fixture',bytes:1,received_bytes:1,total:10,store_revision:1,bytes_per_second:1024,rate_sample:meta,...extra});
 const bridge={core:{async invoke(command){invokes.push(command); if(command==='runtime_info')return {runtime:'stub',version:'test'}; if(command==='list_transfer_snapshot')return {process_epoch:'A',tasks:[snapshot()]}; if(command==='transfer_summary')return {running:1,readyForDownloads:true}; if(command==='get_preferences')return {}; throw Error(`Unexpected command: ${command}`);}},event:{async listen(name,fn){assert.equal(name,'transfer-snapshot');eventSink=fn;return ()=>unlistenCount++;}}};
 try {
  for(const [key,value] of Object.entries({document:doc,window:{__TAURI__:bridge,matchMedia:()=>({matches:false,addEventListener(){}}),addEventListener(k,f){windowListeners.set(k,f);}},performance:{now:()=>now},setInterval(fn,ms){assert.equal(ms,1000);intervalCount++;callback=fn;return 42;},clearInterval(id){assert.equal(id,42);clearCount++;}}))Object.defineProperty(globalThis,key,{value,configurable:true,writable:true});
  const url=new URL('../app.js',import.meta.url); const source=(await readFile(url,'utf8')).replace(/from '(\.\/[^']+)'/g,(_,p)=>`from '${new URL(p,url).href}'`);
  await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  for(let i=0;i<30;i++)await Promise.resolve();
  assert.equal(intervalCount,1); assert.ok(eventSink); const list=nodes.get('transfer-list'); assert.equal(list.rows.length,1); assert.match(list.rows[0].rate.textContent,/1.00 KiB\/s/);
  const count=invokes.length, writes=list.writes, row=list.rows[0]; row.button.focus(); now=4000;callback();
  assert.match(row.rate.textContent,/已过期/);assert.match(nodes.get('total-speed').textContent,/待确认/);assert.equal(list.writes,writes);assert.equal(doc.activeElement,row.button);assert.equal(invokes.length,count);
  eventSink({payload:snapshot({sequence:2,bytes_per_second:0,rate_sample:{...meta,status:'no_progress',last_progress_age_ms:4000}})});
  assert.match(list.rows[0].rate.textContent,/宿主确认/); now=8000;callback(); assert.match(list.rows[0].rate.textContent,/已过期/);
  eventSink({payload:snapshot({sequence:3,bytes_per_second:0})}); assert.doesNotMatch(list.rows[0].rate.textContent,/无新增/);
  listeners.get('visibilitychange')(); assert.match(list.rows[0].rate.textContent,/尚无已确认/);
  eventSink({payload:snapshot({sequence:3})}); assert.match(list.rows[0].rate.textContent,/尚无已确认/);
  eventSink({payload:snapshot({sequence:4,rate_sample:{...meta,version:99}})}); assert.match(list.rows[0].rate.textContent,/格式未确认/); assert.equal(list.rows[0].button.disabled,false);
  eventSink({payload:snapshot({sequence:5,state:'paused'})}); assert.match(list.rows[0].rate.textContent,/0 B\/s/);
  assert.equal(invokes.length,count); windowListeners.get('beforeunload')(); assert.equal(clearCount,1);assert.equal(unlistenCount,1);assert.equal(listeners.size,0);
 } finally {for(const [key,descriptor] of globals) {if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}}
});
