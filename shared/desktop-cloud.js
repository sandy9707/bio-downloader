'use strict';

// shared/desktop-cloud.js —— BioDownloader Lite 动态云下载薄壳宿主（桌面 Electron + Linux Web 共用）
// 职责边界：
//   1. 嵌入单一远端源 https://biodown.ye.aimeals.cn/cloud-embed?theme=lite（网页更新即全端秒级同步，零客户端发版）；
//   2. 永久 Token 严格留在主进程，仅在 iframe ready/切号时通过 liteCloud({ action: 'ssoTicket' }) 换取 30s 一次性票据并用 generation 代次隔离；
//   3. 严格校验 event.source === frame.contentWindow && event.origin === EMBED_ORIGIN；
//   4. 套餐下单委托既有可信 buyPackage IPC 并精准登记 checkoutUrl，外链严格白名单限制 HTTPS + 官方/网盘域名；
//   5. 15 秒未就绪自动降级展示原生断网兜底卡片（支持重试或系统浏览器直达官网）。

window.addEventListener('DOMContentLoaded', () => {
  const tab = document.getElementById('cloud-tab');
  const frame = document.getElementById('cloudEmbedFrame');
  const loadingEl = document.getElementById('cloudEmbedLoading');
  const fallbackEl = document.getElementById('cloudEmbedFallback');
  const fallbackMsgEl = document.getElementById('cloudEmbedFallbackMsg');
  const retryBtn = document.getElementById('cloudEmbedRetryBtn');
  const openBrowserBtn = document.getElementById('cloudEmbedOpenBrowserBtn');
  if (!tab || !frame) return;

  const api = window.api;
  const EMBED_ORIGIN = 'https://biodown.ye.aimeals.cn';
  const WEB_PORTAL_URL = EMBED_ORIGIN + '/downloads/lite/user.html';
  const ALLOWED_EXTERNAL_HOSTS = new Set(['biodown.ye.aimeals.cn', 'pan.baidu.com', 'yun.baidu.com']);
  const allowedCheckoutUrls = new Set();

  let mounted = false;
  let frameReady = false;
  let loadTimer = null;
  let identitySeq = 0;
  let authGeneration = 0;
  let lastAccountId = null;
  let syncedAccountId = undefined;
  let authInFlight = false;

  function isDarkTheme() {
    const dt = document.documentElement.getAttribute('data-theme');
    if (dt === 'dark') return true;
    if (dt === 'light') return false;
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function buildEmbedUrl() {
    return `${EMBED_ORIGIN}/cloud-embed?theme=lite&dark=${isDarkTheme() ? '1' : '0'}`;
  }

  function validateSafeExternalUrl(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      if (u.protocol !== 'https:' || u.username || u.password) return '';
      const host = u.hostname.toLowerCase();
      if (ALLOWED_EXTERNAL_HOSTS.has(host) || allowedCheckoutUrls.has(u.href)) return u.href;
      return '';
    } catch (_) {
      return '';
    }
  }

  function postToFrame(payload) {
    if (!frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage(payload, EMBED_ORIGIN);
    } catch (_) {}
  }

  function clearLoadTimer() {
    if (loadTimer) { clearTimeout(loadTimer); loadTimer = null; }
  }

  function showFallback(msg) {
    clearLoadTimer();
    frameReady = false;
    if (loadingEl) loadingEl.hidden = true;
    frame.hidden = true;
    if (fallbackMsgEl && msg) fallbackMsgEl.textContent = msg;
    if (fallbackEl) fallbackEl.hidden = false;
  }

  function mountFrame(forceReload = false) {
    if (mounted && !forceReload) return;
    mounted = true;
    frameReady = false;
    if (fallbackEl) fallbackEl.hidden = true;
    if (loadingEl) loadingEl.hidden = false;
    frame.hidden = true;
    clearLoadTimer();
    loadTimer = setTimeout(() => {
      if (!frameReady) {
        showFallback('连接云下载页面超时，请检查网络后点击重新加载，或在系统浏览器打开官网用户中心。');
      }
    }, 15000);
    frame.src = buildEmbedUrl();
  }

  async function currentSignedInAccountId() {
    if (!api?.liteIdentityState) return null;
    try {
      const st = await api.liteIdentityState();
      return st && st.authenticated === true && typeof st.accountId === 'string' && st.accountId.trim()
        ? st.accountId.trim()
        : null;
    } catch (_) {
      return null;
    }
  }

  async function pushAuthToFrame(forceBump = false) {
    if (!frameReady) return;
    const seq = ++identitySeq;
    const accountId = await currentSignedInAccountId();
    if (seq !== identitySeq || !frameReady) return;
    // 若同账号换票正在进行中，且本次非强制刷新，保留进行中的换票请求，绝不静默作废
    if (!forceBump && authInFlight && accountId === lastAccountId) return;
    if (!forceBump && !authInFlight && accountId === syncedAccountId && authGeneration > 0) return;
    if (accountId !== lastAccountId) allowedCheckoutUrls.clear();
    lastAccountId = accountId;
    const gen = ++authGeneration;

    if (!accountId) {
      authInFlight = false;
      syncedAccountId = null;
      postToFrame({ type: 'biodl-cloud-auth', generation: gen, ticket: null });
      return;
    }

    authInFlight = true;
    try {
      const res = await api.liteCloud({ action: 'ssoTicket', expectedAccountId: accountId });
      if (gen !== authGeneration) return;
      authInFlight = false;
      syncedAccountId = accountId;
      postToFrame({ type: 'biodl-cloud-auth', generation: gen, ticket: res.ticket });
    } catch (_) {
      if (gen !== authGeneration) return;
      authInFlight = false;
      syncedAccountId = undefined;
      postToFrame({ type: 'biodl-cloud-auth', generation: gen, ticket: null });
    }
  }

  async function handleBuyMessage(msg) {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const gen = Number(msg.generation);
    if (!requestId || gen !== authGeneration || !lastAccountId) {
      postToFrame({
        type: 'biodl-cloud-buy-result',
        requestId,
        generation: gen,
        ok: false,
        error: '账号状态已变更，请刷新后重试',
      });
      return;
    }
    try {
      const data = await api.liteCloud({
        action: 'buyPackage',
        expectedAccountId: lastAccountId,
        packageId: msg.packageId,
        payType: msg.payType,
        quantity: msg.quantity,
      });
      if (gen !== authGeneration) return;
      if (data && typeof data.checkoutUrl === 'string' && data.checkoutUrl) {
        try {
          const parsed = new URL(data.checkoutUrl);
          if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
            if (allowedCheckoutUrls.size > 64) allowedCheckoutUrls.clear();
            allowedCheckoutUrls.add(parsed.href);
          }
        } catch (_) {}
      }
      postToFrame({ type: 'biodl-cloud-buy-result', requestId, generation: gen, ok: true, data });
    } catch (err) {
      if (gen !== authGeneration) return;
      postToFrame({
        type: 'biodl-cloud-buy-result',
        requestId,
        generation: gen,
        ok: false,
        error: String(err?.serverMessage || err?.message || '创建订单失败'),
      });
    }
  }

  window.addEventListener('message', (event) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== EMBED_ORIGIN) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'biodl-cloud-ready') {
      clearLoadTimer();
      frameReady = true;
      if (loadingEl) loadingEl.hidden = true;
      if (fallbackEl) fallbackEl.hidden = true;
      frame.hidden = false;
      postToFrame({ type: 'biodl-cloud-theme', dark: isDarkTheme() });
      void pushAuthToFrame(true);
    } else if (msg.type === 'biodl-cloud-need-ticket') {
      if (Number(msg.generation) === authGeneration) {
        void pushAuthToFrame(true);
      }
    } else if (msg.type === 'biodl-cloud-go-login') {
      if (Number(msg.generation) === authGeneration && typeof window.switchTab === 'function') {
        window.switchTab('profile-tab');
      }
    } else if (msg.type === 'biodl-cloud-open-external') {
      if (Number(msg.generation) === authGeneration) {
        const safe = validateSafeExternalUrl(msg.url);
        if (safe) api?.openExternalUrl?.(safe);
      }
    } else if (msg.type === 'biodl-cloud-buy') {
      void handleBuyMessage(msg);
    }
  });

  retryBtn?.addEventListener('click', () => mountFrame(true));
  openBrowserBtn?.addEventListener('click', () => api?.openExternalUrl?.(WEB_PORTAL_URL));

  async function onCloudTabEnter() {
    mountFrame(false);
    if (frameReady) {
      postToFrame({ type: 'biodl-cloud-theme', dark: isDarkTheme() });
      await pushAuthToFrame(false);
    }
  }

  new MutationObserver(() => {
    if (tab.classList.contains('active')) void onCloudTabEnter();
  }).observe(tab, { attributes: true, attributeFilter: ['class'] });

  new MutationObserver(() => {
    if (frameReady) postToFrame({ type: 'biodl-cloud-theme', dark: isDarkTheme() });
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && tab.classList.contains('active')) void onCloudTabEnter();
  });

  window.addEventListener('biodl-lite-identity-changed', () => {
    if (frameReady) void pushAuthToFrame(false);
  });

  if (tab.classList.contains('active')) void onCloudTabEnter();
});
