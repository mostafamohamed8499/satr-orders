/* Trial balance and financial statements, pure. Ported from Footed
 * (packages/core/src/trial-balance.ts and statements.ts). The database has the same reports
 * (report_trial_balance, report_account_activity); these cross-check them and build the
 * statements from their rows. Amounts are Money; rows from the database are decimal strings. */
'use strict';
const { money, ZERO, sum } = require('./money');

/** lines: [{ accountId, normalBalance, debit, credit }] → { rows, totalDebit, totalCredit, balanced } */
function computeTrialBalance(lines) {
  const byAccount = new Map();
  let totalDebit = ZERO;
  let totalCredit = ZERO;
  for (const l of lines) {
    const acc = byAccount.get(l.accountId) || { normal: l.normalBalance, debit: ZERO, credit: ZERO };
    acc.debit = acc.debit.plus(l.debit);
    acc.credit = acc.credit.plus(l.credit);
    byAccount.set(l.accountId, acc);
    totalDebit = totalDebit.plus(l.debit);
    totalCredit = totalCredit.plus(l.credit);
  }
  const rows = [...byAccount.entries()].map(([accountId, a]) => ({
    accountId,
    totalDebit: a.debit,
    totalCredit: a.credit,
    balance: a.normal === 'debit' ? a.debit.minus(a.credit) : a.credit.minus(a.debit),
  }));
  return { rows, totalDebit, totalCredit, balanced: totalDebit.equals(totalCredit) };
}

/**
 * Pure mirror of report_account_activity.
 * accounts: [{ accountId, code, key, nameAr, nameEn, type, normalBalance }]
 * lines: [{ accountId, entryDate, debit, credit }]; from may be null (since the beginning).
 * Returns rows with opening / debit / credit / closing as 4-decimal strings, sorted by code.
 */
function computeAccountActivity(accounts, lines, from, to) {
  const info = new Map(accounts.map((a) => [a.accountId, a]));
  const acc = new Map();
  for (const l of lines) {
    if (l.entryDate > to) continue;
    const a = acc.get(l.accountId) || { od: ZERO, oc: ZERO, pd: ZERO, pc: ZERO };
    if (from !== null && l.entryDate < from) {
      a.od = a.od.plus(l.debit);
      a.oc = a.oc.plus(l.credit);
    } else {
      a.pd = a.pd.plus(l.debit);
      a.pc = a.pc.plus(l.credit);
    }
    acc.set(l.accountId, a);
  }
  return [...acc.entries()]
    .map(([id, a]) => {
      const i = info.get(id);
      if (!i) throw new Error(`unknown account ${id}`);
      const norm = (d, c) => (i.normalBalance === 'debit' ? d.minus(c) : c.minus(d));
      return {
        ...i,
        opening: norm(a.od, a.oc).toFixed(4),
        debit: a.pd.toFixed(4),
        credit: a.pc.toFixed(4),
        closing: norm(a.od.plus(a.pd), a.oc.plus(a.pc)).toFixed(4),
      };
    })
    .sort((x, y) => x.code.localeCompare(y.code));
}

const statementLine = (r, amount) => ({ accountId: r.accountId, code: r.code, key: r.key, nameAr: r.nameAr, nameEn: r.nameEn, amount });
const byCode = (a, b) => a.code.localeCompare(b.code);

/** Income statement for the activity period. Discounts and returns come out negative. */
function incomeStatement(rows) {
  const revenue = [];
  const cogs = [];
  const expenses = [];
  for (const r of rows) {
    if (r.type === 'revenue') {
      const amount = money(r.credit).minus(r.debit);
      if (!amount.isZero()) revenue.push(statementLine(r, amount));
    } else if (r.type === 'expense') {
      const amount = money(r.debit).minus(r.credit);
      if (amount.isZero()) continue;
      (r.key === 'cogs' ? cogs : expenses).push(statementLine(r, amount));
    }
  }
  revenue.sort(byCode);
  cogs.sort(byCode);
  expenses.sort(byCode);
  const total = (ls) => sum(ls.map((l) => l.amount));
  const netSales = total(revenue);
  const totalCogs = total(cogs);
  const grossProfit = netSales.minus(totalCogs);
  const totalExpenses = total(expenses);
  return { revenue, netSales, cogs, totalCogs, grossProfit, expenses, totalExpenses, netProfit: grossProfit.minus(totalExpenses) };
}

/** Balance sheet at the activity end date (closing column). Drawings come out negative. */
function balanceSheet(rows) {
  const assets = [];
  const liabilities = [];
  const equity = [];
  let profitToDate = ZERO;
  for (const r of rows) {
    const closing = money(r.closing);
    const dr = r.normalBalance === 'debit' ? closing : closing.negated();
    const cr = dr.negated();
    if (r.type === 'asset') { if (!dr.isZero()) assets.push(statementLine(r, dr)); }
    else if (r.type === 'liability') { if (!cr.isZero()) liabilities.push(statementLine(r, cr)); }
    else if (r.type === 'equity') { if (!cr.isZero()) equity.push(statementLine(r, cr)); }
    else profitToDate = profitToDate.plus(cr);
  }
  assets.sort(byCode);
  liabilities.sort(byCode);
  equity.sort(byCode);
  const total = (ls) => sum(ls.map((l) => l.amount));
  const totalAssets = total(assets);
  const totalLiabilities = total(liabilities);
  const totalEquity = total(equity).plus(profitToDate);
  const totalLiabilitiesAndEquity = totalLiabilities.plus(totalEquity);
  return {
    assets, totalAssets, liabilities, totalLiabilities, equity, profitToDate, totalEquity, totalLiabilitiesAndEquity,
    balanced: totalAssets.equals(totalLiabilitiesAndEquity),
  };
}

/**
 * A day's ad spend ÷ that day's shipped orders (reports only). Shares are in piasters and
 * always add up exactly to the day's spend; leftover piasters go to the first orders by reference.
 */
function allocateAdSpend(days, orders) {
  const byDay = new Map();
  for (const o of orders) {
    if (!o.shippedOn) continue;
    byDay.set(o.shippedOn, [...(byDay.get(o.shippedOn) || []), o.orderRef]);
  }
  const byOrder = new Map();
  let unallocated = ZERO;
  for (const { day, adSpend } of days) {
    const spend = money(adSpend);
    if (spend.isZero()) continue;
    const refs = [...new Set(byDay.get(day) || [])].sort();
    if (!refs.length) { unallocated = unallocated.plus(spend); continue; }
    const piasters = BigInt(spend.toFixed(2).replace('.', ''));
    const n = BigInt(refs.length);
    const base = piasters / n;
    let extra = piasters - base * n;
    for (const ref of refs) {
      const share = base + (extra > 0n ? 1n : 0n);
      if (extra > 0n) extra -= 1n;
      const s = share.toString().padStart(3, '0');
      byOrder.set(ref, (byOrder.get(ref) || ZERO).plus(`${s.slice(0, -2)}.${s.slice(-2)}`));
    }
  }
  return { byOrder, unallocated };
}

module.exports = { computeTrialBalance, computeAccountActivity, incomeStatement, balanceSheet, allocateAdSpend };
