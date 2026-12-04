document.addEventListener('DOMContentLoaded', () => {
  const versionField = document.getElementById('settingsAppVersion');
  if (!versionField || !window.__TAURI_INTERNALS__) return;
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const controls = document.createElement('div');
  controls.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:.55rem;margin-top:.55rem';
  versionField.parentElement.after(controls);
  const advanced = document.createElement('input');
  Object.assign(advanced, {type:'checkbox', id:'advancedUpdateMode', checked:false, disabled:true});
  const advancedSlot = document.getElementById('settingsAdvancedUpdateSlot');
  if (advancedSlot) {
    advancedSlot.hidden = false;
    const title = document.createElement('label');
    title.style.fontWeight = '600';
    title.textContent = '高级更新通道';
    const box = document.createElement('div');
    box.style.cssText = 'display:flex;flex-direction:column;gap:.45rem;margin-top:.45rem;padding:.75rem;background:var(--bg-input);border-radius:8px;border:1px solid var(--border-color)';
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;flex-wrap:nowrap;gap:1rem';
    const textWrap = document.createElement('div');
    textWrap.style.cssText = 'flex:1;min-width:0';
    const nameEl = document.createElement('div');
    nameEl.style.cssText = 'font-size:.9rem;font-weight:600;color:var(--text-main)';
    nameEl.textContent = '高级模式（接收预览版更新）';
    const hint = document.createElement('div');
    hint.style.cssText = 'font-size:.8rem;color:var(--text-muted);line-height:1.5;margin-top:.2rem';
    hint.textContent = '开启后将检查并接收测试阶段的预览版更新；日常科研使用建议保持关闭，仅接收正式稳定版。';
    textWrap.append(nameEl, hint);
    advanced.setAttribute('aria-label', '高级模式（接收预览版更新）');
    const switchLabel = document.createElement('label');
    switchLabel.className = 'switch';
    switchLabel.style.cssText = 'flex:0 0 44px;margin-left:auto';
    const slider = document.createElement('span');
    slider.className = 'switch-slider';
    switchLabel.append(advanced, slider);
    row.append(textWrap, switchLabel);
    box.append(row);
    if (typeof advancedSlot.replaceChildren === 'function') advancedSlot.replaceChildren(title, box);
    else { advancedSlot.innerHTML = ''; advancedSlot.append(title, box); }
  } else {
    const label = document.createElement('label');
    label.append(advanced, ' 高级模式（接收预览版更新）');
    controls.append(label);
  }
  const button = (parent, id, textContent) => {
    const el = document.createElement('button');
    Object.assign(el, {id, type:'button', className:'btn btn-secondary', textContent});
    parent.append(el);
    return el;
  };
  const check = button(controls, 'checkStableUpdate', '检查更新');
  const install = button(controls, 'installStableUpdate', '下载更新并重启');
  const downloadInApp = button(controls, 'downloadUpdateInApp', '在下载中心下载安装包');
  const downloadPage = button(controls, 'openLiteDownloadPage', '前往官网下载页');
  downloadInApp.onclick = async () => {
    if (!offer || !offer.download_url) return;
    if (typeof window.enqueueDirectDownloadInLite === 'function') {
      await window.enqueueDirectDownloadInLite({
        name: offer.file_name || `BioDownloader-Lite-${offer.version}`,
        url: offer.download_url,
        sourceLabel: 'Lite 安装包'
      });
    } else {
      status.textContent = '下载中心尚未就绪，请稍后再试或点击「下载更新并重启」。';
    }
  };
  downloadPage.onclick = async () => {
    const url = 'https://biodown.ye.aimeals.cn/downloads/lite/download.html';
    try {
      await invoke('core_call', { channel: 'open-external-url', payload: { url } });
    } catch (err) {
      status.textContent = `无法打开官网下载页：${err}`;
    }
  };
  const status = document.createElement('div');
  status.setAttribute('role','status');
  status.style.cssText = 'flex-basis:100%;font-size:.84rem;color:var(--text-muted)';
  const progress = document.createElement('progress');
  progress.max = 100;
  progress.style.width = '100%';
  progress.setAttribute('aria-label','更新下载进度');
  controls.append(status, progress);
  const nav = document.querySelector('.nav-item[onclick*="settings-tab"]');
  const notice = button(nav?.parentElement || document.body, 'stableUpdateNotice', '发现新版');
  notice.onclick = () => { switchTab('settings-tab'); controls.scrollIntoView({block:'center'}); install.focus(); };
  const visible = (el, show) => { el.hidden = !show; el.style.display = show ? '' : 'none'; };
  const cacheKey = enabled => `lite.updater.v2.${enabled ? 'advanced' : 'stable'}`;
  const remove = key => { try { localStorage.removeItem(key); } catch (_) {} };
  let current, mode, cache = {}, offer, operation, changing = true;
  const persist = () => { try { localStorage.setItem(cacheKey(mode.advanced), JSON.stringify(cache)); } catch (_) {} };
  const buttons = () => {
    advanced.disabled = changing || !mode || operation?.committing === true;
    check.disabled = install.disabled = downloadInApp.disabled = changing || !mode || !!operation;
  };
  const showOffer = value => {
    offer = value;
    visible(install, !!offer); visible(downloadInApp, Boolean(offer && offer.download_url)); visible(notice, !!offer);
    install.textContent = '下载更新并重启';
    if (offer) {
      const kind = offer.channel === 'preview' ? '预览版' : '正式版';
      const route = offer.source
        ? `（${offer.used_fallback ? '已回退至' : '来源：'}${offer.source}${offer.mode ? ` · ${offer.mode}` : ''}）`
        : '';
      notice.textContent = `${kind} ${offer.version} · 查看更新`;
      status.textContent = `可更新至${kind} ${offer.version}${route}。${offer.notes || ''}`;
    }
  };
  // Only the native updater chooses a candidate. Cached notices are cosmetic and
  // get checked against the installed build and allowed channel before rendering.
  const versionParts = text => {
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-preview\.(0|[1-9]\d*))?$/.exec(text);
    return match && [BigInt(match[1]), BigInt(match[2]), BigInt(match[3]), match[4] === undefined ? 1n : 0n, BigInt(match[4] || 0)];
  };
  const valid = value => {
    if (!value || typeof value.version !== 'string') return false;
    const next = versionParts(value.version), installed = versionParts(current);
    if (!next || !installed || value.channel !== (next[3] ? 'stable' : 'preview')) return false;
    if (value.channel === 'preview' && !mode.advanced) return false;
    const first = next.findIndex((n,i) => n !== installed[i]);
    return first >= 0 && next[first] > installed[first];
  };
  const loadMode = value => {
    mode = value;
    advanced.checked = mode.advanced;
    if (!mode.advanced) remove(cacheKey(true));
    remove('lite.stable.updater.v1');
    try { cache = JSON.parse(localStorage.getItem(cacheKey(mode.advanced))) || {}; } catch (_) { cache = {}; }
    if (cache.pending === current) status.textContent = `已更新至 ${current}`;
    if (cache.build !== current) cache = {build:current};
    delete cache.pending;
    if (!valid(cache.offer)) delete cache.offer;
    showOffer(cache.offer); persist();
  };
  visible(progress,false); showOffer(null); buttons();
  async function initialize() {
    const [version, value] = await Promise.all([
      invoke('core_call', {channel:'get-app-version', payload:null}), invoke('update_mode', {})
    ]);
    current = version; loadMode(value); changing = false; buttons();
  }
  const ready = initialize().catch(err => { status.textContent = String(err); });
  let manualCheckActive = false;
  window.__TAURI__?.event?.listen?.('stable-update-check-status', ({payload}) => {
    if (manualCheckActive && payload?.detail) status.textContent = payload.detail;
  });
  async function checkNow(manual) {
    await ready;
    if (changing || !mode || operation) return;
    const op = operation = {}; buttons();
    manualCheckActive = !!manual;
    if (manual) status.textContent = mode.advanced ? '正在检查正式版和预览版（首选正常访问）…' : '正在检查正式版（首选正常访问）…';
    cache.checked = Date.now(); persist();
    try {
      const update = await invoke('check_stable_update', {revision:mode.revision});
      if (operation !== op) return;
      if (update && !valid(update)) throw Error('版本信息不匹配，请重新检查更新');
      cache.offer = update; persist(); showOffer(update);
      if (!update) status.textContent = '当前已是最新版本';
    } catch (err) { if (operation === op && manual) status.textContent = `${err}。可再次检查。`; }
    finally { if (operation === op) { manualCheckActive = false; operation = null; buttons(); } }
  }
  check.onclick = () => checkNow(true);
  advanced.onchange = async () => {
    if (changing || !mode || operation?.committing) return;
    const requested = advanced.checked;
    changing = true; operation = null;
    delete cache.pending; persist();
    if (!requested) remove(cacheKey(true));
    showOffer(null); visible(progress,false); buttons(); status.textContent = '正在切换更新通道…';
    try {
      loadMode(await invoke('update_mode', {advanced:requested, revision:mode.revision}));
    } catch (err) {
      try { loadMode(await invoke('update_mode', {})); } catch (_) { mode = null; }
      changing = false; buttons(); status.textContent = String(err); return;
    }
    changing = false; buttons(); await checkNow(true);
  };
  const listening = window.__TAURI__.event.listen('stable-update-progress', ({payload}) => {
    const op = operation;
    if (!op?.offer || op.revision !== payload.revision || op.offer.version !== payload.version || op.offer.channel !== payload.channel) return;
    if (payload.phase === 'installing') {
      op.committing = true; buttons(); progress.value = 100; status.textContent = '签名验证通过，正在安装并重启…'; return;
    }
    const mb = (payload.received/1048576).toFixed(1);
    if (payload.total > 0) {
      progress.value = Math.min(100, Math.floor(100*payload.received/payload.total));
      status.textContent = `正在下载更新 ${progress.value}%（${mb} / ${(payload.total/1048576).toFixed(1)} MiB）`;
    } else { progress.removeAttribute('value'); status.textContent = `正在下载更新（${mb} MiB）`; }
  });
  install.onclick = async () => {
    if (changing || !valid(offer) || operation) return;
    if (activeDownloads.some(item => !['paused','failed','completed','cancelled'].includes(item.status))) {
      status.textContent = '仍有活动下载或校验任务。请暂停任务后正常退出并重新打开，再更新。'; return;
    }
    // A paused worker can still own the native transfer lease until normal exit.
    if (isDownloading) {
      status.textContent = '任务已暂停或已停止传输，但后台任务仍未结束，仍占用安全锁。请正常退出并重新打开，再更新。'; return;
    }
    const op = operation = {offer, revision:mode.revision}; buttons();
    try {
      if (!transfersReady || transferHistoryConflict || transferEvidenceProtected) throw Error('请先恢复传输记录，再安装更新');
      await window.api.saveTransfersHistory(transferSnapshot());
      await listening;
      if (operation !== op) return;
      visible(progress,true); progress.removeAttribute('value'); status.textContent = '正在连接更新服务…';
      cache.pending = op.offer.version; persist();
      await invoke('install_stable_update', {version:op.offer.version, channel:op.offer.channel, revision:op.revision});
    } catch (err) {
      if (operation !== op) return;
      delete cache.pending; persist(); visible(progress,false);
      status.textContent = String(err); install.textContent = '重试更新';
    } finally { if (operation === op) { operation = null; buttons(); } }
  };
  setTimeout(async () => {
    await ready;
    const age = Date.now() - Number(cache.checked || 0);
    if (!Number.isFinite(age) || age < 0 || age >= 24*60*60*1000) await checkNow(false);
  }, 4000);
});
