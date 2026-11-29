'use strict';
// Synthetic, offline POSIX race regression; evidence is never publication authority.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path'), os = require('node:os');
const crypto = require('node:crypto'), zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { store } = require('../src/main/fastq-tail-candidate-state');
const PREFIX = 'biodl-tail-state-fifo-';
const STAT_KEYS = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const plain = Buffer.from('@read\nACGT\n+\n!!!!\n');
// Reconstructed from the fixture specification, never from sidecar evidence.
function trustedFixture() {
  const bytes = zlib.gzipSync(plain);
  return { bytes, reference: { expectedSize: bytes.length,
    expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') } };
}
function identity(stat) { return Object.fromEntries(STAT_KEYS.map(key => [key, stat[key]])); }
function inside(root, target) {
  assert(path.isAbsolute(root)); assert.equal(path.resolve(root), root);
  assert.equal(path.resolve(target), target);
  assert(target.startsWith(root + path.sep), 'target must remain beneath this root');
  assert.equal(path.dirname(target), root, 'fixture paths must have the exact root parent');
}
async function checkedRoot(root) {
  assert.equal(path.resolve(root), root);
  assert.equal(await fs.realpath(root), root);
  assert.equal(path.dirname(root), await fs.realpath(os.tmpdir()));
  assert(path.basename(root).startsWith(PREFIX));
  const stat = await fs.lstat(root); assert(stat.isDirectory()); assert(!stat.isSymbolicLink());
}
function optionsFor(root) {
  const options = { filename: path.join(root, 'short.gz'), candidatePath: path.join(root, 'candidate.gz'),
    statePath: path.join(root, 'state.json'), reference: trustedFixture().reference,
    maxTotalBytes: 1024, maxUncompressedBytes: 1024, maxDurationMs: 3000 };
  for (const key of ['filename', 'candidatePath', 'statePath']) inside(root, options[key]);
  return options;
}
async function child(root) {
  await checkedRoot(root);
  const options = optionsFor(root), backup = path.join(root, 'state.backup.json');
  inside(root, backup);
  await assert.rejects(fs.lstat(backup), { code: 'ENOENT' });
  const originalOpen = fs.open;
  let opens = 0, switched = false, fifoWrites = 0, backupIdentity, fifoIdentity, rejectedCode;
  fs.open = async function (file, flags, ...args) {
    if (file !== options.statePath) return originalOpen.call(fs, file, flags, ...args);
    opens++;
    assert.equal(opens, 1, 'one exact state safe-open expected');
    assert.equal(flags & constants.O_NONBLOCK, constants.O_NONBLOCK);
    assert.equal(flags & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
    assert.equal(flags & (constants.O_WRONLY | constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC), 0);
    await checkedRoot(root); inside(root, file); inside(root, backup);
    // The module already lstat'ed statePath. Change it at the real open syscall boundary.
    await fs.rename(file, backup);
    backupIdentity = identity(await fs.lstat(backup));
    const made = spawnSync('mkfifo', [file], { encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL' });
    console.log('MKFIFO_EXIT ' + JSON.stringify({ status: made.status, signal: made.signal, error: made.error?.code || null }));
    assert.ifError(made.error); assert.equal(made.signal, null); assert.equal(made.status, 0, made.stderr);
    const fifo = await fs.lstat(file); assert(fifo.isFIFO()); assert.equal(fifo.size, 0);
    fifoIdentity = identity(fifo); switched = true;
    // Invoke the real fs.open, not a fabricated descriptor or injected rejection.
    const handle = await originalOpen.call(fs, file, flags, ...args);
    for (const method of ['write', 'writeFile', 'writev', 'truncate']) handle[method] = async () => {
      fifoWrites++; assert.fail('FIFO must never be written');
    };
    return handle;
  };
  const started = performance.now();
  try {
    await assert.rejects(store.read(options), error => {
      // openTailSource rejects the real FIFO descriptor as not a regular file.
      assert.equal(error.code, 'FASTQ_SOURCE_CHANGED');
      assert.deepEqual(error.tailCandidateState,
        { status: 'unknown-retained', published: false, authorization: false });
      assert.equal(error.cleanupErrors, undefined);
      rejectedCode = error.code; return true;
    });
  } finally { fs.open = originalOpen; }
  const elapsedMs = performance.now() - started;
  assert(elapsedMs < 4000); assert(switched); assert.equal(opens, 1); assert.equal(fifoWrites, 0);
  assert.deepEqual(identity(await fs.lstat(backup)), backupIdentity);
  assert.deepEqual(identity(await fs.lstat(options.statePath)), fifoIdentity);
  console.log('STATE_FIFO_RESULT ' + JSON.stringify({ code: rejectedCode, elapsedMs, opens, fifoWrites,
    backupIdentity, fifoIdentity, published: false, authorization: false }));
}
async function runChild(root) {
  const started = performance.now();
  const result = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [__filename, '--child', root], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false, spawnError;
    proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', data => { stdout += data; }); proc.stderr.on('data', data => { stderr += data; });
    proc.on('error', error => { spawnError = error; });
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, 4500);
    // close follows exit and stdio closure: reap even on timeout before asserting.
    proc.on('close', (status, signal) => {
      clearTimeout(timer);
      if (spawnError) reject(spawnError);
      else resolve({ status, signal, timedOut, stdout, stderr, elapsedMs: performance.now() - started });
    });
  });
  console.log('STATE_CHILD_EXIT ' + JSON.stringify(result));
  assert.equal(result.timedOut, false, 'timeout/kill is a failure, not rejection evidence');
  assert.equal(result.signal, null); assert.equal(result.status, 0, result.stderr);
  assert(result.elapsedMs <= 5000, 'child must finish within five seconds');
  const lines = result.stdout.trim().split('\n');
  const fifoExits = lines.filter(line => line.startsWith('MKFIFO_EXIT ')); assert.equal(fifoExits.length, 1);
  assert.deepEqual(JSON.parse(fifoExits[0].slice('MKFIFO_EXIT '.length)), { status: 0, signal: null, error: null });
  const outcomes = lines.filter(line => line.startsWith('STATE_FIFO_RESULT ')); assert.equal(outcomes.length, 1);
  return JSON.parse(outcomes[0].slice('STATE_FIFO_RESULT '.length));
}
async function main() {
  assert.notEqual(process.platform, 'win32', 'real POSIX mkfifo required');
  const tmp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(tmp, PREFIX));
  try {
    await checkedRoot(root);
    const options = optionsFor(root), { bytes, reference } = trustedFixture();
    const short = bytes.subarray(0, bytes.length - 5), backup = path.join(root, 'state.backup.json');
    inside(root, backup);
    await fs.writeFile(options.filename, short, { flag: 'wx' });
    await fs.writeFile(options.candidatePath, bytes, { flag: 'wx' });
    assert.deepEqual(zlib.gunzipSync(bytes), plain);
    const captured = await store.capture(options);
    assert.equal(captured.authorization, false); assert.equal(captured.published, false);
    assert.equal(captured.evidence.verification.actualSize, reference.expectedSize);
    assert.equal(captured.evidence.verification.actualMd5, reference.expectedMd5);
    assert.equal(captured.evidence.verification.gzip, 'passed');
    assert.equal(captured.evidence.verification.records, 1);
    const reread = await store.read(options);
    assert.equal(reread.authorization, false); assert.equal(reread.published, false);
    const stateBytes = await fs.readFile(options.statePath);
    const before = {};
    for (const key of ['filename', 'candidatePath', 'statePath']) before[key] = identity(await fs.lstat(options[key]));
    const outcome = await runChild(root);
    assert.equal(outcome.code, 'FASTQ_SOURCE_CHANGED'); assert.equal(outcome.authorization, false);
    assert.equal(outcome.published, false); assert.equal(outcome.fifoWrites, 0);
    for (const [key, expected] of [['filename', short], ['candidatePath', bytes]]) {
      assert.deepEqual(await fs.readFile(options[key]), expected);
      assert.deepEqual(identity(await fs.lstat(options[key])), before[key]);
    }
    const retained = await fs.lstat(backup); assert(retained.isFile()); assert(!retained.isSymbolicLink());
    assert.deepEqual(await fs.readFile(backup), stateBytes);
    assert.deepEqual(identity(retained), outcome.backupIdentity, 'backup unchanged since rename');
    // POSIX rename may update ctime; all remaining original sidecar identity fields persist.
    for (const key of ['dev', 'ino', 'size', 'mtimeMs']) assert.equal(retained[key], before.statePath[key]);
    const fifo = await fs.lstat(options.statePath); assert(fifo.isFIFO()); assert.equal(fifo.size, 0);
    assert.deepEqual(identity(fifo), outcome.fifoIdentity);
    assert.deepEqual((await fs.readdir(root)).sort(), ['candidate.gz', 'short.gz', 'state.backup.json', 'state.json']);
    console.log('FASTQ_TAIL_STATE_FIFO_OK: real state pre-open FIFO rejected; source/candidate/retained evidence unchanged; no writer, publication, authorization or network; local POSIX only, not power-loss/hostile-directory proof');
  } finally {
    await checkedRoot(root);
    await fs.rm(root, { recursive: true, force: false });
    await assert.rejects(fs.lstat(root), { code: 'ENOENT' });
    console.log('STATE_FIFO_CLEANUP_OK: validated absolute temp root removed');
  }
}
(async () => {
  if (process.argv[2] === '--child') { assert.equal(process.argv.length, 4); await child(process.argv[3]); }
  else { assert.equal(process.argv.length, 2); await main(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
