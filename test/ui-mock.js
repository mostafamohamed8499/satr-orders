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
  ];
  const ok = (data) => Promise.resolve({ ok: true, data });
  const q = new URLSearchParams(location.search);
  const settings = { depositPerPiece: 200, senderName: 'ستر', authMode: 'client', clientId: 'x', clientSecretSet: true, sound: true, bhNotes: 'المعاينة قبل الدفع - استبدال فقط', defaultShipping: 70, storeDomain: '0bhtzh-gk.myshopify.com', apiVersion: '2026-10',
    language: q.get('lang') || 'ar', theme: q.get('theme') || 'light', brandColor: q.get('brand') || '#6e4b3b' };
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
  for (const k of ['testConnection', 'refreshOrders', 'markDeposit', 'markShipped', 'setArea', 'openWhatsApp', 'printLabels', 'exportBlackHorse', 'createMessageOrder'])
    window.satr[k] = () => Promise.resolve({ ok: false, error: 'mock' });
})();
