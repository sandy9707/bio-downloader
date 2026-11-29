'use strict';
// Local synthetic-only integration check. No packages, network, customer data,
// source downloads, transactions, or production files. All patches target temp.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {spawn, spawnSync} = require('node:child_process');
const readline = require('node:readline');
const {FastqParser} = require('../src/main/fastq-repair-parser');

const root = path.resolve(__dirname, '..');
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fastq-checkpoint-check-')));
const tempParent = fs.realpathSync(os.tmpdir());
assert(path.isAbsolute(temp));
assert.equal(path.dirname(temp), tempParent);
assert(path.basename(temp).startsWith('fastq-checkpoint-check-'));
const helper = path.join(temp, 'helper');
let serial = 0;
function gzip(raw) { return zlib.gzipSync(raw, {level: 0}); }
function fixture(count, prefix = 'read', crlf = false) {
  const nl = crlf ? '\r\n' : '\n';
  const seq = ['ACGT', 'RYSW', 'KMBD', 'HVN', 'acgt', 'rysw', 'kmbd', 'hvn'].join('').repeat(4);
  const quality = '@+'.repeat(seq.length / 2);
  return Buffer.from(Array.from({length: count}, (_, i) =>
    [`@${prefix}-${i}`, seq, '+optional', quality].join(nl) + nl).join(''));
}
function records(raw) { const p = new FastqParser(); p.push(raw); return p.end().records; }
async function execute(pristine, damaged, mode = 'repair') {
  const filename = path.join(temp, `fixture-${serial++}.gz`);
  fs.writeFileSync(filename, damaged);
  const child = spawn(helper, [filename], {stdio: ['pipe', 'pipe', 'pipe']});
  const events = [];
  let stderr = '', failure;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', x => { stderr += x; });
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') failure = error; });
  const timer = setTimeout(() => { failure = Error('helper timed out'); child.kill('SIGKILL'); }, 15000);
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({code, signal}));
  });
  const lines = readline.createInterface({input: child.stdout});
  try {
    for await (const line of lines) {
      const event = JSON.parse(line);
      events.push(event);
      if (event.type !== 'candidate') continue;
      assert(Number.isSafeInteger(event.start) && Number.isSafeInteger(event.end));
      assert.equal(event.checkpoint, event.start);
      assert(event.start >= 0 && event.start < event.end && event.end <= pristine.length);
      assert(Number.isSafeInteger(event.inputBytes) && Number.isSafeInteger(event.records));
      if (mode === 'no-patch') child.stdin.write('resume\n');
      else if (mode === 'cancel') child.stdin.write('cancel\n');
      else if (mode === 'invalid-command') child.stdin.end('resume\r\n');
      else if (mode === 'eof') child.stdin.end();
      else {
        // This local test's pristine buffer is its independent source comparison.
        // Replace only this confirmed compressed [start,end) interval, never the
        // already consumed prefix before the checkpoint. Helper never writes.
        assert(!damaged.subarray(event.start, event.end).equals(pristine.subarray(event.start, event.end)));
        const fd = fs.openSync(filename, 'r+');
        try {
          const n = fs.writeSync(fd, pristine, event.start, event.end - event.start, event.start);
          assert.equal(n, event.end - event.start);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        child.stdin.write('resume\n');
      }
    }
    const exit = await closed;
    assert.ifError(failure);
    assert.equal(exit.signal, null);
    assert.equal(stderr, '');
    return {...exit, events};
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  } finally { clearTimeout(timer); child.stdin.destroy(); }
}
function corruptTitles(gz, names) {
  const damaged = Buffer.from(gz);
  for (const name of names) {
    const marker = Buffer.from(`@${name}\n`);
    const offset = gz.indexOf(marker);
    assert(offset > 0, `stored-deflate marker missing: ${name}`);
    assert.equal(gz.indexOf(marker, offset + 1), -1);
    damaged[offset] = '!'.charCodeAt(0);
  }
  return damaged;
}
function complete(result, pristine, expected, candidates) {
  assert.equal(result.code, 0);
  assert.equal(result.events.filter(e => e.type === 'candidate').length, candidates);
  const last = result.events.at(-1);
  assert.equal(last.type, 'complete');
  assert.equal(last.records, expected);
  assert.equal(last.inputBytes, pristine.length + last.rewoundBytes);
  if (candidates) {
    assert(last.rewoundBytes > 0);
    assert(last.rewoundBytes < candidates * 6 * 65536);
  } else assert.equal(last.rewoundBytes, 0);
  return last;
}
async function main() {
  const sanitizerFlags=process.argv.includes('--sanitize')?['-g','-fsanitize=address,undefined']:[];
  const compile = spawnSync('clang', ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',...sanitizerFlags,
    path.join(root, 'src/main/fastq-checkpoint-helper.c'), '-lz', '-o', helper], {encoding: 'utf8'});
  assert.ifError(compile.error);
  assert.equal(compile.status, 0, compile.stderr);
  const raw = fixture(30000);
  const good = gzip(raw);
  const bad = corruptTitles(good, ['read-5000', 'read-14000', 'read-25000']);
  const repaired = await execute(good, bad);
  const report = complete(repaired, good, records(raw), 3);
  for (const c of repaired.events.filter(e => e.type === 'candidate')) assert(c.start > 0);
  assert(report.inputBytes < good.length * 1.2, 'must not rescan whole prefix per defect');

  // CRLF, lowercase/uppercase IUPAC, @/+ quality, and no final newline.
  const compatible = fixture(10, 'compatible', true).subarray(0, -2);
  complete(await execute(gzip(compatible), gzip(compatible)), gzip(compatible), records(compatible), 0);
  const crc = Buffer.from(good); crc[crc.length - 8] ^= 1;
  const crcResult = await execute(good, crc);
  assert.equal(crcResult.code, 1);
  assert.deepEqual(crcResult.events, [{type: 'fatal', code: 'GZIP_INVALID'}]);
  const truncated = await execute(good, good.subarray(0, -5));
  assert.equal(truncated.code, 1);
  assert.equal(truncated.events.at(-1).code, 'GZIP_TRUNCATED');
  assert(!truncated.events.some(e => e.type === 'candidate'));

  // Several independent member resets within one 64KiB input, then a large
  // member with a later defect. Also split one FASTQ record across members.
  const a = fixture(5, 'member-a');
  const b = fixture(5, 'member-b');
  const c = fixture(12000, 'member-c');
  const multi = Buffer.concat([gzip(a), gzip(b), gzip(c)]);
  const multiBad = corruptTitles(multi, ['member-b-2', 'member-c-8000']);
  const multiResult = await execute(multi, multiBad);
  complete(multiResult, multi, records(Buffer.concat([a, b, c])), 2);
  assert.equal(multiResult.events[0].start, 0); // oldest still-valid prefix checkpoint
  const tiny = fixture(1);
  const split = Buffer.concat([gzip(tiny.subarray(0, 20)), gzip(tiny.subarray(20))]);
  complete(await execute(split, split), split, 1, 0);
  const multiCRC = Buffer.from(multi); multiCRC[gzip(a).length - 8] ^= 1;
  const multiCRCResult = await execute(multi, multiCRC);
  assert.deepEqual(multiCRCResult.events, [{type: 'fatal', code: 'GZIP_INVALID'}]);

  // Force eviction of initial checkpoint before damage in an independent small
  // member, while all members still share one input buffer.
  const members = Array.from({length: 10}, (_, i) => gzip(fixture(2, `tiny-${i}`)));
  const many = Buffer.concat(members);
  const manyBad = corruptTitles(many, ['tiny-9-1']);
  const manyResult = await execute(many, manyBad);
  complete(manyResult, many, 20, 1);
  assert(manyResult.events[0].start > 0);
  const highlyCompressed = zlib.gzipSync(raw, {level: 9});
  complete(await execute(highlyCompressed, highlyCompressed), highlyCompressed, records(raw), 0);
  const unsupported = gzip(Buffer.from('@profile\nZ\n+\n!\n'));
  const profileResult = await execute(unsupported, unsupported, 'cancel');
  assert.equal(profileResult.events[0].code, 'FASTQ_PROFILE_UNSUPPORTED');
  const repairLimited = await execute(good, bad, 'no-patch');
  assert.equal(repairLimited.code, 1);
  assert.equal(repairLimited.events.filter(e => e.type === 'candidate').length, 64);
  assert.equal(repairLimited.events.at(-1).code, 'REPAIR_LIMIT');
  const cancelled = await execute(good, bad, 'cancel');
  assert.equal(cancelled.code, 2);
  assert.deepEqual(cancelled.events.map(e => e.type), ['candidate', 'cancelled']);
  for (const mode of ['invalid-command', 'eof']) {
    const result = await execute(good, bad, mode);
    assert.equal(result.code, 1);
    assert.equal(result.events.at(-1).code, 'INVALID_COMMAND');
  }
  const tooLong = Buffer.from('@' + 'a'.repeat(1048576) + '\nA\n+\n!\n');
  const limited = await execute(gzip(tooLong), gzip(tooLong));
  assert.deepEqual(limited.events, [{type: 'fatal', code: 'FASTQ_RESOURCE_LIMIT'}]);
  console.log('FASTQ_CHECKPOINT_HELPER_OK', JSON.stringify({records: report.records,
    compressedBytes: good.length, inputBytes: report.inputBytes, rewoundBytes: report.rewoundBytes,
    candidates: 3, multiMemberCandidates: 2, crcOnlyFatal: true, cancel: true,
    strictCommands: true, lineLimit: true}));
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  // Verify the exact independently allocated absolute directory before removal.
  assert.equal(fs.realpathSync(temp), temp);
  assert.equal(path.dirname(temp), tempParent);
  assert(path.basename(temp).startsWith('fastq-checkpoint-check-'));
  fs.rmSync(temp, {recursive: true, force: false});
  assert(!fs.existsSync(temp));
});
