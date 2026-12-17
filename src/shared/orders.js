/* Order helpers shared by main, renderer and tests: status, money, WhatsApp text, labels. */
(function (root) {
  'use strict';

  const STATUS = {
    awaiting: 'بانتظار العربون',
    deposit: 'تم دفع العربون',
    shipped: 'تم الشحن',
    delivered: 'اتسلّم',
    returned: 'مرتجع',
    cancelled: 'ملغي',
  };

  /** ٠١٢٣ (Arabic) and ۰۱۲۳ (Persian) → 0123; Arabic decimal comma → "." */
  function toLatinDigits(v) {
    return String(v == null ? '' : v)
      .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
      .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
      .replace(/٫/g, '.')
      .replace(/٬/g, '');
  }

  const num = (v) => {
    const n = parseFloat(toLatinDigits(v));
    return Number.isFinite(n) ? n : 0;
  };
  const round2 = (n) => Math.round(n * 100) / 100;
  const hasTag = (o, t) => (o.tags || []).some((x) => x.toLowerCase() === t);

  /** deposit-<amount> tag (a correction replaces it; if several are left, the largest wins). */
  function depositAmount(o) {
    let max = 0;
    for (const t of o.tags || []) {
      const m = /^deposit-(\d+(?:\.\d+)?)$/i.exec(String(t).trim());
      if (m) max = Math.max(max, parseFloat(m[1]));
    }
    return max;
  }

  const isFullyPaid = (o) => o.financialStatus === 'PAID';

  function orderStatus(o) {
    if (o.cancelledAt) return 'cancelled';
    // after shipping: returned / delivered (see lifecycle.js; tags are only ever added)
    if (hasTag(o, 'returned')) return 'returned';
    if (hasTag(o, 'delivered')) return 'delivered';
    if (hasTag(o, 'shipped')) return 'shipped';
    if (depositAmount(o) > 0 || isFullyPaid(o)) return 'deposit';
    return 'awaiting';
  }

  /**
   * Why an order can't be marked «اتشحن» from the list (Arabic interface text), or null when it can:
   * only orders exported to Black Horse that haven't moved on since.
   */
  function shipBlockReason(o) {
    const st = orderStatus(o);
    if (st === 'cancelled') return 'الأوردر ملغي';
    if (st === 'returned') return 'متعلّم إنه مرتجع';
    if (st === 'delivered') return 'متعلّم إنه اتسلّم';
    if (st === 'shipped') return 'متعلّم إنه اتشحن قبل كده';
    if (!hasTag(o, 'bh-exported')) return 'لسه ما اتصدّرش لبلاك هورس';
    return null;
  }
  /** Exported to Black Horse but never marked shipped. */
  const awaitingShip = (o) => !shipBlockReason(o);

  const pieceCount = (o) => (o.items || []).reduce((s, i) => s + num(i.quantity), 0);
  const expectedDeposit = (o, perPiece) => num(perPiece) * pieceCount(o);

  /**
   * Amount the courier collects: what Shopify still has unpaid minus the deposit (0 if paid in full
   * online). Uses Shopify's outstanding amount, so a partly paid or partly refunded online order is
   * not charged the whole total again; orders cached before that field existed fall back to the total.
   */
  function codAmount(o) {
    if (isFullyPaid(o)) return 0;
    const unpaid = o.outstanding != null && Number.isFinite(Number(o.outstanding)) ? num(o.outstanding) : num(o.total);
    return Math.max(0, round2(unpaid - depositAmount(o)));
  }

  /**
   * Deposit math used by the message-order form and the WhatsApp text.
   * required = perPiece × pieces; cod = what the courier collects now (total − paid);
   * codAfter = what it will collect once the rest of the deposit is paid.
   */
  function depositSummary(total, pieces, perPiece, paid) {
    const t = Math.max(0, num(total));
    const required = num(perPiece) * num(pieces);
    const p = Math.max(0, num(paid));
    const remaining = Math.max(0, round2(required - p));
    return {
      required,
      paid: p,
      remaining,
      cod: Math.max(0, round2(t - p)),
      codAfter: Math.max(0, round2(t - Math.max(p, required))),
    };
  }

  const itemLine = (i) => `${i.title}${i.variantTitle ? ' - ' + i.variantTitle : ''}`;
  const itemsSummary = (o) =>
    (o.items || []).map((i) => `${itemLine(i)}${num(i.quantity) > 1 ? ' × ' + i.quantity : ''}`).join(' + ');

  const orderNumber = (o) => String(o.name || '').replace(/^#/, '').trim();

  function fullAddress(o) {
    return [o.address1, o.address2].filter(Boolean).join('، ');
  }

  /** 01xxxxxxxxx (what Black Horse and the label expect). */
  function localPhone(phone) {
    let d = toLatinDigits(phone).replace(/\D/g, '');
    if (d.startsWith('0020')) d = d.slice(4);
    // +20 1xxxxxxxxx (12 digits) and +20 01xxxxxxxxx (13 digits: customer kept the leading 0)
    else if (d.startsWith('20') && (d.length === 12 || (d.length === 13 && d[2] === '0'))) d = d.slice(2);
    if (d.length === 10 && d.startsWith('1')) d = '0' + d;
    return d;
  }

  /** 201xxxxxxxxx for wa.me links. */
  function intlPhone(phone) {
    const l = localPhone(phone);
    if (/^01\d{9}$/.test(l)) return '2' + l;
    return l.replace(/^0+/, '');
  }

  const money = (n) => {
    const v = round2(num(n));
    return (Number.isInteger(v) ? String(v) : v.toFixed(2)) + ' جنيه';
  };

  function whatsappMessage(o, settings) {
    const pieces = pieceCount(o);
    const perPiece = num(settings.depositPerPiece || 200);
    const d = depositSummary(o.total, pieces, perPiece, isFullyPaid(o) ? o.total : depositAmount(o));
    const pay = `عن طريق فودافون كاش / إنستاباي على الرقم: ${settings.paymentNumber || '01011628139'}`;
    let depositLines;
    if (d.paid > 0 && d.remaining === 0) {
      depositLines = [`✅ استلمنا العربون ${money(d.paid)}، شكراً ليك 🤍`, `الباقي ${money(d.cod)} يُدفع عند الاستلام.`];
    } else if (d.paid > 0) {
      depositLines = [
        `✅ استلمنا ${money(d.paid)} من العربون، والعربون المطلوب ${money(d.required)} (${perPiece} × ${pieces} ${pieces === 1 ? 'قطعة' : 'قطع'})`,
        `برجاء تحويل باقي العربون ${money(d.remaining)} خلال 24 ساعة`,
        pay,
        'وبرجاء إرسال سكرين شوت التحويل هنا 📸',
        `الباقي ${money(d.codAfter)} يُدفع عند الاستلام.`,
      ];
    } else {
      depositLines = [
        `✅ لتأكيد الطلب برجاء تحويل العربون ${money(d.required)} (${perPiece} × ${pieces} ${pieces === 1 ? 'قطعة' : 'قطع'}) خلال 24 ساعة`,
        pay,
        'وبرجاء إرسال سكرين شوت التحويل هنا 📸',
        `الباقي ${money(d.codAfter)} يُدفع عند الاستلام.`,
      ];
    }
    const items = (o.items || []).map((i) => `• ${itemLine(i)} × ${i.quantity}`).join('\n');
    const addr = [fullAddress(o), o.city, o.province].filter(Boolean).join('، ');
    const name = (o.customerName || '').split(' ')[0];
    return [
      `أهلاً ${name} 🌸`,
      `شكراً لاختيارك ${settings.senderName || 'ستر'} 🤍`,
      `تم تسجيل طلبك رقم ${o.name}`,
      '',
      '🛍️ تفاصيل الطلب:',
      items,
      '',
      `💰 الإجمالي: ${money(o.total)}`,
      `📍 العنوان: ${addr}`,
      '',
      ...depositLines,
      '',
      '📌 سياسة ستر:',
      '• مدة التصنيع من 7 إلى 15 يوم عمل',
      '• لا يتم الشحن بدون عربون',
      '• المعاينة أمام المندوب والاستبدال فقط',
      '• عيوب الصناعة تُستبدل بدون مصاريف شحن',
      '• العربون غير مسترد في حالة الإلغاء أو رفض الاستلام',
    ].join('\n');
  }

  function whatsappUrl(o, settings) {
    return `https://wa.me/${intlPhone(o.phone)}?text=${encodeURIComponent(whatsappMessage(o, settings))}`;
  }

  // ---- Code 39 (n = narrow, w = wide; bar, space, bar, ... 9 elements) ----
  const CODE39 = {
    0: 'nnnwwnwnn', 1: 'wnnwnnnnw', 2: 'nnwwnnnnw', 3: 'wnwwnnnnn', 4: 'nnnwwnnnw',
    5: 'wnnwwnnnn', 6: 'nnwwwnnnn', 7: 'nnnwnnwnw', 8: 'wnnwnnwnn', 9: 'nnwwnnwnn',
    A: 'wnnnnwnnw', B: 'nnwnnwnnw', C: 'wnwnnwnnn', D: 'nnnnwwnnw', E: 'wnnnwwnnn',
    F: 'nnwnwwnnn', G: 'nnnnnwwnw', H: 'wnnnnwwnn', I: 'nnwnnwwnn', J: 'nnnnwwwnn',
    K: 'wnnnnnnww', L: 'nnwnnnnww', M: 'wnwnnnnwn', N: 'nnnnwnnww', O: 'wnnnwnnwn',
    P: 'nnwnwnnwn', Q: 'nnnnnnwww', R: 'wnnnnnwwn', S: 'nnwnnnwwn', T: 'nnnnwnwwn',
    U: 'wwnnnnnnw', V: 'nwwnnnnnw', W: 'wwwnnnnnn', X: 'nwnnwnnnw', Y: 'wwnnwnnnn',
    Z: 'nwwnwnnnn', '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '$': 'nwnwnwnnn',
    '/': 'nwnwnnnwn', '+': 'nwnnnwnwn', '%': 'nnnwnwnwn', '*': 'nwnnwnwnn',
  };

  /** Returns module string ("1" = bar, "0" = space) for *TEXT*, wide = 3 modules. */
  function code39Modules(text) {
    const data = '*' + String(text).toUpperCase().replace(/[^0-9A-Z\-. $/+%]/g, '') + '*';
    let out = '';
    for (let c = 0; c < data.length; c++) {
      const p = CODE39[data[c]];
      for (let i = 0; i < 9; i++) out += (i % 2 === 0 ? '1' : '0').repeat(p[i] === 'w' ? 3 : 1);
      if (c < data.length - 1) out += '0'; // inter-character gap
    }
    return out;
  }

  /** Barcode as HTML (flex row of divs) — prints crisp because colors are forced exact. */
  function code39Html(text, { module = 2, height = 60 } = {}) {
    const mods = code39Modules(text);
    let html = '';
    let i = 0;
    while (i < mods.length) {
      let j = i;
      while (j < mods.length && mods[j] === mods[i]) j++;
      const w = (j - i) * module;
      html += `<div style="width:${w}px;height:${height}px;background:${mods[i] === '1' ? '#000' : '#fff'}"></div>`;
      i = j;
    }
    return `<div class="barcode" dir="ltr" style="display:flex;padding:0 ${module * 10}px;background:#fff">${html}</div>`;
  }

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function labelPage(o, settings, dateStr) {
    const cod = o.codOverride != null ? num(o.codOverride) : codAmount(o);
    return `
<section class="label">
  <header>
    ${settings.logoDataUrl
      ? `<div class="brand"><img class="brandlogo" src="${esc(settings.logoDataUrl)}" alt="ستر HIJAB STORE"></div>`
      : '<div class="brand"><div class="ar">ستر</div><div class="en">HIJAB STORE</div></div>'}
    <div class="title">بوليصة شحن</div>
    <div class="ordno"><div class="n">${esc(o.name)}</div>${code39Html(orderNumber(o))}<div class="bn" dir="ltr">${esc(orderNumber(o))}</div></div>
  </header>
  <div class="cols">
    <div class="box recipient">
      <h3>المستلم</h3>
      <div class="row"><b>الاسم:</b> ${esc(o.customerName)}</div>
      <div class="row"><b>الموبايل:</b> <span dir="ltr">${esc(localPhone(o.phone))}</span></div>
      <div class="row"><b>العنوان:</b> ${esc(fullAddress(o))}</div>
      <div class="row"><b>المدينة:</b> ${esc([o.city, o.province].filter(Boolean).join(' - '))}</div>
      <div class="cod"><span>المبلغ المطلوب تحصيله</span><strong>${esc(money(cod))}</strong></div>
    </div>
    <div class="box sender">
      <h3>الراسل</h3>
      <div class="row"><b>${esc(settings.senderName || 'ستر')}</b> · <span dir="ltr">${esc(settings.whatsappNumber || '01128694391')}</span></div>
      <div class="row"><b>المحتوى:</b> ${esc(itemsSummary(o))}</div>
      <div class="row"><b>عدد القطع:</b> ${pieceCount(o)}</div>
      <div class="row"><b>التاريخ:</b> ${esc(dateStr)}</div>
    </div>
  </div>
  <footer>
    <h3>تعليمات للمندوب</h3>
    <ul><li>المعاينة قبل الدفع</li><li>الاستبدال فقط</li><li>الاتصال بالعميل قبل الوصول</li></ul>
  </footer>
</section>`;
  }

  const LABEL_CSS = `
@page { size: A4 landscape; margin: 10mm; }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; font-family: "Segoe UI", Tahoma, "Geeza Pro", Arial, sans-serif; color: #000; background: #eee; }
.toolbar { position: sticky; top: 0; background: #222; color: #fff; padding: 10px 16px; display: flex; gap: 12px; align-items: center; z-index: 5; }
.toolbar button { font-size: 16px; padding: 6px 18px; cursor: pointer; }
.label { width: 277mm; height: 190mm; margin: 10px auto; background: #fff; padding: 8mm; border: 2px solid #000; display: flex; flex-direction: column; gap: 6mm; page-break-after: always; break-after: page; overflow: hidden; }
.label:last-child { page-break-after: auto; break-after: auto; }
header { display: flex; align-items: center; justify-content: space-between; border-bottom: 3px solid #000; padding-bottom: 4mm; }
.brand .ar { font-size: 44px; font-weight: 800; line-height: 1; }
.brand .en { font-size: 16px; letter-spacing: 6px; font-weight: 700; }
.brandlogo { display: block; height: 30mm; width: auto; filter: brightness(0); }
.title { font-size: 34px; font-weight: 800; }
.ordno { text-align: center; }
.ordno .n { font-size: 26px; font-weight: 800; margin-bottom: 2mm; }
.ordno .bn { font-family: monospace; font-size: 14px; letter-spacing: 4px; }
.cols { display: flex; gap: 6mm; flex: 1; }
.box { border: 2px solid #000; padding: 5mm; flex: 1; font-size: 19px; }
.box.recipient { flex: 1.5; }
.box h3, footer h3 { margin: 0 0 3mm; font-size: 20px; border-bottom: 1px solid #000; padding-bottom: 2mm; }
.row { margin: 2.5mm 0; line-height: 1.5; }
.cod { margin-top: 5mm; background: #000; color: #fff; padding: 4mm 6mm; display: flex; justify-content: space-between; align-items: center; font-size: 22px; }
.cod strong { font-size: 34px; }
footer { border: 2px dashed #000; padding: 3mm 5mm; }
footer ul { margin: 0; padding: 0; list-style: none; display: flex; gap: 10mm; font-size: 20px; font-weight: 700; }
footer li::before { content: "◆ "; }
@media print { body { background: #fff; } .toolbar { display: none; } .label { margin: 0; border-width: 2px; } }`;

  function labelsDocument(orders, settings, dateStr) {
    return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>بوالص الشحن</title>
<style>${LABEL_CSS}</style></head><body>
<div class="toolbar"><button id="print">🖨️ طباعة</button><span>${orders.length} بوليصة — A4 بالعرض</span></div>
${orders.map((o) => labelPage(o, settings, dateStr)).join('\n')}
<script>document.getElementById('print').onclick = () => window.print();</script>
</body></html>`;
  }

  /**
   * Rows the Black Horse export must not include as they are.
   * rows: [{ id, name, area, phone?, value }], orders: Map id → order, areaSet: Set of exact AreasView entries.
   * Returns [{ id, name, issues: [..] }] — empty when everything is fine.
   */
  function exportProblems(rows, orders, areaSet) {
    const out = [];
    for (const r of rows) {
      const o = orders.get(r.id) || {};
      const issues = [];
      if (!r.area || !String(r.area).trim()) issues.push('المنطقة ناقصة');
      else if (areaSet && !areaSet.has(r.area)) issues.push('المنطقة مش من قائمة بلاك هورس');
      if (!localPhone(r.phone || o.phone)) issues.push('الموبايل ناقص');
      const v = Number(toLatinDigits(r.value));
      if (r.value === '' || r.value == null || !Number.isFinite(v) || v < 0) issues.push('قيمة الشحنة غلط');
      if (issues.length) out.push({ id: r.id, name: r.name || o.name || r.id, issues });
    }
    return out;
  }

  /** YYYY-MM of an ISO time in Cairo ('' if it isn't a date). */
  function cairoMonth(iso) {
    const d = new Date(iso || '');
    if (isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit' }).format(d);
  }

  /**
   * Orders that stop a month from being closed: an «منتج من غير تكلفة» review (key order:<id>:cost)
   * for an order delivered in that month or earlier, or whose delivery date isn't known here.
   * reviews: [{ key, order, orderId }], ordersById: Map id → order, month: 'YYYY-MM'. Returns names.
   */
  function closeBlockers(reviews, ordersById, month) {
    const out = [];
    for (const r of reviews || []) {
      if (!/:cost$/.test(String(r.key || ''))) continue;
      const o = ordersById && ordersById.get ? ordersById.get(r.orderId) : null;
      const m = cairoMonth(o && o.deliveredAt);
      if (!m || m <= month) out.push(r.order || (o && o.name) || String(r.orderId || ''));
    }
    return [...new Set(out)];
  }

  /** Days between two YYYY-MM-DD days, or null when either isn't a day. */
  function daysBetween(from, to) {
    const ms = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? Date.parse(d + 'T00:00:00Z') : NaN);
    const n = Math.round((ms(to) - ms(from)) / 86400000);
    return Number.isFinite(n) ? n : null;
  }

  const BACKUP_MAX_DAYS = 2;
  /**
   * The accounting backup warning: null when there's nothing to say, otherwise { days } (null: no
   * backup was ever made). status: the accounting status; today: YYYY-MM-DD on this device, like
   * lastBackup.
   */
  function staleBackup(status, today) {
    if (!status || !status.configured) return null;
    if (!status.lastBackup) return status.signedIn ? { days: null } : null;
    const days = daysBetween(status.lastBackup, today);
    return days != null && days > BACKUP_MAX_DAYS ? { days } : null;
  }

  const api = {
    staleBackup, STATUS, exportProblems, closeBlockers, cairoMonth, depositSummary, toLatinDigits, depositAmount, orderStatus, shipBlockReason, awaitingShip, pieceCount, expectedDeposit, codAmount, itemsSummary, itemLine,
    orderNumber, fullAddress, localPhone, intlPhone, money, whatsappMessage, whatsappUrl,
    code39Modules, code39Html, labelsDocument, isFullyPaid, CODE39,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SatrOrders = api;
})(typeof window !== 'undefined' ? window : globalThis);
