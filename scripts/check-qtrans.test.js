'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');
const qtrans = require('../src/main/qtrans');

const data = gzipSync('tiny public transport fixture\n');
const md5 = crypto.createHash('md5').update(data).digest('hex');
const remote = '/gsa5/CRA123/CRR456/CRR456_r1.fastq.gz';
const hra = '/gsa-human/HRA123/HRR456/HRR456_1.fq.gz';
const file = { source: 'cncb', format: 'fastq', url: 'https://download.cncb.ac.cn' + remote, size: data.length, md5, name: '本地改名.gz' };
const manifest = { ...file, provenance: 'cncb-official-manifest' };
const human = { ...file, url: 'https://download.cncb.ac.cn' + hra, hraAccession: 'HRA123' };
const humanManifest = { ...human, name: 'HRR456_1.fq.gz', accession: 'HRA123', run: 'HRR456', access: 'open', httpsUrl: human.url };
const settings = { downloadEngines: { http: 'aria2', bio: 'inherit' } };
const candidate = qtrans.eligible(file, settings, manifest);
const entry = { name: path.posix.basename(remote), size: data.length, checksum: { algorithm: 'md5', value: md5 }, object_key: remote.slice(1), entry_type: 'file' };
const root = 'qtrans://anonymous@qt.cncb.ac.cn:443';
const dir = path.posix.dirname(remote);
const listing = (rows, overrides = {}) => JSON.stringify({ code: 200, user: 'anonymous', path: root + dir, object_path: dir.slice(1), entries: rows, ...overrides });

test('binds native GSA and open HRA public metadata, including a renamed local file', () => {
  assert.equal(candidate.pathname, remote);
  assert.equal(qtrans.eligible(human, settings, humanManifest).pathname, hra);
  assert.equal(qtrans.eligible(human, settings, { ...humanManifest, access: 'controlled' }), null);
  assert.equal(qtrans.eligible(human, settings, { ...humanManifest, run: 'HRR999' }), null);
  assert.equal(qtrans.eligible(human, settings, { ...humanManifest, name: 'other.fastq.gz' }), null);
  assert.equal(qtrans.eligible(human, settings, { ...humanManifest, md5: null }), null);
  assert.equal(qtrans.eligible(file, settings, null), null);
  for (const change of [{ engine: 'native' }, { transport: 'https' }, { isFtp: true }, { url: file.url.replace('https:', 'ftp:') },
    { format: 'sra' }, { url: file.url + '?access_token=secret' }, { md5: '9'.repeat(32) }, { source: 'ebi' }, { size: 700 }]) {
    assert.equal(qtrans.eligible({ ...file, ...change }, settings, manifest), null);
  }
  for (const config of [{ bio: 'aria2' }, { http: 'axel' }, { http: 'native' }]) assert.equal(qtrans.eligible(file, { downloadEngines: config }, manifest), null);
  assert.equal(qtrans.eligible(file, settings, { ...manifest, url: file.url.replace('gsa5', 'gsa4') }), null);
});

test('requires one matching file in the official parent directory and exact checksum', () => {
  assert.deepEqual(qtrans.listedFile(listing([entry]), candidate), { url: root + remote, size: data.length });
  for (const response of ['{}', 'Login required', JSON.stringify({ code: 403, entries: [entry] }), listing([]), listing([entry, entry]),
    listing([entry], { path: root + '/gsa4' }), listing([entry], { object_path: 'other' }), listing([entry], { user: 'staff' }),
    listing([{ ...entry, object_key: remote.replace('gsa5', 'gsa4').slice(1) }]), listing([{ ...entry, entry_type: 'dir' }]), listing([{ ...entry, name: '..' }]),
    listing([{ ...entry, name: entry.name.replace('_r1', '_r2') }]), listing([{ ...entry, size: data.length + 1 }]), listing([{ ...entry, checksum: null }])]) {
    assert.equal(qtrans.listedFile(response, candidate), null);
  }
});

