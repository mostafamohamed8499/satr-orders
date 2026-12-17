/* Satr Orders — «الحسابات»: wallets and the «محتاج مراجعة» list, expenses, suppliers, product costs,
 * partners, Meta ads, reports, entries, and opening balances / month locking.
 * Every number comes from the main process (src/main/books.js); nothing is computed here.
 * Loaded before app.js; uses its globals ($, $$, t, api, busy, toast, esc, uiMoney, S, state) and
 * returns.js's askModal / todayIso only from functions that run after app.js has loaded. */
'use strict';

const bk = (method, ...args) => api('books', method, ...args);
const bkState = { tab: 'summary', accounts: null, meta: null, report: null };

const WALLETS = ['vodafone_cash', 'bank', 'cash'];
const WALLET_LABEL = { cash: 'الخزينة (كاش)', vodafone_cash: 'فودافون كاش', bank: 'البنك', card_payable: 'بطاقة الائتمان' };
const CATEGORY_LABEL = {
  ads: 'إعلانات', materials: 'قماش وخامات', tailoring: 'خياطة / ورشة', packaging: 'تغليف', shipping: 'شحن',
  salaries: 'مرتبات', rent: 'إيجار', other: 'مصروفات تانية',
};
const SOURCE_TEXT = {
  order_deposit: 'عربون', order_paid: 'دفع كامل', order_delivered: 'تسليم', order_cogs: 'تكلفة البضاعة', order_forfeit: 'عربون محتجز',
  order_refund: 'رجوع عربون', deposit_move: 'نقل عربون', opening_deposit: 'عربون افتتاحي', opening_balance: 'أرصدة افتتاحية',
  settlement: 'تحويل بلاك هورس', settlement_fees: 'مصاريف بلاك هورس', courier_payment: 'دفع لبلاك هورس', expense: 'مصروف',
  recurring_expense: 'مصروف متكرر', supplier_purchase: 'شراء من مورد', supplier_payment: 'دفع لمورد', transfer: 'تحويل بين المحافظ',
  card_payment: 'سداد البطاقة', meta_ads: 'إعلانات Meta', partner_capital: 'رأس مال', partner_drawing: 'مسحوبات', profit_share: 'توزيع ربح',
  stock_count: 'جرد', manual: 'قيد يدوي', reversal: 'عكس قيد',
};
const META_STATUS = { new: 'جديد', same: 'زي ما هو', changed: 'اتغيّر', closed: 'الشهر مقفول', before_start: 'قبل بداية الدفاتر', future: 'تاريخ لسه ماجاش' };
const REPORTS = [
  ['pl', 'الأرباح والخسائر بالشهر'], ['income', 'الأرباح والخسائر'], ['bs', 'الميزانية'], ['cash', 'التدفق النقدي'],
  ['tb', 'ميزان المراجعة'], ['gl', 'دفتر الأستاذ'], ['products', 'الربح لكل منتج'], ['ads', 'الإعلانات مقابل المبيعات'],
];
/** Automatic order entries: reversing one asks what happens next (ACCOUNTING_RULES §4). */
const ORDER_AUTO_TYPES = new Set(['order_deposit', 'order_paid', 'order_delivered', 'order_cogs', 'order_forfeit']);
const REFUND_REASONS = new Set(['أوردر مدفوع كله واترفض', 'أوردر مدفوع كله واتلغى']);

const num = (v) => Number(v) || 0;
const amt = (v) => esc(uiMoney(num(v)));
const latin = (v) => S.toLatinDigits(String(v == null ? '' : v)).trim();
const monthStart = () => todayIso().slice(0, 8) + '01';
const walletOptions = (sel, withCard = false) =>
  [...WALLETS, ...(withCard ? ['card_payable'] : [])].map((w) => `<option value="${w}" ${sel === w ? 'selected' : ''}>${esc(t(WALLET_LABEL[w]))}</option>`).join('');
const field = (label, inner) => `<label>${esc(t(label))}${inner}</label>`;
const amountInput = (id, value = '') => `<input id="${id}" type="text" inputmode="decimal" autocomplete="off" data-num value="${esc(value)}" />`;
const dateInput = (id, value = todayIso()) => `<input id="${id}" type="date" value="${esc(value)}" max="${todayIso()}" />`;

/** Read a positive amount from a modal field (Arabic digits accepted). */
function readAmount(b, id, { allowZero = false } = {}) {
  const v = latin($('#' + id, b).value).replace(/[٬,\s]/g, '');
  if (!/^\d+(\.\d{1,4})?$/.test(v) || (!allowZero && !(Number(v) > 0))) throw new Error('المبلغ لازم يكون أكبر من صفر');
  return v;
}
function readDay(b, id) {
  const v = $('#' + id, b).value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('التاريخ غلط');
  return v;
}

// ---------------- used by the settlement screens (returns.js) ----------------
const booksOn = () => !!(acctState.status && acctState.status.signedIn);
/** After Shopify marked orders settled: the transfer and the fees in the books (never blocks the settlement). */
async function bkSettle(p) {
  try {
    const r = await bk('settle', p);
    if (r.duplicate) return bkDuplicateSettlement(r.duplicate);
    if (r.queued) toast(t('التحصيل اتسجّل على Shopify. الحسابات مش متاحة دلوقتي، فالقيد اتحفظ على الجهاز وهيتبعت لوحده لما الاتصال يرجع.'), 'ok');
    else if (r.entries) toast(t('اتسجّل في الحسابات ✓'), 'ok');
  } catch (e) {
    toast(t('التحصيل اتسجّل على Shopify، بس الحسابات: {error}', { error: e.message }), 'err');
  }
}

/** The exact same statement was recorded before (س6): say so, with a link to its entry. Never a ✓. */
async function bkDuplicateSettlement(d) {
  const msg = d.entryNo
    ? t('الكشف ده اتسجّل قبل كده بتاريخ {day} (قيد رقم {no})، فمتسجّلش تاني.', { day: d.day, no: d.entryNo })
    : t('الكشف ده اتسجّل قبل كده بتاريخ {day} ولسه مستني يتبعت، فمتسجّلش تاني.', { day: d.day });
  if (!d.entryId) return toast(msg, 'err');
  const open = await askModal({ title: t('الكشف ده اتسجّل قبل كده'), html: `<p>${esc(msg)}</p>`, okText: t('افتح القيد') });
  if (open !== null) bkOpenEntry(d.entryId);
}

/** «القيود» with one entry opened (lines shown, scrolled into view). */
function bkOpenEntry(entryId) {
  bkState.tab = 'entries';
  bkState.focusEntry = String(entryId);
  showView('books');
}

