import test from 'node:test';
import assert from 'node:assert/strict';
import { newTransfers, transferReducer, validSnapshot, formatBytes, createAccountQueue, uncertainBridgeError } from '../state.mjs';
const snapshot = () => ({ key:{id:'a',generation:1},process_epoch:'A',sequence:1,state:'paused',bytes:0,total:null,received_bytes:0,attempt:0,store_revision:1,bytes_per_second:0 });
function sync(s,list) { s=transferReducer(s,{type:'sync-start'}); return transferReducer(s,{type:'sync-success',generation:s.syncGeneration,snapshots:list}); }
const deferred = () => { let resolve,reject; const promise=new Promise((a,b)=>{resolve=a;reject=b;}); return {promise,resolve,reject}; };
test('failed sync then empty list never re-enables stale tasks, valid nonempty confirms',()=>{
 let s=sync(newTransfers(),[snapshot()]); s=transferReducer(s,{type:'sync-failure',generation:s.syncGeneration,message:'lost'});
 s=sync(s,[]); assert.equal(s.ready,false); assert.equal(s.tasks.size,1); assert.match(s.error,/重新启动/);
 s=sync(s,[{...snapshot(),process_epoch:'B'}]); assert.equal(s.ready,true); assert.equal(s.epoch,'B');
});
test('invalid event/list causes explicit failure without dropping or partially applying tasks',()=>{
 const old=sync(newTransfers(),[snapshot()]);
 for (const field of ['sequence','bytes','total','received_bytes','store_revision','attempt']) {
  const invalid={...snapshot(),[field]:Number.MAX_SAFE_INTEGER+1}; assert.equal(validSnapshot(invalid),false);
  for (const next of [sync(old,[snapshot(),invalid]),transferReducer(old,{type:'snapshot',snapshot:invalid})]) {assert.equal(next.ready,false);assert.match(next.error,/安全精度/);assert.equal(next.tasks.get('a').sequence,1);}
 }
 assert.equal(sync(newTransfers(),[{}]).ready,false);assert.equal(sync(newTransfers(),null).ready,false);
 assert.equal(validSnapshot({...snapshot(),key:{id:'a',generation:-1}}),false);
 assert.match(formatBytes(Number.MAX_SAFE_INTEGER+1),/安全精度/);
});
test('serial account queue waits for login settle before logout; later login after logout',async()=>{
 const login=deferred(), logout=deferred(), log=[];
 const q=createAccountQueue((command,args)=>{log.push(command==='account_logout'?'logout':args.action.action);return log.length===1?login.promise:log.length===2?logout.promise:Promise.resolve({success:true});});
 const a=q.action({action:{action:'login'}}); await Promise.resolve();
 const out=q.logout(); await Promise.resolve(); assert.deepEqual(log,['login']);
 login.resolve({success:true}); await a; await Promise.resolve(); assert.deepEqual(log,['login','logout']);
 logout.resolve(); await out;
 await q.action({action:{action:'login'}}); assert.deepEqual(log,['login','logout','login']);
});
test('logout lost acknowledgement blocks later login until explicit successful logout',async()=>{
 let calls=0; const q=createAccountQueue(async command=>{calls++;if(calls===1)throw new Error('IPC channel closed');return {success:true};});
 await assert.rejects(q.logout()); assert.equal(q.sessionUnknown,true);
 await assert.rejects(q.action({action:{action:'login'}}),/状态未知/); assert.equal(calls,1);
 await q.logout(); assert.equal(q.sessionUnknown,false);
 await q.action({action:{action:'login'}}); assert.equal(calls,3);
});
test('business rejection does not mark bridge disconnected; uncertain action requires explicit exit',async()=>{
 assert.equal(uncertainBridgeError('HTTP 401 invalid credentials'),false); assert.equal(uncertainBridgeError('业务拒绝'),false);
 let error='HTTP 400 invalid request';const q=createAccountQueue(async()=>{throw new Error(error);});
 await assert.rejects(q.action({action:{action:'login'}}));assert.equal(q.sessionUnknown,false);
 error='webview channel closed';await assert.rejects(q.action({action:{action:'login'}}));assert.equal(q.sessionUnknown,true);
});
