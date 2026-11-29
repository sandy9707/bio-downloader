'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const { spawn } = require('child_process');
const root = path.resolve(__dirname, '..'), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-lite-cli-'));
const legacyProfile = path.join(temp, 'pro-sentinel');
fs.mkdirSync(legacyProfile);
const sentinel = Buffer.from('Pro fixture sentinel: never read or write as Lite profile');
fs.writeFileSync(path.join(legacyProfile, 'settings.json'), sentinel);
fs.writeFileSync(path.join(legacyProfile, 'transfers.json'), sentinel);
const bytes = crypto.randomBytes(256 * 1024 + 17);
const server = http.createServer((req, res) => {
  if (req.url === '/missing.bin') { res.writeHead(404); res.end(); return; }
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
  res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1, ETag: '"cli-fixture"', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}) });
  res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
});
const sockets = new Set(); server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
async function cli(args, defaultHome = false) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, BIODL_LITE_DATA_DIR: path.join(temp, 'profile'), BIODL_DATA_DIR: legacyProfile, BIODL_DESKTOP_DATA_DIR: legacyProfile };
    if (defaultHome) { delete env.BIODL_LITE_DATA_DIR; env.HOME = path.join(temp, 'fake-home'); env.USERPROFILE = env.HOME; }
    for (const key of Object.keys(env)) if (/^(http|https|all|ftp)_proxy$/i.test(key)) delete env[key];
    const child = spawn(process.execPath, [path.join(root, 'packages/cli/bin.js'), ...args], { cwd: temp, env });
    let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timeout: ' + output)); }, 30000);
    child.on('error', error => { clearTimeout(timer); reject(error); }); child.on('close', code => { clearTimeout(timer); resolve({ code, output }); });
  });
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const port of ['43281abc', '43281.5', '-1', '65536', '']) {
    const badPort = await cli(['start', '--port', port]);
    assert.notEqual(badPort.code, 0); assert.match(badPort.output, /Web 端口必须/);
    assert(!badPort.output.includes('运行中:'));
  }
  const settingsFile = path.join(temp, 'profile', 'settings.json');
  const readSettings = () => fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile) : null;
  const beforeSettings = readSettings();
  const result = await cli(['get', 'links', base + '/complete.bin', '-o', 'relative-output', '--engine', 'native']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(fs.readFileSync(path.join(temp, 'relative-output', 'complete.bin')), bytes);
  assert.match(result.output, /\[Downloader\] native/, 'task must actually use requested engine');
  assert.deepEqual(readSettings(), beforeSettings, 'per-invocation engine must not rewrite shared settings');
  const status = await cli(['status']); assert.equal(status.code, 0);
  assert.match(status.output, /非实时任务/); assert.match(status.output, /暂不自动归档/);
  const bad = await cli(['get', 'unknown-type', 'invalid']); assert.notEqual(bad.code, 0, bad.output);
  const invalid = await cli(['get', 'links', base + '/complete.bin', '--concurrent', '0']); assert.notEqual(invalid.code, 0);
  const missing = await cli(['get', 'links', base + '/missing.bin', '-o', 'missing', '--engine', 'native']); assert.notEqual(missing.code, 0, missing.output);
  assert(!fs.existsSync(path.join(temp, 'missing', 'missing.bin')));
  assert.deepEqual(readSettings(), beforeSettings, 'failed per-task engine request must also leave shared settings unchanged');
  const homeProfile = path.join(temp, 'fake-home', '.bio-downloader-lite');
  const homeDownload = await cli(['get', 'links', base + '/home.bin', '-o', 'home-output', '--engine', 'native'], true);
  assert.equal(homeDownload.code, 0, homeDownload.output);
  assert.deepEqual(fs.readFileSync(path.join(temp, 'home-output', 'home.bin')), bytes);
  console.log('LITE_CLI_DEFAULT_HOME_ISOLATED_OK');
  assert.deepEqual(fs.readdirSync(legacyProfile).sort(), ['settings.json', 'transfers.json'], 'no logs, backups or runtime may be created in legacy profile');
  for (const name of ['settings.json', 'transfers.json']) assert.deepEqual(fs.readFileSync(path.join(legacyProfile, name)), sentinel, 'legacy profile bytes must remain unchanged');
  console.log('LITE_CLI_LEGACY_PROFILE_UNTOUCHED_OK');
  console.log('LITE_CLI_OK: headless complete file bytes, relative output resolved, invalid/empty/404 nonzero exit.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve));
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-lite-cli-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
