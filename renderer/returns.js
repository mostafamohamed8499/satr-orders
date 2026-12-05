/* Satr Orders — after shipping: delivered / returned / return received / COD settlement.
 * Loaded before app.js; uses its globals (state, t, api, busy, toast, esc, uiMoney, fmtDate, $, $$, ...)
 * only from functions that run after app.js has loaded. Logic lives in src/shared/lifecycle.js. */
'use strict';

const L = window.SatrLifecycle;

// ---------------- small dialog ----------------
/**
 * Show a confirmation dialog. html = form fields; read(body) returns the values or throws (Arabic
 * text) to keep the dialog open. Resolves with the values, or null when cancelled.
 */
function askModal({ title, html = '', okText, read = () => ({}), onOpen = null }) {
  const modal = $('#modal');
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  if (onOpen) onOpen($('#modalBody'));
  $('#modalOk').textContent = okText || t('تأكيد');
  modal.classList.remove('hidden');
  const first = $('#modalBody input, #modalBody select');
  setTimeout(() => (first || $('#modalOk')).focus(), 30);
  return new Promise((resolve) => {
    const done = (v) => {
      modal.classList.add('hidden');
      $('#modalOk').onclick = null;
      $('#modalCancel').onclick = null;
      modal.onkeydown = null;
      resolve(v);
    };
    $('#modalOk').onclick = () => {
      try {
        done(read($('#modalBody')));
      } catch (e) {
        toast(t(e.message), 'err');
      }
    };
    $('#modalCancel').onclick = () => done(null);
    modal.onkeydown = (e) => {
      if (e.key === 'Escape') done(null);
      if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') $('#modalOk').click();
    };
  });
}

