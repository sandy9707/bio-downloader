// A fresh Lite installation can start without a notice modal or stored choice.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
for (const name of ['index.html','renderer.js','main.js','preload.js','packages/web/index.html','packages/web/web-bridge.js','packages/cli/server.js','packages/cli/bin.js']) {
  const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
  assert.doesNotMatch(source, /campusNotice|campus-notice|BioUsageNotice|set-usage-choice|ensureTransferConnection|使用声明|使用须知|command\('consent'\)/, name);
}
console.log('LITE_NOTICE_REMOVAL_OK');
