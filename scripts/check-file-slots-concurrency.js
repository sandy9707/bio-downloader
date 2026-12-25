'use strict';
// Regression check for process-wide file slots, multi-batch global cap,
// dynamic limit scale-up/scale-down, staging isolation, cancellation settlement,
// and zero listener/slot leaks.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createFileSlots } = require('../src/main/file-slots');

(async () => {
  // 1. Unit tests for createFileSlots(): idempotent release, FIFO, expand-only notifications
  {
    const slots = createFileSlots();
    slots.setLimit(2);
    assert.equal(slots.getLimit(), 2);
    const notices = [];
    const unsub = slots.onCapacity((n) => notices.push(n));

    const r1 = await slots.acquire(() => false);
    const r2 = await slots.acquire(() => false);
    assert.equal(slots.status().active, 2);

    // Lowering limit must NOT emit expand notification and must NOT kill active slots
    slots.setLimit(1);
    assert.deepEqual(notices, []);
    assert.equal(slots.status().active, 2);

    // Double-release must be idempotent and never drive active negative
    r1();
    r1();
    assert.equal(slots.status().active, 1);

    // Raising limit emits notification and drains waiting FIFO
    let thirdAcquired = false;
    const p3 = slots.acquire(() => false).then((rel) => { thirdAcquired = true; return rel; });
    assert.equal(thirdAcquired, false);
    slots.setLimit(3);
    assert.deepEqual(notices, [3]);
    const r3 = await p3;
    assert.equal(thirdAcquired, true);
    assert.equal(slots.status().active, 2);

    r2(); r3(); r3();
    assert.equal(slots.status().active, 0);
    unsub(); unsub();
    assert.equal(slots.status().listeners, 0);
  }

  // 2. End-to-end main.js headless multi-batch concurrency & dynamic scaling tests
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-slots-'));
  process.env.BIODL_LITE_DATA_DIR = path.join(temp, 'profile');
  process.env.BIODL_HEADLESS = '1';
  process.env.BIODL_TEST_NETWORK_AUDIT = path.join(temp, 'forbidden-network.log');
  fs.writeFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, '');
  require('./check-native-app');

  const engine = require('../main');
  engine.ensureBinaries();

  const payload = Buffer.alloc(16384, 7);
  // Gated HTTP server keyed by file path so multi-request probes/ranges for a released file complete cleanly
  let activeFiles = new Set();
  let peakFiles = 0;
  let gates = [];
  let releasedKeys = new Set();
  let holdRequests = true;
  const server = http.createServer((req, res) => {
    const key = req.url;
    res.setHeader('ETag', `"strong-fixture-${key.replace(/[^a-zA-Z0-9_-]/g, '_')}"`);
    res.setHeader('Accept-Ranges', 'bytes');
    if (req.method === 'HEAD') {
      res.setHeader('Content-Length', payload.length);
      res.end();
      return;
    }
    const finishReq = () => {
      if (res.destroyed || res.writableEnded) {
        activeFiles.delete(key);
        return;
      }
      let start = 0, end = payload.length - 1;
      const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      if (range) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), end);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${payload.length}`);
      }
      res.setHeader('Content-Length', end - start + 1);
      res.end(payload.subarray(start, end + 1), () => activeFiles.delete(key));
    };
    activeFiles.add(key);
    if (activeFiles.size > peakFiles) peakFiles = activeFiles.size;
    req.on('close', () => activeFiles.delete(key));
    if (!holdRequests || releasedKeys.has(key)) return finishReq();
    gates.push({ key, release: finishReq });
  });
  const releaseNFiles = (n) => {
    const picked = new Set();
    for (const g of gates) {
      if (picked.size >= n) break;
      picked.add(g.key);
    }
    for (const k of picked) releasedKeys.add(k);
    const keep = [];
    for (const g of gates) {
      if (picked.has(g.key)) g.release();
      else keep.push(g);
    }
    gates = keep;
  };
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const waitUntil = async (fn, label, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timeout waiting for ${label}: activeFiles=${activeFiles.size}, gates=${gates.length}, slots=${JSON.stringify(engine.getDownloadSlotsStatus())}`);
  };

  try {
    // Use native engine on 16 KiB files (1 GET request per file cleanly observable at HTTP server)
    await engine.callIpcHandler('save-settings', {
      maxConcurrent: 3,
      downloadEngines: { http: 'native', bio: 'native', ftp: 'curl' },
      downloadEngineModes: { http: 'custom', bio: 'custom', ftp: 'custom' }
    });

    const dest = path.join(temp, 'files');
    const makeBatch = (prefix, count, baseId) => Array.from({ length: count }, (_, i) => ({
      name: `${prefix}_${i}.bin`,
      url: `http://127.0.0.1:${port}/${prefix}_${i}.bin`,
      size: payload.length,
      originalIndex: baseId + i,
      engine: 'native'
    }));

    // Case A: maxConcurrent = 3, Batch 1 (6 files) + Batch 2 (6 files) submitted concurrently
    // Peak concurrent files MUST be strictly 3 (never 3 + 3 = 6!)
    const p1 = engine.callIpcHandler('start-download', { files: makeBatch('b1', 6, 20000), targetDir: dest });
    const p2 = engine.callIpcHandler('start-download', { files: makeBatch('b2', 6, 21000), targetDir: dest });

    await waitUntil(() => activeFiles.size === 3 && gates.length >= 3, '3 active files across 2 batches');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(peakFiles, 3, 'two concurrent batches with limit=3 must never exceed 3 active files');
    assert.equal(engine.getDownloadSlotsStatus().active, 3);

    // Case B: Dynamically raise limit 3 -> 5 mid-run -> MUST immediately scale up to 5!
    await engine.callIpcHandler('save-settings', { maxConcurrent: 5 });
    await waitUntil(() => activeFiles.size === 5, 'dynamic scale-up 3 -> 5');
    assert.equal(peakFiles, 5, 'raising maxConcurrent 3 -> 5 must immediately wake active batches to 5');

    // Case C: Dynamically lower limit 5 -> 2 mid-run -> in-flight 5 stay alive, NO new admission until < 2
    await engine.callIpcHandler('save-settings', { maxConcurrent: 2 });
    // Release 3 of the 5 in-flight files -> 2 remain active -> must NOT admit any new file yet
    releaseNFiles(3);
    await waitUntil(() => engine.getDownloadSlotsStatus().active === 2 && activeFiles.size === 2, 'drain 5 -> 2 without admitting new work');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(engine.getDownloadSlotsStatus().active, 2, 'at active === new limit (2), zero new tasks admitted');
    assert.equal(activeFiles.size, 2);

    // Release 1 more -> drops to 1 -> admits strictly 1 -> settles at 2
    releaseNFiles(1);
    await waitUntil(() => engine.getDownloadSlotsStatus().active === 2 && activeFiles.size === 2 && gates.length >= 2, 'admit 1 to converge at limit 2');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(engine.getDownloadSlotsStatus().active, 2);
    assert.equal(activeFiles.size, 2);

    // Let all remaining files in Batch 1 & Batch 2 finish cleanly
    holdRequests = false;
    while (gates.length) gates.shift().release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.completed, 6);
    assert.equal(r2.completed, 6);
    assert.equal(engine.getDownloadSlotsStatus().active, 0, 'zero active slots after completion');
    assert.equal(engine.getDownloadSlotsStatus().listeners, 0, 'zero leaked capacity listeners after completion');

    // Case D: Staging batch downloads concurrently up to maxConcurrent into stagingDir while
    // serializing per-volume deliveries (never capped at global limit=1), with zero leaks on exit
    releasedKeys.clear();
    const stagingDir = path.join(temp, 'staging');
    const stagedDest = path.join(temp, 'staged-out');
    await engine.callIpcHandler('save-settings', { maxConcurrent: 4, stagingEnabled: true, stagingDir });
    holdRequests = true;
    peakFiles = 0;
    const pStage = engine.callIpcHandler('start-download', { files: makeBatch('st', 3, 22000), targetDir: stagedDest });
    await waitUntil(() => activeFiles.size === 3, 'staging batch runs 3 concurrent downloads under maxConcurrent=4');
    assert.equal(engine.getDownloadSlotsStatus().limit, 4, 'staging batch must honor maxConcurrent=4 for staging downloads');
    assert.equal(peakFiles, 3);
    // Toggle stagingEnabled OFF mid-run: in-flight staging batch still finishes cleanly and delivers all files
    await engine.callIpcHandler('save-settings', { stagingEnabled: false });
    holdRequests = false;
    while (gates.length) gates.shift().release();
    const rStage = await pStage;
    assert.equal(rStage.completed, 3);
    for (let i = 0; i < 3; i++) {
      assert.equal(fs.existsSync(path.join(stagedDest, `st_${i}.bin`)), true, `staged file st_${i}.bin must be delivered`);
    }
    assert.equal(engine.getStagingDeliveryStatus().active, 0, 'zero active staging deliveries after completion');
    assert.equal(engine.getStagingDeliveryStatus().waiting, 0, 'zero waiting staging deliveries after completion');
    assert.equal(engine.getDownloadSlotsStatus().limit, 4, 'effective limit stays 4 once staging batch exits');
    assert.equal(engine.getDownloadSlotsStatus().listeners, 0);

    // Case E: Cancel all across two active batches settles both Promises with zero leaked listeners/slots
    await engine.callIpcHandler('save-settings', { maxConcurrent: 2 });
    holdRequests = true;
    const pc1 = engine.callIpcHandler('start-download', { files: makeBatch('c1', 4, 23000), targetDir: dest });
    const pc2 = engine.callIpcHandler('start-download', { files: makeBatch('c2', 4, 24000), targetDir: dest });
    await waitUntil(() => activeFiles.size === 2, '2 active before cancelAll');
    const cancelAllPromise = engine.callIpcHandler('cancel-download', null);
    while (gates.length) gates.shift().release();
    await cancelAllPromise;
    const [rc1, rc2] = await Promise.all([pc1, pc2]);
    assert.equal(rc1.cancelled, true);
    assert.equal(rc2.cancelled, true);
    assert.equal(engine.getDownloadSlotsStatus().active, 0);
    assert.equal(engine.getDownloadSlotsStatus().listeners, 0);

    assert.equal(fs.readFileSync(process.env.BIODL_TEST_NETWORK_AUDIT, 'utf8'), '');
    console.log('PASS file-slots concurrency: multi-batch cap=3, dynamic 3->5->2, staging isolation, cancelAll settlement, zero leaks');
  } finally {
    holdRequests = false;
    while (gates.length) gates.shift().release();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
