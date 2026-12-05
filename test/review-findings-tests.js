/* Failing tests from the independent review of v2.0.1 (2026-12-05). Each test asserts what
 * docs/ACCOUNTING_RULES.md (or plain bookkeeping) requires, so each one FAILS on the current code
 * and should pass once its finding is fixed. Not wired into npm test on purpose (it would turn the
 * suite red before the fixes); run it alone:
 *
 *   node test/review-findings-tests.js
 *
 * Part 1 runs the rules on an in-memory ledger that dedups by idempotency key exactly like
 * post_journal_entry. Part 2 runs src/main/books.js on the fake Supabase (PGlite + the real
 * migrations), like test/books-tests.js. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { money, ZERO } = require('../src/accounting/money');
const E = require('../src/accounting/entry');
const R = require('../src/accounting/rules');

// ─── In-memory ledger (same semantics as post_journal_entry + reverse_journal_entry) ──────────
class MiniLedger {
  constructor() { this.entries = []; this.byKey = new Map(); }
  post(draft) {
    const v = E.validateEntry(draft);
    if (!v.ok) throw new Error(`invalid entry ${draft.idempotencyKey}: ${v.errors.map((e) => e.message).join('; ')}`);
    if (draft.idempotencyKey && this.byKey.has(draft.idempotencyKey)) {
      const old = this.entries.find((e) => e.id === this.byKey.get(draft.idempotencyKey));
      if (old.status === 'reversed') throw new Error(`key ${draft.idempotencyKey} belongs to a reversed entry`);
      return old.id; // already posted: the database returns the old entry, whatever the new lines say
    }
    const id = `e${this.entries.length + 1}`;
    this.entries.push({
      id, idempotency_key: draft.idempotencyKey, source_type: draft.sourceType, status: 'posted', entry_date: draft.entryDate,
      lines: v.entry.lines.map((l) => ({ account_key: l.account.key || l.account.id, debit: l.debit, credit: l.credit, order_ref: l.orderRef || null, product_ref: l.productRef || null })),
    });
    if (draft.idempotencyKey) this.byKey.set(draft.idempotencyKey, id);
    return id;
  }
  reverse(id, day) {
    const e = this.entries.find((x) => x.id === id);
    e.status = 'reversed';
    this.entries.push({ id: `e${this.entries.length + 1}`, idempotency_key: null, source_type: 'reversal', status: 'posted', entry_date: day, lines: E.mirrorLines(e.lines) });
  }
  postAll(drafts) { return drafts.map((d) => this.post(d)); }
  /** Debit − credit for an account key (optionally one order, optionally up to a day). */
  bal(key, ref, upTo) {
    let b = ZERO;
    for (const e of this.entries) {
      if (upTo && e.entry_date > upTo) continue;
      for (const l of e.lines) if (l.account_key === key && (!ref || l.order_ref === ref)) b = b.plus(l.debit).minus(l.credit);
    }
    return b;
  }
  /** What customer_deposits holds for an order (credit − debit): must never go below zero. */
  held(ref, upTo) { return this.bal('customer_deposits', ref, upTo).negated(); }
  state(ref) { return R.orderStates(this.entries).get(String(ref)) || R.emptyState(); }
  byKeyEntry(key) { return this.entries.find((e) => e.idempotency_key === key); }
  sync(o, ctx) { const p = R.planOrder(o, this.state(o.legacyId), ctx); this.postAll(p.entries); return p; }
}

