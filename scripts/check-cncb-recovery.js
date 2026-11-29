'use strict';
const assert = require('assert/strict'), fs = require('fs/promises'), path = require('path'), os = require('os'), http = require('http'), crypto = require('crypto'), zlib = require('zlib');
const { NativeTransfer, TransferError } = require('../src/main/native-transfer');
const { Journal } = require('../src/main/native-transfer/journal');
const { buildCncbRecoveryOptions, PIECE_SIZE } = require('../src/main/native-transfer/cncb-recovery');
const { connectionLimit } = require('../src/main/direct-source-policy');
const official = 'https://download.cncb.ac.cn/gsa5/CRA029136/CRR123456/CRR123456_r1.fastq.gz';
const md5 = bytes => crypto.createHash('md5').update(bytes).digest('hex');
let root, server, data = zlib.gzipSync(crypto.randomBytes(PIECE_SIZE * 2 + 123)), mode = 'good', counts = new Map(), base;
const deadline = setTimeout(() => { console.error('FIXTURE_TIMEOUT'); process.exit(2); }, 45000);
function options(name, extra = {}) { return { url: official, filename: path.join(root, name), proxy: false, retryBaseMs: 1, retryMaxMs: 2, ...buildCncbRecoveryOptions({ url: official, manifest: { url: official, size: data.length, md5: md5(data), provenance: 'cncb-official-manifest' }, journalDirectory: root }), ...extra }; }
function task(name, extra = {}) {
  const t = new NativeTransfer(options(name, extra));
  // Test-only loopback transport substitution AFTER production official binding
  // validation; sourceKey/manifest remain official. Production exposes no bypass.
  t.url = base;
  return t;
}
async function fails(name, code, extra) { await assert.rejects(task(name, extra).run(), e => e.code === code); await assert.rejects(fs.stat(path.join(root, name)), e => e.code === 'ENOENT'); }
async function records(name) { const j = await Journal.open(path.join(root, crypto.createHash('sha256').update(path.join(root, name)).digest('hex') + '.cncb-journal')); try { return [...j.records]; } finally { await j.close(); } }
(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cncb-recovery-')));
  server = http.createServer((req, res) => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range), start = +m[1], end = +m[2], probe = start === end, index = Math.floor((start + 32) / PIECE_SIZE);
    if (!probe) counts.set(index, (counts.get(index) || 0) + 1);
    if (!probe && mode === '404' && index === 0) { res.writeHead(404); res.end(); return; }
    if (!probe && mode === '503') { res.writeHead(503, { 'Retry-After': '1' }); res.end(); return; }
    const headers = { 'Content-Range': `bytes ${mode === 'bounds' && !probe ? start + 1 : start}-${end}/${data.length}`, 'Content-Length': end - start + 1, ETag: mode === 'weak' ? 'W/"v1"' : mode === 'changed' && !probe ? '"v2"' : '"v1"' };
    res.writeHead(mode === 'errorpage' && !probe ? 200 : 206, headers); res.end(data.subarray(start, end + 1));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}/file`;
  const opt = options('ok'); assert.equal(opt.blockSize, PIECE_SIZE); assert.equal(opt.connections, 2);
  assert.equal(connectionLimit(official, 16), 1); assert.equal(connectionLimit(official, 16, opt), 2);
  assert.throws(() => buildCncbRecoveryOptions({ url: official, manifest: {}, journalDirectory: root }));
  for (const [value, code] of [['weak', 'VALIDATOR_REQUIRED'], ['bounds', 'RANGE_INVALID'], ['errorpage', 'RANGE_INVALID'], ['changed', 'SOURCE_CHANGED']]) { mode = value; await fails(value, code); }
  console.log('PASS strict validators/206 bounds/error page/source change and narrow policy');
  mode = '404'; counts.clear(); await fails('exhaust', 'PIECE_EXHAUSTED'); assert.equal(counts.get(0), 10); assert.equal(counts.get(1), 1); assert.equal(counts.get(2), 1);
  const before = await records('exhaust'); assert.equal(before.filter(r => r.type === 'attempt' && r.index === 0).length, 10); assert.equal(before.filter(r => r.type === 'piece').length, 2);
  mode = 'good'; counts.clear(); await fails('exhaust', 'PIECE_EXHAUSTED'); assert.equal(counts.size, 0);
  console.log('PASS ten pre-request durable attempts/exhaustion independent progress/restart no reset or successful piece redownload');
  const tls = task('tls'); let injected = false, real = tls.range.bind(tls); tls.range = async (...args) => { if (args[0] !== args[1] && !injected) { injected = true; throw Object.assign(Error('simulated TLS transport'), { code: 'EPROTO' }); } return real(...args); };
  const result = await tls.run(); assert.equal(result.gzipVerified, true); assert.equal(result.remoteChecksumVerified, true); assert.equal(md5(await fs.readFile(path.join(root, 'tls'))), md5(data));
  assert.equal((await task('tls').run()).recovered, true);
  console.log('PASS TLS transient simulation and final full MD5/gzip before publish/recovered gate');
  await fails('bad-md5', 'MD5_MISMATCH', { cncbRecovery: { ...opt.cncbRecovery, manifest: { ...opt.cncbRecovery.manifest, md5: '0'.repeat(32) } } });
  const saved = data; data = Buffer.from('not gzip, despite correct official MD5'); await fails('bad-gzip', 'GZIP_INVALID'); data = saved;
  await fails('budget', 'GZIP_BUDGET', { gzipOutputBudget: 10 });
  console.log('PASS MD5/gzip/output budget failures never publish');
  mode = '503'; let paused; paused = task('cooldown', { onEvent: e => { if (e.type === 'retry') paused.pause(); } }); assert.equal((await paused.run()).status, 'paused');
  const journal = await records('cooldown'), until = Math.max(...journal.filter(r => r.type === 'cooldown').map(r => r.until)); assert(until > Date.now());
  mode = 'good'; const resumed = task('cooldown'); const at = Date.now(); await resumed.run(); assert(Date.now() >= until && Date.now() - at >= 500);
  console.log('PASS pause is not retried and persisted Retry-After cooldown survives before restart probe');
  console.log('CNCB_RECOVERY_FOCUSED_OK');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(async () => { clearTimeout(deadline); if (server) await new Promise(r => server.close(r)); /* Keep fixture evidence in OS temp; never delete computed paths. */ });
