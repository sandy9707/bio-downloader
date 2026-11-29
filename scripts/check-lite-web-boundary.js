'use strict';
// Test the retained Web bridge boundary with a stub core: no profile, downloads,
// binaries or application lifecycle are opened by this test.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { EventEmitter } = require('events');
const calls = [];
const signals = [];
let binaryInitializations = 0;
const core = { ensureBinaries: () => { binaryInitializations++; }, eventBus: new EventEmitter(), callIpcHandler: async (channel, payload) => { calls.push(channel); return { channel, payload }; }, sendIpcSignal: channel => signals.push(channel) };
const moduleStub = { exports: {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../packages/cli/server.js'), 'utf8'), {
  require: id => id === '../../main' ? core : require(id), module: moduleStub,
  __dirname: path.join(__dirname, '../packages/cli'), console, URL, Buffer, setInterval, clearInterval
});
const { BiodlServer } = moduleStub.exports;
function response() {
  return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(code, headers) { this.status = code; Object.assign(this.headers, headers); }, end(data) { this.data = data; }, write() {}, on() {} };
}
(async () => {
  assert.throws(() => new BiodlServer({ host: '0.0.0.0' }), /SSH/);
  for (const port of [-1, 65536, 1.5, NaN, Infinity, '43281', '', false]) assert.throws(() => new BiodlServer({ port }), /Web 端口必须/);
  assert.strictEqual(binaryInitializations, 0); assert.strictEqual(calls.length, 0);
  assert.strictEqual(new BiodlServer({ port: 0 }).port, 0);
  const server = new BiodlServer();
  assert.strictEqual(server.host, '127.0.0.1');
  const request = (headers = {}) => ({ method: 'POST', url: '/api/ipc', headers: { host: '127.0.0.1:43281', 'content-type': 'application/json', ...headers } });
  server.parseBody = async () => ({ channel: 'get-settings' });
  let res = response(); await server.handleRequest(request({ origin: 'https://evil.example' }), res); assert.strictEqual(res.status, 403);
  res = response(); await server.handleRequest(request({ host: 'evil.example:43281' }), res); assert.strictEqual(res.status, 403);
  res = response(); await server.handleRequest(request({ 'content-type': 'text/plain' }), res); assert.strictEqual(res.status, 415);
  assert.strictEqual(calls.length, 0);
  for (const channel of ['api-login', 'clash-start', 'open-extraction', 'upload-log-content', 'check-for-updates', 'linux-self-update']) {
    server.parseBody = async () => ({ channel });
    res = response(); await server.handleRequest(request(), res); assert.strictEqual(res.status, 403, channel);
  }
  server.parseBody = async () => ({ channel: 'get-settings' });
  res = response(); await server.handleRequest(request({ origin: 'http://127.0.0.1:43281' }), res);
  assert.strictEqual(res.status, 200); assert.deepStrictEqual(calls, ['get-settings']);
  assert.strictEqual(res.headers['Access-Control-Allow-Origin'], undefined);
  server.parseBody = async () => ({ channel: 'cancel-all-downloads-signal' });
  res = response(); await server.handleRequest(request(), res);
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(signals, ['cancel-all-downloads-signal']);
  assert.deepStrictEqual(calls, ['get-settings']);
  server.parseBody = async () => ({ channel: 'get-settings' });
  res = response(); await server.handleRequest(request({ host: '127.0.0.1:60000', origin: 'http://127.0.0.1:60000' }), res);
  assert.strictEqual(res.status, 200, 'SSH forwarded local port may differ');
  for (const host of ['evil.example:60000', '127.0.0.1.evil.example:60000', 'localhost:65536', 'localhost:0', 'user@localhost:60000']) {
    res = response(); await server.handleRequest(request({ host }), res); assert.strictEqual(res.status, 403, host);
  }
  res = response(); await server.handleRequest(request({ host: '127.0.0.1:60000', origin: 'http://127.0.0.1:43281' }), res); assert.strictEqual(res.status, 403);
  calls.pop(); // The one valid forwarded request above.
  delete server.parseBody;
  async function bodyCheck(text, headers = {}) {
    const req = new EventEmitter(); req.headers = headers;
    const promise = server.parseBody(req);
    req.emit('data', Buffer.from(text)); req.emit('end'); return promise;
  }
  assert.strictEqual((await bodyCheck('{"channel":"get-settings"}')).channel, 'get-settings');
  for (const text of ['null', '[]', '{broken']) await assert.rejects(bodyCheck(text), error => error.statusCode === 400);
  await assert.rejects(bodyCheck('{}', { 'content-length': String(17 * 1024 * 1024) }), error => error.statusCode === 413);
  await assert.rejects(bodyCheck('x'.repeat(16 * 1024 * 1024 + 1)), error => error.statusCode === 413);
  assert.deepStrictEqual(calls, ['get-settings'], 'invalid bodies never dispatch IPC');
  const oldCall = core.callIpcHandler;
  let release, entered = 0;
  const gate = new Promise(resolve => { release = resolve; });
  core.callIpcHandler = async () => { entered++; await gate; throw new Error('fixture settings unavailable'); };
  const concurrent = new BiodlServer();
  const first = concurrent.start();
  await assert.rejects(concurrent.start(), /正在启动/);
  assert.strictEqual(entered, 1);
  release(); await assert.rejects(first, /settings unavailable/);
  assert.strictEqual(concurrent.starting, false, 'failed startup must release guard');
  let releaseCancelled;
  const cancelledGate = new Promise(resolve => { releaseCancelled = resolve; });
  core.callIpcHandler = async () => { await cancelledGate; return { defaultDir: '/fixture' }; };
  const cancelled = new BiodlServer(), pending = cancelled.start();
  await cancelled.stop(); releaseCancelled();
  await assert.rejects(pending, /启动已取消/);
  assert.strictEqual(cancelled.server, null, 'stop during settings read must prevent later listen');
  assert.strictEqual(cancelled.starting, false);
  core.callIpcHandler = oldCall;
  console.log('Lite Web boundary checks passed: Origin/Host/allowlist, bounded JSON, concurrent startup guard (stub core).');
})().catch(error => { console.error(error); process.exitCode = 1; });
