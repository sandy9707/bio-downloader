// Display-only controller. Imported text is never an execution capability.
export const ACKS = Object.freeze({ acknowledgeHistoryOnly:'我确认仅保存历史展示，不代表当前文件完好', acknowledgeNoAutoResume:'我确认不恢复下载、断点或启动任务', acknowledgeRelogin:'我确认账号需要重新登录，不迁移凭据', acknowledgeSettingsDisplayOnly:'我确认旧设置仅展示，不应用到当前设置', sourceApplicationStopped:'我确认旧应用已正常退出', ackLocalLabels:'我同意将原始名称和路径作为私密文本保存到本机' });
export const COMPAT_ACKS = Object.freeze({...ACKS, acknowledgeEngineSettingsNotMigrated:'我确认旧引擎设置不迁移、不应用到当前设置'});
const blankAcks = () => Object.fromEntries(Object.keys(COMPAT_ACKS).map(k => [k,false]));
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, keys) => object(v) && Object.keys(v).sort().join(',') === [...keys].sort().join(',');
const hex = v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const uint = v => Number.isSafeInteger(v) && v >= 0;
const labels = v => exactKeys(v,['name','source_name','save_path','target_dir','save_dir']) && Object.values(v).every(x=>x === null || typeof x === 'string');
export function validPage(p) {
  return object(p) && p.projectionSchema === 2 && ['minimal_redacted','local_history_labels'].includes(p.displayPolicy) && Array.isArray(p.rows) && p.rows.length <= 50 && uint(p.totalRows) && uint(p.offset) && p.offset + p.rows.length <= p.totalRows && ['omittedCategories','originalTextCategories'].every(k=>Array.isArray(p[k]) && p[k].every(x=>typeof x === 'string')) &&
    exactKeys(p.settings,['deep_integrity_check','max_concurrent','default_directory_omitted','default_directory_display','preferences_display_only']) && p.settings.preferences_display_only === true && (p.settings.deep_integrity_check === null || typeof p.settings.deep_integrity_check === 'boolean') && (p.settings.max_concurrent === null || uint(p.settings.max_concurrent)) && typeof p.settings.default_directory_omitted === 'boolean' && (p.settings.default_directory_display === null || typeof p.settings.default_directory_display === 'string') &&
    p.rows.every(r=>object(r) && ['row_id','legacy_category','legacy_status','name','source_name','verification_label','engine_label','network_mode_label','source_display','destination_display'].every(k=>typeof r[k] === 'string') && (r.size === null || uint(r.size)) && labels(r.local_labels) && labels(r.file_obj_labels) && r.stopped === true && r.requires_human_confirmation === true && r.resume_capability === 'unsupported');
}
export const COMPATIBILITY_MODE = 'persisted_engine_envelope_v1';
export const COMMIT_MODE = 'compatibility_commit_v1';
export const COMPATIBILITY_NOTICE = '有限兼容预览：当前没有保存任何历史副本，也未更改设置。仅支持已知三个旧引擎字段的识别与省略，其他不支持字段仍会拒绝。账号需重新登录；不迁移凭据、不恢复下载或旧断点，不应用 MD5 设置。';
const COMMIT_NOTICE = '尚未保存。仅将保存独立只读历史展示副本；旧引擎设置不迁移，其他旧 settings 字段仍可能拒绝整个预览。确认不写盘，之后还需显式保存。';
const COMPATIBILITY_DISABLED = '有限兼容模式仅预览，不支持保存';
const FAILURE = '操作未确认或数据格式无效；原文件保留。若预览过期请重新选择。';
const UNKNOWN_RESULT = '本次保存结果尚未确认，请查询结果或读取兼容历史核对；不要重复保存。';
const QUERY_UNAVAILABLE = '本次查询未取得有效终态；原保存结果保留。可稍后查询或读取兼容历史，不要重复保存。';
const QUERY_PENDING = '本次查询返回待处理状态；原保存结果保留，不据此判断未发布。请勿重复保存。';
const QUERY_CONFLICT = '本次查询与已知保存结果冲突；保留原结果，不据此更改发布或持久性判断。请勿重复保存。';
const READ_DURABILITY = '已有展示副本当前可读取；本次仅验证内容，没有验证此前目录持久性。不要将可读取视为已完成持久性确认。';
const warningKeys = ['category','dropped_top_level_fields','validated_engine_entries'];
const warnings = w => Array.isArray(w) && w.length <= 1 && w.every(x=>exactKeys(x,warningKeys) && x.category === 'legacy_engine_settings_not_migrated' && x.dropped_top_level_fields === 3 && x.validated_engine_entries === 10);
const previewKeys = ['previewKind','previewId','planDigest','expiresInSeconds','sourceRootDisplay','page','compatibilityMode','warnings','commitSupported','commitDisabledReason'];
function commonPreview(p) { return uuid(p.previewId) && hex(p.planDigest) && p.expiresInSeconds === 900 && typeof p.sourceRootDisplay === 'string' && validPage(p.page) && p.compatibilityMode === COMPATIBILITY_MODE && warnings(p.warnings); }
export function validCompatibilityPreview(p) { return exactKeys(p,previewKeys) && commonPreview(p) && p.previewKind === 'compatibility_preview_only' && p.commitSupported === false && p.commitDisabledReason === COMPATIBILITY_DISABLED; }
export function validCommitPreview(p) { return exactKeys(p,[...previewKeys,'previewMode']) && commonPreview(p) && p.previewKind === 'compatibility_commit_capable' && p.previewMode === COMMIT_MODE && p.commitSupported === true && p.commitDisabledReason === null; }
export function validCapabilities(c) { return exactKeys(c,['contractVersion','compatibilityCommit','compatibilityHistoryRead','compatibilityCommitDisabledReason']) && c.contractVersion === 1 && typeof c.compatibilityCommit === 'boolean' && c.compatibilityHistoryRead === c.compatibilityCommit && (c.compatibilityCommit ? c.compatibilityCommitDisabledReason === null : ['feature_disabled','platform_unsupported','validation_host'].includes(c.compatibilityCommitDisabledReason)); }
export function validOutcome(o) {
  if (!object(o)) return false;
  if (o.status === 'published') return exactKeys(o,['status','importId','durability','alreadyImported']) && hex(o.importId) && o.durability === 'directory_sync_completed' && typeof o.alreadyImported === 'boolean';
  if (o.status === 'published_durability_unconfirmed') return exactKeys(o,['status','importId','durability']) && hex(o.importId) && o.durability === 'unconfirmed';
  return exactKeys(o,['status','errorCode']) && o.status === 'not_published' && o.errorCode === 'not_published';
}
function validHistory(h, ns) {
  if (!object(h) || h.namespace !== ns || !uint(h.partitionCount) || !uint(h.partitionIndex)) return false;
  if (h.partitionCount === 0) { if (h.partitionIndex !== 0 || h.importId !== null || h.page !== null) return false; }
  else if (h.partitionIndex >= h.partitionCount || !hex(h.importId) || !validPage(h.page)) return false;
  if (ns === 'strict') return exactKeys(h,['namespace','partitionCount','partitionIndex','importId','page']);
  return exactKeys(h,['namespace','partitionCount','partitionIndex','importId','page','previousImportId','nextImportId','warnings','durability']) && warnings(h.warnings) && h.durability === 'not_verified_by_read' && (h.partitionCount ? true : h.warnings.length === 0) && [h.previousImportId,h.nextImportId].every(x=>x === null || hex(x)) && (h.partitionIndex === 0 ? h.previousImportId === null : hex(h.previousImportId)) && (h.partitionIndex + 1 >= h.partitionCount ? h.nextImportId === null : hex(h.nextImportId));
}
export function createMigration({ invoke, render = () => {}, available = () => true }) {
  const state = { mode:'strict', policy:'minimal_redacted', preview:null, acks:blankAcks(), confirmed:false, capabilities:false, busy:false, error:'', message:'仅在您选择旧目录后读取；不会探测旧配置。', history:null, historyStatus:'idle', historyError:'', showLocalLabels:false, compatibilityHistory:null, compatibilityHistoryStatus:'idle', compatibilityHistoryError:'', compatibilityShowLocalLabels:false, result:null };
  let epoch = 0, previewMode = null, strictGeneration = 0, compatibilityGeneration = 0;
  const clear = () => { state.preview = null; previewMode = null; state.acks = blankAcks(); state.confirmed = false; };
  const commitPreview = () => state.capabilities && state.mode === COMMIT_MODE && previewMode === COMMIT_MODE && validCommitPreview(state.preview);
  const allAcks = keys => keys.every(k=>(k === 'ackLocalLabels' && state.preview.page.displayPolicy !== 'local_history_labels') || state.acks[k] === true);
  const ready = () => state.mode === 'strict' && previewMode === 'strict' && state.preview?.previewKind === undefined && state.preview?.commitSupported === true && !state.busy && allAcks(Object.keys(ACKS));
  const canConfirm = () => !state.busy && commitPreview() && allAcks(Object.keys(COMPAT_ACKS));
  const canCommit = () => canConfirm() && state.confirmed;
  const payload = p => ({previewId:p.previewId,planDigest:p.planDigest,previewMode:COMMIT_MODE,...Object.fromEntries(Object.keys(COMPAT_ACKS).map(k=>[k,state.acks[k]]))});
  async function action(work) {
    if (state.busy || !available()) return;
    const generation = epoch; state.busy = true; state.error = ''; render();
    try { await work(()=>generation === epoch); } catch { if (generation === epoch) state.error = FAILURE; }
    finally { state.busy = false; render(); }
  }
  async function change(key,value) {
    if (state[key] === value) return;
    const id = state.preview?.previewId; state[key] = value; const generation = ++epoch;
    clear(); state.error = ''; state.message = '选项已改变；旧预览不可保存，请重新选择旧目录。'; render();
    if (id) { try { await invoke('cancel_legacy_import',{previewId:id}); } catch { if (epoch === generation) { state.error = '旧预览释放未确认；本地已禁用保存，请等待处理完成后重新选择。'; render(); } } }
    else if (state.busy) { state.message = '旧操作仍在处理；结果已失效，尚未确认取消。'; render(); }
  }
  async function readCompatibility(importId = null, offset = 0, show = state.compatibilityShowLocalLabels) {
    if (!state.capabilities || !available()) return null;
    const generation = ++compatibilityGeneration;
    state.compatibilityHistoryStatus = 'loading'; state.compatibilityHistoryError = ''; state.compatibilityShowLocalLabels = show === true; render();
    try {
      const h = await invoke('get_compatibility_imported_history',{request:{importId,offset,limit:50,showLocalLabels:show === true}});
      if (!validHistory(h,'compatibility') || (importId !== null && h.importId !== importId) || (h.page && h.page.offset !== offset)) throw Error();
      if (generation !== compatibilityGeneration) return null;
      state.compatibilityHistory = h; state.compatibilityHistoryStatus = h.partitionCount ? 'ready' : 'empty'; return h;
    } catch { if (generation === compatibilityGeneration) { state.compatibilityHistory = null; state.compatibilityHistoryStatus = 'error'; state.compatibilityHistoryError = '兼容历史读取失败；不是空历史。请重新读取。'; } return null; }
    finally { render(); }
  }
  async function acceptOutcome(result,o) {
    if (!validOutcome(o)) throw Error();
    result.outcome = o; delete result.totalRows;
    if (o.status === 'not_published') { result.message = '本次调用未确认新发布；不代表以前相同副本不存在。请重新选择并确认，不自动重试。'; render(); return; }
    result.message = `展示副本已发布；${o.durability === 'unconfirmed' ? '持久性未确认' : '目录同步已完成'}，正在核对可读取性。`; render();
    const h = await readCompatibility(o.importId);
    if (h && h.importId === o.importId && (!result.policy || h.page.displayPolicy === result.policy) && (!result.warnings || JSON.stringify(h.warnings) === JSON.stringify(result.warnings))) {
      result.totalRows = h.page.totalRows;
      result.message = o.durability === 'unconfirmed' ? '展示副本已保存且可读取；目录持久性尚未确认。请勿按普通失败重复保存。未更改当前设置，也未创建或恢复下载任务。' : '展示副本已保存且可读取；本次目录同步已完成，不是断电绝对保证。未更改当前设置，也未创建或恢复下载任务。';
    } else result.message = `展示副本已发布，但本次未能核对可读取性；${o.durability === 'unconfirmed' ? '持久性未确认' : '目录同步已完成'}。请重新读取兼容历史，不要按普通失败重复保存。`;
    render();
  }
  return { state, ready, canConfirm, canCommit,
    capabilities(value) { const enabled = validCapabilities(value) && value.compatibilityCommit; state.capabilities = enabled; if (!enabled) { ++compatibilityGeneration; state.compatibilityHistory = null; state.compatibilityHistoryStatus = 'idle'; if (state.mode === COMMIT_MODE) void change('mode','strict'); } render(); },
    mode(value) { if (['strict',COMPATIBILITY_MODE].includes(value) || (value === COMMIT_MODE && state.capabilities)) return change('mode',value); },
    policy(value) { if (['minimal_redacted','local_history_labels'].includes(value)) return change('policy',value); },
    acknowledge(key,checked) { if (!state.busy && (previewMode === 'strict' ? Object.hasOwn(ACKS,key) : commitPreview() && Object.hasOwn(COMPAT_ACKS,key))) { state.acks[key] = checked === true; state.confirmed = false; render(); } },
    choose() { return action(async current=>{
      clear(); state.message = '请选择含 settings.json 和 transfers.json 的旧应用数据根目录（不是下载目录）。'; render();
      const mode = state.mode, policy = state.policy;
      const request = mode === 'strict' ? {policy} : mode === COMMIT_MODE ? {policy,compatibilityMode:COMPATIBILITY_MODE,previewMode:COMMIT_MODE} : {policy,compatibilityMode:COMPATIBILITY_MODE};
      const command = mode === 'strict' ? 'choose_legacy_import_preview' : mode === COMMIT_MODE ? 'choose_legacy_compatibility_commit_preview' : 'choose_legacy_compatibility_preview';
      const p = await invoke(command,{request});
      if (!current()) { if (typeof p?.previewId === 'string') { try { await invoke('cancel_legacy_import',{previewId:p.previewId}); } catch { /* Cannot promise cancellation. */ } } return; }
      if (p === null) { state.message = '已取消选择；未保存、未更改默认下载目录。'; return; }
      if (mode === COMMIT_MODE ? !validCommitPreview(p) : mode === COMPATIBILITY_MODE ? !validCompatibilityPreview(p) : (!validPage(p?.page) || p.previewKind !== undefined || typeof p.previewId !== 'string' || typeof p.planDigest !== 'string' || typeof p.commitSupported !== 'boolean' || typeof p.sourceRootDisplay !== 'string')) throw Error();
      if (p.page.displayPolicy !== policy) throw Error();
      state.preview = p; previewMode = mode; state.message = mode === COMMIT_MODE ? COMMIT_NOTICE : mode === 'strict' ? '预览有效期15分钟。每页最多50项；确认针对整个摘要绑定的计划，不表示您已看过所有记录。' : COMPATIBILITY_NOTICE;
    }); },
    page(offset) { return action(async current=>{ const p = state.preview; if (!p) return; const next = await invoke('get_legacy_preview_page',{request:{previewId:p.previewId,offset,limit:50}}); if (!current() || state.preview !== p) return; if (!validPage(next) || next.displayPolicy !== p.page.displayPolicy) throw Error(); p.page = next; }); },
    cancel() { return action(async current=>{ const id = state.preview?.previewId; if (!id) return; clear(); state.message = '正在请求释放预览；尚未确认取消。'; render(); await invoke('cancel_legacy_import',{previewId:id}); if (!current()) return; ++epoch; state.message = '预览已释放；取消不更改文件。'; }); },
    commit() { if (!ready()) return Promise.resolve(); return action(async current=>{ const p = state.preview; const receipt = await invoke('commit_legacy_import',{request:{previewId:p.previewId,planDigest:p.planDigest,...Object.fromEntries(Object.keys(ACKS).map(k=>[k,state.acks[k]]))}}); if (!current() || state.preview !== p) return; if (typeof receipt?.importId !== 'string' || !Number.isSafeInteger(receipt.historyRecords)) throw Error(); clear(); state.message = `已保存 ${receipt.historyRecords} 条展示记录；没有创建或恢复下载任务。`; }); },
    confirmCompatibility() { if (!canConfirm()) return Promise.resolve(); return action(async current=>{ const p = state.preview, request = payload(p); state.confirmed = false; const r = await invoke('confirm_legacy_compatibility_import',{request}); if (!current() || state.preview !== p) return; if (!exactKeys(r,['previewId','planDigest','previewMode','status']) || r.previewId !== p.previewId || r.planDigest !== p.planDigest || r.previewMode !== COMMIT_MODE || r.status !== 'confirmed') throw Error(); state.confirmed = true; state.message = '兼容计划已确认，尚未保存；请显式保存展示副本。'; }); },
    commitCompatibility() { if (!canCommit()) return Promise.resolve(); return action(async current=>{
      const p = state.preview, request = payload(p), result = {previewId:p.previewId,policy:p.page.displayPolicy,warnings:p.warnings,outcome:null,queryNotice:'',message:'正在保存；取消不能撤回已发布副本。'};
      state.result = result; state.confirmed = false; render();
      try { const o = await invoke('commit_legacy_compatibility_import',{request}); if (current() && state.preview === p) clear(); await acceptOutcome(result,o); }
      catch { if (current() && state.preview === p) clear(); result.message = UNKNOWN_RESULT; }
    }); },
    queryCompatibilityStatus() { if (!state.capabilities || !state.result) return Promise.resolve(); return action(async()=>{
      const result = state.result;
      try {
        const r = await invoke('get_legacy_compatibility_commit_status',{request:{previewId:result.previewId}});
        if (exactKeys(r,['status','outcome']) && r.status === 'terminal' && validOutcome(r.outcome)) {
          // Terminal facts are immutable: neither upgrade nor downgrade a known receipt.
          // Matching receipts may refresh readability, but retain the original outcome.
          if (result.outcome && !Object.keys(result.outcome).every(k=>result.outcome[k] === r.outcome[k])) { result.queryNotice = QUERY_CONFLICT; return; }
          result.queryNotice = '';
          await acceptOutcome(result,result.outcome || r.outcome);
        } else if (exactKeys(r,['status']) && ['pending','unknown'].includes(r.status)) result.queryNotice = r.status === 'pending' ? QUERY_PENDING : QUERY_UNAVAILABLE;
        else result.queryNotice = QUERY_UNAVAILABLE;
      } catch { result.queryNotice = QUERY_UNAVAILABLE; }
    }); },
    compatibilityHistory(importId = null,offset = 0,show = state.compatibilityShowLocalLabels) { return readCompatibility(importId,offset,show); },
    async history(partitionIndex = 0, offset = 0, showLocalLabels = state.showLocalLabels) {
      if (!available()) return; const generation = ++strictGeneration; const expectedImportId = state.history?.partitionIndex === partitionIndex ? state.history.importId : null;
      state.historyStatus = 'loading'; state.historyError = ''; state.showLocalLabels = showLocalLabels === true; render();
      try { const h = await invoke('get_imported_history',{request:{partitionIndex,offset,limit:50,showLocalLabels:state.showLocalLabels,expectedImportId}}); if (!validHistory(h,'strict') || (expectedImportId && h.importId !== expectedImportId) || (h.page && h.page.offset !== offset)) throw Error(); if (generation !== strictGeneration) return; state.history = h; state.historyStatus = h.partitionCount ? 'ready' : 'empty'; }
      catch { if (generation === strictGeneration) { state.history = null; state.historyStatus = 'error'; state.historyError = '严格历史读取失败；不是空历史。请重新读取。'; state.error = FAILURE; } }
      finally { render(); }
    }
  };
}

