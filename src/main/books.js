/* The books in the main process: automatic entries from orders (run after each Shopify sync),
 * settlements, expenses, suppliers, partners, product costs, Meta ad spend, opening balances,
 * period locking and reports. Rules come from src/accounting/rules.js (docs/ACCOUNTING_RULES.md);
 * this file only gathers the facts, posts through the offline queue, and keeps the
 * «محتاج مراجعة» list (on disk, per device). Every Supabase call goes through Accounting. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const R = require('../accounting/rules');
const A = require('../accounting/audit');
const { isTransient } = require('./acctQueue');
const T = require('../accounting/tables');
const { money, ZERO } = require('../accounting/money');
const I = require('../shared/i18n');
const EN = require('../shared/strings-en');

const { t } = I;
const EN_NORM = new Map(Object.entries(EN).filter(([, v]) => typeof v === 'string').map(([k, v]) => [I.norm(k), v]));

/** A report table in English: labels with an exact English entry are swapped (indent kept). */
function translateTable(tbl, en) {
  if (!en) return tbl;
  const tr = (x) => {
    if (typeof x !== 'string') return x;
    const hit = EN_NORM.get(I.norm(x));
    return hit == null ? x : /^\s*/.exec(x)[0] + hit;
  };
  return { ...tbl, title: tr(tbl.title), headers: tbl.headers.map(tr), rows: tbl.rows.map((r) => r.map(tr)), totals: (tbl.totals || []).map(tr) };
}

/** Automatic order entries (§4): reversing one offers «اعكس وأعد الحساب» / «اعكس وهسجّله بإيدي». */
const ORDER_AUTO_TYPES = new Set(['order_deposit', 'order_paid', 'order_delivered', 'order_cogs', 'order_forfeit']);
/**
 * س6: the settlement fingerprint — every settled order with its amounts (collected, fees) plus what
 * arrived, sorted, hashed. '' when the settlement names no order (a new id per settlement then).
 */
function settlementFingerprint(p) {
  const two = (v) => { try { return money(v || 0).toFixed(2); } catch { return '0.00'; } };
  const lines = (Array.isArray(p.lines) ? p.lines : [])
    .filter((l) => l && l.orderId != null && String(l.orderId).trim())
    .map((l) => `${String(l.orderId).trim()}|${two(l.collected)}|${two(l.fees)}`)
    .sort();
  if (!lines.length) return '';
  const fees = [p.shippingFees, p.codFees, p.returnFees].map(two).join('|');
  return crypto.createHash('sha256').update(JSON.stringify([lines, two(p.received), fees])).digest('hex').slice(0, 20);
}
/**
 * A statement's transfer can't be more than its own lines brought in (collected − fees): an amount
 * typed for more orders than were settled (Shopify marked only some) would count the others'
 * money now and again when they are settled later (N8). Then the transfer and the COD expected
 * are cut to the lines'.
 */
function capToLines(p) {
  const lines = Array.isArray(p.lines) ? p.lines : [];
  if (!lines.some((l) => Number(l.collected) > 0)) return p;
  let collected = ZERO;
  let net = ZERO;
  for (const l of lines) {
    const c = money(l.collected || 0);
    collected = collected.plus(c);
    net = net.plus(c).minus(p.feeColumns ? money(l.fees || 0) : ZERO);
  }
  let received;
  try { received = money(p.received || 0); } catch { return p; }
  if (!received.gt(net)) return p;
  const expected = (() => { try { return money(p.expectedCod || 0); } catch { return ZERO; } })();
  return { ...p, received: (net.gt(0) ? net : ZERO).toString(), expectedCod: (expected.gt(collected) ? collected : expected).toString() };
}
const DEFAULT_GATEWAYS = Object.freeze({ instapay: 'bank', 'bank transfer': 'bank', 'bank deposit': 'bank', 'vodafone cash': 'vodafone_cash', cash: 'cash' });
const CHUNK = 200;
/** Same as the rules' product_ref on sales lines: variant, else SKU, else title. */
const productRef = (i) => String(i.variantId || i.sku || i.title);
const uuid = () => crypto.randomUUID();
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const needDay = (d) => { if (!DAY.test(String(d || ''))) throw new Error(t('التاريخ غلط')); return d; };
const needAmount = (v) => {
  let m;
  try { m = money(v); } catch { throw new Error(t('المبلغ غلط')); }
  if (!m.gt(0)) throw new Error(t('المبلغ لازم يكون أكبر من صفر'));
  return m.toString();
};
/** Messages thrown by rules.js are Arabic interface text: translate them. */
const tr = (fn) => { try { return fn(); } catch (e) { throw new Error(t(e.message)); } };

/** Reviews «تجاهل» can't hide: an order waiting for Shopify (R6). */
const KEEP_REVIEW = /:shopify_(unread|missing)$/;
/** The daily check runs at most this often. */
const AUDIT_EVERY_MS = 24 * 3600 * 1000;

