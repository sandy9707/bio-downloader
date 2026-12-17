import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountCloudWorkspace, EMBED_ORIGIN } from '../cloud-workspace.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(__dirname, '..');

function makeElement(id) {
  const listeners = new Map();
  return {
    id,
    hidden: false,
    src: '',
    textContent: '',
    contentWindow: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn();
    },
  };
}

test('Pro index.html cloud-tab exposes thin embed DOM and tauri.conf.json allows Pro frame-src', () => {
  const html = fs.readFileSync(path.join(uiRoot, 'index.html'), 'utf8');
  for (const id of [
    'cloud-tab', 'cloudEmbedShell', 'cloudEmbedLoading', 'cloudEmbedFallback',
    'cloudEmbedFallbackMsg', 'cloudEmbedRetryBtn', 'cloudEmbedOpenBrowserBtn', 'cloudEmbedFrame',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing cloud DOM id: ${id}`);
  }
  const conf = JSON.parse(fs.readFileSync(path.join(uiRoot, '../src-tauri/tauri.conf.json'), 'utf8'));
  assert.ok(conf.app.security.csp.includes(`frame-src ${EMBED_ORIGIN}`), 'CSP must allow Pro cloud-embed frame-src');
});

test('Pro cloud-workspace handles strict source/origin, ssoTicket handshake, generation fencing, buyPackage, and account switch', async () => {
  const els = new Map();
  for (const id of [
    'cloud-tab', 'cloudEmbedLoading', 'cloudEmbedFallback', 'cloudEmbedFallbackMsg',
    'cloudEmbedRetryBtn', 'cloudEmbedOpenBrowserBtn', 'cloudEmbedFrame',
  ]) {
    els.set(id, makeElement(id));
  }
  const posted = [];
  const frameWin = {
    postMessage(payload, targetOrigin) {
      posted.push({ payload, targetOrigin });
    },
  };
  els.get('cloudEmbedFrame').contentWindow = frameWin;

  const winListeners = new Map();
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevMO = globalThis.MutationObserver;

  let bodyClasses = new Set(['dark-mode']);
  let observerCb = null;
  globalThis.MutationObserver = class {
    constructor(cb) { observerCb = cb; }
    observe() {}
  };
  globalThis.document = {
    getElementById: id => els.get(id) || null,
    body: { classList: { contains: cls => bodyClasses.has(cls) } },
  };
  globalThis.window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
  };

  try {
    let authedUser = { uid: 'u100', username: 'alice' };
    const invokeCalls = [];
    let profileOpened = 0;
    const ws = mountCloudWorkspace({
      invoke: async (cmd, args) => {
        invokeCalls.push({ cmd, args });
        if (cmd === 'cloud_download_action' && args.request.action === 'ssoTicket') {
          return { ok: true, ticket: 'csso_' + 'b'.repeat(48), expiresIn: 30 };
        }
        if (cmd === 'cloud_download_action' && args.request.action === 'buyPackage') {
          return {
            isBalancePay: false,
            orderId: 'ORD_PRO_1',
            checkoutUrl: 'https://zpayz.cn/submit.php?out_trade_no=ORD_PRO_1',
            message: '',
          };
        }
        return null;
      },
      isConnected: () => true,
      isAuthenticated: () => Boolean(authedUser),
      getUser: () => authedUser,
      openProfile: () => { profileOpened++; },
      showToast: () => {},
    });

    await ws.enter();
    assert.equal(els.get('cloudEmbedFrame').src, `${EMBED_ORIGIN}/cloud-embed?theme=pro&dark=1`);
    assert.equal(els.get('cloudEmbedFrame').hidden, true);

    const dispatchMsg = (event) => {
      for (const fn of winListeners.get('message') || []) fn(event);
    };

    // Wrong origin and wrong source must be ignored completely
    dispatchMsg({ source: frameWin, origin: 'https://evil.example', data: { type: 'biodl-cloud-ready' } });
    dispatchMsg({ source: {}, origin: EMBED_ORIGIN, data: { type: 'biodl-cloud-ready' } });
    assert.equal(posted.length, 0);

    // Valid ready triggers theme + ssoTicket generation 1
    dispatchMsg({ source: frameWin, origin: EMBED_ORIGIN, data: { type: 'biodl-cloud-ready' } });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(els.get('cloudEmbedFrame').hidden, false);
    assert.equal(els.get('cloudEmbedLoading').hidden, true);
    assert.deepEqual(posted[0], { payload: { type: 'biodl-cloud-theme', dark: true }, targetOrigin: EMBED_ORIGIN });
    assert.deepEqual(posted[1], {
      payload: { type: 'biodl-cloud-auth', generation: 1, ticket: 'csso_' + 'b'.repeat(48) },
      targetOrigin: EMBED_ORIGIN,
    });

    // Stale generation go-login / open-external / buy must be ignored or rejected
    dispatchMsg({ source: frameWin, origin: EMBED_ORIGIN, data: { type: 'biodl-cloud-go-login', generation: 999 } });
    assert.equal(profileOpened, 0);
    dispatchMsg({ source: frameWin, origin: EMBED_ORIGIN, data: { type: 'biodl-cloud-go-login', generation: 1 } });
    assert.equal(profileOpened, 1);

    // Valid buy delegates to Rust buyPackage and replies with generation 1; explicit open-external opens checkoutUrl
    dispatchMsg({
      source: frameWin,
      origin: EMBED_ORIGIN,
      data: { type: 'biodl-cloud-buy', requestId: 'buy_1', generation: 1, packageId: 'p100', payType: 'alipay', quantity: 1 },
    });
    await new Promise(r => setTimeout(r, 15));
    const buyReply = posted.find(p => p.payload.type === 'biodl-cloud-buy-result');
    assert.equal(buyReply.payload.ok, true);
    assert.equal(buyReply.payload.requestId, 'buy_1');
    assert.equal(buyReply.payload.generation, 1);
    dispatchMsg({
      source: frameWin,
      origin: EMBED_ORIGIN,
      data: { type: 'biodl-cloud-open-external', generation: 1, url: 'https://zpayz.cn/submit.php?out_trade_no=ORD_PRO_1' },
    });
    await new Promise(r => setTimeout(r, 10));
    assert.ok(invokeCalls.some(c => c.cmd === 'open_cloud_external_url' && c.args.url === 'https://zpayz.cn/submit.php?out_trade_no=ORD_PRO_1'));

    // Theme switch posts updated dark state
    bodyClasses = new Set();
    observerCb();
    assert.deepEqual(posted.at(-1), { payload: { type: 'biodl-cloud-theme', dark: false }, targetOrigin: EMBED_ORIGIN });

    // Account logout bumps generation to 2 and sends ticket: null
    authedUser = null;
    ws.syncAuth();
    await new Promise(r => setTimeout(r, 15));
    assert.deepEqual(posted.at(-1), {
      payload: { type: 'biodl-cloud-auth', generation: 2, ticket: null },
      targetOrigin: EMBED_ORIGIN,
    });
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.MutationObserver = prevMO;
  }
});
