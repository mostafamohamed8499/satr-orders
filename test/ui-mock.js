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
  window.satr.backfillOrders = () => ok({ added: 59, total: orders.length });
  window.satr.markShippedMany = (ids) => {
    const list = orders.filter((o) => ids.includes(o.id));
    const done = list.filter((o) => !window.SatrOrders.shipBlockReason(o));
    const skipped = list.filter((o) => !done.includes(o)).map((o) => ({ name: o.name, reason: window.SatrOrders.shipBlockReason(o) }));
    for (const o of done) o.tags = [...o.tags, 'shipped'];
    setTimeout(() => window.upsertOrders(list), 0);
    return ok({ done: done.map((o) => o.name), doneIds: done.map((o) => o.id), skipped });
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
      ? (isEn ? 'The Supabase project is paused (free projects pause by themselves after 7 days without use). Open supabase.com/dashboard, pick the project, click "Restore project", wait two minutes, then click "Reconnect".' : 'مشروع Supabase واقف (المشاريع المجانية بتقف لوحدها بعد 7 أيام من غير استخدام). افتح supabase.com/dashboard، اختار المشروع، ودوس «Restore project»، واستنى دقيقتين وبعدين دوس «اتصال تاني».')
      : acctMode === 'offline' ? (isEn ? 'No internet. What you enter in accounting is saved on this computer and sent by itself when the internet is back.' : 'مفيش إنترنت. اللي بتكتبه في الحسابات بيتحفظ على الجهاز ويتبعت لوحده لما النت يرجع.') : '',
    queued: acctMode === 'offline' ? 2 : 0,
    failed: acctMode === 'ok' ? [{ id: 'f1', label: 'مصروف تغليف', error: 'period 2026-11 is closed', at: new Date().toISOString() }] : [],
    lastBackup: '2026-12-04', backupDir: '/Users/satr/Documents/Satr Backups', lastPingAt: now, restoring: false,
  };
  window.satr.acctStatus = () => ok(acctStatus);
  window.satr.onAcctStatus = noop;
  window.satr.onAcctRestoreProgress = noop;
  for (const k of ['acctSaveConfig', 'acctSignIn', 'acctSignOut', 'acctReconnect', 'acctRetryFailed', 'acctDismissFailed'])
    window.satr[k] = () => ok(acctStatus);
  window.satr.acctBackupNow = () => ok({ file: '/Users/satr/Documents/Satr Backups/satr-backup-2026-12-04.json', status: acctStatus });
  window.satr.acctOpenBackupDir = () => ok(true);
  // ?cloud=ok | full | none
  const cloud = q.get('cloud') || 'full';
  window.satr.acctBackupHint = () => ok({ current: acctStatus.backupDir, cloud: null, options: cloud === 'none' ? [] : [{ name: 'iCloud Drive', root: '/x', full: cloud === 'full' }] });
  window.satr.acctChooseBackupDir = () => ok({ status: acctStatus, moved: { files: 8, conflicts: 0, from: acctStatus.backupDir } });
  window.satr.acctPickRestore = () => ok(null);
  // «الحسابات» (books service): demo numbers only
  const acc = [
    { id: 'a1', code: '1101', name_ar: 'الخزينة (كاش)', name_en: 'Cash on hand' }, { id: 'a2', code: '1102', name_ar: 'فودافون كاش', name_en: 'Vodafone Cash' },
    { id: 'a3', code: '1103', name_ar: 'البنك', name_en: 'Bank' }, { id: 'a4', code: '4101', name_ar: 'المبيعات', name_en: 'Sales' },
  ];
  const overview = {
    wallets: { cash: '3250', vodafone_cash: '12400.5', bank: '28000' }, courier: '4870', card: '6200', deposits: '9600', inventory: '41250',
    autoBlocker: '', lastRun: { queued: 14, orders: 9 }, shopifyCostError: true, defaultWallet: 'vodafone_cash', gatewayWallets: { InstaPay: 'bank', 'Vodafone Cash': 'vodafone_cash' },
    reviews: [
      { key: 'r1', reason: 'أوردر مدفوع كله واترفض', order: '#1031', orderId: 'o31', day: '2026-12-03', amount: '1150' },
      { key: 'r2', reason: 'طريقة الدفع مش متربطة بمحفظة', order: '#1029', orderId: 'o29', gateway: 'Valu' },
      { key: 'r3', reason: 'منتج من غير تكلفة', order: '#1027', orderId: 'o27' },
    ],
    suppliers: [{ account_id: 's1', name: 'ورشة الحاج سعيد', balance: '7500' }, { account_id: 's2', name: 'مصنع القماش', balance: '0' }],
    partners: [
      { id: 'p1', name: 'مصطفى', share: 60, capital: '50000', drawings: '4000', is_active: true, capital_account_id: 'c1', drawings_account_id: 'd1' },
      { id: 'p2', name: 'شريك تاني', share: 40, capital: '30000', drawings: '0', is_active: true, capital_account_id: 'c2', drawings_account_id: 'd2' },
    ],
  };
  const books = {
    overview: () => overview, listAccounts: () => acc, info: () => ({ booksStart: '2026-12-01', openingPosted: true, periods: [{ month: '2026-11', status: 'closed' }, { month: '2026-12', status: 'open' }] }),
    listRecurring: () => [{ id: 'rc1', name: 'إيجار المخزن', category: 'rent', amount: '4000', day_of_month: 1, paid_from: 'bank', is_active: true }],
    productList: () => ({ shopifyError: false, products: [
      { ref: 'v1', title: 'خمار جورجيت - بيج', sku: 'KH-GE-BG', sold: 42, shopifyCost: '210', satrCost: null },
      { ref: 'v2', title: 'إسدال صلاة - كحلي', sku: 'IS-NV', sold: 17, shopifyCost: null, satrCost: '380' },
      { ref: 'v3', title: 'طرحة شيفون - أسود', sku: 'TR-CH-BK', sold: 9, shopifyCost: null, satrCost: null },
    ] }),
    recentEntries: () => [
      { id: 'e3', entry_no: 3, entry_date: '2026-12-04', source_type: 'settlement', description: 'تحويل بلاك هورس 2026-12-04', status: 'posted' },
      { id: 'e2', entry_no: 2, entry_date: '2026-12-03', source_type: 'expense', description: 'تغليف', status: 'posted', attachment: true, idempotency_key: 'k2' },
      { id: 'e1', entry_no: 1, entry_date: '2026-12-01', source_type: 'opening_balance', description: 'أرصدة افتتاحية', status: 'posted' },
    ],
    entryLines: () => [{ account_id: 'a3', debit: '4500', credit: '0' }, { account_id: 'a4', debit: '0', credit: '4500', order_ref: '1020' }],
    report: () => (isEn
      ? { title: 'Profit and loss by month', headers: ['Item', '2026-11', '2026-12', 'Total'], rows: [['Sales', 52000, 18400, 70400], ['Net sales', 52000, 18400, 70400], ['Cost of goods sold', 21000, 7300, 28300], ['Gross profit', 31000, 11100, 42100], ['Ads', 9000, 3100, 12100], ['Net profit', 22000, 8000, 30000]], totals: ['Net sales', 'Gross profit', 'Net profit'] }
      : { title: 'الأرباح والخسائر بالشهر', headers: ['البند', '2026-11', '2026-12', 'الإجمالي'], rows: [['المبيعات', 52000, 18400, 70400], ['صافي المبيعات', 52000, 18400, 70400], ['تكلفة البضاعة المباعة', 21000, 7300, 28300], ['مجمل الربح', 31000, 11100, 42100], ['إعلانات', 9000, 3100, 12100], ['صافي الربح', 22000, 8000, 30000]], totals: ['صافي المبيعات', 'مجمل الربح', 'صافي الربح'] }),
  };
  window.satr.books = (m, ...a) => (books[m] ? ok(books[m](...a)) : ok({ entries: 1 }));
  window.satr.onBooksChanged = noop;
  for (const k of ['booksPostNow', 'booksSaveWallets', 'booksExpense', 'booksOpenAttachment', 'booksExportReport']) window.satr[k] = () => ok({ queued: 0 });
  window.satr.booksImportMeta = () => ok(null);
})();
