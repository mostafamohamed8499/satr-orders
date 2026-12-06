/* The daily check (read-only). Compares the books with Shopify and the posting rules:
 * - each order: deposits held, delivery revenue, COGS, forfeit, and what Black Horse owes for it,
 *   against the order as Shopify has it now;
 * - Black Horse's whole balance against the delivered orders that are not settled on Shopify yet;
 * - each Black Horse statement: the return fees booked for it against the fees in the file.
 * It never posts or reverses anything. Every mismatch goes to «محتاج مراجعة» with its reason
 * (keys audit:…) for the owner to fix by hand. The key carries the amount found, so a dismissed
 * finding comes back if the amount changes. docs/KNOWN-ISSUES.md lists the known cases it catches. */
'use strict';
const crypto = require('crypto');
const { money, ZERO } = require('./money');
const R = require('./rules');

const CENT = money('0.01');
const differs = (a, b) => money(a).minus(b).abs().cmp(CENT) >= 0;
const two = (v) => money(v || 0).toFixed(2);
const hasTag = (o, tag) => (o.tags || []).some((t) => String(t).trim().toLowerCase() === tag);
const orderId = (o) => String(o.legacyId || o.id || '').replace(/^gid:\/\/shopify\/Order\//, '');

const REASON = {
  missing: 'الأوردر اتمسح من Shopify وليه قيود في الدفاتر: اعكس قيوده أو صحّحها بإيدك',
  heldNegative: 'عرابين الأوردر في الدفاتر بالسالب: اتاخد منها أكتر من اللي اتحط (غالبًا قيد اتسجّل مرتين)',
  notDelivered: 'الأوردر اتسلّم على Shopify ومفيش قيد تسليم في الدفاتر',
  revenue: 'إيراد الأوردر في الدفاتر مختلف عن إجماليه على Shopify',
  heldAfterDelivery: 'الأوردر اتسلّم وفاضل له عربون في الدفاتر',
  courier: 'المطلوب من بلاك هورس للأوردر ده في الدفاتر مختلف عن الإجمالي ناقص العربون',
  cogs: 'تكلفة الأوردر في الدفاتر مختلفة عن تكلفة منتجاته',
  forfeitOnDelivered: 'الأوردر اتسلّم وعليه عربون متصادر في الدفاتر',
  heldAfterReturn: 'الأوردر اترفض أو اتلغى وعربونه لسه في الدفاتر: لا اتصادر ولا رجع',
  revenueOnReturned: 'الأوردر اترفض أو اتلغى وليه إيراد في الدفاتر',
  forfeitTooMuch: 'العربون المتصادر في الدفاتر أكبر من عربون الأوردر',
  held: 'العربون في الدفاتر مختلف عن العربون على Shopify',
  revenueOpen: 'الأوردر لسه ما اتسلّمش على Shopify وليه إيراد في الدفاتر',
  autoAfterByHand: 'قيد أوتوماتيك اتسجّل بعد ما عكست القيد «هسجّله بإيدي»: اتأكد إنه مش متسجّل مرتين',
  courierTotal: 'رصيد «عند بلاك هورس» في الدفاتر مختلف عن تحصيل الأوردرات اللي اتسلّمت ولسه متحصّلتش على Shopify',
  statement: 'رسوم المرتجعات المسجّلة لكشف بلاك هورس ده مختلفة عن اللي في الكشف',
};

/** Entries per order number (an entry with lines for two orders is in both), in ledger order. */
function groupByOrder(entries) {
  const map = new Map();
  for (const e of entries) {
    for (const ref of new Set((e.lines || []).map((l) => l.order_ref).filter(Boolean).map(String))) {
      if (!map.has(ref)) map.set(ref, []);
      map.get(ref).push(e);
    }
  }
  return map;
}

/** One order's balances from the lines carrying its number (reversals carry it too, so they net out). */
function orderBooks(entries, ref) {
  const b = { held: ZERO, revenue: ZERO, cogs: ZERO, forfeited: ZERO, courier: ZERO };
  for (const e of entries) {
    for (const l of e.lines || []) {
      if (String(l.order_ref) !== String(ref)) continue;
      const dr = money(l.debit || 0);
      const cr = money(l.credit || 0);
      if (l.account_key === 'customer_deposits') b.held = b.held.plus(cr).minus(dr);
      else if (l.account_key === 'sales_revenue' || l.account_key === 'shipping_income') b.revenue = b.revenue.plus(cr).minus(dr);
      else if (l.account_key === 'sales_discounts') b.revenue = b.revenue.minus(dr).plus(cr);
      else if (l.account_key === 'cogs') b.cogs = b.cogs.plus(dr).minus(cr);
      else if (l.account_key === 'forfeited_deposits') b.forfeited = b.forfeited.plus(cr).minus(dr);
      else if (l.account_key === 'courier_receivable') b.courier = b.courier.plus(dr).minus(cr);
    }
  }
  return b;
}

/**
 * §4: an automatic forfeit or delivery reversed «اعكس وهسجّله بإيدي» is never posted again by the
 * sync. Returns the events (forfeit / delivered) where a later automatic entry is live anyway. A
 * forfeit reversed by «رجّعت العربون» (the refund posted right after it) is not «بإيدي».
 */
function autoAfterByHand(entries, id, recompute) {
  const out = [];
  const base = (e) => (e.idempotency_key ? R.keyBase(e.idempotency_key) : '');
  for (const what of ['forfeit', 'delivered']) {
    const key = R.KEY[what](id);
    const family = entries.map((e, i) => ({ e, i })).filter(({ e }) => e.source_type !== 'reversal' && base(e) === key);
    const byHand = family.find(({ e, i }) => e.status === 'reversed' && !recompute.has(String(e.id)) && !e.recompute
      && !(what === 'forfeit' && entries.some((x, j) => j > i && base(x) === R.KEY.refund(id))));
    if (byHand && family.some(({ e, i }) => i > byHand.i && e.status !== 'reversed')) out.push(what);
  }
  return out;
}

/**
 * One order. entries: every entry carrying its number (as books.ledgerEntries gives them, in ledger
 * order). ctx: as planOrder's. missing: the order is gone from Shopify. Returns findings
 * [{ key, reason, order, orderId, books, expected }].
 */
function auditOrder(o, entries, ctx, { missing = false } = {}) {
  const f = R.orderFacts(o, ctx);
  const b = orderBooks(entries, f.id);
  const out = [];
  const add = (what, reason, found, expected) => out.push({
    key: `audit:${f.id}:${what}:${two(found)}`, reason, order: f.name, orderId: f.id, books: two(found), ...(expected == null ? {} : { expected: two(expected) }),
  });
  if (missing) {
    if ([b.held, b.revenue, b.cogs, b.forfeited, b.courier].some((x) => !x.isZero())) add('missing', REASON.missing, b.held, ZERO);
    return out;
  }
  if (b.held.isNegative()) add('held_negative', REASON.heldNegative, b.held, ZERO);
  const st = R.orderStates(entries).get(f.id) || R.emptyState();
  for (const what of autoAfterByHand(entries, f.id, st.recompute)) add(`auto_${what}`, REASON.autoAfterByHand, what === 'forfeit' ? b.forfeited : b.revenue);

  const start = ctx.booksStart;
  const endDay = f.delivered ? f.deliveredDay : f.returned ? f.returnedDay : f.cancelled ? f.cancelledDay : '';
  // Closed before the books start: it is in the opening balances, not in the order's lines.
  if (f.createdDay && f.createdDay < start && endDay && endDay < start) return out;
  // Partly paid online, returned or cancelled after delivery: entered by hand (س1ب, س4ب, س7).
  if (f.partial || (f.delivered && (f.returned || f.cancelled))) return out;

  // What the customer paid ahead, by Shopify: the whole order if paid online, else the deposit tag
  // (the new order of an exchange with no tag yet: what was moved to it, س4).
  const prepaid = f.paid ? f.total : f.deposit.isZero() && st.moved.gt(0) ? st.moved : f.deposit;
  const notNegative = !b.held.isNegative();
  if (f.delivered) {
    const revenue = f.total.minus(f.extra);
    if (b.revenue.isZero()) add('not_delivered', REASON.notDelivered, b.revenue, revenue);
    else {
      if (differs(b.revenue, revenue)) add('revenue', REASON.revenue, b.revenue, revenue);
      if (notNegative && differs(b.held, ZERO)) add('held_after_delivery', REASON.heldAfterDelivery, b.held, ZERO);
      const cod = revenue.gt(prepaid) ? revenue.minus(prepaid) : ZERO;
      if (differs(b.courier, cod)) add('courier', REASON.courier, b.courier, cod);
      if (f.cost != null && differs(b.cogs, f.cost)) add('cogs', REASON.cogs, b.cogs, f.cost);
    }
    if (!b.forfeited.isZero()) add('forfeit_on_delivered', REASON.forfeitOnDelivered, b.forfeited, ZERO);
  } else if (f.returned || f.cancelled) {
    // Waiting for the owner on purpose: an exchange (move the deposit) or a fully paid order (refund or keep).
    const waiting = (f.returned && f.returnReason === 'exchange') || f.paid || R.liveKey(st, R.KEY.paid(f.id));
    if (!waiting && notNegative && differs(b.held, ZERO)) add('held_after_return', REASON.heldAfterReturn, b.held, ZERO);
    if (!b.revenue.isZero()) add('revenue_on_returned', REASON.revenueOnReturned, b.revenue, ZERO);
    if (b.forfeited.gt(prepaid)) add('forfeit_too_much', REASON.forfeitTooMuch, b.forfeited, prepaid);
  } else {
    if (notNegative && differs(b.held, prepaid)) add('held', REASON.held, b.held, prepaid);
    if (!b.revenue.isZero()) add('revenue_open', REASON.revenueOpen, b.revenue, ZERO);
  }
  return out;
}

/**
 * Black Horse («عند بلاك هورس», courier_receivable): the books' balance against what the delivered
 * orders not settled on Shopify still owe — each order's own line (س3), or for one delivered before
 * the books start, total − deposit (what the opening balance should hold for it, س14).
 */
function auditCourier(orders, byOrder, balance, ctx) {
  let expected = ZERO;
  for (const o of orders) {
    const f = R.orderFacts(o, ctx);
    if (!f.delivered || f.returned || f.cancelled || hasTag(o, 'cod-settled')) continue;
    let owed = orderBooks(byOrder.get(f.id) || [], f.id).courier;
    if (owed.isZero() && f.deliveredDay && f.deliveredDay < ctx.booksStart && !f.paid && f.total.gt(f.deposit)) owed = f.total.minus(f.deposit);
    expected = expected.plus(owed);
  }
  const found = money(balance || 0);
  if (!differs(found, expected)) return [];
  return [{ key: `audit:courier:${two(found)}:${two(expected)}`, reason: REASON.courierTotal, books: two(found), expected: two(expected) }];
}

// ─── Black Horse statements: return fees booked once per statement ─────────

/** A statement file's identity: its lines (number, order, collected, return fee), not its name. */
function statementId(lines) {
  const rows = (lines || []).map((l) => `${l.line}|${String(l.order || '').trim()}|${two(l.collected)}|${two(l.returnFee)}`).sort();
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 20);
}