const todayIso = () => new Date().toISOString().slice(0, 10);
const daysAgoIso = (n) => new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
const dayLabel = (iso) => (iso ? new Date(iso).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');

function reportResult(res, okMsg) {
  const lines = [];
  if (res.done && res.done.length) lines.push(okMsg || t('اتعمل {n} أوردر ✓', { n: res.done.length }));
  for (const s of res.skipped || []) lines.push(`${s.name}: ${s.reason}`);
  for (const s of res.restockErrors || []) lines.push(t('{name}: ما رجعش للمخزون — {reason}', { name: s.name, reason: s.reason }));
  toast(lines.join('\n') || t('ماتعملش حاجة'), res.done && res.done.length && !(res.skipped || []).length ? 'ok' : res.done && res.done.length ? '' : 'err');
}

// ---------------- actions (used by the orders list, the drawer and the tabs) ----------------
async function doDelivered(ids, btn) {
  if (!confirm(t('تعليم {n} أوردر إنه اتسلّم واتدفع؟', { n: ids.length }))) return;
  await busy(btn, async () => reportResult(await api('applyLifecycle', ids, 'delivered'), t('اتعلّم {n} أوردر إنه اتسلّم ✓', { n: ids.length })));
}

async function doReturned(ids, btn) {
  const options = L.RETURN_REASONS.map((r) => `<option value="${r.key}">${esc(t(r.label))}</option>`).join('');
  const v = await askModal({
    title: t('مرتجع ({n} أوردر)', { n: ids.length }),
    html: `<label>${t('سبب المرتجع')}<select id="mReason"><option value="">${t('— اختاري —')}</option>${options}</select></label>`,
    okText: t('تعليم مرتجع'),
    read: (b) => {
      const reason = $('#mReason', b).value;
      if (!reason) throw new Error('اختاري سبب المرتجع');
      return { reason };
    },
  });
  if (!v) return;
  await busy(btn, async () => reportResult(await api('applyLifecycle', ids, 'returned', v)));
}

async function doReceived(ids, btn) {
  const v = await askModal({
    title: t('استلام المرتجع ({n} أوردر)', { n: ids.length }),
    html: `<p class="hint top">${t('علّمي إن الشحنة رجعتلك فعلاً من شركة الشحن.')}</p>
      <label class="inline"><input type="checkbox" id="mRestock" checked /> ${t('أرجّع القطع للمخزون في Shopify؟')}</label>`,
    okText: t('اتستلم'),
    read: (b) => ({ restock: $('#mRestock', b).checked }),
  });
  if (!v) return;
  await busy(btn, async () => {
    const res = await api('applyLifecycle', ids, 'returnReceived', v);
    reportResult(res, v.restock
      ? t('اتستلم {n} مرتجع ✓ ورجع {pieces} قطعة للمخزون', { n: res.done.length, pieces: res.restockedPieces })
      : t('اتستلم {n} مرتجع ✓', { n: res.done.length }));
  });
}

async function doRestock(ids, btn) {
  if (!confirm(t('أرجّع قطع {n} أوردر للمخزون في Shopify؟', { n: ids.length }))) return;
  await busy(btn, async () => {
    const r = await api('restockOrders', ids);
    const lines = [t('رجع {pieces} قطعة للمخزون ✓', { pieces: r.pieces }), ...r.errors.map((e) => `${e.name}: ${e.reason}`)];
    toast(lines.join('\n'), r.errors.length ? 'err' : 'ok');
  });
}

/** received: what arrived (prefilled) — shown only when the books are signed in. */
function settleFields(defaultRef = '', received = null) {
  const books = received != null && booksOn();
  return `<div class="row2">
      <label>${t('تاريخ التحصيل')}<input id="mDate" type="date" value="${todayIso()}" max="${todayIso()}" /></label>
      <label>${t('رقم التحويل / المرجع')}<input id="mRef" value="${esc(defaultRef)}" autocomplete="off" /></label>
    </div>
    ${books ? `<div class="row2">
      <label>${t('التحويل نزل على')}<select id="mWallet">${walletOptions('bank')}</select></label>
      <label>${t('المبلغ اللي نزل فعلاً')}<input id="mReceived" type="text" inputmode="decimal" data-num value="${esc(String(received))}" /></label>
    </div><p class="hint">${t('للحسابات: الفرق بين المطلوب واللي نزل بيتسجّل مصاريف شحن وتحصيل.')}</p>` : ''}`;
}
const readSettle = (b) => {
  const date = $('#mDate', b).value;
  if (!date) throw new Error('تاريخ التحصيل غلط');
  const out = { date, ref: $('#mRef', b).value.trim() };
  if ($('#mWallet', b)) {
    const r = S.toLatinDigits($('#mReceived', b).value).trim().replace(/[٬,\s]/g, '');
    if (!/^\d+(\.\d{1,4})?$/.test(r)) throw new Error('المبلغ غلط');
    out.wallet = $('#mWallet', b).value;
    out.received = r;
  }
  return out;
};

async function doSettle(ids, btn) {
  const orders = ids.map((id) => state.orders.get(id)).filter(Boolean);
  const total = orders.reduce((s, o) => s + S.codAmount(o), 0);
  const v = await askModal({
    title: t('اتحصّل {n} أوردر — {amount}', { n: ids.length, amount: uiMoney(total) }),
    html: settleFields('', total),
    okText: t('اتحصّل'),
    read: readSettle,
  });
  if (!v) return;
  await busy(btn, async () => {
    const res = await api('applyLifecycle', ids, 'settled', { date: v.date, ref: v.ref });
    reportResult(res);
    if (v.wallet && res.done && res.done.length) {
      const expected = L.settledCod(orders, res.done);
      // The books key is a fingerprint of these orders and amounts (س6); the ref is only the entry's text.
      const lines = orders.filter((o) => res.done.includes(o.name)).map((o) => ({ orderId: o.legacyId, collected: S.codAmount(o), fees: 0 }));
      await bkSettle({ ref: v.ref || `${v.date}:${orders.map((o) => o.name).join(',')}`.slice(0, 200), day: v.date, wallet: v.wallet, received: v.received, feeColumns: false, expectedCod: expected, lines });
    }
  });
}

// ---------------- repeat refusers ----------------
function refuserNote(o) {
  if (L.stateOf(o).returned) return [];
  return L.warningFor(o, state.refIdx || new Map());
}

function refuserChip(o) {
  const prev = refuserNote(o);
  if (!prev.length) return '';
  const names = prev.map((p) => p.name).join(LIST_SEP);
  return ` <span class="riskchip" title="${esc(t('العميلة دي رجّعت قبل كده: {names}', { names }))}">${t('رجّعت قبل كده')}</span>`;
}

// ---------------- drawer card ----------------
/** Red card at the top of the drawer when this customer refused an order before. */
function drawerRiskHtml(o) {
  const prev = refuserNote(o);
  if (!prev.length) return '';
  return `<div class="card risk"><h3>${t('تنبيه: العميلة دي رجّعت قبل كده')}</h3>${prev
    .map((p) => `<div>${esc(p.name)} — ${esc(t(L.REASON_LABEL[p.reason] || ''))}${p.returnedAt ? ' · ' + esc(dayLabel(p.returnedAt)) : ''}</div>`)
    .join('')}<p class="hint">${t('اتأكدي إن العربون اتدفع قبل الشحن.')}</p></div>`;
}

function drawerLifecycleHtml(o) {
  const s = L.stateOf(o);
  if (!s.shipped || s.cancelled) return '';
  const rows = [];
  const btns = [];
  if (s.delivered) {
    rows.push(`<dt>${t('اتسلّم')}</dt><dd>${esc(dayLabel(o.deliveredAt))}</dd>`);
    if (s.settled) rows.push(`<dt>${t('اتحصّل')}</dt><dd>${esc(dayLabel(o.settledAt))}${o.settlementRef ? ' · ' + esc(o.settlementRef) : ''}</dd>`);
    else btns.push(`<button class="primary" data-life="settled">${t('اتحصّل…')}</button>`);
  } else if (s.returned) {
    rows.push(`<dt>${t('مرتجع')}</dt><dd>${esc(t(L.REASON_LABEL[o.returnReason] || 'سبب تاني'))} · ${esc(dayLabel(o.returnedAt))}</dd>`);
    if (s.returnReceived) {
      rows.push(`<dt>${t('اتستلم')}</dt><dd>${esc(dayLabel(o.returnReceivedAt))}${o.restocked ? ' · ' + t('رجع للمخزون') : ''}</dd>`);
      if (!o.restocked) btns.push(`<button data-life="restock">${t('رجّع للمخزون')}</button>`);
    } else btns.push(`<button class="primary" data-life="returnReceived">${t('اتستلم المرتجع')}</button>`);
  } else {
    btns.push(`<button class="ok" data-life="delivered">${t('اتسلّم واتدفع')}</button>`);
    btns.push(`<button data-life="returned">${t('مرتجع…')}</button>`);
  }
  return `<div class="card"><h3>${t('بعد الشحن')}</h3>${rows.length ? `<dl class="kv">${rows.join('')}</dl>` : ''}${btns.length ? `<div class="btnrow">${btns.join('')}</div>` : ''}</div>`;
}

function wireDrawerLifecycle(d, o) {
  for (const b of $$('[data-life]', d)) {
    b.onclick = () => {
      const a = b.dataset.life;
      if (a === 'delivered') doDelivered([o.id], b);
      else if (a === 'returned') doReturned([o.id], b);
      else if (a === 'returnReceived') doReceived([o.id], b);
      else if (a === 'settled') doSettle([o.id], b);
      else if (a === 'restock') doRestock([o.id], b);
    };
  }
}

// ---------------- returns tab ----------------
function areaLabel(o) {
  if (o.bhArea) return o.bhArea.trim().replace(/^\(\s*(.+?)\s*\)\s*/, (m, g) => govName(g) + ' · ');
  return [o.city, govName(o.province || '')].filter(Boolean).join(' · ');
}

function renderStats() {
  const st = L.returnStats([...state.orders.values()], state.statsDays);
  const pct = (v) => `${v}%`;
  $('#rStats').innerHTML = `
    <div class="statcard main">
      <div class="seg" role="radiogroup" aria-label="${t('الفترة')}">
        <button type="button" data-days="30" role="radio" aria-checked="${state.statsDays === 30}">${t('آخر 30 يوم')}</button>
        <button type="button" data-days="90" role="radio" aria-checked="${state.statsDays === 90}">${t('آخر 90 يوم')}</button>
      </div>
      <div class="big num">${pct(st.rate)}</div>
      <div class="muted">${t('نسبة المرتجع: {returned} من {outcomes} أوردر وصلوا لنتيجة', { returned: st.returned, outcomes: st.outcomes })}</div>
    </div>
    <div class="statcard">
      <h4>${t('أكتر المحافظات مرتجع')}</h4>
      ${st.byGov.length
        ? st.byGov.map((g) => `<div class="bar"><span>${esc(govName(g.gov))}</span><span class="num">${pct(g.rate)} <span class="muted">(${g.returned}/${g.total})</span></span><i style="--w:${Math.min(100, g.rate)}%"></i></div>`).join('')
        : `<p class="hint">${t('محتاج 3 أوردرات على الأقل في المحافظة')}</p>`}
    </div>
    <div class="statcard">
      <h4>${t('أكتر الأسباب')}</h4>
      ${st.reasons.length
        ? st.reasons.map((r) => `<div class="bar"><span>${esc(t(r.label))}</span><span class="num">${r.count}</span><i style="--w:${Math.round((r.count / st.returned) * 100)}%"></i></div>`).join('')
        : `<p class="hint">${t('مفيش مرتجعات في الفترة دي')}</p>`}
    </div>`;
}

function renderReturns() {
  if (!$('#view-returns').classList.contains('active')) return;
  const lists = L.returnsLists([...state.orders.values()]);
  $('#rCountTransit').textContent = lists.inTransit.length;
  $('#rCountReceived').textContent = lists.received.length;
  $$('#rTabs [data-rtab]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.rtab === state.returnsTab)));
  renderStats();
  const transit = state.returnsTab === 'transit';
  const list = transit ? lists.inTransit : lists.received;
  for (const id of [...state.rSelected]) if (!list.some((o) => o.id === id)) state.rSelected.delete(id);
  const chase = Number(state.settings.returnsChaseDays) || 7;
  $('#rWhenHead').textContent = transit ? t('من كام يوم') : t('اتستلم يوم');
  $('#rEmpty').classList.toggle('hidden', list.length > 0);
  $('#rBody').innerHTML = list
    .map((o) => {
      const days = L.daysSince(o.returnedAt || o.updatedAt);
      const late = transit && days > chase;
      return `<tr data-id="${esc(o.id)}" class="${late ? 'late' : ''}">
        <td class="chk"><input type="checkbox" data-rchk="${esc(o.id)}" ${state.rSelected.has(o.id) ? 'checked' : ''}></td>
        <td><span class="ordname">${esc(o.name)}</span><div class="src">${esc(fmtDate(o.createdAt))}</div></td>
        <td class="clip"><span class="who">${esc(o.customerName) || '—'}</span><span class="where" dir="ltr">${esc(S.localPhone(o.phone))}</span></td>
        <td class="clip"><span>${esc(areaLabel(o))}</span></td>
        <td>${esc(t(L.REASON_LABEL[o.returnReason] || 'سبب تاني'))}</td>
        <td class="num">${S.depositAmount(o) ? esc(uiMoney(S.depositAmount(o))) : '—'}</td>
        <td class="num">${transit ? (late ? `<b>${t('{n} يوم', { n: days })}</b>` : t('{n} يوم', { n: days })) : esc(dayLabel(o.returnReceivedAt))}</td>
        <td>${transit ? '' : o.restocked ? `<span class="badge small">${t('رجع للمخزون')}</span>` : ''}</td>
      </tr>`;
    })
    .join('');
  $('#rAll').checked = list.length > 0 && list.every((o) => state.rSelected.has(o.id));
  $('#rBulk').classList.toggle('hidden', state.rSelected.size === 0);
  $('#rBulkCount').textContent = t('{n} أوردر مختار', { n: state.rSelected.size });
  $('#rReceive').classList.toggle('hidden', !transit);
  $('#rRestock').classList.toggle('hidden', transit);
}

// ---------------- settlement tab ----------------
function renderSettle() {
  if (!$('#view-settle').classList.contains('active')) return;
  const groups = L.settlementSummary([...state.orders.values()], state.settings.courierName || 'بلاك هورس');
  $('#stSummary').innerHTML = groups.length
    ? groups
        .map((g) => `<div class="statcard main owe">
          <div class="muted">${t('مستحق من {courier}', { courier: esc(g.courier) })}</div>
          <div class="big num">${esc(uiMoney(g.total))}</div>
          <div class="muted">${t('{n} أوردر اتسلّم ولسه ما اتحصّلش · أقدم واحد من {days} يوم', { n: g.orders.length, days: L.daysSince(g.oldest) })}</div>
        </div>`)
        .join('')
    : `<div class="statcard main"><div class="muted">${t('مفيش فلوس مستحقة على شركة الشحن دلوقتي ✓')}</div></div>`;
  const due = groups.flatMap((g) => g.orders);
  for (const id of [...state.stSelected]) if (!due.some((o) => o.id === id)) state.stSelected.delete(id);
  $('#stEmpty').classList.toggle('hidden', due.length > 0);
  $('#stBody').innerHTML = due
    .map((o) => `<tr data-id="${esc(o.id)}">
        <td class="chk"><input type="checkbox" data-stchk="${esc(o.id)}" ${state.stSelected.has(o.id) ? 'checked' : ''}></td>
        <td><span class="ordname">${esc(o.name)}</span></td>
        <td class="clip"><span class="who">${esc(o.customerName) || '—'}</span><span class="where" dir="ltr">${esc(S.localPhone(o.phone))}</span></td>
        <td class="num">${esc(dayLabel(o.deliveredAt))}</td>
        <td class="num">${esc(uiMoney(o.total))}</td>
        <td class="num muted">${S.depositAmount(o) ? esc(uiMoney(S.depositAmount(o))) : '—'}</td>
        <td class="num"><b>${esc(uiMoney(S.codAmount(o)))}</b></td>
      </tr>`)
    .join('');
  $('#stAll').checked = due.length > 0 && due.every((o) => state.stSelected.has(o.id));
  const sel = due.filter((o) => state.stSelected.has(o.id));
  $('#stBulk').classList.toggle('hidden', sel.length === 0);
  $('#stBulkCount').textContent = t('{n} أوردر مختار — {amount}', { n: sel.length, amount: uiMoney(sel.reduce((s, o) => s + S.codAmount(o), 0)) });
}

// ---------------- courier statement import ----------------
const STATUS_TEXT = {
  matched: 'متطابق',
  diff: 'المبلغ مختلف',
  unmatched: 'مش لاقي الأوردر',
  settled: 'اتحصّل قبل كده',
  blocked: 'مينفعش',
};

async function importStatement(btn) {
  const file = await busy(btn, () => api('openStatement'));
  if (!file) return;
  const parsed = L.parseStatement(file.table);
  if (parsed.missing.length) {
    return toast(t('مش لاقي عمود رقم الأوردر/الموبايل أو عمود المبلغ المحصّل في الملف. الأعمدة اللي لقيتها: {cols}', { cols: parsed.headers.join(LIST_SEP) || '—' }), 'err');
  }
  let matches = L.matchStatement(parsed.rows, [...state.orders.values()]);
  // Orders older than what the app keeps in memory: ask Shopify for them by number, then match again.
  const missing = [...new Set(matches.filter((m) => m.status === 'unmatched' && /^\d+$/.test(m.order)).map((m) => m.order))];
  if (missing.length) {
    try {
      upsertOrders(await api('ordersByNumbers', missing));
      matches = L.matchStatement(parsed.rows, [...state.orders.values()]);
    } catch (e) {
      toast(e.message, 'err');
    }
  }
  const feeColumns = ['shippingFee', 'codFee', 'returnFee'].some((f) => parsed.mapping[f] !== undefined);
  state.statement = { fileName: file.fileName, errors: parsed.errors, matches, feeColumns, picked: new Set(matches.filter((m) => m.status === 'matched').map((m) => m.line)) };
  renderStatement();
}

function renderStatement() {
  const st = state.statement;
  const box = $('#stStatement');
  $('#stDue').classList.toggle('hidden', !!st);
  box.classList.toggle('hidden', !st);
  if (!st) return;
  const count = (s) => st.matches.filter((m) => m.status === s).length;
  const picked = st.matches.filter((m) => st.picked.has(m.line));
  const pickedTotal = picked.reduce((s, m) => s + m.collected, 0);
  box.innerHTML = `
    <div class="card">
      <h3>${t('كشف حساب: {file}', { file: esc(st.fileName) })}</h3>
      <div class="chips">
        <span class="chip ok">${t('متطابق')} ${count('matched')}</span>
        <span class="chip warn">${t('المبلغ مختلف')} ${count('diff')}</span>
        <span class="chip bad">${t('مش لاقي الأوردر')} ${count('unmatched')}</span>
        <span class="chip">${t('اتحصّل قبل كده')} ${count('settled')}</span>
        ${count('blocked') ? `<span class="chip bad">${t('مينفعش')} ${count('blocked')}</span>` : ''}
        ${st.errors.length ? `<span class="chip bad">${t('سطور فيها مبالغ مش مفهومة: {lines}', { lines: st.errors.map((e) => e.line).join(LIST_SEP) })}</span>` : ''}
      </div>
      <p class="hint">${t('الأوردرات المتطابقة متعلّمة. المبلغ المختلف مش متعلّم: راجعيه وعلّميه لو تمام. الأوردر اللي لسه متعلّم «تم الشحن» بس هيتعلّم «اتسلّم» الأول.')}</p>
    </div>
    <div class="tablewrap">
      <table class="orders statementtbl">
        <thead><tr><th class="chk"></th><th>${t('سطر')}</th><th>${t('الأوردر')}</th><th>${t('اتعرف بـ')}</th><th>${t('المحصّل في الكشف')}</th><th>${t('المتوقع')}</th><th>${t('الفرق')}</th><th>${t('الحالة')}</th></tr></thead>
        <tbody>${st.matches
          .map((m) => {
            const can = m.status === 'matched' || m.status === 'diff';
            return `<tr class="st-${m.status}">
              <td class="chk"><input type="checkbox" data-stline="${m.line}" ${st.picked.has(m.line) ? 'checked' : ''} ${can ? '' : 'disabled'}></td>
              <td class="num muted">${m.line}</td>
              <td>${m.orderName ? `<span class="ordname">${esc(m.orderName)}</span>` : esc(m.order || m.phone || '—')}</td>
              <td class="muted">${m.by === 'phone' ? t('الموبايل') : m.by === 'order' ? t('رقم الأوردر') : '—'}</td>
              <td class="num">${esc(uiMoney(m.collected))}</td>
              <td class="num">${m.expected != null ? esc(uiMoney(m.expected)) : '—'}</td>
              <td class="num ${m.diff ? 'neg' : ''}" dir="ltr">${m.diff ? (m.diff > 0 ? '+' : '−') + Math.abs(m.diff) : m.expected != null ? '0' : '—'}</td>
              <td><span class="badge small">${t(STATUS_TEXT[m.status])}</span>${m.why ? ` <span class="muted">${esc(t(m.why))}</span>` : ''}${m.needsDelivered ? ` <span class="muted">${t('هيتعلّم اتسلّم')}</span>` : ''}</td>
            </tr>`;
          })
          .join('')}</tbody>
      </table>
    </div>
    <div class="card settlebar">
      ${settleFields(st.fileName.replace(/\.(xlsx|csv)$/i, ''), statementBooks(st).received)}
      <div class="actions">
        <button class="primary" id="stConfirm" ${picked.length ? '' : 'disabled'}>${t('تأكيد تحصيل {n} أوردر — {amount}', { n: picked.length, amount: uiMoney(pickedTotal) })}</button>
        <button class="ghost" id="stCancel">${t('إلغاء')}</button>
      </div>
    </div>`;
  box.onchange = (e) => {
    const line = e.target.dataset.stline;
    if (!line) return;
    if (e.target.checked) st.picked.add(+line);
    else st.picked.delete(+line);
    renderStatement();
  };
  $('#stCancel').onclick = () => { state.statement = null; renderStatement(); renderSettle(); };
  $('#stConfirm').onclick = (e) =>
    busy(e.target, async () => {
      const v = readSettle(box);
      const items = st.matches.filter((m) => st.picked.has(m.line)).map((m) => ({ id: m.orderId, needsDelivered: !!m.needsDelivered }));
      const res = await api('settleFromStatement', items, v.date, v.ref);
      reportResult(res, t('اتحصّل {n} أوردر ✓', { n: res.done.length }));
      if (v.wallet && res.done && res.done.length) {
        const sb = statementBooks(st);
        const lines = statementLines(st, res.done);
        await bkSettle({ ref: v.ref || st.fileName, day: v.date, wallet: v.wallet, received: v.received, ...sb.fees, feeColumns: st.feeColumns, expectedCod: sb.expected, diffs: sb.diffs, lines });
      }
      state.statement = null;
      renderStatement();
      renderSettle();
    });
}

/**
 * What the picked statement lines mean for the books: the fees (from the statement's columns; return
 * fees from every line, returned orders included), the COD expected, and what should have arrived.
 */
function statementBooks(st) {
  const picked = st.matches.filter((m) => st.picked.has(m.line));
  const sum = (rows, f) => Math.round(rows.reduce((s, m) => s + (Number(m[f]) || 0), 0) * 100) / 100;
  const fees = { shippingFees: sum(picked, 'shippingFee'), codFees: sum(picked, 'codFee'), returnFees: sum(st.matches, 'returnFee') };
  const collected = sum(picked, 'collected');
  const received = st.feeColumns ? Math.round((collected - fees.shippingFees - fees.codFees - fees.returnFees) * 100) / 100 : collected;
  return {
    fees,
    expected: sum(picked, 'expected'),
    received: Math.max(0, received),
    diffs: picked.filter((m) => Math.abs(m.diff || 0) >= 0.01).map((m) => ({ orderId: m.orderId, order: m.orderName, diff: m.diff })),
  };
}

/**
 * The statement's lines for the books fingerprint (س6): each settled order with what was collected
 * and its fees, plus every line that only charged a return fee. A corrected statement for the same
 * orders with other amounts gets another key; the exact same statement the same key.
 */
function statementLines(st, doneNames) {
  const done = new Set(doneNames || []);
  const n = (v) => Number(v) || 0;
  const out = st.matches.filter((m) => st.picked.has(m.line) && done.has(m.orderName))
    .map((m) => ({ orderId: m.orderId, collected: n(m.collected), fees: n(m.shippingFee) + n(m.codFee) + n(m.returnFee) }));
  for (const m of st.matches) {
    if (st.picked.has(m.line) || !n(m.returnFee)) continue;
    out.push({ orderId: m.orderId || `line:${m.orderName || m.line}`, collected: 0, fees: n(m.returnFee) });
  }
  return out;
}

// ---------------- Excel reports ----------------
async function exportReport(kind, btn) {
  const v = await askModal({
    title: kind === 'settlements' ? t('تصدير التحصيل') : t('تصدير المرتجعات'),
    html: `<div class="row2">
        <label>${t('من')}<input id="mFrom" type="date" value="${daysAgoIso(30)}" /></label>
        <label>${t('إلى')}<input id="mTo" type="date" value="${todayIso()}" /></label>
      </div>`,
    okText: t('تصدير'),
    read: (b) => {
      const from = $('#mFrom', b).value;
      const to = $('#mTo', b).value;
      if (from && to && from > to) throw new Error('تاريخ البداية بعد تاريخ النهاية');
      return { from, to };
    },
  });
  if (!v) return;
  await busy(btn, async () => {
    const r = await api('exportReport', kind, v.from, v.to);
    if (r) toast(t('اتصدّر {n} سطر ✓', { n: r.count }) + '\n' + r.file, 'ok');
  });
}

// ---------------- hooks called from app.js ----------------
function updateAfterShip() {
  state.refIdx = L.refuserIndex([...state.orders.values()]);
  const transit = L.returnsLists([...state.orders.values()]).inTransit;
  const chase = Number(state.settings.returnsChaseDays) || 7;
  const late = transit.filter((o) => L.daysSince(o.returnedAt || o.updatedAt) > chase).length;
  const badge = $('#navReturns');
  badge.textContent = late || '';
  badge.title = late ? t('{n} مرتجع متأخر', { n: late }) : '';
  badge.classList.toggle('hidden', !late);
  renderReturns();
  if (!state.statement) renderSettle();
}

function wireAfterShip() {
  Object.assign(state, { returnsTab: 'transit', rSelected: new Set(), stSelected: new Set(), statsDays: 30, statement: null, refIdx: new Map() });

  $('#bulkDelivered').onclick = (e) => doDelivered([...state.selected], e.target);
  $('#bulkReturned').onclick = (e) => doReturned([...state.selected], e.target);

  $('#rTabs').onclick = (e) => {
    const b = e.target.closest('[data-rtab]');
    if (!b) return;
    state.returnsTab = b.dataset.rtab;
    state.rSelected.clear();
    renderReturns();
  };
  $('#rStats').onclick = (e) => {
    const b = e.target.closest('[data-days]');
    if (!b) return;
    state.statsDays = Number(b.dataset.days);
    renderStats();
  };
  $('#rBody').onclick = (e) => {
    const c = e.target.closest('[data-rchk]');
    if (c) {
      if (c.checked) state.rSelected.add(c.dataset.rchk);
      else state.rSelected.delete(c.dataset.rchk);
      return renderReturns();
    }
    const tr = e.target.closest('tr[data-id]');
    if (tr) openDrawer(tr.dataset.id);
  };
  $('#rAll').onchange = (e) => {
    const lists = L.returnsLists([...state.orders.values()]);
    for (const o of state.returnsTab === 'transit' ? lists.inTransit : lists.received) e.target.checked ? state.rSelected.add(o.id) : state.rSelected.delete(o.id);
    renderReturns();
  };
  $('#rReceive').onclick = (e) => doReceived([...state.rSelected], e.target);
  $('#rRestock').onclick = (e) => doRestock([...state.rSelected], e.target);
  $('#rClear').onclick = () => { state.rSelected.clear(); renderReturns(); };
  $('#rExport').onclick = (e) => exportReport('returns', e.target);

  $('#stBody').onclick = (e) => {
    const c = e.target.closest('[data-stchk]');
    if (c) {
      if (c.checked) state.stSelected.add(c.dataset.stchk);
      else state.stSelected.delete(c.dataset.stchk);
      return renderSettle();
    }
    const tr = e.target.closest('tr[data-id]');
    if (tr) openDrawer(tr.dataset.id);
  };
  $('#stAll').onchange = (e) => {
    for (const g of L.settlementSummary([...state.orders.values()], '')) for (const o of g.orders) e.target.checked ? state.stSelected.add(o.id) : state.stSelected.delete(o.id);
    renderSettle();
  };
  $('#stSettle').onclick = (e) => doSettle([...state.stSelected], e.target);
  $('#stClear').onclick = () => { state.stSelected.clear(); renderSettle(); };
  $('#stImport').onclick = (e) => importStatement(e.target);
  $('#stExport').onclick = (e) => exportReport('settlements', e.target);
}
