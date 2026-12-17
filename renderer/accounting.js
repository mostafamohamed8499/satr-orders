/* Satr Orders — accounting connection in Settings: Supabase project, sign-in, offline queue,
 * daily backup and restore. Every Supabase call happens in the main process (src/main/accounting.js).
 * Loaded before app.js; uses its globals ($, t, api, busy, toast, esc, askModal, showView, LOCALE)
 * only from functions that run after app.js has loaded. */
'use strict';

const acctState = { status: null };

const ACCT_STATE_TEXT = {
  not_configured: () => t('مش متوصّل — حط رابط المشروع والـ anon key'),
  signed_out: () => t('متوصّل — سجّل دخول'),
  ok: () => t('متوصّل'),
  offline: () => t('مفيش إنترنت'),
  paused: () => t('مشروع Supabase واقف'),
  error: () => t('في مشكلة في الاتصال'),
  unknown: () => t('جاري الاتصال…'),
};

function renderAcct(st) {
  if (!st) return;
  acctState.status = st;
  const el = $('#acctState');
  const kind = st.state === 'ok' || st.state === 'signed_out' ? 'ok' : st.state === 'offline' || st.state === 'not_configured' ? 'warn' : st.state === 'unknown' ? '' : 'err';
  el.className = 'acct-state ' + kind;
  $('#acctStateText').textContent = (ACCT_STATE_TEXT[st.state] || ACCT_STATE_TEXT.unknown)();
  $('#acctMsg').textContent = st.state === 'ok' ? '' : st.message || '';
  $('#acctMsg').classList.toggle('hidden', st.state === 'ok' || !st.message);

  const s = state.settings || {};
  if (document.activeElement !== $('#sAcctUrl')) $('#sAcctUrl').value = s.supabaseUrl || '';
  $('#sAcctKey').placeholder = s.supabaseAnonKey ? t('محفوظ — سيبه فاضي') : 'sb_publishable_…';

  $('#acctLogin').classList.toggle('hidden', !st.configured || st.signedIn);
  $('#acctUser').classList.toggle('hidden', !st.signedIn);
  $('#acctWho').textContent = st.signedIn ? t('داخلة بـ {email} · المحل: {shop}', { email: st.email, shop: st.shopName || '…' }) : '';

  $('#acctQueued').textContent = st.queued ? t('{n} عملية محفوظة على الجهاز ومستنية الاتصال', { n: st.queued }) : '';
  $('#acctQueued').classList.toggle('hidden', !st.queued);
  const failed = $('#acctFailed');
  failed.innerHTML = (st.failed || [])
    .map((f) => `<li><span>${esc(t('اترفضت: {label} — {error}', { label: f.label || '—', error: f.error || '' }))}</span>` +
      `<button type="button" class="small" data-acct-retry="${esc(f.id)}">${esc(t('جرّب تاني'))}</button>` +
      `<button type="button" class="ghost small" data-acct-dismiss="${esc(f.id)}">${esc(t('شيلها'))}</button></li>`)
    .join('');
  failed.classList.toggle('hidden', !(st.failed || []).length);

  $('#acctBackupInfo').textContent = st.lastBackup ? t('آخر نسخة: {day}', { day: st.lastBackup }) : t('لسه مفيش نسخة');
  $('#acctBackupDir').textContent = st.backupDir || '';
  $('#acctRestore').disabled = !!st.restoring;
  $('#acctBackupNow').disabled = !!st.restoring;

  renderBackupWarn();

  // Paused project / expired sign-in: say so on every screen, with what to do.
  const banner = st.configured && (st.state === 'paused' || (st.state === 'error' && st.message));
  $('#acctBanner').classList.toggle('hidden', !banner);
  $('#acctBannerText').textContent = banner ? st.message : '';
}

const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** «الحسابات»: the last backup is older than 2 days (or there is none). */
function renderBackupWarn() {
  const st = acctState.status;
  const stale = S.staleBackup(st, localToday());
  $('#bkBackupWarn').classList.toggle('hidden', !stale);
  if (!stale) return;
  $('#bkBackupText').textContent = stale.days == null
    ? t('لسه مفيش نسخة احتياطية من الحسابات')
    : t('آخر نسخة احتياطية من الحسابات بقالها {n} يوم ({day})', { n: stale.days, day: st.lastBackup });
  $('#bkBackupNow').classList.toggle('hidden', !st.signedIn);
}

async function acctSaveConfig(btn) {
  await busy(btn, async () => {
    const st = await api('acctSaveConfig', { supabaseUrl: $('#sAcctUrl').value, supabaseAnonKey: $('#sAcctKey').value });
    $('#sAcctKey').value = '';
    state.settings = await api('getSettings');
    renderAcct(st);
    toast(st.state === 'ok' || st.state === 'signed_out' ? t('اتوصّل بـ Supabase') : st.message || t('اتحفظ'), st.state === 'ok' || st.state === 'signed_out' ? 'ok' : 'err');
  });
}

async function acctSignIn(btn) {
  await busy(btn, async () => {
    const st = await api('acctSignIn', $('#acctEmail').value, $('#acctPassword').value);
    $('#acctPassword').value = '';
    renderAcct(st);
    toast(t('اتسجّل الدخول'), 'ok');
  });
}

