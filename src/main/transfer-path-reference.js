'use strict';
const fs = require('fs');
const path = require('path');
// Fail closed on access/I/O errors: a missing file is distinct from an unreadable reference.
function identity(filename) {
  const absolute = path.resolve(filename);
  try {
    const stat = fs.statSync(absolute, { bigint: true });
    return { absolute, real: fs.realpathSync.native(absolute), dev: stat.dev, ino: stat.ino };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { absolute };
    throw error;
  }
}
function pathsReferToSameFile(first, second) {
  if (path.resolve(first) === path.resolve(second)) return true;
  const a = identity(first), b = identity(second);
  if (a.real && b.real && a.real === b.real) return true;
  // Some filesystems do not provide usable inode identities (e.g. ino=0).
  return a.ino !== undefined && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}
module.exports = { pathsReferToSameFile };
