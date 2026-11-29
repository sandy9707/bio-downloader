'use strict';
// Manual browser acceptance fixture: isolated profile, loopback-only, bounded 256KiB object.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const reuse = process.env.BIODL_BROWSER_FIXTURE_REUSE;
const directory = reuse ? fs.realpathSync(reuse) : fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-browser-recovery-'));
if (fs.realpathSync(path.dirname(directory)) !== fs.realpathSync(os.tmpdir()) || !path.basename(directory).startsWith('biodl-browser-recovery-')) throw Error('Only isolated browser fixture directories may be reused');
process.env.BIODL_HEADLESS = '1'; process.env.BIODL_LITE_DATA_DIR = path.join(directory, 'profile');
require('./check-native-app');
const main = require('../main'), { BiodlServer } = require('../packages/cli/server');
const bytes = Buffer.alloc(262144, 73); let released = false, requests = 0;
const held = new Set(), requestLog = [];
const origin = http.createServer((req, res) => {
  requests++; requestLog.push({ method: req.method, path: req.url, range: req.headers.range || null });
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  const start = range ? +range[1] : 0, end = range ? +range[2] : bytes.length - 1;
  res.writeHead(range ? 206 : 200, { ETag: '"browser-fixture-v1"', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}) });
  if (req.method === 'HEAD') return res.end();
  const send = () => { held.delete(send); if (!res.destroyed) res.end(bytes.subarray(start, end + 1)); };
  if (!released && end > start) { res.flushHeaders(); held.add(send); res.on('close', () => held.delete(send)); } else send();
});
const web = new BiodlServer({ host: '127.0.0.1', port: 0 });
const control = http.createServer(async (req, res) => {
  if (req.url === '/release' && req.method === 'POST') { released = true; for (const send of [...held]) send(); }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ directory, requests, requestLog, held: held.size, clients: web.sseClients.size, released, fileExists: fs.existsSync(path.join(directory, 'files', 'browser.bin')) }));
});
(async () => {
  fs.mkdirSync(path.join(directory, 'files'), { recursive: true });
  await main.callIpcHandler('save-settings', { defaultDir: path.join(directory, 'files'), downloadEngines: { http: 'native' } });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  await web.start(); await new Promise(resolve => control.listen(0, '127.0.0.1', resolve));
  console.log('BROWSER_FIXTURE_READY', JSON.stringify({ directory, web: `http://127.0.0.1:${web.server.address().port}`, file: `http://127.0.0.1:${origin.address().port}/browser.bin`, control: `http://127.0.0.1:${control.address().port}` }));
})().catch(error => { console.error(error); process.exitCode = 1; shutdown(); });
async function shutdown() {
  await main.callIpcHandler('cancel-download'); await web.stop();
  origin.closeAllConnections(); control.closeAllConnections(); origin.close(); control.close();
  console.log('BROWSER_FIXTURE_STOPPED profile retained for evidence', directory);
}
process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
