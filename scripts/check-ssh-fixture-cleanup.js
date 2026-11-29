'use strict';
// Fault injection through the child module loader; never changes product code.
const assert = require('assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const target = path.join(__dirname, 'check-ssh-tunnel.js');
for (const fault of ['dependency', 'web-started']) {
  const source = `
    const Module = require('module'), fs = require('fs'), assert = require('assert/strict');
    const original = Module._load;
    Module._load = function(id, parent, ...rest) {
      if (${JSON.stringify(fault)} === 'dependency' && id === '../packages/cli/server' && parent.filename === ${JSON.stringify(target)}) throw Error('INJECTED_dependency');
      const loaded = original.call(this, id, parent, ...rest);
      if (${JSON.stringify(fault)} === 'web-started' && id === '../packages/cli/server' && parent.filename === ${JSON.stringify(target)}) {
        const start = loaded.BiodlServer.prototype.start;
        loaded.BiodlServer.prototype.start = async function() { await start.call(this); throw Error('INJECTED_web-started'); };
      }
      return loaded;
    };
    process.on('exit', () => {
      assert(process.env.BIODL_LITE_DATA_DIR, 'fixture did not allocate isolated profile');
      assert(!fs.existsSync(process.env.BIODL_LITE_DATA_DIR), 'fixture profile leaked');
      console.log('FIXTURE_PROFILE_CLEANED');
    });
    require(${JSON.stringify(target)});
  `;
  const result = spawnSync(process.execPath, ['-e', source], { env: process.env, encoding: 'utf8', timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null, 'fixture must exit without being killed');
  assert.equal(result.status, 1, 'injected failure must not be reported as success');
  assert.match(result.stderr, new RegExp('INJECTED_' + fault));
  assert.match(result.stdout, /FIXTURE_PROFILE_CLEANED/);
}
console.log('SSH_FIXTURE_CLEANUP_OK: dependency failure and post-Web-start failure exit naturally, profiles removed.');
