/* Posting rules (src/accounting/rules.js) against docs/ACCOUNTING_RULES.md: every worked example
 * in §5 must come out exactly as written there, plus balancing, reversal, idempotency (the same
 * event twice = one entry) and closed periods. Runs on a small in-memory ledger that behaves like
 * post_journal_entry (same key → the entry already posted). The same examples run again on the
 * real database in accounting-tests.js. Called from test/run-tests.js. */
'use strict';
const assert = require('assert');
const { money, ZERO } = require('../src/accounting/money');
const E = require('../src/accounting/entry');
const R = require('../src/accounting/rules');

/** In-memory ledger: validates like the app, dedups by idempotency key like the database. */
class MiniLedger {
  constructor() { this.entries = []; this.byKey = new Map(); }
  post(draft) {
    const v = E.validateEntry(draft);
    if (!v.ok) throw new Error(`invalid entry ${draft.idempotencyKey}: ${v.errors.map((e) => e.message).join('; ')}`);
    if (draft.idempotencyKey && this.byKey.has(draft.idempotencyKey)) return this.byKey.get(draft.idempotencyKey);
    const id = `e${this.entries.length + 1}`;
    const e = {
      id, idempotency_key: draft.idempotencyKey, source_type: draft.sourceType, status: 'posted', entry_date: draft.entryDate,
      lines: v.entry.lines.map((l) => ({ account_key: l.account.key || l.account.id, debit: l.debit, credit: l.credit, order_ref: l.orderRef || null, product_ref: l.productRef || null })),
    };
    this.entries.push(e);
    if (draft.idempotencyKey) this.byKey.set(draft.idempotencyKey, id);
    return id;
  }
  /** recompute: «اعكس وأعد الحساب» — the reversal carries 'reversal:<id>:recompute' (migration 011). */
  reverse(id, recompute = false) {
    const e = this.entries.find((x) => x.id === id);
    if (e.status === 'reversed') throw new Error('already reversed');
    e.status = 'reversed';
    const r = { id: `e${this.entries.length + 1}`, idempotency_key: recompute ? `reversal:${id}:recompute` : null, source_type: 'reversal', status: 'posted', lines: E.mirrorLines(e.lines) };
    this.entries.push(r);
    return r.id;
  }
  /** post_opening_balances: the difference goes to opening_balance. */
  opening(lines, day) {
    const d = lines.reduce((a, l) => a.plus(l.debit).minus(l.credit), ZERO);
    const all = d.isZero() ? lines : [...lines, d.gt(0) ? { account: { key: 'opening_balance' }, debit: '0', credit: d.toString() } : { account: { key: 'opening_balance' }, debit: d.abs().toString(), credit: '0' }];
    return this.post({ entryDate: day, description: 'Opening balances', sourceType: 'opening_import', idempotencyKey: 'opening', lines: all });
  }
  postAll(drafts) { return drafts.map((d) => this.post(d)); }
  /** Debit − credit per account key (an asset's balance; a liability shows negative). */
  bal(key, ref) {
    let b = ZERO;
    for (const e of this.entries) for (const l of e.lines) if (l.account_key === key && (!ref || l.order_ref === ref)) b = b.plus(l.debit).minus(l.credit);
    return b;
  }
  credit(key, ref) { return this.bal(key, ref).negated(); }
  profit() {
    const rev = ['sales_revenue', 'shipping_income', 'forfeited_deposits'].reduce((a, k) => a.plus(this.credit(k)), ZERO).minus(this.bal('sales_discounts'));
    const exp = ['cogs', 'shipping_costs', 'cod_fees', 'ads_meta', 'inventory_adjustment', 'other_expenses', 'rounding_diff'].reduce((a, k) => a.plus(this.bal(k)), ZERO);
    return rev.minus(exp);
  }
  state(ref) { return R.orderStates(this.entries).get(String(ref)) || R.emptyState(); }
  count(type) { return this.entries.filter((e) => e.source_type === type).length; }
  /**
   * One sync for one order, like books.postOrders: plan from what the ledger holds, post; a delivery
   * deferred behind the deposit / payment planned with it (F4) is planned again once those are in.
   * Returns every entry posted, and the last pass's reviews.
   */
  sync(o, ctx) {
    const entries = [];
    let p;
    for (let pass = 0; pass < 3; pass++) {
      p = R.planOrder(o, this.state(o.legacyId), ctx);
      this.postAll(p.entries);
      entries.push(...p.entries);
      if (!p.deferred || !p.entries.length) break;
    }
    return { ...p, entries };
  }
}

const eq = (a, b, msg) => assert.strictEqual(money(a).toString(), money(b).toString(), msg);
const lineSet = (draft) => draft.lines.map((l) => `${l.debit !== '0' ? 'Dr' : 'Cr'} ${l.account.key || l.account.id} ${money(l.debit !== '0' ? l.debit : l.credit)}`).sort();

const COST = new Map([['v600', '250'], ['v830', '250'], ['v700', '280']]);
const costOf = (i) => (COST.has(i.variantId) ? money(COST.get(i.variantId)) : null);
const CTX = { booksStart: '2027-01-01', today: '2027-01-10', gatewayWallets: { instapay: 'bank', 'bank transfer': 'bank' }, defaultWallet: 'vodafone_cash', costOf };
const ctx = (over = {}) => ({ ...CTX, ...over });

// §5 example 1: 2 × 600 + shipping 70 = 1,270, deposit 400 on Vodafone Cash, cost 2 × 250.
const depositOrder = (over = {}) => ({
  id: 'gid://shopify/Order/1001', legacyId: '1001', name: '#1001', createdAt: '2027-01-08T10:00:00Z',
  total: 1270, shipping: 70, financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'],
  items: [{ title: 'خمار', variantId: 'v600', price: 600, quantity: 2 }],
  // As Shopify gives it (normalizeOrder): satr.manual_posting read, not marked.
  tags: ['deposit-400'], depositWallet: 'vodafone_cash', manualPosting: false, ...over,
});

