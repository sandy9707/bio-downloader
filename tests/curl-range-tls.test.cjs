'use strict';
// Real TLS + real curl. Trust only the generated loopback certificate, never -k.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const { NativeTransfer } = require('../src/main/native-transfer');
const curlBinary = process.env.BIODL_TEST_CURL || (process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : '/usr/bin/curl');
test('real trusted HTTPS curl succeeds; HTTPS downgrade never contacts HTTP target', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-curl-tls-'));
  const key = path.join(directory, 'key.pem'), cert = path.join(directory, 'cert.pem');
  const generated = spawnSync(process.env.BIODL_TEST_OPENSSL || 'openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(generated.status, 0, generated.error?.message || generated.stderr);
  const priorCA = process.env.CURL_CA_BUNDLE;
  process.env.CURL_CA_BUNDLE = cert;
  let insecureRequests = 0;
  const insecure = http.createServer((req, res) => { insecureRequests++; res.end('must not be reached'); });
  const bytes = Buffer.alloc(65536 + 37, 42);
  const secure = https.createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, (req, res) => {
    if (req.url === '/downgrade') { res.writeHead(302, { Location: `http://127.0.0.1:${insecure.address().port}/target` }); res.end(); return; }
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    res.writeHead(206, { ETag: '"tls-v1"', 'Content-Length': +b - +a + 1, 'Content-Range': `bytes ${a}-${b}/${bytes.length}` });
    res.end(bytes.subarray(+a, +b + 1));
  });
  t.after(async () => {
    if (priorCA === undefined) delete process.env.CURL_CA_BUNDLE; else process.env.CURL_CA_BUNDLE = priorCA;
    for (const server of [secure, insecure]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    assert.ok(directory.startsWith(path.join(os.tmpdir(), 'biodl-curl-tls-'))); await fs.rm(directory, { recursive: true, force: true });
  });
  await new Promise(resolve => insecure.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => secure.listen(0, '127.0.0.1', resolve));
  const base = `https://127.0.0.1:${secure.address().port}`;
  const options = { proxy: false, rangeTransport: 'curl-range', curlBinary, connections: 2, blockSize: 65536, timeoutMs: 2000, retryBudgetMs: 4000 };
  const filename = path.join(directory, 'good');
  assert.equal((await new NativeTransfer({ ...options, url: base + '/good', filename }).run()).status, 'completed');
  assert.deepEqual(await fs.readFile(filename), bytes);
  await assert.rejects(new NativeTransfer({ ...options, url: base + '/downgrade', filename: path.join(directory, 'bad') }).run(), { code: 'TLS_DOWNGRADE' });
  assert.equal(insecureRequests, 0);
  // Prove the trust fixture isn't relying on an insecure default or ignored CA.
  delete process.env.CURL_CA_BUNDLE;
  await assert.rejects(new NativeTransfer({ ...options, url: base + '/good', filename: path.join(directory, 'untrusted') }).run(), { code: 'CURL_FAILED' });
});
