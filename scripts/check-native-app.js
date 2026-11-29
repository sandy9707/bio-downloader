'use strict';
// Actual Lite main IPC + worker, isolated profile and no-accounting contract. --stress
// crosses the 2 GiB offset boundary while other files run concurrently.
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto');
const assert = require('assert/strict'), { spawn } = require('child_process');
// Preloaded into this process, crash child and native workers. Fail closed before
// DNS/socket use; recording attempts also catches code that swallows the error.
function installLoopbackGuard() {
  const net = require('net'), dns = require('dns');
  const allowed = host => ['localhost', '127.0.0.1', '::1', '[::1]', '::ffff:127.0.0.1'].includes(String(host || 'localhost').toLowerCase());
  const reject = host => {
    const message = 'FORBIDDEN_EXTERNAL_NETWORK: ' + String(host);
    if (process.env.BIODL_TEST_NETWORK_AUDIT) fs.appendFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, message + '\n');
    throw new Error(message);
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : net._normalizeArgs(args)[0];
    if (!options.path && !allowed(options.host)) reject(options.host);
    return connect.apply(this, args);
  };
  const lookup = dns.lookup;
  dns.lookup = function (host, ...args) { if (!allowed(host)) reject(host); return lookup.call(this, host, ...args); };
  const lookupPromise = dns.promises.lookup;
  dns.promises.lookup = async function (host, ...args) { if (!allowed(host)) reject(host); return lookupPromise.call(this, host, ...args); };
  for (const name of ['http', 'https']) {
    const protocol = require(name), request = protocol.request;
    protocol.request = function (target, ...args) {
      const options = typeof target === 'string' || target instanceof URL ? new URL(target) : target || {};
      if (!options.socketPath && !allowed(options.hostname || options.host)) reject(options.hostname || options.host);
      return request.call(this, target, ...args);
    };
  }
}
installLoopbackGuard();