module.exports = async function rulesTests(test) {
  console.log('\nAccounting: posting rules (docs/ACCOUNTING_RULES.md)');

  await test('§2 order values: products, discount, shipping, deposit, cost, Cairo days', () => {
    const f = R.orderFacts(depositOrder({ total: 1200, deliveredAt: '2027-01-11T23:30:00Z' }), { costOf });
    eq(f.itemsValue, 1200); eq(f.shipping, 70); eq(f.discount, 70); eq(f.deposit, 400); eq(f.cost, 500);
    assert.strictEqual(f.deliveredDay, '2027-01-12', '23:30 UTC is already the 12th in Cairo');
    assert.strictEqual(f.wallet, 'vodafone_cash');
    assert.strictEqual(R.orderFacts(depositOrder({ depositWallet: '' }), { defaultWallet: 'cash' }).wallet, 'cash');
    eq(R.depositTag({ tags: ['deposit-200', 'deposit-400', 'deposit-x'] }), 400);
    assert.strictEqual(R.orderFacts(depositOrder({ items: [{ title: 'x', variantId: 'nope', price: 1, quantity: 1 }] }), { costOf }).cost, null);
  });

  await test('§5 example 1 (deposit, COD): every entry exactly as in the file; courier 0, profit 696', () => {
    const L = new MiniLedger();
    // س1 — the deposit.
    let p = L.sync(depositOrder(), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr customer_deposits 400', 'Dr vodafone_cash 400']]);
    assert.strictEqual(p.entries[0].idempotencyKey, 'order:1001:deposit:1');
    // س2 — shipped: nothing.
    p = L.sync(depositOrder({ tags: ['deposit-400', 'shipped'] }), ctx());
    assert.strictEqual(p.entries.length, 0);
    // س3 — delivered: revenue + cost.
    const delivered = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' });
    p = L.sync(delivered, ctx({ today: '2027-01-12' }));
    assert.deepStrictEqual(p.entries.map(lineSet), [
      ['Cr sales_revenue 1200', 'Cr shipping_income 70', 'Dr courier_receivable 870', 'Dr customer_deposits 400'],
      ['Cr inventory 500', 'Dr cogs 500'],
    ]);
    assert.ok(p.entries.every((e) => e.entryDate === '2027-01-12'));
    // س6 — the statement: transfer and fees, separately.
    const st = R.planSettlement({ ref: 'BH-1', day: '2027-01-15', wallet: 'bank', received: 796, shippingFees: 65, codFees: 9, feeColumns: true });
    assert.deepStrictEqual(st.map(lineSet), [
      ['Cr courier_receivable 796', 'Dr bank 796'],
      ['Cr courier_receivable 74', 'Dr cod_fees 9', 'Dr shipping_costs 65'],
    ]);
    L.postAll(st);
    eq(L.bal('courier_receivable'), 0);
    eq(L.bal('customer_deposits'), 0);
    eq(L.bal('vodafone_cash'), 400); eq(L.bal('bank'), 796);
    eq(L.profit(), 696);
    assert.strictEqual(L.entries.length, 5);
  });

  await test('§5 example 1, refused: deposit kept (+400), return fee 65 from the statement → +335', () => {
    const L = new MiniLedger();
    L.sync(depositOrder({ tags: ['deposit-400', 'shipped'] }), ctx());
    const p = L.sync(depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-13T12:00:00Z' }), ctx({ today: '2027-01-13' }));
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr forfeited_deposits 400', 'Dr customer_deposits 400']]);
    assert.strictEqual(p.entries[0].idempotencyKey, 'order:1001:forfeit');
    L.postAll(R.planSettlement({ ref: 'BH-2', day: '2027-01-15', returnFees: 65, feeColumns: true }));
    eq(L.bal('customer_deposits'), 0);
    eq(L.profit(), 335);
    // س5 — the return reaching the warehouse: nothing more.
    assert.strictEqual(L.sync(depositOrder({ tags: ['deposit-400', 'shipped', 'returned', 'return-received'], returnReason: 'refused', returnedAt: '2027-01-13T12:00:00Z' }), ctx()).entries.length, 0);
  });

  await test('§5 example 2 (paid in full by InstaPay → bank): deposits back to 0, profit 585', () => {
    const L = new MiniLedger();
    const o = (over) => ({
      id: 'gid://shopify/Order/1002', legacyId: '1002', name: '#1002', createdAt: '2027-01-08T10:00:00Z', total: 900, shipping: 70,
      financialStatus: 'PAID', gateways: ['InstaPay'], paidAt: '2027-01-08T10:05:00Z',
      items: [{ title: 'عباية', variantId: 'v830', price: 830, quantity: 1 }], tags: [], ...over,
    });
    let p = L.sync(o(), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr customer_deposits 900', 'Dr bank 900']]);
    assert.strictEqual(p.entries[0].idempotencyKey, 'order:1002:paid');
    assert.strictEqual(p.entries[0].entryDate, '2027-01-08');
    p = L.sync(o({ tags: ['shipped', 'delivered'], deliveredAt: '2027-01-11T10:00:00Z' }), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [
      ['Cr sales_revenue 830', 'Cr shipping_income 70', 'Dr customer_deposits 900'],
      ['Cr inventory 250', 'Dr cogs 250'],
    ], 'COD = 0: no courier line');
    L.postAll(R.planSettlement({ ref: 'BH-3', day: '2027-01-15', shippingFees: 65, feeColumns: true }));
    eq(L.bal('customer_deposits', '1002'), 0, 'never below zero');
    eq(L.profit(), 585);
  });

  await test('§5 example 3 (all-returns statement): one fees entry of 195, no transfer', () => {
    const st = R.planSettlement({ ref: 'BH-R', day: '2027-01-20', returnFees: 195, feeColumns: true, received: 0 });
    assert.deepStrictEqual(st.map(lineSet), [['Cr courier_receivable 195', 'Dr shipping_costs 195']]);
    assert.strictEqual(st[0].idempotencyKey, 'settlement:BH-R:fees');
    const L = new MiniLedger();
    L.postAll(st);
    eq(L.bal('courier_receivable'), -195, 'the receivable drops; the next collections offset it');
    // Paying Black Horse what's owed.
    L.post(R.courierPaymentDraft({ day: '2027-01-21', wallet: 'bank', amount: 195, key: 'courier_payment:1' }));
    eq(L.bal('courier_receivable'), 0);
  });

  await test('§5 example 4 (order crossing the start date): opening deposit per order, in-transit stock', () => {
    const o = (over) => ({
      id: 'gid://shopify/Order/990', legacyId: '990', name: '#990', createdAt: '2026-12-20T10:00:00Z', total: 770, shipping: 70,
      financialStatus: 'PENDING', items: [{ title: 'طقم', variantId: 'v700', price: 700, quantity: 1 }],
      tags: ['deposit-300', 'shipped'], depositWallet: 'vodafone_cash', ...over,
    });
    const L = new MiniLedger();
    // Before its opening deposit is entered: review, nothing posted.
    let p = L.sync(o(), ctx({ today: '2027-01-02' }));
    assert.strictEqual(p.entries.length, 0);
    assert.strictEqual(p.reviews[0].reason, 'عربون قبل بداية الدفاتر ومش متسجّل في الأرصدة الافتتاحية');
    // Opening: the order's deposit on its own line; inventory = warehouse + in transit.
    const cand = R.openingCandidates([o(), { ...o(), legacyId: '980', name: '#980', tags: ['deposit-200', 'shipped', 'delivered'], deliveredAt: '2026-12-29T10:00:00Z' }], '2027-01-01', costOf);
    assert.deepStrictEqual(cand.deposits, [{ id: '990', name: '#990', amount: '300', paid: false }], 'delivered before the start: not open');
    eq(cand.inTransit, 280);
    // «عند بلاك هورس»: #980 delivered before the start and not «cod-settled» → its COD (770 − 200) per order.
    assert.deepStrictEqual([cand.courier, cand.courierTotal], [[{ id: '980', name: '#980', amount: '570' }], '570']);
    const settledToo = R.openingCandidates([{ ...o(), legacyId: '980', name: '#980', tags: ['deposit-200', 'shipped', 'delivered', 'cod-settled'], deliveredAt: '2026-12-29T10:00:00Z' }], '2027-01-01', costOf);
    assert.deepStrictEqual([settledToo.courier, settledToo.courierTotal], [[], '0'], 'already transferred: nothing at Black Horse');
    const od = R.openingDepositDraft({ ...cand.deposits[0], booksStart: '2027-01-01' });
    assert.deepStrictEqual(lineSet(od), ['Cr customer_deposits 300', 'Dr opening_balance 300']);
    assert.strictEqual(od.idempotencyKey, 'order:990:opening_deposit');
    L.post(od);
    L.opening(R.openingLines({ vodafone_cash: 5000, inventory: money(1000).plus(cand.inTransit) }), '2027-01-01');
    // No deposit entry after opening (tag 300 = opening 300).
    assert.strictEqual(L.sync(o(), ctx({ today: '2027-01-03' })).entries.length, 0);
    // Delivered 2027-01-05: its own deposit clears, courier only 470.
    p = L.sync(o({ tags: ['deposit-300', 'shipped', 'delivered'], deliveredAt: '2027-01-05T10:00:00Z' }), ctx({ today: '2027-01-05' }));
    assert.deepStrictEqual(p.entries.map(lineSet), [
      ['Cr sales_revenue 700', 'Cr shipping_income 70', 'Dr courier_receivable 470', 'Dr customer_deposits 300'],
      ['Cr inventory 280', 'Dr cogs 280'],
    ]);
    eq(L.bal('customer_deposits', '990'), 0);
    eq(L.bal('courier_receivable'), 470);
    eq(L.bal('inventory'), 1000, 'the in-transit 280 left at delivery');
  });

  await test('idempotency: the same event twice is one entry (planning and posting)', () => {
    const L = new MiniLedger();
    const d = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' });
    L.sync(d, ctx());
    const n = L.entries.length;
    assert.strictEqual(n, 3);
    assert.strictEqual(L.sync(d, ctx()).entries.length, 0, 'second pass plans nothing');
    // Posting the same drafts again (e.g. a lost answer from the server) adds nothing.
    L.postAll(R.planOrder(d, R.emptyState(), ctx()).entries);
    assert.strictEqual(L.entries.length, n);
    // A settlement statement imported twice.
    const st = R.planSettlement({ ref: 'BH-9', day: '2027-01-15', wallet: 'bank', received: 796, shippingFees: 74, feeColumns: true });
    L.postAll(st); L.postAll(R.planSettlement({ ref: 'BH-9', day: '2027-01-15', wallet: 'bank', received: 796, shippingFees: 74, feeColumns: true }));
    assert.strictEqual(L.entries.length, n + 2);
  });

  await test('س1: deposit typo and fix 200 → 2000 → 200 → 2000 → 200 — books match the tag, keys by sequence, retry is one entry', () => {
    const L = new MiniLedger();
    const big = (over) => depositOrder({ total: 2270, items: [{ title: 'خمار', variantId: 'v600', price: 1100, quantity: 2 }], ...over });
    const keys = [];
    for (const v of ['200', '2000', '200', '2000', '200']) {
      const p = L.sync(big({ tags: [`deposit-${v}`] }), ctx());
      keys.push(...p.entries.map((e) => e.idempotencyKey));
      eq(L.bal('customer_deposits', '1001'), money(0).minus(v), `books = tag ${v}`);
      eq(L.bal('vodafone_cash'), v, `wallet = tag ${v}`);
    }
    assert.deepStrictEqual(keys, [1, 2, 3, 4, 5].map((n) => `order:1001:deposit:${n}`));
    // The same event planned twice from the same books (queue retry, two devices): one entry.
    const st = R.orderStates(L.entries).get('1001');
    const a = R.planOrder(big({ tags: ['deposit-2000'] }), st, ctx());
    const b = R.planOrder(big({ tags: ['deposit-2000'] }), st, ctx());
    assert.strictEqual(a.entries[0].idempotencyKey, b.entries[0].idempotencyKey);
    L.postAll([...a.entries, ...b.entries]);
    eq(L.bal('customer_deposits', '1001'), -2000, 'posted once');
    // Lower after delivery, or with an opening deposit: no entry, review.
    const d = L.sync(big({ tags: ['deposit-2000', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), ctx());
    assert.ok(d.entries.some((e) => e.sourceType === 'order_delivered'));
    const after = L.sync(big({ tags: ['deposit-200', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), ctx());
    assert.deepStrictEqual(after.entries, []);
    assert.ok(after.reviews.some((r) => /بعد ما الأوردر اتسجّل إنه اتسلّم/.test(r.reason)));
  });

  await test('س1: a bigger deposit posts only the difference; a COD order marked paid is not prepaid', () => {
    const L = new MiniLedger();
    L.sync(depositOrder({ tags: ['deposit-200'] }), ctx());
    const p = L.sync(depositOrder({ tags: ['deposit-200', 'deposit-400'] }), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr customer_deposits 200', 'Dr vodafone_cash 200']]);
    assert.strictEqual(p.entries[0].idempotencyKey, 'order:1001:deposit:2');
    eq(L.bal('customer_deposits', '1001'), -400);
    assert.strictEqual(L.sync(depositOrder({ tags: ['deposit-400'], financialStatus: 'PAID' }), ctx()).entries.length, 0);
  });

  await test('س1ب: an unmapped payment method goes to review; nothing posted for it', () => {
    const L = new MiniLedger();
    const p = L.sync(depositOrder({ tags: [], financialStatus: 'PAID', gateways: ['Paymob'] }), ctx());
    assert.strictEqual(p.entries.length, 0);
    assert.deepStrictEqual(p.reviews.map((r) => r.reason), ['طريقة الدفع مش متربطة بمحفظة']);
  });

  await test('س4/س4ب/س7: exchange, fully paid refusal, return after delivery → review; cancel forfeits', () => {
    const L = new MiniLedger();
    L.sync(depositOrder({ tags: ['deposit-400', 'shipped'] }), ctx());
    let p = L.sync(depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'exchange', returnedAt: '2027-01-13T10:00:00Z' }), ctx());
    assert.deepStrictEqual([p.entries.length, p.reviews[0].reason], [0, 'استبدال: انقل العربون للأوردر الجديد']);
    p = R.planOrder(depositOrder({ tags: ['deposit-400', 'shipped', 'delivered', 'returned'], deliveredAt: '2027-01-12T10:00:00Z', returnedAt: '2027-01-14T10:00:00Z' }), L.state('1001'), ctx());
    assert.deepStrictEqual([p.entries.length, p.reviews[0].reason], [0, 'اترجع بعد ما اتسلّم']);

    const P = new MiniLedger();
    const paid = (over) => depositOrder({ tags: [], financialStatus: 'PAID', gateways: ['InstaPay'], paidAt: '2027-01-08T10:00:00Z', ...over });
    P.sync(paid(), ctx());
    p = P.sync(paid({ tags: ['shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-13T10:00:00Z' }), ctx());
    assert.deepStrictEqual([p.entries.length, p.reviews[0].reason], [0, 'أوردر مدفوع كله واترفض']);

    const C = new MiniLedger();
    C.sync(depositOrder(), ctx());
    p = C.sync(depositOrder({ cancelledAt: '2027-01-09T10:00:00Z' }), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr forfeited_deposits 400', 'Dr customer_deposits 400']]);
    assert.strictEqual(p.entries[0].entryDate, '2027-01-09');
    // Cancelled without a deposit: nothing.
    assert.strictEqual(new MiniLedger().sync(depositOrder({ tags: [], cancelledAt: '2027-01-09T10:00:00Z' }), ctx()).entries.length, 0);
  });

  await test('س1ب: partly paid / partly refunded / refunded with no recorded payment → no entry at all, review', () => {
    for (const status of ['PARTIALLY_PAID', 'PARTIALLY_REFUNDED', 'REFUNDED']) {
      const L = new MiniLedger();
      const p = L.sync(depositOrder({ financialStatus: status, gateways: ['InstaPay'], tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), ctx());
      assert.deepStrictEqual(p.entries, [], status);
      assert.ok(p.reviews.some((r) => /مدفوع جزء أونلاين/.test(r.reason)), status);
    }
    // Paid in full and recorded, then partly refunded: the delivery still posts (nothing left to collect).
    const P = new MiniLedger();
    const paid = (over) => depositOrder({ tags: [], financialStatus: 'PAID', gateways: ['InstaPay'], paidAt: '2027-01-08T10:00:00Z', ...over });
    P.sync(paid(), ctx());
    const d = P.sync(paid({ financialStatus: 'PARTIALLY_REFUNDED', tags: ['shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), ctx());
    assert.ok(d.entries.some((e) => e.sourceType === 'order_delivered'));
    eq(P.bal('courier_receivable'), 0);
  });

  await test('س7: «رجّعت العربون» after the deposit was forfeited: reverse the forfeit, then refund', () => {
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    L.sync(depositOrder({ cancelledAt: '2027-01-09T10:00:00Z' }), ctx());
    const st = L.state('1001');
    L.reverse(st.entries.get('order:1001:forfeit').id);
    const held = L.state('1001').prepaid;
    eq(held, 400);
    L.post(R.refundDraft({ id: '1001', name: '#1001', amount: held, wallet: 'vodafone_cash', day: '2027-01-10' }));
    eq(L.bal('customer_deposits', '1001'), 0); eq(L.bal('vodafone_cash'), 0); eq(L.credit('forfeited_deposits'), 0);
    assert.strictEqual(L.sync(depositOrder({ cancelledAt: '2027-01-09T10:00:00Z' }), ctx()).entries.length, 0, 'not forfeited again');
  });

  await test('س13: product without a cost → delivery posted, cost waits in review; posted once known', () => {
    const L = new MiniLedger();
    const o = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', items: [{ title: 'جديد', variantId: 'vNew', price: 600, quantity: 2 }] });
    let p = L.sync(o, ctx());
    assert.deepStrictEqual(p.entries.map((e) => e.sourceType), ['order_deposit', 'order_delivered']);
    assert.deepStrictEqual(p.reviews.map((r) => [r.reason, r.products]), [['منتج من غير تكلفة', ['جديد']]]);
    const withCost = { ...ctx(), costOf: () => money(240) };
    p = L.sync(o, withCost);
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr inventory 480', 'Dr cogs 480']]);
    assert.strictEqual(p.entries[0].entryDate, '2027-01-12', 'month still open: dated at delivery');
    // Month closed meanwhile: dated today.
    const M = new MiniLedger();
    M.sync(o, ctx());
    p = M.sync(o, { ...withCost, closedThrough: '2027-01-31', today: '2027-02-03' });
    assert.strictEqual(p.entries[0].entryDate, '2027-02-03');
  });

  await test('closed periods: an event in a closed month is not posted; it goes to review', () => {
    const L = new MiniLedger();
    L.sync(depositOrder({ tags: ['deposit-400', 'shipped'] }), ctx());
    const o = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' });
    const p = L.sync(o, ctx({ closedThrough: '2027-01-31', today: '2027-02-02' }));
    assert.strictEqual(p.entries.length, 0);
    assert.deepStrictEqual(p.reviews.map((r) => r.reason), ['الشهر مقفول']);
    // Reopened → posted normally.
    assert.strictEqual(L.sync(o, ctx({ today: '2027-02-02' })).entries.length, 2);
  });

  await test('س3: the delivery waits until the prepaid entries are recorded (paid entry blocked in a closed month)', () => {
    const L = new MiniLedger();
    const paid = (over) => depositOrder({ tags: [], financialStatus: 'PAID', gateways: ['InstaPay'], paidAt: '2027-01-30T10:00:00Z', createdAt: '2027-01-30T09:00:00Z', ...over });
    const o = paid({ tags: ['shipped', 'delivered'], deliveredAt: '2027-02-02T09:00:00Z' });
    // January closed before the paid entry was posted: no entry at all, two reviews.
    let p = L.sync(o, ctx({ closedThrough: '2027-01-31', today: '2027-02-03' }));
    assert.deepStrictEqual(p.entries.map((e) => e.sourceType), [], 'no delivery while the payment is missing');
    assert.ok(p.reviews.some((r) => r.reason === 'الشهر مقفول'));
    assert.ok(p.reviews.some((r) => r.reason === 'التسليم مستني قيد الدفع يتسجّل الأول'));
    eq(L.bal('courier_receivable'), 0, 'Black Horse never shows owing a paid order');
    // January reopened: the payment posts, then the delivery, nothing to collect.
    p = L.sync(o, ctx({ today: '2027-02-03' }));
    assert.deepStrictEqual(p.entries.map((e) => e.sourceType), ['order_paid', 'order_delivered', 'order_cogs']);
    eq(L.bal('courier_receivable'), 0); eq(L.bal('customer_deposits', '1001'), 0); eq(L.bal('bank'), 1270);

    // A deposit that can't be posted (lowered below its opening deposit) holds the delivery too.
    const D = new MiniLedger();
    D.post(R.openingDepositDraft({ id: '1001', name: '#1001', amount: '400', booksStart: '2027-01-01' }));
    const old = depositOrder({ createdAt: '2026-12-20T10:00:00Z', tags: ['deposit-300', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' });
    p = D.sync(old, ctx());
    assert.deepStrictEqual(p.entries.map((e) => e.sourceType), []);
    assert.ok(p.reviews.some((r) => r.reason === 'العربون قلّ عن العربون الافتتاحي'));
    assert.ok(p.reviews.some((r) => r.reason === 'التسليم مستني قيد العربون يتسجّل الأول'));
    // Tag fixed back to 400: the delivery posts with the 400 from the books.
    p = D.sync({ ...old, tags: ['deposit-400', 'shipped', 'delivered'] }, ctx());
    assert.deepStrictEqual(p.entries.map((e) => e.sourceType), ['order_delivered', 'order_cogs']);
    eq(D.bal('courier_receivable'), 870);
  });

  await test('balancing: every planned entry balances; rounding ≤ 0.01 goes to rounding_diff (س15)', () => {
    const o = depositOrder({ total: 1269.995, tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' });
    const p = R.planOrder(o, R.emptyState(), ctx());
    for (const e of p.entries) assert.ok(E.validateEntry(e).ok, e.idempotencyKey);
    const draft = { entryDate: '2027-01-01', lines: [{ account: { key: 'cash' }, debit: '10.005', credit: '0' }, { account: { key: 'sales_revenue' }, debit: '0', credit: '10' }] };
    assert.deepStrictEqual(lineSet(R.balanced(draft)), ['Cr rounding_diff 0.005', 'Cr sales_revenue 10', 'Dr cash 10.005']);
    assert.strictEqual(R.balanced({ ...draft, lines: [draft.lines[0], { ...draft.lines[1], credit: '9' }] }), null, 'bigger difference → review');
    const extra = R.planOrder(depositOrder({ total: 1400, tags: ['deposit-400', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), R.emptyState(), ctx());
    assert.ok(extra.reviews.some((r) => r.reason === 'إجمالي الأوردر أكبر من المنتجات + الشحن'));
  });

  await test('reversal: mirrored lines bring every balance back; the key stays used', () => {
    const L = new MiniLedger();
    L.sync(depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), ctx());
    const del = L.state('1001').entries.get('order:1001:delivered').id;
    L.reverse(del);
    eq(L.bal('courier_receivable'), 0); eq(L.credit('sales_revenue'), 0); eq(L.bal('customer_deposits', '1001'), -400);
    assert.throws(() => L.reverse(del), /already reversed/);
    assert.ok(L.state('1001').keys.has('order:1001:delivered'));
    assert.strictEqual(L.state('1001').delivered, null);
  });

  await test('changed after posting: a later price change goes to review, no new entry', () => {
    const L = new MiniLedger();
    L.sync(depositOrder({ tags: ['deposit-400', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), ctx());
    const p = L.sync(depositOrder({ tags: ['deposit-400', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', items: [{ title: 'خمار', variantId: 'v600', price: 550, quantity: 2 }], total: 1170 }), ctx());
    assert.deepStrictEqual([p.entries.length, p.reviews.map((r) => r.reason)], [0, ['الأوردر اتغيّر بعد ما اتسجّل']]);
  });

  await test('before the books start: nothing is posted for events dated earlier', () => {
    const L = new MiniLedger();
    assert.strictEqual(L.sync(depositOrder({ createdAt: '2027-01-08T10:00:00Z' }), ctx({ today: '2026-12-20' })).entries.length, 0);
    const old = depositOrder({ createdAt: '2026-11-01T10:00:00Z', tags: ['deposit-400', 'delivered'], deliveredAt: '2026-11-05T10:00:00Z' });
    assert.deepStrictEqual(L.sync(old, ctx()), { entries: [], reviews: [], facts: L.sync(old, ctx()).facts });
  });

  await test('س6 without fee columns: expected COD − received counts as shipping costs', () => {
    const st = R.planSettlement({ ref: 'X', day: '2027-01-15', wallet: 'vodafone_cash', received: 800, expectedCod: 870 });
    assert.deepStrictEqual(st.map(lineSet), [['Cr courier_receivable 800', 'Dr vodafone_cash 800'], ['Cr courier_receivable 70', 'Dr shipping_costs 70']]);
    assert.throws(() => R.planSettlement({ ref: '', day: '2027-01-15', received: 1 }), /رقم التحويل/);
    assert.throws(() => R.planSettlement({ ref: 'Y', day: '2027-01-15', received: 1 }), /المحفظة/);
  });

  await test('س8–س12: expenses, suppliers, transfers, card, partners, profit share', () => {
    const L = new MiniLedger();
    const sup = '11111111-1111-4111-8111-111111111111';
    const capA = '22222222-2222-4222-8222-222222222222';
    const capB = '33333333-3333-4333-8333-333333333333';
    const drawA = '44444444-4444-4444-8444-444444444444';
    L.post(R.expenseDraft({ day: '2027-01-02', category: 'rent', amount: 3000, paidFrom: 'cash', key: 'test:x1' }));
    L.post(R.expenseDraft({ day: '2027-01-02', category: 'materials', amount: 1000, paidFrom: 'card_payable', key: 'test:x2' }));
    L.post(R.supplierPurchaseDraft({ day: '2027-01-03', supplierAccountId: sup, amount: 2000, category: 'tailoring', key: 'test:x3' }));
    L.post(R.supplierPaymentDraft({ day: '2027-01-04', supplierAccountId: sup, wallet: 'bank', amount: 1500, key: 'test:x4' }));
    L.post(R.transferDraft({ day: '2027-01-05', from: 'vodafone_cash', to: 'bank', amount: 500, fee: 5, key: 'test:x5' }));
    L.post(R.cardPaymentDraft({ day: '2027-01-06', wallet: 'bank', amount: 1000, key: 'test:x6' }));
    L.post(R.partnerDraft({ day: '2027-01-01', kind: 'capital', accountId: capA, wallet: 'bank', amount: 10000, key: 'test:x7' }));
    L.post(R.partnerDraft({ day: '2027-01-07', kind: 'drawing', accountId: drawA, wallet: 'cash', amount: 700, key: 'test:x8' }));
    eq(L.bal('rent'), 3000); eq(L.bal('inventory'), 3000); eq(L.credit(sup), 500); eq(L.bal('card_payable'), 0);
    eq(L.bal('vodafone_cash'), -505); eq(L.bal('other_expenses'), 5); eq(L.credit(capA), 10000); eq(L.bal(drawA), 700);
    eq(L.bal('bank'), 10000 + 500 - 1500 - 1000);
    const ps = R.profitShareDraft({ day: '2027-12-31', year: 2027, profit: '1000.01', partners: [{ capitalAccountId: capA, share: 60 }, { capitalAccountId: capB, share: 40 }] });
    assert.deepStrictEqual(lineSet(ps), [`Cr ${capA} 600.01`, `Cr ${capB} 400`, 'Dr retained_earnings 1000.01']);
    assert.throws(() => R.profitShareDraft({ day: '2027-12-31', year: 2027, profit: 10, partners: [{ capitalAccountId: capA, share: 50 }] }), /100%/);
    assert.throws(() => R.expenseDraft({ day: '2027-01-02', category: 'nope', amount: 1, paidFrom: 'cash' }), /نوع المصروف/);
    assert.throws(() => R.transferDraft({ day: '2027-01-02', from: 'bank', to: 'bank', amount: 1 }), /مختلفين/);
  });

  await test('س11: Meta ads per day on the card; non-EGP → review; a changed day → reverse + repost', () => {
    const parseAmount = (v) => { const n = Number(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
    const table = [['Day', 'Campaign name', 'Amount spent (EGP)'], ['2027-01-03', 'A', '100.50'], ['2027-01-03', 'B', '49.50'], ['04/01/2027', 'A', '80'], ['', 'Total', '230']];
    const parsed = R.parseMetaSpend(table, parseAmount);
    assert.deepStrictEqual([parsed.currency, parsed.days], ['EGP', [{ day: '2027-01-03', amount: '150.00' }, { day: '2027-01-04', amount: '80.00' }]]);
    const base = { booksStart: '2027-01-01', today: '2027-01-10' };
    let plan = R.planMetaSpend(parsed.days, { ...base, currency: parsed.currency });
    assert.deepStrictEqual(plan.post.map(lineSet), [['Cr card_payable 150', 'Dr ads_meta 150'], ['Cr card_payable 80', 'Dr ads_meta 80']]);
    assert.strictEqual(plan.post[0].idempotencyKey, 'meta:2027-01-03:150.00');
    const L = new MiniLedger();
    const ids = L.postAll(plan.post);
    const recorded = new Map([['2027-01-03', { id: ids[0], amount: '150' }], ['2027-01-04', { id: ids[1], amount: '80' }]]);
    plan = R.planMetaSpend([{ day: '2027-01-03', amount: '150.00' }, { day: '2027-01-04', amount: '95.00' }], { ...base, recorded });
    assert.deepStrictEqual([plan.reverse.map((r) => r.id), plan.post.map((p) => p.idempotencyKey)], [[ids[1]], ['meta:2027-01-04:95.00']]);
    plan.reverse.forEach((r) => L.reverse(r.id)); L.postAll(plan.post);
    eq(L.bal('ads_meta'), 245);
    const usd = R.planMetaSpend(parsed.days, { ...base, currency: 'USD' });
    assert.deepStrictEqual([usd.post.length, usd.reviews[0].reason], [0, 'ملف الإعلانات مش بالجنيه المصري']);
    assert.strictEqual(R.parseMetaSpend([['Day', 'Amount spent', 'Currency'], ['2027-01-03', '5', 'USD'], ['2027-01-04', '5', 'EGP']], parseAmount).currency, 'MIXED');
    const closed = R.planMetaSpend([{ day: '2027-01-03', amount: '1' }], { ...base, closedThrough: '2027-01-31' });
    assert.deepStrictEqual([closed.post.length, closed.reviews[0].reason], [0, 'الشهر مقفول']);
  });

  await test('س1 F3: a lowered deposit goes back to the wallet(s) it was recorded in, last one first — not the wallet saved now', () => {
    const L = new MiniLedger();
    const o = (tag, wallet) => depositOrder({ total: 2270, tags: [`deposit-${tag}`], depositWallet: wallet });
    L.sync(o(2000, 'vodafone_cash'), ctx());
    let p = L.sync(o(200, 'cash'), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr vodafone_cash 1800', 'Dr customer_deposits 1800']]);
    eq(L.bal('vodafone_cash'), 200); eq(L.bal('cash'), 0);
    // Two wallets: 200 Vodafone, then +300 on the bank; lowered to 100 → 300 from the bank, 100 from Vodafone.
    const L2 = new MiniLedger();
    L2.sync(o(200, 'vodafone_cash'), ctx());
    L2.sync(o(500, 'bank'), ctx());
    p = L2.sync(o(100, 'cash'), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr bank 300', 'Cr vodafone_cash 100', 'Dr customer_deposits 400']]);
    eq(L2.bal('bank'), 0); eq(L2.bal('vodafone_cash'), 100); eq(L2.bal('cash'), 0);
    eq(L2.credit('customer_deposits', '1001'), 100);
    // A reversed deposit entry no longer counts for its wallet.
    const L3 = new MiniLedger();
    L3.sync(o(200, 'vodafone_cash'), ctx());
    L3.sync(o(500, 'bank'), ctx());
    L3.reverse(L3.entries.find((e) => e.idempotency_key === 'order:1001:deposit:2').id, true);
    p = L3.sync(o(500, 'bank'), ctx());
    assert.deepStrictEqual(p.entries.map((e) => [e.idempotencyKey, lineSet(e)]), [['order:1001:deposit:3', ['Cr customer_deposits 300', 'Dr bank 300']]]);
    p = L3.sync(o(150, 'cash'), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr bank 300', 'Cr vodafone_cash 50', 'Dr customer_deposits 350']]);
  });

  await test('س1 F7: a deposit changed after the order was closed out (forfeit, refund, delivery) → review, never posted', () => {
    const refused = (tag) => depositOrder({ tags: [`deposit-${tag}`, 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' });
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    L.sync(refused(400), ctx());
    for (const [tag, key] of [[500, 'order:1001:deposit_after_close'], [300, 'order:1001:deposit_lowered_late']]) {
      const p = L.sync(refused(tag), ctx());
      assert.deepStrictEqual([p.entries, p.reviews.map((r) => r.key)], [[], [key]], String(tag));
    }
    eq(L.credit('customer_deposits', '1001'), 0);
    // After «رجّعت العربون» too.
    const L2 = new MiniLedger();
    L2.sync(depositOrder({ cancelledAt: '2027-01-09T10:00:00Z', tags: ['deposit-400'] }), ctx());
    L2.reverse(L2.entries.find((e) => e.idempotency_key === 'order:1001:forfeit').id);
    L2.post(R.refundDraft({ id: '1001', name: '#1001', amount: '400', wallet: 'vodafone_cash', day: '2027-01-10' }));
    const p = L2.sync(depositOrder({ cancelledAt: '2027-01-09T10:00:00Z', tags: ['deposit-450'] }), ctx());
    assert.deepStrictEqual([p.entries, p.reviews.map((r) => r.key)], [[], ['order:1001:deposit_after_close']]);
  });

  await test('س1/س4 F5: the new order of an exchange — no tag: nothing; tag above the moved deposit: the difference; tag below: review and the delivery waits', () => {
    const moved = (L) => L.post({ entryDate: '2027-01-04', description: 'نقل عربون', sourceType: 'deposit_move', idempotencyKey: 'order:999:exchange',
      lines: [{ account: { key: 'customer_deposits' }, debit: '400', credit: '0', orderRef: '999' }, { account: { key: 'customer_deposits' }, debit: '0', credit: '400', orderRef: '2002' }] });
    const o = (over = {}) => depositOrder({ id: 'gid://shopify/Order/2002', legacyId: '2002', name: '#2002', ...over });
    const dlv = (tags) => o({ tags: [...tags, 'shipped', 'delivered'], deliveredAt: '2027-01-09T09:00:00Z' });
    // No tag: nothing for the deposit; the delivery clears the 400 moved in.
    let L = new MiniLedger(); moved(L);
    let p = L.sync(dlv([]), ctx());
    assert.deepStrictEqual([p.entries.map((e) => e.sourceType), p.reviews], [['order_delivered', 'order_cogs'], []]);
    eq(L.credit('customer_deposits', '2002'), 0);
    // Tag 500 (400 moved + 100 new): only the 100.
    L = new MiniLedger(); moved(L);
    p = L.sync(o({ tags: ['deposit-500'] }), ctx());
    assert.deepStrictEqual(p.entries.map(lineSet), [['Cr customer_deposits 100', 'Dr vodafone_cash 100']]);
    // Tag 200 < 400 moved: review, nothing posted, the delivery waits.
    L = new MiniLedger(); moved(L);
    p = L.sync(dlv(['deposit-200']), ctx());
    assert.deepStrictEqual([p.entries, p.reviews.map((r) => r.key)], [[], ['order:2002:deposit_below_moved', 'order:2002:delivery_waits']]);
    eq(L.credit('customer_deposits', '2002'), 400);
    // Tag corrected to 400: the delivery goes.
    p = L.sync(dlv(['deposit-400']), ctx());
    assert.deepStrictEqual([p.entries.map((e) => e.sourceType), p.reviews], [['order_delivered', 'order_cogs'], []]);
  });

  await test('س7 F2: cancelled after delivery → «اتلغى بعد ما اتسلّم», no forfeit, no new entry', () => {
    const dlv = (over = {}) => depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-09T09:00:00Z', ...over });
    // Delivery posted, then cancelled in Shopify.
    const L = new MiniLedger();
    L.sync(dlv(), ctx());
    const n = L.entries.length;
    let p = L.sync(dlv({ cancelledAt: '2027-01-12T10:00:00Z' }), ctx({ today: '2027-01-12' }));
    assert.deepStrictEqual([p.entries, p.reviews.map((r) => [r.key, r.reason])], [[], [['order:1001:cancelled_after_delivery', 'اتلغى بعد ما اتسلّم']]]);
    assert.strictEqual(L.entries.length, n);
    // «delivered» and cancelled before the delivery was posted: the deposit is recorded, nothing else.
    const L2 = new MiniLedger();
    L2.sync(depositOrder(), ctx());
    p = L2.sync(dlv({ cancelledAt: '2027-01-09T12:00:00Z' }), ctx());
    assert.deepStrictEqual([p.entries, p.reviews.map((r) => r.key)], [[], ['order:1001:cancelled_after_delivery']]);
    eq(L2.credit('customer_deposits', '1001'), 400);
    eq(L2.credit('forfeited_deposits'), 0);
    // A plain cancellation (never delivered) still forfeits the deposit (س7).
    const L3 = new MiniLedger();
    L3.sync(depositOrder(), ctx());
    p = L3.sync(depositOrder({ cancelledAt: '2027-01-09T12:00:00Z' }), ctx());
    assert.deepStrictEqual(p.entries.map((e) => e.idempotencyKey), ['order:1001:forfeit']);
  });

  await test('س1 F8: the deposit is dated satr.deposit_at (else the day seen), never after the delivery / return / cancel day', () => {
    const plan = (over, c = {}) => R.planOrder(depositOrder(over), R.emptyState(), ctx(c)).entries.map((e) => e.entryDate);
    assert.deepStrictEqual(plan({ depositAt: '2027-01-08' }), ['2027-01-08'], 'deposit_at');
    assert.deepStrictEqual(plan({}), ['2027-01-10'], 'no deposit_at: today');
    assert.deepStrictEqual(plan({ depositAt: '2027-01-20' }), ['2027-01-10'], 'deposit_at in the future: today');
    // Seen after the delivery (Jan 31), today Feb 2: dated Jan 31, same month as the delivery.
    const late = { tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-31T10:00:00Z' };
    assert.deepStrictEqual(plan(late, { today: '2027-02-02' }), ['2027-01-31']);
    assert.deepStrictEqual(plan({ ...late, depositAt: '2027-02-01' }, { today: '2027-02-02' }), ['2027-01-31'], 'never after the delivery');
    assert.deepStrictEqual(plan({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' }), ['2027-01-09', '2027-01-09'], 'deposit and forfeit, both on the return day');
    assert.deepStrictEqual(plan({ cancelledAt: '2027-01-09T10:00:00Z' }), ['2027-01-09', '2027-01-09']);
    // That day in a closed month: «الشهر مقفول», no entry (and the delivery waits for it).
    const p = R.planOrder(depositOrder(late), R.emptyState(), ctx({ today: '2027-02-02', closedThrough: '2027-01-31' }));
    assert.deepStrictEqual([p.entries.length, p.reviews.map((r) => r.key)], [0, ['order:1001:closed:deposit', 'order:1001:delivery_waits']]);
    // The whole order on one ledger: deposits never below zero at the month end.
    const L = new MiniLedger();
    L.sync(depositOrder(late), ctx({ today: '2027-02-02' }));
    assert.ok(L.entries.every((e) => e.entry_date <= '2027-01-31'));
    eq(L.credit('customer_deposits', '1001'), 0);
  });

  await test('§4 F6: a discount added or changed after the delivery was posted → «الأوردر اتغيّر», no new entry', () => {
    const L = new MiniLedger();
    const dlv = (over = {}) => depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-09T09:00:00Z', ...over });
    L.sync(dlv(), ctx());
    let p = L.sync(dlv({ total: 1170 }), ctx());
    assert.deepStrictEqual([p.entries, p.reviews.map((r) => [r.key, r.reason])], [[], [['order:1001:changed', 'الأوردر اتغيّر بعد ما اتسجّل']]]);
    assert.strictEqual(L.sync(dlv(), ctx()).reviews.length, 0, 'back to the posted total: no review');
    // Posted with a discount; the discount later removed.
    const L2 = new MiniLedger();
    L2.sync(dlv({ total: 1170 }), ctx());
    assert.strictEqual(L2.sync(dlv({ total: 1170 }), ctx()).reviews.length, 0);
    assert.deepStrictEqual(L2.sync(dlv(), ctx()).reviews.map((r) => r.key), ['order:1001:changed']);
  });

  await test('س3 F4: the delivery never goes in the same pass as the deposit / payment it clears, nor while one is queued (no review)', () => {
    const delivered = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-09T09:00:00Z' });
    let p = R.planOrder(delivered, R.emptyState(), ctx());
    assert.deepStrictEqual([p.entries.map((e) => e.sourceType), p.deferred, p.reviews], [['order_deposit'], true, []]);
    // A paid order too.
    const paid = depositOrder({ tags: ['shipped', 'delivered'], deliveredAt: '2027-01-09T09:00:00Z', financialStatus: 'PAID', gateways: ['InstaPay'], paidAt: '2027-01-08T11:00:00Z' });
    p = R.planOrder(paid, R.emptyState(), ctx());
    assert.deepStrictEqual([p.entries.map((e) => e.sourceType), p.deferred], [['order_paid'], true]);
    // The deposit is only queued on this device (not confirmed): the delivery waits.
    const queued = [{ id: 'queued:1', idempotency_key: 'order:1001:deposit:1', status: 'posted', source_type: 'order_deposit',
      lines: [{ account_key: 'vodafone_cash', debit: '400', credit: '0', order_ref: '1001' }, { account_key: 'customer_deposits', debit: '0', credit: '400', order_ref: '1001' }] }];
    p = R.planOrder(delivered, R.orderStates(queued).get('1001'), ctx());
    assert.deepStrictEqual([p.entries, p.deferred, p.reviews], [[], true, []]);
    // Confirmed by the database: the delivery goes.
    p = R.planOrder(delivered, R.orderStates([{ ...queued[0], id: 'e1' }]).get('1001'), ctx());
    assert.deepStrictEqual(p.entries.map((e) => e.sourceType), ['order_delivered', 'order_cogs']);
    // The review's scenario: the other device's 400 is in the books, the tag says 500 → +100 first, then the delivery of 500.
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    p = L.sync(depositOrder({ tags: ['deposit-500', 'shipped', 'delivered'], deliveredAt: '2027-01-09T09:00:00Z' }), ctx());
    assert.deepStrictEqual(p.entries.map((e) => e.idempotencyKey), ['order:1001:deposit:2', 'order:1001:delivered', 'order:1001:cogs']);
    eq(L.credit('customer_deposits', '1001'), 0);
  });

  await test('§4 «اعكس وأعد الحساب»: a reversed delivery, cost, full payment or forfeit is posted again from the order (#2, #3)', () => {
    const L = new MiniLedger();
    const deliveredO = (over = {}) => depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', ...over });
    L.sync(depositOrder(), ctx());
    L.sync(deliveredO(), ctx({ today: '2027-01-12' }));
    const key = (k) => L.entries.find((e) => e.idempotency_key === k);
    // The delivery is reversed: the next sync posts it again, from the order as it is now (a discount was added).
    L.reverse(key('order:1001:delivered').id, true);
    let p = L.sync(deliveredO({ total: 1170 }), ctx({ today: '2027-01-13' }));
    assert.deepStrictEqual(p.entries.map((e) => e.idempotencyKey), ['order:1001:delivered#2']);
    assert.deepStrictEqual(lineSet(p.entries[0]), ['Cr sales_revenue 1200', 'Cr shipping_income 70', 'Dr courier_receivable 770', 'Dr customer_deposits 400', 'Dr sales_discounts 100']);
    eq(L.credit('customer_deposits', '1001'), 0);
    assert.strictEqual(L.sync(deliveredO({ total: 1170 }), ctx({ today: '2027-01-13' })).entries.length, 0, 'once only');
    // Reversed again → #3.
    L.reverse(key('order:1001:delivered#2').id, true);
    assert.deepStrictEqual(L.sync(deliveredO({ total: 1170 }), ctx({ today: '2027-01-14' })).entries.map((e) => e.idempotencyKey), ['order:1001:delivered#3']);
    // The cost (wrong cost): reposted with the cost known now.
    COST.set('v600', '260');
    L.reverse(key('order:1001:cogs').id, true);
    p = L.sync(deliveredO({ total: 1170 }), ctx({ today: '2027-01-14' }));
    assert.deepStrictEqual(p.entries.map((e) => [e.idempotencyKey, lineSet(e)]), [['order:1001:cogs#2', ['Cr inventory 520', 'Dr cogs 520']]]);
    COST.set('v600', '250');
    eq(L.bal('cogs'), 520);
    // No longer delivered (tag removed after the reversal): nothing posted again.
    const L2 = new MiniLedger();
    L2.sync(depositOrder(), ctx());
    L2.sync(deliveredO(), ctx({ today: '2027-01-12' }));
    L2.reverse(L2.entries.find((e) => e.idempotency_key === 'order:1001:delivered').id, true);
    assert.deepStrictEqual(L2.sync(depositOrder({ tags: ['deposit-400', 'shipped'] }), ctx({ today: '2027-01-13' })).entries, []);
    // A full payment and a forfeit.
    const L3 = new MiniLedger();
    const paidO = { id: 'gid://shopify/Order/1002', legacyId: '1002', name: '#1002', createdAt: '2027-01-08T10:00:00Z', total: 900, shipping: 70, financialStatus: 'PAID', gateways: ['InstaPay'], paidAt: '2027-01-08T11:00:00Z', items: [{ title: 'x', variantId: 'v830', price: 830, quantity: 1 }], tags: [], manualPosting: false };
    L3.sync(paidO, ctx());
    L3.reverse(L3.entries.find((e) => e.idempotency_key === 'order:1002:paid').id, true);
    assert.deepStrictEqual(L3.sync(paidO, ctx()).entries.map((e) => e.idempotencyKey), ['order:1002:paid#2']);
    eq(L3.credit('customer_deposits', '1002'), 900);
    const L4 = new MiniLedger();
    const refused = depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' });
    L4.sync(depositOrder(), ctx());
    L4.sync(refused, ctx());
    L4.reverse(L4.entries.find((e) => e.idempotency_key === 'order:1001:forfeit').id, true);
    assert.deepStrictEqual(L4.sync(refused, ctx()).entries.map((e) => e.idempotencyKey), ['order:1001:forfeit#2']);
    eq(L4.credit('forfeited_deposits'), 400);
    // A reversal in a closed month: «محتاج مراجعة», no entry.
    const L5 = new MiniLedger();
    L5.sync(depositOrder(), ctx());
    L5.sync(deliveredO(), ctx({ today: '2027-01-12' }));
    L5.reverse(L5.entries.find((e) => e.idempotency_key === 'order:1001:delivered').id, true);
    p = L5.sync(deliveredO(), ctx({ today: '2027-02-03', closedThrough: '2027-01-31' }));
    assert.deepStrictEqual([p.entries.length, p.reviews.map((r) => r.reason)], [0, ['الشهر مقفول']]);
    // A reversal NOT marked «أعد الحساب» (N3): never posted again; «محتاج مراجعة» until a manual entry carries the order.
    const L7 = new MiniLedger();
    L7.sync(depositOrder(), ctx());
    L7.sync(deliveredO(), ctx({ today: '2027-01-12' }));
    L7.reverse(L7.entries.find((e) => e.idempotency_key === 'order:1001:delivered').id);
    p = L7.sync(deliveredO(), ctx({ today: '2027-01-13' }));
    assert.deepStrictEqual([p.entries, p.reviews.map((r) => r.key)], [[], ['order:1001:reversed']]);
    L7.post({ entryDate: '2027-01-13', description: 'تسليم #1001', sourceType: 'manual', idempotencyKey: 'app:m1',
      lines: [{ account: { key: 'customer_deposits' }, debit: '400', credit: '0', orderRef: '1001' }, { account: { key: 'courier_receivable' }, debit: '870', credit: '0', orderRef: '1001' },
        { account: { key: 'sales_revenue' }, debit: '0', credit: '1200', orderRef: '1001' }, { account: { key: 'shipping_income' }, debit: '0', credit: '70', orderRef: '1001' }] });
    p = L7.sync(deliveredO(), ctx({ today: '2027-01-14' }));
    assert.deepStrictEqual([p.entries, p.reviews], [[], []]);
    eq(L7.credit('sales_revenue'), 1200);
  });

  await test('§4 M2: «اعكس وأعد الحساب» on a deposit CORRECTION of a delivered order re-posts the correction to the same wallet', () => {
    const L = new MiniLedger();
    L.sync(depositOrder({ tags: ['deposit-1000'] }), ctx());
    L.sync(depositOrder(), ctx());
    const deliveredO = depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' });
    L.sync(deliveredO, ctx({ today: '2027-01-12' }));
    L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:deposit:2').id, true);
    const p = L.sync(deliveredO, ctx({ today: '2027-01-13' }));
    assert.deepStrictEqual([p.entries.map((e) => [e.idempotencyKey, lineSet(e)]), p.reviews], [[['order:1001:deposit:3', ['Cr vodafone_cash 600', 'Dr customer_deposits 600']]], []]);
    eq(L.credit('customer_deposits', '1001'), 0);
    eq(L.bal('vodafone_cash'), 400);
    // The tag really lowered after the delivery is still a review, not a correction.
    const q = L.sync(depositOrder({ tags: ['deposit-300', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }), ctx({ today: '2027-01-14' }));
    assert.deepStrictEqual([q.entries, q.reviews.map((r) => r.key)], [[], ['order:1001:deposit_lowered_late']]);
  });

  await test('§4 R1: a deposit correction reversed «هسجّله بإيدي» and entered by hand is never taken back again automatically (delivered or not)', () => {
    const m = (k, d, c) => ({ account: { key: k }, debit: String(d), credit: String(c), orderRef: '1001' });
    for (const delivered of [true, false]) {
      const L = new MiniLedger();
      L.sync(depositOrder({ tags: ['deposit-1000'] }), ctx());
      L.sync(depositOrder(), ctx());
      const o = delivered ? depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z' }) : depositOrder();
      if (delivered) L.sync(o, ctx({ today: '2027-01-12' }));
      L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:deposit:2').id); // wrong wallet: «هسجّله بإيدي»
      L.post({ entryDate: '2027-01-13', description: 'تصحيح عربون #1001', sourceType: 'manual', idempotencyKey: 'app:c-1001', lines: [m('customer_deposits', 600, 0), m('cash', 0, 600)] });
      const p = L.sync(o, ctx({ today: '2027-01-14' }));
      assert.deepStrictEqual([p.entries, p.reviews.map((r) => r.key)], [[], ['order:1001:deposit_lowered_by_hand']], delivered ? 'delivered' : 'not delivered');
      eq(L.bal('vodafone_cash'), 1000);
      eq(L.bal('cash'), -600);
    }
  });

  await test('س7 M5: a mistaken «رجّعت العربون» reversed → the refused order\'s deposit is forfeited again (forfeit#2)', () => {
    const refused = depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' });
    for (const marked of [false, true]) { // books.refund marks the forfeit's reversal «أعد الحساب» since 2.0.5; older ones are not
      const L = new MiniLedger();
      L.sync(depositOrder(), ctx());
      L.sync(refused, ctx());
      L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:forfeit').id, marked);
      L.post(R.refundDraft({ id: '1001', name: '#1001', amount: '400', wallet: 'vodafone_cash', day: '2027-01-10' }));
      assert.deepStrictEqual(L.sync(refused, ctx()).entries, [], 'refund live: nothing');
      L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:refund').id, true);
      const p = L.sync(refused, ctx());
      assert.deepStrictEqual([p.entries.map((e) => e.idempotencyKey), p.reviews], [['order:1001:forfeit#2'], []]);
      eq(L.credit('customer_deposits', '1001'), 0);
      eq(L.credit('forfeited_deposits'), 400);
    }
  });

  await test('§4 R5: after a reversed refund re-posted the forfeit, that forfeit reversed «هسجّله بإيدي» is not posted again', () => {
    const refused = depositOrder({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-09T10:00:00Z' });
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    L.sync(refused, ctx());
    L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:forfeit').id);
    L.post(R.refundDraft({ id: '1001', name: '#1001', amount: '400', wallet: 'vodafone_cash', day: '2027-01-10' }));
    L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:refund').id, true);
    assert.deepStrictEqual(L.sync(refused, ctx()).entries.map((e) => e.idempotencyKey), ['order:1001:forfeit#2']);
    L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:forfeit#2').id); // «هسجّله بإيدي»
    L.post({ entryDate: '2027-01-11', description: 'رجّعت 250 من العربون', sourceType: 'manual', idempotencyKey: 'app:r-1001',
      lines: [{ account: { key: 'customer_deposits' }, debit: '250', credit: '0', orderRef: '1001' }, { account: { key: 'cash' }, debit: '0', credit: '250', orderRef: '1001' }] });
    const p = L.sync(refused, ctx());
    assert.deepStrictEqual([p.entries, p.reviews], [[], []]);
    eq(L.credit('forfeited_deposits'), 0);
  });

  await test('§4 M1: a stage entered by hand with «رقم الأوردر» counts as done when «قيوده يدوي» is removed; the stages with no entry still post', () => {
    const L = new MiniLedger();
    const deliveredO = (over = {}) => depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', ...over });
    L.sync(depositOrder(), ctx());
    assert.deepStrictEqual(L.sync(deliveredO({ manualPosting: true }), ctx({ today: '2027-01-12' })).entries, []);
    const m = (k, d, c) => ({ account: { key: k }, debit: String(d), credit: String(c), orderRef: '1001' });
    L.post({ entryDate: '2027-01-12', description: 'تسليم #1001 يدوي', sourceType: 'manual', idempotencyKey: 'app:m-1001',
      lines: [m('customer_deposits', 400, 0), m('courier_receivable', 870, 0), m('sales_revenue', 0, 1200), m('shipping_income', 0, 70)] });
    // Mark removed: the delivery was posted by hand (no automatic one); the cost has no entry, so it posts.
    const p = L.sync(deliveredO(), ctx({ today: '2027-01-14' }));
    assert.deepStrictEqual([p.entries.map((e) => e.idempotencyKey), p.reviews], [['order:1001:cogs'], []]);
    eq(L.credit('sales_revenue'), 1200);
    // The same manual entry WITHOUT the order number is not linked to the order: the delivery posts (nothing to tell it apart).
    const L2 = new MiniLedger();
    L2.sync(depositOrder(), ctx());
    L2.post({ entryDate: '2027-01-12', description: 'x', sourceType: 'manual', idempotencyKey: 'app:m-x',
      lines: [{ account: { key: 'courier_receivable' }, debit: '10', credit: '0' }, { account: { key: 'sales_revenue' }, debit: '0', credit: '10' }] });
    assert.deepStrictEqual(L2.sync(deliveredO(), ctx({ today: '2027-01-14' })).entries.map((e) => e.idempotencyKey), ['order:1001:delivered', 'order:1001:cogs']);
  });

  await test('§4 R2: a deposit raised while the order was marked, with the delivery entered by hand, posts the extra when the mark is removed', () => {
    const m = (k, d, c) => ({ account: { key: k }, debit: String(d), credit: String(c), orderRef: '1001' });
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:deposit:1').id); // «هسجّله بإيدي»
    L.post({ entryDate: '2027-01-08', description: 'عربون #1001', sourceType: 'manual', idempotencyKey: 'app:d-1001', lines: [m('cash', 400, 0), m('customer_deposits', 0, 400)] });
    const deliveredO = (over = {}) => depositOrder({ tags: ['deposit-600', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', ...over });
    assert.deepStrictEqual(L.sync(deliveredO({ manualPosting: true }), ctx({ today: '2027-01-12' })).entries, []);
    L.post({ entryDate: '2027-01-12', description: 'تسليم #1001 يدوي', sourceType: 'manual', idempotencyKey: 'app:m-1001',
      lines: [m('customer_deposits', 600, 0), m('courier_receivable', 670, 0), m('sales_revenue', 0, 1200), m('shipping_income', 0, 70)] });
    const p = L.sync(deliveredO(), ctx({ today: '2027-01-14' }));
    assert.deepStrictEqual([p.entries.map((e) => [e.idempotencyKey, lineSet(e)]), p.reviews], [[['order:1001:deposit:2', ['Cr customer_deposits 200', 'Dr vodafone_cash 200']], ['order:1001:cogs', ['Cr inventory 500', 'Dr cogs 500']]], []]);
    eq(L.credit('customer_deposits', '1001'), 0);
    eq(L.credit('sales_revenue'), 1200);
  });

  await test('§4 R3: a delivery entered by hand in another shape (no discount line) is not reported as «الأوردر اتغيّر»', () => {
    const m = (k, d, c) => ({ account: { key: k }, debit: String(d), credit: String(c), orderRef: '1001' });
    const L = new MiniLedger();
    L.sync(depositOrder(), ctx());
    const deliveredO = (over = {}) => depositOrder({ total: 1170, tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', ...over });
    L.sync(deliveredO({ manualPosting: true }), ctx({ today: '2027-01-12' }));
    L.post({ entryDate: '2027-01-12', description: 'تسليم #1001 يدوي', sourceType: 'manual', idempotencyKey: 'app:m-1001',
      lines: [m('customer_deposits', 400, 0), m('courier_receivable', 770, 0), m('sales_revenue', 0, 1100), m('shipping_income', 0, 70)] });
    for (const day of ['2027-01-14', '2027-01-15']) {
      const p = L.sync(deliveredO(), ctx({ today: day }));
      assert.deepStrictEqual(p.reviews, [], day);
    }
    // An automatic delivery is still compared.
    const L2 = new MiniLedger();
    L2.sync(depositOrder(), ctx());
    L2.sync(deliveredO(), ctx({ today: '2027-01-12' }));
    assert.deepStrictEqual(L2.sync(deliveredO({ total: 1120 }), ctx({ today: '2027-01-13' })).reviews.map((r) => r.key), ['order:1001:changed']);
  });

  await test('§4 «اعكس وهسجّله بإيدي»: an order marked satr.manual_posting gets no entry and no review until the mark is removed', () => {
    const L = new MiniLedger();
    const deliveredO = (over = {}) => depositOrder({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-12T09:00:00Z', ...over });
    L.sync(depositOrder(), ctx());
    L.sync(deliveredO(), ctx({ today: '2027-01-12' }));
    L.reverse(L.entries.find((e) => e.idempotency_key === 'order:1001:delivered').id);
    // Marked manual: nothing at all, whatever the order says (even a closed month or a missing cost).
    for (const o of [deliveredO({ manualPosting: true }), deliveredO({ manualPosting: true, total: 1170, tags: ['deposit-500', 'shipped', 'delivered'] })]) {
      const p = L.sync(o, ctx({ today: '2027-02-03', closedThrough: '2027-01-31' }));
      assert.deepStrictEqual([p.entries, p.reviews], [[], []]);
    }
    // A new order marked manual from the start: not even its deposit.
    assert.deepStrictEqual(R.planOrder(depositOrder({ legacyId: '1009', manualPosting: true }), R.emptyState(), ctx()).entries, []);
    // Mark removed: the delivery reversed «هسجّله بإيدي» is NOT posted again (N3); it waits in review
    // for the manual entry with the order number.
    const p = L.sync(deliveredO(), ctx({ today: '2027-01-14' }));
    assert.deepStrictEqual([p.entries, p.reviews.map((r) => r.key)], [[], ['order:1001:reversed']]);
    // The mark never read from Shopify (undefined): a reversed event is not posted again blind (N9).
    const L6 = new MiniLedger();
    L6.sync(depositOrder(), ctx());
    L6.sync(deliveredO(), ctx({ today: '2027-01-12' }));
    L6.reverse(L6.entries.find((e) => e.idempotency_key === 'order:1001:delivered').id, true);
    const u = L6.sync(deliveredO({ manualPosting: undefined }), ctx({ today: '2027-01-14' }));
    assert.deepStrictEqual([u.entries, u.reviews.map((r) => r.key)], [[], ['order:1001:repost_unconfirmed']]);
    // Shopify gives the mark as a boolean metafield.
    const { normalizeOrder } = require('../src/main/shopify');
    assert.strictEqual(normalizeOrder({ id: 'g', lineItems: { nodes: [] }, manualPosting: { value: 'true' } }).manualPosting, true);
    assert.strictEqual(normalizeOrder({ id: 'g', lineItems: { nodes: [] } }).manualPosting, false);
  });

  await test('س16: stock count — shortage and surplus against the books', () => {
    assert.deepStrictEqual(lineSet(R.stockCountDraft({ day: '2027-03-31', counted: 900, bookBalance: 1000 })), ['Cr inventory 100', 'Dr inventory_adjustment 100']);
    assert.deepStrictEqual(lineSet(R.stockCountDraft({ day: '2027-03-31', counted: 1050, bookBalance: 1000 })), ['Cr inventory_adjustment 50', 'Dr inventory 50']);
    assert.strictEqual(R.stockCountDraft({ day: '2027-03-31', counted: 1000, bookBalance: 1000 }), null);
    // F11: a recount the same day gets the next number, never the first count's key.
    assert.deepStrictEqual([1, 2, 3].map((n) => R.stockCountDraft({ day: '2027-03-31', counted: 800, bookBalance: 900, n }).idempotencyKey),
      ['stockcount:2027-03-31', 'stockcount:2027-03-31#2', 'stockcount:2027-03-31#3']);
  });

  await test('س14: opening lines — assets debit, liabilities credit, negatives flip sides', () => {
    const sup = '11111111-1111-4111-8111-111111111111';
    const lines = R.openingLines({ cash: 100, vodafone_cash: 0, bank: 5000, courier: -195, inventory: 1280, card: 900, suppliers: [{ accountId: sup, amount: 300 }] });
    assert.deepStrictEqual(lines.map((l) => `${l.debit !== '0' ? 'Dr' : 'Cr'} ${l.account.key || l.account.id} ${l.debit !== '0' ? l.debit : l.credit}`),
      ['Dr cash 100', 'Dr bank 5000', 'Cr courier_receivable 195', 'Dr inventory 1280', 'Cr card_payable 900', `Cr ${sup} 300`]);
  });
};

module.exports.MiniLedger = MiniLedger;

module.exports.helpers = { ctx, depositOrder, lineSet, eq };
