'use strict';
// Original main + isolated profile. Identity transport is host fixture only;
// downloads exercise the real worker against loopback, never an external host.
require('./check-native-app');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-lite-download-auth-'));
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
const main = require('../main');
const payload = Buffer.alloc(65539, 71), events = [];
let hits = 0, queries = 0, nextId = 810000, runtime, responseMode = 'active', pendingQuery, ownerHook;
const requestedPaths = [];
const batchHits = input => requestedPaths.filter(value => value === new URL(input.files[0].url).pathname).length;
const uid = 'shared-original-uid', privateToken = 'fixture-private-download-token';
const owner = { sender: { send(channel, value) { events.push({ channel, value }); } } };
const stranger = { sender: { send() {} } };
const invoke = (channel, input, event = owner) => main.headlessHandlers[channel](event, input);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const entitlement = () => ({ accountId: uid, product: responseMode === 'pro' ? 'pro' : 'lite',
  status: responseMode === 'expired' ? 'expired' : 'active', revision: 'fixture-r1',
  serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 30000 });
const options = {
  identityBaseUrl: 'https://identity.example.invalid/', entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender: async event => { if (ownerHook) await ownerHook(); return event === owner; },
  request: async input => {
    if (input.method === 'POST') return { status: 200, data: { uid, token: privateToken } };
    queries++;
    if (pendingQuery) { const p = pendingQuery; pendingQuery = null; await p.promise; }
    if (responseMode === 'offline') throw Error('fixture unavailable');
    if (responseMode === '401') return { status: 401, data: {} };
    return { status: 200, data: entitlement() };
  }
};
const server = http.createServer((req, res) => {
  hits++; requestedPaths.push(req.url);
  let start = 0, end = payload.length - 1;
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  if (range) { start = +range[1]; if (range[2]) end = Math.min(+range[2], end); res.statusCode = 206; res.setHeader('Content-Range', `bytes ${start}-${end}/${payload.length}`); }
  res.setHeader('ETag', '"fixture-stable"');
  res.setHeader('Content-Length', end - start + 1);
  res.end(req.method === 'HEAD' ? undefined : payload.subarray(start, end + 1));
});
let port;
const batch = () => { const id = nextId++; return { files: [{ name: `file-${id}.bin`, url: `http://127.0.0.1:${port}/data-${id}`, size: payload.length, originalIndex: id, engine: 'native' }], targetDir: path.join(temp, `dest-${id}`), maxConcurrent: 1 }; };
const login = () => invoke('lite-identity-login', { username: 'fixture', password: 'offline-password' });
const history = () => {
  const filename = path.join(process.env.BIODL_LITE_DATA_DIR, 'transfers.json');
  return JSON.stringify({ projection: main.headlessHandlers['get-transfers-history'](owner),
    persisted: fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : null });
};
async function denied(input, operation, code) {
  const before = { hits, events: events.length, history: history() };
  const settled = await Promise.allSettled([operation()]);
  assert.equal(settled[0].status, 'rejected', 'installed runtime must reject unauthorized new batch');
  if (code) assert.equal(settled[0].reason.code, code);
  assert.equal(hits, before.hits, 'no download request/engine');
  assert.equal(events.length, before.events, 'no download status/history side effects');
  assert.equal(history(), before.history, 'history byte projection unchanged');
  assert.equal(fs.existsSync(input.targetDir), false, 'initial denial does not mkdir');
}
async function accepted(input) {
  const result = await invoke('start-download', input);
  assert.equal(result.completed, 1);
  assert.deepEqual(fs.readFileSync(path.join(input.targetDir, input.files[0].name)), payload);
}
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r)); port = server.address().port;
  await accepted(batch()); assert.equal(queries, 0, 'uninstalled default unchanged');
  runtime = main.installLiteIdentityRuntime(options);
  let input = batch(); await denied(input, () => invoke('start-download', input), 'LOGIN_REQUIRED');
  for (const mode of ['expired', 'pro', 'offline', '401']) {
    responseMode = mode; await login(); input = batch();
    await denied(input, () => invoke('start-download', input));
  }
  responseMode = 'active'; await login();
  input = batch(); await denied(input, () => invoke('start-download', input, stranger), 'IDENTITY_SENDER_DENIED');
  const beforeQueries = queries; await accepted(batch()); assert.equal(queries, beforeQueries + 1);
  await accepted(batch()); assert.equal(queries, beforeQueries + 1, 'valid lease reused, no redundant network');
  for (const mutate of ['logout', 'reinstall']) {
    await login(); const gate = deferred(), entered = deferred(); pendingQuery = gate;
    // Observe host query entry without relying on timers.
    const oldRequest = options.request;
    runtime.dispose(); runtime = main.installLiteIdentityRuntime({ ...options, request: async value => { if (value.method !== 'POST') entered.resolve(); return oldRequest(value); } });
    await login(); input = batch();
    await denied(input, async () => {
      const start = invoke('start-download', input); const observed = start.catch(() => {});
      await entered.promise;
      if (mutate === 'logout') await invoke('lite-identity-logout');
      else { runtime.dispose(); runtime = main.installLiteIdentityRuntime(options); await login(); }
      gate.resolve(); await observed; return start;
    }, 'IDENTITY_SESSION_CHANGED');
  }
  // Owner policy itself may await across logout, even before session.authorize.
  await login(); const gate = deferred(), entered = deferred();
  ownerHook = async () => { entered.resolve(); await gate.promise; };
  input = batch();
  await denied(input, async () => {
    const start = invoke('start-download', input); const observed = start.catch(() => {});
    await entered.promise; ownerHook = null; await invoke('lite-identity-logout'); gate.resolve(); await observed; return start;
  });
  // Final accept fence after async disk preparation: no history/worker may start.
  for (const mutate of ['logout', 'reinstall', 'lease']) {
    runtime.dispose(); responseMode = 'active';
    runtime = main.installLiteIdentityRuntime({ ...options, request: async value => {
      const result = await options.request(value);
      if (mutate === 'lease' && value.method !== 'POST') result.data.validForMs = 1000;
      return result;
    } }); await login();
    const original = fs.promises.statfs, enteredPrep = deferred(), releasePrep = deferred();
    fs.promises.statfs = async (...args) => { enteredPrep.resolve(); await releasePrep.promise; return original(...args); };
    input = batch(); const before = { history: history(), events: events.length };
    try {
      const start = invoke('start-download', input); const observed = start.catch(() => {}); await enteredPrep.promise;
      if (mutate === 'logout') await invoke('lite-identity-logout');
      else if (mutate === 'reinstall') { runtime.dispose(); runtime = main.installLiteIdentityRuntime(options); await login(); }
      else await new Promise(resolve => setTimeout(resolve, 1100));
      releasePrep.resolve(); await observed; await assert.rejects(start);
      assert.equal(batchHits(input), 0, 'rejected batch makes no engine request'); assert.equal(history(), before.history); assert.equal(events.length, before.events);
      assert.equal(fs.readdirSync(input.targetDir).length, 0, 'preparation directory has zero task bytes');
    } finally { fs.promises.statfs = original; }
  }
  const beforeControl = { hits, history: history() };
  await invoke('pause-download', 99999999); assert.equal((await invoke('resume-download', 99999999)).resumed, false);
  assert.equal(hits, beforeControl.hits); assert.equal(history(), beforeControl.history);
  runtime.dispose(); runtime = null;
  // Even a transient install/dispose must invalidate an uninstalled-mode batch
  // already awaiting preparation (null -> runtime -> null is not same generation).
  {
    const original = fs.promises.statfs, entered = deferred(), release = deferred();
    fs.promises.statfs = async (...args) => { entered.resolve(); await release.promise; return original(...args); };
    const input = batch(), before = { hits, history: history() };
    try {
      const start = invoke('start-download', input), observed = start.catch(() => {}); await entered.promise;
      runtime = main.installLiteIdentityRuntime(options); runtime.dispose(); runtime = null;
      release.resolve(); await observed; await assert.rejects(start, { code: 'IDENTITY_SESSION_CHANGED' });
      assert.equal(hits, before.hits); assert.equal(history(), before.history);
    } finally { fs.promises.statfs = original; }
  }
  await accepted(batch());
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
  assert(!JSON.stringify(events).includes(privateToken));
  console.log('LITE_DOWNLOAD_AUTHORIZATION_OK: default, owner-bound admission, denied zero bytes/history, active full bytes, logout/reinstall await fences, preparation lease fence, no redundant queries, controls do not create tasks; new-batch admission only');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  runtime?.dispose(); server.closeAllConnections(); await new Promise(r => server.close(r));
  const resolved = fs.realpathSync(temp); assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('biodl-lite-download-auth-')); fs.rmSync(resolved, { recursive: true, force: true });
});
