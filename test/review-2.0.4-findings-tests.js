/* Failing tests from the independent check of Satr 2.0.4 (2026-12-06): the all-returns statement
 * fix, N1–N9 and migration 011. Each test asserts what docs/ACCOUNTING_RULES.md (or plain
 * bookkeeping) requires and FAILS on 2.0.4. Nothing in the project is changed:
 *
 *   node "/Users/mac/Desktop/SATR ORDERS APP/review-2.0.4-findings-tests.js"
 *
 * Part 1: src/accounting/rules.js on an in-memory ledger (dedup + reversed-key refusal like
 * post_journal_entry; a «اعكس وأعد الحساب» reversal carries 'reversal:<id>:recompute' like
 * migration 011). Part 2: src/shared/lifecycle.js statementBooks, as renderer/returns.js uses it.
 * Part 3: src/main/books.js on the fake Supabase (PGlite + the real migrations). */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = '/Users/mac/Desktop/satr-orders';
const { money, ZERO } = require(`${REPO}/src/accounting/money`);
const E = require(`${REPO}/src/accounting/entry`);
const R = require(`${REPO}/src/accounting/rules`);
const L = require(`${REPO}/src/shared/lifecycle`);

class MiniLedger {
  constructor() { this.entries = []; this.byKey = new Map(); }
  post(draft) {
    const v = E.validateEntry(draft);
    if (!v.ok) throw new Error(`invalid entry ${draft.idempotencyKey}: ${v.errors.map((e) => e.message).join('; ')}`);
    if (draft.idempotencyKey && this.byKey.has(draft.idempotencyKey)) {
      const old = this.entries.find((e) => e.id === this.byKey.get(draft.idempotencyKey));
      if (old.status === 'reversed') throw new Error(`key ${draft.idempotencyKey} belongs to a reversed entry`);
      return old.id;
    }
    const id = `e${this.entries.length + 1}`;
    this.entries.push({
      id, idempotency_key: draft.idempotencyKey, source_type: draft.sourceType, status: 'posted', entry_date: draft.entryDate,
      lines: v.entry.lines.map((l) => ({ account_key: l.account.key || l.account.id, debit: l.debit, credit: l.credit, order_ref: l.orderRef || null })),
    });
    if (draft.idempotencyKey) this.byKey.set(draft.idempotencyKey, id);
    return id;
  }
  /** recompute: «اعكس وأعد الحساب» (migration 011 keys the reversal 'reversal:<id>:recompute'). */
  reverse(id, day, recompute = false) {
    const e = this.entries.find((x) => x.id === id);
    e.status = 'reversed';
    this.entries.push({ id: `e${this.entries.length + 1}`, idempotency_key: recompute ? `reversal:${id}:recompute` : null, source_type: 'reversal', status: 'posted', entry_date: day, lines: E.mirrorLines(e.lines) });
  }
  bal(key, ref) {
    let b = ZERO;
    for (const e of this.entries) for (const l of e.lines) if (l.account_key === key && (!ref || l.order_ref === ref)) b = b.plus(l.debit).minus(l.credit);
    return b;
  }
  held(ref) { return this.bal('customer_deposits', ref).negated(); }
  state(ref) { return R.orderStates(this.entries).get(String(ref)) || R.emptyState(); }
  byKeyEntry(key) { return this.entries.find((e) => e.idempotency_key === key); }
  sync(o, ctx) { const p = R.planOrder(o, this.state(o.legacyId), ctx); p.entries.forEach((d) => this.post(d)); return p; }
  syncAll(o, ctx) { let p; for (let i = 0; i < 3; i++) { p = this.sync(o, ctx); if (!p.entries.length) break; } return p; }
}

