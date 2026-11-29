'use strict';
// Exercise the existing packages/cli/bin.js, never a replacement CLI or a main API.
const fs = require('fs'), path = require('path'), os = require('os');
const assert = require('assert/strict');
const PRELOAD = 'BIODL_ORIGINAL_CLI_LOCAL_GUARD';
if (process.env[PRELOAD] === '1') {
  const net = require('net'), dns = require('dns'), cp = require('child_process');
  function deny(what) {
    fs.appendFileSync(process.env.BIODL_LOCAL_GUARD_LOG, String(what).slice(0, 500) + '\n');
    throw new Error('LOCAL_ONLY_GUARD: ' + what);
  }
  const loopback = host => ['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1'].includes(String(host).toLowerCase());
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (typeof first === 'string' || first?.path) return deny('IPC socket blocked');
    const host = first && typeof first === 'object' ? first.host || 'localhost' : (typeof args[1] === 'string' ? args[1] : 'localhost');
    if (!loopback(host)) return deny('non-loopback connect: ' + host);
    return connect.apply(this, args);
  };
  for (const key of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'reverse']) {
    const original = dns[key];
    dns[key] = function (host, ...args) { if (!loopback(host)) return deny('DNS blocked: ' + host); return original.call(this, host, ...args); };
    if (dns.promises[key]) { const originalPromise = dns.promises[key]; dns.promises[key] = function (host, ...args) { if (!loopback(host)) return deny('DNS blocked: ' + host); return originalPromise.call(this, host, ...args); }; }
  }
  require('dgram').createSocket = () => deny('UDP blocked');
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) cp[key] = () => deny('external child blocked: ' + key);
} else {
  const http = require('http'), crypto = require('crypto'), { spawn } = require('child_process');
  const root = path.resolve(__dirname, '..');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-original-cli-local-'));
  const realTmp = fs.realpathSync(tmp), tmpParent = fs.realpathSync(os.tmpdir());
  const profile = path.join(tmp, 'lite-profile'), output = path.join(tmp, 'output');
  const guardLog = path.join(tmp, 'network-guard.log');
  const bytes = Buffer.alloc(32768); for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const md5 = data => crypto.createHash('md5').update(data).digest('hex');
  const children = new Set(), sockets = new Set(); let requests = 0, shuttingDown = false;
  const server = http.createServer((req, res) => {
    requests++;
    if (req.url !== '/fixture.bin') { res.writeHead(404); return res.end(); }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ETag: '"original-cli-local"', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}) });
    res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    NODE_PATH: '/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules',
    HOME: path.join(tmp, 'home'), USERPROFILE: path.join(tmp, 'home'), TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(tmp, 'config'), XDG_CACHE_HOME: path.join(tmp, 'cache'), XDG_DATA_HOME: path.join(tmp, 'data'),
    BIODL_LITE_DATA_DIR: profile, BIODL_HEADLESS: '1',
    [PRELOAD]: '1', BIODL_LOCAL_GUARD_LOG: guardLog,
    NODE_OPTIONS: '--require=' + JSON.stringify(__filename),
    LANG: 'en_US.UTF-8'
  };
  fs.mkdirSync(env.HOME); fs.mkdirSync(output);
  function killGroup(pid) { try { process.kill(-pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; } }
  async function cli(label, args) {
    assert(!shuttingDown);
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(root, 'packages/cli/bin.js'), ...args], { cwd: tmp, env, detached: true });
      children.add(child.pid); let log = '', overflow = false;
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
        if (log.length + chunk.length > 65536) { overflow = true; killGroup(child.pid); } else log += chunk.toString();
      });
      const timer = setTimeout(() => killGroup(child.pid), 15000);
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timer); killGroup(child.pid); children.delete(child.pid);
        console.log(JSON.stringify({ label, args, code, signal, log }));
        if (overflow) return reject(new Error('bounded log overflow'));
        if (signal) return reject(new Error(label + ' terminated: ' + signal));
        resolve({ code, log });
      });
    });
  }
  async function cleanup() {
    shuttingDown = true; for (const pid of children) killGroup(pid);
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(realTmp), tmpParent); assert(path.basename(realTmp).startsWith('biodl-original-cli-local-'));
    assert.equal(fs.realpathSync(tmp), realTmp);
    fs.rmSync(realTmp, { recursive: true, force: true });
    console.log('CLEANUP_OK: own process groups, loopback sockets and independent temporary tree removed');
  }
  const totalTimer = setTimeout(() => { for (const pid of children) killGroup(pid); process.exitCode = 1; }, 55000);
  (async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    console.log('LOCAL_SCOPE: compatibility flags absent; no inherited account/proxy/production env; isolated HOME/Lite profile/output; native engine; child executables blocked');
    const help = await cli('help', ['--help']); assert.equal(help.code, 0); assert.match(help.log, /get/);
    const invalid = await cli('invalid-engine', ['get', 'links', 'http://127.0.0.1/never', '--engine', 'invalid']); assert.notEqual(invalid.code, 0); assert.match(invalid.log, /引擎必须/);
    const badPort = await cli('invalid-port', ['start', '--port', '65536']); assert.notEqual(badPort.code, 0); assert.match(badPort.log, /Web 端口必须/);
    const settings = path.join(profile, 'settings.json'), before = fs.readFileSync(settings);
    const get = await cli('loopback-download', ['get', 'links', `http://127.0.0.1:${server.address().port}/fixture.bin`, '-o', output, '--engine', 'native']);
    assert.equal(get.code, 0); assert.match(get.log, /\[Downloader\] native/);
    const result = fs.readFileSync(path.join(output, 'fixture.bin'));
    assert.equal(result.length, bytes.length); assert.equal(md5(result), md5(bytes));
    assert.deepEqual(fs.readFileSync(settings), before);
    assert(requests > 0); assert(!fs.existsSync(guardLog), fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8') : '');
    console.log(JSON.stringify({ result: 'ORIGINAL_CLI_LOCAL_OK', finalSize: result.length, md5: md5(result), downloadExit: get.code, requests, settingsUnchanged: true, nonLoopbackAttempts: 0 }));
  })().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(async () => { clearTimeout(totalTimer); await cleanup(); });
}
