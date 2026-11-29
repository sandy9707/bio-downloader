'use strict';
// Offline VM + DOM contract for the real renderer account controller. No network.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const marker = '// 【Lite 账号设置：独立于原下载初始化】';
assert(source.includes(marker), 'account controller must exist');
const controller = source.slice(source.indexOf(marker), source.indexOf('\n})();', source.indexOf(marker)) + 6);
const ids = [...html.matchAll(/id="(liteAccount\w+)"/g)].map(match => match[1]);
for (const id of ids) assert(html.includes(`id="${id}"`), `original settings DOM: ${id}`);
assert.match(html, /type="password" id="liteAccountPassword"/);
assert(!/localStorage|saveSettings|setInterval|innerHTML|isActive/.test(controller));
function harness(overrides = {}) {
  const elements = Object.fromEntries(ids.map(id => [id, { value: '', disabled: false, hidden:false, dataset:{}, textContent: '', listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; } }]));
  let boot;
  const calls = { state: 0, login: 0, logout: 0, status: 0 };
  const api = {
    liteIdentityState: async () => { calls.state++; return calls.login > calls.logout ? { authenticated: true, accountId: 'uid-42' } : { authenticated: false }; },
    liteIdentityLogin: async () => { calls.login++; return { authenticated: true, accountId: 'uid-42' }; },
    liteIdentityLogout: async () => { calls.logout++; return { authenticated: false }; },
    liteMembershipStatus: async () => { calls.status++; return { allowed: true, accountId:'uid-42', status: 'trial', expiresAt: '2030-01-02T00:00:00.000Z', remainingLeaseMs: 1 }; }, ...overrides
  };
  const context = { window: { api, addEventListener(name, fn) { if (name === 'DOMContentLoaded') boot = fn; } }, document: { getElementById: id => elements[id], querySelectorAll: () => [] } };
  vm.runInNewContext(controller, context);
  const submit = () => elements.liteAccountForm.listeners.submit({ preventDefault() {} });
  const click = id => elements[id].listeners.click();
  const credentials = () => { elements.liteAccountUsername.value = 'fixture-user'; elements.liteAccountPassword.value = ['fixture', 'credential'].join('-'); };
  return { elements, api, calls, boot, submit, click, credentials };
}
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
(async () => {
  let h = harness({ liteIdentityState: async () => { throw Error("No handler registered for 'lite-identity-state'"); } });
  await h.boot(); await h.boot();
  assert.match(h.elements.liteAccountStatus.textContent, /账号服务未配置/);
  assert.equal(h.calls.status, 0); assert.equal(h.calls.login, 0);
  assert.equal(h.elements.liteAccountRefresh.disabled, false, 'No handler must leave explicit discovery retry enabled');
  await h.click('liteAccountRefresh');
  assert.match(h.elements.liteAccountStatus.textContent, /账号服务未配置/);
  assert.equal(h.elements.liteAccountRefresh.disabled, false);
  h.api.liteIdentityState = async () => { h.calls.state++; return { authenticated: false }; };
  await h.click('liteAccountRefresh');
  assert.equal(h.calls.state, 1); assert.equal(h.calls.status, 0); assert.equal(h.calls.login, 0);
  assert.equal(h.elements.liteAccountLogin.disabled, false, 'same controller rediscovers installed host without login');
  assert.equal(h.elements.liteAccountRefresh.disabled, false);
  h.api.liteIdentityState = async () => { h.calls.state++; return { authenticated: true, accountId: 'restored-uid' }; };
  await h.click('liteAccountRefresh');
  assert.match(h.elements.liteAccountIdentity.textContent, /restored-uid/); assert.equal(h.calls.status, 1);
  h = harness({ liteIdentityLogin: undefined }); await h.boot();
  assert.match(h.elements.liteAccountStatus.textContent, /当前环境.*不可用/); assert.equal(h.calls.state, 0);
  assert.equal(h.elements.liteAccountRefresh.disabled, true); await h.click('liteAccountRefresh'); assert.equal(h.calls.state, 0);
  h = harness({ liteIdentityState: async () => ({ authenticated: true, accountId: 'existing-uid' }) });
  await h.boot(); assert.equal(h.calls.status, 1); assert.match(h.elements.liteAccountIdentity.textContent, /existing-uid/);
  await h.click('liteAccountLogout');
  h = harness(); await h.boot(); await h.boot(); assert.equal(h.calls.state, 1); assert.equal(h.calls.status, 0);
  let captured, passedObject;
  h.api.liteIdentityLogin = input => {
    h.calls.login++; captured = JSON.parse(JSON.stringify(input)); passedObject = input;
    return Promise.resolve({ authenticated: true, accountId: 'uid-42' });
  };
  h.credentials(); await h.submit(); assert.equal(h.calls.login, 1); assert.equal(h.calls.status, 1);
  assert.equal(captured.username, 'fixture-user'); assert.equal(captured.password, ['fixture', 'credential'].join('-'));
  assert.equal(passedObject.username, ''); assert.equal(passedObject.password, '');
  assert.equal(h.elements.liteAccountUsername.value, ''); assert.equal(h.elements.liteAccountPassword.value, '');
  assert.match(h.elements.liteAccountIdentity.textContent, /uid-42/);
  assert.equal(h.elements.liteAccountTier.textContent, '试用会员'); assert.match(h.elements.liteAccountExpiry.textContent, /试用至.*2030/);
  assert(!/1毫秒|剩余.*1/.test(h.elements.liteAccountStatus.textContent));
  for (const status of ['active', 'permanent', 'expired', 'unavailable']) {
    h.api.liteMembershipStatus = async () => ({ accountId:'uid-42', allowed: ['active', 'permanent'].includes(status), status, expiresAt: status === 'permanent' ? null : '2030-01-02T00:00:00.000Z' });
    await h.click('liteAccountRefresh'); assert.equal(h.elements.liteAccountSummary.dataset.state,status);
  }
  h.api.liteMembershipStatus = async () => ({ allowed: true, isActive: true });
  await h.click('liteAccountRefresh'); assert.equal(h.elements.liteAccountSummary.dataset.state,'unavailable');
  h.api.liteMembershipStatus = async () => ({ allowed: false, status: 'trial' });
  await h.click('liteAccountRefresh'); assert.equal(h.elements.liteAccountSummary.dataset.state,'unavailable');
  h.api.liteMembershipStatus = async () => ({ allowed: false, status: 'unavailable', code: 'LOGIN_REQUIRED' });
  await h.click('liteAccountRefresh'); assert.match(h.elements.liteAccountIdentity.textContent, /未登录/);
  h = harness({ liteIdentityLogin: async () => ({ authenticated: false, message: '<img onerror=attack()>' }) });
  await h.boot(); h.credentials(); await h.submit(); assert.equal(h.calls.status, 0);
  assert.match(h.elements.liteAccountStatus.textContent, /登录失败/); assert.equal(h.elements.liteAccountPassword.value, '');
  h = harness({ liteIdentityLogin: async () => { throw Error('fixture-secret <img onerror=attack()>'); } });
  await h.boot(); h.credentials(); await h.submit();
  assert.match(h.elements.liteAccountStatus.textContent, /登录失败/); assert(!h.elements.liteAccountStatus.textContent.includes('fixture-secret')); assert.equal(h.elements.liteAccountPassword.value, '');
  let late = defer(); h = harness({ liteIdentityLogin: () => { h.calls.login++; return late.promise; } });
  await h.boot(); h.credentials(); const pending = h.submit(); await h.submit(); assert.equal(h.calls.login, 1);
  assert.equal(h.elements.liteAccountPassword.value, '');
  await h.click('liteAccountLogout'); late.resolve({ authenticated: true, accountId: 'late-uid' }); await pending;
  assert.match(h.elements.liteAccountIdentity.textContent, /未登录/); assert.equal(h.calls.status, 0);
  h = harness(); await h.boot(); h.credentials(); await h.submit(); late = defer();
  h.api.liteMembershipStatus = () => { h.calls.status++; return late.promise; };
  const stateBefore = h.calls.state;
  const refresh = h.click('liteAccountRefresh'); await h.click('liteAccountRefresh'); assert.equal(h.calls.state, stateBefore + 1); assert.equal(h.calls.status, 2);
  await h.click('liteAccountLogout'); late.resolve({ allowed: true, status: 'permanent', expiresAt: null }); await refresh;
  assert.match(h.elements.liteAccountStatus.textContent, /已退出/); assert.match(h.elements.liteAccountIdentity.textContent, /未登录/);
  console.log('LITE_ACCOUNT_UI_OK: missing APIs/unconfigured/single state/login UID/authority status/rejection/late logout/no credential persistence (offline VM DOM)');
})().catch(error => { console.error(error); process.exitCode = 1; });
