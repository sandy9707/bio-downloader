'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), sync = require('node:fs');
const path = require('node:path'), os = require('node:os');
const { spawnSync } = require('node:child_process');
const { deliver } = require('../src/main/staging-delivery');
const bytes = Buffer.from('tiny local staging fixture\n'.repeat(400));
async function run(mode) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'biodl-safe-staging-'));
  const source = path.join(directory, 'source'), target = path.join(directory, 'target'), held = path.join(directory, 'held');
  const open = fs.open, link = fs.link, unlink = fs.unlink;
  let sourceOpens = 0, tempOpens = 0;
  try {
    await fs.writeFile(source, bytes);
    const identity = await fs.lstat(source);
    fs.open = async function(filename, ...args) {
      if (filename === source) {
        sourceOpens++;
        if (mode === 'fifo' || mode === 'symlink') {
          await fs.rename(source, held);
          if (mode === 'fifo') {
            const result = spawnSync('mkfifo', [source], { timeout: 1000 }); assert.equal(result.status, 0);
          } else await fs.symlink(held, source);
        }
      }
      const handle = await open.call(this, filename, ...args);
      if (String(filename).includes('.biodl-delivery-')) {
        tempOpens++;
        assert.equal(typeof args[0], 'number');
        assert(args[0] & sync.constants.O_NOFOLLOW); assert(args[0] & sync.constants.O_NONBLOCK);
        if (mode === 'enospc') handle.write = async () => { throw Object.assign(Error('fixture full disk'), { code: 'ENOSPC' }); };
        if (mode === 'bad-readback') {
          const read = handle.read.bind(handle);
          handle.read = async (...params) => { const result = await read(...params); if (result.bytesRead) params[0][0] ^= 1; return result; };
        }
      }
      return handle;
    };
    fs.link = async function(from, to) {
      if (mode === 'temporary-race') {
        await fs.rename(from, held); await fs.symlink(held, from);
      }
      return link.call(this, from, to);
    };
    fs.unlink = async function(filename) {
      if (mode === 'source-cleanup-race' && String(filename).includes('.biodl-delivery-')) {
        await fs.rename(source, held); await fs.writeFile(source, 'external replacement');
      }
      return unlink.call(this, filename);
    };
    const options = { strictSafeOpen: true, expectedSourceIdentity: mode === 'identity' ? { ...identity, ino: identity.ino + 1 } : identity };
    if (mode === 'success') {
      assert.equal(await deliver(source, target, async () => {}, options), target);
      assert.deepEqual(await fs.readFile(target), bytes); await assert.rejects(fs.lstat(source), { code: 'ENOENT' });
      assert.equal(sourceOpens, 1); assert.equal(tempOpens, 1, 'copy/hash must reuse descriptors');
    } else {
      await assert.rejects(deliver(source, target, async () => {}, options), error => {
        if (mode === 'enospc') return error.code === 'ENOSPC';
        if (mode === 'bad-readback') return /复制校验失败/.test(error.message);
        if (mode === 'symlink') return error.code === 'ELOOP';
        return ['STAGING_SOURCE_CHANGED', 'STAGING_TEMPORARY_CHANGED', 'STAGING_DESTINATION_CHANGED'].includes(error.code);
      });
      if (['fifo', 'symlink', 'source-cleanup-race'].includes(mode)) assert.deepEqual(await fs.readFile(held), bytes);
      else assert.deepEqual(await fs.readFile(source), bytes);
      if (mode === 'source-cleanup-race') assert.equal(await fs.readFile(source, 'utf8'), 'external replacement');
      if (mode === 'temporary-race') {
        // link() source-symlink behavior is filesystem/platform dependent.
        // The wrapper must reject and retain evidence, never report delivery.
        await fs.lstat(target); assert((await fs.lstat((await fs.readdir(directory)).map(name => path.join(directory, name)).find(name => name.includes('.biodl-delivery-')))).isSymbolicLink());
      }
      if (!['temporary-race', 'source-cleanup-race'].includes(mode)) await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
      assert(!(await fs.readdir(directory)).some(name => name.endsWith('.lock')));
    }
    console.log('SAFE_STAGING_' + mode.toUpperCase().replaceAll('-', '_') + '_OK');
  } finally {
    fs.open = open; fs.link = link; fs.unlink = unlink;
    const actual = await fs.realpath(directory);
    assert.equal(path.dirname(actual), await fs.realpath(os.tmpdir())); assert(path.basename(actual).startsWith('biodl-safe-staging-'));
    await fs.rm(actual, { recursive: true, force: true });
  }
}
if (process.argv[2] === '--child') run(process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
else {
  assert(sync.constants.O_NOFOLLOW && sync.constants.O_NONBLOCK, 'POSIX safe-open fixture requires real flags');
  for (const mode of ['fifo', 'symlink', 'identity', 'enospc', 'bad-readback', 'temporary-race', 'source-cleanup-race', 'success']) {
    const child = spawnSync(process.execPath, [__filename, '--child', mode], { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
    process.stdout.write(child.stdout || ''); process.stderr.write(child.stderr || '');
    assert.ifError(child.error); assert.equal(child.status, 0, mode + ' must finish bounded without network');
  }
  console.log('STAGING_SAFE_OPEN_EXIT_CODE=0');
}
