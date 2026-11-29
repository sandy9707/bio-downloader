'use strict';
// Network-free entry rejection across native, integrity and queued paths.
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const begin = source.indexOf('// Confirm the operating-system pause/resume');
const end = source.indexOf('const manualMd5 =', begin);
assert(begin >= 0 && end > begin);
(async () => {
  for (const kind of ['native', 'integrity', 'queued']) for (const action of ['pause', 'resume']) {
    const handlers = new Map(), native = new Map(), integrity = new Map(), paused = new Set([31]);
    let calls = 0;
    const invoked = () => { calls++; return true; };
    if (kind === 'native') native.set(31, { pause: invoked, resume: invoked });
    if (kind === 'integrity') integrity.set(31, { wake: invoked });
    vm.runInNewContext(source.slice(begin, end), {
      // Default-uninstalled fixture; owner authorization is tested in real main.
      captureControlAuthorization: async () => null, assertControlAuthorization() {},
      console, require(name) { assert.equal(name, './src/main/process-control'); return { controlProcess: invoked }; },
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
      cancelledFiles: new Set([31]), activeNativeTransfers: native, activeIntegrityChecks: integrity,
      activeAxelProcesses: new Map(), pausedAxelFiles: paused, transferStatusSenders: new Map([[31, invoked]])
    });
    const result = await handlers.get(action + '-download')({}, 31);
    assert.equal(result.success, false, `${kind}/${action}: reject cancelled entry`);
    assert.equal(calls, 0, `${kind}/${action}: do not control, wake or emit`);
    assert.equal(paused.has(31), true, `${kind}/${action}: preserve pending cancellation state`);
  }
  console.log('CANCELLED_CONTROL_ENTRY_OK: native/integrity/queued pause and resume reject without control, wake or state mutation (VM)');
})().catch(error => { console.error(error); process.exitCode = 1; });