const COST = new Map([['v600', '250']]);
const costOf = (i) => (COST.has(i.variantId) ? money(COST.get(i.variantId)) : null);
const ctx = (over = {}) => ({ booksStart: '2027-01-01', today: '2027-01-10', gatewayWallets: { instapay: 'bank' }, defaultWallet: 'vodafone_cash', costOf, ...over });
// As normalizeOrder gives it: manualPosting is always a boolean read from Shopify.
const order = (over = {}) => ({
  id: 'gid://shopify/Order/1001', legacyId: '1001', name: '#1001', createdAt: '2027-01-02T10:00:00Z',
  total: 1270, shipping: 70, financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'],
  items: [{ title: 'خمار', variantId: 'v600', price: 600, quantity: 2 }],
  tags: ['deposit-400'], depositWallet: 'vodafone_cash', depositAt: '2027-01-02', manualPosting: false, ...over,
});
const delivered = (over = {}) => order({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-05T10:00:00Z', ...over });
const ref = { orderRef: '1001' };
const line = (key, debit, credit) => ({ account: { key }, debit: String(debit), credit: String(credit), ...ref });

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n').join('\n      ')}`); }
}

async function rulesPart() {
  console.log('\nPart 1 — rules (src/accounting/rules.js) on an in-memory ledger');

  await test('M1: removing «قيوده يدوي» does not post a stage that was entered BY HAND (with the order number) while the order was marked', () => {
    const Lg = new MiniLedger();
    Lg.sync(order(), ctx({ today: '2027-01-03' }));
    // «اعكس وهسجّله بإيدي» on the deposit (before the delivery): marked manual, reversed, re-entered by hand.
    Lg.reverse(Lg.byKeyEntry('order:1001:deposit:1').id, '2027-01-04');
    Lg.post({ entryDate: '2027-01-04', description: 'عربون #1001 يدوي', sourceType: 'manual', idempotencyKey: 'app:m1',
      lines: [line('vodafone_cash', 400, 0), line('customer_deposits', 0, 400)] });
    // Delivered while marked: nothing automatic; the delivery is entered by hand, «رقم الأوردر» filled (§4).
    assert.strictEqual(Lg.sync(delivered({ manualPosting: true }), ctx()).entries.length, 0);
    Lg.post({ entryDate: '2027-01-05', description: 'تسليم #1001 يدوي', sourceType: 'manual', idempotencyKey: 'app:m2',
      lines: [line('customer_deposits', 400, 0), line('courier_receivable', 870, 0), line('sales_revenue', 0, 1200), line('shipping_income', 0, 70)] });
    // Drawer: «شيل علامة القيود اليدوية» — §4: «المزامنة بتكمّل بس المراحل اللي لسه ملهاش قيد».
    const p = Lg.syncAll(delivered({ manualPosting: false }), ctx({ today: '2027-01-12' }));
    assert.strictEqual(Lg.bal('sales_revenue').negated().toString(), '1200',
      `sales for one order of 1,200 = ${Lg.bal('sales_revenue').negated()}, Black Horse receivable ${Lg.bal('courier_receivable')}; posted: ${p.entries.map((e) => e.idempotencyKey).join(', ')}`);
  });

  await test('M2: «اعكس وأعد الحساب» on a deposit CORRECTION of a delivered order re-posts the correction (N1 covers only a raised deposit)', () => {
    const Lg = new MiniLedger();
    Lg.sync(order({ tags: ['deposit-1000'] }), ctx({ today: '2027-01-02' })); // typo: 1000
    Lg.sync(order({ tags: ['deposit-400'] }), ctx({ today: '2027-01-03' })); // corrected: −600 back to Vodafone Cash
    Lg.syncAll(delivered(), ctx());
    assert.strictEqual(Lg.bal('vodafone_cash').toString(), '400');
    Lg.reverse(Lg.byKeyEntry('order:1001:deposit:2').id, '2027-01-11', true);
    const p = Lg.sync(delivered(), ctx({ today: '2027-01-11' }));
    assert.ok(Lg.bal('vodafone_cash').toString() === '400' && Lg.held('1001').isZero(),
      `Vodafone Cash ${Lg.bal('vodafone_cash')}, customer_deposits for #1001 ${Lg.held('1001')}; review: ${p.reviews.map((r) => r.reason).join(' | ')}`);
  });

  await test('M5: undoing a mistaken «رجّعت العربون» (reversing the refund) forfeits the refused order\'s deposit again, as in 2.0.3', () => {
    const Lg = new MiniLedger();
    Lg.sync(order(), ctx({ today: '2027-01-03' }));
    const refused = order({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-06T10:00:00Z' });
    Lg.sync(refused, ctx({ today: '2027-01-06' }));
    // books.refund(): enqueueReverse(forfeit) with no recompute flag, then the refund entry.
    Lg.reverse(Lg.byKeyEntry('order:1001:forfeit').id, '2027-01-07');
    Lg.post(R.refundDraft({ id: '1001', name: '#1001', amount: '400', wallet: 'vodafone_cash', day: '2027-01-07' }));
    // The refund was a mistake: «اعكس» from «القيود» (not an ORDER_AUTO type → mode 'recompute').
    Lg.reverse(Lg.byKeyEntry('order:1001:refund').id, '2027-01-08', true);
    const p = Lg.sync(refused, ctx({ today: '2027-01-08' }));
    assert.ok(Lg.held('1001').isZero(), `customer_deposits keeps ${Lg.held('1001')} for a refused order; review: ${p.reviews.map((r) => r.reason).join(' | ')}`);
  });
}

function lifecyclePart() {
  console.log('\nPart 2 — statementBooks (src/shared/lifecycle.js) as renderer/returns.js uses it');

  return test('M3: a statement retried after Shopify marked only some orders counts its RETURN fees once, and the bank gets the whole transfer', () => {
    // One Black Horse statement: #A 500 (fee 40), #B 370 (fee 34), #R refused (return fee 65). Transfer 731.
    const matches = [
      { line: 1, orderId: 'A', orderName: '#A', collected: 500, shippingFee: 40, codFee: 0, returnFee: 0, expected: 500, diff: 0, status: 'matched' },
      { line: 2, orderId: 'B', orderName: '#B', collected: 370, shippingFee: 34, codFee: 0, returnFee: 0, expected: 370, diff: 0, status: 'matched' },
      { line: 3, orderId: 'R', orderName: '#R', collected: 0, shippingFee: 0, codFee: 0, returnFee: 65, expected: 0, diff: 0, status: 'blocked' },
    ];
    // returns.js stConfirm: share = typed − (what all picked would bring − what the marked ones bring).
    const run = (pickedLines, doneNames) => {
      const st = { matches, feeColumns: true, picked: new Set(pickedLines) };
      const picked = matches.filter((m) => st.picked.has(m.line));
      const typed = L.statementBooks(st, picked.map((m) => m.orderName)).received; // the prefilled amount
      const sb = L.statementBooks(st, doneNames);
      const all = L.statementBooks(st, picked.map((m) => m.orderName));
      return { ...sb, received: Math.max(0, Math.round((typed - (all.received - sb.received)) * 100) / 100) };
    };
    const first = run([1, 2], ['#A']); // Shopify refused #B
    const retry = run([2], ['#B']); // re-import: #A is «settled», #B picked again, #R still blocked
    const fees = first.shippingFees + first.codFees + first.returnFees + retry.shippingFees + retry.codFees + retry.returnFees;
    assert.deepStrictEqual({ received: first.received + retry.received, fees, returnFees: first.returnFees + retry.returnFees }, { received: 731, fees: 139, returnFees: 65 });
  });
}

async function booksPart() {
  console.log('\nPart 3 — books service (src/main/books.js) on the fake Supabase');
  const { Accounting } = require(`${REPO}/src/main/accounting`);
  const { Books } = require(`${REPO}/src/main/books`);
  const fake = await require(`${REPO}/test/db/fake-supabase`).startFakeSupabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-review204-'));
  let now = Date.parse('2026-10-03T12:00:00Z');
  let s = { supabaseUrl: fake.url, supabaseAnonKey: fake.anonKey, supabaseSession: '', acctOrgId: '', acctShopName: '', acctLastBackup: '', acctLastPing: 0, backupDir: path.join(dir, 'b') };
  const settings = { load: () => ({ ...s }), saveInternal: (p) => { s = { ...s, ...p }; } };
  const acct = new Accounting({ settings, dirs: { userData: dir, documents: dir }, fetchImpl: fake.fetchImpl, lookup: fake.lookup, now: () => now });
  const o = {
    id: 'gid://shopify/Order/7001', legacyId: '7001', name: '#7001', createdAt: '2026-10-04T10:00:00Z', updatedAt: '2026-10-06T10:00:00Z',
    total: 1270, shipping: 70, financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'],
    items: [{ title: 'خمار', variantId: 'v600', price: 600, quantity: 2 }],
    tags: ['shipped', 'delivered'], deliveredAt: '2026-10-06T10:00:00Z', manualPosting: false, depositWallet: '', depositAt: '',
  };
  // Shopify answers the order costs but the satr.manual_posting query fails (rate limit, network blip).
  const shop = {
    async lineItemCosts(ids) { return new Map(ids.map((id) => [id, [{ variantId: 'v600', unitCost: '250' }]])); },
    async manualPostingFlags() { throw new Error('Throttled'); },
  };
  const books = new Books({ accounting: acct, getOrders: () => [o], userData: dir, now: () => now, getShopify: () => shop });
  try {
    await fake.addUser('review204@satr.test');
    await acct.signIn('review204@satr.test', fake.password);
    await books.setBooksStart('2026-10-01');
    await books.postOpening({ booksStart: '2026-10-01', cash: '5000', inventory: '1000' });
    now = Date.parse('2026-10-08T12:00:00Z');

    await test('M4: with satr.manual_posting unreadable, a FIRST delivery (nothing reversed) still posts — or the order shows «مستني تأكيد من Shopify»', async () => {
      await books.postOrders();
      const keys = (await acct.client.selectAll('journal_entries', `org_id=eq.${acct.orgId()}&source_type=eq.order_delivered`)).map((e) => e.idempotency_key);
      const reviews = books.listReviews().filter((r) => /7001/.test(r.key));
      assert.ok(keys.includes('order:7001:delivered') || reviews.length > 0,
        `no delivery posted and «محتاج مراجعة» is empty for #7001 (lastRun ${JSON.stringify(books.lastRun)})`);
    });
  } finally {
    await fake.close();
  }
}

(async () => {
  await rulesPart();
  await lifecyclePart();
  await booksPart();
  console.log(`\n${passed} passed, ${failed} failed (each failure is a finding)`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