const COST = new Map([['v600', '250']]);
const costOf = (i) => (COST.has(i.variantId) ? money(COST.get(i.variantId)) : null);
const ctx = (over = {}) => ({ booksStart: '2027-01-01', today: '2027-01-10', gatewayWallets: { instapay: 'bank' }, defaultWallet: 'vodafone_cash', costOf, ...over });
// §5 example 1: 2 × 600 + 70 = 1,270, deposit 400 on Vodafone Cash.
const order = (over = {}) => ({
  id: 'gid://shopify/Order/1001', legacyId: '1001', name: '#1001', createdAt: '2027-01-02T10:00:00Z',
  total: 1270, shipping: 70, financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'],
  items: [{ title: 'خمار', variantId: 'v600', price: 600, quantity: 2 }],
  tags: ['deposit-400'], depositWallet: 'vodafone_cash', ...over,
});
const delivered = (over = {}) => order({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-05T10:00:00Z', ...over });

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n      ${String(e.message).split('\n').join('\n      ')}`);
  }
}

async function rulesPart() {
  console.log('\nPart 1 — rules (src/accounting/rules.js) on an in-memory ledger');

  await test('F1a: a delivery entry reversed from «القيود» is neither re-posted nor shown in «محتاج مراجعة»', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    L.sync(delivered(), ctx());
    L.reverse(L.byKeyEntry('order:1001:delivered').id, '2027-01-11');
    const p = L.sync(delivered(), ctx({ today: '2027-01-11' }));
    assert.ok(p.entries.length > 0 || p.reviews.length > 0,
      `the delivered order now has no revenue (sales ${L.bal('sales_revenue').negated()}), its deposit is back to ${L.held('1001')}, and nothing is in review`);
  });

  await test('F1b: a COGS entry reversed (e.g. wrong cost) is neither re-posted nor reviewed', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    L.sync(delivered(), ctx());
    L.reverse(L.byKeyEntry('order:1001:cogs').id, '2027-01-11');
    const p = L.sync(delivered(), ctx({ today: '2027-01-11' }));
    assert.ok(p.entries.length > 0 || p.reviews.length > 0, `cogs is now ${L.bal('cogs')} for a delivered order, with no review`);
  });

  await test('F2a: an order cancelled in Shopify after its delivery was posted goes to «محتاج مراجعة»', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    L.sync(delivered(), ctx());
    const p = L.sync(delivered({ cancelledAt: '2027-01-12T10:00:00Z' }), ctx({ today: '2027-01-12' }));
    assert.ok(p.reviews.length > 0, `revenue ${L.bal('sales_revenue').negated()} stays booked for a cancelled order and no review is raised`);
  });

  await test('F2b: an order that is both «delivered» and cancelled is not silently forfeited', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    const p = L.sync(delivered({ cancelledAt: '2027-01-06T10:00:00Z' }), ctx());
    assert.ok(!p.entries.some((e) => e.sourceType === 'order_forfeit') && p.reviews.length > 0,
      `got: ${p.entries.map((e) => e.idempotencyKey).join(', ') || 'no entry'}; reviews: ${p.reviews.length}`);
  });

  await test('F3: a deposit lowered (typo fix) is taken back from the SAME wallet it was recorded in (س1)', () => {
    const L = new MiniLedger();
    L.sync(order({ tags: ['deposit-2000'], total: 2270 }), ctx({ today: '2027-01-03' })); // 2000 typed, on Vodafone Cash
    // Corrected to 200; the correction modal saved another wallet (or the default wallet changed).
    L.sync(order({ tags: ['deposit-200'], total: 2270, depositWallet: 'cash' }), ctx({ today: '2027-01-04' }));
    assert.strictEqual(L.bal('vodafone_cash').toString(), '200', `Vodafone Cash should hold 200, holds ${L.bal('vodafone_cash')}`);
    assert.strictEqual(L.bal('cash').toString(), '0', `cash should be untouched, is ${L.bal('cash')}`);
  });

  await test('F4: two devices — a stale plan (deposit 500 + delivery) after the other device posted deposit 400 → deposits go negative', () => {
    const L = new MiniLedger();
    // Device B saw deposit-400 and posted order:1001:deposit:1 = 400.
    L.sync(order(), ctx({ today: '2027-01-03' }));
    // Device A planned earlier from an empty ledger (offline / before B's post reached it): tag 500, delivered.
    const planA = R.planOrder(delivered({ tags: ['deposit-500', 'shipped', 'delivered'] }), R.emptyState(), ctx({ today: '2027-01-03' }));
    L.postAll(planA.entries); // its deposit:1 is deduped (B's 400 stays); its delivery debits 500
    assert.ok(!L.held('1001').isNegative(), `customer_deposits for #1001 = ${L.held('1001')} (debited 500 at delivery, only 400 ever credited); Black Horse receivable ${L.bal('courier_receivable')}`);
  });

  await test('F5: the new order of an exchange with its own deposit tag below the moved amount is silently ignored', () => {
    const L = new MiniLedger();
    L.post({ entryDate: '2027-01-04', description: 'نقل عربون', sourceType: 'deposit_move', idempotencyKey: 'order:999:exchange',
      lines: [{ account: { key: 'customer_deposits' }, debit: '400', credit: '0', orderRef: '999' }, { account: { key: 'customer_deposits' }, debit: '0', credit: '400', orderRef: '2002' }] });
    const p = L.sync(order({ id: 'gid://shopify/Order/2002', legacyId: '2002', name: '#2002', tags: ['deposit-200'] }), ctx());
    assert.ok(p.entries.length > 0 || p.reviews.length > 0, 'tag deposit-200 vs 400 moved in: no entry and no review');
  });

  await test('F6: a discount added after delivery (total 1,270 → 1,170, same items) is flagged as «الأوردر اتغيّر»', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    L.sync(delivered(), ctx());
    const p = L.sync(delivered({ total: 1170 }), ctx({ today: '2027-01-11' }));
    assert.ok(p.reviews.some((r) => /changed/.test(r.key)), `Black Horse receivable stays ${L.bal('courier_receivable')} (should be 770) and no review`);
  });

  await test('F7: a deposit raised after the order was forfeited does not sit in «عرابين» forever without review', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    const refused = { tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-06T10:00:00Z' };
    L.sync(order(refused), ctx({ today: '2027-01-06' }));
    const p = L.sync(order({ ...refused, tags: ['deposit-500', 'shipped', 'returned'] }), ctx({ today: '2027-01-08' }));
    assert.ok(L.held('1001').isZero() || p.reviews.length > 0, `customer_deposits keeps ${L.held('1001')} for a refused order, no forfeit, no review`);
  });

  await test('F8: a deposit seen after the delivery day is dated after the delivery → the order\'s deposits are negative at month-end', () => {
    const L = new MiniLedger();
    // Tag and «delivered» both reach the books on 2027-02-02 (app closed / books not connected); delivered 2027-01-31.
    L.sync(delivered({ deliveredAt: '2027-01-31T10:00:00Z' }), ctx({ today: '2027-02-02' }));
    assert.ok(!L.held('1001', '2027-01-31').isNegative(),
      `January closes with customer_deposits ${L.held('1001', '2027-01-31')} for #1001 and Vodafone Cash ${L.bal('vodafone_cash', null, '2027-01-31')} (the 400 lands in February)`);
  });
}

