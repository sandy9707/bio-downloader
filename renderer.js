// ==========================================
// 【全局状态管理】
// ==========================================
let currentTab = 'download-hub';
let currentDownloadType = 'bioproject';
let currentQueue = [];
let defaultDir = '';
let isDownloading = false;
let activeDownloadBatches = 0;
let isSubmittingDownload = false;
let editingIndex = -1; // 当前正在行内改名的队列下标(-1 表示无)

// HTML 转义:防止文件名中的特殊字符(如 <img onerror>、引号)破坏队列 DOM 或造成注入
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 队列空态提示文案(随数据源切换,避免 Zenodo/HuggingFace/直链 下仍提示 SRA/EBI/GEO)
function getQueueEmptyHint() {
  if (currentDownloadType === 'bioproject') return '查询项目后，勾选文件或 Run，在需要的列点击“加入队列”。';
  const sharedSource = window.BioDownloadSources?.byId?.[currentDownloadType];
  if (sharedSource) return `${sharedSource.placeholder}，点击“检验下载大小”后生成下载队列`;
  const hints = {
    sra_raw: '请输入 SRA 编号(如 SRR1234567),点击"检验下载大小"后自动生成下载队列',
    ebi_raw: '请输入 EBI / ENA 编号,点击"检验下载大小"后自动生成下载队列',
    geo_suppl: '请输入 GEO 编号(如 GSE12345),点击"检验下载大小"后自动生成下载队列',
    links: '请输入直链下载 URL(每行一个),点击"检验下载大小"后自动生成下载队列',
    zenodo: '请输入 Zenodo 记录号(如 1234567),点击"检验下载大小"后自动生成下载队列',
    huggingface: '请输入 Hugging Face 仓库(如 组织名/数据集名),点击"检验下载大小"后自动生成下载队列'
  };
  return hints[currentDownloadType] || hints.sra_raw;
}

function updateEmptyQueueHint() {
  const el = document.querySelector('#emptyQueueState p');
  if (el) el.innerText = getQueueEmptyHint();
}

// 传输列表状态
let activeDownloads = [];
let completedDownloads = [];
let failedDownloads = [];
let currentTransferSubTab = 'downloading';
let transferSearchQuery = ''; // 传输列表搜索关键字(按任务名过滤,三个子页签通用)
const TRANSFER_PAGE_SIZE = 50; // 超过大批量（如上千条）时进行分页按需渲染，杜绝DOM过载卡死
let transferPages = {
  downloading: 1,
  completed: 1,
  failed: 1
};
let maxConcurrentDownloadsSetting = 5;
let lowPowerModeSetting = false;

// 存储下载中心不同 Tab 的独立状态，防止切换时状态丢失与互相覆盖
const tabStates = {
  bioproject: { queue: [], checkSizeBtnDisabled: true, downloadBtnDisabled: true, downloadBtnDisplay: 'block', cancelBtnDisplay: 'none', totalQueueSize: '共 0 字节', queueHTML: '' },
  sra_raw: { queue: [], checkSizeBtnDisabled: false, downloadBtnDisabled: true, downloadBtnDisplay: 'block', cancelBtnDisplay: 'none', totalQueueSize: '共 0 字节', queueHTML: '' },
  ebi_raw: { queue: [], checkSizeBtnDisabled: false, downloadBtnDisabled: true, downloadBtnDisplay: 'block', cancelBtnDisplay: 'none', totalQueueSize: '共 0 字节', queueHTML: '' },
  geo_suppl: { queue: [], checkSizeBtnDisabled: false, downloadBtnDisabled: true, downloadBtnDisplay: 'block', cancelBtnDisplay: 'none', totalQueueSize: '共 0 字节', queueHTML: '' },
  zenodo: { queue: [], checkSizeBtnDisabled: false, downloadBtnDisabled: true, downloadBtnDisplay: 'block', cancelBtnDisplay: 'none', totalQueueSize: '共 0 字节', queueHTML: '' },
  huggingface: { queue: [], checkSizeBtnDisabled: false, downloadBtnDisabled: true, downloadBtnDisplay: 'block', cancelBtnDisplay: 'none', totalQueueSize: '共 0 字节', queueHTML: '' },
  ftp: { queue: [], checkSizeBtnDisabled: false },
  sftp: { queue: [], checkSizeBtnDisabled: false },
  links: { queue: [], checkSizeBtnDisabled: false, downloadBtnDisabled: true, downloadBtnDisplay: 'block', cancelBtnDisplay: 'none', totalQueueSize: '共 0 字节', queueHTML: '' }
};

function saveCurrentTabState() {
  if (!currentDownloadType || !tabStates[currentDownloadType]) return;
  tabStates[currentDownloadType] = {
    ...tabStates[currentDownloadType],
    queue: [...currentQueue],
    checkSizeBtnDisabled: document.getElementById('checkSizeBtn').disabled,
    downloadBtnDisabled: document.getElementById('downloadBtn').disabled,
    downloadBtnDisplay: document.getElementById('downloadBtn').style.display,
    cancelBtnDisplay: document.getElementById('cancelBtn').style.display,
    totalQueueSize: document.getElementById('totalQueueSize').innerText,
    queueHTML: document.getElementById('queueList').innerHTML
  };
}

function restoreTabState(type) {
  const state = tabStates[type];
  if (!state) return;
  currentQueue = [...state.queue];
  document.getElementById('checkSizeBtn').disabled = !!state.checkSizeBtnDisabled;
  document.getElementById('checkSizeBtn').innerText = state.checkSizeBtnDisabled && state.queryGeneration ? '正在检查来源和大小...' : '检验下载大小';
  document.getElementById('downloadBtn').disabled = state.downloadBtnDisabled;
  document.getElementById('downloadBtn').style.display = 'block';
  document.getElementById('cancelBtn').style.display = isDownloading ? 'block' : 'none';
  document.getElementById('totalQueueSize').innerText = state.totalQueueSize || '共 0 字节';
  renderQueue();
}

// ==========================================
// 【辅助与初始化函数】
// ==========================================
function formatBytes(bytes, decimals = 2) {
  bytes = Math.max(0, Number(bytes) || 0); // 防止负数/NaN 使 Math.log 得到 NaN(界面显示 "NaN undefined")
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

let toastTimer = null;
function showToast(message, type = 'info') {
  const toast = document.getElementById('notificationToast');
  toast.innerText = message;
  toast.style.display = 'block';

  if (type === 'success') {
    toast.style.background = 'var(--success-grad)';
  } else if (type === 'error') {
    toast.style.background = 'var(--danger-grad)';
  } else if (type === 'warning') {
    toast.style.background = 'var(--warning-fill)';
  } else {
    toast.style.background = 'var(--primary-grad)';
  }

  if (toastTimer) clearTimeout(toastTimer); // 连续 toast 时复位定时器,避免前一个提前隐藏后一个
  toastTimer = setTimeout(() => {
    toast.style.display = 'none';
  }, 4000);
}

// ESC 关闭弹窗 / 退出改名态(可访问性)
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const logModal = document.getElementById('logManagerModal');
  if (logModal && logModal.style.display === 'flex') { closeLogManagerModal(); return; }
  const infoModal = document.getElementById('infoModal');
  if (infoModal && infoModal.style.display === 'flex') { closeInfoModal(); return; }
  const curlModal = document.getElementById('curlModal');
  if (curlModal && curlModal.style.display === 'flex') { closeCurlModal(); return; }
  if (typeof editingIndex !== 'undefined' && editingIndex !== -1) { cancelRename(); }
});

// 初始化本地设置与传输记录
window.addEventListener('DOMContentLoaded', async () => {
  // Local history must be available even while authentication is offline or slow.
  let settings = {};
  try { settings = await window.api.getSettings() || {}; } catch (e) { console.warn('读取设置失败:', e.message); }
  await initTransfersAndSettings(settings);
  renderLocalDownloadSources();

  // 加载并渲染版本号
  try {
    const version = await window.api.getAppVersion();
    window.__APP_VERSION__ = version;
    const preview = /^(\d+\.\d+\.\d+)-preview\.\d+$/.exec(version);
    const versionLabel = preview ? `${preview[1]} 预览版` : `v${version}`;
    for (const id of ['settingsAppVersion', 'sidebarVersion']) {
      const element = document.getElementById(id);
      if (element) {
        element.innerText = versionLabel;
        element.title = version;
      }
    }
    // BioSample 查询随 2.0.44 转正式，保留预览版已确认的入口。
    const biosampleBtn = document.getElementById('biosampleBtn');
    if (biosampleBtn) biosampleBtn.style.display = 'inline-block';
  } catch (e) {
    console.error('获取版本号失败:', e);
  }

  // 0. 加载主题偏好（默认跟随系统 prefers-color-scheme，用户手动切换后持久化）
  const applyThemeVisual = (isDark) => {
    document.body.classList.toggle('dark-mode', isDark);
    const icon = document.getElementById('themeIcon');
    const label = document.getElementById('themeLabel');
    if (icon) {
      icon.innerHTML = isDark
        ? '<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/></svg>'
        : '<svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg>';
    }
    if (label) label.textContent = isDark ? '浅色外观' : '深色外观';
  };
  window.__applyLiteThemeVisual = applyThemeVisual;
  const savedTheme = localStorage.getItem('theme');
  const darkMql = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
  if (savedTheme === 'dark') {
    applyThemeVisual(true);
  } else if (savedTheme === 'light') {
    applyThemeVisual(false);
  } else {
    applyThemeVisual(Boolean(darkMql && darkMql.matches));
  }
  if (darkMql && typeof darkMql.addEventListener === 'function') {
    darkMql.addEventListener('change', (ev) => {
      if (!localStorage.getItem('theme')) applyThemeVisual(ev.matches);
    });
  }

  // 桌面快捷键 (Apple HIG Keyboards: Cmd/Ctrl+K 搜索编号, Cmd/Ctrl+, 打开设置, Cmd/Ctrl+1..7 切换视图)
  document.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const key = (e.key || '').toLowerCase();
    if (key === 'k') {
      e.preventDefault();
      switchTab('download-hub');
      const inp = document.getElementById('bioProjectInput');
      if (inp) { inp.focus(); inp.select(); }
    } else if (key === ',') {
      e.preventDefault();
      switchTab('settings-tab');
    } else if (key >= '1' && key <= '7') {
      const order = ['download-hub', 'transfers-tab', 'cloud-tab', 'store-tab', 'profile-tab', 'plugins-tab', 'settings-tab'];
      const target = order[Number(key) - 1];
      if (target && document.getElementById(target)) {
        e.preventDefault();
        switchTab(target);
      }
    }
  });

  if (typeof initUnifiedExampleMenu === 'function') initUnifiedExampleMenu();
  // 统一输入框快捷键：Enter 直接查询，Shift+Enter 换行（IME 拼字态不误触发）
  const bioInputEl = document.getElementById('bioProjectInput');
  if (bioInputEl) {
    bioInputEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (!bioProjectBusy) queryBioProject();
    });
  }
  document.querySelectorAll('textarea[id^="accInput-"]').forEach((ta) => {
    ta.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      const btn = document.getElementById('checkSizeBtn');
      if (btn && !btn.disabled && btn.style.display !== 'none') checkSizes();
    });
  });
  // 1. 获取本地设置（无自定义路径时用平台默认：Windows 桌面 / Mac Downloads）
  if (settings.defaultDir) {
    defaultDir = settings.defaultDir;
  } else if (settings.suggestedDefaultDir) {
    defaultDir = settings.suggestedDefaultDir;
  }
  if (defaultDir) {
    document.getElementById('targetDirInput').value = defaultDir;
    const settingsInput = document.getElementById('settingsDefaultDirInput');
    if (settingsInput) settingsInput.value = defaultDir;
  }



});

// ==========================================
// 【主题切换与侧栏折叠】
// ==========================================
function toggleDarkMode() {
  const nextDark = !document.body.classList.contains('dark-mode');
  if (typeof window.__applyLiteThemeVisual === 'function') {
    window.__applyLiteThemeVisual(nextDark);
  } else {
    document.body.classList.toggle('dark-mode', nextDark);
  }
  localStorage.setItem('theme', nextDark ? 'dark' : 'light');
}

function toggleSidebar() {
  document.body.classList.toggle('sidebar-collapsed');
}


// ==========================================
// 【导航与视图切换】
// ==========================================
function switchTab(tabId) {
  if (!document.getElementById(tabId)) return;
  // 切换菜单栏激活状态
  const navItems = document.querySelectorAll('.nav-item');
  navItems.forEach(item => item.classList.remove('active'));
  
  // 查找对应的菜单项目
  const activeNavItem = Array.from(navItems).find(item => (item.getAttribute('onclick') || '').includes(tabId === 'download-engines-tab' ? 'settings-tab' : tabId === 'ssh-tunnel-tab' ? 'plugins-tab' : tabId));
  if (activeNavItem) activeNavItem.classList.add('active');

  // 切换视图显示
  const tabViews = document.querySelectorAll('.tab-view');
  tabViews.forEach(view => view.classList.remove('active'));
  document.getElementById(tabId).classList.add('active');

  if (currentTab === 'download-hub' && tabId !== 'download-hub' && bioProjectBusy) cancelBioProjectCheck();
  currentTab = tabId;
  const titles = {
    'download-hub': '下载中心',
    'transfers-tab': '传输列表',
    'store-tab': '会员商店',
    'cloud-tab': '云下载',
    'profile-tab': '我的',
    'plugins-tab': '扩展插件',
    'ssh-tunnel-tab': '连接 Linux Web',
    'settings-tab': '全局设置',
    'download-engines-tab': '下载器配置'
  };
  document.getElementById('tabTitle').innerText = titles[tabId] || '下载中心';
  if (tabId === 'plugins-tab') refreshPluginsList();
  if (tabId === 'transfers-tab') updateQueueSummary();
}


function toggleMoreMenu(e) {
  if (e) e.stopPropagation();
  const menu = document.getElementById('moreDropdownMenu');
  if (menu) {
    menu.style.display = menu.style.display === 'block' ? 'none' : 'block';
  }
}

document.addEventListener('click', () => {
  const menu = document.getElementById('moreDropdownMenu');
  if (menu) menu.style.display = 'none';
});

function selectMoreType(el, type, labelName) {
  const menu = document.getElementById('moreDropdownMenu');
  if (menu) menu.style.display = 'none';

  const btn = document.getElementById('moreDropdownBtn');
  const textEl = document.getElementById('moreDropdownText');
  
  if (btn && textEl) {
    textEl.innerText = `${labelName} ✨`;
  }
  
  switchDownloadType(btn, type);
}

function selectLocalSource(type, btn) {
  const otherContainer = document.getElementById('localOtherSources');
  if (type === 'other') {
    const isShown = otherContainer.style.display === 'inline-flex';
    otherContainer.style.display = isShown ? 'none' : 'inline-flex';
    document.querySelectorAll('#localSourceGrid .pill-btn').forEach(b => b.classList.toggle('active', b.dataset.type === 'other'));
    return;
  }
  otherContainer.style.display = BioDownloadSources.extras.some(s => s.id === type) ? 'inline-flex' : 'none';
  switchDownloadType(btn, type);
}

function renderLocalDownloadSources() {
  const grid = document.getElementById('localSourceGrid');
  if (!grid || !window.BioDownloadSources) return;
  grid.innerHTML = BioDownloadSources.renderPrimaryButtons('selectLocalSource', 'pill-btn');
  document.getElementById('localOtherSources').className = 'btn-group hub-secondary-row';
  document.getElementById('localOtherSources').innerHTML = BioDownloadSources.extras.map(s => `<button class="pill-btn" onclick="selectLocalSource('${s.id}',this)">${s.label}</button>`).join('');
  BioDownloadSources.all.filter(s => !s.project).forEach((source) => {
    const input = document.getElementById('accInput-' + source.id);
    if (!input) return;
    input.placeholder = source.placeholder;
    input.value = source.example;
  });
  const first = grid.querySelector('[data-type="bioproject"]');
  if (first) switchDownloadType(first, 'bioproject');
}

function switchDownloadType(btn, type) {
  if (type !== 'bioproject' && bioProjectBusy) cancelBioProjectCheck();
  // Viewing another source queue does not alter the already captured transfer batch.
  // 1. 保存当前 Tab 状态
  saveCurrentTabState();

  // 2. 切换按钮激活样式：清除所有数据源按钮的 active，仅激活当前被点击的按钮
  document.querySelectorAll('#localSourceGrid .pill-btn, #localOtherSources .pill-btn').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');

  // 如果选的是子数据源，同时高亮父级「其他数据源」主按钮
  if (BioDownloadSources.extras.some(s => s.id === type)) {
    const parentBtn = document.querySelector('#localSourceGrid [data-type="other"]');
    if (parentBtn) parentBtn.classList.add('active');
  }

  // 如果选的不是更多菜单里的项，恢复更多按钮默认字样
  if (!['zenodo', 'huggingface', 'ftp', 'sftp'].includes(type)) {
    const textEl = document.getElementById('moreDropdownText');
    if (textEl) textEl.innerText = '更多数据源 ✨';
  }

  currentDownloadType = type;
  const checkBtn = document.getElementById('checkSizeBtn');
  if (checkBtn) checkBtn.style.display = type === 'bioproject' ? 'none' : 'block';

  // 3. 切换输入框的可见性
  const types = ['bioproject', 'sra_raw', 'ebi_raw', 'geo_suppl', 'links', 'zenodo', 'huggingface', 'ftp', 'sftp'];
  types.forEach(t => {
    const el = t === 'bioproject' ? document.getElementById('bioProjectPanel') : document.getElementById('group-' + t);
    if (el) el.style.display = t === type ? 'flex' : 'none';
  });
  
  // 4. 恢复目标 Tab 状态
  restoreTabState(type);
  updateEmptyQueueHint(); // 队列空态提示文案随数据源切换
}

function openDownloadsDirectory() {
  const dir = defaultDir || document.getElementById('targetDirInput')?.value || '';
  window.api.openDownloadsFolder(dir);
}

// 选择下载文件夹 (下载中心页)
async function chooseDir() {
  const dir = await window.api.selectDirectory();
  if (dir) {
    defaultDir = dir;
    document.getElementById('targetDirInput').value = dir;
    // 同步到设置页面
    const settingsInput = document.getElementById('settingsDefaultDirInput');
    if (settingsInput) settingsInput.value = dir;
    await window.api.saveSettings({ defaultDir: dir });
    showToast('下载路径已保存为默认', 'success');
    void maybePromptExternalStaging(dir, { beforeDownload: false });
  }
}

// 选择默认下载文件夹 (设置页面)
async function chooseDefaultDir() {
  const dir = await window.api.selectDirectory();
  if (dir) {
    defaultDir = dir;
    document.getElementById('settingsDefaultDirInput').value = dir;
    // 同步到下载中心页
    const mainInput = document.getElementById('targetDirInput');
    if (mainInput) mainInput.value = dir;
    await window.api.saveSettings({ defaultDir: dir });
    showToast('默认下载文件夹已更新并保存', 'success');
    void maybePromptExternalStaging(dir, { beforeDownload: false });
  }
}

// ==========================================
// 【软件自动更新与版本控制】
// ==========================================

// File →「添加链接」:切到下载中心直链页并聚焦输入框
function focusAddLink() {
  switchTab('download-hub');
  const pill = document.querySelector('.pill-btn[onclick*="links"]');
  if (pill) { try { switchDownloadType(pill, 'links'); } catch (e) {} }
  setTimeout(() => {
    const ta = document.getElementById('accInput-links') || document.getElementById('linkInput');
    if (ta) { try { ta.focus(); } catch (e) {} }
    showToast('请粘贴下载链接（每行一个），点击“检验下载大小”后开始加速下载', 'info');
  }, 80);
}
window.api.onMenuAddLink(focusAddLink);

// 传输列表右键菜单:任意状态(下载中/已完成/失败)均可复制下载链接,便于回溯
function copyText(text) {
  try { if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text); return true; } } catch (e) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}
let _ctxMenu = null;
function hideContextMenu() { if (_ctxMenu) _ctxMenu.style.display = 'none'; }
function _ctxMenuItem(label, onClick, danger) {
  const it = document.createElement('div');
  it.textContent = label;
  it.style.cssText = 'padding:8px 14px;cursor:pointer;color:' + (danger ? 'var(--status-error)' : 'var(--text-main)') + ';display:flex;align-items:center;gap:8px;transition:background .12s;white-space:nowrap;';
  it.onmouseenter = () => { it.style.background = 'var(--queue-item-bg)'; };
  it.onmouseleave = () => { it.style.background = 'transparent'; };
  it.onclick = () => { hideContextMenu(); try { onClick(); } catch (err) { console.warn(err); } };
  return it;
}
// 传输列表卡片右键菜单(参考成熟下载器:按任务状态动态给出操作)
function showContextMenu(x, y, ctx) {
  if (!_ctxMenu) {
    _ctxMenu = document.createElement('div');
    _ctxMenu.style.cssText = 'position:fixed;z-index:9999;min-width:172px;background:var(--modal-bg);border:1px solid var(--border-color);border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,0.28);padding:5px 0;font-size:0.85rem;';
    document.body.appendChild(_ctxMenu);
    document.addEventListener('click', hideContextMenu);
    document.addEventListener('scroll', hideContextMenu, true);
    window.addEventListener('blur', hideContextMenu);
  }
  _ctxMenu.innerHTML = '';
  const items = [];
  if (ctx.url) items.push(['📋 复制下载链接', () => { const ok = copyText(ctx.url); showToast(ok ? '已复制下载链接' : '复制失败', ok ? 'success' : 'error'); }]);
  if (ctx.savePath) items.push(['📂 打开文件所在位置', () => window.api.openDownloadsFolder(ctx.savePath)]);
  if (ctx.status === 'downloading') {
    items.push(['⏸ 暂停任务', () => pauseSingleDownload(ctx.originalIndex)]);
    items.push(['🗑 取消/删除任务', () => openDeleteTransferModal({ category: 'active', fileId: ctx.originalIndex }), true]);
  } else if (ctx.status === 'paused') {
    items.push(['▶ 恢复下载', () => resumeSingleDownload(ctx.originalIndex)]);
    items.push(['🗑 取消/删除任务', () => openDeleteTransferModal({ category: 'active', fileId: ctx.originalIndex }), true]);
  } else if (ctx.status === 'failed') {
    items.push(['🔄 立即重试', () => retryFailedDownload(ctx.index)]);
    items.push(['🗑 删除任务', () => openDeleteTransferModal({ category: 'failed', index: ctx.index }), true]);
  } else if (ctx.status === 'completed') {
    items.push(['🗑 删除任务', () => openDeleteTransferModal({ category: 'completed', index: ctx.index }), true]);
  }
  if (!items.length) return;
  items.forEach(([label, fn, danger]) => _ctxMenu.appendChild(_ctxMenuItem(label, fn, danger)));
  _ctxMenu.style.display = 'block';
  _ctxMenu.style.left = Math.min(x, window.innerWidth - 190) + 'px';
  _ctxMenu.style.top = Math.min(y, window.innerHeight - (_ctxMenu.offsetHeight + 8)) + 'px';
}
document.addEventListener('contextmenu', (e) => {
  const card = e.target.closest('.transfer-item');
  if (!card) return;
  const url = card.getAttribute('data-url') || '';
  const status = card.getAttribute('data-status') || '';
  const savePath = card.getAttribute('data-savepath') || '';
  if (!url && !savePath && !status) return;
  e.preventDefault();
  const ctx = { url, status, savePath };
  if (card.id && card.id.startsWith('transfer-card-')) {
    ctx.originalIndex = parseInt(card.id.replace('transfer-card-', ''), 10);
  }
  const idxAttr = card.getAttribute('data-index');
  if (idxAttr !== null && idxAttr !== '') ctx.index = parseInt(idxAttr, 10);
  showContextMenu(e.clientX, e.clientY, ctx);
});


// ==========================================
// 【文件大小校验与渲染】
// ==========================================
// Source inspection: reference cells are never verified files.
const bioProjectSources = [
  { id: 'cncb', label: 'CNCB / GSA', type: 'sra_raw' },
  { id: 'aws', label: 'AWS / SRA', type: 'sra_raw' },
  { id: 'ena', label: 'EBI / ENA', type: 'ebi_raw' }
];
let bioProjectGeneration = 0;
let bioProjectSourceRows = [];
let bioProjectBusy = false;
let bioProjectCheckId = '';
let bioProjectFormatMode = 'sra';
let bioProjectKind = 'runs';
let bioProjectLastScope = '';
let geoUnifiedActive = false;
const PROJECT_PAGE_SIZE = 8;
let projectPage = 0;
let selectedProjectKeys = new Set();
let projectWinner = null;
let hraProject = null;
const hraProtocols = [ { label:'HTTPS', field:'httpsUrl' }, { label:'FTP', field:'ftpUrl' } ];

