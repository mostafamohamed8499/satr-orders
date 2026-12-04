/* Accounting tests (Phase 2): money, entries, reports, backup format, the Supabase client, the
 * offline queue, and end to end — sign-in, posting, offline queueing, a daily backup and a
 * restore into a new shop — against the real migrations on PGlite (test/db/fake-supabase.js).
 * Nothing here touches a real Supabase project. Called from test/run-tests.js. */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const M = require('../src/accounting/money');
const E = require('../src/accounting/entry');
const R = require('../src/accounting/reports');
const B = require('../src/accounting/backup');
const { SupabaseClient, SupabaseError, projectRef } = require('../src/main/supabase');
const { AcctQueue, isTransient } = require('../src/main/acctQueue');
const { Accounting, errorMessage } = require('../src/main/accounting');
const I = require('../src/shared/i18n');

const ROOT = path.join(__dirname, '..');
const { money } = M;

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `satr-${name}-`));
const res = (status, body) => new Response(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body), { status });

module.exports = async function accountingTests(test) {
  I.setLang('ar');
  const temps = [];

  console.log('\nAccounting: money and entries');

  await test('money: exact decimals, Arabic digits, separators, half-up rounding', () => {
    assert.strictEqual(money('250').toString(), '250');
    assert.strictEqual(money('٢٥٠٫٥').toString(), '250.5');
    assert.strictEqual(money('۱۲۳').toString(), '123');
    assert.strictEqual(money('1,250.50').toString(), '1250.5');
    assert.strictEqual(money(0.1).plus(0.2).toString(), '0.3');
    assert.strictEqual(money('0.00005').toString(), '0.0001');
    assert.strictEqual(money('-0.00005').toString(), '-0.0001');
    assert.strictEqual(money('1.005').toFixed(2), '1.01');
    assert.strictEqual(money('-1.005').toFixed(2), '-1.01');
    assert.strictEqual(money('7').toFixed(0), '7');
    assert.strictEqual(money('2.5').toFixed(6), '2.500000');
    assert.strictEqual(M.sum(['100.1', '200.2', money('-0.3')]).toString(), '300');
    assert.ok(money('10').gt('9.9999') && money('-1').isNegative() && money('0.0000').isZero());
    assert.strictEqual(JSON.stringify({ a: money('12.30') }), '{"a":"12.3"}');
  });

  await test('money: rejects text, empty values and amounts too big for numeric(19,4)', () => {
    for (const bad of ['abc', '', '.', '1.2.3', null, NaN, '1e5']) assert.throws(() => money(bad), /invalid amount/, String(bad));
    assert.doesNotThrow(() => money('999999999999999.9999'));
    assert.throws(() => money('1000000000000000'), /too large/);
  });

  await test('posting keys in the app match the default chart in the migration', () => {
    const sql = ['20261204000002_chart_of_accounts.sql', '20261206000009_satr_rules.sql']
      .map((f) => fs.readFileSync(path.join(ROOT, 'supabase/migrations', f), 'utf8')).join('\n');
    const keys = [...sql.matchAll(/\('\d{4}',\s*'([a-z_]+)'/g)].map((m) => m[1]);
    assert.deepStrictEqual([...keys].sort(), [...E.MAPPING_KEYS].sort());
    assert.strictEqual(E.MAPPING_KEYS.length, 35);
  });

  const goodDraft = () => ({
    entryDate: '2026-01-10',
    description: 'بيع نقدي',
    idempotencyKey: 'test:1',
    lines: [
      { account: { key: 'cash' }, debit: '١٢٥٠٫٥', orderRef: '#1001' },
      { account: { key: 'sales_revenue' }, credit: 1250.5, channel: 'shopify' },
    ],
  });

  await test('entry: a balanced entry passes and becomes post_journal_entry arguments', () => {
    const v = E.validateEntry(goodDraft());
    assert.ok(v.ok, JSON.stringify(v.errors));
    assert.strictEqual(v.totalDebit.toString(), '1250.5');
    assert.deepStrictEqual(E.toPostJournalEntryArgs('org-1', v.entry), {
      p_org: 'org-1',
      p_entry: { entry_date: '2026-01-10', description: 'بيع نقدي', source_type: 'manual', idempotency_key: 'test:1' },
      p_lines: [
        { account_key: 'cash', debit: '1250.5', credit: '0', order_ref: '#1001' },
        { account_key: 'sales_revenue', debit: '0', credit: '1250.5', channel: 'shopify' },
      ],
    });
    const id = '0b7c2f8e-4d1a-4c3b-9e2f-123456789abc';
    const v2 = E.validateEntry({ ...goodDraft(), lines: [{ account: { id }, debit: 5 }, { account: { key: 'cash' }, credit: 5 }] });
    assert.ok(v2.ok);
    assert.strictEqual(E.toPostJournalEntryArgs('o', v2.entry).p_lines[0].account_id, id);
  });

  await test('entry: unbalanced, one line, both sides, negative, bad key/date/source are refused', () => {
    const codes = (d) => E.validateEntry(d).errors.map((e) => e.code);
    const d = goodDraft();
    assert.deepStrictEqual(codes({ ...d, lines: [d.lines[0], { ...d.lines[1], credit: 1250 }] }), ['unbalanced']);
    assert.deepStrictEqual(codes({ ...d, lines: [d.lines[0]] }), ['too_few_lines', 'unbalanced']);
    assert.deepStrictEqual(codes({ ...d, lines: [{ account: { key: 'cash' }, debit: 5, credit: 5 }, { account: { key: 'bank' }, debit: 0, credit: 0 }] }), ['line_not_one_sided', 'line_not_one_sided']);
    assert.ok(codes({ ...d, lines: [{ account: { key: 'cash' }, debit: -5 }, { account: { key: 'bank' }, credit: -5 }] }).includes('invalid_shape'));
    assert.ok(codes({ ...d, lines: [{ account: { key: 'nope' }, debit: 5 }, { account: { key: 'bank' }, credit: 5 }] }).includes('invalid_shape'));
    assert.ok(codes({ ...d, lines: [{ account: { key: 'cash', id: 'x' }, debit: 5 }, { account: { key: 'bank' }, credit: 5 }] }).includes('invalid_shape'));
    assert.ok(codes({ ...d, entryDate: '2026-02-30' }).includes('invalid_shape'));
    assert.ok(codes({ ...d, sourceType: 'reversal' }).includes('invalid_shape'));
    assert.ok(codes({ ...d, sourceType: 'opening_balance' }).includes('invalid_shape'));
    assert.ok(codes({ ...d, sourceType: 'Bad-Type' }).includes('invalid_shape'));
    assert.ok(codes({ ...d, idempotencyKey: 'ab' }).includes('invalid_shape'));
    assert.ok(!E.validateEntry(null).ok && !E.validateEntry({ entryDate: '2026-01-01' }).ok);
  });

  await test('entry: a reversal mirrors every line', () => {
    assert.deepStrictEqual(E.mirrorLines([{ a: 1, debit: '5', credit: '0' }]), [{ a: 1, debit: '0', credit: '5' }]);
  });

  console.log('\nAccounting: reports');

  const ACC = [
    { accountId: 'c', code: '1110', key: 'cash', nameAr: 'الخزينة', nameEn: 'Cash', type: 'asset', normalBalance: 'debit' },
    { accountId: 'cap', code: '3100', key: 'owner_capital', nameAr: 'رأس المال', nameEn: 'Capital', type: 'equity', normalBalance: 'credit' },
    { accountId: 'dr', code: '3300', key: 'owner_drawings', nameAr: 'مسحوبات', nameEn: 'Drawings', type: 'equity', normalBalance: 'debit' },
    { accountId: 's', code: '4100', key: 'sales_revenue', nameAr: 'المبيعات', nameEn: 'Sales', type: 'revenue', normalBalance: 'credit' },
    { accountId: 'disc', code: '4200', key: 'sales_discounts', nameAr: 'خصم', nameEn: 'Discounts', type: 'revenue', normalBalance: 'debit' },
    { accountId: 'cg', code: '5100', key: 'cogs', nameAr: 'تكلفة', nameEn: 'COGS', type: 'expense', normalBalance: 'debit' },
    { accountId: 'ad', code: '6100', key: 'ads_meta', nameAr: 'إعلانات', nameEn: 'Meta ads', type: 'expense', normalBalance: 'debit' },
  ];
  const L = (accountId, entryDate, debit, credit) => ({ accountId, entryDate, debit, credit, normalBalance: ACC.find((a) => a.accountId === accountId).normalBalance });
  const LINES = [
    L('c', '2026-01-01', '10000', '0'), L('cap', '2026-01-01', '0', '10000'),
    L('c', '2026-02-05', '1500', '0'), L('disc', '2026-02-05', '100', '0'), L('s', '2026-02-05', '0', '1600'),
    L('cg', '2026-02-05', '600', '0'), L('c', '2026-02-05', '0', '600'),
    L('ad', '2026-02-10', '250.25', '0'), L('c', '2026-02-10', '0', '250.25'),
    L('dr', '2026-02-20', '500', '0'), L('c', '2026-02-20', '0', '500'),
    L('s', '2026-03-01', '0', '999'), L('c', '2026-03-01', '999', '0'),
  ];

  await test('trial balance: totals agree and balances follow each account\'s normal side', () => {
    const tb = R.computeTrialBalance(LINES);
    assert.ok(tb.balanced);
    assert.strictEqual(tb.totalDebit.toString(), '13949.25');
    const bal = Object.fromEntries(tb.rows.map((r) => [r.accountId, r.balance.toString()]));
    assert.deepStrictEqual(bal, { c: '11148.75', cap: '10000', dr: '500', s: '2599', disc: '100', cg: '600', ad: '250.25' });
  });

  await test('account activity: opening, period movement and closing per account', () => {
    const rows = R.computeAccountActivity(ACC, LINES, '2026-02-01', '2026-02-28');
    const cash = rows.find((r) => r.key === 'cash');
    assert.deepStrictEqual([cash.opening, cash.debit, cash.credit, cash.closing], ['10000.0000', '1500.0000', '1350.2500', '10149.7500']);
    assert.ok(!rows.some((r) => r.key === 'sales_revenue' && r.closing === '2599.0000'), 'March is after the period');
    assert.deepStrictEqual(rows.map((r) => r.code), [...rows.map((r) => r.code)].sort());
    assert.throws(() => R.computeAccountActivity([], LINES, null, '2026-12-31'), /unknown account/);
  });

  await test('income statement and balance sheet (discounts and drawings come out negative; it balances)', () => {
    const rows = R.computeAccountActivity(ACC, LINES, '2026-02-01', '2026-02-28');
    const is = R.incomeStatement(rows);
    assert.deepStrictEqual(is.revenue.map((l) => [l.key, l.amount.toString()]), [['sales_revenue', '1600'], ['sales_discounts', '-100']]);
    assert.deepStrictEqual([is.netSales, is.totalCogs, is.grossProfit, is.totalExpenses, is.netProfit].map(String), ['1500', '600', '900', '250.25', '649.75']);
    const bs = R.balanceSheet(rows);
    assert.ok(bs.balanced);
    assert.deepStrictEqual([bs.totalAssets, bs.profitToDate, bs.totalEquity].map(String), ['10149.75', '649.75', '10149.75']);
    assert.deepStrictEqual(bs.equity.map((l) => [l.key, l.amount.toString()]), [['owner_capital', '10000'], ['owner_drawings', '-500']]);
  });

  await test('ad spend split over the day\'s shipped orders adds up to the piaster', () => {
    const r = R.allocateAdSpend(
      [{ day: '2026-02-01', adSpend: '100' }, { day: '2026-02-02', adSpend: '50' }, { day: '2026-02-03', adSpend: '0' }],
      [{ orderRef: '#3', shippedOn: '2026-02-01' }, { orderRef: '#1', shippedOn: '2026-02-01' }, { orderRef: '#2', shippedOn: '2026-02-01' }, { orderRef: '#9', shippedOn: null }]);
    assert.deepStrictEqual([...r.byOrder].map(([k, v]) => [k, v.toString()]), [['#1', '33.34'], ['#2', '33.33'], ['#3', '33.33']]);
    assert.strictEqual(r.unallocated.toString(), '50');
  });

  console.log('\nAccounting: backup files');

  await test('backup files: daily names, keep the newest 30, ignore other files', () => {
    assert.strictEqual(B.fileNameFor('2026-12-05'), 'satr-backup-2026-12-05.json');
    const names = Array.from({ length: 35 }, (_, i) => B.fileNameFor(new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10)));
    const prune = B.filesToPrune([...names, 'notes.txt', 'satr-backup-2026-11-01.json.tmp']);
    assert.deepStrictEqual(prune, ['satr-backup-2026-11-05.json', 'satr-backup-2026-11-04.json', 'satr-backup-2026-11-03.json', 'satr-backup-2026-11-02.json', 'satr-backup-2026-11-01.json']);
    assert.deepStrictEqual(B.filesToPrune(names.slice(0, 30)), []);
  });

  await test('backup check: refuses other files, broken numbering and unbalanced entries', () => {
    assert.ok(!B.checkBackup({ format: 'x' }).ok);
    assert.ok(!B.checkBackup(null).ok);
    const base = () => B.makeBackup({
      organization: { name: 'ستر' },
      accounts: [{ id: 'a1', code: '1110' }, { id: 'a2', code: '4100' }],
      account_mappings: [],
      journal_entries: [{ id: 'e1', entry_no: 1, entry_date: '2026-01-02', source_type: 'manual' }],
      journal_lines: [{ id: 'l1', entry_id: 'e1', account_id: 'a1', debit: 10, credit: 0 }, { id: 'l2', entry_id: 'e1', account_id: 'a2', debit: 0, credit: 10 }],
      fiscal_periods: [], fiscal_period_events: [],
    }, new Date('2026-12-05T10:00:00Z'));
    const ok = B.checkBackup(base());
    assert.ok(ok.ok, ok.errors.join());
    assert.strictEqual(ok.summary.entries, 1);
    const b1 = base(); b1.journal_lines[1].credit = 9;
    assert.match(B.checkBackup(b1).errors.join(), /not balanced/);
    const b2 = base(); b2.journal_entries[0].entry_no = 2;
    assert.match(B.checkBackup(b2).errors.join(), /not 1\.\.n/);
    const b3 = base(); b3.journal_lines[0].account_id = 'zz';
    assert.match(B.checkBackup(b3).errors.join(), /unknown account/);
    const b4 = base(); b4.version = 9;
    assert.match(B.checkBackup(b4).errors.join(), /version/);
    // A version-1 file (before the Satr lists) still checks and restores; lists must point at real accounts.
    const v1 = base(); v1.version = 1; delete v1.partners; delete v1.suppliers; delete v1.product_costs; delete v1.recurring_expenses;
    assert.ok(B.checkBackup(v1).ok);
    assert.ok(!B.buildRestorePlan(v1, { accounts: [], mappings: [] }).some((x) => ['partner', 'supplier', 'cost', 'recurring'].includes(x.op)));
    const b5 = base(); b5.suppliers = [{ name: 'x', account_id: 'zz' }];
    assert.match(B.checkBackup(b5).errors.join(), /supplier x: unknown account/);
  });

  await test('restore: a shop that has other entries is never restored into', () => {
    const b = { journal_entries: [{ id: 'e1', entry_no: 1, source_type: 'manual', idempotency_key: 'app:1' }] };
    assert.ok(B.matchExisting(b, []).ok);
    assert.ok(B.matchExisting(b, [{ id: 'x', entry_no: 1, source_type: 'manual', idempotency_key: 'app:1' }]).ok);
    assert.ok(!B.matchExisting(b, [{ id: 'x', entry_no: 1, source_type: 'manual', idempotency_key: 'app:2' }]).ok);
    assert.ok(!B.matchExisting(b, [{ id: 'x', entry_no: 2, source_type: 'manual', idempotency_key: 'app:1' }]).ok);
  });

  console.log('\nAccounting: Supabase client (mocked network)');

  const mkClient = (fetchImpl, { lookup, now, session = null, cfg } = {}) => {
    const store = { s: session };
    const c = new SupabaseClient({
      getConfig: () => cfg || { url: 'https://abcdefghijklmnopqrst.supabase.co/', anonKey: 'k' },
      session: { get: () => store.s, set: (s) => { store.s = s; } },
      fetchImpl, lookup: lookup || (async () => ({})), now: now || (() => 1_000_000),
    });
    return { c, store };
  };

  await test('client: project URL check and missing settings', async () => {
    assert.strictEqual(projectRef('https://abcdefghijklmnopqrst.supabase.co'), 'abcdefghijklmnopqrst');
    assert.strictEqual(projectRef('http://abcdefghijklmnopqrst.supabase.co'), null);
    assert.strictEqual(projectRef('https://evil.com/abcdefghijklmnopqrst.supabase.co'), null);
    const { c } = mkClient(async () => res(200, {}), { cfg: { url: '', anonKey: '' } });
    await assert.rejects(() => c.ping(), (e) => e.kind === 'config');
  });

  await test('client: sign-in keeps the session; wrong password is "auth / invalid_credentials"', async () => {
    const seen = [];
    const { c, store } = mkClient(async (url, init) => {
      seen.push([url, init.headers.apikey, JSON.parse(init.body)]);
      return JSON.parse(init.body).password === 'right'
        ? res(200, { access_token: 'A', refresh_token: 'R', expires_in: 3600, user: { id: 'u1', email: 'x@y.z' } })
        : res(400, { code: 'invalid_credentials', msg: 'Invalid login credentials' });
    });
    await assert.rejects(() => c.signIn('x@y.z', 'wrong'), (e) => e.kind === 'auth' && e.code === 'invalid_credentials');
    assert.strictEqual(store.s, null);
    await c.signIn(' x@y.z ', 'right');
    assert.deepStrictEqual(store.s, { access_token: 'A', refresh_token: 'R', expires_at: 1_000_000 + 3600_000, user: { id: 'u1', email: 'x@y.z' } });
    assert.strictEqual(seen[1][0], 'https://abcdefghijklmnopqrst.supabase.co/auth/v1/token?grant_type=password');
    assert.strictEqual(seen[1][1], 'k');
    assert.strictEqual(seen[1][2].email, 'x@y.z');
  });

  await test('client: refreshes an expiring token once; a refused refresh signs out', async () => {
    let t0 = 0;
    let refreshes = 0;
    let refuse = false;
    const auths = [];
    const { c, store } = mkClient(async (url, init) => {
      if (url.includes('grant_type=refresh_token')) {
        refreshes++;
        return refuse ? res(400, { code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }) : res(200, { access_token: 'B', refresh_token: 'R2', expires_in: 3600, user: { id: 'u1' } });
      }
      auths.push(init.headers.Authorization);
      return res(200, [{ ok: 1 }]);
    }, { now: () => t0, session: { access_token: 'A', refresh_token: 'R', expires_at: 30_000, user: { id: 'u1' } } });
    await Promise.all([c.rest('GET', 'x'), c.rest('GET', 'y')]);
    assert.strictEqual(refreshes, 1, 'two calls at once share one refresh');
    assert.deepStrictEqual(auths, ['Bearer B', 'Bearer B']);
    assert.strictEqual(store.s.refresh_token, 'R2');
    t0 = 10_000_000;
    refuse = true;
    await assert.rejects(() => c.rest('GET', 'x'), (e) => e.kind === 'auth');
    assert.strictEqual(store.s, null);
  });

  await test('client: error kinds — paused (540 / name gone), offline, database refusal, expired JWT', async () => {
    const kind = async (fetchImpl, lookup) => {
      const { c } = mkClient(fetchImpl, { lookup, session: { access_token: 'A', refresh_token: 'R', expires_at: 9e15 } });
      try { await c.rpc('f'); return 'none'; } catch (e) { return [e.kind, e.code || '']; }
    };
    const dnsFail = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); };
    assert.deepStrictEqual(await kind(async () => res(540, 'Project paused')), ['paused', '']);
    assert.deepStrictEqual(await kind(dnsFail, async () => ({ address: '1.1.1.1' })), ['paused', 'ENOTFOUND']);
    assert.deepStrictEqual(await kind(dnsFail, async () => { throw new Error('no dns'); }), ['offline', 'ENOTFOUND']);
    assert.deepStrictEqual(await kind(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }), ['offline', 'ECONNRESET']);
    assert.deepStrictEqual(await kind(async () => res(400, { code: '22023', message: 'entry is not balanced' })), ['db', '22023']);
    assert.deepStrictEqual(await kind(async () => res(401, { code: 'PGRST301', message: 'JWT expired' })), ['auth', 'PGRST301']);
    assert.deepStrictEqual(await kind(async () => res(502, 'Bad gateway')), ['http', '']);
  });

  console.log('\nAccounting: offline queue');

  await test('queue: what is typed offline is saved to disk and sent in order later', async () => {
    const dir = tmpDir('queue'); temps.push(dir);
    const file = path.join(dir, 'q.json');
    const q = new AcctQueue(file);
    q.add('post', { n: 1 }, 'one');
    q.add('post', { n: 2 }, 'two');
    q.add('post', { n: 3 }, 'three');
    assert.strictEqual(new AcctQueue(file).size, 3, 'survives a restart');
    let online = false;
    const sent = [];
    const run = async (item) => {
      if (!online) throw new SupabaseError('offline', 'no internet');
      if (item.args.n === 2) throw new SupabaseError('db', 'period is closed', { code: '22023' });
      sent.push(item.args.n);
      return `id${item.args.n}`;
    };
    const r1 = await q.flush(run);
    assert.strictEqual(r1.stoppedBy.kind, 'offline');
    assert.strictEqual(q.size, 3);
    assert.strictEqual(q.items[0].attempts, 1);
    online = true;
    const r2 = await q.flush(run);
    assert.deepStrictEqual(sent, [1, 3]);
    assert.deepStrictEqual(r2.sent.map((x) => x.result), ['id1', 'id3']);
    assert.strictEqual(q.size, 0);
    assert.deepStrictEqual(q.failed.map((f) => [f.label, f.lastError, f.code]), [['two', 'period is closed', '22023']]);
    const reread = new AcctQueue(file);
    assert.strictEqual(reread.failed.length, 1);
    assert.ok(reread.retryFailed(reread.failed[0].id));
    assert.strictEqual(reread.size, 1);
    assert.ok(!reread.dismissFailed('nope'));
    assert.strictEqual((fs.statSync(file).mode & 0o777).toString(8), '600');
  });

  await test('queue: an item added while a flush is running is sent by the next one, not left waiting', async () => {
    const dir = tmpDir('queue2'); temps.push(dir);
    const q = new AcctQueue(path.join(dir, 'q.json'));
    let release;
    const gate = new Promise((r) => { release = r; });
    q.add('post', { n: 1 });
    const first = q.flush(async (item) => { await gate; return item.args.n; });
    const late = q.add('post', { n: 2 });
    const second = q.flush(async (item) => item.args.n * 10);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.strictEqual(q.size, 0);
    assert.ok(a.sent.some((x) => x.item.id === late.id) || b.sent.some((x) => x.item.id === late.id));
    assert.ok(b.sent.some((x) => x.item.id === late.id), 'the caller that added it sees it sent');
    // Regression: a flush of an empty queue used to leave its "running" marker set for good,
    // so nothing added later was ever sent.
    await q.flush(async () => 'x');
    assert.strictEqual(q.flushing, null);
    q.add('post', { n: 3 });
    const c = await q.flush(async (item) => item.args.n);
    assert.deepStrictEqual(c.sent.map((x) => x.result), [3]);
  });

  await test('queue: only "try later" errors keep an item waiting', () => {
    assert.ok(isTransient(new SupabaseError('offline', '')) && isTransient(new SupabaseError('paused', '')) && isTransient(new SupabaseError('auth', '')));
    assert.ok(isTransient(new SupabaseError('http', '', { status: 503 })) && isTransient(new Error('x')));
    assert.ok(!isTransient(new SupabaseError('db', '', { code: '22023' })) && !isTransient(new SupabaseError('http', '', { status: 404 })));
  });


  console.log('\nAccounting: settings and keys');

  await test('settings: Satr\'s project URL and publishable key are the defaults; the session stays encrypted', () => {
    const dir = tmpDir('settings'); temps.push(dir);
    const P = require('../src/shared/supabase-project');
    const ePath = require.resolve('electron');
    const sPath = require.resolve('../src/main/settings');
    const before = require.cache[ePath];
    require.cache[ePath] = { id: ePath, filename: ePath, loaded: true, exports: {
      app: { getPath: () => dir },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (v) => Buffer.from('X' + v), decryptString: (b) => b.toString().slice(1) },
    } };
    const fresh = () => { delete require.cache[sPath]; return require('../src/main/settings'); };
    try {
      let S = fresh();
      assert.strictEqual(S.load().supabaseUrl, P.url);
      assert.strictEqual(S.load().supabaseAnonKey, P.anonKey);
      S.save({ supabaseUrl: '', supabaseAnonKey: '' });
      S.saveInternal({ supabaseSession: '{"access_token":"t"}' });
      S.save({ acctOrgId: 'from-the-form', supabaseSession: 'from-the-form' });
      const file = path.join(dir, 'settings.json');
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(disk.supabaseSession.startsWith('enc:'), 'session encrypted on disk');
      assert.strictEqual(disk.supabaseAnonKey, P.anonKey);
      assert.strictEqual(disk.supabaseUrl, P.url);
      S = fresh();
      assert.strictEqual(S.load().supabaseSession, '{"access_token":"t"}');
      assert.strictEqual(S.load().acctOrgId, '', 'internal keys are not set from the form');
      const pv = S.publicView();
      assert.ok(!('supabaseSession' in pv) && !('supabaseSessionSet' in pv));
      assert.strictEqual(pv.supabaseAnonKey, P.anonKey);
      // 1.8.0 kept the key encrypted: still read.
      fs.writeFileSync(file, JSON.stringify({ supabaseAnonKey: 'enc:' + Buffer.from('Xsb_publishable_old').toString('base64') }));
      S = fresh();
      assert.strictEqual(S.load().supabaseAnonKey, 'sb_publishable_old');
      assert.strictEqual(S.load().supabaseUrl, P.url);
    } finally {
      if (before) require.cache[ePath] = before; else delete require.cache[ePath];
      delete require.cache[sPath];
    }
  });

  await test('no service-role or secret key anywhere in the repo (only the public URL + publishable key)', () => {
    const { execFileSync } = require('child_process');
    const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' }).split('\n')
      .filter((f) => f && !/^(node_modules|dist|test\/out)\//.test(f) && !/\.(png|ico|icns|xlsx|jpg|jpeg|gif|woff2?|ttf)$/i.test(f));
    const bad = [];
    for (const f of files) {
      let txt;
      try { txt = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
      if (/sb_secret_[A-Za-z0-9_-]{8,}/.test(txt)) bad.push(`${f}: sb_secret_ key`);
      for (const m of txt.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g)) {
        let role = '';
        try { role = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')).role; } catch { /* not a JWT */ }
        if (role === 'service_role') bad.push(`${f}: service_role JWT`);
      }
    }
    assert.deepStrictEqual(bad, []);
    const P = require('../src/shared/supabase-project');
    assert.match(P.anonKey, /^sb_publishable_/);
  });

  // ---- End to end on PGlite ----
  console.log('\nAccounting: end to end (sign-in, offline, backup, restore) on PGlite');
  let fake = null;
  await test('e2e: fake Supabase starts with the real migrations', async () => {
    fake = await require('./db/fake-supabase').startFakeSupabase();
  });
  if (!fake) return;

  const mkAcct = (name) => {
    const dir = tmpDir(`acct-${name}`); temps.push(dir);
    let s = { supabaseUrl: fake.url, supabaseAnonKey: fake.anonKey, supabaseSession: '', acctOrgId: '', acctShopName: '', acctLastBackup: '', acctLastPing: 0, backupDir: path.join(dir, 'Satr Backups') };
    const settings = { load: () => ({ ...s }), saveInternal: (p) => { s = { ...s, ...p }; } };
    return new Accounting({ settings, dirs: { userData: dir, documents: dir }, fetchImpl: fake.fetchImpl, lookup: fake.lookup });
  };
  const signedIn = async (name) => {
    await fake.addUser(`${name}@satr.test`);
    const a = mkAcct(name);
    await a.signIn(`${name}@satr.test`, fake.password);
    return a;
  };
  // The ledger with ids replaced by numbers / codes, to compare two shops.
  const snapshot = async (acct) => {
    const b = await acct.exportAll();
    const code = new Map(b.accounts.map((a) => [a.id, a.code]));
    const no = new Map(b.journal_entries.map((e) => [e.id, e.entry_no]));
    return {
      books: [b.organization.books_start_date, b.organization.vat_enabled],
      accounts: b.accounts.map((a) => [a.code, a.name_ar, a.name_en, a.type, a.normal_balance, a.parent_id ? code.get(a.parent_id) : null].join('|')).sort(),
      mappings: b.account_mappings.map((m) => `${m.key}=${code.get(m.account_id)}`).sort(),
      entries: b.journal_entries.map((e) => [e.entry_no, e.entry_date, e.source_type, e.description, e.status, e.reverses_entry_id ? no.get(e.reverses_entry_id) : null].join('|')),
      lines: b.journal_lines.map((l) => [no.get(l.entry_id), l.line_no, code.get(l.account_id), money(l.debit), money(l.credit), l.description || ''].join('|')).sort(),
      closed: b.fiscal_periods.filter((p) => p.status === 'closed').map((p) => p.start_date).sort(),
      partners: b.partners.map((p) => [p.name, Number(p.share), code.get(p.capital_account_id), code.get(p.drawings_account_id), p.is_active].join('|')).sort(),
      suppliers: b.suppliers.map((x) => [x.name, code.get(x.account_id), x.is_active].join('|')).sort(),
      costs: b.product_costs.map((x) => [x.variant_ref, x.title, money(x.cost)].join('|')).sort(),
      recurring: b.recurring_expenses.map((r) => [r.name, r.category, money(r.amount), code.get(r.paid_from) || r.paid_from, r.day_of_month, r.is_active].join('|')).sort(),
    };
  };

  let shopA = null;
  let backupFile = null;
  let expected = null;
  try {
    await test('e2e: wrong password is refused with a clear message; nothing is saved', async () => {
      await fake.addUser('w@satr.test');
      const a = mkAcct('w');
      await assert.rejects(() => a.signIn('w@satr.test', 'nope'), /الإيميل أو الباسورد غلط/);
      assert.ok(!a.status().signedIn);
    });

    await test('e2e: first sign-in creates the shop with the default chart', async () => {
      shopA = await signedIn('a');
      const st = shopA.status();
      assert.ok(st.signedIn && st.state === 'ok' && st.shopName === 'ستر' && st.orgId);
      const accounts = await shopA.client.selectAll('accounts', `org_id=eq.${st.orgId}`);
      assert.strictEqual(accounts.length, 35);
      assert.strictEqual(await shopA.ensureShop(), st.orgId, 'signing in again keeps the same shop');
    });

    await test('e2e: post, reverse, opening balances, custom account and a closed month', async () => {
      const org = shopA.orgId();
      const c = shopA.client;
      await c.rpc('update_books_settings', { p_org: org, p_start_date: '2026-01-01', p_vat_enabled: false });
      await c.rpc('post_opening_balances', { p_org: org, p_date: '2026-01-01', p_lines: [{ account_key: 'cash', debit: '5000', credit: '0' }, { account_key: 'owner_capital', debit: '0', credit: '3000' }] });
      const [snap] = await c.insert('accounts', { org_id: org, code: '6130', name_ar: 'إعلانات سناب', name_en: 'Snapchat ads', type: 'expense', normal_balance: 'debit', is_active: true });
      await c.update('accounts', `org_id=eq.${org}&code=eq.6900`, { name_ar: 'مصروفات متنوعة' });
      await c.update('account_mappings', `org_id=eq.${org}&key=eq.ads_tiktok`, { account_id: snap.id });
      const sale = await shopA.postEntry({ entryDate: '2026-01-10', description: 'بيع', lines: [{ account: { key: 'cash' }, debit: '1000' }, { account: { key: 'sales_revenue' }, credit: '1000' }] });
      const ad = await shopA.postEntry({ entryDate: '2026-01-20', description: 'إعلان', lines: [{ account: { id: snap.id }, debit: '250.5' }, { account: { key: 'cash' }, credit: '250.5' }] });
      await shopA.postEntry({ entryDate: '2026-02-03', description: 'تكلفة', lines: [{ account: { key: 'cogs' }, debit: '٣٠٠٫٢٥' }, { account: { key: 'inventory' }, credit: '٣٠٠٫٢٥' }] });
      assert.ok(sale.id && ad.id);
      const rev = await shopA.reverseEntry(ad.id, '2026-02-10', 'اتسجّل غلط');
      assert.ok(rev.id);
      await c.rpc('close_period', { p_org: org, p_month: '2026-01-01' });
      // A post into the closed month is refused by the database and kept in "failed", not lost.
      await assert.rejects(() => shopA.postEntry({ entryDate: '2026-01-25', lines: [{ account: { key: 'cash' }, debit: 1 }, { account: { key: 'bank' }, credit: 1 }] }, 'متأخر'), /قاعدة البيانات رفضت/);
      assert.strictEqual(shopA.status().failed.length, 1);
      assert.strictEqual(shopA.status().failed[0].label, 'متأخر');
      shopA.dismissFailed(shopA.status().failed[0].id);
      assert.strictEqual(shopA.status().failed.length, 0);
      // Satr lists: partners (one stopped), a supplier, a product cost, recurring expenses
      // (one paid by the supplier on credit) and the January posting of one of them.
      await c.rpc('create_partner', { p_org: org, p_name: 'مصطفى', p_share: 60 });
      const old = await c.rpc('create_partner', { p_org: org, p_name: 'شريك قديم', p_share: 0 });
      await c.update('partners', `org_id=eq.${org}&id=eq.${old}`, { is_active: false });
      const supId = await c.rpc('create_supplier', { p_org: org, p_name: 'الورشة' });
      const [sup] = await c.selectAll('suppliers', `id=eq.${supId}`);
      await c.insert('product_costs', { org_id: org, variant_ref: 'gid://shopify/ProductVariant/1', title: 'خمار', cost: '210.5' });
      const [rent] = await c.insert('recurring_expenses', { org_id: org, name: 'إيجار', category: 'rent', amount: '4000', paid_from: 'bank', day_of_month: 1, start_month: '2026-01-01' });
      await c.insert('recurring_expenses', { org_id: org, name: 'خياطة شهرية', category: 'tailoring', amount: '1500', paid_from: sup.account_id, day_of_month: 5, start_month: '2026-02-01' });
      await shopA.postEntry({ entryDate: '2026-02-01', description: 'إيجار', sourceType: 'recurring_expense', idempotencyKey: `recurring:${rent.id}:2026-02`, lines: [{ account: { key: 'rent' }, debit: '4000' }, { account: { key: 'bank' }, credit: '4000' }] });
      expected = await snapshot(shopA);
      assert.strictEqual(expected.entries.length, 6);
      assert.strictEqual(expected.partners.length, 2);
      assert.strictEqual(expected.recurring.length, 2);
      assert.deepStrictEqual(expected.closed, ['2026-01-01']);
    });

    await test('e2e: daily backup file is written, checked and named by day', async () => {
      const r = await shopA.backupNow();
      backupFile = r.file;
      assert.ok(fs.existsSync(backupFile));
      assert.match(path.basename(backupFile), /^satr-backup-\d{4}-\d{2}-\d{2}\.json$/);
      assert.strictEqual(path.dirname(backupFile), shopA.backupDir());
      assert.ok(shopA.backupDir().endsWith('Satr Backups'));
      assert.strictEqual(shopA.status().lastBackup, path.basename(backupFile).slice(12, 22));
      const b = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
      assert.ok(B.checkBackup(b).ok);
      assert.strictEqual(b.counts.entries, 6);
      assert.strictEqual(b.version, 2);
      assert.strictEqual(B.checkBackup(b).summary.partners, 2);
      assert.ok(!JSON.stringify(b).includes(fake.anonKey) && !JSON.stringify(b).includes('tok-'), 'no keys or tokens in the backup');
    });

    await test('e2e: restore into a new empty shop gives the same ledger', async () => {
      const shopB = await signedIn('b');
      const p = shopB.prepareRestore(backupFile);
      assert.strictEqual(p.summary.entries, 6);
      const progress = [];
      const r = await shopB.runRestore(p.token, (x) => progress.push(x));
      assert.strictEqual(r.entries, 6);
      assert.strictEqual(progress[progress.length - 1].step, r.steps);
      assert.deepStrictEqual(await snapshot(shopB), expected);
      // The rent was posted for 2026-02 under its old id: the restored one starts in March.
      const rec = await shopB.client.selectAll('recurring_expenses', `org_id=eq.${shopB.orgId()}&name=eq.${encodeURIComponent('إيجار')}`);
      assert.strictEqual(String(rec[0].start_month).slice(0, 10), '2026-03-01');
      await assert.rejects(() => shopB.runRestore(p.token), /اختاري ملف النسخة تاني/, 'a token is used once');
    });

    await test('e2e: a restore cut off by the internet continues where it stopped, without duplicates', async () => {
      const shopC = await signedIn('c');
      fake.net.failAfter = 1;
      const p1 = shopC.prepareRestore(backupFile);
      await assert.rejects(() => shopC.runRestore(p1.token), /مفيش إنترنت/);
      fake.net.failAfter = null;
      const partial = await snapshot(shopC);
      assert.ok(partial.entries.length > 0 && partial.entries.length < 6, `stopped part way (${partial.entries.length})`);
      const p2 = shopC.prepareRestore(backupFile);
      await shopC.runRestore(p2.token);
      assert.deepStrictEqual(await snapshot(shopC), expected);
    });

    await test('e2e: restore refuses a shop that already has its own entries', async () => {
      const shopD = await signedIn('d');
      await shopD.postEntry({ entryDate: '2026-03-01', lines: [{ account: { key: 'cash' }, debit: 1 }, { account: { key: 'bank' }, credit: 1 }] });
      const p = shopD.prepareRestore(backupFile);
      await assert.rejects(() => shopD.runRestore(p.token), /مينفعش نسترجع/);
      assert.strictEqual((await snapshot(shopD)).entries.length, 1);
    });

    await test('e2e: a damaged backup file is refused before anything is sent', async () => {
      const shopE = mkAcct('e-damaged');
      const bad = path.join(path.dirname(backupFile), 'bad.json');
      const b = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
      b.journal_lines[0].debit = Number(b.journal_lines[0].debit) + 1;
      fs.writeFileSync(bad, JSON.stringify(b));
      assert.throws(() => shopE.prepareRestore(bad), /مش نسخة احتياطية سليمة/);
      fs.writeFileSync(bad, 'not json');
      assert.throws(() => shopE.prepareRestore(bad), /مش نسخة احتياطية من ستر/);
    });

    await test('e2e: offline and paused project — clear state, entries queued on disk, sent when back', async () => {
      const shopF = await signedIn('f');
      fake.net.down = 'offline';
      await shopF.ping({ force: true });
      assert.strictEqual(shopF.status().state, 'offline');
      assert.match(shopF.status().message, /مفيش إنترنت/);
      const r = await shopF.postEntry({ entryDate: '2026-03-02', description: 'وقت ما النت قاطع', lines: [{ account: { key: 'cash' }, debit: 75 }, { account: { key: 'sales_revenue' }, credit: 75 }] });
      assert.deepStrictEqual(r, { queued: true });
      assert.strictEqual(shopF.status().queued, 1);
      assert.strictEqual(new AcctQueue(shopF.queue.file).size, 1, 'saved to disk');
      fake.net.down = 'paused';
      await shopF.ping({ force: true });
      assert.strictEqual(shopF.status().state, 'paused');
      assert.match(shopF.status().message, /Restore project/);
      fake.net.down = null;
      await shopF.ping({ force: true });
      await shopF.flush();
      assert.strictEqual(shopF.status().state, 'ok');
      assert.strictEqual(shopF.status().queued, 0);
      const s = await snapshot(shopF);
      assert.deepStrictEqual(s.entries, ['1|2026-03-02|manual|وقت ما النت قاطع|posted|']);
      await shopF.flush();
      assert.strictEqual((await snapshot(shopF)).entries.length, 1, 'sending again never doubles it');
    });

    await test('e2e: keep-awake ping works without signing in; sign-out clears the session', async () => {
      const shopG = await signedIn('g');
      fake.net.calls.length = 0;
      await shopG.ping({ force: true });
      assert.deepStrictEqual(fake.net.calls, ['/rest/v1/rpc/app_ping']);
      const st = await shopG.signOut();
      assert.ok(!st.signedIn && st.state === 'signed_out' && !st.orgId);
      await shopG.ping({ force: true });
      assert.strictEqual(shopG.status().state, 'signed_out');
      assert.throws(() => shopG.orgId(), /سجّلي دخول/);
    });


    await test('create-satr-user: makes a confirmed user who owns Satr\'s shop; the app then signs straight in', async () => {
      const { createSatrUser } = require('../scripts/create-satr-user');
      let keyCalls = 0;
      const opts = { url: fake.url, anonKey: fake.anonKey, fetchImpl: fake.fetchImpl, serviceKey: () => { keyCalls++; return fake.serviceKey; } };
      const r = await createSatrUser({ ...opts, email: ' Owner@Satr.test ', password: 'long-enough-pw' });
      assert.ok(r.orgId && !r.existed);
      assert.strictEqual(keyCalls, 1);
      const { rows } = await fake.db.query("select m.role, o.name from public.memberships m join public.organizations o on o.id = m.org_id join auth.users u on u.id = m.user_id where u.email = 'owner@satr.test'");
      assert.deepStrictEqual(rows, [{ role: 'owner', name: 'ستر' }]);
      const app = mkAcct('owner');
      await app.signIn('owner@satr.test', 'long-enough-pw');
      assert.strictEqual(app.status().orgId, r.orgId, 'the app finds the same shop');
      const again = await createSatrUser({ ...opts, email: 'owner@satr.test', password: 'long-enough-pw' });
      assert.ok(again.existed && again.orgId === r.orgId, 'running it again changes nothing');
      await assert.rejects(() => createSatrUser({ ...opts, email: 'owner@satr.test', password: 'another-password' }), /بباسورد تاني/);
      await assert.rejects(() => createSatrUser({ ...opts, email: 'x@satr.test', password: 'long-enough-pw', serviceKey: () => 'wrong-key' }), /رفض إنشاء الحساب/);
      keyCalls = 0;
      await assert.rejects(() => createSatrUser({ ...opts, email: 'not-an-email', password: 'long-enough-pw' }), /الإيميل مش مظبوط/);
      await assert.rejects(() => createSatrUser({ ...opts, email: 'y@satr.test', password: 'short' }), /8 حروف/);
      assert.strictEqual(keyCalls, 0, 'the key is not fetched for bad input');
      const src = fs.readFileSync(path.join(ROOT, 'scripts/create-satr-user.js'), 'utf8');
      assert.ok(!/writeFile|appendFile/.test(src), 'the script writes no files');
      assert.ok(/read -rs "PW1/.test(fs.readFileSync(path.join(ROOT, 'create-satr-user.command'), 'utf8')), 'password is read hidden');
    });

    await test('e2e: error messages tell what to do', () => {
      assert.match(errorMessage({ kind: 'paused' }), /supabase\.com\/dashboard/);
      assert.match(errorMessage({ kind: 'config' }), /الإعدادات/);
      assert.match(errorMessage({ kind: 'db', code: '42501' }), /مش مسموح/);
    });
  } finally {
    fake.net.down = null;
    fake.net.failAfter = null;
    await fake.close();
    for (const d of temps) fs.rmSync(d, { recursive: true, force: true });
  }
};
