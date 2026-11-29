'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '..'), temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-wrapper-'));
try {
  const mac = path.join(temp, 'App With Spaces.app', 'Contents', 'MacOS'); fs.mkdirSync(mac, { recursive: true });
  const wrapper = path.join(mac, 'biodl'); fs.copyFileSync(path.join(root, 'packages/cli/biodl-mac'), wrapper);
  const executable = path.join(mac, 'BioDownloader Lite');
  fs.writeFileSync(executable, '#!' + process.execPath + '\nprocess.stdout.write(JSON.stringify({argv:process.argv.slice(2),node:process.env.ELECTRON_RUN_AS_NODE,headless:process.env.BIODL_HEADLESS,data:process.env.BIODL_DATA_DIR,lite:process.env.BIODL_LITE_DATA_DIR}));\n'); fs.chmodSync(executable, 0o755);
  for (const custom of [false, true]) {
    const env = { ...process.env }; delete env.BIODL_DATA_DIR; delete env.BIODL_LITE_DATA_DIR;
    if (custom) { env.BIODL_DATA_DIR = '/custom data'; env.BIODL_LITE_DATA_DIR = '/custom lite'; }
    const result = spawnSync('/bin/sh', [wrapper, 'get', 'links', 'argument with spaces', '--engine', 'native'], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const actual = JSON.parse(result.stdout);
    assert.deepEqual(actual.argv, [mac + '/../Resources/app.asar/packages/cli/bin.js', 'get', 'links', 'argument with spaces', '--engine', 'native']);
    assert.equal(actual.node, '1'); assert.equal(actual.headless, '1');
    assert.equal(actual.data, custom ? '/custom data' : undefined); assert.equal(actual.lite, custom ? '/custom lite' : undefined);
  }
  const windows = fs.readFileSync(path.join(root, 'biodl.cmd'), 'utf8');
  assert(windows.includes('"%~dp0BioDownloader Lite.exe"')); assert(!windows.includes('bio-downloader-cli'));
  assert(!windows.includes('set "BIODL_DATA_DIR='), 'profile defaults belong to lite-profile');
  console.log('LITE_WRAPPERS_OK: Mac simulated install with spaces/argv/env, Windows static filename/profile contract.');
} finally {
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-wrapper-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
