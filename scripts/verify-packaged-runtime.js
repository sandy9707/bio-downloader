'use strict';

// electron-builder afterPack: check the shipped app without inheriting host dependencies.
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const asar = require('@electron/asar');

module.exports = function verifyPackagedRuntime(context) {
  const resources = context.electronPlatformName === 'darwin'
    ? join(context.appOutDir, context.packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
    : join(context.appOutDir, 'resources');
  const root = fs.mkdtempSync(join(tmpdir(), 'biodl-release-check-'));
  try {
    asar.extractAll(join(resources, 'app.asar'), root);
    if (context.electronPlatformName === 'win32') {
      const aria = join(root, 'src', 'bin', 'win32', 'aria2c.exe');
      const axel = join(resources, 'bin', 'win32', 'axel.exe');
      for (const engine of [aria, axel]) {
        if (!fs.existsSync(engine)) throw new Error(`Missing packaged download engine: ${engine}`);
        if (process.platform === 'win32') {
          const env = engine === aria ? { ...process.env, OPENSSL_MODULES: join(root, 'src', 'bin', 'win32') } : process.env;
          execFileSync(engine, ['--version'], { env, timeout: 15000, stdio: 'pipe' });
        }
      }
    }
    const program = `const {createRequire} = require('node:module');
      const load = createRequire(require('node:path').resolve('main.js'));
      load('axios'); load('./src/main/lite-identity-runtime'); load('./src/main/native-transfer/curl-range');`;
    execFileSync(process.execPath, ['--no-global-search-paths', '-e', program], {
      cwd: root, env: { ...process.env, NODE_PATH: '' }, stdio: 'inherit'
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
