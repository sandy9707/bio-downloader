'use strict';
const assert = require('assert/strict'), path = require('path'), { spawnSync } = require('child_process');
const result = spawnSync(process.execPath, [path.join(__dirname, 'check-source-lane-app.js')], {
  env: { ...process.env, BIODL_TEST_COOLDOWN_WRITE_FAILURE: '1' }, encoding: 'utf8', timeout: 30000
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
assert.ifError(result.error);
assert.equal(result.signal, null, 'fault fixture must exit naturally');
assert.equal(result.status, 0, 'fault fixture must preserve full failed outcome and logs');
assert.match(result.stdout, /CNCB_WRITE_FAILURE_OK/);
console.log('CNCB_WRITE_FAILURE_DEFAULT_OK: isolated child naturally passed disk failure diagnostics assertions.');