/**
 * The statement log (books.settle): statement id → { charged: its return fees, imports: { settlement
 * key → { returnFees, day } } }. An import with the same settlement key is the same posting.
 */
function recordImport(log, lines, key, returnFees, day) {
  if (!Array.isArray(lines) || !lines.length || !key) return log;
  const id = statementId(lines);
  const charged = lines.reduce((a, l) => a.plus(money(l.returnFee || 0)), ZERO);
  const s = log[id] || { charged: two(charged), imports: {} };
  s.charged = two(charged);
  if (!s.imports[key]) s.imports[key] = { returnFees: two(returnFees), day: day || '' };
  log[id] = s;
  return log;
}

/** Each statement: the return fees of its imports whose fees entry is still live, against the file's. */
function auditStatements(log, settlementEntries) {
  const live = new Set();
  for (const e of settlementEntries || []) {
    const m = /^settlement:(.+):fees(#\d+)?$/.exec(String(e.idempotency_key || ''));
    if (m && e.status !== 'reversed') live.add(m[1]);
  }
  const out = [];
  for (const [id, s] of Object.entries(log || {})) {
    let booked = ZERO;
    let day = '';
    for (const [key, imp] of Object.entries(s.imports || {})) {
      if (imp.day > day) day = imp.day;
      if (live.has(key)) booked = booked.plus(money(imp.returnFees || 0));
    }
    if (differs(booked, s.charged)) out.push({ key: `audit:statement:${id}:${two(booked)}`, reason: REASON.statement, day, books: two(booked), expected: two(s.charged) });
  }
  return out;
}

/**
 * Everything at once. orders: the synced orders; entries: their ledger entries; missing: ids (o.id)
 * of orders Shopify no longer has; courierBalance: courier_receivable's balance; statements: the
 * statement log; settlementEntries: [{ idempotency_key, status }] of settlement:* entries.
 */
function auditBooks({ orders, entries, ctx, missing = new Set(), courierBalance = ZERO, statements = {}, settlementEntries = [] }) {
  const byOrder = groupByOrder(entries || []);
  const out = [];
  for (const o of orders || []) {
    const mine = byOrder.get(orderId(o)) || [];
    out.push(...auditOrder(o, mine, ctx, { missing: missing.has(o.id) }));
  }
  out.push(...auditCourier(orders || [], byOrder, courierBalance, ctx));
  out.push(...auditStatements(statements, settlementEntries));
  return out;
}

module.exports = { REASON, groupByOrder, orderBooks, auditOrder, auditCourier, statementId, recordImport, auditStatements, auditBooks };
