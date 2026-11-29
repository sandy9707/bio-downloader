import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMigration, ACKS, COMPAT_ACKS, COMMIT_MODE, validPage, validCapabilities, mountMigration } from '../migration.mjs';
const page = () => ({ projectionSchema:2, displayPolicy:'minimal_redacted', originalTextCategories:[], omittedCategories:['tokens','urls'], settings:{ preferences_display_only:true, deep_integrity_check:null, max_concurrent:null, default_directory_omitted:true, default_directory_display:null }, rows:[], totalRows:0, offset:0 });
const preview = () => ({ previewId:'opaque-random', planDigest:'digest', sourceRootDisplay:'/user-selected', page:page(), commitSupported:true });
function setup(handler) { const calls=[]; const c=createMigration({ invoke:async (name,args) => { calls.push([name,args]); return handler(name,args); } }); return {c,calls}; }
const acknowledge = c => Object.keys(ACKS).forEach(k => c.acknowledge(k,true));
test('policy change invalidates strict preview and all acknowledgements',async () => { const {c}=setup(() => preview()); await c.choose(); acknowledge(c); c.policy('local_history_labels'); assert.equal(c.state.preview,null); assert.ok(Object.values(c.state.acks).every(v=>!v)); assert.equal(c.ready(),false); });
test('default redacted picker sends no roots and never commits automatically',async () => { const {c,calls}=setup(() => preview()); await c.choose(); assert.deepEqual(calls,[['choose_legacy_import_preview',{request:{policy:'minimal_redacted'}}]]); assert.equal(c.ready(),false); await c.commit(); assert.equal(calls.length,1); assert.ok(Object.values(c.state.acks).every(v => !v)); });
test('each acknowledgement required; optin local labels independent; exact commit payload',async () => { const p=preview(); p.page.displayPolicy='local_history_labels'; const {c,calls}=setup(name => name === 'commit_legacy_import' ? { importId:'saved',historyRecords:0 } : p); c.policy('local_history_labels'); await c.choose(); for (const k of Object.keys(ACKS)) { acknowledge(c); c.acknowledge(k,false); assert.equal(c.ready(),false); await c.commit(); } acknowledge(c); await c.commit(); const request=calls.at(-1)[1].request; assert.deepEqual(Object.keys(request).sort(),['previewId','planDigest',...Object.keys(ACKS)].sort()); assert.equal(c.state.preview,null); });
test('cancel does not save and selection cancellation has no preferences side effects',async () => { const {c,calls}=setup(name => name === 'choose_legacy_import_preview' ? preview() : undefined); await c.choose(); await c.cancel(); assert.deepEqual(calls.map(c => c[0]),['choose_legacy_import_preview','cancel_legacy_import']); assert.equal(c.state.preview,null); const other=setup(() => null); await other.c.choose(); assert.equal(other.c.state.preview,null); assert.equal(other.calls.length,1); });
test('save failure and malformed receipt preserve preview and actual checkbox input',async () => { for (const response of [null,'throw']) { const {c}=setup(name => { if(name === 'choose_legacy_import_preview') return preview(); if(response === 'throw') throw Error('raw secret must not be shown'); return response; }); await c.choose(); acknowledge(c); await c.commit(); assert.ok(c.state.preview); assert.equal(c.state.acks.sourceApplicationStopped,true); assert.ok(c.state.error); assert.ok(!c.state.error.includes('raw secret')); } });
test('Windows disabled even with every checked box',async () => { const p=preview(); p.commitSupported=false; const {c,calls}=setup(() => p); await c.choose(); acknowledge(c); await c.commit(); assert.equal(calls.length,1); assert.equal(c.ready(),false); });
test('bounded page request carries only preview id and pagination',async () => { const {c,calls}=setup(name => name === 'choose_legacy_import_preview' ? preview() : page()); await c.choose(); await c.page(0); assert.deepEqual(calls[1],['get_legacy_preview_page',{request:{previewId:'opaque-random',offset:0,limit:50}}]); assert.equal(validPage({...page(),projectionSchema:999}),false); assert.equal(validPage({...page(),rows:Array(51).fill({}),totalRows:51}),false); });
test('history is explicit, paginated, defaults labels off; corrupt not empty success',async () => { const {c,calls}=setup(() => ({namespace:'strict',importId:null,partitionCount:0,partitionIndex:0,page:null})); assert.equal(calls.length,0); await c.history(); assert.deepEqual(calls[0][1],{request:{partitionIndex:0,offset:0,limit:50,showLocalLabels:false,expectedImportId:null}}); await c.history(0,0,true); assert.equal(calls[1][1].request.showLocalLabels,true); const bad=setup(() => ({partitionCount:1,page:{projectionSchema:999}})); await bad.c.history(); assert.equal(bad.c.state.history,null); assert.ok(bad.c.state.error); });
test('busy prevents overlapping picker and cancellation during commit',async () => { let resolve; const {c,calls}=setup(name => name === 'choose_legacy_import_preview' ? preview() : new Promise(r => {resolve=r;})); await c.choose(); acknowledge(c); const pending=c.commit(); await c.cancel(); await c.choose(); assert.equal(calls.length,2); resolve({importId:'done',historyRecords:0}); await pending; });
test('renderer uses textContent for hostile labels and no execution controls',async () => { class Element { constructor(tag){this.tag=tag;this.children=[];this.ownerDocument=doc;this.textContent='';} append(e){this.children.push(e);} replaceChildren(){this.children=[];} setAttribute(){} addEventListener(){} } const doc={createElement:tag => new Element(tag)}; const root=new Element('div'); const p=preview(); p.page.rows=[{...row(),name:'<img src=x onerror=alert(1)>',local_labels:{...emptyLabels(),name:'<script>evil</script>'}}]; p.page.totalRows=1; const {controller}=mountMigration(root,{invoke:async()=>p,available:()=>true}); await controller.choose(); const nodes=[]; const walk=e=>{nodes.push(e);e.children.forEach(walk);}; walk(root); assert.ok(nodes.some(e=>e.textContent==='<img src=x onerror=alert(1)>')); assert.ok(!nodes.some(e=>e.tag==='img'||e.tag==='script')); const src=await readFile(new URL('../migration.mjs',import.meta.url),'utf8'); assert.ok(!/innerHTML|localStorage|sessionStorage|console\.|submit_transfers|resume_transfer/.test(src)); });