// --require only installs the guard, without booting a second test application.
if (require.main === module) {
const stress = process.argv.includes('--stress'), root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-native-app-中文-'));
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_HEADLESS = '1';
process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'forbidden-network.log');
fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
// Use one preload for worker_threads and the crash-recovery child, too.
process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS || '', '--require=' + JSON.stringify(__filename)].join(' ').trim();
process.execArgv.push('--require', __filename); // Worker inherits execArgv, not a reparsed NODE_OPTIONS.
const networkAudit = process.env.BIODL_TEST_NETWORK_AUDIT;
const assertNoAccounting = () => assert.equal(fs.readFileSync(networkAudit, 'utf8'), '', 'Lite must never attempt production billing or any external network request');
const main = require('../main'), MiB = 1048576, pattern = crypto.randomBytes(MiB), sockets = new Set();
const sizes = { '/large': (stress ? 2 * 1024 : 32) * MiB + 17, '/small1': 8 * MiB + 9, '/small2': 8 * MiB + 3, '/cancel': 16 * MiB + 37, '/weak': 2 * MiB + 7, '/kill': 64 * MiB + 11 };
let etag = '"app-generation-1"', requests = 0, child, holdCancel = true;
function bytesAt(start, length) {
  const data = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) { const local = (start + offset) % MiB, n = Math.min(length - offset, MiB - local); pattern.copy(data, offset, local, local + n); offset += n; }
  for (let tile = Math.floor(start / MiB); tile <= Math.floor((start + length - 1) / MiB); tile++) {
    const stamp = Buffer.alloc(8); stamp.writeUInt32LE(tile, 0); stamp.writeUInt32LE((tile ^ 0xA73B15C1) >>> 0, 4);
    const from = Math.max(start, tile * MiB), to = Math.min(start + length, tile * MiB + 8);
    if (to > from) stamp.copy(data, from - start, from - tile * MiB, to - tile * MiB);
  }
  return data;
}
const server = http.createServer((req, res) => {
  const route = req.url.split('?')[0], size = sizes[route]; if (!size) { res.writeHead(404); return res.end(); }
  requests++;
  if (req.headers['if-match'] && req.headers['if-match'] !== etag) { res.writeHead(412); return res.end(); }
  const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const start = match ? +match[1] : 0, end = Math.min(size - 1, match?.[2] ? +match[2] : size - 1);
  const headers = { 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  if (match) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  if (route !== '/weak') headers.ETag = etag;
  res.writeHead(match ? 206 : 200, headers); if (req.method === 'HEAD') return res.end();
  let offset = start, timer;
  const send = () => {
    if (res.destroyed) return;
    // Keep this transfer open until the test cancels it. A fast Linux runner
    // can finish 16 MiB before the first 250 ms UI tick; waiting for a tick
    // without this barrier would miss the cancellation window entirely.
    if (route === '/cancel' && holdCancel && offset > start) { timer = setTimeout(send, 10); return; }
    const n = Math.min(128 * 1024, end + 1 - offset); res.write(bytesAt(offset, n)); offset += n;
    if (offset > end) res.end(); else timer = setTimeout(send, route === '/kill' ? 20 : stress && route === '/large' ? 15 : 6);
  };
  res.on('close', () => clearTimeout(timer)); send();
});
server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
const events = [], progress = [];
main.eventBus.on('download-status', data => events.push(data)); main.eventBus.on('download-progress', data => progress.push({...data,time:Date.now()}));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, ms = 30000) { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('IPC fixture timed out'); await sleep(20); } }
let base;
const file = (route, id) => ({url:base+route,name:route.slice(1)+'.bin',size:sizes[route],originalIndex:id});
const download = files => main.callIpcHandler('start-download', {files,targetDir:path.join(temp,'下载'),maxConcurrent:3});
const final = id => events.filter(e => e.index === id && ['completed','failed','cancelled'].includes(e.status)).at(-1);
async function verify(route) {
  const expected = crypto.createHash('sha256'), actual = crypto.createHash('sha256');
  for (let at = 0; at < sizes[route]; at += MiB) expected.update(bytesAt(at, Math.min(MiB, sizes[route] - at)));
  for await (const bytes of fs.createReadStream(path.join(temp,'下载',route.slice(1)+'.bin'))) actual.update(bytes);
  const hash = actual.digest('hex'); assert.equal(hash, expected.digest('hex')); return hash;
}
const started = Date.now(), deadline = setTimeout(() => { child?.kill('SIGKILL'); console.error('NATIVE_APP_TIMEOUT'); process.exit(2); }, 480000);
(async () => {
  main.ensureBinaries(); await new Promise(r => server.listen(0,'127.0.0.1',r)); base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await main.callIpcHandler('get-settings')).downloadEngines.http, 'aria2');
  const batch = download([file('/large',1),file('/small1',2),file('/small2',3)].map(task => ({ ...task, engine: 'native' })));
  await until(() => progress.some(e => e.index === 1 && e.committedBytes >= 4 * MiB));
  assert.equal((await main.callIpcHandler('pause-download',1)).suspended,true);
  const part = path.join(temp,'下载','large.bin.biodl-part'), before = fs.statSync(part).mtimeMs;
  await sleep(250); assert.equal(fs.statSync(part).mtimeMs,before,'paused writer must be closed');
  assert.equal((await main.callIpcHandler('resume-download',1)).resumed,true);
  await batch;
  for (const id of [1,2,3]) { assert.equal(final(id)?.status,'completed',JSON.stringify(final(id))); assert.equal(final(id).engine,'native'); }
  assertNoAccounting();
  assert.equal((await main.callIpcHandler('get-settings')).downloadEngines.http, 'aria2', 'per-task engine must not mutate shared settings');
  await main.callIpcHandler('save-settings',{downloadEngines:{http:'native',bio:'inherit'}});
  const largeHash = await verify('/large'); await verify('/small1'); await verify('/small2');
  await download([file('/large',4)]); assert.equal(final(4).status,'completed'); assertNoAccounting();
  const cancelled = download([file('/cancel',5)]); await until(()=>progress.some(e=>e.index===5&&e.receivedBytes>0));
  await main.callIpcHandler('cancel-download',5); await cancelled; holdCancel=false; assert.equal(final(5).status,'cancelled'); assertNoAccounting();
  etag='"app-generation-2"'; await download([file('/cancel',6)]); assert.equal(final(6).status,'failed'); assert.match(final(6).speed,/版本/); assertNoAccounting();
  etag='"app-generation-1"'; await main.callIpcHandler('save-settings',{downloadEngines:{http:'aria2',bio:'inherit'}});
  await download([file('/cancel',7)]); assert.equal(final(7).status,'completed'); assert.equal(final(7).engine,'native','native checkpoint pins engine despite preference change'); assertNoAccounting(); await verify('/cancel');
  await main.callIpcHandler('save-settings',{downloadEngines:{http:'native',bio:'inherit'}});
  await download([file('/weak',8)]); assert.equal(final(8).status,'completed',JSON.stringify(final(8))); assert.equal(final(8).engine,'aria2'); await verify('/weak');
  const options = {files:[file('/kill',9)],targetDir:path.join(temp,'下载'),maxConcurrent:1};
  const source = `process.env.BIODL_LITE_DATA_DIR=process.argv[1];const m=require('./main');m.eventBus.on('download-progress',e=>{if(e.committedBytes>0)process.stdout.write('DURABLE_COMMIT\\n')});m.callIpcHandler('start-download',JSON.parse(process.argv[2]));`;
  let observed=false;
  await new Promise((resolve,reject)=>{
    const childProfile=path.join(temp,'child-profile');
    fs.mkdirSync(childProfile,{recursive:true});
    fs.writeFileSync(path.join(childProfile,'settings.json'),JSON.stringify({nativeDownloadEngines:{http:'native',bio:'inherit'}}));
    child=spawn(process.execPath,['-e',source,childProfile,JSON.stringify(options)],{cwd:root,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',b=>{if(String(b).includes('DURABLE_COMMIT')){observed=true;child.kill('SIGKILL')}});
    child.stderr.resume();child.on('error',reject);child.on('close',resolve);
  }); child=null; assert(observed,'kill must occur after main IPC received a durable block');
  await download([file('/kill',10)]); assert.equal(final(10).status,'completed',JSON.stringify(final(10))); await verify('/kill');
  assertNoAccounting();
  const result={platform:process.platform,stress,largeBytes:sizes['/large'],largeHash,seconds:(Date.now()-started)/1000,requests,accountingRequests:0,externalNetworkAttempts:0,networkGuard:'parent-child-workers-loopback-only',mainProcessKill:true,concurrentFiles:3,progressSamples:progress.filter(e=>e.index===1).length};
  fs.mkdirSync(path.join(root,'.evidence'),{recursive:true});fs.writeFileSync(path.join(root,`.evidence/native-app-${process.platform}.json`),JSON.stringify(result,null,2));console.log('NATIVE_APP_OK',JSON.stringify(result));
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{clearTimeout(deadline);child?.kill('SIGKILL');await main.callIpcHandler('cancel-download');for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));const resolvedTemp=fs.realpathSync(temp);assert.equal(resolvedTemp,path.join(fs.realpathSync(os.tmpdir()),path.basename(temp)));assert.equal(path.dirname(resolvedTemp),fs.realpathSync(os.tmpdir()));assert(path.basename(resolvedTemp).startsWith('biodl-native-app-中文-'));fs.rmSync(resolvedTemp,{recursive:true,force:true,maxRetries:5,retryDelay:100});});

}
