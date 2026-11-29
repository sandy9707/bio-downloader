'use strict';
// Real main/native worker, isolated profile, loopback-only sockets. Identity is an
// injected host fixture; accepted-task control must never query membership/token.
require('./check-native-app');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { createLiteIdentityRuntime } = require('../src/main/lite-identity-runtime');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-control-owner-'));
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
process.execArgv.push('--require', path.join(__dirname, 'check-native-app.js'));
const main = require('../main');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const events = [], progress = [];
const owner = { sender: { send(ch, data) { if (ch === 'download-status') events.push(data); if (ch === 'download-progress') progress.push(data); } } };
const stranger = { sender: { send() {} } };
let runtime, hook, requests = 0, id = 920000, pending;
const invoke = (channel, input, event = owner) => main.headlessHandlers[channel](event, input);
const options = {
  identityBaseUrl: 'https://identity.example.invalid/', entitlementEndpoint: 'https://entitlement.example.invalid/lite/status',
  authorizeSender: async event => { if (hook) return hook(event); return event === owner; },
  request: async input => { requests++; return { status: 200, data: input.method === 'POST' ? { uid: 'owner-fixture', token: 'private-control-token' } : {
    accountId: 'owner-fixture', product: 'lite', status: 'active', revision: 'r1',
    serverNow: '2026-11-09T05:00:00.000Z', expiresAt: '2026-12-09T05:00:00.000Z', validForMs: 1000
  } }; }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check) { const end = Date.now() + 15000; while (!check()) { assert(Date.now() < end, 'fixture timed out'); await sleep(15); } }
