'use strict';
// Real original main/index/preload/renderer, offline account UI acceptance.
// Run with the explicitly selected Electron executable, NODE_PATH and this cwd.
// On a UI blocker this test fails closed: it never repairs DOM/controller state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
if (process.env.NODE_PATH) require('node:module').Module._initPaths();
const root = path.resolve(__dirname, '..');
assert.equal(process.cwd(), root);
assert.notEqual(process.env.BIODL_HEADLESS, '1');
const { app, BrowserWindow, ipcMain, session } = require('electron');
assert(app && BrowserWindow && ipcMain, 'Use Electron, not Node');
const tempRoot = fs.realpathSync(os.tmpdir());
const temporary = fs.mkdtempSync(path.join(tempRoot, 'check-desktop-account-ui-profile-'));
// Evidence is intentionally separate from the disposable profile and retained.
const evidence = fs.mkdtempSync(path.join(tempRoot, 'check-desktop-account-ui-evidence-'));
process.env.BIODL_LITE_DATA_DIR = path.join(temporary, 'profile');
fs.mkdirSync(process.env.BIODL_LITE_DATA_DIR);
fs.writeFileSync(path.join(process.env.BIODL_LITE_DATA_DIR, 'settings.json'), JSON.stringify({ usageChoice: 'accepted', loggingEnabled: false }));
app.setAppPath(root);
app.getVersion = () => require(path.join(root, 'package.json')).version;
app.setPath('userData', process.env.BIODL_LITE_DATA_DIR);
app.setPath('sessionData', path.join(temporary, 'session'));
app.setPath('logs', path.join(temporary, 'logs'));
app.commandLine.appendSwitch('disable-background-networking');
for (const key of Object.keys(process.env)) if (/^(https?|all|ftp|no)_proxy$/i.test(key)) delete process.env[key];
process.env.NO_PROXY = process.env.no_proxy = '*';
const report = { evidence, screenshots: [], snapshots: [], policyChecks: [], requests: [], externalAttempts: [], rendererErrors: [], console: [], ipc: [], limitations: [] };
const indexUrl = pathToFileURL(path.join(root, 'index.html')).href;
const uid = 'offline-account-ui-stable-uid';
const credentials = { username: 'offline-ui-fixture', password: 'offline-ui-fixture-password' };
const token = 'offline-ui-private-fixture-token';
const expiresAt = '2026-12-09T05:00:00.000Z';
let win, runtime, finished = false, releaseLate, lateMode = false;
let tier='active', introductory=true, regularPrice=1180, failPlans=false, failEntitlement=false, redeemed=false, createCalls=0;
function finish(code, error) {
  if (finished) return;
  finished = true; clearTimeout(deadline);
  if (error) { report.failure = error.stack || String(error); console.error('DESKTOP_ACCOUNT_UI_FAIL', report.failure); }
  try {
    runtime?.dispose(); releaseLate?.();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    const actual = fs.realpathSync(temporary);
    assert.equal(path.dirname(actual), tempRoot);
    assert(path.basename(actual).startsWith('check-desktop-account-ui-profile-'));
    console.log('DESKTOP_ACCOUNT_UI_CLEANUP_TARGET', actual);
    fs.rmSync(actual, { recursive: true, force: false });
    assert.equal(fs.existsSync(actual), false);
    report.profileRemoved = true;
  } catch (cleanupError) { code = 1; report.cleanupFailure = cleanupError.stack; }
  report.exitCode = code;
  fs.writeFileSync(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log('DESKTOP_ACCOUNT_UI_EVIDENCE', evidence);
  console.log('DESKTOP_ACCOUNT_UI_EXIT', code);
  app.exit(code);
}
const deadline = setTimeout(() => finish(2, Error('60s test deadline exceeded')), 60000);
for (const protocol of ['http', 'https']) {
  require(protocol).request = require(protocol).get = () => {
    report.externalAttempts.push('node:' + protocol); throw Error('OFFLINE_NODE_TRANSPORT_BLOCKED');
  };
}
if (globalThis.fetch) globalThis.fetch = async () => { report.externalAttempts.push('node:fetch'); throw Error('OFFLINE_FETCH_BLOCKED'); };
const originalHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => originalHandle(channel, (event, ...args) => { report.ipc.push(channel); return handler(event, ...args); });
app.on('web-contents-created', (_, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('console-message', (_, level, message) => {
    // Original Electron CSP warning is retained, not suppressed or reclassified.
    report.console.push({ level, message });
    if (level >= 3) report.rendererErrors.push(message);
    console.log('RENDERER_CONSOLE', level, message);
  });
  contents.on('render-process-gone', (_, details) => report.rendererErrors.push('render-process-gone:' + details.reason));
});
app.whenReady().then(() => session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
  const blocked = /^(https?|wss?|ftp):/i.test(details.url);
  if (blocked) report.externalAttempts.push(details.url);
  callback({ cancel: blocked });
}));
const main = require('../main.js');
assert.equal(main.isElectron, true);
async function bounded(promise, label) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label + ' exceeded 5s')), 5000); })]); }
  finally { clearTimeout(timer); }
}
async function evaluate(code) { return bounded(win.webContents.executeJavaScript(code), 'renderer evaluate'); }
async function until(code, label) {
  for (let i = 0; i < 120; i++) {
    const value = await evaluate(code); if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error(label + ' not ready');
}
async function snapshot(label) {
  const value = await evaluate(`(()=>{const el=id=>document.getElementById('liteAccount'+id);return {
    identity:el('Identity').textContent,status:el('Status').textContent,tier:el('Tier').textContent,expiry:el('Expiry').textContent,
    disabled:Object.fromEntries(['Username','Password','Login','Refresh','Logout'].map(id=>[id,el(id).disabled])),
    usernameEmpty:el('Username').value==='',passwordEmpty:el('Password').value==='',dark:document.body.classList.contains('dark-mode')};})()`);
  report.snapshots.push({ label, ...value }); console.log('ACCOUNT_SNAPSHOT', label, JSON.stringify(value)); return value;
}
async function capture(label) {
  await evaluate(`document.getElementById('liteAccountHeading').closest('section').scrollIntoView({block:'center'})`);
  // Fixture correction 1: original body/input theme transitions last up to
  // 300ms. Wait 400ms for settled computed colors; do not disable product CSS.
  // No screenshot dependency, only Electron capturePage.
  await new Promise(resolve => setTimeout(resolve, 400));
  const geometry = await evaluate(`(()=>{const section=document.getElementById('liteAccountHeading').closest('section'),form=document.getElementById('liteAccountForm');
    const r=section.getBoundingClientRect(),f=form.getBoundingClientRect();
    const style=el=>{const c=getComputedStyle(el);return {color:c.color,backgroundColor:c.backgroundColor,fontSize:c.fontSize}};
    return {viewport:{width:innerWidth,height:innerHeight},rect:{x:Math.floor(r.x),y:Math.floor(r.y),width:Math.ceil(r.width),height:Math.ceil(r.height)},
      form:{clientWidth:form.clientWidth,scrollWidth:form.scrollWidth,left:f.left,right:f.right},
      outside:[...form.querySelectorAll('*')].filter(el=>{const b=el.getBoundingClientRect();return b.width>0 && (b.left<f.left-1||b.right>f.right+1)}).map(el=>el.id||el.tagName),
      computed:{body:style(document.body),card:style(section.closest('.card')),section:style(section),identity:style(document.getElementById('liteAccountIdentity')),status:style(document.getElementById('liteAccountStatus')),input:style(document.getElementById('liteAccountUsername')),login:style(document.getElementById('liteAccountLogin'))}};})()`);
  const r = geometry.rect;
  assert(r.x >= 0 && r.y >= 0 && r.x + r.width <= geometry.viewport.width + 1 && r.y + r.height <= geometry.viewport.height + 1, 'account capture rect outside viewport');
  const file = path.join(evidence, label + '.png');
  fs.writeFileSync(file, (await bounded(win.webContents.capturePage(r), 'capturePage')).toPNG());
  report.screenshots.push({ file, ...geometry }); console.log('ACCOUNT_SCREENSHOT', JSON.stringify(report.screenshots.at(-1)));
  assert(geometry.form.scrollWidth <= geometry.form.clientWidth + 1, 'account form horizontal overflow');
  assert.deepEqual(geometry.outside, [], 'account form descendant outside form');
}
const options = {
  identityBaseUrl: 'https://identity.example.invalid/', entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender(event) {
    const frame = event.senderFrame;
    const sameOwner = !!win && !win.isDestroyed() && event.sender === win.webContents;
    const topLevel = !!frame && frame === event.sender.mainFrame && frame.parent === null && frame.top === frame;
    const trusted = frame?.url === indexUrl && event.sender.getURL() === indexUrl;
    report.policyChecks.push({ sameOwner, topLevel, trusted }); return sameOwner && topLevel && trusted;
  },
  request: async input => {
    if (!input.url.endsWith('/plans') && !input.url.includes('/lite/checkout')) assert.equal(input.proxy, false);
    report.requests.push({ method: input.method, url: input.url });
    if (input.url === 'https://identity.example.invalid/api/auth/login') {
      assert.equal(input.method, 'POST');
      assert.deepEqual(input.data, { ...credentials, source: 'desktop' });
      if (lateMode) await new Promise(resolve => { releaseLate = resolve; });
      return { status: 200, data: { uid, token } };
    }
    if (input.url.endsWith('/pioneer')) {
      return {status:200,data:{product:'lite',capacity:200,claimed:1,remaining:199,amountCents:3980,
        ...(input.headers.Authorization ? {accountId:uid,rank:tier==='permanent'?1:null,isPioneer:tier==='permanent'} : {})}};
    }
    if (input.url.endsWith('/redeem')) {
      assert.equal(input.method,'POST'); assert.equal(input.headers['X-Lite-Account-Id'],uid);
      assert.match(input.data.code,/^LITE-A{32}$/); const alreadyRedeemed=redeemed;redeemed=true;tier='active';
      return {status:200,data:{success:true,product:'lite',accountId:uid,plan:'month',alreadyRedeemed}};
    }
    if (input.url.endsWith('/plans')) {
      if (failPlans) throw Error('fixture catalog unavailable');
      return {status:200,data:{success:true,firstMonthlyPurchaseAvailable:introductory,plans:
        [['month',introductory?680:1180],['quarter',1980],['year',3980],['permanent',3980]].map(([plan,amountCents])=>({plan,amountCents,...(plan==='month' && regularPrice!==null?{originalPriceCents:regularPrice}:{})}))}};
    }
    if (input.url.includes('/api/lite/checkout')) {
      const orderId='LITE_'+'1'.repeat(32),sessionId='CS_'+'1'.repeat(32);
      let status='pending';
      if (input.url.endsWith('/checkout')) {
        ++createCalls; assert.equal(input.method,'POST');
        if (tier === 'permanent') throw Object.assign(Error('fixture permanent'),{response:{status:409}});
        assert.equal(input.data.plan,'month'); assert.equal(input.data.payType,'wxpay');
      } else {
        assert(input.url.includes('/'+sessionId));
        if (input.url.endsWith('/close') || tier==='permanent') status='closed';
      }
      const record={success:true,orderId,sessionId,plan:'month',payType:'wxpay',status,amountCents:680};
      if (status==='pending') record.checkoutUrl='https://zpayz.cn/submit.php?out_trade_no='+orderId+'&type=wxpay&money=6.80';
      else if (tier==='permanent') record.purchaseBlocked='permanent';
      return {status:200,data:record};
    }
    assert.equal(input.method, 'GET'); assert.equal(input.url, options.entitlementEndpoint);
    if(failEntitlement) throw Error('fixture entitlement unavailable');
    assert.equal(input.headers.Authorization, 'Bearer ' + token); assert.equal(input.headers['X-Lite-Account-Id'], uid);
    return { status: 200, data: { accountId: uid, product: 'lite', status:tier, revision:'qa-projection', serverNow:'2026-11-09T05:00:00.000Z', expiresAt:tier==='permanent'?null:tier==='expired'?'2026-11-01T05:00:00.000Z':expiresAt, validForMs: 10000 } };
  }
};
async function submitLogin() {
  await evaluate(`(()=>{const u=document.getElementById('liteAccountUsername'),p=document.getElementById('liteAccountPassword');
    if(u.disabled||p.disabled||document.getElementById('liteAccountLogin').disabled)throw Error('UI_LOGIN_DISABLED');
    u.value=${JSON.stringify(credentials.username)};p.value=${JSON.stringify(credentials.password)};
    u.dispatchEvent(new Event('input',{bubbles:true}));p.dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('liteAccountForm').requestSubmit();return true;})()`);
}
(async () => {
  assert.match(process.versions.electron, /^30\./); await app.whenReady();
  for (let i = 0; i < 200 && !win; i++) { win = BrowserWindow.getAllWindows()[0]; if (!win) await new Promise(resolve => setTimeout(resolve, 25)); }
  assert(win, 'original main did not create window'); win.webContents.setBackgroundThrottling(false);
  await until(`document.readyState==='complete'&&!!window.__APP_VERSION__&&!!document.getElementById('targetDirInput').value&&document.getElementById('liteAccountStatus').textContent.includes('未配置')`, 'original renderer');
  assert.equal(win.webContents.getURL(), indexUrl);
  const prefs = win.webContents.getLastWebPreferences(); assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false);
  assert.equal(await evaluate(`[...document.scripts].some(s=>s.src.endsWith('/renderer.js'))&&typeof window.api.liteIdentityLogin==='function'&&typeof require==='undefined'`), true);
  await evaluate(`if(document.getElementById('firstRunGuide')?.open) document.getElementById('guideSkip').click()`);
  assert.equal(await evaluate(`document.querySelector('dialog[open]')===null`),true);
  await evaluate(`document.querySelector('.nav-item[onclick*="profile-tab"]').click()`);
  const before = await snapshot('uninstalled'); assert.match(before.status, /账号服务未配置/); assert.equal(before.identity, '未登录');
  assert.equal(before.disabled.Refresh, false);
  assert(['Username', 'Password', 'Login', 'Logout'].every(key => before.disabled[key])); assert.equal(report.requests.length, 0);
  const documentMarker = 'account-ui-same-document-fixture';
  await evaluate(`window.__accountUiDocumentMarker=${JSON.stringify(documentMarker)}`);
  let navigations = 0;
  win.webContents.on('did-start-navigation', () => { navigations++; });
  for (const width of [1280, 800]) {
    win.setContentSize(width, 850);
    for (const dark of [true, false]) {
      await evaluate(`(()=>{if(document.body.classList.contains('dark-mode')!==${dark})document.getElementById('themeToggleBtn').click();})()`);
      await capture(`uninstalled-${width}-${dark ? 'dark' : 'light'}`);
    }
  }
  runtime = main.installLiteIdentityRuntime(options);
  assert.equal(report.requests.length, 0);
  const ipcBefore = report.ipc.length;
  await evaluate(`document.getElementById('liteAccountRefresh').click()`);
  await until(`!document.getElementById('liteAccountLogin').disabled&&!document.getElementById('liteAccountRefresh').disabled`, 'same-document runtime rediscovery');
  const after = await snapshot('installed-user-refresh');
  report.refreshIpcDelta = report.ipc.length - ipcBefore;
  assert.deepEqual(report.ipc.slice(ipcBefore).filter(channel=>channel !== 'lite-pioneer-status'), ['lite-identity-state']);
  assert.equal(after.identity, '未登录'); assert.match(after.status, /使用 BioDownloader 账号登录/);
  assert.equal(after.disabled.Login, false); assert.equal(after.disabled.Refresh, false);
  assert.equal(await evaluate(`window.__accountUiDocumentMarker`), documentMarker);
  assert.equal(navigations, 0, 'runtime discovery must not reload or navigate');
  assert(report.requests.every(request => request.url.endsWith('/pioneer')), 'discovery may only request public pioneer pricing');
  await capture('installed-refresh-recovered-800-light');
  // Only reachable if the real UI supports runtime rediscovery. No window.api login.
  await submitLogin();
  await until(`document.getElementById('liteAccountTier').textContent==='时效会员'`, 'active membership');
  const active = await snapshot('active'); assert.equal(active.identity, uid); assert.match(active.expiry, /有效至.*2026/); assert.equal(active.passwordEmpty, true);
  for (const width of [1280, 800]) {
    win.setContentSize(width, 850);
    for (const dark of [true, false]) {
      await evaluate(`(()=>{if(document.body.classList.contains('dark-mode')!==${dark})document.getElementById('themeToggleBtn').click();})()`);
      await capture(`active-${width}-${dark ? 'dark' : 'light'}`);
    }
  }
  const byId = id => `document.getElementById(${JSON.stringify(id)})`;
  const click = id => evaluate(`${byId(id)}.click()`);
  const navigate = name => evaluate(`document.querySelector('.nav-item[onclick*="${name}-tab"]').click()`);
  async function profile(state) {
    await click('liteAccountRefresh');
    await until(`${byId('liteAccountSummary')}.dataset.state==='${state}' && !${byId('liteAccountRefresh')}.disabled`, state + ' profile');
  }
  tier='trial'; await profile('trial'); assert.match((await snapshot('trial')).expiry,/试用至/);
  tier='expired'; await profile('expired'); assert.match((await snapshot('expired')).expiry,/到期时间.*2026/);
  failEntitlement=true; await profile('unavailable'); failEntitlement=false;
  await evaluate(`${byId('liteAccountVoucher')}.value='LITE-INVALID';${byId('liteAccountVoucherForm')}.requestSubmit()`);
  assert.match(await evaluate(`${byId('liteAccountVoucherNotice')}.textContent`),/完整/);
  for (const expected of ['兑换成功','此券已由本账号兑换']) {
    await evaluate(`${byId('liteAccountVoucher')}.value='LITE-'+'A'.repeat(32);${byId('liteAccountVoucherForm')}.requestSubmit()`);
    await until(`${byId('liteAccountVoucherNotice')}.textContent==='${expected}' && ${byId('liteAccountSummary')}.dataset.state==='active'`,expected);
  }
  tier='permanent'; await profile('permanent');
  await until(`!document.querySelector('[data-pioneer-badge]').hidden`, 'verified pioneer badge');
  assert.equal(await evaluate(`${byId('liteAccountName')}.textContent`), credentials.username);
  await capture('permanent-member');
  await click('liteAccountStoreLink');
  const month = `document.querySelector('[data-store-plan="month"]')`;
  const disabled = `document.querySelectorAll('[data-store-plan]:disabled').length`;
  const quoted = `!${byId('storeRefresh')}.disabled`;
  await until(`${quoted} && ${disabled}===4 && ${byId('storeFeedback')}.textContent.includes('不可重复购买')`, 'all permanent plan buttons disabled');
  assert.equal(await evaluate(`${byId('storeMonthRegular')}.textContent`),'¥11.80','renderer must use the service regular price');
  for (const plan of ['month','quarter','year','permanent']) await evaluate(`document.querySelector('[data-store-plan="${plan}"]').click()`);
  assert.equal(await evaluate(`${byId('storeCheckout')}.open`),false);assert.equal(createCalls,0);
  for (const [width,dark] of [[1280,false],[800,true],[480,false]]) {
    win.setMinimumSize(320,400);win.setContentSize(width,850);
    await evaluate(`if(document.body.classList.contains('dark-mode')!==${dark}) document.getElementById('themeToggleBtn').click()`);
    await until(`innerWidth===${width} && document.body.classList.contains('dark-mode')===${dark}`,'store dimensions');
    await new Promise(resolve=>setTimeout(resolve,400)); // Wait for the shell's existing theme and tab transitions.
    assert.equal(await evaluate(`document.querySelector('dialog[open]')===null`),true);
    const geometry=await evaluate(`(()=>{const rect=e=>e.getBoundingClientRect(),grid=document.querySelector('.package-grid');
      const month=rect(document.querySelector('[data-store-price="month"]')),regular=rect(document.getElementById('storeMonthRegular'));
      const badge=rect(document.querySelector('.lite-recommend')),card=rect(document.querySelector('.lite-permanent-plan'));
      const columns=getComputedStyle(grid).gridTemplateColumns.split(' ').length;
      return {columns,regularRight:regular.left>month.right&&Math.abs(regular.bottom-month.bottom)<8,
        strike:getComputedStyle(document.getElementById('storeMonthRegular')).textDecorationLine,badgeTop:badge.top-card.top,badgeRight:card.right-badge.right,
        bodyFits:document.body.scrollWidth<=innerWidth+1,gridFits:rect(grid).right<=innerWidth+1&&grid.scrollWidth<=grid.clientWidth+1};})()`);
    assert(geometry.regularRight && geometry.strike==='line-through');
    assert(geometry.badgeTop<32 && geometry.badgeRight<32);assert(geometry.bodyFits && geometry.gridFits,JSON.stringify(geometry));
    assert.equal(geometry.columns,width===1280?2:1);
    const file=path.join(evidence,`store-${width}-${dark?'dark':'light'}.png`);
    fs.writeFileSync(file,(await win.webContents.capturePage()).toPNG());report.screenshots.push({file,geometry});
  }
  win.setContentSize(800,850);
  failPlans=true; await click('storeRefresh');
  await until(`${quoted} && ${disabled}===4 && ${byId('storeMonthRegular')}.hidden`,'permanent despite pricing outage, no invented regular price');
  failPlans=false; regularPrice=null; await click('storeRefresh');
  await until(`${quoted} && ${byId('storeMonthRegular')}.hidden`,'missing regular price stays hidden');
  regularPrice=1180;
  tier='expired'; introductory=false; await click('storeRefresh');
  await until(`${quoted} && ${disabled}===0 && ${byId('storeMonthRegular')}.hidden`,'renewal eligibility and regular price');
  assert.equal(await evaluate(`document.querySelector('[data-store-price="month"]').textContent`),'¥11.80');
  introductory=true; await click('storeRefresh'); await until(`${quoted} && !${byId('storeMonthRegular')}.hidden`,'introductory quote');
  await evaluate(`${month}.click()`); await until(`${byId('storeCheckout')}.open`,'payment methods');
  // An external grant between choosing a plan and choosing a payment method must stop creation.
  tier='permanent'; await evaluate(`document.querySelector('[data-store-pay="wxpay"]').click()`);
  await until(`!${byId('storeCheckout')}.open && ${disabled}===4`,'grant before checkout');assert.equal(createCalls,0);
  tier='active'; await click('storeRefresh');await until(`${quoted} && ${disabled}===0`,'available again');
  await evaluate(`${month}.click()`); await until(`${byId('storeCheckout')}.open`,'reopen membership plan');
  await evaluate(`document.querySelector('[data-store-pay="wxpay"]').click()`);
  await until(`${byId('storeQr')}.src.startsWith('data:image/') && !${byId('storeQr')}.hidden`,'offline payment QR');assert.equal(createCalls,1);
  tier='permanent'; await click('storeQuery'); await until(`!${byId('storeQr')}.getAttribute('src') && ${disabled}===4`,'suppress existing payable QR');
  assert.match(await evaluate(`${byId('storeStatus')}.textContent`),/不可重复购买/);
  await click('storeDismiss'); await navigate('profile');tier='active'; await profile('active');
  const authenticatedIpcBefore = report.ipc.length, requestsBeforeRefresh = report.requests.length;
  await evaluate(`document.getElementById('liteAccountRefresh').click()`);
  await until(`!document.getElementById('liteAccountRefresh').disabled`, 'authenticated refresh');
  assert(report.ipc.slice(authenticatedIpcBefore).includes('lite-membership-status'));
  assert(report.requests.slice(requestsBeforeRefresh).every(request => request.method === 'GET'), 'refresh cannot login');
  assert.equal(await evaluate(`window.__accountUiDocumentMarker`), documentMarker); assert.equal(navigations, 0);
  await evaluate(`document.getElementById('liteAccountLogout').click()`);
  await until(`document.getElementById('liteAccountIdentity').textContent==='未登录'&&!document.getElementById('liteAccountLogin').disabled`, 'logout');
  const loggedOut = await snapshot('logout'); assert.equal(loggedOut.passwordEmpty, true); assert.match(loggedOut.status, /已退出/);
  lateMode = true; await submitLogin();
  await until(`!document.getElementById('liteAccountLogout').disabled&&document.getElementById('liteAccountLogin').disabled`, 'pending login');
  assert(releaseLate); assert(await evaluate(`document.getElementById('liteAccountCancel').getBoundingClientRect().width>0`));
  await evaluate(`document.getElementById('liteAccountCancel').click()`);
  await until(`document.getElementById('liteAccountStatus').textContent.includes('已退出')`, 'cancel pending login');
  releaseLate(); releaseLate = null;
  await new Promise(resolve => setTimeout(resolve, 150));
  const late = await snapshot('late-login-after-logout'); assert.equal(late.identity, '未登录'); assert.equal(late.passwordEmpty, true); assert.match(late.status, /已退出/);
  assert(report.policyChecks.every(check => check.sameOwner && check.topLevel && check.trusted));
  assert.deepEqual(report.externalAttempts, []); assert.deepEqual(report.rendererErrors, []);
  assert.equal(report.ipc.some(channel => /consume|billing|recharge|cloud|clash/i.test(channel)), false);
  assert.equal(navigations, 0); report.sameDocumentRecovery = true;
  assert(report.screenshots.length >= 9);
  console.log('DESKTOP_ACCOUNT_UI_SAME_DOCUMENT_DISCOVERY_LOGIN_LOGOUT_LATE_OK');
  console.log('DESKTOP_ACCOUNT_UI_OK');
})().then(() => finish(0), error => finish(1, error));
