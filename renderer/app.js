/* Satr Orders — renderer. Talks to the main process only through window.satr (preload bridge). */
'use strict';

const S = window.SatrOrders;
const A = window.SatrAreas;
const I = window.DeskI18n;
const { t } = I;

// ---------------- language ----------------
// The last language is cached so the window opens straight in it (settings arrive a moment later).
I.setDictionary(window.DeskStringsEn, window.DeskStringsEn.HTML);
let cachedLang = 'ar';
try { cachedLang = localStorage.getItem('lang') === 'en' ? 'en' : 'ar'; } catch {}
I.setLang(cachedLang);
document.documentElement.lang = cachedLang;
document.documentElement.dir = cachedLang === 'en' ? 'ltr' : 'rtl';
I.translateTree(document.body);
I.watch(document.body);
// Free-text fields follow what is typed in them (Arabic right-aligned even in the English layout).
for (const el of document.querySelectorAll('input:not([type]):not([dir]), input[type=text]:not([dir]), textarea:not([dir])')) el.dir = 'auto';
const LOCALE = cachedLang === 'en' ? 'en-GB' : 'ar-EG-u-nu-latn';
const LIST_SEP = cachedLang === 'en' ? ', ' : '، ';
/** Money in the interface ("470 جنيه" / "470 EGP"). The WhatsApp message and labels stay Arabic. */
const uiMoney = (n) => (I.isEn() ? S.money(n).replace(' جنيه', ' EGP') : S.money(n));
const issuesText = (issues) => issues.map((x) => t(x)).join(LIST_SEP);
const reloadWindow = () => (window.satr.reloadWindow ? window.satr.reloadWindow() : location.reload());

async function switchLanguage(lang) {
  if (lang === I.getLang()) return;
  try {
    await api('saveSettings', { language: lang });
  } catch (e) {
    return toast(e.message, 'err');
  }
  try { localStorage.setItem('lang', lang); } catch {}
  reloadWindow();
}
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const PROVINCES = [
  ['C', 'القاهرة'], ['GZ', 'الجيزة'], ['ALX', 'الإسكندرية'], ['KB', 'القليوبية'], ['SHR', 'الشرقية'],
  ['DK', 'الدقهلية'], ['GH', 'الغربية'], ['MNF', 'المنوفية'], ['BH', 'البحيرة'], ['KFS', 'كفر الشيخ'],
  ['DT', 'دمياط'], ['PTS', 'بورسعيد'], ['IS', 'الإسماعيلية'], ['SUZ', 'السويس'], ['FYM', 'الفيوم'],
  ['BNS', 'بني سويف'], ['MN', 'المنيا'], ['AST', 'أسيوط'], ['SHG', 'سوهاج'], ['KN', 'قنا'],
  ['LX', 'الأقصر'], ['ASN', 'أسوان'], ['BA', 'البحر الأحمر'], ['WAD', 'الوادي الجديد'], ['MT', 'مطروح'],
  ['SIN', 'شمال سيناء'], ['JS', 'جنوب سيناء'],
];

const GOV_EN = new Map([
  ['القاهرة', 'Cairo'], ['الجيزة', 'Giza'], ['الاسكندرية', 'Alexandria'], ['الإسكندرية', 'Alexandria'], ['اطراف القاهرة و الجيزة', 'Cairo & Giza outskirts'],
  ['القليوبية', 'Qalyubia'], ['الشرقية', 'Sharqia'], ['الدقهليه', 'Dakahlia'], ['الدقهلية', 'Dakahlia'], ['الغربية', 'Gharbia'],
  ['المنوفية', 'Monufia'], ['البحيره', 'Beheira'], ['البحيرة', 'Beheira'], ['كفر الشيخ', 'Kafr El Sheikh'], ['دمياط', 'Damietta'],
  ['بورسعيد', 'Port Said'], ['الاسماعيلية', 'Ismailia'], ['الإسماعيلية', 'Ismailia'], ['السويس', 'Suez'], ['الفيوم', 'Faiyum'],
  ['بنى سويف', 'Beni Suef'], ['بني سويف', 'Beni Suef'], ['المنيا', 'Minya'], ['اسيوط', 'Asyut'], ['أسيوط', 'Asyut'], ['سوهاج', 'Sohag'],
  ['قنا', 'Qena'], ['الاقصر', 'Luxor'], ['الأقصر', 'Luxor'], ['اسوان', 'Aswan'], ['أسوان', 'Aswan'], ['البحر الاحمر', 'Red Sea'],
  ['البحر الأحمر', 'Red Sea'], ['الوادي الجديد', 'New Valley'], ['مطروح', 'Matrouh'], ['شمال سيناء', 'North Sinai'], ['جنوب سيناء', 'South Sinai'],
  ['القاهرة الجديدة', 'New Cairo'], ['طرابلس', 'Tripoli'],
].map(([ar, en]) => [A.normalizeArabic(ar), en]));
/** Governorate for display: English in the English interface; Shopify's English province names in Arabic otherwise. */
const govName = (v) => {
  if (I.isEn()) return GOV_EN.get(A.normalizeArabic(v)) || v;
  if (v && /^[\x00-\x7F]+$/.test(v)) {
    const n = A.resolveProvince(v, '');
    const hit = n && state.parsedAreas.find((a) => a.nGov === n);
    if (hit) return hit.gov.trim();
  }
  return v;
};

const state = {
  orders: new Map(),
  settings: {},
  parsedAreas: [],
  filter: 'awaiting',
  search: '',
  selected: new Set(),
  newIds: new Set(),
  openId: null,
  ex: new Map(), // export row edits: id → { checked, area, value, notes, phone }
  exIssues: new Map(), // id → [problems] found when the user pressed export
  exPreselect: null,
  products: null,
  lines: [],
};

// ---------------- Arabic digits ----------------
// Typing with the Arabic keyboard gives ٠١٢٣…; turn them into 0123… in every field as you type,
// so nobody has to switch the keyboard language. Number fields also drop anything that isn't a number.
document.addEventListener(
  'input',
  (e) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
    if (el.type === 'password' || el.type === 'checkbox' || el.type === 'radio') return;
    const before = el.value;
    let after = S.toLatinDigits(before);
    if (el.dataset.num === 'int') after = after.replace(/[^0-9]/g, '');
    else if (el.dataset.num !== undefined) after = after.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
    else if (el.dataset.phone !== undefined) after = after.replace(/[^0-9+ ]/g, '');
    if (after === before) return;
    const caret = (el.selectionStart ?? before.length) - (before.length - after.length);
    el.value = after;
    try { el.setSelectionRange(Math.max(0, caret), Math.max(0, caret)); } catch { /* not a text field */ }
  },
  true // capture: runs before the field's own handlers, so they already see Latin digits
);

