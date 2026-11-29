'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const { createCooldownStore } = require('../src/main/cncb-cooldown-store');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-cooldown-store-'));
try {
  let now = 100000;
  const store = createCooldownStore({ directory: temp, now: () => now });
  assert.equal(store.read('transfer'), 0);
  store.extend('transfer', 160000);
  store.extend('transfer', 120000);
  assert.equal(store.read('transfer'), 160000); assert.equal(store.read('discovery'), 0);
  const child = spawnSync(process.execPath, ['-e', `const s=require(${JSON.stringify(require.resolve('../src/main/cncb-cooldown-store'))}).createCooldownStore({directory:${JSON.stringify(temp)},now:()=>100000});console.log(s.read('transfer'));`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr); assert.equal(child.stdout.trim(), '160000');
  now = 160000; assert.equal(store.read('transfer'), 0);
  assert.throws(() => store.read('unknown'), /冷却/);
  const file = path.join(temp, 'cncb-cooldowns.json');
  for (const contents of ['{', JSON.stringify({ version: 99 }), ' '.repeat(4097), JSON.stringify({ version: 1, transferUntil: -1, discoveryUntil: 0 })]) {
    fs.writeFileSync(file, contents);
    assert.throws(() => store.read('transfer'), /冷却/);
    assert.throws(() => store.extend('transfer', 200000), /冷却/);
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }
  const healthy = JSON.stringify({ version: 1, discoveryUntil: 0, transferUntil: 160000 });
  fs.writeFileSync(file, healthy);
  for (const method of ['writeFileSync', 'fsyncSync', 'renameSync']) {
    const io = Object.create(fs);
    io[method] = () => { throw Object.assign(Error('injected ' + method), { code: 'ENOSPC' }); };
    const broken = createCooldownStore({ directory: temp, io });
    assert.throws(() => broken.extend('transfer', 200000), error => error.code === 'CNCB_COOLDOWN_STORE' && error.cause.code === 'ENOSPC');
    assert.equal(fs.readFileSync(file, 'utf8'), healthy);
    assert(!fs.readdirSync(temp).some(name => name.endsWith('.tmp')));
  }
  for (const target of ['temporary', ...(process.platform === 'win32' ? [] : ['directory'])]) {
    const closing = Object.create(fs), owned = new Map(), closed = new Set(); let targetClosed = false;
    closing.openSync = (...args) => { const fd = fs.openSync(...args); owned.set(fd, String(args[0])); closed.delete(fd); return fd; };
    closing.closeSync = fd => {
      assert(!closed.has(fd), 'released descriptor must never be closed twice');
      fs.closeSync(fd); closed.add(fd);
      if ((target === 'temporary' && owned.get(fd).endsWith('.tmp')) || (target === 'directory' && owned.get(fd) === temp)) {
        targetClosed = true; throw Object.assign(Error('released then EIO'), { code: 'EIO' });
      }
    };
    assert.throws(() => createCooldownStore({ directory: temp, io: closing }).extend('transfer', 200000), error => error.code === 'CNCB_COOLDOWN_STORE' && error.cause.code === 'EIO');
    assert(targetClosed); assert(!fs.readdirSync(temp).some(name => name.endsWith('.tmp')));
    fs.writeFileSync(file, healthy);
  }
  for (const method of ['lstatSync', 'openSync', 'readSync']) {
    const denied = Object.create(fs);
    denied[method] = () => { throw Object.assign(Error('injected read denied'), { code: 'EACCES' }); };
    const protectedStore = createCooldownStore({ directory: temp, io: denied });
    for (const action of [() => protectedStore.read('transfer'), () => protectedStore.extend('transfer', 200000)]) {
      assert.throws(action, error => error.code === 'CNCB_COOLDOWN_STORE' && error.cause.code === 'EACCES');
    }
    assert.equal(fs.readFileSync(file, 'utf8'), healthy);
  }
  for (const readFails of [false, true]) {
    const closing = Object.create(fs);
    if (readFails) closing.readSync = () => { throw Object.assign(Error('read failed'), { code: 'EIO' }); };
    closing.closeSync = fd => { fs.closeSync(fd); throw Object.assign(Error('close failed'), { code: 'EBADF' }); };
    assert.throws(() => createCooldownStore({ directory: temp, io: closing }).read('transfer'), error => {
      assert.equal(error.code, 'CNCB_COOLDOWN_STORE');
      assert.equal(error.cause.code, readFails ? 'EIO' : 'EBADF');
      if (readFails) assert.equal(error.cleanupErrors[0].code, 'EBADF');
      return true;
    });
    assert.equal(fs.readFileSync(file, 'utf8'), healthy);
  }
  const raced = Object.create(fs);
  raced.fstatSync = fd => { const stat = fs.fstatSync(fd); return { ...stat, isFile: () => true, ino: stat.ino + 1 }; };
  assert.throws(() => createCooldownStore({ directory: temp, io: raced }).read('transfer'), /读取期间文件已变化/);
  assert.equal(fs.readFileSync(file, 'utf8'), healthy);
  const symlinkDir = path.join(temp, 'symlink-profile'); fs.mkdirSync(symlinkDir);
  const symlinkFile = path.join(symlinkDir, 'cncb-cooldowns.json');
  fs.symlinkSync(file, symlinkFile);
  const linked = createCooldownStore({ directory: symlinkDir });
  assert.throws(() => linked.read('transfer'), /文件类型/);
  assert.throws(() => linked.extend('transfer', 200000), /文件类型/);
  assert(fs.lstatSync(symlinkFile).isSymbolicLink());
  assert.equal(fs.readFileSync(file, 'utf8'), healthy);
  const io = Object.create(fs);
  io.writeFileSync = () => { throw Object.assign(Error('injected disk full'), { code: 'ENOSPC' }); };
  io.unlinkSync = () => { throw Object.assign(Error('injected cleanup denied'), { code: 'EACCES' }); };
  assert.throws(() => createCooldownStore({ directory: temp, io }).extend('transfer', 200000), error => {
    assert.equal(error.code, 'CNCB_COOLDOWN_STORE'); assert.equal(error.cause.code, 'ENOSPC');
    assert.equal(error.cleanupErrors[0].code, 'EACCES'); return true;
  });
  assert.equal(fs.readFileSync(file, 'utf8'), healthy);
  console.log('CNCB_COOLDOWN_STORE_OK: isolated scopes, max deadline, subprocess restart, expired state, corrupt state preserved.');
} finally {
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-cooldown-store-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
