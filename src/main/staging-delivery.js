'use strict';
const fs = require('fs/promises');
const { constants } = require('fs');
const { execFile } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const keys = ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'];
const NO_HARDLINK_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EINVAL']);
function changed(message, code = 'STAGING_SOURCE_CHANGED') { return Object.assign(Error(message), { code }); }
function same(a, b, fields = keys) { return fields.every(key => a[key] === b[key]); }
function win32MoveNoReplace(src, dst) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[System.IO.File]::Move($env:BIODL_MOVE_SRC, $env:BIODL_MOVE_DST)'],
      {
        env: { ...process.env, BIODL_MOVE_SRC: src, BIODL_MOVE_DST: dst },
        timeout: 15000,
        windowsHide: true,
      },
      (err, _stdout, stderr) => {
        if (!err) return resolve();
        const msg = String(stderr || err.message || '');
        if (/already exists|已存在|cannot create a file when that file already exists/i.test(msg)) {
          return reject(Object.assign(new Error('最终文件已存在或已出现，已保留中转文件，请核对后重试'), { code: 'EEXIST' }));
        }
        reject(Object.assign(new Error(`安全发布目标文件失败：${msg.trim() || err.message}`), { code: err.code || 'WIN32_MOVE_FAILED' }));
      }
    );
  });
}
function safeFlags(strict) {
  if (!constants.O_NONBLOCK || !constants.O_NOFOLLOW) {
    if (strict) throw changed('本平台不支持严格安全交付打开', 'STAGING_SAFE_OPEN_UNSUPPORTED');
    // Compatibility only on platforms without POSIX flags: fstat/path fences below
    // still apply, but this is NOT a FIFO/symlink-resistant open guarantee.
    return 0;
  }
  return constants.O_NONBLOCK | constants.O_NOFOLLOW;
}
async function available(dir) { const s = await fs.statfs(dir); return Number(s.bavail) * Number(s.bsize); }
async function parentAnchor(filename) {
  const directory = path.dirname(path.resolve(filename));
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw changed('交付父目录不是普通目录', 'STAGING_DIRECTORY_CHANGED');
  return { directory, stat, canonical: await fs.realpath(directory) };
}
async function parentFence(anchor) {
  const stat = await fs.lstat(anchor.directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !same(stat, anchor.stat, ['dev', 'ino']) || await fs.realpath(anchor.directory) !== anchor.canonical)
    throw changed('交付父目录已改变', 'STAGING_DIRECTORY_CHANGED');
}
async function syncDirectory(anchor, flags) {
  await parentFence(anchor);
  const handle = await fs.open(anchor.directory, constants.O_RDONLY | flags);
  let primary;
  try {
    const stat = await handle.stat();
    if (!stat.isDirectory() || !same(stat, anchor.stat, ['dev', 'ino'])) throw changed('交付目录打开时已改变', 'STAGING_DIRECTORY_CHANGED');
    try {
      await handle.sync();
    } catch (syncErr) {
      // Windows FlushFileBuffers rejects fsync on a read-only directory handle with EPERM/EINVAL.
      if (process.platform !== 'win32' || !['EPERM', 'EINVAL', 'EACCES'].includes(syncErr?.code)) {
        throw syncErr;
      }
    }
    await parentFence(anchor);
  } catch (error) { primary = error; throw error; }
  finally { try { await handle.close(); } catch (error) { if (primary) primary.cleanupErrors = [...(primary.cleanupErrors || []), error]; else throw error; } }
}
async function hash(handle, size, check) {
  const h = crypto.createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
  for (let offset = 0; offset < size;) {
    await check();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) throw changed('交付摘要读取提前结束');
    h.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
  }
  await check(); return h.digest('hex');
}
// opts.expectedSourceIdentity is a fresh trusted-host observation, never sidecar
// authorization. strictSafeOpen requires POSIX NONBLOCK/NOFOLLOW or fails closed.
// Parent/path fences are best effort, NOT dirfd anchoring or hostile-writer
// isolation: a post-stat pathname race remains, including before link/unlink.
async function deliver(source, destination, check = async () => {}, opts = {}) {
  const flags = safeFlags(opts.strictSafeOpen === true);
  const before = await fs.lstat(source);
  if (before.isSymbolicLink() || !before.isFile()) throw changed('中转源不是普通文件');
  if (opts.expectedSourceIdentity && !same(before, opts.expectedSourceIdentity)) throw changed('中转源与可信主机身份不一致');
  const sourceParent = await parentAnchor(source);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const destinationParent = await parentAnchor(destination);
  if (await available(path.dirname(destination)) < before.size) throw new Error('最终目录空间不足，中转文件已保留');
  let input, output, release, temporaryIdentity;
  const temporary = destination + '.biodl-delivery-' + crypto.randomUUID();
  let writeTarget = temporary;
  let created = false, published = false, primaryError;
  async function parents() { await parentFence(sourceParent); await parentFence(destinationParent); }
  async function sourceIdentity() {
    const [opened, named] = await Promise.all([input.stat(), fs.lstat(source)]);
    if (named.isSymbolicLink() || !named.isFile() || !opened.isFile() || !same(opened, before) || !same(named, before))
      throw changed('中转源文件已被替换或修改，已停止交付并保留文件');
  }
  async function temporaryFence(full = true) {
    const [opened, named] = await Promise.all([output.stat(), fs.lstat(writeTarget)]);
    if (!opened.isFile() || !named.isFile() || named.isSymbolicLink() || !same(opened, named) || !same(opened, temporaryIdentity, full ? keys : ['dev', 'ino']))
      throw changed('交付临时文件已被替换或修改', 'STAGING_TEMPORARY_CHANGED');
    return opened;
  }
  async function controlledCheck() { await check(); await parents(); await sourceIdentity(); }
  async function absence() {
    try { await fs.lstat(destination); throw new Error('最终文件已存在或已出现，已保留中转文件，请核对后重试'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const reportProgress = (() => {
    let lastProgressAt = 0;
    return (phase, doneBytes, force = false) => {
      if (typeof opts.onProgress !== 'function') return;
      const now = Date.now();
      if (!force && now - lastProgressAt < 400 && doneBytes < before.size) return;
      lastProgressAt = now;
      try { opts.onProgress({ phase, copiedBytes: doneBytes, totalBytes: before.size }); } catch (_) {}
    };
  })();
  async function copyAndVerifyToOutput() {
    const buf = Buffer.alloc(4 * 1024 * 1024); let offset = 0;
    reportProgress('copying', 0, true);
    while (offset < before.size) {
      await controlledCheck(); await temporaryFence(false);
      const { bytesRead } = await input.read(buf, 0, Math.min(buf.length, before.size - offset), offset);
      if (!bytesRead) throw new Error('中转源提前结束');
      for (let written = 0; written < bytesRead;) {
        const result = await output.write(buf, written, bytesRead - written, offset + written);
        if (!result.bytesWritten) throw new Error('目标磁盘写入未前进');
        written += result.bytesWritten;
      }
      offset += bytesRead;
      reportProgress('copying', offset);
    }
    reportProgress('copying', before.size, true);
    await output.sync(); temporaryIdentity = await output.stat();
    if (temporaryIdentity.size !== before.size) throw changed('交付临时文件大小不一致', 'STAGING_TEMPORARY_CHANGED');
    await temporaryFence();
    reportProgress('verifying', 0, true);
    const hashCheck = async () => { await controlledCheck(); await temporaryFence(); };
    if (await hash(input, before.size, hashCheck) !== await hash(output, before.size, hashCheck)) throw new Error('跨盘复制校验失败，中转文件保留');
    reportProgress('verifying', before.size, true);
  }
  try {
    await parents();
    input = await fs.open(source, constants.O_RDONLY | flags);
    await sourceIdentity();
    release = await require('proper-lockfile').lock(destination, { realpath: false, retries: 0 });
    await absence(); await parents();
    output = await fs.open(temporary, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | flags, 0o600);
    created = true; temporaryIdentity = await output.stat();
    await temporaryFence(false);

    // Optional exFAT/FAT32 support (explicit opt-in only): probe 0-byte hardlink support
    // on POSIX before copying payload so unsupported filesystems copy once into a kernel-atomic
    // O_CREAT | O_EXCL destination handle (never calling overwriting fs.rename).
    if (opts.allowNoHardlinkFallback === true && process.platform !== 'win32') {
      const probePath = temporary + '.hlprobe';
      let supportsHardlink = true;
      try {
        await fs.link(temporary, probePath);
        await fs.unlink(probePath);
      } catch (probeErr) {
        if (NO_HARDLINK_CODES.has(probeErr?.code)) {
          supportsHardlink = false;
        } else {
          try { await fs.unlink(probePath); } catch (_) {}
          throw probeErr;
        }
      }
      if (!supportsHardlink) {
        await output.close();
        output = null;
        await fs.unlink(temporary);
        created = false;
        writeTarget = destination;
        output = await fs.open(destination, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | flags, 0o600);
        created = true;
        temporaryIdentity = await output.stat();
        await temporaryFence(false);
      }
    }

    await copyAndVerifyToOutput();

    let publishedDirect = false;
    let publishedByWin32Move = false;
    if (writeTarget === destination) {
      published = true;
      publishedDirect = true;
      created = false;
    } else {
      await controlledCheck(); await temporaryFence(); await absence(); await parents();
      try {
        await fs.link(temporary, destination);
        published = true;
      } catch (linkError) {
        if (opts.allowNoHardlinkFallback !== true || !NO_HARDLINK_CODES.has(linkError?.code)) {
          throw linkError;
        }
        await controlledCheck(); await temporaryFence(); await absence(); await parents();
        if (process.platform === 'win32') {
          if (output) { await output.close(); output = null; }
          await win32MoveNoReplace(temporary, destination);
          created = false;
          published = true;
          publishedByWin32Move = true;
        } else {
          // On POSIX, non-hardlink filesystems (exFAT/FAT32) are already detected at 0 bytes
          // by the upfront hardlink probe above so they write only once via O_CREAT | O_EXCL.
          // If hardlink unexpectedly fails only after full copy, fail closed rather than
          // double-writing the entire payload or calling overwriting fs.rename.
          throw linkError;
        }
      }
    }
    await controlledCheck();
    const named = await fs.lstat(destination);
    const refIdentity = output ? await output.stat() : temporaryIdentity;
    const publishFields = publishedByWin32Move ? ['dev', 'size', 'mtimeMs'] : keys;
    if (!named.isFile() || named.isSymbolicLink() || !same(named, refIdentity, publishFields)) throw changed('发布目标身份已改变', 'STAGING_DESTINATION_CHANGED');
    if (!publishedDirect && !publishedByWin32Move) await temporaryFence(false);
    await syncDirectory(destinationParent, flags);
    await parents();
    if (!publishedDirect && !publishedByWin32Move) {
      await temporaryFence(false);
      await fs.unlink(temporary); created = false;
    }
    await controlledCheck();
    const final = await fs.lstat(destination);
    const finalRef = output ? await output.stat() : temporaryIdentity;
    if (!final.isFile() || final.isSymbolicLink() || !same(final, finalRef, publishFields)) throw changed('发布目标身份已改变', 'STAGING_DESTINATION_CHANGED');
    await sourceIdentity();
    await fs.unlink(source);
    // Do not blindly unlink sidecars: their identities/ownership were never
    // authorized by this API. They may belong to an external engine/writer.
    return destination;
  } catch (error) {
    primaryError = error;
    if (published) error.publishedPath = destination;
    throw error;
  } finally {
    const cleanupErrors = [];
    if (created && output) {
      try {
        await parents(); await temporaryFence(false);
        await fs.unlink(writeTarget);
      } catch (error) { cleanupErrors.push(error); }
    }
    for (const handle of [output, input]) if (handle) try { await handle.close(); } catch (error) { cleanupErrors.push(error); }
    if (release) try { await release(); } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) {
      if (primaryError) primaryError.cleanupErrors = [...(primaryError.cleanupErrors || []), ...cleanupErrors];
      else {
        const error = cleanupErrors.shift();
        if (cleanupErrors.length) error.cleanupErrors = cleanupErrors;
        if (published) error.publishedPath = destination;
        throw error;
      }
    }
  }
}
module.exports = { deliver, available };
