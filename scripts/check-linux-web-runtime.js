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
    assert(!home.includes('id="cloud-tab"') && home.includes('id="profile-tab"') && home.includes('id="store-tab"'));
    const page = await (await fetch(base + '/speedtest.html')).text(); assert(page.includes('web-bridge.js') && page.includes('startNetworkTest'));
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
    assert.equal(window.api.speedtestDownloader, undefined);
    const denied = await fetch(base + '/api/ipc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'speedtest-downloader' }) });
    assert.equal(denied.status, 403);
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
    console.log('LINUX_WEB_RUNTIME_OK', JSON.stringify({ version: require('../package.json').version, bytes: result.bytesReceived, accountFreeSSE: true, crossOriginRejected: true }));
  } finally { controller?.abort(); await server.stop(); }
  assert.equal(bus.listenerCount('download-progress'), baseline, 'stop removes forwarding listeners');
  assert.equal(server.sseClients.size, 0);
  await server.start();
  try {
    assert.equal(bus.listenerCount('download-progress'), baseline + 1, 'restart forwards exactly once');
    await assert.rejects(server.start(), /已启动/);
  } finally { await server.stop(); }
  assert.equal(bus.listenerCount('download-progress'), baseline);
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  const absolute = fs.realpathSync(profile), root = fs.realpathSync(os.tmpdir());
  assert(path.dirname(absolute) === root && path.basename(absolute).startsWith('biodl-web-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
