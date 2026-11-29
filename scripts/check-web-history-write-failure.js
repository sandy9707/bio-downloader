'use strict';
const assert = require('assert/strict'), path = require('path'), { spawnSync } = require('child_process');
const result = spawnSync(process.execPath, [path.join(__dirname, 'check-web-detached-download.js')], {
  env: { ...process.env, BIODL_TEST_HISTORY_WRITE_FAILURE: '1' }, encoding: 'utf8', timeout: 15000
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
assert.ifError(result.error); assert.equal(result.signal, null); assert.equal(result.status, 0);
assert.match(result.stdout, /WEB_HISTORY_WRITE_FAILURE_OK/);
assert(!result.stdout.includes('WEB_DETACHED_DURABLE_RESULT_OK'), 'failed persistence must not print durable-success marker');
console.log('WEB_HISTORY_WRITE_FAILURE_DEFAULT_OK: original download success survives history failure; natural child exit.');
