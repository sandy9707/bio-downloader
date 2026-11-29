'use strict';
// Local normalized host records only; these tests do not claim getter/nonplain input safety.
const assert = require('node:assert/strict');
const { previewMembershipMigration } = require('../src/main/membership-preview');
let cases = 0;
const account = (accountId, historyComplete = true) => ({ accountId, historyComplete });
const payment = (orderId, accountId, paidCents = 6000, status = 'paid') => ({ orderId, accountId, paidCents, status });
const refund = (refundId, orderId, refundedCents = 100, status = 'succeeded') => ({ refundId, orderId, refundedCents, status });
const accounts = () => ['a', 'b', 'c', 'unrelated'].map(id => account(id));
const unrelated = () => payment('unrelated-order', 'unrelated', 4001);
function permutations(items) {
  if (!items.length) return [[]];
  return items.flatMap((item, index) => permutations(items.filter((_, i) => i !== index)).map(rest => [item, ...rest]));
}
function run(input) {
  const before = JSON.stringify(input);
  const result = previewMembershipMigration(input);
  assert.equal(JSON.stringify(input), before, 'normalized input records remain unchanged');
  assert.equal(result.mode, 'preview-only');
  assert.equal(result.policyVersion, 'lite-legacy-20261109');
  assert.equal(result.rows.length, input.accounts.length, 'every account has a separate preview row');
  assert.deepEqual(result.rows.map(row => row.accountId), input.accounts.map(row => row.accountId).sort());
  for (const row of result.rows) {
    assert.deepEqual(Object.keys(row).sort(), (row.kind === 'review-required'
      ? ['accountId', 'paidCents', 'refundedCents', 'kind', 'reason', 'issues']
      : ['accountId', 'paidCents', 'refundedCents', 'netCents', 'kind', 'issues']).sort(),
    'preview rows contain observations/candidate policy only, no production grant');
    assert.deepEqual(row.issues, [...new Set(row.issues)].sort());
  }
  cases++;
  return new Map(result.rows.map(row => [row.accountId, row]));
}
function manual(rows, ids, issue) {
  for (const id of ids) {
    const row = rows.get(id);
    assert.equal(row.kind, 'review-required', `${id} must not remain eligible`);
    assert.equal(row.reason, 'history-incomplete');
    assert.equal(Object.hasOwn(row, 'netCents'), false, 'uncertain history has no eligible net amount');
    if (issue) assert(row.issues.includes(issue), `${id}: missing ${issue}`);
  }
}
function unaffected(rows) {
  assert.deepEqual(rows.get('unrelated'), {
    accountId: 'unrelated', paidCents: 4001, refundedCents: 0,
    netCents: 4001, kind: 'permanent', issues: []
  }, 'unrelated complete account remains eligible, not globally quarantined');
}

// Three owners, including a later event identical to the first: every actual owner
// differs from the first account at least once and already receives an order issue.
for (const orderEvents of permutations(['a', 'b', 'c'].map(id => payment('shared', id)))) {
  const rows = run({ accounts: accounts(), payments: [...orderEvents, orderEvents[0], unrelated()], refunds: [] });
  manual(rows, ['a', 'b', 'c'], 'conflicting-order:shared');
  assert.equal([...rows.values()].reduce((sum, row) => sum + row.paidCents, 0), 10001,
    'a conflicting order retains only first observed payment, never triple counts');
  assert.equal(rows.get(orderEvents[0].accountId).paidCents, 6000);
  unaffected(rows);
}
// Same owner, three inconsistent amounts/statuses: still manual, without forcing
// order-independent observed amounts (the product intentionally retains first).
for (const events of permutations([
  payment('same-owner', 'a', 6000), payment('same-owner', 'a', 7000), payment('same-owner', 'a', 6000, 'pending')
])) {
  const rows = run({ accounts: accounts(), payments: [...events, unrelated()], refunds: [] });
  manual(rows, ['a'], 'conflicting-order:same-owner');
  assert.equal(rows.get('a').paidCents, events[0].status === 'paid' ? events[0].paidCents : 0);
  assert.equal(rows.get('b').kind, 'none');
  unaffected(rows);
}