const compatibility = () => ({previewKind:'compatibility_preview_only',previewId:'12345678-1234-4234-8234-123456789abc',planDigest:'a'.repeat(64),expiresInSeconds:900,sourceRootDisplay:'/synthetic-selected',page:page(),compatibilityMode:'persisted_engine_envelope_v1',warnings:[{category:'legacy_engine_settings_not_migrated',dropped_top_level_fields:3,validated_engine_entries:10}],commitSupported:false,commitDisabledReason:'有限兼容模式仅预览，不支持保存'});
const mode = 'persisted_engine_envelope_v1';
const deferred = () => { let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject}; };
test('explicit compatibility uses exact payload and cannot commit even after DTO mutation',async()=>{
 const {c,calls}=setup(()=>compatibility());assert.equal(c.state.mode,'strict');assert.equal(calls.length,0);await c.mode(mode);await c.choose();assert.deepEqual(calls,[['choose_legacy_compatibility_preview',{request:{policy:'minimal_redacted',compatibilityMode:mode}}]]);
 acknowledge(c);assert.equal(c.ready(),false);c.state.preview.commitSupported=true;await c.commit();assert.equal(calls.length,1);assert.ok(Object.values(c.state.acks).every(v=>!v));
});
test('compatibility rejects malformed categories shape id digest TTL and forged commit support',async()=>{
 for(const mutate of [p=>p.commitSupported=true,p=>p.warnings[0].category='raw-private',p=>p.warnings[0].validated_engine_entries=9,p=>p.warnings[0].raw='private',p=>p.previewId='bad',p=>p.planDigest='bad',p=>p.expiresInSeconds=901,p=>p.page.projectionSchema=1,p=>p.compatibilityMode='strict',p=>p.previewKind='strict',p=>p.raw='secret']) {
  const {c,calls}=setup(name=>{if(name==='cancel_legacy_import') return; if(name==='choose_legacy_import_preview')return preview();const p=compatibility();mutate(p);return p;});await c.choose();acknowledge(c);await c.mode(mode);await c.choose();assert.equal(c.state.preview,null);assert.ok(c.state.error);await c.commit();assert.ok(!calls.some(([n])=>n==='commit_legacy_import'));
 }
});
test('epoch discards late choose success failure and page across mode and policy changes',async()=>{
 for(const reject of [false,true]){const d=deferred();const {c}=setup(()=>d.promise);const pending=c.choose();await c.mode(mode);if(reject)d.reject(Error('PRIVATE_RAW'));else d.resolve(preview());await pending;assert.equal(c.state.preview,null);assert.equal(c.state.error,'');assert.ok(!c.state.message.includes('已保存'));}
 const d=deferred();const {c}=setup(n=>n==='choose_legacy_import_preview'?preview():n==='get_legacy_preview_page'?d.promise:undefined);await c.choose();acknowledge(c);const pending=c.page(0);await c.policy('local_history_labels');d.resolve(page());await pending;assert.equal(c.state.preview,null);assert.equal(c.ready(),false);assert.ok(Object.values(c.state.acks).every(v=>!v));
});
test('cancel failure clears submit capability and does not claim released',async()=>{const {c}=setup(n=>{if(n==='choose_legacy_import_preview')return preview();throw Error('PRIVATE_RAW');});await c.choose();acknowledge(c);await c.cancel();assert.equal(c.state.preview,null);assert.ok(c.state.error);assert.ok(!c.state.message.includes('已释放'));assert.ok(!c.state.error.includes('PRIVATE_RAW'));});
test('policy cancellation busy failure stays unconfirmed and replacement clears old error',async()=>{const {c}=setup(n=>{if(n==='cancel_legacy_import')throw Error('PRIVATE_RAW');const p=compatibility();p.page.displayPolicy='local_history_labels';return p;});await c.mode(mode);await c.policy('local_history_labels');await c.choose();await c.mode('strict');assert.equal(c.state.preview,null);assert.ok(c.state.error.includes('未确认'));assert.equal(c.ready(),false);});
function fakeDOM(){let doc;class E {constructor(tag){this.tag=tag;this.children=[];this.ownerDocument=doc;this.textContent='';this.attrs={};this.events={};}append(e){this.children.push(e);}replaceChildren(){this.children=[];}setAttribute(k,v){this.attrs[k]=v;}getAttribute(k){return this.attrs[k];}addEventListener(k,fn){this.events[k]=fn;}fire(k){assert.equal(this.disabled,false);return this.events[k]();}}doc={createElement:t=>new E(t)};const root=new E('div');const nodes=()=>{const all=[];const walk=e=>{all.push(e);e.children.forEach(walk);};walk(root);return all;};return {root,nodes};}
test('mounted mode privacy buttons and acknowledgements bind actual scoped events',async()=>{
 const {root,nodes}=fakeDOM(),calls=[];let pending;
 const allowed=new Set(['choose_legacy_import_preview','choose_legacy_compatibility_preview','cancel_legacy_import','get_legacy_preview_page','commit_legacy_import']);
 const {controller}=mountMigration(root,{available:()=>true,invoke:async(n,a)=>{assert.ok(allowed.has(n));calls.push([n,a]);if(pending)return pending.promise;if(n==='choose_legacy_compatibility_preview'){const p=compatibility();p.page.displayPolicy=a.request.policy;return p;}if(n==='choose_legacy_import_preview'){const p=preview();p.page.displayPolicy=a.request.policy;return p;}if(n==='commit_legacy_import')return {importId:'done',historyRecords:0};}});
 const byFocus=x=>nodes().find(e=>e.attrs['data-migration-focus']===x);const byText=x=>nodes().find(e=>e.tag==='button'&&e.textContent===x);
 assert.equal(byFocus('migration-mode').value,'strict');byFocus('migration-mode').value=mode;await byFocus('migration-mode').fire('change');
 byFocus('privacy-policy').value='local_history_labels';await byFocus('privacy-policy').fire('change');await byText('选择旧应用数据根目录并预览').fire('click');
 assert.equal(calls[0][0],'choose_legacy_compatibility_preview');assert.equal(calls[0][1].request.policy,'local_history_labels');assert.ok(!byText('确认保存展示副本'));assert.ok(!nodes().some(e=>e.type==='checkbox'&&Object.values(ACKS).includes(e.attrs['data-migration-focus'])));assert.ok(nodes().some(e=>e.textContent.includes('当前没有保存任何历史副本')));assert.ok(nodes().some(e=>e.textContent.includes('10项引擎条目')));
 await byText('取消并释放预览').fire('click');assert.equal(controller.state.preview,null);
 byFocus('migration-mode').value='strict';await byFocus('migration-mode').fire('change');await byText('选择旧应用数据根目录并预览').fire('click');assert.equal(byText('确认保存展示副本').disabled,true);
 for(const text of Object.values(ACKS)){const input=byFocus(text);input.checked=true;await input.fire('change');}assert.equal(byText('确认保存展示副本').disabled,false);await byText('确认保存展示副本').fire('click');assert.equal(calls.at(-1)[0],'commit_legacy_import');
 pending=deferred();const work=byText('选择旧应用数据根目录并预览').fire('click');assert.equal(byFocus('migration-mode').disabled,true);assert.equal(byText('选择旧应用数据根目录并预览').disabled,true);pending.resolve(null);await work;
});
test('compatibility cancellation and page expiration never exposes strict commit controls',async()=>{for(const result of [null,'throw']){const {root,nodes}=fakeDOM();const {controller:c}=mountMigration(root,{available:()=>true,invoke:async()=>{if(result==='throw')throw Error('PRIVATE_RAW');return result;}});await c.mode(mode);await c.choose();assert.equal(c.state.preview,null);assert.ok(!nodes().some(e=>e.textContent==='确认保存展示副本'));}const {c}=setup(n=>{if(n==='choose_legacy_compatibility_preview')return compatibility();throw Error('PRIVATE_RAW');});await c.mode(mode);await c.choose();await c.page(0);assert.ok(c.state.error.includes('过期'));await c.commit();assert.equal(c.ready(),false);});

