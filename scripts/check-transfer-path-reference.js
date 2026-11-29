'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { pathsReferToSameFile: same } = require('../src/main/transfer-path-reference');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-reference-'));
try {
  const target = path.join(temp, 'target'), other = path.join(temp, 'other');
  fs.writeFileSync(target, 'protected'); fs.writeFileSync(other, 'different');
  fs.symlinkSync(target, path.join(temp, 'symlink')); fs.linkSync(target, path.join(temp, 'hardlink'));
  assert(same(target, path.join(temp, '.', 'target')));
  assert(same(target, path.join(temp, 'symlink'))); assert(same(target, path.join(temp, 'hardlink')));
  assert(!same(target, other)); assert(!same(target, path.join(temp, 'missing')));
  assert(same(path.join(temp, 'missing'), path.join(temp, 'missing')));
  const stat = fs.statSync;
  fs.statSync = () => { throw Object.assign(Error('denied'), { code: 'EACCES' }); };
  try { assert.throws(() => same(target, other), /denied/); } finally { fs.statSync = stat; }
  console.log('TRANSFER_PATH_REFERENCE_OK: absolute/realpath/inode aliases protected, distinct and absent separated, access failure closed.');
} finally {
  // Only remove this fixture's freshly created verified absolute directory.
  assert(path.isAbsolute(temp) && path.basename(temp).startsWith('biodl-reference-') && fs.realpathSync(path.dirname(temp)) === fs.realpathSync(os.tmpdir()));
  fs.rmSync(temp, { recursive: true, force: true });
}
