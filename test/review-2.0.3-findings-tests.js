/* Failing tests from the independent check of Satr 2.0.3 (2026-12-05), after the F1–F12 fixes.
 * Each test asserts what docs/ACCOUNTING_RULES.md (or plain bookkeeping) requires and FAILS on
 * 2.0.3. Nothing in the project is changed; the file lives outside the repo and requires it by path:
 *
 *   node "/Users/mac/Desktop/SATR ORDERS APP/review-2.0.3-findings-tests.js"
 *
 * Part 1 runs src/accounting/rules.js on an in-memory ledger (same dedup / reversed-key semantics
 * as post_journal_entry, copied from test/review-findings-tests.js). Part 2 runs src/main/books.js
 * on the fake Supabase (PGlite + the real migrations). */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = '/Users/mac/Desktop/satr-orders';
const { money, ZERO } = require(`${REPO}/src/accounting/money`);
const E = require(`${REPO}/src/accounting/entry`);
const R = require(`${REPO}/src/accounting/rules`);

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
  reverse(id, day) {
    const e = this.entries.find((x) => x.id === id);
    e.status = 'reversed';
    this.entries.push({ id: `e${this.entries.length + 1}`, idempotency_key: null, source_type: 'reversal', status: 'posted', entry_date: day, lines: E.mirrorLines(e.lines) });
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
  /** Sync until nothing new is planned (books.postOrders runs up to 3 passes for deferred deliveries). */
  syncAll(o, ctx) { let p; for (let i = 0; i < 3; i++) { p = this.sync(o, ctx); if (!p.entries.length) break; } return p; }
}

