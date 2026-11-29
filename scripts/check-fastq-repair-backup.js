'use strict';
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path'), assert = require('node:assert/strict');
const { createRepairBackup } = require('../src/main/fastq-repair-backup');
(async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-repair-backup-'));
  try {
    const file = path.join(temp, 'reads.fastq.gz'); await fs.writeFile(file, 'abcdefghijkl');
    const input = { filename: file, start: 4, end: 8, size: 12, etag: '"v1"', sourceUrl: 'https://ftp.sra.ebi.ac.uk/a', bytes: Buffer.from('efgh') };
    const backup = await createRepairBackup(input);
    assert.deepEqual(await fs.readFile(path.join(backup, 'original.bin')), Buffer.from('efgh'));
    const record = JSON.parse(await fs.readFile(path.join(backup, 'record.json'), 'utf8'));
    assert.equal(record.state, 'backed-up'); assert.equal(record.start, 4); assert.equal(record.end, 8); assert.equal(record.etag, '"v1"');
    assert.equal(record.sha256, require('node:crypto').createHash('sha256').update('efgh').digest('hex'));
    assert.equal(await fs.readFile(file, 'utf8'), 'abcdefghijkl', 'backup never mutates source');
    const second = await createRepairBackup(input); assert.notEqual(second, backup, 'never overwrite older recovery evidence');
    for (const mutation of [{ bytes: Buffer.from('e') }, { end: 13 }, { etag: 'W/"v1"' }, { sourceUrl: 'https://u:p@example.org/a' }]) {
      await assert.rejects(createRepairBackup({ ...input, ...mutation }));
    }
    console.log('FASTQ_REPAIR_BACKUP_OK: isolated unique evidence, exact original bytes, hashed range metadata; no source mutation');
  } finally {
    const absolute = await fs.realpath(temp); assert.equal(path.dirname(absolute), await fs.realpath(os.tmpdir()));
    assert(path.basename(absolute).startsWith('biodl-repair-backup-')); await fs.rm(absolute, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
