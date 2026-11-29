'use strict';
// Loopback only, real require(main), actual main adopter/profile and fresh restart.
const assert = require('node:assert/strict'), fs = require('node:fs/promises'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto'), zlib = require('node:zlib'), http = require('node:http');
const { fork } = require('node:child_process');
const bytes = zlib.gzipSync(Buffer.from('@r\nACGT\n+\nIIII\n'.repeat(120)), { level: 0 });
const reference = { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex'), gzip: true };
if (process.argv[2] === '--child') {
 process.once('message', async p => {
  let server, handle, main;
  try {
   process.env.BIODL_HEADLESS = '1'; process.env.BIODL_LITE_DATA_DIR = p.profile;
   require('./check-native-app');
   if (p.mode === 'create') {
    const integrity = require('../src/main/download-integrity');
    integrity.createEnaResolver = () => ({ reference: async () => reference });
   }
   main = require('../main');
   const resolver = main.createTailInspectionResolver({ list: async () => [], allowLoopbackSource: true,
    resolveLoopback: async (_input, { signal }) => {
     if (p.hang) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('cancel')), { once: true }));
     return { reference };
    } });
   if (p.mode === 'create') {
    const short = bytes.subarray(0, bytes.length - 8);
    server = http.createServer((req, res) => {
     const data = req.url === '/original' ? short : bytes;
     const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || ''), start = m ? +m[1] : 0, end = m && m[2] ? +m[2] : data.length - 1;
     res.writeHead(m ? 206 : 200, { etag: '"discovery"', 'accept-ranges': 'bytes', 'content-length': end - start + 1,
      ...(m ? { 'content-range': `bytes ${start}-${end}/${data.length}` } : {}) });
     res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${server.address().port}`;
    await main.callIpcHandler('save-settings', { loggingEnabled: false });
    const runtimeResolver = { resolve: async () => ({ reference, sourceURL: base + '/evidence' }) };
    handle = main.installTailEvidenceRuntime({ createFastqTailCoordinator: require('../src/main/fastq-tail-coordinator').createFastqTailCoordinator,
     resolver: runtimeResolver, allowLoopbackSource: true, config: { adopt: true } });
    for (let i = 0; i < 3; i++) {
     const dir = path.join(p.root, 'download-' + i); await fs.mkdir(dir);
     const result = await main.callIpcHandler('start-download', { files: [{ url: base + '/original', name: 'reads.fastq.gz', engine: 'aria2', size: short.length, originalIndex: 87000 + i }], targetDir: dir, maxConcurrent: 1 });
     assert.equal(result.completed, 1);
    }
    process.send({ created: true });
   } else {
    if (p.rejectResolver) {
     await assert.rejects(main.inspectTailTransactions({ resolver: { resolve() {} } }), TypeError);
     for (const caps of [{ maxTransactions: 101 }, { maxDirectoryEntries: 1001 }, { maxJsonBytes: 32769 }, { maxReadBytes: 0 }, { maxDurationMs: 0 }])
      await assert.rejects(main.inspectTailTransactions({ resolver, ...caps }), TypeError);
    }
    const signal = p.cancel ? AbortSignal.abort() : undefined;
    process.send(await main.inspectTailTransactions({ resolver, ...p.caps, signal }));
   }
  } catch (e) { console.error(e); process.exitCode = 1; }
  finally {
   handle?.dispose(); if (server) { await main.callIpcHandler('cancel-download'); server.closeAllConnections(); await new Promise(r => server.close(r)); }
   process.disconnect();
  }
 });
} else {
 const children = new Set(); let root, tests = 0;
 async function child(p) {
  const cp = fork(__filename, ['--child'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); children.add(cp);
  return new Promise((resolve, reject) => {
   let result; const timer = setTimeout(() => cp.kill('SIGKILL'), 90000);
   cp.on('message', m => { result = m; }); cp.once('error', reject);
   cp.once('exit', (code, signal) => { clearTimeout(timer); children.delete(cp); code === 0 && !signal && result ? resolve(result) : reject(Error(`child ${code}/${signal}`)); }); cp.send(p);
  });
 }
 async function snapshot(dir) {
  const out = {};
  for (const name of (await fs.readdir(dir)).sort()) {
   const file = path.join(dir, name), s = await fs.lstat(file);
   out[name] = { mode: s.mode, ino: s.ino, dev: s.dev, ...(s.isDirectory() ? { entries: await snapshot(file) } : { size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs,
    ...(s.isFile() ? { hash: crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex') } : { link: await fs.readlink(file) }) }) };
  } return out;
 }
 (async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-index-discovery-')));
  const profile = path.join(root, 'profile'), directory = path.join(profile, 'tail-transaction-index');
  await fs.mkdir(profile, { mode: 0o700 });
  try {
   assert((await child({ mode: 'create', root, profile })).created);
   const ids = (await fs.readdir(directory)).filter(n => n.endsWith('.published.json')).map(n => n.slice(0, -15)); assert.equal(ids.length, 3);
   async function inspect(extra = {}) {
    const before = await snapshot(root), r = await child({ profile, ...extra });
    assert.deepEqual(await snapshot(root), before, 'bytes/identities unchanged; directory timestamps excluded: repair lock create/remove changes ctime');
    assert.equal(r.authorization, false); assert.equal(r.completion, false);
    for (const t of r.transactions) { assert.deepEqual(Object.keys(t).sort(), ['authorization', 'completion', 'history', 'reasons', 'status', 'transactionId']); assert.equal(t.authorization, false); assert.equal(t.completion, false); }
    assert(!JSON.stringify(r).includes(root)); tests++; return r;
   }
   const good = await inspect({ rejectResolver: true }); assert.equal(good.transactions.length, 3); assert(good.transactions.every(t => ['transaction-files-consistent', 'transaction-and-history-consistent'].includes(t.status)), JSON.stringify(good));
   if (!good.transactions.every(t => t.history.status === 'consistent')) {
    const history = JSON.parse(await fs.readFile(path.join(profile, 'transfers.json'), 'utf8'));
    for (const id of ids) {
     const r = JSON.parse(await fs.readFile(path.join(directory, id + '.published.json'), 'utf8')).checkpoint;
     const rows = ['active', 'failed', 'completed'].flatMap(k => (history[k] || []).map(row => ({ bucket: k, row }))).filter(x => x.row.originalIndex === r.binding.originalIndex || x.row.verification?.tailEvidence?.transactionId === id);
     console.error('HISTORY_DIAG', JSON.stringify({ id, binding: r.binding, rows }));
    }
   }
   assert(good.transactions.every(t => t.history.status === 'consistent'), JSON.stringify(good));
   const missing = path.resolve(directory, ids[2] + '.published.json'); assert.equal(path.dirname(missing), directory); await fs.unlink(missing);
   const partial = await inspect(); assert.equal(partial.transactions.filter(t => t.status === 'unknown-retained').length, 1); assert.equal(partial.transactions.filter(t => t.status !== 'unknown-retained').length, 2);
   await fs.mkdir(path.join(directory, 'unfamiliar-private-name')); await fs.symlink(path.join(directory, ids[0] + '.capture.json'), path.join(directory, crypto.randomUUID() + '.capture.json'));
   const bad = await inspect(); assert.equal(bad.transactions.length, 5); assert.equal(bad.transactions.filter(t => t.status === 'unknown-retained').length, 3);
   const limited = await inspect({ caps: { maxTransactions: 1 } }); assert(limited.truncated); assert.equal(limited.transactions.length, 1);
   const entries = await inspect({ caps: { maxDirectoryEntries: 1 } }); assert(entries.truncated);
   const budget = await inspect({ caps: { maxReadBytes: 1 } }); assert(budget.transactions.every(t => t.status === 'unknown-retained'));
   const json = await inspect({ caps: { maxJsonBytes: 1 } }); assert(json.transactions.every(t => t.status === 'unknown-retained'));
   const decoded = await inspect({ caps: { maxUncompressedBytes: 1 } }); assert(decoded.transactions.every(t => t.status === 'unknown-retained'));
   const cancelled = await inspect({ cancel: true }); assert(cancelled.truncated); assert(cancelled.reasons.includes('ABORT_ERR'));
   const timed = await inspect({ hang: true, caps: { maxDurationMs: 100 } }); assert(timed.truncated); assert(!timed.transactions.some(t => t.status.includes('consistent')));
   // Main boot provisions empty directories independently of inspection; create
    // them before the immutable snapshot for each otherwise fresh profile.
    async function freshProfile(name) {
     const dir = path.join(root, name); await fs.mkdir(dir, { mode: 0o700 });
     for (const child of ['bin', 'plugins', 'download_logs']) await fs.mkdir(path.join(dir, child));
     return dir;
    }
    const other = await freshProfile('other-profile'); await fs.cp(directory, path.join(other, 'tail-transaction-index'), { recursive: true });
   const copied = await inspect({ profile: other }); assert(copied.transactions.every(t => t.status === 'unknown-retained'));
   const empty = await freshProfile('empty'); const absent = await inspect({ profile: empty }); assert.deepEqual(absent.transactions, []); assert.equal(absent.truncated, false); assert.deepEqual((await fs.readdir(empty)).sort(), ['bin', 'download_logs', 'plugins']);
   const replaced = await freshProfile('linked'); await fs.symlink(directory, path.join(replaced, 'tail-transaction-index'));
   const link = await inspect({ profile: replaced }); assert(link.truncated); assert(link.reasons.length);
   const file = path.join(directory, ids[0] + '.published.json'); await fs.writeFile(file, '{'); const malformed = await inspect(); assert.equal(malformed.transactions.filter(t => t.status !== 'unknown-retained').length, 1);
   console.log('TAIL_INDEX_DISCOVERY_PASS', tests, 'real main adopted 3; fresh main restart; no recovery; directory ctime may change for inspection lock');
  } finally {
   for (const cp of children) cp.kill('SIGKILL'); await Promise.all([...children].map(cp => new Promise(r => cp.once('exit', r))));
   assert.equal(children.size, 0); assert.equal(path.dirname(root), await fs.realpath(os.tmpdir())); assert(path.basename(root).startsWith('biodl-index-discovery-'));
   await fs.rm(root, { recursive: true, force: true }); console.log('TAIL_INDEX_DISCOVERY_CLEANUP children=0 root-removed');
  }
 })().catch(e => { console.error(e); process.exitCode = 1; });
}
