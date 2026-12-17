// Thin dynamic remote Cloud Download embed shell for BioDownloader Pro (Desktop + Linux Web).
// Single source of truth: https://biodown-pro.ye.aimeals.cn/cloud-embed?theme=pro
// Security boundaries:
//   1. Permanent user token stays strictly inside Rust; only 30s one-time `csso_` tickets
//      are handed over via postMessage with monotonic `generation` fencing.
//   2. Every inbound postMessage strictly checks `event.source === frame.contentWindow`
//      and `event.origin === EMBED_ORIGIN`, plus `generation === authGeneration` for actions.
//   3. Package purchase delegates to trusted Rust IPC (`cloud_download_action: buyPackage`)
//      which validates & remembers exact `checkoutUrl`, and external opens go through
//      Rust `open_cloud_external_url` strict allowlist.
//   4. 15s load timeout falls back to an offline card with retry & system browser escape hatch.

export const EMBED_ORIGIN = 'https://biodown-pro.ye.aimeals.cn';
const WEB_PORTAL_URL = EMBED_ORIGIN + '/user';

function errText(error) {
  if (typeof error === 'string') return error;
  return String(error?.message || error || '操作失败，请重试');
}

export function mountCloudWorkspace({ invoke, isConnected, isAuthenticated, getUser, openProfile, showToast }) {
  const tab = document.getElementById('cloud-tab');
  const frame = document.getElementById('cloudEmbedFrame');
  const loadingEl = document.getElementById('cloudEmbedLoading');
  const fallbackEl = document.getElementById('cloudEmbedFallback');
  const fallbackMsgEl = document.getElementById('cloudEmbedFallbackMsg');
  const retryBtn = document.getElementById('cloudEmbedRetryBtn');
  const openBrowserBtn = document.getElementById('cloudEmbedOpenBrowserBtn');
  if (!tab || !frame) return { enter() {}, leave() {}, syncAuth() {} };

  let mounted = false;
  let frameReady = false;
  let visible = false;
  let loadTimer = null;
  let authGeneration = 0;
  let lastAccountKey = null;

  const callCloud = request => invoke('cloud_download_action', { request });
  const openExternal = url => invoke('open_cloud_external_url', { url });

  function isDarkTheme() {
    return Boolean(document.body?.classList?.contains('dark-mode'));
  }

  function buildEmbedUrl() {
    return `${EMBED_ORIGIN}/cloud-embed?theme=pro&dark=${isDarkTheme() ? '1' : '0'}`;
  }

  function currentAccountKey() {
    if (!isAuthenticated?.()) return null;
    const u = getUser?.();
    if (!u) return 'authenticated';
    return String(u.uid || u.username || 'authenticated');
  }

  function postToFrame(payload) {
    if (!frame.contentWindow) return;
    try {
      frame.contentWindow.postMessage(payload, EMBED_ORIGIN);
    } catch (_) {}
  }

  function clearLoadTimer() {
    if (loadTimer) {
      clearTimeout(loadTimer);
      loadTimer = null;
    }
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

  async function pushAuthToFrame(forceBump = false) {
    if (!frameReady) return;
    const accountKey = currentAccountKey();
    if (!forceBump && accountKey === lastAccountKey && authGeneration > 0) return;
    lastAccountKey = accountKey;
    const gen = ++authGeneration;

    if (!accountKey || !isConnected?.()) {
      postToFrame({ type: 'biodl-cloud-auth', generation: gen, ticket: null });
      return;
    }

    try {
      const res = await callCloud({ action: 'ssoTicket' });
      if (gen !== authGeneration) return;
      if (res && typeof res.ticket === 'string' && res.ticket) {
        postToFrame({ type: 'biodl-cloud-auth', generation: gen, ticket: res.ticket });
      } else {
        postToFrame({ type: 'biodl-cloud-auth', generation: gen, ticket: null });
      }
    } catch (_) {
      if (gen !== authGeneration) return;
      postToFrame({ type: 'biodl-cloud-auth', generation: gen, ticket: null });
    }
  }

  async function handleBuyMessage(msg) {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const gen = Number(msg.generation);
    if (!requestId || gen !== authGeneration || !isAuthenticated?.() || !isConnected?.()) {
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
      const data = await callCloud({
        action: 'buyPackage',
        packageId: msg.packageId,
        payType: msg.payType,
        quantity: msg.quantity,
      });
      if (gen !== authGeneration) return;
      // Rust buyPackage 已验证并按当前账号登记精确 checkoutUrl；
      // 嵌入页展示扫码二维码，用户点击「浏览器打开收银台」时再由 biodl-cloud-open-external 触发打开。
      postToFrame({ type: 'biodl-cloud-buy-result', requestId, generation: gen, ok: true, data });
    } catch (err) {
      if (gen !== authGeneration) return;
      postToFrame({
        type: 'biodl-cloud-buy-result',
        requestId,
        generation: gen,
        ok: false,
        error: errText(err),
      });
    }
  }

  function onMessage(event) {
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
      if (Number(msg.generation) === authGeneration && typeof openProfile === 'function') {
        openProfile();
      }
    } else if (msg.type === 'biodl-cloud-open-external') {
      if (Number(msg.generation) === authGeneration && typeof msg.url === 'string' && msg.url.trim()) {
        openExternal(msg.url.trim()).catch(err => {
          if (typeof showToast === 'function') showToast('打开链接失败：' + errText(err), true);
        });
      }
    } else if (msg.type === 'biodl-cloud-buy') {
      void handleBuyMessage(msg);
    }
  }

  window.addEventListener('message', onMessage);

  retryBtn?.addEventListener('click', () => mountFrame(true));
  openBrowserBtn?.addEventListener('click', () => {
    openExternal(WEB_PORTAL_URL).catch(err => {
      if (typeof showToast === 'function') showToast('打开网页版失败：' + errText(err), true);
    });
  });

  if (typeof MutationObserver === 'function' && document.body) {
    new MutationObserver(() => {
      if (frameReady) postToFrame({ type: 'biodl-cloud-theme', dark: isDarkTheme() });
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  return {
    async enter() {
      visible = true;
      mountFrame(false);
      if (frameReady) {
        postToFrame({ type: 'biodl-cloud-theme', dark: isDarkTheme() });
        await pushAuthToFrame(false);
      }
    },
    leave() {
      visible = false;
    },
    syncAuth() {
      if (frameReady) {
        void pushAuthToFrame(false);
      } else if (visible) {
        mountFrame(false);
      }
    },
  };
}
