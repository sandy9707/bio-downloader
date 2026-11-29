'use strict';
const assert = require('assert');
const path = require('path');
const { headlessProfile, desktopProfile } = require('../src/main/lite-profile');
const home = path.resolve('/test-home');
assert.strictEqual(headlessProfile({}, home), path.join(home, '.bio-downloader-lite'));
assert.strictEqual(desktopProfile({}, 'darwin', home), path.join(home, 'Library', 'Application Support', 'bio-downloader-lite'));
assert.strictEqual(desktopProfile({ APPDATA: '/roaming' }, 'win32', home), '/roaming/bio-downloader-lite');
assert.strictEqual(desktopProfile({}, 'linux', home), path.join(home, '.config', 'bio-downloader-lite'));
assert.strictEqual(desktopProfile({ XDG_CONFIG_HOME: '/xdg' }, 'linux', home), '/xdg/bio-downloader-lite');
for (const resolve of [headlessProfile, desktopProfile]) {
  assert.strictEqual(resolve({ BIODL_LITE_DATA_DIR: '/lite-test', BIODL_DATA_DIR: '/legacy-test' }), '/lite-test');
  assert.strictEqual(resolve({ BIODL_DATA_DIR: '/pro-must-not-open' }), resolve({}), 'generic Pro override must be ignored');
}
assert.strictEqual(desktopProfile({ BIODL_DESKTOP_DATA_DIR: '/pro-must-not-open' }), desktopProfile({}), 'generic desktop override must be ignored');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
assert.strictEqual(pkg.name, 'bio-downloader-lite');
assert.strictEqual(lock.name, pkg.name);
assert.strictEqual(lock.packages[''].name, pkg.name);
assert.strictEqual(pkg.build.appId, 'com.biodl.downloader.lite');
const fs = require('fs'), vm = require('vm');
for (const platform of ['darwin', 'linux', 'win32']) {
  const calls = [], module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main/lite-profile.js'), 'utf8'), {
    module, process: { platform, env: {} }, require(name) {
      if (name === 'path') return path;
      if (name === 'os') return { homedir: () => home };
      if (name === 'fs') return { mkdirSync: (directory, options) => { assert.equal(options.recursive, true); calls.push(['mkdir', directory]); } };
      throw Error('Unexpected profile dependency: ' + name);
    }
  });
  const fakeApp = { setName: value => calls.push(['name', value]), setPath: (key, value) => calls.push([key, value]) };
  const expected = desktopProfile({}, platform, home);
  const result = module.exports.configureDesktop(fakeApp, { BIODL_DATA_DIR: '/pro-must-not-open', BIODL_DESKTOP_DATA_DIR: '/pro-must-not-open' });
  assert.equal(result, expected);
  assert.deepEqual(calls, [['name', 'bio-downloader-lite'], ['mkdir', expected], ['userData', expected]]);
}
console.log('Lite profile identity checks passed (pure paths and isolated desktop initialization; no real application or filesystem access).');
