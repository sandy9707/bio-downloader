'use strict';
// Offline fixtures only. Fresh child reads independent ledger, never receipt anchors.
const assert = require('node:assert/strict'), fs = require('node:fs/promises'), path = require('node:path');
const os = require('node:os'), crypto = require('node:crypto'), zlib = require('node:zlib');
const { fork } = require('node:child_process');
const { createTailTransactionIndex } = require('../src/main/tail-transaction-index');
const { createFastqTailAdopter } = require('../src/main/fastq-tail-adoption');
const url = 'https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR123/001/SRR123001/SRR123001_1.fastq.gz';
const bytes = zlib.gzipSync(Buffer.from('@tiny\nACGT\n+\nIIII\n'));
const reference = { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') };
const resolver = { resolve: async input => { assert.equal(input.url, url); return { reference }; } };
if (process.argv[2] === '--real-main') {
 // Explicit trusted fixture injection: old main fixture uses loopback task URLs.
 // Production main/runtime/index default remains ENA-only, no localhost guessing.
 const runtime = require('../src/main/tail-evidence-runtime'), create = runtime.createTailEvidenceRuntime;
 runtime.createTailEvidenceRuntime = options => {
  const installed = create({ ...options, allowLoopbackSource: true });
  return { dispose: installed.dispose, attempt: async input => {
   const result = await installed.attempt(input);
   if (result.status === 'adopted') {
    const index = createTailTransactionIndex({ directory: options.transactionIndexDirectory, allowLoopbackSource: true });
    const names = (await fs.readdir(options.transactionIndexDirectory)).filter(n => n.endsWith('.published.json'));
    let matched = false;
    for (const name of names) {
     const observation = await index.inspect(name.slice(0, -'.published.json'.length), { resolver: options.resolver });
     if (observation.status === 'transaction-files-consistent') matched = true;
    }
    assert(matched, 'actual main adopted must leave independently readable index');
    console.log('REAL_MAIN_DURABLE_INDEX_INSPECT_OK');
   }
   return result;
  } };
 };
 require('./check-main-tail-adoption');
} else if (process.argv[2] === '--read') {
 process.once('message', async p => {
  try { process.send(await createTailTransactionIndex({ directory: p.directory }).inspect(p.id, { resolver, ...(p.history ? { store: { read: () => p.history } } : {}) })); }
  catch (e) { console.error(e); process.exitCode = 1; } finally { process.disconnect(); }
 });
} else if (process.argv[2] === '--kill') {
 process.once('message', async p => {
  try {
   const index = createTailTransactionIndex({ directory: p.directory });
   const adopter = createFastqTailAdopter({ resolver, onCheckpoint: index.onCheckpoint });
   const captured = await adopter.capture(p.input); process.send({ id: captured.binding.transactionId });
   await adopter.adopt(captured, { checkControl: async ({ phase }) => {
    if (phase === 'target-verify') { process.send({ window: true }); await new Promise(() => {}); }
   } });
  } catch (e) { console.error(e); process.exitCode = 1; }
 });
} else {
 let root, count = 0; const children = new Set();
 function spawn(mode) { const p = fork(__filename, [mode], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); children.add(p); p.once('exit', () => children.delete(p)); return p; }
 async function child(payload) {
  const p = spawn('--read'); let result;
  const exit = new Promise((resolve, reject) => {
   const timer = setTimeout(() => { p.kill('SIGKILL'); reject(Error('fresh process deadline')); }, 15000);
   p.on('message', m => { result = m; }); p.once('error', reject);
   p.once('exit', (code, signal) => { clearTimeout(timer); code === 0 && !signal && result ? resolve(result) : reject(Error(`child exit ${code}/${signal}`)); });
  }); p.send(payload); return exit;
 }
 async function snapshot(dir) {
  const result = {};
  for (const name of (await fs.readdir(dir)).sort()) {
   const filename = path.join(dir, name), s = await fs.lstat(filename);
   // Existing inspector creates/releases a repair lock: parent timestamps change,
   // file bytes/identities and directory inode/mode must not.
   result[name] = { dev: s.dev, ino: s.ino, ...(s.isDirectory() ? {} : { size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs }), mode: s.mode,
    ...(s.isDirectory() ? { entries: await snapshot(filename) } : s.isFile() ? { sha256: crypto.createHash('sha256').update(await fs.readFile(filename)).digest('hex') } : {}) };
  }
  return result;
 }
 async function fixture(name) {
  const dir = path.join(root, name), profile = path.join(dir, 'profile'), artifacts = path.join(dir, 'artifacts');
  await fs.mkdir(dir); await fs.mkdir(profile, { mode: 0o700 }); await fs.mkdir(artifacts);
  const input = Object.fromEntries(['filename', 'candidatePath', 'backupPath', 'targetPath', 'intentPath'].map(k => [k, path.join(artifacts, k)]));
  await fs.writeFile(input.filename, bytes.subarray(0, 12)); await fs.writeFile(input.candidatePath, bytes);
  input.source = { url }; input.hostTask = { liveToken: 'host-generation', originalIndex: 7, url, targetDir: artifacts };
  const directory = path.join(profile, 'tail-transaction-index'), index = createTailTransactionIndex({ directory });
  return { dir, directory, index, input };
 }
 async function adopted(name) { const f = await fixture(name), a = createFastqTailAdopter({ resolver, onCheckpoint: f.index.onCheckpoint }); const token = await a.capture(f.input); f.id = token.binding.transactionId; f.published = await a.adopt(token); return f; }
 async function inspect(f, status, history) {
  const before = await snapshot(f.dir), result = await child({ directory: f.directory, id: f.id, history });
  assert.equal(result.status, status, JSON.stringify(result)); assert.equal(result.authorization, false); assert.equal(result.completion, false);
  assert.deepEqual(await snapshot(f.dir), before, 'inspection leaves no byte/identity changes'); count++; return result;
 }
 (async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-tail-index-')));
  try {
   const good = await adopted('good'); await inspect(good, 'transaction-files-consistent');
   const p = good.published, history = { active: [], failed: [], completed: [{ ...good.input.hostTask, savePath: p.paths.targetPath, status: 'completed',
    originalFailure: { status: 'failed', actualSize: 12, ...reference }, verification: { status: 'verified', actualSize: bytes.length, actualMd5: reference.expectedMd5,
     tailEvidence: { transactionId: good.id, liveToken: 'host-generation', status: 'adopted', published: true, authorization: false } } }] };
   await inspect(good, 'transaction-and-history-consistent', history);
   history.completed[0].liveToken = 'new-generation'; await inspect(good, 'transaction-files-consistent', history);
   const file = (f, stage) => path.join(f.directory, `${f.id}.${stage}.json`);
   for (const mode of ['missing', 'truncated', 'schema', 'chain', 'replace', 'copied-directory']) {
    const f = await adopted(mode), target = file(f, 'published');
    if (mode === 'missing') { const verified = path.resolve(target); assert.equal(path.dirname(verified), f.directory); await fs.unlink(verified); }
    if (mode === 'truncated') await fs.writeFile(target, '{');
    if (mode === 'schema') { const r = JSON.parse(await fs.readFile(target, 'utf8')); r.extra = true; await fs.writeFile(target, JSON.stringify(r) + '\n'); }
    if (mode === 'chain') { const r = JSON.parse(await fs.readFile(target, 'utf8')); r.previousSha256 = '0'.repeat(64); await fs.writeFile(target, JSON.stringify(r) + '\n'); }
    if (mode === 'replace') { const verified = path.resolve(f.directory); assert.equal(verified, f.directory); await fs.rename(verified, verified + '.old'); await fs.symlink(verified + '.old', verified); }
    if (mode === 'copied-directory') { const verified = path.resolve(f.directory); assert.equal(verified, f.directory); await fs.rename(verified, verified + '.old'); await fs.cp(verified + '.old', verified, { recursive: true }); }
    await inspect(f, 'unknown-retained');
   }
   const partial = await fixture('capture-only'), a = createFastqTailAdopter({ resolver, onCheckpoint: partial.index.onCheckpoint });
   partial.id = (await a.capture(partial.input)).binding.transactionId; await inspect(partial, 'unknown-retained');
   for (const stage of ['capture', 'prepared', 'published']) {
    const f = await fixture('reject-' + stage), index = f.index; let id;
    const adopter = createFastqTailAdopter({ resolver, onCheckpoint: async r => { id = r.binding.transactionId; if (r.stage === stage) throw Error('durability rejected'); await index.onCheckpoint(r); } });
    await assert.rejects(async () => adopter.adopt(await adopter.capture(f.input)));
    f.id = id; await inspect(f, 'unknown-retained');
    if (stage === 'published') assert.equal((await fs.stat(f.input.intentPath + '.published')).isFile(), true);
   }
   // Query/credential-bearing URLs rejected before the first persisted record.
   for (const bad of [url + '?token=not-saved', url.replace('https://', 'https://user@')]) {
    const f = await fixture('unsafe-' + count); f.input.source.url = bad; f.input.hostTask.url = bad;
    const adopter = createFastqTailAdopter({ resolver: { resolve: async () => ({ reference }) }, onCheckpoint: f.index.onCheckpoint });
    await assert.rejects(adopter.capture(f.input)); assert.deepEqual(await fs.readdir(path.dirname(f.directory)), []); count++;
   }
   const killed = await fixture('pre-receipt-kill'), cp = spawn('--kill');
   await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cp.kill('SIGKILL'); reject(Error('kill window deadline')); }, 15000);
    cp.on('message', m => { if (m.id) killed.id = m.id; if (m.window) cp.kill('SIGKILL'); });
    cp.once('exit', (code, signal) => { clearTimeout(timer); signal === 'SIGKILL' && killed.id ? resolve() : reject(Error(`kill child ${code}/${signal}`)); }); cp.send({ directory: killed.directory, input: killed.input });
   }); await inspect(killed, 'unknown-retained');
   console.log('TAIL_INDEX_PASS', count, 'fresh-process/read-only; actual SIGKILL; no recovery');
  } finally {
   for (const p of children) p.kill('SIGKILL');
   await Promise.all([...children].map(p => new Promise(resolve => p.once('exit', resolve))));
   assert.equal(children.size, 0); assert(root.startsWith(path.join(os.tmpdir(), 'biodl-tail-index-')) || root.startsWith('/private' + path.join(os.tmpdir(), 'biodl-tail-index-')));
   await fs.rm(root, { recursive: true, force: true }); console.log('TAIL_INDEX_CLEANUP children=0 root-removed');
  }
 })().catch(e => { console.error(e); process.exitCode = 1; });
}
