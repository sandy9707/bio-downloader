'use strict';
// Offline contract test for Lite in-app Cloud Download (lite-cloud + production host + IPC + UI DOM).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createProductionRequest } = require('../src/main/lite-production-host');
const { createLiteCloud } = require('../src/main/lite-cloud');
const { createLiteIdentitySession } = require('../src/main/lite-identity-session');
const { registerLiteIdentityHandlers } = require('../src/main/lite-identity-ipc');

const root = path.resolve(__dirname, '..');
const base = 'https://biodown.ye.aimeals.cn';
const secret = 'cloud-fixture-secret-token-xyz';
const uid = '100042';

(async () => {
  // 1. Validate desktop-cloud.js syntax & DOM ID consistency with index.html
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const cloudJs = fs.readFileSync(path.join(root, 'shared/desktop-cloud.js'), 'utf8');
  new vm.Script(cloudJs, { filename: 'shared/desktop-cloud.js' });
  assert(!html.includes('biodown-pro.ye.aimeals.cn'), 'index.html must stay decoupled from biodown-pro');
  assert(!cloudJs.includes('biodown-pro.ye.aimeals.cn'), 'desktop-cloud.js must stay decoupled from biodown-pro');
  for (const id of [
    'cloud-tab', 'cloudEmbedShell', 'cloudEmbedLoading', 'cloudEmbedFallback',
    'cloudEmbedFallbackMsg', 'cloudEmbedRetryBtn', 'cloudEmbedOpenBrowserBtn', 'cloudEmbedFrame'
  ]) {
    assert(html.includes(`id="${id}"`), `Missing cloud DOM id: ${id}`);
  }
  assert(cloudJs.includes('https://biodown.ye.aimeals.cn'), 'desktop-cloud.js must target biodown.ye.aimeals.cn');
  assert(cloudJs.includes("action: 'ssoTicket'"), 'desktop-cloud.js must use short-lived ssoTicket handshake');
  assert(cloudJs.includes('event.source !== frame.contentWindow || event.origin !== EMBED_ORIGIN'), 'desktop-cloud.js must validate message source and origin');

  // 2. Test production request allowlist + cloud handler + IPC projection
  const calls = [];
  const transport = async config => {
    calls.push(config);
    assert.equal(config.proxy, false);
    assert.equal(config.maxRedirects, 0);
    if (config.url.startsWith(base + '/api/user/info?token=')) {
      return {
        status: 200,
        data: JSON.stringify({
          success: true,
          token: secret,
          username: 'tester',
          uid,
          balance: 25.5,
          remainingTraffic: 100 * 1024 ** 3,
          limitedTrafficLimit: 100 * 1024 ** 3,
          limitedTrafficConsumed: 0,
          permanentTrafficLimit: 0,
          permanentTrafficConsumed: 0,
          isActive: true
        })
      };
    }
    if (config.url === base + '/api/user/cloud-sso-ticket') {
      assert.equal(config.data.token, secret);
      return {
        status: 200,
        data: JSON.stringify({
          ok: true,
          ticket: 'csso_' + 'a'.repeat(48),
          expiresIn: 30,
          token: secret
        })
      };
    }
    if (config.url === base + '/api/cloud/project/runs') {
      return { status: 200, data: JSON.stringify({ project: 'PRJNA727404', runs: ['SRR1', 'SRR2'], cached: true }) };
    }
    if (config.url === base + '/api/cloud/resolve') {
      return { status: 200, data: JSON.stringify({ totalBytes: 2048, files: [{ name: 'SRR1.sra', url: 'https://example.invalid/SRR1.sra', size: 2048, folder: 'PRJNA727404' }] }) };
    }
    if (config.url === base + '/api/cloud/download/start') {
      assert.equal(config.data.token, secret);
      return { status: 200, data: JSON.stringify({ taskId: 'task_001', accessKey: 'key_abc', status: 'pending' }) };
    }
    if (config.url === base + '/api/cloud/tasks/list') {
      assert.equal(config.data.token, secret);
      return { status: 200, data: JSON.stringify({ tasks: [{ id: 'task_001', accessKey: 'key_abc', status: 'running', token: secret, files: [{ index: 0, name: 'SRR1.sra', status: 'downloading', receivedBytes: 512, totalBytes: 2048, percentage: 25 }] }] }) };
    }
    if (config.url === base + '/api/pay/packages') {
      return { status: 200, data: JSON.stringify({ packages: [{ id: 'p100', name: '100G 套餐', price: 10, days: 30, trafficBytes: 100 * 1024 ** 3, maxDevices: 2, permanent: false }] }) };
    }
    if (config.url === base + '/api/pay/create') {
      if (config.data.packageId === 'fail_balance') {
        const e = new Error('400');
        e.response = { status: 400, data: JSON.stringify({ error: `余额不足 (${secret})` }) };
        throw e;
      }
      return { status: 200, data: JSON.stringify({ isBalancePay: false, orderId: 'ORD_1', checkoutUrl: 'https://zpayz.cn/submit.php?out_trade_no=ORD_1' }) };
    }
    throw new Error('Unexpected URL: ' + config.url);
  };

  const request = createProductionRequest(transport);
  const fetchCloud = createLiteCloud(base, request);
  const session = createLiteIdentitySession({
    login: async () => ({ accountId: uid, token: secret }),
    fetchEntitlement: async () => ({ accountId: uid, product: 'lite', status: 'permanent', serverNow: new Date().toISOString(), expiresAt: null, revision: 'r1', validForMs: 60000 }),
    fetchCloud
  });
  const handlers = new Map();
  const owner = {};
  registerLiteIdentityHandlers({
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: ch => handlers.delete(ch)
  }, { session, authorizeSender: ev => ev.sender === owner });
  const call = (ch, input) => handlers.get(ch)({ sender: owner }, input);

  // Unauthenticated: public projectRuns / resolve / packages work; quota / tasks / start rejected
  const runs = await call('lite-cloud', { action: 'projectRuns', project: 'prjna727404' });
  assert.deepEqual(runs.runs, ['SRR1', 'SRR2']);
  const pkgs = await call('lite-cloud', { action: 'packages' });
  assert.equal(pkgs.packages.length, 1);
  await assert.rejects(call('lite-cloud', { action: 'quota' }), /请先在「我的」中登录账号/);
  await assert.rejects(call('lite-cloud', { action: 'ssoTicket' }), /请先在「我的」中登录账号/);
  await assert.rejects(call('lite-cloud', { action: 'tasks' }), /请先在「我的」中登录账号/);

  // Login and test full authenticated flow + zero secret leakage
  await call('lite-identity-login', { username: 'tester', password: 'pw' });
  const ticketRes = await call('lite-cloud', { action: 'ssoTicket', expectedAccountId: uid });
  assert.equal(ticketRes.ok, true);
  assert.equal(ticketRes.accountId, uid);
  assert.match(ticketRes.ticket, /^csso_[a-f0-9]{48}$/);
  assert.equal(ticketRes.expiresIn, 30);
  assert(!JSON.stringify(ticketRes).includes(secret), 'ssoTicket must never leak permanent token');
  await assert.rejects(call('lite-cloud', { action: 'ssoTicket', expectedAccountId: 'other-uid' }), /账号已切换/);
  const quota = await call('lite-cloud', { action: 'quota', expectedAccountId: uid });
  assert.equal(quota.actualCloudBytes, Math.floor((100 * 1024 ** 3) / 2));
  assert.equal(quota.balance, 25.5);
  assert(!JSON.stringify(quota).includes(secret), 'quota must never leak token');

  const resolved = await call('lite-cloud', { action: 'resolve', type: 'sra_raw', ids: ['SRR1'] });
  assert.equal(resolved.files.length, 1);

  const started = await call('lite-cloud', { action: 'start', type: 'sra_raw', files: resolved.files, expectedAccountId: uid });
  assert.equal(started.taskId, 'task_001');

  const list = await call('lite-cloud', { action: 'tasks', expectedAccountId: uid });
  assert.equal(list.tasks.length, 1);
  assert(!JSON.stringify(list).includes(secret), 'tasks must never leak token');

  const bought = await call('lite-cloud', { action: 'buyPackage', packageId: 'p100', payType: 'alipay', quantity: 1 });
  assert.equal(bought.orderId, 'ORD_1');
  assert.equal(bought.checkoutUrl, 'https://zpayz.cn/submit.php?out_trade_no=ORD_1');

  // Server error surfaces clean message AND redacts any accidental secret echo
  await assert.rejects(
    call('lite-cloud', { action: 'buyPackage', packageId: 'fail_balance', payType: 'balance', quantity: 1 }),
    err => err.message.includes('余额不足') && !err.message.includes(secret)
  );

  // Reject foreign URLs & invalid params
  await assert.rejects(request({ url: 'https://evil.example/api/cloud/resolve', method: 'POST', cloud: true }));
  await assert.rejects(call('lite-cloud', { action: 'projectRuns', project: 'INVALID' }), /BioProject/);
  await assert.rejects(call('lite-cloud', { action: 'tasks', expectedAccountId: 'other-uid' }), /账号已切换/);

  // 3. Runtime handshake test for shared/desktop-cloud.js (reads authenticated:true, generation fencing, buy, logout revoke)
  const makeEl = (id, active = false) => {
    const handlers = new Map();
    const classes = new Set(active ? ['active'] : []);
    return {
      id,
      hidden: false,
      src: '',
      textContent: '',
      contentWindow: null,
      classList: { contains: c => classes.has(c), add: c => classes.add(c), remove: c => classes.delete(c) },
      addEventListener(type, fn) { if (!handlers.has(type)) handlers.set(type, []); handlers.get(type).push(fn); },
      click() { for (const fn of handlers.get('click') || []) fn(); }
    };
  };
  const dom = new Map([
    ['cloud-tab', makeEl('cloud-tab', true)],
    ['cloudEmbedLoading', makeEl('cloudEmbedLoading')],
    ['cloudEmbedFallback', makeEl('cloudEmbedFallback')],
    ['cloudEmbedFallbackMsg', makeEl('cloudEmbedFallbackMsg')],
    ['cloudEmbedRetryBtn', makeEl('cloudEmbedRetryBtn')],
    ['cloudEmbedOpenBrowserBtn', makeEl('cloudEmbedOpenBrowserBtn')],
    ['cloudEmbedFrame', makeEl('cloudEmbedFrame')]
  ]);
  const posted = [];
  const openedUrls = [];
  let switchedTab = '';
  const frameWin = { postMessage: (payload, targetOrigin) => posted.push({ payload: JSON.parse(JSON.stringify(payload)), targetOrigin }) };
  dom.get('cloudEmbedFrame').contentWindow = frameWin;
  const winListeners = new Map();
  const docListeners = new Map();
  let signedInState = { authenticated: true, accountId: uid };
  let slowIdentityDeferred = null;
  let slowTicketDeferred = null;
  const fakeWindow = {
    addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); },
    matchMedia: () => ({ matches: false }),
    switchTab: tabId => { switchedTab = tabId; },
    api: {
      liteIdentityState: async () => {
        if (slowIdentityDeferred) {
          const d = slowIdentityDeferred;
          slowIdentityDeferred = null;
          return d.promise;
        }
        return signedInState;
      },
      liteCloud: async req => {
        if (req.action === 'ssoTicket' && slowTicketDeferred) {
          const d = slowTicketDeferred;
          slowTicketDeferred = null;
          await d.promise;
        }
        return call('lite-cloud', req);
      },
      openExternalUrl: async url => { openedUrls.push(url); return { success: true }; }
    }
  };
  const fakeDocument = {
    hidden: false,
    documentElement: { getAttribute: () => 'light' },
    getElementById: id => dom.get(id) || null,
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); }
  };
  vm.runInNewContext(cloudJs, {
    window: fakeWindow,
    document: fakeDocument,
    URL,
    Set,
    MutationObserver: class { observe() {} },
    setTimeout,
    clearTimeout
  });
  for (const fn of winListeners.get('DOMContentLoaded') || []) fn();
  assert.equal(dom.get('cloudEmbedFrame').src, `${base}/cloud-embed?theme=lite&dark=0`);
  const emitMsg = ev => { for (const fn of winListeners.get('message') || []) fn(ev); };
  // Foreign origin & wrong source rejected
  emitMsg({ source: frameWin, origin: 'https://evil.example', data: { type: 'biodl-cloud-ready' } });
  emitMsg({ source: {}, origin: base, data: { type: 'biodl-cloud-ready' } });
  assert.equal(posted.length, 0);
  // Valid ready -> theme + auth ticket gen 1
  emitMsg({ source: frameWin, origin: base, data: { type: 'biodl-cloud-ready' } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(dom.get('cloudEmbedFrame').hidden, false);
  assert.deepEqual(posted[0], { payload: { type: 'biodl-cloud-theme', dark: false }, targetOrigin: base });
  assert.deepEqual(posted[1], {
    payload: { type: 'biodl-cloud-auth', generation: 1, ticket: 'csso_' + 'a'.repeat(48) },
    targetOrigin: base
  });
  // Stale generation go-login ignored; matching generation opens profile-tab
  emitMsg({ source: frameWin, origin: base, data: { type: 'biodl-cloud-go-login', generation: 99 } });
  assert.equal(switchedTab, '');
  emitMsg({ source: frameWin, origin: base, data: { type: 'biodl-cloud-go-login', generation: 1 } });
  assert.equal(switchedTab, 'profile-tab');
  // Buy package registers checkoutUrl without forcibly stealing window focus; explicit open-external opens it
  emitMsg({
    source: frameWin,
    origin: base,
    data: { type: 'biodl-cloud-buy', requestId: 'b1', generation: 1, packageId: 'p100', payType: 'alipay', quantity: 1 }
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(openedUrls.length, 0, 'buyPackage should register checkoutUrl for QR modal without auto-stealing focus');
  const buyReply = posted.find(p => p.payload.type === 'biodl-cloud-buy-result');
  assert.equal(buyReply.payload.ok, true);
  assert.equal(buyReply.payload.generation, 1);
  emitMsg({
    source: frameWin,
    origin: base,
    data: { type: 'biodl-cloud-open-external', generation: 1, url: 'https://zpayz.cn/submit.php?out_trade_no=ORD_1' }
  });
  assert.ok(openedUrls.includes('https://zpayz.cn/submit.php?out_trade_no=ORD_1'));

  // P2-02 regression: a slow older identity lookup must NOT overwrite a newer logout!
  let resolveSlow;
  slowIdentityDeferred = { promise: new Promise(r => { resolveSlow = r; }) };
  // Start slow refresh for account A
  emitMsg({ source: frameWin, origin: base, data: { type: 'biodl-cloud-need-ticket', generation: 1 } });
  // Immediately log out before slow lookup finishes
  signedInState = { authenticated: false };
  for (const fn of winListeners.get('biodl-lite-identity-changed') || []) fn();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(posted.at(-1), {
    payload: { type: 'biodl-cloud-auth', generation: 2, ticket: null },
    targetOrigin: base
  });
  const countAfterLogout = posted.length;
  // Now late slow lookup returns old Account A -> MUST be discarded!
  resolveSlow({ authenticated: true, accountId: uid });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(posted.length, countAfterLogout, 'late slow liteIdentityState must not supersede newer logout');
  openedUrls.length = 0;
  emitMsg({
    source: frameWin,
    origin: base,
    data: { type: 'biodl-cloud-open-external', generation: 2, url: 'https://zpayz.cn/submit.php?out_trade_no=ORD_1' }
  });
  assert.equal(openedUrls.length, 0, 'checkoutUrl from previous account must be cleared after logout');

  // R2 P2-01 regression: same-account non-forced refresh during in-flight ssoTicket MUST NOT drop the ticket!
  let resolveSlowTicket;
  slowTicketDeferred = { promise: new Promise(r => { resolveSlowTicket = r; }) };
  signedInState = { authenticated: true, accountId: uid };
  const beforeSlowCount = posted.length;
  emitMsg({ source: frameWin, origin: base, data: { type: 'biodl-cloud-need-ticket', generation: 2 } });
  await new Promise(r => setTimeout(r, 10));
  // Concurrent visibility/identity event for the SAME account while ssoTicket is still pending
  for (const fn of winListeners.get('biodl-lite-identity-changed') || []) fn();
  await new Promise(r => setTimeout(r, 10));
  resolveSlowTicket();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(posted.length, beforeSlowCount + 1, 'in-flight same-account ssoTicket must still be delivered');
  assert.deepEqual(posted.at(-1), {
    payload: { type: 'biodl-cloud-auth', generation: 3, ticket: 'csso_' + 'a'.repeat(48) },
    targetOrigin: base
  });

  console.log('LITE_CLOUD_CONTRACT_OK: DOM/syntax, allowlist, auth gate, ssoTicket handshake, 2x quota, resolve/start/tasks/buy, zero secret leak, error sanitization');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
