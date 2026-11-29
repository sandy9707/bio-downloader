'use strict';
// Offline real-process race: only the verbatim main history shim gains an await
// barrier after its existing precheck. Store locks/policy/CAS/I/O are unmodified.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { fork } = require('node:child_process');
const { createRequire } = require('node:module');
const { createTransfersStore } = require('../src/main/transfers-store');
const mainPath = path.resolve(__dirname, '../main.js');
const evidence = { schema: 1, sidecar: { digest: 'trusted-other-process' } };
const trustedRow = { originalIndex: 211, status: 'failed', name: 'host.bin', verification: { reason: 'host-only', tailEvidence: evidence } };
function send(message) { return new Promise((resolve, reject) => process.send(message, error => error ? reject(error) : resolve())); }
if (process.argv[2] === '--host') {
  try {
    const store = createTransfersStore(process.argv[3]);
    store.save({ active: [], failed: process.argv[4] === 'evidence' ? [trustedRow] : [{ name: 'host-ordinary', status: 'paused' }] });
    send({ committed: true }).then(() => process.disconnect());
  } catch (error) { console.error(error); process.exitCode = 1; process.disconnect(); }
} else if (process.argv[2] === '--client') {
  (async () => {
    const file = process.argv[3], mode = process.argv[4], withCas = process.argv[5] === 'cas';
    const source = fs.readFileSync(mainPath, 'utf8');
    const begin = source.indexOf('const TRANSFERS_FILE ='), end = source.indexOf('// ==========================================\n// 【文件路径管理】', begin);
    assert(begin >= 0 && end > begin);
    let block = source.slice(begin, end);
    // Desktop ownership added a block; keep the barrier after the same policy
    // precheck and before either desktop or headless history commit branch.
    const boundary = '  if (!transferLiveView) {';
    assert.equal(block.split(boundary).length, 2, 'unique precheck barrier boundary');
    block = block.replace('function saveTransfersData(data) {', 'async function saveTransfersData(data) {')
      .replace(boundary, '  await barrier(current);\n' + boundary);
    const handlers = {};
    const context = vm.createContext({ require: createRequire(mainPath), path, isElectron: mode === 'electron', app: { getPath: () => path.dirname(file) }, ipcMain: { handle: (name, fn) => { handlers[name] = fn; }, on() {} },
      barrier: async current => {
        assert.equal(current.failed.length, 0, 'client pre-read must precede host commit');
        await new Promise((resolve, reject) => {
          process.once('message', message => message === 'resume' ? resolve() : reject(Error('invalid barrier release')));
          process.send({ prechecked: true, revision: current.revision });
        });
      }
    });
    vm.runInContext(block, context, { filename: mainPath + ':race-history-shim', timeout: 1000 });
    const input = { active: [{ name: 'stale-client', status: 'paused' }], failed: [] };
    if (withCas) input.expectedRevision = createTransfersStore(file).read().revision;
    try { await handlers['save-transfers-history']({}, input); await send({ saved: true }); }
    catch (error) { await send({ saved: false, code: error.code }); }
  })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => process.disconnect());
} else {
  (async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-evidence-race-')), children = [];
    function start(args) {
      const child = fork(__filename, args, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }); children.push(child);
      const messages = [], waiters = []; let stderr = '', exited = false;
      child.stderr.on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      const done = new Promise((resolve, reject) => {
        child.on('message', message => { messages.push(message); for (const wake of waiters.splice(0)) wake(); });
        child.once('error', reject);
        child.once('exit', (code, signal) => { exited = true; clearTimeout(timer); for (const wake of waiters.splice(0)) wake(); code === 0 && !signal ? resolve({ code, signal }) : reject(Error(`child exit ${code}/${signal}: ${stderr}`)); });
      });
      done.catch(() => {}); // Keep early child failures handled until awaited below.
      return { child, done, async message(predicate) {
        while (true) {
          const message = messages.find(predicate); if (message) return message;
          if (exited) { await done; throw Error('child exited before expected IPC barrier'); }
          await new Promise(resolve => waiters.push(resolve));
        }
      } };
    }
    try {
      for (const mode of ['electron', 'headless']) for (const scenario of ['evidence-no-cas', 'evidence-cas', 'ordinary-cas']) {
        // Legacy Electron history IPC intentionally does not forward revision;
        // ordinary CAS is covered through headless IPC and the store race suite.
        if (mode === 'electron' && scenario === 'ordinary-cas') continue;
        const directory = path.join(root, mode + '-' + scenario), file = path.join(directory, 'transfers.json'), store = createTransfersStore(file);
        const baseline = store.save({ active: [{ name: 'old-client' }], failed: [] });
        const client = start(['--client', file, mode, scenario === 'evidence-no-cas' ? 'no-cas' : 'cas']);
        const prechecked = await client.message(message => message.prechecked);
        assert.equal(prechecked.revision, baseline.revision);
        const host = start(['--host', file, scenario === 'ordinary-cas' ? 'ordinary' : 'evidence']);
        await host.message(message => message.committed); await host.done; // Commit AND real lock release/exit before client save.
        const bytes = fs.readFileSync(file), backup = fs.readFileSync(file + '.bak');
        assert(!fs.existsSync(file + '.lock'));
        client.child.send('resume');
        const result = await client.message(message => Object.hasOwn(message, 'saved')); await client.done;
        assert.equal(result.saved, false, mode + '/' + scenario + ' stale save accepted');
        assert.equal(result.code, scenario === 'ordinary-cas' ? 'TRANSFER_HISTORY_CONFLICT' : 'TRANSFER_EVIDENCE_PROTECTED');
        assert.deepEqual(fs.readFileSync(file), bytes, 'host evidence/status/revision bytes must not change');
        assert.deepEqual(fs.readFileSync(file + '.bak'), backup, 'rejection must not rotate backup');
        assert(!fs.existsSync(file + '.lock')); assert(!fs.existsSync(file + '.tmp'));
        if (scenario !== 'ordinary-cas') assert.deepEqual(store.read().failed[0], trustedRow);
        console.log('PASS ' + mode + '/' + scenario + ': host/client exit0; exact bytes retained; no lock/tmp');
      }
      console.log('TRANSFER_EVIDENCE_RACE_OK: five IPC barrier rounds; no-version Electron policy proof, headless policy, ordinary cross-process CAS; no network/async policy hooks');
    } finally {
      await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(child => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGKILL'); })));
      assert(children.every(child => child.exitCode !== null || child.signalCode !== null), 'all child exits collected');
      const absolute = fs.realpathSync(root); assert.equal(path.dirname(absolute), fs.realpathSync(os.tmpdir())); assert(path.basename(absolute).startsWith('biodl-evidence-race-'));
      fs.rmSync(absolute, { recursive: true, force: true });
      console.log('CLEANUP_OK: all children exited/reaped; isolated temp removed');
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
