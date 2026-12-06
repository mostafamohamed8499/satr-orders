/* Posting rules: Satr events → journal entry drafts, exactly as docs/ACCOUNTING_RULES.md says.
 * Pure (no I/O): the main process gathers the facts (the Shopify order, what the ledger already
 * holds for it, settings) and posts what these functions return. Rule numbers (س1 …) refer to
 * that document. Nothing here posts an entry the document doesn't describe; anything it can't
 * decide comes back as a review item (the «محتاج مراجعة» list) with its reason.
 *
 * Amounts are Money (src/accounting/money.js); drafts carry decimal strings, as validateEntry
 * expects. Every draft has a fixed idempotency key, so the same event never posts twice. */
'use strict';
const { money, ZERO, sum } = require('./money');

const WALLETS = Object.freeze(['cash', 'vodafone_cash', 'bank']);
const TZ = 'Africa/Cairo';
const ROUNDING_LIMIT = money('0.01'); // س15

// ─── Keys (§4) ─────────────────────────────────────────────────────────────
const KEY = {
  deposit: (id, n) => `order:${id}:deposit:${n}`,
  paid: (id) => `order:${id}:paid`,
  delivered: (id) => `order:${id}:delivered`,
  cogs: (id) => `order:${id}:cogs`,
  forfeit: (id) => `order:${id}:forfeit`,
  refund: (id) => `order:${id}:refund`,
  openingDeposit: (id) => `order:${id}:opening_deposit`,
  settlementTransfer: (ref) => `settlement:${ref}:transfer`,
  settlementFees: (ref) => `settlement:${ref}:fees`,
  // rev > 1 after an entry with the plain key was reversed (the database refuses a reversed key).
  meta: (day, amount, rev = 1) => `meta:${day}:${money(amount).toFixed(2)}${rev > 1 ? `#${rev}` : ''}`,
  stockCount: (day) => `stockcount:${day}`,
};

/**
 * Revisions of one key (§4): the plain key first, then `#2`, `#3`… once the earlier entry was
 * reversed (the database refuses a reversed key). keyBase strips the revision.
 */
