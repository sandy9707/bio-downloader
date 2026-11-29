'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
const start = source.indexOf("ipcMain.handle('check-download-size'");
const end = source.indexOf('// Full metadata enumeration', start + 1);
assert(end > start, 'check-download-size boundary must be found');
let handler, result = [], error = null;
const context = { require: () => require('../src/main/fastq-source-choice'), verifiedCncbFastq:async()=>[], ipcMain: { handle: (_name, fn) => { handler = fn; } },
  enaIntegrity: { list: async () => { if (error) throw error; return result; } },
  projectSources: { files: async (runs, source) => {
    const url = `https://sra-pub-run-odp.s3.amazonaws.com/sra/${runs[0]}/${runs[0]}`;
    const size = await context.headRequestSize(url);
    return [{ name: `${runs[0]}.sra`, url, size, source, format: 'sra' }];
  } },
  headRequestSize: async () => { throw new Error('unexpected source probe'); },
  console, URL, Set, Map, Buffer, path, fs,
};
vm.runInNewContext(source.slice(start, end), context);
(async () => {
  for (const id of ['SRR20710520', 'ERR1234', 'DRR1234']) {
    result = []; error = null;
    await assert.rejects(handler({}, { type: 'ebi_raw', inputVal: id }), /FASTQ/);
    error = new Error('HTTP 429');
    await assert.rejects(handler({}, { type: 'ebi_raw', inputVal: id }), /429/);
  }
  error = null;
  result = [{ name: 'mate_1.fastq.gz', libraryLayout:'SINGLE', url: 'https://official.invalid/mate_1.fastq.gz', size: 123, md5: '0123456789abcdef0123456789abcdef' }];
  const files = await handler({}, { type: 'ebi_raw', inputVal: 'SRR20710520' });
  assert.strictEqual(files.length, 1);
  assert.strictEqual(files[0].name, result[0].name);
  assert.strictEqual(files[0].md5, result[0].md5);
  assert.strictEqual(files[0].size, 123);
  let domestic = { state: 'official_file_link', url: 'https://download2.cncb.ac.cn/INSDC5/SRA/20/SRR20710/SRR20710520//SRR20710520.sra' };
  const probes = [];
  context.discoverCncbSource = async () => domestic;
  context.headRequestSize = async url => { probes.push(url); return 456; };
  let sra = await handler({}, { type: 'sra_raw', inputVal: 'srr20710520' });
  assert.strictEqual(sra[0].url, domestic.url); assert.strictEqual(sra[0].source, 'cncb');
  assert.strictEqual(sra[0].name, 'SRR20710520.sra'); assert.strictEqual(sra[0].size, 456);
  assert.deepStrictEqual(probes, [domestic.url]);
  domestic = { state: 'rate_limited', retryAfter: '60' }; probes.length = 0;
  sra = await handler({}, { type: 'sra_raw', inputVal: 'SRR20710520' });
  assert.strictEqual(sra[0].source, 'aws'); assert.strictEqual(sra[0].sourceDiscovery.state, 'rate_limited');
  assert.strictEqual(probes.length, 1); assert(probes[0].includes('s3.amazonaws.com'));
  probes.length = 0;
  await assert.rejects(handler({}, { type: 'sra_raw', inputVal: 'DRR123' }), /不会猜测/);
  assert.strictEqual(probes.length, 0);
  console.log('Lite format/source contracts passed: CNCB first, independent AWS size, no guessed DRR and no FASTQ/SRA substitution.');
})().catch(error => { console.error(error); process.exitCode = 1; });
