'use strict';
window.addEventListener('DOMContentLoaded', () => {
  const tab = document.getElementById('cloud-tab');
  if (!tab) return;
  const api = window.api;
  const $ = id => document.getElementById(id);

  const FILE_STATUS_MAP = {
    pending: '排队中',
    queued: '等待下载',
    disk_queued: '等待磁盘空间',
    downloading: '下载中',
    downloaded: '下载完成·待处理',
    converting_queued: '等待转 FASTQ',
    converting: 'SRA 转 FASTQ 中',
    converted: '转换完成·待上传',
    upload_queued: '等待上传',
    uploading: '上传中',
    uploaded: '已上传',
    completed: '已完成',
    failed: '失败',
    skipped: '跳过',
    cancelled: '已取消',
    remote_deleted: '云端已清理',
    interrupted: '恢复中'
  };
  const TASK_STATUS_MAP = {
    pending: '排队中',
    interrupted: '恢复中',
    running: '进行中',
    cancelling: '正在取消',
    billing_pending: '计费待确认',
    completed: '已完成',
    failed: '失败',
    cancelled: '已取消'
  };
  const MAX_SRA_CONVERT_BYTES = 20 * 1024 * 1024 * 1024;
  const SRA_CONVERT_TYPES = new Set(['sra_raw', 'bioproject', 'bioproject_runs']);
  function isSraCandidate(f) {
    const n = String(f?.name || '').trim();
    return /\.sra$/i.test(n) || /^(SRR|ERR|DRR)\d+(\.sra)?$/i.test(n);
  }
  function canConvertResolved() {
    if (!resolvedFiles.length) return false;
    const t = resolvedType || $('cdType')?.value || '';
    if (SRA_CONVERT_TYPES.has(t)) return resolvedFiles.every(isSraCandidate);
    if (t === 'links') return resolvedFiles.every(isSraCandidate);
    return false;
  }
  function currentConvertMode() {
    if (!canConvertResolved()) return 'none';
    const v = String($('cdConvertMode')?.value || 'none').trim().toLowerCase();
    return (v === 'split3' || v === 'include_technical') ? v : 'none';
  }

  let inited = false;
  let activeSub = 'center';
  let resolvedFiles = [];
  let resolvedType = '';
  let activeProject = '';
  let tasks = [];
  let transferFilter = 'active';
  let pollTimer = null;
  let payPollTimer = null;
  let storeLoaded = false;
  let currentAuth = { authenticated: false, accountId: '' };
  let lastQuota = null;
  let busyQuota = false;
  let busyTasks = false;
  const refreshingShares = new Set();

  function notify(msg, isError) {
    if (typeof showNotification === 'function') {
      showNotification(msg, isError ? 'error' : 'success');
    }
    const line = $('cdActionFeedback');
    if (line) {
      line.textContent = msg;
      line.className = 'cd-status-line ' + (isError ? 'error' : 'success');
    }
  }

  function fmtBytes(bytes) {
    const num = Number(bytes) || 0;
    if (num <= 0) return '0 B';
    const k = 1024;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(num) / Math.log(k)));
    return parseFloat((num / Math.pow(k, i)).toFixed(2)) + ' ' + units[i];
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function errText(error) {
    return String(error?.message || error || '操作失败，请重试');
  }

  function taskBucket(task) {
    if (task.status === 'completed') return 'completed';
    if (['failed', 'billing_pending', 'cancelled'].includes(task.status)) return 'failed';
    return 'active';
  }

  function cloudAvailable() {
    return Boolean(api && typeof api.liteCloud === 'function');
  }

  async function refreshIdentityAndQuota(silent) {
    if (busyQuota) return;
    busyQuota = true;
    try {
      const identity = await api?.liteIdentityState?.();
      currentAuth = identity?.authenticated
        ? { authenticated: true, accountId: identity.accountId || '' }
        : { authenticated: false, accountId: '' };
    } catch (_) {
      currentAuth = { authenticated: false, accountId: '' };
    }

    const quotaEl = $('cdQuotaValue');
    const balanceEl = $('cdBalanceValue');
    const loginBtn = $('cdGoLoginBtn');
    const accountLabel = $('cdAccountLabel');

    if (!currentAuth.authenticated) {
      lastQuota = null;
      if (accountLabel) accountLabel.textContent = '未登录账号';
      if (quotaEl) quotaEl.textContent = '登录后查看';
      if (balanceEl) balanceEl.textContent = '—';
      if (loginBtn) { loginBtn.hidden = false; loginBtn.style.display = ''; }
      busyQuota = false;
      updateStartButton();
      return;
    }

    if (loginBtn) { loginBtn.hidden = true; loginBtn.style.display = 'none'; }
    if (accountLabel) accountLabel.textContent = 'UID ' + currentAuth.accountId;

    if (!cloudAvailable()) {
      if (quotaEl) quotaEl.textContent = '云下载接口未就绪';
      busyQuota = false;
      return;
    }

    try {
      const q = await api.liteCloud({ action: 'quota', expectedAccountId: currentAuth.accountId });
      lastQuota = q;
      if (accountLabel) {
        accountLabel.textContent = q.username ? `${q.username} (UID ${q.uid || currentAuth.accountId})` : `UID ${currentAuth.accountId}`;
      }
      if (quotaEl) {
        quotaEl.textContent = `总流量 ${fmtBytes(q.remainingTraffic)}（约可实际云下载 ${fmtBytes(q.actualCloudBytes)}）`;
      }
      if (balanceEl) {
        balanceEl.textContent = `¥${Number(q.balance || 0).toFixed(2)}`;
      }
    } catch (error) {
      if (!silent) notify('刷新云下载额度失败：' + errText(error), true);
      if (quotaEl) quotaEl.textContent = '查询失败，请刷新';
    } finally {
      busyQuota = false;
      updateStartButton();
    }
  }

  function sourcesApi() {
    return typeof BioDownloadSources !== 'undefined' ? BioDownloadSources : null;
  }

  function initSources() {
    const src = sourcesApi();
    if (inited || !src) return;
    inited = true;
    const grid = $('cdSourceGrid');
    const otherBtns = $('cdOtherSourceButtons');
    const typeSelect = $('cdType');
    if (grid) {
      grid.innerHTML = src.sources.map((s, i) =>
        `<button type="button" class="cd-source-card${i === 0 ? ' active' : ''}" data-cd-source="${escapeHtml(s.id)}">${escapeHtml(s.label)}</button>`
      ).join('');
      grid.addEventListener('click', e => {
        const btn = e.target.closest('[data-cd-source]');
        if (btn) selectSourceType(btn.dataset.cdSource);
      });
    }
    if (otherBtns) {
      otherBtns.innerHTML = src.extras.map(s =>
        `<button type="button" class="btn btn-secondary lite-compact" data-cd-source="${escapeHtml(s.id)}">${escapeHtml(s.label)}</button>`
      ).join('');
      otherBtns.addEventListener('click', e => {
        const btn = e.target.closest('[data-cd-source]');
        if (btn) selectSourceType(btn.dataset.cdSource);
      });
    }
    if (typeSelect) {
      typeSelect.innerHTML = src.all.map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`).join('');
    }
    initExampleMenu();
    selectSourceType('bioproject');
  }

  function initExampleMenu() {
    const src = sourcesApi();
    const menu = $('cdExampleMenu');
    if (!menu || !src) return;
    const list = src.cloudUnifiedExamples || src.unifiedExamples || [];
    const head = menu.querySelector('.example-picker-head');
    menu.replaceChildren();
    if (head) menu.appendChild(head);
    for (const item of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'example-picker-item';
      btn.setAttribute('role', 'menuitem');
      btn.innerHTML = `<span class="example-picker-left"><span class="example-picker-tag">${escapeHtml(item.tag)}</span><span class="example-picker-code">${escapeHtml(item.id)}</span></span><span class="example-picker-desc">${escapeHtml(item.desc)}</span>`;
      btn.addEventListener('click', () => {
        if ($('cdIds')) {
          $('cdIds').value = item.id;
          activeProject = '';
          hideProjectResult();
          updateInputCount();
          clearResolved();
          $('cdIds').focus();
          notify(`已填入示例：${item.id}`);
        }
      });
      menu.appendChild(btn);
    }
  }

  function hideProjectResult() {
    const resEl = $('cdProjectResult');
    if (resEl) {
      resEl.hidden = true;
      resEl.innerHTML = '';
    }
  }

  function selectSourceType(type) {
    const src = sourcesApi();
    if (!src) return;
    const otherWrap = $('cdOtherSources');
    if (type === 'other') {
      if (otherWrap) otherWrap.hidden = false;
      tab.querySelectorAll('.cd-source-card').forEach(el => el.classList.toggle('active', el.dataset.cdSource === 'other'));
      return;
    }
    const isExtra = src.extras.some(s => s.id === type);
    if (otherWrap) otherWrap.hidden = !isExtra;
    if ($('cdType')) $('cdType').value = type;
    const activeCard = isExtra ? 'other' : type;
    tab.querySelectorAll('.cd-source-card').forEach(el => el.classList.toggle('active', el.dataset.cdSource === activeCard));
    onTypeChanged();
  }

  function onTypeChanged() {
    const src = sourcesApi();
    const type = $('cdType')?.value || 'bioproject';
    const isUnified = type === 'bioproject';
    activeProject = '';
    hideProjectResult();
    if ($('cdResolveBtn')) $('cdResolveBtn').hidden = false;
    const item = src?.byId?.[type];
    if ($('cdIdsLabel')) {
      $('cdIdsLabel').textContent = isUnified
        ? '综合查询（支持 BioProject / SRP / SRR / ERR / GSE）'
        : (item ? `${item.label} 编号 / 链接` : '编号 / 链接');
    }
    if ($('cdIds')) $('cdIds').placeholder = item?.placeholder || '每行一个编号或链接';
    const ex = item?.example || '';
    if ($('cdUseExampleBtn')) {
      $('cdUseExampleBtn').textContent = isUnified
        ? `填入示例：${ex || 'PRJNA727404'} ▾`
        : `填入示例：${ex.length > 26 ? ex.slice(0, 24) + '…' : ex}`;
      $('cdUseExampleBtn').title = isUnified
        ? '点击填入默认示例；悬停可选更多代表性编号'
        : '点击填入该数据源默认示例';
    }
    if ($('cdExampleWrap')) $('cdExampleWrap').classList.toggle('has-menu', isUnified);
    if ($('cdExampleMenu')) $('cdExampleMenu').hidden = !isUnified;
    if ($('cdNormalizeHint')) {
      $('cdNormalizeHint').textContent = isUnified
        ? '支持空格、逗号或换行分隔；自动识别 BioProject、SRA/EBI Run、GEO 或直链。'
        : (['sra_raw', 'ebi_raw', 'geo_suppl'].includes(type)
          ? '支持空格、逗号或换行分隔；会自动转大写、去除空项并合并重复编号。'
          : '会自动去除空项并合并重复内容；网址会转换为后端可识别的标准形式。');
    }
  }

  function getInputIds() {
    return ($('cdIds')?.value || '').split(/[\r\n]+/).map(s => s.trim()).filter(Boolean);
  }

  function updateInputCount() {
    if ($('cdIdsCount')) $('cdIdsCount').textContent = `${getInputIds().length} 项`;
  }

  function normalizeUnifiedList(raw) {
    const tokens = String(raw || '')
      .split(/[\s,，;；]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const out = [];
    const seen = new Set();
    for (const token of tokens) {
      const normalized = /^(https?:\/\/|ftp:\/\/|sftp:\/\/)/i.test(token) || token.includes('/')
        ? token
        : token.toUpperCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    }
    return out;
  }

  function normalizeInputs(showMsg) {
    const src = sourcesApi();
    const type = $('cdType')?.value || 'bioproject';
    const textarea = $('cdIds');
    const oldVal = textarea ? textarea.value : '';
    const normalized = type === 'bioproject'
      ? normalizeUnifiedList(oldVal)
      : (src ? src.normalizeList(type, oldVal) : getInputIds());
    if (textarea) textarea.value = normalized.join('\n');
    updateInputCount();
    if (showMsg && textarea && textarea.value !== oldVal) notify('已自动规范编号格式');
    return normalized;
  }

  function inferUnifiedDispatch(ids) {
    const upper = ids.map(s => s.toUpperCase());
    if (upper.every(s => /^(PRJNA|PRJEB|PRJDB)\d+$/.test(s))) {
      return { kind: upper.length === 1 ? 'project_expand' : 'bioproject', ids: upper };
    }
    if (upper.every(s => /^GSE\d+$/.test(s))) {
      return { kind: 'geo_suppl', ids: upper };
    }
    if (upper.every(s => /^ERR\d+$/.test(s))) {
      return { kind: activeProject ? 'bioproject_ebi_runs' : 'ebi_raw', ids: upper, project: activeProject };
    }
    if (upper.every(s => /^(SRR|ERR|DRR)\d+$/.test(s))) {
      return { kind: activeProject ? 'bioproject_runs' : 'sra_raw', ids: upper, project: activeProject };
    }
    if (upper.every(s => /^(SRR|ERR|DRR|SRX|ERX|DRX|SRP|ERP|DRP)\d+$/.test(s))) {
      return { kind: 'sra_raw', ids: upper };
    }
    if (ids.every(s => /^https?:\/\//i.test(s))) {
      return { kind: 'links', ids };
    }
    if (ids.every(s => /(?:zenodo\.|records\/)\d{4,}/i.test(s))) {
      return { kind: 'zenodo', ids };
    }
    if (ids.every(s => /^(?:https?:\/\/huggingface\.co\/datasets\/)?[\w.-]+\/[\w.-]+\/?$/i.test(s))) {
      return { kind: 'huggingface', ids };
    }
    return null;
  }

  function clearResolved() {
    resolvedFiles = [];
    resolvedType = '';
    if ($('cdResolveCard')) $('cdResolveCard').hidden = true;
    if ($('cdConvertBar')) $('cdConvertBar').hidden = true;
    if ($('cdConvertMode')) $('cdConvertMode').value = 'none';
    updateStartButton();
  }

  function selectedResolvedFiles() {
    return resolvedFiles.filter((_, idx) => Boolean(tab.querySelector(`.cd-chk[data-idx="${idx}"]`)?.checked));
  }

  function updateStartButton() {
    const btn = $('cdStartBtn');
    const summary = $('cdSelectedSummary');
    const hint = $('cdConvertHint');
    const chosen = selectedResolvedFiles();
    const rawBytes = chosen.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
    const mode = currentConvertMode();
    const oversize = mode !== 'none' ? chosen.find(f => Number(f.size) > MAX_SRA_CONVERT_BYTES) : null;
    if (hint) {
      if (oversize) {
        hint.textContent = `所选文件 ${oversize.name} 超过 20 GiB 云端转 FASTQ 上限，请取消勾选或切回原样 .sra。`;
        hint.style.color = 'var(--status-error)';
      } else {
        hint.textContent = '仍按原始 SRA 体积 2× 计费，无额外转码费；单文件上限 20 GiB，全服单槽低优先级串行转码。';
        hint.style.color = 'var(--text-muted)';
      }
    }
    if (summary) {
      const modeNote = mode === 'split3' ? ' · 云端转 FASTQ (--split-3)' : (mode === 'include_technical' ? ' · 云端转 10x FASTQ' : '');
      summary.textContent = chosen.length
        ? `已勾选 ${chosen.length} 个文件（约 ${fmtBytes(rawBytes)}，预计按 2× 冻结 ${fmtBytes(rawBytes * 2)} 流量${modeNote}）`
        : '';
    }
    if (btn) btn.disabled = !chosen.length || Boolean(oversize);
  }

  function applyResolved(res) {
    resolvedFiles = Array.isArray(res?.files) ? res.files : [];
    resolvedType = res?.resolvedType || $('cdType')?.value || '';
    const card = $('cdResolveCard');
    const info = $('cdResolveInfo');
    const tbody = $('cdResolveList');
    if (card) card.hidden = false;
    const convertBar = $('cdConvertBar');
    const eligible = canConvertResolved();
    if (convertBar) convertBar.hidden = !eligible;
    if (!eligible && $('cdConvertMode')) $('cdConvertMode').value = 'none';
    if (info) {
      const total = Number(res?.totalBytes) || resolvedFiles.reduce((a, f) => a + (Number(f.size) || 0), 0);
      info.textContent = `${resolvedFiles.length} 个文件 · 合计 ${fmtBytes(total)}`;
    }
    if (tbody) {
      tbody.innerHTML = resolvedFiles.map((f, idx) => `
        <tr>
          <td><input type="checkbox" class="cd-chk" data-idx="${idx}" checked></td>
          <td style="word-break:break-all;">${escapeHtml(f.name)}</td>
          <td style="white-space:nowrap;">${fmtBytes(f.size)}</td>
          <td style="word-break:break-all;color:var(--text-muted);">${escapeHtml(f.folder || '—')}</td>
        </tr>`).join('');
    }
    updateStartButton();
  }

  async function queryProject(projectId) {
    if (!cloudAvailable()) return notify('云下载接口不可用', true);
    const project = String(projectId || '').trim().toUpperCase();
    if (!/^(PRJNA|PRJEB|PRJDB)\d+$/.test(project)) {
      return notify('请输入正确的 BioProject 编号（PRJNA / PRJEB / PRJDB）', true);
    }
    const btn = $('cdResolveBtn');
    const result = $('cdProjectResult');
    if (btn) { btn.disabled = true; btn.textContent = '正在查询项目…'; }
    if (result) { result.hidden = false; result.innerHTML = '<span style="color:var(--text-muted)">正在展开项目中的 Run 编号…</span>'; }
    try {
      const res = await api.liteCloud({ action: 'projectRuns', project });
      const runs = res.runs || [];
      activeProject = project;
      const src = sourcesApi();
      if (src) src.applyRuns($('cdIds'), runs);
      else if ($('cdIds')) $('cdIds').value = runs.join('\n');
      updateInputCount();
      clearResolved();
      const preview = runs.slice(0, 100);
      const more = runs.length > preview.length ? `\n…其余 ${runs.length - preview.length} 个已写入上方输入框` : '';
      const cacheNote = res.cached ? ' · 已从服务端缓存读取' : ' · 已缓存';
      if (result) {
        result.innerHTML = `
          <div>
            <strong style="color:var(--status-success);">${escapeHtml(project)} 已解析 ${runs.length} 个 Run，已写入上方列表</strong>
            <span style="color:var(--text-muted);font-size:0.78rem;">${cacheNote}</span>
          </div>
          <div class="cd-run-preview">${escapeHtml(preview.join('\n') + more)}</div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:0.55rem;">
            <button type="button" class="btn btn-primary lite-compact" data-cd-resolve-project="sra">校验 SRA 文件与大小</button>
            <button type="button" class="btn btn-secondary lite-compact" data-cd-resolve-project="ebi">校验 EBI FASTQ 文件与大小</button>
          </div>`;
      }
      notify(`已查询并展开 ${runs.length} 个 Run，请选择校验 SRA 或 EBI FASTQ`);
    } catch (error) {
      if (result) result.innerHTML = `<span style="color:var(--status-error);">${escapeHtml(errText(error))}</span>`;
      notify('项目查询失败：' + errText(error), true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '核验文件与大小'; }
    }
  }

  async function resolveProject(source) {
    if (!cloudAvailable()) return notify('云下载接口不可用', true);
    const ids = normalizeInputs(true);
    const project = activeProject;
    if (!ids.length || !project) return notify('请先查询 BioProject 编号', true);
    const type = source === 'ebi' ? 'bioproject_ebi_runs' : 'bioproject_runs';
    notify(`正在核验 ${source === 'ebi' ? 'EBI FASTQ' : 'SRA'} 文件与大小，请稍候…`);
    try {
      const res = await api.liteCloud({ action: 'resolve', type, ids, project });
      applyResolved({ ...res, resolvedType: type });
      notify(`已校验 ${source === 'ebi' ? 'EBI FASTQ' : 'SRA'} 文件，共 ${resolvedFiles.length} 个`);
    } catch (error) {
      notify('核验失败：' + errText(error), true);
    }
  }

  async function resolveStandard() {
    if (!cloudAvailable()) return notify('云下载接口不可用', true);
    const type = $('cdType')?.value || 'bioproject';
    const ids = normalizeInputs(true);
    if (!ids.length) return notify('请先输入编号或链接', true);

    let resolveType = type;
    let resolveIds = ids;
    let project = '';
    if (type === 'bioproject') {
      const dispatch = inferUnifiedDispatch(ids);
      if (!dispatch) {
        return notify('综合查询支持同类编号或链接：PRJNA/PRJEB/PRJDB、SRP/SRX/SRR/ERR/DRR、GSE 或直链（混填多类请分批查询）', true);
      }
      if (dispatch.kind === 'project_expand') {
        return queryProject(dispatch.ids[0]);
      }
      resolveType = dispatch.kind;
      resolveIds = dispatch.ids;
      project = dispatch.project || '';
      if (!project) hideProjectResult();
    }

    const btn = $('cdResolveBtn');
    if (btn) { btn.disabled = true; btn.textContent = '正在核验…'; }
    try {
      const res = await api.liteCloud({ action: 'resolve', type: resolveType, ids: resolveIds, project });
      applyResolved({ ...res, resolvedType: resolveType });
      notify(`核验完成，共 ${resolvedFiles.length} 个文件`);
    } catch (error) {
      notify('核验失败：' + errText(error), true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '核验文件与大小'; }
    }
  }

  async function startCloudDownload() {
    if (!cloudAvailable()) return notify('云下载接口不可用', true);
    if (!currentAuth.authenticated) {
      notify('请先在「我的」中登录账号，再提交云下载任务', true);
      if (typeof switchTab === 'function') switchTab('profile-tab');
      return;
    }
    const chosen = selectedResolvedFiles();
    if (!chosen.length) return notify('请至少勾选一个文件', true);
    const btn = $('cdStartBtn');
    if (btn) { btn.disabled = true; btn.textContent = '正在提交…'; }
    try {
      const convertFastqMode = currentConvertMode();
      const res = await api.liteCloud({
        action: 'start',
        expectedAccountId: currentAuth.accountId,
        type: resolvedType || $('cdType')?.value || 'sra_raw',
        files: chosen,
        concurrent: 3,
        ...(convertFastqMode !== 'none' ? { convertFastqMode } : {})
      });
      notify('云下载任务已创建：' + (res.taskId || '已提交'));
      switchSubTab('transfers');
      setTransferFilter('active');
      await Promise.all([loadTasks(false), refreshIdentityAndQuota(true)]);
    } catch (error) {
      notify('启动云下载失败：' + errText(error), true);
    } finally {
      if (btn) btn.textContent = '开始云下载';
      updateStartButton();
    }
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function ensureActivePolling() {
    const visible = tab.classList.contains('active') && activeSub === 'transfers' && !document.hidden;
    const hasActive = currentAuth.authenticated && tasks.some(t => taskBucket(t) === 'active');
    if (visible && hasActive && !pollTimer) {
      pollTimer = setInterval(() => {
        if (!tab.classList.contains('active') || activeSub !== 'transfers' || document.hidden) {
          stopPolling();
          return;
        }
        if (!tasks.some(t => taskBucket(t) === 'active')) {
          stopPolling();
          return;
        }
        void loadTasks(true);
      }, 2500);
    } else if ((!visible || !hasActive) && pollTimer) {
      stopPolling();
    }
  }

  function renderTasks() {
    const list = $('cdHistoryList');
    if (!list) return;
    if (!currentAuth.authenticated) {
      list.innerHTML = `<div class="card"><p style="margin:0 0 0.75rem;color:var(--text-muted);">请先在「我的」中登录账号，即可查看与管理您的云传输任务。</p><button type="button" class="btn btn-primary" data-cd-go-login="1">前往「我的」登录</button></div>`;
      return;
    }
    const filtered = tasks.filter(t => transferFilter === 'all' || taskBucket(t) === transferFilter);
    if (!filtered.length) {
      list.innerHTML = '<div class="card"><p style="margin:0;color:var(--text-muted);">当前分类暂无云传输任务。</p></div>';
      return;
    }
    list.innerHTML = filtered.map(task => {
      const files = Array.isArray(task.files) ? task.files : [];
      const done = files.filter(f => ['uploaded', 'completed'].includes(f.status)).length;
      const failed = files.filter(f => f.status === 'failed').length;
      const st = TASK_STATUS_MAP[task.status] || task.status;
      const badgeCls = task.status === 'completed' ? 'success' : (['failed', 'cancelled'].includes(task.status) ? 'danger' : '');
      const created = task.createdAt ? new Date(task.createdAt).toLocaleString() : '—';
      const avg = task.averageDownloadSpeed > 0 ? ` · 均速 ${fmtBytes(task.averageDownloadSpeed)}/s` : '';
      const convertTag = task.convertFastqMode && task.convertFastqMode !== 'none'
        ? `<span class="cd-badge">${escapeHtml(task.convertFastqMode === 'include_technical' ? '云端转 10x FASTQ' : '云端转 FASTQ')}</span>`
        : '';
      const cleanupTag = task.remoteDeleted
        ? '<span class="cd-badge muted">云端已到期清理</span>'
        : (task.localDeleted ? '<span class="cd-badge muted">本地缓存已清理</span>' : '');
      const cancelBtn = ['running', 'pending', 'interrupted', 'billing_pending'].includes(task.status)
        ? `<button type="button" class="btn btn-danger lite-compact" data-cd-cancel="${escapeHtml(task.id)}" data-cd-key="${escapeHtml(task.accessKey || '')}">取消任务</button>`
        : '';
      const retryAllBtn = failed > 0
        ? `<button type="button" class="btn btn-secondary lite-compact" data-cd-retry-all="${escapeHtml(task.id)}" data-cd-key="${escapeHtml(task.accessKey || '')}">重试失败项 (${failed})</button>`
        : '';
      const shareBtn = task.shareLink
        ? `<button type="button" class="btn btn-success lite-compact" data-cd-share="${escapeHtml(task.id)}">获取分享链接</button>`
        : (task.status === 'completed' && !task.remoteDeleted
          ? `<button type="button" class="btn btn-secondary lite-compact" data-cd-refresh-share="${escapeHtml(task.id)}" data-cd-key="${escapeHtml(task.accessKey || '')}">重新生成分享</button>`
          : '');
      const fileRows = files.map(f => {
        const fStatus = FILE_STATUS_MAP[f.status] || f.status;
        const speed = f.bytesPerSecond > 0 ? `${fmtBytes(f.bytesPerSecond)}/s` : (f.speed || '');
        const pct = Math.max(0, Math.min(100, Number(f.percentage) || (['uploaded', 'completed'].includes(f.status) ? 100 : 0)));
        const barColor = f.status === 'failed'
          ? '#ef4444'
          : (['uploaded', 'completed'].includes(f.status) ? '#10b981' : (f.status === 'uploading' ? '#f59e0b' : 'var(--primary-grad)'));
        const retryBtn = f.status === 'failed'
          ? `<button type="button" class="btn btn-secondary lite-compact" data-cd-retry-file="${escapeHtml(task.id)}" data-cd-file-idx="${Number(f.index)}" data-cd-key="${escapeHtml(task.accessKey || '')}">重试</button>`
          : '';
        return `<div class="cd-file-row">
          <div class="cd-file-top">
            <strong style="word-break:break-all;">${escapeHtml(f.name)}</strong>
            <div style="display:flex;align-items:center;gap:0.45rem;white-space:nowrap;font-size:0.78rem;color:var(--text-muted);">
              <span>${fmtBytes(f.receivedBytes || 0)} / ${fmtBytes(f.totalBytes || f.size || 0)}</span>
              ${retryBtn}
            </div>
          </div>
          <div class="cd-file-meta">
            ${escapeHtml(fStatus)}${speed ? ' · ' + escapeHtml(speed) : ''}${f.remotePath ? ' · ' + escapeHtml(f.remotePath) : ''}${f.error ? ` · <span style="color:var(--status-error);">${escapeHtml(f.error)}</span>` : ''}
          </div>
          ${Array.isArray(f.convertedOutputs) && f.convertedOutputs.length ? `<div class="cd-file-meta" style="margin-top:0.15rem;">产出：${f.convertedOutputs.map(o => `${escapeHtml(o.name)} (${fmtBytes(o.size)}${o.uploaded ? ' ✓' : ''})`).join(' · ')}</div>` : ''}
          <div class="cd-progress"><div class="cd-progress-fill" style="width:${pct}%;background:${barColor};"></div></div>
        </div>`;
      }).join('');

      return `<div class="cd-history-task">
        <div class="cd-history-head">
          <div>
            <strong>${escapeHtml(task.taskName || task.projectName || task.id)}</strong>
            <div style="font-size:0.78rem;color:var(--text-muted);margin-top:0.2rem;">
              ${escapeHtml(created)} · ${files.length} 个文件 · 完成 ${done}${failed ? ' · 失败 ' + failed : ''}${escapeHtml(avg)}
            </div>
          </div>
          <div style="display:flex;align-items:center;flex-wrap:wrap;gap:0.45rem;">
            <span class="cd-badge ${badgeCls}">${escapeHtml(st)}</span>
            ${convertTag}
            ${cleanupTag}
            ${cancelBtn}${retryAllBtn}${shareBtn}
          </div>
        </div>
        <div class="cd-history-files">${fileRows || '<div style="color:var(--text-muted);font-size:0.82rem;">暂无文件明细</div>'}</div>
      </div>`;
    }).join('');
  }

  async function loadTasks(silent) {
    if (!cloudAvailable()) return;
    if (!currentAuth.authenticated) {
      renderTasks();
      return;
    }
    if (busyTasks) return;
    busyTasks = true;
    try {
      const res = await api.liteCloud({ action: 'tasks', expectedAccountId: currentAuth.accountId });
      tasks = Array.isArray(res?.tasks) ? res.tasks : [];
      renderTasks();
      ensureActivePolling();
    } catch (error) {
      if (!silent) {
        const list = $('cdHistoryList');
        if (list) list.innerHTML = `<div class="card"><p style="margin:0;color:var(--status-error);">加载云传输列表失败：${escapeHtml(errText(error))}</p></div>`;
      }
    } finally {
      busyTasks = false;
    }
  }

  async function retryFile(taskId, index, key) {
    try {
      await api.liteCloud({ action: 'retryFile', expectedAccountId: currentAuth.accountId, taskId, index, key });
      notify('子任务已重新加入云端队列');
      await loadTasks(false);
    } catch (error) {
      notify('重试失败：' + errText(error), true);
    }
  }

  async function retryAllFailed(taskId, key) {
    const task = tasks.find(t => t.id === taskId);
    const failedFiles = (task?.files || []).filter(f => f.status === 'failed');
    if (!failedFiles.length) return;
    try {
      for (const f of failedFiles) {
        await api.liteCloud({ action: 'retryFile', expectedAccountId: currentAuth.accountId, taskId, index: Number(f.index), key });
      }
      notify(`已重新提交 ${failedFiles.length} 个失败子任务`);
      await loadTasks(false);
    } catch (error) {
      notify('批量重试失败：' + errText(error), true);
    }
  }

  async function cancelTask(taskId, key) {
    if (!window.confirm('取消任务将停止未完成下载，并按实际已下载字节数（2×）结算消耗流量、自动退还剩余冻结额度，确认取消？')) return;
    try {
      await api.liteCloud({ action: 'cancelTask', expectedAccountId: currentAuth.accountId, taskId, key });
      notify('任务已取消，剩余冻结流量已自动返还');
      await Promise.all([loadTasks(false), refreshIdentityAndQuota(true)]);
    } catch (error) {
      notify('取消任务失败：' + errText(error), true);
    }
  }

  async function refreshShare(taskId, key) {
    if (refreshingShares.has(taskId)) return;
    refreshingShares.add(taskId);
    try {
      const res = await api.liteCloud({ action: 'refreshShare', expectedAccountId: currentAuth.accountId, taskId, key });
      if (res?.link) {
        const target = tasks.find(t => t.id === taskId);
        if (target) target.shareLink = res.link;
        renderTasks();
        openShareDialog(taskId);
        notify('已重新生成百度网盘分享链接');
      } else {
        notify('未获取到有效分享链接，请稍后重试', true);
      }
    } catch (error) {
      notify('生成分享失败：' + errText(error), true);
    } finally {
      refreshingShares.delete(taskId);
    }
  }

  function openShareDialog(taskId) {
    const task = tasks.find(t => t.id === taskId);
    const dialog = $('cdShareDialog');
    if (!task || !dialog) return;
    try {
      const parsed = new URL(task.shareLink);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error();
      $('cdShareUrl').value = parsed.href;
      $('cdShareFeedback').textContent = '';
      dialog.dataset.href = parsed.href;
      if (!dialog.open) dialog.showModal();
    } catch (_) {
      notify('分享链接无效，请点击重新生成', true);
    }
  }

  async function loadStorePlans() {
    if (!cloudAvailable()) return;
    const limitedBox = $('cdLimitedPlans');
    const permBox = $('cdPermPlans');
    try {
      const res = await api.liteCloud({ action: 'packages' });
      const pkgs = Array.isArray(res?.packages) ? res.packages : [];
      storeLoaded = true;
      const limited = pkgs.filter(p => !p.permanent);
      const perm = pkgs.filter(p => p.permanent);
      const renderCard = (p, isPerm) => {
        const idStr = escapeHtml(String(p.id));
        const actualCloud = fmtBytes(Math.floor((Number(p.trafficBytes) || 0) / 2));
        return `<div class="cd-shop-card ${isPerm ? 'perm' : ''}">
          <div class="cd-shop-head">${escapeHtml(p.name)}</div>
          <div class="cd-shop-body">
            <div class="cd-shop-price">¥${Number(p.price).toFixed(2)}<small>${isPerm ? ' 一次性' : ' / ' + Number(p.days) + '天'}</small></div>
            <div class="cd-shop-desc">
              总流量 <strong>${fmtBytes(p.trafficBytes)}</strong>（约可实际云下载 <strong>${actualCloud}</strong>）<br>
              ${isPerm ? '永不过期 · 全端账号通用' : `设备上限 ${Number(p.maxDevices) || 2} 台 · 云下载与客户端通用`}
            </div>
            <div class="cd-shop-qty">
              <span>购买数量</span>
              <input type="number" id="cd-qty-${idStr}" value="1" min="1" max="99">
            </div>
          </div>
          <div class="cd-shop-actions">
            <button type="button" class="btn btn-secondary" data-cd-buy="${idStr}" data-cd-pay="balance">余额支付</button>
            <button type="button" class="btn ${isPerm ? 'btn-success' : 'btn-primary'}" data-cd-buy="${idStr}" data-cd-pay="alipay">支付宝</button>
          </div>
        </div>`;
      };
      if (limitedBox) limitedBox.innerHTML = limited.map(p => renderCard(p, false)).join('') || '<p style="color:var(--text-muted);">暂无限时流量套餐</p>';
      if (permBox) permBox.innerHTML = perm.map(p => renderCard(p, true)).join('') || '<p style="color:var(--text-muted);">暂无永久流量包</p>';
    } catch (error) {
      if (limitedBox) limitedBox.innerHTML = `<p style="color:var(--status-error);">套餐加载失败：${escapeHtml(errText(error))}</p>`;
    }
  }

  function stopPayPoll() {
    if (payPollTimer) {
      clearInterval(payPollTimer);
      payPollTimer = null;
    }
  }

  async function buyPlan(packageId, payType) {
    if (!cloudAvailable()) return notify('云下载接口不可用', true);
    if (!currentAuth.authenticated) {
      notify('请先在「我的」中登录账号后再购买流量包', true);
      if (typeof switchTab === 'function') switchTab('profile-tab');
      return;
    }
    const qtyEl = document.getElementById('cd-qty-' + packageId);
    const quantity = Math.min(99, Math.max(1, parseInt(qtyEl?.value, 10) || 1));
    const prevBytes = lastQuota?.remainingTraffic ?? -1;
    try {
      const res = await api.liteCloud({
        action: 'buyPackage',
        expectedAccountId: currentAuth.accountId,
        packageId,
        payType,
        quantity
      });
      if (res.isBalancePay) {
        notify('购买成功！流量已入账，全端账号通用');
        await refreshIdentityAndQuota(true);
        return;
      }
      if (res.checkoutUrl) {
        const dialog = $('cdPayDialog');
        if (dialog) {
          $('cdPayOrderRef').textContent = res.orderId ? `订单号：${res.orderId}` : '';
          $('cdPayStatus').textContent = '请使用支付宝扫码或点击下方按钮在浏览器付款，到账后自动刷新额度。';
          const qrImg = $('cdPayQr');
          if (qrImg && typeof qrcode === 'function') {
            const qr = qrcode(0, 'M');
            qr.addData(res.checkoutUrl);
            qr.make();
            qrImg.src = qr.createDataURL(4, 16);
            qrImg.hidden = false;
          } else if (qrImg) {
            qrImg.hidden = true;
          }
          dialog.dataset.checkoutUrl = res.checkoutUrl;
          if (!dialog.open) dialog.showModal();
          stopPayPoll();
          let ticks = 0;
          payPollTimer = setInterval(async () => {
            ticks++;
            if (!dialog.open || ticks > 24) { stopPayPoll(); return; }
            await refreshIdentityAndQuota(true);
            if (prevBytes >= 0 && lastQuota && lastQuota.remainingTraffic > prevBytes) {
              stopPayPoll();
              $('cdPayStatus').textContent = '流量已到账，当前额度已更新。';
              notify('流量包支付成功，已入账！');
            }
          }, 5000);
        } else {
          await api.openExternalUrl(res.checkoutUrl);
          notify('已在浏览器打开收银台，请完成付款后点击「刷新额度」');
        }
      } else {
        notify('下单返回异常，请重试', true);
      }
    } catch (error) {
      notify('下单失败：' + errText(error), true);
    }
  }

  function setTransferFilter(filter) {
    transferFilter = filter;
    tab.querySelectorAll('.cd-transfer-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.cdFilter === filter));
    renderTasks();
  }

  function switchSubTab(sub) {
    const valid = ['center', 'transfers', 'tutorial', 'store'];
    activeSub = valid.includes(sub) ? sub : 'center';
    tab.querySelectorAll('.cd-page-tab').forEach(btn => btn.classList.toggle('active', btn.dataset.cdSub === activeSub));
    if ($('cdCenterPanel')) $('cdCenterPanel').hidden = activeSub !== 'center';
    if ($('cdTransfersPanel')) $('cdTransfersPanel').hidden = activeSub !== 'transfers';
    if ($('cdTutorialPanel')) $('cdTutorialPanel').hidden = activeSub !== 'tutorial';
    if ($('cdStorePanel')) $('cdStorePanel').hidden = activeSub !== 'store';
    if (activeSub === 'transfers') void loadTasks(false);
    else stopPolling();
    if (activeSub === 'store' && !storeLoaded) void loadStorePlans();
  }

  async function onCloudTabEnter() {
    initSources();
    await refreshIdentityAndQuota(true);
    if (activeSub === 'transfers') void loadTasks(false);
    if (activeSub === 'store' && !storeLoaded) void loadStorePlans();
  }

  // Wire static controls
  tab.querySelectorAll('.cd-page-tab').forEach(btn => {
    btn.addEventListener('click', () => switchSubTab(btn.dataset.cdSub));
  });
  tab.querySelectorAll('.cd-transfer-tab').forEach(btn => {
    btn.addEventListener('click', () => setTransferFilter(btn.dataset.cdFilter));
  });
  $('cdRefreshQuotaBtn')?.addEventListener('click', () => {
    void refreshIdentityAndQuota(false);
    if (activeSub === 'transfers') void loadTasks(false);
  });
  $('cdGoLoginBtn')?.addEventListener('click', () => { if (typeof switchTab === 'function') switchTab('profile-tab'); });
  $('cdOpenWebUserBtn')?.addEventListener('click', () => api?.openExternalUrl?.('https://biodown.ye.aimeals.cn/downloads/lite/user.html?tab=cloud'));
  $('cdOpenWalletBtn')?.addEventListener('click', () => api?.openExternalUrl?.('https://biodown.ye.aimeals.cn/downloads/lite/user.html?tab=wallet'));
  $('cdOpenGuideExternalBtn')?.addEventListener('click', () => api?.openExternalUrl?.('https://biodown.ye.aimeals.cn/shared/cloud-guide.html'));
  $('cdProjectResult')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-cd-resolve-project]');
    if (btn) void resolveProject(btn.dataset.cdResolveProject);
  });
  $('cdUseExampleBtn')?.addEventListener('click', () => {
    const src = sourcesApi();
    const item = src?.byId?.[$('cdType')?.value || 'bioproject'];
    if (item && $('cdIds')) {
      $('cdIds').value = item.example;
      activeProject = '';
      hideProjectResult();
      updateInputCount();
      clearResolved();
      $('cdIds').focus();
      notify(`已填入示例：${item.example}`);
    }
  });
  $('cdIds')?.addEventListener('input', () => {
    updateInputCount();
    if (activeProject) {
      const ids = getInputIds().map(s => s.toUpperCase());
      if (!ids.length || !ids.every(s => /^(SRR|ERR|DRR)\d+$/.test(s))) {
        activeProject = '';
        hideProjectResult();
      }
    }
    if (resolvedFiles.length) clearResolved();
  });
  $('cdResolveBtn')?.addEventListener('click', () => void resolveStandard());
  $('cdStartBtn')?.addEventListener('click', () => void startCloudDownload());
  $('cdSelectAllFiles')?.addEventListener('change', e => {
    const checked = Boolean(e.target.checked);
    tab.querySelectorAll('.cd-chk').forEach(chk => { chk.checked = checked; });
    updateStartButton();
  });
  $('cdResolveList')?.addEventListener('change', e => {
    if (e.target.classList.contains('cd-chk')) updateStartButton();
  });
  $('cdConvertMode')?.addEventListener('change', () => updateStartButton());
  $('cdRefreshTasksBtn')?.addEventListener('click', () => void loadTasks(false));
  $('cdHistoryList')?.addEventListener('click', e => {
    const goLogin = e.target.closest('[data-cd-go-login]');
    if (goLogin) { if (typeof switchTab === 'function') switchTab('profile-tab'); return; }
    const shareBtn = e.target.closest('[data-cd-share]');
    if (shareBtn) { openShareDialog(shareBtn.dataset.cdShare); return; }
    const refreshBtn = e.target.closest('[data-cd-refresh-share]');
    if (refreshBtn) { void refreshShare(refreshBtn.dataset.cdRefreshShare, refreshBtn.dataset.cdKey); return; }
    const cancelBtn = e.target.closest('[data-cd-cancel]');
    if (cancelBtn) { void cancelTask(cancelBtn.dataset.cdCancel, cancelBtn.dataset.cdKey); return; }
    const retryAllBtn = e.target.closest('[data-cd-retry-all]');
    if (retryAllBtn) { void retryAllFailed(retryAllBtn.dataset.cdRetryAll, retryAllBtn.dataset.cdKey); return; }
    const retryFileBtn = e.target.closest('[data-cd-retry-file]');
    if (retryFileBtn) {
      void retryFile(retryFileBtn.dataset.cdRetryFile, Number(retryFileBtn.dataset.cdFileIdx), retryFileBtn.dataset.cdKey);
    }
  });
  $('cdStorePanel')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-cd-buy]');
    if (btn) void buyPlan(btn.dataset.cdBuy, btn.dataset.cdPay);
  });

  // Share dialog
  $('cdShareCopyBtn')?.addEventListener('click', async () => {
    const val = $('cdShareUrl')?.value || '';
    try {
      await navigator.clipboard.writeText(val);
      $('cdShareFeedback').textContent = '分享链接已复制到剪贴板';
      notify('分享链接已复制');
    } catch (_) {
      $('cdShareUrl')?.select();
      $('cdShareFeedback').textContent = '请按 Ctrl+C / Cmd+C 复制上方链接';
    }
  });
  $('cdShareOpenBtn')?.addEventListener('click', () => {
    const href = $('cdShareDialog')?.dataset?.href;
    if (href) api?.openExternalUrl?.(href);
  });
  $('cdShareCloseBtn')?.addEventListener('click', () => $('cdShareDialog')?.close());

  // Pay dialog
  $('cdPayOpenBrowserBtn')?.addEventListener('click', () => {
    const href = $('cdPayDialog')?.dataset?.checkoutUrl;
    if (href) api?.openExternalUrl?.(href);
  });
  $('cdPayRefreshBtn')?.addEventListener('click', async () => {
    await refreshIdentityAndQuota(false);
    $('cdPayStatus').textContent = '已刷新最新流量额度，若刚完成付款请稍候几秒再试。';
  });
  $('cdPayCloseBtn')?.addEventListener('click', () => {
    stopPayPoll();
    $('cdPayDialog')?.close();
  });
  $('cdPayDialog')?.addEventListener('close', stopPayPoll);

  // Sync automatically when entering cloud tab or returning from background
  new MutationObserver(() => {
    if (tab.classList.contains('active')) void onCloudTabEnter();
    else stopPolling();
  }).observe(tab, { attributes: true, attributeFilter: ['class'] });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPolling();
    else if (tab.classList.contains('active')) ensureActivePolling();
  });

  initSources();
  if (tab.classList.contains('active')) void onCloudTabEnter();
});
