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
    'cloud-tab', 'cdAccountLabel', 'cdQuotaValue', 'cdBalanceValue', 'cdGoLoginBtn',
    'cdRefreshQuotaBtn', 'cdCenterPanel', 'cdTransfersPanel', 'cdTutorialPanel', 'cdStorePanel',
    'cdType', 'cdSourceGrid', 'cdProjectBox', 'cdProjectId', 'cdProjectQueryBtn', 'cdIds',
    'cdResolveBtn', 'cdStartBtn', 'cdResolveCard', 'cdResolveList', 'cdHistoryList',
    'cdLimitedPlans', 'cdPermPlans', 'cdShareDialog', 'cdPayDialog'
  ]) {
    assert(html.includes(`id="${id}"`), `Missing cloud DOM id: ${id}`);
  }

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
  await assert.rejects(call('lite-cloud', { action: 'tasks' }), /请先在「我的」中登录账号/);

  // Login and test full authenticated flow + zero secret leakage
  await call('lite-identity-login', { username: 'tester', password: 'pw' });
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

  console.log('LITE_CLOUD_CONTRACT_OK: DOM/syntax, allowlist, auth gate, 2x quota, resolve/start/tasks/buy, zero secret leak, error sanitization');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
