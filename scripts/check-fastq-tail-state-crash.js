'use strict';
// Synthetic local fixtures only. Real independent processes and SIGKILL, NOT
// power loss. Only this test patches fs/promises handles; store.capture/read are
// always the real implementation. No network, repair, publication or production.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { fork } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const PHASES = ['before-write', 'partial-write', 'write-before-sync', 'file-sync-before-dir-sync', 'dir-sync-before-return'];
const CHILD_MS = 5000, SUITE_MS = 60000;
const NODE_PATH = '/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/node_modules';
function fixtureBytes() { return zlib.gzipSync(Buffer.from('@read\nACGT\n+\n!!!!\n')); }
function trustedReference() {
  // Independently reconstructed from this test's trusted fixture definition,
  // never obtained from the interrupted capture, sidecar or candidate file.
  const bytes = fixtureBytes();
  return { expectedSize: bytes.length, expectedMd5: crypto.createHash('md5').update(bytes).digest('hex') };
}
function optionsFor(directory) {
  return { filename: path.join(directory, 'short.gz'), candidatePath: path.join(directory, 'candidate.gz'),
    statePath: path.join(directory, 'state.json'), reference: trustedReference(), maxDurationMs: 3000 };
}
function errorRecord(error) {
  return { code: error.code || 'UNEXPECTED', message: error.message, tailCandidateState: error.tailCandidateState };
}
async function send(message) {
  if (!process.send) throw Error('child requires IPC');
  await new Promise((resolve, reject) => process.send(message, error => error ? reject(error) : resolve()));
}
async function childMain(mode, directory, phase) {
  assert(PHASES.includes(phase));
  assert.equal(path.basename(directory), phase);
  assert(path.basename(path.dirname(directory)).startsWith('biodl-tail-crash-'));
  const options = optionsFor(directory), originalOpen = fs.open;
  const trace = { writes: [], fileSyncs: 0, dirSyncs: 0, md5StreamBytes: 0, md5StreamEnded: false,
    sequentialBytes: 0, sequentialEof: false, verificationAtSync: [] };
  const barrier = async () => {
    // A pending Promise alone does not keep Node alive. Reference the IPC
    // channel BEFORE notifying parent, preventing natural-exit lock cleanup.
    process.on('message', () => {});
    process.channel.ref();
    await send({ type: 'barrier', phase, trace });
    // IPC keeps this child alive. There is deliberately no release message:
    // the parent must observe this barrier then perform an actual SIGKILL.
    await new Promise(() => {});
  };
  fs.open = async function (filename, flags, ...args) {
    const handle = await originalOpen.call(fs, filename, flags, ...args);
    if (filename === options.candidatePath && mode === 'read') {
      const read = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (readArgs[3] === null) {
          trace.sequentialBytes += result.bytesRead;
          if (!result.bytesRead) trace.sequentialEof = true;
        }
        return result;
      };
      const create = handle.createReadStream.bind(handle);
      handle.createReadStream = (...streamArgs) => {
        const stream = create(...streamArgs), emit = stream.emit;
        // Observe real stream data without installing a flowing data listener.
        stream.emit = function (event, ...eventArgs) {
          if (event === 'data') trace.md5StreamBytes += eventArgs[0].length;
          if (event === 'end') trace.md5StreamEnded = true;
          return emit.call(this, event, ...eventArgs);
        };
        return stream;
      };
    }
    if (filename === options.statePath) {
      if (mode === 'capture' && (flags & constants.O_WRONLY)) {
        const write = handle.write.bind(handle);
        handle.write = async (data, offset, length, position) => {
          if (phase === 'before-write') await barrier();
          // A real short syscall, not a forged write result or simulated capture.
          const count = phase === 'partial-write' ? Math.min(17, length - 1) : length;
          assert(count > 0);
          const result = await write(data, offset, count, position);
          trace.writes.push({ requested: length, bytesWritten: result.bytesWritten, position });
          if (phase === 'partial-write' || phase === 'write-before-sync') await barrier();
          return result;
        };
      }
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        trace.verificationAtSync.push({ md5StreamBytes: trace.md5StreamBytes,
          md5StreamEnded: trace.md5StreamEnded, sequentialBytes: trace.sequentialBytes,
          sequentialEof: trace.sequentialEof });
        await sync(); trace.fileSyncs++;
      };
    }
    if (filename === directory && (flags & constants.O_DIRECTORY)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (mode === 'capture' && phase === 'file-sync-before-dir-sync') await barrier();
        await sync(); trace.dirSyncs++;
        if (mode === 'capture' && phase === 'dir-sync-before-return') await barrier();
      };
    }
    return handle;
  };
  try {
    const { store } = require('../src/main/fastq-tail-candidate-state');
    try {
      const result = await store[mode === 'recapture' ? 'capture' : mode](options);
      await send({ type: 'result', ok: true, result, trace });
    } catch (error) { await send({ type: 'result', ok: false, error: errorRecord(error), trace }); }
  } finally { fs.open = originalOpen; }
}
async function parentMain() {
  assert.notEqual(process.platform, 'win32', 'POSIX SIGKILL and directory fsync required');
  for (const flag of ['O_NOFOLLOW', 'O_NONBLOCK', 'O_DIRECTORY']) assert(constants[flag], `${flag} required`);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-tail-crash-'));
  const realRoot = await fs.realpath(root), rootStat = await fs.lstat(realRoot);
  const tempParent = await fs.realpath(os.tmpdir());
  assert.equal(path.dirname(realRoot), tempParent);
  assert(path.basename(realRoot).startsWith('biodl-tail-crash-'));
  const children = new Set(), exits = [], results = [];
  let expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    for (const entry of children) entry.child.kill('SIGKILL');
  }, SUITE_MS);
  async function runChild(mode, directory, phase, killAtBarrier = false) {
    assert(!expired, 'suite deadline exceeded');
    const child = fork(__filename, ['--child', mode, directory, phase], {
      env: { ...process.env, NODE_PATH }, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    const entry = { child, closed: null }; children.add(entry);
    let output = '', message, barrierMessage, failure, timedOut = false, killed = false;
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-8192); });
    child.stderr.on('data', chunk => { output = (output + chunk).slice(-8192); });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, CHILD_MS);
    child.on('error', error => { failure = error; });
    child.on('message', value => {
      if (value.type === 'barrier') {
        if (!killAtBarrier || barrierMessage || message || value.phase !== phase) {
          failure = Error('unexpected/duplicate barrier'); child.kill('SIGKILL'); return;
        }
        barrierMessage = value;
        if (child.exitCode !== null || child.signalCode !== null) {
          failure = Error('capture exited before parent SIGKILL'); return;
        }
        killed = child.kill('SIGKILL');
      } else if (value.type === 'result') {
        if (message) failure = Error('duplicate result');
        message = value;
      } else { failure = Error('unexpected IPC'); child.kill('SIGKILL'); }
    });
    entry.closed = new Promise(resolve => child.once('close', (code, signal) => {
      clearTimeout(timer); children.delete(entry);
      const exit = { mode, phase, pid: child.pid, code, signal, timedOut };
      exits.push(exit); console.log('CHILD_EXIT ' + JSON.stringify(exit));
      resolve({ code, signal });
    }));
    const exit = await entry.closed;
    if (failure) throw failure;
    assert(!timedOut, `child ${mode}/${phase} exceeded ${CHILD_MS}ms: ${output}`);
    assert(!expired, 'suite exceeded 60000ms');
    if (killAtBarrier) {
      assert(killed && barrierMessage, 'capture never reached expected barrier');
      assert.equal(exit.signal, 'SIGKILL'); assert.equal(exit.code, null);
      assert.equal(message, undefined, 'interrupted capture must not return any result/receipt');
      return barrierMessage;
    }
    assert.equal(exit.signal, null, output); assert.equal(exit.code, 0, output);
    assert(message, `missing child result: ${output}`);
    return message;
  }
  const bytes = fixtureBytes();
  async function preserve(options, stateBytes, stateIdentity) {
    assert.deepEqual(await fs.readFile(options.filename), bytes.subarray(0, bytes.length - 5));
    assert.deepEqual(await fs.readFile(options.candidatePath), bytes);
    if (stateBytes !== undefined) {
      assert.deepEqual(await fs.readFile(options.statePath), stateBytes);
      const current = await fs.lstat(options.statePath);
      for (const key of ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs']) assert.equal(current[key], stateIdentity[key]);
    }
    assert.deepEqual((await fs.readdir(path.dirname(options.filename))).sort(),
      ['candidate.gz', 'short.gz', 'state.json', ...(await exists(options.filename + '.lock') ? ['short.gz.lock'] : [])].sort());
  }
  async function exists(filename) {
    try { await fs.lstat(filename); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  function denied(message, code) {
    assert.equal(message.ok, false); assert.equal(message.error.code, code);
    assert.equal(message.error.tailCandidateState?.published, false);
    assert.equal(message.error.tailCandidateState?.authorization, false);
  }
  try {
    for (const phase of PHASES) {
      const directory = path.join(realRoot, phase); await fs.mkdir(directory);
      const options = optionsFor(directory);
      await fs.writeFile(options.filename, bytes.subarray(0, bytes.length - 5));
      await fs.writeFile(options.candidatePath, bytes);
      const barrier = await runChild('capture', directory, phase, true);
      const wire = await fs.readFile(options.statePath), stateIdentity = await fs.lstat(options.statePath);
      if (phase === 'before-write') {
        assert.equal(wire.length, 0); assert.equal(barrier.trace.writes.length, 0);
      } else if (phase === 'partial-write') {
        assert.equal(wire.length, 17); assert.throws(() => JSON.parse(wire.toString()));
        assert.equal(barrier.trace.writes[0].bytesWritten, 17);
      } else {
        const record = JSON.parse(wire.toString());
        assert.equal(record.published, false); assert.equal(record.status, 'candidate-verified-evidence');
        assert.equal(record.reference.expectedMd5, trustedReference().expectedMd5);
      }
      if (['before-write', 'partial-write', 'write-before-sync'].includes(phase)) assert.equal(barrier.trace.fileSyncs, 0);
      if (['file-sync-before-dir-sync', 'dir-sync-before-return'].includes(phase)) assert.equal(barrier.trace.fileSyncs, 2);
      assert.equal(barrier.trace.dirSyncs, phase === 'dir-sync-before-return' ? 1 : 0);
      await preserve(options, wire, stateIdentity);
      // SIGKILL bypasses proper-lockfile's exit cleanup: a fresh lock really
      // blocks a fresh reader. Do not misreport that as JSON rejection/success.
      denied(await runChild('read', directory, phase), 'ELOCKED');
      await preserve(options, wire, stateIdentity);
      const lockPath = options.filename + '.lock', lockStat = await fs.lstat(lockPath);
      assert.equal(path.dirname(lockPath), directory); assert(lockStat.isDirectory() && !lockStat.isSymbolicLink());
      // Real dependency defaults stale=10000ms; 60s exceeds that without sleeping.
      // This changes ONLY the dead child's test lock directory, NOT the clock,
      // proper-lockfile options, state file or original/candidate timestamps.
      const old = new Date(Date.now() - 60000);
      await fs.utimes(lockPath, lockStat.atime, old);
      assert(Date.now() - (await fs.stat(lockPath)).mtimeMs > 10000);
      let recovered;
      try { recovered = await runChild('read', directory, phase); }
      finally {
        // Successful proper-lockfile recovery consumes/removes the expired lock.
        // If it remains (e.g. failed child), restore only this exact old inode.
        if (await exists(lockPath)) {
          const current = await fs.lstat(lockPath);
          if (current.dev === lockStat.dev && current.ino === lockStat.ino)
            await fs.utimes(lockPath, lockStat.atime, lockStat.mtime);
        }
      }
      if (['before-write', 'partial-write'].includes(phase)) {
        denied(recovered, 'TAIL_STATE_INVALID');
        assert.equal(recovered.trace.fileSyncs, 0); assert.equal(recovered.trace.dirSyncs, 0);
      } else {
        assert.equal(recovered.ok, true, JSON.stringify(recovered));
        const { result, trace } = recovered;
        assert.equal(result.status, 'candidate-verified-evidence');
        assert.equal(result.authorization, false); assert.equal(result.published, false);
        assert.equal(result.evidence.verification.actualMd5, trustedReference().expectedMd5);
        assert.equal(result.evidence.verification.gzip, 'passed'); assert.equal(result.evidence.verification.records, 1);
        assert.equal(trace.fileSyncs, 1); assert.equal(trace.dirSyncs, 1);
        assert.equal(trace.md5StreamBytes, bytes.length); assert(trace.md5StreamEnded);
        assert.equal(trace.sequentialBytes, bytes.length); assert(trace.sequentialEof);
        assert.deepEqual(trace.verificationAtSync, [{ md5StreamBytes: bytes.length, md5StreamEnded: true,
          sequentialBytes: bytes.length, sequentialEof: true }]);
      }
      assert.equal(await exists(lockPath), false, 'fresh read must release recovered lock');
      await preserve(options, wire, stateIdentity);
      // Even an empty/truncated state is retained: no automatic replace/delete.
      denied(await runChild('recapture', directory, phase), 'EEXIST');
      await preserve(options, wire, stateIdentity);
      results.push({ phase, capture: 'SIGKILL; no return/receipt', freshRead: 'ELOCKED', expiry: 'simulated by dead-lock mtime only',
        afterExpiry: recovered.ok ? 'fresh full reverify + file/dir fsync; evidence authorization:false' : 'TAIL_STATE_INVALID; retained',
        unchangedOriginalCandidateState: true });
      console.log('PHASE_OK ' + JSON.stringify(results[results.length - 1]));
    }
    assert.equal(exits.length, PHASES.length * 4);
    assert.equal(exits.filter(exit => exit.signal === 'SIGKILL').length, PHASES.length);
    console.log('FASTQ_TAIL_STATE_CRASH_OK ' + JSON.stringify({ phases: results.length, childExits: exits.length,
      realSigkills: 5, childTimeoutMs: CHILD_MS, suiteTimeoutMs: SUITE_MS, platform: process.platform,
      evidenceOnly: true, powerLossTested: false, lockExpirySimulated: true,
      limitations: 'Host POSIX only; no power loss/reboot/cache eviction, Windows, other filesystems, adversarial races, syscall EIO/ENOSPC, torn-sector/storage-controller guarantees. Partial-write tests one 17-byte prefix. Read durability is newly established, never a pre-crash capture durable receipt.' }));
  } finally {
    clearTimeout(deadline);
    const live = [...children];
    for (const entry of live) entry.child.kill('SIGKILL');
    await Promise.all(live.map(entry => entry.closed));
    assert.equal(children.size, 0);
    // Exact root + inode + realpath verification immediately before test cleanup.
    assert.equal(await fs.realpath(root), realRoot); assert.equal(path.dirname(realRoot), tempParent);
    assert(path.basename(realRoot).startsWith('biodl-tail-crash-'));
    const current = await fs.lstat(realRoot);
    assert(current.isDirectory() && !current.isSymbolicLink());
    assert.equal(current.dev, rootStat.dev); assert.equal(current.ino, rootStat.ino);
    console.log('CLEANUP_ROOT_VERIFIED ' + realRoot);
    await fs.rm(realRoot, { recursive: true, force: false });
    console.log('CLEANUP_OK all children reaped; exact synthetic root removed');
  }
}
if (process.argv[2] === '--child') {
  childMain(...process.argv.slice(3)).then(() => { process.disconnect(); }, async error => {
    console.error(error); process.exitCode = 1; if (process.connected) process.disconnect();
  });
} else {
  parentMain().catch(error => { console.error(error); process.exitCode = 1; });
}
