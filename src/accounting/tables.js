/* Report tables for the «الحسابات» screen and the Excel export, pure: database report rows in,
 * { title, headers, rows } out (rows of strings / numbers). Headers are Arabic interface text
 * (translated by the caller); account names follow the language. */
'use strict';
const { money, ZERO, sum } = require('./money');
const { incomeStatement, balanceSheet } = require('./reports');

const n2 = (m) => Number(money(m).toFixed(2));
const nameOf = (r, en) => (en ? r.name_en || r.nameEn : r.name_ar || r.nameAr) || '';
const camel = (r) => ({ accountId: r.account_id, code: r.code, key: r.key, nameAr: r.name_ar, nameEn: r.name_en, type: r.type, normalBalance: r.normal_balance, opening: r.opening, debit: r.debit, credit: r.credit, closing: r.closing });

/** P&L by month from report_monthly_activity rows. */
function plByMonth(rows, en = false) {
  const months = [...new Set(rows.map((r) => String(r.month).slice(0, 7)))].sort();
  const accounts = new Map();
  for (const r of rows) {
    if (r.type !== 'revenue' && r.type !== 'expense') continue;
    const a = accounts.get(r.account_id) || { code: r.code, name: nameOf(r, en), type: r.type, key: r.key, by: new Map() };
    const amt = r.type === 'revenue' ? money(r.credit).minus(r.debit) : money(r.debit).minus(r.credit);
    a.by.set(String(r.month).slice(0, 7), (a.by.get(String(r.month).slice(0, 7)) || ZERO).plus(amt));
    accounts.set(r.account_id, a);
  }
  const list = [...accounts.values()].sort((x, y) => x.code.localeCompare(y.code));
  const line = (label, f) => [label, ...months.map((m) => n2(f(m))), n2(sum(months.map(f)))];
  const totalOf = (pred) => (m) => sum(list.filter(pred).map((a) => a.by.get(m) || ZERO));
  const revenue = totalOf((a) => a.type === 'revenue');
  const cogs = totalOf((a) => a.key === 'cogs');
  const expenses = totalOf((a) => a.type === 'expense' && a.key !== 'cogs');
  const out = [];
  for (const a of list.filter((x) => x.type === 'revenue')) out.push(line(a.name, (m) => a.by.get(m) || ZERO));
  out.push(line('صافي المبيعات', revenue));
  for (const a of list.filter((x) => x.key === 'cogs')) out.push(line(a.name, (m) => a.by.get(m) || ZERO));
  out.push(line('مجمل الربح', (m) => revenue(m).minus(cogs(m))));
  for (const a of list.filter((x) => x.type === 'expense' && x.key !== 'cogs')) out.push(line(a.name, (m) => a.by.get(m) || ZERO));
  out.push(line('صافي الربح', (m) => revenue(m).minus(cogs(m)).minus(expenses(m))));
  return { title: 'الأرباح والخسائر بالشهر', headers: ['البند', ...months, 'الإجمالي'], rows: out, totals: ['صافي المبيعات', 'مجمل الربح', 'صافي الربح'] };
}

/** Balance sheet from report_account_activity rows (closing column). */
function balanceSheetTable(rows, en = false) {
  const bs = balanceSheet(rows.map(camel));
  const out = [];
  const section = (label, lines, total) => {
    out.push([label, '']);
    for (const l of lines) out.push([`  ${en ? l.nameEn : l.nameAr}`, n2(l.amount)]);
    out.push([`إجمالي ${label}`, n2(total)]);
  };
  section('الأصول', bs.assets, bs.totalAssets);
  section('الخصوم', bs.liabilities, bs.totalLiabilities);
  out.push(['حقوق الملكية', '']);
  for (const l of bs.equity) out.push([`  ${en ? l.nameEn : l.nameAr}`, n2(l.amount)]);
  out.push(['  ربح الفترة لحد دلوقتي', n2(bs.profitToDate)]);
  out.push(['إجمالي حقوق الملكية', n2(bs.totalEquity)]);
  out.push(['إجمالي الخصوم وحقوق الملكية', n2(bs.totalLiabilitiesAndEquity)]);
  return { title: 'الميزانية', headers: ['البند', 'المبلغ'], rows: out, balanced: bs.balanced, totals: ['إجمالي الأصول', 'إجمالي الخصوم', 'إجمالي حقوق الملكية', 'إجمالي الخصوم وحقوق الملكية'] };
}

/** Income statement for one period from report_account_activity rows. */
function incomeTable(rows, en = false) {
  const is = incomeStatement(rows.map(camel));
  const out = [];
  for (const l of is.revenue) out.push([en ? l.nameEn : l.nameAr, n2(l.amount)]);
  out.push(['صافي المبيعات', n2(is.netSales)]);
  for (const l of is.cogs) out.push([en ? l.nameEn : l.nameAr, n2(l.amount)]);
  out.push(['مجمل الربح', n2(is.grossProfit)]);
  for (const l of is.expenses) out.push([en ? l.nameEn : l.nameAr, n2(l.amount)]);
  out.push(['صافي الربح', n2(is.netProfit)]);
  return { title: 'الأرباح والخسائر', headers: ['البند', 'المبلغ'], rows: out, netProfit: is.netProfit.toString(), totals: ['صافي المبيعات', 'مجمل الربح', 'صافي الربح'] };
}