const keyBase = (key) => String(key).replace(/#\d+$/, '');
/**
 * A Postgres regex (PostgREST `match`) for `base` and its revisions `base#2`, `base#3`… and nothing
 * else: anchored, with every regex metacharacter in `base` escaped, so a key that only starts with
 * `base` (another day, `base#2x`) or a `_` / `%` / `.` in `base` never widens it.
 */
const keyFamilyRegex = (base) => `^${String(base).replace(/[\\^$.|?*+()[\]{}]/g, '\\$&')}(#[0-9]+)?$`;
const revKey = (base, n) => (n > 1 ? `${base}#${n}` : base);
/** Is there a live (not reversed) entry for this key in the order state? */
const liveKey = (st, base) => !!(st.slots && st.slots.get(base) && st.slots.get(base).live);
/** The key for a new entry of this kind: the next revision after every earlier one. */
const nextKey = (st, base) => revKey(base, ((st.slots && st.slots.get(base) && st.slots.get(base).count) || 0) + 1);
/** A live deposit entry's wallet lines (debit = money in, credit = a correction taken back). */
function addDepositWallets(st, lines) {
  st.seq = (st.seq || 0) + 1;
  for (const l of lines) {
    if (!WALLETS.includes(l.key)) continue;
    const w = st.depositWallets.get(l.key) || { net: ZERO, last: 0 };
    w.net = w.net.plus(l.debit).minus(l.credit);
    if (money(l.debit).gt(0)) w.last = st.seq;
    st.depositWallets.set(l.key, w);
  }
}

/**
 * س1: where a lowered deposit is taken back from — the wallets the deposit was recorded in, the one
 * that received money last first; anything beyond that from `fallback`. → [{ wallet, amount }]
 */
function correctionWallets(st, amount, fallback) {
  const out = [];
  let left = money(amount);
  const ws = [...(st.depositWallets || new Map()).entries()].filter(([, w]) => w.net.gt(0)).sort((a, b) => b[1].last - a[1].last);
  for (const [wallet, w] of ws) {
    if (!left.gt(0)) break;
    const take = w.net.lt(left) ? w.net : left;
    out.push({ wallet, amount: take });
    left = left.minus(take);
  }
  if (left.gt(0)) out.push({ wallet: fallback, amount: left });
  return out;
}

/**
 * A stage posted BY HAND («قيد يدوي» with «رقم الأوردر») counts as done, so removing «قيوده يدوي»
 * never posts it again (§4 «بتكمّل بس المراحل اللي لسه ملهاش قيد», M1). Revision numbers are not used.
 */
function markManualStage(st, base) {
  const s = st.slots.get(base) || { count: 0, live: false };
  s.live = true;
  st.slots.set(base, s);
}
/** Record one entry's key in a state's slots. */
function addSlot(st, key, status) {
  if (!key) return;
  const b = keyBase(key);
  const s = st.slots.get(b) || { count: 0, live: false };
  s.count++;
  if (status !== 'reversed') s.live = true;
  st.slots.set(b, s);
}

// ─── Small helpers ─────────────────────────────────────────────────────────

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
/** ISO timestamp → the day in Cairo (YYYY-MM-DD). A plain day stays as it is. */
function cairoDay(v) {
  if (!v) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return String(v);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : dayFmt.format(d);
}

const s = (m) => money(m).toString();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An account is a mapping key ('cash') or, for partners and suppliers, an account id.
const acct = (k) => (UUID.test(k) ? { id: k } : { key: k });
const dr = (key, amount, extra = {}) => ({ account: acct(key), debit: s(amount), credit: '0', ...extra });
const cr = (key, amount, extra = {}) => ({ account: acct(key), debit: '0', credit: s(amount), ...extra });
const nonZero = (lines) => lines.filter((l) => money(l.debit).gt(0) || money(l.credit).gt(0));

/**
 * س15: if debits and credits differ by at most 0.01, the difference goes to rounding_diff.
 * Returns the balanced draft, or null when the difference is bigger (→ review).
 */
function balanced(draft) {
  const d = sum(draft.lines.map((l) => l.debit));
  const c = sum(draft.lines.map((l) => l.credit));
  const diff = d.minus(c);
  if (diff.isZero()) return draft;
  if (diff.abs().gt(ROUNDING_LIMIT)) return null;
  const line = diff.isNegative() ? dr('rounding_diff', diff.abs()) : cr('rounding_diff', diff);
  return { ...draft, lines: [...draft.lines, line] };
}

const review = (key, reason, extra = {}) => ({ key, reason, ...extra });

// ─── Order values (§2) ─────────────────────────────────────────────────────

const num = (v) => money(v == null || v === '' ? 0 : v);

function depositTag(o) {
  let max = ZERO;
  for (const t of o.tags || []) {
    const m = /^deposit-(\d+(?:\.\d+)?)$/i.exec(String(t).trim());
    if (m && money(m[1]).gt(max)) max = money(m[1]);
  }
  return max;
}
const hasTag = (o, tag) => (o.tags || []).some((t) => String(t).trim().toLowerCase() === tag);

const isCodGateway = (g) => /cash on delivery|\bcod\b|الدفع عند الاستلام/i.test(String(g || ''));

/** Which wallet a Shopify payment method lands in, from the settings table (gateway → wallet). */
function walletForGateways(gateways, map) {
  const m = map || {};
  for (const g of gateways || []) {
    const k = String(g || '').trim().toLowerCase();
    if (k && WALLETS.includes(m[k])) return m[k];
  }
  return null;
}

/**
 * The values of §2 for one order. costOf(item) → Money | null (Shopify cost first, else Satr's
 * product-costs screen; the caller decides).
 */
function orderFacts(o, { costOf = () => null, defaultWallet = 'vodafone_cash' } = {}) {
  const id = String(o.legacyId || o.id || '').replace(/^gid:\/\/shopify\/Order\//, '');
  const items = (o.items || []).filter((i) => Number(i.quantity) > 0);
  const itemsValue = sum(items.map((i) => moneyTimes(i.price, i.quantity)));
  const shipping = num(o.shipping);
  const total = num(o.total);
  const gross = itemsValue.plus(shipping);
  const discount = gross.gt(total) ? gross.minus(total) : ZERO;
  const extra = total.gt(gross) ? total.minus(gross) : ZERO;
  const missingCost = [];
  const costLines = [];
  const productRef = (i) => String(i.variantId || i.sku || i.title);
  const saleMap = new Map();
  for (const i of items) saleMap.set(productRef(i), (saleMap.get(productRef(i)) || ZERO).plus(moneyTimes(i.price, i.quantity)));
  const saleLines = [...saleMap.entries()].map(([ref, amount]) => ({ productRef: ref, amount }));
  for (const i of items) {
    const c = costOf(i);
    if (c == null) missingCost.push(i.title + (i.variantTitle ? ` — ${i.variantTitle}` : ''));
    else costLines.push({ productRef: productRef(i), amount: moneyTimes(c, i.quantity) });
  }
  const wallet = WALLETS.includes(o.depositWallet) ? o.depositWallet : defaultWallet;
  return {
    id,
    name: o.name || `#${id}`,
    itemsValue,
    saleLines,
    shipping,
    total,
    discount,
    extra,
    deposit: depositTag(o),
    wallet,
    // A cash-on-delivery order marked paid after collection is not prepaid: Black Horse has the money.
    paid: o.financialStatus === 'PAID' && !(o.gateways || []).some(isCodGateway),
    // Partly paid or (partly) refunded online: the money moved outside the rules below.
    partial: ['PARTIALLY_PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(o.financialStatus),
    paidDay: cairoDay(o.paidAt),
    // satr.deposit_at: the day the deposit was marked or corrected in Satr (a date, Cairo).
    depositDay: /^\d{4}-\d{2}-\d{2}$/.test(String(o.depositAt || '')) ? String(o.depositAt) : cairoDay(o.depositAt),
    gateways: o.gateways || [],
    cost: missingCost.length ? null : sum(costLines.map((c) => c.amount)),
    costLines,
    missingCost,
    createdDay: cairoDay(o.createdAt),
    deliveredDay: cairoDay(o.deliveredAt),
    returnedDay: cairoDay(o.returnedAt),
    cancelledDay: cairoDay(o.cancelledAt),
    delivered: hasTag(o, 'delivered'),
    returned: hasTag(o, 'returned'),
    cancelled: !!o.cancelledAt,
    returnReason: o.returnReason || '',
    manual: !!o.manualPosting,
    // Read from Shopify (normalizeOrder always gives a boolean); undefined = never read (N9).
    manualKnown: typeof o.manualPosting === 'boolean',
  };
}

function moneyTimes(price, qty) {
  const q = Number(qty);
  if (!Number.isInteger(q) || q < 0) throw new Error(`invalid quantity ${qty}`);
  let t = ZERO;
  const p = money(price);
  for (let k = 0; k < q; k++) t = t.plus(p);
  return t;
}

/**
 * What the ledger (plus anything still waiting in the offline queue) holds for one order.
 * keys: idempotency keys already used for it.
 * prepaid: balance of customer_deposits for it (credits − debits) = «المدفوع مقدم» still held.
 * credited: everything ever credited to customer_deposits for it (deposits, full payment, opening).
 * slots: key without revision → { count, live }: how many entries used it (reversed ones too) and
 *   whether one is still live (liveKey / nextKey, §4 «لو عكست قيد أوردر أوتوماتيك»).
 * pendingPrepay: a deposit / payment / moved deposit for the order is still in this device's queue
 *   (not confirmed by the database yet): the delivery waits for it (F4).
 * depositWallets: wallet → { net, last }: what live deposit entries (س1) put in each wallet for
 *   the order, and when it last received one — a lowered deposit is taken back from there (F3).
 * delivered: { sales, shipping, discount } as posted at delivery, to notice later changes.
 * recompute: ids of reversed entries whose reversal was «اعكس وأعد الحساب» (its key is
 *   'reversal:<id>:recompute'): only those events are posted again (#2, #3…) (§4, N3).
 * manualPosted: a live manual entry («قيد يدوي» with the order number) carries this order.
 * depositsReversed: ids of the order's reversed deposit entries (posted or queued).
 */
const emptyState = () => ({ keys: new Set(), slots: new Map(), depositWallets: new Map(), seq: 0, prepaid: ZERO, credited: ZERO, moved: ZERO, cleared: ZERO, depositCount: 0, delivered: null, entries: new Map(), recompute: new Set(), manualPosted: false, depositsReversed: new Set() });
const RECOMPUTE_KEY = /^reversal:(.+):recompute$/;

/** Entries that close an order's deposits (delivery, forfeit, refund): what they took out counts in st.cleared. */
const CLEARING_TYPES = new Set(['order_delivered', 'order_forfeit', 'order_refund']);

/** Entries whose deposit lines are money the customer paid ahead (س1, س1ب, س14): they count net. */
const DEPOSIT_TYPES = new Set(['order_deposit', 'order_paid', 'opening_deposit']);

/**
 * What one live entry adds to an order's recorded deposits (st.credited): deposit entries count net
 * (a correction debits), a deposit moved in from another order counts its credit, reversals and
 * reversed entries count nothing (the original's status is 'reversed').
 */
function addCredited(st, sourceType, status, line) {
  if (status === 'reversed' || sourceType === 'reversal') return;
  if (DEPOSIT_TYPES.has(sourceType)) st.credited = st.credited.plus(line.credit).minus(line.debit);
  else {
    st.credited = st.credited.plus(line.credit);
    if (sourceType === 'deposit_move') st.moved = st.moved.plus(line.credit);
  }
}

// ─── Orders: س1, س1ب, س3, س4, س4ب, س7, س13 ─────────────────────────────────

/**
 * ctx = { booksStart, today, closedThrough?, gatewayWallets?, defaultWallet?, costOf? }
 * Returns { entries: [draft], reviews: [{ key, reason, … }] }. Entries are in the order they
 * must be posted (a deposit before the delivery that clears it).
 */
function planOrder(o, ledger = emptyState(), ctx) {
  const f = orderFacts(o, ctx);
  const st = {
    ...ledger,
    keys: new Set(ledger.keys),
    slots: new Map([...(ledger.slots || new Map())].map(([k, v]) => [k, { ...v }])),
    depositWallets: new Map([...(ledger.depositWallets || new Map())].map(([k, v]) => [k, { ...v }])),
    recompute: ledger.recompute || new Set(),
    depositsReversed: ledger.depositsReversed || new Set(),
  };
  const entries = [];
  const reviews = [];
  const ref = { orderRef: f.id };
  const closed = ctx.closedThrough || '';
  const today = ctx.today;
  const start = ctx.booksStart;
  const rk = (what) => `order:${f.id}:${what}`;
  const isClosed = (day) => !!closed && day <= closed;
  const push = (draft) => {
    // An event whose entry was reversed is posted again only when that reversal was «اعكس وأعد
    // الحساب». Any other reversal («اعكس وهسجّله بإيدي») stays as posted by hand, even after the
    // «قيوده يدوي» mark is removed; with no manual entry carrying the order it goes to review (N3).
    const base = keyBase(draft.idempotencyKey);
    if (base !== draft.idempotencyKey) {
      const slot = st.slots.get(base);
      const prev = slot && st.entries.get(revKey(base, slot.count));
      // «رجّعت العربون» reverses the forfeit itself; once that refund is reversed too (a mistake),
      // the order is back to «refused, deposit kept» and the forfeit is posted again (M5). Each refund
      // reversed one forfeit: a later forfeit reversed «هسجّله بإيدي» stays by hand (R5).
      const refundSlot = st.slots.get(KEY.refund(f.id));
      const byRefund = base === KEY.forfeit(f.id) && !!refundSlot && !!slot && slot.count <= refundSlot.count;
      if (!byRefund && (!prev || !st.recompute.has(String(prev.id)))) {
        if (!st.manualPosted && !reviews.some((r) => r.key === rk('reversed'))) {
          reviews.push(review(rk('reversed'), 'قيد الأوردر ده اتعكس ومتعادش: سجّله بإيدك وحط رقم الأوردر في القيد', { order: f.name, orderId: f.id }));
        }
        return false;
      }
    }
    // Posting an event again after its entry was reversed (#2, #3…) needs the order's satr.manual_posting
    // as read from Shopify: if it was marked «قيوده يدوي» on another device, the entry was made by hand (N9).
    if (!f.manualKnown && keyBase(draft.idempotencyKey) !== draft.idempotencyKey) {
      if (!reviews.some((r) => r.key === rk('repost_unconfirmed'))) {
        reviews.push(review(rk('repost_unconfirmed'), 'قيد الأوردر ده اتعكس، ومستني تأكيد من Shopify إنه مش «قيوده يدوي» قبل ما يتعاد', { order: f.name, orderId: f.id }));
      }
      return false;
    }
    entries.push(draft);
    st.keys.add(draft.idempotencyKey);
    addSlot(st, draft.idempotencyKey, 'posted');
    for (const l of draft.lines) {
      if (l.account.key !== 'customer_deposits') continue;
      st.prepaid = st.prepaid.plus(l.credit).minus(l.debit);
      addCredited(st, draft.sourceType, 'posted', { credit: money(l.credit), debit: money(l.debit) });
      if (CLEARING_TYPES.has(draft.sourceType)) st.cleared = st.cleared.plus(l.debit);
    }
    if (draft.sourceType === 'order_deposit') {
      st.depositCount++;
      addDepositWallets(st, draft.lines.map((l) => ({ key: l.account.key, debit: money(l.debit), credit: money(l.credit) })));
    }
  };
  const blockClosed = (day, what) => {
    if (!isClosed(day)) return false;
    reviews.push(review(rk(`closed:${what}`), 'الشهر مقفول', { order: f.name, orderId: f.id, day }));
    return true;
  };

  const live = (k) => liveKey(st, k(f.id));
  const next = (k) => nextKey(st, k(f.id));

  // «اعكس وهسجّله بإيدي» (§4): an order marked satr.manual_posting gets nothing automatic.
  if (f.manual) return { entries, reviews, facts: f };

  // Before the books start: what happened then is in the opening balances (س14).
  const pre = f.createdDay && f.createdDay < start;
  const endDay = f.delivered ? f.deliveredDay : f.returned ? f.returnedDay : f.cancelled ? f.cancelledDay : '';
  if (pre && endDay && endDay < start) return { entries, reviews, facts: f };
  if (pre && (f.deposit.gt(0) || f.paid) && !live(KEY.openingDeposit)) {
    reviews.push(review(rk('opening'), 'عربون قبل بداية الدفاتر ومش متسجّل في الأرصدة الافتتاحية', { order: f.name, orderId: f.id }));
    return { entries, reviews, facts: f };
  }

  // س1ب — partly paid / refunded online with no recorded full payment: nothing automatic.
  if (f.partial && !live(KEY.paid)) {
    reviews.push(review(rk('partial'), 'الأوردر مدفوع جزء أونلاين أو اترجّع جزء من فلوسه: سجّله بإيدك', { order: f.name, orderId: f.id }));
    return { entries, reviews, facts: f };
  }

  // س1 — the deposit's date: satr.deposit_at (else the day the tag is seen), never after the day the
  // order was delivered, returned or cancelled, so both land in the same month and the order's
  // deposits never go below zero on any day (F8).
  const depositDate = () => {
    let d = f.depositDay && f.depositDay <= today ? f.depositDay : today;
    if (endDay && d > endDay) d = endDay;
    return d;
  };

  // س1 — deposit added, raised or corrected: tag − deposits recorded in the books, keyed by sequence.
  const diff = f.deposit.minus(st.credited);
  // The new order of an exchange (a deposit moved in, س4): no tag = nothing to post; a tag below
  // what is held → review, and the delivery waits for the tag to be corrected (F5).
  const movedNoTag = diff.lt(0) && st.moved.gt(0) && f.deposit.isZero();
  // Only a tag below the moved amount is wrong; a tag lowered but still above it is a normal
  // correction of the new part (س1), back to the wallet it was recorded in (N4).
  if (!f.paid && !live(KEY.paid) && diff.lt(0) && st.moved.gt(0) && !movedNoTag && f.deposit.lt(st.moved)) {
    reviews.push(review(rk('deposit_below_moved'), 'العربون على الأوردر أقل من العربون اللي اتنقل له من الأوردر القديم: صحّح التاج للعربون الكلي', { order: f.name, orderId: f.id }));
  } else if (!f.paid && !live(KEY.paid) && !diff.isZero() && !movedNoTag && diff.lt(0) && [...st.depositsReversed].some((id) => !st.recompute.has(id))) {
    // A deposit entry reversed with «اعكس وهسجّله بإيدي» was re-entered by hand (§4): a correction
    // entered by hand (Dr «عرابين») is not seen as one, so a lowered tag is never taken back again
    // automatically — it would be taken twice.
    reviews.push(review(rk('deposit_lowered_by_hand'), 'عربون الأوردر ده اتعكس واتسجّل بإيدك: لو العربون قلّ، سجّل التصحيح بإيدك', { order: f.name, orderId: f.id }));
  } else if (!f.paid && !live(KEY.paid) && !diff.isZero() && !movedNoTag) {
    const closedOut = [KEY.delivered, KEY.forfeit, KEY.refund].some(live);
    // A deposit entry — or a deposit CORRECTION (M2) — was reversed («اعكس وأعد الحساب», §4) while
    // the tag is still what the delivery, forfeit or refund took out of «عرابين»: the tag did not
    // change, so the difference is re-posted from the books like any deposit (N1, N2). A tag that
    // really changed afterwards still goes to review.
    const reposting = closedOut && f.deposit.equals(st.cleared);
    if (diff.gt(0) && live(KEY.delivered) && !reposting) {
      reviews.push(review(rk('deposit_after_delivery'), 'العربون اتضاف أو زاد بعد ما الأوردر اتسجّل إنه اتسلّم', { order: f.name, orderId: f.id }));
    } else if (diff.gt(0) && closedOut && !reposting) {
      // Raised after the forfeit or the refund (F7): posting it would leave it in «عرابين» for good.
      reviews.push(review(rk('deposit_after_close'), 'العربون زاد بعد ما الأوردر اترفض أو اتلغى أو العربون رجع للعميلة', { order: f.name, orderId: f.id }));
    } else if (diff.lt(0) && closedOut && !reposting) {
      reviews.push(review(rk('deposit_lowered_late'), 'العربون قلّ بعد ما الأوردر اتسجّل إنه اتسلّم أو اترفض', { order: f.name, orderId: f.id }));
    } else if (diff.lt(0) && live(KEY.openingDeposit)) {
      reviews.push(review(rk('deposit_below_opening'), 'العربون قلّ عن العربون الافتتاحي', { order: f.name, orderId: f.id }));
    } else if (depositDate() < start && !(today < start)) {
      // Dated before the books start (satr.deposit_at) yet not what the opening balances hold: it
      // cannot be posted there, so it is shown, never skipped (N5). The delivery waits for it.
      reviews.push(review(rk('deposit_before_start'), 'العربون على الأوردر مختلف عن العربون الافتتاحي وتاريخه قبل بداية الدفاتر: صحّح الأرصدة الافتتاحية أو سجّله بإيدك', { order: f.name, orderId: f.id }));
    } else if (!(depositDate() < start) && !blockClosed(depositDate(), 'deposit')) {
      const amount = diff.abs();
      push({
        entryDate: depositDate(),
        description: diff.gt(0) ? `عربون ${f.name}` : `تصحيح عربون ${f.name}`,
        sourceType: 'order_deposit',
        sourceRef: f.id,
        idempotencyKey: KEY.deposit(f.id, st.depositCount + 1),
        // A correction goes back to the wallet(s) the deposit was recorded in, not the one saved now (F3).
        lines: diff.gt(0)
          ? [dr(f.wallet, amount, ref), cr('customer_deposits', amount, ref)]
          : [dr('customer_deposits', amount, ref), ...correctionWallets(st, amount, f.wallet).map((x) => cr(x.wallet, x.amount, ref))],
      });
    }
  }

  // س1ب — paid in full online.
  if (f.paid && !live(KEY.paid) && f.total.gt(st.credited)) {
    const wallet = walletForGateways(f.gateways, ctx.gatewayWallets);
    const day = f.paidDay || today;
    if (!wallet) {
      reviews.push(review(rk('gateway'), 'طريقة الدفع مش متربطة بمحفظة', { order: f.name, orderId: f.id, gateway: f.gateways.join(', ') || '—' }));
      return { entries, reviews, facts: f };
    }
    if (day >= start && !blockClosed(day, 'paid')) {
      const amount = f.total.minus(st.credited);
      push({
        entryDate: day,
        description: `دفع كامل ${f.name}`,
        sourceType: 'order_paid',
        sourceRef: f.id,
        idempotencyKey: next(KEY.paid),
        lines: [dr(wallet, amount, ref), cr('customer_deposits', amount, ref)],
      });
    }
  }

  // س4ب — returned after delivery: never automatic.
  if (f.delivered && f.returned) {
    reviews.push(review(rk('returned_after_delivery'), 'اترجع بعد ما اتسلّم', { order: f.name, orderId: f.id }));
    return { entries, reviews, facts: f };
  }

  // س7 — cancelled after delivery (or «delivered» + cancelled before the delivery was posted):
  // nothing automatic, neither the delivery nor a forfeit (F2).
  if (f.delivered && f.cancelled) {
    reviews.push(review(rk('cancelled_after_delivery'), 'اتلغى بعد ما اتسلّم', { order: f.name, orderId: f.id }));
    return { entries, reviews, facts: f };
  }

  // س3 — delivered: revenue, and its cost.
  if (f.delivered) {
    const day = f.deliveredDay || today;
    if (live(KEY.delivered)) {
      const p = st.delivered;
      // Price, quantity, shipping or discount (a discount changes the total with the same items, F6).
      if (p && (!money(p.sales).equals(f.itemsValue) || !money(p.shipping).equals(f.shipping) || !money(p.discount || 0).equals(f.discount))) {
        reviews.push(review(rk('changed'), 'الأوردر اتغيّر بعد ما اتسجّل', { order: f.name, orderId: f.id }));
      }
    } else if (day >= start) {
      if (f.extra.gt(ROUNDING_LIMIT)) {
        reviews.push(review(rk('extra'), 'إجمالي الأوردر أكبر من المنتجات + الشحن', { order: f.name, orderId: f.id }));
        return { entries, reviews, facts: f };
      }
      if (st.prepaid.gt(f.total)) {
        reviews.push(review(rk('overpaid'), 'المدفوع مقدم أكبر من إجمالي الأوردر', { order: f.name, orderId: f.id }));
        return { entries, reviews, facts: f };
      }
      // The delivery clears what was prepaid, so it waits until the books hold all of it
      // (a paid or deposit entry blocked by a closed month or a review); otherwise the
      // missing part would land on Black Horse as money to collect.
      const paidMissing = (f.paid || live(KEY.paid)) && f.total.gt(st.credited);
      const depositGap = f.deposit.minus(st.credited);
      const depositMissing = !f.paid && !live(KEY.paid) && !depositGap.isZero() && !(depositGap.lt(0) && st.moved.gt(0) && f.deposit.isZero());
      if (paidMissing || depositMissing) {
        reviews.push(review(rk('delivery_waits'), paidMissing ? 'التسليم مستني قيد الدفع يتسجّل الأول' : 'التسليم مستني قيد العربون يتسجّل الأول', { order: f.name, orderId: f.id }));
        return { entries, reviews, facts: f };
      }
      // The delivery clears what the DATABASE holds as prepaid, so it never goes in the same pass
      // as a deposit / payment it would clear, nor while one is still queued: if another device
      // already used that key with another amount, the database keeps the other amount and this
      // delivery would debit more than was credited (F4). The next pass posts it (no review).
      if (entries.some((e) => DEPOSIT_TYPES.has(e.sourceType)) || st.pendingPrepay) {
        return { entries, reviews, facts: f, deferred: true };
      }
      if (blockClosed(day, 'delivered')) return { entries, reviews, facts: f };
      const prepaid = st.prepaid;
      const cod = f.total.minus(prepaid);
      const draft = balanced({
        entryDate: day,
        description: `تسليم ${f.name}`,
        sourceType: 'order_delivered',
        sourceRef: f.id,
        idempotencyKey: next(KEY.delivered),
        lines: nonZero([
          dr('customer_deposits', prepaid, ref),
          dr('courier_receivable', cod, ref),
          dr('sales_discounts', f.discount, ref),
          ...f.saleLines.map((x) => cr('sales_revenue', x.amount, { ...ref, productRef: x.productRef })),
          cr('shipping_income', f.shipping, ref),
        ]),
      });
      if (!draft) {
        reviews.push(review(rk('unbalanced'), 'القيد مش متوازن', { order: f.name, orderId: f.id }));
        return { entries, reviews, facts: f };
      }
      push(draft);
      st.delivered = { sales: f.itemsValue, shipping: f.shipping, discount: f.discount };
    }

    // س13 — cost: with the delivery, or later once it's known.
    if (live(KEY.delivered) && !live(KEY.cogs)) {
      if (f.cost == null) {
        reviews.push(review(rk('cost'), 'منتج من غير تكلفة', { order: f.name, orderId: f.id, products: f.missingCost }));
      } else if (f.cost.gt(0)) {
        const cogsDay = isClosed(day) ? today : day;
        push({
          entryDate: cogsDay,
          description: `تكلفة ${f.name}`,
          sourceType: 'order_cogs',
          sourceRef: f.id,
          idempotencyKey: next(KEY.cogs),
          lines: [
            ...f.costLines.filter((c) => c.amount.gt(0)).map((c) => dr('cogs', c.amount, { ...ref, productRef: c.productRef })),
            cr('inventory', f.cost, ref),
          ],
        });
      }
    }
    return { entries, reviews, facts: f };
  }

  // س4 — returned before delivery; س7 — cancelled. The deposit stays with Satr.
  const lost = f.returned ? 'returned' : f.cancelled ? 'cancelled' : '';
  if (lost && !live(KEY.forfeit) && !live(KEY.refund) && st.prepaid.gt(0)) {
    const day = (lost === 'returned' ? f.returnedDay : f.cancelledDay) || today;
    if (lost === 'returned' && f.returnReason === 'exchange') {
      reviews.push(review(rk('exchange'), 'استبدال: انقل العربون للأوردر الجديد', { order: f.name, orderId: f.id }));
    } else if (f.paid || live(KEY.paid)) {
      reviews.push(review(rk('paid_refused'), lost === 'returned' ? 'أوردر مدفوع كله واترفض' : 'أوردر مدفوع كله واتلغى', { order: f.name, orderId: f.id }));
    } else if (day >= start && !blockClosed(day, 'forfeit')) {
      push({
        entryDate: day,
        description: `${lost === 'returned' ? 'عربون مرتجع' : 'عربون أوردر ملغي'} ${f.name}`,
        sourceType: 'order_forfeit',
        sourceRef: f.id,
        idempotencyKey: next(KEY.forfeit),
        lines: [dr('customer_deposits', st.prepaid, ref), cr('forfeited_deposits', st.prepaid, ref)],
      });
    }
  }
  return { entries, reviews, facts: f };
}

/** س7: the deposit was given back (button «رجّعت العربون»). amount = what's held for the order. */
function refundDraft({ id, name, amount, wallet, day }) {
  if (!WALLETS.includes(wallet)) throw new Error('اختار المحفظة');
  return {
    entryDate: day,
    description: `رجوع عربون ${name}`,
    sourceType: 'order_refund',
    sourceRef: String(id),
    idempotencyKey: KEY.refund(id),
    lines: [dr('customer_deposits', amount, { orderRef: String(id) }), cr(wallet, amount, { orderRef: String(id) })],
  };
}

// ─── س6: Black Horse settlement ────────────────────────────────────────────

/**
 * One statement (or «اتحصّل»): the money that arrived, and the fees, as two separate entries.
 * { key, rev, ref, day, wallet, received, shippingFees, codFees, returnFees, expectedCod, feeColumns }
 * key: the settlement fingerprint (books.settle: the orders and their amounts, never the file name);
 * rev > 1 after the earlier entries were reversed. ref (transfer number / file name) is text only.
 * Without fee columns, expectedCod − received counts as shipping costs.
 */
function planSettlement(p) {
  const ref = String(p.ref || '').trim();
  const key = String(p.key || ref).trim();
  if (!key) throw new Error('رقم التحويل مطلوب');
  const label = ref || p.day;
  const rev = Number(p.rev) > 1 ? Number(p.rev) : 1;
  if (p.received && money(p.received).gt(0) && !WALLETS.includes(p.wallet)) throw new Error('اختار المحفظة اللي التحويل نزل عليها');
  const received = num(p.received);
  let shipping = num(p.shippingFees).plus(num(p.returnFees));
  const cod = num(p.codFees);
  if (!p.feeColumns && shipping.isZero() && cod.isZero()) {
    const gap = num(p.expectedCod).minus(received);
    if (gap.gt(0)) shipping = gap;
  }
  const entries = [];
  if (received.gt(0)) {
    entries.push({
      entryDate: p.day,
      description: `تحويل بلاك هورس ${label}`,
      sourceType: 'settlement',
      sourceRef: ref || key,
      idempotencyKey: revKey(KEY.settlementTransfer(key), rev),
      lines: [dr(p.wallet, received), cr('courier_receivable', received)],
    });
  }
  const fees = shipping.plus(cod);
  if (fees.gt(0)) {
    entries.push({
      entryDate: p.day,
      description: `رسوم بلاك هورس ${label}`,
      sourceType: 'settlement_fees',
      sourceRef: ref || key,
      idempotencyKey: revKey(KEY.settlementFees(key), rev),
      lines: nonZero([dr('shipping_costs', shipping), dr('cod_fees', cod), cr('courier_receivable', fees)]),
    });
  }
  return entries;
}

/** Paying Black Horse what Satr owes them (receivable went negative): Dr receivable / Cr wallet. */
function courierPaymentDraft({ day, wallet, amount, key, note }) {
  return {
    entryDate: day, description: note || 'دفع لبلاك هورس', sourceType: 'courier_payment', idempotencyKey: key,
    lines: [dr('courier_receivable', amount), cr(wallet, amount)],
  };
}

// ─── س8–س12: money in and out ──────────────────────────────────────────────

const EXPENSE_CATEGORIES = Object.freeze({
  ads: 'ads_meta',
  materials: 'inventory',
  tailoring: 'inventory',
  packaging: 'packaging',
  shipping: 'shipping_costs',
  salaries: 'salaries',
  rent: 'rent',
  other: 'other_expenses',
});

/** paidFrom: a wallet key, 'card_payable', or a supplier account id (on credit). */
function expenseDraft({ day, category, amount, paidFrom, note, key, sourceType = 'expense' }) {
  const acct = EXPENSE_CATEGORIES[category];
  if (!acct) throw new Error('اختار نوع المصروف');
  if (!num(amount).gt(0)) throw new Error('المبلغ لازم يكون أكبر من صفر');
  if (!paidFrom) throw new Error('اختار اتدفع منين');
  return {
    entryDate: day, description: note || category, sourceType, idempotencyKey: key,
    lines: [dr(acct, amount, { channel: category }), cr(paidFrom, amount)],
  };
}

function supplierPurchaseDraft({ day, supplierAccountId, amount, category = 'materials', note, key }) {
  return expenseDraft({ day, category, amount, paidFrom: supplierAccountId, note, key, sourceType: 'supplier_purchase' });
}

function supplierPaymentDraft({ day, supplierAccountId, wallet, amount, note, key }) {
  if (!WALLETS.includes(wallet)) throw new Error('اختار المحفظة');
  return {
    entryDate: day, description: note || 'دفع لمورد', sourceType: 'supplier_payment', idempotencyKey: key,
    lines: [dr(supplierAccountId, amount), cr(wallet, amount)],
  };
}

function transferDraft({ day, from, to, amount, fee, note, key }) {
  if (!WALLETS.includes(from) || !WALLETS.includes(to) || from === to) throw new Error('اختار محفظتين مختلفين');
  const f = num(fee);
  return {
    entryDate: day, description: note || 'تحويل بين المحافظ', sourceType: 'transfer', idempotencyKey: key,
    lines: nonZero([dr(to, amount), dr('other_expenses', f), cr(from, num(amount).plus(f))]),
  };
}

function cardPaymentDraft({ day, wallet, amount, note, key }) {
  if (!WALLETS.includes(wallet)) throw new Error('اختار المحفظة');
  return {
    entryDate: day, description: note || 'سداد بطاقة الائتمان', sourceType: 'card_payment', idempotencyKey: key,
    lines: [dr('card_payable', amount), cr(wallet, amount)],
  };
}

/** kind: 'capital' (money in) or 'drawing' (money out). accountId: the partner's sub-account. */
function partnerDraft({ day, kind, accountId, wallet, amount, note, key }) {
  if (!WALLETS.includes(wallet)) throw new Error('اختار المحفظة');
  const lines = kind === 'capital' ? [dr(wallet, amount), cr(accountId, amount)] : [dr(accountId, amount), cr(wallet, amount)];
  return { entryDate: day, description: note || (kind === 'capital' ? 'رأس مال' : 'مسحوبات'), sourceType: kind === 'capital' ? 'partner_capital' : 'partner_drawing', idempotencyKey: key, lines };
}

/**
 * س12: the year's profit split by the partners' shares (manual, once a year).
 * profit > 0: Dr retained_earnings / Cr each partner's capital. Shares are percentages adding to 100.
 * Piasters left over by rounding go to the first partner.
 */
function profitShareDraft({ day, year, profit, partners, key }) {
  const p = num(profit);
  if (!p.gt(0)) throw new Error('مفيش ربح يتوزّع');
  const total = partners.reduce((a, x) => a + Number(x.share), 0);
  if (Math.abs(total - 100) > 0.001) throw new Error('نسب الشركاء لازم مجموعها 100%');
  const piasters = BigInt(p.toFixed(2).replace('.', '').replace('-', ''));
  let left = piasters;
  const shares = partners.map((x) => {
    const v = (piasters * BigInt(Math.round(Number(x.share) * 1000))) / 100000n;
    left -= v;
    return v;
  });
  shares[0] += left;
  const asMoney = (v) => { const t = v.toString().padStart(3, '0'); return `${t.slice(0, -2)}.${t.slice(-2)}`; };
  return {
    entryDate: day, description: `توزيع ربح ${year}`, sourceType: 'profit_share', idempotencyKey: key || `profit_share:${year}`,
    lines: [dr('retained_earnings', p), ...partners.map((x, i) => cr(x.capitalAccountId, asMoney(shares[i]))).filter((l) => money(l.credit).gt(0))],
  };
}

// ─── س11: Meta ads ─────────────────────────────────────────────────────────

/**
 * days: [{ day, amount }] (one per day, from parseMetaSpend). recorded: Map day → { id, amount }
 * (the live entry for that day). Returns { post: [draft], reverse: [{ id, day }], reviews }.
 */
/** The Meta key for this day and amount that no entry (live or reversed) has used yet. */
function freeMetaKey(day, amount, usedKeys) {
  let rev = 1;
  while (usedKeys.has(KEY.meta(day, amount, rev))) rev++;
  return KEY.meta(day, amount, rev);
}

function planMetaSpend(days, { currency, booksStart, today, closedThrough = '', recorded = new Map(), usedKeys = new Set() }) {
  const out = { post: [], reverse: [], reviews: [], rows: [] };
  if (currency && currency.toUpperCase() !== 'EGP') {
    out.reviews.push(review(`meta:currency:${currency}`, 'ملف الإعلانات مش بالجنيه المصري', { currency }));
    return out;
  }
  for (const d of days) {
    const amount = num(d.amount);
    const prev = recorded.get(d.day);
    const row = { day: d.day, amount: amount.toFixed(2), before: prev ? money(prev.amount).toFixed(2) : '', status: 'new' };
    out.rows.push(row);
    if (d.day < booksStart) { row.status = 'before_start'; continue; }
    if (d.day > today) { row.status = 'future'; continue; }
    if (prev && money(prev.amount).equals(amount)) { row.status = 'same'; continue; }
    if (closedThrough && d.day <= closedThrough) {
      row.status = 'closed';
      out.reviews.push(review(`meta:closed:${d.day}`, 'الشهر مقفول', { day: d.day }));
      continue;
    }
    if (prev) { row.status = 'changed'; out.reverse.push({ id: prev.id, day: d.day }); }
    if (amount.gt(0)) {
      out.post.push({
        entryDate: d.day,
        description: `إعلانات Meta ${d.day}`,
        sourceType: 'meta_ads',
        sourceRef: d.day,
        idempotencyKey: freeMetaKey(d.day, amount, usedKeys),
        lines: [dr('ads_meta', amount, { channel: 'meta' }), cr('card_payable', amount, { channel: 'meta' })],
      });
    }
  }
  return out;
}

// Ads Manager export columns.
const normH = (h) => String(h || '').trim().toLowerCase().replace(/\s+/g, ' ');
const META_DAY = ['day', 'date', 'reporting starts', 'اليوم', 'التاريخ', 'بداية التقارير', 'بدء إعداد التقارير'];
const isSpend = (h) => /^(amount spent|spend|المبلغ الذي تم إنفاقه|المبلغ المنفق|المبلغ المُنفق)/.test(normH(h));
const isCurrency = (h) => ['currency', 'العملة'].includes(normH(h));

function parseMetaDay(raw) {
  const t = String(raw || '').trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(t);
  const iso = (y, mo, d) => {
    const v = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
    const x = new Date(`${v}T00:00:00Z`);
    return Number.isNaN(x.getTime()) || x.toISOString().slice(0, 10) !== v ? null : v;
  };
  if (m) return iso(m[1], m[2], m[3]);
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(t);
  if (m) return iso(m[3], m[2], m[1]);
  return null;
}

/**
 * table (rows of cells, header first) → { days: [{ day, amount }], currency, errors, missing }.
 * Rows per campaign / ad set are added up per day. Currency comes from "Amount spent (EGP)" or a
 * Currency column; a file with more than one currency is reported as 'MIXED'.
 */
function parseMetaSpend(table, parseAmount) {
  const headers = (table[0] || []).map((h) => String(h || ''));
  let dayCol; let amountCol; let curCol; let currency = '';
  headers.forEach((h, i) => {
    if (dayCol === undefined && META_DAY.includes(normH(h))) dayCol = i;
    else if (amountCol === undefined && isSpend(h)) {
      amountCol = i;
      const c = /\(([A-Za-z]{3})\)/.exec(h);
      if (c) currency = c[1].toUpperCase();
    } else if (curCol === undefined && isCurrency(h)) curCol = i;
  });
  const missing = [];
  if (dayCol === undefined) missing.push('day');
  if (amountCol === undefined) missing.push('amount');
  const out = { days: [], currency, errors: [], missing };
  if (missing.length) return out;
  const sums = new Map();
  const currencies = new Set(currency ? [currency] : []);
  for (let r = 1; r < table.length; r++) {
    const cells = table[r] || [];
    const rawDay = String(cells[dayCol] == null ? '' : cells[dayCol]);
    if (!rawDay.trim()) continue;
    const day = parseMetaDay(rawDay);
    const amount = parseAmount(cells[amountCol]);
    if (curCol !== undefined && String(cells[curCol] || '').trim()) currencies.add(String(cells[curCol]).trim().toUpperCase());
    if (!day || amount === null || amount < 0) { out.errors.push({ line: r + 1, value: !day ? rawDay : String(cells[amountCol]) }); continue; }
    sums.set(day, (sums.get(day) || ZERO).plus(amount));
  }
  out.currency = currencies.size > 1 ? 'MIXED' : [...currencies][0] || '';
  out.days = [...sums.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, amount]) => ({ day, amount: amount.toFixed(2) }));
  return out;
}

// ─── س14: opening balances, س16: stock count ───────────────────────────────

/**
 * The opening entry lines (post_opening_balances adds the opening_balance side).
 * v = { cash, vodafone_cash, bank, courier, inventory, card, suppliers: [{ accountId, amount }],
 *       partners: [{ accountId, amount }] } — courier can be negative (Satr owes Black Horse).
 */
function openingLines(v) {
  const lines = [];
  const asset = (key, a) => { const m = num(a); if (m.gt(0)) lines.push(dr(key, m)); else if (m.isNegative()) lines.push(cr(key, m.abs())); };
  const liab = (key, a) => { const m = num(a); if (m.gt(0)) lines.push(cr(key, m)); else if (m.isNegative()) lines.push(dr(key, m.abs())); };
  for (const w of WALLETS) asset(w, v[w]);
  asset('courier_receivable', v.courier);
  asset('inventory', v.inventory);
  liab('card_payable', v.card);
  for (const x of v.suppliers || []) liab(x.accountId, x.amount);
  for (const x of v.partners || []) liab(x.accountId, x.amount);
  return lines;
}

/** One open order's deposit at the start of the books (س14): Dr opening_balance / Cr customer_deposits. */
function openingDepositDraft({ id, name, amount, booksStart }) {
  const ref = { orderRef: String(id) };
  return {
    entryDate: booksStart,
    description: `عربون افتتاحي ${name}`,
    sourceType: 'opening_deposit',
    sourceRef: String(id),
    idempotencyKey: KEY.openingDeposit(id),
    lines: [dr('opening_balance', amount, ref), cr('customer_deposits', amount, ref)],
  };
}

/**
 * Orders open on the books start date, with what to enter for each: the deposit held (س14),
 * and the cost of pieces already with Black Horse (in transit) for the opening inventory.
 */
function openingCandidates(orders, booksStart, costOf = () => null) {
  const deposits = [];
  const courier = [];
  let inTransit = ZERO;
  let courierTotal = ZERO;
  const missingCost = [];
  for (const o of orders) {
    const f = orderFacts(o, { costOf });
    if (!f.createdDay || f.createdDay >= booksStart) continue;
    const closedBy = (d) => d && d < booksStart;
    // «عند بلاك هورس»: COD of orders delivered before the start that Black Horse hasn't transferred yet.
    if (closedBy(f.deliveredDay) && !hasTag(o, 'cod-settled') && !f.returned && !f.cancelled && !f.paid) {
      const cod = f.total.minus(f.deposit);
      if (cod.gt(0)) { courier.push({ id: f.id, name: f.name, amount: cod.toString() }); courierTotal = courierTotal.plus(cod); }
    }
    if (closedBy(f.deliveredDay) || closedBy(f.returnedDay) || closedBy(f.cancelledDay)) continue;
    if (f.cancelled && !f.cancelledDay) continue;
    const amount = f.paid ? f.total : f.deposit;
    if (amount.gt(0)) deposits.push({ id: f.id, name: f.name, amount: amount.toString(), paid: f.paid });
    if (hasTag(o, 'shipped')) {
      if (f.cost == null) missingCost.push(f.name);
      else inTransit = inTransit.plus(f.cost);
    }
  }
  return { deposits, inTransit: inTransit.toString(), missingCost, courier, courierTotal: courierTotal.toString() };
}

/** س16. n: this count's number that day (1 = the first; a recount the same day is #2, #3…). */
function stockCountDraft({ day, counted, bookBalance, n = 1 }) {
  const diff = num(counted).minus(num(bookBalance));
  if (diff.isZero()) return null;
  return {
    entryDate: day,
    description: `جرد ${day}`,
    sourceType: 'stock_count',
    sourceRef: day,
    idempotencyKey: revKey(KEY.stockCount(day), n),
    lines: diff.isNegative()
      ? [dr('inventory_adjustment', diff.abs()), cr('inventory', diff.abs())]
      : [dr('inventory', diff), cr('inventory_adjustment', diff)],
  };
}

// ─── Ledger state from posted lines ────────────────────────────────────────

/**
 * Per-order state (see emptyState) from entries: [{ id, idempotency_key, status, source_type,
 * lines: [{ account_key, debit, credit, order_ref }] }]. Reversals carry their order_ref too, so
 * balances net out; a reversed entry's key stays used.
 */
function orderStates(entries) {
  const map = new Map();
  const get = (ref) => { if (!map.has(ref)) map.set(ref, emptyState()); return map.get(ref); };
  for (const e of entries) {
    const refs = new Set((e.lines || []).map((l) => l.order_ref).filter(Boolean));
    for (const ref of refs) {
      const st = get(String(ref));
      const marked = e.source_type === 'reversal' && RECOMPUTE_KEY.exec(e.idempotency_key || '');
      if (marked) st.recompute.add(marked[1]);
      if (e.recompute) st.recompute.add(String(e.id));
      if (e.source_type === 'manual' && e.status !== 'reversed') st.manualPosted = true;
      if (e.idempotency_key && !marked) { st.keys.add(e.idempotency_key); st.entries.set(e.idempotency_key, { id: e.id, status: e.status }); addSlot(st, e.idempotency_key, e.status); }
      if (e.source_type === 'order_deposit') st.depositCount++;
      if (e.source_type === 'order_deposit' && e.status === 'reversed') st.depositsReversed.add(String(e.id));
      let sales = ZERO; let ship = ZERO; let disc = ZERO;
      for (const l of e.lines) {
        if (String(l.order_ref) !== String(ref)) continue;
        if (l.account_key === 'customer_deposits') {
          st.prepaid = st.prepaid.plus(l.credit).minus(l.debit);
          addCredited(st, e.source_type, e.status, { credit: money(l.credit), debit: money(l.debit) });
          if (CLEARING_TYPES.has(e.source_type) && e.status !== 'reversed') st.cleared = st.cleared.plus(l.debit);
        }
        if (l.account_key === 'sales_revenue') sales = sales.plus(l.credit).minus(l.debit);
        if (l.account_key === 'shipping_income') ship = ship.plus(l.credit).minus(l.debit);
        if (l.account_key === 'sales_discounts') disc = disc.plus(l.debit).minus(l.credit);
      }
      if (e.source_type === 'order_delivered' && e.status !== 'reversed') st.delivered = { sales, shipping: ship, discount: disc };
      if (e.source_type === 'manual' && e.status !== 'reversed') {
        const has = (key) => e.lines.some((l) => String(l.order_ref) === String(ref) && l.account_key === key);
        // A delivery or forfeit entered by hand clears the deposits it debits, like the automatic one (R2).
        if (has('sales_revenue') || has('forfeited_deposits')) {
          for (const l of e.lines) if (String(l.order_ref) === String(ref) && l.account_key === 'customer_deposits') st.cleared = st.cleared.plus(l.debit);
        }
        // Its amounts are the owner's: never compared with Shopify's (no «الأوردر اتغيّر» review, R3).
        if (has('sales_revenue')) markManualStage(st, KEY.delivered(ref));
        if (has('cogs')) markManualStage(st, KEY.cogs(ref));
        if (has('forfeited_deposits')) markManualStage(st, KEY.forfeit(ref));
      }
      if (String(e.id).startsWith('queued:') && (DEPOSIT_TYPES.has(e.source_type) || e.source_type === 'deposit_move')) st.pendingPrepay = true;
      if (e.source_type === 'order_deposit' && e.status !== 'reversed') {
        addDepositWallets(st, e.lines.filter((l) => String(l.order_ref) === String(ref)).map((l) => ({ key: l.account_key, debit: money(l.debit), credit: money(l.credit) })));
      }
    }
  }
  return map;
}

module.exports = {
  WALLETS, KEY, keyBase, keyFamilyRegex, revKey, liveKey, nextKey, EXPENSE_CATEGORIES, cairoDay, balanced, orderFacts, depositTag, walletForGateways, emptyState,
  planOrder, refundDraft, planSettlement, courierPaymentDraft,
  expenseDraft, supplierPurchaseDraft, supplierPaymentDraft, transferDraft, cardPaymentDraft, partnerDraft, profitShareDraft,
  planMetaSpend, parseMetaSpend, parseMetaDay,
  openingLines, openingDepositDraft, openingCandidates, stockCountDraft, orderStates,
};
