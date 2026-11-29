'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { patchSource } = require('./lite-compat-patch.cjs');
const { validateLiteEntitlement } = require('../src/main/lite-entitlement');
const PRO = process.env.LITE_PATCH_INPUT || path.resolve(__dirname, '../../20260712_生信原始数据下载器/01_backend_server/server.js');
const source = fs.readFileSync(PRO, 'utf8');
const patched = patchSource(source);
const marker = '// LITE_COMPAT_PATCH_V1:';
const overlay = patched.slice(patched.indexOf(marker), patched.indexOf('// ==========================================\n// 【管理员接口：设置用户无限流量和时间】'));
const login = patched.slice(patched.indexOf("app.post('/api/auth/login',"), patched.indexOf(marker));
const prefix = key => `biodl:${key}`;
function fixture({ uid = '100123', record, tokenObj, userObj, omitToken = false, omitUser = false } = {}) {
  const reads = [], writes = [], routes = {};
  const values = new Map();
  if (!omitToken) values.set(prefix('token:test-token'), JSON.stringify(tokenObj ?? { token: 'test-token', username: 'alice', expireAt: '2999-01-01T00:00:00.000Z', trafficLimit: 999999999 }));
  if (!omitUser) values.set(prefix('user:alice'), JSON.stringify(userObj ?? { username: 'alice', token: 'test-token', uid, role: 'user' }));
  if (record !== undefined) values.set(prefix(`lite:entitlement:${uid}`), typeof record === 'string' ? record : JSON.stringify(record));
  const redis = new Proxy({
    get: async key => { reads.push(key); return values.get(key) ?? null; },
    set: async (...args) => { writes.push(['set', ...args]); },
    incr: async (...args) => { writes.push(['incr', ...args]); throw Error('INCR forbidden'); }
  }, { get(target, key) { if (key in target) return target[key]; return () => { writes.push([key]); throw Error('unexpected Redis method'); }; } });
  const app = { get: (route, ...handlers) => { routes[route] = handlers.at(-1); }, post: (route, ...handlers) => { routes[route] = handlers.at(-1); } };
  const context = { app, redis, getRedisKey: prefix, apiLimiter() {}, redisHealthCheck() {}, authLimiter() {},
    resolveLoginIdentity: async () => ({ username: 'alice', userStr: values.get(prefix('user:alice')) }),
    verifyPassword: async () => true, recordLoginLog: async () => { writes.push(['existing-login-log']); }, console: { error() {} } };
  vm.runInNewContext(overlay + login, context);
  async function request({ headers = {}, route = '/api/lite/entitlement' } = {}) {
    const response = { statusCode: 200, headers: {}, set(k, v) { this.headers[k] = v; return this; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; } };
    await routes[route]({ headers: { authorization: 'Bearer test-token', 'x-lite-account-id': '100123', ...headers }, body: { username: 'alice', password: 'offline-password', source: 'desktop' }, ip: '127.0.0.1' }, response);
    return response;
  }
  return { request, reads, writes, values };
}
const record = (status, expiresAt = '2999-01-01T00:00:00.000Z') => ({ accountId: '100123', product: 'lite', status, expiresAt, revision: 'test-r1' });
function client(response, allowed) {
  const verdict = validateLiteEntitlement(response.body, { accountId: '100123', elapsedMs: 0 });
  assert.equal(verdict.allowed, allowed);
  if (!allowed) assert.equal(verdict.code, 'MEMBERSHIP_EXPIRED');
}
test('actual source parses; exact anchors reject changed/double sources; original untouched', () => {
  new vm.Script(patched);
  assert.equal(fs.readFileSync(PRO, 'utf8'), source);
  assert.throws(() => patchSource(patched));
  assert.throws(() => patchSource(source.replace('      isAdmin: userObj.role', '      isAdmin: other.role')));
  assert.throws(() => patchSource(source + source));
  assert.equal(patched.replace(overlay, '').replace('      ...(liteExistingUid(userObj.uid) ? { uid: liteExistingUid(userObj.uid), accountId: liteExistingUid(userObj.uid) } : {}),\n', ''), source);
});
test('CLI generates only explicit new output; cannot overwrite input or existing output', () => {
  const directory = fs.mkdtempSync(path.join(__dirname, '.offline-patch-test-'));
  const input = path.join(directory, 'input.js'), output = path.join(directory, 'output.js');
  fs.writeFileSync(input, source);
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'lite-compat-patch.cjs'), ...args], { encoding: 'utf8' });
  try {
    assert.equal(run(input, output).status, 0);
    assert.equal(fs.readFileSync(output, 'utf8'), patched);
    assert.notEqual(run(input, input).status, 0);
    assert.notEqual(run(input, output).status, 0);
    assert.equal(fs.readFileSync(input, 'utf8'), source);
  } finally {
    // All paths are explicit files within the verified mkdtemp directory in backend.
    assert.equal(path.dirname(directory), __dirname);
    fs.unlinkSync(input); if (fs.existsSync(output)) fs.unlinkSync(output); fs.rmdirSync(directory);
  }
});
test('absence is authoritative expired, no trial, no Pro inference, no writes', async () => {
  const f = fixture(); const response = await f.request();
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.deepEqual(Object.keys(response.body).sort(), ['accountId', 'product', 'status', 'expiresAt', 'serverNow', 'revision', 'validForMs'].sort());
  assert.equal(response.body.status, 'expired'); assert.equal(response.body.expiresAt, null);
  assert.equal(response.body.revision, 'absent-v1'); assert.equal(response.body.validForMs, 60000);
  assert.deepEqual(f.reads, ['biodl:token:test-token', 'biodl:user:alice', 'biodl:lite:entitlement:100123']);
  assert.deepEqual(f.writes, []); client(response, false);
});
for (const [name, options, headers] of [
  ['no bearer', {}, { authorization: undefined }], ['query token is not authentication', {}, { authorization: '' }],
  ['bad bearer', {}, { authorization: 'Bearer test token' }], ['missing hint', {}, { 'x-lite-account-id': undefined }],
  ['wrong hint', {}, { 'x-lite-account-id': '100999' }], ['missing token', { omitToken: true }],
  ['missing user', { omitUser: true }], ['revoked current token', { userObj: { username: 'alice', uid: '100123', token: 'rotated' } }],
  ['token self mismatch', { tokenObj: { username: 'alice', token: 'different' } }],
  ['missing username', { tokenObj: { token: 'test-token' } }],
  ['missing uid', { uid: null }], ['object uid', { uid: {} }], ['unsafe number uid', { uid: Number.MAX_SAFE_INTEGER + 1 }],
  ['negative uid', { uid: -1 }], ['zero uid', { uid: '0' }], ['whitespace uid', { uid: ' 100123' }],
  ['wrong user subject', { userObj: { username: 'bob', uid: '100123', token: 'test-token' } }]
]) test(`401 and zero writes: ${name}`, async () => {
  const f = fixture(options); const response = await f.request({ headers });
  assert.equal(response.statusCode, 401); assert.deepEqual(f.writes, []);
  assert.ok(!f.reads.some(key => key.startsWith('biodl:lite:entitlement:')));
});
for (const uid of ['100123', 100123]) test(`existing UID login normalization ${typeof uid}, unchanged original fields/writes`, async () => {
  const f = fixture({ uid }); const response = await f.request({ route: '/api/auth/login' });
  assert.equal(response.statusCode, 200); assert.equal(response.body.uid, '100123'); assert.equal(response.body.accountId, '100123');
  assert.equal(response.body.token, 'test-token'); assert.equal(response.body.trafficLimit, 999999999); assert.equal(response.body.trafficConsumed, 0); assert.equal(response.body.isAdmin, false);
  assert.deepEqual(f.writes, [['existing-login-log']]);
  f.writes.length = 0; assert.equal((await f.request()).statusCode, 200); assert.deepEqual(f.writes, []);
});
for (const uid of [null, false, {}, 0, -1, 1.5, '00123', 'NaN', Number.MAX_SAFE_INTEGER + 1]) test(`login never allocates invalid/missing UID ${JSON.stringify(uid)}`, async () => {
  const f = fixture({ uid }); const response = await f.request({ route: '/api/auth/login' });
  assert.equal(response.statusCode, 200); assert.equal('uid' in response.body, false); assert.equal('accountId' in response.body, false);
  assert.deepEqual(f.writes, [['existing-login-log']]);
});
test('existing login missing-token fallback write remains original, not expanded', async () => {
  const f = fixture({ omitToken: true }); const response = await f.request({ route: '/api/auth/login' });
  assert.equal(response.statusCode, 200); assert.equal(response.body.uid, '100123');
  assert.deepEqual(f.writes.map(x => x[0]), ['set', 'existing-login-log']);
  assert.equal(f.writes[0][1], 'biodl:token:test-token');
  assert.equal('uid' in JSON.parse(f.writes[0][2]), false);
});
for (const status of ['trial', 'active', 'permanent', 'expired']) test(`complete ${status} record, client compatible and read-only`, async () => {
  const f = fixture({ record: record(status, ['permanent', 'expired'].includes(status) ? null : undefined) });
  const response = await f.request(); assert.equal(response.statusCode, 200); assert.equal(response.body.status, status);
  assert.deepEqual(f.writes, []); client(response, status !== 'expired');
});
test('past active/trial dates normalize to expired, never writes', async () => {
  for (const status of ['trial', 'active']) {
    const f = fixture({ record: record(status, '2000-01-01T00:00:00.000Z') }); const response = await f.request();
    assert.equal(response.body.status, 'expired'); client(response, false); assert.deepEqual(f.writes, []);
  }
});
for (const field of ['product', 'accountId', 'status', 'expiresAt', 'revision']) test(`incomplete fields rejected: ${field}`, async () => {
  const value = record('active'); delete value[field]; const f = fixture({ record: value });
  assert.equal((await f.request()).statusCode, 503); assert.deepEqual(f.writes, []);
});
for (const value of ['{', 'null', '[]', { ...record('permanent'), expiresAt: '2999-01-01T00:00:00.000Z' },
  { ...record('active'), expiresAt: null }, { ...record('trial'), expiresAt: '2026-02-30T00:00:00.000Z' },
  { ...record('active'), accountId: '100999' }, { ...record('active'), product: 'pro' },
  { ...record('active'), revision: ' ' }, { ...record('active'), status: 'paid' }]) test(`malformed record fails closed ${JSON.stringify(value)}`, async () => {
  const f = fixture({ record: value }); assert.equal((await f.request()).statusCode, 503); assert.deepEqual(f.writes, []);
});
test('corrupt identity JSON fails closed and never writes', async () => {
  const f = fixture(); f.values.set('biodl:token:test-token', '{');
  assert.equal((await f.request()).statusCode, 503); assert.deepEqual(f.writes, []);
});
