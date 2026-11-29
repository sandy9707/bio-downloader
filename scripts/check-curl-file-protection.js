'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const assert = require('assert/strict');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-curl-protection-'));
process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
process.env.BIODL_HEADLESS = '1';
const main = require('../main');
const payload = Buffer.alloc(32768, 41);
const server = http.createServer((req, res) => {
  const name = req.url.slice(1) + '.bin';
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  if (req.url === '/partial') { res.writeHead(206, { 'Content-Range': 'bytes 0-3/100', 'Content-Length': '4' }); res.end('abcd'); return; }
  res.setHeader('Content-Length', payload.length);
  if (req.url === '/truncated') { res.write(payload.subarray(0, 4096)); setTimeout(() => res.destroy(), 10); return; }
  res.end(payload);
});
const sockets = new Set(); server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = path.join(temp, 'output'); fs.mkdirSync(dir);
  const download = route => main.callIpcHandler('download-curl', { parsed: { url: `http://127.0.0.1:${server.address().port}/${route}`, method: 'GET', headers: [] }, saveDir: dir });
  fs.writeFileSync(path.join(dir, 'existing.bin'), 'original bytes');
  await assert.rejects(download('existing'), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(dir, 'existing.bin'), 'utf8'), 'original bytes');
  const result = await download('new'); assert(result.success); assert.deepEqual(fs.readFileSync(result.savePath), payload);
  await assert.rejects(download('partial'), /200/); assert.equal(fs.existsSync(path.join(dir, 'partial.bin')), false);
  await assert.rejects(download('truncated')); assert(fs.existsSync(path.join(dir, 'truncated.bin')), 'failed partial evidence retained');
  const truncated = fs.readFileSync(path.join(dir, 'truncated.bin')); assert(truncated.length < payload.length);
  await assert.rejects(download('truncated'), /EEXIST/); assert.deepEqual(fs.readFileSync(path.join(dir, 'truncated.bin')), truncated);
  console.log('cURL file protection passed: existing bytes unchanged, complete file verified, 206 refused, failed partial retained.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve));
  const absolute = fs.realpathSync(temp), root = fs.realpathSync(os.tmpdir());
  assert(path.dirname(absolute) === root && path.basename(absolute).startsWith('biodl-curl-protection-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
