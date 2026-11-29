import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Execute the real app and migration modules with a DOM/IPC stub; no native app.
test('stage2_capabilities real app boot passes runtime DTO and revokes on failure', async () => {
  const sourceUrl = new URL('../app.js', import.meta.url);
  const source = (await readFile(sourceUrl,'utf8')).replace(/from '(\.\/[^']+)'/g,(_,p)=>`from '${new URL(p,sourceUrl).href}'`);
  const valid = {contractVersion:1,compatibilityCommit:true,compatibilityHistoryRead:true,compatibilityCommitDisabledReason:null};
  for (const [index,capability,failListener,expected] of [[0,valid,false,true],[1,undefined,false,false],[2,{...valid,contractVersion:99},false,false],[3,valid,true,false]]) {
    const keys = ['window','document','setInterval','clearInterval'];
    const saved = new Map(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
    let doc; const nodes = new Map(), events = new Map(), calls = [];
    class Node {
      constructor(id='') { this.id=id;this.ownerDocument=doc;this.children=[];this.dataset={};this.value='';this.textContent='';this.selectedOptions=[{textContent:'登录'}];this.classList={toggle(){},contains(){return false;}}; }
      set innerHTML(v){this.html=v;} get innerHTML(){return this.html || '';}
      querySelectorAll(){return [];} querySelector(){return null;} contains(){return false;}
      setAttribute(){} removeAttribute(){} getAttribute(){return null;} addEventListener(){}
      append(n){this.children.push(n);} replaceChildren(){this.children=[];}
    }
    doc={visibilityState:'visible',getElementById(id){if(!nodes.has(id))nodes.set(id,new Node(id));return nodes.get(id);},querySelectorAll(){return [];},createElement(tag){const n=new Node();n.tag=tag;return n;},addEventListener(){},removeEventListener(){}};doc.body=new Node();doc.getElementById('account-mode').value='login';
    const bridge={core:{async invoke(command){calls.push(command);if(command==='runtime_info')return {runtime:'stub',version:'test',os:'windows',migrationCapabilities:capability};if(command==='get_preferences')return {};if(command==='list_transfer_snapshot')return {process_epoch:'mock',tasks:[]};if(command==='transfer_summary')return {readyForDownloads:true,running:0};throw Error('unexpected command');}},event:{async listen(){if(failListener)throw Error('synthetic listener failure');return ()=>{};}}};
    try {
      for(const [key,value] of Object.entries({document:doc,window:{__TAURI__:bridge,matchMedia:()=>({matches:false,addEventListener(){}}),addEventListener(k,v){events.set(k,v);}},setInterval(){return 1;},clearInterval(){}}))Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});
      await import(`data:text/javascript;base64,${Buffer.from(source+`\n// scenario ${index}`).toString('base64')}`);
      for(let i=0;i<40;i++)await Promise.resolve();
      const all=[];const walk=n=>{all.push(n);n.children.forEach(walk);};for(const n of nodes.values())walk(n);
      assert.equal(all.some(n=>n.tag==='option'&&n.value==='compatibility_commit_v1'),expected);
      assert.ok(!calls.some(n=>n.includes('legacy')||n.includes('compatibility')));
      events.get('beforeunload')();
    } finally {for(const [k,d] of saved){if(d)Object.defineProperty(globalThis,k,d);else delete globalThis[k];}}
  }
});
