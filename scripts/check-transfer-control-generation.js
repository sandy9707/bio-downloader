'use strict';
// Execute the real IPC handler bodies with deterministic deferred OS control.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const begin = source.indexOf('// Confirm the operating-system pause/resume');
const end = source.indexOf('const manualMd5 =', begin);
assert(begin >= 0 && end > begin);
async function check(action, replace) {
  const handlers = new Map(), processes = new Map(), senders = new Map(), paused = new Set();
  const cancelled = new Set();
  if (replace === 'already-cancelled') cancelled.add(17);
  let controls = 0;
  const events = []; const oldProc = { killed: false }, newProc = { killed: false };
  const oldSender = event => events.push({ generation: 'old', event });
  const newSender = event => events.push({ generation: 'new', event });
  processes.set(17, oldProc); senders.set(17, oldSender);
  if (action === 'resume') paused.add(17);
  let entered;
  const controlling = new Promise(resolve => { entered = resolve; });
  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  vm.runInNewContext(source.slice(begin, end), {
    require(name) { assert.equal(name, './src/main/process-control'); return { controlProcess: () => { controls++; entered(); return deferred; } }; },
    // This VM proves original task-generation races, not installed owner policy.
    captureControlAuthorization: async () => null, assertControlAuthorization() {},
    console, ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    cancelledFiles: cancelled, activeNativeTransfers: new Map(), activeIntegrityChecks: new Map(),
    activeAxelProcesses: processes, transferStatusSenders: senders, pausedAxelFiles: paused
  });
  const pending = handlers.get(action + '-download')({}, 17);
  if (replace !== 'already-cancelled') await controlling; // reach the original OS fence, independent of admission microtasks
  if (replace === 'both' || replace === 'process') processes.set(17, newProc);
  if (replace === 'both' || replace === 'sender') senders.set(17, newSender);
  if (replace === 'finished') { processes.delete(17); senders.delete(17); }
  if (replace === 'cancelled') cancelled.add(17);
  const before = paused.has(17);
  release(true);
  const result = await pending;
  if (replace === 'already-cancelled') assert.equal(controls, 0, action + ': already cancelled task must not invoke OS control');
  if (replace) {
    assert.equal(result.success, false, action + ': old control must not acknowledge new generation');
    assert.equal(paused.has(17), before, action + ': old control must not change new pause state');
    assert.equal(events.length, 0, action + ': old control must not emit to either sender');
  } else {
    assert.equal(result.success, true); assert.equal(events.length, 1);
    assert.equal(events[0].generation, 'old'); assert.equal(paused.has(17), action === 'pause');
  }
}
(async () => {
  for (const action of ['pause', 'resume']) for (const replace of [false, 'both', 'process', 'sender', 'finished', 'cancelled', 'already-cancelled']) await check(action, replace);
  console.log('TRANSFER_CONTROL_GENERATION_OK: deferred pause/resume cannot mutate a reused task ID; current generation still works (VM, no OS/network)');
})().catch(error => { console.error(error); process.exitCode = 1; });