function emptyLabels(){return {name:null,source_name:null,save_path:null,target_dir:null,save_dir:null};}
function row(){return {row_id:'row',legacy_category:'completed',legacy_status:'completed',name:'name',source_name:'source',size:null,verification_label:'not verified',engine_label:'omitted',network_mode_label:'omitted',source_display:'omitted',destination_display:'omitted',local_labels:emptyLabels(),file_obj_labels:emptyLabels(),stopped:true,requires_human_confirmation:true,resume_capability:'unsupported'};}

const capabilities = () => ({contractVersion:1,compatibilityCommit:true,compatibilityHistoryRead:true,compatibilityCommitDisabledReason:null});
const capable = () => ({...compatibility(),previewKind:'compatibility_commit_capable',previewMode:COMMIT_MODE,commitSupported:true,commitDisabledReason:null});
const compatHistory = (id='a'.repeat(64)) => ({namespace:'compatibility',partitionCount:1,partitionIndex:0,importId:id,previousImportId:null,nextImportId:null,page:page(),warnings:compatibility().warnings,durability:'not_verified_by_read'});
const strictHistory = () => ({namespace:'strict',partitionCount:1,partitionIndex:0,importId:'a'.repeat(64),page:page()});
test('query_preserves_known_published_on_reject',async()=>{
 const {c,calls}=stage2Setup(n=>{if(n==='get_legacy_compatibility_commit_status')throw Error('PRIVATE_RAW');});
 await prepare(c);await c.confirmCompatibility();await c.commitCompatibility();
 const message=c.state.result.message,outcome=c.state.result.outcome;
 await c.queryCompatibilityStatus();
 assert.equal(c.state.result.message,message);
 assert.equal(c.state.result.outcome,outcome);
 assert.equal(calls.filter(([n])=>n==='commit_legacy_compatibility_import').length,1);
});
const queryUnavailable = '本次查询未取得有效终态；原保存结果保留。可稍后查询或读取兼容历史，不要重复保存。';
const queryPending = '本次查询返回待处理状态；原保存结果保留，不据此判断未发布。请勿重复保存。';
const queryConflict = '本次查询与已知保存结果冲突；保留原结果，不据此更改发布或持久性判断。请勿重复保存。';
const notPublished = () => ({status:'not_published',errorCode:'not_published'});
async function queryDOM(initial, failRead=false) {
 const {root,nodes}=fakeDOM(),calls=[];let response={status:'unknown'},reject=false;
 const {controller:c}=mountMigration(root,{available:()=>true,invoke:async(n,a)=>{
  calls.push([n,a]);
  if(n==='choose_legacy_compatibility_commit_preview')return capable();
  if(n==='confirm_legacy_compatibility_import')return {previewId:a.request.previewId,planDigest:a.request.planDigest,previewMode:COMMIT_MODE,status:'confirmed'};
  if(n==='commit_legacy_compatibility_import'){if(initial===null)throw Error('PRIVATE_RAW');return initial;}
  if(n==='get_legacy_compatibility_commit_status'){if(reject)throw Error('PRIVATE_RAW');return response;}
  if(n==='get_compatibility_imported_history'){if(failRead)throw Error('PRIVATE_RAW');return compatHistory();}
  throw Error('unexpected command');
 }});
 const button=text=>nodes().find(n=>n.tag==='button'&&n.textContent===text);
 await prepare(c);await c.confirmCompatibility();await c.commitCompatibility();
 const resultNodes=()=>nodes().find(n=>n.tag==='section'&&n.children.some(x=>x.tag==='h3'&&x.textContent==='本次兼容保存结果')).children;
 const query=async(value,throws=false)=>{response=value;reject=throws;await button('查询本次结果').fire('click');};
 const writerCount=()=>calls.filter(([n])=>n==='commit_legacy_compatibility_import').length;
 return {c,calls,nodes,button,resultNodes,query,writerCount};
}
for(const status of ['published','published_durability_unconfirmed'])for(const kind of ['reject','malformed','unknown','pending'])test(`query_matrix_${status}_${kind}`,async()=>{
 for(const failRead of [false,true]){
  const d=await queryDOM(status==='published'?published():unconfirmed(),failRead),before={...d.c.state.result};
  await d.query(kind==='malformed'?{status:'terminal',outcome:{status:'published',raw:'PRIVATE_RAW'}}:{status:kind},kind==='reject');
  assert.equal(d.c.state.result.outcome,before.outcome);assert.equal(d.c.state.result.message,before.message);assert.equal(d.c.state.result.totalRows,before.totalRows);
  const notice=kind==='pending'?queryPending:queryUnavailable;
  assert.equal(d.c.state.result.queryNotice,notice);
  const messages=d.resultNodes().filter(n=>n.tag==='p');
  assert.ok(messages.some(n=>n.textContent===before.message));assert.ok(messages.some(n=>n.textContent===notice));
  assert.notEqual(messages.find(n=>n.textContent===before.message),messages.find(n=>n.textContent===notice));
  assert.ok(!d.nodes().some(n=>n.textContent.includes('PRIVATE_RAW')));
  await d.c.commitCompatibility();assert.equal(d.writerCount(),1);assert.equal(d.c.canCommit(),false);
 }
});
test('query_known_not_published_preserves_terminal_on_nonterminal',async()=>{
 const d=await queryDOM(notPublished()),before={...d.c.state.result};
 for(const [response,reject] of [[null,true],[{},false],[{status:'unknown'},false],[{status:'pending'},false]]){
  await d.query(response,reject);assert.equal(d.c.state.result.message,before.message);assert.equal(d.c.state.result.outcome,before.outcome);
  assert.ok(d.resultNodes().some(n=>n.textContent===before.message));await d.c.commitCompatibility();assert.equal(d.writerCount(),1);
 }
});
test('query_initial_unknown_stays_unknown_without_terminal_evidence',async()=>{
 const d=await queryDOM(null),message=d.c.state.result.message;
 for(const [response,reject] of [[null,true],[{},false],[{status:'unknown'},false],[{status:'pending'},false]]){
  await d.query(response,reject);assert.equal(d.c.state.result.outcome,null);assert.equal(d.c.state.result.message,message);assert.match(message,/尚未确认/);
  assert.ok(d.resultNodes().some(n=>n.textContent===message));assert.ok(!d.resultNodes().some(n=>/未确认新发布|尚无发布证据|保存失败/.test(n.textContent)));
  await d.c.commitCompatibility();assert.equal(d.writerCount(),1);
 }
});
test('query_contradictory_terminal_preserves_original_category_identity_and_strength',async()=>{
 const outcomes=[published(),unconfirmed(),notPublished()];
 for(const initial of outcomes)for(const next of [...outcomes,{...published(),importId:'b'.repeat(64)},{...published(),alreadyImported:true}]){
  if(JSON.stringify(initial)===JSON.stringify(next))continue;
  const d=await queryDOM(initial),before={...d.c.state.result},reads=d.calls.filter(([n])=>n==='get_compatibility_imported_history').length;
  await d.query({status:'terminal',outcome:next});
  assert.equal(d.c.state.result.outcome,before.outcome);assert.equal(d.c.state.result.message,before.message);assert.equal(d.c.state.result.queryNotice,queryConflict);
  assert.ok(d.resultNodes().some(n=>n.textContent===before.message));assert.ok(d.resultNodes().some(n=>n.textContent===queryConflict));
  assert.equal(d.calls.filter(([n])=>n==='get_compatibility_imported_history').length,reads);await d.c.commitCompatibility();assert.equal(d.writerCount(),1);
 }
});
test('query_matching_terminal_refreshes_readability_without_replacing_original_outcome',async()=>{
 for(const initial of [published(),unconfirmed(),notPublished()]){
  const d=await queryDOM(initial),before=d.c.state.result.outcome,reads=d.calls.filter(([n])=>n==='get_compatibility_imported_history').length;
  await d.query(null,true);await d.query({status:'terminal',outcome:{...initial}});
  assert.equal(d.c.state.result.outcome,before);assert.equal(d.c.state.result.queryNotice,'');
  assert.equal(d.calls.filter(([n])=>n==='get_compatibility_imported_history').length,reads+(initial.status==='not_published'?0:1));
  assert.ok(d.resultNodes().some(n=>n.textContent===d.c.state.result.message));assert.ok(!d.resultNodes().some(n=>n.textContent===queryUnavailable));
  await d.c.commitCompatibility();assert.equal(d.writerCount(),1);
 }
});
test('query_unknown_terminal_recovery_and_default_disabled_controls',async()=>{
 for(const next of [published(),unconfirmed(),notPublished()]){
  const d=await queryDOM(null);await d.query({status:'terminal',outcome:next});assert.deepEqual(d.c.state.result.outcome,next);
  assert.ok(d.resultNodes().some(n=>n.textContent===d.c.state.result.message));assert.equal(d.c.state.result.queryNotice,'');
  d.c.capabilities(null);assert.equal(d.button('查询本次结果').disabled,true);const count=d.calls.length;await d.c.queryCompatibilityStatus();await d.c.commitCompatibility();assert.equal(d.calls.length,count);assert.equal(d.writerCount(),1);
 }
 const {root}=fakeDOM(),calls=[];const {controller:c}=mountMigration(root,{available:()=>true,invoke:async n=>calls.push(n)});
 assert.equal(c.state.mode,'strict');assert.equal(c.state.capabilities,false);assert.equal(c.state.result,null);await c.queryCompatibilityStatus();assert.equal(calls.length,0);
});
const published = () => ({status:'published',importId:'a'.repeat(64),durability:'directory_sync_completed',alreadyImported:false});
const unconfirmed = () => ({status:'published_durability_unconfirmed',importId:'a'.repeat(64),durability:'unconfirmed'});
function stage2Setup(extra = () => undefined) { return setup((n,a)=>{const value=extra(n,a);if(value !== undefined)return value;if(n==='choose_legacy_compatibility_commit_preview')return capable();if(n==='confirm_legacy_compatibility_import')return {previewId:a.request.previewId,planDigest:a.request.planDigest,previewMode:COMMIT_MODE,status:'confirmed'};if(n==='commit_legacy_compatibility_import')return published();if(n==='get_compatibility_imported_history')return compatHistory();if(n==='get_imported_history')return strictHistory();if(n==='cancel_legacy_import')return null;throw Error('unexpected command');}); }
async function prepare(c){c.capabilities(capabilities());await c.mode(COMMIT_MODE);await c.choose();Object.keys(COMPAT_ACKS).forEach(k=>c.acknowledge(k,true));}
test('stage2_capabilities fail closed exact matrix and unchanged default',async()=>{
 for(const bad of [null,{}, {...capabilities(),contractVersion:2},{...capabilities(),compatibilityCommit:'true'},{...capabilities(),compatibilityHistoryRead:false},{...capabilities(),os:'macos'}]){const {c,calls}=stage2Setup();c.capabilities(bad);await c.mode(COMMIT_MODE);assert.equal(c.state.mode,'strict');assert.equal(c.state.capabilities,false);assert.equal(calls.length,0);}
 const {c}=stage2Setup();c.capabilities(capabilities());assert.equal(c.state.mode,'strict');assert.ok(validCapabilities({...capabilities(),compatibilityCommit:false,compatibilityHistoryRead:false,compatibilityCommitDisabledReason:'validation_host'}));
});
test('stage2_preview_modes exact new choose cannot upgrade legacy',async()=>{const {c,calls}=stage2Setup();await prepare(c);assert.deepEqual(calls[0],['choose_legacy_compatibility_commit_preview',{request:{policy:'minimal_redacted',compatibilityMode:mode,previewMode:COMMIT_MODE}}]);const old=setup(()=>compatibility());old.c.capabilities(capabilities());await old.c.mode(mode);await old.c.choose();old.c.state.preview.commitSupported=true;old.c.state.preview.previewKind='compatibility_commit_capable';old.c.state.preview.previewMode=COMMIT_MODE;old.c.state.preview.commitDisabledReason=null;await old.c.confirmCompatibility();await old.c.commitCompatibility();assert.equal(old.calls.length,1);});
test('stage2_confirmation_binding all ACKs and changed ACK invalidate',async()=>{const {c,calls}=stage2Setup();await prepare(c);for(const k of Object.keys(COMPAT_ACKS).filter(k=>k!=='ackLocalLabels')){c.acknowledge(k,false);await c.confirmCompatibility();assert.equal(c.canConfirm(),false);c.acknowledge(k,true);}await c.commitCompatibility();assert.equal(calls.filter(([n])=>n==='commit_legacy_compatibility_import').length,0);await c.confirmCompatibility();assert.equal(c.canCommit(),true);assert.deepEqual(Object.keys(calls.at(-1)[1].request).sort(),['previewId','planDigest','previewMode',...Object.keys(COMPAT_ACKS)].sort());c.acknowledge('ackLocalLabels',false);assert.equal(c.canCommit(),false);await c.confirmCompatibility();assert.equal(c.canCommit(),true);});
test('stage2_lifecycle deferred confirmation does not revive changed mode',async()=>{const d=deferred();const {c}=stage2Setup(n=>n==='confirm_legacy_compatibility_import'?d.promise:undefined);await prepare(c);const p=c.state.preview;const work=c.confirmCompatibility();await c.mode('strict');d.resolve({previewId:p.previewId,planDigest:p.planDigest,previewMode:COMMIT_MODE,status:'confirmed'});await work;assert.equal(c.state.confirmed,false);assert.equal(c.state.preview,null);assert.equal(c.canCommit(),false);});
test('stage2_publish_visible waits for exact receipt identity read',async()=>{const d=deferred();const {c,calls}=stage2Setup(n=>n==='get_compatibility_imported_history'?d.promise:undefined);await prepare(c);await c.confirmCompatibility();const work=c.commitCompatibility();await Promise.resolve();await Promise.resolve();assert.ok(!c.state.result.message.includes('已保存且可读取'));d.resolve(compatHistory());await work;assert.ok(c.state.result.message.includes('已保存且可读取'));assert.equal(calls.at(-1)[1].request.importId,'a'.repeat(64));assert.equal(c.state.preview,null);assert.equal(c.canCommit(),false);});
test('stage2_existing_and_choices no merge or inferred sync from read',async()=>{const {c}=stage2Setup(n=>n==='commit_legacy_compatibility_import'?{...published(),alreadyImported:true}:undefined);await prepare(c);await c.confirmCompatibility();await c.commitCompatibility();assert.equal(c.state.result.outcome.alreadyImported,true);assert.equal(c.state.compatibilityHistory.durability,'not_verified_by_read');await c.policy('local_history_labels');assert.equal(c.state.confirmed,false);assert.ok(c.state.result.message.includes('目录同步已完成'));});
test('stage2_published_unconfirmed never ordinary failure retry including read failure',async()=>{for(const failRead of [false,true]){const {c,calls}=stage2Setup(n=>{if(n==='commit_legacy_compatibility_import')return unconfirmed();if(n==='get_compatibility_imported_history'&&failRead)throw Error('PRIVATE_RAW');});await prepare(c);await c.confirmCompatibility();await c.commitCompatibility();assert.ok(c.state.result.message.includes('持久性'));assert.ok(c.state.result.message.includes(failRead?'已发布':'已保存且可读取'));assert.equal(c.state.preview,null);await c.commitCompatibility();assert.equal(calls.filter(([n])=>n==='commit_legacy_compatibility_import').length,1);assert.ok(!c.state.result.message.includes('PRIVATE_RAW'));}});
test('stage2_late_cancel_and_lost_reply retains late published and queries only',async()=>{
 const d=deferred();const {c}=stage2Setup(n=>n==='commit_legacy_compatibility_import'?d.promise:undefined);await prepare(c);await c.confirmCompatibility();const work=c.commitCompatibility();await c.mode('strict');d.resolve(published());await work;assert.equal(c.state.mode,'strict');assert.equal(c.state.preview,null);assert.ok(c.state.result.message.includes('已保存且可读取'));
 const lost=stage2Setup(n=>{if(n==='commit_legacy_compatibility_import')throw Error('transport');if(n==='get_legacy_compatibility_commit_status')return {status:'terminal',outcome:unconfirmed()};});await prepare(lost.c);await lost.c.confirmCompatibility();await lost.c.commitCompatibility();assert.ok(lost.c.state.result.message.includes('尚未确认'));await lost.c.commitCompatibility();await lost.c.queryCompatibilityStatus();assert.ok(lost.c.state.result.message.includes('持久性尚未确认'));assert.equal(lost.calls.filter(([n])=>n==='commit_legacy_compatibility_import').length,1);
});
test('stage2_restart_durability read only does not reconstruct permission',async()=>{const {root,nodes}=fakeDOM();const calls=[];const {controller:c}=mountMigration(root,{available:()=>true,invoke:async(n,a)=>{calls.push([n,a]);assert.equal(n,'get_compatibility_imported_history');return compatHistory();}});c.capabilities(capabilities());await c.compatibilityHistory();assert.equal(c.state.result,null);assert.equal(c.state.preview,null);assert.ok(nodes().some(n=>n.textContent.includes('没有验证此前目录持久性')));assert.equal(calls.length,1);});
test('stage2_namespace_identity independent same IDs explicit paging',async()=>{const {c,calls}=stage2Setup();c.capabilities(capabilities());await c.history();await c.compatibilityHistory();assert.equal(c.state.history.importId,c.state.compatibilityHistory.importId);assert.notEqual(c.state.history.namespace,c.state.compatibilityHistory.namespace);await c.history(0,0,true);assert.equal(calls.at(-1)[1].request.expectedImportId,'a'.repeat(64));await c.compatibilityHistory('a'.repeat(64),0,true);assert.deepEqual(calls.at(-1)[1].request,{importId:'a'.repeat(64),offset:0,limit:50,showLocalLabels:true});assert.equal(c.state.showLocalLabels,true);assert.equal(c.state.compatibilityShowLocalLabels,true);});
test('stage2_namespace_faults malformed nested values isolated fixed errors',async()=>{for(const corrupt of [h=>h.page.rows=[null],h=>h.page.settings.deep_integrity_check='yes',h=>{h.page.rows=[{...row(),local_labels:{raw:'PRIVATE'}}];h.page.totalRows=1;},h=>h.page.originalTextCategories=[{}],h=>h.namespace='strict']){const {c}=stage2Setup(n=>{if(n==='get_compatibility_imported_history'){const h=compatHistory();corrupt(h);return h;}});c.capabilities(capabilities());await c.history();await c.compatibilityHistory();assert.equal(c.state.historyStatus,'ready');assert.equal(c.state.compatibilityHistoryStatus,'error');assert.equal(c.state.compatibilityHistory,null);}const reverse=stage2Setup(n=>{if(n==='get_imported_history')throw Error('PRIVATE_RAW');});reverse.c.capabilities(capabilities());await reverse.c.compatibilityHistory();await reverse.c.history();assert.equal(reverse.c.state.compatibilityHistoryStatus,'ready');assert.equal(reverse.c.state.historyStatus,'error');});
test('stage2_privacy_and_regression actual DOM two step events and command whitelist',async()=>{const {root,nodes}=fakeDOM();const calls=[];const allowed=new Set(['choose_legacy_compatibility_commit_preview','confirm_legacy_compatibility_import','commit_legacy_compatibility_import','get_compatibility_imported_history']);const {controller:c}=mountMigration(root,{available:()=>true,invoke:async(n,a)=>{assert.ok(allowed.has(n));calls.push([n,a]);if(n==='choose_legacy_compatibility_commit_preview'){const p=capable();p.sourceRootDisplay='<script>hostile</script>';return p;}if(n==='confirm_legacy_compatibility_import')return {previewId:a.request.previewId,planDigest:a.request.planDigest,previewMode:COMMIT_MODE,status:'confirmed'};if(n==='commit_legacy_compatibility_import')return unconfirmed();return compatHistory();}});c.capabilities(capabilities());const focus=x=>nodes().find(n=>n.attrs['data-migration-focus']===x);const button=x=>nodes().find(n=>n.tag==='button'&&n.textContent===x);focus('migration-mode').value=COMMIT_MODE;await focus('migration-mode').fire('change');await button('选择旧应用数据根目录并预览').fire('click');assert.equal(button('保存兼容展示副本').disabled,true);for(const [key,text] of Object.entries(COMPAT_ACKS)){if(key==='ackLocalLabels')continue;focus(text).checked=true;await focus(text).fire('change');}await button('确认此兼容计划').fire('click');assert.equal(button('保存兼容展示副本').disabled,false);await button('保存兼容展示副本').fire('click');assert.ok(nodes().some(n=>n.textContent.includes('已保存且可读取')));assert.ok(!nodes().some(n=>n.tag==='script'));assert.equal(calls.length,4);assert.ok(!button('保存兼容展示副本'));});
