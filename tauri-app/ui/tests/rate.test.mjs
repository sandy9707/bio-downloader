import test from 'node:test';
import assert from 'node:assert/strict';
import { newTransfers, transferReducer, validSnapshot, controlReason } from '../state.mjs';
import { decodeRateSample, acceptRates, projectRate, aggregateRates, rateText } from '../rate.mjs';
const meta = (extra = {}) => ({ version:1, window_ms:4000, bucket_ms:250, sample_age_ms:0, last_progress_age_ms:0, status:'fresh', ...extra });
const snap = (extra = {}) => ({ process_epoch:'A', key:{ id:'a', generation:1 }, sequence:1, attempt:1, state:'running', bytes:1, received_bytes:1, total:10, store_revision:1, bytes_per_second:1024, rate_sample:meta(), ...extra });
function harness() {
 let state = newTransfers(), rates = new Map(), now = 0;
 return { get state() { return state; }, get rates() { return rates; }, time(n) { now = n; }, dispatch(action) { const before = state; state = transferReducer(state, action); rates = acceptRates(rates, before, state, now); }, sync(tasks, epoch = 'A') { this.dispatch({ type:'sync-start' }); this.dispatch({ type:'sync-success', generation:state.syncGeneration, envelope:{ process_epoch:epoch, tasks } }); }, view() { return projectRate(state.tasks.get('a'), rates.get('a'), now); } };
}
test('strict optional decoder accepts known schema and ignores only unknown keys', () => {
 assert.deepEqual(decodeRateSample({ ...meta(), secret:'not retained' }), meta());
 for (const x of [undefined,null,[],{},meta({version:2}),meta({window_ms:3999}),meta({bucket_ms:500}),meta({status:'evil'}),meta({sample_age_ms:undefined}),meta({last_progress_age_ms:-1}),meta({sample_age_ms:Number.MAX_SAFE_INTEGER+1}),meta({sample_age_ms:0.5}),meta({sample_age_ms:'0'}),meta({sample_age_ms:NaN}),meta({sample_age_ms:Infinity}),meta({status:'fresh',last_progress_age_ms:null}),meta({status:'not_running'}),meta({status:'warming_up',sample_age_ms:null}),meta({status:'no_progress'})]) assert.equal(decodeRateSample(x), null);
 assert.ok(decodeRateSample(meta({sample_age_ms:Number.MAX_SAFE_INTEGER,last_progress_age_ms:Number.MAX_SAFE_INTEGER})));
});
test('invalid extensions do not poison strict state or legal controls; old required fields still reject', () => {
 for (const x of [undefined,null,meta({version:99}),meta({sample_age_ms:-1})]) { const t=snap({rate_sample:x}); assert.ok(validSnapshot(t)); const h=harness(); h.sync([t]); assert.ok(h.state.ready); assert.equal(controlReason(t,'pause'), ''); assert.equal(h.view().kind,'unknown'); }
 assert.equal(validSnapshot(snap({received_bytes:Number.MAX_SAFE_INTEGER+1})),false);
 assert.equal(validSnapshot(snap({bytes_per_second:-1})),false);
});
test('new accepted fresh sample ages monotonically without events and wallclock has no role', () => {
 const h=harness(); h.sync([snap()]); assert.equal(h.view().bps,1024); h.time(3999); assert.equal(h.view().kind,'fresh'); const old=Date.now; try { Date.now=()=>-1e15; assert.equal(h.view().bps,1024); Date.now=()=>1e15; assert.equal(h.view().bps,1024); } finally { Date.now=old; }
 h.time(4000); assert.equal(h.view().kind,'unknown'); assert.match(rateText(h.view()),/已过期/); assert.doesNotMatch(rateText(h.view()),/无新增写入/);
 h.time(50000); assert.equal(h.view().bps,null);
});
test('host ages, warming, fresh zero and known host no-progress are distinct', () => {
 const h=harness(); h.sync([snap({bytes_per_second:0,rate_sample:meta({sample_age_ms:3751,last_progress_age_ms:3751})})]); assert.equal(h.view().kind,'fresh'); assert.doesNotMatch(rateText(h.view()),/无新增|无进度/); h.time(249); assert.equal(h.view().kind,'unknown');
 h.sync([snap({sequence:2,bytes_per_second:0,rate_sample:meta({status:'no_progress',sample_age_ms:0,last_progress_age_ms:4000})})]); assert.equal(h.view().kind,'knownHostNoProgress'); assert.match(rateText(h.view()),/宿主确认/); h.time(4249); assert.equal(h.view().kind,'unknown');
 h.sync([snap({sequence:3,bytes_per_second:0,rate_sample:meta({status:'warming_up',last_progress_age_ms:null})})]); assert.equal(h.view().kind,'warming');
});
test('duplicate sequence, late generation and retired epoch never refresh anchors', () => {
 const h=harness(); h.sync([snap()]); const anchor=h.rates.get('a'); h.time(3000);
 for(const s of [snap(),snap({sequence:0}),snap({key:{id:'a',generation:0},sequence:900})]) { h.dispatch({type:'snapshot',snapshot:s}); assert.equal(h.rates.get('a'),anchor); }
 h.sync([snap({process_epoch:'B'})],'B'); const b=h.rates.get('a'); h.time(4000); h.dispatch({type:'snapshot',snapshot:snap({sequence:999})}); assert.equal(h.rates.get('a'),b);
 h.dispatch({type:'snapshot',snapshot:snap({process_epoch:'B',key:{id:'a',generation:2},sequence:0,attempt:2})}); assert.notEqual(h.rates.get('a'),b); assert.equal(h.view().kind,'fresh');
});
test('buffered sample accepted by sync stays unknown; only subsequent accepted live sample anchors', () => {
 const h=harness(); const buffered=snap({sequence:8}); h.dispatch({type:'snapshot',snapshot:buffered}); assert.equal(h.rates.size,0); h.time(10000); h.sync([snap({sequence:2})]); assert.equal(h.state.tasks.get('a'),buffered); assert.equal(h.view().kind,'unknown'); h.dispatch({type:'snapshot',snapshot:snap({sequence:8})}); assert.equal(h.view().kind,'unknown'); h.dispatch({type:'snapshot',snapshot:snap({sequence:9})}); assert.equal(h.view().kind,'fresh');
});
test('empty epoch reset removes tasks and anchors; stale sync and unchanged empty list cannot reanchor', () => {
 const h=harness(); h.sync([snap()]); h.time(1000); const before=h.rates.get('a'); h.sync([]); assert.equal(h.rates.get('a'),before); h.dispatch({type:'sync-success',generation:0,envelope:{process_epoch:'Z',tasks:[snap({process_epoch:'Z'})]}}); assert.equal(h.rates.get('a'),before); h.sync([],'B'); assert.equal(h.rates.size,0); assert.equal(h.state.tasks.size,0);
});
test('visibility invalidation is sticky for old objects; clock regression and age overflow unknown', () => {
 const h=harness(); h.time(100); h.sync([snap()]); const cleared=acceptRates(new Map(),h.state,h.state,200); assert.equal(cleared.size,0); assert.equal(projectRate(h.state.tasks.get('a'),null,200).kind,'unknown'); h.time(99); assert.equal(h.view().kind,'unknown');
 assert.equal(projectRate(snap(),{task:snap(),acceptedAt:NaN,sample:meta()},200).kind,'unknown');
 const huge=snap({sequence:2,rate_sample:meta({sample_age_ms:Number.MAX_SAFE_INTEGER,last_progress_age_ms:Number.MAX_SAFE_INTEGER})}); h.sync([huge]); h.time(200); assert.equal(h.view().kind,'unknown');
});
test('review P2: host warming baseline and positive progress decode without format errors', () => {
 const h=harness();
 for (const [sequence,bps,p] of [[1,0,null],[2,1024,0],[3,0,3751]]) {
  const task=snap({sequence,bytes_per_second:bps,rate_sample:meta({status:'warming_up',last_progress_age_ms:p})});
  assert.ok(decodeRateSample(task.rate_sample)); h.sync([task]);
  assert.equal(h.view().kind,'warming'); assert.match(rateText(h.view()),/积累/);
  assert.equal(aggregateRates(h.state.tasks,h.rates,0).bps,null); assert.equal(controlReason(task,'pause'),'');
 }
 assert.equal(decodeRateSample(meta({status:'warming_up',sample_age_ms:10,last_progress_age_ms:9})),null);
 h.sync([snap({sequence:4,bytes_per_second:0,rate_sample:meta({status:'no_progress',last_progress_age_ms:null})})]); assert.equal(h.view().kind,'knownHostNoProgress');
 h.sync([snap({sequence:5,bytes_per_second:0,rate_sample:meta({status:'not_running',sample_age_ms:null,last_progress_age_ms:null})})]); assert.equal(h.view().kind,'notRunning');
});
test('review P2: expired or regressed anchor cannot revive without a new accepted snapshot', () => {
 const h=harness(); h.sync([snap()]); const anchor=h.rates.get('a');
 h.time(0); assert.equal(h.view().kind,'fresh'); h.time(5000); assert.equal(h.view().kind,'unknown');
 h.time(1000); assert.equal(h.view().kind,'unknown'); assert.equal(aggregateRates(h.state.tasks,h.rates,1000).bps,null);
 h.dispatch({type:'snapshot',snapshot:snap()}); assert.equal(h.rates.get('a'),anchor); assert.equal(h.view().kind,'unknown');
 h.dispatch({type:'snapshot',snapshot:snap({sequence:2})}); assert.equal(h.view().kind,'fresh'); assert.deepEqual(h.view(),h.view());
 h.time(2000); assert.equal(h.view().kind,'fresh'); h.time(1500); assert.equal(h.view().kind,'unknown'); h.time(2001); assert.equal(h.view().kind,'unknown');
 h.dispatch({type:'snapshot',snapshot:snap({sequence:3,state:'paused'})}); assert.equal(h.view().kind,'notRunning');
 h.dispatch({type:'snapshot',snapshot:snap({sequence:4})}); assert.equal(h.view().kind,'fresh');
 for (const [i, badNow] of [NaN,Infinity,-Infinity,-1].entries()) {
  h.time(3000); h.dispatch({type:'snapshot',snapshot:snap({sequence:5+i})});
  const task=h.state.tasks.get('a'), a=h.rates.get('a');
  assert.equal(projectRate(task,a,badNow).kind,'unknown'); assert.equal(projectRate(task,a,3001).kind,'unknown');
  assert.equal(aggregateRates(h.state.tasks,h.rates,3001).bps,null);
 }
});
test('paused and terminal rates zero; unknown running never becomes fake aggregate total', () => {
 const h=harness(); h.sync([snap(),snap({key:{id:'b',generation:1},rate_sample:null})]); assert.equal(aggregateRates(h.state.tasks,h.rates,0).bps,null);
 h.dispatch({type:'snapshot',snapshot:snap({key:{id:'b',generation:1},sequence:2})}); assert.equal(aggregateRates(h.state.tasks,h.rates,0).bps,2048);
 for(const state of ['paused','completed','failed','retrywaiting','cancelled']) assert.equal(projectRate(snap({state}),null,5000).bps,0);
 assert.equal(aggregateRates(new Map(),new Map(),0).bps,0); assert.equal(aggregateRates(new Map(),new Map(),0,false).bps,null); assert.equal(projectRate(snap(),h.rates.get('a'),0,false).bps,null);
 assert.equal(projectRate(snap({rate_sample:null}),null,0).kind,'unknown');
});