class Books {
  /** accounting: Accounting; getOrders(): the synced orders; userData: folder for the review list. */
  constructor({ accounting, getOrders, userData, now, getShopify, refreshOrder, retryDelayMs }) {
    this.acct = accounting;
    this.retryDelayMs = retryDelayMs == null ? 2000 : retryDelayMs; // before the second Shopify read (throttle, blip)
    this.refreshOrder = refreshOrder || (async () => null);
    this.getOrders = getOrders || (() => []);
    this.getShopify = getShopify || (() => null);
    this.lineFile = path.join(userData, 'accounting-line-costs.json');
    this.lineCosts = new Map(); // order id → { at: updatedAt, lines: [{ variantId, unitCost }] }
    this.shopifyCostError = '';
    this.shopifyCostRetryAt = 0;
    try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(this.lineFile, 'utf8')))) this.lineCosts.set(k, v); } catch { /* none yet */ }
    this.now = now || (() => Date.now());
    this.file = path.join(userData, 'accounting-reviews.json');
    this.infoFile = path.join(userData, 'accounting-info.json');
    this.statementFile = path.join(userData, 'accounting-statements.json');
    this.auditAt = 0;
    this.reviews = new Map();
    this.dismissed = new Set();
    this.infoCache = null;
    this.costCache = null;
    this.running = null;
    this.lastRun = null;
    this.load();
  }

  // ─── Review list («محتاج مراجعة») ──────────────────────────────────────────

  load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const r of d.reviews || []) this.reviews.set(r.key, r);
      for (const k of d.dismissed || []) this.dismissed.add(k);
      this.auditAt = Number(d.auditAt) || 0;
    } catch { /* none yet */ }
  }

  save() {
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ reviews: [...this.reviews.values()], dismissed: [...this.dismissed], auditAt: this.auditAt }, null, 1));
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error('review list not saved:', e.message); }
  }

  /** Replace the order's reviews with what the last planning pass said. */
  setOrderReviews(orderId, list) {
    for (const k of [...this.reviews.keys()]) if (k.startsWith(`order:${orderId}:`)) this.reviews.delete(k);
    this.addReviews(list, false);
  }

  addReviews(list, persist = true) {
    const at = new Date(this.now()).toISOString();
    for (const r of list) if (!this.dismissed.has(r.key) || KEEP_REVIEW.test(r.key)) this.reviews.set(r.key, { at, ...this.reviews.get(r.key), ...r });
    if (persist) this.save();
  }

  listReviews() {
    return [...this.reviews.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  dismissReview(key) {
    // An order Shopify can't be read for is waiting, not done: its review stays until the read works (R6).
    if (KEEP_REVIEW.test(String(key))) return this.listReviews();
    this.reviews.delete(key);
    this.dismissed.add(key);
    this.save();
    this.acct.emit('status', this.acct.status());
    return this.listReviews();
  }

  // ─── Receipts (kept on this Mac next to the backups; the ledger has no file column) ──

  attachments() {
    try { return JSON.parse(fs.readFileSync(path.join(path.dirname(this.file), 'accounting-attachments.json'), 'utf8')); } catch { return {}; }
  }

  setAttachment(key, file) {
    const all = { ...this.attachments(), [key]: file };
    fs.writeFileSync(path.join(path.dirname(this.file), 'accounting-attachments.json'), JSON.stringify(all, null, 1));
  }

  attachmentOf(key) { return this.attachments()[key] || ''; }

  // ─── Facts from Supabase ───────────────────────────────────────────────────

  org() { return this.acct.orgId(); }
  today() { return R.cairoDay(new Date(this.now())); }

  /** Books start, closed months, whether the opening balances are in. Cached a minute. */
  /**
   * Books start, closed months and opening balances. With no connection (offline, project paused)
   * the last values read are used (kept on disk too), so manual postings still go to the offline
   * queue (§4); the database checks the dates again when the queue is sent.
   */
  async info(force = false) {
    if (!force && this.infoCache && this.now() - this.infoCache.at < 60000) return this.infoCache.v;
    const c = this.acct.client;
    const org = this.org();
    let orgs; let periods; let opening;
    try {
      [orgs, periods, opening] = await Promise.all([
        c.rest('GET', `organizations?select=id,books_start_date,timezone&id=eq.${org}`),
        c.rest('GET', `fiscal_periods?select=start_date,end_date,status&org_id=eq.${org}&order=start_date`),
        c.rest('GET', `journal_entries?select=id,entry_date&org_id=eq.${org}&source_type=eq.opening_balance&status=eq.posted`),
      ]);
    } catch (e) {
      const known = isTransient(e) && this.lastKnownInfo(org);
      if (known) return { ...known, stale: true };
      throw e;
    }
    const closed = periods.filter((p) => p.status === 'closed');
    const v = {
      booksStart: (orgs[0] && orgs[0].books_start_date) || '',
      closedThrough: closed.map((p) => p.end_date).sort().pop() || '',
      periods: periods.map((p) => ({ month: String(p.start_date).slice(0, 7), status: p.status })),
      openingPosted: opening.length > 0,
      openingId: opening[0] ? opening[0].id : null,
    };
    this.infoCache = { at: this.now(), v };
    try { fs.writeFileSync(this.infoFile, JSON.stringify({ org, v })); } catch { /* the memory copy still works */ }
    return v;
  }

  /** The last info() read for this shop: memory first, else the copy on disk. */
  lastKnownInfo(org) {
    if (this.infoCache) return this.infoCache.v;
    try {
      const d = JSON.parse(fs.readFileSync(this.infoFile, 'utf8'));
      return d && d.org === org && d.v ? d.v : null;
    } catch { return null; }
  }

  async costs(force = false) {
    if (!force && this.costCache && this.now() - this.costCache.at < 60000) return this.costCache.v;
    const rows = await this.acct.client.selectAll('product_costs', `org_id=eq.${this.org()}`);
    const v = new Map(rows.map((r) => [String(r.variant_ref), r]));
    this.costCache = { at: this.now(), v };
    return v;
  }

  /** Cost of one order line: Shopify's Cost field first, else Satr's product-costs screen. */
  costOf(costs) {
    return (i) => {
      if (i.unitCost != null && i.unitCost !== '' && money(i.unitCost).gt(0)) return money(i.unitCost);
      const local = costs.get(productRef(i));
      return local ? money(local.cost) : null;
    };
  }

  /**
   * The orders with each line's variant id and Shopify cost added. Fetched once per order version
   * and kept on disk. Reading costs needs read_products (or read_inventory) on the Shopify app; if
   * Shopify refuses, the orders go on without them (the product-costs screen is used instead).
   */
  async withShopifyCosts(orders) {
    const shop = this.getShopify();
    const stale = orders.filter((o) => { const c = this.lineCosts.get(o.id); return !c || c.at !== (o.updatedAt || ''); });
    if (shop && stale.length && this.now() >= this.shopifyCostRetryAt) {
      try {
        const got = await shop.lineItemCosts(stale.map((o) => o.id));
        for (const o of stale) if (got.has(o.id)) this.lineCosts.set(o.id, { at: o.updatedAt || '', lines: got.get(o.id) });
        this.shopifyCostError = '';
        try { fs.writeFileSync(this.lineFile, JSON.stringify(Object.fromEntries(this.lineCosts))); } catch { /* cache only */ }
      } catch (e) {
        this.shopifyCostError = e.message;
        this.shopifyCostRetryAt = this.now() + 6 * 3600 * 1000;
      }
    }
    return orders.map((o) => {
      const c = this.lineCosts.get(o.id);
      if (!c || c.lines.length !== (o.items || []).length) return o;
      return { ...o, items: o.items.map((i, k) => ({ ...i, variantId: i.variantId || c.lines[k].variantId, unitCost: i.unitCost != null ? i.unitCost : c.lines[k].unitCost })) };
    });
  }

  settings() { return this.acct.settings.load(); }

  gatewayWallets() {
    const custom = this.settings().acctGatewayWallets || {};
    const out = { ...DEFAULT_GATEWAYS };
    for (const [k, v] of Object.entries(custom)) out[String(k).trim().toLowerCase()] = v;
    return out;
  }

  async ctx() {
    const [info, costs] = await Promise.all([this.info(), this.costs()]);
    return {
      info,
      booksStart: info.booksStart,
      today: this.today(),
      closedThrough: info.closedThrough,
      gatewayWallets: this.gatewayWallets(),
      defaultWallet: this.settings().acctDefaultWallet || 'vodafone_cash',
      costOf: this.costOf(costs),
    };
  }

  /** order_ledger rows → per-order state, plus what's still queued on this device. */
  async ledgerFor(refs) {
    return R.orderStates(await this.ledgerEntries(refs));
  }

  /** The entries touching these orders (posted on Supabase or still queued here). */
  async ledgerEntries(refs) {
    const entries = new Map();
    for (let i = 0; i < refs.length; i += CHUNK) {
      const rows = await this.acct.client.rpc('order_ledger', { p_org: this.org(), p_refs: refs.slice(i, i + CHUNK) });
      for (const r of rows || []) {
        if (!entries.has(r.entry_id)) entries.set(r.entry_id, { id: r.entry_id, idempotency_key: r.idempotency_key, status: r.status, source_type: r.source_type, lines: [] });
        entries.get(r.entry_id).lines.push({ account_key: r.account_key, debit: r.debit, credit: r.credit, order_ref: r.order_ref });
      }
    }
    // A reversal still waiting in the queue already takes its entry out of the order's state.
    for (const i of this.acct.queue.items) {
      if (i.op !== 'reverse' || !entries.has(i.args.p_entry_id)) continue;
      const e = entries.get(i.args.p_entry_id);
      e.status = 'reversed';
      if (i.args.p_recompute) e.recompute = true;
    }
    const known = new Set([...entries.values()].map((e) => e.idempotency_key).filter(Boolean));
    const queued = this.acct.queuedEntries().filter((e) => !known.has(e.idempotency_key));
    return [...entries.values(), ...queued];
  }

  ready() {
    const st = this.acct.status();
    return st.signedIn && st.orgId && st.state === 'ok';
  }

  // ─── Automatic entries from orders (س1 … س13) ──────────────────────────────

  /** Why automatic posting is off right now (interface text), or '' when it runs. */
  async autoBlocker() {
    if (!this.ready()) return t('الحسابات مش متوصّلة');
    const info = await this.info();
    if (!info.booksStart) return t('حدّد تاريخ بداية الدفاتر الأول');
    if (!info.openingPosted) return t('الترحيل الأوتوماتيك هيبدأ بعد ما تسجّل الأرصدة الافتتاحية');
    return '';
  }

  /** Plan and post the entries for these orders (default: every synced order). */
  async postOrders(orders = null) {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        const blocker = await this.autoBlocker();
        if (blocker) { this.lastRun = { at: this.now(), blocked: blocker }; return this.lastRun; }
        let list = await this.withShopifyCosts((orders || this.getOrders()).filter((o) => o && (o.legacyId || o.id)));
        const ctx = await this.ctx();
        let queued = 0;
        // A delivery waits for the deposit / payment planned with it (rules F4): once the queue is
        // sent, those orders are planned again from what the database now holds.
        for (let pass = 0; pass < 3 && list.length; pass++) {
          const states = await this.ledgerFor([...new Set(list.map((o) => String(o.legacyId)))]);
          const again = [];
          let n = 0;
          const stateOf = (o) => states.get(String(o.legacyId)) || R.emptyState();
          const plans = list.map((o) => ({ o, p: R.planOrder(o, stateOf(o), ctx) }));
          // N9: satr.manual_posting is read from Shopify right before posting (another device may have
          // marked the order since this copy was cached); an order whose mark can't be read waits.
          const waits = (p) => p.reviews.some((r) => /:repost_unconfirmed$/.test(r.key));
          const fresh = await this.freshManualFlags(plans.filter(({ o, p }) => p.entries.length || o.manualPosting || waits(p)).map(({ o }) => o));
          for (let { o, p } of plans) {
            if (fresh.has(o.id)) {
              const manual = fresh.get(o.id);
              // Never dropped silently (M4): the order posts nothing now, shows why in «محتاج مراجعة»,
              // and is planned again on the next sync.
              // The order's other reviews stay with it (R6).
              if (manual === null) p = { ...p, entries: [], deferred: false, reviews: [...p.reviews, this.unreadReview(o, fresh.reasons.get(o.id))] };
              else if (manual !== o.manualPosting) p = R.planOrder({ ...o, manualPosting: manual }, stateOf(o), ctx);
            }
            for (const e of p.entries) { this.acct.enqueue(e, `${e.description}`); n++; }
            this.setOrderReviews(String(o.legacyId), p.reviews);
            if (p.deferred) again.push(o);
          }
          this.save();
          queued += n;
          if (!n) break;
          const r = await this.acct.flush();
          if (r.stoppedBy || this.acct.queue.items.length) break;
          list = again;
        }
        this.lastRun = { at: this.now(), queued, orders: list.length };
        this.acct.emit('status', this.acct.status());
        return this.lastRun;
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  // ─── The daily check (read-only, docs/KNOWN-ISSUES.md) ─────────────────────

  /** Runs the check once a day (force: now). Never posts or reverses anything. */
  async auditIfDue(force = false) {
    if (!force && this.auditAt && this.now() - this.auditAt < AUDIT_EVERY_MS) return null;
    return this.runAudit();
  }

  /**
   * Compares the books with Shopify and the posting rules (src/accounting/audit.js) and replaces the
   * check's findings in «محتاج مراجعة» (audit:…) with what it finds now. Reads only: nothing is
   * queued, posted or reversed.
   */
  async runAudit() {
    if (await this.autoBlocker()) return null;
    // Entries still waiting on this device aren't on Supabase yet: the books would look short.
    if (this.acct.queue.items.length) return null;
    const orders = await this.withShopifyCosts(this.getOrders().filter((o) => o && (o.legacyId || o.id)));
    const ctx = await this.ctx();
    const entries = await this.ledgerEntries([...new Set(orders.map((o) => String(o.legacyId)))]);
    // An order gone from Shopify matters only if it has entries.
    const inBooks = new Set(entries.flatMap((e) => (e.lines || []).map((l) => String(l.order_ref || ''))));
    const fresh = await this.freshManualFlags(orders.filter((o) => inBooks.has(String(o.legacyId))));
    const missing = new Set([...fresh.reasons].filter(([, why]) => why.missing).map(([id]) => id));
    const bal = await this.balances();
    const settlementEntries = (await this.acct.client.rest('GET', `journal_entries?select=status,idempotency_key&org_id=eq.${this.org()}&idempotency_key=like.${encodeURIComponent('settlement:')}*`)) || [];
    const found = A.auditBooks({ orders, entries, ctx, missing, courierBalance: bal.byKey.courier_receivable || ZERO, statements: this.statementLog(), settlementEntries });
    for (const k of [...this.reviews.keys()]) if (k.startsWith('audit:')) this.reviews.delete(k);
    this.addReviews(found, false);
    this.auditAt = this.now();
    this.save();
    this.acct.emit('status', this.acct.status());
    return { at: this.auditAt, found: found.length };
  }

  /**
   * satr.manual_posting read from Shopify now, per order id: true / false, or null when it can't be
   * read (Shopify down, order gone) so the order waits for the next sync. With no Shopify set up,
   * the order's own copy is all there is.
   */
  async freshManualFlags(orders) {
    const out = new Map();
    out.reasons = new Map(); // order id → { missing } or { error } for each null
    if (!orders.length) return out;
    const shop = this.getShopify();
    if (!shop) { for (const o of orders) out.set(o.id, !!o.manualPosting); return out; }
    let got = null;
    let error = '';
    for (let attempt = 0; attempt < 2 && !got; attempt++) {
      if (attempt && this.retryDelayMs) await new Promise((r) => setTimeout(r, this.retryDelayMs));
      try { got = await shop.manualPostingFlags(orders.map((o) => o.id)); } catch (e) { error = String((e && e.message) || e).slice(0, 200); }
    }
    for (const o of orders) {
      if (got && got.has(o.id)) { out.set(o.id, got.get(o.id)); continue; }
      out.set(o.id, null);
      out.reasons.set(o.id, got ? { missing: true } : { error });
    }
    return out;
  }

  /** «محتاج مراجعة» for an order whose satr.manual_posting couldn't be read: it waits, nothing is lost. */
  unreadReview(o, why = {}) {
    const id = String(o.legacyId);
    return why.missing
      ? { key: `order:${id}:shopify_missing`, reason: 'الأوردر مش لاقيه على Shopify (اتمسح؟): مفيش قيود ليه لحد ما يرجع', order: o.name, orderId: id }
      : { key: `order:${id}:shopify_unread`, reason: 'مقدرتش أقرا علامة «قيوده يدوي» من Shopify: الأوردر مستني وهيتعاد في المزامنة الجاية', order: o.name, orderId: id, error: why.error || '' };
  }

  /**
   * Recurring expenses that are due (س8): one entry per expense per month, posted once. One due in a
   * closed month is not posted: it goes to «محتاج مراجعة» (recurring:<id>:<month>) and is posted —
   * and the review cleared — once the month is open again (F12). A month already posted, or
   * reversed by hand, is left alone.
   */
  async postRecurringDue() {
    if (await this.autoBlocker()) return 0;
    const info = await this.info();
    const [rows, done] = await Promise.all([
      this.acct.client.selectAll('recurring_expenses', `org_id=eq.${this.org()}&is_active=eq.true`),
      this.acct.client.selectAll('journal_entries', `org_id=eq.${this.org()}&source_type=eq.recurring_expense`),
    ]);
    const used = new Set([...done, ...this.acct.queuedEntries()].map((e) => e.idempotency_key).filter(Boolean));
    const today = this.today();
    let n = 0;
    let changed = false;
    for (const r of rows) {
      let m = String(r.start_month).slice(0, 7);
      while (m <= today.slice(0, 7)) {
        const day = `${m}-${String(r.day_of_month).padStart(2, '0')}`;
        const key = `recurring:${r.id}:${m}`;
        if (day <= today && day >= info.booksStart && !used.has(key)) {
          if (info.closedThrough && day <= info.closedThrough) {
            if (!this.reviews.has(key)) { this.addReviews([{ key, reason: 'مصروف متكرر ميعاده في شهر مقفول', name: r.name, day, amount: String(r.amount) }], false); changed = true; }
          } else {
            this.acct.enqueue(R.expenseDraft({ day, category: r.category, amount: r.amount, paidFrom: r.paid_from, note: r.name, key, sourceType: 'recurring_expense' }), r.name);
            if (this.reviews.delete(key)) changed = true;
            n++;
          }
        } else if (used.has(key) && this.reviews.delete(key)) changed = true;
        const [y, mo] = m.split('-').map(Number);
        m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
      }
    }
    if (changed) this.save();
    if (n) await this.acct.flush();
    return n;
  }

  /**
   * Manual postings wait for the same thing as the automatic ones: a books start date and the
   * opening balances. A day before the books start is refused too (it belongs to the opening).
   */
  async needOpenBooks(day = '') {
    const info = await this.info(true);
    if (!info.booksStart) throw new Error(t('حدّد تاريخ بداية الدفاتر الأول'));
    if (!info.openingPosted) throw new Error(t('سجّل الأرصدة الافتتاحية الأول من «البداية والقفل»'));
    if (day && day < info.booksStart) throw new Error(t('التاريخ ده قبل بداية الدفاتر ({d})', { d: info.booksStart }));
    return info;
  }

  // ─── Settlement (س6) ───────────────────────────────────────────────────────

  /**
   * p = { ref, day, wallet, received, shippingFees, codFees, returnFees, feeColumns,
   *       expectedCod, diffs: [{ orderId, order, diff }], lines: [{ orderId, collected, fees }] }
   * The key is a fingerprint of the settled orders and their amounts plus what arrived (س6), never
   * the transfer number or the file name; with no orders, a new id per settlement. The exact same
   * statement again → { duplicate: { day, entryNo, entryId } } and nothing is posted.
   */
  async settle(p) {
    await this.needOpenBooks(needDay(p.day));
    p = capToLines(p);
    const fp = settlementFingerprint(p);
    let prior = new Map();
    if (fp) {
      try { prior = await this.settlementPrior(fp); } catch (e) {
        // No connection: queue it anyway (§4). If the same statement was already posted, the
        // database answers with that entry (same key), so it is never counted twice.
        if (!isTransient(e)) throw e;
        prior = this.settlementPriorQueued(fp);
      }
    }
    // Each part (transfer, fees) on its own (N6): a part still live is not posted again; a part whose
    // entry was reversed is posted again under its next revision (#2, #3…).
    const planned = tr(() => R.planSettlement({ ...p, key: fp || `m${uuid()}` }));
    const live = planned.map((e) => prior.get(R.keyBase(e.idempotencyKey))).filter((x) => x && x.live).map((x) => x.live);
    const entries = planned
      .filter((e) => { const x = prior.get(R.keyBase(e.idempotencyKey)); return !(x && x.live); })
      .map((e) => { const x = prior.get(R.keyBase(e.idempotencyKey)); return { ...e, idempotencyKey: R.revKey(R.keyBase(e.idempotencyKey), ((x && x.count) || 0) + 1) }; });
    if (live.length && !entries.length) return { entries: 0, sent: 0, duplicate: live[0] };
    for (const e of entries) this.acct.enqueue(e, e.description);
    if (entries.length) this.recordStatement(p, planned);
    const diffs = (p.diffs || []).filter((d) => Math.abs(Number(d.diff)) >= 0.01);
    const reviewBase = planned[0] ? R.keyBase(planned[0].idempotencyKey).replace(/:(transfer|fees)$/, '') : `settlement:${fp || uuid()}`;
    this.addReviews(diffs.map((d) => ({ key: `${reviewBase}:diff:${d.orderId}`, reason: 'المحصّل مختلف عن التحصيل بتاع الأوردر', order: d.order, orderId: d.orderId, amount: String(d.diff) })));
    const r = entries.length ? await this.acct.flush() : null;
    const sent = r ? r.sent.length : 0;
    return { entries: entries.length, sent, queued: entries.length > 0 && !!(r && r.stoppedBy) };
  }

  /**
   * The statement log for the daily check: per Black Horse statement file (its lines, not its name),
   * the return fees each import booked (src/accounting/audit.js). Kept on this device.
   */
  recordStatement(p, planned) {
    const m = planned.length ? /^settlement:(.+):(transfer|fees)(#\d+)?$/.exec(planned[0].idempotencyKey) : null;
    if (!m || !Array.isArray(p.statementLines) || !p.statementLines.length) return;
    try {
      const log = A.recordImport(this.statementLog(), p.statementLines, m[1], p.returnFees || 0, p.day);
      const tmp = this.statementFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(log, null, 1));
      fs.renameSync(tmp, this.statementFile);
    } catch (e) { console.error('statement log not saved:', e.message); }
  }

  statementLog() {
    try { return JSON.parse(fs.readFileSync(this.statementFile, 'utf8')) || {}; } catch { return {}; }
  }

  /** Entries (posted, reversed or queued here) whose key is `base` or one of its revisions (#2…). */
  async keysWithBase(base) {
    const mine = (k) => R.keyBase(k) === base;
    return [...(await this.keyFamilyRows(base)).filter((e) => mine(e.idempotency_key)), ...this.acct.queuedEntries().filter((e) => e.idempotency_key && mine(e.idempotency_key))];
  }

  /** Posted or reversed entries whose key is exactly `base` or `base#n`, filtered by the database. */
  async keyFamilyRows(base) {
    return (await this.acct.client.rest('GET', `journal_entries?select=id,status,idempotency_key&org_id=eq.${this.org()}&idempotency_key=match.${encodeURIComponent(R.keyFamilyRegex(base))}`)) || [];
  }

  /**
   * Debit − credit of an account key in entries dated on or before `day` whose reversal is dated
   * after it: the balance up to `day` still holds them though they no longer count.
   */
  async reversedAfter(key, day) {
    const c = this.acct.client;
    const org = this.org();
    const late = (await c.selectAll('journal_entries', `org_id=eq.${org}&source_type=eq.reversal&entry_date=gt.${day}`)).map((e) => e.reverses_entry_id).filter(Boolean);
    if (!late.length) return ZERO;
    const [map] = await c.selectAll('account_mappings', `org_id=eq.${org}&key=eq.${encodeURIComponent(key)}`);
    if (!map) return ZERO;
    let b = ZERO;
    for (let i = 0; i < late.length; i += CHUNK) {
      const orig = (await c.selectAll('journal_entries', `org_id=eq.${org}&entry_date=lte.${day}&id=in.(${late.slice(i, i + CHUNK).join(',')})`)).map((e) => e.id);
      if (!orig.length) continue;
      for (const l of await c.selectAll('journal_lines', `org_id=eq.${org}&account_id=eq.${map.account_id}&entry_id=in.(${orig.join(',')})`)) b = b.plus(l.debit).minus(l.credit);
    }
    return b;
  }

  /** Debit − credit of an account key in entries still waiting in this device's queue, up to `day`. */
  queuedBalance(key, day) {
    let b = ZERO;
    for (const e of this.acct.queuedEntries()) {
      if (e.entry_date && e.entry_date > day) continue;
      for (const l of e.lines) if (l.account_key === key) b = b.plus(l.debit).minus(l.credit);
    }
    return b;
  }

  /** settlementPrior from what is waiting in this device's queue only (no connection). */
  settlementPriorQueued(fp) {
    const prefix = `settlement:${fp}:`;
    return this.settlementParts(this.acct.queuedEntries().filter((e) => String(e.idempotency_key || '').startsWith(prefix)).map((e) => ({ ...e, entry_no: null })));
  }

  /**
   * Earlier settlements with this fingerprint (posted, reversed or still queued), per part:
   * Map(base key → { live: { day, entryNo, entryId } | null, count }).
   */
  async settlementPrior(fp) {
    const prefix = `settlement:${fp}:`;
    const rows = await this.acct.client.rest('GET', `journal_entries?select=id,entry_no,entry_date,status,idempotency_key&org_id=eq.${this.org()}&idempotency_key=like.${encodeURIComponent(prefix)}*`);
    const queued = this.acct.queuedEntries().filter((e) => String(e.idempotency_key || '').startsWith(prefix)).map((e) => ({ ...e, entry_no: null }));
    return this.settlementParts([...(rows || []), ...queued]);
  }

  settlementParts(all) {
    const parts = new Map();
    for (const e of all) {
      const b = R.keyBase(e.idempotency_key);
      const x = parts.get(b) || { live: null, count: 0 };
      x.count++;
      if (e.status !== 'reversed' && !x.live) x.live = { day: e.entry_date || '', entryNo: e.entry_no, entryId: String(e.id).startsWith('queued:') ? null : e.id };
      parts.set(b, x);
    }
    return parts;
  }

  // ─── Money in and out (س8–س12, س16, س7 refund, exchange) ──────────────────

  /** One manual action from the screens. Returns { id } or { queued: true }. */
  async action(kind, p = {}) {
    const day = needDay(p.day || this.today());
    await this.needOpenBooks(day);
    const key = p.key || `app:${uuid()}`;
    let draft;
    switch (kind) {
      case 'expense':
        draft = tr(() => R.expenseDraft({ day, category: p.category, amount: needAmount(p.amount), paidFrom: p.paidFrom, note: p.note, key }));
        break;
      case 'supplierPurchase':
        draft = tr(() => R.supplierPurchaseDraft({ day, supplierAccountId: p.accountId, amount: needAmount(p.amount), category: p.category || 'materials', note: p.note, key }));
        break;
      case 'supplierPayment':
        draft = tr(() => R.supplierPaymentDraft({ day, supplierAccountId: p.accountId, wallet: p.wallet, amount: needAmount(p.amount), note: p.note, key }));
        break;
      case 'transfer':
        draft = tr(() => R.transferDraft({ day, from: p.from, to: p.to, amount: needAmount(p.amount), fee: p.fee || 0, note: p.note, key }));
        break;
      case 'cardPayment':
        draft = tr(() => R.cardPaymentDraft({ day, wallet: p.wallet, amount: needAmount(p.amount), note: p.note, key }));
        break;
      case 'courierPayment':
        if (!R.WALLETS.includes(p.wallet)) throw new Error(t('اختار المحفظة'));
        draft = R.courierPaymentDraft({ day, wallet: p.wallet, amount: needAmount(p.amount), key, note: p.note });
        break;
      case 'partner':
        draft = tr(() => R.partnerDraft({ day, kind: p.partnerKind, accountId: p.accountId, wallet: p.wallet, amount: needAmount(p.amount), note: p.note, key }));
        break;
      case 'profitShare': {
        const partners = (await this.listPartners()).filter((x) => x.is_active).map((x) => ({ capitalAccountId: x.capital_account_id, share: Number(x.share) }));
        draft = tr(() => R.profitShareDraft({ day, year: p.year, profit: needAmount(p.profit), partners }));
        break;
      }
      case 'stockCount': {
        // Against the books after any earlier count that day, queued ones included; numbered (F11).
        const [bal, used] = await Promise.all([this.balances(day), this.keysWithBase(R.KEY.stockCount(day))]);
        // A count reversed on a later day is still inside the balance up to `day`; leave it out (N7).
        const book = (bal.byKey.inventory || ZERO).plus(this.queuedBalance('inventory', day)).minus(await this.reversedAfter('inventory', day));
        draft = R.stockCountDraft({ day, counted: money(p.counted || 0).toString(), bookBalance: book.toString(), n: used.length + 1 });
        if (!draft) return { same: true };
        break;
      }
      case 'refund':
        return this.refund(p.orderId, p.wallet, day);
      case 'exchange':
        return this.exchange(p.orderId, p.toOrder, day);
      case 'manual': {
        // «رقم الأوردر» (optional): every line carries the order, so the sync sees what was posted by hand (§4).
        let orderRef = null;
        if (String(p.order || '').trim()) {
          const o = this.findOrder(p.order);
          if (!o) throw new Error(t('الأوردر مش موجود'));
          orderRef = String(o.legacyId);
        }
        draft = { entryDate: day, description: String(p.note || ''), sourceType: 'manual', idempotencyKey: key, lines: (p.lines || []).map((l) => ({ account: { id: l.accountId }, debit: l.debit || '0', credit: l.credit || '0', ...(orderRef ? { orderRef } : {}) })) };
        break;
      }
      default:
        throw new Error(t('إجراء مش معروف'));
    }
    this.acct.enqueue(draft, draft.description);
    return this.acct.sendQueued(this.acct.queue.items[this.acct.queue.items.length - 1].id);
  }

  findOrder(ref) {
    const r = String(ref || '').replace(/^#/, '').trim();
    return this.getOrders().find((o) => String(o.legacyId) === r || String(o.name).replace(/^#/, '') === r);
  }

  /** س7 «رجّعت العربون»: reverse the forfeit (if any), then Dr deposits / Cr wallet. */
  async refund(orderId, wallet, day) {
    await this.needOpenBooks(day);
    const o = this.findOrder(orderId);
    if (!o) throw new Error(t('الأوردر مش موجود'));
    const entries = await this.ledgerEntries([String(o.legacyId)]);
    const st = R.orderStates(entries).get(String(o.legacyId)) || R.emptyState();
    let held = st.prepaid;
    const forfeit = entries.find((e) => e.idempotency_key && R.keyBase(e.idempotency_key) === R.KEY.forfeit(o.legacyId) && e.status === 'posted');
    if (forfeit) {
      if (String(forfeit.id).startsWith('queued:')) throw new Error(t('استنى لما الحسابات تتبعت الأول وبعدين جرّب تاني'));
      // Marked «أعد الحساب»: if this refund is reversed later, the forfeit comes back (M5).
      this.acct.enqueueReverse(forfeit.id, day, 'رجوع العربون للعميلة', `عكس مصادرة ${o.name}`, true);
      held = held.plus(forfeitAmount(forfeit, o.legacyId));
    }
    if (!held.gt(0)) throw new Error(t('مفيش عربون متسجّل للأوردر ده'));
    if (R.liveKey(st, R.KEY.refund(o.legacyId))) throw new Error(t('رجوع العربون متسجّل قبل كده للأوردر ده'));
    const draft = tr(() => R.refundDraft({ id: o.legacyId, name: o.name, amount: held.toString(), wallet, day }));
    draft.idempotencyKey = R.nextKey(st, R.KEY.refund(o.legacyId));
    this.acct.enqueue(draft, `رجوع عربون ${o.name}`);
    const r = await this.acct.flush();
    this.reviews.delete(`order:${o.legacyId}:paid_refused`);
    this.save();
    return { sent: r.sent.length };
  }

  /** Exchange: move the deposit held on one order to the new order (Dr deposits old / Cr deposits new). */
  async exchange(fromId, toRef, day) {
    await this.needOpenBooks(day);
    const from = this.findOrder(fromId);
    const to = this.findOrder(toRef);
    if (!from || !to) throw new Error(t('الأوردر مش موجود'));
    if (String(from.legacyId) === String(to.legacyId)) throw new Error(t('اختار الأوردر الجديد'));
    const st = (await this.ledgerFor([String(from.legacyId)])).get(String(from.legacyId)) || R.emptyState();
    if (!st.prepaid.gt(0)) throw new Error(t('مفيش عربون متسجّل للأوردر ده'));
    this.acct.enqueue({
      entryDate: day, description: `نقل عربون ${from.name} ← ${to.name}`, sourceType: 'deposit_move', idempotencyKey: `order:${from.legacyId}:exchange`,
      lines: [
        { account: { key: 'customer_deposits' }, debit: st.prepaid.toString(), credit: '0', orderRef: String(from.legacyId) },
        { account: { key: 'customer_deposits' }, debit: '0', credit: st.prepaid.toString(), orderRef: String(to.legacyId) },
      ],
    }, `نقل عربون ${from.name}`);
    const r = await this.acct.flush();
    this.dismissReview(`order:${from.legacyId}:exchange`);
    return { sent: r.sent.length };
  }

  // ─── Meta ad spend (س11) ───────────────────────────────────────────────────

  /** table: rows of cells (CSV or the first sheet). Returns the plan's rows and what was posted. */
  async importMeta(table, parseAmount) {
    const parsed = R.parseMetaSpend(table, parseAmount);
    if (parsed.missing.length) throw new Error(t('مش لاقي عمود اليوم أو المبلغ المصروف في الملف'));
    const info = await this.needOpenBooks();
    // Every Meta entry, reversed ones too: their keys can't be used again (meta:<day>:<amount>[#n]).
    const all = await this.acct.client.selectAll('journal_entries', `org_id=eq.${this.org()}&source_type=eq.meta_ads`);
    const live = all.filter((e) => e.status === 'posted');
    const recorded = new Map(live.map((e) => [e.source_ref, { id: e.id, amount: String(e.idempotency_key).split(':').pop().split('#')[0] }]));
    const usedKeys = new Set(all.map((e) => e.idempotency_key));
    const plan = R.planMetaSpend(parsed.days, { currency: parsed.currency, booksStart: info.booksStart, today: this.today(), closedThrough: info.closedThrough, recorded, usedKeys });
    for (const r of plan.reverse) this.acct.enqueueReverse(r.id, r.day, 'ملف إعلانات جديد', `عكس إعلانات ${r.day}`);
    for (const e of plan.post) this.acct.enqueue(e, e.description);
    this.addReviews(plan.reviews);
    if (plan.reverse.length || plan.post.length) await this.acct.flush();
    return { rows: plan.rows, posted: plan.post.length, reversed: plan.reverse.length, currency: parsed.currency, errors: parsed.errors, reviews: plan.reviews.length };
  }

  // ─── Opening balances (س14) and period locking ─────────────────────────────

  async setBooksStart(day) {
    needDay(day);
    await this.acct.client.rpc('update_books_settings', { p_org: this.org(), p_start_date: day, p_vat_enabled: false });
    return this.info(true);
  }

  /** What to prefill: open orders' deposits and the in-transit cost, from the synced orders. */
  async openingPrefill(booksStart) {
    const costs = await this.costs(true);
    return R.openingCandidates(await this.withShopifyCosts(this.getOrders()), needDay(booksStart), this.costOf(costs));
  }

  /**
   * v = { booksStart, cash, vodafone_cash, bank, courier, inventory, card,
   *       suppliers: [{ accountId, amount }], partners: [{ accountId, amount }],
   *       deposits: [{ id, name, amount }] }
   */
  async postOpening(v) {
    const day = needDay(v.booksStart);
    if (this.today() < day) throw new Error(t('الأرصدة الافتتاحية بتتسجّل يوم بداية الدفاتر ({d}) أو بعده، بالأرصدة الحقيقية بتاعة اليوم ده', { d: day }));
    const info = await this.info(true);
    if (info.openingPosted) throw new Error(t('الأرصدة الافتتاحية متسجّلة قبل كده. لو عايز تغيّرها اعكس قيدها الأول من «القيود».'));
    if (info.booksStart !== day) await this.setBooksStart(day);
    const lines = R.openingLines(v);
    if (!lines.length) throw new Error(t('اكتب رصيد واحد على الأقل (مثلاً الخزينة أو البنك)'));
    const deposits = (v.deposits || []).filter((d) => money(d.amount || 0).gt(0));
    for (const d of deposits) this.acct.enqueue(R.openingDepositDraft({ id: d.id, name: d.name, amount: money(d.amount).toString(), booksStart: day }), `عربون افتتاحي ${d.name}`);
    if (deposits.length) {
      const r = await this.acct.flush();
      if (r.stoppedBy) throw new Error(t('مفيش اتصال. العرابين الافتتاحية محفوظة وهتتبعت لوحدها؛ سجّل الأرصدة تاني لما النت يرجع.'));
    }
    const id = await this.acct.client.rpc('post_opening_balances', {
      p_org: this.org(), p_date: day,
      p_lines: lines.map((l) => ({ ...(l.account.key ? { account_key: l.account.key } : { account_id: l.account.id }), debit: String(l.debit), credit: String(l.credit) })),
    });
    await this.info(true);
    return { id, deposits: deposits.length };
  }

  async closeMonth(month) {
    if (!/^\d{4}-\d{2}$/.test(String(month))) throw new Error(t('الشهر غلط'));
    await this.acct.client.rpc('close_period', { p_org: this.org(), p_month: `${month}-01` });
    return this.info(true);
  }

  async reopenMonth(month, reason) {
    if (!/^\d{4}-\d{2}$/.test(String(month))) throw new Error(t('الشهر غلط'));
    if (!String(reason || '').trim()) throw new Error(t('اكتب سبب فتح الشهر'));
    await this.acct.client.rpc('reopen_period', { p_org: this.org(), p_month: `${month}-01`, p_reason: String(reason).trim() });
    return this.info(true);
  }

  // ─── Lists: suppliers, partners, costs, recurring, accounts, entries ───────

  async listSuppliers() { return this.acct.client.selectAll('suppliers', `org_id=eq.${this.org()}&order=name`); }
  async createSupplier(name) { return this.acct.client.rpc('create_supplier', { p_org: this.org(), p_name: String(name || '').trim() }); }
  async listPartners() { return this.acct.client.selectAll('partners', `org_id=eq.${this.org()}&order=created_at`); }
  async createPartner(name, share) { return this.acct.client.rpc('create_partner', { p_org: this.org(), p_name: String(name || '').trim(), p_share: Number(share) || 0 }); }
  async setPartnerShare(id, share) {
    const s = Number(share);
    if (!(s >= 0 && s <= 100)) throw new Error(t('النسبة لازم بين 0 و 100'));
    return this.acct.client.update('partners', `id=eq.${id}&org_id=eq.${this.org()}`, { share: s });
  }

  async listCosts() { return [...(await this.costs(true)).values()]; }

  /** Every product sold in the synced orders, with its cost (Shopify's or Satr's) for the costs screen. */
  async productList() {
    const costs = await this.costs(true);
    const by = new Map();
    for (const o of await this.withShopifyCosts(this.getOrders())) {
      for (const i of o.items || []) {
        const ref = productRef(i);
        const p = by.get(ref) || { ref, title: i.title + (i.variantTitle ? ` — ${i.variantTitle}` : ''), sku: i.sku || '', shopifyCost: null, satrCost: null, sold: 0 };
        if (i.unitCost != null && money(i.unitCost).gt(0)) p.shopifyCost = money(i.unitCost).toString();
        p.sold += Number(i.quantity) || 0;
        by.set(ref, p);
      }
    }
    for (const c of costs.values()) {
      const p = by.get(String(c.variant_ref)) || { ref: String(c.variant_ref), title: c.title, sku: '', shopifyCost: null, satrCost: null, sold: 0 };
      p.satrCost = money(c.cost).toString();
      by.set(p.ref, p);
    }
    return { products: [...by.values()].sort((a, b) => b.sold - a.sold), shopifyError: this.shopifyCostError };
  }
  async saveCost(variantRef, title, cost) {
    const ref = String(variantRef || '').trim();
    if (!ref) throw new Error(t('المنتج مش معروف'));
    if (cost === '' || cost == null) {
      await this.acct.client.rest('DELETE', `product_costs?org_id=eq.${this.org()}&variant_ref=eq.${encodeURIComponent(ref)}`);
    } else {
      let c;
      try { c = money(cost); } catch { throw new Error(t('المبلغ غلط')); }
      if (c.isNegative()) throw new Error(t('المبلغ غلط'));
      await this.acct.client.rest('POST', 'product_costs?on_conflict=org_id,variant_ref', {
        body: { org_id: this.org(), variant_ref: ref, title: String(title || '').slice(0, 300), cost: c.toString(), updated_at: new Date(this.now()).toISOString() },
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      });
    }
    this.costCache = null;
    return this.listCosts();
  }

  async listRecurring() { return this.acct.client.selectAll('recurring_expenses', `org_id=eq.${this.org()}&order=created_at`); }
  async saveRecurring(r) {
    if (!R.EXPENSE_CATEGORIES[r.category]) throw new Error(t('اختار نوع المصروف'));
    const day = Math.min(28, Math.max(1, Number(r.dayOfMonth) || 1));
    const row = { org_id: this.org(), name: String(r.name || '').trim(), category: r.category, amount: needAmount(r.amount), paid_from: r.paidFrom, day_of_month: day, start_month: `${String(r.startMonth || this.today()).slice(0, 7)}-01` };
    if (!row.name) throw new Error(t('اكتب اسم المصروف'));
    if (r.id) await this.acct.client.update('recurring_expenses', `id=eq.${r.id}&org_id=eq.${this.org()}`, row);
    else await this.acct.client.insert('recurring_expenses', row);
    return this.listRecurring();
  }
  async stopRecurring(id) {
    await this.acct.client.update('recurring_expenses', `id=eq.${id}&org_id=eq.${this.org()}`, { is_active: false });
    return this.listRecurring();
  }

  async listAccounts() { return this.acct.client.selectAll('accounts', `org_id=eq.${this.org()}&is_active=eq.true&order=code`); }

  async recentEntries(limit = 100) {
    const org = this.org();
    const entries = await this.acct.client.rest('GET', `journal_entries?select=id,entry_no,entry_date,description,source_type,status,reverses_entry_id,idempotency_key&org_id=eq.${org}&order=entry_no.desc&limit=${Math.min(500, Number(limit) || 100)}`);
    const att = this.attachments();
    return (entries || []).map((e) => ({ ...e, attachment: !!att[e.idempotency_key] }));
  }

  async entryLines(entryId) {
    return this.acct.client.selectAll('journal_lines', `org_id=eq.${this.org()}&entry_id=eq.${entryId}&order=line_no`);
  }

  /**
   * Reverse an entry from «القيود». For an automatic order entry (§4) mode says what happens next:
   * 'recompute' (default) — the next sync posts it again from the order as it is now (#n key);
   * 'manual' — the order is marked satr.manual_posting on Shopify FIRST (and re-read), so no sync
   * can post it again before the reversal; nothing automatic for it until the mark is removed.
   */
  async reverse(entryId, reason, mode = 'recompute') {
    if (mode === 'manual') {
      const rows = await this.acct.client.rest('GET', `journal_entries?select=id,source_type,source_ref,status&org_id=eq.${this.org()}&id=eq.${encodeURIComponent(entryId)}`);
      const e = (rows || [])[0];
      if (!e) throw new Error(t('القيد مش موجود'));
      if (!ORDER_AUTO_TYPES.has(e.source_type) || !e.source_ref) throw new Error(t('القيد ده مش قيد أوردر أوتوماتيك'));
      await this.markManual(String(e.source_ref), true);
    } else if (mode !== 'recompute') throw new Error(t('إجراء مش معروف'));
    return this.acct.reverseEntry(entryId, this.today(), String(reason || '').trim() || null, t('عكس قيد'), mode === 'recompute');
  }

  /** Set or clear satr.manual_posting on a Shopify order (Shopify first), then re-read it. */
  async markManual(orderId, on) {
    const id = String(orderId).replace(/^gid:\/\/shopify\/Order\//, '');
    if (!/^\d+$/.test(id)) throw new Error(t('الأوردر مش موجود'));
    const client = this.getShopify();
    if (!client) throw new Error(t('Shopify مش متوصّل'));
    const gid = `gid://shopify/Order/${id}`;
    await client.setOrderMetafields(gid, { manual_posting: on ? 'true' : 'false' });
    const fresh = await this.refreshOrder(gid);
    if (on) this.setOrderReviews(id, []);
    return fresh;
  }

  // ─── Balances and reports ──────────────────────────────────────────────────

  /** Closing balance per account (normal direction) at `day`; byKey for mapped accounts. */
  async balances(day = this.today()) {
    const rows = await this.acct.client.rpc('report_account_activity', { p_org: this.org(), p_from: null, p_to: day });
    const byKey = {};
    const byId = {};
    for (const r of rows || []) {
      byId[r.account_id] = money(r.closing);
      if (r.key) byKey[r.key] = money(r.closing);
    }
    return { rows: rows || [], byKey, byId };
  }

  /** The summary screen: wallets and key balances, suppliers and partners, reviews, status. */
  async overview() {
    const [info, bal, suppliers, partners, blocker] = await Promise.all([this.info(true), this.balances(), this.listSuppliers(), this.listPartners(), this.autoBlocker()]);
    const k = (key) => (bal.byKey[key] || ZERO).toString();
    return {
      info,
      autoBlocker: blocker,
      lastRun: this.lastRun,
      wallets: { cash: k('cash'), vodafone_cash: k('vodafone_cash'), bank: k('bank') },
      courier: k('courier_receivable'),
      card: k('card_payable'),
      deposits: k('customer_deposits'),
      inventory: k('inventory'),
      suppliers: suppliers.map((s) => ({ ...s, balance: (bal.byId[s.account_id] || ZERO).toString() })),
      partners: partners.map((p) => ({ ...p, capital: (bal.byId[p.capital_account_id] || ZERO).toString(), drawings: (bal.byId[p.drawings_account_id] || ZERO).toString() })),
      reviews: this.listReviews(),
      gatewayWallets: this.gatewayWallets(),
      defaultWallet: this.settings().acctDefaultWallet || 'vodafone_cash',
      shopifyCostError: this.shopifyCostError,
    };
  }

  /**
   * kind: pl | income | bs | tb | cash | products | ads | gl. Returns a table (src/accounting/tables.js)
   * in the interface language, or opts.en true / false.
   */
  async report(kind, from, to, opts = {}) {
    const en = opts.en == null ? I.isEn() : !!opts.en;
    return translateTable(await this.reportTable(kind, from, to, { ...opts, en }), en);
  }

  /** The same report in Arabic and in English (two sheets of one Excel file). */
  async reportBoth(kind, from, to, opts = {}) {
    return [await this.report(kind, from, to, { ...opts, en: false }), await this.report(kind, from, to, { ...opts, en: true })];
  }

  async reportTable(kind, from, to, opts) {
    const org = this.org();
    const c = this.acct.client;
    const en = !!opts.en;
    to = needDay(to || this.today());
    from = from ? needDay(from) : null;
    switch (kind) {
      case 'pl': return T.plByMonth(await c.rpc('report_monthly_activity', { p_org: org, p_from: from, p_to: to }), en);
      case 'income': return T.incomeTable(await c.rpc('report_account_activity', { p_org: org, p_from: from, p_to: to }), en);
      case 'bs': return T.balanceSheetTable(await c.rpc('report_account_activity', { p_org: org, p_from: null, p_to: to }), en);
      case 'tb': return T.trialBalanceTable(await c.rpc('report_trial_balance', { p_org: org, p_as_of: to }), en);
      case 'cash': return T.cashFlowTable(await c.rpc('report_cash_flow', { p_org: org, p_from: from, p_to: to }));
      case 'products': {
        const costs = await this.costs(true);
        const titles = new Map([...costs.values()].map((x) => [String(x.variant_ref), x.title]));
        for (const o of await this.withShopifyCosts(this.getOrders())) {
          for (const i of o.items || []) if (!titles.has(productRef(i))) titles.set(productRef(i), i.title + (i.variantTitle ? ` — ${i.variantTitle}` : ''));
        }
        return T.productProfitTable(await c.rpc('report_product_profit', { p_org: org, p_from: from, p_to: to }), (ref) => titles.get(String(ref)) || ref);
      }
      case 'ads': return T.adsVsSalesTable(await c.rpc('report_ads_vs_sales', { p_org: org, p_from: from, p_to: to }));
      case 'gl': {
        if (!opts.accountId) throw new Error(t('اختار الحساب'));
        const acc = (await this.listAccounts()).find((a) => a.id === opts.accountId);
        return T.ledgerTable(await c.rpc('report_ledger', { p_org: org, p_account: opts.accountId, p_from: from, p_to: to, p_limit: 5000 }), acc ? `${acc.code} ${en ? acc.name_en : acc.name_ar}` : '');
      }
      default: throw new Error(t('تقرير مش معروف'));
    }
  }
}

/** What a forfeit entry took out of the order's deposit (its debit on customer_deposits). */
function forfeitAmount(entry, ref) {
  return entry.lines
    .filter((l) => l.account_key === 'customer_deposits' && String(l.order_ref) === String(ref))
    .reduce((s, l) => s.plus(l.debit).minus(l.credit), ZERO);
}

module.exports = { Books, DEFAULT_GATEWAYS, translateTable };