async function booksPart() {
  console.log('\nPart 2 — books service (src/main/books.js) on the fake Supabase');
  const { Accounting } = require('../src/main/accounting');
  const { Books } = require('../src/main/books');
  const fake = await require('./db/fake-supabase').startFakeSupabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-review-'));
  let now = Date.parse('2026-10-03T12:00:00Z');
  let s = { supabaseUrl: fake.url, supabaseAnonKey: fake.anonKey, supabaseSession: '', acctOrgId: '', acctShopName: '', acctLastBackup: '', acctLastPing: 0, backupDir: path.join(dir, 'b') };
  const settings = { load: () => ({ ...s }), saveInternal: (p) => { s = { ...s, ...p }; } };
  const acct = new Accounting({ settings, dirs: { userData: dir, documents: dir }, fetchImpl: fake.fetchImpl, lookup: fake.lookup, now: () => now });
  const books = new Books({ accounting: acct, getOrders: () => [], userData: dir, now: () => now, getShopify: () => null });
  const bal = async (key, day) => (await books.balances(day)).byKey[key] || ZERO;
  try {
    await fake.addUser('review@satr.test');
    await acct.signIn('review@satr.test', fake.password);
    await books.setBooksStart('2026-10-01');
    await books.postOpening({ booksStart: '2026-10-01', cash: '5000', inventory: '1000' });
    now = Date.parse('2026-10-20T12:00:00Z');

    await test('F9: a second Black Horse statement with the same ref (the file name, when «رقم التحويل» is empty) is silently dropped', async () => {
      // returns.js:406 sends ref: v.ref || st.fileName; Black Horse files are often named the same.
      await books.settle({ ref: 'statement.xlsx', day: '2026-10-10', wallet: 'bank', received: '796', shippingFees: '65', codFees: '9', feeColumns: true });
      const r = await books.settle({ ref: 'statement.xlsx', day: '2026-10-17', wallet: 'bank', received: '500', shippingFees: '40', codFees: '5', feeColumns: true });
      assert.strictEqual((await bal('bank')).toString(), '1296', `bank = ${await bal('bank')} after two transfers of 796 + 500 (settle() answered ${JSON.stringify(r)}, so the screen said «اتسجّل ✓»)`);
    });

    await test('F10: a settlement while Supabase is paused waits in the queue (§4), instead of being lost after Shopify was already marked «اتحصّل»', async () => {
      const before = acct.queue.items.length;
      fake.net.down = 'paused';
      let err = null;
      try { await books.settle({ ref: 'BH-77', day: '2026-10-18', wallet: 'bank', received: '300', feeColumns: true }); } catch (e) { err = e; }
      fake.net.down = null;
      assert.ok(acct.queue.items.length > before || books.listReviews().some((x) => /BH-77/.test(x.key)),
        `nothing queued and nothing in review; settle() threw: ${err && err.message}`);
    });

    await test('F11: a stock count corrected on the same day changes the books (second count is silently ignored)', async () => {
      await books.action('stockCount', { day: '2026-10-19', counted: '900' }); // books 1000 → shortage 100
      await books.action('stockCount', { day: '2026-10-19', counted: '800' }); // recount: really 800
      assert.strictEqual((await bal('inventory', '2026-10-19')).toString(), '800', `inventory = ${await bal('inventory', '2026-10-19')} after the recount`);
    });

    await test('F12: a recurring expense due in a closed month is neither posted nor shown in «محتاج مراجعة»', async () => {
      await books.closeMonth('2026-10');
      await books.saveRecurring({ name: 'إيجار', category: 'rent', amount: '3000', paidFrom: 'cash', dayOfMonth: 5, startMonth: '2026-10' });
      now = Date.parse('2026-11-10T12:00:00Z');
      books.infoCache = null;
      await books.postRecurringDue();
      const keys = (await acct.client.selectAll('journal_entries', `org_id=eq.${acct.orgId()}&source_type=eq.recurring_expense`)).map((e) => e.idempotency_key);
      const reviewed = books.listReviews().some((x) => /recurring|2026-10/.test(x.key));
      assert.ok(keys.some((k) => /:2026-10$/.test(k)) || reviewed, `posted: ${keys.join(', ')}; October rent is missing and not in review`);
    });
  } finally {
    await fake.close();
  }
}

(async () => {
  await rulesPart();
  await booksPart();
  console.log(`\n${passed} passed, ${failed} failed (each failure is a confirmed finding)`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
