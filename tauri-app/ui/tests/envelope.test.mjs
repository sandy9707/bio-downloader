import test from 'node:test';
import assert from 'node:assert/strict';
import {newTransfers,transferReducer} from '../state.mjs';
const task=(epoch='A',sequence=1)=>({key:{id:'a',generation:1},process_epoch:epoch,sequence,state:'paused',bytes:0,total:null,received_bytes:0,attempt:0,store_revision:1,bytes_per_second:0});
function sync(s,epoch,tasks=[]) {s=transferReducer(s,{type:'sync-start'});return transferReducer(s,{type:'sync-success',generation:s.syncGeneration,envelope:{process_epoch:epoch,tasks}});}
test('A error to authoritative B empty retires A and rejects late A',()=>{
 let s=sync(newTransfers(),'A',[task()]);s=transferReducer(s,{type:'sync-failure',generation:s.syncGeneration,message:'lost'});
 s=sync(s,'B');assert.equal(s.ready,true);assert.equal(s.epoch,'B');assert.equal(s.tasks.size,0);assert.equal(s.retired.has('A'),true);
 assert.equal(transferReducer(s,{type:'snapshot',snapshot:task('A',999)}),s);
});
test('mixed envelope epoch rejects entire batch without clearing previous registry',()=>{
 const s=sync(newTransfers(),'A',[task()]);const next=sync(s,'B',[task('B'),task('A')]);
 assert.equal(next.ready,false);assert.equal(next.epoch,'A');assert.equal(next.tasks.get('a').process_epoch,'A');assert.match(next.error,/冲突/);
});
test('stale sync empty envelope cannot retire current epoch',()=>{
 let s=sync(newTransfers(),'A',[task()]);s=transferReducer(s,{type:'sync-start'});const stale=s.syncGeneration;s=transferReducer(s,{type:'sync-start'});
 assert.equal(transferReducer(s,{type:'sync-success',generation:stale,envelope:{process_epoch:'B',tasks:[]}}),s);
});
test('same epoch list merges newer events and does not remove retained tasks on empty',()=>{
 let s=sync(newTransfers(),'A',[task()]);s=transferReducer(s,{type:'sync-start'});s=transferReducer(s,{type:'snapshot',snapshot:task('A',8)});
 s=transferReducer(s,{type:'sync-success',generation:s.syncGeneration,envelope:{process_epoch:'A',tasks:[task('A',2)]}});
 assert.equal(s.tasks.get('a').sequence,8);s=sync(s,'A');assert.equal(s.tasks.get('a').sequence,8);assert.equal(s.ready,true);
});
test('unfamiliar events do not switch epoch; matching envelope merges buffer',()=>{
 let s=sync(newTransfers(),'A');s=transferReducer(s,{type:'snapshot',snapshot:task('B',9)});assert.equal(s.epoch,'A');assert.equal(s.ready,false);
 s=sync(s,'B');assert.equal(s.epoch,'B');assert.equal(s.tasks.get('a').sequence,9);assert.equal(s.ready,true);
});
test('legacy empty array never proves identity; valid empty envelope restores confidence',()=>{
 let s=transferReducer(newTransfers(),{type:'sync-start'});s=transferReducer(s,{type:'sync-success',generation:s.syncGeneration,snapshots:[]});assert.equal(s.ready,false);
 s=sync(s,'A');assert.equal(s.ready,true);assert.equal(s.epoch,'A');
 for(const envelope of [{tasks:[]},{process_epoch:'',tasks:[]},{process_epoch:'B',tasks:null}]) {const next=transferReducer(s,{type:'sync-success',generation:s.syncGeneration,envelope});assert.equal(next.ready,false);assert.equal(next.epoch,'A');}
});