// ---------------- shell ----------------
function renderBooks() {
  if (!$('#view-books').classList.contains('active')) return;
  renderBackupWarn();
  $$('#bkTabs [data-bktab]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.bktab === bkState.tab)));
  const st = acctState.status;
  const body = $('#bkBody');
  if (!st || !st.signedIn) {
    body.innerHTML = `<div class="card bk-empty"><h3>${esc(t('الحسابات مش متوصّلة'))}</h3><p class="hint">${esc(t('سجّل دخول الحسابات من الإعدادات ← الحسابات الأول.'))}</p>
      <div class="actions"><button class="primary" id="bkGoSettings">${esc(t('روح للإعدادات'))}</button></div></div>`;
    $('#bkGoSettings').onclick = () => showView('settings');
    return;
  }
  const fn = BK_TABS[bkState.tab] || BK_TABS.summary;
  body.innerHTML = `<div class="bk-loading muted">${esc(t('جاري التحميل…'))}</div>`;
  fn(body).catch((e) => { body.innerHTML = `<div class="card"><p class="acct-msg">${esc(e.message)}</p></div>`; });
}

async function bkAccounts(force = false) {
  if (!bkState.accounts || force) bkState.accounts = await bk('listAccounts');
  return bkState.accounts;
}
const accountName = (a) => (I.isEn() ? a.name_en || a.name_ar : a.name_ar);

/** Run an action, toast the result, re-render the tab. */
async function bkDo(btn, fn, okMsg) {
  await busy(btn, async () => {
    const r = await fn();
    if (r === null) return;
    toast(r && r.queued ? t('اتحفظ على الجهاز وهيتبعت لما النت يرجع') : okMsg || t('اتسجّل ✓'), 'ok');
    renderBooks();
  });
}

// ---------------- summary: wallets + «محتاج مراجعة» ----------------
async function bkSummary(body) {
  const o = await bk('overview');
  const card = (label, value, hint = '', cls = '') => `<div class="statcard ${cls}"><div class="muted">${esc(t(label))}</div><div class="big num">${amt(value)}</div>${hint ? `<div class="muted">${esc(hint)}</div>` : ''}</div>`;
  const reviews = o.reviews || [];
  const last = o.lastRun && !o.lastRun.blocked ? t('آخر ترحيل: {n} قيد من {orders} أوردر', { n: o.lastRun.queued || 0, orders: o.lastRun.orders || 0 }) : '';
  body.innerHTML = `
    ${o.autoBlocker ? `<div class="card bk-warn"><b>${esc(t(o.autoBlocker))}</b> <button class="small" id="bkGoSetup">${esc(t('البداية والقفل'))}</button></div>` : ''}
    <div class="bk-cards">
      ${card(WALLET_LABEL.cash, o.wallets.cash)}
      ${card(WALLET_LABEL.vodafone_cash, o.wallets.vodafone_cash)}
      ${card(WALLET_LABEL.bank, o.wallets.bank)}
      ${card('عند بلاك هورس', o.courier, t('تحصيل لسه ما اتحوّلش'), 'owe')}
      ${card('على البطاقة', o.card, t('إعلانات لسه ما اتسدّتش'))}
      ${card('عرابين ومدفوعات مقدمة', o.deposits, t('فلوس عملاء لأوردرات لسه ما اتسلّمتش'))}
      ${card('المخزون', o.inventory)}
    </div>
    <div class="actions bk-actions">
      <button class="primary" id="bkPost">${esc(t('رحّل الأوردرات دلوقتي'))}</button>
      <button id="bkTransfer">${esc(t('تحويل بين المحافظ'))}</button>
      <button id="bkCourierPay">${esc(t('دفع لبلاك هورس'))}</button>
      <button id="bkCardPay">${esc(t('سداد البطاقة'))}</button>
      <button id="bkRefund">${esc(t('رجّعت عربون'))}</button>
      <span class="muted">${esc(last)}</span>
    </div>
    <div class="card">
      <h3>${esc(t('محتاج مراجعة'))} <span class="badge small">${reviews.length}</span></h3>
      ${reviews.length ? `<div class="tablewrap bk-table"><table class="orders"><thead><tr><th>${esc(t('السبب'))}</th><th>${esc(t('الأوردر'))}</th><th>${esc(t('تفاصيل'))}</th><th></th></tr></thead><tbody>
        ${reviews.map((r) => `<tr data-key="${esc(r.key)}">
          <td>${esc(t(r.reason))}</td>
          <td>${r.order ? `<span class="ordname">${esc(r.order)}</span>` : '—'}</td>
          <td class="muted">${esc([r.day, r.gateway, r.amount != null ? uiMoney(num(r.amount)) : '', r.currency, r.error, r.books != null ? (r.expected != null ? t('في الدفاتر {books}، المفروض {expected}', { books: uiMoney(num(r.books)), expected: uiMoney(num(r.expected)) }) : t('في الدفاتر {books}', { books: uiMoney(num(r.books)) })) : ''].filter(Boolean).join(' · '))}</td>
          <td class="bk-rowbtns">
            ${REFUND_REASONS.has(r.reason) ? `<button class="small" data-bkrefund="${esc(r.orderId || '')}">${esc(t('رجّعت العربون'))}</button>` : ''}
            ${r.reason === 'استبدال: انقل العربون للأوردر الجديد' ? `<button class="small" data-bkexchange="${esc(r.orderId || '')}">${esc(t('نقل العربون'))}</button>` : ''}
            ${r.reason === 'طريقة الدفع مش متربطة بمحفظة' ? `<button class="small" data-bkgo="setup">${esc(t('اربط طريقة الدفع'))}</button>` : ''}
            ${r.reason === 'منتج من غير تكلفة' ? `<button class="small" data-bkgo="costs">${esc(t('اكتب التكلفة'))}</button>` : ''}
            ${/:shopify_(unread|missing)$/.test(r.key) ? '' : `<button class="ghost small" data-bkdismiss="${esc(r.key)}">${esc(t('تجاهل'))}</button>`}
          </td></tr>`).join('')}
      </tbody></table></div>` : `<p class="muted">${esc(t('مفيش حاجة محتاجة مراجعة ✓'))}</p>`}
      ${o.shopifyCostError ? `<p class="hint">${esc(t('ستر مش قادر يقرأ التكلفة من Shopify (محتاج صلاحية read_products). اكتب التكلفة من «تكلفة المنتجات».'))}</p>` : ''}
    </div>`;
  if ($('#bkGoSetup')) $('#bkGoSetup').onclick = () => bkTab('setup');
  $('#bkPost').onclick = (e) => busy(e.target, async () => {
    const r = await api('booksPostNow');
    toast(r.blocked ? t(r.blocked) : t('اترحّل {n} قيد ✓', { n: r.queued || 0 }), r.blocked ? 'err' : 'ok');
    renderBooks();
  });
  $('#bkTransfer').onclick = (e) => bkTransfer(e.target);
  $('#bkCourierPay').onclick = (e) => bkWalletAmount(e.target, 'courierPayment', 'دفع لبلاك هورس', t('لما ستر بيدفع لبلاك هورس (مثلاً مصاريف مرتجعات أكتر من التحصيل).'));
  $('#bkCardPay').onclick = (e) => bkWalletAmount(e.target, 'cardPayment', 'سداد البطاقة', t('سداد بطاقة الائتمان اللي الإعلانات بتتخصم منها.'));
  $('#bkRefund').onclick = (e) => bkRefund(e.target, '');
  body.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.bkdismiss) busy(b, async () => { await bk('dismissReview', b.dataset.bkdismiss); renderBooks(); });
    if (b.dataset.bkrefund !== undefined) bkRefund(b, b.dataset.bkrefund);
    if (b.dataset.bkexchange !== undefined) bkExchange(b, b.dataset.bkexchange);
    if (b.dataset.bkgo) bkTab(b.dataset.bkgo);
  };
}