async function acctBackupNow(btn) {
  await busy(btn, async () => {
    const r = await api('acctBackupNow');
    renderAcct(r.status);
    toast(t('اتعملت نسخة: {file}', { file: (r.file || '').split(/[\\/]/).pop() }), 'ok');
  });
}

/** Where the backups should live: in a cloud folder that still has space. */
async function loadBackupHint() {
  const h = await api('acctBackupHint').catch(() => null);
  let text = '';
  if (h) {
    const best = h.options.find((f) => !f.full);
    const full = h.options.find((f) => f.full);
    if (h.cloud && h.cloud.full) text = t('النسخ في {name} بس هو مليان، فمش هتترفع. فضّي مساحة فيه أو اختار فولدر تاني.', { name: h.cloud.name });
    else if (h.cloud) text = '';
    else if (best) text = t('النسخ على الجهاز ده بس. الأحسن تنقلها لـ {name} عشان تفضل موجودة لو الجهاز اتعطل: دوس «تغيير الفولدر» واختاره.', { name: best.name });
    else if (full) text = t('النسخ على الجهاز ده بس. {name} موجود بس مليان، فمش هيرفعها. فضّي مساحة فيه، أو سطّب Google Drive واختار فولدر جواه.', { name: full.name });
    else text = t('النسخ على الجهاز ده بس. سطّب Google Drive أو شغّل iCloud Drive واختار فولدر جواه.');
  }
  $('#acctBackupHint').textContent = text;
  $('#acctBackupHint').classList.toggle('hidden', !text);
}

async function acctChooseDir(btn) {
  await busy(btn, async () => {
    const r = await api('acctChooseBackupDir');
    renderAcct(r.status);
    loadBackupHint();
    if (!r.moved) return;
    let msg = !r.moved.files ? t('الفولدر الجديد اتحفظ. الفولدر القديم مفيهوش نسخ تتنقل: {dir}', { dir: r.moved.from }) : t('النسخ بقت في الفولدر الجديد ✓ اتنقل {n} ملف. الفولدر القديم زي ما هو، ماتمسحش منه حاجة.', { n: r.moved.files });
    if (r.moved.conflicts) msg += '\n' + t('{n} ملف موجودين هناك بنفس الاسم ومحتوى مختلف، فماتنقلوش.', { n: r.moved.conflicts });
    toast(msg, r.moved.conflicts ? '' : 'ok');
  });
}

async function acctRestore(btn) {
  await busy(btn, async () => {
    const p = await api('acctPickRestore');
    if (!p) return;
    const s = p.summary;
    const ok = await askModal({
      title: t('استرجاع من نسخة'),
      okText: t('استرجاع'),
      html: `<p>${esc(t('النسخة: {file}', { file: p.file }))}</p>` +
        `<p>${esc(t('معمولة: {at}', { at: new Date(s.createdAt).toLocaleString(LOCALE) }))}</p>` +
        `<p>${esc(t('{n} قيد، من {from} لـ {to}', { n: s.entries, from: s.firstDate || '—', to: s.lastDate || '—' }))}</p>` +
        `<p class="hint">${esc(t('القيود هتتسجّل تاني بنفس أرقامها وتواريخها. ده بيشتغل بس لو حسابات المحل على Supabase فاضية (مثلاً بعد ما المشروع اتمسح أو اتعمل جديد). لو النت قطع في النص، اعملها تاني وهتكمّل من مكانها.'))}</p>`,
    });
    if (!ok) return;
    const off = window.satr.onAcctRestoreProgress((pr) => { btn.textContent = t('بيسترجع… {step}/{of}', { step: pr.step, of: pr.of }); });
    try {
      const r = await api('acctRunRestore', p.token);
      toast(t('اتسترجع {n} قيد', { n: r.entries }), 'ok');
    } finally {
      off();
      btn.textContent = t('استرجاع من نسخة');
    }
  });
}

function initAccounting() {
  $('#acctSaveCfg').onclick = (e) => acctSaveConfig(e.target);
  $('#acctSignIn').onclick = (e) => acctSignIn(e.target);
  $('#acctPassword').onkeydown = (e) => { if (e.key === 'Enter') acctSignIn($('#acctSignIn')); };
  $('#acctSignOut').onclick = (e) => busy(e.target, async () => renderAcct(await api('acctSignOut')));
  $('#acctBackupNow').onclick = (e) => acctBackupNow(e.target);
  $('#bkBackupNow').onclick = (e) => acctBackupNow(e.target);
  $('#acctBackupDirBtn').onclick = (e) => acctChooseDir(e.target);
  $('#acctOpenDir').onclick = (e) => busy(e.target, () => api('acctOpenBackupDir'));
  $('#acctRestore').onclick = (e) => acctRestore(e.target);
  $('#acctBannerRetry').onclick = (e) => busy(e.target, async () => renderAcct(await api('acctReconnect')));
  $('#acctBannerOpen').onclick = () => showView('settings');
  $('#acctFailed').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.acctRetry) busy(b, async () => renderAcct(await api('acctRetryFailed', b.dataset.acctRetry)));
    if (b.dataset.acctDismiss) busy(b, async () => renderAcct(await api('acctDismissFailed', b.dataset.acctDismiss)));
  };
  window.satr.onAcctStatus(renderAcct);
  api('acctStatus').then(renderAcct, () => {});
}