function makeBioProjectSourceRows(list = bioProjectSources) {
  return list.map(source => ({
    ...source,
    resultsByFormat: { sra: new Map(), fastq: new Map(), all: new Map() },
    busy: false,
    done: 0
  }));
}
function effectiveLiteFormatMode() {
  return (bioProjectKind === 'cra' || bioProjectKind === 'hra') ? 'fastq' : bioProjectFormatMode;
}
function sourceResultsMap(source, fmt = effectiveLiteFormatMode()) {
  if (!source.resultsByFormat) source.resultsByFormat = { sra: new Map(), fastq: new Map(), all: new Map() };
  if (!source.resultsByFormat[fmt]) source.resultsByFormat[fmt] = new Map();
  return source.resultsByFormat[fmt];
}
function visibleBioProjectSources(fmt = effectiveLiteFormatMode()) {
  const rows = bioProjectSourceRows.length ? bioProjectSourceRows : makeBioProjectSourceRows();
  if (bioProjectKind === 'cra') return rows.filter(s => s.id === 'cncb');
  if (fmt === 'sra') return rows.filter(s => s.id === 'cncb' || s.id === 'aws');
  if (fmt === 'fastq') return rows.filter(s => s.id === 'cncb' || s.id === 'ena');
  return rows;
}
function syncBioProjectFormatButtons() {
  document.querySelectorAll('[data-lite-format]').forEach(btn => {
    const active = btn.dataset.liteFormat === bioProjectFormatMode;
    btn.classList.toggle('selected', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}
async function probeVisibleFirstRowForFormat(generation, scopeLabel) {
  if (generation !== bioProjectGeneration || geoUnifiedActive || hraProject || !window.bioProjectRuns?.length) return;
  const fmt = effectiveLiteFormatMode();
  const cols = visibleBioProjectSources(fmt);
  const firstRun = window.bioProjectRuns[0];
  const needProbe = cols.filter(source => !sourceResultsMap(source, fmt).has(firstRun));
  const result = document.getElementById('bioProjectResult');
  if (!needProbe.length) {
    projectWinner = recomputeProjectWinner(fmt);
    if (result && scopeLabel) {
      result.textContent = projectWinner
        ? `${scopeLabel} · 推荐 ${projectWinner.label}（首行响应）；点击列底「全部校验」才检查其他 Run。`
        : `${scopeLabel} · 当前格式首行暂未发现可用源，可切换格式或手动校验各列。`;
    }
    renderBioProjectSources();
    return;
  }
  const checkId = beginProjectCheck();
  bioProjectBusy = true;
  if (result && scopeLabel) result.textContent = `${scopeLabel} · 正在实测首行 ${firstRun}（${needProbe.map(s => s.label).join(' / ')}）…`;
  renderBioProjectSources();
  try {
    await Promise.all(needProbe.map(async source => {
      let checked;
      try {
        const results = await window.api.checkProjectSource([firstRun], source.id, checkId, fmt);
        checked = results.find(row => row.run === firstRun) || { run: firstRun, state: 'error' };
      } catch (error) { checked = { run: firstRun, state: 'error', error: error.message }; }
      if (generation !== bioProjectGeneration) return;
      sourceResultsMap(source, fmt).set(firstRun, checked);
      projectWinner = recomputeProjectWinner(fmt);
      renderBioProjectSources();
    }));
    if (generation !== bioProjectGeneration) return;
    projectWinner = recomputeProjectWinner(fmt);
    if (result && scopeLabel) {
      result.textContent = projectWinner
        ? `${scopeLabel} · 推荐 ${projectWinner.label}（首行响应）；点击列底「全部校验」才检查其他 Run。`
        : `${scopeLabel} · 当前格式首行暂未发现可用源，可切换格式或手动校验各列。`;
    }
  } finally {
    if (generation === bioProjectGeneration) { bioProjectBusy = false; renderBioProjectSources(); }
  }
}
function setBioProjectFormat(fmt) {
  const next = fmt === 'fastq' || fmt === 'all' ? fmt : 'sra';
  if (bioProjectFormatMode === next) return;
  bioProjectFormatMode = next;
  syncBioProjectFormatButtons();
  if (!geoUnifiedActive && !hraProject && bioProjectKind !== 'cra' && window.bioProjectRuns?.length) {
    projectWinner = recomputeProjectWinner(next);
    renderBioProjectSources();
    void probeVisibleFirstRowForFormat(bioProjectGeneration, bioProjectLastScope || '当前查询');
  }
}
function projectKeys() {
  return hraProject ? hraProject.keys : (window.bioProjectRuns || []);
}
function selectBioProjectRuns(mode) {
  const keys = projectKeys();
  selectedProjectKeys = new Set(mode === 'all' ? keys : mode === 'invert' ? keys.filter(key => !selectedProjectKeys.has(key)) : []);
  renderBioProjectSources();
}
function turnBioProjectPage(delta) {
  const pages = Math.ceil(projectKeys().length / PROJECT_PAGE_SIZE);
  projectPage = Math.max(0, Math.min(pages - 1, projectPage + delta));
  renderBioProjectSources();
}
function beginProjectCheck() {
  if (bioProjectBusy && bioProjectCheckId) window.api.cancelProjectCheck?.(bioProjectCheckId)?.catch(() => {});
  bioProjectCheckId = `project-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return bioProjectCheckId;
}
function cancelBioProjectCheck() {
  if (bioProjectCheckId) window.api.cancelProjectCheck?.(bioProjectCheckId)?.catch(() => {});
  bioProjectCheckId = '';
  bioProjectGeneration++;
  bioProjectBusy = false;
  for (const row of bioProjectSourceRows) row.busy = false;
  if (hraProject) for (const results of Object.values(hraProject.results)) for (const [key, row] of results) if (row.state === 'checking') results.delete(key);
  const result = document.getElementById('bioProjectResult');
  if (result) result.textContent = '已取消；未完成的编号仍待核验，迟到结果不会写入或入队。';
  renderBioProjectSources();
}
const liteProjectColWidths = new Map();
function resetBioProjectColWidths() {
  liteProjectColWidths.clear();
  renderBioProjectSources();
}
function attachLiteTableResizers(table, colKeys, idAutoWidth) {
  const colgroup = document.createElement('colgroup');
  const cols = colKeys.map((key, idx) => {
    const col = document.createElement('col');
    col.dataset.colKey = key;
    const saved = liteProjectColWidths.get(key);
    if (saved) col.style.width = `${Math.round(saved)}px`;
    else if (idx === 0 && idAutoWidth) col.style.width = `${Math.round(idAutoWidth)}px`;
    colgroup.appendChild(col);
    return col;
  });
  table.insertBefore(colgroup, table.firstChild);
  const headers = table.querySelectorAll('thead th');
  headers.forEach((th, idx) => {
    const colKey = colKeys[idx] || `col:${idx}`;
    const handle = document.createElement('span');
    handle.className = 'col-resizer';
    handle.title = '拖动调整列宽 · 双击恢复自适应';
    handle.addEventListener('mousedown', e => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startW = th.getBoundingClientRect().width;
      const minW = idx === 0 ? 110 : 150;
      handle.classList.add('is-resizing');
      document.body.classList.add('is-col-resizing');
      const onMove = ev => {
        const nextW = Math.max(minW, Math.round(startW + (ev.clientX - startX)));
        cols[idx].style.width = `${nextW}px`;
        liteProjectColWidths.set(colKey, nextW);
      };
      const onUp = () => {
        handle.classList.remove('is-resizing');
        document.body.classList.remove('is-col-resizing');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
    handle.addEventListener('dblclick', e => {
      e.stopPropagation();
      liteProjectColWidths.delete(colKey);
      renderBioProjectSources();
    });
    th.appendChild(handle);
  });
}

function renderBioProjectSources() {
  const host = document.getElementById('bioProjectSources');
  if (!host) return;
  const cancel = document.getElementById('bioProjectCancelBtn');
  if (cancel) cancel.hidden = !bioProjectBusy;
  if (geoUnifiedActive) return;
  const keys = projectKeys();
  const pages = Math.ceil(keys.length / PROJECT_PAGE_SIZE);
  const toolbar = document.getElementById('bioProjectToolbar');
  toolbar.hidden = !keys.length;
  const isCrrList = !hraProject && keys.length > 0 && keys.every(k => /^CRR\d+$/i.test(k));
  document.getElementById('bioProjectSelected').textContent = `已选 ${selectedProjectKeys.size} / ${keys.length} ${hraProject ? '个文件' : isCrrList ? '个 CRR' : '个 Run'}`;
  document.getElementById('bioProjectPage').textContent = `第 ${projectPage + 1} / ${pages || 1} 页`;
  document.getElementById('bioProjectPrev').disabled = projectPage === 0;
  document.getElementById('bioProjectNext').disabled = projectPage + 1 >= pages;
  host.replaceChildren();
  if (!keys.length) return;
  if (hraProject) { renderHraFiles(host); return; }
  const runs = keys;
  const fmt = effectiveLiteFormatMode();
  const activeCols = visibleBioProjectSources(fmt);
  const table = document.createElement('table');
  table.className = 'project-table';
  const head = document.createElement('tr');
  const recommended = projectWinner && activeCols.some(c => c.id === projectWinner.id) ? projectWinner : null;
  const runHeader = document.createElement('th'); runHeader.textContent = isCrrList ? 'CRR 编号' : 'Run 编号'; head.appendChild(runHeader);
  for (const source of activeCols) {
    const th = document.createElement('th'); th.textContent = source.label;
    if (recommended?.id === source.id) {
      const badge = document.createElement('span'); badge.className = 'project-recommend'; badge.textContent = '推荐';
      badge.title = source.id === 'cncb' ? '首行 CNCB 可用，按国内来源优先策略检查；不代表下载速度排名。' : '首行可用来源中检查响应耗时最低；不代表下载速度排名。';
      th.appendChild(badge);
    }
    head.appendChild(th);
  }
  const thead = document.createElement('thead'); thead.appendChild(head); table.appendChild(thead);
  const tbody = document.createElement('tbody'); table.appendChild(tbody);
  const labels = { checking: '核验中…', unknown: '未知 · 待核实', notfound: '本来源无已核实文件', absent: '本来源无已核实文件', no_files: '无下载文件（非全库不存在）', no_format: '无此格式', error: '查询 / 连接失败' };
  runs.slice(projectPage * PROJECT_PAGE_SIZE, (projectPage + 1) * PROJECT_PAGE_SIZE).forEach(run => {
    const tr = document.createElement('tr');
    const id = document.createElement('td'), label = document.createElement('label');
    const checkbox = document.createElement('input'), name = document.createElement('span');
    const generation = bioProjectGeneration;
    checkbox.type = 'checkbox'; checkbox.checked = selectedProjectKeys.has(run);
    checkbox.onchange = () => {
      if (generation !== bioProjectGeneration) return;
      if (checkbox.checked) selectedProjectKeys.add(run); else selectedProjectKeys.delete(run);
      renderBioProjectSources();
    };
    name.textContent = run; label.appendChild(checkbox); label.appendChild(name); id.appendChild(label);
    id.className = 'project-id-cell';
    id.title = '点击勾选/取消勾选此行';
    id.onclick = event => {
      if (event.target.closest('label, input') || window.getSelection()?.toString()) return;
      checkbox.click();
    };
    tr.appendChild(id);
    tr.className = 'project-run';
    for (const source of activeCols) {
      const resultsMap = sourceResultsMap(source, fmt);
      const cell = document.createElement('td'), checked = resultsMap.get(run);
      const cellState = checked?.state || 'pending';
      cell.className = 'project-source-cell project-state-' + cellState;
      if (cellState === 'available') {
        const size = checked.files.reduce((total, file) => total + (file.size || 0), 0);
        const formats = [...new Set(checked.files.map(file => file.format.toUpperCase()))];
        const partial = checked.files.some(file => !file.size);
        cell.textContent = `${size ? formatBytes(size) + (partial ? '+' : '') : '大小未知'} · ${formats.join('/')}`;
        cell.title = checked.files.map(f => `${f.name} · ${f.format.toUpperCase()} · ${f.size || '未知'} bytes · MD5 ${f.md5 || '未提供'}`).join('\n') + '\n点击勾选/取消勾选此行（入队请点列底「加入队列」）';
        cell.onclick = () => {
          if (generation !== bioProjectGeneration || window.getSelection()?.toString()) return;
          checkbox.click();
        };
      } else if (cellState === 'checking') {
        cell.textContent = '核验中…';
        cell.title = '正在校验此来源…';
      } else {
        cell.textContent = checked ? (labels[cellState] || '待核实') : '—';
        const baseTitle = checked?.reason || checked?.error || (checked ? cell.textContent : '待核验');
        cell.title = `${baseTitle} · ${checked ? '点击重新校验' : '点击校验此来源'}`;
        cell.onclick = () => {
          if (generation !== bioProjectGeneration || window.getSelection()?.toString()) return;
          void checkBioProjectCell(run, source.id);
        };
      }
      if (Number.isFinite(checked?.latencyMs) && checked.latencyMs >= 0) {
        const timing = document.createElement('small'); timing.className = 'project-timing';
        timing.title = '来源检查请求的响应耗时，不代表下载速度，也不是文件 MD5 校验。';
        timing.textContent = `来源检查响应 ${Math.round(checked.latencyMs)} ms`; cell.appendChild(timing);
      }
      tr.appendChild(cell);
    }
    tbody.appendChild(tr);
  });
  const foot = document.createElement('tr'); foot.appendChild(document.createElement('td'));
  for (const source of activeCols) {
    const resultsMap = sourceResultsMap(source, fmt);
    const cell = document.createElement('td');
    const verified = [...resultsMap.values()].filter(r => r.state === 'available');
    const checkedCount = [...resultsMap.values()].filter(r => r.state !== 'checking').length;
    const summary = document.createElement('div');
    const total = window.bioProjectRuns.length;
    summary.className = 'project-stats';
    summary.textContent = `已核 ${checkedCount} / ${total} · 待核 ${total - checkedCount}\n可用 ${verified.length} · 未获文件 ${Math.max(0, checkedCount - verified.length)}`;
    cell.appendChild(summary);
    const check = document.createElement('button'); check.className = 'btn project-check btn-sm'; check.textContent = source.busy ? `检查中 ${source.done || 0}/${window.bioProjectRuns.length}` : checkedCount === total ? '来源检查完成' : '全部校验'; check.disabled = bioProjectBusy || checkedCount === total;
    const generation = bioProjectGeneration;
    check.onclick = () => generation === bioProjectGeneration && checkBioProjectColumn(source.id); cell.appendChild(check);
    const retryRuns = window.bioProjectRuns.filter(run => {
      const row = resultsMap.get(run);
      return row?.state === 'error' || row?.state === 'unknown';
    });
    const selected = verified.filter(row => selectedProjectKeys.has(row.run)).length;
    const adopt = document.createElement('button'); adopt.className = 'btn project-adopt btn-sm' + (source === recommended ? ' project-first-choice' : ''); adopt.textContent = `加入队列 (${selected})`; adopt.disabled = source.busy || !selected;
    adopt.onclick = () => adoptBioProjectRuns(source.id, generation); cell.appendChild(adopt);
    if (retryRuns.length) {
      const retry = document.createElement('button'); retry.className = 'btn btn-secondary btn-sm';
      retry.textContent = `重试失败或未知 (${retryRuns.length})`; retry.disabled = bioProjectBusy;
      retry.onclick = () => generation === bioProjectGeneration && checkBioProjectColumn(source.id, retryRuns);
      cell.appendChild(retry);
    }
    foot.appendChild(cell);
  }
  const tfoot = document.createElement('tfoot'); tfoot.appendChild(foot); table.appendChild(tfoot);
  const maxRunLen = runs.reduce((m, r) => Math.max(m, String(r || '').length), 10);
  const idAutoWidth = Math.min(185, Math.max(132, maxRunLen * 8.6 + 52));
  attachLiteTableResizers(table, ['lite:id', ...activeCols.map(s => `lite:${s.id}`)], idAutoWidth);
  host.appendChild(table);
}
// HRA identity includes the Run because different Runs may publish the same basename.
function showHraProject(response, result, choices, generation) {
  const { accession, access, partial, warnings = [] } = response;
  if (access === 'controlled') {
    result.textContent = `${accession} · 受控访问。请到 GSA-Human 项目页查看数据申请方式。`;
    showHraProjectLink(response, choices, generation);
    return;
  }
  if (access !== 'open' || !Array.isArray(response.files)) throw new Error('未确认该项目的公开文件清单');
  const rows = new Map(response.files.map(file => [file.fileKey || `${file.run}/${file.name}`, file]));
  hraProject = { accession, rows, keys:[...rows.keys()], results:{https:new Map(), ftp:new Map()}, metadataEnriched:{https:response.files.every(file => file.md5),ftp:response.files.every(file => file.md5)}, blocked:false };
  selectedProjectKeys = new Set(hraProject.keys);
  const runCount = new Set(response.files.map(file => file.run)).size;
  const counts = response.files.some(file => file.candidateState === 'unresolved') ? 'HTTPS / FTP 协议待核验' : hraProtocols.map(({label, field}) => `${label} ${response.files.filter(file => file[field]).length}`).join(' · ');
  const details = warnings.length ? ` ${warnings[0]}${warnings.length > 1 ? `（共 ${warnings.length} 条提示）` : ''}` : '';
  const fileCount = partial && Number.isSafeInteger(response.expectedFileCount) && rows.size < response.expectedFileCount
    ? `已取得 ${rows.size} / ${response.expectedFileCount} 个文件的链接` : `${rows.size} 个文件`;
  result.textContent = `${accession} · ${partial ? '部分清单' : '公开数据'} · ${runCount} 个 Run，${fileCount} · ${counts}。${details}`;
  showHraProjectLink(response, choices, generation);
}
function showOfficialPageLink(url, host, generation, label = '官方数据页') {
  if (!host || !/^https?:\/\//i.test(String(url || ''))) return;
  const wrap = document.createElement('span');
  wrap.style.cssText = 'display:inline-flex;align-items:center;gap:0.25rem;font-size:0.82rem;color:var(--text-muted);flex-wrap:wrap;';
  const prefix = document.createElement('span');
  prefix.textContent = `${label}：`;
  const link = document.createElement('a');
  link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
  link.textContent = url;
  link.title = '点击在默认浏览器中打开';
  link.style.cssText = 'color:var(--primary,#0058cc);text-decoration:underline;text-underline-offset:2px;cursor:pointer;word-break:break-all;';
  link.onclick = async event => {
    event.preventDefault();
    if (generation !== bioProjectGeneration) return;
    try {
      const reply = await window.api.openExternalUrl(url);
      if (reply?.success === false) throw Error();
    } catch { showToast(`请在浏览器中打开 ${url}`, 'info'); }
  };
  wrap.append(prefix, link);
  host.appendChild(wrap);
}
function showHraProjectLink(response, host, generation) {
  if (!host || !/^HRA\d+$/.test(response.accession)) return;
  const projectUrl = `https://ngdc.cncb.ac.cn/gsa-human/browse/${response.accession}`;
  showOfficialPageLink(projectUrl, host, generation, '官方数据页');
  try {
    const application = new URL(response.applicationUrl);
    if (application.href.startsWith('https://ngdc.cncb.ac.cn/gsa-human/') && application.href !== projectUrl) {
      showOfficialPageLink(application.href, host, generation, '受控申请入口');
    }
  } catch { /* The project page also contains the official application entry. */ }
}
function renderHraFiles(host) {
  const {rows, keys} = hraProject;
  const generation = bioProjectGeneration;
  const table = document.createElement('table'); table.className = 'project-table hra-files';
  const head = document.createElement('tr');
  for (const text of ['文件', ...hraProtocols.map(protocol => protocol.label)]) {
    const cell = document.createElement('th'); cell.scope = 'col'; cell.textContent = text;
    if (hraProject.recommended === text.toLowerCase()) {
      const badge = document.createElement('span'); badge.className = 'project-recommend'; badge.textContent = '推荐';
      badge.title = '同属国内来源，首文件可用协议中响应延迟较低；不代表下载吞吐量。'; cell.appendChild(badge);
    }
    head.appendChild(cell);
  }
  const thead = document.createElement('thead'); thead.appendChild(head); table.appendChild(thead);
  const tbody = document.createElement('tbody'); table.appendChild(tbody);
  for (const key of keys.slice(projectPage * PROJECT_PAGE_SIZE, (projectPage + 1) * PROJECT_PAGE_SIZE)) {
    const file = rows.get(key);
    const tr = document.createElement('tr'), id = document.createElement('td');
    const label = document.createElement('label'), checkbox = document.createElement('input');
    checkbox.type = 'checkbox'; checkbox.checked = selectedProjectKeys.has(key);
    checkbox.onchange = () => {
      if (generation !== bioProjectGeneration) return;
      if (checkbox.checked) selectedProjectKeys.add(key); else selectedProjectKeys.delete(key);
      renderBioProjectSources();
    };
    const name = document.createElement('span'); name.textContent = file.name;
    const run = document.createElement('small'); run.className = 'project-timing';
    run.textContent = file.run + (file.size > 0 ? ` · ${formatBytes(file.size)}` : '');
    if (file.md5) run.title = `MD5 ${file.md5}`;
    label.appendChild(checkbox); label.appendChild(name); id.appendChild(label); id.appendChild(run);
    id.className = 'project-id-cell';
    id.title = '点击勾选/取消勾选此行';
    id.onclick = event => {
      if (event.target.closest('label, input') || window.getSelection()?.toString()) return;
      checkbox.click();
    };
    tr.appendChild(id);
    for (const { label, field } of hraProtocols) {
      const protocol = label.toLowerCase(), checked = hraProject.results[protocol].get(key);
      const cellState = checked?.state || 'pending';
      const cell = document.createElement('td');
      cell.className = 'project-source-cell project-state-' + cellState;
      cell.textContent = ({available:'可用', checking:'核验中…', failed:'不可用', blocked:'已停止 · 访问受限', unavailable:'未取得官方链接'})[cellState] || '待核验';
      if (!checked && file.candidateState === 'unresolved') cell.textContent = '待解析 · 待核验';
      if (cellState === 'available') cell.textContent += ` · ${checked.size != null ? formatBytes(checked.size) : file.size > 0 ? formatBytes(file.size) : '大小未知'}`;
      const baseTitle = checked?.error || checked?.code || checked?.url || file[field] || (file.candidateState === 'unresolved' ? '官方文件已列出，协议地址将在核验时解析' : '未取得官方链接');
      if (cellState === 'available') {
        cell.title = `${baseTitle}\n点击勾选/取消勾选此行（入队请点列底「加入队列」）`;
        cell.onclick = () => {
          if (generation !== bioProjectGeneration || window.getSelection()?.toString()) return;
          checkbox.click();
        };
      } else if (cellState !== 'checking') {
        cell.title = `${baseTitle} · ${checked ? '点击重新校验' : '点击校验此来源'}`;
        cell.onclick = () => {
          if (bioProjectBusy || generation !== bioProjectGeneration || window.getSelection()?.toString() || !hraProject) return;
          hraProject.blocked = false;
          const activeCheckId = beginProjectCheck();
          bioProjectBusy = true;
          renderBioProjectSources();
          void Promise.resolve(probeHraFile(hraProject, key, protocol, generation, activeCheckId, true)).finally(() => {
            if (generation === bioProjectGeneration) { bioProjectBusy = false; renderBioProjectSources(); }
          });
        };
      } else {
        cell.title = '正在校验此来源…';
      }
      if (Number.isFinite(checked?.responseMs)) {
        const timing = document.createElement('small'); timing.className = 'project-timing';
        timing.textContent = `来源检查响应 ${Math.round(checked.responseMs)} ms`;
        timing.title = '响应延迟，不代表下载吞吐量。'; cell.appendChild(timing);
      }
      tr.appendChild(cell);
    }
    tbody.appendChild(tr);
  }
  const foot = document.createElement('tr');
  const info = document.createElement('td'); info.textContent = '校验覆盖全部页；加入仅含所选且可用文件'; foot.appendChild(info);
  for (const {label} of hraProtocols) {
    const protocol = label.toLowerCase(), results = hraProject.results[protocol];
    const available = keys.filter(key => results.get(key)?.state === 'available');
    const done = keys.filter(key => results.has(key) && results.get(key).state !== 'checking').length;
    const cell = document.createElement('td'), summary = document.createElement('div');
    summary.className = 'project-stats'; summary.textContent = `已核 ${done} / ${keys.length} · 可用 ${available.length}`; cell.appendChild(summary);
    const check = document.createElement('button'); check.className = 'btn project-check btn-sm';
    const complete = done === keys.length && hraProject.metadataEnriched[protocol];
    check.textContent = complete ? '来源检查完成' : '全部校验';
    check.disabled = bioProjectBusy || hraProject.blocked || complete;
    check.onclick = () => generation === bioProjectGeneration && checkHraColumn(protocol); cell.appendChild(check);
    const add = document.createElement('button'); add.className = 'btn project-adopt btn-sm' + (hraProject.recommended === protocol ? ' project-first-choice' : '');
    const selected = available.filter(key => selectedProjectKeys.has(key));
    add.textContent = `${label}加入队列 (${selected.length})`; add.disabled = hraProject.blocked || !selected.length;
    add.onclick = () => adoptHraFiles(protocol, generation); cell.appendChild(add);
    const retryKeys = keys.filter(key => ['failed','unavailable'].includes(results.get(key)?.state));
    if (retryKeys.length && !hraProject.blocked) {
      const retry = document.createElement('button'); retry.className = 'btn btn-secondary btn-sm';
      retry.textContent = `重试失败项 (${retryKeys.length})`; retry.disabled = bioProjectBusy;
      retry.onclick = () => generation === bioProjectGeneration && checkHraColumn(protocol, retryKeys); cell.appendChild(retry);
    }
    foot.appendChild(cell);
  }
  const tfoot = document.createElement('tfoot'); tfoot.appendChild(foot); table.appendChild(tfoot);
  attachLiteTableResizers(table, ['lite:hra:file', ...hraProtocols.map(p => `lite:hra:${p.label.toLowerCase()}`)], 220);
  host.appendChild(table);
}
function stopHraProvider(project, checked) {
  project.blocked = true; project.recommended = null;
  for (const protocol of ['https','ftp']) for (const key of project.keys) project.results[protocol].set(key, {state:'blocked', code:checked.code, error:checked.error});
  const result = document.getElementById('bioProjectResult');
  result.textContent = `${project.accession} · 来源拒绝访问或限流，已停止两种协议；请通过官方项目页确认权限后重新查询。`;
  const choices = document.getElementById('bioProjectChoices'); choices?.replaceChildren();
  showHraProjectLink({accession:project.accession}, choices, bioProjectGeneration);
}
async function probeHraFile(project, key, protocol, generation, checkId, enrichMetadata = false) {
  if (generation !== bioProjectGeneration || project !== hraProject || project.blocked) return;
  project.results[protocol].set(key, {state:'checking'}); renderBioProjectSources();
  let checked;
  try {
    const rows = await window.api.checkHraSource({accession:project.accession,fileKeys:[key],protocol,checkId,...(enrichMetadata ? {enrichMetadata:true} : {})});
    checked = rows.find(row => row.fileKey === key && row.protocol === protocol) || {state:'failed',error:'来源未返回该文件核验结果'};
  } catch (error) { checked = {state:'failed', error:error.message}; }
  if (generation !== bioProjectGeneration || project !== hraProject || project.blocked) return;
  if (checked.providerBlocked || checked.state === 'blocked' || /^(403|429)$/.test(String(checked.code))) stopHraProvider(project, checked);
  else {
    project.results[protocol].set(key, checked);
    for (const metadata of checked.metadataByFile || []) {
      const file = project.rows.get(metadata.fileKey);
      if (!file || !/^[a-f0-9]{32}$/i.test(metadata.md5 || '')) continue;
      file.md5 = metadata.md5;
      for (const results of Object.values(project.results)) {
        const prior = results.get(metadata.fileKey);
        if (prior) prior.md5 = metadata.md5;
      }
    }
  }
  renderBioProjectSources();
}
async function checkHraColumn(protocol, retryKeys) {
  if (bioProjectBusy || !hraProject || hraProject.blocked || !['https','ftp'].includes(protocol)) return;
  const project = hraProject, generation = bioProjectGeneration, checkId = beginProjectCheck();
  bioProjectBusy = true;
  try {
    if (!retryKeys && !project.metadataEnriched[protocol]) {
      const first = project.keys[0];
      if (project.results[protocol].get(first)?.state === 'available') await probeHraFile(project,first,protocol,generation,checkId,true);
    }
    for (const key of retryKeys || project.keys) {
      if (generation !== bioProjectGeneration || project.blocked) break;
      if (!project.rows.has(key)) continue;
      if (!project.results[protocol].has(key) || (retryKeys && ['failed','unavailable'].includes(project.results[protocol].get(key)?.state))) await probeHraFile(project,key,protocol,generation,checkId,true);
    }
    if (generation === bioProjectGeneration && !project.blocked) project.metadataEnriched[protocol] = true;
  } finally { if (generation === bioProjectGeneration) { bioProjectBusy = false; renderBioProjectSources(); } }
}
function adoptHraFiles(protocol, generation = bioProjectGeneration) {
  if (generation !== bioProjectGeneration || !hraProject || hraProject.blocked) return;
  const files = hraProject.keys.filter(key => selectedProjectKeys.has(key) && hraProject.results[protocol].get(key)?.state === 'available').map(key => {
    const file = hraProject.rows.get(key), checked = hraProject.results[protocol].get(key);
    const url = checked.url || file[protocol === 'https' ? 'httpsUrl' : 'ftpUrl'];
    return {name:file.name,run:file.run,folder:file.run,url,size:checked.size ?? file.size ?? 0,md5:checked.md5 ?? file.md5 ?? undefined,
      source:'cncb',format:/\.(?:fastq|fq)(?:\.gz)?$/i.test(file.name)?'fastq':'file',isFtp:protocol === 'ftp',transport:protocol,networkMode:'direct',hraAccession:hraProject.accession};
  }).filter(file => file.url);
  if (files.length) setProjectQueue(files);
}

function initUnifiedExampleMenu() {
  const menu = document.getElementById('bioProjectExampleMenu');
  const wrap = document.getElementById('bioProjectExampleWrap');
  const regions = window.BioDownloadSources?.unifiedExampleRegions;
  const list = window.BioDownloadSources?.sourceExampleMenus?.bioproject || window.BioDownloadSources?.unifiedExamples || [];
  if (menu && (Array.isArray(regions) && regions.length || list.length)) {
    wrap?.classList.add('has-menu');
    const head = menu.querySelector('.example-picker-head');
    menu.replaceChildren();
    if (head) menu.appendChild(head);
    const makeBtn = item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `example-picker-item${item.level === 1 ? ' level-1' : ' level-0'}`;
      btn.setAttribute('role', 'menuitem');
      const branch = item.level === 1 ? '<span class="example-branch" aria-hidden="true">└</span>' : '';
      const tagCls = item.tagClass ? ` ${item.tagClass}` : '';
      btn.innerHTML = `<span class="example-picker-left">${branch}<span class="example-picker-tag${tagCls}">${escapeHtml(item.tag)}</span><span class="example-picker-code">${escapeHtml(item.id)}</span></span><span class="example-picker-desc">${escapeHtml(item.desc)}</span>`;
      btn.onclick = () => fillUnifiedExample(item.id);
      return btn;
    };
    if (Array.isArray(regions) && regions.length) {
      menu.classList.add('is-hierarchical');
      for (const region of regions) {
        const box = document.createElement('div');
        box.className = 'example-region';
        const title = document.createElement('div');
        title.className = 'example-region-title';
        title.textContent = region.title;
        box.appendChild(title);
        for (const grp of region.groups || []) {
          if (grp.sub) {
            const sub = document.createElement('div');
            sub.className = 'example-subregion';
            sub.textContent = grp.sub;
            box.appendChild(sub);
          }
          for (const item of grp.items || []) box.appendChild(makeBtn(item));
        }
        menu.appendChild(box);
      }
    } else {
      for (const item of list) menu.appendChild(makeBtn(item));
    }
  }
  initSingleSourceExampleMenus();
}

function initSingleSourceExampleMenus() {
  if (!window.BioDownloadSources?.all) return;
  const menus = window.BioDownloadSources.sourceExampleMenus || {};
  for (const source of window.BioDownloadSources.all.filter(s => !s.project)) {
    const group = document.getElementById('group-' + source.id);
    const input = document.getElementById('accInput-' + source.id);
    if (!group || !input) continue;
    let labelRow = group.querySelector(':scope > .label-row');
    if (!labelRow) {
      const label = group.querySelector(':scope > label');
      if (!label) continue;
      labelRow = document.createElement('div');
      labelRow.className = 'label-row';
      group.insertBefore(labelRow, label);
      labelRow.appendChild(label);
    }
    const existingWrap = labelRow.querySelector('.example-picker-wrap');
    if (existingWrap) existingWrap.remove();

    const items = menus[source.id] || [];
    const hasMenu = items.length > 1;
    const defaultEx = source.example || '';
    const shortEx = defaultEx.length > 24 ? defaultEx.slice(0, 22) + '…' : defaultEx;

    const wrap = document.createElement('div');
    wrap.className = 'example-picker-wrap' + (hasMenu ? ' has-menu' : '');

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'example-chip';
    chip.title = hasMenu ? '点击填入默认示例；悬停可选更多代表性编号' : '点击填入示例';
    chip.textContent = hasMenu ? `填入示例：${shortEx} ▾` : `填入示例：${shortEx}`;
    chip.onclick = () => {
      input.value = defaultEx;
      input.focus();
      wrap.classList.remove('open');
    };
    wrap.appendChild(chip);

    if (hasMenu) {
      const menu = document.createElement('div');
      menu.className = 'example-picker-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', `${source.label} 示例编号`);
      const head = document.createElement('div');
      head.className = 'example-picker-head';
      head.textContent = '点击填入 · 悬停切换代表性编号';
      menu.appendChild(head);
      for (const item of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'example-picker-item';
        btn.setAttribute('role', 'menuitem');
        btn.innerHTML = `<span class="example-picker-left"><span class="example-picker-tag">${escapeHtml(item.tag)}</span><span class="example-picker-code">${escapeHtml(item.id)}</span></span><span class="example-picker-desc">${escapeHtml(item.desc)}</span>`;
        btn.onclick = () => {
          input.value = item.id;
          input.focus();
          wrap.classList.remove('open');
        };
        menu.appendChild(btn);
      }
      wrap.appendChild(menu);
    }
    labelRow.appendChild(wrap);
  }
}

function fillUnifiedExample(accession) {
  const input = document.getElementById('bioProjectInput');
  if (!input) return;
  input.value = BioDownloadSources.normalizeValue('bioproject', accession || 'PRJNA727404');
  input.focus();
  const wrap = document.getElementById('bioProjectExampleWrap');
  wrap?.classList.remove('open');
}

function renderGeoUnifiedResults(response, resultEl, choicesEl, generation) {
  const host = document.getElementById('bioProjectSources');
  if (!host) return;
  geoUnifiedActive = true;
  bioProjectKind = 'geo';
  const toolbar = document.getElementById('bioProjectToolbar');
  if (toolbar) toolbar.hidden = true;
  const files = Array.isArray(response.files) ? response.files : [];
  const linkedRuns = Array.isArray(response.linkedRuns) ? response.linkedRuns : [];
  const summaryParts = [];
  if (files.length) summaryParts.push(`${files.length} 个 GEO 文件`);
  if (linkedRuns.length) summaryParts.push(`${linkedRuns.length} 个关联 SRA Run`);
  resultEl.textContent = `${response.accession}${response.title ? ' · ' + response.title : ''} — 共找到 ${summaryParts.join('、')}。`;

  if (linkedRuns.length && choicesEl) {
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'btn btn-secondary btn-sm';
    runBtn.textContent = `查看关联 SRA Run (${linkedRuns.length} 个：${linkedRuns.slice(0, 3).join(', ')}${linkedRuns.length > 3 ? '…' : ''})`;
    runBtn.onclick = () => {
      if (generation !== bioProjectGeneration) return;
      geoUnifiedActive = false;
      bioProjectKind = 'runs';
      bioProjectLastScope = `${response.accession} 关联 Run`;
      const runsInput = document.getElementById('bioProjectRunsInput');
      window.bioProjectRuns = BioDownloadSources.applyRuns(runsInput, linkedRuns);
      selectedProjectKeys = new Set(window.bioProjectRuns);
      bioProjectSourceRows = makeBioProjectSourceRows(bioProjectSources);
      projectWinner = null;
      renderBioProjectSources();
      void probeVisibleFirstRowForFormat(generation, bioProjectLastScope);
    };
    choicesEl.appendChild(runBtn);
  }

  host.replaceChildren();
  if (!files.length) return;
  const selectedIdx = new Set(files.map((_, idx) => idx));
  const table = document.createElement('table');
  table.className = 'project-table';
  const thead = document.createElement('thead');
  const hrow = document.createElement('tr');
  const allCb = document.createElement('input');
  allCb.type = 'checkbox';
  allCb.checked = true;
  allCb.setAttribute('aria-label', '全选 GEO 文件');
  const thCb = document.createElement('th');
  thCb.style.width = '36px';
  thCb.appendChild(allCb);
  hrow.appendChild(thCb);
  for (const title of ['文件名', '类型', '体积']) {
    const th = document.createElement('th');
    th.textContent = title;
    hrow.appendChild(th);
  }
  thead.appendChild(hrow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  const rowCbs = [];
  files.forEach((file, idx) => {
    const tr = document.createElement('tr');
    const tdCb = document.createElement('td');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.onchange = () => {
      if (cb.checked) selectedIdx.add(idx); else selectedIdx.delete(idx);
      allCb.checked = selectedIdx.size === files.length;
      updateAdoptBtn();
    };
    rowCbs.push(cb);
    tdCb.appendChild(cb);
    tr.appendChild(tdCb);

    const tdName = document.createElement('td');
    tdName.style.fontFamily = 'var(--font-mono)';
    tdName.textContent = file.name;
    tr.appendChild(tdName);

    const tdCat = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = 'geo-cat-badge';
    badge.textContent = file.category || 'GEO 文件';
    tdCat.appendChild(badge);
    tr.appendChild(tdCat);

    const tdSize = document.createElement('td');
    tdSize.textContent = file.size > 0 ? formatBytes(file.size) : '动态生成 / 未知';
    tr.appendChild(tdSize);
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);

  const actionRow = document.createElement('div');
  actionRow.style.cssText = 'display:flex;align-items:center;gap:0.65rem;flex-wrap:wrap;margin-top:0.7rem;';
  const adoptBtn = document.createElement('button');
  adoptBtn.type = 'button';
  adoptBtn.className = 'btn btn-primary btn-sm';
  const updateAdoptBtn = () => {
    adoptBtn.textContent = `加入待下载队列 (${selectedIdx.size}/${files.length})`;
    adoptBtn.disabled = selectedIdx.size === 0;
  };
  allCb.onchange = () => {
    selectedIdx.clear();
    rowCbs.forEach((cb, i) => { cb.checked = allCb.checked; if (allCb.checked) selectedIdx.add(i); });
    updateAdoptBtn();
  };
  adoptBtn.onclick = () => {
    const chosen = files.filter((_, idx) => selectedIdx.has(idx));
    if (chosen.length) setProjectQueue(chosen);
  };
  updateAdoptBtn();
  actionRow.appendChild(adoptBtn);

  host.appendChild(table);
  host.appendChild(actionRow);
}

function recomputeProjectWinner(fmt = effectiveLiteFormatMode()) {
  const first = window.bioProjectRuns?.[0];
  if (!first) return null;
  const cols = visibleBioProjectSources(fmt);
  const cncb = cols.find(s => s.id === 'cncb');
  const cncbHit = cncb && sourceResultsMap(cncb, fmt).get(first);
  if (cncbHit?.state === 'available' && cncbHit.files?.length) return cncb;
  return cols.filter(s => {
    const row = sourceResultsMap(s, fmt).get(first);
    return row?.state === 'available' && row.files?.length && Number.isFinite(row.latencyMs);
  }).sort((a, b) => sourceResultsMap(a, fmt).get(first).latencyMs - sourceResultsMap(b, fmt).get(first).latencyMs)[0] || null;
}
function fastestProjectSource() {
  return recomputeProjectWinner();
}
async function queryBioProject(selectedProject, mode = 'files') {
  const input = document.getElementById('bioProjectInput');
  const result = document.getElementById('bioProjectResult');
  const runsInput = document.getElementById('bioProjectRunsInput');
  const project = String(selectedProject || input?.value || '').trim().toUpperCase();
  const queryMode = mode === 'project' ? 'project' : 'files';
  if (!project) { showToast('请输入项目或测序编号', 'error'); return; }
  const choices = document.getElementById('bioProjectChoices');
  choices?.replaceChildren();
  const checkId = beginProjectCheck();
  const generation = ++bioProjectGeneration;
  geoUnifiedActive = false;
  bioProjectKind = 'runs';
  bioProjectLastScope = '';
  bioProjectBusy = true; bioProjectSourceRows = []; window.bioProjectRuns = [];
  hraProject = null; projectWinner = null; projectPage = 0; selectedProjectKeys = new Set();
  renderBioProjectSources();
  if (runsInput) { runsInput.value = ''; runsInput.style.display = 'none'; }
  const isHra = /^(?:HRA|HRR)\d+$/.test(project);
  const isGeo = /^(?:GSE|GPL|GSM)\d+$/.test(project);
  result.textContent = isHra
    ? `正在查询 ${project} 的公开状态与文件清单…`
    : isGeo
      ? `正在查询 GEO ${project} 的可下载文件与关联信息…`
      : queryMode === 'project'
        ? `正在反查 ${project} 所属项目的全部编号…`
        : `正在解析 ${project} 的编号清单…`;
  try {
    const response = await window.api.queryBioProject(project, checkId, queryMode);
    if (generation !== bioProjectGeneration) return;
    if (response.kind === 'geo') {
      renderGeoUnifiedResults(response, result, choices, generation);
      showOfficialPageLink(`https://www.ncbi.nlm.nih.gov/geo/query/acc.cgi?acc=${encodeURIComponent(response.accession || project)}`, choices, generation, '官方数据页');
      return;
    }
    if (response.kind === 'hra') {
      bioProjectKind = 'hra';
      showHraProject(response, result, choices, generation);
      renderBioProjectSources();
      await new Promise(resolve => setTimeout(resolve, 0));
      if (generation !== bioProjectGeneration || !hraProject?.keys.length) return;
      const project = hraProject, first = project.keys[0];
      await Promise.all(['https','ftp'].map(protocol => probeHraFile(project,first,protocol,generation,checkId)));
      if (generation !== bioProjectGeneration || project.blocked) return;
      project.recommended = ['https','ftp'].filter(protocol => project.results[protocol].get(first)?.state === 'available')
        .sort((a,b) => (project.results[a].get(first).responseMs ?? Infinity) - (project.results[b].get(first).responseMs ?? Infinity))[0];
      return;
    }
    if (response.requiresSelection) {
      result.textContent = `${project} 关联多个 BioProject，请选择一个项目。`;
      for (const candidate of response.projects) {
        const button = document.createElement('button'); button.className = 'btn btn-secondary';
        button.textContent = candidate; button.onclick = () => generation === bioProjectGeneration && queryBioProject(candidate, queryMode);
        choices.appendChild(button);
      }
      return;
    }
    const scope = response.kind === 'study' ? `${project}（${response.projects.join('、')}）` : response.project || project;
    bioProjectKind = response.kind === 'cra' ? 'cra' : 'runs';
    bioProjectLastScope = scope;
    const officialLink = response.officialUrl || `https://www.ebi.ac.uk/ena/browser/view/${encodeURIComponent(response.project || project)}`;
    showOfficialPageLink(officialLink, choices, generation, '官方数据页');
    window.bioProjectRuns = BioDownloadSources.applyRuns(runsInput, response.runs);
    selectedProjectKeys = new Set(window.bioProjectRuns);
    bioProjectSourceRows = makeBioProjectSourceRows(bioProjectSources);
    const fmt = effectiveLiteFormatMode();
    const visibleCols = visibleBioProjectSources(fmt);
    result.textContent = `${scope}${queryMode === 'project' ? '（已按项目展开）' : ''} · ${window.bioProjectRuns.length} 个编号，正在实测首行来源（${visibleCols.map(s => s.label).join(' / ')}）。`;
    renderBioProjectSources(); // Render all IDs before any source request/await.
    // Yield a frame so even immediately resolved source calls cannot hide the initial table.
    await new Promise(resolve => setTimeout(resolve, 0));
    if (generation !== bioProjectGeneration || !window.bioProjectRuns.length) return;
    const run = window.bioProjectRuns[0];
    await Promise.all(visibleCols.map(async source => {
      let checked;
      try {
        const results = await window.api.checkProjectSource([run], source.id, checkId, fmt);
        checked = results.find(row => row.run === run) || {run, state:'error'};
      } catch (error) { checked = {run, state:'error', error:error.message}; }
      if (generation !== bioProjectGeneration) return;
      sourceResultsMap(source, fmt).set(run, checked);
      projectWinner = recomputeProjectWinner(fmt);
      renderBioProjectSources();
    }));
    if (generation !== bioProjectGeneration) return;
    projectWinner = recomputeProjectWinner(fmt);
    result.textContent = projectWinner ? `${scope} · 推荐 ${projectWinner.label}（首行响应）；点击列底「全部校验」才检查其他 Run。` : `${scope} · 当前格式首行暂未发现可用源，可切换格式或手动校验各列。`;
  } catch (error) {
    if (generation !== bioProjectGeneration) return;
    result.textContent = `${project} 查询失败，原待下载队列未变。${error.message || error}`;
    if (isHra) showHraProjectLink({ accession:project }, choices, generation);
  } finally {
    if (generation === bioProjectGeneration) { bioProjectBusy = false; renderBioProjectSources(); }
  }
}
async function checkBioProjectCell(run, sourceId) {
  if (bioProjectBusy) return;
  const source = bioProjectSourceRows.find(s => s.id === sourceId);
  if (!source || source.busy) return;
  const fmt = effectiveLiteFormatMode();
  const resultsMap = sourceResultsMap(source, fmt);
  if (resultsMap.get(run)?.state === 'checking') return;
  const generation = bioProjectGeneration;
  const checkId = beginProjectCheck();
  bioProjectBusy = true;
  resultsMap.set(run, { run, state: 'checking' });
  renderBioProjectSources();
  let checked;
  try {
    const results = await window.api.checkProjectSource([run], source.id, checkId, fmt, true);
    checked = results.find(row => row.run === run) || { run, state: 'error', error: '来源未返回核验结果' };
  } catch (error) {
    checked = { run, state: 'error', error: error.message };
  } finally {
    if (generation === bioProjectGeneration) bioProjectBusy = false;
  }
  if (generation !== bioProjectGeneration) return;
  resultsMap.set(run, checked);
  projectWinner = recomputeProjectWinner(fmt);
  renderBioProjectSources();
}
async function checkBioProjectColumn(id, selectedRuns) {
  if (bioProjectBusy) return;
  const source = bioProjectSourceRows.find(s => s.id === id);
  if (!source) return;
  const fmt = effectiveLiteFormatMode();
  const resultsMap = sourceResultsMap(source, fmt);
  const checkId = beginProjectCheck();
  const generation = bioProjectGeneration, runs = selectedRuns || window.bioProjectRuns.filter(run => { const s = resultsMap.get(run)?.state; return !s || s === 'checking'; });
  if (!runs.length) return;
  bioProjectBusy = true;
  try { await runProjectColumn(source, runs, generation, checkId, fmt); }
  finally { if (generation === bioProjectGeneration) { bioProjectBusy = false; renderBioProjectSources(); } }
}
let renderBioProjectSourcesRaf = 0;
function scheduleRenderBioProjectSources() {
  if (typeof requestAnimationFrame !== 'function') {
    renderBioProjectSources();
    return;
  }
  if (renderBioProjectSourcesRaf) return;
  renderBioProjectSourcesRaf = requestAnimationFrame(() => {
    renderBioProjectSourcesRaf = 0;
    renderBioProjectSources();
  });
}

async function runProjectColumn(source, runs, generation, checkId, fmt = effectiveLiteFormatMode()) {
  const resultsMap = sourceResultsMap(source, fmt);
  source.busy = true; source.done = window.bioProjectRuns.length - runs.length;
  for (const run of runs) resultsMap.delete(run);
  renderBioProjectSources();
  const workerCount = source.id === 'cncb' ? 3 : 12;
  try {
    // High-concurrency workers report independent Run results within each batch.
    for (let offset = 0; offset < runs.length; offset += 100) {
      const batch = runs.slice(offset, offset + 100); let next = 0;
      await Promise.all(Array.from({ length: Math.min(workerCount, batch.length) }, async () => {
        while (next < batch.length && generation === bioProjectGeneration) {
          const run = batch[next++]; let checked;
          try {
            const results = await window.api.checkProjectSource([run], source.id, checkId, fmt);
            checked = results.find(r => r.run === run) || { run, state: 'error', error: '来源未返回该 Run 核验结果' };
          } catch (error) { checked = { run, state: 'error', error: error.message }; }
          if (generation !== bioProjectGeneration) return;
          resultsMap.set(run, checked); source.done++;
          scheduleRenderBioProjectSources();
        }
      }));
      if (generation !== bioProjectGeneration) return;
    }
  } finally {
    if (generation === bioProjectGeneration) { source.busy = false; renderBioProjectSources(); }
  }
}
function adoptBioProjectRuns(id, generation = bioProjectGeneration) {
  if (generation !== bioProjectGeneration) return;
  const source = bioProjectSourceRows.find(s => s.id === id);
  if (!source || source.busy) return;
  const fmt = effectiveLiteFormatMode();
  const resultsMap = sourceResultsMap(source, fmt);
  const verified = window.bioProjectRuns.filter(run => selectedProjectKeys.has(run)).map(run => resultsMap.get(run)).filter(r => r?.state === 'available');
  const files = verified.flatMap(r => r.files).filter(file => {
    if (file.source !== id) return false;
    if (bioProjectKind === 'cra') return file.format === 'fastq';
    if (fmt === 'sra') return file.format === 'sra';
    if (fmt === 'fastq') return file.format === 'fastq';
    return id === 'cncb' ? ['fastq', 'sra'].includes(file.format) : file.format === (id === 'ena' ? 'fastq' : 'sra');
  });
  if (!files.length) return;
  setProjectQueue(files);

}
// Identity describes the original remote file, never its editable local name.
// A Run plus original filename can bind mirrors; arbitrary links require the exact
// URL (including query) so unrelated same-name objects are never silently merged.
function queueFileIdentity(file) {
  if (file.queueIdentity) return file.queueIdentity;
  const name = String(file.name || '');
  const format = String(file.format || (/\.(?:fastq|fq)(?:\.gz)?$/i.test(name) ? 'fastq' : /\.sra$/i.test(name) ? 'sra' : 'file')).toLowerCase();
  return JSON.stringify([file.run ? ['run', String(file.run).toUpperCase(), file.hraAccession || ''] : ['url', file.url || '', file.folder || ''], name, format]);
}
function appendQueueFiles(files, type = currentDownloadType) {
  const queue = type === currentDownloadType ? currentQueue : (tabStates[type]?.queue || []);
  const identities = new Map(queue.map(file => [queueFileIdentity(file), file]));
  const result = { added:0, duplicate:0, sourceConflict:0 };
  for (const file of files) {
    const identity = queueFileIdentity(file), existing = identities.get(identity);
    if (existing) {
      if (existing.url !== file.url || existing.source !== file.source || existing.transport !== file.transport) result.sourceConflict++;
      else result.duplicate++;
      continue;
    }
    const entry = { ...file, queueIdentity:identity, originalIndex:allocateTransferId() };
    queue.push(entry); identities.set(identity, entry); result.added++;
  }
  if (!tabStates[type]) tabStates[type] = { queue:[] };
  tabStates[type].queue = queue;
  return result;
}
function queueAppendMessage(result) {
  return `新增 ${result.added} 个文件${result.duplicate ? `，${result.duplicate} 个已在队列` : ''}${result.sourceConflict ? `；${result.sourceConflict} 个同文件保留原来源/协议。需换源请先在原队列移除，再加入` : ''}。原有改名和勾选不变；请在队列中选择并开始下载。`;
}
function setProjectQueue(files) {
  const result = appendQueueFiles(files);
  renderQueue();
  showToast(queueAppendMessage(result), result.sourceConflict ? 'info' : 'success');
  return result;
}

// BioSample 查询: SAMN → SRA run 列表, 填入 SRA 输入框并核验大小
async function queryBioSample() {
  const biosample = prompt('请输入 BioSample 编号 (如 SAMN03174610):');
  if (!biosample || !biosample.trim()) return;
  const resultEl = document.getElementById('biosampleResult');
  if (resultEl) { resultEl.style.display = 'block'; resultEl.textContent = '正在查询 ' + biosample.trim() + ' 的 SRA run...'; }
  try {
    const res = await window.api.queryBioSample(biosample.trim());
    const sraInput = document.getElementById('accInput-sra_raw');
    if (!sraInput) return;
    // 填入输入框(追加, 保留已有编号), 用换行分隔
    const existing = sraInput.value.trim().split(/[\s\n,;]+/).filter(Boolean);
    const merged = [...new Set([...existing, ...res.runs])];
    sraInput.value = merged.join('\n');
    if (resultEl) resultEl.textContent = `✅ 已添加 ${res.count} 个 SRA run (${res.biosample})，正在核验大小...`;
    // 自动触发核验显示总大小
    await checkSizes();
    if (resultEl) resultEl.textContent = `✅ ${res.biosample} 已解析 ${res.count} 个 SRA run 并加入输入框。如需删除部分编号，可直接在输入框编辑。`;
    showToast(`已添加 ${res.count} 个 SRA run`, 'success');
  } catch (e) {
    if (resultEl) resultEl.textContent = '❌ 查询失败: ' + e.message;
    showToast('BioSample 查询失败: ' + e.message, 'error');
  }
}

async function checkSizes() {
  const queryType = currentDownloadType;
  const input = document.getElementById('accInput-' + queryType);
  if (input && window.BioDownloadSources) input.value = BioDownloadSources.normalizeList(currentDownloadType, input.value).join('\n');
  const inputVal = input?.value.trim() || '';
  if (!inputVal) {
    showToast('请输入有效的原始编号或下载链接', 'error');
    return;
  }

  const checkBtn = document.getElementById('checkSizeBtn');
  const state = tabStates[queryType] ||= { queue:[] };
  const generation = (state.queryGeneration || 0) + 1;
  state.queryGeneration = generation;
  state.checkSizeBtnDisabled = true;
  const ownsQuery = () => tabStates[queryType]?.queryGeneration === generation;
  checkBtn.disabled = true;
  checkBtn.innerText = '正在检查来源和大小...';
  
  try {

    const selectedSource = currentDownloadType === 'sra_raw' ? document.getElementById('sraSourceChoice')?.value || undefined : currentDownloadType === 'ebi_raw' ? document.getElementById('ebiSourceChoice')?.value || 'ena' : undefined;
    const allFiles = await window.api.checkSize(queryType, inputVal, selectedSource);
    if (!ownsQuery()) return;
    const blockedLinks = allFiles.filter((f) => f.blocked);
    const files = allFiles.filter((f) => !f.blocked);
    const merged = appendQueueFiles(files, queryType);
    if (queryType === currentDownloadType) renderQueue();
    else updateQueueSummary();
    if (files.length) showToast(queueAppendMessage(merged), merged.sourceConflict ? 'info' : 'success');
    else if (blockedLinks.length === 0) showToast('未发现对应数据文件，原待下载队列未变，请核对输入', 'error');
    if (blockedLinks.length) {
      showSessionLinkModal(blockedLinks.map((b) => b.url));
    }
  } catch (err) {
    if (ownsQuery()) showToast('查询失败，原待下载队列未变：' + err.message, 'error');
  } finally {
    if (ownsQuery()) {
      tabStates[queryType].checkSizeBtnDisabled = false;
      if (queryType === currentDownloadType) {
        checkBtn.disabled = false;
        checkBtn.innerText = '检验下载大小';
      }
    }
  }
}

let queuePage = 1;
const externalStagingPromptByVol = new Map();
let externalStagingModalChain = Promise.resolve();
const sessionDirectExternalVolumes = new Set();

function stagingCandidateWarnText(info) {
  if (!info) return '';
  if (info.sameVolumeAs === true) return '提醒：所选中转目录与目标下载目录位于同一磁盘，无法起到跨盘缓冲提速作用，建议改选本机内置 SSD/硬盘目录。';
  if (info.isExternal === true) return '提醒：所选中转目录本身也位于外置/移动磁盘，建议改选本机内置硬盘或 SSD 目录。';
  const free = Number(info.freeBytes);
  if (Number.isFinite(free) && free > 0 && free < 10 * 1024 ** 3) {
    return `提醒：所选中转目录剩余空间仅约 ${formatBytes(free)}，下载大体积测序数据时可能空间不足。`;
  }
  return '';
}

function renderDismissedStagingSummary(dismissedList) {
  const list = Array.isArray(dismissedList) ? dismissedList : [];
  const wrap = document.getElementById('settingsStagingResetWrap');
  const info = document.getElementById('settingsStagingDismissedInfo');
  if (wrap) wrap.hidden = list.length === 0;
  if (info) info.textContent = list.length ? `已忽略 ${list.length} 个外置磁盘的中转站提醒` : '';
}

async function refreshLiteStagingHint(stagingDir) {
  const hint = document.getElementById('settingsStagingHint');
  if (!hint) return;
  const clean = String(stagingDir || '').trim();
  if (!clean || !window.api?.inspectStorageLocation) {
    hint.hidden = true;
    hint.textContent = '';
    return;
  }
  try {
    const info = await window.api.inspectStorageLocation(clean, defaultDir || null);
    const msg = stagingCandidateWarnText(info);
    hint.hidden = !msg;
    hint.textContent = msg;
  } catch (_) {
    hint.hidden = true;
    hint.textContent = '';
  }
}

async function resetDismissedStagingVolumes() {
  try {
    sessionDirectExternalVolumes.clear();
    await window.api.saveSettings({ dismissedStagingVolumes: [] });
    renderDismissedStagingSummary([]);
    showToast('已恢复所有外置硬盘的中转站自动提醒', 'success');
  } catch (err) {
    showToast('恢复提醒失败: ' + (err?.message || err), 'error');
  }
}

async function maybePromptExternalStaging(targetDir, { beforeDownload = false } = {}) {
  const cleanDir = String(targetDir || '').trim();
  if (!cleanDir || !window.api?.inspectStorageLocation || !window.api?.getSettings) return { action: 'direct' };
  const modal = document.getElementById('externalStagingModal');
  if (!modal) return { action: 'direct' };
  let settings = {};
  try { settings = await window.api.getSettings() || {}; } catch (_) {}
  if (settings.stagingEnabled) return { action: 'already-enabled' };
  let inspection = null;
  try { inspection = await window.api.inspectStorageLocation(cleanDir, null); } catch (_) {}
  if (!inspection || inspection.isExternal !== true) return { action: 'direct' };
  const volKey = String(inspection.volumeKey || cleanDir).trim();
  const volNorm = volKey.toLowerCase();
  const dismissed = Array.isArray(settings.dismissedStagingVolumes) ? settings.dismissedStagingVolumes : [];
  if (dismissed.some(v => String(v || '').trim().toLowerCase() === volNorm)) return { action: 'direct' };
  if (beforeDownload && sessionDirectExternalVolumes.has(volNorm)) return { action: 'direct' };
  if (externalStagingPromptByVol.has(volNorm)) return externalStagingPromptByVol.get(volNorm);

  const runPrompt = externalStagingModalChain.catch(() => {}).then(async () => {
    let latestSettings = settings;
    try { latestSettings = await window.api.getSettings() || settings; } catch (_) {}
    if (latestSettings.stagingEnabled) return { action: 'already-enabled' };
    const latestDismissed = Array.isArray(latestSettings.dismissedStagingVolumes) ? latestSettings.dismissedStagingVolumes : [];
    if (latestDismissed.some(v => String(v || '').trim().toLowerCase() === volNorm)) return { action: 'direct' };
    settings = latestSettings;
    const devBox = document.getElementById('externalStagingDeviceBox');
    const dirInput = document.getElementById('externalStagingDirInput');
    const warnEl = document.getElementById('externalStagingWarn');
    const dontAsk = document.getElementById('externalStagingDontAsk');
    const dontAskLabel = document.getElementById('externalStagingDontAskLabel');
    const pickBtn = document.getElementById('externalStagingPickBtn');
    const enableBtn = document.getElementById('externalStagingEnableBtn');
    const directBtn = document.getElementById('externalStagingDirectBtn');
    const closeBtn = document.getElementById('externalStagingCloseBtn');

    const title = inspection.volumeLabel || inspection.volumeKey || cleanDir;
    const tags = [];
    if (inspection.reason) tags.push(inspection.reason);
    else if (inspection.busType) tags.push(`${inspection.busType} 外置存储`);
    if (Number.isFinite(Number(inspection.freeBytes)) && Number(inspection.freeBytes) >= 0) {
      tags.push(`剩余空间约 ${formatBytes(Number(inspection.freeBytes))}`);
    }
    if (devBox) {
      devBox.innerHTML = `<b>${escapeHtml(title)}</b><br><span style="color:var(--text-muted);">${escapeHtml(tags.join(' · ') || '已检测到外置/可移动存储设备')}</span><br><span style="font-size:0.76rem;color:var(--text-muted);word-break:break-all;">目标目录：${escapeHtml(cleanDir)}</span>`;
    }
    let pickedDir = String(settings.stagingDir || '').trim();
    if (dirInput) dirInput.value = pickedDir;
    if (dontAsk) dontAsk.checked = false;
    if (dontAskLabel) dontAskLabel.textContent = `以后对此磁盘（${title}）不再提醒`;

    const refreshModalUi = async () => {
      if (enableBtn) {
        enableBtn.textContent = pickedDir
          ? (beforeDownload ? '开启中转并开始下载' : '开启中转站')
          : '选择本机目录并开启中转';
      }
      if (!pickedDir) {
        if (warnEl) { warnEl.hidden = true; warnEl.textContent = ''; }
        return;
      }
      try {
        const cand = await window.api.inspectStorageLocation(pickedDir, cleanDir);
        const msg = stagingCandidateWarnText(cand);
        if (warnEl) { warnEl.hidden = !msg; warnEl.textContent = msg; }
      } catch (_) {
        if (warnEl) { warnEl.hidden = true; warnEl.textContent = ''; }
      }
    };
    await refreshModalUi();

    const pickStaging = async () => {
      try {
        const chosen = await window.api.selectDirectory();
        if (chosen && String(chosen).trim()) {
          pickedDir = String(chosen).trim();
          if (dirInput) dirInput.value = pickedDir;
          await refreshModalUi();
          return pickedDir;
        }
      } catch (err) {
        showToast('选择中转目录失败: ' + (err?.message || err), 'error');
      }
      return '';
    };

    return await new Promise(resolve => {
      let settled = false;
      const done = result => {
        if (settled) return;
        settled = true;
        pickBtn?.removeEventListener('click', onPick);
        enableBtn?.removeEventListener('click', onEnable);
        directBtn?.removeEventListener('click', onDirect);
        closeBtn?.removeEventListener('click', onDirect);
        modal.style.display = 'none';
        resolve(result);
      };
      const onPick = () => { void pickStaging(); };
      const onEnable = async () => {
        if (!pickedDir) {
          const chosen = await pickStaging();
          if (!chosen) return;
        }
        try {
          await window.api.saveSettings({ stagingEnabled: true, stagingDir: pickedDir });
          const stToggle = document.getElementById('settingsStagingToggle');
          const stOpts = document.getElementById('stagingOptions');
          const stPath = document.getElementById('settingsStagingDir');
          if (stToggle) stToggle.checked = true;
          if (stOpts) stOpts.hidden = false;
          if (stPath) stPath.value = pickedDir;
          void refreshLiteStagingHint(pickedDir);
          showToast('已开启本机中转站，下载将并发暂存本机并单流顺序搬运至外置硬盘', 'success');
          done({ action: 'enabled', stagingDir: pickedDir });
        } catch (err) {
          showToast('保存中转目录失败: ' + (err?.message || err), 'error');
        }
      };
      const onDirect = async () => {
        sessionDirectExternalVolumes.add(volNorm);
        if (dontAsk?.checked && volKey) {
          const nextDismissed = dismissed.some(v => String(v || '').trim().toLowerCase() === volNorm)
            ? dismissed
            : [...dismissed, volKey].slice(-64);
          try {
            await window.api.saveSettings({ dismissedStagingVolumes: nextDismissed });
            renderDismissedStagingSummary(nextDismissed);
          } catch (_) {}
        }
        done({ action: 'direct' });
      };
      pickBtn?.addEventListener('click', onPick);
      enableBtn?.addEventListener('click', onEnable);
      directBtn?.addEventListener('click', onDirect);
      closeBtn?.addEventListener('click', onDirect);
      modal.style.display = 'flex';
    });
  }).finally(() => {
    externalStagingPromptByVol.delete(volNorm);
  });

  externalStagingPromptByVol.set(volNorm, runPrompt);
  externalStagingModalChain = runPrompt.catch(() => {});
  return runPrompt;
}

async function saveStagingSettings() {
  const enabled=document.getElementById('settingsStagingToggle').checked;
  const dir=document.getElementById('settingsStagingDir').value.trim();
  document.getElementById('stagingOptions').hidden=!enabled;
  await window.api.saveSettings({stagingEnabled:enabled,stagingDir:dir});
  void refreshLiteStagingHint(enabled ? dir : '');
}
async function chooseStagingDir() {
  const dir=await window.api.selectDirectory();if(!dir)return;
  document.getElementById('settingsStagingDir').value=dir;await saveStagingSettings();
}
window.saveStagingSettings=saveStagingSettings;window.chooseStagingDir=chooseStagingDir;window.resetDismissedStagingVolumes=resetDismissedStagingVolumes;window.maybePromptExternalStaging=maybePromptExternalStaging;
const queuePageSize = 8;
const queueExcluded = new WeakSet();
const queueStarted = new WeakSet();
function isQueuePending(file) {
  return !queueStarted.has(file);
}
function queueSizeText(files) {
  const known = files.reduce((sum, file) => sum + (Number(file.size) > 0 ? Number(file.size) : 0), 0);
  const unknown = files.filter(file => !(Number(file.size) > 0)).length;
  return `${formatBytes(known)}${unknown ? ` + ${unknown} 个大小未知` : ''}`;
}
function pendingQueueGroups() {
  const groups = new Map(Object.entries(tabStates).map(([type, state]) => [type, state.queue || []]));
  groups.set(currentDownloadType, currentQueue);
  return Array.from(groups, ([type, queue]) => ({ type, files:queue.filter(isQueuePending) })).filter(group => group.files.length);
}
function markQueueStarted(file, transferId = file.originalIndex) {
  queueStarted.add(file);
  // Login admission uses a snapshot clone; bind only its original queue entry,
  // not a same-file entry in another source tab.
  const origins = new Set([currentQueue, ...Object.values(tabStates).map(state => state.queue || [])].flat());
  for (const origin of origins) {
    if (origin === file || (Number.isSafeInteger(file.originalIndex) && origin.originalIndex === file.originalIndex)) {
      queueStarted.add(origin); origin.originalIndex = transferId;
    }
  }
}
function updateQueueSummary() {
  const selected = currentQueue.filter(file => isQueuePending(file) && !queueExcluded.has(file));
  const button = document.getElementById('downloadBtn');
  if (button) {
    button.disabled = Boolean(typeof isSubmittingDownload !== 'undefined' && isSubmittingDownload) || !selected.length;
    button.innerText = `开始下载所选 ${selected.length} 个文件 · ${queueSizeText(selected)}`;
  }
  const total = document.getElementById('totalQueueSize');
  if (total) total.innerText = `已选 ${selected.length} / ${currentQueue.length} · ${queueSizeText(selected)}`;
  const summary = document.getElementById('pendingQueueSummary');
  if (!summary) return;
  const groups = pendingQueueGroups(), count = groups.reduce((n, group) => n + group.files.length, 0);
  const pendingBar = document.getElementById('pendingQueueBar');
  if (pendingBar) pendingBar.style.display = count > 0 ? 'flex' : 'none';
  summary.textContent = count ? `待开始 ${count} 个文件（尚未发起下载）` : '待开始 0 个文件';
  const actions = document.getElementById('pendingQueueActions');
  if (!actions) return;
  actions.replaceChildren();
  for (const group of groups) {
    const label = window.BioDownloadSources?.byId?.[group.type]?.label || ({bioproject:'项目查询',sra_raw:'SRA',ebi_raw:'EBI / ENA',links:'直链',geo_suppl:'GEO',zenodo:'Zenodo',huggingface:'Hugging Face',ftp:'FTP',sftp:'SFTP'})[group.type] || '文件';
    const action = document.createElement('button'); action.className = 'btn btn-secondary';
    action.textContent = `查看${label}队列（${group.files.length}）`;
    action.onclick = () => returnToPendingQueue(group.type);
    actions.appendChild(action);
  }
}
function returnToPendingQueue(type) {
  if (type !== currentDownloadType) {
    const button = document.querySelector(`[data-type="${type}"]`);
    switchDownloadType(button, type);
    if (currentDownloadType !== type) return;
  }
  switchTab('download-hub');
  const queue = document.getElementById('queueList');
  queue?.scrollIntoView({ block:'start' }); queue?.focus({ preventScroll:true });
}
function changeQueuePage(page) {
  queuePage = Math.max(1, Math.min(Math.ceil(currentQueue.length / queuePageSize) || 1, Number(page) || 1));
  renderQueue();
  document.querySelector('#queueList [data-page-current]')?.focus();
}
function selectQueueItem(index, checked) {
  const file = currentQueue[index];
  if (!file) return;
  if (checked) queueExcluded.delete(file); else queueExcluded.add(file);
  const btn = document.getElementById(`btn-single-dl-${index}`);
  if (btn) btn.disabled = !checked;
  const counter = document.getElementById('queueSelectionCount');
  if (counter) counter.textContent = `已选 ${currentQueue.filter(item => isQueuePending(item) && !queueExcluded.has(item)).length} / ${currentQueue.length}`;
  updateQueueSummary();
}
function queueSelection(mode) {
  currentQueue.forEach((file, i) => {
    const checked = mode === 'invert' ? queueExcluded.has(file) : mode === 'all';
    if (checked) queueExcluded.delete(file); else queueExcluded.add(file);
  });
  renderQueue();
  document.querySelector(`#queueList [data-mode="${mode}"]`)?.focus();
}
window.changeQueuePage = changeQueuePage;
window.selectQueueItem = selectQueueItem;
window.queueSelection = queueSelection;
function renderQueue() {
  updateQueueSummary();
  const listEl = document.getElementById('queueList');
  listEl.innerHTML = '';

  if (currentQueue.length === 0) {
    listEl.innerHTML = `<div class="empty-state" id="emptyQueueState"><div class="empty-icon"><svg class="ui-icon ui-icon-lg" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg></div><p>${escapeHtml(getQueueEmptyHint())}</p></div>`;
    return;
  }

  const pages = Math.ceil(currentQueue.length / queuePageSize);
  queuePage = Math.min(queuePage, pages);
  const start = (queuePage - 1) * queuePageSize;
  const controls = document.createElement('div');
  controls.className = 'queue-actions';
  controls.innerHTML = `<div class="queue-tools"><button class="queue-btn" data-mode="all" onclick="queueSelection('all')">全选</button><button class="queue-btn" data-mode="none" onclick="queueSelection('none')">取消全选</button><button class="queue-btn" data-mode="invert" onclick="queueSelection('invert')">反选</button><span id="queueSelectionCount" aria-live="polite">已选 ${currentQueue.filter(f => isQueuePending(f) && !queueExcluded.has(f)).length} / ${currentQueue.length}</span></div>`;
  listEl.appendChild(controls);
  currentQueue.slice(start,start + queuePageSize).forEach((file, position) => {
    const index = start + position;
    const itemEl = document.createElement('div');
    itemEl.className = 'queue-item';
    itemEl.id = `queue-item-${index}`;
    
    const sizeStr = file.size > 0 ? formatBytes(file.size) : '未知大小';
    const folderStr = file.folder ? `<span style="background:var(--surface-subtle);padding:2px 6px;border-radius:4px;font-size:0.75rem;">目录: ${escapeHtml(file.folder)}</span>` : '';

    const threadHint = connectionText(activeDownloads.find(item => item.originalIndex === file.originalIndex) || file);

    itemEl.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <input type="checkbox" aria-label="选择下载项目" ${isQueuePending(file) ? (queueExcluded.has(file)?'':'checked') : 'disabled'} onchange="selectQueueItem(${index},this.checked)">
        <div class="item-meta" style="flex-grow:1;">
          ${index === editingIndex
            ? `<input id="rename-input-${index}" class="rename-input" style="font-size:0.95rem;padding:2px 6px;border-radius:4px;border:1px solid var(--primary);background:rgba(255,255,255,0.1);color:inherit;width:100%;" value="${escapeHtml(file.name)}" onkeydown="if(event.key==='Enter'){commitRename(${index});}else if(event.key==='Escape'){cancelRename();}" onblur="commitRename(${index})" />`
            : `<span class="item-name" title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span>`}
          <div class="item-info">
            ${folderStr}
            <span class="transfer-item-badge">${transferSourceLabel(file)}</span>
            <span>${sizeStr}</span>
            <span class="item-status status-pending" id="status-text-${index}">准备就绪</span>
            ${file.warning ? `<span style="color:var(--status-warning);font-size:0.7rem;flex-basis:100%;margin-top:2px;">⚠ ${escapeHtml(file.warning)}</span>` : ''}
          </div>
        </div>
        <div style="display:flex; gap:0.5rem; flex-shrink:0; align-items:center;">
          <button class="btn btn-secondary" style="font-size:0.75rem; padding: 2px 6px;" onclick="renameFile(${index})">改名</button>
          <button class="btn btn-secondary" style="font-size:0.75rem; padding: 2px 6px;" onclick="removeFromQueue(${index})">移除</button>
          <button class="btn btn-primary" id="btn-single-dl-${index}" ${!isQueuePending(file) || queueExcluded.has(file)?'disabled':''} style="font-size:0.75rem; padding: 2px 6px;" onclick="downloadSingle(${index})">${isQueuePending(file) ? '单项下载' : '已发起，请到传输列表'}</button>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:1rem;margin-top:0.25rem;">
        <div class="item-progress-bar" style="flex-grow:1;">
          <div class="item-progress-fill" id="progress-fill-${index}" style="width: 0%"></div>
        </div>
        <span id="progress-pct-${index}" style="font-size:0.8rem;width:35px;text-align:right;">0%</span>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:0.75rem;color:var(--text-muted);">
        <span id="speed-text-${index}">-</span>
        <span id="queue-connections-${index}">${threadHint}</span>
      </div>
    `;
    listEl.appendChild(itemEl);
  });
  const pager = document.createElement('nav');
  pager.className = 'queue-pager';
  pager.setAttribute('aria-label','文件队列分页');
  pager.innerHTML = `<button class="queue-btn" onclick="changeQueuePage(${queuePage-1})" ${queuePage===1?'disabled':''}>上一页</button><span tabindex="-1" data-page-current>第 ${queuePage} / ${pages} 页</span><button class="queue-btn" onclick="changeQueuePage(${queuePage+1})" ${queuePage===pages?'disabled':''}>下一页</button>`;
  listEl.appendChild(pager);
}

// ==========================================
// 【直连下载调度逻辑】
// ==========================================
async function startDownload(snapshot) {
  if (typeof isSubmittingDownload !== 'undefined' && isSubmittingDownload) return;
  if (!(snapshot?.dir || defaultDir)) return showToast('请先选择下载的保存目标路径', 'error');
  if (!(snapshot?.files || currentQueue).length) return showToast('请先检验链接，生成下载队列', 'warning');

  // Capture before any asynchronous connection work or navigation. Keep unique
  // transfer IDs so old pause/cancel flags cannot affect a new batch.
  const dir = snapshot?.dir || defaultDir;
  const selected = snapshot?.files || currentQueue.filter(file => typeof queueExcluded === 'undefined' || !queueExcluded.has(file));
  if (!selected.length) return showToast('请先勾选需要下载的文件', 'info');
  const queue = selected.filter(file => (typeof isQueuePending !== 'function' || isQueuePending(file)) && !activeDownloads.some(task =>
    task.targetDir === dir && (file.queueIdentity && task.queueIdentity
      ? task.queueIdentity === file.queueIdentity
      : task.name === file.name && task.format === file.format && (task.url === file.url ||
        (file.hraAccession && task.hraAccession === file.hraAccession && task.run === file.run)))));
  if (!queue.length) return showToast('这些文件已在传输列表，请在那里继续或恢复下载', 'info');

  if (!snapshot && window.liteTransferIntent) {
    const pending = queue.map(file => [file, { ...file }]);
    return window.liteTransferIntent.request(() => startDownload({ dir, files:pending.filter(([origin]) => !queueExcluded.has(origin) && (typeof isQueuePending !== 'function' || isQueuePending(origin))).map(([,f]) => f) }));
  }
  if (typeof maybePromptExternalStaging === 'function' && window.api?.inspectStorageLocation) {
    await maybePromptExternalStaging(dir, { beforeDownload: true });
  }
  if (typeof isSubmittingDownload !== 'undefined') isSubmittingDownload = true;
  if (typeof activeDownloadBatches === 'number') activeDownloadBatches++;
  isDownloading = typeof activeDownloadBatches === 'number' ? activeDownloadBatches > 0 : true;
  let batchSubmitted = false;
  const batch = [];
  let startupError = null, batchCancelled = false;
  const errorBox = document.getElementById('transferBatchError');
  if (errorBox) { errorBox.hidden = true; errorBox.textContent = ''; }
  try {
    for (const file of queue) {
      file.networkMode = 'direct';
      const transferId = allocateTransferId();
      if (typeof markQueueStarted === 'function') markQueueStarted(file, transferId);
      file.originalIndex = transferId;
      const task = { ...file, networkMode: 'direct', targetDir: dir, percentage: 0, status: 'waiting', speed: '直连排队中...' };
      batch.push(task);
    }
    activeDownloads.push(...batch);
    renderDownloadingList(); updateTransferCounts();
    if (typeof updateQueueSummary === 'function') updateQueueSummary();
    const cancelBtnEl = document.getElementById('cancelBtn');
    if (cancelBtnEl) cancelBtnEl.style.display = 'block';
    if (typeof isSubmittingDownload !== 'undefined') isSubmittingDownload = false;
    batchSubmitted = true;
    switchTab('transfers-tab'); switchTransferSubTab('downloading');
    showToast(`已加入 ${batch.length} 个任务，正在启动下载...`, 'info');
    const result = await window.api.startDownload(batch, dir, '');
    batchCancelled = Boolean(result?.cancelled);
    // Electron's invoke reply can arrive before queued status notifications.
    // Reconcile authoritative outcomes first; the handler is idempotent.
    for (const outcome of result?.outcomes || []) handleDownloadStatus(outcome);
    if (result && result.success === false) throw new Error(result.error || '批量任务未能启动');
    const ids = new Set(batch.map(file => file.originalIndex));
    const completed = completedDownloads.filter(item => ids.has(item.fileObj?.originalIndex));
    const failed = failedDownloads.filter(item => ids.has(item.originalIndex));
    const warnings = completed.filter(item => ['unavailable', 'mismatch'].includes(item.verification?.status)).length;
    if (!result?.cancelled) showToast(`本批下载结束：完成 ${completed.length} · 失败 ${failed.length}${warnings ? ' · MD5 待核对 ' + warnings : ''}`, failed.length || warnings ? 'warning' : 'info');
  } catch (error) {
    startupError = error;
    const message = '批量下载未能启动，任务已保留，可点击恢复重试：' + error.message;
    if (errorBox) { errorBox.textContent = message; errorBox.hidden = false; }
    showToast(message, 'error');
  } finally {
    if (!batchSubmitted && typeof isSubmittingDownload !== 'undefined') isSubmittingDownload = false;
    // Do not discard waiting tasks or overwrite a startup error with success.
    for (const task of batch) {
      if (activeDownloads.includes(task) && task.status === 'waiting') {
        if (batchCancelled) { activeDownloads = activeDownloads.filter(item => item !== task); continue; }
        task.status = 'paused'; task.speed = '';
        if (startupError) task.startupError = startupError.message;
      }
    }
    if (typeof activeDownloadBatches === 'number') {
      activeDownloadBatches = Math.max(0, activeDownloadBatches - 1);
      isDownloading = activeDownloadBatches > 0;
    } else {
      isDownloading = false;
    }
    renderDownloadingList(); updateTransferCounts();
    const cancelBtnEl = document.getElementById('cancelBtn');
    if (cancelBtnEl) cancelBtnEl.style.display = isDownloading ? 'block' : 'none';
    if (typeof updateQueueSummary === 'function') updateQueueSummary();
    else {
      const dlBtnEl = document.getElementById('downloadBtn');
      if (dlBtnEl) dlBtnEl.disabled = !currentQueue.length;
    }
  }
}

let desktopSubmission = null;
function desktopCommandStatus() {
  return { busy: isDownloading || desktopSubmission?.state === 'preparing', submission: desktopSubmission, active: activeDownloads.map(item => ({ id: item.originalIndex, name: item.name, status: item.status, speed: item.speed, percentage: item.percentage, savePath: item.savePath })), completed: completedDownloads.length, failed: failedDownloads.length };
}
function acceptDesktopCommand(request) {
  if (!['ebi','sra','geo','links'].includes(request.type) || typeof request.accession!=='string' || request.accession.length>12000 || typeof request.output!=='string' || !request.output.trim()) throw new Error('无效远程下载任务');
  if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(request.output)) throw new Error('请指定绝对保存路径');
  if (isDownloading || desktopSubmission?.state === 'preparing') throw new Error('GUI正在处理一批任务，请等待或先暂停');
  const id = 'cli-' + Date.now();
  desktopSubmission = { id, state: 'preparing', type: request.type, accession: request.accession, output: request.output };
  activeDownloadBatches++;
  isDownloading = activeDownloadBatches > 0;
  const batch = [];
  (async () => {
    try {
      const types = { ebi: 'ebi_raw', sra: 'sra_raw', geo: 'geo_suppl', links: 'links' };
      const files = await window.api.checkSize(types[request.type], request.accession);
      if (!files?.length) throw new Error('未解析到下载文件');
      for (const file of files) batch.push({ ...file, networkMode: 'direct', originalIndex: allocateTransferId(), targetDir: request.output, status: 'waiting', percentage: 0, speed: 'CLI提交 · 排队中' });
      activeDownloads.push(...batch);
      syncTransfersToStorage();
      renderDownloadingList();updateTransferCounts();switchTab('transfers-tab');switchTransferSubTab('downloading');
      desktopSubmission.state = 'downloading';
      const result = await window.api.startDownload(batch, request.output, '');
      for (const outcome of result?.outcomes || []) handleDownloadStatus(outcome);
      desktopSubmission.state = result?.cancelled ? 'cancelled' : 'finished';
    } catch (error) {
      desktopSubmission.state = 'failed';desktopSubmission.error = error.message;
      for (const task of batch) if (activeDownloads.includes(task) && task.status === 'waiting') { task.status = 'paused';task.startupError = error.message; }
      showToast('CLI提交失败：' + error.message, 'error');
    } finally {
      activeDownloadBatches = Math.max(0, activeDownloadBatches - 1);
      isDownloading = activeDownloadBatches > 0;
      syncTransfersToStorage();renderDownloadingList();updateTransferCounts();
    }
  })();
  return { accepted: true, id, message: '已交给GUI处理；用gui-status查询解析或下载结果' };
}

async function cancelDownload() {
  showToast('正在发送全局取消下载信号...');
  window.api.cancelAllDownloadsSignal();
}

// ==========================================
// 【通用提示与会话链接】
// ==========================================

// 通用信息弹窗
function showInfoModal(title, html) {
  const t = document.getElementById('infoModalTitle');
  const b = document.getElementById('infoModalBody');
  if (t) t.innerText = title;
  if (b) b.innerHTML = html;
  const m = document.getElementById('infoModal');
  if (m) m.style.display = 'flex';
}
function closeInfoModal() {
  const m = document.getElementById('infoModal');
  if (m) m.style.display = 'none';
}
// NCBI 会话型动态导出链接无法直接下载:弹窗说明原因 + Copy as cURL / accession 方法
function showSessionLinkModal(urls) {
  const list = (urls || []).map((u) => `<li style="margin:3px 0;word-break:break-all;"><code style="font-size:0.72rem;">${escapeHtml(u)}</code></li>`).join('');
  const html = `
    <p>以下链接是 <b>NCBI 动态导出链接</b>(<code>sviewer/viewer.cgi?...&query_key=...</code>),它们依赖您当前浏览器中的检索会话(Cookie)。本下载器没有该会话、也无法在本地转换,因此<b>无法直接下载</b>(服务器通常返回 400),故未加入下载队列。</p>
    <ul style="margin:0.4rem 0 0.4rem 1.2rem;">${list}</ul>
    <p style="margin-top:0.6rem;"><b>解决方法:</b></p>
    <ol style="margin:0 0 0 1.2rem; line-height:1.7;">
      <li><b>推荐(长期可用)</b>:在 NCBI 页面导出 Accession 编号(如 <code>NM_007482.3</code>),粘贴到本下载器下载;或用 EFetch 接口 <code>efetch.fcgi?db=nuccore&id=编号&rettype=gb&retmode=text</code>。</li>
      <li><b>临时(仅本次文件)</b>:浏览器按 <b>F12</b> → <b>Network</b> → 重新触发一次下载 → 找到 <code>viewer.cgi</code> 请求 → 右键 <b>Copy as cURL</b> → 粘贴到终端(命令行)运行,即可带上 Cookie 下载。</li>
    </ol>
    <p style="margin-top:0.5rem; color:var(--text-muted); font-size:0.78rem;">提示:方法二依赖会话有效期,不适合长期或批量任务。</p>
  `;
  showInfoModal('该链接无法直接下载', html);
}

// ---------- 粘贴 cURL 下载 ----------
let curlParsed = null;
let curlSaveDir = '';

function openCurlModal() {
  curlParsed = null;
  const ta = document.getElementById('curlInput'); if (ta) ta.value = '';
  const pv = document.getElementById('curlPreview'); if (pv) { pv.style.display = 'none'; pv.innerHTML = ''; }
  const st = document.getElementById('curlStatus'); if (st) { st.innerText = ''; st.style.color = 'var(--text-muted)'; }
  const pw = document.getElementById('curlProgressWrap'); if (pw) pw.style.display = 'none';
  const bar = document.getElementById('curlProgressBar'); if (bar) bar.style.width = '0%';
  const startBtn = document.getElementById('curlStartBtn'); if (startBtn) { startBtn.style.display = 'none'; startBtn.disabled = false; }
  const parseBtn = document.getElementById('curlParseBtn'); if (parseBtn) { parseBtn.style.display = ''; parseBtn.disabled = false; }
  curlSaveDir = defaultDir || '';
  const sd = document.getElementById('curlSaveDir'); if (sd) sd.value = curlSaveDir || '(未选择保存目录)';
  const m = document.getElementById('curlModal'); if (m) m.style.display = 'flex';
}
function closeCurlModal() {
  const m = document.getElementById('curlModal'); if (m) m.style.display = 'none';
}
async function chooseCurlSaveDir() {
  const dir = await window.api.selectDirectory();
  if (dir) { curlSaveDir = dir; const sd = document.getElementById('curlSaveDir'); if (sd) sd.value = dir; }
}
async function parseCurlInput() {
  const ta = document.getElementById('curlInput');
  const text = (ta && ta.value || '').trim();
  if (!text) { showToast('请先粘贴 cURL 命令', 'warning'); return; }
  const parseBtn = document.getElementById('curlParseBtn'); if (parseBtn) parseBtn.disabled = true;
  const res = await window.api.parseCurl(text);
  if (parseBtn) parseBtn.disabled = false;
  if (!res || !res.success) { showToast('解析失败: ' + (res && res.error || '格式不正确'), 'error'); return; }
  curlParsed = res.parsed;
  const pv = document.getElementById('curlPreview');
  if (pv) {
    pv.style.display = 'block';
    pv.innerHTML = `<b>${escapeHtml(res.preview.method)}</b> ${escapeHtml(res.preview.url)}<br>`
      + `请求头 ${res.preview.headerCount} 个 · Cookie ${res.preview.hasCookie ? '✅ 已包含(带会话)' : '❌ 无(可能下载失败)'}`
      + (res.preview.hasData ? ' · 含请求体' : '');
  }
  const startBtn = document.getElementById('curlStartBtn'); if (startBtn) startBtn.style.display = '';
}
async function startCurlDownload() {
  if (!curlParsed) { showToast('请先解析 cURL', 'warning'); return; }
  if (!curlSaveDir) { showToast('请选择保存目录', 'warning'); return; }
  const startBtn = document.getElementById('curlStartBtn'); if (startBtn) startBtn.disabled = true;
  const parseBtn = document.getElementById('curlParseBtn'); if (parseBtn) parseBtn.disabled = true;
  const pw = document.getElementById('curlProgressWrap'); if (pw) pw.style.display = 'block';
  const bar = document.getElementById('curlProgressBar'); if (bar) bar.style.width = '0%';
  const st = document.getElementById('curlStatus'); if (st) { st.innerText = '正在连接…'; st.style.color = 'var(--text-muted)'; }

  window.api.onCurlProgress((d) => {
    if (d.status === 'progress') {
      if (bar) bar.style.width = (d.percentage != null ? d.percentage : 0) + '%';
      if (st) st.innerText = (d.speed || '');
    } else if (d.status === 'completed') {
      if (bar) bar.style.width = '100%';
      const safePath = (d.savePath || '').replace(/'/g, "\\'").replace(/"/g, '&quot;');
      if (st) { st.style.color = d.warn ? 'var(--status-warning)' : 'var(--status-success)'; st.innerHTML = `✅ 下载完成: ${escapeHtml(d.name || '')}　<a href="#" onclick="window.api.openDownloadsFolder('${safePath}');return false;" style="color:var(--primary-color);">在文件夹中显示</a>${d.warn ? '<br><span style="color:var(--status-warning);">' + escapeHtml(d.warn) + '</span>' : ''}`; }
      if (parseBtn) parseBtn.disabled = false;
      showToast('cURL 下载完成', 'success');
    } else if (d.status === 'failed') {
      if (st) { st.style.color = 'var(--status-error)'; st.innerText = '❌ ' + (d.message || '下载失败'); }
      if (startBtn) startBtn.disabled = false;
      if (parseBtn) parseBtn.disabled = false;
      showToast('cURL 下载失败: ' + (d.message || ''), 'error');
    }
  });

  try {
    await window.api.downloadCurl({ parsed: curlParsed, saveDir: curlSaveDir });
  } catch (e) {
    if (st) { st.style.color = 'var(--status-error)'; st.innerText = '❌ ' + e.message; }
    if (startBtn) startBtn.disabled = false;
    if (parseBtn) parseBtn.disabled = false;
  }
}


// ==========================================
// 【系统设置管理】
// ==========================================
async function openOfficialExternalLink(url) {
  try {
    if (window.api?.openExternalUrl) {
      const res = await window.api.openExternalUrl(url);
      if (res && res.success === false) throw new Error(res.message || '链接无效');
    } else {
      window.open(url, '_blank', 'noopener');
    }
  } catch (err) {
    showToast('打开外部链接失败: ' + (err?.message || err), 'error');
  }
}
window.openOfficialExternalLink = openOfficialExternalLink;

async function clearSettings() {
  if (confirm('确定要重置本地所有配置并退出当前登录账号吗？传输记录、断点和已下载文件将保留。应用将在操作后关闭。')) {
    try { await window.api.liteIdentityLogout?.(); } catch (_) {}
    try {
      localStorage.removeItem('lite.updater.v2.stable');
      localStorage.removeItem('lite.updater.v2.advanced');
      localStorage.removeItem('lite.stable.updater.v1');
    } catch (_) {}
    await window.api.saveSettings({
      defaultDir: null,
      maxConcurrent: 5,
      lowPowerMode: false,
      deepIntegrityCheck: false,
      stagingEnabled: false,
      stagingDir: '',
      dismissedStagingVolumes: [],
      loggingEnabled: false,
      curlRangeSegments: 'auto',
      axelPath: '',
      aria2Path: '',
      curlPath: ''
    });
    alert('本地配置已全部重置并已退出登录，应用即将退出。请手动重新运行程序。');
    window.close();
  }
}

// ==========================================
// 【队列文件编辑】
// ==========================================

// 队列文件重命名(行内编辑,替代在 Electron 中不可靠的 window.prompt)
function renameFile(index) {
  if (!currentQueue[index]) return;
  editingIndex = index;
  renderQueue();
  const input = document.getElementById(`rename-input-${index}`);
  if (input) {
    input.focus();
    // 默认选中不含扩展名的主名部分,方便直接改写
    const dot = input.value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  }
}

// 确认改名
function commitRename(index) {
  if (editingIndex !== index) return; // 防止 blur 与 Enter/Escape 重复触发
  const input = document.getElementById(`rename-input-${index}`);
  const file = currentQueue[index];
  if (input && file) {
    const newName = input.value.trim().replace(/[\\/:*?"<>|]/g, '_'); // 清洗非法字符
    if (newName) file.name = newName;
  }
  editingIndex = -1;
  renderQueue();
}

// 取消改名
function cancelRename() {
  editingIndex = -1;
  renderQueue();
}

// 从队列移除单项
function removeFromQueue(index) {
  if (index < 0 || index >= currentQueue.length) return;
  const removed = currentQueue.splice(index, 1)[0];
  // 同步总大小
  const totalBytes = currentQueue.reduce((acc, f) => acc + (f.size || 0), 0);
  const totalEl = document.getElementById('totalQueueSize');
  if (totalEl) totalEl.innerText = currentQueue.length > 0 ? '预计共 ' + formatBytes(totalBytes) : '共 0 字节';
  renderQueue();
  if (removed) showToast(`已从队列移除: ${removed.name}`, 'info');
}

// 单个文件独立加速下载
async function downloadSingle(index) {
  const file = currentQueue[index];
  if (!file || queueExcluded.has(file)) return;
  if (!isQueuePending(file)) return showToast('该文件已发起下载，请在传输列表继续、恢复或明确重新下载', 'info');


  if (!defaultDir) {
    showToast('请先选择下载的保存目标路径', 'error');
    return;
  }


  if (activeDownloads.some(task => task.originalIndex === file.originalIndex)) return showToast('该文件已在传输列表，请在那里继续或恢复下载', 'info');
  markQueueStarted(file);
  // 初始化属性
  file.networkMode = 'direct';
  file.originalIndex = allocateTransferId();
  const fileId = file.originalIndex;
  file.targetDir = defaultDir;
  file.percentage = 0;
  file.status = 'waiting';
  file.speed = '排队中...';

  // 加入正在下载列表
  if (!activeDownloads.find(d => d.originalIndex === fileId)) {
    activeDownloads.push(file);
    renderDownloadingList();
    updateTransferCounts();
  }

  // 锁定相关按钮防止二次并发操作
  const singleBtn = document.getElementById(`btn-single-dl-${index}`);
  if (singleBtn) singleBtn.disabled = true;
  document.getElementById('checkSizeBtn').disabled = true;
  document.getElementById('downloadBtn').disabled = true;

  try {
    showToast(`文件 ${file.name} 独立多线程加速下载已启动，请在「传输列表」查看进度...`);
    const result = await window.api.startDownload([file], defaultDir, '');
    for (const outcome of result?.outcomes || []) handleDownloadStatus(outcome);
    showToast(`文件 ${file.name} 下载任务运行完毕！`, 'info');
  } catch (e) {
    file.status = 'paused'; file.startupError = e.message;
    showToast('启动失败，任务已保留：' + e.message, 'error');
  } finally {
    if (singleBtn) singleBtn.disabled = false;
    document.getElementById('checkSizeBtn').disabled = false;
    updateQueueSummary();
    
    // 刷新(已暂停的任务须保留卡片与断点,等待用户恢复,不能移除)
    const still = activeDownloads.find(d => d.originalIndex === fileId);
    if (!still || still.status !== 'paused') {
      activeDownloads = activeDownloads.filter(d => d.originalIndex !== fileId);
    }
    renderDownloadingList();
    updateTransferCounts();
  }
}

// ==========================================
// 【传输列表与排队管理控制器】
// ==========================================
function getTransferCurrentPage(tab) {
  return transferPages[tab || currentTransferSubTab] || 1;
}

function setTransferCurrentPage(tab, page) {
  transferPages[tab] = Math.max(1, page);
}

function updateTransferPaginationUI(totalItems) {
  const paginationEl = document.getElementById('transferPagination');
  if (!paginationEl) return;
  const totalPages = Math.max(1, Math.ceil(totalItems / TRANSFER_PAGE_SIZE));
  const currentPage = Math.min(getTransferCurrentPage(currentTransferSubTab), totalPages);
  transferPages[currentTransferSubTab] = currentPage;

  if (totalItems <= TRANSFER_PAGE_SIZE) {
    paginationEl.style.display = 'none';
    const top = document.getElementById('transferPaginationTop');
    if (top) top.style.display = 'none';
    return;
  }
  paginationEl.style.display = 'flex';

  const infoEl = document.getElementById('transferPageInfo');
  if (infoEl) {
    const start = (currentPage - 1) * TRANSFER_PAGE_SIZE + 1;
    const end = Math.min(currentPage * TRANSFER_PAGE_SIZE, totalItems);
    infoEl.innerText = `第 ${currentPage} / ${totalPages} 页 · 显示第 ${start}-${end} 项 (共 ${totalItems} 项)`;
  }

  const btnFirst = document.getElementById('tpBtnFirst');
  const btnPrev = document.getElementById('tpBtnPrev');
  const btnNext = document.getElementById('tpBtnNext');
  const btnLast = document.getElementById('tpBtnLast');

  if (btnFirst) btnFirst.disabled = (currentPage <= 1);
  if (btnPrev) btnPrev.disabled = (currentPage <= 1);
  if (btnNext) btnNext.disabled = (currentPage >= totalPages);
  if (btnLast) btnLast.disabled = (currentPage >= totalPages);
  // Mirror controls without duplicating element IDs. Both bars share page state.
  let top = document.getElementById('transferPaginationTop');
  if (!top) {
    top = document.createElement('div');
    top.id = 'transferPaginationTop';
    top.className = 'transfer-pagination';
    const list = document.getElementById('transferDownloadingList');
    if (list) list.before(top);
  }
  const existingJump = paginationEl.querySelector('[data-page-jump]');
  if (existingJump) existingJump.remove();
  const markup = paginationEl.innerHTML.replace(/\s+id="[^"]+"/g, '');
  const jump = `<label>跳至 <input type="number" min="1" max="${totalPages}" value="${currentPage}" aria-label="跳转页码" style="width:5rem" onchange="changeTransferPage(Number(this.value))"> 页</label>`;
  top.innerHTML = markup + jump;
  top.style.display = 'flex';
  let bottomJump = paginationEl.querySelector('[data-page-jump]');
  if (!bottomJump) {
    bottomJump = document.createElement('span');
    bottomJump.dataset.pageJump = 'true';
    paginationEl.appendChild(bottomJump);
  }
  bottomJump.innerHTML = jump;
}

function changeTransferPage(action) {
  const currentTab = currentTransferSubTab;
  let itemsCount = 0;
  if (currentTab === 'downloading') {
    itemsCount = activeDownloads.filter((f) => matchesTransferSearch(f.name)).length;
  } else if (currentTab === 'completed') {
    itemsCount = completedDownloads.filter((f) => matchesTransferSearch(f.name)).length;
  } else if (currentTab === 'failed') {
    itemsCount = failedDownloads.filter((f) => matchesTransferSearch(f.name)).length;
  }
  const totalPages = Math.max(1, Math.ceil(itemsCount / TRANSFER_PAGE_SIZE));
  let cur = getTransferCurrentPage(currentTab);

  if (action === 'first') cur = 1;
  else if (action === 'prev') cur = Math.max(1, cur - 1);
  else if (action === 'next') cur = Math.min(totalPages, cur + 1);
  else if (action === 'last') cur = totalPages;
  else if (typeof action === 'number') cur = Math.max(1, Math.min(totalPages, action));

  transferPages[currentTab] = cur;
  if (currentTab === 'downloading') renderDownloadingList();
  else if (currentTab === 'completed') renderCompletedList();
  else if (currentTab === 'failed') renderFailedList();
}

function parseSpeedToBytes(speedStr) {
  if (!speedStr || typeof speedStr !== 'string') return 0;
  const match = speedStr.match(/([\d\.]+)\s*([KMGT]?B\/s)/i);
  if (!match) return 0;
  const val = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  if (unit.startsWith('K')) return val * 1024;
  if (unit.startsWith('M')) return val * 1024 * 1024;
  if (unit.startsWith('G')) return val * 1024 * 1024 * 1024;
  if (unit.startsWith('T')) return val * 1024 * 1024 * 1024 * 1024;
  return val;
}

function formatBytesSpeed(bytesPerSec) {
  if (bytesPerSec <= 0) return '0 B/s';
  if (bytesPerSec < 1024) return bytesPerSec.toFixed(0) + ' B/s';
  if (bytesPerSec < 1024 * 1024) return (bytesPerSec / 1024).toFixed(1) + ' KB/s';
  if (bytesPerSec < 1024 * 1024 * 1024) return (bytesPerSec / (1024 * 1024)).toFixed(2) + ' MB/s';
  return (bytesPerSec / (1024 * 1024 * 1024)).toFixed(2) + ' GB/s';
}

let lastGlobalSpeedPaintAt = 0;
let globalSpeedPaintTimer = null;

function paintGlobalTotalSpeed() {
  let totalBytes = 0;
  activeDownloads.forEach(item => {
    if (item.speed && item.status !== 'completed' && item.status !== 'failed' && item.status !== 'paused') {
      totalBytes += parseSpeedToBytes(item.speed);
    }
  });
  const speedEl = document.getElementById('globalTotalSpeed');
  if (speedEl) {
    speedEl.innerText = formatBytesSpeed(totalBytes);
  }
  lastGlobalSpeedPaintAt = Date.now();
}

function updateGlobalTotalSpeed() {
  const elapsed = Date.now() - lastGlobalSpeedPaintAt;
  if (elapsed >= 1000 || lastGlobalSpeedPaintAt === 0) {
    if (globalSpeedPaintTimer) {
      clearTimeout(globalSpeedPaintTimer);
      globalSpeedPaintTimer = null;
    }
    paintGlobalTotalSpeed();
    return;
  }
  if (!globalSpeedPaintTimer) {
    globalSpeedPaintTimer = setTimeout(() => {
      globalSpeedPaintTimer = null;
      paintGlobalTotalSpeed();
    }, 1000 - elapsed);
  }
}

function getTransferPausedCount() {
  let n = activeDownloads.filter((d) => d.status === 'paused').length;
  return n;
}

function switchTransferSubTab(subTab) {
  currentTransferSubTab = subTab;
  updateMd5Toolbar();
  const btnDownloading = document.getElementById('tabBtnDownloading');
  const btnCompleted = document.getElementById('tabBtnCompleted');
  const btnFailed = document.getElementById('tabBtnFailed');
  const listDownloading = document.getElementById('transferDownloadingList');
  const listCompleted = document.getElementById('transferCompletedList');
  const listFailed = document.getElementById('transferFailedList');
  const btnClearCompleted = document.getElementById('btnClearCompleted');
  const btnClearCompletedAndFiles = document.getElementById('btnClearCompletedAndFiles');
  const btnClearFailed = document.getElementById('btnClearFailed');
  const btnClearFailedAndFiles = document.getElementById('btnClearFailedAndFiles');
  const btnRetryAllFailed = document.getElementById('btnRetryAllFailed');

  if (subTab === 'downloading') {
    if (btnDownloading) btnDownloading.classList.add('active');
    if (btnCompleted) btnCompleted.classList.remove('active');
    if (btnFailed) btnFailed.classList.remove('active');
    if (listDownloading) listDownloading.style.display = 'flex';
    if (listCompleted) listCompleted.style.display = 'none';
    if (listFailed) listFailed.style.display = 'none';
    if (btnClearCompleted) btnClearCompleted.style.display = 'none';
    if (btnClearCompletedAndFiles) btnClearCompletedAndFiles.style.display = 'none';
    if (btnClearFailed) btnClearFailed.style.display = 'none';
    if (btnClearFailedAndFiles) btnClearFailedAndFiles.style.display = 'none';
    if (btnRetryAllFailed) btnRetryAllFailed.style.display = 'none';
  } else if (subTab === 'completed') {
    if (btnDownloading) btnDownloading.classList.remove('active');
    if (btnCompleted) btnCompleted.classList.add('active');
    if (btnFailed) btnFailed.classList.remove('active');
    if (listDownloading) listDownloading.style.display = 'none';
    if (listCompleted) listCompleted.style.display = 'flex';
    if (listFailed) listFailed.style.display = 'none';
    if (btnClearCompleted) btnClearCompleted.style.display = 'inline-block';
    if (btnClearCompletedAndFiles) btnClearCompletedAndFiles.style.display = 'inline-block';
    if (btnClearFailed) btnClearFailed.style.display = 'none';
    if (btnClearFailedAndFiles) btnClearFailedAndFiles.style.display = 'none';
    if (btnRetryAllFailed) btnRetryAllFailed.style.display = 'none';
  } else if (subTab === 'failed') {
    if (btnDownloading) btnDownloading.classList.remove('active');
    if (btnCompleted) btnCompleted.classList.remove('active');
    if (btnFailed) btnFailed.classList.add('active');
    if (listDownloading) listDownloading.style.display = 'none';
    if (listCompleted) listCompleted.style.display = 'none';
    if (listFailed) listFailed.style.display = 'flex';
    if (btnClearCompleted) btnClearCompleted.style.display = 'none';
    if (btnClearCompletedAndFiles) btnClearCompletedAndFiles.style.display = 'none';
    if (btnClearFailed) btnClearFailed.style.display = failedDownloads.length > 0 ? 'inline-block' : 'none';
    if (btnClearFailedAndFiles) btnClearFailedAndFiles.style.display = failedDownloads.length > 0 ? 'inline-block' : 'none';
    if (btnRetryAllFailed) btnRetryAllFailed.style.display = failedDownloads.length > 0 ? 'inline-block' : 'none';
  }
  // 页签切换后刷新工具栏可见性(全部暂停/恢复/取消只在下载页签出现)与统计行
  updateTransferCounts();
  if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();
  if (subTab === 'downloading') updateTransferPaginationUI(activeDownloads.filter(f => matchesTransferSearch(f.name)).length);
  else if (subTab === 'completed') updateTransferPaginationUI(completedDownloads.filter(f => matchesTransferSearch(f.name)).length);
  else if (subTab === 'failed') updateTransferPaginationUI(failedDownloads.filter(f => matchesTransferSearch(f.name)).length);
}

function updateTransferCounts() {
  syncTransfersToStorage();
  updateQueueSummary();
  const downloadingCount = activeDownloads.length;
  const downloadingCountEl = document.getElementById('downloadingCount');
  const completedCountEl = document.getElementById('completedCount');
  const failedCountEl = document.getElementById('failedCount');
  if (downloadingCountEl) downloadingCountEl.innerText = downloadingCount;
  if (completedCountEl) completedCountEl.innerText = completedDownloads.length;
  if (failedCountEl) failedCountEl.innerText = failedDownloads.length;

  const badge = document.getElementById('activeDownloadsBadge');
  if (badge) {
    if (downloadingCount > 0) {
      badge.innerText = downloadingCount;
      badge.style.display = 'inline-block';
    } else {
      badge.style.display = 'none';
    }
  }

  const btnClearCompleted = document.getElementById('btnClearCompleted');
  const btnClearCompletedAndFiles = document.getElementById('btnClearCompletedAndFiles');
  const btnClearFailed = document.getElementById('btnClearFailed');
  const btnClearFailedAndFiles = document.getElementById('btnClearFailedAndFiles');
  const btnRetryAllFailed = document.getElementById('btnRetryAllFailed');
  if (currentTransferSubTab === 'completed') {
    if (btnClearCompleted) { btnClearCompleted.style.display = 'inline-block'; btnClearCompleted.disabled = completedDownloads.length === 0; }
    if (btnClearCompletedAndFiles) { btnClearCompletedAndFiles.style.display = 'inline-block'; btnClearCompletedAndFiles.disabled = completedDownloads.length === 0; }
  }
  if (currentTransferSubTab === 'failed') {
    if (btnClearFailed) { btnClearFailed.style.display = 'inline-block'; btnClearFailed.disabled = failedDownloads.length === 0; }
    if (btnClearFailedAndFiles) { btnClearFailedAndFiles.style.display = 'inline-block'; btnClearFailedAndFiles.disabled = failedDownloads.length === 0; }
    if (btnRetryAllFailed) { btnRetryAllFailed.style.display = failedDownloads.length > 0 ? 'inline-block' : 'none'; }
  }

  // 正在下载工具栏(全部暂停/恢复/取消):仅在下载页签且有任务时显示
  const showDlToolbar = downloadingCount > 0 && currentTransferSubTab === 'downloading';
  const btnPauseAll = document.getElementById('btnPauseAll');
  const btnResumeAll = document.getElementById('btnResumeAll');
  const btnCancelAll = document.getElementById('btnCancelAll');
  if (btnPauseAll) btnPauseAll.style.display = showDlToolbar ? 'inline-block' : 'none';
  if (btnResumeAll) btnResumeAll.style.display = showDlToolbar ? 'inline-block' : 'none';
  if (btnCancelAll) btnCancelAll.style.display = showDlToolbar ? 'inline-block' : 'none';
  if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();

  updateGlobalTotalSpeed();

  // 任务统计行:X 下载中 · Y 已暂停 · 总速度
  const statsEl = document.getElementById('transferStatsLine');
  if (statsEl) {
    if (downloadingCount === 0) {
      statsEl.innerText = '';
      statsEl.style.display = 'none';
    } else {
      const paused = getTransferPausedCount();
      const running = downloadingCount - paused;
      statsEl.style.display = 'block';
      statsEl.innerText = `${running} 个下载中 · ${paused} 个已暂停`;
    }
  }
}

// 按文件名/URL 推断文件类型图标(传输列表卡片左侧)
function getFileTypeIcon(name, url) {
  const s = (String(name || '') + ' ' + String(url || '')).toLowerCase();
  const COMP = '(\\.(gz|bz2|xz|zst))?'; // 生信序列文件常被压缩(fastq.gz 等),仍应识别为序列数据
  if (/sra_raw|sra-pub-run-odp|\.sra(\?|$)/.test(s)) return '🧬';
  if (new RegExp('\\.(fastq|fq|fasta|fa|gb|gff|gtf|sam|bam|cram|vcf|bcf)' + COMP + '(\\?|$)').test(s)) return '🧬';
  if (/\.(h5|h5ad|loom|rds|h5seurat|mtx)(\?|$)/.test(s)) return '🧫';
  if (/ebi\.ac\.uk|geo\/series|ncbi\.nlm\.nih\.gov/.test(s)) return '🧬';
  if (/\.(gz|zip|tar|rar|7z|bz2|xz)(\?|$)/.test(s)) return '📦';
  if (/\.(csv|tsv|xls|xlsx|json|xml)(\?|$)/.test(s)) return '📊';
  if (/\.(pdf|doc|docx)(\?|$)/.test(s)) return '📕';
  if (/\.(mp4|mov|avi|mkv|webm)(\?|$)/.test(s)) return '🎬';
  if (/\.(png|jpe?g|gif|webp|svg)(\?|$)/.test(s)) return '🖼️';
  return '📄';
}

// 剩余时间(ETA)格式化
function formatEta(seconds) {
  if (!isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return '剩余约 ' + Math.ceil(seconds) + ' 秒';
  if (seconds < 3600) return '剩余约 ' + Math.ceil(seconds / 60) + ' 分钟';
  return '剩余约 ' + (seconds / 3600).toFixed(1) + ' 小时';
}

// 由剩余字节 + 速度字符串估算 ETA
function computeEta(remainingBytes, speedStr) {
  const bps = parseSpeedToBytes(speedStr);
  if (!bps || !remainingBytes || remainingBytes <= 0) return '';
  return formatEta(remainingBytes / bps);
}

// Use one byte snapshot for the bar, byte label and ETA, including re-renders.
// Legacy records without byte counters retain their percentage-based estimate.
function transferProgressView(file) {
  const total = Number(file.totalBytes) > 0 ? Number(file.totalBytes) : Number(file.size) || 0;
  const legacyAxel = file.engine === 'axel' && !file.receivedBytesApproximate;
  const knownReceived = !legacyAxel && file.receivedBytes != null && Number.isFinite(Number(file.receivedBytes));
  const received = Math.max(0, knownReceived ? Number(file.receivedBytes) : total * (Number(file.percentage) || 0) / 100);
  const percentage = Math.max(0, Math.min(100, total > 0 ? Math.floor(received * 1000 / total) / 10 : Number(file.percentage) || 0));
  return { total, received, percentage, approximate: legacyAxel || Boolean(file.receivedBytesApproximate) };
}

function matchesTransferSearch(name) {
  if (!transferSearchQuery) return true;
  return String(name || '').toLowerCase().includes(transferSearchQuery);
}

function onTransferSearch(e) {
  transferSearchQuery = (e.target.value || '').trim().toLowerCase();
  renderDownloadingList();
  renderCompletedList();
  renderFailedList();
}

// Observations belong to this live attempt. Never serialize samples as historical facts.
const connectionSamples = new WeakMap();
function connectionText(file) {
  const sample = connectionSamples.get(file);
  if (!sample) return file.status === 'paused' ? '已暂停 · 暂无连接记录' : '单文件线程待分配';
  const labels = { aria2: 'aria2', axel: 'Axel', native: 'BioDownloader', curl: 'curl', qtrans: 'QTrans', 'node-stream': 'HTTP' };
  const plan = `${labels[sample.engine] || '下载引擎'} · 单文件线程 ${sample.requestedConnections} · 连接上限 ${sample.connectionLimit}`;
  if (file.status === 'paused') return plan + ' · 已暂停';
  if (file.phase === 'verifying' || file.phase === 'delivering') return plan;
  const active = Number.isInteger(sample.activeConnections) ? sample.activeConnections : sample.engine === 'axel' || sample.engine === 'curl' ? '未提供' : '待采样';
  return `${plan} · 活跃连接 ${active}`;
}
function updateConnectionSample(file, data, queueIndex) {
  const previous = connectionSamples.get(file);
  if (data.status === 'waiting' || data.phase === 'preparing' || (data.engine && previous && previous.engine !== data.engine)) connectionSamples.delete(file);
  if (Number.isInteger(data.connectionLimit) && Number.isInteger(data.requestedConnections)) {
    connectionSamples.set(file, { engine: data.engine, requestedConnections: data.requestedConnections, connectionLimit: data.connectionLimit, activeConnections: data.activeConnections });
  } else if (previous && data.status) previous.activeConnections = null;
  const text = connectionText(file);
  for (const id of [`trans-connections-${file.originalIndex}`, `queue-connections-${queueIndex}`]) {
    const el = document.getElementById(id); if (el) el.textContent = text;
  }
}
function renderDownloadingList() {
  const container = document.getElementById('transferDownloadingList');
  if (!container) return;

  const emptyState = document.getElementById('emptyDownloadingState');
  const cards = container.querySelectorAll('.transfer-item:not(.transfer-item-ex)');
  cards.forEach(c => c.remove());

  const matched = activeDownloads.filter((f) => matchesTransferSearch(f.name));
  const totalCount = matched.length;

  if (activeDownloads.length === 0) {
    if (emptyState) emptyState.style.display = 'flex';
    if (typeof updateTransferPaginationUI === 'function') updateTransferPaginationUI(0);
    if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();
    return;
  }
  if (emptyState) emptyState.style.display = 'none';

  if (typeof updateTransferPaginationUI === 'function') updateTransferPaginationUI(totalCount);
  const page = typeof getTransferCurrentPage === 'function' ? getTransferCurrentPage('downloading') : 1;
  const pageSize = typeof TRANSFER_PAGE_SIZE !== 'undefined' ? TRANSFER_PAGE_SIZE : 50;
  const startIdx = (page - 1) * pageSize;
  const pageItems = matched.slice(startIdx, startIdx + pageSize);

  pageItems.forEach((file) => {
    const fileId = file.originalIndex;
    const paused = file.status === 'paused';
    const { percentage, total: totalSize, received: receivedSize, approximate } = transferProgressView(file);
    const speedText = paused ? '—' : (file.speed || (file.status === 'waiting' ? sourceWaitingText(file.phase) : ''));
    const eta = paused || ['waiting', 'source-cooldown', 'source-queue', 'preparing', 'connecting', 'verifying'].includes(file.phase || file.status) ? '' : computeEta(totalSize > 0 ? totalSize - receivedSize : 0, file.speed);
    const statusText = paused ? (file.startupError ? '未启动：' + escapeHtml(file.startupError) : '已暂停 · 可续传') : (file.status === 'waiting' ? sourceWaitingText(file.phase) : file.phase === 'verifying' ? '正在校验文件' : file.phase === 'preparing' ? '正在准备下载' : file.phase === 'connecting' ? '正在连接下载源' : '正在高速下载');

    const itemEl = document.createElement('div');
    itemEl.className = 'transfer-item tl-card' + (paused ? ' tl-paused' : '');
    itemEl.id = `transfer-card-${fileId}`;
    itemEl.dataset.url = file.url || '';
    itemEl.dataset.status = paused ? 'paused' : 'downloading';

    itemEl.innerHTML = `
      <input type="checkbox" class="tl-select-checkbox" ${typeof selectedTransferKeys !== 'undefined' && selectedTransferKeys.downloading.has(String(fileId)) ? 'checked' : ''} onchange="toggleTransferItemSelection('downloading', '${fileId}', this.checked)" title="勾选此任务">
      <div class="tl-icon">${getFileTypeIcon(file.name, file.url)}</div>
      <div class="tl-body">
        <div class="transfer-item-name-row">
          <span class="transfer-item-name">${escapeHtml(file.name)}</span>
          <span class="transfer-item-badge">${transferSourceLabel(file)}</span>
        </div>
        <div class="tl-progress-row">
          <div class="transfer-progress-bar">
            <div class="transfer-progress-fill${paused ? ' paused' : ''}" id="trans-progress-fill-${fileId}" style="width: ${percentage}%"></div>
          </div>
          <span class="tl-pct" id="trans-pct-${fileId}">${percentage}%</span>
        </div>
        <div class="transfer-item-meta">
          <span class="transfer-item-size" id="trans-size-${fileId}">${approximate ? '约 ' : ''}${totalSize > 0 ? formatBytes(receivedSize) + ' / ' + formatBytes(totalSize) : formatBytes(receivedSize)}</span>
          <span class="transfer-item-speed" id="trans-speed-${fileId}">${escapeHtml(speedText)}</span>
          <span id="trans-connections-${fileId}">${connectionText(file)}</span>
          <span class="tl-eta" id="trans-eta-${fileId}">${escapeHtml(eta)}</span>
          <span class="transfer-item-status${paused ? ' paused' : ''}" id="trans-status-${fileId}">${statusText}</span>
        </div>
      </div>
      <div class="tl-actions">
        ${paused
          ? `<button class="tl-btn primary" title="恢复下载(断点续传)" onclick="resumeSingleDownload(${fileId})">▶</button>`
          : `<button class="tl-btn" title="暂停下载(保留断点)" onclick="pauseSingleDownload(${fileId})">⏸</button>`}
        <button class="tl-btn danger" title="取消任务" onclick="cancelSingleDownload(${fileId})">✕</button>
      </div>
    `;
    container.appendChild(itemEl);
  });
  if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();
}
let mismatchQueueBusy = false;
const transferPathKey = value => { const key = String(value || '').replace(/\\/g, '/').replace(/\/$/, ''); return /^[a-z]:\/|^\/\//i.test(key) ? key.toLowerCase() : key; };
async function redownloadMismatch(index) { const item = completedDownloads[index]; if (item) await queueMismatches([item]); }
async function redownloadAllMismatched() { await queueMismatches(completedDownloads.filter(item => item.verification?.status === 'mismatch')); }
async function queueMismatches(items) {
  if (mismatchQueueBusy) return;
  if (manualMd5Run) return showToast('请先等待 MD5 校验完成或停止校验，再重新下载', 'info');
  if (!items.length) return showToast('没有 MD5 不一致的文件；未校验文件请先校验 MD5', 'info');
  mismatchQueueBusy = true;
  try {
    const groups = new Map(), seen = new Set(activeDownloads.map(item => transferPathKey(item.savePath || (item.targetDir + '/' + (item.folder ? item.folder + '/' : '') + item.name))));
    let count = 0;
    for (const item of items) {
      if (item.verification?.status !== 'mismatch' || item.type === 'extraction') continue;
      const savePath = item.savePath || '', sep = Math.max(savePath.lastIndexOf('/'), savePath.lastIndexOf('\\'));
      const url = item.url || item.fileObj?.url, key = transferPathKey(savePath);
      if (sep < 0 || !url || seen.has(key)) continue;
      seen.add(key);
      const dir = savePath.slice(0, sep + 1);
      const file = { ...item.fileObj, networkMode: 'direct', name: savePath.slice(sep + 1), url, size: item.size,
        md5: item.verification.expectedMd5 || item.md5 || item.fileObj?.md5,
        engine: item.engine || item.fileObj?.engine,
        rangeTransport: item.rangeTransport !== undefined ? item.rangeTransport : item.fileObj?.rangeTransport,
        folder: '', targetDir: dir, savePath, originalIndex: allocateTransferId(),
        redownloadMismatch: true, status: 'waiting', speed: '等待重新下载…' };
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(file); activeDownloads.push(file); count++;
    }
    if (!count) return showToast('文件已在队列中，或缺少原链接/保存路径', 'info');
    renderDownloadingList(); updateTransferCounts(); syncTransfersToStorage(); switchTransferSubTab('downloading');
    showToast(`已加入 ${count} 个重下任务；原文件保留在下载目录的 .biodl-replaced 文件夹`, 'info');
    for (const [dir, files] of groups) {
      try { await window.api.startDownload(files, dir, ''); }
      catch (error) {
        files.forEach(file => { if (activeDownloads.includes(file)) { file.status = 'paused'; file.speed = ''; } });
        renderDownloadingList(); updateTransferCounts(); syncTransfersToStorage();
        showToast('启动失败，任务已保留：' + error.message, 'error');
      }
    }
  } finally { mismatchQueueBusy = false; }
}

// Manual MD5 checks & unified in-place file repair (SRA / FASTQ.GZ / BAM / BGZF).
const gzipRepairMessages = new Map();
let activeGzipId = null;
let batchRepairRunning = false;

async function startInPlaceNativeRedownload(item) {
  const savePath = item.savePath;
  const url = item.url || item.fileObj?.url;
  const sep = savePath ? Math.max(savePath.lastIndexOf('/'), savePath.lastIndexOf('\\')) : -1;
  if (sep < 0 || !url) {
    showToast('缺少原链接或保存路径，无法发起原地重下', 'error');
    return false;
  }
  const dir = savePath.slice(0, sep + 1);
  const supportsCurl = Boolean(window.BioDownloadEnginePolicy?.supportsCurlRange?.(url));
  const file = {
    ...item.fileObj,
    networkMode: 'direct',
    name: savePath.slice(sep + 1),
    url,
    size: item.size,
    md5: item.verification?.expectedMd5 || item.md5 || item.fileObj?.md5,
    engine: 'native',
    rangeTransport: supportsCurl ? 'curl-range' : 'axios',
    folder: '',
    targetDir: dir,
    savePath,
    originalIndex: allocateTransferId(),
    repairOverwriteInPlace: true,
    status: 'waiting',
    speed: '自研下载器原地修复重下中…'
  };
  activeDownloads.push(file);
  renderDownloadingList();
  updateTransferCounts();
  syncTransfersToStorage();
  switchTransferSubTab('downloading');
  showToast(`已启动自研下载器原地覆盖重下：${item.name}`, 'info');
  try {
    await window.api.startDownload([file], dir, '');
    return true;
  } catch (error) {
    if (activeDownloads.includes(file)) { file.status = 'paused'; file.speed = ''; }
    renderDownloadingList(); updateTransferCounts(); syncTransfersToStorage();
    showToast('原地重下启动失败：' + error.message, 'error');
    return false;
  }
}

async function repairCompletedFile(index, { silent = false } = {}) {
  const item = completedDownloads[index];
  const id = item?.originalIndex;
  if (!item || !Number.isSafeInteger(id) || activeGzipId !== null) return null;
  activeGzipId = id;
  gzipRepairMessages.set(id, '正在用自研引擎校验文件完整性…');
  renderCompletedList();
  try {
    const result = window.api.repairTransferFile
      ? await window.api.repairTransferFile({
          id,
          savePath: item.savePath,
          url: item.url || item.fileObj?.url,
          size: item.size,
          md5: item.md5 || item.fileObj?.md5,
          etag: item.etag || item.fileObj?.etag,
          verification: item.verification || {},
          fileObj: item.fileObj || {}
        })
      : await window.api.repairTransferGzip(id);
    const checks = Array.isArray(result.checks) && result.checks.length ? result.checks.join('、') : '完整性';
    if (result.status === 'healthy') {
      gzipRepairMessages.set(id, `${checks} 校验通过（无需修复）`);
      if (!silent) showToast(`${item.name} 校验完好，无需修复`, 'info');
    } else if (result.status === 'repaired') {
      gzipRepairMessages.set(id, `已原地修复 ${result.patches || 1} 处坏块（补取 ${formatBytes(result.fetchedBytes || 0)}），${checks} 复检通过`);
      if (!silent) showToast(`${item.name} 已原地修复完成（无多余副本）`, 'success');
    } else if (result.status === 'needs-redownload') {
      gzipRepairMessages.set(id, `${result.reason || '需整文件重下'}，正在原地覆盖重下…`);
      renderCompletedList();
      await startInPlaceNativeRedownload(item);
    }
    return result;
  } catch (error) {
    gzipRepairMessages.set(id, '校验修复失败：' + String(error?.message || error));
    if (!silent) showToast(`校验修复失败：${error?.message || error}`, 'error');
    return null;
  } finally {
    activeGzipId = null;
    renderCompletedList();
  }
}

async function verifyRepairAllCompleted() {
  if (batchRepairRunning || activeGzipId !== null) return showToast('已有校验修复任务进行中', 'info');
  const selected = typeof selectedTransferKeys !== 'undefined' && selectedTransferKeys.completed?.size > 0
    ? completedDownloads.map((item, idx) => ({ item, idx })).filter(({ item }) => selectedTransferKeys.completed.has(item) && item.savePath)
    : completedDownloads.map((item, idx) => ({ item, idx })).filter(({ item }) => item.savePath);
  if (!selected.length) return showToast('没有可校验修复的已完成文件', 'info');
  batchRepairRunning = true;
  updateMd5Toolbar();
  let healthy = 0, repaired = 0, redownloaded = 0, failed = 0;
  try {
    for (const { idx } of selected) {
      const res = await repairCompletedFile(idx, { silent: true });
      if (!res) failed++;
      else if (res.status === 'healthy') healthy++;
      else if (res.status === 'repaired') repaired++;
      else if (res.status === 'needs-redownload') redownloaded++;
    }
    showToast(`批量校验修复完成：完好 ${healthy} · 原地修复 ${repaired} · 整文件重下 ${redownloaded}${failed ? ` · 失败 ${failed}` : ''}`, failed ? 'warning' : 'info');
  } finally {
    batchRepairRunning = false;
    updateMd5Toolbar();
  }
}

async function repairCompletedGzip(index) {
  return repairCompletedFile(index);
}

window.api.onFileRepairProgress?.(data => {
  if (data.id !== activeGzipId) return;
  const msg = data.phase === 'probe'
    ? '正在核对源站文件大小与版本…'
    : data.phase === 'backup'
      ? '正在建立临时安全回滚点…'
      : data.phase === 'patch'
        ? `正在用自研下载器原地补取坏块（已补取 ${formatBytes(data.fetchedBytes || 0)}）…`
        : `正在扫描文件坏块：${formatBytes(data.bytes || 0)} / ${formatBytes(data.total || 0)}`;
  gzipRepairMessages.set(data.id, msg);
  renderCompletedList();
});
window.api.onGzipCopyProgress?.(data => {
  if (data.id !== activeGzipId) return;
  gzipRepairMessages.set(data.id, data.phase === 'range' ? `正在比对源站分段，已补取 ${formatBytes(data.fetchedBytes)}` : data.phase === 'copy' ? '正在建立临时回滚点…' : `正在校验 gzip：${formatBytes(data.bytes)} / ${formatBytes(data.total)}`);
  renderCompletedList();
});
var manualMd5Run = null;
async function verifyCompletedMd5(index) {
  const item = completedDownloads[index];
  if (item) await runCompletedMd5([item]);
}
async function verifyAllCompletedMd5() {
  await runCompletedMd5(completedDownloads.filter(item => item.savePath && item.verification?.status !== 'verified'));
}
async function stopCompletedMd5() {
  if (!manualMd5Run) return;
  manualMd5Run.cancelled = true;
  if (manualMd5Run.id) await window.api.cancelTransferMd5(manualMd5Run.id);
}
function updateMd5Toolbar() {
  const start = document.getElementById('btnVerifyCompleted');
  const repairAll = document.getElementById('btnVerifyRepairCompleted');
  const stop = document.getElementById('btnStopMd5');
  const retry = document.getElementById('btnRedownloadMismatched');
  const clearComp = document.getElementById('btnClearCompleted');
  const clearCompFiles = document.getElementById('btnClearCompletedAndFiles');
  const clearFail = document.getElementById('btnClearFailed');
  const clearFailFiles = document.getElementById('btnClearFailedAndFiles');
  const isCompleted = currentTransferSubTab === 'completed';
  const hasCompleted = completedDownloads.length > 0;
  const hasFailed = failedDownloads.length > 0;
  const mismatchedCount = completedDownloads.filter(item => item.verification?.status === 'mismatch').length;
  if (repairAll) {
    repairAll.style.display = isCompleted ? '' : 'none';
    repairAll.disabled = !hasCompleted || Boolean(manualMd5Run || batchRepairRunning || activeGzipId !== null);
  }
  if (retry) {
    retry.style.display = (isCompleted && mismatchedCount > 0) ? '' : 'none';
    retry.disabled = Boolean(manualMd5Run) || mismatchedCount === 0;
    if (mismatchedCount > 0) retry.textContent = `重下异常文件 (${mismatchedCount})`;
  }
  if (start) {
    start.style.display = isCompleted ? '' : 'none';
    start.disabled = !hasCompleted || Boolean(manualMd5Run);
  }
  if (stop) stop.style.display = manualMd5Run ? '' : 'none';
  if (clearComp) clearComp.disabled = !hasCompleted || Boolean(manualMd5Run);
  if (clearCompFiles) clearCompFiles.disabled = !hasCompleted || Boolean(manualMd5Run);
  if (clearFail) clearFail.disabled = !hasFailed;
  if (clearFailFiles) clearFailFiles.disabled = !hasFailed;
}
async function runCompletedMd5(items) {
  if (manualMd5Run) return showToast('已有 MD5 校验正在进行，可等待完成或点击停止校验', 'info');
  if (!items.length) return showToast('没有待校验的已完成文件', 'info');
  const run = { cancelled: false, id: null, item: null };
  manualMd5Run = run;
  let verified = 0, warning = 0;
  updateMd5Toolbar();
  try {
    for (const item of items) {
      if (run.cancelled) break;
      if (!completedDownloads.includes(item)) continue;
      run.id = 'md5-' + allocateTransferId(); run.item = item;
      item.md5Progress = '正在获取参考 MD5…';
      renderCompletedList();
      try {
        const result = await window.api.verifyTransferMd5({
          id: run.id, savePath: item.savePath,
          transfer: { originalIndex: item.originalIndex, url: item.url || item.fileObj?.url,
            targetDir: item.targetDir, liveToken: item.liveToken },
          file: { ...item.fileObj, name: item.name, url: item.url || item.fileObj?.url,
            size: item.size, md5: item.md5 || item.fileObj?.md5 || item.verification?.expectedMd5 }
        });
        if (result.cancelled) { run.cancelled = true; break; }
        item.verification = result.verification;
        if (item.verification.status === 'verified') verified++; else warning++;
      } catch (error) {
        item.verification = { status: 'failed', reason: error.message }; warning++;
      } finally {
        delete item.md5Progress;
        // Native host commits verification before resolving. Do not race its new
        // revision with a client snapshot or overwrite its terminal projection.
        if (window.__BIODL_NATIVE_HISTORY_RECOVERY__ !== true) syncTransfersToStorage();
        renderCompletedList();
      }
    }
    showToast(`${run.cancelled ? '已停止校验' : 'MD5 校验结束'}：一致 ${verified} · 待核对 ${warning}`, warning ? 'warning' : 'info');
  } finally {
    manualMd5Run = null; updateMd5Toolbar();
    // Read once after the stable batch, not between items (which would replace
    // their object identities). Existing coverage fencing retains unknown tasks.
    if (window.__BIODL_NATIVE_HISTORY_RECOVERY__ === true) await recoverTransferHistory();
  }
}
if (window.api.onMd5VerificationProgress) window.api.onMd5VerificationProgress(data => {
  if (!manualMd5Run || manualMd5Run.id !== data.id) return;
  manualMd5Run.item.md5Progress = data.phase === 'hashing'
    ? `正在校验 MD5：${data.total ? Math.floor(data.bytes * 100 / data.total) : 100}%` : '正在获取参考 MD5…';
  renderCompletedList();
});

function renderCompletedList() {
  const container = document.getElementById('transferCompletedList');
  if (!container) return;

  const emptyState = document.getElementById('emptyCompletedState');
  const cards = container.querySelectorAll('.transfer-item');
  cards.forEach(c => c.remove());

  const matched = completedDownloads.map((item, index) => ({ item, index })).filter(({ item }) => matchesTransferSearch(item.name));

  if (completedDownloads.length === 0) {
    if (emptyState) emptyState.style.display = 'flex';
    if (typeof updateTransferPaginationUI === 'function') updateTransferPaginationUI(0);
    if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();
    return;
  }
  if (emptyState) emptyState.style.display = 'none';

  if (typeof updateTransferPaginationUI === 'function') updateTransferPaginationUI(matched.length);
  const page = typeof getTransferCurrentPage === 'function' ? getTransferCurrentPage('completed') : 1;
  const pageSize = typeof TRANSFER_PAGE_SIZE !== 'undefined' ? TRANSFER_PAGE_SIZE : 50;
  const startIdx = (page - 1) * pageSize;
  const pageItems = matched.slice(startIdx, startIdx + pageSize);

  pageItems.forEach(({ item, index }) => {
    const itemEl = document.createElement('div');
    itemEl.className = 'transfer-item tl-card completed';
    itemEl.dataset.url = item.url || '';
    itemEl.dataset.status = 'completed';
    itemEl.dataset.savepath = item.savePath || '';
    itemEl.dataset.index = String(index);
    itemEl.innerHTML = `
      <input type="checkbox" class="tl-select-checkbox" ${typeof selectedTransferKeys !== 'undefined' && selectedTransferKeys.completed.has(item) ? 'checked' : ''} onchange="toggleTransferItemSelection('completed', ${index}, this.checked)" title="勾选此任务">
      <div class="tl-icon">${getFileTypeIcon(item.name, item.url)}</div>
      <div class="tl-body">
        <div class="transfer-item-name-row">
          <span class="transfer-item-name">${escapeHtml(item.name)}</span>
          <span class="transfer-item-badge">${transferSourceLabel(item)}</span>
        </div>
        <div class="transfer-item-meta">
          <span class="transfer-item-size">${formatBytes(item.size || 0)}</span>
          <span class="transfer-item-status completed"${item.verification && ['unavailable', 'mismatch', 'computed', 'failed'].includes(item.verification.status) ? ' style="color:var(--status-warning);"' : ''} title="${escapeHtml(item.verification && item.verification.reason || '')}">${item.md5Progress ? escapeHtml(item.md5Progress) : item.verification?.status === 'failed' ? '校验失败：' + escapeHtml(item.verification.reason || '请重试') : item.verification?.status === 'computed' ? '已计算 MD5，缺少参考值（未比对）' : item.verification && item.verification.status === 'mismatch' ? '已保存 · MD5 与参考值不一致，需核对' : item.verification && item.verification.status === 'unavailable' ? '已保存 · MD5 未核验' : item.verification && item.verification.status === 'verified' ? 'MD5 与参考值一致' : item.verification && item.verification.status === 'quick-checked' ? (item.verification.transport?.remoteChecksumVerified && item.verification.transport?.gzipVerified ? '下载时已核验官方 MD5 和完整 gzip' : item.verification.transport?.engine === 'native' ? '分块与边界检查通过（未做 MD5）' : item.verification.transport ? '源文件抽样通过（未做 MD5）' : '快速检查通过（未做 MD5）') : item.skip ? '大小匹配 (跳过)' : '下载完成'}</span>
          ${item.verification?.actualMd5 ? `<span style="word-break:break-all;user-select:text;">本地 MD5：${escapeHtml(item.verification.actualMd5)}</span>` : ''}
          ${item.verification?.status === 'unavailable' || item.verification?.status === 'computed' ? `<span>${escapeHtml(item.verification.reason || '缺少参考 MD5，可点击校验重试')}</span>` : ''}
          ${item.backupPath ? `<span style="word-break:break-all;user-select:text;" title="${escapeHtml(item.backupPath)}">原文件已保留：${escapeHtml(item.backupPath)}</span>` : ''}
          <span class="transfer-item-time">${item.completedAt}</span>
        </div>
      </div>
      <div class="tl-actions">
        ${item.verification?.status === 'mismatch' ? `<button class="tl-btn primary" style="width:auto;padding:0 8px;" onclick="redownloadMismatch(${index})" ${item.md5Progress ? 'disabled' : ''}>重新下载</button>` : ''}
        ${(window.api.repairTransferFile || window.api.repairTransferGzip) && item.savePath ? `<button class="tl-btn primary" style="width:auto;padding:0 8px;" title="用自研下载器检测 SRA / FASTQ.GZ / BAM 坏块并原地无副本修复" onclick="repairCompletedFile(${index})" ${activeGzipId !== null ? 'disabled' : ''}>校验修复</button>` : ''}
        ${gzipRepairMessages.has(item.originalIndex) ? `<span role="status" style="font-size:0.78rem;color:var(--text-muted);">${escapeHtml(gzipRepairMessages.get(item.originalIndex))}</span>` : ''}
        <button class="tl-btn primary" style="width:auto;padding:0 8px;" title="读取已有文件并立即校验 MD5，不重复下载" onclick="verifyCompletedMd5(${index})" ${item.md5Progress ? 'disabled' : ''}>校验 MD5</button>
        <button class="tl-btn primary" title="在文件夹中定位" aria-label="在文件夹中定位" onclick="openCompletedRecord(${index})"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg></button>
        <button class="tl-btn danger" title="删除记录" aria-label="删除记录" onclick="deleteCompletedRecord(${index})"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div>
    `;
    container.appendChild(itemEl);
  });
  if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();
}

function renderFailedList() {
  const container = document.getElementById('transferFailedList');
  if (!container) return;

  const emptyState = document.getElementById('emptyFailedState');
  const cards = container.querySelectorAll('.transfer-item');
  cards.forEach(c => c.remove());

  const matched = failedDownloads.map((item, index) => ({ item, index })).filter(({ item }) => matchesTransferSearch(item.name));

  if (failedDownloads.length === 0) {
    if (emptyState) emptyState.style.display = 'flex';
    if (typeof updateTransferPaginationUI === 'function') updateTransferPaginationUI(0);
    if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();
    return;
  }
  if (emptyState) emptyState.style.display = 'none';

  if (typeof updateTransferPaginationUI === 'function') updateTransferPaginationUI(matched.length);
  const page = typeof getTransferCurrentPage === 'function' ? getTransferCurrentPage('failed') : 1;
  const pageSize = typeof TRANSFER_PAGE_SIZE !== 'undefined' ? TRANSFER_PAGE_SIZE : 50;
  const startIdx = (page - 1) * pageSize;
  const pageItems = matched.slice(startIdx, startIdx + pageSize);

  pageItems.forEach(({ item, index }) => {
    const itemEl = document.createElement('div');
    itemEl.className = 'transfer-item tl-card failed';
    itemEl.dataset.url = item.url || '';
    itemEl.dataset.status = 'failed';
    itemEl.dataset.index = String(index);
    itemEl.innerHTML = `
      <input type="checkbox" class="tl-select-checkbox" ${typeof selectedTransferKeys !== 'undefined' && selectedTransferKeys.failed.has(item) ? 'checked' : ''} onchange="toggleTransferItemSelection('failed', ${index}, this.checked)" title="勾选此任务">
      <div class="tl-icon">${getFileTypeIcon(item.name, item.url)}</div>
      <div class="tl-body">
        <div class="transfer-item-name-row">
          <span class="transfer-item-name">${escapeHtml(item.name)}</span>
          <span class="transfer-item-badge">${transferSourceLabel(item)}</span>
        </div>
        <div class="transfer-item-meta">
          <span class="transfer-item-size">${formatBytes(item.size || 0)}</span>
          <span class="transfer-item-status failed" style="color:var(--status-error);">${item.delivery?.status === 'published-cleanup-failed' ? '已交付 · 清理待处理: ' : '下载失败: '}${escapeHtml(item.failedReason || item.errorMsg || item.verification?.reason || (item.speed && item.speed !== '已取消' ? item.speed : '') || '网络或节点超时')}</span>
          <span class="transfer-item-time">${item.failedAt || new Date().toLocaleString()}</span>
        </div>
      </div>
      <div class="tl-actions">
        <button class="tl-btn primary" title="一键重试(断点续传)" aria-label="一键重试" onclick="retryFailedDownload(${index})"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>
        <button class="tl-btn danger" title="删除记录" aria-label="删除记录" onclick="deleteFailedRecord(${index})"><svg class="ui-icon ui-icon-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div>
    `;
    container.appendChild(itemEl);
  });
  if (typeof syncTransferSelectionUI === 'function') syncTransferSelectionUI();
}

// 点击定位文件夹时，不再通过 innerHTML 拼接未转义反斜杠，避免 Windows 路径被 JS 字符串吞噬
function escapeJsArg(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function transferSourceLabel(file) {
  const sources = window.BioDownloadSources;
  return '来源：' + sources.providerLabels[sources.actualProvider(file)];
}

function openCompletedRecord(index) {
  const item = completedDownloads[index];
  if (!item || !item.savePath) {
    showToast('该任务无文件存储路径', 'error');
    return;
  }
  openCompletedFile(item.savePath);
}

async function openCompletedFile(savePath) {
  if (!savePath) {
    showToast('该任务无文件存储路径', 'error');
    return;
  }
  try {
    const result = await window.api.openDownloadsFolder(savePath);
    if (result?.success === false) throw new Error(result.error || '无法打开所在位置');
  } catch (error) {
    showToast('打开所在位置失败，请检查文件是否仍存在：' + (error.message || error), 'error');
  }
}

let currentDeleteTarget = null;

function openDeleteTransferModal(target) {
  if (window.api.isElectron !== false && transferEvidenceProtected && target.category !== 'active') {
    showTransferEvidenceProtection(); return;
  }
  // target: { category: 'completed'|'failed'|'active'|'all_completed'|'all_failed', index, fileId }
  let name = '';
  let savePath = '';
  let title = '删除下载任务';

  if (target.category === 'completed') {
    const item = completedDownloads[target.index];
    if (!item) return;
    name = item.name;
    savePath = item.savePath || '';
  } else if (target.category === 'failed') {
    const item = failedDownloads[target.index];
    if (!item) return;
    name = item.name;
    savePath = item.savePath || '';
  } else if (target.category === 'active') {
    const item = activeDownloads.find(d => d.originalIndex === target.fileId);
    if (!item) return;
    name = item.name;
    savePath = item.savePath || (defaultDir ? (item.folder ? `${defaultDir}/${item.folder}/${item.name}` : `${defaultDir}/${item.name}`) : '');
  } else if (target.category === 'all_completed') {
    title = '清空全部已完成任务';
    name = `全部已完成任务 (${completedDownloads.length} 项)`;
    savePath = '将对所有已完成任务执行操作';
  } else if (target.category === 'selected_completed') {
    title = '删除选中的已完成任务';
    name = `已选已完成任务 (${selectedTransferKeys.completed.size} 项)`;
    savePath = '将对所有勾选的已完成任务执行操作';
  } else if (target.category === 'all_failed') {
    title = '清空全部失败任务';
    name = `全部失败任务 (${failedDownloads.length} 项)`;
    savePath = '将对所有失败任务执行操作';
  } else if (target.category === 'selected_failed') {
    title = '删除选中的失败任务';
    name = `已选失败任务 (${selectedTransferKeys.failed.size} 项)`;
    savePath = '将对所有勾选的失败任务执行操作';
  }

  const terminalItems = target.category === 'completed' ? [completedDownloads[target.index]]
    : target.category === 'failed' ? [failedDownloads[target.index]]
    : target.category === 'all_completed' ? [...completedDownloads]
    : target.category === 'all_failed' ? [...failedDownloads]
    : target.category === 'selected_completed' ? [...selectedTransferKeys.completed].filter(item => completedDownloads.includes(item))
    : target.category === 'selected_failed' ? [...selectedTransferKeys.failed].filter(item => failedDownloads.includes(item)) : null;
  currentDeleteTarget = { ...target, name, savePath, terminalItems };

  const modal = document.getElementById('deleteTransferModal');
  const titleEl = document.getElementById('deleteTransferModalTitle');
  const nameEl = document.getElementById('deleteTransferName');
  const pathEl = document.getElementById('deleteTransferPath');
  const btnRecordsOnly = document.getElementById('btnConfirmDeleteRecordsOnly');
  const btnWithFiles = document.getElementById('btnConfirmDeleteWithFiles');

  if (target.confirmMode === 'files') {
    title = '确认清空记录和本地文件（不可恢复）';
    if (btnRecordsOnly) btnRecordsOnly.style.display = 'none';
    if (btnWithFiles) { btnWithFiles.style.display = 'inline-block'; btnWithFiles.textContent = '确认永久删除'; }
  } else if (target.confirmMode === 'records') {
    title = '确认清空记录（保留本地文件）';
    if (btnRecordsOnly) { btnRecordsOnly.style.display = 'inline-block'; btnRecordsOnly.textContent = '确认清空记录'; }
    if (btnWithFiles) btnWithFiles.style.display = 'none';
  } else {
    if (btnRecordsOnly) { btnRecordsOnly.style.display = 'inline-block'; btnRecordsOnly.textContent = '仅删除记录'; }
    if (btnWithFiles) { btnWithFiles.style.display = 'inline-block'; btnWithFiles.textContent = '删除记录和文件'; }
  }

  if (titleEl) titleEl.textContent = title;
  if (nameEl) nameEl.textContent = name || '未命名任务';
  if (pathEl) pathEl.textContent = savePath ? `本地路径: ${savePath}` : '本地路径: (未获取到本地路径，将仅清理记录)';
  if (modal) modal.style.display = 'flex';
}

function closeDeleteTransferModal() {
  const modal = document.getElementById('deleteTransferModal');
  if (modal) modal.style.display = 'none';
  currentDeleteTarget = null;
}

async function persistWebTerminalRemoval(field, items) {
  if (window.api.isElectron !== false) {
    if (transferEvidenceProtected) { showTransferEvidenceProtection(); return false; }
    try {
      // Persist a detached proposed snapshot before removing any row or file.
      const snapshot = JSON.parse(JSON.stringify(transferSnapshot()));
      const list = field === 'completed' ? completedDownloads : failedDownloads;
      snapshot[field] = JSON.parse(JSON.stringify(list.filter(item => !items.includes(item))));
      await window.api.saveTransfersHistory(snapshot);
      return true;
    } catch (error) {
      if (isTransferEvidenceProtection(error)) protectTransferEvidence();
      else showToast('删除记录未保存，记录和文件均已保留：' + error.message, 'error');
      return false;
    }
  }
  if (transferHistoryConflict) {
    showToast('传输记录已更新，请刷新页面后再删除', 'error'); return false;
  }
  const list = field === 'completed' ? completedDownloads : failedDownloads;
  try {
    await window.api.saveTransfersHistory({
      [field]: list.filter(item => !items.includes(item)),
      removeTerminals: items.filter(item => item.liveToken).map(item => ({ originalIndex: item.originalIndex, url: item.url, targetDir: item.targetDir, liveToken: item.liveToken, status: item.status }))
    });
    return true;
  } catch (error) {
    if (error.code === 'TRANSFER_HISTORY_CONFLICT') transferHistoryConflict = true;
    showToast('删除记录未保存，记录和文件均已保留：' + error.message, 'error');
    return false;
  }
}

async function deleteTransferPaths(paths) {
  const failures = [];
  for (const filePath of [...new Set(paths.filter(Boolean))]) {
    try {
      const result = await window.api.deleteTransferFile(filePath);
      if (!result || result.success !== true) failures.push(result?.error || '服务端未确认删除');
    } catch (error) { failures.push(error.message); }
  }
  if (failures.length) {
    showToast(`记录已移除，但有 ${failures.length} 项文件未删除：${failures[0]}`, 'error');
    return false;
  }
  return true;
}

async function confirmDeleteTransfer(deleteFiles) {
  const target = currentDeleteTarget;
  closeDeleteTransferModal();
  if (!target) return;

  if (target.category === 'all_completed' || target.category === 'selected_completed') {
    const isSelected = target.category === 'selected_completed';
    const toDelete = target.terminalItems || [];
    if (!(await persistWebTerminalRemoval('completed', toDelete))) return;
    completedDownloads = completedDownloads.filter(item => !toDelete.includes(item));
    for (const item of toDelete) selectedTransferKeys.completed.delete(item);
    syncTransfersToStorage();
    renderCompletedList();
    updateTransferCounts();
    if (deleteFiles && !(await deleteTransferPaths(toDelete.map(item => item.savePath)))) return;
    showToast(deleteFiles ? (isSelected ? '已删除选中完成记录及本地文件' : '已清空完成记录并删除对应本地文件') : (isSelected ? '已删除选中完成记录' : '已清空完成记录'), 'success');
    return;
  }

  if (target.category === 'all_failed' || target.category === 'selected_failed') {
    const isSelected = target.category === 'selected_failed';
    const toDelete = target.terminalItems || [];
    if (!(await persistWebTerminalRemoval('failed', toDelete))) return;
    failedDownloads = failedDownloads.filter(item => !toDelete.includes(item));
    for (const item of toDelete) selectedTransferKeys.failed.delete(item);
    syncTransfersToStorage();
    renderFailedList();
    updateTransferCounts();
    if (deleteFiles && !(await deleteTransferPaths(toDelete.map(item => item.savePath)))) return;
    showToast(deleteFiles ? (isSelected ? '已删除选中失败记录及残留文件' : '已清空失败记录并删除残留文件') : (isSelected ? '已删除选中失败记录' : '已清空失败记录'), 'success');
    return;
  }

  if (target.category === 'active') {
    const fileId = target.fileId;
    try {
      await window.api.cancelDownload(fileId);
    } catch (e) {
      console.warn('cancelDownload error:', e);
    }
    if (deleteFiles) {
      await new Promise(r => setTimeout(r, 250));
    }
    activeDownloads = activeDownloads.filter(d => d.originalIndex !== fileId);
    renderDownloadingList();
    updateTransferCounts();
    if (deleteFiles && !(await deleteTransferPaths([target.savePath]))) return;
    showToast(deleteFiles ? '已取消任务并删除本地文件' : '已取消任务并移除记录', 'success');
    return;
  }

  if (target.category === 'completed') {
    if (!(await persistWebTerminalRemoval('completed', target.terminalItems || []))) return;
    completedDownloads = completedDownloads.filter(item => !(target.terminalItems || []).includes(item));
    syncTransfersToStorage();
    renderCompletedList();
    updateTransferCounts();
    if (deleteFiles && !(await deleteTransferPaths([target.savePath]))) return;
    showToast(deleteFiles ? '已删除记录及本地文件' : '已删除传输记录', 'success');
    return;
  }

  if (target.category === 'failed') {
    if (!(await persistWebTerminalRemoval('failed', target.terminalItems || []))) return;
    failedDownloads = failedDownloads.filter(item => !(target.terminalItems || []).includes(item));
    syncTransfersToStorage();
    renderFailedList();
    updateTransferCounts();
    if (deleteFiles && !(await deleteTransferPaths([target.savePath]))) return;
    showToast(deleteFiles ? '已删除失败记录及残留文件' : '已删除失败记录', 'success');
    return;
  }
}

function deleteCompletedRecord(index) {
  openDeleteTransferModal({ category: 'completed', index });
}

function deleteFailedRecord(index) {
  openDeleteTransferModal({ category: 'failed', index });
}

function clearCompletedDownloads(withFiles = false) {
  if (!completedDownloads.length) return showToast('暂无已完成任务', 'info');
  const confirmMode = withFiles ? 'files' : 'records';
  if (selectedTransferKeys.completed.size > 0) return openDeleteTransferModal({ category: 'selected_completed', confirmMode });
  openDeleteTransferModal({ category: 'all_completed', confirmMode });
}

function clearFailedDownloads(withFiles = false) {
  if (!failedDownloads.length) return showToast('暂无失败任务', 'info');
  const confirmMode = withFiles ? 'files' : 'records';
  if (selectedTransferKeys.failed.size > 0) return openDeleteTransferModal({ category: 'selected_failed', confirmMode });
  openDeleteTransferModal({ category: 'all_failed', confirmMode });
}

let nextTransferId = Date.now();
const resumingTransferIds = new Set();
const selectedTransferKeys = {
  downloading: new Set(),
  completed: new Set(),
  failed: new Set()
};

function getTransferSelectSet(tab = currentTransferSubTab) {
  return selectedTransferKeys[tab] || selectedTransferKeys.downloading;
}

function getVisibleTransferItems(tab = currentTransferSubTab) {
  if (tab === 'downloading') {
    const page = typeof getTransferCurrentPage === 'function' ? getTransferCurrentPage('downloading') : 1;
    const pageSize = typeof TRANSFER_PAGE_SIZE !== 'undefined' ? TRANSFER_PAGE_SIZE : 50;
    const startIdx = (page - 1) * pageSize;
    const matched = activeDownloads.filter(f => matchesTransferSearch(f.name)).slice(startIdx, startIdx + pageSize);
    return matched.map(f => String(f.originalIndex));
  }
  if (tab === 'completed') {
    const page = typeof getTransferCurrentPage === 'function' ? getTransferCurrentPage('completed') : 1;
    const pageSize = typeof TRANSFER_PAGE_SIZE !== 'undefined' ? TRANSFER_PAGE_SIZE : 50;
    const startIdx = (page - 1) * pageSize;
    return completedDownloads.map((item, idx) => ({ item, idx })).filter(({ item }) => matchesTransferSearch(item.name)).slice(startIdx, startIdx + pageSize).map(({ item }) => item);
  }
  if (tab === 'failed') {
    const page = typeof getTransferCurrentPage === 'function' ? getTransferCurrentPage('failed') : 1;
    const pageSize = typeof TRANSFER_PAGE_SIZE !== 'undefined' ? TRANSFER_PAGE_SIZE : 50;
    const startIdx = (page - 1) * pageSize;
    return failedDownloads.map((item, idx) => ({ item, idx })).filter(({ item }) => matchesTransferSearch(item.name)).slice(startIdx, startIdx + pageSize).map(({ item }) => item);
  }
  return [];
}

function pruneTransferSelections() {
  const validDl = new Set([
    ...activeDownloads.map(d => String(d.originalIndex))
  ]);
  for (const k of [...selectedTransferKeys.downloading]) {
    if (!validDl.has(k)) selectedTransferKeys.downloading.delete(k);
  }
  for (const item of [...selectedTransferKeys.completed]) {
    if (!completedDownloads.includes(item)) selectedTransferKeys.completed.delete(item);
  }
  for (const item of [...selectedTransferKeys.failed]) {
    if (!failedDownloads.includes(item)) selectedTransferKeys.failed.delete(item);
  }
}

function syncTransferSelectionUI() {
  pruneTransferSelections();
  const tab = currentTransferSubTab;
  const visible = getVisibleTransferItems(tab);
  const set = getTransferSelectSet(tab);
  const selectedCount = set.size;
  const wrap = document.getElementById('transferSelectAllWrap');
  const cb = document.getElementById('transferSelectAllCheckbox');
  const txt = document.getElementById('transferSelectAllText');
  if (wrap) wrap.style.display = visible.length > 0 ? 'inline-flex' : 'none';
  if (cb) {
    const allVisibleSelected = visible.length > 0 && visible.every(v => set.has(v));
    const someVisibleSelected = visible.some(v => set.has(v));
    cb.checked = allVisibleSelected;
    cb.indeterminate = !allVisibleSelected && someVisibleSelected;
  }
  if (txt) txt.textContent = selectedCount > 0 ? `已选 ${selectedCount}` : '全选';

  const btnPauseAll = document.getElementById('btnPauseAll');
  const btnResumeAll = document.getElementById('btnResumeAll');
  const btnCancelAll = document.getElementById('btnCancelAll');
  const btnRetryAllFailed = document.getElementById('btnRetryAllFailed');
  const btnClearCompleted = document.getElementById('btnClearCompleted');
  const btnClearCompletedAndFiles = document.getElementById('btnClearCompletedAndFiles');
  const btnClearFailed = document.getElementById('btnClearFailed');
  const btnClearFailedAndFiles = document.getElementById('btnClearFailedAndFiles');

  if (tab === 'downloading') {
    const n = selectedTransferKeys.downloading.size;
    if (btnPauseAll) btnPauseAll.textContent = n > 0 ? `⏸ 暂停选中 (${n})` : '⏸ 全部暂停';
    if (btnResumeAll) btnResumeAll.textContent = n > 0 ? `▶ 恢复选中 (${n})` : '▶ 全部恢复';
    if (btnCancelAll) btnCancelAll.textContent = n > 0 ? `✕ 取消选中 (${n})` : '✕ 全部取消';
  } else if (tab === 'completed') {
    const n = selectedTransferKeys.completed.size;
    if (btnClearCompleted) btnClearCompleted.textContent = n > 0 ? `清空记录 (${n})` : '清空记录';
    if (btnClearCompletedAndFiles) btnClearCompletedAndFiles.textContent = n > 0 ? `清空记录和文件 (${n})` : '清空记录和文件';
  } else if (tab === 'failed') {
    const n = selectedTransferKeys.failed.size;
    if (btnRetryAllFailed) btnRetryAllFailed.textContent = n > 0 ? `🔄 重试选中 (${n})` : '🔄 一键重试全部';
    if (btnClearFailed) btnClearFailed.textContent = n > 0 ? `清空记录 (${n})` : '清空记录';
    if (btnClearFailedAndFiles) btnClearFailedAndFiles.textContent = n > 0 ? `清空记录和文件 (${n})` : '清空记录和文件';
  }
}

function toggleTransferItemSelection(tab, keyOrIndex, checked) {
  const set = getTransferSelectSet(tab);
  const item = tab === 'downloading' ? String(keyOrIndex) : (tab === 'completed' ? completedDownloads[keyOrIndex] : failedDownloads[keyOrIndex]);
  if (!item) return;
  if (checked) set.add(item);
  else set.delete(item);
  syncTransferSelectionUI();
}

function toggleSelectAllTransfers(checked) {
  const tab = currentTransferSubTab;
  const set = getTransferSelectSet(tab);
  const visible = getVisibleTransferItems(tab);
  if (checked) visible.forEach(v => set.add(v));
  else visible.forEach(v => set.delete(v));
  if (tab === 'downloading') { renderDownloadingList(); }
  else if (tab === 'completed') renderCompletedList();
  else if (tab === 'failed') renderFailedList();
  syncTransferSelectionUI();
}
function allocateTransferId() {
  const reserved = new Set([...activeDownloads, ...currentQueue, ...Object.values(tabStates).flatMap(state => state.queue || [])].map(file => file.originalIndex));
  while (reserved.has(nextTransferId)) nextTransferId++;
  return nextTransferId++;
}

const resolvingFailedRetries = new WeakSet();
async function retryFailedDownload(index, admitted = false) {
  if (window.api.isElectron === false && transferHistoryConflict) return showToast('请先刷新页面核对服务端任务，再进行重试；不要重复提交', 'error');
  const item = failedDownloads[index];
  if (item?.delivery?.status === 'published-cleanup-failed') {
    showToast('文件已交付到最终目录，仅清理待处理；请核对最终文件，勿重复下载', 'warning');
    return;
  }
  if (!item) return;
  if (!admitted && window.liteTransferIntent) return window.liteTransferIntent.request(() => retryFailedDownload(failedDownloads.indexOf(item), true));
  if (window.api.isElectron === false && transferHistoryConflict) return showToast('请先刷新页面核对服务端任务，再进行重试；不要重复提交', 'error');
  const oldFile = item.fileObj || {};
  const dir = oldFile.targetDir || item.targetDir || item.saveDir || defaultDir;
  if (!dir) return showToast('请先选择下载保存目录', 'error');
  if (/^https:\/\/sra-pub-run-odp\.s3\.amazonaws\.com\/sra\/(ERR|DRR)\d+\//i.test(item.url || oldFile.url || '')) {
    if (resolvingFailedRetries.has(item)) return;
    resolvingFailedRetries.add(item);
    let queuedFiles = [];
    try {
      const accession = (item.url || oldFile.url).split('/')[4];
      const resolved = await window.api.checkSize('sra_raw', accession);
      if (window.api.isElectron === false && transferHistoryConflict) return showToast('请先刷新页面核对服务端任务，再进行重试；不要重复提交', 'error');
      if (!resolved?.length || resolved.some(file => file.format !== 'sra')) throw new Error('未返回同格式的官方 SRA 文件链接');
      const files = resolved.map((source, position) => ({ ...source, networkMode: 'direct', originalIndex: allocateTransferId(), targetDir: dir, status: 'waiting',
        replacesTerminal: position === 0 && item.liveToken ? { originalIndex: item.originalIndex, url: item.url, targetDir: item.targetDir, liveToken: item.liveToken, status: item.status } : undefined }));
      const pos = failedDownloads.indexOf(item);
      if (pos < 0) return;
      failedDownloads.splice(pos, 1);
      queuedFiles = files;
      activeDownloads.push(...files);
      renderFailedList();renderDownloadingList();updateTransferCounts();switchTransferSubTab('downloading');
      await window.api.startDownload(files, dir, '');
    } catch (error) {
      const unknownAcceptance = window.api.isElectron === false && queuedFiles.length > 0;
      if (unknownAcceptance) transferHistoryConflict = true;
      const queuedIds = new Set(queuedFiles.map(file => file.originalIndex));
      activeDownloads = activeDownloads.filter(file => !queuedIds.has(file.originalIndex) || file.status !== 'waiting');
      renderDownloadingList();
      if (!failedDownloads.includes(item)) {
        failedDownloads.unshift(item);
        renderFailedList();updateTransferCounts();
      }
      showToast((unknownAcceptance ? '重试状态未确认，请刷新页面核对服务端任务；不要重复提交：' : '重新查询或启动同格式 SRA 文件失败，原失败记录已保留：') + error.message, 'error');
    } finally {
      resolvingFailedRetries.delete(item);
    }
    return;
  }
  const position = failedDownloads.indexOf(item);
  if (position < 0) return; // A second click must not queue the same failed record twice.
  failedDownloads.splice(position, 1);
  renderFailedList();
  switchTransferSubTab('downloading');
  const file = { ...item, ...oldFile, networkMode: 'direct', name:oldFile.name || item.name, url:item.url || oldFile.url,
    originalIndex:allocateTransferId(), targetDir:dir, status:'waiting', speed:'准备重试...',
    replacesTerminal: item.liveToken ? { originalIndex: item.originalIndex, url: item.url, targetDir: item.targetDir, liveToken: item.liveToken, status: item.status } : undefined };
  // Retry is a new generation. The old terminal capability belongs only in
  // replacesTerminal; it is not an active predecessor of this newly allocated ID.
  delete file.liveToken;
  delete file.predecessorTokens;
  activeDownloads.push(file);
  renderDownloadingList(); updateTransferCounts();
  try { await window.api.startDownload([file], dir, ''); }
  catch (error) {
    if (window.api.isElectron === false) {
      transferHistoryConflict = true;
      // RPC failure does not prove non-acceptance (the response may be lost).
      // Never invent a second paused task; retain the old record for reconciliation.
      activeDownloads = activeDownloads.filter(task => task !== file);
      if (!failedDownloads.includes(item)) failedDownloads.unshift(item);
      renderFailedList();
      showToast('重试状态未确认，请刷新页面核对服务端任务；不要重复提交：' + error.message, 'error');
    } else {
      file.status='paused'; file.speed='';
      showToast('启动失败，任务已保留：' + error.message, 'error');
    }
    renderDownloadingList(); updateTransferCounts();
  }
}

async function retryAllFailedDownloads(snapshot) {
  if (!failedDownloads.length) return;
  const selected = [...selectedTransferKeys.failed].filter(item => failedDownloads.includes(item));
  const queue = snapshot || (selected.length > 0 ? selected : [...failedDownloads]);
  if (!snapshot && window.liteTransferIntent) return window.liteTransferIntent.request(() => retryAllFailedDownloads(queue));
  selectedTransferKeys.failed.clear();
  async function worker() {
    while (queue.length) {
      const item=queue.shift(), index=failedDownloads.indexOf(item);
      if (index >= 0) await retryFailedDownload(index, true);
    }
  }
  await Promise.all(Array.from({length:Math.min(maxConcurrentDownloadsSetting || 5, queue.length)}, worker));
}

function cancelSingleDownload(fileId) {
  openDeleteTransferModal({ category: 'active', fileId });
}

// 暂停单个普通下载任务:主进程挂起 axel 进程(SIGSTOP 原地冻结,进度零丢失)。
// suspended=true 时本地直接置为暂停态;排队/重试间隙的任务由 download-status 'paused' 事件回传
async function pauseSingleDownload(fileId) {
  const item = activeDownloads.find(d => d.originalIndex === fileId);
  if (!item) return;
  if (item.status === 'paused') { resumeSingleDownload(fileId); return; }
  try {
    const r = await window.api.pauseDownload(fileId);
    if (r && r.success) {
      if (r.suspended) {
        item.status = 'paused';
        item.speed = '';
        renderDownloadingList();
        updateTransferCounts();
      }
      showToast('已暂停,断点已保留,可随时恢复续传', 'success');
    } else {
      showToast((r && r.error) || '暂停失败', 'error');
    }
  } catch (e) {
    showToast('暂停失败: ' + e.message, 'error');
  }
}

// 恢复单个已暂停任务:优先唤醒被挂起的进程(原地继续);无挂起进程时重新发起下载走断点续传
async function resumeSingleDownload(fileId, admitted = false) {
  if (!admitted && window.liteTransferIntent) {
    const task = activeDownloads.find(item => item.originalIndex === fileId && item.status === 'paused');
    if (!task) return;
    return window.liteTransferIntent.request(() => activeDownloads.includes(task) && resumeSingleDownload(fileId, true));
  }
  if (resumingTransferIds.has(fileId)) return;
  resumingTransferIds.add(fileId);
  try { await resumeTransferFile(fileId); }
  finally { resumingTransferIds.delete(fileId); }
}
async function resumeTransferFile(fileId) {
  const file = activeDownloads.find(d => d.originalIndex === fileId);
  if (!file) return;
  if (file.status !== 'paused') return;
  try {
    const r = await window.api.resumeDownload(fileId);
    if (r && r.success === false) { showToast(r.error || '恢复失败，任务已保留', 'error'); return; }
    if (r && r.resumed) {
      file.status = 'downloading';
      file.speed = '恢复中...';
      renderDownloadingList();
      updateTransferCounts();
      showToast(`已恢复 ${file.name}`, 'success');
      return;
    }
  } catch (e) { showToast('恢复失败，任务已保留：' + e.message, 'error'); return; }
  const dir = file.targetDir || defaultDir || (document.getElementById('targetDirInput') ? document.getElementById('targetDirInput').value.trim() : '');
  if (!dir) {
    showToast('请先选择下载的保存目标路径', 'error');
    return;
  }
  file.networkMode = 'direct';
  file.status = 'waiting';
  delete file.startupError;
  file.speed = '准备恢复...';
  renderDownloadingList();
  updateTransferCounts();
  showToast(`正在恢复 ${file.name},从断点继续下载...`, 'info');
  try {
    const { replacesTerminal, predecessorTokens, ...resumableFile } = file;
    await window.api.startDownload([{ ...resumableFile, networkMode: 'direct' }], dir, '');
  } catch (e) {
    file.status = 'paused'; file.speed = '';
    renderDownloadingList(); updateTransferCounts();
    showToast('启动失败，任务已保留：' + e.message, 'error');
  }
}

// ---- 全部任务操作(参考成熟下载器:全部暂停/全部恢复/全部取消，支持仅操作勾选项) ----
async function pauseAllDownloads() {
  let acted = false;
  const sel = selectedTransferKeys.downloading;
  const hasSelection = sel.size > 0;
  for (const t of activeDownloads) {
    if (hasSelection && !sel.has(String(t.originalIndex))) continue;
    if (t.status === 'paused' || t.status === 'completed' || t.status === 'failed') continue;
    try {
      const r = await window.api.pauseDownload(t.originalIndex);
      if (r && r.success) {
        if (r.suspended) { t.status = 'paused'; t.speed = ''; }
        acted = true;
      }
    } catch (e) {}
  }
  renderDownloadingList();
  updateTransferCounts();
  showToast(acted ? (hasSelection ? '已暂停选中任务' : '已暂停全部任务') : '没有可暂停的任务', acted ? 'success' : 'info');
}

async function resumeAllDownloads() {
  const sel = selectedTransferKeys.downloading;
  const hasSelection = sel.size > 0;
  const pausedAxel = activeDownloads.filter(d => d.status === 'paused' && (!hasSelection || sel.has(String(d.originalIndex))));
  if (!pausedAxel.length) {
    showToast('没有已暂停的任务', 'info');
    return;
  }
  const run = () => Promise.all(pausedAxel.filter(task => activeDownloads.includes(task)).map(task => resumeSingleDownload(task.originalIndex, true)));
  return window.liteTransferIntent ? window.liteTransferIntent.request(run) : run();
}

async function cancelAllDownloads() {
  const sel = selectedTransferKeys.downloading;
  const hasSelection = sel.size > 0;
  const targetAxel = hasSelection ? activeDownloads.filter(d => sel.has(String(d.originalIndex))) : [...activeDownloads];
  if (!targetAxel.length) {
    showToast('没有可取消的任务', 'info');
    return;
  }
  if (targetAxel.length) {
    const cancelSet = new Set(targetAxel.map(d => d.originalIndex));
    targetAxel.forEach((d) => { try { window.api.cancelDownload(d.originalIndex); } catch (e) {} });
    if (!hasSelection) {
      try { window.api.cancelAllDownloadsSignal(); } catch (e) {}
    }
    // 立即清理本地已暂停/未启动/排队中的任务卡片，确保点击全部取消立刻生效
    activeDownloads = activeDownloads.filter(d => !cancelSet.has(d.originalIndex));
  }
  sel.clear();
  const errorBox = document.getElementById('transferBatchError');
  if (errorBox && activeDownloads.length === 0) {
    errorBox.hidden = true;
    errorBox.textContent = '';
  }
  renderDownloadingList();
  updateTransferCounts();
  showToast(hasSelection ? '已取消选中任务' : '已取消全部任务', 'info');
}

function syncMaxConcurrentControls(value) {
  const select = document.getElementById('settingsMaxConcurrent');
  const customInput = document.getElementById('settingsMaxConcurrentCustom');
  const n = Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 5;
  maxConcurrentDownloadsSetting = n;
  if (!select) return;
  const preset = ['1', '2', '3', '4', '5'].includes(String(n));
  if (preset) {
    select.value = String(n);
    if (customInput) {
      customInput.style.display = 'none';
      customInput.value = '';
    }
  } else {
    select.value = 'custom';
    if (customInput) {
      customInput.style.display = 'inline-block';
      customInput.value = String(n);
    }
  }
}

async function persistMaxConcurrent(n) {
  maxConcurrentDownloadsSetting = Number.isSafeInteger(Number(n)) && Number(n) > 0 ? Number(n) : 5;
  try {
    await window.api.saveSettings({ maxConcurrent: maxConcurrentDownloadsSetting });
    showToast(`同时下载数量已修改为：${maxConcurrentDownloadsSetting}`, 'success');
  } catch (err) {
    console.error('保存并发设置失败:', err);
  }
}

async function changeMaxConcurrent(val) {
  const customInput = document.getElementById('settingsMaxConcurrentCustom');
  if (val === 'custom') {
    if (customInput) {
      customInput.style.display = 'inline-block';
      customInput.focus();
      if (!customInput.value) customInput.value = String(maxConcurrentDownloadsSetting || 5);
    }
    return;
  }
  if (customInput) customInput.style.display = 'none';
  await persistMaxConcurrent(val);
}

async function changeMaxConcurrentCustom(val) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n) || n < 1) {
    showToast('请输入大于等于 1 的正整数', 'error');
    return;
  }
  syncMaxConcurrentControls(n);
  await persistMaxConcurrent(n);
}
window.changeMaxConcurrentCustom = changeMaxConcurrentCustom;

// Persist every transfer category, independently of the current login/network state.
var transfersReady = false;
var transferSaveTimer = null;
var lastTransferSnapshot = '';
var transferSaveErrorShown = false;
var transferHistoryConflict = false;
var transferEvidenceProtected = false;

function isTransferEvidenceProtection(error) {
  // Electron invoke drops custom codes. Accept only the host policy's exact
  // controlled message, optionally wrapped by this specific IPC channel.
  const message = '传输记录包含主机校验证据，禁止客户端覆盖，请使用主机受控管理入口';
  return error?.code === 'TRANSFER_EVIDENCE_PROTECTED' || error?.message === message ||
    (window.api.isElectron !== false && error?.message === "Error invoking remote method 'save-transfers-history': Error: " + message);
}

function showTransferEvidenceProtection() {
  showToast('传输记录含宿主校验证据，当前受保护；已暂停自动保存及记录删除，证据未删除。暂停、继续和取消下载仍可使用', 'warning');
}

function protectTransferEvidence() {
  transferEvidenceProtected = true;
  clearTimeout(transferSaveTimer); transferSaveTimer = null;
  showTransferEvidenceProtection();
}

var transferEventRevision = 0;
var transferRecovery = null;

// A snapshot racing an SSE event/open must never replace newer page state.
// Bound retries so a busy stream fails closed rather than spinning forever.
async function readStableTransferHistory() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const observed = transferEventRevision;
    const history = await window.api.getTransfersHistory();
    if (observed === transferEventRevision) return { history, observed };
  }
  throw Error('传输状态在读取期间持续变化，请稍后重试');
}

if (window.api.isElectron === false && window.api.onTransferConnectionOpen) {
  window.api.onTransferConnectionOpen(() => {
    transferEventRevision++;
    transferHistoryConflict = true;
    clearTimeout(transferSaveTimer); transferSaveTimer = null;
    // Before startup the normal load performs the stable read. After startup
    // reuse recovery, including when the same EventSource opens repeatedly.
    if (transfersReady) recoverTransferHistory();
  });
}

function recoverTransferHistory() {
  transferHistoryConflict = true;
  clearTimeout(transferSaveTimer); transferSaveTimer = null;
  if (transferRecovery) return transferRecovery;
  transferRecovery = (async () => {
    try {
      const stable = await readStableTransferHistory();
      if (stable.observed !== transferEventRevision) throw Error('传输状态在读取后变化');
      const history = stable.history;
      if (!history || !['active', 'completed', 'failed'].every(key => Array.isArray(history[key]))) throw Error('传输记录格式无效');
      const authoritativeTasks = [...history.active, ...history.completed, ...history.failed];
      const uncovered = activeDownloads.filter(task => !task.isUpdate).some(task => !authoritativeTasks.some(remote =>
        remote.url === task.url && remote.targetDir === task.targetDir &&
        (task.liveToken ? (task.liveToken === remote.liveToken || remote.predecessorTokens?.includes(task.liveToken)) : remote.originalIndex === task.originalIndex) &&
        // A persisted token identifies an accepted task even after server restart.
        // loadTransferHistory demotes non-live active rows to paused, never resumes.
        (task.liveToken || remote.live === true || ['completed', 'failed', 'cancelled'].includes(remote.status))));
      const uncoveredTerminal = [['completed', completedDownloads], ['failed', failedDownloads]].some(([field, local]) => local.some(task =>
        !history[field].some(remote => task.liveToken
          ? task.liveToken === remote.liveToken
          : task.url === remote.url && task.name === remote.name && task.savePath === remote.savePath)));
      if (uncovered || uncoveredTerminal) throw Object.assign(Error('页面仍有未被服务端确认的任务，已保留'), { code: 'TRANSFER_LOCAL_TASK_UNCONFIRMED' });
      // Authoritative application has no asynchronous read; do not yield between
      // applying it and releasing the conflict freeze.
      loadTransferHistory({}, history);
      lastTransferSnapshot = JSON.stringify(transferSnapshot());
      transferHistoryConflict = false;
      renderDownloadingList(); renderCompletedList(); renderFailedList(); updateTransferCounts();
    } catch (error) {
      showToast(error.code === 'TRANSFER_LOCAL_TASK_UNCONFIRMED'
        ? '页面仍有未确认或仅本地保留的任务，请保留当前页面并核对服务端；暂勿刷新或重复提交'
        : '传输记录已更新，请刷新页面读取最新状态；服务端下载不会停止', 'error');
    } finally { transferRecovery = null; }
  })();
  return transferRecovery;
}

function transferSnapshot() {
  return {
    version: 2,
    completed: completedDownloads.map(({ md5Progress, ...item }) => item),
    failed: failedDownloads,
    active: activeDownloads.filter(t => !t.isUpdate).map(t => ({ ...t, targetDir: t.targetDir || defaultDir })),
    extraction: []
  };
}

function syncTransfersToStorage() {
  if (!transfersReady || transferHistoryConflict || transferEvidenceProtected) return;
  clearTimeout(transferSaveTimer); transferSaveTimer = null;
  const snapshot = transferSnapshot();
  const serialized = JSON.stringify(snapshot);
  if (serialized === lastTransferSnapshot) return;
  lastTransferSnapshot = serialized;
  try { localStorage.setItem('transfer_history_v2', serialized); } catch (_) {}
  if (window.api && window.api.saveTransfersHistory) {
    window.api.saveTransfersHistory(snapshot).catch(err => {
      lastTransferSnapshot = '';
      if (isTransferEvidenceProtection(err)) { protectTransferEvidence(); return; }
      if (err.code === 'TRANSFER_HISTORY_SUPERSEDED') { scheduleTransferSave(); return; }
      console.error('保存传输记录失败:', err.message);
      if (err.code === 'TRANSFER_HISTORY_CONFLICT' || err.code === 'TRANSFER_HISTORY_NOT_LOADED') {
        transferHistoryConflict = true;
        clearTimeout(transferSaveTimer); transferSaveTimer = null;
        if ((window.api.isElectron === false || window.__BIODL_NATIVE_HISTORY_RECOVERY__ === true) && err.code === 'TRANSFER_HISTORY_CONFLICT') recoverTransferHistory();
        else showToast('传输记录已更新，请刷新页面读取最新状态；服务端下载不会停止', 'error');
        return;
      }
      if (!transferSaveErrorShown) {
        transferSaveErrorShown = true;
        showToast('传输记录保存失败，请检查数据目录权限或剩余空间', 'error');
      }
    });
  }
}

function scheduleTransferSave() {
  if (transfersReady && !transferHistoryConflict && !transferEvidenceProtected && !transferSaveTimer) transferSaveTimer = setTimeout(syncTransfersToStorage, 1000);
}

window.addEventListener('beforeunload', () => {
  if (!transfersReady || transferHistoryConflict || transferEvidenceProtected) return;
  syncTransfersToStorage();
  // Electron waits for this synchronous acknowledgement before destroying the renderer.
  try {
    const result = window.api.flushTransfersHistory(transferSnapshot());
    if (result?.success === false && isTransferEvidenceProtection({ message: result.error })) protectTransferEvidence();
    if (result && typeof result.catch === 'function') result.catch(error => {
      if (isTransferEvidenceProtection(error)) protectTransferEvidence();
    });
  } catch (error) { if (isTransferEvidenceProtection(error)) protectTransferEvidence(); }
});

async function loadTransferHistory(settings = {}, authoritative) {
  if (transfersReady && !authoritative) return;
  let history = authoritative;
  const hostLiveHistory = window.api.isElectron === false || window.__BIODL_NATIVE_HISTORY_RECOVERY__ === true;
  try {
    if (!authoritative && window.api && window.api.getTransfersHistory) {
      if (hostLiveHistory) {
        const stable = await readStableTransferHistory();
        if (stable.observed !== transferEventRevision) throw Error('传输状态在读取后变化');
        history = stable.history;
      } else history = await window.api.getTransfersHistory();
    }
  } catch (e) {
    console.error('读取传输记录失败:', e.message);
    if (hostLiveHistory) {
      transferHistoryConflict = true;
      showToast('传输记录读取失败，已暂停页面保存；请保留页面并在连接恢复后核对，暂勿重复提交', 'error');
      return;
    }
  }
  // An existing empty file is authoritative: clearing history must not resurrect old localStorage data.
  if (!authoritative && (!history || history.exists === false || (history.legacy && !history.completed.length && !history.failed.length && !history.active.length && !(history.extraction || []).length))) {
    try {
      const cached = localStorage.getItem('transfer_history_v2');
      history = cached ? JSON.parse(cached) : {
        completed: JSON.parse(localStorage.getItem('completed_downloads') || '[]'),
        failed: JSON.parse(localStorage.getItem('failed_downloads') || '[]')
      };
    } catch (e) { console.error('读取备用传输记录失败:', e.message); }
  }
  const entries = key => Array.isArray(history && history[key]) ? history[key].filter(t => t && typeof t === 'object') : [];
  completedDownloads = entries('completed').map(({ md5Progress, ...item }) => item);
  failedDownloads = entries('failed');
  // Only the headless server's current projection can attest to live ownership.
  // Old process history remains paused and never starts implicitly.
  const firstId = Date.now();
  const active = entries('active').filter(t => !t.isUpdate && !['completed','failed','cancelled'].includes(t.status));
  const liveIds = new Set(active.filter(t => hostLiveHistory && t.live === true && Number.isSafeInteger(t.originalIndex)).map(t => t.originalIndex));
  let restoredId = firstId;
  activeDownloads = active.map(t => {
    const live = hostLiveHistory && t.live === true && Number.isSafeInteger(t.originalIndex);
    while (liveIds.has(restoredId)) restoredId++;
    return { ...t, networkMode: 'direct', originalIndex: live ? t.originalIndex : restoredId++,
      status: live ? t.status : 'paused', speed: live ? (t.speed || '') : '',
      live, targetDir: t.targetDir || settings.defaultDir || '', restored: !live };
  });
  transfersReady = true;
  if (hostLiveHistory) transferHistoryConflict = false;
}

// 载入历史与并发数
async function initTransfersAndSettings(settings) {
  await loadTransferHistory(settings || {});

  // 2. 载入并发数量设置
  syncMaxConcurrentControls(settings?.maxConcurrent);

  lowPowerModeSetting = Boolean(settings && settings.lowPowerMode);
  const lowPowerToggle = document.getElementById('settingsLowPowerToggle');
  if (lowPowerToggle) lowPowerToggle.checked = lowPowerModeSetting;

  const cncbEnabled = document.getElementById('cncbRecoveryEnabled'); if (cncbEnabled) cncbEnabled.checked = settings?.cncbRecoveryEnabled !== false;
  const cncbConnections = document.getElementById('cncbRecoveryConnections'); if (cncbConnections) cncbConnections.value = settings.cncbRecoveryConnections || 2;
  const deepIntegrityToggle = document.getElementById('settingsDeepIntegrityToggle');
  if (deepIntegrityToggle) deepIntegrityToggle.checked = Boolean(settings && settings.deepIntegrityCheck);
  const stagingToggle=document.getElementById('settingsStagingToggle');
  if(stagingToggle) stagingToggle.checked=Boolean(settings.stagingEnabled);
  const stagingOptions=document.getElementById('stagingOptions');if(stagingOptions)stagingOptions.hidden=!settings.stagingEnabled;
  const stagingPath=document.getElementById('settingsStagingDir');if(stagingPath)stagingPath.value=settings.stagingDir||'';
  if (typeof renderDismissedStagingSummary === 'function') renderDismissedStagingSummary(settings.dismissedStagingVolumes || []);
  if (settings.stagingEnabled && settings.stagingDir && typeof refreshLiteStagingHint === 'function') void refreshLiteStagingHint(settings.stagingDir);
  loadDownloadEngineSettings(settings || {});

  // 3. 载入诊断日志开关设置
  const toggle = document.getElementById('settingsLoggingToggle');
  if (toggle) {
    toggle.checked = (settings && settings.loggingEnabled) || false;
  }

  renderCompletedList();
  renderFailedList();
  renderDownloadingList();
  updateTransferCounts();
}

// ==========================================
function sourceWaitingText(phase) {
  return phase === 'source-cooldown' ? 'CNCB 源站冷却中' : phase === 'source-queue' ? '等待 CNCB 同源任务' : '排队中...';
}

// 【全局 IPC 进度监听事件绑定】
// ==========================================
function handleDownloadStatus(data) {
  transferEventRevision++;
  const { index, status, fileName, savePath } = data;
  if ((window.api.isElectron === false || window.__BIODL_NATIVE_HISTORY_RECOVERY__ === true) && data.liveToken) {
    const local = activeDownloads.find(item => item.originalIndex === index);
    if (!local || (local.liveToken && local.liveToken !== data.liveToken)) {
      // Unknown cross-page generations are only hints to read server history;
      // never treat an event payload as proof of predecessor coverage.
      if (transfersReady) recoverTransferHistory();
      return;
    }
  }
  if (data.historySaveError && !transferSaveErrorShown) {
    transferSaveErrorShown = true;
    showToast('下载状态已更新，但传输记录未能持久保存；请检查数据目录权限或剩余空间，不要重复下载', 'error');
  }
  
  const queueIndex = currentQueue.findIndex(file => file.originalIndex === index);
  // 1. 更新下载中心的队列 UI
  const fill = document.getElementById(`progress-fill-${queueIndex}`);
  const pct = document.getElementById(`progress-pct-${queueIndex}`);
  const txt = document.getElementById(`status-text-${queueIndex}`);
  
  if (txt) {
    if (status === 'waiting') {
      txt.className = 'item-status';
      txt.innerText = sourceWaitingText(data.phase);
      const speedEl = document.getElementById(`speed-text-${queueIndex}`);
      if (speedEl) speedEl.innerText = data.speed || '';
    } else if (status === 'downloading') {
      txt.className = 'item-status status-downloading';
      txt.innerText = data.phase === 'verifying' ? '正在校验文件' : data.phase === 'preparing' ? '正在准备下载' : data.phase === 'connecting' ? '正在连接下载源' : '正在高速下载';
      if (data.speed) {
        const speedEl = document.getElementById(`speed-text-${queueIndex}`);
        if (speedEl) speedEl.innerText = data.speed;
      }
    } else if (status === 'completed') {
      txt.className = 'item-status status-completed';
      txt.innerText = data.verification && data.verification.status === 'mismatch' ? '已保存 · MD5 待核对' : data.verification && data.verification.status === 'unavailable' ? '已保存 · MD5 未核验' : '下载完成';
      if (fill) fill.style.width = '100%';
      if (pct) pct.innerText = '100%';
      const speedEl = document.getElementById(`speed-text-${queueIndex}`);
      if (speedEl) speedEl.innerText = data.speed || '已保存';
    } else if (status === 'failed') {
      txt.className = 'item-status status-failed';
      txt.innerText = '下载失败';
      const speedEl = document.getElementById(`speed-text-${queueIndex}`);
      if (speedEl) speedEl.innerText = data.speed || '下载失败';
    } else if (status === 'cancelled') {
      txt.className = 'item-status status-failed';
      txt.innerText = '已取消';
      const speedEl = document.getElementById(`speed-text-${queueIndex}`);
      if (speedEl) speedEl.innerText = '已取消';
    }
  }

  // 2. 更新传输中心的正在下载/已完成任务状态
  const activeItem = activeDownloads.find(d => d.originalIndex === index);
  if (activeItem) {
    activeItem.status = status;
    activeItem.phase = data.phase || null;
    updateConnectionSample(activeItem, data, queueIndex);
    if (data.liveToken) activeItem.liveToken = data.liveToken;
    if (data.targetDir) activeItem.targetDir = data.targetDir;
    if (data.md5) activeItem.md5 = data.md5;
    if (data.size > 0) activeItem.size = data.size;
    if (data.verification) activeItem.verification = data.verification;
    if (data.delivery) activeItem.delivery = data.delivery;
    if (savePath) activeItem.savePath = savePath;
    if (data.engine) activeItem.engine = data.engine;
    // A remembered selection, not a trusted journal binding. Main rechecks the
    // exact URL capability and any disk checkpoint before starting a transport.
    if (data.rangeTransport === null || ['axios', 'curl-range'].includes(data.rangeTransport)) activeItem.rangeTransport = data.rangeTransport;
    if (data.backupPath) activeItem.backupPath = data.backupPath;
    if (data.redownloadPrepared) activeItem.redownloadMismatch = false;
    if (data.speed) activeItem.speed = data.speed;
    
    if (status === 'completed') {
      activeItem.percentage = 100;
      const completedItem = {
        originalIndex: activeItem.originalIndex, targetDir: activeItem.targetDir, liveToken: activeItem.liveToken, status: 'completed',
        name: activeItem.name,
        url: activeItem.url,
        size: activeItem.size,
        savePath: savePath || '',
        completedAt: new Date().toLocaleString(),
        skip: (data.speed && data.speed.includes('跳过')),
        folder: activeItem.folder,
        type: activeItem.type,
        md5: activeItem.md5, verification: activeItem.verification, delivery: activeItem.delivery, engine: activeItem.engine, rangeTransport: activeItem.rangeTransport, backupPath: activeItem.backupPath,
        fileObj: { name: activeItem.name, url: activeItem.url, size: activeItem.size, md5: activeItem.md5, folder: activeItem.folder, type: activeItem.type, originalIndex: activeItem.originalIndex, targetDir: activeItem.targetDir, redownloadMismatch: activeItem.redownloadMismatch, backupPath: activeItem.backupPath, networkMode: 'direct', engine: activeItem.engine, rangeTransport: activeItem.rangeTransport, source: activeItem.source, format: activeItem.format, sourceDiscovery: activeItem.sourceDiscovery, run: activeItem.run, hraAccession: activeItem.hraAccession, transport: activeItem.transport, isFtp: activeItem.isFtp }
      };
      completedDownloads = completedDownloads.filter(item => window.api.isElectron === false
        ? !(completedItem.liveToken && item.liveToken === completedItem.liveToken)
        : !savePath || transferPathKey(item.savePath) !== transferPathKey(savePath));
      completedDownloads.unshift(completedItem);
      activeDownloads = activeDownloads.filter(d => d.originalIndex !== index);
      renderCompletedList();
      renderDownloadingList();
      if (typeof pendingPluginDownloads !== 'undefined' && activeItem.url && pendingPluginDownloads.has(activeItem.url) && savePath) {
        const meta = pendingPluginDownloads.get(activeItem.url);
        pendingPluginDownloads.delete(activeItem.url);
        if (typeof autoInstallDownloadedPlugin === 'function') void autoInstallDownloadedPlugin(meta, savePath);
      }
    } else if (status === 'failed') {
      const failedItem = {
        targetDir: activeItem.targetDir, liveToken: activeItem.liveToken, status: 'failed',
        name: activeItem.name,
        url: activeItem.url,
        size: activeItem.size,
        failedReason: data.speed || '下载失败，请查看本地诊断日志；原文件和断点已保留',
        failedAt: new Date().toLocaleString(),
        originalIndex: activeItem.originalIndex,
        folder: activeItem.folder,
        type: activeItem.type,
        savePath: savePath || '', md5: activeItem.md5, verification: activeItem.verification, delivery: activeItem.delivery, engine: activeItem.engine, rangeTransport: activeItem.rangeTransport, backupPath: activeItem.backupPath,
        fileObj: { name: activeItem.name, url: activeItem.url, size: activeItem.size, md5: activeItem.md5, folder: activeItem.folder, type: activeItem.type, originalIndex: activeItem.originalIndex, targetDir: activeItem.targetDir, redownloadMismatch: activeItem.redownloadMismatch, backupPath: activeItem.backupPath, networkMode: 'direct', engine: activeItem.engine, rangeTransport: activeItem.rangeTransport, source: activeItem.source, format: activeItem.format, sourceDiscovery: activeItem.sourceDiscovery, run: activeItem.run, hraAccession: activeItem.hraAccession, transport: activeItem.transport, isFtp: activeItem.isFtp }
      };
      failedDownloads.unshift(failedItem);
      activeDownloads = activeDownloads.filter(d => d.originalIndex !== index);
      renderFailedList();
      renderDownloadingList();
      showToast(activeItem.delivery?.status === 'published-cleanup-failed'
        ? `文件 ${activeItem.name} 已交付，清理待处理；请核对最终文件，勿重复下载`
        : `文件 ${activeItem.name} 下载失败，已移至【下载失败】选项卡`, activeItem.delivery?.status === 'published-cleanup-failed' ? 'warning' : 'error');
    } else if (status === 'cancelled') {
      activeDownloads = activeDownloads.filter(d => d.originalIndex !== index);
      renderDownloadingList();
    } else if (status === 'paused') {
      // 暂停:卡片保留并切换为"恢复"形态(断点已保留)
      activeItem.status = 'paused';
      activeItem.speed = '';
      renderDownloadingList();
      showToast(`文件 ${activeItem.name} 已暂停,断点已保留`, 'info');
    } else {
      activeItem.status = status === 'waiting' ? 'waiting' : 'downloading';
      const transStatus = document.getElementById(`trans-status-${index}`);
      const transSpeed = document.getElementById(`trans-speed-${index}`);
      if (transStatus) {
        transStatus.innerText = status === 'waiting' ? sourceWaitingText(data.phase) : data.phase === 'verifying' ? '正在校验文件' : data.phase === 'preparing' ? '正在准备下载' : data.phase === 'connecting' ? '正在连接下载源' : '正在高速下载';
      }
      const etaEl = document.getElementById(`trans-eta-${index}`);
      if (etaEl && data.phase) etaEl.innerText = '';
      if (transSpeed && data.speed) {
        transSpeed.innerText = data.speed;
      }
    }
    updateTransferCounts();
  }
}
window.api.onDownloadStatus(handleDownloadStatus);

window.api.onDownloadProgress((data) => {
  transferEventRevision++;
  const { index, percentage, speed, receivedBytes, totalBytes } = data;
  if (activeDownloads.some(item => item.originalIndex === index && item.status === 'paused')) return;
  if ((window.api.isElectron === false || window.__BIODL_NATIVE_HISTORY_RECOVERY__ === true) && data.liveToken) {
    const local = activeDownloads.find(item => item.originalIndex === index);
    if (!local || (local.liveToken && local.liveToken !== data.liveToken)) {
      if (transfersReady) recoverTransferHistory();
      return;
    }
  }
  const queueIndex = currentQueue.findIndex(file => file.originalIndex === index);

  // 1. 更新下载中心的队列 UI
  if (percentage != null) {
    const fill = document.getElementById(`progress-fill-${queueIndex}`);
    const pct = document.getElementById(`progress-pct-${queueIndex}`);
    if (fill) fill.style.width = percentage + '%';
    if (pct) pct.innerText = percentage + '%';
  }
  if (speed != null) {
    const speedEl = document.getElementById(`speed-text-${queueIndex}`);
    if (speedEl) speedEl.innerText = '当前速度: ' + speed;
  }

  const queueStatus = document.getElementById(`status-text-${queueIndex}`);
  if (queueStatus) queueStatus.innerText = '正在高速下载';

  // 2. 更新传输中心 UI
  const activeItem = activeDownloads.find(d => d.originalIndex === index);
  if (activeItem) {
    if (percentage !== null && percentage !== undefined) {
      activeItem.percentage = percentage;
    }
    if (receivedBytes != null) {
      activeItem.receivedBytes = receivedBytes;
      activeItem.receivedBytesApproximate = Boolean(data.receivedBytesApproximate);
    }
    if (totalBytes != null) {
      activeItem.totalBytes = totalBytes;
    }
    if (data.engine) activeItem.engine = data.engine;
    // A remembered selection, not a trusted journal binding. Main rechecks the
    // exact URL capability and any disk checkpoint before starting a transport.
    if (data.rangeTransport === null || ['axios', 'curl-range'].includes(data.rangeTransport)) activeItem.rangeTransport = data.rangeTransport;
    activeItem.phase = 'transferring';
    updateConnectionSample(activeItem, data, queueIndex);
    const view = transferProgressView(activeItem);
    activeItem.percentage = view.percentage;
    const statusEl = document.getElementById(`trans-status-${index}`);
    if (statusEl && activeItem.status !== 'paused') statusEl.innerText = data.engine === 'native' && data.connections != null
      ? `下载中 · 当前并发上限 ${data.connections} / ${data.connectionLimit || 16}` : '正在高速下载';
    const fill = document.getElementById(`trans-progress-fill-${index}`);
    const sizeEl = document.getElementById(`trans-size-${index}`);
    const pctEl = document.getElementById(`trans-pct-${index}`);
    if (fill) fill.style.width = (activeItem.percentage || 0) + '%';
    if (pctEl) pctEl.innerText = (activeItem.percentage || 0) + '%';
    if (sizeEl) {
      const { total: totalSize, received: receivedSize } = view;
      sizeEl.innerText = (view.approximate ? '约 ' : '') + (totalSize > 0 ? `${formatBytes(receivedSize)} / ${formatBytes(totalSize)}` : formatBytes(receivedSize));
    }
    if (speed !== null && speed !== undefined) {
      activeItem.speed = speed;
      activeItem.lastSpeedUpdateAt = Date.now();
      const speedEl = document.getElementById(`trans-speed-${index}`);
      if (speedEl) speedEl.innerText = speed;
    }
    // 实时估算剩余时间(ETA)
    const etaEl = document.getElementById(`trans-eta-${index}`);
    if (etaEl) {
      const { total: totalSize, received: receivedSize } = view;
      etaEl.innerText = computeEta(totalSize > 0 ? totalSize - receivedSize : 0, activeItem.speed);
    }
    updateGlobalTotalSpeed();
    scheduleTransferSave();
  }
});

// External engines may go silent while reconnecting. Never leave their last
// non-zero speed painted indefinitely when no new progress has arrived.
if (typeof setInterval === 'function') setInterval(() => {
  let changed = false;
  for (const item of activeDownloads) {
    if (item.lastSpeedUpdateAt && Date.now() - item.lastSpeedUpdateAt > 3000 && parseSpeedToBytes(item.speed) > 0) {
      item.speed = '0 B/s';
      const speed = document.getElementById(`trans-speed-${item.originalIndex}`);
      const eta = document.getElementById(`trans-eta-${item.originalIndex}`);
      if (speed) speed.innerText = '0 B/s';
      if (eta) eta.innerText = '';
      changed = true;
    }
  }
  if (changed) updateGlobalTotalSpeed();
}, 1000);

// 绑定到 window 暴露给 HTML 属性
window.toggleMoreMenu = toggleMoreMenu;
window.selectMoreType = selectMoreType;
window.openDownloadsDirectory = openDownloadsDirectory;
window.switchTransferSubTab = switchTransferSubTab;
window.changeMaxConcurrent = changeMaxConcurrent;
window.openCompletedRecord = openCompletedRecord;
window.openCompletedFile = openCompletedFile;
window.deleteCompletedRecord = deleteCompletedRecord;
window.clearCompletedDownloads = clearCompletedDownloads;
window.resetBioProjectColWidths = resetBioProjectColWidths;
window.deleteFailedRecord = deleteFailedRecord;
window.clearFailedDownloads = clearFailedDownloads;
window.retryFailedDownload = retryFailedDownload;
window.retryAllFailedDownloads = retryAllFailedDownloads;
window.cancelSingleDownload = cancelSingleDownload;
window.pauseSingleDownload = pauseSingleDownload;
window.resumeSingleDownload = resumeSingleDownload;
window.pauseAllDownloads = pauseAllDownloads;
window.resumeAllDownloads = resumeAllDownloads;
window.cancelAllDownloads = cancelAllDownloads;
window.cancelDownload = cancelDownload;
window.changeTransferPage = changeTransferPage;
window.onTransferSearch = onTransferSearch;
window.initTransfersAndSettings = initTransfersAndSettings;

// ==========================================
// 【本地诊断日志】
// ==========================================


// ==========================================
// 【诊断日志系统管理 (v1.4.5)】
// ==========================================

async function toggleLogging(checked) {
  try {
    const oldSettings = await window.api.getSettings();
    await window.api.saveSettings({ loggingEnabled: checked });
    
    // 如果是关闭日志，且之前是开启状态，主动提示用户上报刚刚生成的错误日志
    if (!checked && oldSettings.loggingEnabled) {
      const logs = await window.api.getLogsList();
      if (logs && logs.length > 0) {
        setTimeout(() => {
          if (confirm('检测到您刚刚关闭了日志记录。是否需要打开日志管理器，查看刚刚捕获的下载错误日志？')) {
            openLogManagerModal();
          }
        }, 300);
      }
    }
    showToast(checked ? '已启用详细下载诊断日志' : '已关闭下载诊断日志');
  } catch (err) {
    console.error('Failed to toggle logging settings:', err);
  }
}

async function toggleLowPowerMode(checked) {
  try {
    lowPowerModeSetting = Boolean(checked);
    await window.api.saveSettings({ lowPowerMode: lowPowerModeSetting });
    showToast(lowPowerModeSetting
      ? '已开启低功耗模式：单文件最多16线程、全任务最多32连接'
      : '已恢复正常模式：单文件最高32线程、全任务最高64连接');
    if (currentQueue.length) renderQueue();
  } catch (err) {
    console.error('Failed to toggle low power mode:', err);
  }
}


async function saveCncbRecoverySettings() {
  const enabled = document.getElementById('cncbRecoveryEnabled').checked;
  const connections = Number(document.getElementById('cncbRecoveryConnections').value);
  if (!Number.isInteger(connections) || connections < 2 || connections > 16) { showToast('CNCB 恢复连接数必须为 2–16', 'error'); return; }
  try { await window.api.saveSettings({cncbRecoveryEnabled:enabled,cncbRecoveryConnections:connections}); showToast('CNCB 兼容恢复设置已保存；不改变来源下载器或 curl 分段连接数，旧断点不自动合并'); }
  catch(error) { showToast('设置保存失败：' + error.message, 'error'); }
}
// Source-aware download settings: one queue protects rapid edits from stale read/merge writes.
let downloadSettingsSaveQueue = Promise.resolve();
function queueDownloadSettingsSave(operation) {
  const pending = downloadSettingsSaveQueue.then(operation);
  downloadSettingsSaveQueue = pending.catch(error => {
    const message = '下载器设置保存失败：' + error.message + '；请重新选择后重试';
    const feedback = document.getElementById('sourceEngineFeedback');
    if (feedback) feedback.textContent = message;
    showToast(message, 'error');
  });
  return downloadSettingsSaveQueue;
}
function loadDownloadEngineSettings(settings) {
  const policy = window.BioDownloadEnginePolicy;
  const config = policy.normalizeEngineSettings(settings);
  for (const [group, value] of Object.entries(config.downloadEngines)) {
    const select = document.getElementById('engine-' + group);
    if (select) select.value = value;
  }
  const segVal = String(config.curlRangeSegments ?? 'auto');
  for (const id of ['curlRangeSegments', 'settingsCurlRangeSegments']) {
    const sel = document.getElementById(id);
    if (sel) sel.value = segVal;
  }
  const container = document.getElementById('sourceDownloadPolicies');
  if (!container) return;
  container.replaceChildren();
  for (const source of policy.sources) {
    const row = document.createElement('div'); row.className = 'engine-row';
    const description = document.createElement('div');
    const label = document.createElement('label'); label.htmlFor = 'source-engine-' + source.id;
    const title = document.createElement('strong'); title.textContent = source.label; label.appendChild(title);
    const hint = document.createElement('p'); hint.id = 'source-engine-hint-' + source.id;
    hint.textContent = source.defaultSummary + (source.supportsCurl ? '；默认 Auto（动态最高 24 分段，遇 502/429 自动降并发）。' : '。');
    description.appendChild(label); description.appendChild(hint); row.appendChild(description);
    const select = document.createElement('select'); select.id = 'source-engine-' + source.id;
    select.setAttribute('aria-describedby', hint.id);
    const options = [['default', '来源默认'], ['inherit', '跟随上方类型'], ['native', 'BioDownloader（常规）']];
    if (source.supportsCurl) options.push(['curl-range', 'BioDownloader（自研 curl 分段）']);
    options.push(['aria2', 'aria2c'], ['axel', 'Axel']);
    for (const [value, text] of options) { const option = document.createElement('option'); option.value = value; option.textContent = text; select.appendChild(option); }
    const selected = config.sourceDownloadPolicies[source.id];
    select.value = selected.mode !== 'custom' ? selected.mode : selected.rangeTransport === 'curl-range' ? 'curl-range' : selected.engine;
    select.onchange = () => saveSourceDownloadPolicy(source.id);
    row.appendChild(select); container.appendChild(row);
  }
}
function saveCurlRangeSegments(rawValue) {
  const value = rawValue ?? document.getElementById('curlRangeSegments')?.value ?? 'auto';
  const normalized = value === 'auto' ? 'auto' : Number(value);
  for (const id of ['curlRangeSegments', 'settingsCurlRangeSegments']) {
    const sel = document.getElementById(id);
    if (sel) sel.value = String(normalized);
  }
  return queueDownloadSettingsSave(async () => {
    await window.api.saveSettings({ downloadEngineSchema: 3, curlRangeSegments: normalized });
    showToast(normalized === 'auto'
      ? '自研下载器分段并发已设为 Auto（动态最高 24 分段，自动避让 502/429）'
      : `自研下载器分段并发已设为手动 ${normalized} 分段，仅新任务生效`);
  });
}
function saveDownloadEngines(group) {
  const policy = window.BioDownloadEnginePolicy;
  if (!Object.prototype.hasOwnProperty.call(policy.defaults, group)) return Promise.resolve();
  const value = document.getElementById('engine-' + group).value;
  return queueDownloadSettingsSave(async () => {
    const current = policy.normalizeEngineSettings(await window.api.getSettings());
    const downloadEngines = { ...current.downloadEngines, [group]: value };
    const downloadEngineModes = { ...current.downloadEngineModes, [group]: 'custom' };
    policy.normalizeEngineSettings({ downloadEngines, downloadEngineModes });
    await window.api.saveSettings({ downloadEngineSchema: 3, downloadEngines, downloadEngineModes });
    showToast('下载器设置已保存，新任务生效；来源自选优先，已有断点使用原下载器');
  });
}
function saveSourceDownloadPolicy(id) {
  const policy = window.BioDownloadEnginePolicy;
  if (!policy.sourceIds.includes(id)) return Promise.resolve();
  const value = document.getElementById('source-engine-' + id).value;
  return queueDownloadSettingsSave(async () => {
    const selected = ['default', 'inherit'].includes(value) ? { mode: value }
      : value === 'curl-range' ? { mode: 'custom', engine: 'native', rangeTransport: 'curl-range' }
      : { mode: 'custom', engine: value, ...(value === 'native' ? { rangeTransport: 'axios' } : {}) };
    const current = await window.api.getSettings();
    const sourceDownloadPolicies = policy.validateSourceDownloadPolicies({ ...current.sourceDownloadPolicies, [id]: selected });
    await window.api.saveSettings({ downloadEngineSchema: 3, sourceDownloadPolicies });
    const feedback = document.getElementById('sourceEngineFeedback');
    if (feedback) feedback.textContent = '来源设置已保存，仅新任务生效；已有断点继续使用原下载器。';
    showToast('来源下载器已保存，仅新任务生效');
  });
}
function resetSourceDownloadPolicies() {
  return queueDownloadSettingsSave(async () => {
    const policy = window.BioDownloadEnginePolicy;
    const current = await window.api.getSettings();
    const sourceDownloadPolicies = { ...current.sourceDownloadPolicies };
    for (const id of policy.sourceIds) sourceDownloadPolicies[id] = { mode: 'default' };
    await window.api.saveSettings({ downloadEngineSchema: 3, sourceDownloadPolicies: policy.validateSourceDownloadPolicies(sourceDownloadPolicies) });
    loadDownloadEngineSettings(await window.api.getSettings());
    const feedback = document.getElementById('sourceEngineFeedback');
    if (feedback) feedback.textContent = '已恢复所有来源默认；上方类型设置未改变，全局自选仍可优先。';
    showToast('已恢复来源默认，其他设置保持不变');
  });
}

async function toggleDeepIntegrityCheck(checked) {
  try {
    await window.api.saveSettings({ deepIntegrityCheck: Boolean(checked) });
    showToast(checked ? '下一批任务将进行完整 MD5 校验；已有文件请到传输列表 → 已完成 → 校验 MD5' : '下一批任务使用快速检查，不读取整个文件计算 MD5');
  } catch (error) {
    const toggle = document.getElementById('settingsDeepIntegrityToggle');
    if (toggle) toggle.checked = !checked;
    showToast('保存检查设置失败：' + error.message, 'error');
  }
}

let localLogsList = [];
let selectedLogFilename = '';
const checkedLogFiles = new Set();

function toggleLogChecked(name, checked) {
  if (checked) checkedLogFiles.add(name); else checkedLogFiles.delete(name);
}

window.toggleLogChecked = toggleLogChecked;

async function openLogManagerModal() {
  document.getElementById('logManagerModal').style.display = 'flex';
  hideLogPreview();
  await loadLocalLogsList();
}

function closeLogManagerModal() {
  document.getElementById('logManagerModal').style.display = 'none';
}

async function loadLocalLogsList() {
  const table=document.getElementById('localLogsTableBody');
  if(table)table.innerHTML='<tr><td colspan="3">正在读取日志…</td></tr>';
  try {
    localLogsList = await window.api.getLogsList();
    renderLocalLogsTable(localLogsList);
  } catch (err) {
    console.error('Failed to load local logs:', err);
    if(table)table.innerHTML='<tr><td colspan="3">读取失败：'+escapeHtml(err.message)+' <button onclick="loadLocalLogsList()">重试</button></td></tr>';
  }
}

function renderLocalLogsTable(list) {
  const tbody = document.getElementById('localLogsTableBody');
  tbody.innerHTML = '';
  
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="3" style="text-align:center; padding: 1rem; color: var(--text-muted);">暂无捕获的下载诊断日志</td></tr>';
    return;
  }
  
  list.forEach(log => {
    const tr = document.createElement('tr');
    tr.style.borderBottom = '1px solid rgba(255,255,255,0.02)';
    
    const timeStr = new Date(log.time).toLocaleString();
    const sizeKB = (log.size / 1024).toFixed(2) + ' KB';
    
    tr.innerHTML = `
      <td style="padding: 0.5rem; text-align: left; font-family: monospace; font-size: 0.8rem; word-break: break-all;">
        <input type="checkbox" aria-label="选择日志" ${checkedLogFiles.has(log.name) ? 'checked' : ''} onchange="toggleLogChecked('${escapeJsArg(log.name)}',this.checked)">
        ${escapeHtml(log.name)}<br>
        <span style="font-size: 0.7rem; color: var(--text-muted); font-family: inherit;">时间: ${timeStr}</span>
      </td>
      <td style="padding: 0.5rem; text-align: right; color: var(--text-muted);">${sizeKB}</td>
      <td style="padding: 0.5rem; text-align: center; white-space: nowrap;">
        <button class="btn btn-secondary" style="font-size:0.75rem; padding: 0.2rem 0.4rem; margin-right: 0.25rem;" onclick="viewLocalLogDetail('${escapeJsArg(log.name)}')">查看</button>
        <button class="btn btn-primary" style="font-size:0.75rem; padding: 0.2rem 0.45rem; margin-right: 0.25rem;" onclick="uploadLocalLog('${escapeJsArg(log.name)}', this)">上传</button>
        <button class="btn btn-danger" style="font-size:0.75rem; padding: 0.2rem 0.4rem;" onclick="deleteLocalLog('${escapeJsArg(log.name)}')">删除</button>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

async function viewLocalLogDetail(filename) {
  try {
    selectedLogFilename = filename;
    const content = await window.api.readLogContent(filename);
    document.getElementById('previewLogName').innerText = filename;
    document.getElementById('logPreviewContent').innerText = content || '(空日志文件)';
    document.getElementById('logPreviewSection').style.display = 'flex';
  } catch (err) {
    showToast('读取日志文件失败: ' + err.message, 'error');
  }
}

function hideLogPreview() {
  document.getElementById('logPreviewSection').style.display = 'none';
  selectedLogFilename = '';
}

async function deleteLocalLog(filename) {
  if (!confirm(`确定删除本地日志文件 ${filename} 吗？`)) return;
  try {
    const ok = await window.api.deleteLog(filename);
    if (ok) {
      showToast('日志文件已删除');
      if (selectedLogFilename === filename) {
        hideLogPreview();
      }
      await loadLocalLogsList();
    } else {
      showToast('删除失败', 'error');
    }
  } catch (err) {
    showToast('删除出错: ' + err.message, 'error');
  }
}

async function uploadSingleLogFile(filename) {
  if (!window.api?.uploadLog) {
    throw new Error('当前环境不支持日志上传，请使用桌面客户端并登录账号');
  }
  const content = await window.api.readLogContent(filename);
  if (!content || !String(content).trim()) {
    throw new Error(`日志文件 ${filename} 为空`);
  }
  const trimmed = String(content).length > 1400000
    ? String(content).slice(String(content).length - 1400000)
    : String(content);
  return window.api.uploadLog(filename, trimmed);
}

async function uploadLocalLog(filename, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    await uploadSingleLogFile(filename);
    showToast(`日志 ${filename} 已上传给技术人员`, 'success');
  } catch (err) {
    showToast('上传失败: ' + (err?.message || err), 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function uploadSelectedLog() {
  if (!selectedLogFilename) return showToast('请先点击某条日志的「查看」', 'info');
  const btn = document.getElementById('btnUploadSelectedLog');
  await uploadLocalLog(selectedLogFilename, btn);
}

async function uploadCheckedLogs() {
  const targets = localLogsList.filter(l => checkedLogFiles.has(l.name)).map(l => l.name);
  if (!targets.length) return showToast('请先勾选要上传的日志文件', 'info');
  const btn = document.getElementById('btnUploadCheckedLogs');
  if (btn) btn.disabled = true;
  let ok = 0, firstErr = '';
  try {
    for (const name of targets) {
      try {
        await uploadSingleLogFile(name);
        ok++;
      } catch (err) {
        if (!firstErr) firstErr = err?.message || String(err);
        if (/请先在「我的」中登录/.test(firstErr)) break;
      }
    }
    if (ok === targets.length) {
      showToast(`已成功上传 ${ok} 个诊断日志`, 'success');
    } else if (ok > 0) {
      showToast(`已上传 ${ok}/${targets.length} 个日志（部分失败：${firstErr}）`, 'warning');
    } else {
      showToast('上传失败: ' + (firstErr || '未知错误'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function uploadRecentErrorLogs(minutes) {
  const cutoff = Date.now() - minutes * 60 * 1000;
  const recent = localLogsList.filter(l => {
    const t = new Date(l.time).getTime();
    return Number.isFinite(t) && t >= cutoff;
  });
  if (!recent.length) {
    return showToast(`最近 ${minutes >= 60 ? `${Math.round(minutes / 60)} 小时` : `${minutes} 分钟`} 内没有诊断日志`, 'info');
  }
  const btn = document.getElementById('btnUploadCheckedLogs');
  if (btn) btn.disabled = true;
  let ok = 0, firstErr = '';
  try {
    for (const log of recent.slice(0, 20)) {
      try {
        await uploadSingleLogFile(log.name);
        ok++;
      } catch (err) {
        if (!firstErr) firstErr = err?.message || String(err);
        if (/请先在「我的」中登录/.test(firstErr)) break;
      }
    }
    if (ok > 0) {
      showToast(`已上传最近 ${ok} 份诊断日志给技术人员`, ok === Math.min(recent.length, 20) ? 'success' : 'warning');
    } else {
      showToast('上传失败: ' + (firstErr || '未知错误'), 'error');
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 绑定到 window 暴露给 HTML 属性
window.toggleLogging = toggleLogging;
window.toggleLowPowerMode = toggleLowPowerMode;
window.openLogManagerModal = openLogManagerModal;
window.closeLogManagerModal = closeLogManagerModal;
window.viewLocalLogDetail = viewLocalLogDetail;
window.hideLogPreview = hideLogPreview;
window.deleteLocalLog = deleteLocalLog;
window.uploadLocalLog = uploadLocalLog;
window.uploadSelectedLog = uploadSelectedLog;
window.uploadCheckedLogs = uploadCheckedLogs;
window.uploadRecentErrorLogs = uploadRecentErrorLogs;


// ==========================================
// 【扩展插件生态管理】
// ==========================================
const pluginCatalog = [
  ['native','高速传输内核（BioDownloader-Engine / biodl-fetch）'],
  ['aria2','aria2c 下载引擎'],
  ['axel','Axel 多线程下载引擎'],
  ['curl','curl 传输引擎'],
  ['ssh','SSH 远程连接']
];
const PLUGIN_DOWNLOAD_URLS = {
  native: 'https://github.com/sandy9707/BioDownloader-Engine/releases',
  aria2: 'https://github.com/aria2/aria2/releases',
  axel: 'https://github.com/axel-download-accelerator/axel/releases',
  curl: 'https://curl.se/download.html'
};
let pluginRefreshId = 0;
function pluginPlaceholders(container, status) {
  container.innerHTML = pluginCatalog.map(([id,name]) => `<div data-plugin-id="${id}" style="border:1px solid var(--border-color);border-radius:10px;padding:1.1rem 1.25rem"><strong>${name}</strong> <span role="status">${status}</span></div>`).join('');
}
async function refreshPluginsList() {
  const container = document.getElementById('pluginsListContainer');
  if (!container) return;
  const generation = ++pluginRefreshId;
  pluginPlaceholders(container, '正在检测本地环境…');
  try {
    const online = Promise.resolve().then(() => window.api.getPluginVersions()).catch(() => ({}));
    const res = await window.api.getPluginStatus();
    if (generation !== pluginRefreshId) return;
    const plugins = pluginCatalog.map(([id,name]) => res.plugins.find(p => p.id === id) || {id,name,unknown:true});
    container.innerHTML = plugins.map(p => {
      if (p.unknown) return `<div data-plugin-id="${p.id}"><strong>${p.name}</strong> · 本地状态无法检测</div>`;
      const isOk = Boolean(p.installed && p.usable);
      const isSsh = p.id === 'ssh';
      const versionTag = isOk && p.version ? `<span style="font-size:0.76rem; color:var(--text-muted); font-family:var(--font-mono);">v${escapeHtml(p.version)}</span>` : '';
      const primaryBtn = !isSsh && ['native','aria2','axel'].includes(p.id)
        ? `<button class="btn ${res.defaultEngine === p.id ? 'btn-secondary' : 'btn-primary'}" data-primary-engine="${p.id}" onclick="setPrimaryDownloader('${p.id}')" style="font-size:0.74rem; padding:0.18rem 0.55rem;" ${res.defaultEngine === p.id || !isOk ? 'disabled' : ''}>${res.defaultEngine === p.id ? '当前主力' : '设为主力'}</button>`
        : '';

      const rightControls = isSsh
        ? (isOk
            ? `<button type="button" class="engine-status-btn is-ok" onclick="refreshPluginsList()" title="点击重新检测"><span class="status-dot"></span><span>可用</span></button>
               <button class="btn btn-primary" id="sshPluginOpenBtn" onclick="openSshPanel()" style="font-size:0.8rem; padding:0.36rem 0.85rem;">配置连接 →</button>`
            : `<button type="button" class="engine-status-btn is-missing" onclick="refreshPluginsList()" title="点击重新检测"><span class="status-dot"></span><span>不可用</span></button>
               <button class="btn btn-primary" id="sshPluginInstallBtn" onclick="handleInstallPlugin('ssh', this)" style="font-size:0.8rem; padding:0.36rem 0.85rem;">启用扩展</button>`)
        : `<button type="button" class="engine-status-btn ${isOk ? 'is-ok' : 'is-missing'}" onclick="refreshPluginsList()" title="点击重新检测状态"><span class="status-dot"></span><span>${isOk ? '可用' : '不可用'}</span></button>
           <button type="button" class="btn btn-secondary" onclick="handleDownloadPlugin('${escapeHtml(p.id)}', this)" style="font-size:0.8rem; padding:0.36rem 0.78rem;">下载</button>
           <button type="button" class="btn btn-secondary" onclick="handleChoosePluginFile('${escapeHtml(p.id)}', this)" style="font-size:0.8rem; padding:0.36rem 0.78rem;">选择</button>`;

      return `
        <div data-plugin-id="${escapeHtml(p.id)}" style="background:var(--bg-input); border:1px solid var(--border-color); border-radius:10px; padding:1.05rem 1.2rem; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:1rem;">
          <div style="flex:1; min-width:240px;">
            <div style="display:flex; align-items:center; gap:0.55rem; margin-bottom:0.35rem; flex-wrap:wrap;">
              <span style="font-weight:700; font-size:0.94rem; color:var(--text-primary);">${escapeHtml(p.name)}</span>
              ${versionTag}
              ${primaryBtn}
              <span data-plugin-online="${p.id}" style="font-size:0.76rem;color:var(--text-muted);" role="status"></span>
            </div>
            <div style="font-size:0.82rem; color:var(--text-muted); line-height:1.45; margin-bottom:0.35rem;">${escapeHtml(p.description)}</div>
            <div style="font-size:0.74rem; color:var(--text-muted); font-family:monospace; overflow-wrap:anywhere;">
              <span>平台: ${escapeHtml(p.platform)}</span>
              ${p.source ? `<span style="margin-left:0.8rem;">来源: ${escapeHtml({bundled:'软件内置',system:'系统 PATH',custom:'用户指定'}[p.source] || p.source)}</span>` : ''}
              ${p.path ? `<span style="margin-left:0.8rem;">路径: ${escapeHtml(p.path)}</span>` : ''}
            </div>
            ${p.errorDetail ? `<div style="margin-top:0.4rem; padding:0.4rem 0.6rem; background:rgba(239, 68, 68, 0.1); border-radius:4px; font-size:0.75rem; color:var(--status-error); font-family:monospace; word-break:break-all;">报错原因: ${escapeHtml(p.errorDetail)}</div>` : ''}
          </div>
          <div class="plugin-actions">
            ${rightControls}
          </div>
        </div>
      `;
    }).join('');
    const versions = await online;
    if (generation !== pluginRefreshId) return;
    for (const plugin of plugins) {
      const label = container.querySelector(`[data-plugin-online="${plugin.id}"]`);
      if (!label) continue;
      const latest = versions?.[plugin.id];
      if (!latest) { label.textContent = ''; continue; }
      const newer = plugin.version && String(plugin.version).localeCompare(latest, 'en', {numeric:true}) < 0;
      label.textContent = (newer && plugin.usable ? '有更新 · ' : '') + '线上 ' + latest;
    }
  } catch (err) {
    if (generation !== pluginRefreshId) return;
    pluginPlaceholders(container, '本地状态无法检测');
    container.insertAdjacentHTML('beforeend','<button class="btn btn-secondary" onclick="refreshPluginsList()">重新检测</button>');
  }
}

const pendingPluginDownloads = new Map();

async function autoInstallDownloadedPlugin(meta, savePath) {
  if (!meta?.autoInstall || !window.api?.installPluginArchive) return;
  try {
    showToast(`正在自动解压并配置 ${meta.pluginId} 插件…`, 'info');
    const res = await window.api.installPluginArchive(meta.pluginId, savePath);
    if (res?.success) {
      showToast(`插件 ${meta.pluginId} 已自动安装就绪${res.version ? ` (v${res.version})` : ''}`, 'success');
      await refreshPluginsList();
    }
  } catch (err) {
    showToast(`插件 ${meta.pluginId} 下载完成，自动安装失败（可手动「选择」）：${err?.message || err}`, 'warning');
  }
}

async function enqueueDirectDownloadInLite({ name, url, pluginId = null, autoInstall = false, sourceLabel = '直链下载' }) {
  if (!url) return showToast('缺少下载地址', 'error');
  let dir = defaultDir;
  if (!dir) {
    if (window.api?.selectDirectory) {
      dir = await window.api.selectDirectory();
      if (dir) {
        defaultDir = dir;
        const dirInput = document.getElementById('dirInput');
        if (dirInput) dirInput.value = dir;
        const settingsDir = document.getElementById('settingsDefaultDirInput');
        if (settingsDir) settingsDir.value = dir;
        try { await window.api.saveSettings({ defaultDir: dir }); } catch (_) {}
      }
    }
  }
  if (!dir) return showToast('请先选择下载保存目录', 'warning');

  let probedSize = 0;
  try {
    const settings = await window.api.getSettings();
    if (settings?.stagingEnabled && window.api?.checkSize) {
      const checked = await window.api.checkSize('link', url);
      if (checked?.files?.[0]?.size > 0) probedSize = Number(checked.files[0].size) || 0;
    }
  } catch (_) {}

  const fileObj = {
    name: name || decodeURIComponent(new URL(url).pathname.split('/').pop() || 'download'),
    url,
    size: probedSize,
    type: 'direct',
    folder: '',
    source: sourceLabel,
    networkMode: 'direct',
    queueIdentity: `inapp:${pluginId || 'installer'}:${url}`
  };
  if (pluginId && autoInstall) {
    pendingPluginDownloads.set(url, { pluginId, autoInstall: true });
  }

  const runDirect = async () => {
    if (!isDownloading) {
      return startDownload({ dir, files: [fileObj] });
    }
    const transferId = allocateTransferId();
    fileObj.originalIndex = transferId;
    fileObj.targetDir = dir;
    fileObj.percentage = 0;
    fileObj.status = 'waiting';
    fileObj.speed = '直连排队中...';
    activeDownloads.push(fileObj);
    renderDownloadingList();
    updateTransferCounts();
    switchTab('transfers-tab');
    switchTransferSubTab('downloading');
    showToast(`已将 ${fileObj.name} 加入下载中心并启动下载`, 'info');
    try {
      const result = await window.api.startDownload([fileObj], dir, '');
      for (const outcome of result?.outcomes || []) handleDownloadStatus(outcome);
    } catch (err) {
      fileObj.status = 'paused';
      fileObj.startupError = err?.message || String(err);
      renderDownloadingList();
      showToast(`下载启动失败（任务已保留）：${fileObj.startupError}`, 'error');
    }
  };

  if (window.liteTransferIntent) {
    return window.liteTransferIntent.request(runDirect);
  }
  return runDirect();
}
window.enqueueDirectDownloadInLite = enqueueDirectDownloadInLite;

async function handleDownloadPlugin(pluginId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    if (window.api?.getPluginDownloadSpec) {
      const spec = await window.api.getPluginDownloadSpec(pluginId);
      if (spec?.supported && spec.url) {
        await enqueueDirectDownloadInLite({
          name: spec.fileName,
          url: spec.url,
          pluginId,
          autoInstall: Boolean(spec.autoInstall),
          sourceLabel: '官方插件包'
        });
        return;
      }
    }
    const url = PLUGIN_DOWNLOAD_URLS[pluginId];
    if (!url) return handleInstallPlugin(pluginId, btnEl);
    if (window.api?.openExternalUrl) {
      await window.api.openExternalUrl(url);
    } else {
      window.open(url, '_blank');
    }
    showToast(`当前平台无直链压缩包，已打开官方下载页：${url}`, 'info');
  } catch (e) {
    showToast('启动插件下载失败: ' + (e?.message || e), 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function handleChoosePluginFile(pluginId, btnEl) {
  if (pluginId === 'native') {
    showToast('高速传输内核（BioDownloader-Engine / biodl-fetch）已随软件内置就绪，无需手动指定本地路径。', 'info');
    return;
  }
  if (btnEl) btnEl.disabled = true;
  try {
    let chosen = null;
    if (window.api?.selectPluginFile) {
      chosen = await window.api.selectPluginFile();
    } else {
      chosen = window.prompt(`请输入 ${pluginId} 可执行文件绝对路径：`) || null;
    }
    if (!chosen) return;
    const res = await window.api.setPluginPath(pluginId, chosen);
    showToast(`路径已生效${res.version ? ` (v${res.version})` : ''}`, 'success');
    await refreshPluginsList();
  } catch (e) {
    showToast('路径验证失败: ' + e.message, 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function handleInstallPlugin(pluginId, btnEl) {
  if (!window.api || !window.api.installPlugin) return;
  const isSsh = pluginId === 'ssh';
  const originalText = btnEl ? btnEl.innerHTML : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = isSsh ? '正在启用…' : '正在检测…';
  }
  showToast(isSsh ? '正在校验内置 SSH 组件并启用扩展…' : '正在检测并配置插件…', 'info');
  try {
    const res = await window.api.installPlugin(pluginId);
    if (res && res.success) {
      showToast(isSsh ? 'SSH 远程连接扩展已启用，可点击配置使用！' : '插件已就绪！', 'success');
      await refreshPluginsList();
    } else {
      showToast('启用失败', 'error');
    }
  } catch (e) {
    showToast('操作失败: ' + e.message, 'error');
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerHTML = originalText;
    }
  }
}

async function handleSetPluginPath(pluginId, btnEl) {
  const input = document.getElementById(`pluginPath-${pluginId}`);
  const binaryPath = input ? input.value.trim() : '';
  if (!binaryPath) return showToast('请填写可执行文件绝对路径', 'error');
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await window.api.setPluginPath(pluginId, binaryPath);
    showToast(`路径验证成功${res.version ? ` (v${res.version})` : ''}`, 'success');
    await refreshPluginsList();
  } catch (e) {
    showToast('路径验证失败: ' + e.message, 'error');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

window.openDeleteTransferModal = openDeleteTransferModal;
window.closeDeleteTransferModal = closeDeleteTransferModal;
window.confirmDeleteTransfer = confirmDeleteTransfer;
window.toggleTransferItemSelection = toggleTransferItemSelection;
window.toggleSelectAllTransfers = toggleSelectAllTransfers;
window.refreshPluginsList = refreshPluginsList;
window.handleInstallPlugin = handleInstallPlugin;
window.handleSetPluginPath = handleSetPluginPath;

async function setPrimaryDownloader(engine) {
  if (!['native', 'aria2', 'axel'].includes(engine)) return;
  return queueDownloadSettingsSave(async () => {
    const settings = window.BioDownloadEnginePolicy.normalizeEngineSettings(await window.api.getSettings());
    await window.api.saveSettings({ downloadEngineSchema: 3,
      downloadEngines: { ...settings.downloadEngines, http: engine, bio: 'inherit' },
      downloadEngineModes: { ...settings.downloadEngineModes, http: 'custom', bio: 'custom' } });
    loadDownloadEngineSettings(await window.api.getSettings());
    await refreshPluginsList();
    showToast('已切换主力下载器；来源自选保持不变，新任务生效，已有断点仍由原内核恢复');
  });
}

async function openSshPanel() {
  if (!window.api.isElectron) { showToast('请在 Mac 或 Windows 桌面客户端的扩展插件中连接这台 Linux 服务器。', 'info'); return; }
  switchTab('ssh-tunnel-tab'); await refreshSshStatus();
}
async function chooseSshKey() { try { document.getElementById('sshKeyPath').value = await window.api.sshSelectKey() || ''; } catch (e) { showToast(e.message,'error'); } }
async function refreshSshStatus() {
  try { const s = await window.api.sshTunnelStatus(); document.getElementById('sshTunnelState').textContent = s.connected ? '已连接：' + s.url : (s.error || '尚未连接'); } catch (e) { showToast(e.message,'error'); }
}
async function stopSshTunnel() { await window.api.sshTunnelStop(); await refreshSshStatus(); }
async function startSshTunnel() {
  const button = document.getElementById('sshConnectButton'); button.disabled = true;
  const value = id => document.getElementById(id).value;
  const options = { host:value('sshHost'),username:value('sshUsername'),port:Number(value('sshPort')),remotePort:Number(value('sshRemotePort')),localPort:Number(value('sshLocalPort')),password:value('sshPassword'),keyPath:value('sshKeyPath'),passphrase:value('sshPassphrase') };
  const state = document.getElementById('sshTunnelState'); state.textContent='正在连接 SSH…';
  try {
    let result = await window.api.sshTunnelStart(options);
    if (result.requiresTrust) {
      if (!confirm('首次连接 ' + result.host + ':' + result.port + '\n服务器指纹：' + result.fingerprint + '\n请与服务器管理员提供的指纹核对一致后确认。是否信任并继续？')) { state.textContent='已取消，未保存信任'; return; }
      result = await window.api.sshTunnelStart({ ...options, confirmedFingerprint:result.fingerprint });
    }
    if (!result.connected) throw new Error('SSH 未建立连接');
    await refreshSshStatus(); await window.api.sshTunnelOpen();
  } catch(e) { state.textContent=e.message; showToast(e.message,'error'); }
  finally { options.password='';options.passphrase='';document.getElementById('sshPassword').value='';document.getElementById('sshPassphrase').value='';button.disabled=false; }
}

// 【Lite 账号设置：独立于原下载初始化】
// Keep this listener separate: local settings/history and source-extracted control
// tests must not depend on identity availability. No automatic membership requests.
(() => {
  let initialized = false;
  window.addEventListener('DOMContentLoaded', async () => {
    if (initialized) return;
    initialized = true;
    const el = id => document.getElementById('liteAccount' + id);
    if (!el('Form')) return;
    let generation = 0, busy = false, available = false, accountId = '', loggingOut = false;
    const status = text => { el('Status').textContent = text; };
    let displayName = '';
    const tiers = {loading:'正在查询会员状态…', unavailable:'暂时无法确认权益', permanent:'永久会员', active:'时效会员', trial:'试用会员', expired:'会员已到期', absent:'未开通或已到期'};
    function membership(state, expiry = '') {
      el('Summary').dataset.state = state;
      el('Tier').textContent = tiers[state];
      el('Expiry').textContent = expiry;
      el('StoreLink').textContent = state === 'permanent' ? '查看套餐' : state === 'active' ? '续费会员' : '购买会员';
    }
    const pioneer = window.LitePioneer;
    let pioneerEpoch = 0;
    async function refreshPioneer() {
      const epoch = ++pioneerEpoch, owner = accountId || null;
      pioneer?.draw(null);
      if (!pioneer || typeof window.api?.litePioneerStatus !== 'function') return;
      try {
        const record = await window.api.litePioneerStatus();
        if (epoch === pioneerEpoch && owner === (accountId || null)) pioneer.draw(pioneer.parse(record, owner));
      } catch { /* Existing clients and unavailable authorities keep the unconfirmed label. */ }
    }
    const profileTab = document.getElementById('profile-tab');
    function refreshVisibleMember() {
      if (accountId && !busy && profileTab?.classList.contains('active')) el('Refresh').click();
    }
    window.addEventListener('focus', refreshVisibleMember);
    if (profileTab) new MutationObserver(refreshVisibleMember).observe(profileTab, {attributes:true, attributeFilter:['class']});
    const clearCredentials = () => { el('Username').value = ''; el('Password').value = ''; };
    const hasApis = () => ['liteIdentityLogin', 'liteIdentityLogout', 'liteIdentityState', 'liteMembershipStatus'].every(key => typeof window.api?.[key] === 'function');
    function render() {
      if (!accountId) document.querySelectorAll('[data-pioneer-badge]').forEach(el => { el.hidden = true; });
      el('Form').hidden=!!accountId;
      if(el('Member'))el('Member').hidden=!accountId;
      if(el('Heading'))el('Heading').textContent=accountId?'会员中心':'账户登录';
      if(el('Name'))el('Name').textContent=accountId?(displayName||'—'):'—';
      if(!accountId){displayName='';membership('loading');el('Voucher').value='';el('VoucherNotice').textContent='';}
      el('Refresh').hidden = !accountId && available;
      el('Refresh').textContent = accountId ? '刷新权益' : '重试连接';
      if(el('Redeem'))el('Redeem').disabled=busy||!accountId;
      el('Identity').textContent = accountId || '未登录';
      el('Username').disabled = el('Password').disabled = !available || busy || !!accountId;
      el('Login').disabled = !available || busy || !!accountId;
      el('Refresh').disabled = !hasApis() || busy;
      // Logout may supersede an in-flight login/status, but not another logout.
      el('Logout').disabled = !available || loggingOut || (!busy && !accountId);
      el('Cancel').hidden = !busy || !!accountId || loggingOut || !available;
      el('Login').textContent = busy && !accountId && !loggingOut ? '正在登录…' : '登录';
    }
    function fail(error, action) {
      // Only inspect transport errors to distinguish an uninstalled local handler.
      // Never render or log raw responses/errors, which could include credentials.
      if (accountId) membership('unavailable');
      if (/No handler (?:registered|found)/i.test(String(error?.message || ''))) {
        available = false; accountId = '';
        status('账号服务未配置，请重试连接。');
      } else {
        const loginMessages = {
          IDENTITY_INPUT_INVALID:'登录请求未被接受，请核对账号和密码后重试',
          IDENTITY_REJECTED:'账号或密码不正确，请核对后重试',
          IDENTITY_TIMEOUT:'登录请求超时，请检查网络后重试',
          IDENTITY_UNAVAILABLE:'登录服务暂不可用，请稍后重试'
        };
        // Tauri can strip custom Error.code. Accept only exact, host-sanitized
        // messages then; never echo arbitrary IPC text or infer from substrings.
        const message = typeof error === 'string' ? error : error?.message;
        const safeLoginMessage = Object.prototype.hasOwnProperty.call(loginMessages, error?.code)
          ? loginMessages[error.code]
          : Object.values(loginMessages).includes(message) ? message : loginMessages.IDENTITY_UNAVAILABLE;
        status(action === '登录' ? safeLoginMessage : action + '失败，请稍后重试。');
      }
    }
    window.addEventListener('lite-download-login-required', () => {
      ++generation; accountId = ''; busy = false; loggingOut = false; available = hasApis();
      render(); status('请先登录，验证会员后会继续刚才的下载操作。'); el('Username').focus();
      window.dispatchEvent(new CustomEvent('biodl-lite-identity-changed'));
    });
    function applyIdentity(value) {
      const next = value?.authenticated === true && typeof value.accountId === 'string' && value.accountId.length > 0 && value.accountId.length <= 256 ? value.accountId : '';
      const changed = next !== accountId;
      if (changed) { displayName = ''; el('Voucher').value = ''; el('VoucherNotice').textContent = ''; membership('loading'); }
      accountId = next;
      const owner=accountId,epoch=generation;
      if(owner && window.api?.liteAccountProfile)window.api.liteAccountProfile().then(v=>{if(owner===accountId&&epoch===generation&&v?.accountId===owner){displayName=v.username;const ct=document.getElementById('liteCloudTrafficSummary');if(ct)ct.textContent=`已登录 (${v.username}) · 点击右侧「查看/充值流量」查看实时剩余流量`;render();}}).catch(()=>{});
      refreshPioneer();
      if (changed) window.dispatchEvent(new CustomEvent('biodl-lite-identity-changed'));
    }
    async function queryStatus(expected) {
      membership('loading');
      const value = await window.api.liteMembershipStatus(true);
      if (expected !== generation) return;
      status('');
      if (value?.code === 'LOGIN_REQUIRED') { accountId = ''; status('登录已失效，请重新登录。'); window.dispatchEvent(new CustomEvent('biodl-lite-identity-changed')); return; }
      const state = value?.status;
      const date = typeof value?.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt))
        ? new Date(value.expiresAt).toLocaleString('zh-CN', {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}) : '';
      if (state === 'expired' && value.allowed === false) {
        membership(date ? 'expired' : 'absent', date ? '到期时间 ' + date : ''); return;
      }
      if (value?.allowed === true && value.accountId === accountId) {
        if (state === 'permanent' && value.expiresAt === null) { membership(state, '永久有效'); window.liteTransferIntent?.authorized(); return; }
        if ((state === 'trial' || state === 'active') && date) {
          membership(state, (state === 'trial' ? '试用至 ' : '有效至 ') + date);
          window.liteTransferIntent?.authorized(); return;
        }
      }
      membership('unavailable', '请刷新权益后重试。');
    }
    el('Register')?.addEventListener('click', async () => {
      const url = 'https://biodown.ye.aimeals.cn/downloads/lite/user.html';
      try {
        const result = await window.api.openExternalUrl(url);
        if (result?.success === false) throw new Error('open failed');
        status('已请求在浏览器打开官方用户中心，请选择“注册”。注册后返回此处登录。');
      } catch {
        status('无法打开浏览器，请访问 https://biodown.ye.aimeals.cn/downloads/lite/user.html 并选择“注册”。');
      }
    });
    el('Form').addEventListener('submit', async event => {
      event.preventDefault();
      if (!available || busy || accountId) { clearCredentials(); return; }
      const credentials = { username: el('Username').value, password: el('Password').value };
      clearCredentials();
      if (!credentials.username.trim() || credentials.username.length > 256 || !credentials.password || credentials.password.length > 1024) {
        credentials.username = credentials.password = ''; status('请输入账号与密码后登录。'); return;
      }
      const expected = ++generation;
      busy = true; status('正在登录…'); render();
      try {
        let pending;
        try { pending = window.api.liteIdentityLogin(credentials); }
        finally { credentials.username = credentials.password = ''; }
        const result = await pending;
        if (expected !== generation) return;
        applyIdentity(result);
        if (!accountId) { status('登录失败，请检查账号和密码后重试。'); return; }
        render(); status(''); await queryStatus(expected);
      } catch (error) { if (expected === generation) fail(error, accountId ? '权益查询' : '登录'); }
      finally { if (expected === generation) { clearCredentials(); busy = false; render(); } }
    });
    el('Refresh').addEventListener('click', async () => {
      if (!hasApis() || busy) return;
      const expected = ++generation; busy = true; status('正在检查本地账号状态…'); render();
      try {
        // Explicit local snapshot discovery, including after a host is installed.
        // This never logs in or changes the identity service configuration.
        const value = await window.api.liteIdentityState();
        if (expected !== generation) return;
        available = true; applyIdentity(value); clearCredentials(); render();
        if (accountId) { status(''); await queryStatus(expected); }
        else status('请使用 BioDownloader 账号登录。');
      }
      catch (error) { if (expected === generation) fail(error, '状态查询'); }
      finally { if (expected === generation) { busy = false; render(); } }
    });
    el('VoucherForm')?.addEventListener('submit',async event=>{
      event.preventDefault();if(!accountId||busy)return;
      const input=el('Voucher'),msg=el('VoucherNotice'),code=input.value.trim();
      if(!/^LITE-[0-9a-f]{32}$/i.test(code)){msg.textContent='请输入完整的 Lite 会员券码';return;}
      const expected=++generation;busy=true;render();msg.textContent='正在兑换…';
      try{const result=await window.api.liteRedeemVoucher(code);if(expected!==generation)return;
        if(result?.success!==true){msg.textContent=result?.message||'未能确认兑换结果';return;}
        input.value='';msg.textContent=result.alreadyRedeemed?'此券已由本账号兑换':'兑换成功';await queryStatus(expected);
      }catch{if(expected===generation)msg.textContent='服务暂不可用，请刷新后重试';}
      finally{if(expected===generation){busy=false;render();}}
    });
    el('Cancel').addEventListener('click', () => el('Logout').click());
    el('Logout').addEventListener('click', async () => {
      window.liteTransferIntent?.cancel();
      if (!available || loggingOut || (!busy && !accountId)) return;
      const expected = ++generation;
      accountId = ''; busy = true; loggingOut = true; clearCredentials();
      status('正在退出…'); render();
      try { await window.api.liteIdentityLogout(); if (expected === generation) status('已退出账号。'); }
      catch (error) { if (expected === generation) fail(error, '退出（本地已清除显示，请刷新核对会话）'); }
      finally {
        window.dispatchEvent(new CustomEvent('biodl-lite-identity-changed'));
        if (expected === generation) { busy = false; loggingOut = false; render(); }
      }
    });
    available = hasApis();
    if (!available) { status('当前环境的账号服务暂不可用。'); render(); return; }
    const expected = ++generation; busy = true; render();
    try {
      // Local snapshot only; even an authenticated snapshot does not auto-query.
      const value = await window.api.liteIdentityState();
      if (expected !== generation) return;
      applyIdentity(value);
      if(accountId)await queryStatus(expected);else status('请使用 BioDownloader 账号登录');
    } catch (error) { if (expected === generation) fail(error, '本地账号状态检查'); }
    finally { if (expected === generation) { busy = false; render(); } }
  });
})();

window.addEventListener('DOMContentLoaded', () => {
  const notice = document.getElementById('litePurchaseNotice');
  if (!notice) return;
  let awaitingPayment = false;
  function refresh() {
    if (!awaitingPayment) return;
    const button = document.getElementById('liteAccountRefresh');
    if (button && !button.disabled) button.click();
  }
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  document.getElementById('litePurchaseRefresh').addEventListener('click', () => {
    awaitingPayment = true;
    switchTab('profile-tab');
    refresh();
  });
  document.querySelectorAll('[data-purchase]').forEach(button => button.addEventListener('click', async () => {
    const plan = button.dataset.purchase;
    if (!['month', 'quarter', 'year', 'permanent'].includes(plan)) return;
    const url = new URL('https://biodown.ye.aimeals.cn/user');
    url.searchParams.set('plan', plan);
    url.hash = 'purchase';
    awaitingPayment = true;
    notice.textContent = '请在浏览器中确认收款订单对应的账号，支付完成后返回查看权益。';
    try {
      const result = await window.api.openExternalUrl(url.href);
      if (result?.success === false) throw Error();
    } catch { notice.textContent = '无法打开浏览器，请访问 biodown.ye.aimeals.cn/user 购买。'; }
  }));
});

// Admission for explicit desktop & Linux Web UI actions. Keep only the first click's snapshot
// while the login form is open. Main still enforces membership at transfer intake.
if (window.api?.isElectron === true || typeof window.api?.liteMembershipStatus === 'function') {
  let pending = null;
  function openProfile(message, login) {
    switchTab('profile-tab');
    if (login) window.dispatchEvent(new Event('lite-download-login-required'));
    showToast(message, login ? 'info' : 'warning');
  }
  function consume(ticket) {
    if (!ticket || ticket !== pending) return;
    pending = null; // consume before calling UI code (even on synchronous failure)
    return ticket.run();
  }
  window.liteTransferIntent = {
    cancel() { pending = null; },
    authorized() {
      if (!pending?.waiting) return;
      const ticket = pending;
      switchTab('transfers-tab');
      return Promise.resolve(consume(ticket)).catch(() => showToast('恢复操作失败，请在传输列表核对任务后重试。', 'error'));
    },
    async request(run) {
      if (pending) {
        showToast('已有下载操作正在等待授权。', 'info');
        return;
      }
      const ticket = pending = { run, waiting: false };
      let value;
      try { value = await window.api.liteMembershipStatus(); }
      catch (error) {
        if (window.api?.isElectron === false && /Handler not found|No handler (?:registered|found)/i.test(String(error?.message || ''))) {
          return consume(ticket);
        }
        value = null;
      }
      if (ticket !== pending) return;
      if (value?.allowed === true && ['active', 'trial', 'permanent'].includes(value.status)) return consume(ticket);
      ticket.waiting = true;
      if (value?.code === 'LOGIN_REQUIRED') openProfile('请登录后继续下载。', true);
      else if (value?.status === 'expired') openProfile('Lite 会员已到期或未开通。权益生效后刷新会员状态即可继续。', false);
      else openProfile('暂时无法验证 Lite 会员。请稍后刷新会员状态，任务与进度已保留。', false);
    }
  };
}
