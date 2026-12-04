/* Dev-only: fake window.satr bridge with sample data, used by test/ui-preview.html (never shipped). */
(function () {
  const now = Date.now();
  const mk = (n, name, city, province, provinceCode, addr, tags, total, items, extra = {}) => ({
    id: 'gid://shopify/Order/' + n, name: '#' + n, createdAt: new Date(now - n * 3600e3 % 86400e3 * 3).toISOString(),
    updatedAt: new Date().toISOString(), cancelledAt: null, financialStatus: 'PENDING', tags, note: '', total,
    shipping: 70, customerName: name, phone: '+2010012345' + (n % 100), address1: addr, address2: '', city, province, provinceCode,
    items, bhArea: '', ...extra,
  });
  const kh = (q, v = 'أسود / طويل') => ({ title: 'خمار شيفون', variantTitle: v, quantity: q, price: 400 });
  const orders = [
    mk(1031, 'منى أحمد عبد الرحمن محمد السيد الشربيني', 'مدينة نصر - الحي العاشر - امتداد مصطفى النحاس', 'Cairo', 'C', 'شارع عباس العقاد عمارة 5', [], 870, [kh(2)]),
    mk(1030, 'سارة محمود', 'فيصل', 'Giza', 'GZ', 'ش الملك فيصل', ['whatsapp-order'], 470, [kh(1, 'كحلي / قصير')]),
    mk(1029, 'آية حسن', 'القاهرة', 'Cairo', 'C', 'المعادى شارع 9', ['deposit-400'], 1270, [kh(2), { title: 'إسدال صلاة', variantTitle: '', quantity: 1, price: 400 }]),
    mk(1028, 'نورا علي', 'الشيخ زايد', 'Giza', 'GZ', 'الحي 16', ['deposit-200', 'bh-exported'], 470, [kh(1)]),
    mk(1027, 'هبة سمير', 'سموحه', 'Alexandria', 'ALX', 'ش فوزي معاذ', ['deposit-200', 'shipped'], 470, [kh(1)]),
    mk(1026, 'رحاب عادل', 'المنصورة', 'Dakahlia', 'DK', 'ش الجمهورية', [], 470, [kh(1)], { cancelledAt: new Date().toISOString() }),
    mk(1032, 'دعاء', 'كفر ابو حسين', '', '', 'بجوار المسجد', ['deposit-200'], 470, [kh(1)], { phone: '' }),
    // after shipping
    mk(1020, 'ياسمين خالد', 'المعادي', 'Cairo', 'C', 'شارع 9', ['deposit-200', 'shipped', 'delivered'], 670, [kh(1)], { deliveredAt: new Date(now - 6 * 86400e3).toISOString() }),
    mk(1019, 'مريم فتحي', 'المنصورة', 'Dakahlia', 'DK', 'ش الجيش', ['deposit-200', 'shipped', 'delivered'], 870, [kh(2)], { deliveredAt: new Date(now - 11 * 86400e3).toISOString() }),
    mk(1018, 'نهى سامي', 'الهرم', 'Giza', 'GZ', 'ش الهرم', ['deposit-200', 'shipped', 'delivered', 'cod-settled'], 470, [kh(1)], { deliveredAt: new Date(now - 20 * 86400e3).toISOString(), settledAt: new Date(now - 12 * 86400e3).toISOString(), settlementRef: 'BH-1122' }),
    mk(1017, 'شيماء ربيع', 'طنطا', 'Gharbia', 'GH', 'ش البحر', ['deposit-200', 'shipped', 'returned'], 470, [kh(1)], { returnReason: 'refused', returnedAt: new Date(now - 10 * 86400e3).toISOString(), phone: '+201001234530' }),
    mk(1016, 'إسراء محمد', 'الزقازيق', 'Sharqia', 'SHR', 'ش فاروق', ['deposit-200', 'shipped', 'returned'], 670, [kh(1)], { returnReason: 'unreachable', returnedAt: new Date(now - 3 * 86400e3).toISOString() }),
    mk(1015, 'هدى عمر', 'سموحه', 'Alexandria', 'ALX', 'ش النصر', ['deposit-200', 'shipped', 'returned', 'return-received'], 470, [kh(1)], { returnReason: 'exchange', returnedAt: new Date(now - 15 * 86400e3).toISOString(), returnReceivedAt: new Date(now - 9 * 86400e3).toISOString(), restocked: true }),
    mk(1014, 'رنا يوسف', 'مدينة نصر', 'Cairo', 'C', 'عباس العقاد', ['deposit-200', 'shipped', 'delivered'], 470, [kh(1)], { deliveredAt: new Date(now - 2 * 86400e3).toISOString() }),
    mk(1013, 'سلمى عادل', 'مدينة نصر', 'Cairo', 'C', 'مكرم عبيد', ['deposit-200', 'shipped', 'delivered'], 470, [kh(1)], { deliveredAt: new Date(now - 25 * 86400e3).toISOString() }),
    mk(1012, 'ندى حسن', 'مدينة نصر', 'Cairo', 'C', 'الطيران', ['deposit-200', 'shipped', 'returned'], 470, [kh(1)], { returnReason: 'refused', returnedAt: new Date(now - 20 * 86400e3).toISOString() }),
  ];
  // the repeat-refuser case: #1030 shares a phone with #1017, which was refused
  orders.find((o) => o.name === '#1030').phone = '01001234530';
  const ok = (data) => Promise.resolve({ ok: true, data });
  const q = new URLSearchParams(location.search);
  const settings = { depositPerPiece: 200, senderName: 'ستر', authMode: 'client', clientId: 'x', clientSecretSet: true, sound: true, bhNotes: 'المعاينة قبل الدفع - استبدال فقط', defaultShipping: 70, storeDomain: '0bhtzh-gk.myshopify.com', apiVersion: '2026-10',
    language: q.get('lang') || 'ar', courierName: 'بلاك هورس', returnsChaseDays: 7, theme: q.get('theme') || 'light', brandColor: q.get('brand') || '#6e4b3b' };
  const noop = () => () => {};
  window.satr = {
    reloadWindow: () => { location.reload(); return ok(true); },
    getSettings: () => ok(settings),
    saveSettings: (p) => { Object.assign(settings, p); return ok(settings); },
    listAreas: () => ok(window.__AREAS__),
    listOrders: () => ok(orders),
    getLoginItem: () => ok({ supported: true, openAtLogin: false }),
    onOrdersUpdated: noop, onNewOrders: noop, onOpenOrder: noop,
    onSyncStatus: (cb) => setTimeout(() => cb({ ok: true, at: new Date().toISOString(), count: orders.length }), 50),
    listProducts: () => ok([{ id: 'p1', title: 'خمار شيفون', options: [{ name: 'اللون', values: ['أسود', 'كحلي'] }, { name: 'الطول', values: ['طويل', 'قصير'] }],
      variants: [['أسود', 'طويل'], ['أسود', 'قصير'], ['كحلي', 'طويل'], ['كحلي', 'قصير']].map(([c, l], i) => ({ id: 'v' + i, title: c + ' / ' + l, price: 400, available: true, options: { 'اللون': c, 'الطول': l } })) }]),
  };
  // after shipping: change the fake orders the way Shopify would, so the screens can be clicked through
  const TAG = { delivered: 'delivered', returned: 'returned', returnReceived: 'return-received', settled: 'cod-settled' };
  window.satr.applyLifecycle = (ids, action, payload = {}) => {
    const L = window.SatrLifecycle;
    const done = [];
    const skipped = [];
    for (const id of ids) {
      const o = orders.find((x) => x.id === id);
      const why = L.blockReason(o, action);
      if (why) { skipped.push({ name: o.name, reason: why }); continue; }
      o.tags = [...o.tags, TAG[action]];
      const at = new Date().toISOString();
      if (action === 'delivered') o.deliveredAt = at;
      if (action === 'returned') Object.assign(o, { returnReason: payload.reason, returnedAt: at });
      if (action === 'returnReceived') Object.assign(o, { returnReceivedAt: at, restocked: !!payload.restock });
      if (action === 'settled') Object.assign(o, { settledAt: new Date(payload.date).toISOString(), settlementRef: payload.ref });
      done.push(o.name);
    }
    setTimeout(() => window.upsertOrders(orders.filter((o) => ids.includes(o.id))), 0);
    return ok({ done, skipped, restockedPieces: payload.restock ? done.length : 0, restockErrors: [] });
  };
  window.satr.restockOrders = (ids) => ok({ pieces: ids.length, errors: [] });
  window.satr.ordersByNumbers = () => ok([]);
  window.satr.openStatement = () => ok({ fileName: 'كشف بلاك هورس نوفمبر.xlsx', table: [
    ['كود التاجر', 'اسم المستلم', 'موبايل المستلم', 'المبلغ المحصل', 'رسوم الشحن'],
    ['1020', 'ياسمين خالد', '', '470', '65'], ['1019', 'مريم فتحي', '', '650', '85'], ['1014', 'رنا يوسف', '', '270', '65'],
    ['1018', 'نهى سامي', '', '270', '65'], ['', 'سلمى', '01001234513', '270', '65'], ['9999', 'غير معروف', '', '300', '65'],
  ] });
  window.satr.settleFromStatement = (items, date, ref) => window.satr.applyLifecycle(items.map((i) => i.id), 'settled', { date, ref });
  window.satr.exportReport = () => ok({ file: '~/Downloads/Returns.xlsx', count: 3 });
  for (const k of ['testConnection', 'refreshOrders', 'markDeposit', 'markShipped', 'setArea', 'openWhatsApp', 'printLabels', 'exportBlackHorse', 'createMessageOrder'])
    window.satr[k] = () => Promise.resolve({ ok: false, error: 'mock' });
  // accounting (Supabase): ?acct=ok | paused | offline | signed_out | not_configured
  const acctMode = q.get('acct') || 'ok';
  settings.supabaseUrl = acctMode === 'not_configured' ? '' : 'https://jxuvjkqhlcxdzcjaufmy.supabase.co';
  settings.supabaseAnonKey = acctMode !== 'not_configured' ? 'sb_publishable_test' : '';
  const isEn = settings.language === 'en';
  const acctStatus = {
    configured: acctMode !== 'not_configured', signedIn: ['ok', 'offline', 'paused'].includes(acctMode), email: 'satr@example.com', shopName: 'ستر', orgId: 'x',
    state: acctMode,
    message: acctMode === 'paused'
      ? (isEn ? 'The Supabase project is paused (free projects pause by themselves after 7 days without use). Open supabase.com/dashboard, pick the project, click "Restore project", wait two minutes, then click "Reconnect".' : 'مشروع Supabase واقف (المشاريع المجانية بتقف لوحدها بعد 7 أيام من غير استخدام). افتحي supabase.com/dashboard، اختاري المشروع، ودوسي «Restore project»، واستني دقيقتين وبعدين دوسي «اتصال تاني».')
      : acctMode === 'offline' ? (isEn ? 'No internet. What you enter in accounting is saved on this computer and sent by itself when the internet is back.' : 'مفيش إنترنت. اللي بتكتبيه في الحسابات بيتحفظ على الجهاز ويتبعت لوحده لما النت يرجع.') : '',
    queued: acctMode === 'offline' ? 2 : 0,
    failed: acctMode === 'ok' ? [{ id: 'f1', label: 'مصروف تغليف', error: 'period 2026-11 is closed', at: new Date().toISOString() }] : [],
    lastBackup: '2026-12-04', backupDir: '/Users/satr/Documents/Satr Backups', lastPingAt: now, restoring: false,
  };
  window.satr.acctStatus = () => ok(acctStatus);
  window.satr.onAcctStatus = noop;
  window.satr.onAcctRestoreProgress = noop;
  for (const k of ['acctSaveConfig', 'acctSignIn', 'acctSignOut', 'acctReconnect', 'acctChooseBackupDir', 'acctRetryFailed', 'acctDismissFailed'])
    window.satr[k] = () => ok(acctStatus);
  window.satr.acctBackupNow = () => ok({ file: '/Users/satr/Documents/Satr Backups/satr-backup-2026-12-04.json', status: acctStatus });
  window.satr.acctOpenBackupDir = () => ok(true);
  window.satr.acctPickRestore = () => ok(null);
})();