async function bkTransfer(btn) {
  const v = await askModal({
    title: t('تحويل بين المحافظ'),
    html: `<div class="row2">${field('من', `<select id="mFrom">${walletOptions('bank')}</select>`)}${field('إلى', `<select id="mTo">${walletOptions('cash')}</select>`)}</div>
      <div class="row2">${field('المبلغ', amountInput('mAmt'))}${field('رسوم التحويل', amountInput('mFee', '0'))}</div>${field('التاريخ', dateInput('mDay'))}`,
    read: (b) => ({ from: $('#mFrom', b).value, to: $('#mTo', b).value, amount: readAmount(b, 'mAmt'), fee: readAmount(b, 'mFee', { allowZero: true }), day: readDay(b, 'mDay') }),
  });
  if (v) await bkDo(btn, () => bk('action', 'transfer', v));
}

async function bkWalletAmount(btn, kind, title, hint) {
  const v = await askModal({
    title: t(title),
    html: `<p class="hint">${esc(hint)}</p><div class="row2">${field('من محفظة', `<select id="mW">${walletOptions('bank')}</select>`)}${field('المبلغ', amountInput('mAmt'))}</div>${field('التاريخ', dateInput('mDay'))}`,
    read: (b) => ({ wallet: $('#mW', b).value, amount: readAmount(b, 'mAmt'), day: readDay(b, 'mDay') }),
  });
  if (v) await bkDo(btn, () => bk('action', kind, v));
}

