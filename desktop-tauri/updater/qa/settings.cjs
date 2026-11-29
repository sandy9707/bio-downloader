'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname,'../settings.js'),'utf8');
const stable = {version:'0.2.3', channel:'stable', notes:'正式发布'};
const preview = {version:'0.2.4-preview.1', channel:'preview', notes:'预览更新'};
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a,b) => {resolve=a; reject=b;}); return {promise,resolve,reject}; }
class Element {
  constructor() { this.style = {}; }
  append() {} after() {} scrollIntoView() {} focus() {}
  setAttribute(k,v) { this[k] = v; }
  removeAttribute(k) { delete this[k]; }
}
async function app(store = {}, preference = {advanced:false, revision:0}, current = '0.2.3-preview.1') {
  const body = new Element(), versionField = new Element(); versionField.parentElement = body;
  const nodes = [], calls = [], opts = {}, tasks = [];
  const snapshot = {active:[{id:8,status:'paused'}],completed:[{id:7}]};
  let onload, startup, report, saved;
  const ctx = {
    document:{body, createElement(){ const el = new Element(); nodes.push(el); return el; },addEventListener(_,fn){onload=fn;},getElementById(){return versionField;},querySelector(){return null;}},
    localStorage:{getItem(k){return store[k];},setItem(k,v){store[k]=v;},removeItem(k){delete store[k];}},
    setTimeout(fn,delay){assert.equal(delay,4000);startup=fn;},
    window:{__TAURI__:{event:{listen(_,fn){report=fn;return Promise.resolve();}}},
      __TAURI_INTERNALS__:{async invoke(name,payload){
        calls.push({name,...payload});
        if (name === 'core_call') return current;
        if (name === 'update_mode') {
          if (payload.advanced !== undefined) {
            assert.equal(payload.revision,preference.revision); preference.advanced = payload.advanced; preference.revision++;
          }
          return {...preference};
        }
        assert.equal(payload.revision,preference.revision);
        if (name === 'check_stable_update') return opts.check ? opts.check({...preference}) : (preference.advanced ? preview : stable);
        assert.equal(name,'install_stable_update');
        assert.ok(payload.channel === 'stable' || preference.advanced);
        return opts.install(payload);
      }}, api:{async saveTransfersHistory(value){saved=value;return opts.save?.();}}},
    isDownloading:false,activeDownloads:tasks,transfersReady:true,transferHistoryConflict:false,transferEvidenceProtected:false,transferSnapshot(){return snapshot;},switchTab(){}
  };
  vm.runInNewContext(source,ctx); onload(); await tick();
  const el = id => nodes.find(n=>n.id===id);
  const mode = el('advancedUpdateMode');
  return {calls,tasks,ctx,opts,store,startup,get saved(){return saved;},
    notice:el('stableUpdateNotice'),check:el('checkStableUpdate'),install:el('installStableUpdate'),status:nodes.find(n=>n.role==='status'),mode,
    toggle(value){ mode.checked=value; return mode.onchange(); }, report(payload){report({payload});}, count(name){return calls.filter(c=>c.name===name).length;}};
}
(async () => {
  const state = {}, initial = await app(state);
  assert.equal(initial.mode.checked,false); assert.equal(initial.count('check_stable_update'),0);
  await initial.startup(); assert.equal(initial.count('check_stable_update'),1);
  assert.match(initial.notice.textContent,/正式版 0\.2\.3/); assert.equal(initial.count('install_stable_update'),0);
  const next = await app(state); await next.startup(); assert.equal(next.count('check_stable_update'),0); assert.equal(next.notice.hidden,false);
  await next.check.onclick(); assert.equal(next.count('check_stable_update'),1);
  next.tasks.push({status:'downloading'}); await next.install.onclick();
  assert.match(next.status.textContent,/仍有活动下载/);
  assert.match(next.status.textContent,/暂停任务后正常退出并重新打开，再更新/);
  assert.equal(next.saved,undefined); assert.equal(next.count('install_stable_update'),0);
  next.tasks.pop(); next.tasks.push({status:'paused'}); next.ctx.isDownloading=true;
  await next.install.onclick(); assert.match(next.status.textContent,/已暂停.*仍未结束/);
  assert.match(next.status.textContent,/正常退出并重新打开，再更新/);
  assert.equal(next.saved,undefined); assert.equal(next.count('install_stable_update'),0);
  next.ctx.isDownloading=false;
  // A reopened UI has paused history but no pending worker; it may request install.
  const restarted = await app(); await restarted.check.onclick();
  restarted.tasks.push({status:'paused'}); restarted.opts.install=()=>{};
  await restarted.install.onclick(); assert.equal(restarted.count('install_stable_update'),1);
  assert.equal(restarted.saved.active[0].status,'paused');
  next.tasks.pop(); next.opts.save=()=>{throw Error('保存失败');}; await next.install.onclick(); assert.match(next.status.textContent,/保存失败/); assert.equal(next.count('install_stable_update'),0);
  next.opts.save=null;
  next.opts.install=payload=>{next.report({...payload,phase:'downloading',received:50,total:100});assert.match(next.status.textContent,/50%/);throw Error('连接中断');};
  await next.install.onclick(); assert.match(next.status.textContent,/连接中断/); assert.equal(next.install.textContent,'重试更新'); assert.equal(next.saved.active[0].status,'paused');
  next.opts.install=payload=>{next.report({...payload,phase:'installing',received:100,total:100});assert.equal(next.mode.disabled,true);};
  await next.install.onclick(); assert.match(next.status.textContent,/签名验证通过/); assert.match(JSON.stringify(state),/pending/);
  const promoted = await app(state, undefined, '0.2.3'); assert.match(promoted.status.textContent,/已更新至 0\.2\.3/); assert.equal(promoted.notice.hidden,true);
  const pref = {advanced:false, revision:0};
  const mixed = await app({},pref); await mixed.toggle(true); assert.match(mixed.notice.textContent,/预览版/);
  const reopened = await app(mixed.store,pref); await reopened.startup(); assert.equal(reopened.mode.checked,true); assert.equal(reopened.count('check_stable_update'),0);
  const oldCheck = deferred(); reopened.opts.check=({advanced})=>advanced ? oldCheck.promise : stable;
  const checking = reopened.check.onclick(); await tick();
  await reopened.toggle(false); oldCheck.resolve(preview); await checking;
  assert.equal(reopened.mode.checked,false); assert.match(reopened.notice.textContent,/正式版/); assert.equal(reopened.store['lite.updater.v2.advanced'],undefined);
  reopened.opts.check=null; await reopened.toggle(true);
  const saving = deferred(); reopened.opts.save=()=>saving.promise;
  const waitingForHistory = reopened.install.onclick(); await tick(); await reopened.toggle(false); saving.resolve(); await waitingForHistory;
  assert.equal(reopened.count('install_stable_update'),0);
  await reopened.toggle(true); reopened.opts.save=null;
  const download = deferred(); let oldPayload;
  reopened.opts.install=payload=>{oldPayload=payload;return download.promise;};
  const installing = reopened.install.onclick(); await tick(); assert.ok(oldPayload); await reopened.toggle(false);
  reopened.report({...oldPayload,phase:'installing',received:100,total:100}); download.reject(Error('cancelled')); await installing;
  assert.match(reopened.status.textContent,/正式版/); assert.doesNotMatch(JSON.stringify(reopened.store),/preview\.1.*预览更新|pending/);
  const injected = {'lite.updater.v2.advanced':JSON.stringify({offer:preview}), 'lite.updater.v2.stable':JSON.stringify({build:'0.2.3-preview.1',offer:preview,checked:Date.now()})};
  const clean = await app(injected); await clean.startup(); assert.equal(clean.notice.hidden,true); assert.equal(clean.count('check_stable_update'),0); assert.equal(injected['lite.updater.v2.advanced'],undefined);
  console.log('PASS stable-only startup, same-base promotion, 24h cache, explicit opt-in persistence, mode-isolated notices, offline revocation during check / history save / download, late progress, active transfers, retry and saved history');
})().catch(err => {console.error(err); process.exitCode=1;});