// ---------------- helpers ----------------
async function api(fn, ...args) {
  const r = await window.satr[fn](...args);
  if (!r || !r.ok) throw new Error((r && r.error) || 'خطأ غير معروف');
  return r.data;
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 9000 : 4500);
}

async function busy(btn, fn) {
  btn.disabled = true;
  btn.classList.add('is-busy');
  try {
    return await fn();
  } catch (e) {
    toast(e.message, 'err');
    return undefined;
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-busy');
  }
}

const fmtDate = (iso) =>
  iso ? new Date(iso).toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

function chime() {
  if (!state.settings.sound) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const play = (freq, at, dur) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + dur);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + dur + 0.05);
    };
    play(880, 0, 0.35);
    play(1175, 0.18, 0.45);
    play(1568, 0.36, 0.6);
    setTimeout(() => ctx.close(), 1500);
  } catch {
    /* audio not available */
  }
}

function guessFor(o) {
  if (o.bhArea) return { area: o.bhArea, confident: true, saved: true };
  return A.guessArea(state.parsedAreas, {
    province: o.province,
    provinceCode: o.provinceCode,
    city: o.city,
    address: S.fullAddress(o),
  });
}

// ---------------- area combobox ----------------
function areaCombo({ value, unsure, onSelect }) {
  const wrap = document.createElement('div');
  wrap.className = 'combo' + (unsure ? ' unsure' : '');
  wrap.innerHTML = `<span class="flag" aria-hidden="true"></span><input type="text" />`;
  const input = $('input', wrap);
  input.value = (value || '').trim();
  input.title = unsure ? 'تخمين غير مؤكد — راجع المنطقة' : '';
  let list = null;
  let items = [];
  let hl = 0;
  let current = value || '';

  const close = () => {
    if (list) list.remove();
    list = null;
    input.value = (current || '').trim();
  };
  const draw = () => {
    items = A.searchAreas(state.parsedAreas, input.value === (current || '').trim() ? '' : input.value, 80);
    if (!list) {
      list = document.createElement('div');
      list.className = 'list';
      wrap.appendChild(list);
    }
    const r = input.getBoundingClientRect();
    list.style.top = r.bottom + 2 + 'px';
    list.style.left = r.left + 'px';
    list.style.width = Math.max(r.width, 300) + 'px';
    list.innerHTML = items.length
      ? items.map((a, i) => `<div data-i="${i}" class="${i === hl ? 'hl' : ''}">${esc(a.trim())}</div>`).join('')
      : '<div class="none">مفيش نتايج</div>';
  };
  const pick = (i) => {
    const a = items[i];
    if (!a) return;
    current = a;
    wrap.classList.remove('unsure');
    // flag is drawn in CSS from the .unsure state
    close();
    onSelect(a, wrap);
  };
  input.addEventListener('focus', () => { hl = 0; input.select(); draw(); });
  input.addEventListener('input', () => { hl = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { hl = Math.min(hl + 1, items.length - 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { hl = Math.max(hl - 1, 0); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { pick(hl); input.blur(); e.preventDefault(); }
    else if (e.key === 'Escape') { input.blur(); }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  wrap.addEventListener('mousedown', (e) => {
    const d = e.target.closest('[data-i]');
    if (d) { e.preventDefault(); pick(+d.dataset.i); input.blur(); }
  });
  wrap.addEventListener('click', (e) => e.stopPropagation());
  wrap.setValue = (v) => { current = v; input.value = (v || '').trim(); };
  return wrap;
}

// ---------------- orders list ----------------
// Is the user typing in a field inside this element? Then a background refresh must wait.
function editingIn(el) {
  const a = document.activeElement;
  return !!(a && el && el.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
}

function upsertOrders(list) {
  for (const o of list) state.orders.set(o.id, o);
  updateAfterShip();
  renderOrders();
  if (state.openId && list.some((o) => o.id === state.openId)) {
    if (editingIn($('#drawer'))) state.drawerStale = true;
    else renderDrawer();
  }
  if ($('#view-export').classList.contains('active')) {
    if (editingIn($('#exBody'))) state.exportStale = true;
    else renderExport();
  }
}

// Redraw what was held back once the user leaves the field.
function flushStale() {
  if (state.drawerStale && !editingIn($('#drawer'))) { state.drawerStale = false; if (state.openId) renderDrawer(); }
  if (state.exportStale && !editingIn($('#exBody'))) { state.exportStale = false; if ($('#view-export').classList.contains('active')) renderExport(); }
}

function filteredOrders() {
  const q = A.normalizeArabic(state.search);
  const qDigits = state.search.replace(/\D/g, '');
  const all = [...state.orders.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  return all.filter((o) => {
    if (state.filter === 'toShip' ? !S.awaitingShip(o) : state.filter !== 'all' && S.orderStatus(o) !== state.filter) return false;
    if (!q) return true;
    const hay = A.normalizeArabic([o.name, o.customerName, o.city, o.province, o.address1, S.itemsSummary(o), o.tags.join(' ')].join(' '));
    if (hay.includes(q)) return true;
    return qDigits.length >= 3 && (S.localPhone(o.phone).includes(qDigits) || S.orderNumber(o).includes(qDigits));
  });
}

function renderTabs() {
  const counts = { awaiting: 0, deposit: 0, shipped: 0, delivered: 0, returned: 0, cancelled: 0, all: state.orders.size, toShip: 0 };
  for (const o of state.orders.values()) {
    counts[S.orderStatus(o)]++;
    if (S.awaitingShip(o)) counts.toShip++;
  }
  const step = (k) =>
    `<button data-f="${k}" class="step ${k}${state.filter === k ? ' active' : ''}" aria-pressed="${state.filter === k}">
      <span class="n num">${counts[k]}</span><span class="l">${t(S.STATUS[k])}</span></button>`;
  const side = (k, l) =>
    `<button data-f="${k}" class="side${state.filter === k ? ' active' : ''}" aria-pressed="${state.filter === k}">${l} <span class="num">${counts[k]}</span></button>`;
  $('#statusTabs').innerHTML =
    `<div class="steps">${step('awaiting')}<i class="link"></i>${step('deposit')}<i class="link"></i>${step('shipped')}<i class="link"></i>${step('delivered')}</div>
     <div class="sides">${counts.toShip || state.filter === 'toShip' ? side('toShip', t('اتصدّر وما اتشحنش')) : ''}${side('returned', t(S.STATUS.returned))}${side('cancelled', t(S.STATUS.cancelled))}${side('all', 'الكل')}</div>`;
}

function renderOrders() {
  renderTabs();
  const rows = filteredOrders();
  $('#ordersEmpty').classList.toggle('hidden', rows.length > 0);
  $('#ordersBody').innerHTML = rows
    .map((o) => {
      const st = S.orderStatus(o);
      const dep = S.depositAmount(o);
      const exported = o.tags.some((t) => t.toLowerCase() === 'bh-exported');
      return `<tr data-id="${esc(o.id)}" class="${state.newIds.has(o.id) ? 'new' : ''}">
        <td class="chk"><input type="checkbox" data-chk="${esc(o.id)}" ${state.selected.has(o.id) ? 'checked' : ''}></td>
        <td><span class="ordname">${esc(o.name)}</span>${o.tags.includes('whatsapp-order') ? ' <span class="srcchip">رسايل</span>' : ''}${refuserChip(o)}</td>
        <td class="num muted">${esc(fmtDate(o.createdAt))}</td>
        <td class="clip" title="${esc([o.customerName, [o.city, o.province].filter(Boolean).join(' - ')].filter(Boolean).join('\n'))}"><span class="who">${esc(o.customerName) || '—'}</span><span class="where">${esc(o.city)}</span></td>
        <td class="num" dir="ltr">${esc(S.localPhone(o.phone))}</td>
        <td class="num">${S.pieceCount(o)}</td>
        <td class="num">${esc(uiMoney(o.total))}</td>
        <td class="num muted">${dep ? esc(uiMoney(dep)) : S.isFullyPaid(o) ? 'مدفوع' : '—'}</td>
        <td class="status"><span class="badge ${st}">${t(S.STATUS[st])}</span>${exported ? '<span class="bh-done" title="اتصدّر لبلاك هورس"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h11v9H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/></svg></span>' : ''}</td>
      </tr>`;
    })
    .join('');
  const visibleIds = rows.map((o) => o.id);
  $('#checkAll').checked = visibleIds.length > 0 && visibleIds.every((id) => state.selected.has(id));
  renderBulk();
}

function renderBulk() {
  for (const id of [...state.selected]) if (!state.orders.has(id)) state.selected.delete(id);
  $('#bulkbar').classList.toggle('hidden', state.selected.size === 0);
  $('#bulkCount').textContent = t('{n} أوردر مختار', { n: state.selected.size });
  $('#bulkShipped').classList.toggle('hidden', !shippable([...state.selected]).length);
}

/** The orders among these that can be marked «اتشحن» now (exported to Black Horse, not shipped yet). */
const shippable = (ids) => ids.filter((id) => state.orders.has(id) && S.awaitingShip(state.orders.get(id)));

async function doShipped(ids) {
  const res = await api('markShippedMany', ids);
  for (const id of res.doneIds) state.selected.delete(id);
  renderBulk();
  reportResult(res, t('اتعلّم {n} أوردر إنه اتشحن ✓', { n: res.done.length }));
}

// ---------------- drawer ----------------
function openDrawer(id) {
  state.openId = id;
  state.newIds.delete(id);
  renderDrawer();
  $('#drawer').classList.remove('hidden');
  $('#drawerBackdrop').classList.remove('hidden');
}

function closeDrawer() {
  state.openId = null;
  $('#drawer').classList.add('hidden');
  $('#drawerBackdrop').classList.add('hidden');
}

function renderDrawer() {
  const o = state.orders.get(state.openId);
  if (!o) return closeDrawer();
  const st = S.orderStatus(o);
  const dep = S.depositAmount(o);
  const expected = S.expectedDeposit(o, state.settings.depositPerPiece || 200);
  const g = guessFor(o);
  const d = $('#drawer');
  d.innerHTML = `
    <header>
      <h2>${esc(o.name)}</h2><span class="badge ${st}">${t(S.STATUS[st])}</span>
      <button class="ghost icon close" id="dClose" aria-label="قفل"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </header>
    <div class="body">
      ${drawerRiskHtml(o)}
      <div class="card">
        <h3>العميل</h3>
        <dl class="kv">
          <dt>الاسم</dt><dd>${esc(o.customerName)}</dd>
          <dt>الموبايل</dt><dd dir="ltr" class="ltr-val">${esc(S.localPhone(o.phone))}</dd>
          <dt>العنوان</dt><dd>${esc(S.fullAddress(o))}</dd>
          <dt>المدينة</dt><dd>${esc([o.city, o.province].filter(Boolean).join(' - '))}</dd>
          <dt>التاريخ</dt><dd>${esc(fmtDate(o.createdAt))}</dd>
          ${o.note ? `<dt>ملاحظة</dt><dd>${esc(o.note)}</dd>` : ''}
        </dl>
      </div>
      <div class="card">
        <h3>${t('المنتجات ({n} قطعة)', { n: S.pieceCount(o) })}</h3>
        <div class="items">${o.items
          .map((i) => `<div><span>${esc(S.itemLine(i))} × ${i.quantity}</span><span class="num">${esc(uiMoney(i.price * i.quantity))}</span></div>`)
          .join('')}
          <div><span>الشحن</span><span class="num">${esc(uiMoney(o.shipping))}</span></div>
          <div><b>الإجمالي</b><b class="num">${esc(uiMoney(o.total))}</b></div>
          <div><span>العربون المدفوع</span><span class="num">${dep ? esc(uiMoney(dep)) : '—'}</span></div>
          <div><b>المطلوب تحصيله</b><b class="num">${esc(uiMoney(S.codAmount(o)))}</b></div>
        </div>
      </div>
      <div class="card">
        <h3>العربون</h3>
        <div class="deposit-row">
          <input type="text" inputmode="decimal" autocomplete="off" data-num id="dDeposit" value="${dep || expected}" ${o.cancelledAt ? 'disabled' : ''} />
          <select id="dDepositWallet" title="${esc(t('العربون نزل فين'))}" ${o.cancelledAt ? 'disabled' : ''}>
            ${[['vodafone_cash', 'فودافون كاش'], ['bank', 'البنك'], ['cash', 'الخزينة (كاش)']].map(([k, l]) => `<option value="${k}" ${(o.depositWallet || state.settings.acctDefaultWallet || 'vodafone_cash') === k ? 'selected' : ''}>${esc(t(l))}</option>`).join('')}
          </select>
          <button class="ok" id="dDepositBtn" ${o.cancelledAt ? 'disabled' : ''}>${dep ? 'تعديل العربون' : 'تم دفع العربون'}</button>
        </div>
        <p class="hint">${esc(t('{per} × {n} قطعة = {total}. التاج بيتضاف كـ deposit-المبلغ (مش بيتشال تاج قديم).', { per: state.settings.depositPerPiece || 200, n: S.pieceCount(o), total: expected }))}</p>
      </div>
      <div class="card">
        <h3>منطقة بلاك هورس ${g.saved ? '<span class="badge small">محفوظة</span>' : '<span class="badge small">تخمين</span>'}</h3>
        <div id="dArea"></div>
      </div>
      ${drawerLifecycleHtml(o)}
      ${o.manualPosting ? `<div class="card">
        <h3>${esc(t('القيود: يدوي'))}</h3>
        <p class="hint">${esc(t('الأوردر ده مفيش له قيود أوتوماتيك في الحسابات، لأنك اخترت «اعكس وهسجّله بإيدي».'))}</p>
        <div class="btnrow"><button id="dManualOff">${esc(t('شيل علامة القيود اليدوية'))}</button></div>
      </div>` : ''}
      <div class="card">
        <h3>إجراءات</h3>
        <div class="btnrow">
          <button class="wa" id="dWa">رسالة التأكيد على واتساب</button>
          <button id="dLabel">طباعة البوليصة</button>
          ${st === 'deposit' ? '<button class="primary" id="dShip">تم الشحن</button>' : ''}
        </div>
      </div>
      <div class="card">
        <h3>التاجات</h3>
        <div class="tagslist" data-no-i18n>${o.tags.map((t) => `<span>${esc(t)}</span>`).join('') || '—'}</div>
      </div>
    </div>`;

  wireDrawerLifecycle(d, o);
  $('#dArea', d).appendChild(
    areaCombo({
      value: g.area,
      unsure: !g.confident,
      onSelect: async (area, el) => {
        try {
          const fresh = await api('setArea', o.id, area);
          upsertOrders([fresh]);
          toast('اتحفظت المنطقة على Shopify ✓', 'ok');
        } catch (e) {
          toast(e.message, 'err');
          el.setValue(g.area);
        }
      },
    })
  );
  $('#dClose', d).onclick = closeDrawer;
  $('#dDepositBtn', d).onclick = (e) =>
    busy(e.target, async () => {
      const amount = Number(S.toLatinDigits($('#dDeposit', d).value));
      const fresh = await api('markDeposit', o.id, amount, $('#dDepositWallet', d).value);
      upsertOrders([fresh]);
      toast(t('اتسجل عربون {amount} على {name} ✓', { amount, name: o.name }), 'ok');
    });
  $('#dWa', d).onclick = (e) =>
    busy(e.target, async () => {
      const r = await api('openWhatsApp', o.id);
      toast(r && r.textInLink === false
        ? 'اتفتح شات العميل، والرسالة اتنسخت — الصقها (Ctrl+V) وابعت'
        : 'اتفتح واتساب بالرسالة، ونسخة منها اتنسخت كمان', 'ok');
    });
  $('#dLabel', d).onclick = (e) => busy(e.target, () => api('printLabels', [o.id]));
  const manualOff = $('#dManualOff', d);
  if (manualOff)
    manualOff.onclick = (e) => {
      if (!confirm(t('المزامنة هترجع تعمل قيود {name} أوتوماتيك من الدفاتر. متأكد؟', { name: o.name }))) return;
      busy(e.target, async () => {
        const fresh = await api('books', 'markManual', o.legacyId, false);
        if (fresh) upsertOrders([fresh]);
        toast(t('اتشالت علامة القيود اليدوية ✓'), 'ok');
      });
    };
  const ship = $('#dShip', d);
  if (ship)
    ship.onclick = (e) => {
      if (!confirm(t('تأكيد شحن {name}؟', { name: o.name }))) return;
      busy(e.target, async () => {
        upsertOrders([await api('markShipped', o.id)]);
        toast(t('{name} اتعلّم إنه اتشحن ✓', { name: o.name }), 'ok');
      });
    };
}

// ---------------- export view ----------------
function exportCandidates() {
  const withShipped = $('#exShipped').checked;
  return [...state.orders.values()]
    .filter((o) => {
      const st = S.orderStatus(o);
      if (o.cancelledAt || o.tags.some((t) => t.toLowerCase() === 'bh-exported')) return false;
      return st === 'deposit' || (withShipped && st === 'shipped') || (state.exPreselect && state.exPreselect.has(o.id));
    })
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
}

// Amount and area follow the order (deposit recorded later, area saved later) until the user edits them here.
function exRow(o) {
  if (!state.ex.has(o.id)) {
    state.ex.set(o.id, {
      checked: state.exPreselect ? state.exPreselect.has(o.id) : true,
      notes: state.settings.bhNotes || '',
      phone: '',
      valueEdited: false,
      areaEdited: false,
    });
  }
  const r = state.ex.get(o.id);
  if (!r.valueEdited) r.value = S.codAmount(o);
  if (!r.areaEdited) {
    const g = guessFor(o);
    r.area = g.area;
    r.unsure = !g.confident;
  }
  return r;
}

function renderExport() {
  const list = exportCandidates();
  $('#exEmpty').classList.toggle('hidden', list.length > 0);
  const body = $('#exBody');
  body.innerHTML = '';
  for (const o of list) {
    const r = exRow(o);
    const tr = document.createElement('tr');
    const issues = state.exIssues.get(o.id);
    if (issues) tr.className = 'needs-fix';
    const phone = S.localPhone(o.phone);
    tr.innerHTML = `
      <td class="chk"><input type="checkbox" ${r.checked ? 'checked' : ''} data-k="checked"></td>
      <td><span class="ordname">${esc(o.name)}</span><div class="src">${esc(fmtDate(o.createdAt))}</div>${issues ? `<div class="fixnote">${esc(issuesText(issues))}</div>` : ''}</td>
      <td>${esc(o.customerName)}${phone
        ? `<div class="src" dir="ltr" class="ltr-val">${esc(phone)}</div>`
        : `<input class="phone" dir="ltr" inputmode="tel" data-phone placeholder="الموبايل ناقص" value="${esc(r.phone)}" data-k="phone">`}<div class="src">${esc([o.city, o.province].filter(Boolean).join(' - '))}</div></td>
      <td class="content-cell">${esc(S.itemsSummary(o))}</td>
      <td class="num">${S.pieceCount(o)}</td>
      <td class="area"></td>
      <td><input class="cod num" type="text" inputmode="decimal" autocomplete="off" data-num value="${esc(r.value)}" data-k="value"><div class="src">${esc(uiMoney(o.total))} − ${S.depositAmount(o)}</div></td>
      <td><input class="notes" value="${esc(r.notes)}" data-k="notes"></td>`;
    $('.area', tr).appendChild(
      areaCombo({ value: r.area, unsure: r.unsure, onSelect: (a) => { r.area = a; r.unsure = false; r.areaEdited = true; if (state.exIssues.has(o.id)) recheckRow(o, r, tr); } })
    );
    tr.addEventListener('input', (e) => {
      const k = e.target.dataset.k;
      if (!k) return;
      r[k] = k === 'checked' ? e.target.checked : e.target.value;
      if (k === 'value') r.valueEdited = true;
      if (k === 'checked') syncExAll();
      if (state.exIssues.has(o.id) && k !== 'checked') recheckRow(o, r, tr);
    });
    tr.dataset.id = o.id;
    body.appendChild(tr);
  }
  syncExAll();
}

function recheckRow(o, r, tr) {
  const areaSet = new Set(state.parsedAreas.map((a) => a.full));
  const [p] = S.exportProblems([{ id: o.id, name: o.name, area: r.area, phone: r.phone, value: r.value }], state.orders, areaSet);
  if (p) {
    state.exIssues.set(o.id, p.issues);
    const note = $('.fixnote', tr);
    if (note) note.textContent = issuesText(p.issues);
  } else {
    state.exIssues.delete(o.id);
    tr.classList.remove('needs-fix');
    const note = $('.fixnote', tr);
    if (note) note.remove();
  }
}

function syncExAll() {
  const list = exportCandidates();
  $('#exAll').checked = list.length > 0 && list.every((o) => exRow(o).checked);
  const n = list.filter((o) => exRow(o).checked).length;
  $('#exRun').textContent = t('تصدير {n} أوردر', { n });
}

async function runExport(btn) {
  const list = exportCandidates().filter((o) => exRow(o).checked);
  if (!list.length) return toast('اختار أوردرات الأول', 'err');
  const draft = list.map((o) => {
    const r = exRow(o);
    return { id: o.id, name: o.name, area: r.area, phone: r.phone, value: r.value };
  });
  const areaSet = new Set(state.parsedAreas.map((a) => a.full));
  const problems = S.exportProblems(draft, state.orders, areaSet);
  state.exIssues = new Map(problems.map((p) => [p.id, p.issues]));
  if (problems.length) {
    renderExport();
    toast(t('مش هينفع أصدّر قبل ما تصلّح:') + '\n' + problems.map((p) => `${p.name}: ${issuesText(p.issues)}`).join('\n'), 'err');
    const first = $('#exBody tr.needs-fix');
    if (first) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }
  const unsure = list.filter((o) => exRow(o).unsure);
  if (unsure.length && !confirm(t('فيه {n} أوردر منطقتهم تخمين مش مؤكد (العلامة البرتقالي): {names}', { n: unsure.length, names: unsure.map((o) => o.name).join(LIST_SEP) }) + '\n' + t('تكمّل التصدير؟'))) return;
  const rows = list.map((o) => {
    const r = exRow(o);
    return { id: o.id, name: o.name, area: r.area, phone: r.phone, value: Number(r.value), notes: r.notes };
  });
  await busy(btn, async () => {
    const res = await api('exportBlackHorse', rows);
    if (res.canceled) return;
    for (const id of rows.map((r) => r.id)) state.ex.delete(id);
    state.exIssues.clear();
    state.exPreselect = null;
    let msg = res.exported.length ? t('اتصدّر {n} أوردر ✓', { n: res.exported.length }) + '\n' + res.file : t('ماتصدّرش ولا أوردر');
    if (res.skipped.length) msg += '\n' + t('اتشال: {list}', { list: res.skipped.join(LIST_SEP) });
    toast(msg, res.exported.length ? 'ok' : 'err');
    renderExport();
    const toShip = res.toShip || [];
    if (toShip.length && confirm(t('أعلّم الأوردرات دي اتشحنت؟') + '\n' + t('{n} أوردر: {names}', { n: toShip.length, names: toShip.map((o) => o.name).join(LIST_SEP) }))) await doShipped(toShip.map((o) => o.id));
  });
}

// ---------------- message order form ----------------
async function loadProducts(force = false) {
  if (state.products && !force) return;
  const sel = $('#npProduct');
  sel.innerHTML = '<option>جاري تحميل المنتجات…</option>';
  try {
    state.products = await api('listProducts');
    sel.innerHTML =
      '<option value="">— اختار منتج —</option>' +
      state.products.map((p, i) => `<option value="${i}">${esc(p.title)}</option>`).join('');
  } catch (e) {
    sel.innerHTML = '<option>تعذّر تحميل المنتجات</option>';
    toast(e.message, 'err');
  }
  renderOptions();
}

function currentProduct() {
  const i = $('#npProduct').value;
  return i === '' || !state.products ? null : state.products[+i];
}

function renderOptions() {
  const p = currentProduct();
  const box = $('#npOptions');
  box.innerHTML = '';
  if (p) {
    for (const opt of p.options) {
      const label = document.createElement('label');
      label.textContent = opt.name;
      const s = document.createElement('select');
      s.dataset.opt = opt.name;
      s.innerHTML = opt.values.map((v) => `<option>${esc(v)}</option>`).join('');
      s.onchange = renderVariantInfo;
      label.appendChild(s);
      box.appendChild(label);
    }
  }
  renderVariantInfo();
}

function currentVariant() {
  const p = currentProduct();
  if (!p) return null;
  const chosen = Object.fromEntries($$('#npOptions select').map((s) => [s.dataset.opt, s.value]));
  return p.variants.find((v) => Object.entries(chosen).every(([k, val]) => v.options[k] === val)) || (p.options.length ? null : p.variants[0]);
}

function renderVariantInfo() {
  const v = currentVariant();
  const p = currentProduct();
  $('#npVariantInfo').textContent = !p ? '' : !v ? t('الاختيار ده مش موجود') : `${uiMoney(v.price)}${v.available ? '' : t(' — مش متاح للبيع')}`;
}

function renderLines() {
  $('#npLines').innerHTML = state.lines
    .map(
      (l, i) => `<tr><td>${esc(l.title)}${l.variantTitle ? ' - ' + esc(l.variantTitle) : ''}</td>
      <td class="num">× ${l.quantity}</td><td class="num">${esc(uiMoney(l.price * l.quantity))}</td>
      <td><button data-rm="${i}" class="ghost">✕</button></td></tr>`
    )
    .join('');
  renderTotals();
}

function renderTotals() {
  const sub = state.lines.reduce((s, l) => s + l.price * l.quantity, 0);
  const pieces = state.lines.reduce((s, l) => s + l.quantity, 0);
  const ship = Number($('#ncShipping').value) || 0;
  const d = S.depositSummary(sub + ship, pieces, state.settings.depositPerPiece || 200, $('#ncDeposit').value);
  let depositRows = `${t('العربون المطلوب')} <b>${esc(uiMoney(d.required))}</b><br>`;
  if (d.paid > 0) {
    depositRows += `${t('العربون المدفوع')} <b>− ${esc(uiMoney(d.paid))}</b><br>`;
    if (d.remaining > 0) depositRows += `<span class="warnline">${t('باقي من العربون')} <b>${esc(uiMoney(d.remaining))}</b></span><br>`;
  }
  $('#ncTotals').innerHTML = `
    ${t('المنتجات ({n} قطعة)', { n: pieces })} <b>${esc(uiMoney(sub))}</b><br>
    ${t('الشحن')} <b>${esc(uiMoney(ship))}</b><br>
    ${t('الإجمالي')} <b>${esc(uiMoney(sub + ship))}</b><br>
    ${depositRows}
    <span class="codline">${t('المطلوب تحصيله عند الاستلام')} <b>${esc(uiMoney(d.cod))}</b></span>
    ${d.paid > 0 && d.remaining > 0 ? `<span class="subnote">${esc(t('هيبقى {amount} لما باقي العربون يتدفع', { amount: uiMoney(d.codAfter) }))}</span>` : ''}`;
}

// Shipping follows the governorate (Black Horse price list in Settings). A price typed by hand
// stays until the governorate changes again.
function autoShipping({ force = false } = {}) {
  if (state.shipManual && !force) return;
  const code = $('#ncProvince').value;
  const r = A.shippingFor(state.parsedAreas, state.settings.shippingRates || {}, {
    provinceCode: code,
    province: (PROVINCES.find(([c]) => c === code) || [])[1] || '',
    city: $('#ncCity').value,
    address: $('#ncAddress').value,
  });
  const hint = $('#ncShipHint');
  if (r.price != null) {
    $('#ncShipping').value = r.price;
    hint.textContent = r.byArea ? t('سعر بلاك هورس لمنطقة {area} ({gov})', { area: r.area, gov: govName(r.gov) }) : t('سعر بلاك هورس لـ {gov}', { gov: govName(r.gov) });
    hint.classList.remove('warn');
  } else {
    $('#ncShipping').value = state.settings.defaultShipping ?? '';
    hint.textContent = r.gov ? t('مفيش سعر لـ {gov} في الإعدادات — اتحط السعر الافتراضي', { gov: govName(r.gov) }) : t('اتحط السعر الافتراضي');
    hint.classList.add('warn');
  }
  state.shipManual = false;
  renderTotals();
}

function resetForm() {
  state.lines = [];
  for (const id of ['ncName', 'ncPhone', 'ncAddress', 'ncCity', 'ncDeposit', 'ncNote']) $('#' + id).value = '';
  state.shipManual = false;
  renderLines();
  autoShipping({ force: true });
}

async function createOrder(btn) {
  const form = {
    lines: state.lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
    name: $('#ncName').value,
    phone: $('#ncPhone').value,
    address: $('#ncAddress').value,
    city: $('#ncCity').value,
    provinceCode: $('#ncProvince').value,
    shipping: $('#ncShipping').value,
    deposit: $('#ncDeposit').value,
    note: $('#ncNote').value,
  };
  if (!confirm(t('إنشاء الأوردر في Shopify؟'))) return;
  await busy(btn, async () => {
    const res = await api('createMessageOrder', form);
    upsertOrders([res.order]);
    if (res.financialStatus === 'PAID') toast(t('تنبيه: {name} ظاهر مدفوع في Shopify — راجعه', { name: res.orderName }), 'err');
    toast(t('اتعمل الأوردر {name} ✓', { name: res.orderName }), 'ok');
    resetForm();
    showView('orders');
    openDrawer(res.order.id);
  });
}

// ---------------- appearance ----------------
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const s = state.settings || {};
  const mode = s.theme === 'dark' || s.theme === 'light' ? s.theme : darkQuery.matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = mode;
  if (/^#[0-9a-f]{6}$/i.test(s.brandColor || '')) document.documentElement.style.setProperty('--brand', s.brandColor);
  else document.documentElement.style.removeProperty('--brand');
  try { localStorage.setItem('theme', JSON.stringify({ theme: s.theme, brandColor: s.brandColor })); } catch {}
}
darkQuery.addEventListener('change', applyTheme);

function fillAppearance() {
  const s = state.settings;
  $$('#sLang [data-lang-opt]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.langOpt === I.getLang())));
  $$('#sTheme [data-theme-opt]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.themeOpt === (s.theme || 'system'))));
  const color = (s.brandColor || '').toLowerCase();
  let preset = false;
  $$('#sBrand [data-color]').forEach((b) => {
    const on = b.dataset.color === color;
    preset = preset || on;
    b.setAttribute('aria-checked', String(on));
  });
  $('#sBrand .custom').setAttribute('aria-checked', String(!preset));
  $('#sBrandCustom').value = color || '#6e4b3b';
}

// Appearance changes apply and save at once (no Save button needed).
async function saveAppearance(partial) {
  state.settings = { ...state.settings, ...partial };
  applyTheme();
  fillAppearance();
  try {
    state.settings = await api('saveSettings', partial);
  } catch (e) {
    toast(e.message, 'err');
  }
}

// ---------------- settings ----------------
function fillSettings() {
  const s = state.settings;
  $('#sDomain').value = s.storeDomain || '';
  $('#sApiVersion').value = s.apiVersion || '';
  $('#sAuthMode').value = s.authMode || 'client';
  $('#sClientId').value = s.clientId || '';
  $('#sClientSecret').value = '';
  $('#sClientSecret').placeholder = s.clientSecretSet ? '•••••• (محفوظ)' : '';
  $('#sAdminToken').value = '';
  $('#sAdminToken').placeholder = s.adminTokenSet ? '•••••• (محفوظ)' : 'shpat_...';
  $('#sDeposit').value = s.depositPerPiece;
  $('#sShipping').value = s.defaultShipping;
  $('#sSender').value = s.senderName || '';
  $('#sWhatsapp').value = s.whatsappNumber || '';
  $('#sPayment').value = s.paymentNumber || '';
  $('#sBhNotes').value = s.bhNotes || '';
  $('#sSound').checked = !!s.sound;
  $('#sCourier').value = s.courierName || '';
  $('#sChaseDays').value = s.returnsChaseDays ?? 7;
  fillAppearance();
  renderRates();
  loadLoginItem();
  loadBackupHint();
  toggleAuthFields();
}

// Area prices being edited (area key → price); governorate prices are read from their inputs on save.
function renderRates() {
  const rates = state.settings.shippingRates || {};
  const byNorm = new Map(Object.entries(rates).filter(([k]) => !A.isAreaKey(k)).map(([g, p]) => [A.normalizeArabic(g), p]));
  $('#sRates').innerHTML = A.governorates(state.parsedAreas)
    .map((g) => {
      const v = byNorm.get(A.normalizeArabic(g));
      return `<label>${esc(govName(g))}<input type="text" inputmode="decimal" autocomplete="off" data-num data-gov="${esc(g)}" value="${v == null ? '' : v}" placeholder="—"></label>`;
    })
    .join('');
  state.zoneDraft = new Map(Object.entries(rates).filter(([k]) => A.isAreaKey(k)).map(([k, p]) => [A.areaKey(k), Number(p)]));
  renderZones();
  if (!state.zoneCombo) {
    state.zonePick = '';
    state.zoneCombo = areaCombo({ value: '', unsure: false, onSelect: (a) => { state.zonePick = a; } });
    $('#sZoneArea').appendChild(state.zoneCombo);
    $('input', state.zoneCombo).placeholder = 'ابحث عن المنطقة…';
  }
}

// Areas grouped by price, like the courier's own price list.
function renderZones() {
  const groups = new Map();
  for (const [k, p] of state.zoneDraft) {
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(k);
  }
  const prices = [...groups.keys()].sort((a, b) => a - b);
  $('#sZones').innerHTML = prices.length
    ? prices
        .map((p) => {
          const chips = groups.get(p)
            .sort((a, b) => a.localeCompare(b, 'ar'))
            .map((k) => {
              const m = /^\(\s*(.+?)\s*\)\s*(.*)$/.exec(k) || [k, '', k];
              return `<span class="chip">${esc(m[2])} <span class="gov">${esc(m[1])}</span><button data-rm-zone="${esc(k)}" title="${t('شيل المنطقة دي')}" aria-label="${t('شيل المنطقة دي')}">✕</button></span>`;
            })
            .join('');
          return `<div class="zone"><div class="zone-head">${t('سعر')} <input type="text" inputmode="decimal" autocomplete="off" data-num value="${p}" data-zone-price="${p}"> ${t('للمناطق دي')}<span class="muted">${t('{n} منطقة', { n: groups.get(p).length })}</span></div><div class="chips">${chips}</div></div>`;
        })
        .join('')
    : '<p class="hint">مفيش مناطق ليها سعر خاص.</p>';
}

async function saveRates(btn) {
  const rates = {};
  for (const inp of $$('#sRates input')) {
    if (inp.value.trim() === '') continue;
    const n = Number(inp.value);
    if (!Number.isFinite(n) || n < 0) return toast(t('سعر {gov} غلط', { gov: govName(inp.dataset.gov) }), 'err');
    rates[inp.dataset.gov] = n;
  }
  for (const [k, p] of state.zoneDraft) rates[k] = p;
  await busy(btn, async () => {
    state.settings = await api('saveSettings', { shippingRates: rates });
    renderRates();
    const govs = Object.keys(rates).filter((k) => !A.isAreaKey(k)).length;
    toast(t('اتحفظت أسعار الشحن: {govs} محافظة و {areas} منطقة ✓', { govs, areas: state.zoneDraft.size }), 'ok');
  });
}

async function loadLoginItem() {
  try {
    const li = await api('getLoginItem');
    $('#sLogin').checked = li.openAtLogin;
    $('#sLogin').disabled = !li.supported;
    $('#sLoginNA').classList.toggle('hidden', li.supported);
  } catch (e) {
    toast(e.message, 'err');
  }
}

function toggleAuthFields() {
  const token = $('#sAuthMode').value === 'token';
  $('#sTokenFields').classList.toggle('hidden', !token);
  $('#sClientFields').classList.toggle('hidden', token);
}

async function saveSettings(btn) {
  await busy(btn, async () => {
    state.settings = await api('saveSettings', {
      storeDomain: $('#sDomain').value,
      apiVersion: $('#sApiVersion').value,
      authMode: $('#sAuthMode').value,
      clientId: $('#sClientId').value,
      clientSecret: $('#sClientSecret').value,
      adminToken: $('#sAdminToken').value,
      depositPerPiece: $('#sDeposit').value,
      defaultShipping: $('#sShipping').value,
      senderName: $('#sSender').value,
      whatsappNumber: $('#sWhatsapp').value,
      paymentNumber: $('#sPayment').value,
      bhNotes: $('#sBhNotes').value,
      sound: $('#sSound').checked,
      courierName: $('#sCourier').value,
      returnsChaseDays: $('#sChaseDays').value,
    });
    fillSettings();
    toast('اتحفظت الإعدادات ✓', 'ok');
  });
}

// ---------------- navigation ----------------
function showView(name) {
  $$('.sidebar nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  if (name === 'export') renderExport();
  if (name === 'returns') renderReturns();
  if (name === 'settle') { renderSettle(); renderStatement(); }
  if (name === 'new') { loadProducts(); renderTotals(); }
  if (name === 'settings') fillSettings();
  if (name === 'books') renderBooks();
}

// ---------------- wiring ----------------
function wire() {
  $$('.sidebar nav button').forEach((b) => (b.onclick = () => showView(b.dataset.view)));

  $('#statusTabs').onclick = (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    state.filter = b.dataset.f;
    renderOrders();
  };
  $('#search').oninput = (e) => { state.search = e.target.value; renderOrders(); };
  $('#refresh').onclick = (e) => busy(e.target, async () => upsertOrders(await api('refreshOrders')));

  $('#ordersBody').onclick = (e) => {
    const chk = e.target.closest('[data-chk]');
    if (chk) {
      if (chk.checked) state.selected.add(chk.dataset.chk);
      else state.selected.delete(chk.dataset.chk);
      renderBulk();
      return;
    }
    const tr = e.target.closest('tr[data-id]');
    if (tr) openDrawer(tr.dataset.id);
  };
  $('#checkAll').onchange = (e) => {
    for (const o of filteredOrders()) e.target.checked ? state.selected.add(o.id) : state.selected.delete(o.id);
    renderOrders();
  };
  $('#bulkClear').onclick = () => { state.selected.clear(); renderOrders(); };
  $('#sBackfill').onclick = (e) => busy(e.target, async () => {
    const r = await api('backfillOrders');
    toast(r.added ? t('اتضاف {n} أوردر قديم ✓ الإجمالي دلوقتي {total}', { n: r.added, total: r.total }) : t('مفيش أوردرات ناقصة ✓ الإجمالي {total}', { total: r.total }), 'ok');
  });
  $('#bulkShipped').onclick = (e) => {
    const ids = shippable([...state.selected]);
    if (ids.length && confirm(t('تعليم {n} أوردر إنه اتشحن مع بلاك هورس؟', { n: ids.length }))) busy(e.target, () => doShipped(ids));
  };
  $('#bulkLabels').onclick = (e) => busy(e.target, () => api('printLabels', [...state.selected]));
  $('#bulkExport').onclick = () => {
    state.exPreselect = new Set(state.selected);
    state.ex.clear();
    showView('export');
  };

  $('#drawerBackdrop').onclick = closeDrawer;
  // a held-back refresh runs once focus leaves the field (after a combobox pick has finished)
  for (const id of ['#drawer', '#exBody']) $(id).addEventListener('focusout', () => setTimeout(flushStale, 250));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.openId) closeDrawer(); });

  $('#exShipped').onchange = renderExport;
  $('#exAll').onchange = (e) => {
    for (const o of exportCandidates()) exRow(o).checked = e.target.checked;
    renderExport();
  };
  $('#exRun').onclick = (e) => runExport(e.target);

  $('#npProduct').onchange = renderOptions;
  $('#npAdd').onclick = () => {
    const p = currentProduct();
    const v = currentVariant();
    const qty = Math.max(1, parseInt($('#npQty').value, 10) || 1);
    if (!p || !v) return toast('اختار منتج ومقاس/لون موجود', 'err');
    const existing = state.lines.find((l) => l.variantId === v.id);
    if (existing) existing.quantity += qty;
    else state.lines.push({ variantId: v.id, title: p.title, variantTitle: v.title === 'Default Title' ? '' : v.title, price: v.price, quantity: qty });
    $('#npQty').value = 1;
    renderLines();
  };
  $('#npLines').onclick = (e) => {
    const b = e.target.closest('[data-rm]');
    if (b) { state.lines.splice(+b.dataset.rm, 1); renderLines(); }
  };
  $('#ncShipping').oninput = () => {
    state.shipManual = true;
    const hint = $('#ncShipHint');
    hint.textContent = 'سعر متعدّل بإيدك';
    hint.classList.remove('warn');
    renderTotals();
  };
  $('#ncProvince').onchange = () => autoShipping({ force: true });
  $('#ncDeposit').oninput = renderTotals;
  $('#ncCity').addEventListener('change', () => autoShipping());
  $('#ncAddress').addEventListener('change', () => autoShipping());
  $('#ncProvince').innerHTML = PROVINCES.map(([c, n]) => `<option value="${c}">${esc(govName(n))}</option>`).join('');
  $('#ncCreate').onclick = (e) => createOrder(e.target);

  $('#sAuthMode').onchange = toggleAuthFields;
  $('#sRatesSave').onclick = (e) => saveRates(e.target);
  $('#sZones').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rm-zone]');
    if (!b) return;
    state.zoneDraft.delete(b.dataset.rmZone);
    renderZones();
  });
  // Changing a group's price moves every area in it (the courier changes prices per group).
  $('#sZones').addEventListener('change', (e) => {
    const inp = e.target.closest('[data-zone-price]');
    if (!inp) return;
    const from = Number(inp.dataset.zonePrice);
    const to = Number(inp.value);
    if (inp.value.trim() === '' || !Number.isFinite(to) || to < 0) { inp.value = from; return toast('السعر غلط', 'err'); }
    for (const [k, p] of state.zoneDraft) if (p === from) state.zoneDraft.set(k, to);
    renderZones();
  });
  $('#sZoneAdd').onclick = () => {
    const area = state.zonePick;
    const price = Number($('#sZonePrice').value);
    if (!area) return toast('اختار المنطقة من القايمة', 'err');
    if ($('#sZonePrice').value.trim() === '' || !Number.isFinite(price) || price < 0) return toast('اكتب السعر', 'err');
    state.zoneDraft.set(A.areaKey(area), price);
    state.zonePick = '';
    state.zoneCombo.setValue('');
    $('#sZonePrice').value = '';
    renderZones();
    toast('اتضافت — متنساش «حفظ الأسعار»', 'ok');
  };
  $('#sLogin').onchange = async (e) => {
    const want = e.target.checked;
    try {
      const li = await api('setLoginItem', want);
      e.target.checked = li.openAtLogin;
      toast(li.openAtLogin ? 'هيفتح لوحده مع تشغيل الجهاز ✓' : 'مش هيفتح لوحده مع تشغيل الجهاز', 'ok');
    } catch (err) {
      e.target.checked = !want;
      toast(err.message, 'err');
    }
  };
  $('#sSave').onclick = (e) => saveSettings(e.target);
  $('#sSave2').onclick = (e) => saveSettings(e.target);
  wireAfterShip();
  wireBooks();
  $('#sTest').onclick = (e) =>
    busy(e.target, async () => {
      const shop = await api('testConnection');
      toast(t('متصل بـ {name} ({domain}) — العملة {currency} ✓', { name: shop.name, domain: shop.myshopifyDomain, currency: shop.currencyCode }), 'ok');
    });
  // language: the sidebar button shows the other language
  const other = I.isEn() ? 'ar' : 'en';
  $('#langToggle').textContent = other === 'en' ? 'English' : 'العربية';
  $('#langToggle').lang = other;
  $('#langToggle').onclick = () => switchLanguage(other);
  $('#sLang').onclick = (e) => {
    const b = e.target.closest('[data-lang-opt]');
    if (b) switchLanguage(b.dataset.langOpt);
  };
  $('#sTheme').onclick = (e) => {
    const b = e.target.closest('[data-theme-opt]');
    if (b) saveAppearance({ theme: b.dataset.themeOpt });
  };
  $('#sBrand').onclick = (e) => {
    const b = e.target.closest('[data-color]');
    if (b) saveAppearance({ brandColor: b.dataset.color });
  };
  $('#sBrandCustom').oninput = (e) => { state.settings.brandColor = e.target.value; applyTheme(); };
  $('#sBrandCustom').onchange = (e) => saveAppearance({ brandColor: e.target.value });
  $('#sSoundTest').onclick = () => { const s = state.settings.sound; state.settings.sound = true; chime(); state.settings.sound = s; };

  window.satr.onOrdersUpdated((orders) => upsertOrders(orders));
  window.satr.onNewOrders((ids) => {
    ids.forEach((id) => state.newIds.add(id));
    chime();
    renderOrders();
  });
  window.satr.onOpenOrder((id) => { showView('orders'); openDrawer(id); });
  window.satr.onSyncStatus((s) => {
    const el = $('#sync');
    el.classList.toggle('ok', s.ok);
    el.classList.toggle('err', !s.ok);
    $('#syncText').textContent = s.ok
      ? t('متزامن · {time} · {n} أوردر', { time: new Date(s.at).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' }), n: s.count })
      : t('خطأ في المزامنة: {error}', { error: s.error });
  });
}

async function init() {
  wire();
  try {
    state.settings = await api('getSettings');
    const lang = state.settings.language === 'en' ? 'en' : 'ar';
    if (lang !== cachedLang) {
      try { localStorage.setItem('lang', lang); } catch {}
      return reloadWindow();
    }
    applyTheme();
    state.parsedAreas = A.parseAreas(await api('listAreas'));
    upsertOrders(await api('listOrders'));
  } catch (e) {
    toast(e.message, 'err');
  }
  const configured = state.settings.authMode === 'token' ? state.settings.adminTokenSet : state.settings.clientId && state.settings.clientSecretSet;
  if (!configured) {
    showView('settings');
    toast('أهلاً! حط بيانات Shopify الأول عشان الأوردرات تظهر', '');
    $('#syncText').textContent = 'مش متصل — كمّل الإعدادات';
  }
  resetForm();
  initAccounting();
}

init();
