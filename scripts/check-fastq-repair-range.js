'use strict';
const assert = require('node:assert/strict');
const { validateRepairRange } = require('../src/main/fastq-repair-range');
const expected = { start: 4, end: 8, size: 12, etag: '"official-v1"', maxBytes: 4 };
const response = () => ({ status: 206, headers: { etag: '"official-v1"', 'content-range': 'bytes 4-7/12', 'content-length': '4' }, data: Buffer.from('ACGT') });
assert.deepEqual(validateRepairRange(expected, response()), Buffer.from('ACGT'));
for (const [name, mutate] of [
  ['range ignored', r => { r.status = 200; }],
  ['source changed', r => { r.headers.etag = '"official-v2"'; }],
  ['weak validator', r => { r.headers.etag = 'W/"official-v1"'; }],
  ['missing validator', r => { delete r.headers.etag; }],
  ['shifted range', r => { r.headers['content-range'] = 'bytes 5-8/12'; }],
  ['changed size', r => { r.headers['content-range'] = 'bytes 4-7/13'; }],
  ['encoded bytes', r => { r.headers['content-encoding'] = 'gzip'; }],
  ['short body', r => { r.data = Buffer.from('ACG'); }],
  ['excess body', r => { r.data = Buffer.from('ACGTA'); }],
  ['wrong length', r => { r.headers['content-length'] = '5'; }],
  ['nonbytes body', r => { r.data = 'ACGT'; }]
]) {
  const r = response(); mutate(r);
  assert.throws(() => validateRepairRange(expected, r), { code: 'REPAIR_RANGE_UNSAFE' }, name);
}
for (const change of [
  { start: -1 }, { start: 4.5 }, { end: 4 }, { end: 13 }, { size: Infinity },
  { etag: 'W/"official-v1"' }, { etag: '*' }, { etag: '"bad\r\ntag"' },
  { maxBytes: 3 }, { maxBytes: 0 }, { size: Number.MAX_SAFE_INTEGER + 1 }
]) assert.throws(() => validateRepairRange({ ...expected, ...change }, response()), { code: 'REPAIR_RANGE_UNSAFE' });
const noLength = response(); delete noLength.headers['content-length'];
assert.deepEqual(validateRepairRange(expected, noLength), Buffer.from('ACGT'), 'chunked body allowed only after exact bounded byte validation');
console.log('FASTQ_REPAIR_RANGE_OK: strong validator, exact range/size/identity bytes and explicit budget required; unsafe responses rejected (offline)');
