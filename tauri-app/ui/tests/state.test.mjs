import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { settlementText, accountAction, accountReducer, accountSucceeded, newAccount, newQuery, queryReducer, newTransfers, transferReducer, manifestDrafts, directDrafts, submitRequest, sourceReason, removeSubmitted, controlReason, retryText, progress, COMMANDS, destinationKey, requestDestination, findActiveDestinationConflict } from '../state.mjs';
const source = { sourceName: 'fixture', url: 'https://example.invalid/a.fastq', protocol: 'https', available: true, pending: false };
const manifest = { accession: 'SRR1', access: 'public', files: [{ filename: 'a.fastq', size: null, md5: 'a'.repeat(32), sources: [source] }] };
const snap = (id = 'a', sequence = 1, generation = 1, epoch = 'A', extra = {}) => ({ key: { id, generation }, process_epoch: epoch, sequence, state: 'running', durable: false, bytes: 5, total: 10, received_bytes:5, attempt:1, store_revision:1, bytes_per_second:0, ...extra });
function sync(state, snapshots) { state = transferReducer(state, { type: 'sync-start' }); return transferReducer(state, { type: 'sync-success', generation: state.syncGeneration, snapshots }); }
test('camel manifest maps to exact snake SubmitRequest, MD5 off and unknown size retained', () => {
 const d = manifestDrafts(manifest, 'one')[0]; d.unknown = 'never';
 const r = submitRequest(d, '/tmp', '', false);
 assert.deepEqual(r, { url: source.url, directory: '/tmp', folder: null, name: 'a.fastq', size: null, md5: null, network_mode: { mode: 'direct' } });
 assert.equal(submitRequest(d, 'C:\\data', '', true).md5, 'a'.repeat(32));
 assert.throws(() => submitRequest(d, 'relative'));
 d.name = '../a'; assert.throws(() => submitRequest(d, '/tmp'));
});
test('round52 explicit managed mode and durable uncertain settlement copy', async () => {
 const d = manifestDrafts(manifest, 'one')[0];
 assert.deepEqual(submitRequest(d, '/tmp', '', false, 'accelerated').network_mode, { mode:'accelerated' });
 assert.throws(() => submitRequest(d, '/tmp', '', false, 'proxy'));
 assert.equal(settlementText({settlement:{confirmed:false}}), '文件已完成，流量结算待核实');
 assert.equal(settlementText({settlement:{confirmed:true}}), '文件已完成，流量结算已确认');
 const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');
 for (const command of ['enable_acceleration','disable_acceleration','acceleration_status']) assert.ok(app.includes(command));
 assert.ok(app.includes("submit('accelerated')"));
});
test('only public confirmed HTTP source accepted, never pending or FTP', () => {
 for (const access of ['controlled','unknown','withdrawn','unavailable']) assert.ok(sourceReason(access, source));
 for (const change of [{ pending: true }, { pending: undefined }, { available: false }, { url: 'ftp://example.invalid/a' }, { url: 'https://u:p@example.invalid/a' }]) assert.ok(sourceReason('public', { ...source, ...change }));
 assert.equal(sourceReason('public', source), '');
});
test('direct drafts perform no probe; names, unknown metadata, and source identity retained', () => {
 const d = directDrafts('https://example.invalid/a%20b.fastq', 'd')[0];
 assert.equal(d.name, 'a b.fastq'); assert.equal(d.size, null); assert.equal(d.md5, null);
 assert.throws(() => directDrafts('file:///tmp/a', 'd'));
});
test('query cancellation and ABA invalidate late success, error and busy state', () => {
 let q = queryReducer(newQuery(), { type: 'start' }); const old = q.generation;
 q = queryReducer(q, { type: 'invalidate', source: 'links' });
 q = queryReducer(q, { type: 'invalidate', source: 'accession' });
 q = queryReducer(q, { type: 'start' });
 for (const type of ['success','failure','finally']) assert.equal(queryReducer(q, { type, generation: old, manifest, message: 'late' }), q);
 assert.equal(q.busy, true);
});
test('successful submit removes only captured draft identities, preserving new and unselected', () => {
 const drafts = [{ id: 'a' }, { id: 'b' }, { id: 'new' }];
 assert.deepEqual(removeSubmitted(drafts, ['a']).map(d => d.id), ['b', 'new']);
});
test('listen-before-list buffer merges newer events without list overwrite', () => {
 let s = transferReducer(newTransfers(), { type: 'sync-start' });
 s = transferReducer(s, { type: 'snapshot', snapshot: snap('a', 8) });
 s = transferReducer(s, { type: 'sync-success', generation: s.syncGeneration, snapshots: [snap('a', 2)] });
 assert.equal(s.tasks.get('a').sequence, 8); assert.equal(s.ready, true);
});
test('per-task sequence does not drop another task and insertion order stays stable', () => {
 let s = sync(newTransfers(), [snap('a', 100)]);
 s = transferReducer(s, { type: 'snapshot', snapshot: snap('b', 3) });
 s = transferReducer(s, { type: 'snapshot', snapshot: snap('a', 99) });
 assert.equal(s.tasks.get('a').sequence, 100); assert.deepEqual([...s.tasks.keys()], ['a','b']);
});
test('generation fences sequence; new generation clears old pending and old finally cannot unlock', () => {
 let s = sync(newTransfers(), [snap()]);
 s = transferReducer(s, { type: 'op-start', id: 'a', opId: 1 });
 const duplicate = transferReducer(s, { type: 'op-start', id: 'a', opId: 2 }); assert.equal(duplicate, s);
 s = transferReducer(s, { type: 'snapshot', snapshot: snap('a', 2, 2) });
 s = transferReducer(s, { type: 'op-start', id: 'a', opId: 3 });
 s = transferReducer(s, { type: 'op-end', id: 'a', epoch: 'A', generation: 1, opId: 1 });
 assert.equal(s.pending.get('a').opId, 3);
 s = transferReducer(s, { type: 'snapshot', snapshot: snap('a', 999, 1) }); assert.equal(s.tasks.get('a').key.generation, 2);
});
test('confirmed A/B/A rejects retired epoch and stale sync generation', () => {
 let s = sync(newTransfers(), [snap()]);
 s = transferReducer(s, { type: 'snapshot', snapshot: snap('b', 1, 1, 'B') }); assert.equal(s.ready, false); assert.equal(s.resync, true);
 s = sync(s, [snap('b', 2, 1, 'B')]); assert.equal(s.epoch, 'B'); assert.deepEqual([...s.tasks.keys()], ['b']);
 assert.equal(transferReducer(s, { type: 'snapshot', snapshot: snap('a', 999, 1, 'A') }), s);
 const current = transferReducer(s, { type: 'sync-start' });
 assert.equal(transferReducer(current, { type: 'sync-success', generation: current.syncGeneration - 1, snapshots: [snap()] }), current);
});
test('empty list cannot prove epoch switch or erase registry', () => {
 let s = sync(newTransfers(), [snap()]);
 s = transferReducer(s, { type: 'snapshot', snapshot: snap('b', 1, 1, 'B') });
 s = sync(s, []); assert.equal(s.epoch, 'A'); assert.equal(s.tasks.size, 1); assert.equal(s.ready, false); assert.ok(s.error);
});
test('retrywaiting and suspended retry are descriptive only; wait budget and auth gate controls', () => {
 const t = snap('a', 1, 1, 'A', { state: 'retrywaiting', retry: { budget: { attempts: 1, max_attempts: 3, waited_ms: 1000, max_wait_ms: 5000 }, reservation: { status: 'waiting', not_before_unix_ms: 1000, delay_ms: 2000 } } });
 assert.match(retryText(t, 2000), /等待调度/); assert.equal(controlReason(t, 'pause'), ''); assert.ok(controlReason(t, 'resume'));
 t.state = 'paused'; t.retry.reservation.status = 'suspended'; assert.match(retryText(t), /重新等待/);
 t.retry.reservation = null; t.retry.last_failure = 'wait_budget'; assert.ok(controlReason(t, 'resume'));
 t.needs_authorization = true; assert.equal(controlReason(t, 'authorize'), ''); assert.equal(controlReason(t, 'authorize', { hasRequest: false }), ''); assert.ok(controlReason(t, 'resume'));
 t.state = 'failed'; assert.ok(controlReason(t, 'retry'));
});
test('all controls block on storage fault, no runtime, sync, and pending', () => {
 for (const action of Object.keys(COMMANDS)) for (const options of [{ fault: true }, { connected: false }, { ready: false }, { busy: true }]) assert.ok(controlReason(snap(), action, options));
 assert.equal(COMMANDS.retry, 'retry_transfer'); assert.equal(progress({ bytes: 5, total: null }), null); assert.equal(progress({ bytes: 5, received_bytes: 100, total: 10 }), 50);
});
test('account uses explicit whitelist, sanitized business success and logout generation', () => {
 assert.deepEqual(accountAction('login', { username: 'fixture', 'password': 'synthetic', token: 'discard' }), { action: { action: 'login', username: 'fixture', 'password': 'synthetic' } });
 assert.throws(() => accountAction('consume_transfer')); assert.throws(() => accountAction('createOrder'));
 assert.equal(accountSucceeded({ success: false }), false);
 let a = accountReducer(newAccount(), { type: 'start' }); const generation = a.generation;
 a = accountReducer(a, { type: 'logout' }); assert.equal(accountReducer(a, { type: 'success', generation, user: { username: 'late' } }), a);
});
test('product source does not persist credentials or contain mock switch / remote webview', async () => {
 const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');
 const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
 assert.doesNotMatch(app, /localStorage|sessionStorage|window\.api|mock|consume_transfer/);
 assert.doesNotMatch(html, /<webview/i);
 const iframes = html.match(/<iframe\b[^>]*>/gi) || [];
 assert.equal(iframes.length, 1, 'only the single sandboxed cloudEmbedFrame iframe is allowed');
 assert.match(iframes[0], /id="cloudEmbedFrame"/);
 assert.match(iframes[0], /sandbox="[^"]*allow-scripts[^"]*"/);
 assert.doesNotMatch(iframes[0], /\bsrc=/i);
});
test('destinationKey and findActiveDestinationConflict block active/paused duplicates across Windows separators and casing', () => {
 assert.equal(
  destinationKey('C:\\Users\\we\\Desktop\\ERR164407.fastq.gz'),
  destinationKey('c:/Users/we/Desktop//err164407.fastq.gz')
 );
 assert.equal(
  destinationKey('\\\\NAS\\bio\\Sample.fq.gz'),
  destinationKey('//nas/bio/sample.fq.gz')
 );
 const req = { directory: 'C:\\Users\\we\\Desktop', folder: null, name: 'ERR164407.fastq.gz' };
 assert.equal(requestDestination(req), 'C:\\Users\\we\\Desktop\\ERR164407.fastq.gz');
 const paused = { key: { id: 't1', generation: 1 }, state: 'paused', destination: 'C:\\Users\\we\\Desktop\\ERR164407.fastq.gz' };
 const cancelled = { key: { id: 't2', generation: 1 }, state: 'cancelled', destination: 'C:\\Users\\we\\Desktop\\ERR164407.fastq.gz' };
 const tasks = new Map([['t2', cancelled], ['t1', paused]]);
 assert.equal(findActiveDestinationConflict(tasks, req), paused);
 tasks.delete('t1');
 assert.equal(findActiveDestinationConflict(tasks, req), null);
});
