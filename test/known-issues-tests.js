/* The 8 known open problems (docs/KNOWN-ISSUES.md, K1–K8). Each one's test states what SHOULD
 * happen and still fails: it runs as «known» (shown as skipped, with the reason). If one starts
 * passing, the run fails until its test moves to the regular tests and KNOWN-ISSUES.md is updated.
 * The scenarios are exported for the daily check's tests (test/audit-tests.js).
 * Called from test/run-tests.js. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../src/accounting/rules');
const LC = require('../src/shared/lifecycle');
const { Books } = require('../src/main/books');
const { MiniLedger, helpers: { ctx, depositOrder } } = require('./rules-tests');

const m = (k, d, c) => ({ account: { key: k }, debit: String(d), credit: String(c), orderRef: '1001' });
const keyOf = (e, key) => e.find((x) => x.idempotency_key === key).id;

// ─── The scenarios (as found by the round-2 review), each to its final books ───

/** K1: deposit lowered while «قيوده يدوي»; correction and delivery entered by hand; mark removed. */
function k1() {
  const L = new MiniLedger();
  L.sync(depositOrder(), ctx());
  const del = (over = {}) => depositOrder({ tags: ['deposit-300', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', ...over });
  L.sync(del({ manualPosting: true }), ctx({ today: '2027-01-12' }));
  L.post({ entryDate: '2027-01-11', description: 'تصحيح عربون يدوي', sourceType: 'manual', idempotencyKey: 'app:c', lines: [m('customer_deposits', 100, 0), m('vodafone_cash', 0, 100)] });
  L.post({ entryDate: '2027-01-12', description: 'تسليم يدوي', sourceType: 'manual', idempotencyKey: 'app:d', lines: [m('customer_deposits', 300, 0), m('courier_receivable', 970, 0), m('sales_revenue', 0, 1200), m('shipping_income', 0, 70)] });
  const c = ctx({ today: '2027-01-14' });
  L.sync(del(), c);
  return { L, o: del(), c };
}

/** K2: deposit 200 → 500 (deposit:2) reversed «بإيدي», the sync posts deposit:3; tag lowered to 150, delivered. */
function k2() {
  const o = (dep, wallet) => depositOrder({ tags: [`deposit-${dep}`], depositWallet: wallet });
  const L = new MiniLedger();
  L.sync(o(200, 'vodafone_cash'), ctx());
  L.sync(o(500, 'bank'), ctx());
  L.reverse(keyOf(L.entries, 'order:1001:deposit:2'));
  L.sync(o(500, 'bank'), ctx());
  L.sync(o(150, 'cash'), ctx());
  const del = depositOrder({ tags: ['deposit-150', 'shipped', 'delivered'], depositWallet: 'cash', deliveredAt: '2027-01-12T09:00:00Z' });
  let p;
  for (const d of ['2027-01-12', '2027-01-20']) p = L.sync(del, ctx({ today: d }));
  return { L, o: del, c: ctx({ today: '2027-01-20' }), p };
}

/** K3: deposit 1000 corrected to 400 (deposit:2) reversed «بإيدي», 600 given back by hand, delivered. */
function k3() {
  const L = new MiniLedger();
  L.sync(depositOrder({ tags: ['deposit-1000'] }), ctx());
  L.sync(depositOrder(), ctx());
  L.reverse(keyOf(L.entries, 'order:1001:deposit:2'));
  L.post({ entryDate: '2027-01-13', description: 'تصحيح', sourceType: 'manual', idempotencyKey: 'app:c-1001', lines: [m('customer_deposits', 600, 0), m('cash', 0, 600)] });
  const del = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-14T09:00:00Z' });
  let p;
  for (const d of ['2027-01-14', '2027-01-30']) p = L.sync(del, ctx({ today: d }));
  return { L, o: del, c: ctx({ today: '2027-01-30' }), p };
}

/** A statement line as matchStatement gives it. */
const row = (line, name, collected, over = {}) => ({ line, orderId: `o${line}`, orderName: name, collected, expected: collected, shippingFee: 0, codFee: 0, returnFee: 0, diff: 0, status: 'matched', ...over });
/** One import into the books (books.settle): its entries in L; the import, for the statement log. */
function postImport(L, imports, rows, sb, key, day = '2027-01-15') {
  L.postAll(R.planSettlement({ key, day, wallet: 'bank', received: sb.received, shippingFees: sb.shippingFees, codFees: sb.codFees, returnFees: sb.returnFees, feeColumns: true }));
  imports.push({ lines: rows.map((r) => ({ line: r.line, order: r.orderName, collected: r.collected, returnFee: r.returnFee })), key, returnFees: sb.returnFees, day });
}

/** K4: an «المبلغ مختلف» line #D with a 40 return fee, unpicked on the first import, picked on the re-import. */
function k4() {
  const rows = [row(1, '#A', 500), row(2, '#D', 280, { status: 'diff', diff: -20, returnFee: 40 })];
  const first = LC.statementBooks({ feeColumns: true, picked: new Set([1]), matches: rows }, ['#A']);
  const second = LC.statementBooks({ feeColumns: true, picked: new Set([2]), matches: [{ ...rows[0], status: 'settled' }, rows[1]] }, ['#D']);
  const L = new MiniLedger();
  const imports = [];
  postImport(L, imports, rows, first, 'fp-first');
  postImport(L, imports, rows, second, 'fp-second');
  return { L, imports, first, second };
}

/** K5: first import: #A matched and picked, #S settled elsewhere, #R returned with a 65 fee. */
function k5() {
  const rows = [row(1, '#A', 500), row(2, '#S', 300, { status: 'settled' }), row(3, '#R', 0, { returnFee: 65, status: 'blocked' })];
  const sb = LC.statementBooks({ feeColumns: true, picked: new Set([1]), matches: rows }, ['#A']);
  const L = new MiniLedger();
  const imports = [];
  postImport(L, imports, rows, sb, 'fp-b');
  return { L, imports, sb };
}

/** K7a: refund before any forfeit, undone; forfeit posted; forfeit reversed «بإيدي», 250 given back by hand. */
function k7a() {
  const refused = depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' });
  const L = new MiniLedger();
  L.sync(depositOrder(), ctx());
  L.post(R.refundDraft({ id: '1001', name: '#1001', amount: '400', wallet: 'vodafone_cash', day: '2027-01-09' }));
  L.reverse(keyOf(L.entries, 'order:1001:refund'), true);
  L.sync(refused, ctx());
  L.reverse(keyOf(L.entries, 'order:1001:forfeit'));
  L.post({ entryDate: '2027-01-11', description: 'رجّعت 250', sourceType: 'manual', idempotencyKey: 'app:r', lines: [m('customer_deposits', 250, 0), m('cash', 0, 250)] });
  const p = L.sync(refused, ctx());
  return { L, o: refused, c: ctx(), p };
}

/** K7b: forfeit reversed «أعد الحساب» (→ #2); an old unmarked refund reverses #2; that refund is undone. */
function k7b() {
  const refused = depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' });
  const L = new MiniLedger();
  L.sync(depositOrder(), ctx());
  L.sync(refused, ctx());
  L.reverse(keyOf(L.entries, 'order:1001:forfeit'), true);
  L.sync(refused, ctx());
  L.reverse(keyOf(L.entries, 'order:1001:forfeit#2'));
  L.post(R.refundDraft({ id: '1001', name: '#1001', amount: '400', wallet: 'vodafone_cash', day: '2027-01-10' }));
  L.reverse(keyOf(L.entries, 'order:1001:refund'));
  const p = L.sync(refused, ctx());
  return { L, o: refused, c: ctx(), p };
}

/** K8: delivered 28 Dec, books start 1 Jan, settled 3 Jan, opening form filled 5 Jan. */
function k8() {
  const o = depositOrder({ createdAt: '2026-12-20T10:00:00Z', tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2026-12-28T10:00:00Z' });
  const settled = { ...o, tags: [...o.tags, 'cod-settled'], settledAt: '2027-01-03T10:00:00Z' };
  const prefill = R.openingCandidates([settled], '2027-01-01');
  const L = new MiniLedger();
  L.opening(R.openingLines({ cash: 1000, courier: prefill.courierTotal }), '2027-01-01');
  L.postAll(R.planSettlement({ key: 'fp-8', day: '2027-01-03', wallet: 'bank', received: 870 }));
  return { L, o: settled, prefill, c: ctx({ today: '2027-01-05' }) };
}

module.exports = async function knownIssuesTests(test, known) {
  console.log('\nKnown issues (docs/KNOWN-ISSUES.md) — not fixed, accounting frozen until 2027-01-01');

  await known('K1: a lowered deposit entered by hand with the delivery is not taken back again after the mark is removed',
    'R2: the sync takes the lowered deposit back a second time (Vodafone 200, deposits −100)', () => {
      const { L } = k1();
      assert.strictEqual(L.bal('vodafone_cash').toString(), '300');
      assert.strictEqual(L.credit('customer_deposits', '1001').toString(), '0');
    });
  await known('K2: a deposit reversed «بإيدي» and re-posted by the sync, then lowered: the delivery still posts',
    'R1: the order waits forever (deposit_lowered_by_hand + delivery_waits), sales 0', () => {
      const { L } = k2();
      assert.strictEqual(L.credit('sales_revenue').toString(), '1200');
    });
  await known('K3: a deposit corrected by hand: its review clears and the delivery posts',
    'R1: deposit_lowered_by_hand stays and the delivery never posts', () => {
      const { L, p } = k3();
      assert.strictEqual(L.credit('sales_revenue').toString(), '1200');
      assert.ok(!p.reviews.some((r) => /deposit_lowered_by_hand/.test(r.key)));
    });
  await known('K4: a return fee is booked once when its «المبلغ مختلف» line is picked on a re-import',
    'R4: 80 of return fees booked for 40 charged', () => {
      const { first, second } = k4();
      assert.strictEqual(first.returnFees + second.returnFees, 40);
    });
  await known('K5: a return fee on a statement with an order already settled elsewhere is booked or shown',
    'R4: returnFees 0 and skippedReturnFees 0 — 65 dropped silently', () => {
      const { sb } = k5();
      assert.strictEqual(sb.returnFees + sb.skippedReturnFees, 65);
    });
  await known('K6: «الأوردر مش لاقيه على Shopify» for an order deleted on Shopify can be dismissed',
    'R6: shopify_missing can never be dismissed, and sync never drops a deleted order', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-k6-'));
      try {
        const b = new Books({ accounting: { emit() {}, status: () => ({}) }, userData: dir });
        const key = 'order:9:shopify_missing';
        b.addReviews([{ key, reason: 'الأوردر مش لاقيه على Shopify (اتمسح؟): مفيش قيود ليه لحد ما يرجع', orderId: '9' }]);
        b.dismissReview(key);
        assert.ok(!b.listReviews().some((r) => r.key === key));
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  await known('K7a: a forfeit reversed «بإيدي» after an undone refund is not posted again automatically',
    'R5: forfeit#2 = 150 is posted automatically', () => {
      const { L } = k7a();
      assert.strictEqual(L.credit('forfeited_deposits').toString(), '0');
    });
  await known('K7b: after an old unmarked refund of forfeit#2 is undone, the deposit is forfeited again',
    'R5: review «reversed» and nothing forfeited (deposit 400 stays held)', () => {
      const { L } = k7b();
      assert.strictEqual(L.credit('forfeited_deposits').toString(), '400');
    });
  await known('K8: the opening «عند بلاك هورس» prefill counts an order settled after the books start',
    '06663f0: the prefill uses today\'s cod-settled tag, so the order is left out (870 too low)', () => {
      const { prefill } = k8();
      assert.strictEqual(prefill.courierTotal, '870');
    });

};

module.exports.scenarios = { k1, k2, k3, k4, k5, k7a, k7b, k8, row, postImport, keyOf };