async function bkRefund(btn, orderId) {
  const v = await askModal({
    title: t('رجّعت العربون'),
    html: `<p class="hint">${esc(t('العربون كله بيرجع للعميلة من المحفظة اللي تختارها. لو كان اتحسب «عربون محتجز» بيتعكس الأول.'))}</p>
      <div class="row2">${field('رقم الأوردر', `<input id="mOrder" value="${esc(orderId)}" autocomplete="off" />`)}${field('رجع من', `<select id="mW">${walletOptions('vodafone_cash')}</select>`)}</div>${field('التاريخ', dateInput('mDay'))}`,
    read: (b) => {
      const id = latin($('#mOrder', b).value).replace(/^#/, '');
      if (!id) throw new Error('الأوردر مش موجود');
      return { orderId: id, wallet: $('#mW', b).value, day: readDay(b, 'mDay') };
    },
  });
  if (v) await bkDo(btn, () => bk('action', 'refund', v), t('اترجع العربون ✓'));
}

async function bkExchange(btn, orderId) {
  const v = await askModal({
    title: t('نقل العربون'),
    html: `<p class="hint">${esc(t('العربون اللي على الأوردر القديم بيتنقل للأوردر الجديد بتاع الاستبدال.'))}</p>
      <div class="row2">${field('من أوردر', `<input id="mFrom" value="${esc(orderId)}" />`)}${field('للأوردر الجديد', '<input id="mTo" autocomplete="off" />')}</div>${field('التاريخ', dateInput('mDay'))}`,
    read: (b) => ({ orderId: latin($('#mFrom', b).value).replace(/^#/, ''), toOrder: latin($('#mTo', b).value).replace(/^#/, ''), day: readDay(b, 'mDay') }),
  });
  if (v) await bkDo(btn, () => bk('action', 'exchange', v), t('اتنقل العربون ✓'));
}

// ---------------- expenses (+ recurring) ----------------
async function bkExpenses(body) {
  const rec = await bk('listRecurring');
  const cats = Object.keys(CATEGORY_LABEL).map((k) => `<option value="${k}">${esc(t(CATEGORY_LABEL[k]))}</option>`).join('');
  body.innerHTML = `
    <div class="form-grid bk-grid">
      <div class="card">
        <h3>${esc(t('مصروف جديد'))}</h3>
        <div class="row2">${field('النوع', `<select id="exCat">${cats}</select>`)}${field('المبلغ', amountInput('exAmt'))}</div>
        <div class="row2">${field('اتدفع من', `<select id="exFrom">${walletOptions('cash', true)}</select>`)}${field('التاريخ', dateInput('exDay'))}</div>
        ${field('ملاحظة', '<input id="exNote" autocomplete="off" />')}
        <label class="inline"><input type="checkbox" id="exAttach" /> ${esc(t('أرفق صورة الإيصال'))}</label>
        <p class="hint">${esc(t('القماش والخياطة بيدخلوا المخزون (تكلفة البضاعة بتطلع لما الأوردر يتسلّم). الشراء بالآجل من مورد يتسجّل من «الموردين».'))}</p>
        <div class="actions"><button class="primary" id="exSave">${esc(t('سجّل المصروف'))}</button></div>
      </div>
      <div class="card">
        <h3>${esc(t('مصروفات متكررة'))}</h3>
        <p class="hint">${esc(t('بتتسجّل لوحدها كل شهر في اليوم اللي تحدده.'))}</p>
        ${rec.length ? `<table class="lines">${rec.map((r) => `<tr class="${r.is_active ? '' : 'muted'}"><td>${esc(r.name)}</td><td>${esc(t(CATEGORY_LABEL[r.category] || r.category))}</td><td class="num">${amt(r.amount)}</td>
          <td class="muted">${esc(t('يوم {d}', { d: r.day_of_month }))} · ${esc(t(WALLET_LABEL[r.paid_from] || r.paid_from))}</td>
          <td>${r.is_active ? `<button class="ghost small" data-bkstop="${esc(r.id)}">${esc(t('وقّفه'))}</button>` : esc(t('واقف'))}</td></tr>`).join('')}</table>` : `<p class="muted">${esc(t('مفيش لسه'))}</p>`}
        <div class="actions"><button id="recAdd">${esc(t('مصروف متكرر جديد'))}</button></div>
      </div>
    </div>`;
  $('#exSave').onclick = (e) => bkDo(e.target, async () => {
    const amount = readAmount(body, 'exAmt');
    const p = { category: $('#exCat').value, amount, paidFrom: $('#exFrom').value, day: readDay(body, 'exDay'), note: $('#exNote').value.trim() || t(CATEGORY_LABEL[$('#exCat').value]) };
    return api('booksExpense', p, $('#exAttach').checked);
  }, t('اتسجّل المصروف ✓'));
  $('#recAdd').onclick = async (e) => {
    const v = await askModal({
      title: t('مصروف متكرر جديد'),
      html: `${field('الاسم', '<input id="mName" autocomplete="off" />')}<div class="row2">${field('النوع', `<select id="mCat">${cats}</select>`)}${field('المبلغ', amountInput('mAmt'))}</div>
        <div class="row2">${field('اتدفع من', `<select id="mFrom">${walletOptions('bank', true)}</select>`)}${field('يوم في الشهر (1–28)', amountInput('mDayN', '1'))}</div>${field('يبدأ من شهر', `<input id="mStart" type="month" value="${todayIso().slice(0, 7)}" />`)}`,
      read: (b) => {
        const name = $('#mName', b).value.trim();
        if (!name) throw new Error('اكتب اسم المصروف');
        return { name, category: $('#mCat', b).value, amount: readAmount(b, 'mAmt'), paidFrom: $('#mFrom', b).value, dayOfMonth: Number(latin($('#mDayN', b).value)) || 1, startMonth: $('#mStart', b).value };
      },
    });
    if (v) await bkDo(e.target, () => bk('saveRecurring', v));
  };
  body.onclick = (e) => {
    const b = e.target.closest('[data-bkstop]');
    if (b && confirm(t('توقف المصروف ده؟'))) bkDo(b, () => bk('stopRecurring', b.dataset.bkstop));
  };
}

// ---------------- suppliers ----------------
async function bkSuppliers(body) {
  const o = await bk('overview');
  body.innerHTML = `
    <div class="actions bk-actions"><button class="primary" id="supAdd">${esc(t('مورد جديد'))}</button></div>
    <div class="tablewrap bk-table"><table class="orders"><thead><tr><th>${esc(t('المورد'))}</th><th>${esc(t('عليك له'))}</th><th></th></tr></thead><tbody>
      ${o.suppliers.map((s) => `<tr><td><b>${esc(s.name)}</b></td><td class="num"><b>${amt(s.balance)}</b></td>
        <td class="bk-rowbtns"><button class="small" data-bkbuy="${esc(s.account_id)}">${esc(t('شراء بالآجل'))}</button><button class="small" data-bkpay="${esc(s.account_id)}">${esc(t('دفعت له'))}</button></td></tr>`).join('')}
    </tbody></table>${o.suppliers.length ? '' : `<div class="empty">${esc(t('مفيش موردين لسه'))}</div>`}</div>`;
  $('#supAdd').onclick = async (e) => {
    const v = await askModal({ title: t('مورد جديد'), html: field('الاسم', '<input id="mName" autocomplete="off" />'), read: (b) => { const n = $('#mName', b).value.trim(); if (!n) throw new Error('اكتب الاسم'); return n; } });
    if (v) await bkDo(e.target, () => bk('createSupplier', v));
  };
  body.onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.bkbuy) {
      const cats = ['materials', 'tailoring', 'packaging', 'other'].map((k) => `<option value="${k}">${esc(t(CATEGORY_LABEL[k]))}</option>`).join('');
      const v = await askModal({
        title: t('شراء بالآجل'),
        html: `<div class="row2">${field('النوع', `<select id="mCat">${cats}</select>`)}${field('المبلغ', amountInput('mAmt'))}</div>${field('التاريخ', dateInput('mDay'))}${field('ملاحظة', '<input id="mNote" />')}`,
        read: (m) => ({ accountId: b.dataset.bkbuy, category: $('#mCat', m).value, amount: readAmount(m, 'mAmt'), day: readDay(m, 'mDay'), note: $('#mNote', m).value.trim() }),
      });
      if (v) await bkDo(b, () => bk('action', 'supplierPurchase', v));
    }
    if (b.dataset.bkpay) {
      const v = await askModal({
        title: t('دفعت له'),
        html: `<div class="row2">${field('من محفظة', `<select id="mW">${walletOptions('cash')}</select>`)}${field('المبلغ', amountInput('mAmt'))}</div>${field('التاريخ', dateInput('mDay'))}`,
        read: (m) => ({ accountId: b.dataset.bkpay, wallet: $('#mW', m).value, amount: readAmount(m, 'mAmt'), day: readDay(m, 'mDay') }),
      });
      if (v) await bkDo(b, () => bk('action', 'supplierPayment', v));
    }
  };
}

// ---------------- product costs ----------------
async function bkCosts(body) {
  const r = await bk('productList');
  body.innerHTML = `
    <p class="hint bk-pad">${esc(t('تكلفة Shopify (حقل Cost per item) بتتاخد الأول. لو مش موجودة اكتبها هنا، وبتتحفظ لما تسيب الخانة.'))}</p>
    ${r.shopifyError ? `<p class="hint bk-pad">${esc(t('ستر مش قادر يقرأ التكلفة من Shopify (محتاج صلاحية read_products). اكتب التكلفة من «تكلفة المنتجات».'))}</p>` : ''}
    <div class="tablewrap bk-table"><table class="orders"><thead><tr><th>${esc(t('المنتج'))}</th><th>SKU</th><th>${esc(t('اتباع'))}</th><th>${esc(t('تكلفة Shopify'))}</th><th>${esc(t('التكلفة في ستر'))}</th></tr></thead><tbody>
      ${r.products.map((p) => `<tr class="${p.shopifyCost == null && p.satrCost == null ? 'bk-missing' : ''}"><td>${esc(p.title)}</td><td class="muted" dir="ltr">${esc(p.sku)}</td><td class="num">${p.sold}</td>
        <td class="num">${p.shopifyCost != null ? amt(p.shopifyCost) : '—'}</td>
        <td><input class="bk-cost" type="text" inputmode="decimal" data-num data-ref="${esc(p.ref)}" data-title="${esc(p.title)}" value="${esc(p.satrCost || '')}" placeholder="${p.shopifyCost != null ? esc(t('مش لازم')) : '0'}" /></td></tr>`).join('')}
    </tbody></table>${r.products.length ? '' : `<div class="empty">${esc(t('مفيش منتجات في الأوردرات اللي اتزامنت'))}</div>`}</div>`;
  body.onchange = async (e) => {
    const inp = e.target.closest('.bk-cost');
    if (!inp) return;
    try {
      const v = latin(inp.value);
      if (v && !/^\d+(\.\d{1,4})?$/.test(v)) throw new Error(t('المبلغ غلط'));
      await bk('saveCost', inp.dataset.ref, inp.dataset.title, v);
      inp.closest('tr').classList.toggle('bk-missing', !v && inp.closest('tr').children[3].textContent === '—');
      toast(t('اتحفظت التكلفة ✓'), 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };
}

// ---------------- partners ----------------
async function bkPartners(body) {
  const o = await bk('overview');
  const total = o.partners.filter((p) => p.is_active).reduce((s, p) => s + num(p.share), 0);
  body.innerHTML = `
    <div class="actions bk-actions"><button class="primary" id="ptAdd">${esc(t('شريك جديد'))}</button><button id="ptShare">${esc(t('توزيع ربح السنة'))}</button>
      ${o.partners.length && Math.abs(total - 100) > 0.001 ? `<span class="acct-msg">${esc(t('مجموع النسب {n}% — لازم 100%', { n: total }))}</span>` : ''}</div>
    <div class="tablewrap bk-table"><table class="orders"><thead><tr><th>${esc(t('الشريك'))}</th><th>${esc(t('النسبة %'))}</th><th>${esc(t('رأس المال'))}</th><th>${esc(t('المسحوبات'))}</th><th></th></tr></thead><tbody>
      ${o.partners.map((p) => `<tr><td><b>${esc(p.name)}</b></td>
        <td><input class="bk-share" type="text" inputmode="decimal" data-num data-id="${esc(p.id)}" value="${esc(String(num(p.share)))}" /></td>
        <td class="num">${amt(p.capital)}</td><td class="num">${amt(p.drawings)}</td>
        <td class="bk-rowbtns"><button class="small" data-bkcap="${esc(p.capital_account_id)}">${esc(t('حطّ فلوس'))}</button><button class="small" data-bkdraw="${esc(p.drawings_account_id)}">${esc(t('سحب'))}</button></td></tr>`).join('')}
    </tbody></table>${o.partners.length ? '' : `<div class="empty">${esc(t('مفيش شركاء لسه'))}</div>`}</div>`;
  $('#ptAdd').onclick = async (e) => {
    const v = await askModal({
      title: t('شريك جديد'),
      html: `<div class="row2">${field('الاسم', '<input id="mName" autocomplete="off" />')}${field('النسبة %', amountInput('mShare', '0'))}</div>`,
      read: (b) => { const n = $('#mName', b).value.trim(); if (!n) throw new Error('اكتب الاسم'); return { name: n, share: Number(latin($('#mShare', b).value)) || 0 }; },
    });
    if (v) await bkDo(e.target, () => bk('createPartner', v.name, v.share));
  };
  $('#ptShare').onclick = async (e) => {
    const year = new Date().getFullYear() - 1;
    const v = await askModal({
      title: t('توزيع ربح السنة'),
      html: `<p class="hint">${esc(t('الربح بيتوزّع على رأس مال الشركاء حسب نسبهم. شوف صافي الربح من التقارير الأول.'))}</p>
        <div class="row2">${field('السنة', amountInput('mYear', String(year)))}${field('الربح اللي هيتوزّع', amountInput('mProfit'))}</div>${field('التاريخ', dateInput('mDay', `${year}-12-31`))}`,
      read: (b) => ({ year: Number(latin($('#mYear', b).value)), profit: readAmount(b, 'mProfit'), day: readDay(b, 'mDay') }),
    });
    if (v) await bkDo(e.target, () => bk('action', 'profitShare', v));
  };
  body.onchange = async (e) => {
    const inp = e.target.closest('.bk-share');
    if (!inp) return;
    try { await bk('setPartnerShare', inp.dataset.id, Number(latin(inp.value))); toast(t('اتحفظت ✓'), 'ok'); renderBooks(); } catch (err) { toast(err.message, 'err'); }
  };
  body.onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b || !(b.dataset.bkcap || b.dataset.bkdraw)) return;
    const capital = !!b.dataset.bkcap;
    const v = await askModal({
      title: capital ? t('حطّ فلوس') : t('سحب'),
      html: `<div class="row2">${field(capital ? 'في محفظة' : 'من محفظة', `<select id="mW">${walletOptions('cash')}</select>`)}${field('المبلغ', amountInput('mAmt'))}</div>${field('التاريخ', dateInput('mDay'))}`,
      read: (m) => ({ partnerKind: capital ? 'capital' : 'drawing', accountId: b.dataset.bkcap || b.dataset.bkdraw, wallet: $('#mW', m).value, amount: readAmount(m, 'mAmt'), day: readDay(m, 'mDay') }),
    });
    if (v) await bkDo(b, () => bk('action', 'partner', v));
  };
}

// ---------------- Meta ads ----------------
async function bkMeta(body) {
  const r = bkState.meta;
  body.innerHTML = `
    <div class="card bk-pad-card">
      <h3>${esc(t('إعلانات Meta'))}</h3>
      <p class="hint">${esc(t('صدّر من Ads Manager تقرير بالأيام (Day + Amount spent) كـ CSV أو Excel. كل يوم بيتسجّل مصروف على البطاقة. لو رفعت نفس الملف تاني مفيش حاجة بتتكرر، واليوم اللي رقمه اتغيّر بيتعكس ويتسجّل من جديد.'))}</p>
      <div class="actions"><button class="primary" id="metaImport">${esc(t('ارفع ملف الإعلانات'))}</button></div>
    </div>
    ${r ? `<div class="card"><h3>${esc(r.fileName)}</h3>
      <p>${esc(t('اتسجّل {p} يوم، واتعكس {r}.', { p: r.posted, r: r.reversed }))}${r.errors.length ? ' ' + esc(t('سطور مش مفهومة: {lines}', { lines: r.errors.map((x) => x.line).join(LIST_SEP) })) : ''}${r.reviews ? ' ' + esc(t('في حاجات اتحطت في «محتاج مراجعة».')) : ''}</p>
      <table class="lines">${r.rows.map((x) => `<tr><td class="num">${esc(x.day)}</td><td class="num">${amt(x.amount)}</td><td class="muted">${x.before && x.before !== x.amount ? esc(t('كان {v}', { v: uiMoney(num(x.before)) })) : ''}</td><td><span class="badge small">${esc(t(META_STATUS[x.status] || x.status))}</span></td></tr>`).join('')}</table></div>` : ''}`;
  $('#metaImport').onclick = (e) => busy(e.target, async () => {
    const res = await api('booksImportMeta');
    if (!res) return;
    bkState.meta = res;
    toast(t('اتسجّل {p} يوم ✓', { p: res.posted }), 'ok');
    renderBooks();
  });
}

// ---------------- reports ----------------
async function bkReports(body) {
  const rs = bkState.report || { kind: 'pl', from: `${todayIso().slice(0, 4)}-01-01`, to: todayIso(), accountId: '' };
  bkState.report = rs;
  const accounts = await bkAccounts();
  body.innerHTML = `
    <div class="card bk-filter">
      ${field('التقرير', `<select id="rpKind">${REPORTS.map(([k, l]) => `<option value="${k}" ${rs.kind === k ? 'selected' : ''}>${esc(t(l))}</option>`).join('')}</select>`)}
      ${field('من', `<input id="rpFrom" type="date" value="${esc(rs.from)}" />`)}
      ${field('إلى', `<input id="rpTo" type="date" value="${esc(rs.to)}" />`)}
      <label id="rpAccWrap" class="${rs.kind === 'gl' ? '' : 'hidden'}">${esc(t('الحساب'))}<select id="rpAcc">${accounts.map((a) => `<option value="${esc(a.id)}" ${rs.accountId === a.id ? 'selected' : ''}>${esc(a.code + ' ' + accountName(a))}</option>`).join('')}</select></label>
      <div class="actions"><button class="primary" id="rpShow">${esc(t('اعرض'))}</button><button class="ghost" id="rpExport">${esc(t('تصدير Excel (عربي + إنجليزي)'))}</button></div>
    </div>
    <div id="rpOut"></div>`;
  const read = () => {
    rs.kind = $('#rpKind').value; rs.from = $('#rpFrom').value; rs.to = $('#rpTo').value || todayIso(); rs.accountId = $('#rpAcc').value;
    return [rs.kind, rs.kind === 'bs' || rs.kind === 'tb' ? null : rs.from || null, rs.to, { accountId: rs.accountId }];
  };
  $('#rpKind').onchange = () => $('#rpAccWrap').classList.toggle('hidden', $('#rpKind').value !== 'gl');
  $('#rpShow').onclick = (e) => busy(e.target, async () => bkShowReport(await bk('report', ...read())));
  $('#rpExport').onclick = (e) => busy(e.target, async () => {
    const r = await api('booksExportReport', ...read());
    if (r) toast(t('اتحفظ الملف ✓'), 'ok');
  });
  bkShowReport(await bk('report', ...read()));
}

function bkShowReport(tbl) {
  const totals = new Set(tbl.totals || []);
  const cell = (v, i) => (typeof v === 'number' ? `<td class="num" dir="ltr">${esc(v.toLocaleString(LOCALE, { maximumFractionDigits: 2 }))}</td>` : `<td class="${i ? 'num' : ''}">${esc(v == null ? '' : String(v))}</td>`);
  $('#rpOut').innerHTML = `<div class="tablewrap bk-table bk-report">
    <h3 class="bk-rtitle">${esc(tbl.title)}${tbl.subtitle ? ` — ${esc(tbl.subtitle)}` : ''}${tbl.balanced === false ? ` <span class="badge small bad">${esc(t('مش متوازن'))}</span>` : ''}</h3>
    <table class="orders"><thead><tr>${tbl.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>
    ${tbl.rows.map((r) => `<tr class="${totals.has(String(r[0]).trim()) ? 'bk-total' : ''}">${r.map(cell).join('')}</tr>`).join('')}
    </tbody></table>${tbl.rows.length ? '' : `<div class="empty">${esc(t('مفيش بيانات في الفترة دي'))}</div>`}</div>`;
}

// ---------------- entries ----------------
async function bkEntries(body) {
  const [list, accounts] = await Promise.all([bk('recentEntries', 150), bkAccounts()]);
  const accById = new Map(accounts.map((a) => [a.id, a]));
  body.innerHTML = `
    <div class="actions bk-actions"><button class="primary" id="enManual">${esc(t('قيد يدوي'))}</button><span class="muted">${esc(t('آخر 150 قيد. القيد مش بيتمسح؛ لو فيه غلط اعكسه.'))}</span></div>
    <div class="tablewrap bk-table"><table class="orders"><thead><tr><th>#</th><th>${esc(t('التاريخ'))}</th><th>${esc(t('النوع'))}</th><th>${esc(t('البيان'))}</th><th>${esc(t('الحالة'))}</th><th></th></tr></thead><tbody>
      ${list.map((e) => `<tr data-entry="${esc(e.id)}"><td class="num">${e.entry_no}</td><td class="num">${esc(e.entry_date)}</td><td>${esc(t(SOURCE_TEXT[e.source_type] || e.source_type))}</td>
        <td>${esc(e.description || '')}${e.attachment ? ` <button class="ghost small" data-bkatt="${esc(e.idempotency_key)}" title="${esc(t('الإيصال'))}">📎</button>` : ''}</td>
        <td>${e.status === 'reversed' ? `<span class="badge small">${esc(t('اتعكس'))}</span>` : ''}</td>
        <td>${e.status === 'posted' && e.source_type !== 'reversal' ? `<button class="ghost small" data-bkrev="${esc(e.id)}" data-bkauto="${ORDER_AUTO_TYPES.has(e.source_type) ? '1' : ''}">${esc(t('اعكس'))}</button>` : ''}</td></tr>
        <tr class="bk-lines hidden" data-lines="${esc(e.id)}"><td colspan="6"></td></tr>`).join('')}
    </tbody></table>${list.length ? '' : `<div class="empty">${esc(t('مفيش قيود لسه'))}</div>`}</div>`;
  const focus = bkState.focusEntry;
  bkState.focusEntry = null;
  body.onclick = async (e) => {
    const b = e.target.closest('button');
    if (b && b.dataset.bkatt) return busy(b, () => api('booksOpenAttachment', b.dataset.bkatt));
    if (b && b.dataset.bkrev) {
      const auto = b.dataset.bkauto === '1';
      const choices = auto ? `<div class="bk-revmode">
          <label><input type="radio" name="mMode" value="recompute" checked /> ${esc(t('اعكس وأعد الحساب'))}</label>
          <p class="hint">${esc(t('المزامنة الجاية هتعيد القيد من بيانات الأوردر الحالية على Shopify.'))}</p>
          <label><input type="radio" name="mMode" value="manual" /> ${esc(t('اعكس وهسجّله بإيدي'))}</label>
          <p class="hint">${esc(t('الأوردر هيتعلّم «قيوده يدوي» على Shopify، ومفيش أي قيد أوتوماتيك له لحد ما تشيل العلامة من درج الأوردر.'))}</p>
        </div>` : '';
      const v = await askModal({
        title: t('اعكس القيد'),
        html: choices + field('السبب', '<input id="mWhy" autocomplete="off" />'),
        read: (m) => ({ why: $('#mWhy', m).value.trim(), mode: auto ? $('input[name="mMode"]:checked', m).value : 'recompute' }),
      });
      if (v !== null) await bkDo(b, () => bk('reverse', b.dataset.bkrev, v.why, v.mode), v.mode === 'manual' ? t('اتعكس ✓ — الأوردر بقى قيوده يدوي') : t('اتعكس ✓'));
      return;
    }
    if (b && b.id === 'enManual') return bkManual(b, accounts);
    const tr = e.target.closest('tr[data-entry]');
    if (!tr) return;
    const row = $(`tr[data-lines="${CSS.escape(tr.dataset.entry)}"]`, body);
    if (!row.classList.contains('hidden')) return row.classList.add('hidden');
    const lines = await bk('entryLines', tr.dataset.entry);
    row.firstElementChild.innerHTML = `<table class="lines">${lines.map((l) => {
      const a = accById.get(l.account_id);
      return `<tr><td>${esc(a ? a.code + ' ' + accountName(a) : l.account_id)}</td><td class="num">${num(l.debit) ? amt(l.debit) : ''}</td><td class="num">${num(l.credit) ? amt(l.credit) : ''}</td><td class="muted">${esc(l.order_ref ? '#' + l.order_ref : '')}</td></tr>`;
    }).join('')}</table>`;
    row.classList.remove('hidden');
  };
  if (focus) {
    const tr = $(`tr[data-entry="${CSS.escape(focus)}"]`, body);
    if (!tr) return toast(t('القيد مش في آخر 150 قيد'), 'err');
    tr.classList.add('bk-focus');
    tr.scrollIntoView({ block: 'center' });
    tr.click();
  }
}

async function bkManual(btn, accounts) {
  const opts = accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.code + ' ' + accountName(a))}</option>`).join('');
  const line = () => `<div class="row3 bk-mline"><select>${opts}</select><input type="text" inputmode="decimal" data-num placeholder="${esc(t('مدين'))}" /><input type="text" inputmode="decimal" data-num placeholder="${esc(t('دائن'))}" /></div>`;
  const v = await askModal({
    title: t('قيد يدوي'),
    html: `<div class="row2">${field('التاريخ', dateInput('mDay'))}${field('البيان', '<input id="mDesc" autocomplete="off" />')}</div>
      <div class="row2">${field('رقم الأوردر (لو القيد بتاع أوردر)', '<input id="mOrder" autocomplete="off" inputmode="numeric" placeholder="#1146" />')}</div>
      <div id="mLines">${line()}${line()}</div><button type="button" class="ghost small" id="mAddLine">${esc(t('سطر كمان'))}</button>`,
    read: (b) => {
      const lines = $$('.bk-mline', b).map((r) => {
        const [sel, d, c] = r.children;
        return { accountId: sel.value, debit: latin(d.value) || '0', credit: latin(c.value) || '0' };
      }).filter((l) => Number(l.debit) || Number(l.credit));
      const dr = lines.reduce((s, l) => s + Number(l.debit), 0);
      const cr = lines.reduce((s, l) => s + Number(l.credit), 0);
      if (lines.length < 2 || Math.abs(dr - cr) > 0.0001) throw new Error('القيد مش متوازن');
      return { day: readDay(b, 'mDay'), note: $('#mDesc', b).value.trim(), order: latin($('#mOrder', b).value).trim(), lines };
    },
    onOpen: (b) => { $('#mAddLine', b).onclick = () => $('#mLines', b).insertAdjacentHTML('beforeend', line()); },
  });
  if (v) await bkDo(btn, () => bk('action', 'manual', v));
}

// ---------------- setup: books start, opening balances, month locking, wallets, stock count ----------------
async function bkSetup(body) {
  const [info, o] = await Promise.all([bk('info', true), bk('overview')]);
  const gw = Object.entries(o.gatewayWallets || {});
  const months = (info.periods || []).slice().reverse();
  body.innerHTML = `
    ${info.openingPosted ? '' : `<div class="card bk-warn" id="opReminder"><b>${esc(t('تذكير: الأرصدة الافتتاحية لسه ما اتسجّلتش، ولحد ما تتسجّل مفيش أي قيد بيتسجّل.'))}</b>
      <p>${esc(t('يوم {d}: اختار تاريخ البداية، هات عرابين الأوردرات المفتوحة، واكتب الأرصدة الحقيقية للخزينة وفودافون كاش والبنك والكريدت كارد، وتحصيل بلاك هورس، والمخزون (اللي في المخزن + القطع اللي مع بلاك هورس).', { d: info.booksStart || '2027-01-01' }))}</p></div>`}
    <div class="form-grid bk-grid">
      <div class="card">
        <h3>${esc(t('بداية الدفاتر والأرصدة الافتتاحية'))}</h3>
        ${info.openingPosted
          ? `<p>${esc(t('الدفاتر بادئة من {d} والأرصدة الافتتاحية متسجّلة ✓', { d: info.booksStart }))}</p><p class="hint">${esc(t('لو عايز تغيّرها: اعكس قيد «أرصدة افتتاحية» من «القيود» وسجّلها تاني.'))}</p>`
          : `<p class="hint">${esc(t('الأرصدة يوم البداية: الفلوس في كل محفظة، اللي عند بلاك هورس، المخزون (اللي في المخزن + تكلفة القطع اللي مع بلاك هورس لسه ما اتسلّمتش)، والعرابين لكل أوردر مفتوح لوحده.'))}</p>
            ${field('تاريخ البداية', `<input id="opStart" type="date" value="${esc(info.booksStart || '2027-01-01')}" />`)}
            <div class="actions"><button id="opPrefill">${esc(t('هات العرابين والقطع اللي في الطريق من الأوردرات'))}</button></div>
            <div id="opForm"></div>`}
      </div>
      <div class="card">
        <h3>${esc(t('قفل الشهور'))}</h3>
        <p class="hint">${esc(t('الشهر المقفول مفيش فيه قيود جديدة. اللي يحصل بعد القفل بيروح «محتاج مراجعة».'))}</p>
        ${field('الشهر', `<input id="pdMonth" type="month" value="${esc(bkPrevMonth())}" max="${esc(bkPrevMonth())}" />`)}
        <div class="actions"><button id="pdClose">${esc(t('اقفل الشهر'))}</button><button class="ghost" id="pdReopen">${esc(t('افتح الشهر تاني'))}</button></div>
        ${months.length ? `<table class="lines">${months.slice(0, 12).map((p) => `<tr><td class="num">${esc(p.month)}</td><td>${p.status === 'closed' ? `<span class="badge small">${esc(t('مقفول'))}</span>` : esc(t('مفتوح'))}</td></tr>`).join('')}</table>` : ''}
      </div>
      <div class="card">
        <h3>${esc(t('المحافظ وطرق الدفع'))}</h3>
        ${field('العربون بينزل عادةً على', `<select id="wDefault">${walletOptions(o.defaultWallet)}</select>`)}
        <p class="hint">${esc(t('طريقة الدفع في Shopify (زي InstaPay) ← المحفظة اللي الفلوس بتنزل عليها، للأوردرات المدفوعة كلها.'))}</p>
        <div id="wMap">${gw.map(([g, w]) => bkGwRow(g, w)).join('')}</div>
        <div class="actions"><button type="button" class="ghost small" id="wAdd">${esc(t('طريقة دفع كمان'))}</button><button class="primary" id="wSave">${esc(t('حفظ'))}</button></div>
      </div>
      <div class="card">
        <h3>${esc(t('جرد المخزون'))}</h3>
        <p class="hint">${esc(t('رصيد المخزون في الدفاتر دلوقتي: {v}. اكتب قيمة اللي في المخزن فعلاً بالتكلفة والفرق بيتسجّل.', { v: uiMoney(num(o.inventory)) }))}</p>
        <div class="row2">${field('القيمة بعد الجرد', amountInput('scVal'))}${field('التاريخ', dateInput('scDay'))}</div>
        <div class="actions"><button id="scSave">${esc(t('سجّل الجرد'))}</button></div>
      </div>
    </div>`;
  if (!info.openingPosted) {
    $('#opPrefill').onclick = (e) => busy(e.target, async () => bkOpeningForm(await bk('openingPrefill', $('#opStart').value), o));
    bkOpeningForm(null, o);
  }
  $('#pdClose').onclick = (e) => {
    const m = $('#pdMonth').value;
    const blockers = S.closeBlockers(o.reviews, state.orders, m);
    if (blockers.length) {
      toast(t('مش هينفع تقفل شهر {m}: أوردرات اتسلّمت ومنتجاتها من غير تكلفة: {orders}. سجّل التكلفة من «تكلفة المنتجات» الأول.', { m, orders: blockers.join(LIST_SEP) }), 'err');
      return;
    }
    if (confirm(t('تقفل شهر {m}؟', { m }))) bkDo(e.target, () => bk('closeMonth', m), t('اتقفل ✓'));
  };
  $('#pdReopen').onclick = async (e) => {
    const why = await askModal({ title: t('افتح الشهر تاني'), html: field('السبب', '<input id="mWhy" autocomplete="off" />'), read: (m) => { const w = $('#mWhy', m).value.trim(); if (!w) throw new Error('اكتب سبب فتح الشهر'); return w; } });
    if (why) await bkDo(e.target, () => bk('reopenMonth', $('#pdMonth').value, why), t('اتفتح ✓'));
  };
  $('#wAdd').onclick = () => $('#wMap').insertAdjacentHTML('beforeend', bkGwRow('', 'bank'));
  $('#wSave').onclick = (e) => busy(e.target, async () => {
    const map = {};
    for (const r of $$('#wMap .bk-gw')) { const g = r.querySelector('input').value.trim(); if (g) map[g] = r.querySelector('select').value; }
    await api('booksSaveWallets', $('#wDefault').value, map);
    toast(t('اتحفظ ✓'), 'ok');
    renderBooks();
  });
  $('#scSave').onclick = (e) => bkDo(e.target, async () => {
    const r = await bk('action', 'stockCount', { counted: readAmount(body, 'scVal', { allowZero: true }), day: readDay(body, 'scDay') });
    if (r && r.same) { toast(t('مفيش فرق ✓'), 'ok'); return null; }
    return r;
  }, t('اتسجّل الجرد ✓'));
}

const bkGwRow = (g, w) => `<div class="row2 bk-gw"><input value="${esc(g)}" placeholder="InstaPay" dir="ltr" /><select>${walletOptions(w)}</select></div>`;
function bkPrevMonth() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

/** The opening balances form; pre = openingPrefill result (deposits per open order, in-transit cost). */
function bkOpeningForm(pre, o) {
  const deps = pre ? pre.deposits : [];
  $('#opForm').innerHTML = `
    <div class="row2">${field(WALLET_LABEL.cash, amountInput('opCash'))}${field(WALLET_LABEL.vodafone_cash, amountInput('opVf'))}</div>
    <div class="row2">${field(WALLET_LABEL.bank, amountInput('opBank'))}${field('عند بلاك هورس (لو ستر مديون لهم اكتبه بالسالب)', amountInput('opCourier', pre && pre.courier && pre.courier.length ? pre.courierTotal : ''))}</div>
    ${pre && pre.courier && pre.courier.length ? `<p class="hint">${esc(t('اتسلّم ولسه ما اتحوّلش (راجعه مع كشف بلاك هورس): {list}', { list: pre.courier.map((c) => `${c.name} ${uiMoney(num(c.amount))}`).join(LIST_SEP) }))}</p>` : ''}
    <div class="row2">${field('المخزون في المخزن', amountInput('opStock'))}${field('قطع مع بلاك هورس لسه ما اتسلّمتش (بالتكلفة)', amountInput('opTransit', pre ? pre.inTransit : ''))}</div>
    ${pre && pre.missingCost.length ? `<p class="hint">${esc(t('أوردرات في الطريق من غير تكلفة: {list}', { list: pre.missingCost.join(LIST_SEP) }))}</p>` : ''}
    ${field('على البطاقة (إعلانات لسه ما اتسدّتش)', amountInput('opCard'))}
    ${o.suppliers.length ? `<h4>${esc(t('عليك للموردين'))}</h4>${o.suppliers.map((s) => field(s.name, `<input class="op-sup" data-id="${esc(s.account_id)}" type="text" inputmode="decimal" data-num />`)).join('')}` : ''}
    ${o.partners.length ? `<h4>${esc(t('رأس مال الشركاء'))}</h4>${o.partners.map((p) => field(p.name, `<input class="op-part" data-id="${esc(p.capital_account_id)}" type="text" inputmode="decimal" data-num />`)).join('')}` : ''}
    <h4>${esc(t('العرابين لكل أوردر مفتوح'))}</h4>
    ${deps.length ? `<table class="lines">${deps.map((d) => `<tr><td><span class="ordname">${esc(d.name)}</span>${d.paid ? ` <span class="badge small">${esc(t('مدفوع كله'))}</span>` : ''}</td><td><input class="op-dep" data-id="${esc(d.id)}" data-name="${esc(d.name)}" type="text" inputmode="decimal" data-num value="${esc(d.amount)}" /></td></tr>`).join('')}</table>`
      : `<p class="muted">${esc(pre ? t('مفيش أوردرات مفتوحة عليها عربون يوم البداية') : t('دوس «هات العرابين…» فوق'))}</p>`}
    <div class="actions"><button class="primary" id="opSave">${esc(t('سجّل الأرصدة الافتتاحية'))}</button></div>`;
  $('#opSave').onclick = (e) => {
    const val = (id) => latin($('#' + id).value) || '0';
    const inventory = (Number(val('opStock')) + Number(val('opTransit'))).toFixed(2);
    const v = {
      booksStart: $('#opStart').value, cash: val('opCash'), vodafone_cash: val('opVf'), bank: val('opBank'), courier: val('opCourier'), inventory, card: val('opCard'),
      suppliers: $$('.op-sup').map((i) => ({ accountId: i.dataset.id, amount: latin(i.value) || '0' })),
      partners: $$('.op-part').map((i) => ({ accountId: i.dataset.id, amount: latin(i.value) || '0' })),
      deposits: $$('.op-dep').map((i) => ({ id: i.dataset.id, name: i.dataset.name, amount: latin(i.value) || '0' })),
    };
    if (!confirm(t('تسجّل الأرصدة الافتتاحية بتاريخ {d}؟ بعدها الترحيل الأوتوماتيك هيبدأ.', { d: v.booksStart }))) return;
    bkDo(e.target, () => bk('postOpening', v), t('اتسجّلت الأرصدة الافتتاحية ✓'));
  };
}

// ---------------- tabs ----------------
const BK_TABS = { summary: bkSummary, expenses: bkExpenses, suppliers: bkSuppliers, costs: bkCosts, partners: bkPartners, meta: bkMeta, reports: bkReports, entries: bkEntries, setup: bkSetup };
function bkTab(name) {
  bkState.tab = name;
  $('#bkBody').onclick = null;
  $('#bkBody').onchange = null;
  renderBooks();
}
function wireBooks() {
  $('#bkTabs').onclick = (e) => { const b = e.target.closest('[data-bktab]'); if (b) bkTab(b.dataset.bktab); };
  window.satr.onBooksChanged(() => { if (bkState.tab === 'summary') renderBooks(); });
}