// Same refundId across three clean orders: all accounts must be manual whichever
// event is retained. Exact repeats are mixed in to exercise duplicate idempotence.
for (const events of permutations(['a', 'b', 'c'].map(id => refund('shared-refund', `order-${id}`)))) {
  const rows = run({ accounts: accounts(), payments: [...['a', 'b', 'c'].map(id => payment(`order-${id}`, id)), unrelated()], refunds: [...events, events[0]] });
  manual(rows, ['a', 'b', 'c'], 'conflicting-refund:shared-refund');
  assert.equal(['a', 'b', 'c'].reduce((sum, id) => sum + rows.get(id).refundedCents, 0), 100);
  unaffected(rows);
}

// Core suspected counterexample: two owners on one conflicting order and a third
// owner on a clean order share refundId. Non-first owner need not have a refund
// issue: conflicting-order is already sufficient to prohibit eligibility.
for (const orderStatus of ['paid', 'pending', 'cancelled']) {
  for (const status of ['succeeded', 'pending', 'failed']) {
    for (const ownerEvents of permutations([payment('ambiguous', 'a', 6000, orderStatus), payment('ambiguous', 'b', 6000, orderStatus)])) {
      for (const events of permutations([refund('collision', 'ambiguous', 100, status), refund('collision', 'clean-c', 100, status)])) {
        const rows = run({ accounts: accounts(), payments: [...ownerEvents, payment('clean-c', 'c'), unrelated()], refunds: events });
        manual(rows, ['a', 'b'], 'conflicting-order:ambiguous');
        manual(rows, ['c'], 'conflicting-refund:collision');
        if (status === 'pending') manual(rows, ['a', 'b', 'c'], 'refund-pending:collision');
        assert.equal(['a', 'b', 'c'].reduce((sum, id) => sum + rows.get(id).refundedCents, 0), status === 'succeeded' ? 100 : 0);
        unaffected(rows);
      }
    }
  }
}

// Three different states under a single refund id on the same otherwise valid
// order: pending must remain visible even if a succeeded/failed event came first.
for (const events of permutations(['succeeded', 'pending', 'failed'].map(status => refund('state-conflict', 'one', 100, status)))) {
  const rows = run({ accounts: [account('a'), account('unrelated')], payments: [payment('one', 'a'), unrelated()], refunds: events });
  manual(rows, ['a'], 'conflicting-refund:state-conflict');
  manual(rows, ['a'], 'refund-pending:state-conflict');
  assert.equal(rows.get('a').refundedCents, events[0].status === 'succeeded' ? 100 : 0);
  unaffected(rows);
}

// Refund from paid/pending/cancelled orders, with cumulative over-refund checks.
for (const paymentStatus of ['paid', 'pending', 'cancelled']) {
  for (const refundStatus of ['succeeded', 'pending', 'failed']) {
    const rows = run({ accounts: [account('a'), account('unrelated')], payments: [payment('one', 'a', 6000, paymentStatus), unrelated()], refunds: [refund('one-refund', 'one', 100, refundStatus)] });
    const row = rows.get('a');
    assert.equal(row.paidCents, paymentStatus === 'paid' ? 6000 : 0);
    assert.equal(row.refundedCents, refundStatus === 'succeeded' ? 100 : 0, 'pending/failed refunds are not deducted');
    if (refundStatus === 'pending') manual(rows, ['a'], 'refund-pending:one-refund');
    else if (refundStatus === 'succeeded' && paymentStatus !== 'paid') manual(rows, ['a'], 'invalid-order-refund:one');
    else assert.equal(row.kind, paymentStatus === 'paid' ? 'permanent' : 'none');
    unaffected(rows);
  }
}
for (const refunds of [[refund('over', 'one', 6001)], [refund('part1', 'one', 3000), refund('part2', 'one', 3001)]]) {
  const rows = run({ accounts: [account('a')], payments: [payment('one', 'a')], refunds });
  manual(rows, ['a'], 'invalid-order-refund:one');
  assert.equal(rows.get('a').refundedCents, 6001);
}

