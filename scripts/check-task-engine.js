'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path');
const { selectEngine } = require('../src/main/download-engines');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'biodl-engine-choice-'));
try {
  const settings = { downloadEngines: { http: 'aria2', bio: 'inherit' } }, snapshot = JSON.stringify(settings);
  const file = { url: 'https://example.invalid/file', engine: 'native' };
  assert.equal(selectEngine(file, settings), 'native');
  assert.equal(selectEngine({ url: file.url }, settings), 'aria2');
  assert.throws(() => selectEngine({ url: 'ftp://example.invalid/file', engine: 'native' }, settings), /不支持/);
  const aria = path.join(temp, 'aria.bin'); fs.writeFileSync(aria + '.aria2', 'checkpoint');
  assert.equal(selectEngine(file, settings, aria), 'aria2', 'disk aria checkpoint overrides task native choice');
  const axel = path.join(temp, 'axel.bin'); fs.writeFileSync(axel + '.st', 'checkpoint');
  assert.equal(selectEngine(file, settings, axel), 'axel');
  const native = path.join(temp, 'native.bin'); fs.writeFileSync(native + '.biodl-journal', 'checkpoint');
  assert.equal(selectEngine({ ...file, engine: 'aria2' }, settings, native), 'native');
  fs.writeFileSync(native + '.aria2', 'checkpoint');
  assert.throws(() => selectEngine(file, settings, native), /不同内核/);
  fs.writeFileSync(aria + '.st', 'checkpoint');
  assert.throws(() => selectEngine(file, settings, aria), /两种下载器/);
  assert.equal(JSON.stringify(settings), snapshot, 'selecting task engines never mutates shared settings');
  for (const name of fs.readdirSync(temp)) assert.equal(fs.readFileSync(path.join(temp, name), 'utf8'), 'checkpoint');
  console.log('TASK_ENGINE_OK: task override, defaults, protocol validation, authoritative disk checkpoints and conflict preservation.');
} finally {
  const absolute = fs.realpathSync(temp); assert(path.dirname(absolute) === fs.realpathSync(os.tmpdir()) && path.basename(absolute).startsWith('biodl-engine-choice-'));
  fs.rmSync(absolute, { recursive: true, force: true });
}
