/* Logic tests on sample data: node test/run-tests.js
 * Writes sample outputs to test/out/ (sample-blackhorse.xlsx, sample-labels.html, sample-whatsapp.txt). */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const JSZip = require('jszip');
const A = require('../src/shared/areas');
const O = require('../src/shared/orders');
const { buildBlackHorseWorkbook } = require('../src/main/bhExport');
const { normalizeOrder } = require('../src/main/shopify');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });

let passed = 0;
let skipped = 0;

// ---- LibreOffice helpers (Black Horse round-trip check) ----
const { execFileSync } = require('child_process');
const os = require('os');
function findSoffice() {
  const candidates = [
    process.env.SOFFICE,
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
    'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  try {
    return execFileSync(process.platform === 'win32' ? 'where' : 'which', ['soffice'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}

/** Open the workbook in LibreOffice headless, re-save it as xlsx, and read back what LibreOffice understood. */
async function libreOfficeRoundTrip(soffice, buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-lo-'));
  const input = path.join(dir, 'in.xlsx');
  fs.writeFileSync(input, buf);
  const profile = 'file://' + (process.platform === 'win32' ? '/' : '') + path.join(dir, 'profile').replace(/\\/g, '/');
  execFileSync(soffice, ['--headless', '--norestore', `-env:UserInstallation=${profile}`, '--convert-to', 'xlsx:Calc MS Excel 2007 XML', '--outdir', path.join(dir, 'out'), input], { timeout: 180000, stdio: 'pipe' });
  const outFile = path.join(dir, 'out', 'in.xlsx');
  if (!fs.existsSync(outFile)) throw new Error('LibreOffice did not produce an output file');
  const z = await JSZip.loadAsync(fs.readFileSync(outFile));
  const decode = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const sstXml = z.file('xl/sharedStrings.xml') ? await z.file('xl/sharedStrings.xml').async('string') : '';
  const sst = [...sstXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => decode([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  // map sheet name → file through workbook rels
  const wb = await z.file('xl/workbook.xml').async('string');
  const rels = await z.file('xl/_rels/workbook.xml.rels').async('string');
  const sheetFile = (name) => {
    const rid = new RegExp(`<sheet [^>]*name="${name}"[^>]*r:id="([^"]+)"`).exec(wb)[1];
    const target = new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${rid}"`).exec(rels);
    return 'xl/' + (target[1] || target[2]).replace(/^\/?xl\//, '');
  };
  const cellText = (xml, col) => {
    const out = {};
    for (const m of xml.matchAll(new RegExp(`<c r="${col}(\\d+)"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`, 'g'))) {
      const attrs = m[2] || '';
      const inner = m[3] || '';
      let v = null;
      if (/t="s"/.test(attrs)) v = sst[+/<v>(\d+)<\/v>/.exec(inner)[1]];
      else if (/t="inlineStr"/.test(attrs)) v = decode(/<t[^>]*>([\s\S]*?)<\/t>/.exec(inner)[1]);
      else if (/<v>/.test(inner)) v = /<v>([^<]*)<\/v>/.exec(inner)[1];
      out[+m[1]] = v;
    }
    return out;
  };
  const s1 = await z.file(sheetFile('Sheet1')).async('string');
  const s2 = await z.file(sheetFile('AreasView')).async('string');
  const dv = /<dataValidation ([^>]*)>([\s\S]*?)<\/dataValidation>/.exec(s1);
  const attrs = dv ? Object.fromEntries([...dv[1].matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]])) : {};
  const formula = dv ? decode((/<formula1>([\s\S]*?)<\/formula1>/.exec(dv[2]) || [])[1] || '') : '';
  fs.rmSync(dir, { recursive: true, force: true });
  return {
    validation: dv ? { type: attrs.type, sqref: attrs.sqref, showDropDown: attrs.showDropDown, formula } : null,
    areaColumn: cellText(s1, 'F'),
    areasList: Object.entries(cellText(s2, 'A')).filter(([r]) => +r >= 2).map(([, v]) => v),
  };
}
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ✓', name);
  } catch (e) {
    failed++;
    console.log('  ✗', name, '\n     ', e.message);
  }
}
/**
 * A known open problem (docs/KNOWN-ISSUES.md): its test states what should happen and still fails,
 * so it is shown as skipped, with the reason. Kept, never deleted. If it starts passing, the run
 * fails until the test moves to the regular tests and KNOWN-ISSUES.md is updated.
 */
async function known(name, reason, fn) {
  try {
    await fn();
  } catch (e) {
    skipped++;
    console.log('  ⚠ SKIPPED (known):', name, '\n      ', reason);
    return;
  }
  failed++;
  console.log('  ✗', name, '\n      a known issue now passes: move its test to the regular tests and update docs/KNOWN-ISSUES.md');
}

const AREAS = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets/areas.json'), 'utf8'));
const P = A.parseAreas(AREAS);

// A Shopify-shaped order, as the GraphQL API returns it.
const rawOrder = (over = {}) => ({
  id: 'gid://shopify/Order/1',
  legacyResourceId: '1',
  name: '#1023',
  createdAt: '2026-11-27T10:00:00Z',
  updatedAt: '2026-11-27T10:05:00Z',
  cancelledAt: null,
  displayFinancialStatus: 'PENDING',
  displayFulfillmentStatus: 'UNFULFILLED',
  tags: [],
  note: '',
  phone: null,
  email: '',
  sourceName: 'web',
  currentTotalPriceSet: { shopMoney: { amount: '1270.0', currencyCode: 'EGP' } },
  totalShippingPriceSet: { shopMoney: { amount: '70.0' } },
  shippingAddress: {
    name: 'منى أحمد', firstName: 'منى', lastName: 'أحمد', phone: '+201001234567',
    address1: 'شارع عباس العقاد عمارة 5', address2: 'الدور 3', city: 'مدينة نصر', province: 'Cairo', provinceCode: 'C', countryCodeV2: 'EG',
  },
  billingAddress: null,
  lineItems: { nodes: [
    { title: 'خمار شيفون', variantTitle: 'أسود / طويل', quantity: 2, currentQuantity: 2, sku: 'KH-1', originalUnitPriceSet: { shopMoney: { amount: '400' } } },
    { title: 'إسدال صلاة', variantTitle: 'Default Title', quantity: 1, currentQuantity: 1, sku: 'IS-1', originalUnitPriceSet: { shopMoney: { amount: '400' } } },
  ] },
  bhArea: null,
  paymentTerms: null,
  ...over,
});

(async () => {
  console.log('\nAreas');
  await test('1,387 areas, all " ( المحافظة ) المنطقة" with a leading space', () => {
    assert.strictEqual(AREAS.length, 1387);
    for (const a of AREAS) assert.ok(/^ \(\s+.+?\s+\) /.test(a), JSON.stringify(a));
  });
  await test('normalization أ/إ/آ→ا, ة→ه, ى→ي', () => {
    assert.strictEqual(A.normalizeArabic('أإآ ة ى'), 'ااا ه ي');
    assert.strictEqual(A.normalizeArabic('  المعادى  الجديدة '), 'المعادي الجديده');
  });
  const cases = [
    [{ province: 'Cairo', provinceCode: 'C', city: 'مدينة نصر', address: 'شارع عباس العقاد' }, ' ( القاهرة ) مدينة نصر'],
    [{ province: 'Cairo', provinceCode: 'C', city: 'Nasr City', address: 'Abbas el Akkad' }, ' ( القاهرة ) مدينة نصر'],
    [{ province: 'Giza', provinceCode: 'GZ', city: 'فيصل', address: 'ش الملك فيصل' }, ' ( الجيزة ) فيصل'],
    [{ province: 'Giza', provinceCode: 'GZ', city: 'الشيخ زايد', address: 'الحي 16' }, ' ( اطراف القاهرة و الجيزة ) الشيخ زايد'],
    [{ province: 'Cairo', provinceCode: 'C', city: 'التجمع', address: 'التجمع الاول شارع 90' }, ' ( اطراف القاهرة و الجيزة ) التجمع الاول'],
    [{ province: 'Cairo', provinceCode: 'C', city: 'مصر الجديدة', address: 'روكسي' }, ' ( القاهرة ) مصر الجديده'],
    [{ province: 'Alexandria', provinceCode: 'ALX', city: 'سموحه', address: '' }, ' ( الاسكندرية ) سموحة'],
    [{ province: 'Dakahlia', provinceCode: 'DK', city: 'المنصوره', address: 'ش الجمهورية' }, ' ( الدقهليه ) المنصورة'],
    [{ province: 'Al Sharqia', provinceCode: 'SHR', city: 'العاشر من رمضان', address: '' }, ' ( الشرقية ) العاشر من الرمضان'],
    [{ province: 'Qalyubia', provinceCode: 'KB', city: 'بنها', address: '' }, ' ( القليوبية ) بنها'],
    [{ province: 'Giza', provinceCode: 'GZ', city: 'الجيزة', address: 'الهرم ش العريش' }, ' ( الجيزة ) الهرم'],
    [{ province: 'Red Sea', provinceCode: 'BA', city: 'الغردقة', address: '' }, ' ( البحر الاحمر ) الغردقة'],
  ];
  for (const [input, expected] of cases) {
    await test(`guess ${input.city} / ${input.address || '-'} → ${expected.trim()}`, () => {
      const g = A.guessArea(P, input);
      assert.strictEqual(g.area, expected);
      assert.ok(AREAS.includes(g.area), 'result must be an exact AreasView entry');
    });
  }
  await test('unknown city falls back to the governorate, flagged unsure', () => {
    const g = A.guessArea(P, { province: 'Cairo', provinceCode: 'C', city: 'القاهرة', address: 'شارع 9' });
    assert.strictEqual(g.area, ' ( القاهرة ) القاهرة');
    assert.strictEqual(g.confident, false);
  });
  await test('dropdown search finds "المعادي" with any alef/yaa spelling', () => {
    const r1 = A.searchAreas(P, 'المعادى');
    const r2 = A.searchAreas(P, 'معادي');
    assert.ok(r1.length >= 5 && r2.length >= r1.length);
    assert.ok(r1.every((a) => AREAS.includes(a)));
  });

  console.log('\nShipping price by governorate');
  const RATES = { 'القاهرة': 60, 'الجيزة': 60, 'اطراف القاهرة و الجيزة': 70, 'الاسكندرية': 75 };
  await test('governorate list comes from AreasView, Cairo / Giza / outskirts / Alex first', () => {
    const g = A.governorates(P);
    assert.deepStrictEqual(g.slice(0, 4), ['القاهرة', 'الجيزة', 'اطراف القاهرة و الجيزة', 'الاسكندرية']);
    assert.strictEqual(new Set(g).size, g.length);
    assert.ok(g.includes('بورسعيد'), 'trimmed names (template has an extra space)');
  });
  await test('price follows the province; outskirts cities get the outskirts price', () => {
    assert.strictEqual(A.shippingFor(P, RATES, { provinceCode: 'C', city: 'مدينة نصر' }).price, 60);
    { const r = A.shippingFor(P, RATES, { provinceCode: 'GZ', city: 'الشيخ زايد' }); assert.strictEqual(r.gov, 'اطراف القاهرة و الجيزة'); assert.strictEqual(r.price, 70); }
    { const r = A.shippingFor(P, RATES, { provinceCode: 'C', city: 'التجمع الخامس' }); assert.strictEqual(r.gov, 'اطراف القاهرة و الجيزة'); assert.strictEqual(r.price, 70); }
    { const r = A.shippingFor(P, RATES, { provinceCode: 'ALX', city: '' }); assert.strictEqual(r.gov, 'الاسكندرية'); assert.strictEqual(r.price, 75); }
    { const r = A.shippingFor(P, RATES, { provinceCode: 'GZ', city: '' }); assert.strictEqual(r.gov, 'الجيزة'); assert.strictEqual(r.price, 60); }
  });
  await test('no price for a governorate → null (form falls back to the default price)', () => {
    { const r = A.shippingFor(P, RATES, { provinceCode: 'SHG', city: 'سوهاج' }); assert.strictEqual(r.gov, 'سوهاج'); assert.strictEqual(r.price, null); }
    { const r = A.shippingFor(P, {}, { provinceCode: 'C' }); assert.strictEqual(r.gov, 'القاهرة'); assert.strictEqual(r.price, null); }
  });
  await test('rate keys match with any alef / taa marbuta spelling', () => {
    assert.strictEqual(A.shippingFor(P, { 'القاهره': 55 }, { provinceCode: 'C' }).price, 55);
    assert.strictEqual(A.shippingFor(P, { 'الاسكندريه': 80 }, { provinceCode: 'ALX' }).price, 80);
  });

  const BH = require('../src/shared/blackhorse-rates');
  await test('every key in the Black Horse price list is a real governorate / AreasView area', () => {
    const areas = new Set(P.map((a) => A.areaKey(a.full)));
    const govs = new Set(A.governorates(P));
    for (const k of Object.keys(BH)) assert.ok(A.isAreaKey(k) ? areas.has(A.areaKey(k)) : govs.has(k), 'unknown key: ' + k);
  });
  const price = (provinceCode, city) => A.shippingFor(P, BH, { provinceCode, city }).price;
  await test('Black Horse list: Cairo/Giza 65, Helwan/Mokattam/1st Settlement 70', () => {
    assert.strictEqual(price('C', 'مدينة نصر'), 65);
    assert.strictEqual(price('GZ', 'فيصل'), 65);
    assert.strictEqual(price('C', 'حلوان'), 70);
    assert.strictEqual(price('C', 'المقطم'), 70);
    assert.strictEqual(price('C', 'التجمع الاول'), 70);
    assert.strictEqual(price('C', 'الرحاب'), 70);
  });
  await test('Black Horse list: October / Zayed / 5th Settlement 75, Hadayek October 80, Ayyat 105', () => {
    assert.strictEqual(price('GZ', '6 أكتوبر'), 75);
    assert.strictEqual(price('GZ', 'الشيخ زايد'), 75);
    assert.strictEqual(price('C', 'التجمع الخامس'), 75);
    assert.strictEqual(price('GZ', 'كرداسة'), 75);
    assert.strictEqual(price('GZ', 'حدائق اكتوبر'), 80);
    assert.strictEqual(price('GZ', 'البدرشين'), 80);
    assert.strictEqual(price('GZ', 'العياط'), 105);
  });
  await test('Black Horse list: governorates outside Cairo', () => {
    assert.strictEqual(price('ALX', 'سموحة'), 85);
    assert.strictEqual(price('KB', 'بنها'), 85);
    assert.strictEqual(price('SHR', 'الزقازيق'), 90);
    assert.strictEqual(price('MN', 'المنيا'), 105);
    assert.strictEqual(price('LX', 'الاقصر'), 120);
    assert.strictEqual(price('BA', 'الغردقة'), 170);
    assert.strictEqual(price('MT', 'مرسى مطروح'), 150);
    assert.strictEqual(price('JS', 'شرم الشيخ'), null, 'not on the list → default price in the form');
  });
  await test('an area price set in Settings beats its governorate', () => {
    const r = { 'القاهرة': 65, '( القاهرة ) مدينة نصر': 99 };
    assert.deepStrictEqual(A.shippingFor(P, r, { provinceCode: 'C', city: 'مدينة نصر' }), { gov: 'القاهرة', area: 'مدينة نصر', price: 99, byArea: true });
    assert.strictEqual(A.shippingFor(P, r, { provinceCode: 'C', city: 'شبرا' }).price, 65);
  });

  console.log('\nOrders');
  const order = normalizeOrder(rawOrder());
  await test('normalizeOrder flattens Shopify data', () => {
    assert.strictEqual(order.customerName, 'منى أحمد');
    assert.strictEqual(order.items.length, 2);
    assert.strictEqual(order.items[1].variantTitle, '');
    assert.strictEqual(order.total, 1270);
  });
  await test('status: awaiting → deposit → shipped, cancelled wins', () => {
    assert.strictEqual(O.orderStatus(order), 'awaiting');
    assert.strictEqual(O.orderStatus({ ...order, tags: ['deposit-600'] }), 'deposit');
    assert.strictEqual(O.orderStatus({ ...order, tags: ['deposit-600', 'shipped'] }), 'shipped');
    assert.strictEqual(O.orderStatus({ ...order, tags: ['deposit-600'], cancelledAt: '2026-11-28T00:00:00Z' }), 'cancelled');
    assert.strictEqual(O.orderStatus({ ...order, financialStatus: 'PAID' }), 'deposit');
  });
  await test('deposit amount reads deposit-<n>; largest wins if several', () => {
    assert.strictEqual(O.depositAmount({ tags: ['deposit-200', 'deposit-600', 'whatsapp-order'] }), 600);
    assert.strictEqual(O.depositAmount({ tags: ['Deposit-150.5'] }), 150.5);
  });
  await test('pieces, expected deposit, COD = total − deposit', () => {
    assert.strictEqual(O.pieceCount(order), 3);
    assert.strictEqual(O.expectedDeposit(order, 200), 600);
    assert.strictEqual(O.codAmount({ ...order, tags: ['deposit-600'] }), 670);
    assert.strictEqual(O.codAmount({ ...order, financialStatus: 'PAID' }), 0);
  });
  await test('COD uses what is still unpaid in Shopify: partly paid or partly refunded orders are not charged in full', () => {
    const o = { ...order, total: 470, tags: [] };
    assert.strictEqual(O.codAmount({ ...o, financialStatus: 'PARTIALLY_PAID', outstanding: 300 }), 300);
    assert.strictEqual(O.codAmount({ ...o, financialStatus: 'PARTIALLY_PAID', outstanding: 300, tags: ['deposit-100'] }), 200);
    assert.strictEqual(O.codAmount({ ...o, financialStatus: 'PARTIALLY_REFUNDED', outstanding: 0 }), 0, 'paid online, part refunded');
    assert.strictEqual(O.codAmount({ ...o, financialStatus: 'PENDING', outstanding: 470, tags: ['deposit-200'] }), 270);
    assert.strictEqual(O.codAmount({ ...o, financialStatus: 'PENDING', tags: ['deposit-200'] }), 270, 'no outstanding field: total − deposit');
    const raw = rawOrder();
    assert.strictEqual(normalizeOrder({ ...raw, totalOutstandingSet: { shopMoney: { amount: '300.00' } } }).outstanding, 300);
    assert.strictEqual(normalizeOrder(raw).outstanding, null);
    assert.ok(require('../src/main/shopify').ORDER_FIELDS.includes('totalOutstandingSet'));
  });
  await test('phones: local 01… and international 201…', () => {
    assert.strictEqual(O.localPhone('+20 100 123 4567'), '01001234567');
    assert.strictEqual(O.localPhone('٠١٠٠١٢٣٤٥٦٧'), '01001234567');
    assert.strictEqual(O.localPhone('1001234567'), '01001234567');
    assert.strictEqual(O.intlPhone('01001234567'), '201001234567');
    // +20 with the leading 0 kept (seen in a real order)
    assert.strictEqual(O.localPhone('+2001001234567'), '01001234567');
    assert.strictEqual(O.intlPhone('+2001001234567'), '201001234567');
    assert.strictEqual(O.localPhone('00201001234567'), '01001234567');
    assert.strictEqual(O.localPhone('201001234567'), '01001234567');
  });
  await test('merchant code = order number without #', () => assert.strictEqual(O.orderNumber(order), '1023'));

  const settings = { depositPerPiece: 200, senderName: 'ستر', whatsappNumber: '01128694391', paymentNumber: '01011628139' };
  await test('WhatsApp message has number, items, total, address, deposit and rules', () => {
    const m = O.whatsappMessage(order, settings);
    fs.writeFileSync(path.join(OUT, 'sample-whatsapp.txt'), m);
    for (const s of ['#1023', 'خمار شيفون - أسود / طويل × 2', '1270 جنيه', 'مدينة نصر', '600 جنيه', '200 × 3', '24 ساعة',
      '01011628139', 'سكرين شوت', '7 إلى 15 يوم عمل', 'بدون عربون', 'الاستبدال فقط', 'بدون مصاريف شحن', 'غير مسترد']) {
      assert.ok(m.includes(s), 'missing: ' + s);
    }
    const url = O.whatsappUrl(order, settings);
    assert.ok(url.startsWith('https://wa.me/201001234567?text='));
  });

  await test('deposit math: partial deposit is subtracted from the amount to collect', () => {
    assert.deepStrictEqual(O.depositSummary(715, 1, 200, 100), { required: 200, paid: 100, remaining: 100, cod: 615, codAfter: 515 });
    assert.deepStrictEqual(O.depositSummary(715, 1, 200, 200), { required: 200, paid: 200, remaining: 0, cod: 515, codAfter: 515 });
    assert.deepStrictEqual(O.depositSummary(715, 1, 200, ''), { required: 200, paid: 0, remaining: 200, cod: 715, codAfter: 515 });
    assert.deepStrictEqual(O.depositSummary(1270, 3, 200, 700), { required: 600, paid: 700, remaining: 0, cod: 570, codAfter: 570 });
  });
  await test('WhatsApp message with part of the deposit paid asks only for the rest', () => {
    const m = O.whatsappMessage({ ...order, tags: ['deposit-200'] }, settings); // 3 pieces → 600 required
    assert.ok(m.includes('استلمنا 200 جنيه من العربون'), m);
    assert.ok(m.includes('باقي العربون 400 جنيه'));
    assert.ok(m.includes('الباقي 670 جنيه يُدفع عند الاستلام'));
    const full = O.whatsappMessage({ ...order, tags: ['deposit-600'] }, settings);
    assert.ok(full.includes('استلمنا العربون 600 جنيه') && full.includes('الباقي 670 جنيه') && !full.includes('برجاء تحويل'));
  });

  console.log('\nCode 39 + label');
  await test('Code 39 patterns: every char has exactly 3 wide elements', () => {
    for (const [c, p] of Object.entries(O.CODE39)) assert.strictEqual(p.replace(/n/g, '').length, 3, c);
  });
  await test('Code 39 known encodings (*, 0, 1, 5, A)', () => {
    const enc = (c) => O.code39Modules(c).slice(16, 31).replace(/111/g, '11').replace(/000/g, '00');
    // module strings with wide = 2 for comparison with the published table
    const tbl = { 0: '101001101101', 1: '110100101011', 5: '110100110101', A: '110101001011' };
    for (const [c, bits] of Object.entries(tbl)) assert.strictEqual(enc(c), bits, c);
    assert.ok(O.code39Modules('1023').startsWith('1000101110111010')); // start char *
  });
  await test('label document: one A4-landscape page per order with all fields', () => {
    const o2 = normalizeOrder(rawOrder({ id: 'gid://shopify/Order/2', name: '#1024', tags: ['deposit-200'],
      lineItems: { nodes: [{ title: 'نقاب', variantTitle: 'كحلي', quantity: 1, currentQuantity: 1, originalUnitPriceSet: { shopMoney: { amount: '350' } } }] },
      currentTotalPriceSet: { shopMoney: { amount: '420', currencyCode: 'EGP' } } }));
    const html = O.labelsDocument([{ ...order, tags: ['deposit-600'] }, o2], settings, '28 نوفمبر 2026');
    fs.writeFileSync(path.join(OUT, 'sample-labels.html'), html);
    assert.ok(html.includes('size: A4 landscape'));
    assert.strictEqual((html.match(/<section class="label">/g) || []).length, 2);
    for (const s of ['ستر', 'HIJAB STORE', 'بوليصة شحن', '#1023', 'class="barcode"', 'منى أحمد', '01001234567',
      'المبلغ المطلوب تحصيله', '670 جنيه', '220 جنيه', '01128694391', 'عدد القطع', 'المعاينة قبل الدفع', 'الاستبدال فقط', 'الاتصال بالعميل قبل الوصول']) {
      assert.ok(html.includes(s), 'missing: ' + s);
    }
  });

  await test('label shows the store logo (in black) when it is available', () => {
    const logo = 'data:image/png;base64,' + fs.readFileSync(path.join(ROOT, 'assets/brand/satr-logo.png')).toString('base64');
    const html = O.labelsDocument([{ ...order, tags: ['deposit-600'] }], { ...settings, logoDataUrl: logo }, '28 نوفمبر 2026');
    fs.writeFileSync(path.join(OUT, 'sample-labels-logo.html'), html);
    assert.ok(html.includes('class="brandlogo"') && html.includes(logo.slice(0, 60)));
    assert.ok(html.includes('filter: brightness(0)'));
    assert.ok(html.includes('بوليصة شحن') && html.includes('670 جنيه'));
  });

  console.log('\nBlack Horse Excel');
  const template = fs.readFileSync(path.join(ROOT, 'assets/UploadOrders.xlsx'));
  const rows = [
    { code: 1023, sender: 'ستر', name: 'منى أحمد', phone: '01001234567', notes: 'المعاينة قبل الدفع & استبدال فقط <مهم>', area: ' ( القاهرة ) مدينة نصر', address: 'شارع عباس العقاد، مدينة نصر', content: 'خمار شيفون - أسود / طويل × 2 + إسدال صلاة', qty: 3, value: 670 },
    { code: 1024, sender: 'ستر', name: 'سارة محمود', phone: '01112223334', notes: '', area: ' ( الجيزة ) فيصل', address: 'ش الملك فيصل', content: 'نقاب - كحلي', qty: 1, value: 220 },
    { code: 1025, sender: 'ستر', name: 'Aya "Q"', phone: '01223334445', notes: 'x', area: ' ( اطراف القاهرة و الجيزة ) الشيخ زايد', address: 'الحي 16', content: 'طرحة', qty: 1, value: 0 },
  ];
  const buf = await buildBlackHorseWorkbook(template, rows);
  const outFile = path.join(OUT, 'sample-blackhorse.xlsx');
  fs.writeFileSync(outFile, buf);
  const zip = await JSZip.loadAsync(buf);
  const orig = await JSZip.loadAsync(template);

  await test('only sheet1.xml and table1.xml changed; every other part identical', async () => {
    const names = Object.keys(orig.files).filter((n) => !orig.files[n].dir);
    assert.deepStrictEqual(Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort(), names.sort());
    for (const n of names) {
      if (n === 'xl/worksheets/sheet1.xml' || n === 'xl/tables/table1.xml') continue;
      const a = await orig.file(n).async('nodebuffer');
      const b = await zip.file(n).async('nodebuffer');
      assert.ok(a.equals(b), n + ' changed');
    }
  });
  const sheet = await zip.file('xl/worksheets/sheet1.xml').async('string');
  const table = await zip.file('xl/tables/table1.xml').async('string');
  await test('dimension, Table1 ref/autoFilter and validation sqref cover all rows', () => {
    assert.ok(sheet.includes('<dimension ref="A1:J4"/>'));
    assert.ok(sheet.includes('<xm:sqref>F2:F4</xm:sqref>'));
    assert.ok(sheet.includes('<xm:f>AreasView!$A:$A</xm:f>'), 'dropdown source kept');
    assert.ok(/<table [^>]*ref="A1:J4"/.test(table));
    assert.ok(table.includes('<autoFilter ref="A1:J4"'));
  });
  await test('rows written as inlineStr (text) / numbers, header untouched, XML escaped', () => {
    assert.ok(sheet.includes('<c r="A1" s="1" t="s"><v>0</v></c>'), 'header kept');
    assert.ok(sheet.includes('<c r="A2" s="1" t="inlineStr"><is><t xml:space="preserve">1023</t></is></c>'), 'merchant code');
    assert.ok(sheet.includes('<c r="F2" s="1" t="inlineStr"><is><t xml:space="preserve"> ( القاهرة ) مدينة نصر</t></is></c>'));
    assert.ok(sheet.includes('<c r="D2" s="1" t="inlineStr"><is><t xml:space="preserve">01001234567</t></is></c>'), 'phone kept as text with leading 0');
    assert.ok(sheet.includes('<c r="J2" s="3"><v>670</v></c>'));
    assert.ok(sheet.includes('<c r="I2" s="2"><v>3</v></c>'));
    assert.ok(sheet.includes('&amp; استبدال فقط &lt;مهم&gt;'));
    assert.ok(sheet.includes('Aya &quot;Q&quot;'));
    assert.strictEqual((sheet.match(/<row /g) || []).length, 4);
  });
  await test('column order matches the template header', async () => {
    const sst = await zip.file('xl/sharedStrings.xml').async('string');
    const strings = [...sst.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''));
    const header = [...sheet.match(/<row r="1"[\s\S]*?<\/row>/)[0].matchAll(/<v>(\d+)<\/v>/g)].map((m) => strings[+m[1]]);
    assert.deepStrictEqual(header, ['كود التاجر', 'اسم الراسل علي البوليصة', 'اسم المستلم', 'موبايل المستلم', 'ملاحظات', 'المنطقة', 'العنوان', 'محتوى الشحنة', 'الكمية', 'قيمة الشحنة']);
  });
  await test('every exported area exists in AreasView', () => rows.forEach((r) => assert.ok(AREAS.includes(r.area))));

  await test('export is blocked for rows with no area or no phone, and names them', () => {
    const areaSet = new Set(AREAS);
    const orders = new Map([
      ['a', { id: 'a', name: '#1', phone: '01001234567' }],
      ['b', { id: 'b', name: '#2', phone: '' }],
      ['c', { id: 'c', name: '#3', phone: '' }],
      ['d', { id: 'd', name: '#4', phone: '01001234567' }],
    ]);
    const probs = O.exportProblems([
      { id: 'a', name: '#1', area: ' ( القاهرة ) مدينة نصر', value: 670 },
      { id: 'b', name: '#2', area: '', value: 100 },
      { id: 'c', name: '#3', area: ' ( الجيزة ) فيصل', phone: '01112223334', value: 100 }, // phone typed in the export screen
      { id: 'd', name: '#4', area: 'مدينة نصر', value: '' },
    ], orders, areaSet);
    assert.deepStrictEqual(probs.map((p) => p.name), ['#2', '#4']);
    assert.deepStrictEqual(probs[0].issues, ['المنطقة ناقصة', 'الموبايل ناقص']);
    assert.deepStrictEqual(probs[1].issues, ['المنطقة مش من قائمة بلاك هورس', 'قيمة الشحنة غلط']);
  });

  console.log('\nBlack Horse Excel opened in LibreOffice (headless)');
  const soffice = findSoffice();
  if (!soffice) {
    skipped++;
    console.log('  ⚠ SKIPPED: LibreOffice not found (install it or set SOFFICE=/path/to/soffice)');
  } else {
    const lo = await libreOfficeRoundTrip(soffice, buf);
    await test('area dropdown survives: list validation on F2:F4 pointing at AreasView', () => {
      assert.ok(lo.validation, 'no data validation after LibreOffice round-trip');
      assert.strictEqual(lo.validation.type, 'list');
      assert.strictEqual(lo.validation.sqref, 'F2:F4');
      assert.ok(/^AreasView!\$A(\$\d+)?:\$A/.test(lo.validation.formula), 'formula: ' + lo.validation.formula);
      assert.notStrictEqual(lo.validation.showDropDown, 'true', 'in-cell dropdown hidden'); // Excel: true = hide arrow
    });
    await test('LibreOffice reads 1,387 areas and every exported area matches one exactly', () => {
      assert.strictEqual(lo.areasList.length, 1387);
      assert.deepStrictEqual(lo.areasList, AREAS, 'AreasView list changed');
      const set = new Set(lo.areasList);
      for (let r = 2; r <= rows.length + 1; r++) {
        assert.ok(set.has(lo.areaColumn[r]), `F${r} = ${JSON.stringify(lo.areaColumn[r])} is not in AreasView`);
      }
    });
    await test('the check catches a wrong area (not vacuous)', async () => {
      const bad = await buildBlackHorseWorkbook(template, [{ ...rows[0], area: '( القاهرة ) مدينة نصر' }]); // missing leading space
      const lo2 = await libreOfficeRoundTrip(soffice, bad);
      assert.strictEqual(lo2.validation.sqref, 'F2');
      assert.ok(!new Set(lo2.areasList).has(lo2.areaColumn[2]));
    });
  }

  console.log('\nArabic digits');
  await test('Arabic and Persian digits become Latin (phones, prices, export values)', () => {
    assert.strictEqual(O.toLatinDigits('٠١٢٣٤٥٦٧٨٩ ۰۱۲۳۴۵۶۷۸۹ ١٢٫٥'), '0123456789 0123456789 12.5');
    assert.strictEqual(O.localPhone('۰۱۰۰۱۲۳۴۵۶۷'), '01001234567');
    assert.strictEqual(O.depositSummary('٧١٥', 1, '٢٠٠', '١٠٠').cod, 615);
    assert.deepStrictEqual(O.exportProblems([{ id: 'a', name: '#1', area: AREAS[0], value: '٦١٥' }], new Map([['a', { phone: '٠١٠٠١٢٣٤٥٦٧' }]]), new Set(AREAS)), []);
    assert.strictEqual(A.normalizeArabic('٦ اكتوبر') , A.normalizeArabic('6 اكتوبر'));
  });
  await test('month close: delivered orders with no product cost block that month and later ones', () => {
    const reviews = [
      { key: 'order:1:cost', order: '#1001', orderId: '1' },
      { key: 'order:2:cost', order: '#1002', orderId: '2' },
      { key: 'order:3:cost', order: '#1003', orderId: '3' },
      { key: 'order:4:unbalanced', order: '#1004', orderId: '4' },
    ];
    const orders = new Map([
      ['1', { name: '#1001', deliveredAt: '2027-01-31T22:30:00Z' }], // 1 Feb 00:30 in Cairo
      ['2', { name: '#1002', deliveredAt: '2027-01-15T10:00:00Z' }],
      ['4', { name: '#1004', deliveredAt: '2027-01-10T10:00:00Z' }],
    ]);
    // #1003 isn't loaded here, so its delivery month is unknown: it blocks too (safer).
    assert.deepStrictEqual(O.closeBlockers(reviews, orders, '2027-01'), ['#1002', '#1003']);
    assert.deepStrictEqual(O.closeBlockers(reviews, orders, '2027-02'), ['#1001', '#1002', '#1003']);
    assert.deepStrictEqual(O.closeBlockers([], orders, '2027-01'), []);
    assert.deepStrictEqual(O.closeBlockers(undefined, orders, '2027-01'), []);
    assert.strictEqual(O.cairoMonth('2027-01-31T22:30:00Z'), '2027-02');
    assert.strictEqual(O.cairoMonth(''), '');
  });

  console.log('\nOrder sync');
  const { OrderSync } = require('../src/main/sync');
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'satr-sync-'));
  const mkOrder = (id, createdMinAgo, updatedMinAgo) => ({
    id: 'gid://shopify/Order/' + id, name: '#' + id,
    createdAt: new Date(Date.now() - createdMinAgo * 60000).toISOString(),
    updatedAt: new Date(Date.now() - updatedMinAgo * 60000).toISOString(),
    tags: [], items: [], total: 100,
  });
  await test('an order edited from this device does not push the sync past unseen orders', async () => {
    const queries = [];
    let serverOrders = [mkOrder(1, 60, 60)];
    const client = { ordersByQuery: async (q) => { queries.push(q); return serverOrders; }, order: async () => mkOrder(2, 1000, 0) };
    const sync = new OrderSync(client, tmp, () => 'x.myshopify.com');
    await sync.pollOnce();
    const before = sync.lastSync;
    await sync.refresh('gid://shopify/Order/2'); // e.g. deposit recorded just now
    assert.strictEqual(sync.lastSync, before, 'refresh must not move lastSync');
    serverOrders = [];
    await sync.pollOnce();
    const since = /updated_at:>'([^']+)'/.exec(queries[queries.length - 1])[1];
    assert.ok(new Date(since) <= new Date(before), 'next poll still covers the time before the edit');
  });
  await test('notifies new orders, but not old orders that were only edited', async () => {
    const fresh = [];
    let serverOrders = [mkOrder(10, 120, 120)];
    const client = { ordersByQuery: async () => serverOrders, order: async () => null };
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'satr-sync-'));
    const sync = new OrderSync(client, dir, () => 'x.myshopify.com');
    sync.on('new-orders', (list) => fresh.push(...list.map((o) => o.name)));
    await sync.pollOnce(); // first run: no notifications
    serverOrders = [mkOrder(11, 0, 0), mkOrder(12, 60 * 24 * 40, 0)]; // brand new + 40 days old just edited
    await sync.pollOnce();
    assert.deepStrictEqual(fresh, ['#11']);
  });
  await test('a cache file that cannot be written does not crash the app', async () => {
    const client = { ordersByQuery: async () => [mkOrder(20, 5, 5)], order: async () => null };
    const sync = new OrderSync(client, path.join(tmp, 'does', 'not', 'exist'), () => 'x.myshopify.com');
    const origError = console.error;
    console.error = () => {};
    try {
      await sync.pollOnce();
    } finally {
      console.error = origError;
    }
    assert.strictEqual(sync.orders.size, 1);
  });

  await test('older orders come in once, without notifications, and never replace a copy already here', async () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'satr-sync-'));
    const DAY_MIN = 24 * 60;
    const server = [mkOrder(30, 5, 5), mkOrder(31, 10 * DAY_MIN, 10), mkOrder(32, 40 * DAY_MIN, 40 * DAY_MIN), mkOrder(33, 170 * DAY_MIN, 170 * DAY_MIN)];
    const queries = [];
    let fail = false;
    const client = {
      ordersByQuery: async (q, opts) => {
        queries.push([q, opts]);
        if (q.startsWith('created_at:<=')) { if (fail) throw new Error('offline'); return server.map((o) => ({ ...o, stale: true })); }
        return q.startsWith('created_at:>=') ? server.slice(0, 2) : [];
      },
      order: async () => null,
    };
    const notified = [];
    const statuses = [];
    const sync = new OrderSync(client, dir, () => 'x.myshopify.com');
    sync.on('new-orders', (l) => notified.push(...l));
    sync.on('status', (s) => statuses.push(s));
    await sync.pollOnce();
    assert.strictEqual(sync.orders.size, 2, 'a plain poll brings no older orders');
    fail = true;
    const err = console.error;
    console.error = () => {};
    try { await sync.tick(); await sync.tick(); } finally { console.error = err; }
    assert.strictEqual(queries.filter(([q]) => q.startsWith('created_at:<=')).length, 1, 'a failure waits before trying again');
    assert.strictEqual(sync.backfilled, false);
    fail = false;
    sync.backfillRetryAt = 0;
    const before = sync.lastSync;
    await sync.tick();
    assert.strictEqual(sync.orders.size, 4);
    assert.deepStrictEqual(notified, []);
    assert.strictEqual(sync.lastSync, before, 'lastSync does not move');
    assert.ok(!sync.orders.get('gid://shopify/Order/30').stale, 'an order already here is left alone');
    assert.strictEqual(statuses[statuses.length - 1].count, 4);
    assert.ok(queries[queries.length - 1][1].maxPages > 40, 'not cut at 2000 orders');
    const n = queries.length;
    const again = new OrderSync(client, dir, () => 'x.myshopify.com'); // next launch
    await again.tick();
    assert.deepStrictEqual([again.backfilled, again.orders.size, queries.length], [true, 4, n + 1], 'only the poll runs');
    assert.deepStrictEqual(await again.backfill(), { added: 0, total: 4 }, 'the Settings button');
    again.reset();
    assert.strictEqual(again.backfilled, false, 'another store starts over');
  });
  await test('a backfill still running when the sync stops (store changed) is dropped', async () => {
    let release;
    const client = { ordersByQuery: () => new Promise((r) => { release = r; }), order: async () => null };
    const sync = new OrderSync(client, fs.mkdtempSync(path.join(require('os').tmpdir(), 'satr-sync-')), () => 'x.myshopify.com');
    const p = sync.backfill();
    sync.reset();
    release([mkOrder(40, 5, 5)]);
    assert.deepStrictEqual(await p, { added: 0, total: 0, dropped: true });
    assert.strictEqual(sync.backfilled, false);
  });
  await test('a sync stopped during its poll starts no backfill; orders of the last day are left to the polls', async () => {
    const qs = [];
    let release;
    const client = { ordersByQuery: (q) => { qs.push(q); return qs.length === 1 ? new Promise((r) => { release = r; }) : Promise.resolve([]); }, order: async () => null };
    const sync = new OrderSync(client, fs.mkdtempSync(path.join(require('os').tmpdir(), 'satr-sync-')), () => 'x.myshopify.com');
    const p = sync.tick();
    sync.stop();
    release([mkOrder(50, 5, 5)]);
    await p;
    assert.strictEqual(qs.length, 1);
    await sync.backfill();
    const until = new Date(/created_at:<='([^']+)'/.exec(qs[1])[1]).getTime();
    assert.ok(Math.abs(Date.now() - 24 * 3600 * 1000 - until) < 60000);
  });

  console.log('\nOpen at login, backup age');
  const LI = require('../src/main/loginItem');
  const loginRig = ({ packaged = true, platform = 'darwin' } = {}) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-login-'));
    const rig = { home, saved: {}, native: [], on: false };
    rig.app = {
      isPackaged: packaged,
      getLoginItemSettings: (q) => { rig.query = q; return { openAtLogin: rig.on }; },
      setLoginItemSettings: (s) => { rig.native.push(s); rig.on = s.openAtLogin; },
    };
    rig.settings = { load: () => rig.saved, saveInternal: (p) => Object.assign(rig.saved, p) };
    rig.item = LI.loginItem({ app: rig.app, platform, home, exe: '/Applications/Satr Orders.app/Contents/MacOS/Satr Orders' });
    rig.run = () => LI.ensureLoginDefault({ app: rig.app, settings: rig.settings, item: rig.item });
    return rig;
  };
  await test('open at login (Mac): turned on once when off, and a later "off" is respected', () => {
    const r = loginRig();
    assert.strictEqual(r.run(), true);
    const file = path.join(r.home, 'Library/LaunchAgents/store.satrhijab.orders.login.plist');
    const plist = fs.readFileSync(file, 'utf8');
    assert.deepStrictEqual([...plist.matchAll(/<string>([^<]*)<\/string>/g)].slice(1, -1).map((m) => m[1]), ['/usr/bin/open', '-g', '-a', '/Applications/Satr Orders.app', '--args', '--hidden']);
    if (process.platform === 'darwin') execFileSync('/usr/bin/plutil', ['-lint', file]);
    assert.deepStrictEqual([r.item.get(), r.saved.loginItemAsked, r.native.length], [true, true, 0]);
    fs.writeFileSync(path.join(r.home, 'Library/LaunchAgents/other.plist'), 'x');
    assert.strictEqual(r.item.set(false), false); // the checkbox
    assert.strictEqual(r.run(), false);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['other.plist'], 'only our own file is removed');
    assert.strictEqual(r.item.set(false), false, 'already off');
  });
  await test('open at login: already on, not a Mac, or not installed → nothing is changed', () => {
    const on = loginRig();
    on.item.set(true);
    assert.strictEqual(on.run(), false);
    assert.strictEqual(on.saved.loginItemAsked, true);
    const dev = loginRig({ packaged: false });
    dev.run();
    assert.strictEqual(dev.item.get(), false);
    const win = loginRig({ platform: 'win32' });
    win.run();
    assert.deepStrictEqual([win.native.length, win.item.set(true), win.native[0]], [0, true, { openAtLogin: true, args: ['--hidden'] }]);
    assert.deepStrictEqual(win.query, { args: ['--hidden'] });
  });
  await test('backup warning: older than 2 days, or none while signed in', () => {
    const st = (lastBackup, x = {}) => ({ configured: true, signedIn: true, lastBackup, ...x });
    assert.strictEqual(O.staleBackup(st('2026-12-17'), '2026-12-17'), null);
    assert.strictEqual(O.staleBackup(st('2026-12-15'), '2026-12-17'), null, 'exactly 2 days is fine');
    assert.deepStrictEqual(O.staleBackup(st('2026-12-14'), '2026-12-17'), { days: 3 });
    assert.deepStrictEqual(O.staleBackup(st('2026-12-30'), '2027-01-02'), { days: 3 }, 'across the year');
    assert.deepStrictEqual(O.staleBackup(st('2026-12-10', { signedIn: false }), '2026-12-17'), { days: 7 }, 'signed out: no backups are being made');
    assert.deepStrictEqual(O.staleBackup(st(''), '2026-12-17'), { days: null });
    assert.strictEqual(O.staleBackup(st('', { signedIn: false }), '2026-12-17'), null);
    assert.strictEqual(O.staleBackup({ configured: false }, '2026-12-17'), null);
    assert.strictEqual(O.staleBackup(null, '2026-12-17'), null);
  });

  await test('main.js, preload.js and the window scripts parse', () => {
    for (const f of ['main.js', 'preload.js', ...fs.readdirSync(path.join(ROOT, 'renderer')).filter((x) => x.endsWith('.js')).map((x) => 'renderer/' + x)]) {
      execFileSync(process.execPath, ['--check', path.join(ROOT, f)], { stdio: 'pipe' });
    }
  });

  console.log('\nBackup folder');
  const BF = require('../src/main/backupFolder');
  const bfHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'satr-home-'));
  const bfWrite = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  await test('the folder hint: cloud folders that exist, full iCloud last, and whether the backups are in one', async () => {
    const home = bfHome();
    const current = path.join(home, 'Documents/Satr Backups');
    const hint = (left, cur = current) => BF.backupHint({ home, current: cur, platform: 'darwin', bytesLeft: async () => left });
    assert.deepStrictEqual((await hint(0)).options, []);
    const icloud = path.join(home, 'Library/Mobile Documents/com~apple~CloudDocs');
    fs.mkdirSync(icloud, { recursive: true });
    assert.deepStrictEqual((await hint(0)).options, [{ name: 'iCloud Drive', root: icloud, full: true }]);
    assert.strictEqual((await hint(5e9)).options[0].full, false);
    assert.strictEqual((await hint(null)).options[0].full, false, 'unknown is not full');
    const g = path.join(home, 'Library/CloudStorage/GoogleDrive-a@b.c/My Drive');
    fs.mkdirSync(g, { recursive: true });
    assert.deepStrictEqual((await hint(0)).options.map((o) => o.name), ['Google Drive', 'iCloud Drive']);
    assert.strictEqual((await hint(0)).cloud, null);
    assert.strictEqual((await hint(0, path.join(icloud, 'Satr Backups'))).cloud.full, true);
    const { options } = await hint(0);
    assert.strictEqual(BF.folderFor(icloud, options), path.join(icloud, 'Satr Backups'), 'the top of the drive gets its own folder');
    assert.strictEqual(BF.folderFor(path.join(icloud, 'Work'), options), path.join(icloud, 'Work'));
  });
  await test('iCloud space is read from brctl; any failure means unknown', async () => {
    const run = (err, out) => (_c, _a, _o, cb) => cb(err, out);
    assert.strictEqual(await BF.icloudBytesLeft(run(null, '0 bytes of quota remaining in personal account\n')), 0);
    assert.strictEqual(await BF.icloudBytesLeft(run(null, '4096 bytes of quota remaining in personal account\n')), 4096);
    assert.strictEqual(await BF.icloudBytesLeft(run(new Error('no'), '')), null);
    assert.strictEqual(await BF.icloudBytesLeft(run(null, 'signed out')), null);
  });
  await test('moving the backups copies them and the receipts, keeps the old folder, and replaces nothing', () => {
    const home = bfHome();
    const from = path.join(home, 'old');
    const to = path.join(home, 'cloud', 'Satr Backups');
    bfWrite(path.join(from, 'satr-backup-2026-12-15.json'), 'A');
    bfWrite(path.join(from, 'satr-backup-2026-12-16.json'), 'B');
    bfWrite(path.join(from, 'satr-backup-2026-12-17.json'), 'C');
    bfWrite(path.join(from, 'notes.txt'), 'mine');
    bfWrite(path.join(from, 'attachments', 'app_1.pdf'), 'R1');
    bfWrite(path.join(to, 'satr-backup-2026-12-16.json'), 'B');
    bfWrite(path.join(to, 'satr-backup-2026-12-17.json'), 'other');
    const r = BF.copyBackups(from, to);
    assert.deepStrictEqual([r.copied, r.same, r.conflicts], [2, 1, ['satr-backup-2026-12-17.json']]);
    assert.deepStrictEqual([...r.receipts], [[path.join(from, 'attachments', 'app_1.pdf'), path.join(to, 'attachments', 'app_1.pdf')]]);
    assert.deepStrictEqual(fs.readdirSync(to).sort(), ['attachments', 'satr-backup-2026-12-15.json', 'satr-backup-2026-12-16.json', 'satr-backup-2026-12-17.json']);
    assert.strictEqual(fs.readFileSync(path.join(to, 'satr-backup-2026-12-17.json'), 'utf8'), 'other', 'not replaced');
    assert.strictEqual(fs.readFileSync(path.join(to, 'attachments', 'app_1.pdf'), 'utf8'), 'R1');
    assert.deepStrictEqual(fs.readdirSync(from).sort(), ['attachments', 'notes.txt', 'satr-backup-2026-12-15.json', 'satr-backup-2026-12-16.json', 'satr-backup-2026-12-17.json']);
    assert.deepStrictEqual([BF.copyBackups(from, to).copied, BF.copyBackups(from, from).copied], [0, 0], 'again, or the same folder: nothing to do');
    assert.strictEqual(BF.copyBackups(path.join(home, 'missing'), to).copied, 0, 'no old folder yet');
    assert.throws(() => BF.copyBackups(from, path.join(from, 'notes.txt')), 'a place that cannot hold a folder');
    assert.throws(() => BF.copyBackups(path.join(from, 'notes.txt'), to), 'an old folder that cannot be read is not "nothing to copy"');
  });
  await test('the new folder is saved only after the copy worked', () => {
    const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const h = main.slice(main.indexOf("handle('acct:chooseBackupDir'"), main.indexOf("handle('acct:openBackupDir'"));
    assert.ok(h.indexOf('copyBackups(from, to)') > 0 && h.indexOf('copyBackups(from, to)') < h.indexOf('settings.save({ backupDir'));
    assert.ok(!/unlink|rmSync|rmdir/.test(h), 'nothing is deleted');
  });

  console.log('\nShipped step');
  const { markShipped } = require('../src/main/shipping');
  const shipOrder = (n, tags, extra = {}) => ({ id: 'gid://shopify/Order/' + n, name: '#' + n, tags, items: [], total: 100, ...extra });
  const shipSet = () => [
    shipOrder(1, ['deposit-200', 'bh-exported']), shipOrder(2, ['BH-Exported']), shipOrder(3, ['deposit-200']),
    shipOrder(4, ['bh-exported', 'shipped']), shipOrder(5, ['bh-exported', 'shipped', 'delivered']),
    shipOrder(6, ['bh-exported', 'shipped', 'returned']), shipOrder(7, ['bh-exported'], { cancelledAt: '2026-12-01T00:00:00Z' }),
  ];
  await test('exported but not shipped: cancelled, shipped, delivered, returned and never exported are out', () => {
    assert.deepStrictEqual(shipSet().filter(O.awaitingShip).map((o) => o.name), ['#1', '#2']);
  });
  await test('marking shipped re-reads Shopify, tags only what may move, and says why for the rest', async () => {
    const orders = shipSet();
    const writes = [];
    const seen = [];
    const client = {
      ordersByIds: async (ids) => orders.filter((o) => ids.includes(o.id)).map((o) => ({ ...o, tags: [...o.tags] })),
      addTags: async (id, tags) => {
        if (id.endsWith('/2')) throw new Error('boom');
        writes.push([id, tags]);
        orders.find((o) => o.id === id).tags.push(...tags);
      },
    };
    const ids = [...orders.map((o) => o.id), orders[0].id, 'gid://shopify/Order/99'];
    const r = await markShipped(client, { upsert: (l) => seen.push(...l) }, ids);
    assert.deepStrictEqual(writes, [['gid://shopify/Order/1', ['shipped']]], 'one write, and only the shipped tag');
    assert.deepStrictEqual([r.done, r.doneIds], [['#1'], ['gid://shopify/Order/1']]);
    assert.deepStrictEqual(r.skipped.map((s) => s.name), ['#2', '#3', '#4', '#5', '#6', '#7', '99']);
    assert.strictEqual(r.skipped[0].reason, 'boom');
    assert.ok(seen[seen.length - 1].tags.includes('shipped'), 'the mirror gets the order as Shopify has it now');
  });
  await test('marking shipped still reports success when only the re-read afterwards fails', async () => {
    let reads = 0;
    const client = { ordersByIds: async () => { if (reads++) throw new Error('offline'); return [shipSet()[0]]; }, addTags: async () => {} };
    assert.deepStrictEqual((await markShipped(client, { upsert() {} }, ['gid://shopify/Order/1'])).done, ['#1']);
  });
  await test('the export asks before marking shipped, and tags nothing as shipped by itself', () => {
    const app = fs.readFileSync(path.join(ROOT, 'renderer/app.js'), 'utf8');
    const run = app.slice(app.indexOf('async function runExport'), app.indexOf('// ---------------- message order form'));
    assert.ok(/toShip\.length && confirm\(t\('أعلّم الأوردرات دي اتشحنت؟'\)[^\n]*\) await doShipped\(toShip\.map/.test(run));
    const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const exp = main.slice(main.indexOf("handle('bh:export'"), main.indexOf("handle('products:list'"));
    assert.ok(exp.includes('toShip') && !/'shipped'/.test(exp));
  });

  console.log('\nShopify client (mocked fetch)');
  const { ShopifyClient } = require('../src/main/shopify');
  const mockFetch = (handler) => {
    const calls = [];
    global.fetch = async (url, opts) => {
      const body = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body) : JSON.parse(opts.body);
      calls.push({ url, body, headers: opts.headers });
      const [status, json] = handler(url, body, calls.length);
      return { ok: status < 300, status, text: async () => JSON.stringify(json) };
    };
    return calls;
  };
  const cfg = { storeDomain: '0bhtzh-gk', apiVersion: '2026-10', authMode: 'client', clientId: 'id', clientSecret: 'sec' };

  await test('client credentials token is fetched once, reused, and refreshed after a 401', async () => {
    let tokenN = 0;
    let fail401 = false;
    const calls = mockFetch((url) => {
      if (url.endsWith('/admin/oauth/access_token')) return [200, { access_token: 'tok' + ++tokenN, expires_in: 86399 }];
      if (fail401) { fail401 = false; return [401, { errors: 'expired' }]; }
      return [200, { data: { shop: { name: 'Satr', currencyCode: 'EGP', myshopifyDomain: '0bhtzh-gk.myshopify.com' } } }];
    });
    const c = new ShopifyClient(() => cfg);
    await c.shopInfo();
    await c.shopInfo();
    assert.strictEqual(tokenN, 1);
    assert.strictEqual(calls[0].url, 'https://0bhtzh-gk.myshopify.com/admin/oauth/access_token');
    assert.strictEqual(calls[0].body.grant_type, 'client_credentials');
    assert.ok(calls[1].url.endsWith('/admin/api/2026-10/graphql.json'));
    assert.strictEqual(calls[1].headers['X-Shopify-Access-Token'], 'tok1');
    fail401 = true;
    await c.shopInfo();
    assert.strictEqual(tokenN, 2);
    assert.strictEqual(calls[calls.length - 1].headers['X-Shopify-Access-Token'], 'tok2');
  });

  await test('message order: stops before draftOrderComplete when payment terms are missing', async () => {
    const ops = [];
    mockFetch((url, body) => {
      if (url.endsWith('access_token')) return [200, { access_token: 't', expires_in: 86399 }];
      const q = body.query;
      if (q.includes('paymentTermsTemplates')) { ops.push('templates'); return [200, { data: { paymentTermsTemplates: [{ id: 'gid://shopify/PaymentTermsTemplate/9', paymentTermsType: 'FULFILLMENT' }] } }]; }
      if (q.includes('draftOrderCreate')) {
        ops.push('create');
        assert.strictEqual(body.variables.input.paymentTerms.paymentTermsTemplateId, 'gid://shopify/PaymentTermsTemplate/9');
        return [200, { data: { draftOrderCreate: { draftOrder: { id: 'gid://shopify/DraftOrder/1', name: '#D1', paymentTerms: null }, userErrors: [] } } }];
      }
      if (q.includes('draftOrderComplete')) { ops.push('complete'); return [200, { data: {} }]; }
      return [500, {}];
    });
    const c = new ShopifyClient(() => cfg);
    await assert.rejects(() => c.createMessageOrder({ lineItems: [] }), /ما اتحطتش/);
    assert.deepStrictEqual(ops, ['templates', 'create']);
  });

  await test('message order: completes when "Due on fulfillment" is set; userErrors stop it', async () => {
    const ops = [];
    let createErrors = [];
    mockFetch((url, body) => {
      if (url.endsWith('access_token')) return [200, { access_token: 't', expires_in: 86399 }];
      const q = body.query;
      if (q.includes('paymentTermsTemplates')) return [200, { data: { paymentTermsTemplates: [{ id: 'T9', paymentTermsType: 'FULFILLMENT' }] } }];
      if (q.includes('draftOrderCreate')) { ops.push('create'); return [200, { data: { draftOrderCreate: { draftOrder: createErrors.length ? null : { id: 'D1', name: '#D1', paymentTerms: { id: 'P', paymentTermsType: 'FULFILLMENT' } }, userErrors: createErrors } } }]; }
      if (q.includes('draftOrderComplete')) {
        ops.push('complete');
        assert.ok(!q.includes('paymentPending'), 'must not pass paymentPending');
        return [200, { data: { draftOrderComplete: { draftOrder: { id: 'D1', order: { id: 'gid://shopify/Order/9', name: '#1040', displayFinancialStatus: 'PENDING' } }, userErrors: [] } } }];
      }
      return [500, {}];
    });
    const c = new ShopifyClient(() => cfg);
    const r = await c.createMessageOrder({ lineItems: [] });
    assert.strictEqual(r.orderName, '#1040');
    assert.deepStrictEqual(ops, ['create', 'complete']);
    createErrors = [{ field: ['paymentTerms'], message: 'Access denied' }];
    await assert.rejects(() => c.createMessageOrder({ lineItems: [] }), /Access denied/);
    assert.deepStrictEqual(ops, ['create', 'complete', 'create']);
  });

  console.log('\nAfter shipping: delivered / returned / received / settled');
  const LC = require('../src/shared/lifecycle');
  const { writeWorkbook, readFirstSheet } = require('../src/main/xlsx');
  const base = (over = {}) => ({ id: 'gid://shopify/Order/' + (over.n || 1), name: '#' + (over.n || 1), tags: [], items: [{ title: 'خمار', quantity: 1, price: 400 }], total: 470, phone: '01001234567', createdAt: '2026-11-01T10:00:00Z', ...over });

  await test('settling: the books expect only the COD of the orders that were really settled', () => {
    // applyLifecycle returns the settled orders by name; a skipped order must not count.
    const a = base({ n: 1, tags: ['deposit-200', 'shipped', 'delivered'] });
    const b = base({ n: 2, tags: ['deposit-100', 'shipped', 'delivered'] });
    assert.strictEqual(LC.settledCod([a, b], ['#1']), 270, 'only #1: 470 − 200');
    assert.strictEqual(LC.settledCod([a, b], ['#1', '#2']), 640);
    assert.strictEqual(LC.settledCod([a, b], []), 0, 'nothing settled: nothing expected');
  });

  await test('statement → books: only the orders Shopify really marked count; a returns-only line keeps its fee (N8)', () => {
    const m = (line, name, collected, over = {}) => ({ line, orderId: `gid://shopify/Order/${line}`, orderName: name, collected, expected: collected, shippingFee: 0, codFee: 0, returnFee: 0, diff: 0, ...over });
    const st = { feeColumns: true, picked: new Set([1, 2]), matches: [m(1, '#1', 500, { shippingFee: 40 }), m(2, '#2', 370, { shippingFee: 30 }), m(3, '#3', 0, { returnFee: 35 })] };
    const both = LC.statementBooks(st, ['#1', '#2']);
    assert.deepStrictEqual([both.received, both.expectedCod, both.shippingFees, both.returnFees, both.lines.length], [765, 870, 70, 35, 3]);
    const one = LC.statementBooks(st, ['#1']);
    assert.deepStrictEqual([one.received, one.expectedCod, one.shippingFees, one.returnFees], [425, 500, 40, 35], '#2 keeps its share for later');
    assert.deepStrictEqual(one.lines.map((l) => l.orderId), ['gid://shopify/Order/1', 'gid://shopify/Order/3']);
    assert.strictEqual(LC.statementBooks(st, []), null, 'picked but none marked: nothing for the books yet');
  });

  await test('statement → books: return fees of a statement go with its first import only; a re-import shows what it leaves out (M3)', () => {
    const m = (line, name, collected, over = {}) => ({ line, orderId: `o${line}`, orderName: name, collected, expected: collected, shippingFee: 0, codFee: 0, returnFee: 0, diff: 0, status: 'matched', ...over });
    const rows = [m(1, '#A', 500, { shippingFee: 40 }), m(2, '#B', 370, { shippingFee: 34 }), m(3, '#R', 0, { returnFee: 65, status: 'blocked' })];
    const first = LC.statementBooks({ feeColumns: true, picked: new Set([1, 2]), matches: rows }, ['#A']);
    assert.deepStrictEqual([first.received, first.returnFees, first.skippedReturnFees], [395, 65, 0]);
    // Real re-import: #A now «اتحصّل قبل كده», #B picked again.
    const again = LC.statementBooks({ feeColumns: true, picked: new Set([2]), matches: [{ ...rows[0], status: 'settled' }, rows[1], rows[2]] }, ['#B']);
    assert.deepStrictEqual([again.received, again.returnFees, again.skippedReturnFees], [336, 0, 0], 'already carried by the first import');
    assert.strictEqual(first.received + again.received, 731, 'the bank gets the whole transfer');
    // An all-returns statement (nothing to settle): its fees, once.
    assert.strictEqual(LC.statementBooks({ feeColumns: true, picked: new Set(), matches: [rows[2]] }, []).returnFees, 65);
  });

  await test('statement → books R4: a line whose amount differs left unpicked on the first import does not stop the return fees; a matched one left out does, with the warning', () => {
    const m = (line, name, collected, over = {}) => ({ line, orderId: `o${line}`, orderName: name, collected, expected: collected, shippingFee: 0, codFee: 0, returnFee: 0, diff: 0, status: 'matched', ...over });
    const rows = [m(1, '#A', 500), m(2, '#D', 300, { status: 'diff', diff: 20 }), m(3, '#R', 0, { returnFee: 65, status: 'blocked' })];
    const first = LC.statementBooks({ feeColumns: true, picked: new Set([1]), matches: rows }, ['#A']);
    assert.deepStrictEqual([first.returnFees, first.skippedReturnFees], [65, 0]);
    const second = LC.statementBooks({ feeColumns: true, picked: new Set([2]), matches: [{ ...rows[0], status: 'settled' }, rows[1], rows[2]] }, ['#D']);
    assert.deepStrictEqual([second.returnFees, second.skippedReturnFees], [0, 0]);
    const leftOut = LC.statementBooks({ feeColumns: true, picked: new Set([2]), matches: rows }, ['#D']);
    assert.deepStrictEqual([leftOut.returnFees, leftOut.skippedReturnFees], [0, 65]);
  });

  await test('states move only forward and in order; cancelled orders are blocked', () => {
    const unshipped = base({ tags: ['deposit-200'] });
    const shipped = base({ tags: ['deposit-200', 'shipped'] });
    const delivered = base({ tags: ['shipped', 'delivered'] });
    const returned = base({ tags: ['shipped', 'returned'] });
    assert.strictEqual(LC.blockReason(unshipped, 'delivered'), 'لسه ما اتشحنش');
    assert.strictEqual(LC.blockReason(unshipped, 'returned'), 'لسه ما اتشحنش');
    assert.strictEqual(LC.blockReason(shipped, 'delivered'), null);
    assert.strictEqual(LC.blockReason(shipped, 'returned'), null);
    assert.strictEqual(LC.blockReason(shipped, 'returnReceived'), 'مش متعلّم إنه مرتجع');
    assert.strictEqual(LC.blockReason(shipped, 'settled'), 'مش متعلّم إنه اتسلّم');
    assert.strictEqual(LC.blockReason(delivered, 'returned'), 'متعلّم إنه اتسلّم');
    assert.strictEqual(LC.blockReason(delivered, 'delivered'), 'متعلّم إنه اتسلّم قبل كده');
    assert.strictEqual(LC.blockReason(delivered, 'settled'), null);
    assert.strictEqual(LC.blockReason(returned, 'delivered'), 'متعلّم إنه مرتجع');
    assert.strictEqual(LC.blockReason(returned, 'returnReceived'), null);
    assert.strictEqual(LC.blockReason(base({ tags: ['shipped', 'returned', 'return-received'] }), 'returnReceived'), 'المرتجع اتستلم قبل كده');
    assert.strictEqual(LC.blockReason(base({ tags: ['shipped', 'delivered', 'cod-settled'] }), 'settled'), 'اتحصّل قبل كده');
    for (const a of LC.ACTIONS) assert.strictEqual(LC.blockReason(base({ tags: ['shipped', 'returned', 'delivered'], cancelledAt: '2026-11-02' }), a), 'الأوردر ملغي');
  });
  await test('order status: returned / delivered come after shipped in the pipeline', () => {
    assert.strictEqual(O.orderStatus(base({ tags: ['deposit-200', 'shipped', 'delivered'] })), 'delivered');
    assert.strictEqual(O.orderStatus(base({ tags: ['deposit-200', 'shipped', 'returned', 'return-received'] })), 'returned');
    assert.strictEqual(O.orderStatus(base({ tags: ['shipped', 'returned'], cancelledAt: 'x' })), 'cancelled');
  });
  await test('each action writes its tag and metafields; returned needs a reason, settled a valid date', () => {
    const now = new Date('2026-12-04T09:00:00Z');
    assert.deepStrictEqual(LC.planAction('delivered', {}, now), { tags: ['delivered'], metafields: { delivered_at: '2026-12-04T09:00:00.000Z' } });
    assert.throws(() => LC.planAction('returned', {}), /اختار سبب المرتجع/);
    assert.throws(() => LC.planAction('returned', { reason: 'hacked' }), /اختار سبب المرتجع/);
    assert.deepStrictEqual(LC.planAction('returned', { reason: 'refused' }, now).metafields, { return_reason: 'refused', returned_at: '2026-12-04T09:00:00.000Z' });
    assert.deepStrictEqual(LC.planAction('returnReceived', {}, now).tags, ['return-received']);
    const st = LC.planAction('settled', { date: '2026-12-03', ref: ' TR-55 ' }, now);
    assert.deepStrictEqual(st, { tags: ['cod-settled'], metafields: { settled_at: '2026-12-03T00:00:00.000Z', settlement_ref: 'TR-55' } });
    assert.throws(() => LC.planAction('settled', { date: 'not a date' }), /تاريخ التحصيل غلط/);
    for (const k of ['delivered_at', 'returned_at', 'return_received_at', 'settled_at']) assert.strictEqual(LC.METAFIELD_TYPES[k], 'date_time');
    assert.strictEqual(LC.METAFIELD_TYPES.restocked, 'boolean');
  });
  await test('returns lists: on the way back vs received, newest first', () => {
    const a = base({ n: 1, tags: ['shipped', 'returned'], returnedAt: '2026-11-20T00:00:00Z' });
    const b = base({ n: 2, tags: ['shipped', 'returned'], returnedAt: '2026-11-25T00:00:00Z' });
    const c = base({ n: 3, tags: ['shipped', 'returned', 'return-received'], returnedAt: '2026-11-10T00:00:00Z', returnReceivedAt: '2026-11-15T00:00:00Z' });
    const d = base({ n: 4, tags: ['shipped', 'delivered'] });
    const l = LC.returnsLists([a, b, c, d]);
    assert.deepStrictEqual(l.inTransit.map((o) => o.name), ['#2', '#1']);
    assert.deepStrictEqual(l.received.map((o) => o.name), ['#3']);
    assert.strictEqual(LC.daysSince('2026-11-20T00:00:00Z', new Date('2026-11-28T12:00:00Z').getTime()), 8);
  });
  await test('repeat refuser: a refused/unreachable return on the same phone warns open orders, any phone format', () => {
    const old = base({ n: 10, phone: '+201001234567', tags: ['shipped', 'returned'], returnReason: 'refused', createdAt: '2026-10-01T00:00:00Z' });
    const exch = base({ n: 11, phone: '01112223334', tags: ['shipped', 'returned'], returnReason: 'exchange', createdAt: '2026-10-01T00:00:00Z' });
    const idx = LC.refuserIndex([old, exch]);
    assert.deepStrictEqual(LC.warningFor(base({ n: 12, phone: '٠١٠٠١٢٣٤٥٦٧', createdAt: '2026-11-01T00:00:00Z' }), idx).map((r) => r.name), ['#10']);
    assert.deepStrictEqual(LC.warningFor(old, idx), [], 'not about itself');
    assert.deepStrictEqual(LC.warningFor(base({ n: 13, phone: '01112223334', createdAt: '2026-11-01T00:00:00Z' }), idx), [], 'exchange does not count');
    assert.deepStrictEqual(LC.warningFor(base({ n: 9, phone: '01001234567', tags: ['shipped', 'delivered'] }), idx), [], 'only orders still in progress');
    assert.deepStrictEqual(LC.warningFor(base({ n: 8, phone: '01001234567', createdAt: '2026-09-01T00:00:00Z', tags: ['shipped'] }), idx).map((r) => r.name), ['#10'], 'even if created before the refusal');
  });
  await test('return stats: rate, governorates (min 3 outcomes) and reasons in the window', () => {
    const now = new Date('2026-12-04T00:00:00Z').getTime();
    const mk = (n, gov, ret, reason, daysAgo) => base({ n, province: gov, tags: ['shipped', ret ? 'returned' : 'delivered'], returnReason: ret ? reason : '', [ret ? 'returnedAt' : 'deliveredAt']: new Date(now - daysAgo * 86400e3).toISOString() });
    const list = [mk(1, 'Cairo', true, 'refused', 3), mk(2, 'Cairo', false, '', 4), mk(3, 'Cairo', false, '', 5), mk(4, 'Cairo', true, 'unreachable', 6),
      mk(5, 'Giza', true, 'refused', 2), mk(6, 'Alexandria', false, '', 1), mk(7, 'Cairo', true, 'refused', 60)];
    const s30 = LC.returnStats(list, 30, now);
    assert.deepStrictEqual([s30.delivered, s30.returned, s30.rate], [3, 3, 50]);
    assert.deepStrictEqual(s30.byGov.map((g) => [g.gov, g.rate]), [['Cairo', 50]]);
    assert.deepStrictEqual(s30.reasons.map((r) => [r.key, r.count]), [['refused', 2], ['unreachable', 1]]);
    assert.strictEqual(LC.returnStats(list, 90, now).returned, 4);
    const mixed = [mk(20, 'Cairo', true, 'refused', 1), { ...mk(21, '', false, '', 1), bhArea: ' ( القاهرة ) مدينة نصر' }, { ...mk(22, 'C', false, '', 1), provinceCode: 'C' }];
    assert.deepStrictEqual(LC.returnStats(mixed, 30, now).byGov.map((g) => [g.gov, g.total]), [['القاهرة', 3]], 'Cairo / القاهرة / C are one governorate');
  });
  await test('settlement: delivered and not settled, total owed = amount to collect, oldest first', () => {
    const a = base({ n: 1, tags: ['shipped', 'delivered', 'deposit-200'], deliveredAt: '2026-11-20T00:00:00Z' });
    const b = base({ n: 2, tags: ['shipped', 'delivered'], deliveredAt: '2026-11-10T00:00:00Z', total: 300 });
    const c = base({ n: 3, tags: ['shipped', 'delivered', 'cod-settled'] });
    const g = LC.settlementSummary([a, b, c, base({ n: 4, tags: ['shipped'] })], 'بلاك هورس');
    assert.strictEqual(g.length, 1);
    assert.deepStrictEqual(g[0].orders.map((o) => o.name), ['#2', '#1']);
    assert.strictEqual(g[0].total, 570); // 300 + (470 − 200)
    assert.strictEqual(g[0].oldest, '2026-11-10T00:00:00Z');
    assert.deepStrictEqual(LC.settlementSummary([c], 'x'), []);
  });
  await test('courier statement: Arabic headers, Arabic digits, amounts with currency, blank/total lines', () => {
    const csv = '﻿كود التاجر;موبايل المستلم;المبلغ المحصل;رسوم الشحن\n1001;01001234567;٢٧٠ ج.م;65\n;;1,500.50;\n;01112223334;300;65\n1003;;abc;0\n';
    const table = LC.parseCsv(csv);
    assert.deepStrictEqual(table[0], ['كود التاجر', 'موبايل المستلم', 'المبلغ المحصل', 'رسوم الشحن']);
    const p = LC.parseStatement(table);
    assert.deepStrictEqual(p.missing, []);
    assert.deepStrictEqual(p.rows.map((r) => [r.order, r.phone, r.collected, r.shippingFee]), [['1001', '01001234567', 270, 65], ['', '01112223334', 300, 65]]);
    assert.deepStrictEqual(p.errors.map((e) => [e.line, e.field]), [[5, 'collected']]);
    assert.deepStrictEqual(LC.parseStatement([['الاسم', 'العنوان']]).missing, ['order', 'collected']);
    assert.strictEqual(LC.parseAmount('EGP 45'), 45);
    assert.strictEqual(LC.parseAmount('x'), null);
  });
  await test('statement matching: by number, by phone, amount differences, already settled, not shipped, unknown', () => {
    const orders = [
      base({ n: 1001, tags: ['shipped', 'deposit-200'], total: 470 }),              // expects 270, not yet delivered
      base({ n: 1002, tags: ['shipped', 'delivered'], total: 500, phone: '01112223334' }),
      base({ n: 1003, tags: ['shipped', 'delivered', 'cod-settled'], total: 300 }),
      base({ n: 1004, tags: ['deposit-200'], total: 470 }),
    ];
    const rows = [
      { line: 2, order: '1001', phone: '', collected: 270 },
      { line: 3, order: '', phone: '01112223334', collected: 450 },
      { line: 4, order: '1003', phone: '', collected: 300 },
      { line: 5, order: '1004', phone: '', collected: 270 },
      { line: 6, order: '9999', phone: '', collected: 100 },
      { line: 7, order: '1001', phone: '', collected: 270 },
    ];
    const m = LC.matchStatement(rows, orders);
    assert.deepStrictEqual(m.map((x) => x.status), ['matched', 'diff', 'settled', 'blocked', 'unmatched', 'unmatched']);
    assert.strictEqual(m[0].needsDelivered, true);
    assert.strictEqual(m[1].by, 'phone');
    assert.strictEqual(m[1].diff, -50);
    assert.strictEqual(m[3].why, 'لسه ما اتشحنش');
  });
  await test('returns / settlements reports: date range, columns, values', () => {
    const r = base({ n: 5, tags: ['shipped', 'returned', 'return-received', 'deposit-200'], returnReason: 'refused', returnedAt: '2026-11-20T10:00:00Z', returnReceivedAt: '2026-11-22T10:00:00Z', restocked: true, province: 'Cairo' });
    const s = base({ n: 6, tags: ['shipped', 'delivered', 'cod-settled'], deliveredAt: '2026-11-18T10:00:00Z', settledAt: '2026-11-25T00:00:00Z', settlementRef: 'TR-1' });
    const rr = LC.returnsReport([r, s], '2026-11-01', '2026-11-30');
    assert.strictEqual(rr.headers.length, rr.rows[0].length);
    assert.deepStrictEqual(rr.rows[0].slice(6), ['رفض الاستلام', '2026-11-20', '2026-11-22', 200, 1, 'نعم']);
    assert.strictEqual(LC.returnsReport([r], '2026-11-21', '2026-11-30').rows.length, 0);
    assert.deepStrictEqual(LC.settlementsReport([r, s], '2026-11-25', '2026-11-25').rows, [['#6', undefined, '01001234567', '2026-11-18', '2026-11-25', 'TR-1', 470, 0, 470]]);
  });
  await test('xlsx: a written workbook reads back the same (Arabic, numbers, empty cells)', async () => {
    const buf = await writeWorkbook([{ name: 'المرتجعات', headers: ['الأوردر', 'المبلغ', 'ملاحظة'], rows: [['#1', 470, ''], ['#2', 12.5, 'سطر "مهم" & <تمام>']], rtl: true }]);
    fs.writeFileSync(path.join(OUT, 'sample-report.xlsx'), buf);
    assert.deepStrictEqual(await readFirstSheet(buf), [['الأوردر', 'المبلغ', 'ملاحظة'], ['#1', '470', ''], ['#2', '12.5', 'سطر "مهم" & <تمام>']]);
    const bh = await readFirstSheet(fs.readFileSync(path.join(ROOT, 'assets/UploadOrders.xlsx')));
    assert.strictEqual(bh[0][0], 'كود التاجر', 'reads shared strings of a real Excel file');
    const sofficeR = findSoffice();
    if (sofficeR) {
      // LibreOffice opens the report and sees the same cells (converted to CSV)
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'satr-rep-'));
      fs.writeFileSync(path.join(dir, 'r.xlsx'), buf);
      const profile = 'file://' + path.join(dir, 'profile');
      execFileSync(sofficeR, ['--headless', '--norestore', `-env:UserInstallation=${profile}`, '--convert-to', 'csv:Text - txt - csv (StarCalc):44,34,76', '--outdir', dir, path.join(dir, 'r.xlsx')], { timeout: 180000, stdio: 'pipe' });
      const csvOut = fs.readFileSync(path.join(dir, 'r.csv'), 'utf8').trim().split(/\r?\n/);
      assert.deepStrictEqual(csvOut, ['الأوردر,المبلغ,ملاحظة', '#1,470,', '#2,12.5,"سطر ""مهم"" & <تمام>"']);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log('\nShopify: lifecycle writes and restock');
  await test('deposit: refuses more than the order total; writes the wallet and the day (satr.deposit_at) first, then adds the new tag, then removes the old ones', async () => {
    const ops = [];
    const { cairoToday } = require('../src/main/shopify');
    mockFetch((url, body) => {
      if (url.endsWith('access_token')) return [200, { access_token: 't', expires_in: 86399 }];
      const q = body.query;
      if (q.includes('metafieldsSet')) { ops.push(['meta', body.variables.m.map((m) => `${m.key}:${m.type}=${m.value}`)]); return [200, { data: { metafieldsSet: { metafields: [], userErrors: [] } } }]; }
      if (q.includes('tagsAdd')) { ops.push(['add', body.variables.tags]); return [200, { data: { tagsAdd: { node: { id: 'x' }, userErrors: [] } } }]; }
      if (q.includes('tagsRemove')) { ops.push(['remove', body.variables.tags]); return [200, { data: { tagsRemove: { node: { id: 'x' }, userErrors: [] } } }]; }
      return [500, {}];
    });
    const c = new ShopifyClient(() => cfg);
    const o = { id: 'gid://shopify/Order/1', total: 470, tags: ['deposit-2000', 'deposit-300', 'shipped'] };
    await assert.rejects(() => c.setDeposit(o, '٥٠٠'), /أكبر من إجمالي الأوردر/);
    await assert.rejects(() => c.setDeposit(o, '0'), /غير صالح/);
    assert.deepStrictEqual(ops, [], 'nothing written when refused');
    await c.setDeposit(o, '200');
    const day = cairoToday();
    assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
    assert.deepStrictEqual(ops, [['meta', [`deposit_at:date=${day}`]], ['add', ['deposit-200']], ['remove', ['deposit-2000', 'deposit-300']]]);
    ops.length = 0;
    await c.setDeposit({ ...o, tags: ['deposit-200'] }, '200', 'bank');
    assert.deepStrictEqual(ops, [['meta', ['deposit_wallet:single_line_text_field=bank', `deposit_at:date=${day}`]], ['add', ['deposit-200']]], 'same amount: nothing to remove');
  });
  await test('a lifecycle step writes metafields first and the tag last (no tag if metafields fail)', async () => {
    const ops = [];
    let failMeta = false;
    mockFetch((url, body) => {
      if (url.endsWith('access_token')) return [200, { access_token: 't', expires_in: 86399 }];
      const q = body.query;
      if (q.includes('metafieldsSet')) { ops.push(['meta', body.variables.m.map((m) => `${m.namespace}.${m.key}:${m.type}=${m.value}`)]); return [200, { data: { metafieldsSet: { metafields: [], userErrors: failMeta ? [{ field: ['value'], message: 'bad' }] : [] } } }]; }
      if (q.includes('tagsAdd')) { ops.push(['tag', body.variables.tags]); return [200, { data: { tagsAdd: { node: { id: 'x' }, userErrors: [] } } }]; }
      return [500, {}];
    });
    const c = new ShopifyClient(() => cfg);
    await c.applyLifecycle('gid://shopify/Order/1', LC.planAction('returned', { reason: 'refused' }, new Date('2026-12-04T00:00:00Z')));
    assert.deepStrictEqual(ops, [['meta', ['satr.return_reason:single_line_text_field=refused', 'satr.returned_at:date_time=2026-12-04T00:00:00.000Z']], ['tag', ['returned']]]);
    failMeta = true;
    ops.length = 0;
    await assert.rejects(() => c.applyLifecycle('gid://shopify/Order/1', LC.planAction('delivered')), /bad/);
    assert.deepStrictEqual(ops.map((o) => o[0]), ['meta']);
  });
  await test('restock: tracked items only, primary location, same idempotency key on retry, then restocked=true', async () => {
    const sent = [];
    let restocked = null;
    mockFetch((url, body) => {
      if (url.endsWith('access_token')) return [200, { access_token: 't', expires_in: 86399 }];
      const q = body.query;
      if (q.includes('order(id')) return [200, { data: { order: { id: body.variables.id, name: '#7', restocked: restocked, lineItems: { nodes: [
        { currentQuantity: 2, variant: { inventoryItem: { id: 'gid://shopify/InventoryItem/1', tracked: true } } },
        { currentQuantity: 1, variant: { inventoryItem: { id: 'gid://shopify/InventoryItem/1', tracked: true } } },
        { currentQuantity: 1, variant: { inventoryItem: { id: 'gid://shopify/InventoryItem/2', tracked: false } } },
        { currentQuantity: 0, variant: { inventoryItem: { id: 'gid://shopify/InventoryItem/3', tracked: true } } },
      ] } } } }];
      if (q.includes('location {')) return [200, { data: { location: { id: 'gid://shopify/Location/9', name: 'Main' } } }];
      if (q.includes('inventoryAdjustQuantities')) {
        assert.ok(q.includes('@idempotent(key: $key)'));
        sent.push(body.variables);
        return [200, { data: { inventoryAdjustQuantities: { userErrors: [], inventoryAdjustmentGroup: { createdAt: 'x' } } } }];
      }
      if (q.includes('metafieldsSet')) { restocked = { value: 'true' }; return [200, { data: { metafieldsSet: { metafields: [], userErrors: [] } } }]; }
      return [500, {}];
    });
    const c = new ShopifyClient(() => cfg);
    const r1 = await c.restockOrder('gid://shopify/Order/7');
    assert.deepStrictEqual(r1, { pieces: 3, already: false });
    assert.deepStrictEqual(sent[0].input.changes, [{ inventoryItemId: 'gid://shopify/InventoryItem/1', locationId: 'gid://shopify/Location/9', delta: 3, changeFromQuantity: null }]);
    assert.strictEqual(sent[0].input.reason, 'restock');
    assert.deepStrictEqual(await c.restockOrder('gid://shopify/Order/7'), { pieces: 0, already: true }, 'second time: skipped');
    restocked = null; // e.g. the metafield write was lost: Shopify gets the same key again
    await c.restockOrder('gid://shopify/Order/7');
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[0].key, sent[1].key);
    assert.match(sent[0].key, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  await test('older orders are looked up by number for the statement', async () => {
    const qs = [];
    mockFetch((url, body) => {
      if (url.endsWith('access_token')) return [200, { access_token: 't', expires_in: 86399 }];
      qs.push(body.variables.q);
      return [200, { data: { orders: { nodes: [], pageInfo: { hasNextPage: false } } } }];
    });
    await new ShopifyClient(() => cfg).ordersByNumbers(['#1001', '1002', '1001', 'abc']);
    assert.deepStrictEqual(qs, ['name:#1001 OR name:#1002']);
  });

  console.log('\nLanguage');
  const I = require('../src/shared/i18n');
  const EN = require('../src/shared/strings-en');
  I.setDictionary(EN, EN.HTML);
  await test('every t() string has an English entry, with the same {placeholders}', () => {
    const keys = new Set();
    for (const f of ['main.js', 'renderer/app.js', 'renderer/returns.js', 'renderer/accounting.js', 'src/main/shopify.js', 'src/main/shipping.js', 'src/main/settings.js', 'src/main/bhExport.js', 'src/main/xlsx.js', 'src/main/accounting.js', 'src/main/books.js', 'renderer/books.js']) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      for (const m of src.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) keys.add(m[1]);
    }
    const norm = new Set(Object.keys(EN).map(I.norm));
    assert.deepStrictEqual([...keys].filter((k) => /[؀-ۿ]/.test(k) && !norm.has(I.norm(k))), []);
    const ph = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
    assert.deepStrictEqual(Object.entries(EN).filter(([k, v]) => typeof v === 'string' && ph(k) !== ph(v)).map(([k]) => k), []);
  });
  await test('every Arabic text in lifecycle.js and the new screens has an English entry', () => {
    const norm = new Set(Object.keys(EN).map(I.norm));
    // lifecycle.js without the statement column-name synonyms (they match file headers, they are not interface text)
    const life = fs.readFileSync(path.join(ROOT, 'src/shared/lifecycle.js'), 'utf8');
    const lifeUi = life.slice(0, life.indexOf('const headerNorm')) + life.slice(life.indexOf('function detectColumns'));
    const src = lifeUi + fs.readFileSync(path.join(ROOT, 'renderer/returns.js'), 'utf8');
    // every quoted Arabic literal (labels, reasons, statuses, report headers)
    const lits = [...src.matchAll(/'([^'\n]*[؀-ۿ][^'\n]*)'/g)].map((m) => m[1]).filter((k) => !/^\s*(ج\.م|جم|جنيه)/.test(k));
    const exempt = new Set(['egp|le|l\\.e|ج\\.م|جم|جنيه']);
    const missing = [...new Set(lits)].filter((k) => !exempt.has(k) && !norm.has(I.norm(k)) && !/[|\\]/.test(k));
    assert.deepStrictEqual(missing, []);
    // plain Arabic text in index.html (translated by translateTree)
    const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8');
    for (const id of ['view-returns', 'view-settle', 'view-settings', 'view-books']) {
      const block = html.slice(html.indexOf(`id="${id}"`), html.indexOf('</section>', html.indexOf(`id="${id}"`)));
      // elements marked lang="ar" (the language switch) stay Arabic in both languages
      const texts = [...block.matchAll(/<([^<>]*)>([^<>]*[؀-ۿ][^<>]*)</g)].filter((m) => !/\blang="ar"/.test(m[1])).map((m) => I.norm(m[2])).filter(Boolean);
      assert.deepStrictEqual(texts.filter((k) => !norm.has(k)), [], id);
    }
  });
  await test('every Arabic text in the posting rules, report tables and books service has an English entry', () => {
    const norm = new Set(Object.keys(EN).map(I.norm));
    const rules = fs.readFileSync(path.join(ROOT, 'src/accounting/rules.js'), 'utf8');
    // without Meta's column-name synonyms (they match file headers, they are not interface text)
    const rulesUi = rules.slice(0, rules.indexOf('const META_DAY')) + rules.slice(rules.indexOf('function parseMetaSpend'));
    const src = rulesUi + ['src/accounting/tables.js', 'src/accounting/audit.js', 'src/main/books.js', 'renderer/books.js'].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
    const lits = [...src.matchAll(/'([^'\n]*[؀-ۿ][^'\n]*)'/g)].map((m) => m[1]).filter((k) => !/=>|[\\|]/.test(k));
    assert.deepStrictEqual([...new Set(lits)].filter((k) => !norm.has(I.norm(k))), []);
  });
  await test('errors follow the language; WhatsApp message and label stay Arabic', async () => {
    I.setLang('en');
    assert.strictEqual(I.t('{name} (اتصدّر قبل كده)', { name: '#1' }), '#1 (already exported)');
    const c = new ShopifyClient(() => ({ ...cfg, clientId: '', clientSecret: '' }));
    await assert.rejects(() => c.shopInfo(), /Client ID and Client Secret are needed/);
    const o2 = { name: '#1', customerName: 'منى', items: [], tags: [], total: 100, phone: '01001234567' };
    assert.ok(O.whatsappMessage(o2, {}).startsWith('أهلاً'));
    assert.ok(O.labelsDocument([o2], {}, 'x').includes('بوليصة شحن'));
    I.setLang('ar');
    await assert.rejects(() => c.shopInfo(), /محتاج Client ID/);
  });
  await test('message order: a store without "Due on fulfillment" gets a clear error', async () => {
    mockFetch((url) => (url.endsWith('access_token') ? [200, { access_token: 't', expires_in: 86399 }] : [200, { data: { paymentTermsTemplates: [{ id: 'T1', paymentTermsType: 'NET' }] } }]));
    const c = new ShopifyClient(() => cfg);
    await assert.rejects(() => c.createMessageOrder({ lineItems: [] }), /Due on fulfillment/);
  });

  await test('tags are only added (tagsAdd); the one exception is removing an old deposit tag', () => {
    const shop = fs.readFileSync(path.join(ROOT, 'src/main/shopify.js'), 'utf8');
    const src = shop + fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    assert.ok(src.includes('tagsAdd('));
    assert.ok(!/orderUpdate/.test(src), 'no orderUpdate (which would overwrite tags)');
    assert.strictEqual((src.match(/tagsRemove\(/g) || []).length, 1, 'tagsRemove only in removeTags');
    assert.deepStrictEqual((src.match(/\.removeTags\(/g) || []).length, 1, 'removeTags called only from setDeposit');
    assert.ok(/async setDeposit[\s\S]*?\.removeTags\(/.test(shop));
  });

  await require('./rules-tests')(test);
  await require('./accounting-tests')(test);
  await require('./books-tests')(test);
  await require('./known-issues-tests')(test, known);
  await require('./audit-tests')(test);

  // ---- Freeze (docs/FREEZE.json): accounting code is not changed before 2027-01-01 ----
  await test('freeze: no accounting file changed or added before the date in docs/FREEZE.json', () => {
    const crypto = require('crypto');
    const fz = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/FREEZE.json'), 'utf8'));
    const cairoToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    if (cairoToday >= fz.until) return;
    const list = (dir, ext) => fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(ext)).map((f) => `${dir}/${f}`);
    const now = [...list('src/accounting', '.js'), 'src/main/books.js', 'src/main/accounting.js', 'src/main/acctQueue.js', 'src/shared/lifecycle.js', ...list('supabase/migrations', '.sql')].sort();
    assert.deepStrictEqual(now, Object.keys(fz.files).sort(), 'a frozen file was added or removed');
    const changed = now.filter((f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, f))).digest('hex') !== fz.files[f]);
    assert.deepStrictEqual(changed, [], `frozen until ${fz.until}: only if Mostafa asks for it by name (then update docs/FREEZE.json in the same commit)`);
  });

  // ---- The independent review's findings (test/review-findings-tests.js, kept as written; run as-is) ----
  console.log('\nReview findings:');
  await test('review: every finding in test/review-findings-tests.js passes', () => {
    const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'review-findings-tests.js')], { encoding: 'utf8', timeout: 300000 });
    const m = /(\d+) passed, (\d+) failed/.exec(r.stdout || '');
    assert.ok(m, `no summary line:\n${(r.stdout || '').slice(-2000)}\n${(r.stderr || '').slice(-2000)}`);
    assert.strictEqual(r.status, 0, `${m[2]} review finding(s) failed:\n${(r.stdout || '').slice(-3000)}`);
    assert.ok(Number(m[1]) >= 14, `only ${m[1]} review tests ran`);
  });
  await test('review: every finding in test/review-2.0.3-findings-tests.js passes (N1–N9, kept as written)', () => {
    const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'review-2.0.3-findings-tests.js')], { encoding: 'utf8', timeout: 300000 });
    const m = /(\d+) passed, (\d+) failed/.exec(r.stdout || '');
    assert.ok(m, `no summary line:\n${(r.stdout || '').slice(-2000)}\n${(r.stderr || '').slice(-2000)}`);
    assert.strictEqual(r.status, 0, `${m[2]} review finding(s) failed:\n${(r.stdout || '').slice(-3000)}`);
    assert.ok(Number(m[1]) >= 9, `only ${m[1]} review tests ran`);
  });
  await test('review: every finding in test/review-2.0.4-findings-tests.js passes (M1–M5, kept as written)', () => {
    const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'review-2.0.4-findings-tests.js')], { encoding: 'utf8', timeout: 300000 });
    const m = /(\d+) passed, (\d+) failed/.exec(r.stdout || '');
    assert.ok(m, `no summary line:\n${(r.stdout || '').slice(-2000)}\n${(r.stderr || '').slice(-2000)}`);
    assert.strictEqual(r.status, 0, `${m[2]} review finding(s) failed:\n${(r.stdout || '').slice(-3000)}`);
    assert.ok(Number(m[1]) >= 5, `only ${m[1]} review tests ran`);
  });

  // ---- Database (supabase/migrations on an in-memory Postgres via PGlite; never a real project) ----
  console.log('\nDatabase (PGlite):');
  let db = null;
  await test('db: migrations apply and the test block reports back', async () => {
    db = await require('./db/run-db-tests').runDbTests();
    assert.ok(db.results.length >= 70, `only ${db.results.length} DB steps ran`);
  });
  for (const r of (db && db.results) || []) {
    await test(`db ${r.n}: ${r.name}`, () => assert.ok(r.ok, `${r.got}${r.expected ? ` (expected ${r.expected})` : ''}`));
  }

  console.log(`\n${passed} passed, ${failed} failed${skipped ? ', ' + skipped + ' SKIPPED' : ''}. Sample files in ${OUT}\n`);
  process.exit(failed ? 1 : 0);
})();