async function scenario(t, overrides = {}) {
  const tmp = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'biodl-qtrans-test-')));
  t.after(() => { assert.equal(path.dirname(tmp), fs.realpathSync(os.tmpdir())); assert(path.basename(tmp).startsWith('biodl-qtrans-test-')); return fs.promises.rm(tmp, { recursive: true, force: true }); });
  const destination = path.join(tmp, file.name), calls = [], notices = [];
  const opts = { destination, candidate, check: () => {}, current: () => true, onStart: () => notices.push('start'), client: async () => '/trusted/qtransc-engine',
    run: async (bin, args, controls) => {
      calls.push(args); assert.equal(bin, '/trusted/qtransc-engine');
      if (args[0] === 'dlist') return listing([entry]);
      controls.onSpawn?.();
      const dir = args[args.indexOf('--target-dir') + 1];
      const local = path.join(dir, ...remote.slice(1).split('/')); await fs.promises.mkdir(path.dirname(local), { recursive: true });
      await fs.promises.writeFile(local, data); return '';
    }, ...overrides };
  return { opts, destination, tmp, calls, notices };
}

test('directory query precedes single QUIC transfer, verified temporary data published without replacement', async t => {
  const { opts, destination, tmp, calls, notices } = await scenario(t);
  const result = await qtrans.attempt(opts);
  assert.equal(result.verification.status, 'verified'); assert.equal(result.verification.actualMd5, md5);
  assert.equal(result.verification.transport.engine, 'qtrans'); assert.deepEqual(fs.readFileSync(destination), data);
  assert.deepEqual(notices, ['start']); assert.deepEqual(fs.readdirSync(tmp), [file.name]);
  assert.deepEqual(calls[0], ['dlist', root + path.posix.dirname(remote), '--transport', 'quic', '--checksum', '--json']);
  assert(calls[1].includes(root + remote)); assert.equal(calls[1][calls[1].indexOf('--connections') + 1], '1');
});

test('missing client, rejected listing, transfer error, and checksum failure leave HTTP destination fresh', async t => {
  for (const mode of ['client', 'not-listed', 'bad-checksum', 'failed', 'corrupt', 'wrong-path']) {
    const { opts, tmp } = await scenario(t); const run = opts.run;
    if (mode === 'client') opts.client = async () => null;
    opts.run = async (bin, args, controls) => {
      assert.notEqual(mode, 'client');
      if (args[0] === 'dlist' && ['not-listed', 'bad-checksum'].includes(mode)) return listing(mode === 'not-listed' ? [] : [{ ...entry, checksum: '3'.repeat(32) }]);
      if (args[0] === 'download' && mode === 'failed') throw new Error('fixture remote auth rejected');
      const text = await run(bin, args, controls);
      if (args[0] === 'download') {
        const f = path.join(args[args.indexOf('--target-dir') + 1], remote.slice(1));
        if (mode === 'corrupt') await fs.promises.writeFile(f, Buffer.alloc(data.length));
        if (mode === 'wrong-path') await fs.promises.rename(f, f + '.other');
      }
      return text;
    };
    const result = await qtrans.attempt(opts); assert(!result.verification, mode); assert.deepEqual(fs.readdirSync(tmp), [], mode);
  }
});

test('preserves external file, conflicting checkpoint, cancel, and revoked source access', async t => {
  for (const mode of ['existing', 'checkpoint', 'race', 'cancel', 'revoked']) {
    const { opts, destination, tmp, calls } = await scenario(t); const run = opts.run;
    if (mode === 'existing') await fs.promises.writeFile(destination, 'original');
    if (mode === 'checkpoint') await fs.promises.writeFile(destination + '.aria2', 'checkpoint');
    if (['existing', 'checkpoint'].includes(mode)) { assert(!(await qtrans.attempt(opts)).verification); assert.equal(calls.length, 0); continue; }
    let active = true;
    opts.current = () => mode !== 'revoked' || active;
    opts.check = () => { if (mode === 'cancel' && !active) throw new Error('Cancelled'); };
    opts.run = async (...args) => { const answer = await run(...args); if (args[1][0] === 'download') { active = false; if (mode === 'race') await fs.promises.writeFile(destination, 'original'); } return answer; };
    await assert.rejects(qtrans.attempt(opts), /Cancelled|文件|授权|权限|目录/);
    if (mode === 'race') assert.equal(fs.readFileSync(destination, 'utf8'), 'original'); else assert.deepEqual(fs.readdirSync(tmp), []);
  }
});
