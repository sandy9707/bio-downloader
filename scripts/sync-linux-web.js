const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..');
function webIndex() {
  return fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/\r\n/g, '\n')
    .replace(/    <div class="tab-view" id="store-tab">[\s\S]*?(?=    <div class="tab-view" id="settings-tab">)/, fs.readFileSync(path.join(root, 'packages/web/membership.fragment.html'), 'utf8'))
    .replace('<script src="shared/payment-qrcode.js"></script><script src="shared/desktop-store.js"></script><script src="shared/desktop-cloud.js"></script>', '')
    .replace('<script src="shared/download-sources.js">', '<script src="web-bridge.js"></script>\n  <script src="shared/download-sources.js">');
}
// The Linux speed test has its own page and loads its loopback Web bridge.
const target = path.join(root, 'packages/web/index.html');
if (process.argv.includes('--check')) {
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== webIndex()) {
    throw new Error('Linux 页面未同步: index.html');
  }
} else {
  fs.writeFileSync(target, webIndex());
}
