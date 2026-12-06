/* The books service (src/main/books.js) end to end on the real migrations (PGlite): the worked
 * examples of docs/ACCOUNTING_RULES.md §5 posted through Supabase from synced orders, the same
 * sync twice = the same entries, closed months, reversal (refund after a forfeit), settlement,
 * expenses, suppliers, partners, Meta import, stock count, recurring expenses and every report.
 * Dates are in autumn 2026 so a month can really be closed (close_period checks the real date).
 * Called from test/run-tests.js. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { money } = require('../src/accounting/money');
const { Accounting } = require('../src/main/accounting');
const { Books } = require('../src/main/books');
const A = require('../src/accounting/audit');
const R = require('../src/accounting/rules');

const eq = (a, b, msg) => assert.strictEqual(money(a).toString(), money(b).toString(), msg);
const parseAmount = (v) => { const n = Number(String(v).replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
const COST = new Map([['v600', '250'], ['v700', '280'], ['v500', '200']]);

// §5 example 4 (crosses the start date 2026-10-01) and example 1 (deposit, COD), plus a refused order.
const order990 = (over = {}) => ({
  id: 'gid://shopify/Order/990', legacyId: '990', name: '#990', createdAt: '2026-09-20T10:00:00Z', total: 770, shipping: 70,
  financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'], items: [{ title: 'طقم', sku: 'TQ-1', price: 700, quantity: 1 }],
  tags: ['deposit-300', 'shipped'], depositWallet: 'vodafone_cash', ...over,
});
const order1001 = (over = {}) => ({
  id: 'gid://shopify/Order/1001', legacyId: '1001', name: '#1001', createdAt: '2026-10-08T10:00:00Z', total: 1270, shipping: 70,
  financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'], items: [{ title: 'خمار', variantId: 'v600', price: 600, quantity: 2 }],
  tags: ['deposit-400'], depositWallet: 'vodafone_cash', ...over,
});
const order1003 = (over = {}) => ({
  id: 'gid://shopify/Order/1003', legacyId: '1003', name: '#1003', createdAt: '2026-10-09T10:00:00Z', total: 570, shipping: 70,
  financialStatus: 'PENDING', gateways: ['Cash on Delivery (COD)'], items: [{ title: 'شال', variantId: 'v500', price: 500, quantity: 1 }],
  tags: ['deposit-200', 'shipped'], depositWallet: 'vodafone_cash', ...over,
});

module.exports = async function booksTests(test) {
  await test('shopify: payment methods, paid date (last successful sale) and deposit wallet come with the order', () => {
    const { normalizeOrder } = require('../src/main/shopify');
    const o = normalizeOrder({
      id: 'gid://shopify/Order/1', legacyResourceId: '1', name: '#1', lineItems: { nodes: [] },
      paymentGatewayNames: ['InstaPay'], depositWallet: { value: 'bank' },
      transactions: [
        { kind: 'SALE', status: 'FAILURE', processedAt: '2026-10-09T10:00:00Z' },
        { kind: 'SALE', status: 'SUCCESS', processedAt: '2026-10-08T10:00:00Z' },
        { kind: 'REFUND', status: 'SUCCESS', processedAt: '2026-10-10T10:00:00Z' },
      ],
    });
    assert.deepStrictEqual([o.gateways, o.paidAt, o.depositWallet], [['InstaPay'], '2026-10-08T10:00:00Z', 'bank']);
    const s = require('../src/main/shopify').ORDER_FIELDS;
    assert.ok(!/inventoryItem|unitCost/.test(s), 'the order sync never asks for costs (that needs another permission)');
  });

  console.log('\nAccounting: the books service end to end on PGlite (worked examples through Supabase)');
  let fake = null;
  await test('books e2e: fake Supabase with the real migrations', async () => {
    fake = await require('./db/fake-supabase').startFakeSupabase();
  });
  if (!fake) return;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-books-'));
  let now = Date.parse('2026-10-03T12:00:00Z');
  const clock = () => now;
  let s = { supabaseUrl: fake.url, supabaseAnonKey: fake.anonKey, supabaseSession: '', acctOrgId: '', acctShopName: '', acctLastBackup: '', acctLastPing: 0, backupDir: path.join(dir, 'b') };
  const settings = { load: () => ({ ...s }), saveInternal: (p) => { s = { ...s, ...p }; } };
  const acct = new Accounting({ settings, dirs: { userData: dir, documents: dir }, fetchImpl: fake.fetchImpl, lookup: fake.lookup, now: clock });
  let orders = [];
  // Shopify's cost comes from a separate query (it needs read_products); only #990's piece has one.
  const shop = { calls: 0, refuse: false, async lineItemCosts(ids) {
    this.calls++;
    if (this.refuse) throw new Error('Access denied for inventoryItem field');
    return new Map(ids.map((id) => [id, id.endsWith('/990') ? [{ variantId: 'v700', unitCost: '280.00' }] : [{ variantId: id.endsWith('/1003') ? 'v500' : 'v600', unitCost: null }]]));
  },
  // satr.manual_posting as «Shopify» holds it: what the test orders say.
  async manualPostingFlags(ids) { return new Map(ids.map((id) => [id, !!(orders.find((o) => o.id === id) || {}).manualPosting])); } };
  const mkBooks = () => new Books({ accounting: acct, getOrders: () => orders, userData: dir, now: clock, getShopify: () => shop });
  let books = mkBooks();
  const entries = async () => acct.client.selectAll('journal_entries', `org_id=eq.${acct.orgId()}&order=entry_no`);
  const keys = async () => (await entries()).map((e) => e.idempotency_key).filter(Boolean);
  let supplier = null;

  try {
    await test('books e2e: nothing is posted before the books start and the opening balances', async () => {
      await fake.addUser('books@satr.test');
      await acct.signIn('books@satr.test', fake.password);
      orders = [order990(), order1001(), order1003()];
      const r = await books.postOrders();
      assert.match(r.blocked, /بداية الدفاتر/);
      await books.setBooksStart('2026-10-01');
      assert.match((await books.postOrders()).blocked, /الأرصدة الافتتاحية/);
      // Manual postings and recurring expenses wait for the opening balances too.
      await assert.rejects(() => books.action('expense', { day: '2026-10-02', category: 'rent', amount: '100', paidFrom: 'cash' }), /الأرصدة الافتتاحية الأول/);
      await assert.rejects(() => books.settle({ ref: 'BH-0', day: '2026-10-02', wallet: 'bank', received: '10' }), /الأرصدة الافتتاحية الأول/);
      await assert.rejects(() => books.refund('990', 'cash', '2026-10-02'), /الأرصدة الافتتاحية الأول/);
      await assert.rejects(() => books.importMeta([['Day', 'Amount spent (EGP)'], ['2026-10-02', '50']], parseAmount), /الأرصدة الافتتاحية الأول/);
      assert.strictEqual(await books.postRecurringDue(), 0);
      // The opening balances can't be entered before the start day comes.
      now = Date.parse('2026-09-28T12:00:00Z');
      await assert.rejects(() => books.postOpening({ booksStart: '2026-10-01', cash: '5000' }), /يوم بداية الدفاتر/);
      now = Date.parse('2026-10-03T12:00:00Z');
      assert.strictEqual((await entries()).length, 0);
      assert.strictEqual(acct.queue.items.length, 0, 'nothing was queued either');
    });

    await test('books e2e: opening — per-order deposit (example 4) and in-transit stock prefilled from the orders', async () => {
      const pre = await books.openingPrefill('2026-10-01');
      assert.deepStrictEqual(pre.deposits, [{ id: '990', name: '#990', amount: '300', paid: false }]);
      eq(pre.inTransit, 280, 'Shopify cost of the piece with Black Horse');
      const calls = shop.calls;
      await books.openingPrefill('2026-10-01');
      assert.strictEqual(shop.calls, calls, 'costs are fetched once per order version');
      await assert.rejects(() => books.postOpening({ booksStart: '2026-10-01', deposits: pre.deposits }), /رصيد واحد على الأقل/);
      assert.strictEqual((await entries()).length, 0, 'nothing posted when the opening is refused');
      const r = await books.postOpening({ booksStart: '2026-10-01', cash: '5000', inventory: money(1000).plus(pre.inTransit).toString(), deposits: pre.deposits });
      assert.ok(r.id && r.deposits === 1);
      assert.ok((await books.info()).openingPosted);
      assert.deepStrictEqual(await keys(), ['order:990:opening_deposit']);
      await assert.rejects(() => books.postOpening({ booksStart: '2026-10-01', cash: '1' }), /متسجّلة قبل كده/);
      await assert.rejects(() => books.action('expense', { day: '2026-09-30', category: 'rent', amount: '100', paidFrom: 'cash' }), /قبل بداية الدفاتر/);
    });

    await test('books e2e: sync posts the deposits; the same sync again adds nothing (idempotency)', async () => {
      now = Date.parse('2026-10-10T12:00:00Z');
      const r = await books.postOrders();
      assert.strictEqual(r.queued, 2);
      assert.deepStrictEqual((await keys()).sort(), ['order:1001:deposit:1', 'order:1003:deposit:1', 'order:990:opening_deposit']);
      const before = (await entries()).length;
      assert.strictEqual((await books.postOrders()).queued, 0);
      assert.strictEqual((await entries()).length, before);
      assert.strictEqual(books.listReviews().length, 0, 'the opening deposit covers #990: no review');
    });

    await test('books e2e: delivery (examples 1 and 4), refusal and the statement; amounts as in the file', async () => {
      now = Date.parse('2026-10-15T12:00:00Z');
      orders = [
        order990({ tags: ['deposit-300', 'shipped', 'delivered'], deliveredAt: '2026-10-05T10:00:00Z' }),
        order1001({ tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2026-10-12T09:00:00Z' }),
        order1003({ tags: ['deposit-200', 'shipped', 'returned'], returnReason: 'refused', returnedAt: '2026-10-13T12:00:00Z' }),
      ];
      await books.saveCost('v600', 'خمار', '250');
      await books.saveCost('v500', 'شال', '200');
      const r = await books.postOrders();
      assert.strictEqual(r.queued, 5, '2 × (delivery + cost) and one forfeit');
      // The statement's orders and amounts make the key (س6), as the settle screens send them.
      const bh1 = { ref: 'BH-1', day: '2026-10-15', wallet: 'bank', received: '796', shippingFees: '65', codFees: '9', feeColumns: true,
        lines: [{ orderId: '990', collected: 470, fees: 37 }, { orderId: '1001', collected: 870, fees: 37 }] };
      const s1 = await books.settle(bh1);
      assert.strictEqual(s1.entries, 2);
      const n = (await entries()).length;
      assert.ok((await books.settle(bh1)).duplicate, 'the same statement again: «اتسجّل قبل كده»');
      assert.strictEqual((await books.postOrders()).queued, 0);
      assert.strictEqual((await entries()).length, n, 'the same statement and sync again: no new entries');
      const o = await books.overview();
      eq(o.courier, 470, 'example 4: Black Horse owes only the real COD of #990');
      eq(o.deposits, 0, 'every order cleared its own deposit');
      eq(o.wallets.vodafone_cash, 600); eq(o.wallets.bank, 796); eq(o.wallets.cash, 5000);
      eq(o.inventory, 500, '1,280 opening − 280 − 500');
      const inc = await books.report('income', '2026-10-01', '2026-10-31');
      eq(inc.netProfit, 1386, 'example 1: 696 + example 4: 490 + kept deposit 200');
      const tb = await books.report('tb', null, '2026-10-31');
      assert.ok(tb.balanced, 'trial balance balances');
      assert.ok((await books.report('bs', null, '2026-10-31')).balanced, 'balance sheet balances');
    });

    await test('books e2e: «رجّعت العربون» after a forfeit reverses it, then refunds; once only', async () => {
      now = Date.parse('2026-10-20T12:00:00Z');
      const r = await books.action('refund', { orderId: '1003', wallet: 'vodafone_cash', day: '2026-10-20' });
      assert.strictEqual(r.sent, 2);
      const all = await entries();
      assert.strictEqual(all.find((e) => e.idempotency_key === 'order:1003:forfeit').status, 'reversed');
      assert.ok(all.some((e) => e.idempotency_key === 'order:1003:refund'));
      const o = await books.overview();
      eq(o.wallets.vodafone_cash, 400); eq(o.deposits, 0);
      eq((await books.report('income', '2026-10-01', '2026-10-31')).netProfit, 1186);
      await assert.rejects(() => books.action('refund', { orderId: '1003', wallet: 'vodafone_cash' }), /مفيش عربون/);
      assert.strictEqual((await books.postOrders()).queued, 0, 'the sync does not forfeit it again');
    });

    await test('books e2e: closed month — a late October delivery is not posted; it waits in «محتاج مراجعة»', async () => {
      now = Date.parse('2026-11-10T12:00:00Z');
      await books.closeMonth('2026-10');
      assert.strictEqual((await books.info(true)).closedThrough, '2026-10-31');
      orders.push(order1001({ id: 'gid://shopify/Order/1004', legacyId: '1004', name: '#1004', tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2026-10-25T09:00:00Z', createdAt: '2026-10-20T10:00:00Z' }));
      const n = (await entries()).length;
      await books.postOrders();
      const rv = books.listReviews();
      assert.ok(rv.some((x) => x.reason === 'الشهر مقفول' && x.order === '#1004'));
      const added = (await entries()).slice(n);
      // F8: the deposit is never dated after the delivery (Oct 25, a closed month): it waits in review with the delivery.
      assert.deepStrictEqual(added.map((e) => [e.source_type, e.entry_date]), [], 'neither the deposit nor the October delivery is posted');
      assert.ok(rv.some((x) => x.key === 'order:1004:closed:deposit'));
      // Saved on disk: a new service sees them; dismissing hides one for good.
      books = mkBooks();
      const one = books.listReviews().find((x) => x.reason === 'الشهر مقفول');
      assert.ok(one);
      books.dismissReview(one.key);
      await books.postOrders();
      assert.ok(!books.listReviews().some((x) => x.key === one.key));
      await assert.rejects(() => books.reopenMonth('2026-10', ''), /سبب/);
    });

    await test('books e2e: expenses, supplier on credit, partner capital, transfer, stock count', async () => {
      await books.action('expense', { day: '2026-11-05', category: 'packaging', amount: '٣٠٠', paidFrom: 'cash', note: 'أكياس' });
      supplier = await books.createSupplier('ورشة الخياطة');
      const sup = (await books.listSuppliers()).find((x) => x.id === supplier || x.name === 'ورشة الخياطة');
      await books.action('supplierPurchase', { day: '2026-11-05', accountId: sup.account_id, amount: '1000', category: 'tailoring' });
      await books.action('supplierPayment', { day: '2026-11-06', accountId: sup.account_id, wallet: 'bank', amount: '400' });
      await books.createPartner('مصطفى', 100);
      const partner = (await books.listPartners())[0];
      await books.action('partner', { day: '2026-11-06', partnerKind: 'capital', accountId: partner.capital_account_id, wallet: 'cash', amount: '2000' });
      await books.action('transfer', { day: '2026-11-07', from: 'cash', to: 'bank', amount: '1000', fee: '5' });
      const o = await books.overview();
      eq(o.suppliers.find((x) => x.account_id === sup.account_id).balance, 600);
      eq(o.partners[0].capital, 2000);
      eq(o.wallets.cash, 5000 - 300 + 2000 - 1005, 'the transfer fee leaves the sending wallet');
      eq(o.wallets.bank, 796 - 400 + 1000);
      eq(o.inventory, 1500, '500 + 1,000 tailoring');
      const sc = await books.action('stockCount', { day: '2026-11-08', counted: '1450' });
      assert.ok(sc.id);
      eq((await books.overview()).inventory, 1450);
      assert.deepStrictEqual(await books.action('stockCount', { day: '2026-11-09', counted: '1450' }), { same: true });
      await assert.rejects(() => books.action('expense', { day: '2026-11-05', category: 'packaging', amount: '0', paidFrom: 'cash' }), /أكبر من صفر/);
      await assert.rejects(() => books.action('expense', { day: '2026-10-30', category: 'packaging', amount: '5', paidFrom: 'cash' }), /قاعدة البيانات رفضت/, 'closed month refused by the database');
      for (const f of acct.status().failed) acct.dismissFailed(f.id);
    });

    await test('books e2e: Meta ads file — posted per day on the card; same file again adds nothing; a changed day is reversed and reposted', async () => {
      const file = [['Day', 'Campaign name', 'Amount spent (EGP)'], ['2026-11-01', 'A', '100.50'], ['2026-11-02', 'A', '50'], ['2026-10-20', 'A', '9']];
      const r1 = await books.importMeta(file, parseAmount);
      assert.deepStrictEqual([r1.posted, r1.reversed], [2, 0]);
      assert.ok(r1.rows.find((x) => x.day === '2026-10-20').status === 'closed');
      const r2 = await books.importMeta(file, parseAmount);
      assert.deepStrictEqual([r2.posted, r2.reversed], [0, 0]);
      file[2][2] = '60';
      const r3 = await books.importMeta(file, parseAmount);
      assert.deepStrictEqual([r3.posted, r3.reversed], [1, 1]);
      eq((await books.overview()).card, 160.5);
      await assert.rejects(() => books.importMeta([['x', 'y']], parseAmount), /عمود/);
    });

    await test('books e2e: Meta day 100 → 120 → 100 really ends at 100 (revision key after a reversal)', async () => {
      const day = (v) => [['Day', 'Amount spent (EGP)'], ['2026-11-03', v]];
      const card = async () => money((await books.overview()).card);
      const before = await card();
      for (const v of ['100', '120', '100', '120', '100']) {
        await books.importMeta(day(v), parseAmount);
        eq((await card()).minus(before), v, `card = ${v}`);
      }
      const k = (await keys()).filter((x) => x.startsWith('meta:2026-11-03:'));
      assert.deepStrictEqual(k.sort(), ['meta:2026-11-03:100.00', 'meta:2026-11-03:100.00#2', 'meta:2026-11-03:100.00#3', 'meta:2026-11-03:120.00', 'meta:2026-11-03:120.00#2']);
      assert.deepStrictEqual(acct.status().failed, [], 'nothing refused');
    });

    await test('books e2e: a recurring expense posts once a month, never into a closed month', async () => {
      await books.saveRecurring({ name: 'إيجار', category: 'rent', amount: '3000', paidFrom: 'bank', dayOfMonth: 1, startMonth: '2026-10' });
      assert.strictEqual(await books.postRecurringDue(), 1, 'November only: October is closed');
      await books.postRecurringDue();
      const rent = (await entries()).filter((e) => /^recurring:/.test(e.idempotency_key || ''));
      assert.deepStrictEqual(rent.map((e) => e.entry_date), ['2026-11-01']);
      // F12: October (closed) is not posted, but it is in «محتاج مراجعة», once.
      const rid = rent[0].idempotency_key.split(':')[1];
      const late = () => books.listReviews().filter((x) => x.key === `recurring:${rid}:2026-10`);
      assert.deepStrictEqual(late().map((x) => [x.reason, x.day]), [['مصروف متكرر ميعاده في شهر مقفول', '2026-10-01']]);
      // October opened again: posted, and the review is gone.
      await books.reopenMonth('2026-10', 'rent');
      assert.strictEqual(await books.postRecurringDue(), 1);
      assert.deepStrictEqual(late(), []);
      assert.deepStrictEqual((await entries()).filter((e) => /^recurring:/.test(e.idempotency_key || '')).map((e) => e.entry_date).sort(), ['2026-10-01', '2026-11-01']);
      // A month reversed by hand is not posted again (and not re-queued every hour).
      const oct = (await entries()).find((e) => e.idempotency_key === `recurring:${rid}:2026-10`);
      await books.reverse(oct.id, 'paid twice');
      assert.strictEqual(await books.postRecurringDue(), 0);
      await books.closeMonth('2026-10');
      await assert.rejects(() => books.saveRecurring({ name: 'x', category: 'nope', amount: '1', paidFrom: 'cash' }), /نوع المصروف/);
    });

    await test('books e2e: deposit typo and fix 200 → 2000 → 200 → 2000 → 200 on the real database; two devices post once', async () => {
      let tag = '200';
      const ord = () => order1001({ id: 'gid://shopify/Order/1020', legacyId: '1020', name: '#1020', total: 2270, items: [{ title: 'خمار', variantId: 'v600', price: 1100, quantity: 2 }], tags: [`deposit-${tag}`] });
      const mk = () => new Books({ accounting: acct, getOrders: () => [ord()], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-books3-')), now: clock, getShopify: () => shop });
      const b3 = mk();
      const depKeys = async () => (await keys()).filter((k) => k.startsWith('order:1020:deposit:'));
      for (const v of ['200', '2000', '200', '2000', '200']) {
        tag = v;
        await b3.postOrders();
        const st = (await b3.ledgerFor(['1020'])).get('1020');
        eq(st.prepaid, v, `books = tag ${v}`);
      }
      assert.deepStrictEqual((await depKeys()).sort(), [1, 2, 3, 4, 5].map((n) => `order:1020:deposit:${n}`));
      assert.strictEqual((await b3.postOrders()).queued, 0, 'same tag again: nothing');
      // Two devices see the same change at once: same key, one entry.
      tag = '2000';
      const b4 = mk();
      await Promise.all([b3.postOrders(), b4.postOrders()]);
      eq((await b3.ledgerFor(['1020'])).get('1020').prepaid, 2000);
      assert.strictEqual((await depKeys()).length, 6);
      tag = '200';
      await b3.postOrders();
      eq((await b3.ledgerFor(['1020'])).get('1020').prepaid, 200);
    });

    await test('books e2e: Shopify refusing the cost query does not stop posting; the costs screen says why', async () => {
      shop.refuse = true;
      const b2 = new Books({ accounting: acct, getOrders: () => [order1001({ id: 'gid://shopify/Order/1010', legacyId: '1010', name: '#1010', updatedAt: 'x' })], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-books2-')), now: clock, getShopify: () => shop });
      const r = await b2.postOrders();
      assert.strictEqual(r.queued, 1, 'the deposit still posts');
      const pl = await b2.productList();
      assert.match(pl.shopifyError, /Access denied/);
      assert.ok(pl.products.some((p) => p.ref === 'v600' && p.satrCost === '250'), 'variant ids cached earlier are unknown here; Satr cost list still listed');
      shop.refuse = false;
    });

    await test('books e2e: reversing an automatic order entry — «اعكس وأعد الحساب» re-posts it (#2); «اعكس وهسجّله بإيدي» marks the order on Shopify first and posts nothing until the mark is removed', async () => {
      let o = order1001({ id: 'gid://shopify/Order/1030', legacyId: '1030', name: '#1030', createdAt: '2026-11-02T10:00:00Z', tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2026-11-05T10:00:00Z' });
      const calls = [];
      const shop5 = {
        async lineItemCosts(ids) { return new Map(ids.map((id) => [id, [{ variantId: 'v600', unitCost: null }]])); },
        async setOrderMetafields(id, v) { calls.push(['set', id, v]); o = { ...o, manualPosting: v.manual_posting === 'true' }; },
        async manualPostingFlags(ids) { return new Map(ids.map((id) => [id, !!o.manualPosting])); },
      };
      const b5 = new Books({ accounting: acct, getOrders: () => [o], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-books5-')), now: clock, getShopify: () => shop5,
        refreshOrder: async (id) => { calls.push(['refresh', id]); return o; } });
      const k = async () => (await keys()).filter((x) => x.startsWith('order:1030:')).sort();
      const byKey = async (key) => (await entries()).find((e) => e.idempotency_key === key);
      for (let i = 0; i < 2 && (await k()).length < 3; i++) await b5.postOrders();
      assert.deepStrictEqual(await k(), ['order:1030:cogs', 'order:1030:delivered', 'order:1030:deposit:1']);
      // «اعكس وأعد الحساب»: the next sync posts the delivery again.
      await b5.reverse((await byKey('order:1030:delivered')).id, 'wrong', 'recompute');
      assert.strictEqual((await byKey('order:1030:delivered')).status, 'reversed');
      await b5.postOrders();
      assert.deepStrictEqual(await k(), ['order:1030:cogs', 'order:1030:delivered', 'order:1030:delivered#2', 'order:1030:deposit:1']);
      eq((await b5.ledgerFor(['1030'])).get('1030').prepaid, 0);
      assert.deepStrictEqual(calls, [], 'Shopify untouched');
      // «اعكس وهسجّله بإيدي»: the mark goes to Shopify (and the order is re-read) BEFORE the reversal.
      await b5.reverse((await byKey('order:1030:cogs')).id, 'cost by hand', 'manual');
      assert.deepStrictEqual(calls, [['set', 'gid://shopify/Order/1030', { manual_posting: 'true' }], ['refresh', 'gid://shopify/Order/1030']]);
      assert.strictEqual((await byKey('order:1030:cogs')).status, 'reversed');
      assert.strictEqual((await b5.postOrders()).queued, 0, 'nothing automatic for a manual order');
      assert.ok(!(await k()).includes('order:1030:cogs#2'));
      assert.ok(!b5.listReviews().some((r) => String(r.orderId) === '1030'), 'and nothing in «محتاج مراجعة»');
      // Mark removed from the order drawer: the cost reversed «هسجّله بإيدي» is NOT posted again (N3);
      // it waits in «محتاج مراجعة» until a manual entry carries the order number.
      await b5.markManual('1030', false);
      assert.deepStrictEqual(calls.slice(2), [['set', 'gid://shopify/Order/1030', { manual_posting: 'false' }], ['refresh', 'gid://shopify/Order/1030']]);
      await b5.postOrders();
      assert.ok(!(await k()).includes('order:1030:cogs#2'));
      assert.deepStrictEqual(b5.listReviews().filter((r) => String(r.orderId) === '1030').map((r) => r.key), ['order:1030:reversed']);
      const maps = await acct.client.selectAll('account_mappings', `org_id=eq.${acct.orgId()}&key=in.(cogs,inventory)`);
      const acc = (key) => maps.find((m) => m.key === key).account_id;
      const manual = (order) => b5.action('manual', { note: 'تكلفة #1030 يدوي', order, lines: [{ accountId: acc('cogs'), debit: '250' }, { accountId: acc('inventory'), credit: '250' }] });
      await assert.rejects(() => manual('#99999'), /الأوردر مش موجود/);
      await manual('#1030');
      const m = (await entries()).find((e) => e.source_type === 'manual' && /1030/.test(e.description));
      assert.ok(m, 'the manual entry is posted');
      assert.deepStrictEqual((await b5.ledgerEntries(['1030'])).filter((e) => e.source_type === 'manual').map((e) => e.lines.map((l) => l.order_ref)), [['1030', '1030']]);
      await b5.postOrders();
      assert.ok(!(await k()).includes('order:1030:cogs#2'));
      assert.ok(!b5.listReviews().some((r) => String(r.orderId) === '1030'), 'the manual entry with the order clears the review');
      // Only automatic order entries can be marked manual; Shopify failing = nothing reversed.
      const rent = (await entries()).find((e) => /^recurring:/.test(e.idempotency_key || '') && e.status === 'posted');
      await assert.rejects(() => b5.reverse(rent.id, 'x', 'manual'), /مش قيد أوردر أوتوماتيك/);
      shop5.setOrderMetafields = async () => { throw new Error('Shopify down'); };
      const d2 = await byKey('order:1030:delivered#2');
      await assert.rejects(() => b5.reverse(d2.id, 'x', 'manual'), /Shopify down/);
      assert.strictEqual((await byKey('order:1030:delivered#2')).status, 'posted');
    });

    await test('books e2e: settlement key = the orders and their amounts (س6); the same statement again → «اتسجّل قبل كده» with its entry, never posted twice', async () => {
      const st = (over = {}) => ({ ref: 'statement.xlsx', day: '2026-11-08', wallet: 'bank', received: '796', shippingFees: '65', codFees: '9', feeColumns: true,
        lines: [{ orderId: '2001', collected: 500, fees: 40 }, { orderId: '2002', collected: 370, fees: 34 }], ...over });
      const setl = async () => (await entries()).filter((e) => /^settlement:/.test(e.idempotency_key || '') && e.entry_date === '2026-11-08');
      const r1 = await books.settle(st());
      assert.strictEqual(r1.entries, 2);
      const first = await setl();
      assert.ok(first.every((e) => !/statement/.test(e.idempotency_key)), 'the file name is not in the key');
      assert.ok(first.every((e) => /statement\.xlsx/.test(e.description)), 'it is in the description');
      // The exact same statement again (lines in another order): nothing posted, the earlier entry named.
      const r2 = await books.settle(st({ lines: [...st().lines].reverse() }));
      const transfer = first.find((e) => e.source_type === 'settlement');
      assert.deepStrictEqual([r2.entries, r2.duplicate && r2.duplicate.day, r2.duplicate && r2.duplicate.entryId], [0, '2026-11-08', first.find((e) => e.id === r2.duplicate.entryId) && r2.duplicate.entryId]);
      assert.ok(Number(r2.duplicate.entryNo) > 0);
      assert.strictEqual((await setl()).length, 2);
      // A corrected statement for the same orders with another amount: its own key.
      const r3 = await books.settle(st({ received: '786', shippingFees: '75', lines: [{ orderId: '2001', collected: 500, fees: 50 }, { orderId: '2002', collected: 370, fees: 34 }] }));
      assert.strictEqual(r3.entries, 2);
      assert.strictEqual((await setl()).length, 4);
      // The first one reversed: the same statement posts again with #2.
      for (const e of first) await books.reverse(e.id, 'test');
      const r4 = await books.settle(st());
      assert.strictEqual(r4.entries, 2);
      const again = (await setl()).filter((e) => /#2$/.test(e.idempotency_key));
      assert.deepStrictEqual(again.map((e) => e.idempotency_key.replace(/^settlement:[0-9a-f]+:/, '')).sort(), ['fees#2', 'transfer#2']);
      // No orders (manual): a new key each time, never deduped by the ref.
      await books.settle(st({ lines: [], ref: 'BH-1', received: '10', shippingFees: '0', codFees: '0' }));
      await books.settle(st({ lines: [], ref: 'BH-1', received: '10', shippingFees: '0', codFees: '0' }));
      assert.strictEqual((await setl()).filter((e) => /BH-1/.test(e.description)).length, 2);
    });

    await test('books e2e: an all-returns Black Horse statement posts its fees entry (س6 «كشف كله مرتجعات»), and only once', async () => {
      const LC = require('../src/shared/lifecycle');
      const ret = (n, phone) => ({ id: `gid://shopify/Order/${n}`, legacyId: String(n), name: `#${n}`, phone, total: 470, items: [{ title: 'خمار', quantity: 1, price: 400 }],
        tags: ['deposit-200', 'shipped', 'returned'] });
      const table = [['رقم الأوردر', 'المحصل', 'رسوم المرتجع'], ['7001', '0', '35'], ['7002', '0', '35']];
      const parsed = LC.parseStatement(table);
      const matches = LC.matchStatement(parsed.rows, [ret(7001, '01001112221'), ret(7002, '01001112222')]);
      assert.deepStrictEqual(matches.map((m) => m.status), ['blocked', 'blocked'], 'returned orders cannot be marked «اتحصّل»');
      const st = { fileName: 'returns-week.xlsx', matches, feeColumns: true, picked: new Set() };
      // Nothing to mark on Shopify (res.done is empty), but the statement still charged 70 in return fees.
      const payload = LC.statementBooks(st, []);
      assert.ok(payload, 'an all-returns statement still has something for the books');
      eq(payload.received, 0); eq(payload.returnFees, 70);
      const r = await books.settle({ ...payload, ref: 'returns-week', day: '2026-11-09', wallet: 'bank' });
      assert.strictEqual(r.entries, 1, 'the fees entry only, no transfer');
      const fees = (await entries()).filter((e) => e.source_type === 'settlement_fees' && /returns-week/.test(e.description));
      assert.strictEqual(fees.length, 1);
      assert.ok((await books.settle({ ...payload, ref: 'returns-week', day: '2026-11-09', wallet: 'bank' })).duplicate, 'the same statement again: «اتسجّل قبل كده»');
    });

    await test('books e2e: a settlement while Supabase is paused or offline waits in the queue (§4) and is sent when it is back', async () => {
      // A fresh service (app restarted) knows the books only from disk.
      const b6 = new Books({ accounting: acct, getOrders: () => [], userData: dir, now: clock, getShopify: () => shop });
      const st6 = { ref: 'BH-OFF', day: '2026-11-09', wallet: 'bank', received: '300', shippingFees: '20', codFees: '0', feeColumns: true, lines: [{ orderId: '3001', collected: 320, fees: 20 }] };
      const before = acct.queue.items.length;
      for (const down of ['paused', 'offline']) {
        fake.net.down = down;
        try {
          const r = await b6.settle(down === 'paused' ? st6 : { ...st6, ref: 'BH-OFF2', lines: [{ orderId: '3002', collected: 100, fees: 0 }], received: '100', shippingFees: '0' });
          assert.deepStrictEqual([r.entries, r.sent, r.queued], [down === 'paused' ? 2 : 1, 0, true], down);
        } finally { fake.net.down = null; }
      }
      assert.strictEqual(acct.queue.items.length, before + 3);
      // Same statement again while still offline: the queued one is found, nothing more queued.
      fake.net.down = 'offline';
      try { assert.ok((await b6.settle(st6)).duplicate); } finally { fake.net.down = null; }
      assert.strictEqual(acct.queue.items.length, before + 3);
      await acct.flush();
      assert.strictEqual(acct.queue.items.length, before);
      const off = (await entries()).filter((e) => /BH-OFF/.test(e.description));
      assert.strictEqual(off.length, 3);
      assert.ok((await b6.settle(st6)).duplicate, 'and once sent, the same statement is named again');
    });

    await test('books e2e: N9 — satr.manual_posting is re-read from Shopify right before posting; unreadable = the order waits', async () => {
      // This device's cached copy says «not manual»; another device marked it on Shopify meanwhile.
      const o = order1001({ id: 'gid://shopify/Order/1050', legacyId: '1050', name: '#1050', createdAt: '2026-11-02T10:00:00Z', manualPosting: false });
      let flag = true;
      let down = false;
      const asked = [];
      const shop9 = {
        async lineItemCosts(ids) { return new Map(ids.map((id) => [id, [{ variantId: 'v600', unitCost: null }]])); },
        async manualPostingFlags(ids) { asked.push(...ids); if (down) throw new Error('Shopify down'); return new Map(ids.map((id) => [id, flag])); },
      };
      const b9 = new Books({ accounting: acct, getOrders: () => [o], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-books9-')), now: clock, getShopify: () => shop9, retryDelayMs: 0 });
      const k = async () => (await keys()).filter((x) => x.startsWith('order:1050:'));
      assert.strictEqual((await b9.postOrders()).queued, 0, 'marked manual on Shopify: nothing posted');
      assert.deepStrictEqual(asked, ['gid://shopify/Order/1050'], 'asked Shopify for the order about to be posted');
      assert.ok(!b9.listReviews().some((r) => String(r.orderId) === '1050'), 'a manual order is not in «محتاج مراجعة»');
      flag = false;
      down = true;
      assert.strictEqual((await b9.postOrders()).queued, 0, 'Shopify unreadable: the order waits for the next sync');
      // M4: never silent — «محتاج مراجعة» says why, with Shopify's error.
      assert.deepStrictEqual(b9.listReviews().filter((r) => String(r.orderId) === '1050').map((r) => [r.key, r.error]), [['order:1050:shopify_unread', 'Shopify down']]);
      down = false;
      assert.strictEqual((await b9.postOrders()).queued, 1, 'confirmed not manual: the deposit posts');
      assert.deepStrictEqual(await k(), ['order:1050:deposit:1']);
      assert.ok(!b9.listReviews().some((r) => String(r.orderId) === '1050'), 'the review clears once Shopify answers');
    });

    await test('books e2e: M4 — a failed Shopify read is retried once; an order gone from Shopify waits with «محتاج مراجعة»', async () => {
      const o = order1001({ id: 'gid://shopify/Order/1051', legacyId: '1051', name: '#1051', createdAt: '2026-11-02T10:00:00Z', manualPosting: false });
      let fails = 1;
      let gone = false;
      const shopM = {
        async lineItemCosts(ids) { return new Map(ids.map((id) => [id, [{ variantId: 'v600', unitCost: null }]])); },
        async manualPostingFlags(ids) { if (fails-- > 0) throw new Error('Throttled'); return new Map(gone ? [] : ids.map((id) => [id, false])); },
      };
      const bm = new Books({ accounting: acct, getOrders: () => [o], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-booksM4-')), now: clock, getShopify: () => shopM, retryDelayMs: 0 });
      assert.strictEqual((await bm.postOrders()).queued, 1, 'throttled once, read on the retry: the deposit posts in the same sync');
      const o2 = { ...o, id: 'gid://shopify/Order/1052', legacyId: '1052', name: '#1052' };
      gone = true;
      const bg = new Books({ accounting: acct, getOrders: () => [o2], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-booksM4b-')), now: clock, getShopify: () => shopM, retryDelayMs: 0 });
      assert.strictEqual((await bg.postOrders()).queued, 0);
      assert.deepStrictEqual(bg.listReviews().map((r) => r.key), ['order:1052:shopify_missing']);
      // R6: «تجاهل» can't hide it — the order is waiting, not done; it stays through later syncs.
      bg.dismissReview('order:1052:shopify_missing');
      await bg.postOrders();
      assert.deepStrictEqual(bg.listReviews().map((r) => r.key), ['order:1052:shopify_missing']);
      // R6: the order's other reviews stay next to it (here: a product with no cost).
      let down = false;
      const shopR = {
        async lineItemCosts(ids) { return new Map(ids.map((id) => [id, [{ variantId: 'vNoCost', unitCost: null }]])); },
        async manualPostingFlags(ids) { if (down) throw new Error('Throttled'); return new Map(ids.map((id) => [id, false])); },
      };
      let o3 = { ...o, id: 'gid://shopify/Order/1053', legacyId: '1053', name: '#1053', items: [{ title: 'جديد', variantId: 'vNoCost', price: 600, quantity: 2 }] };
      const b3 = new Books({ accounting: acct, getOrders: () => [o3], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-booksM4c-')), now: clock, getShopify: () => shopR, retryDelayMs: 0 });
      assert.strictEqual((await b3.postOrders()).queued, 1, 'the deposit posts');
      o3 = { ...o3, tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2026-11-06T10:00:00Z' };
      down = true;
      assert.strictEqual((await b3.postOrders()).queued, 0);
      assert.deepStrictEqual(b3.listReviews().map((r) => r.key).sort(), ['order:1053:cost', 'order:1053:shopify_unread']);
    });

    await test('books e2e: F4 — one sync posts a new delivered order\'s deposit, then (second pass, after the queue is sent) its delivery', async () => {
      const o = order1001({ id: 'gid://shopify/Order/1040', legacyId: '1040', name: '#1040', createdAt: '2026-11-03T10:00:00Z', tags: ['deposit-400', 'shipped', 'delivered'], deliveredAt: '2026-11-06T10:00:00Z' });
      const b7 = new Books({ accounting: acct, getOrders: () => [o], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-books7-')), now: clock, getShopify: () => shop });
      const r = await b7.postOrders();
      assert.strictEqual(r.queued, 3);
      const mine = (await entries()).filter((e) => /^order:1040:/.test(e.idempotency_key || ''));
      assert.deepStrictEqual(mine.map((e) => e.idempotency_key), ['order:1040:deposit:1', 'order:1040:delivered', 'order:1040:cogs'], 'deposit sent before the delivery is planned');
      assert.strictEqual(b7.listReviews().length, 0);
      eq((await b7.ledgerFor(['1040'])).get('1040').prepaid, 0);
      // A deposit still waiting in this device's queue (not confirmed yet): the delivery waits for it.
      const o2 = { ...o, id: 'gid://shopify/Order/1041', legacyId: '1041', name: '#1041' };
      const b8 = new Books({ accounting: acct, getOrders: () => [o2], userData: fs.mkdtempSync(path.join(os.tmpdir(), 'satr-books8-')), now: clock, getShopify: () => shop });
      const R = require('../src/accounting/rules');
      const dep = R.planOrder({ ...o2, tags: ['deposit-400'] }, R.emptyState(), { ...(await b8.ctx()) }).entries[0];
      acct.enqueue(dep, 'queued deposit');
      assert.strictEqual((await b8.postOrders()).queued, 0, 'a queued deposit holds the delivery back');
      assert.deepStrictEqual((await keys()).filter((k) => k.startsWith('order:1041:')), []);
      assert.strictEqual(b8.listReviews().length, 0);
      await acct.flush();
      await b8.postOrders();
      assert.deepStrictEqual((await keys()).filter((k) => k.startsWith('order:1041:')).sort(), ['order:1041:cogs', 'order:1041:delivered', 'order:1041:deposit:1']);
    });

    await test('books e2e: F11 — a recount the same day posts only the new difference (#2); queued counts count too', async () => {
      const day = '2026-11-09';
      // The books for that day as corrected since: entries reversed on a later day left out (N7).
      const inv = async () => ((await books.balances(day)).byKey.inventory || money(0)).plus(books.queuedBalance('inventory', day)).minus(await books.reversedAfter('inventory', day));
      const start = await inv();
      await books.action('stockCount', { day, counted: start.minus(100).toString() });
      await books.action('stockCount', { day, counted: start.minus(200).toString() });
      eq(await inv(), start.minus(200), 'the books follow the last count');
      const ks = (await keys()).filter((k) => k.startsWith(`stockcount:${day}`)).sort();
      assert.deepStrictEqual(ks, [`stockcount:${day}`, `stockcount:${day}#2`]);
      assert.deepStrictEqual(await books.action('stockCount', { day, counted: start.minus(200).toString() }), { same: true });
      // A count still in this device's queue (#3) is part of the books for the next one (#4).
      const q = require('../src/accounting/rules').stockCountDraft({ day, counted: start.minus(250).toString(), bookBalance: start.minus(200).toString(), n: 3 });
      acct.enqueue(q, 'queued count');
      eq(await inv(), start.minus(250));
      await books.action('stockCount', { day, counted: start.minus(300).toString() });
      await acct.flush();
      eq(await inv(), start.minus(300));
      assert.deepStrictEqual((await keys()).filter((k) => k.startsWith(`stockcount:${day}`)).sort(), [`stockcount:${day}`, `stockcount:${day}#2`, `stockcount:${day}#3`, `stockcount:${day}#4`]);
    });

    await test('books e2e: F11 — the key filter returns exactly base and base#n (decoys and LIKE/regex wildcards in the base do not widen it)', async () => {
      const R5 = require('../src/accounting/rules');
      const post = (key) => acct.enqueue(R5.expenseDraft({ day: '2026-11-10', category: Object.keys(R5.EXPENSE_CATEGORIES)[0], amount: 1, paidFrom: 'cash', note: key, key }), key);
      const fam = ['kf:2026-12-05', 'kf:2026-12-05#2', 'kf:2026-12-05#13'];
      const decoys = ['kf:2026-12-055', 'kf:2026-12-0X', 'kf:2026-12-06', 'kf:2026-12-05#', 'kf:2026-12-05#2x', 'kf:2026-12-05#2#3', 'xkf:2026-12-05'];
      const wild = ['k_1%.a', 'k_1%.a#2'];
      const wildDecoys = ['kX1%.a', 'k_1Z.a', 'k_1%Ya', 'k_1%.a#'];
      for (const k of [...fam, ...decoys, ...wild, ...wildDecoys]) post(k);
      await acct.flush();
      const got = async (b) => (await books.keyFamilyRows(b)).map((e) => e.idempotency_key).sort();
      assert.deepStrictEqual(await got('kf:2026-12-05'), [...fam].sort());
      assert.deepStrictEqual(await got('k_1%.a'), [...wild].sort());
      assert.deepStrictEqual(await got('kf:2026-12-0'), []);
    });

    await test('books e2e: every report runs and the books still balance', async () => {
      for (const k of ['pl', 'income', 'bs', 'tb', 'cash', 'products', 'ads']) {
        const r = await books.report(k, '2026-10-01', '2026-11-30');
        assert.ok(r.title && Array.isArray(r.headers) && Array.isArray(r.rows), k);
      }
      assert.ok((await books.report('tb', null, '2026-11-30')).balanced);
      assert.ok((await books.report('bs', null, '2026-11-30')).balanced);
      const products = await books.report('products', '2026-10-01', '2026-10-31');
      const khimar = products.rows.find((r) => r[0] === 'خمار');
      assert.ok(khimar, 'product names come from the cost list');
      eq(khimar[1], 1200); eq(khimar[2], 500);
      const cash = (await books.listAccounts()).find((a) => a.code === '1110');
      const gl = await books.report('gl', '2026-10-01', '2026-11-30', { accountId: cash.id });
      assert.ok(gl.rows.length >= 3 && gl.subtitle.includes('1110'));
      await assert.rejects(() => books.report('gl', null, '2026-11-30'), /اختار الحساب/);
      const [ar, en] = await books.reportBoth('bs', null, '2026-11-30');
      assert.deepStrictEqual([ar.title, en.title, en.headers], ['الميزانية', 'Balance sheet', ['Item', 'Amount']]);
      assert.ok(en.rows.some((r) => r[0] === '  Cash'), 'account names in English, indent kept');
      assert.ok(en.rows.some((r) => r[0] === 'Total assets'));
      const pl = await books.report('pl', '2026-10-01', '2026-11-30');
      assert.deepStrictEqual(pl.headers.slice(1, 3), ['2026-10', '2026-11']);
    });

    await test('books e2e: the daily check reads only, once a day; each run replaces the last one\'s findings', async () => {
      const before = (await entries()).length;
      // A statement import with a 65 return fee whose fees entry is not in the books: the check must see it.
      books.recordStatement({ statementLines: [{ line: 1, order: '#X', collected: 0, returnFee: 65 }], returnFees: 65, day: '2026-11-20' }, R.planSettlement({ key: 'fp-e2e', day: '2026-11-20', returnFees: 65 }));
      books.addReviews([{ key: 'audit:0:stale:1.00', reason: A.REASON.held }]);
      const r = await books.auditIfDue(true);
      assert.ok(r && r.found >= 1, JSON.stringify(r));
      assert.strictEqual((await entries()).length, before, 'nothing posted');
      assert.strictEqual(acct.queue.items.length, 0, 'nothing queued');
      const found = books.listReviews().filter((x) => x.key.startsWith('audit:'));
      assert.strictEqual(found.length, r.found, 'the stale finding is gone');
      for (const x of found) assert.ok(Object.values(A.REASON).includes(x.reason), x.reason);
      assert.ok(found.some((x) => x.key.startsWith('audit:statement:') && x.books === '0.00' && x.expected === '65.00'));
      assert.strictEqual(await books.auditIfDue(), null, 'not again the same day');
      const x = found[0];
      books.dismissReview(x.key);
      now += 25 * 3600 * 1000;
      const again = await books.auditIfDue();
      assert.ok(again, 'a day later it runs again');
      assert.ok(!books.listReviews().some((y) => y.key === x.key), 'a dismissed finding with the same amount stays dismissed');
      assert.strictEqual((await entries()).length, before);
      assert.ok(mkBooks().auditAt === books.auditAt, 'the last run time is kept across restarts');
    });
  } finally {
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
