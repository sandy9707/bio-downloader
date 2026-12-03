'use strict';
const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { connectionLimit } = require('../src/main/direct-source-policy');
const { retryAfterDeadline } = require('../src/main/retry-after');
const at = Date.UTC(2026, 10, 7);
assert.equal(retryAfterDeadline('0', at), at + 1000);
assert.equal(retryAfterDeadline(new Date(at - 1000).toUTCString(), at), at + 1000);
assert.equal(retryAfterDeadline(new Date(at + 2000).toUTCString(), at), at + 2000);
for (const value of ['Sun, 07 Nov 2026 00:00:00 GMT', 'Sat, 31 Feb 2026 00:00:00 GMT', '8640000000000', '9007199254740991', [], {}, ['2'], { toString: () => '2' }, 2, true]) {
  assert.equal(retryAfterDeadline(value, at), at + 60000, 'unsafe or noncanonical header must use default cooldown');
}
const { ariaArgs, selectEngine } = require('../src/main/download-engines');
for (const protocol of ['https', 'http', 'ftp']) {
  for (const host of ['download.cncb.ac.cn', 'download2.cncb.ac.cn']) {
    assert.equal(connectionLimit(`${protocol}://${host}/official-file`, 32), 1);
  }
}
for (const host of ['sra-pub-run-odp.s3.amazonaws.com', 'ftp.sra.ebi.ac.uk', 'download2.cncb.ac.cn.evil.example']) assert.equal(connectionLimit(`https://${host}/file`, 16), 16);
const url = 'https://download2.cncb.ac.cn/INSDC5/SRA/file.sra';
assert.equal(connectionLimit(url, 16, {cncbRecovery:{enabled:true,connections:16}}), 1, 'an invalid capability keeps the ordinary single connection');
const args = ariaArgs({ url, filename: path.join(os.tmpdir(), 'policy-fixture.sra'), threads: connectionLimit(url, 16) });
assert(args.includes('--split=1')); assert(args.includes('--max-connection-per-server=1'));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-source-policy-'));
try {
  for (const [suffix, engine] of [['.aria2', 'aria2'], ['.st', 'axel'], ['.biodl-journal', 'native']]) {
    const filename = path.join(directory, engine + '.sra'); fs.writeFileSync(filename + suffix, 'fixture');
    assert.equal(selectEngine({ url }, { downloadEngines: { http: 'native', bio: 'native' } }, filename), engine);
    assert.equal(connectionLimit(url, 32), 1);
  }
} finally {
  const absolute = fs.realpathSync(directory), root = fs.realpathSync(os.tmpdir());
  assert(path.dirname(absolute) === root && path.basename(absolute).startsWith('biodl-source-policy-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const policyAt = main.indexOf("connectionLimit(file.url, threads, { ...(cncbRecoveryOptions || {}), downloadPlan })");
assert(main.includes('if (cncbRecoveryOptions) threads = cncbRecoveryOptions.connections;'), 'only validated recovery overrides requested connections');
assert(policyAt > 0 && policyAt < main.indexOf("const args = ['-n', threads.toString()"));
assert(main.includes('const nativeConn = Math.min(curlRange ? 24 : 16, threads);') && main.includes('connections: nativeConn'));
assert(main.includes('acquireTransfer.recordThrottle?.(file.url, bioGuard?.error || err)'), 'transfer failure reports structured guard throttle');
assert(main.includes('acquireTransfer.recordThrottle?.(file.url, error)'), 'preparation failure reports throttle before lease release');
(async () => {
  const acquire = require('../src/main/direct-source-policy').createTransferLane();
  const first = await acquire(url);
  let granted = false, cancelled = false;
  const waiting = acquire('https://download.cncb.ac.cn/second').then(release => { granted = true; return release; });
  const cancelledWait = acquire(url, () => cancelled); cancelled = true;
  const other = await acquire('https://ftp.sra.ebi.ac.uk/file'); other();
  assert.equal(granted, false, 'both CNCB download hosts share a lane');
  assert.equal(await cancelledWait, null, 'cancelled waiter never receives a lease');
  first(); first();
  const second = await waiting; assert(granted); second();
  assert(main.includes('if (releaseSource) releaseSource()'), 'original pool releases source in finally');
  for (const retryAfter of ['2', new Date(2000).toUTCString(), undefined, 'invalid', '-1', '1.5', '0.5', '2026-11-08', '1' + '0'.repeat(305), '1' + '0'.repeat(308), String(Number.MAX_SAFE_INTEGER), '8640000000001', 'Thu, 32 Jan 1970 00:00:00 GMT']) {
    let clock = 0, sleeps = 0;
    const lane = require('../src/main/direct-source-policy').createTransferLane({ now: () => clock, wait: async ms => { clock += ms; sleeps++; } });
    assert.equal(lane.recordThrottle('https://ftp.sra.ebi.ac.uk/file', { status: 503 }), false);
    assert.equal(lane.recordThrottle(url, { status: 500 }), false);
    assert(lane.recordThrottle(url, { status: 503, retryAfter }));
    assert.equal(await lane(url, () => true), null);
    const release = await lane('https://download.cncb.ac.cn/next');
    assert.equal(clock, ['2', new Date(2000).toUTCString()].includes(retryAfter) ? 2000 : 60000);
    assert(sleeps > 0); release();
  }
  let clock = 100000, wake, grantedAt = null;
  const bounded = require('../src/main/direct-source-policy').createTransferLane({ now: () => clock, wait: () => new Promise(resolve => { wake = resolve; }) });
  bounded.recordThrottle(url, { status: 429, retryAfter: '60' });
  clock += 1000; bounded.recordThrottle(url, { status: 503, retryAfter: '1' });
  const unaffected = await bounded('https://ftp.sra.ebi.ac.uk/file'); unaffected();
  const pending = bounded(url).then(release => { grantedAt = clock; return release; });
  clock = 159999; wake(); await Promise.resolve(); await Promise.resolve();
  assert.equal(grantedAt, null, 'shorter later Retry-After cannot shorten existing deadline');
  clock = 160000; wake(); const releaseBounded = await pending;
  assert.equal(grantedAt, 160000); releaseBounded();
  console.log('Direct source policy passed: one connection, process-wide CNCB lane, cancel waiting, other sources unchanged.');
})().catch(error => { console.error(error); process.exitCode = 1; });
