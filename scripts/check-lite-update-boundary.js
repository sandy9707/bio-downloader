'use strict';
// Execute only the real start-download preflight, with no filesystem/network globals.
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const begin = source.indexOf("ipcMain.handle('start-download'");
const end = source.indexOf("  if (typeof targetDir", begin);
assert(begin >= 0 && end > begin);
assert.equal((source.match(/file\.isUpdate/g) || []).length, 1, 'only explicit preflight rejection may retain update task semantics');
let handler;
vm.runInNewContext(source.slice(begin, end) + '\n});', { ipcMain: { handle(name, fn) { assert.equal(name, 'start-download'); handler = fn; } } });
(async () => {
  for (const isUpdate of [true, 'true', 1]) {
    await assert.rejects(handler({}, { files: [{ name: 'update.bin', url: 'https://example.invalid/update', isUpdate }], targetDir: '/must-not-create' }), /Lite.*更新/);
  }
  // Ordinary files still pass this validation without accessing disk or network.
  await handler({}, { files: [{ name: 'data.bin', url: 'https://example.invalid/data', originalIndex: 1 }], targetDir: '/unused' });
  console.log('LITE_UPDATE_BOUNDARY_OK: update payload rejected before filesystem, ownership or network (real preflight VM)');
})().catch(error => { console.error(error); process.exitCode = 1; });
