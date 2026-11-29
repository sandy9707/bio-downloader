'use strict';
const path = require('path');
const os = require('os');

// Resolve identity before main.js opens settings, history, logs or a CLI bridge.
// Never discover or migrate the Pro profile implicitly.
const APP_NAME = 'bio-downloader-lite';
function headlessProfile(env = process.env, home = os.homedir()) {
  return path.resolve(env.BIODL_LITE_DATA_DIR || path.join(home, '.bio-downloader-lite'));
}
function desktopProfile(env = process.env, platform = process.platform, home = os.homedir()) {
  const override = env.BIODL_LITE_DATA_DIR;
  if (override) return path.resolve(override);
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), APP_NAME);
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_NAME);
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), APP_NAME);
}
function configureDesktop(app, env = process.env) {
  app.setName(APP_NAME);
  const directory = desktopProfile(env);
  require('fs').mkdirSync(directory, { recursive: true });
  app.setPath('userData', directory);
  return directory;
}
module.exports = { APP_NAME, headlessProfile, desktopProfile, configureDesktop };
