import test from 'node:test';import assert from 'node:assert/strict';
import {newProbe,probeReason,beginProbe,finishProbe} from '../probe.mjs';
const draft=()=>({id:'q1:0',access:'public',size:null,selected:false,sourceIndex:0,sources:[{url:'https://example.invalid/a',protocol:'https',pending:true,available:false},{url:'https://example.invalid/b',protocol:'https',pending:true,available:false}]});
const result=c=>({queryGeneration:c.queryGeneration,sourceIdentity:c.sourceIdentity,pending:false,available:true,access:'public',observedSize:123,validator:null,error:null,stopQuery:false,httpStatus:200});
test('probe exact camel payload and duplicate busy / FTP / unsafe size rejected',()=>{
 const d=draft(),p=beginProbe(newProbe(),d,7);assert.deepEqual(p.request,{queryGeneration:7,sourceIdentity:'q1:0:0:1',url:d.sources[0].url,access:'public',expectedSize:null});
 assert.throws(()=>beginProbe(p.state,d,7));d.sources[0].protocol='ftp';assert.ok(probeReason(newProbe(),d));d.sources[0].protocol='https';d.size=Number.MAX_SAFE_INTEGER+1;assert.throws(()=>beginProbe(newProbe(),d,7));
});
test('header result changes only captured source, not unknown size or MD5',()=>{
 const d=draft(),p=beginProbe(newProbe(),d,1),r=finishProbe(p.state,[d],p.capture,result(p.capture),1);assert.equal(r.drafts[0].sources[0].available,true);assert.equal(r.drafts[0].sources[1].pending,true);assert.equal(r.drafts[0].size,null);assert.equal(r.drafts[0].selected,false);
});
test('late query, changed source and ABA revision cannot adopt old success',()=>{
 const d=draft(),p=beginProbe(newProbe(),d,1);
 for(const [next,g] of [[d,2],[{...d,sourceIndex:1},1],[{...d,selectionRevision:2},1]]) {const r=finishProbe(p.state,[next],p.capture,result(p.capture),g);assert.equal(r.drafts[0].sources[0].pending,true);assert.equal(r.state.busy,null);}
});
test('403 stopQuery invalidates all candidates in same batch even after source switch; no transfer action',()=>{
 const d=draft(),p=beginProbe(newProbe(),d,1),other={...draft(),id:'q1:1',selected:true},newBatch={...draft(),id:'q2:0',selected:true};
 const r=finishProbe(p.state,[{...d,sourceIndex:1},other,newBatch],p.capture,{...result(p.capture),available:false,access:'unknown',stopQuery:true,error:'refused',httpStatus:403},1);
 assert.deepEqual(r.drafts.map(d=>d.selected),[false,false,true]);assert.ok(probeReason(r.state,r.drafts[0]));assert.equal(probeReason(r.state,newBatch),'');assert.deepEqual(Object.keys(r).sort(),['drafts','state']);assert.match(r.state.message,/不会取消/);
});
test('late refusal still retires its captured batch without touching the new query batch',()=>{
 const d=draft(),p=beginProbe(newProbe(),d,1),fresh={...draft(),id:'q2:0',selected:true};
 const r=finishProbe(p.state,[d,fresh],p.capture,{...result(p.capture),stopQuery:true,error:'refused',available:false},2);
 assert.equal(r.drafts[0].access,'unknown');assert.equal(r.drafts[1].access,'public');assert.equal(r.drafts[1].selected,true);
});
test('pending or mismatched echo / unsafe observation is never accepted',()=>{
 const d=draft(),p=beginProbe(newProbe(),d,1);
 for(const change of [{pending:true},{sourceIdentity:'wrong'},{observedSize:Number.MAX_SAFE_INTEGER+1}]) {const r=finishProbe(p.state,[d],p.capture,{...result(p.capture),...change},1);assert.equal(r.drafts[0].sources[0].available,false);assert.match(r.state.message,/不匹配|不安全/);}
});