// Successful refunds must cross the exact 40-yuan boundary using net paid cents.
for (const [netCents, kind] of [[0, 'none'], [999, 'none'], [1000, 'month-coupon'], [1999, 'month-coupon'], [2000, 'year-coupon'], [3999, 'year-coupon'], [4000, 'permanent'], [4001, 'permanent']]) {
  const rows = run({ accounts: [account('a')], payments: [payment('one', 'a', 9000)], refunds: [refund('net', 'one', 9000 - netCents)] });
  assert.deepEqual(rows.get('a'), { accountId: 'a', paidCents: 9000, refundedCents: 9000 - netCents, netCents, kind, issues: [] });
}
// Balance and nominal pending/cancelled amounts must never be counted as paid;
// completeness is per account and requires literal true, not truthy metadata.
for (const completeness of [false, undefined, 'true', 1]) {
  const rows = run({ accounts: [{ accountId: 'a', historyComplete: completeness, balanceCents: 999999 }, account('unrelated')], payments: [payment('pending', 'a', 9000, 'pending'), payment('cancelled', 'a', 9000, 'cancelled'), unrelated()], refunds: [] });
  manual(rows, ['a']);
  assert.equal(rows.get('a').paidCents, 0);
  assert.equal(rows.get('a').refundedCents, 0);
  unaffected(rows);
}

const incompletePaid = run({
  accounts: [account('a', false), account('unrelated')],
  payments: [payment('incomplete-paid', 'a', 9000), unrelated()],
  refunds: [refund('known-refund', 'incomplete-paid', 100)]
});
manual(incompletePaid, ['a']);
assert.equal(incompletePaid.get('a').paidCents, 9000, 'known paid facts do not imply complete history');
assert.equal(incompletePaid.get('a').refundedCents, 100);
unaffected(incompletePaid);

// Finite freeze of this small, plain fixture only (no general deep-freeze API).
const frozenPayment = Object.freeze(payment('frozen-order', 'a', 6000));
const frozenRefund = Object.freeze(refund('frozen-refund', 'frozen-order', 2000));
const frozen = Object.freeze({
  accounts: Object.freeze([Object.freeze(account('a'))]),
  payments: Object.freeze([frozenPayment, frozenPayment, Object.freeze({ ...frozenPayment })]),
  refunds: Object.freeze([frozenRefund, frozenRefund, Object.freeze({ ...frozenRefund })])
});
assert.deepEqual(run(frozen).get('a'), { accountId: 'a', paidCents: 6000, refundedCents: 2000, netCents: 4000, kind: 'permanent', issues: [] });

// Preserve the existing safe-integer/overflow contract, including first-event
// deduplication: max safe cents is valid once, summing distinct events is not.
const max = Number.MAX_SAFE_INTEGER;
assert.equal(run({ accounts: [account('a')], payments: [payment('max', 'a', max), payment('max', 'a', max)], refunds: [] }).get('a').paidCents, max);
for (const amount of [-1, 0.5, '1000', NaN, Infinity, max + 1]) {
  assert.throws(() => previewMembershipMigration({ accounts: [account('a')], payments: [payment('one', 'a', amount)], refunds: [] }), { code: 'MIGRATION_PREVIEW_INVALID' });
  assert.throws(() => previewMembershipMigration({ accounts: [account('a')], payments: [payment('one', 'a')], refunds: [refund('one-refund', 'one', amount)] }), { code: 'MIGRATION_PREVIEW_INVALID' });
}
assert.throws(() => previewMembershipMigration({ accounts: [account('a')], payments: [payment('max', 'a', max), payment('extra', 'a', 1)], refunds: [] }), { code: 'MIGRATION_PREVIEW_INVALID' });
assert.throws(() => previewMembershipMigration({ accounts: [account('a')], payments: [payment('one', 'a', max)], refunds: [refund('max-refund', 'one', max), refund('extra-refund', 'one', 1)] }), { code: 'MIGRATION_PREVIEW_INVALID' });
console.log(`MEMBERSHIP_PREVIEW_CONFLICTS_OK: ${cases} normalized preview cases; all conflicting owners manual, unrelated account preserved, duplicate idempotence, refund states/net thresholds, finite freeze, integer contract; no production grants`);
