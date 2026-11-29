import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createDirectoryPicker } from '../directory.mjs';
function fixture() {
  let value = '/unchanged', ready = true, finish, fail;
  const calls = [], messages = [];
  const picker = createDirectoryPicker({
    available: () => ready, read: () => value, write: next => { value = next; },
    invoke: (...args) => { calls.push(args); return new Promise((resolve, reject) => { finish = resolve; fail = reject; }); },
    render: () => {}, report: (...args) => messages.push(args)
  });
  return { picker, calls, messages, get value() { return value; }, edit(next) { value = next; picker.invalidate(); }, offline() { ready = false; }, finish: v => finish(v), fail: e => fail(e) };
}
test('picker wiring keeps main event-only permissions and no automatic invocation', async () => {
  const capability = JSON.parse(await readFile(new URL('../../src-tauri/capabilities/main.json', import.meta.url), 'utf8'));
  assert.deepEqual(capability.windows, ['main']);
  assert.deepEqual(capability.permissions, ['core:event:allow-listen', 'core:event:allow-unlisten']);
  const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');
  assert.equal((app.match(/directoryPicker\.choose\(/g) || []).length, 1);
  assert.match(app, /\$\('choose-directory'\)\.addEventListener\('click', \(\) => \{ downloadDefaults\.touchDirectory\(\); void directoryPicker\.choose\(\); \}\)/);
  const handler = await readFile(new URL('../directory.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(handler, /resolve_accession|probe_source|submit_transfers|cancel_transfer|list_transfers|localStorage/);
});
test('picker success only changes directory and sends no path payload', async () => {
  const f = fixture(), pending = f.picker.choose();
  assert.equal(f.picker.busy, true); f.finish('/selected'); await pending;
  assert.equal(f.value, '/selected'); assert.equal(f.picker.busy, false);
  assert.deepEqual(f.calls, [['choose_download_directory']]);
});
test('picker cancellation preserves input', async () => {
  const f = fixture(), pending = f.picker.choose(); f.finish(null); await pending;
  assert.equal(f.value, '/unchanged'); assert.equal(f.picker.busy, false);
});
test('picker failure preserves input and releases busy', async () => {
  const f = fixture(), pending = f.picker.choose(); f.fail(new Error('denied')); await pending;
  assert.equal(f.value, '/unchanged'); assert.equal(f.picker.busy, false); assert.equal(f.messages.at(-1)[1], true);
});
test('busy and runtime gates reject stale repeated clicks', async () => {
  const f = fixture(), pending = f.picker.choose(); await f.picker.choose();
  assert.equal(f.calls.length, 1); f.finish(null); await pending;
  f.offline(); await f.picker.choose(); assert.equal(f.calls.length, 1);
});
test('manual input ABA invalidates late picker success', async () => {
  const f = fixture(), pending = f.picker.choose(); f.edit('/new'); f.edit('/unchanged'); f.finish('/stale'); await pending;
  assert.equal(f.value, '/unchanged'); assert.equal(f.picker.busy, false);
});
test('disposed or disconnected picker never applies late success', async () => {
  for (const invalidate of [f => f.picker.invalidate(), f => f.offline()]) {
    const f = fixture(), pending = f.picker.choose(); invalidate(f); f.finish('/late'); await pending;
    assert.equal(f.value, '/unchanged');
  }
});
test('stale error does not overwrite status and malformed success preserves input', async () => {
  const f = fixture(), pending = f.picker.choose(); f.edit('/manual'); const count = f.messages.length;
  f.fail(new Error('late')); await pending; assert.equal(f.messages.length, count);
  const g = fixture(), invalid = g.picker.choose(); g.finish({ path:'/wrong' }); await invalid;
  assert.equal(g.value, '/unchanged'); assert.equal(g.messages.at(-1)[1], true);
});
