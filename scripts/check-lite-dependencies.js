'use strict';
// Lock metadata only: no install, network, lifecycle scripts or application boot.
const assert = require('assert/strict'), path = require('path').posix;
const manifest = require('../package.json'), lock = require('../package-lock.json');
assert.deepEqual(manifest.dependencies, lock.packages[''].dependencies);
assert.deepEqual(manifest.devDependencies, lock.packages[''].devDependencies);
assert.equal(lock.name, manifest.name); assert.equal(lock.version, manifest.version);
function productionClosure(packages, roots) {
  const visited = new Set();
  function visit(name, parent = '') {
    let base = parent, key;
    while (true) {
      key = (base ? base + '/' : '') + 'node_modules/' + name;
      if (packages[key]) break;
      if (!base) throw Error('Missing production dependency: ' + name + ' from ' + parent);
      base = path.dirname(base); if (base === '.') base = '';
    }
    if (visited.has(key)) return;
    visited.add(key);
    const entry = packages[key];
    assert(!entry.dev, 'Production dependency marked dev-only: ' + key);
    for (const child of Object.keys(entry.dependencies || {})) visit(child, key);
  }
  for (const name of roots) visit(name);
  return visited;
}
const closure = productionClosure(lock.packages, Object.keys(manifest.dependencies));
assert(![...closure].some(key => /node_modules\/(js-yaml|argparse)$/.test(key)), 'Clash-only YAML must not enter production closure');
// Ensure nested packages win over a same-named, dev-only root package.
const fixture = {
  'node_modules/a': { dependencies: { b: '*' } },
  'node_modules/a/node_modules/b': {}, 'node_modules/b': { dev: true }
};
assert(productionClosure(fixture, ['a']).has('node_modules/a/node_modules/b'));
assert.throws(() => productionClosure({ 'node_modules/a': { dependencies: { b: '*' } }, 'node_modules/b': { dev: true } }, ['a']), /dev-only/);
assert.throws(() => productionClosure({}, ['absent']), /Missing production/);
console.log(`LITE_DEPENDENCIES_OK: ${closure.size} production packages, nested resolution, manifest/lock parity; no install.`);