const COST = new Map([['v600', '250']]);
const costOf = (i) => (COST.has(i.variantId) ? money(COST.get(i.variantId)) : null);
const ctx = (over = {}) => ({ booksStart: '2027-01-01', today: '2027-01-10', gatewayWallets: { instapay: 'bank' }, defaultWallet: 'vodafone_cash', costOf, ...over });
const order = (over = {}) => ({
  id: 'gid://shopify/Order/1001', legacyId: '1001', name: '#1001', createdAt: '2027-01-02T10:00:00Z',
  total: 1270, shipping: 70, financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'],
  items: [{ title: 'خمار', variantId: 'v600', price: 600, quantity: 2 }],
  tags: ['deposit-400'], depositWallet: 'vodafone_cash', depositAt: '2027-01-02', ...over,
});
const delivered = (over = {}) => order({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2027-01-05T10:00:00Z', ...over });

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { failed++; console.log(`  ✗ ${name}\n      ${String(e.message).split('\n').join('\n      ')}`); }
}

async function rulesPart() {
  console.log('\nPart 1 — rules (src/accounting/rules.js) on an in-memory ledger');

  await test('N1: «اعكس وأعد الحساب» on the DEPOSIT of a delivered order re-posts the deposit (§4: «العربون بيتعاد بالمبلغ من الدفاتر»)', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    L.sync(delivered(), ctx());
    L.reverse(L.byKeyEntry('order:1001:deposit:1').id, '2027-01-11'); // e.g. recorded on the wrong wallet
    const p = L.sync(delivered(), ctx({ today: '2027-01-11' }));
    assert.ok(!L.held('1001').isNegative(),
      `customer_deposits for #1001 = ${L.held('1001')}, Vodafone Cash ${L.bal('vodafone_cash')}; posted: ${p.entries.map((e) => e.idempotencyKey).join(', ') || 'nothing'}; review: ${p.reviews.map((r) => r.reason).join(' | ')}`);
  });

  await test('N2: «اعكس وأعد الحساب» on the DEPOSIT of a refused (forfeited) order re-posts it, not «العربون زاد بعد ما الأوردر اترفض»', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    const refused = order({ tags: ['deposit-400', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2027-01-06T10:00:00Z' });
    L.sync(refused, ctx({ today: '2027-01-06' }));
    L.reverse(L.byKeyEntry('order:1001:deposit:1').id, '2027-01-11');
    const p = L.sync(refused, ctx({ today: '2027-01-11' }));
    assert.ok(!L.held('1001').isNegative(),
      `customer_deposits for #1001 = ${L.held('1001')}, forfeited ${L.bal('forfeited_deposits').negated()}, Vodafone Cash ${L.bal('vodafone_cash')}; review: ${p.reviews.map((r) => r.reason).join(' | ')}`);
  });

  await test('N3: removing «قيوده يدوي» after the manual entry was made does not post the delivery a second time', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    L.sync(delivered(), ctx());
    // «اعكس وهسجّله بإيدي» on the delivery: marked manual, then reversed.
    L.reverse(L.byKeyEntry('order:1001:delivered').id, '2027-01-11');
    assert.strictEqual(L.sync(delivered({ manualPosting: true }), ctx({ today: '2027-01-11' })).entries.length, 0);
    // The manual entry from «القيود» ← «قيد يدوي»: renderer/books.js sends no order_ref on its lines.
    L.post({ entryDate: '2027-01-11', description: 'تسليم #1001 يدوي', sourceType: 'manual', idempotencyKey: 'app:manual-1',
      lines: [{ account: { key: 'customer_deposits' }, debit: '400', credit: '0' }, { account: { key: 'courier_receivable' }, debit: '870', credit: '0' },
        { account: { key: 'sales_revenue' }, debit: '0', credit: '1200' }, { account: { key: 'shipping_income' }, debit: '0', credit: '70' }] });
    // Drawer: «شيل علامة القيود اليدوية» («المزامنة هترجع تعمل قيود … أوتوماتيك من الدفاتر»).
    const p = L.sync(delivered({ manualPosting: false }), ctx({ today: '2027-01-12' }));
    assert.strictEqual(L.bal('sales_revenue').negated().toString(), '1200',
      `sales for one order of 1,200 = ${L.bal('sales_revenue').negated()}; posted again: ${p.entries.map((e) => e.idempotencyKey).join(', ')}`);
  });

  await test('N4: exchange order — tag lowered but still ABOVE the moved deposit is a normal correction (س1), not «أقل من العربون اللي اتنقل»', () => {
    const L = new MiniLedger();
    L.post({ entryDate: '2027-01-04', description: 'نقل عربون', sourceType: 'deposit_move', idempotencyKey: 'order:999:exchange',
      lines: [{ account: { key: 'customer_deposits' }, debit: '400', credit: '0', orderRef: '999' }, { account: { key: 'customer_deposits' }, debit: '0', credit: '400', orderRef: '2002' }] });
    const ex = (tag) => order({ id: 'gid://shopify/Order/2002', legacyId: '2002', name: '#2002', tags: [tag] });
    L.sync(ex('deposit-500'), ctx()); // 400 moved + 100 new on Vodafone Cash
    assert.strictEqual(L.bal('vodafone_cash').toString(), '100');
    const p = L.sync(ex('deposit-450'), ctx({ today: '2027-01-11' })); // typo fix: really 450 (400 moved + 50)
    assert.ok(L.bal('vodafone_cash').toString() === '50' && !p.reviews.some((r) => /deposit_below_moved/.test(r.key)),
      `Vodafone Cash ${L.bal('vodafone_cash')}; review: ${p.reviews.map((r) => r.reason).join(' | ')}`);
  });

  await test('N5: a deposit raised after the books start on an order with an opening deposit is posted or reviewed (not silently skipped because satr.deposit_at is before the start)', () => {
    const L = new MiniLedger();
    // Open on 2027-01-01 with 300 entered as its opening deposit; the tag says 400, marked in Satr on 2026-12-20.
    L.post(R.openingDepositDraft({ id: '1001', name: '#1001', amount: '300', booksStart: '2027-01-01' }));
    const o = order({ createdAt: '2026-12-20T10:00:00Z', depositAt: '2026-12-20' });
    const p = L.sync(o, ctx());
    assert.ok(p.entries.length > 0 || p.reviews.length > 0,
      `tag 400 vs 300 recorded: no entry, no review (the delivery will later wait for this deposit forever)`);
  });

  await test('N9 (plausible, multi-device): «اعكس وهسجّله بإيدي» holds on a device whose cached order has not seen satr.manual_posting yet', () => {
    const L = new MiniLedger();
    L.sync(order(), ctx({ today: '2027-01-03' }));
    L.sync(delivered(), ctx());
    // Device A: Shopify metafield set, then the reversal posted. Device B's hourly booksTick plans
    // from sync.list(), refreshed only by updated_at polling.
    L.reverse(L.byKeyEntry('order:1001:delivered').id, '2027-01-11');
    const p = L.sync(delivered(/* B's cached copy: manualPosting undefined */), ctx({ today: '2027-01-11' }));
    assert.ok(!p.entries.some((e) => e.sourceType === 'order_delivered'), `device B posted ${p.entries.map((e) => e.idempotencyKey).join(', ')}`);
  });
}

async function booksPart() {
  console.log('\nPart 2 — books service (src/main/books.js) on the fake Supabase');
  const { Accounting } = require(`${REPO}/src/main/accounting`);
  const { Books } = require(`${REPO}/src/main/books`);
  const fake = await require(`${REPO}/test/db/fake-supabase`).startFakeSupabase();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-review203-'));
  let now = Date.parse('2026-10-03T12:00:00Z');
  let s = { supabaseUrl: fake.url, supabaseAnonKey: fake.anonKey, supabaseSession: '', acctOrgId: '', acctShopName: '', acctLastBackup: '', acctLastPing: 0, backupDir: path.join(dir, 'b') };
  const settings = { load: () => ({ ...s }), saveInternal: (p) => { s = { ...s, ...p }; } };
  const acct = new Accounting({ settings, dirs: { userData: dir, documents: dir }, fetchImpl: fake.fetchImpl, lookup: fake.lookup, now: () => now });
  const books = new Books({ accounting: acct, getOrders: () => [], userData: dir, now: () => now, getShopify: () => null });
  const bal = async (key, day) => (await books.balances(day)).byKey[key] || ZERO;
  const entriesWhere = (q) => acct.client.selectAll('journal_entries', `org_id=eq.${acct.orgId()}&${q}`);
  try {
    await fake.addUser('review203@satr.test');
    await acct.signIn('review203@satr.test', fake.password);
    await books.setBooksStart('2026-10-01');
    await books.postOpening({ booksStart: '2026-10-01', cash: '5000', inventory: '1000' });
    now = Date.parse('2026-10-20T12:00:00Z');

    await test('N6: only the TRANSFER of a statement reversed (wrong wallet) → the same statement re-imported posts the transfer again (س6 «لو القيد القديم اتعكس…»)', async () => {
      const st = (wallet) => ({ ref: 'statement.xlsx', day: '2026-10-10', wallet, received: '460', shippingFees: '40', codFees: '0', feeColumns: true,
        lines: [{ orderId: '5001', collected: 500, fees: 40 }] });
      await books.settle(st('vodafone_cash')); // should have been the bank
      const [transfer] = await entriesWhere('source_type=eq.settlement&status=eq.posted');
      await books.reverse(transfer.id, 'wrong wallet');
      const r = await books.settle(st('bank'));
      assert.strictEqual((await bal('bank')).toString(), '460',
        `bank = ${await bal('bank')}, Vodafone Cash = ${await bal('vodafone_cash')}, Black Horse receivable = ${await bal('courier_receivable')}; settle() answered ${JSON.stringify(r)}`);
    });

    await test('N7: a stock count reversed on a later day, then counted again for the same day → inventory = the new count', async () => {
      // Count dated 2026-10-15 (entered later), reversed today (2026-10-20), counted again for 2026-10-15.
      const book = await bal('inventory', '2026-10-15');
      await books.action('stockCount', { day: '2026-10-15', counted: book.minus(100).toString() });
      const [first] = await entriesWhere('idempotency_key=eq.stockcount:2026-10-15');
      await books.reverse(first.id, 'counted the wrong shelf');
      await books.action('stockCount', { day: '2026-10-15', counted: book.minus(50).toString() });
      assert.strictEqual((await bal('inventory', '2026-10-20')).toString(), book.minus(50).toString(),
        `inventory on 2026-10-20 = ${await bal('inventory', '2026-10-20')} (the recount was compared with the books BEFORE the later-dated reversal)`);
    });

    await test('N8: a statement retried after Shopify marked only some orders «اتحصّل» does not count the transfer twice', async () => {
      const bankBefore = await bal('bank');
      // One Black Horse transfer of 870 for #6001 (500) and #6002 (370). Shopify marked only #6001, so
      // returns.js sends lines for res.done but received from the picked lines (statementBooks).
      await books.settle({ ref: 'bh-week.xlsx', day: '2026-10-12', wallet: 'bank', received: '870', feeColumns: false, expectedCod: '870',
        lines: [{ orderId: '6001', collected: 500, fees: 0 }] });
      // Re-import: #6001 is «settled» (not picked), #6002 is picked and marked now.
      await books.settle({ ref: 'bh-week.xlsx', day: '2026-10-12', wallet: 'bank', received: '370', feeColumns: false, expectedCod: '370',
        lines: [{ orderId: '6002', collected: 370, fees: 0 }] });
      assert.strictEqual((await bal('bank')).minus(bankBefore).toString(), '870', `bank went up ${(await bal('bank')).minus(bankBefore)} for one transfer of 870`);
    });
  } finally {
    await fake.close();
  }
}

(async () => {
  await rulesPart();
  await booksPart();
  console.log(`\n${passed} passed, ${failed} failed (each failure is a finding)`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
