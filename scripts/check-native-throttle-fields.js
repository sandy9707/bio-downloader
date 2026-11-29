'use strict';
const assert = require('assert/strict'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { startNativeDownload } = require('../src/main/native-download');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-native-throttle-'));
let status = 503, requests = 0, header = '60';
const requestLog = [];
const server = http.createServer((req, res) => { requests++; requestLog.push({ method: req.method, url: req.url, range: req.headers.range || null }); res.writeHead(status, { ...(header === undefined ? {} : { 'Retry-After': header }), 'Content-Length': 0 }); res.end(); });
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (status of [503, 429]) {
    const before = requests;
    const task = startNativeDownload({ url: `http://127.0.0.1:${server.address().port}/file`, filename: path.join(temp, String(status)), proxy: false, connections: 1, retryBudgetMs: 1 });
    await assert.rejects(task.promise, error => {
      assert.equal(error.code, 'NETWORK_WAIT'); assert.equal(error.status, status); assert.equal(error.retryAfter, '60'); return true;
    });
    assert.equal(requests - before, 1, JSON.stringify(requestLog.slice(before)));
  }
  const { NativeTransfer } = require('../src/main/native-transfer');
  const policy = require('../src/main/direct-source-policy'), originalLimit = policy.connectionLimit;
  try {
    for (const cncb of [false, true]) for (header of ['0', '2', '-1', '1.5', '1' + '0'.repeat(305), undefined, new Date(0).toUTCString(), new Date(Date.now() + 120000).toUTCString()]) {
      policy.connectionLimit = () => cncb ? 1 : 2;
      const transfer = new NativeTransfer({ url: `http://127.0.0.1:${server.address().port}/parse`, filename: path.join(temp, 'parse'), proxy: false });
      try {
        const before = Date.now();
        await assert.rejects(transfer.range(0, 0), error => {
          if (header?.includes('GMT') && Date.parse(header) > before) {
            assert(error.retryAfterMs >= Date.parse(header) - Date.now() && error.retryAfterMs <= Date.parse(header) - before);
          } else {
            const expired = header?.includes('GMT');
            const expected = header === '2' ? 2000 : header === '0' || expired ? (cncb ? 1000 : 0) : (cncb ? 60000 : 0);
            assert.equal(error.retryAfterMs, expected);
          }
          return true;
        });
      } finally { transfer.httpAgent.destroy(); transfer.httpsAgent.destroy(); }
    }
    policy.connectionLimit = () => 1;
    header = undefined; status = 503;
    let retrySeen;
    const retryEvent = new Promise(resolve => { retrySeen = resolve; });
    const paused = new NativeTransfer({ url: `http://127.0.0.1:${server.address().port}/pause-cooldown`, filename: path.join(temp, 'pause-cooldown'), proxy: false,
      onEvent: event => { if (event.type === 'retry') retrySeen(event); } });
    const beforePauseRequests = requests;
    const running = paused.run(); let timeout;
    try {
      const event = await Promise.race([retryEvent, new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('missing native cooldown retry event')), 2000); })]);
      clearTimeout(timeout); assert.equal(event.waitMs, 60000);
      const started = Date.now(); paused.pause();
      const result = await Promise.race([running, new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('pause did not interrupt cooldown')), 2000); })]);
      assert.equal(result.status, 'paused'); assert(Date.now() - started < 2000);
      assert.equal(requests - beforePauseRequests, 1);
    } finally { clearTimeout(timeout); paused.pause(); await running; }
  } finally { policy.connectionLimit = originalLimit; }
  console.log('NATIVE_THROTTLE_FIELDS_OK: real worker preserves 429/503 and raw Retry-After across retry-budget failure.');
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-native-throttle-'));
  fs.rmSync(absolute, { recursive: true, force: true });
});
