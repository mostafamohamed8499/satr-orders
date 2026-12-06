/* The daily check (src/accounting/audit.js, read-only): it must flag each known issue K1–K8
 * (docs/KNOWN-ISSUES.md) on the books the issue leaves, and stay quiet on books that are right.
 * Called from test/run-tests.js. */
'use strict';
const assert = require('assert');
const R = require('../src/accounting/rules');
const A = require('../src/accounting/audit');
const LC = require('../src/shared/lifecycle');
const { MiniLedger, helpers: { ctx, depositOrder } } = require('./rules-tests');
const { k1, k2, k3, k4, k5, k7a, k7b, k8, row, postImport, keyOf } = require('./known-issues-tests').scenarios;

const whats = (found) => found.map((x) => x.key.split(':')[2]);
/** The statement log books.settle keeps, from the imports. */
const logOf = (imports) => imports.reduce((log, i) => A.recordImport(log, i.lines, i.key, i.returnFees, i.day), {});

module.exports = async function auditTests(test) {
  console.log('\nDaily check (read-only) — catches each known issue');
  await test('check K1: deposits of the delivered order below zero', () => {
    const { L, o, c } = k1();
    const found = A.auditOrder(o, L.entries, c);
    assert.ok(whats(found).includes('held_negative'), JSON.stringify(found));
    assert.strictEqual(found.find((x) => /held_negative/.test(x.key)).books, '-100.00');
  });
  await test('check K2: delivered on Shopify, no delivery in the books', () => {
    const { L, o, c } = k2();
    assert.ok(whats(A.auditOrder(o, L.entries, c)).includes('not_delivered'));
  });
  await test('check K3: delivered on Shopify, no delivery in the books', () => {
    const { L, o, c } = k3();
    const found = A.auditOrder(o, L.entries, c);
    assert.ok(whats(found).includes('not_delivered'));
    assert.strictEqual(found.find((x) => /not_delivered/.test(x.key)).expected, '1270.00');
  });
  await test('check K4: return fees booked for the statement (80) ≠ the file (40)', () => {
    const { L, imports } = k4();
    const found = A.auditStatements(logOf(imports), L.entries);
    assert.strictEqual(found.length, 1);
    assert.deepStrictEqual([found[0].books, found[0].expected], ['80.00', '40.00']);
  });
  await test('check K5: return fees booked for the statement (0) ≠ the file (65)', () => {
    const { L, imports } = k5();
    const found = A.auditStatements(logOf(imports), L.entries);
    assert.deepStrictEqual(found.map((x) => [x.books, x.expected]), [['0.00', '65.00']]);
  });
  await test('check K6: an order gone from Shopify that still has entries', () => {
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    const found = A.auditBooks({ orders: [depositOrder()], entries: L.entries, ctx: ctx(), missing: new Set(['gid://shopify/Order/1001']) });
    assert.deepStrictEqual(whats(found), ['missing']);
    assert.strictEqual(found[0].books, '400.00');
  });
  await test('check K7a: an automatic forfeit posted after the forfeit was reversed «هسجّله بإيدي»', () => {
    const { L, o, c } = k7a();
    assert.ok(whats(A.auditOrder(o, L.entries, c)).includes('auto_forfeit'));
  });
  await test('check K7b: refused order whose deposit is still held', () => {
    const { L, o, c } = k7b();
    const found = A.auditOrder(o, L.entries, c);
    assert.ok(whats(found).includes('held_after_return'));
    assert.strictEqual(found.find((x) => /held_after_return/.test(x.key)).books, '400.00');
  });
  await test('check K8: «عند بلاك هورس» (−870) ≠ delivered orders not settled (0)', () => {
    const { L, o, c } = k8();
    const found = A.auditBooks({ orders: [o], entries: L.entries, ctx: c, courierBalance: L.bal('courier_receivable') });
    assert.deepStrictEqual(found.map((x) => [x.key.split(':')[1], x.books, x.expected]), [['courier', '-870.00', '0.00']]);
  });

  console.log('\nDaily check — quiet on books that are right');
  await test('check: open order with its deposit, delivered (cost, Black Horse), settled, statement once → nothing', () => {
    const L = new MiniLedger();
    const open = depositOrder();
    L.sync(open, ctx());
    assert.deepStrictEqual(A.auditBooks({ orders: [open], entries: L.entries, ctx: ctx() }), []);
    const del = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-09T10:00:00Z' });
    L.sync(del, ctx());
    assert.deepStrictEqual(A.auditBooks({ orders: [del], entries: L.entries, ctx: ctx(), courierBalance: L.bal('courier_receivable') }), [], 'delivered, Black Horse owes 870');
    const rows = [row(1, '#1001', 870, { orderId: 'gid://shopify/Order/1001' })];
    const sb = LC.statementBooks({ feeColumns: true, picked: new Set([1]), matches: rows }, ['#1001']);
    const imports = [];
    postImport(L, imports, rows, sb, 'fp-ok');
    const log = logOf(imports);
    const settled = { ...del, tags: [...del.tags, 'cod-settled'] };
    assert.deepStrictEqual(A.auditBooks({ orders: [settled], entries: L.entries, ctx: ctx(), courierBalance: L.bal('courier_receivable'), statements: log, settlementEntries: L.entries }), []);
  });
  await test('check: refused → forfeit; «رجّعت العربون»; refund undone → forfeit#2: nothing at each step', () => {
    const refused = depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' });
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    L.sync(refused, ctx());
    assert.deepStrictEqual(A.auditOrder(refused, L.entries, ctx()), [], 'forfeited');
    L.reverse(keyOf(L.entries, 'order:1001:forfeit'));
    L.post(R.refundDraft({ id: '1001', name: '#1001', amount: '400', wallet: 'vodafone_cash', day: '2027-01-10' }));
    assert.deepStrictEqual(A.auditOrder(refused, L.entries, ctx()), [], 'refunded');
    L.reverse(keyOf(L.entries, 'order:1001:refund'), true);
    L.sync(refused, ctx());
    assert.strictEqual(L.credit('forfeited_deposits').toString(), '400');
    assert.deepStrictEqual(A.auditOrder(refused, L.entries, ctx()), [], 'refund undone, forfeit#2');
  });
  await test('check: deposit 400 → 1000 → 400 (corrections) → nothing; a statement with a return fee booked once → nothing', () => {
    const L = new MiniLedger();
    for (const d of [400, 1000, 400]) L.sync(depositOrder({ tags: [`deposit-${d}`] }), ctx());
    assert.deepStrictEqual(A.auditOrder(depositOrder(), L.entries, ctx()), []);
    const rows = [row(1, '#A', 500), row(2, '#R', 0, { returnFee: 65, status: 'blocked' })];
    const sb = LC.statementBooks({ feeColumns: true, picked: new Set([1]), matches: rows }, ['#A']);
    const imports = [];
    postImport(L, imports, rows, sb, 'fp-r');
    postImport(L, imports, rows, sb, 'fp-r'); // the exact same import again: one posting
    assert.deepStrictEqual(A.auditStatements(logOf(imports), L.entries), []);
  });
  await test('check: a finding\'s key carries the amount (a dismissed one comes back if it changes)', () => {
    const { L, o, c } = k7b();
    const [f] = A.auditOrder(o, L.entries, c);
    assert.strictEqual(f.key, 'audit:1001:held_after_return:400.00');
    assert.strictEqual(f.reason, A.REASON.heldAfterReturn);
  });

};