// Keep a native transfer in flight until explicitly cancelled. Range probes still
// receive valid headers; no external addresses can be reached by main or worker.
const server = http.createServer((req, res) => {
  const size = 16 * 1024 * 1024, range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = range ? +range[1] : 0, end = range?.[2] ? Math.min(+range[2], size - 1) : size - 1;
  res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1, ETag: '"control-owner"', 'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  const length = Math.min(1024 * 1024, end - start + 1); res.write(Buffer.alloc(length, 77));
  if (length === end - start + 1) res.end();
});
const history = () => JSON.stringify(invoke('get-transfers-history'));
const signal = event => { for (const fn of main.headlessListeners['cancel-all-downloads-signal']) fn(event); };
async function start() {
  const index = ++id;
  pending = invoke('start-download', { files: [{ url: `http://127.0.0.1:${server.address().port}/${index}`, name: `${index}.bin`, size: 16 * 1024 * 1024, originalIndex: index, engine: 'native' }], targetDir: path.join(temp, String(index)), maxConcurrent: 1 });
  pending.catch(() => {});
  await until(() => fs.existsSync(path.join(temp, String(index), `${index}.bin.biodl-part`)) && events.some(e => e.index === index && e.status === 'downloading'));
  return index;
}
async function finish(index, viaSignal = false) {
  if (viaSignal) signal(owner); else await invoke('cancel-download', index);
  await pending; pending = null;
  assert(events.some(e => e.index === index && e.status === 'cancelled'));
}
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  // Default mode remains uninstalled and account-free.
  let index = await start();
  assert.equal((await invoke('pause-download', index, stranger)).success, true);
  assert.equal((await invoke('resume-download', index, stranger)).resumed, true);
  await finish(index); assert.equal(requests, 0);
  runtime = main.installLiteIdentityRuntime(options);
  assert.deepEqual(Object.keys(runtime), ['dispose']);
  await invoke('lite-identity-login', { username: 'fixture', password: 'fixture-password' });
  index = await start();
  await invoke('lite-identity-logout'); // accepted tasks are controllable after logout/lease expiry
  const beforeRequests = requests;
  for (const [channel, value] of [['pause-download', index], ['resume-download', index], ['cancel-download', index], ['cancel-download', undefined]]) {
    const before = { events: events.length, history: history() };
    await assert.rejects(invoke(channel, value, stranger), { code: 'IDENTITY_SENDER_DENIED' });
    assert.equal(events.length, before.events); assert.equal(history(), before.history);
  }
  // send handlers cannot return an awaited result. Observe completion at the host
  // policy, then drain microtasks so swallowed denial cannot mutate batch flags.
  const deniedSignal = deferred(); hook = async event => { if (event === stranger) deniedSignal.resolve(); return event === owner; };
  const beforeSignal = { events: events.length, history: history() };
  signal(stranger); await deniedSignal.promise; await new Promise(setImmediate); hook = null;
  assert.equal(events.length, beforeSignal.events); assert.equal(history(), beforeSignal.history);
  assert.equal((await invoke('pause-download', index)).suspended, true);
  const paused = { events: events.length, history: history() };
  await assert.rejects(invoke('resume-download', index, stranger), { code: 'IDENTITY_SENDER_DENIED' });
  assert.equal(events.length, paused.events); assert.equal(history(), paused.history);
  assert.equal((await invoke('resume-download', index)).resumed, true);
  assert.equal(requests, beforeRequests, 'control uses neither entitlement network nor an old bearer');
  await finish(index);
  // Owner cancel-all invoke and actual send signal are separately exercised.
  for (const viaSignal of [false, true]) {
    await invoke('lite-identity-login', { username: 'fixture', password: 'fixture-password' }); index = await start();
    await invoke('lite-identity-logout'); const before = requests;
    if (viaSignal) await finish(index, true);
    else { await invoke('cancel-download'); await pending; pending = null; }
    assert.equal(requests, before);
  }
  // Every control entry must fence a host policy await across dispose/reinstall.
  for (const [channel, value] of [['pause-download', id + 1], ['resume-download', id + 1], ['cancel-download', id + 1], ['cancel-download', undefined]]) {
    const entered = deferred(), gate = deferred(); hook = () => { entered.resolve(); return gate.promise; };
    const before = { events: events.length, history: history() };
    const operation = invoke(channel, value); const rejected = assert.rejects(operation, { code: 'IDENTITY_SESSION_CHANGED' });
    await entered.promise; runtime.dispose(); runtime = main.installLiteIdentityRuntime(options); hook = null; gate.resolve(true); await rejected;
    assert.equal(events.length, before.events); assert.equal(history(), before.history);
  }
  // The real send listener must fence a delayed owner decision too. Keep an
  // accepted native task alive across disposal/reinstall: stale send cannot cancel.
  await invoke('lite-identity-login', { username: 'fixture', password: 'fixture-password' }); index = await start();
  {
    const entered = deferred(), gate = deferred(); hook = () => { entered.resolve(); return gate.promise; };
    const before = { events: events.length, history: history() };
    signal(owner); await entered.promise; runtime.dispose(); runtime = main.installLiteIdentityRuntime(options);
    hook = null; gate.resolve(true); await new Promise(setImmediate);
    assert.equal(events.length, before.events); assert.equal(history(), before.history);
    const beforeRequests = requests;
    // No login in the replacement runtime: its trusted owner still controls work.
    assert.equal((await invoke('pause-download', index)).suspended, true);
    assert.equal((await invoke('resume-download', index)).resumed, true);
    await finish(index); assert.equal(requests, beforeRequests);
  }
  // An uninstalled handler's first async gap must also reject null->install->null.
  runtime.dispose(); runtime = null;
  const operation = invoke('pause-download', ++id); const rejected = assert.rejects(operation, { code: 'IDENTITY_SESSION_CHANGED' });
  runtime = main.installLiteIdentityRuntime(options); runtime.dispose(); runtime = null; await rejected;
  assert.equal((await invoke('resume-download', id)).resumed, false, 'default remains compatible');
  // Runtime-only capability: strict true, host exception redaction, no implicit
  // frame/headless bypass, saved cap and await fence; zero identity requests.
  for (const result of [false, 1, {}, 'true', undefined, 'throw', true]) {
    let network = 0; const handlers = new Map();
    const r = createLiteIdentityRuntime({ ...options, ipc: { handle: (c, h) => handlers.set(c, h), removeHandler: c => handlers.delete(c) },
      request: () => { network++; throw Error('must not query'); }, authorizeSender: () => { if (result === 'throw') throw Error('private-host-policy'); return result; } });
    if (result === true) { const cap = await r.authorizeControl({}); cap.assertCurrent(); r.dispose(); assert.throws(() => cap.assertCurrent(), { code: 'IDENTITY_SESSION_CHANGED' }); }
    else { await assert.rejects(r.authorizeControl({}), { code: 'IDENTITY_SENDER_DENIED' }); r.dispose(); }
    assert.equal(network, 0); await assert.rejects(r.authorizeControl({}), { code: 'IDENTITY_SESSION_CHANGED' });
  }
  {
    const gate = deferred(), entered = deferred();
    const r = createLiteIdentityRuntime({ ...options, ipc: { handle() {}, removeHandler() {} }, authorizeSender: () => { entered.resolve(); return gate.promise; } });
    const rejected = assert.rejects(r.authorizeControl(owner), { code: 'IDENTITY_SESSION_CHANGED' });
    await entered.promise; r.dispose(); gate.resolve(true); await rejected;
  }
  assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
  console.log('LITE_TRANSFER_CONTROL_OWNER_OK: real native owner/stranger pause/resume/cancel/all invoke+send, logout no membership/token query, strict runtime host policy, disposal/reinstall and null ABA fences, default compatibility');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  hook = null; runtime?.dispose(); runtime = null;
  if (pending) { await invoke('cancel-download'); await pending.catch(() => {}); }
  server.closeAllConnections(); await new Promise(r => server.close(r));
  const resolved = fs.realpathSync(temp); assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
  assert(path.basename(resolved).startsWith('biodl-control-owner-')); fs.rmSync(resolved, { recursive: true, force: true });
});