function trialBalanceTable(rows, en = false) {
  let d = ZERO; let c = ZERO;
  const out = rows.filter((r) => !money(r.total_debit).isZero() || !money(r.total_credit).isZero()).map((r) => {
    d = d.plus(r.total_debit); c = c.plus(r.total_credit);
    return [r.code, nameOf(r, en), n2(r.total_debit), n2(r.total_credit), n2(r.balance)];
  });
  out.push(['', 'الإجمالي', n2(d), n2(c), '']);
  return { title: 'ميزان المراجعة', headers: ['الكود', 'الحساب', 'مدين', 'دائن', 'الرصيد'], rows: out, balanced: d.equals(c), totals: ['الإجمالي'] };
}

const SOURCE_LABEL = {
  order_deposit: 'عرابين', order_paid: 'أوردرات مدفوعة كلها', order_refund: 'عرابين اترجعت', settlement: 'تحويلات بلاك هورس',
  courier_payment: 'دفع لبلاك هورس', expense: 'مصروفات', recurring_expense: 'مصروفات متكررة', supplier_payment: 'دفع للموردين',
  transfer: 'تحويل بين المحافظ', card_payment: 'سداد البطاقة', partner_capital: 'رأس مال الشركاء', partner_drawing: 'مسحوبات الشركاء',
  opening_balance: 'أرصدة افتتاحية', manual: 'قيود يدوية',
};

/** Cash flow from report_cash_flow rows: per source, money in / out of the wallets. */
function cashFlowTable(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = SOURCE_LABEL[r.source_type] || r.source_type;
    const a = by.get(k) || { inflow: ZERO, outflow: ZERO };
    a.inflow = a.inflow.plus(r.inflow); a.outflow = a.outflow.plus(r.outflow);
    by.set(k, a);
  }
  // A transfer between wallets is in and out at once; show it but it nets to its fee.
  const out = [...by.entries()].map(([k, a]) => [k, n2(a.inflow), n2(a.outflow), n2(a.inflow.minus(a.outflow))]);
  const ti = sum([...by.values()].map((a) => a.inflow)); const to = sum([...by.values()].map((a) => a.outflow));
  out.push(['صافي حركة الفلوس', n2(ti), n2(to), n2(ti.minus(to))]);
  return { title: 'التدفق النقدي', headers: ['المصدر', 'داخل', 'خارج', 'الصافي'], rows: out, totals: ['صافي حركة الفلوس'] };
}

function productProfitTable(rows, titleOf = (r) => r) {
  const out = rows.map((r) => {
    const profit = money(r.sales).minus(r.cogs);
    const margin = money(r.sales).isZero() ? 0 : Math.round((profit.toNumber() / money(r.sales).toNumber()) * 1000) / 10;
    return [titleOf(r.product_ref), n2(r.sales), n2(r.cogs), n2(profit), margin];
  });
  return { title: 'الربح لكل منتج', headers: ['المنتج', 'المبيعات', 'التكلفة', 'الربح', 'هامش %'], rows: out };
}

function adsVsSalesTable(rows) {
  const out = rows.map((r) => {
    const ads = money(r.ads); const sales = money(r.sales); const orders = Number(r.orders) || 0;
    return [String(r.day).slice(0, 10), n2(ads), n2(sales), orders, orders ? n2(money(ads.toFixed(2)).toNumber() / orders) : '', ads.isZero() ? '' : Math.round((sales.toNumber() / ads.toNumber()) * 100) / 100];
  });
  const ads = sum(rows.map((r) => r.ads)); const sales = sum(rows.map((r) => r.sales));
  const orders = rows.reduce((a, r) => a + (Number(r.orders) || 0), 0);
  out.push(['الإجمالي', n2(ads), n2(sales), orders, orders ? Math.round((ads.toNumber() / orders) * 100) / 100 : '', ads.isZero() ? '' : Math.round((sales.toNumber() / ads.toNumber()) * 100) / 100]);
  return { title: 'الإعلانات مقابل المبيعات', headers: ['اليوم', 'الإعلانات', 'المبيعات', 'أوردرات اتسلّمت', 'تكلفة الأوردر', 'المبيعات ÷ الإعلانات'], rows: out, totals: ['الإجمالي'] };
}

function ledgerTable(rows, accountName = '') {
  const out = rows.map((r) => [Number(r.entry_no), String(r.entry_date).slice(0, 10), r.description || '', r.order_ref || '', n2(r.debit), n2(r.credit), n2(r.balance)]);
  return { title: 'دفتر الأستاذ', subtitle: accountName, headers: ['رقم القيد', 'التاريخ', 'البيان', 'الأوردر', 'مدين', 'دائن', 'الرصيد'], rows: out };
}

module.exports = { plByMonth, balanceSheetTable, incomeTable, trialBalanceTable, cashFlowTable, productProfitTable, adsVsSalesTable, ledgerTable, SOURCE_LABEL };
