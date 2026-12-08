'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const http = require('node:http');

const { SYNC_FILES, ENGINE_ROOT, DEST_ROOT, sha256, syncEngine } = require('../scripts/sync-biodl-engine');

const LITE_ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    if (ent.isDirectory()) walkFiles(full, base, out);
    else if (ent.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

test('vendored src/main/biodl-engine matches upstream BioDownloader-Engine SHA-256 and loads via Lite adapter', () => {
  if (fs.existsSync(ENGINE_ROOT)) {
    const report = syncEngine({ checkOnly: true });
    assert.equal(report.length, SYNC_FILES.length);
  }
  for (const rel of SYNC_FILES) {
    assert.equal(fs.existsSync(path.join(DEST_ROOT, rel)), true, `missing vendored file: ${rel}`);
  }
  const adapter = require('../src/main/native-transfer/curl-range');
  assert.equal(typeof adapter.curlRange, 'function');
  assert.equal(typeof adapter.validateCurlOptions, 'function');
  // QTrans dead runtime module must be gone
  assert.equal(fs.existsSync(path.join(LITE_ROOT, 'src', 'main', 'qtrans.js')), false);
});

test('build-linux-deb.py validate_linux_files enforces adapter & engine files (positive + dual negative + isolated frozen require)', async () => {
  const ROOT_FILES = ['index.html', 'logo.png', 'main.js', 'package-lock.json', 'package.json', 'preload.js', 'renderer.js', 'speedtest.html'];
  const SOURCE_DIRS = ['src/main', 'shared', 'img', 'packages/cli', 'packages/web'];
  const PRO_MODULES = new Set(['src/main/backend-request.js', 'src/main/hot-update.js', 'src/main/linux-update.js', 'src/main/update-download.js']);

  const linuxFiles = {};
  for (const rel of ROOT_FILES) {
    linuxFiles[rel] = sha256(path.join(LITE_ROOT, rel));
  }
  for (const dir of SOURCE_DIRS) {
    const fullDir = path.join(LITE_ROOT, dir);
    if (!fs.existsSync(fullDir)) continue;
    for (const rel of walkFiles(fullDir, LITE_ROOT)) {
      if (PRO_MODULES.has(rel)) continue;
      linuxFiles[rel] = sha256(path.join(LITE_ROOT, rel));
    }
  }

  // Verify the real Python build-linux-deb.py gate accepts full manifest AND rejects BOTH missing engine and missing adapter!
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'biodl-deb-gate-'));
  try {
    const manifestPath = path.join(tmpDir, 'manifest.json');
    await fsp.writeFile(manifestPath, JSON.stringify({ linuxFiles }));

    const pyCheck = `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location('build_linux_deb', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
root = pathlib.Path(sys.argv[2])
files = json.loads(pathlib.Path(sys.argv[3]).read_text())['linuxFiles']

# 1. Positive: full manifest passes
mod.validate_linux_files(root, files)

# 2. Negative A: removing vendored engine curl-range.js must fail
bad_engine = dict(files)
del bad_engine['src/main/biodl-engine/src/curl-range.js']
try:
    mod.validate_linux_files(root, bad_engine)
    raise AssertionError('Expected missing biodl-engine/src/curl-range.js to fail')
except ValueError as e:
    assert 'src/main/biodl-engine/src/curl-range.js' in str(e), str(e)

# 3. Negative B: removing Lite adapter src/main/native-transfer/curl-range.js must fail
bad_adapter = dict(files)
del bad_adapter['src/main/native-transfer/curl-range.js']
try:
    mod.validate_linux_files(root, bad_adapter)
    raise AssertionError('Expected missing native-transfer/curl-range.js to fail')
except ValueError as e:
    assert 'src/main/native-transfer/curl-range.js' in str(e), str(e)

print('DEB_MANIFEST_GATE_OK')
`;
    const pyOut = execFileSync('python3', [
      '-c', pyCheck,
      path.join(LITE_ROOT, 'scripts', 'build-linux-deb.py'),
      LITE_ROOT,
      manifestPath
    ], { encoding: 'utf8' });
    assert.match(pyOut, /DEB_MANIFEST_GATE_OK/);

    // Copy ONLY entries from that exact validated linuxFiles manifest into an isolated temp directory and require() the adapter!
    const isolatedRoot = path.join(tmpDir, 'frozen-app');
    for (const rel of Object.keys(linuxFiles)) {
      const dst = path.join(isolatedRoot, rel);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(path.join(LITE_ROOT, rel), dst);
    }
    const loadOut = execFileSync(process.execPath, [
      '--no-global-search-paths',
      '-e',
      "const mod = require('./src/main/native-transfer/curl-range'); if (typeof mod.curlRange !== 'function' || typeof mod.validateCurlOptions !== 'function') process.exit(2); console.log('ISOLATED_ADAPTER_OK');"
    ], { cwd: isolatedRoot, env: { ...process.env, NODE_PATH: '' }, encoding: 'utf8' });
    assert.match(loadOut, /ISOLATED_ADAPTER_OK/);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Lite curlRange adapter sends strictly 1 request on 429 with full TransferError fields, while NativeTransfer.run owns host retry -> NETWORK_WAIT (P2-5)', async () => {
  const { curlRange } = require('../src/main/native-transfer/curl-range');
  const { NativeTransfer, TransferError } = require('../src/main/native-transfer');
  const curlBinary = process.env.BIODL_TEST_CURL || (process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : '/usr/bin/curl');

  let requestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url !== '/throttled') {
      res.writeHead(404);
      res.end();
      return;
    }
    requestCount++;
    res.writeHead(429, { 'Retry-After': '1' });
    res.end('Too Many Requests');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/throttled`;
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'biodl-429-adapter-'));

  try {
    // 1. Adapter layer: strictly 1 request, immediately throws TransferError with all top-level throttle fields
    const fakeOwner = {
      url,
      options: { curlBinary, timeoutMs: 2000, retryBudgetMs: 3000, retryBaseMs: 1, retryMaxMs: 2 },
      stop: new AbortController(),
      controllers: new Set(),
      networkBytes: 0,
      activeResponses: 0,
      curlRetrySpentMs: 0,
      check() {},
      event() {}
    };
    let caught = null;
    try {
      await curlRange(fakeOwner, 0, 1023, null, () => {});
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof TransferError, 'adapter must throw TransferError');
    assert.equal(caught.code, 'HTTP_429');
    assert.equal(caught.status, 429);
    assert.equal(caught.retryable, true);
    assert.equal(caught.retryAfter, '1');
    assert.equal(caught.retryAfterMs, 1000);
    assert.equal(requestCount, 1, 'adapter with retryThrottle:false must make strictly 1 request on 429');
    assert.equal(fakeOwner.activeResponses, 0);

    // 2. Host NativeTransfer layer: genuinely retries (>=2 requests), emits host `retry` event with HTTP_429 + waitMs >= 1000 from Retry-After,
    //    then terminates cleanly with NETWORK_WAIT (status===429) without publishing!
    requestCount = 0;
    const hostEvents = [];
    const outFile = path.join(tmpDir, 'throttled.bin');
    await assert.rejects(
      new NativeTransfer({
        url,
        filename: outFile,
        proxy: false,
        rangeTransport: 'curl-range',
        curlBinary,
        blockSize: 65536,
        connections: 1,
        timeoutMs: 500,
        retryBudgetMs: 1600,
        retryBaseMs: 20,
        retryMaxMs: 40,
        onEvent: (ev) => hostEvents.push(ev)
      }).run(),
      (e) => e instanceof TransferError && e.code === 'NETWORK_WAIT' && e.status === 429
    );
    assert.ok(requestCount >= 2, `host NativeTransfer must actually retry on 429 (expected >=2 requests, got ${requestCount})`);
    const retryEvents = hostEvents.filter((ev) => ev.type === 'retry' && ev.code === 'HTTP_429');
    assert.ok(retryEvents.length >= 1, `expected at least one host HTTP_429 retry event, got ${JSON.stringify(hostEvents)}`);
    assert.ok(
      retryEvents.every((ev) => typeof ev.waitMs === 'number' && ev.waitMs >= 1000),
      `expected retry waitMs >= 1000 honored from Retry-After: 1, got ${JSON.stringify(retryEvents)}`
    );
    assert.equal(fs.existsSync(outFile), false);
  } finally {
    server.closeAllConnections();
    server.close();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
