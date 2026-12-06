/*
 * What happens to an order after it ships: delivered, returned, return received back, COD settled.
 * Pure logic shared by the main process, the renderer and the tests (UMD, like orders.js).
 *
 * Shopify stays the source of truth. Each state is a tag that is only ever added
 * (delivered / returned / return-received / cod-settled) plus metafields in the satr namespace:
 *   delivered_at, return_reason, returned_at, return_received_at, settled_at, settlement_ref, restocked
 */
(function (root) {
  'use strict';

  const node = typeof module !== 'undefined' && module.exports;
  const O = node ? require('./orders') : root.SatrOrders;
  const A = node ? require('./areas') : root.SatrAreas;

  const TAGS = {
    shipped: 'shipped',
    delivered: 'delivered',
    returned: 'returned',
    returnReceived: 'return-received',
    settled: 'cod-settled',
  };

  /** Return reasons (key stored in the return_reason metafield; Arabic label is the interface source text). */
  const RETURN_REASONS = [
    { key: 'refused', label: 'رفض الاستلام' },
    { key: 'unreachable', label: 'مش بيرد / مش موجود' },
    { key: 'wrong_address', label: 'عنوان غلط' },
    { key: 'exchange', label: 'استبدال' },
    { key: 'other', label: 'سبب تاني' },
  ];
  const REASON_LABEL = Object.fromEntries(RETURN_REASONS.map((r) => [r.key, r.label]));
  /** Reasons that count against the customer for the repeat-refuser warning. */
  const REFUSAL_REASONS = new Set(['refused', 'unreachable']);

  // Metafields written by each action (key → Shopify metafield type).
  const METAFIELD_TYPES = {
    delivered_at: 'date_time',
    return_reason: 'single_line_text_field',
    returned_at: 'date_time',
    return_received_at: 'date_time',
    settled_at: 'date_time',
    settlement_ref: 'single_line_text_field',
    restocked: 'boolean',
    deposit_wallet: 'single_line_text_field',
    manual_posting: 'boolean',
    deposit_at: 'date',
  };

  const hasTag = (o, tag) => (o.tags || []).some((t) => String(t).trim().toLowerCase() === tag);

  function stateOf(o) {
    return {
      cancelled: !!o.cancelledAt,
      shipped: hasTag(o, TAGS.shipped),
      delivered: hasTag(o, TAGS.delivered),
      returned: hasTag(o, TAGS.returned),
      returnReceived: hasTag(o, TAGS.returnReceived),
      settled: hasTag(o, TAGS.settled),
    };
  }

  const ACTIONS = ['delivered', 'returned', 'returnReceived', 'settled'];

  /**
   * Why this action can't be applied to this order (Arabic interface text), or null when it can.
   * States only move forward and in order: shipped → delivered → settled, shipped → returned → received.
   */
  function blockReason(o, action) {
    const s = stateOf(o);
    if (s.cancelled) return 'الأوردر ملغي';
    switch (action) {
      case 'delivered':
        if (s.delivered) return 'متعلّم إنه اتسلّم قبل كده';
        if (s.returned) return 'متعلّم إنه مرتجع';
        if (!s.shipped) return 'لسه ما اتشحنش';
        return null;
      case 'returned':
        if (s.returned) return 'متعلّم إنه مرتجع قبل كده';
        if (s.delivered) return 'متعلّم إنه اتسلّم';
        if (!s.shipped) return 'لسه ما اتشحنش';
        return null;
      case 'returnReceived':
        if (s.returnReceived) return 'المرتجع اتستلم قبل كده';
        if (!s.returned) return 'مش متعلّم إنه مرتجع';
        return null;
      case 'settled':
        if (s.settled) return 'اتحصّل قبل كده';
        if (!s.delivered) return 'مش متعلّم إنه اتسلّم';
        return null;
      default:
        return 'إجراء مش معروف';
    }
  }

  const isoDay = (v) => {
    const d = v ? new Date(v) : new Date();
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString();
  };

  /**
   * The Shopify writes for one action: { tags, metafields } (metafields: key → string value).
   * Throws (Arabic text) when the input is incomplete.
   */
  function planAction(action, payload = {}, now = new Date()) {
    const at = now.toISOString();
    switch (action) {
      case 'delivered':
        return { tags: [TAGS.delivered], metafields: { delivered_at: at } };
      case 'returned': {
        const reason = String(payload.reason || '');
        if (!REASON_LABEL[reason]) throw new Error('اختار سبب المرتجع');
        return { tags: [TAGS.returned], metafields: { return_reason: reason, returned_at: at } };
      }
      case 'returnReceived':
        return { tags: [TAGS.returnReceived], metafields: { return_received_at: at } };
      case 'settled': {
        const when = isoDay(payload.date);
        if (!when) throw new Error('تاريخ التحصيل غلط');
        const ref = String(payload.ref || '').trim();
        const metafields = { settled_at: when };
        if (ref) metafields.settlement_ref = ref.slice(0, 120);
        return { tags: [TAGS.settled], metafields };
      }
      default:
        throw new Error('إجراء مش معروف');
    }
  }

  const DAY = 24 * 3600 * 1000;
  const m0 = (o) => /^\s*\(/.test(o.bhArea || '');
  const daysSince = (iso, now = Date.now()) => (iso ? Math.max(0, Math.floor((now - new Date(iso).getTime()) / DAY)) : null);

  // ─── Returns ───────────────────────────────────────────────────────────────

  /** Returns on the way back (not received yet) and received ones, newest first. */
  function returnsLists(orders) {
    const inTransit = [];
    const received = [];
    for (const o of orders) {
      const s = stateOf(o);
      if (!s.returned || s.cancelled) continue;
      (s.returnReceived ? received : inTransit).push(o);
    }
    const by = (k) => (a, b) => String(b[k] || b.createdAt).localeCompare(String(a[k] || a.createdAt));
    return { inTransit: inTransit.sort(by('returnedAt')), received: received.sort(by('returnReceivedAt')) };
  }

  /**
   * Phone (01xxxxxxxxx) → orders that came back refused / unreachable.
   * warningFor() lists them for an order still in progress (not delivered, returned or cancelled).
   */
  function refuserIndex(orders) {
    const idx = new Map();
    for (const o of orders) {
      if (!hasTag(o, TAGS.returned) || !REFUSAL_REASONS.has(o.returnReason)) continue;
      const phone = O.localPhone(o.phone);
      if (!/^01\d{9}$/.test(phone)) continue;
      if (!idx.has(phone)) idx.set(phone, []);
      idx.get(phone).push({ id: o.id, name: o.name, reason: o.returnReason, createdAt: o.createdAt, returnedAt: o.returnedAt });
    }
    return idx;
  }

  function warningFor(o, idx) {
    const s = stateOf(o);
    if (s.cancelled || s.delivered || s.returned) return [];
    const list = idx.get(O.localPhone(o.phone)) || [];
    return list.filter((r) => r.id !== o.id);
  }

  /** Governorate shown in stats: the saved Black Horse area's governorate, else the Shopify province. */
  function govOf(o) {
    const m = /^\s*\(\s*(.+?)\s*\)/.exec(o.bhArea || '');
    return (m && m[1]) || o.province || 'غير معروف';
  }

  /** Same governorate → same key, whether it came from a Black Horse area ("القاهرة") or Shopify ("Cairo" / "C"). */
  function govKey(o) {
    const m = /^\s*\(\s*(.+?)\s*\)/.exec(o.bhArea || '');
    if (m) return A.normalizeArabic(m[1]);
    return A.resolveProvince(o.province, o.provinceCode) || 'غير معروف';
  }

  /**
   * Return stats for orders whose outcome (delivered or returned) falls in the last `days` days.
   * rate = returned / (delivered + returned). byGov keeps governorates with at least minCount outcomes.
   */
  function returnStats(orders, days, now = Date.now(), minCount = 3) {
    const since = now - days * DAY;
    let delivered = 0;
    let returned = 0;
    const gov = new Map();
    const reasons = new Map();
    for (const o of orders) {
      const s = stateOf(o);
      if (s.cancelled || (!s.delivered && !s.returned)) continue;
      const when = new Date((s.returned ? o.returnedAt : o.deliveredAt) || o.createdAt).getTime();
      if (!(when >= since)) continue;
      const key = govKey(o);
      if (!gov.has(key)) gov.set(key, { gov: govOf(o), total: 0, returned: 0 });
      const row = gov.get(key);
      if (m0(o)) row.gov = govOf(o); // prefer the Arabic Black Horse name for the label
      row.total++;
      if (s.returned) {
        returned++;
        row.returned++;
        const r = o.returnReason || 'other';
        reasons.set(r, (reasons.get(r) || 0) + 1);
      } else delivered++;
    }
    const outcomes = delivered + returned;
    const rate = (r, t) => (t ? Math.round((r / t) * 1000) / 10 : 0);
    return {
      days,
      delivered,
      returned,
      outcomes,
      rate: rate(returned, outcomes),
      byGov: [...gov.values()]
        .filter((g) => g.total >= minCount)
        .map((g) => ({ ...g, rate: rate(g.returned, g.total) }))
        .sort((a, b) => b.rate - a.rate || b.total - a.total)
        .slice(0, 5),
      reasons: [...reasons.entries()]
        .map(([key, count]) => ({ key, label: REASON_LABEL[key] || key, count }))
        .sort((a, b) => b.count - a.count),
    };
  }

  // ─── COD settlement ────────────────────────────────────────────────────────

  /** Delivered, not settled yet: what the courier owes, grouped by courier (one courier in Satr). */
  function settlementSummary(orders, courierName) {
    const due = orders
      .filter((o) => {
        const s = stateOf(o);
        return s.delivered && !s.settled && !s.cancelled;
      })
      .sort((a, b) => String(a.deliveredAt || a.createdAt).localeCompare(String(b.deliveredAt || b.createdAt)));
    if (!due.length) return [];
    const total = due.reduce((sum, o) => sum + O.codAmount(o), 0);
    return [{
      courier: courierName,
      orders: due,
      total: Math.round(total * 100) / 100,
      oldest: due[0].deliveredAt || due[0].createdAt,
    }];
  }

  // ─── Courier statement (Excel / CSV) ───────────────────────────────────────

  /** RFC 4180-ish CSV: quotes, BOM, CRLF; delimiter guessed from the header (, ; or tab). */
  function parseCsv(text) {
    const src = String(text).replace(/^﻿/, '');
    const firstLine = src.split(/\r?\n/, 1)[0] || '';
    const delim = [',', ';', '\t'].map((d) => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (quoted) {
        if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"' && cell === '') quoted = true;
      else if (ch === delim) { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else cell += ch;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
  }

  const headerNorm = (h) => O.toLatinDigits(String(h || '')).trim().toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\s_\-.#:]+/g, ' ').trim();

  // More specific names first: "cod fee" must not be taken for the collected "cod" amount.
  const SYNONYMS = [
    ['codFee', ['cod fee', 'cod fees', 'collection fee', 'collection fees', 'رسوم التحصيل', 'عموله التحصيل']],
    ['returnFee', ['return fee', 'return fees', 'returns fee', 'رسوم المرتجع', 'رسوم المرتجعات', 'رسوم الارجاع']],
    ['shippingFee', ['shipping fee', 'shipping fees', 'delivery fee', 'delivery fees', 'shipping cost', 'fees', 'مصاريف الشحن', 'رسوم الشحن', 'تكلفه الشحن', 'قيمه الشحن للشركه']],
    ['collected', ['cod', 'cod amount', 'collected', 'collected amount', 'cash collected', 'amount collected', 'المبلغ المحصل', 'المحصل', 'التحصيل', 'قيمه التحصيل', 'المبلغ', 'قيمه الشحنه', 'المطلوب تحصيله']],
    ['order', ['order', 'order number', 'order no', 'order id', 'order ref', 'business reference', 'reference', 'رقم الاوردر', 'رقم الطلب', 'الرقم المرجعي', 'المرجع', 'كود التاجر', 'رقم التاجر', 'كود الطلب']],
    ['phone', ['phone', 'mobile', 'receiver phone', 'consignee phone', 'موبايل المستلم', 'رقم الموبايل', 'الموبايل', 'تليفون المستلم', 'رقم المستلم', 'هاتف المستلم', 'التليفون']],
  ].map(([f, names]) => [f, names.map(headerNorm)]);

  function detectColumns(headers) {
    const mapping = {};
    const taken = new Set();
    for (const [field, names] of SYNONYMS) {
      const i = headers.findIndex((h, idx) => !taken.has(idx) && names.includes(headerNorm(h)));
      if (i !== -1) { mapping[field] = i; taken.add(i); }
    }
    return mapping;
  }

  /** "1,234.50", "١٬٢٣٤٫٥", "950 EGP", "ج.م 45", "" (→ 0). null when it isn't a number. */
  function parseAmount(raw) {
    let s = O.toLatinDigits(raw == null ? '' : raw).trim();
    if (s === '') return 0;
    s = s.replace(/[٬,\s]/g, '');
    s = s.replace(/^(egp|le|l\.e|ج\.م|جم|جنيه)\.?/i, '').replace(/(egp|le|l\.e|ج\.م|جم|جنيه)\.?$/i, '');
    if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
    return Math.round(Number(s) * 100) / 100;
  }

  /** Statement table (header row first) → rows. Needs an order-number or phone column and a collected column. */
  function parseStatement(table) {
    const headers = (table[0] || []).map((h) => String(h || '').trim());
    const mapping = detectColumns(headers);
    const missing = [];
    if (mapping.order === undefined && mapping.phone === undefined) missing.push('order');
    if (mapping.collected === undefined) missing.push('collected');
    const result = { headers, mapping, rows: [], errors: [], missing };
    if (missing.length) return result;
    for (let r = 1; r < table.length; r++) {
      const cells = table[r] || [];
      const get = (f) => (mapping[f] === undefined ? '' : String(cells[mapping[f]] == null ? '' : cells[mapping[f]]).trim());
      const order = O.toLatinDigits(get('order')).replace(/^#/, '').trim();
      const phone = O.localPhone(get('phone'));
      if (!order && !phone) continue; // totals / blank lines
      const row = { line: r + 1, order, phone };
      let bad = false;
      for (const f of ['collected', 'shippingFee', 'codFee', 'returnFee']) {
        const v = parseAmount(get(f));
        if (v === null) { result.errors.push({ line: r + 1, field: f, value: get(f) }); bad = true; }
        row[f] = v || 0;
      }
      if (!bad) result.rows.push(row);
    }
    return result;
  }

  /**
   * Statement rows ↔ orders. Match by order number first, then by phone (only when that phone has
   * exactly one candidate order). status: matched | diff (amount differs) | settled (already settled)
   * | unmatched | blocked (cancelled / returned / not shipped). Each order is matched at most once.
   */
  function matchStatement(rows, orders) {
    const byNumber = new Map();
    const byPhone = new Map();
    for (const o of orders) {
      byNumber.set(O.orderNumber(o), o);
      const p = O.localPhone(o.phone);
      if (!/^01\d{9}$/.test(p)) continue;
      if (!byPhone.has(p)) byPhone.set(p, []);
      byPhone.get(p).push(o);
    }
    const used = new Set();
    return rows.map((row) => {
      let o = row.order ? byNumber.get(row.order) : null;
      let by = o ? 'order' : null;
      if (!o && row.phone) {
        const cands = (byPhone.get(row.phone) || []).filter((x) => !used.has(x.id) && !stateOf(x).settled && !stateOf(x).cancelled);
        if (cands.length === 1) { o = cands[0]; by = 'phone'; }
      }
      if (!o || used.has(o.id)) return { ...row, status: 'unmatched', order: null };
      used.add(o.id);
      const s = stateOf(o);
      const expected = O.codAmount(o);
      const base = { ...row, orderId: o.id, orderName: o.name, by, expected, diff: Math.round((row.collected - expected) * 100) / 100 };
      if (s.settled) return { ...base, status: 'settled' };
      if (s.cancelled || s.returned || !s.shipped) return { ...base, status: 'blocked', why: s.cancelled ? 'الأوردر ملغي' : s.returned ? 'متعلّم إنه مرتجع' : 'لسه ما اتشحنش' };
      return { ...base, status: Math.abs(base.diff) < 0.01 ? 'matched' : 'diff', needsDelivered: !s.delivered };
    });
  }

  // ─── Excel export rows ─────────────────────────────────────────────────────

  const inRange = (iso, from, to) => {
    if (!iso) return false;
    const d = String(iso).slice(0, 10);
    return (!from || d >= from) && (!to || d <= to);
  };
  const day = (iso) => (iso ? String(iso).slice(0, 10) : '');

  /** Returns in a date range (by return date), for the Excel export. */
  function returnsReport(orders, from, to) {
    const headers = ['الأوردر', 'التاريخ', 'العميل', 'الموبايل', 'المحافظة', 'المنطقة', 'السبب', 'تاريخ المرتجع', 'اتستلم', 'العربون المدفوع', 'القطع', 'رجع للمخزون'];
    const rows = orders
      .filter((o) => hasTag(o, TAGS.returned) && inRange(o.returnedAt || o.updatedAt, from, to))
      .sort((a, b) => String(a.returnedAt).localeCompare(String(b.returnedAt)))
      .map((o) => [
        o.name, day(o.createdAt), o.customerName, O.localPhone(o.phone), govOf(o), o.bhArea ? o.bhArea.trim() : o.city,
        REASON_LABEL[o.returnReason] || '', day(o.returnedAt), day(o.returnReceivedAt), O.depositAmount(o), O.pieceCount(o), o.restocked ? 'نعم' : '',
      ]);
    return { headers, rows };
  }

  /** COD the courier owes for the orders that were really settled (applyLifecycle returns their names). */
  function settledCod(orders, doneNames) {
    const done = new Set(doneNames || []);
    return orders.filter((o) => done.has(o.name)).reduce((sum, o) => sum + O.codAmount(o), 0);
  }

  /**
   * What a Black Horse statement means for the books (س6), from the lines picked to settle and the
   * orders Shopify really marked «اتحصّل» (doneNames, by name). Fees come from the statement's columns;
   * return fees from every line, returned orders included. The lines are the books fingerprint: each
   * settled order with what was collected and its fees, plus every line that only charged a return fee.
   * An all-returns statement (nothing can be picked) still gives its fees entry. null when nothing is
   * for the books: lines were picked but Shopify marked none of them, or the statement charged nothing.
   */
  function statementBooks(st, doneNames) {
    const n = (v) => Number(v) || 0;
    const r2 = (v) => Math.round(v * 100) / 100;
    const done = new Set(doneNames || []);
    const picked = st.matches.filter((m) => st.picked.has(m.line));
    // Only the orders really marked count (N8): a picked order Shopify refused is settled on a later
    // import, with its own share of the transfer, so this one must not carry it.
    const settled = picked.filter((m) => done.has(m.orderName));
    // Return fees of lines that settle no order are deducted from the transfer once, so they go with
    // the statement's first import only: no order of it settled yet, every «متطابق» one picked (a line
    // whose amount differs may wait to be checked, R4). A re-import (some orders already settled, or
    // a matched one left out) carries none of them again (M3).
    const anySettled = st.matches.some((m) => m.status === 'settled');
    const firstImport = !anySettled && st.matches.filter((m) => m.status === 'matched').every((m) => st.picked.has(m.line));
    const returnsOnly = firstImport ? st.matches.filter((m) => !st.picked.has(m.line) && n(m.returnFee)) : [];
    const sum = (rows, f) => r2(rows.reduce((s, m) => s + n(m[f]), 0));
    const fees = { shippingFees: sum(settled, 'shippingFee'), codFees: sum(settled, 'codFee'), returnFees: r2(sum(settled, 'returnFee') + sum(returnsOnly, 'returnFee')) };
    const lines = settled.map((m) => ({ orderId: m.orderId, collected: n(m.collected), fees: n(m.shippingFee) + n(m.codFee) + n(m.returnFee) }));
    for (const m of returnsOnly) lines.push({ orderId: m.orderId || `line:${m.orderName || m.line}`, collected: 0, fees: n(m.returnFee) });
    if (picked.length ? !settled.length : !(fees.returnFees > 0)) return null;
    const collected = sum(settled, 'collected');
    const received = st.feeColumns ? r2(collected - fees.shippingFees - fees.codFees - fees.returnFees) : collected;
    return {
      ...fees,
      feeColumns: !!st.feeColumns,
      expectedCod: sum(settled, 'expected'),
      received: Math.max(0, received),
      diffs: settled.filter((m) => Math.abs(m.diff || 0) >= 0.01).map((m) => ({ orderId: m.orderId, order: m.orderName, diff: m.diff })),
      lines,
      // Shown, never dropped silently: return fees a first import leaves out (a matched order unpicked).
      // Once an order of the statement is settled, its first import already carried them.
      skippedReturnFees: firstImport || anySettled ? 0 : sum(st.matches.filter((m) => !st.picked.has(m.line)), 'returnFee'),
    };
  }

  /** Settled orders in a date range (by settlement date), for the Excel export. */
  function settlementsReport(orders, from, to) {
    const headers = ['الأوردر', 'العميل', 'الموبايل', 'تاريخ التسليم', 'تاريخ التحصيل', 'رقم التحويل', 'الإجمالي', 'العربون', 'المحصّل'];
    const rows = orders
      .filter((o) => hasTag(o, TAGS.settled) && inRange(o.settledAt, from, to))
      .sort((a, b) => String(a.settledAt).localeCompare(String(b.settledAt)))
      .map((o) => [o.name, o.customerName, O.localPhone(o.phone), day(o.deliveredAt), day(o.settledAt), o.settlementRef || '', o.total, O.depositAmount(o), O.codAmount(o)]);
    return { headers, rows };
  }

  const api = {
    TAGS, ACTIONS, RETURN_REASONS, REASON_LABEL, REFUSAL_REASONS, METAFIELD_TYPES,
    hasTag, stateOf, blockReason, planAction, daysSince,
    returnsLists, refuserIndex, warningFor, returnStats, govOf,
    settlementSummary, parseCsv, detectColumns, parseAmount, parseStatement, matchStatement,
    returnsReport, settlementsReport, settledCod, statementBooks,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SatrLifecycle = api;
})(typeof window !== 'undefined' ? window : globalThis);
