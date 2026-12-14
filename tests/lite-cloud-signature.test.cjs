'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createProductionRequest } = require('../src/main/lite-production-host');
const { createLiteCloud } = require('../src/main/lite-cloud');
const { createLiteIdentitySession } = require('../src/main/lite-identity-session');
const { registerLiteIdentityHandlers } = require('../src/main/lite-identity-ipc');

const base = 'https://biodown.ye.aimeals.cn';
const secret = 'cloud-fixture-secret-token-xyz';
const signKey = 'cloud-fixture-hmac-key-20261214';
const uid = '100042';

function signLegacy(file) {
  const { signature, ...clean } = file;
  return crypto.createHmac('sha256', signKey).update(JSON.stringify(clean)).digest('hex');
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(v => (v === undefined ? 'null' : canonicalStringify(v))).join(',') + ']';
  const pairs = [];
  for (const k of Object.keys(value).sort()) {
    if (value[k] === undefined) continue;
    pairs.push(JSON.stringify(k) + ':' + canonicalStringify(value[k]));
  }
  return '{' + pairs.join(',') + '}';
}

function signCanonical(file) {
  const { signature, ...clean } = file;
  return crypto.createHmac('sha256', signKey).update(canonicalStringify(clean)).digest('hex');
}

function verifyServerSignature(file) {
  if (typeof file?.signature !== 'string' || !/^[a-f0-9]{64}$/.test(file.signature)) return false;
  return file.signature === signCanonical(file) || file.signature === signLegacy(file);
}

