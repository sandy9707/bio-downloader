'use strict';
// Require the original main, isolated profile, and real HTTP streams. Only the
// hard-coded NCBI efetch origin is rewritten to loopback; no public network.
require('./check-native-app');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-lite-curl-auth-'));
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
const axios = require('axios'), originalCreate = axios.create;
// Intercept creation only while requiring main; preserve real axios HTTP adapter.
let mainAxios;
axios.create = function (...args) { const instance = originalCreate.apply(this, args); mainAxios ||= instance; return instance; };
const main = require('../main');
axios.create = originalCreate;
const payload = Buffer.alloc(32771, 67), records = 'LOCUS first\n//\nLOCUS second\n//\n';
const privateToken = 'private-host-token-not-renderer', uid = 'shared-original-uid';
const events = [], paths = [];
main.eventBus.on('curl-download-progress', value => events.push(value));
const ownerEvents=[],strangerEvents=[];
const owner = { sender: { send(channel,data) { ownerEvents.push({channel,data}); } } }, stranger = { sender: { send(channel,data) { strangerEvents.push({channel,data}); } } };
const invoke = (channel, input, event = owner) => main.headlessHandlers[channel](event, input);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
let runtime, port, serial = 0, mode = 'active', ownerHook, queryHook, queries = 0;
const options = {
  identityBaseUrl: 'https://identity.example.invalid/', entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender: async event => { if (ownerHook) await ownerHook(); return event === owner; },
  request: async input => {
    if (input.method === 'POST') return { status: 200, data: { uid, token: privateToken } };
    queries++; if (queryHook) await queryHook();
    return { status: 200, data: { accountId: uid, product: mode === 'pro' ? 'pro' : 'lite',
      status: mode === 'expired' ? 'expired' : 'active', revision: 'fixture-r1',
      serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 30000 } };
  }
};
const login = () => invoke('lite-identity-login', { username: 'fixture', password: 'offline-password' });
const install = () => { runtime?.dispose(); runtime = main.installLiteIdentityRuntime(options); };
const server = http.createServer((req, res) => {
  paths.push(req.url);
  if (req.url.startsWith('/efetch?')) {
    const probe = new URL(req.url, 'http://localhost').searchParams.get('retstart') === '999999999';
    res.statusCode = probe ? 400 : 200;
    return res.end(probe ? 'History includes 2 records' : records);
  }
  res.setHeader('Content-Disposition', 'attachment; filename="fixture.bin"');
  res.setHeader('Content-Length', payload.length); res.end(payload);
});
const originalGet = mainAxios.get;
mainAxios.get = function (url, ...args) {
  const target = new URL(url);
  assert.equal(target.origin + target.pathname, 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi', 'only fixed NCBI export transport rewritten');
  return originalGet.call(this, `http://127.0.0.1:${port}/efetch?${target.searchParams}`, ...args);
};
const batch = paginated => ({ saveDir: path.join(temp, 'dest-' + serial++),
  parsed: paginated ? { url: 'https://www.ncbi.nlm.nih.gov/sviewer/viewer.cgi?db=nuccore&query_key=1', cookie: ['WebEnv', 'offline-fixture'].join('='), headers: [] }
    : { url: `http://127.0.0.1:${port}/file`, method: 'GET', headers: [] } });
async function accepted(paginated) {
  const input = batch(paginated), before = paths.length, beforeOwner=ownerEvents.length, beforeGlobal=events.length, beforeStranger=strangerEvents.length;
  const result = await invoke('download-curl', input); assert.equal(result.success, true);
  assert.deepEqual(fs.readFileSync(result.savePath), paginated ? Buffer.from(records) : payload);
  assert.equal(paths.length - before, paginated ? 2 : 1, 'real loopback probe/page or stream');
  assert(ownerEvents.length>beforeOwner,'request sender receives curl progress');assert(ownerEvents.slice(beforeOwner).every(item=>item.channel==='curl-download-progress'));assert.equal(events.length,beforeGlobal,'does not broadcast to unrelated main window');assert.equal(strangerEvents.length,beforeStranger,'other sender receives no progress');
}
async function denied(input, operation, code) {
  const before = paths.length;
  await assert.rejects(operation, code ? { code } : undefined);
  assert.equal(paths.length, before, 'denied admission makes zero source requests, including NCBI probe');
  assert.equal(fs.existsSync(input.saveDir), false, 'denied admission creates zero destination');
}
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r)); port = server.address().port;
  for (const paginated of [false, true]) await accepted(paginated);
  assert.equal(queries, 0, 'uninstalled default stays compatible');
  install();
  for (const paginated of [false, true]) {
    let input = batch(paginated);
    await denied(input, () => invoke('download-curl', input), 'LOGIN_REQUIRED');
    // Renderer token/allowed fields are inert, including a forged event token.
    input = { ...batch(paginated), token: privateToken, allowed: true, membership: { status: 'active', product: 'lite' } };
    input.parsed.token = privateToken;
    await denied(input, () => invoke('download-curl', input), 'LOGIN_REQUIRED');
    await denied(input, () => invoke('download-curl', input, { ...owner, token: privateToken }), 'IDENTITY_SENDER_DENIED');
    for (mode of ['expired', 'pro']) {
      await login(); input = batch(paginated); await denied(input, () => invoke('download-curl', input));
    }
    mode = 'active'; await login(); input = batch(paginated);
    await denied(input, () => invoke('download-curl', input, stranger), 'IDENTITY_SENDER_DENIED');
    const before = queries; await accepted(paginated); await accepted(paginated);
    assert.equal(queries, before + 1, 'active private lease cached, not renderer decisions');
    for (const stage of ['owner', 'entitlement']) for (const mutation of ['logout', 'dispose', 'reinstall']) {
      install(); await login();
      const entered = deferred(), release = deferred();
      const hook = async () => { entered.resolve(); await release.promise; };
      if (stage === 'owner') ownerHook = hook; else queryHook = hook;
      input = batch(paginated);
      await denied(input, async () => {
        const start = invoke('download-curl', input), observed = start.catch(() => {});
        await entered.promise; ownerHook = null; queryHook = null;
        if (mutation === 'logout') await invoke('lite-identity-logout');
        else { runtime.dispose(); runtime = null; if (mutation === 'reinstall') { install(); await login(); } }
        release.resolve(); await observed; return start;
      });
      ownerHook = null; queryHook = null;
    }
    install(); // next shape begins logged out
  }
  runtime.dispose(); runtime = null;
  for (const paginated of [false, true]) await accepted(paginated);
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
  assert(!JSON.stringify(events).includes(privateToken));
  console.log('LITE_CURL_AUTHORIZATION_OK: real main ordinary + paginated HTTP bytes; default compatibility; logged-out/expired/Pro/wrong-owner/forged-token zero source/target; owner/query await logout/dispose/reinstall fences; no public network');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  ownerHook = null; queryHook = null; runtime?.dispose(); mainAxios.get = originalGet;
  server.closeAllConnections(); await new Promise(r => server.close(r));
  const resolved = fs.realpathSync(temp); assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('biodl-lite-curl-auth-')); fs.rmSync(resolved, { recursive: true, force: true });
});
