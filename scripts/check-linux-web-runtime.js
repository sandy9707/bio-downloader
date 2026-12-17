'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-web-'));
process.env.BIODL_LITE_DATA_DIR = profile;
let baselineUrl;
const samplesPath = require.resolve('../shared/speedtest-sources');
const samples = require(samplesPath);
require.cache[samplesPath].exports = { ...samples, get network() { return baselineUrl; } };
const { BiodlServer } = require('../packages/cli/server');
(async () => {
  const bus = require('../main').eventBus;
  const baseline = bus.listenerCount('download-progress');
  const server = new BiodlServer({ host: '127.0.0.1', port: 0 });
  assert.equal(bus.listenerCount('download-progress'), baseline, 'constructing does not leak listeners');
  await server.start();
  assert.equal(bus.listenerCount('download-progress'), baseline + 1);
  let controller;
  try {
    const net = require('net'), sockets = new Set();
    const tunnel = net.createServer(socket => {
      const upstream = net.connect(server.server.address().port, '127.0.0.1');
      for (const connection of [socket, upstream]) { sockets.add(connection); connection.on('close', () => sockets.delete(connection)); }
      socket.on('error', () => upstream.destroy()); upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy()); upstream.on('close', () => socket.destroy());
      socket.pipe(upstream); upstream.pipe(socket);
    });
    await new Promise(resolve => tunnel.listen(0, '127.0.0.1', resolve));
    const forwarded = `http://127.0.0.1:${tunnel.address().port}`;
    try {
      assert.notEqual(tunnel.address().port, server.server.address().port);
      assert.equal((await fetch(forwarded)).status, 200);
      const rpc = await fetch(forwarded + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: forwarded }, body: JSON.stringify({ channel: 'get-settings' }) });
      assert.equal(rpc.status, 200); assert.equal((await rpc.json()).success, true);
      const rejectedIdentity=await fetch(forwarded+'/api/ipc',{method:'POST',headers:{'Content-Type':'application/json',Origin:forwarded},body:JSON.stringify({channel:'save-settings',payload:{token:'fixture-do-not-persist',membership:{permanent:true}}})});
      assert.equal((await rejectedIdentity.json()).success,false,'generic Web settings must not accept private identity');
      const publicRead=await fetch(forwarded+'/api/ipc',{method:'POST',headers:{'Content-Type':'application/json',Origin:forwarded},body:JSON.stringify({channel:'get-settings'})});
      const publicResult=await publicRead.json();assert(!JSON.stringify(publicResult).includes('fixture-do-not-persist'));console.log('WEB_SETTINGS_PRIVATE_IDENTITY_REJECTED_OK');
      const settingsPath=path.join(profile,'settings.json');const fixtureSettings=JSON.parse(fs.readFileSync(settingsPath,'utf8'));fixtureSettings.token='fixture-old-private-token';fs.writeFileSync(settingsPath,JSON.stringify(fixtureSettings));
      const choiceResponse=await fetch(forwarded+'/api/ipc',{method:'POST',headers:{'Content-Type':'application/json',Origin:forwarded},body:JSON.stringify({channel:'set-usage-choice',payload:'accepted'})});
      assert(!choiceResponse.ok || !(await choiceResponse.json()).success);
      const abort = new AbortController(); let timeout;
      try {
        const response = await fetch(forwarded + '/api/events', { signal: abort.signal, headers: { Origin: forwarded } });
        assert.equal(response.status, 200);
        const reader = response.body.getReader(); await reader.read();
        for (const receivedBytes of [128, 256]) {
          bus.emit('download-progress', { index: 77, receivedBytes });
          const packet = await Promise.race([reader.read(), new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('forwarded SSE timeout')), 2000); })]);
          clearTimeout(timeout);
          const text = Buffer.from(packet.value).toString();
          assert(text.includes('download-progress') && text.includes('"receivedBytes":' + receivedBytes));
        }
      } finally { clearTimeout(timeout); abort.abort(); }
      assert.equal((await fetch(forwarded + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' })).status, 403);
    } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => tunnel.close(resolve)); }
    const base = `http://127.0.0.1:${server.server.address().port}`;
    for (const [body, contentType, status] of [
      ['{broken', 'application/json', 400], ['null', 'application/json', 400],
      ['[]', 'application/json', 400], ['{}', 'text/plain', 415],
      [JSON.stringify({ channel: 'api-login' }), 'application/json', 403]
    ]) {
      const response = await fetch(base + '/api/ipc', { method: 'POST', headers: { 'Content-Type': contentType }, body });
      assert.equal(response.status, status); assert((await response.json()).error);
    }
    const healthy = await fetch(base + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'get-settings' }) });
    assert.equal(healthy.status, 200); assert.equal((await healthy.json()).success, true);
    const home = await (await fetch(base)).text();
    assert(home.includes('btnVerifyCompleted') && home.includes('settingsDeepIntegrityToggle') && home.includes('transferBatchError'));
    assert(home.includes('id="cloud-tab"') && home.includes('id="profile-tab"') && home.includes('id="store-tab"'));
    assert(home.includes('id="liteAccountForm"') && home.includes('id="liteAccountLogin"') && home.includes('id="storeCheckout"') && home.includes('id="cloudEmbedFrame"'));
    assert(home.includes('shared/payment-qrcode.js') && home.includes('shared/desktop-store.js') && home.includes('shared/desktop-cloud.js'));
    const page = await (await fetch(base + '/speedtest.html')).text();
    assert(page.includes('web-bridge.js') && page.includes('shared/speedtest-window.js') && page.includes('btnDownloaderTest'));
    const events = {}; let opened, progress = 0, eventSources = 0;
    const window = { open: url => { opened = url; } };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../packages/web/web-bridge.js'), 'utf8'), {
      window, EventSource: class { constructor(url) { assert.equal(url, '/api/events'); this.readyState = 1; eventSources++; } close() { this.readyState = 2; } addEventListener(name, fn) { events[name] = fn; } },
      TextEncoder, crypto: require('node:crypto').webcrypto, fetch: (url, options) => {
        if (options?.body) {
          const message = JSON.parse(options.body);
          if (message.channel === 'save-transfers-history') assert.equal(options.keepalive, message.payload.completed[0]?.name === 'small', 'only small closing flush uses keepalive');
        }
        return fetch(base + url, options);
      }, console
    });
    await window.api.openSpeedtestPage(); assert.equal(opened, '/speedtest.html');
    assert.equal(window.api.startClash, undefined); assert.equal(window.api.login, undefined);
    window.api.onSpeedtestProgress(() => { progress += 100; }); window.api.onSpeedtestProgress(() => progress++);
    events['speedtest-progress']({ data: '{"bytesReceived":128}' }); assert.equal(progress, 1);
    assert.equal(await window.api.getAppVersion(), require('../package.json').version);
    assert.equal(window.api.setUsageChoice, undefined); await window.api.getSettings(); await window.api.getSettings();
    assert.equal(eventSources, 1, 'settings must not rebuild a healthy stream');
    await window.api.getTransfersHistory();
    await window.api.flushTransfersHistory({ completed: [{ name: 'small' }], active: [], failed: [] });
    await window.api.flushTransfersHistory({ completed: [{ name: '大'.repeat(20000) }], active: [], failed: [] });
    await window.api.saveTransfersHistory({ completed: [{ name: 'periodic' }], active: [], failed: [] });
    const forbidden = await fetch(base + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ channel: 'get-settings' }) }); assert.equal(forbidden.status, 403);
    controller = new AbortController();
    const stream = await fetch(base + '/api/events', { signal: controller.signal });
    assert.equal(stream.status, 200); assert.equal(stream.headers.get('x-accel-buffering'), 'no');
    const reader = stream.body.getReader(); await reader.read();
    require('../main').eventBus.emit('download-progress', { index: 1, receivedBytes: 128 });
    let timer;
    try {
      const packet = await Promise.race([reader.read(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('SSE progress not forwarded')), 2000); })]);
      assert(Buffer.from(packet.value).toString().includes('download-progress'));
    } finally { clearTimeout(timer); controller.abort(); }
    baselineUrl = base + '/renderer.js';
    const result = await window.api.speedtestNetwork({ requestId: 'server-small', timeoutMs: 1500 }); assert(result.success && result.bytesReceived > 1000, JSON.stringify(result));
    assert.equal(typeof window.api.speedtestDownloader, 'function');
    assert.equal(typeof window.api.liteIdentityLogin, 'function');
    assert.equal(typeof window.api.liteStore, 'function');
    assert.equal(typeof window.api.liteCloud, 'function');
    assert.equal(typeof window.api.uploadLog, 'function');
    assert.equal(typeof window.api.selectPluginFile, 'function');
    const pluginSpec = await window.api.getPluginDownloadSpec('aria2');
    assert(pluginSpec && typeof pluginSpec === 'object', 'plugin-download-spec must be allowed on Linux Web');
    const invalidSource = await fetch(base + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'speedtest-downloader', payload: { pageId: require('node:crypto').randomUUID(), requestId: 'bad-src', source: 'invalid-source' } }) });
    assert.equal(invalidSource.status, 200);
    assert.equal((await invalidSource.json()).success, false);
    let arrived, closed;
    let arrival = new Promise(r => { arrived = r; }), release = new Promise(r => { closed = r; });
    const origin = require('node:http').createServer((_req, res) => { res.once('close', closed); arrived(); });
    await new Promise(r => origin.listen(0, '127.0.0.1', r));
    try {
      baselineUrl = `http://127.0.0.1:${origin.address().port}/held`;
      const pending = window.api.speedtestNetwork({ requestId: 'stop-before-body' });
      await arrival;
      assert.equal((await window.api.stopSpeedtest('stop-before-body')).stopped, true);
      const stopped = await pending; await release;
      assert.equal(stopped.reason, 'stopped'); assert.equal(stopped.bytesReceived, 0); assert.equal(stopped.bytesPerSecond, 0);
      assert.equal(server.speedtestPages.size, 0);
      arrival = new Promise(r => { arrived = r; }); release = new Promise(r => { closed = r; });
      const gone = new AbortController();
      const orphan = fetch(base + '/api/ipc', { method: 'POST', signal: gone.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'speedtest-network',
          payload: { pageId: require('node:crypto').randomUUID(), requestId: 'disconnect-without-pagehide' } }) });
      const interrupted = assert.rejects(orphan, { name: 'AbortError' });
      await arrival; const at = Date.now(); gone.abort(); await interrupted; await release;
      assert(Date.now() - at < 1000, 'closing the invoking HTTP response must abort the source immediately');
      assert.equal(server.speedtestPages.size, 0);
    } finally { origin.closeAllConnections(); await new Promise(r => origin.close(r)); }
    console.log('LINUX_WEB_RUNTIME_OK', JSON.stringify({ version: require('../package.json').version, bytes: result.bytesReceived, desktopAlignedUI: true, crossOriginRejected: true }));
  } finally { controller?.abort(); await server.stop(); }
  assert.equal(bus.listenerCount('download-progress'), baseline, 'stop removes forwarding listeners');
  assert.equal(server.sseClients.size, 0);
  await server.start();
  try {
    assert.equal(bus.listenerCount('download-progress'), baseline + 1, 'restart forwards exactly once');
    await assert.rejects(server.start(), /已启动/);
  } finally { await server.stop(); }
  assert.equal(bus.listenerCount('download-progress'), baseline);

  // Verify Linux Web with Lite Identity Runtime enabled (matches `biodl-lite start` / desktop sidecar).
  const idProfile = path.join(profile, 'identity-session');
  const stubIdentityRequest = async input => {
    const url = String(input?.url || '');
    if (url.endsWith('/api/auth/login')) {
      if (input.data?.password === 'wrong-pass') throw Object.assign(Error('invalid'), { response: { status: 401 } });
      return { status: 200, data: { token: 'fixture-token-123', uid: '42', accountId: '42' } };
    }
    if (url.endsWith('/api/lite/entitlement')) {
      return { status: 200, data: JSON.stringify({ accountId: '42', product: 'lite', status: 'permanent', expiresAt: null, revision: 'r1', validForMs: 300000, serverNow: new Date().toISOString() }) };
    }
    if (url.endsWith('/api/lite/pioneer')) {
      return { status: 200, data: JSON.stringify({ product: 'lite', capacity: 200, claimed: 20, remaining: 180, amountCents: 3980, accountId: '42', rank: 7, isPioneer: true }) };
    }
    if (url.endsWith('/api/lite/plans')) {
      return { status: 200, data: JSON.stringify({ success: true, firstMonthlyPurchaseAvailable: true, plans: [
        { plan: 'month', amountCents: 680, originalPriceCents: 980 },
        { plan: 'quarter', amountCents: 1980 },
        { plan: 'year', amountCents: 3980 },
        { plan: 'permanent', amountCents: 3980 }
      ] }) };
    }
    if (url.includes('/api/user/info?token=')) {
      return { status: 200, data: JSON.stringify({ id: 42, uid: '42', username: 'linux_tester', balance: 10, remainingTraffic: 1073741824 }) };
    }
    if (url.endsWith('/api/user/upload-log')) {
      return { status: 200, data: JSON.stringify({ success: true, message: '日志上传成功' }) };
    }
    throw Object.assign(Error('unexpected stub url ' + url), { response: { status: 404 } });
  };
  const idServer = new BiodlServer({ host: '127.0.0.1', port: 0, enableIdentity: true, identityRequest: stubIdentityRequest, identitySessionDir: idProfile });
  await idServer.start();
  try {
    const idBase = `http://127.0.0.1:${idServer.server.address().port}`;
    const call = async (channel, payload) => (await fetch(idBase + '/api/ipc', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel, payload })
    })).json();
    const initial = await call('lite-identity-state');
    assert.equal(initial.success, true); assert.equal(initial.result.authenticated, false);
    const blockedStart = await call('start-download', { files: [{ name: 'a.bin', url: 'https://example.invalid/a.bin' }], targetDir: profile });
    assert.equal(blockedStart.success, false); assert.equal(blockedStart.code, 'LOGIN_REQUIRED');
    const badLogin = await call('lite-identity-login', { username: 'linux_tester', password: 'wrong-pass' });
    assert.equal(badLogin.success, false); assert.equal(badLogin.code, 'IDENTITY_REJECTED');
    const goodLogin = await call('lite-identity-login', { username: 'linux_tester', password: 'correct-pass' });
    assert.equal(goodLogin.success, true); assert.equal(goodLogin.result.authenticated, true); assert.equal(goodLogin.result.accountId, '42');
    const member = await call('lite-membership-status', true);
    assert.equal(member.success, true); assert.equal(member.result.allowed, true); assert.equal(member.result.status, 'permanent');
    const pioneer = await call('lite-pioneer-status');
    assert.equal(pioneer.success, true); assert.equal(pioneer.result.amountCents, 3980);
    const store = await call('lite-store', { action: 'plans', expectedAccountId: '42' });
    assert.equal(store.success, true); assert.equal(store.result.plans[0].amountCents, 680);
    const cloud = await call('lite-cloud', { action: 'quota', expectedAccountId: '42' });
    assert.equal(cloud.success, true); assert.equal(cloud.result.username, 'linux_tester');
    const uploaded = await call('lite-upload-log', { filename: 'test.log', content: 'hello' });
    assert.equal(uploaded.success, true);
    const loggedOut = await call('lite-identity-logout');
    assert.equal(loggedOut.success, true); assert.equal(loggedOut.result.authenticated, false);
    const blockedAgain = await call('start-download', { files: [{ name: 'a.bin', url: 'https://example.invalid/a.bin' }], targetDir: profile });
    assert.equal(blockedAgain.success, false); assert.equal(blockedAgain.code, 'LOGIN_REQUIRED');
    console.log('LINUX_WEB_IDENTITY_RUNTIME_OK');
  } finally {
    await idServer.stop();
  }
  assert.equal(bus.listenerCount('download-progress'), baseline);
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  const absolute = fs.realpathSync(profile), root = fs.realpathSync(os.tmpdir());
  assert(path.dirname(absolute) === root && path.basename(absolute).startsWith('biodl-web-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
