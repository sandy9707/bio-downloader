'use strict';
// Static-only contract: never require main.js or start Electron/downloads.
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
new vm.Script(source, { filename: 'main.js' });
for (const forbidden of [
  'clashProcess', 'stopClash', 'startClash', 'mihomo', 'BACKEND_BASE_URL',
  'loadEnv', 'hotUpdater', 'applyHotPatch', 'registerApiHandlers',
  'extractionWindow', 'setupExtractionBrowser', 'setExtractionProxy',
  'nativeReceiptKey', 'acknowledgeNativeDownload', '/api/user/consume',
  '/api/desktop-control/', 'desktop-control-state.json', 'webviewTag',
  'rejectUnauthorized', 'NODE_TLS_REJECT_UNAUTHORIZED'
]) assert(!source.includes(forbidden), 'Forbidden production dependency: ' + forbidden);
for (const channel of ['clash-start', 'clash-stop', 'clash-status', 'clash-optimize',
  'check-for-updates', 'apply-hot-patch', 'linux-self-update', 'download-app-update',
  'upload-log-content', 'open-extraction', 'get-backend-url']) {
  assert(!source.includes("ipcMain.handle('" + channel + "'"), 'Removed IPC remains: ' + channel);
}
for (const channel of ['get-transfers-history', 'save-transfers-history', 'select-directory',
  'get-settings', 'save-settings', 'start-download', 'cancel-download',
  'pause-download', 'resume-download', 'verify-transfer-md5', 'parse-curl', 'download-curl',
  'speedtest-network', 'speedtest-downloader', 'get-logs-list', 'read-log-content']) {
  assert(source.includes("ipcMain.handle('" + channel + "'"), 'Required IPC missing: ' + channel);
}
for (const contract of ["ipcMain.on('flush-transfers-history'", 'liteProfile.configureDesktop(app)',
  'liteProfile.headlessProfile()', 'desktopCommand.startDesktopCommand',
  "role: 'copy'", "role: 'paste'", "send('menu-add-link')", 'startNativeDownload',
  'downloadFiles.claimFile', 'downloadFiles.preserveForRedownload', 'downloadFiles.persistVerification',
  'createBioTransferGuard', 'await checkIntegrity()', 'if (releaseFile) releaseFile()',
  'activeIntegrityChecks', 'cancel-all-downloads-signal', 'const engineSettings = getSettings()', 'resolveDownloadPlan(file, engineSettings, savePath',
  "require('axios').create({ proxy: false })", "file.networkMode = 'direct'"])
  assert(source.includes(contract), 'Retained architecture contract missing: ' + contract);
const environmentFunction = source.slice(source.indexOf('function directEnvironment'), source.indexOf("const cheerio"));
const directEnvironment = vm.runInNewContext('(' + environmentFunction.trim() + ')');
const cleaned = directEnvironment({ HTTP_PROXY: 'secret', https_proxy: 'secret', FTP_PROXY: 'secret', all_proxy: 'secret', No_PrOxY: 'secret', PATH: '/safe' });
assert.equal(Object.keys(cleaned).join(','), 'PATH');
assert.equal(cleaned.PATH, '/safe');
assert(source.indexOf('liteProfile.configureDesktop(app)') < source.indexOf('const TRANSFERS_FILE'));
assert(!/setInterval\([\s\S]*desktop-control/.test(source));
// Execute only the local plugin IPC body: all install buttons must stay offline.
const pluginStart = source.indexOf("ipcMain.handle('plugin-install'");
const pluginEnd = source.indexOf("ipcMain.handle('plugin-set-path'", pluginStart);
assert(pluginStart >= 0 && pluginEnd > pluginStart);
const handlers = new Map(), pluginCalls = [];
vm.runInNewContext(source.slice(pluginStart, pluginEnd), {
  ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
  require(name) { assert.equal(name, 'ssh2'); pluginCalls.push('local-ssh'); return {}; },
  saveSettings(settings) { assert.equal(settings.sshPluginEnabled, true); pluginCalls.push('settings'); },
  inspectTool(id) { pluginCalls.push('inspect-' + id); return { usable: true, path: '/fixture/' + id }; },
  ensureBinaries() { pluginCalls.push('local-binaries'); },
  ensureAria2Plugin() { throw Error('usable aria2 must not be installed again'); }
});
(async () => {
  for (const pluginId of ['ssh', 'curl', 'axel', 'aria2']) {
    const result = await handlers.get('plugin-install')({}, { pluginId });
    assert.equal(result.success, true);
  }
  await assert.rejects(handlers.get('plugin-install')({}, { pluginId: 'mihomo' }), /未知/);
  assert.deepEqual(pluginCalls, ['local-ssh', 'settings', 'inspect-curl', 'local-binaries', 'inspect-axel', 'inspect-aria2']);
  console.log('Lite main static and isolated local-plugin contracts passed (no app/network execution).');
})().catch(error => { console.error(error); process.exitCode = 1; });
