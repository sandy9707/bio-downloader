'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '../..');
const load = createRequire(path.join(root, 'package.json'));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-dispatch-'));
process.env.BIODL_LITE_DATA_DIR = path.join(profile, 'profile');
if (!process.execArgv.includes(require.resolve('./dispatch-range-fixture.cjs'))) {
  const run = require('node:child_process').spawnSync(process.execPath, ['--require', require.resolve('./dispatch-range-fixture.cjs'), __filename], { stdio: 'inherit' });
  process.exit(run.status ?? 1);
}
const fileBytes = crypto.randomBytes(256 * 1024);
process.env.DISPATCH_FIXTURE_FILE = path.join(profile, 'source.bin');
fs.writeFileSync(process.env.DISPATCH_FIXTURE_FILE, fileBytes);
const file = { name: 'sample.bin', url: 'https://source.invalid/sample', size: fileBytes.length,
  md5: crypto.createHash('md5').update(fileBytes).digest('hex'), engine: 'native', originalIndex: 71 };
const batch = { files: [file], targetDir: path.join(profile, 'downloads'), maxConcurrent: 1 };
const axios = load('axios');
const uid = 'test-uid';
const token = 'test-ephemeral-token';
axios.defaults.adapter = async config => {
  if (config.url === 'https://biodown.ye.aimeals.cn/api/auth/login') return { status: 200, data: { uid, token } };
  if (config.url === 'https://biodown.ye.aimeals.cn/api/lite/entitlement') {
    assert.equal(config.headers.Authorization, `Bearer ${token}`);
    return { status: 200, data: JSON.stringify({ accountId: uid, product: 'lite', status: 'active', revision: 'r1',
      serverNow: '2026-11-01T00:00:00.000Z', expiresAt: '2026-12-01T00:00:00.000Z', validForMs: 30000 }) };
  }
  assert.equal(config.url, file.url);
  const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(config.headers.Range).map(Number);
  return { status: 206, headers: { etag: '"fixture-v1"', 'content-range': `bytes ${start}-${end}/${file.size}`,
    'content-length': String(end - start + 1) }, data: Readable.from([fileBytes.subarray(start, end + 1)]) };
};
const { createDispatcher } = require('../sidecar/dispatch.cjs');
(async () => {
  const events = [];
  let firstProgress;
  const started = new Promise(resolve => { firstProgress = resolve; });
  const d = createDispatcher({ appRoot: root, emit(channel, data) {
    events.push({ channel, data });
    if (channel === 'download-progress') firstProgress();
  } });
  await assert.rejects(d.call('start-download', batch), { code: 'LOGIN_REQUIRED' });
  await assert.rejects(d.call('__proto__'), { code: 'CHANNEL_DENIED' });
  assert.equal(fs.existsSync(batch.targetDir), false);
  const main = load('./main.js');
  await assert.rejects(main.headlessHandlers['lite-identity-state']({ sender: { id: 1 } }), { code: 'IDENTITY_SENDER_DENIED' });
  await d.call('lite-identity-login', { username: 'fixture', password: 'fixture' });
  const running = d.call('start-download', batch);
  await Promise.race([started, running.then(() => { throw Error('transfer ended before progress'); })]);
  assert.equal((await d.call('pause-download', file.originalIndex)).suspended, true);
  assert((await d.call('get-transfers-history')).active.some(row => row.status === 'paused'));
  assert.equal((await d.call('resume-download', file.originalIndex)).resumed, true);
  const result = await running;
  assert.equal(result.completed, 1, JSON.stringify(result));
  const savePath = path.join(batch.targetDir, file.name);
  assert.deepEqual(fs.readFileSync(savePath), fileBytes);
  assert.equal((await d.call('verify-transfer-md5', { id: 'md5', file, savePath })).verification.status, 'verified');
  for (const channel of ['md5-verification-progress', 'download-progress', 'download-status']) assert(events.some(e => e.channel === channel), channel);
  const history = await d.call('get-transfers-history');
  assert.equal(history.completed[0].name, file.name);
  assert(history.revision);
  await assert.rejects(d.call('save-transfers-history', { expectedRevision: 'old', completed: [] }), { code: 'TRANSFER_HISTORY_CONFLICT' });
  d.close();
  await assert.rejects(d.call('get-settings'), { code: 'SIDECAR_CLOSED' });
  const child = require('node:child_process').spawnSync(process.execPath, ['-e', `const d=require('./desktop-tauri/sidecar/dispatch.cjs').createDispatcher({appRoot:process.cwd(),emit() {}});d.call('get-transfers-history').then(h=>{require('node:assert/strict').equal(h.completed[0].name,'sample.bin');require('node:assert/strict').equal(h.revision,process.env.EXPECTED_REVISION);d.close()});`], { cwd: root, env: { ...process.env, EXPECTED_REVISION: history.revision }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  console.log('PASS private identity, native transfer, MD5, events, revision and cold restart');
})().catch(error => { console.error(error); process.exitCode = 1; });
