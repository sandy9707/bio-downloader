// One explicit native recovery owner, independent from the Rust transfer scheduler.
export function mountLegacyAria2(root, { invoke, available }) {
  let busy = false, preview = null, resumeId = null, activeId = null, ready = false;
  root.innerHTML = `<h2>旧任务恢复副本 · aria2</h2>
    <p>先退出旧版下载器。选择单个 .biodl.json 和新目标目录，核对大小后才复制和续传；复制后会重读副本做全文摘要比对，大文件需要额外磁盘读写时间，可随时停止。原数据、原断点与旧记录全部保留。不扫描旧配置，不转换为 Rust 分片。</p>
    <p data-status role="status"></p><button data-choose disabled>选择单个旧任务…</button> <button data-refresh>同步恢复副本</button>
    <form data-form hidden><p data-preview></p><label>重新提供完整原 URL <input data-url type="password" autocomplete="off" spellcheck="false" required></label>
    <label><input data-consent type="checkbox" required> 我已退出旧版下载器，授权复制此任务到显示的新目录并以原 aria2 直连续传；原件保留。</label>
    <p>仅支持强 ETag、可验证完整分片的 guarded aria2 HTTP(S) 记录。Axel、selectedPlain、缺失或损坏断点暂不支持；不自动改为从头下载。URL 仅留原生进程内存，重启后必须重新提供。</p>
    <button data-start type="submit">确认复制并恢复</button> <button data-dismiss type="button">取消选择</button></form>
    <div data-rows></div><p class="help">同时最多一个恢复副本运行。停止或退出保留副本，重启不自动恢复。完成状态仅代表长度、版本及抽样通过，不冒称参考 MD5 全文核验。</p>`;
  const el = s => root.querySelector(`[data-${s}]`);
  if (!el('choose')) return { refresh: async () => {} };
  const say = text => { el('status').textContent = text; };
  const reset = () => { preview = null; resumeId = null; el('form').hidden = true; el('url').value = ''; el('consent').checked = false; };
  const gates = () => { el('choose').disabled = busy || !!activeId || !ready || !available(); el('start').disabled = busy || !!activeId || !ready; el('refresh').disabled = busy || !available(); };
  async function refresh() {
    if (!available() || busy) return;
    busy = true; gates();
    try {
      const state = await invoke('legacy_aria2_status'); ready = state.available;
      activeId = state.active ? state.rows.find(r => ['copying','running','checking'].includes(r.state))?.id || 'active' : null;
      say(state.reason); el('rows').replaceChildren();
      for (const row of state.rows) {
        const card = document.createElement('article'); card.className = 'card';
        const title = document.createElement('h3'); title.textContent = `${row.name} · ${row.state}`; card.append(title);
        const detail = document.createElement('p'); detail.textContent = `${row.bytes.toLocaleString()} / ${row.total.toLocaleString()} 字节 · ${row.message}`; card.append(detail);
        const destination = document.createElement('p'); destination.textContent = row.destination; card.append(destination);
        if (activeId === row.id) {
          const stop = document.createElement('button'); stop.textContent = '停止并保留副本';
          stop.onclick = async () => { stop.disabled = true; try { await invoke('cancel_legacy_aria2', { id:row.id }); say('正在停止本次自有 aria2；副本保留，等待任务回收。'); } catch(e) { say(String(e)); stop.disabled = false; } }; card.append(stop);
        } else if (row.canResume && ['paused','failed'].includes(row.state)) {
          const resume = document.createElement('button'); resume.textContent = '重供原 URL 后继续副本'; resume.disabled = !!activeId || !ready;
          resume.onclick = () => { reset(); resumeId = row.id; el('form').hidden = false; el('preview').textContent = `继续已有恢复副本：${row.destination}，${row.total.toLocaleString()} 字节。不重新复制，不改原文件。`; el('start').textContent = '确认继续恢复副本'; }; card.append(resume);
        }
        el('rows').append(card);
      }
    } catch(e) { ready = false; say(String(e)); }
    finally { busy = false; gates(); }
  }
  el('choose').onclick = async () => {
    if (busy || !ready || activeId) return;
    busy = true; reset(); gates();
    try { preview = await invoke('choose_legacy_aria2'); if (preview) {
      el('preview').textContent = `${preview.name}，文件总大小 ${preview.size.toLocaleString()} 字节；预留新增空间至少 ${preview.requiredSpace.toLocaleString()} 字节。目标 ${preview.target} 下新建独立恢复目录，原件保留。现在尚未复制或请求原 URL。`;
      el('form').hidden = false; el('start').textContent = '确认复制并恢复';
    }} catch(e) { say(String(e)); } finally { busy = false; gates(); }
  };
  el('form').onsubmit = async event => {
    event.preventDefault(); if (busy || activeId || !ready || !el('consent').checked || (!preview && !resumeId)) return;
    busy = true; gates();
    const url = el('url').value; el('url').value = '';
    try { activeId = await invoke('start_legacy_aria2', { request:{selectionId:preview?.selectionId ?? null,resumeId,url,acknowledgeCopy:true,oldApplicationStopped:true} }); reset(); say('已交给原生恢复任务，可停止并保留副本。'); }
    catch(e) { reset(); say(`${String(e)}；请重新选择或重新提供原 URL。`); }
    finally { busy = false; gates(); await refresh(); }
  };
  el('dismiss').onclick = reset; el('refresh').onclick = refresh;
  const timer = setInterval(() => { if (available() && !root.closest('[hidden]')) refresh(); }, 1500);
  window.addEventListener('beforeunload', () => clearInterval(timer), { once:true });
  return { refresh };
}