test('Lite cloud resolve -> start preserves HMAC signatures and metadata across SRA, Zenodo, and non-Range direct links', async () => {
  const startPayloads = [];
  const transport = async config => {
    assert.equal(config.proxy, false);
    assert.equal(config.maxRedirects, 0);
    if (config.url === base + '/api/cloud/resolve') {
      const reqType = config.data?.type;
      let rawFiles;
      if (reqType === 'links') {
        const f1 = {
          name: 'human_immune_health_atlas_full.h5ad',
          url: 'https://allenimmunology.org/data/human_immune_health_atlas_full.h5ad',
          size: 42828229795,
          contentType: 'application/octet-stream',
          acceptRanges: false
        };
        // Legacy insertion-order signature verifies Lite works even against an un-restarted worker!
        rawFiles = [{ ...f1, signature: signLegacy(f1), extraUnknown: 'drop-me' }];
      } else if (reqType === 'zenodo') {
        const fz = {
          name: 'counts.tsv.gz',
          url: 'https://zenodo.org/api/records/12345/files/counts.tsv.gz/content',
          size: 8192,
          folder: 'zenodo_12345',
          checksum: ''
        };
        rawFiles = [{ ...fz, signature: signCanonical(fz) }];
      } else if (reqType === 'ebi_raw') {
        const fe = {
          name: 'ERR164407_1.fastq.gz',
          url: 'http://ftp.sra.ebi.ac.uk/vol1/fastq/ERR164/ERR164407/ERR164407_1.fastq.gz',
          size: 101304405,
          folder: 'ERR164407'
        };
        rawFiles = [{ ...fe, signature: signCanonical(fe) }];
      } else {
        // Single SRA run with NO folder key (must not fabricate folder: "")
        const fsra = { name: 'SRR390728', url: 'https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR390728/SRR390728', size: 195174182 };
        rawFiles = [{ ...fsra, signature: signLegacy(fsra) }];
      }
      const totalBytes = rawFiles.reduce((s, f) => s + f.size, 0);
      return { status: 200, data: JSON.stringify({ totalBytes, files: rawFiles }) };
    }
    if (config.url === base + '/api/cloud/download/start') {
      assert.equal(config.data.token, secret);
      startPayloads.push(config.data);
      for (const f of config.data.files) {
        assert.equal(verifyServerSignature(f), true, `Server rejected file signature: ${JSON.stringify(f)}`);
        assert.equal('extraUnknown' in f, false, 'unknown fields must not be forwarded');
      }
      return { status: 200, data: JSON.stringify({ taskId: 'task_sig_ok', accessKey: 'key_abc', status: 'pending' }) };
    }
    if (config.url === base + '/api/cloud/tasks/list') {
      return {
        status: 200,
        data: JSON.stringify({
          ok: true,
          tasks: [{
            id: 'task_conv_1',
            taskName: '20261214_downsra2fq_SRR390728_1files_a1b2c3',
            type: 'sra_raw',
            convertFastqMode: 'include_technical',
            status: 'completed',
            files: [{
              index: 0,
              name: 'SRR390728',
              status: 'uploaded',
              size: 195174182,
              outputTotalBytes: 310000000,
              convertedOutputs: [
                { name: 'SRR390728_1.fastq.gz', size: 150000000, uploaded: true, remotePath: '/apps/baidupcs/cloud_download/100042/t', remoteStatus: 'stored' },
                { name: 'SRR390728_2.fastq.gz', size: 160000000, uploaded: true, remotePath: '/apps/baidupcs/cloud_download/100042/t', remoteStatus: 'stored' }
              ]
            }]
          }]
        })
      };
    }
    throw new Error('Unexpected URL: ' + config.url);
  };

  const request = createProductionRequest(transport);
  const fetchCloud = createLiteCloud(base, request);
  const session = createLiteIdentitySession({
    login: async () => ({ accountId: uid, token: secret }),
    fetchEntitlement: async () => ({ accountId: uid, product: 'lite', status: 'permanent', serverNow: new Date().toISOString(), expiresAt: null, revision: 'r1', validForMs: 60000 }),
    fetchCloud
  });
  const handlers = new Map();
  const owner = {};
  registerLiteIdentityHandlers({
    handle: (ch, fn) => handlers.set(ch, fn),
    removeHandler: ch => handlers.delete(ch)
  }, { session, authorizeSender: ev => ev.sender === owner });
  const call = (ch, input) => handlers.get(ch)({ sender: owner }, input);

  await call('lite-identity-login', { username: 'tester', password: 'pw' });

  // 1. Single SRA without folder
  const resSra = await call('lite-cloud', { action: 'resolve', type: 'sra_raw', ids: ['SRR390728'] });
  assert.equal('folder' in resSra.files[0], false);
  assert.match(resSra.files[0].signature, /^[a-f0-9]{64}$/);
  assert.equal((await call('lite-cloud', { action: 'start', type: 'sra_raw', files: resSra.files, expectedAccountId: uid })).taskId, 'task_sig_ok');

  // 2. Non-Range direct link (contentType + acceptRanges:false + legacy HMAC + strips unknown key)
  const resLink = await call('lite-cloud', { action: 'resolve', type: 'links', ids: ['https://allenimmunology.org/data/human_immune_health_atlas_full.h5ad'] });
  assert.equal(resLink.files[0].acceptRanges, false);
  assert.equal(resLink.files[0].contentType, 'application/octet-stream');
  assert.equal('extraUnknown' in resLink.files[0], false);
  assert.equal((await call('lite-cloud', { action: 'start', type: 'links', files: resLink.files, expectedAccountId: uid })).taskId, 'task_sig_ok');

  // 3. Zenodo with present empty checksum: ""
  const resZen = await call('lite-cloud', { action: 'resolve', type: 'zenodo', ids: ['12345'] });
  assert.equal(resZen.files[0].checksum, '');
  assert.equal((await call('lite-cloud', { action: 'start', type: 'zenodo', files: resZen.files, expectedAccountId: uid })).taskId, 'task_sig_ok');

  // 4. EBI FASTQ with folder
  const resEbi = await call('lite-cloud', { action: 'resolve', type: 'ebi_raw', ids: ['ERR164407'] });
  assert.equal(resEbi.files[0].folder, 'ERR164407');
  assert.equal((await call('lite-cloud', { action: 'start', type: 'ebi_raw', files: resEbi.files, expectedAccountId: uid })).taskId, 'task_sig_ok');

  // 5. Malformed signature rejected by server when stripped by projectCloudFile
  const badSigFile = { ...resSra.files[0], signature: 'not-hex' };
  await assert.rejects(
    call('lite-cloud', { action: 'start', type: 'sra_raw', files: [badSigFile], expectedAccountId: uid })
  );

  // 6. convertFastqMode split3 & include_technical forwarded cleanly alongside intact HMAC signatures, invalid mode rejected
  await call('lite-cloud', { action: 'start', type: 'sra_raw', files: resSra.files, convertFastqMode: 'split3', expectedAccountId: uid });
  await call('lite-cloud', { action: 'start', type: 'sra_raw', files: resSra.files, convertFastqMode: 'include_technical', expectedAccountId: uid });
  assert.equal(startPayloads[startPayloads.length - 2].convertFastqMode, 'split3');
  assert.equal(startPayloads[startPayloads.length - 1].convertFastqMode, 'include_technical');
  await assert.rejects(
    call('lite-cloud', { action: 'start', type: 'sra_raw', files: resSra.files, convertFastqMode: 'invalid_mode', expectedAccountId: uid }),
    /不支持的云端转 FASTQ 模式/
  );

  // 7. tasks list preserves convertFastqMode, outputTotalBytes, and convertedOutputs
  const listed = await call('lite-cloud', { action: 'tasks', expectedAccountId: uid });
  assert.equal(listed.tasks[0].convertFastqMode, 'include_technical');
  assert.equal(listed.tasks[0].files[0].outputTotalBytes, 310000000);
  assert.equal(listed.tasks[0].files[0].convertedOutputs.length, 2);
  assert.equal(listed.tasks[0].files[0].convertedOutputs[0].name, 'SRR390728_1.fastq.gz');

  assert.equal(startPayloads.length, 7);
});
