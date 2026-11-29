'use strict';
// Real main IPC + bundled aria2, localhost only. No runner/clock/retry mocks.
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const cp = require('child_process');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-aria-http-'));
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
const children = new Set(), childPids = [], sockets = new Set(), intervals = new Set();
const spawn = cp.spawn;
cp.spawn = function (...args) {
  const child = spawn.apply(this, args); children.add(child); if (child.pid) childPids.push(child.pid);
  child.once('close', () => children.delete(child)); return child;
};
const main = require('../main');
// Supplement (not replace) real IPC/aria checks with exact policy boundaries.
const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const policySource = mainSource.match(/if \((\/ENOSPC[^\n]+\/i)\.test\(lastErrorMsg\)\) break;/);
assert(policySource, 'main terminal failure classification remains explicit');
const terminalPolicy = new RegExp(policySource[1].slice(1, -2), 'i');
for (const status of [400, 401, 403, 404, 410]) {
  for (const prefix of ['status code ', 'HTTP ', 'The response status is not successful. status=']) assert(terminalPolicy.test(prefix + status), prefix + status);
}
assert(terminalPolicy.test('[HttpSkipResponseCommand.cc:215] errorCode=24 Authorization failed.'));
assert(terminalPolicy.test('[HttpSkipResponseCommand.cc:219] errorCode=3 Resource not found'));
for (const text of ['Authorization failed.', '[OtherCommand.cc:215] errorCode=24 Authorization failed.', '[HttpSkipResponseCommand.cc:215] errorCode=25 Authorization failed.', 'HTTP 499', 'URI=http://127.0.0.1/?status=403\nThe response status is not successful. status=503', 'HTTP 429', 'status code 429', 'The response status is not successful. status=429', 'HTTP 500', 'The response status is not successful. status=503', 'ETIMEDOUT', 'Timeout', 'HTTP 4030', 'status code 4040', 'status=403', 'URI=http://127.0.0.1/status=403']) assert(!terminalPolicy.test(text), text);
const { runAria } = require('../src/main/download-engines');
const events = [], requests = [], results = [];
main.eventBus.on('download-status', event => events.push(event));
let current, mode = 'seed', watchdog;
const payload = Buffer.alloc(2 * 1024 * 1024, 71);
const server = http.createServer((req, res) => {
  const record = { method: req.method, url: req.url, mode }; requests.push(record);
  if (mode !== 'seed') {
    record.status = Number(mode); res.writeHead(Number(mode)); res.end();
    if (current && requests.filter(r => r.url === current.urlPath && r.mode === mode).length === 2) {
      current.second = true;
      // Stop on proven second request, never wait through the 8/16s backoffs.
      setImmediate(() => main.callIpcHandler('cancel-download', current.index).catch(() => {}));
    }
    return;
  }
  const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const start = match ? Number(match[1]) : 0, end = match?.[2] ? Number(match[2]) : payload.length - 1;
  res.writeHead(match ? 206 : 200, { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ETag: '"http-policy-fixture"', ...(match ? { 'Content-Range': `bytes ${start}-${end}/${payload.length}` } : {}) });
  let offset = start;
  const timer = setInterval(() => {
    const next = Math.min(offset + 16384, end + 1); res.write(payload.subarray(offset, next)); offset = next;
    if (offset > end) { clearInterval(timer); intervals.delete(timer); res.end(); }
  }, 30);
  intervals.add(timer); res.once('close', () => { clearInterval(timer); intervals.delete(timer); });
});
server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
function records() {
  const dir = path.join(temp, 'profile', 'download_logs');
  return fs.existsSync(dir) ? fs.readdirSync(dir).flatMap(file => fs.readFileSync(path.join(dir, file), 'utf8').split('\n').filter(line => line.startsWith('[diagnostic] ')).map(line => JSON.parse(line.slice(13)))) : [];
}
async function check(status, retryable, preserved) {
  mode = String(status);
  const index = results.length + 1, name = preserved ? 'preserve.bin' : `http-${status}.bin`, urlPath = preserved ? '/preserve.bin' : `/${name}`;
  current = { index, urlPath, second: false };
  const before = new Set(records().map(record => JSON.stringify(record))), began = Date.now();
  const filename = path.join(temp, name), bytes = preserved && fs.readFileSync(filename), checkpoint = preserved && fs.readFileSync(filename + '.aria2');
  await main.callIpcHandler('start-download', { files: [{ name, url: base + urlPath, size: payload.length, originalIndex: index }], targetDir: temp, maxConcurrent: 1 });
  const ownRequests = requests.filter(r => r.url === urlPath && r.mode === String(status));
  const attempts = records().filter(record => !before.has(JSON.stringify(record))).filter(record => record.type === 'attempt-start');
  const failures = records().filter(record => !before.has(JSON.stringify(record))).filter(record => record.type === 'attempt-failed');
  const terminal = events.filter(event => event.index === index && ['failed', 'cancelled', 'completed'].includes(event.status)).at(-1);
  assert(terminal, 'main emits terminal status');
  const result = { status, retryable, requests: ownRequests.length, attempts: attempts.length, terminal: terminal.status, elapsedMs: Date.now() - began };
  results.push(result); console.log('ARIA_HTTP_CASE', JSON.stringify(result));
  if (!retryable) {
    assert.equal(ownRequests.length, 1, `HTTP ${status} must stop after exactly one real source request`);
    assert.equal(attempts.length, 1); assert.equal(terminal.status, 'failed');
    assert.equal(failures.length, 1);
    assert.match(failures[0].engineError.message, status === 401 ? /\[HttpSkipResponseCommand\.cc:\d+\] errorCode=24 Authorization failed\./ : status === 404 ? /\[HttpSkipResponseCommand\.cc:\d+\] errorCode=3 Resource not found\b/ : new RegExp(`status=${status}(?!\\d)`));
  } else {
    assert.equal(ownRequests.length, 2, `HTTP ${status} retains retry policy`);
    assert.equal(attempts.length, status === 503 ? 1 : 2, status === 503 ? '503 retains aria internal retry before main retry' : '429 second request belongs to main attempt 2');
    assert.equal(terminal.status, 'cancelled');
  }
  if (preserved) { assert.deepEqual(fs.readFileSync(filename), bytes); assert.deepEqual(fs.readFileSync(filename + '.aria2'), checkpoint); }
  current = null;
}
let base;
(async () => {
  watchdog = setTimeout(() => { console.error('ARIA_HTTP_WATCHDOG'); for (const child of children) child.kill('SIGKILL'); for (const socket of sockets) socket.destroy(); process.exit(2); }, 45000);
  main.ensureBinaries(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); base = `http://127.0.0.1:${server.address().port}`;
  await main.callIpcHandler('save-settings', { loggingEnabled: true, stableMode: true, downloadEngines: { http: 'aria2', bio: 'inherit' } });
  // Produce a valid real aria2 checkpoint before testing rejection on resume.
  let seedProcess, stopped = false;
  await assert.rejects(runAria({ binary: path.join(__dirname, '..', 'src', 'bin', process.platform, process.platform === 'win32' ? 'aria2c.exe' : 'aria2c'), url: base + '/preserve.bin', filename: path.join(temp, 'preserve.bin'), threads: 1, env: process.env,
    onProcess: child => { seedProcess = child; }, onProgress: progress => { if (progress.receivedBytes > 0 && !stopped) { stopped = true; seedProcess.kill('SIGTERM'); } } }));
  assert(stopped); assert(fs.statSync(path.join(temp, 'preserve.bin')).size > 0); assert(fs.existsSync(path.join(temp, 'preserve.bin.aria2')));
  await check(403, false, true);
  for (const status of [400, 401, 404, 410]) await check(status, false, false);
  for (const status of [429, 503]) await check(status, true, false);
  console.log('ARIA_HTTP_REJECTION_OK', JSON.stringify({ results, localhostOnly: true, realAria: true }));
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  clearTimeout(watchdog); await main.callIpcHandler('cancel-download');
  for (const child of children) child.kill('SIGKILL');
  await Promise.all([...children].map(child => new Promise(resolve => child.once('close', resolve))));
  for (const timer of intervals) clearInterval(timer); for (const socket of sockets) socket.destroy();
  await new Promise(resolve => server.close(resolve)); cp.spawn = spawn;
  assert.equal(children.size, 0); assert.equal(intervals.size, 0);
  for (const pid of childPids) assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH', `child ${pid} reaped`);
  const resolved = fs.realpathSync(temp); assert(resolved.startsWith(fs.realpathSync(os.tmpdir()) + path.sep + 'biodl-aria-http-'));
  fs.rmSync(resolved, { recursive: true, force: true });
  console.log('ARIA_HTTP_CLEANUP_OK', JSON.stringify({ childPids, liveChildren: children.size, tempRemoved: !fs.existsSync(temp) }));
});