// All imported strings enter the DOM through textContent, never HTML or URL attributes.
export function mountMigration(root, options) {
  const doc = root.ownerDocument;
  const node = (tag, text, parent = root) => { const e = doc.createElement(tag); if (text != null) e.textContent = String(text); parent.append(e); return e; };
  const button = (text, fn, disabled, parent) => { const b = node('button',text,parent); b.type = 'button'; b.disabled = disabled; b.setAttribute('data-migration-focus',text); b.addEventListener('click',fn); return b; };
  const check = (text, checked, fn, disabled, parent = root) => { const label = node('label',null,parent), input = node('input',null,label); input.type = 'checkbox'; input.setAttribute('data-migration-focus',text); input.checked = checked; input.disabled = disabled; input.addEventListener('change', () => fn(input.checked)); node('span',text,label); };
  let controller;
  function renderPage(p, parent, change) {
    node('p',`共 ${p.totalRows} 项 · 当前 ${p.offset + (p.rows.length ? 1 : 0)}–${p.offset + p.rows.length} 项`,parent);
    node('p',`省略类别：${p.omittedCategories.join('、')}`,parent);
    node('p',`原始文本类别：${p.originalTextCategories.join('、') || '无'}`,parent);
    node('p',`旧设置（仅展示不应用）：MD5 ${p.settings.deep_integrity_check ?? '未知'}；并发 ${p.settings.max_concurrent ?? '未知'}；默认目录 ${p.settings.default_directory_display ?? '省略'}`,parent);
    for (const r of p.rows) { const item = node('article',null,parent); item.className = 'migration-row'; node('strong',r.name,item); node('p',`${r.legacy_category} · ${r.legacy_status} · ${r.network_mode_label} · ${r.verification_label}`,item); node('p',`${r.source_name} · ${r.destination_display}`,item); for (const [group, labels] of [['记录标签',r.local_labels],['文件标签',r.file_obj_labels]]) for (const [key,value] of Object.entries(labels || {})) if (value !== null) node('p',`${group} ${key}：${value}`,item); }
    const nav = node('div',null,parent); nav.className = 'toolbar'; button('上一页', () => change(Math.max(0,p.offset - 50)), controller.state.busy || p.offset === 0,nav); button('下一页', () => change(p.offset + 50), controller.state.busy || p.offset + p.rows.length >= p.totalRows,nav);
  }
  function render() {
    const s = controller.state, disabled = s.busy || !options.available();
    const focused = root.contains?.(doc.activeElement) ? doc.activeElement?.getAttribute('data-migration-focus') : null;
    root.replaceChildren(); root.setAttribute('aria-busy',String(s.busy));
    node('h2','旧版历史 · 仅展示导入');
    node('p','不会探测旧配置，不读取下载文件或旧断点。账号需重新登录；旧设置仅展示、不应用；历史不会恢复、加速或创建任务。');
    const modeLabel = node('label','解析模式 '), modeSelect = node('select',null,modeLabel);
    for (const [value,text] of [['strict','严格解析（默认）'],[COMPATIBILITY_MODE,'有限兼容预览（不保存）'],...(s.capabilities ? [[COMMIT_MODE,'有限兼容保存展示副本（实验）']] : [])]) { const o = node('option',text,modeSelect); o.value = value; }
    modeSelect.setAttribute('data-migration-focus','migration-mode'); modeSelect.value = s.mode; modeSelect.disabled = disabled; modeSelect.addEventListener('change', () => controller.mode(modeSelect.value));
    if (s.mode !== 'strict') node('p',s.mode === COMMIT_MODE ? COMMIT_NOTICE : COMPATIBILITY_NOTICE);
    const label = node('label','预览隐私模式 '), select = node('select',null,label);
    for (const [value,text] of [['minimal_redacted','默认脱敏（不保留名称与路径）'],['local_history_labels','允许预览本机原始名称和路径（可能含私密文本）']]) { const o = node('option',text,select); o.value = value; }
    select.setAttribute('data-migration-focus','privacy-policy');
    select.value = s.policy; select.disabled = disabled; select.addEventListener('change', () => controller.policy(select.value));
    button('选择旧应用数据根目录并预览', () => controller.choose(),disabled);
    const status = node('p',s.error || s.message); status.setAttribute('role','status'); status.className = s.error ? 'error' : 'help';
    if (s.preview) {
      const p = s.preview, section = node('section'); node('h3',s.mode === 'strict' ? '待确认预览' : s.mode === COMMIT_MODE ? '有限兼容保存计划（尚未保存）' : '有限兼容预览（不保存）',section); node('p',`已选择：${p.sourceRootDisplay}`,section); node('p',`计划摘要：${p.planDigest}`,section);
      node('p',s.mode === 'strict' ? '预览15分钟后由原生端失效并释放。仅展示每页50项，以下确认作用于整个计划，不表示已查看每一行。' : '预览15分钟后失效；本阶段仅预览、尚未导入或保存。',section);
      if (s.mode !== 'strict' && p.warnings?.length) node('p','已识别并省略3个旧引擎字段（10项引擎条目）。旧选择保留在原配置中，不自动采用或翻译；旧断点不恢复，不启动下载。本阶段仅预览、尚未导入或保存。',section);
      if (!p.commitSupported) node('p',p.commitDisabledReason || '当前平台禁止提交',section);
      renderPage(p.page,section,offset => controller.page(offset));
      if (s.mode === 'strict' && p.previewKind === undefined) {
      for (const [key,text] of Object.entries(ACKS)) if (key !== 'ackLocalLabels' || p.page.displayPolicy === 'local_history_labels') check(text,s.acks[key],value => controller.acknowledge(key,value),disabled,section);
      button('确认保存展示副本', () => controller.commit(), disabled || !controller.ready(),section);
      }
      if (s.mode === COMMIT_MODE && p.previewKind === 'compatibility_commit_capable') {
        for (const [key,text] of Object.entries(COMPAT_ACKS)) if (key !== 'ackLocalLabels' || p.page.displayPolicy === 'local_history_labels') check(text,s.acks[key],value=>controller.acknowledge(key,value),disabled,section);
        button('确认此兼容计划',()=>controller.confirmCompatibility(),disabled || !controller.canConfirm(),section);
        button('保存兼容展示副本',()=>controller.commitCompatibility(),disabled || !controller.canCommit(),section);
      }
      button('取消并释放预览', () => controller.cancel(),disabled,section);
    }
    if (s.result) { const result = node('section'); node('h3','本次兼容保存结果',result); const status = node('p',s.result.message,result); status.setAttribute('role','status'); if (s.result.queryNotice) { const notice = node('p',s.result.queryNotice,result); notice.setAttribute('role','status'); } if (uint(s.result.totalRows)) node('p',`本次核对共 ${s.result.totalRows} 条展示记录`,result); button('查询本次结果',()=>controller.queryCompatibilityStatus(),disabled || !s.capabilities,result); button('重新读取兼容历史',()=>controller.compatibilityHistory(s.result.outcome?.importId ?? null),disabled || !s.capabilities,result); button('重新选择并生成新预览',async()=>{ await controller.mode(COMMIT_MODE); await controller.choose(); },disabled || !s.capabilities,result); node('p','重新选择并生成新预览将开始新的逐项确认流程，不是重试本次保存。',result); }
    const history = node('section'); node('h3','严格历史展示分区',history);
    node('p',s.historyError || (s.historyStatus === 'loading' ? '正在读取严格历史…' : s.historyStatus === 'empty' ? '严格历史为空。' : ''),history);
    check('本次读取显示曾获许可保存的原始标签（不改变磁盘副本）',s.showLocalLabels,value => controller.history(0,0,value),disabled,history);
    button('读取已导入历史', () => controller.history(),disabled,history);
    node('p','读取会校验全部已有分区后只返回当前页；分区较大时可能需要等待。坏格式或未知版本会明确报错，不作为空历史。',history);
    if (s.history) { const h = s.history; node('p',`共 ${h.partitionCount} 个分区`,history); if (h.page) { node('p',`当前分区 ${h.partitionIndex + 1}`,history); button('上个分区', () => controller.history(h.partitionIndex - 1),disabled || h.partitionIndex === 0,history); button('下个分区', () => controller.history(h.partitionIndex + 1),disabled || h.partitionIndex + 1 >= h.partitionCount,history); renderPage(h.page,history,offset => controller.history(h.partitionIndex,offset)); } }
    if (s.capabilities) {
      const section = node('section'); node('h3','兼容历史展示分区（实验）',section);
      check('本次兼容历史读取显示已获许可的本机标签',s.compatibilityShowLocalLabels,v=>controller.compatibilityHistory(s.compatibilityHistory?.importId ?? null,0,v),disabled,section);
      button('读取兼容历史',()=>controller.compatibilityHistory(),disabled,section);
      const status = node('p',s.compatibilityHistoryError || (s.compatibilityHistoryStatus === 'loading' ? '正在读取兼容历史…' : s.compatibilityHistoryStatus === 'empty' ? '兼容历史为空。' : ''),section); status.setAttribute('role','status');
      const h = s.compatibilityHistory;
      if (h?.page) { node('p',READ_DURABILITY,section); node('p',`共 ${h.partitionCount} 个兼容分区 · 当前 ${h.partitionIndex + 1}`,section); button('上个兼容分区',()=>controller.compatibilityHistory(h.previousImportId),disabled || h.previousImportId === null,section); button('下个兼容分区',()=>controller.compatibilityHistory(h.nextImportId),disabled || h.nextImportId === null,section); renderPage(h.page,section,offset=>controller.compatibilityHistory(h.importId,offset)); }
    }
    if (focused) [...root.querySelectorAll('[data-migration-focus]')].find(e => e.getAttribute('data-migration-focus') === focused)?.focus({preventScroll:true});
  }
  controller = createMigration({ ...options, render }); render(); return { controller, render };
}
