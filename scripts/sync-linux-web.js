const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..');

function webIndex() {
  const source = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/\r\n/g, '\n');
  const injected = source.replace(
    '<script src="shared/download-sources.js">',
    '<script src="web-bridge.js"></script>\n  <script src="shared/download-sources.js">'
  );
  if (injected === source) throw new Error('index.html 缺少 shared/download-sources.js 注入锚点');
  return injected;
}

function webSpeedtest() {
  const source = fs.readFileSync(path.join(root, 'speedtest.html'), 'utf8').replace(/\r\n/g, '\n');
  const injected = source.replace(
    '<script src="shared/speedtest-sources.js">',
    '<script src="web-bridge.js"></script>\n<script src="shared/speedtest-sources.js">'
  );
  if (injected === source) throw new Error('speedtest.html 缺少 shared/speedtest-sources.js 注入锚点');
  return injected;
}

const targets = [
  ['index.html', path.join(root, 'packages/web/index.html'), webIndex()],
  ['speedtest.html', path.join(root, 'packages/web/speedtest.html'), webSpeedtest()]
];

if (process.argv.includes('--check')) {
  for (const [label, target, expected] of targets) {
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n') !== expected) {
      throw new Error(`Linux 页面未同步: ${label}`);
    }
  }
} else {
  for (const [, target, expected] of targets) {
    fs.writeFileSync(target, expected);
  }
}
