/* Accounting backups: the file format, checks, retention, and the restore plan. Pure (no I/O).
 *
 * A backup is the shop's whole ledger as JSON. Posted entries are immutable, so a restore can't
 * copy rows back; it replays them through the same database functions the app uses
 * (post_journal_entry, post_opening_balances, reverse_journal_entry, close_period), in entry-number
 * order, so the restored ledger gets the same numbers and passes every database rule again.
 * Each replayed entry carries an idempotency key, so a restore that stopped halfway (no internet)
 * can simply be run again and continues where it stopped. */
'use strict';
const { money, ZERO } = require('./money');

const FORMAT = 'satr-accounting-backup';
const VERSION = 2; // 2 adds partners, suppliers, product_costs, recurring_expenses
const VERSIONS = [1, 2];
const FILE_RE = /^satr-backup-(\d{4}-\d{2}-\d{2})\.json$/;
const KEEP_DAYS = 30;

const fileNameFor = (day) => `satr-backup-${day}.json`;

/** tables: { organization, accounts, account_mappings, journal_entries, journal_lines, fiscal_periods, fiscal_period_events,
 *           partners, suppliers, product_costs, recurring_expenses } */
function makeBackup(tables, createdAt = new Date()) {
  const t = tables;
  return {
    format: FORMAT,
    version: VERSION,
    createdAt: createdAt.toISOString(),
    organization: t.organization,
    counts: {
      accounts: t.accounts.length,
      entries: t.journal_entries.length,
      lines: t.journal_lines.length,
    },
    accounts: t.accounts,
    account_mappings: t.account_mappings,
    journal_entries: [...t.journal_entries].sort((a, b) => Number(a.entry_no) - Number(b.entry_no)),
    journal_lines: t.journal_lines,
    fiscal_periods: t.fiscal_periods,
    fiscal_period_events: t.fiscal_period_events,
    partners: t.partners || [],
    suppliers: t.suppliers || [],
    product_costs: t.product_costs || [],
    recurring_expenses: t.recurring_expenses || [],
  };
}

/** Checks a backup file's content. Returns { ok, errors, summary }. */
function checkBackup(b) {
  const errors = [];
  if (!b || typeof b !== 'object' || b.format !== FORMAT) return { ok: false, errors: ['not a Satr accounting backup'] };
  if (!VERSIONS.includes(b.version)) errors.push(`unsupported backup version ${b.version}`);
  for (const k of ['accounts', 'account_mappings', 'journal_entries', 'journal_lines', 'fiscal_periods']) {
    if (!Array.isArray(b[k])) errors.push(`missing ${k}`);
  }
  for (const k of ['partners', 'suppliers', 'product_costs', 'recurring_expenses']) {
    if (b[k] != null && !Array.isArray(b[k])) errors.push(`bad ${k}`);
  }
  if (errors.length) return { ok: false, errors };

  const accountIds = new Set(b.accounts.map((a) => a.id));
  for (const p of b.partners || []) {
    if (!accountIds.has(p.capital_account_id) || !accountIds.has(p.drawings_account_id)) errors.push(`partner ${p.name}: unknown account`);
  }
  for (const x of b.suppliers || []) if (!accountIds.has(x.account_id)) errors.push(`supplier ${x.name}: unknown account`);
  const linesByEntry = new Map();
  for (const l of b.journal_lines) {
    if (!accountIds.has(l.account_id)) errors.push(`line ${l.id}: unknown account`);
    linesByEntry.set(l.entry_id, [...(linesByEntry.get(l.entry_id) || []), l]);
  }
  let totalDebit = ZERO;
  let totalCredit = ZERO;
  const entryIds = new Set(b.journal_entries.map((e) => e.id));
  b.journal_entries.forEach((e, i) => {
    if (Number(e.entry_no) !== i + 1) errors.push(`entry numbers are not 1..n (entry #${e.entry_no})`);
    const ls = linesByEntry.get(e.id) || [];
    let d = ZERO;
    let c = ZERO;
    for (const l of ls) { d = d.plus(l.debit); c = c.plus(l.credit); }
    if (ls.length < 2 || !d.equals(c)) errors.push(`entry #${e.entry_no} is not balanced`);
    if (e.source_type === 'reversal' && !entryIds.has(e.reverses_entry_id)) errors.push(`entry #${e.entry_no} reverses a missing entry`);
    totalDebit = totalDebit.plus(d);
    totalCredit = totalCredit.plus(c);
  });
  for (const id of linesByEntry.keys()) if (!entryIds.has(id)) errors.push(`lines of a missing entry ${id}`);
  const dates = b.journal_entries.map((e) => e.entry_date).sort();
  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)].slice(0, 20),
    summary: {
      createdAt: b.createdAt,
      shop: b.organization && b.organization.name,
      entries: b.journal_entries.length,
      accounts: b.accounts.length,
      firstDate: dates[0] || null,
      lastDate: dates[dates.length - 1] || null,
      totalDebit: totalDebit.toString(),
      totalCredit: totalCredit.toString(),
      closedThrough: b.fiscal_periods.filter((p) => p.status === 'closed').map((p) => p.end_date).sort().pop() || null,
      partners: (b.partners || []).length,
      suppliers: (b.suppliers || []).length,
      productCosts: (b.product_costs || []).length,
      recurring: (b.recurring_expenses || []).length,
    },
  };
}

/** Backup files to delete: keep the newest KEEP_DAYS daily files; ignore anything else in the folder. */
function filesToPrune(names, keep = KEEP_DAYS) {
  return names.filter((n) => FILE_RE.test(n)).sort().reverse().slice(keep);
}

const restoreKey = (e) => e.idempotency_key || `restore:${e.id}`;
const reversalReason = (desc) => {
  const m = /^Reversal of #\d+: ([\s\S]*)$/.exec(desc || '');
  return m ? m[1] : null;
};

/**
 * The steps to rebuild a backup into a shop. Accounts are referred to by code (ids differ in the
 * new shop); entries by their id in the backup.
 * Steps, in order:
 *   { op: 'books', startDate, vatEnabled }
 *   { op: 'account', code, row }                  custom account to add (parents first)
 *   { op: 'account_update', code, patch }         a default account renamed / switched off
 *   { op: 'mapping', key, code }                  a posting key pointing at another account
 *   { op: 'opening', id, date, lines }            post_opening_balances (difference line dropped)
 *   { op: 'post', id, entry, lines }              post_journal_entry, with an idempotency key
 *   { op: 'reverse', id, reversesId, date, reason, recompute }
 *   { op: 'close', month }                        close_period, oldest first
 *   { op: 'partner', row, capitalCode, drawingsCode }   link_partner to the restored accounts
 *   { op: 'supplier', row, accountCode }          link_supplier
 *   { op: 'cost', row }                           a product cost
 *   { op: 'recurring', row, paidFromCode }        a recurring expense (new id; see below)
 * target: { accounts: [{ code, name_ar, name_en, is_active, is_system }], mappings: [{ key, code }] } of the new shop.
 */
function buildRestorePlan(b, target) {
  const steps = [];
  const codeById = new Map(b.accounts.map((a) => [a.id, a.code]));
  const targetByCode = new Map(target.accounts.map((a) => [a.code, a]));

  const org = b.organization || {};
  if (org.books_start_date || org.vat_enabled) steps.push({ op: 'books', startDate: org.books_start_date || null, vatEnabled: !!org.vat_enabled });

  // Custom accounts, parents before children.
  const custom = b.accounts.filter((a) => !targetByCode.has(a.code));
  const added = new Set();
  let guard = 0;
  while (added.size < custom.length && guard++ < 50) {
    for (const a of custom) {
      if (added.has(a.code)) continue;
      const parentCode = a.parent_id ? codeById.get(a.parent_id) : null;
      if (parentCode && !targetByCode.has(parentCode) && !added.has(parentCode)) continue;
      steps.push({ op: 'account', code: a.code, row: { code: a.code, name_ar: a.name_ar, name_en: a.name_en, type: a.type, normal_balance: a.normal_balance, parent_code: parentCode, is_active: true } });
      added.add(a.code);
    }
  }
  // Existing accounts whose names changed, or that got a parent.
  for (const a of b.accounts) {
    const t = targetByCode.get(a.code);
    if (!t) continue;
    const patch = {};
    if (t.name_ar !== a.name_ar) patch.name_ar = a.name_ar;
    if (t.name_en !== a.name_en) patch.name_en = a.name_en;
    if (Object.keys(patch).length) steps.push({ op: 'account_update', code: a.code, patch });
  }
  const targetMap = new Map(target.mappings.map((m) => [m.key, m.code]));
  for (const m of b.account_mappings) {
    const code = codeById.get(m.account_id);
    if (code && targetMap.get(m.key) !== code) steps.push({ op: 'mapping', key: m.key, code });
  }

  const openingCode = codeById.get((b.account_mappings.find((m) => m.key === 'opening_balance') || {}).account_id);
  const linesByEntry = new Map();
  for (const l of b.journal_lines) linesByEntry.set(l.entry_id, [...(linesByEntry.get(l.entry_id) || []), l]);
  const lineOut = (l) => ({
    account_code: codeById.get(l.account_id),
    debit: money(l.debit).toString(),
    credit: money(l.credit).toString(),
    ...(l.description ? { description: l.description } : {}),
    ...(l.order_ref ? { order_ref: l.order_ref } : {}),
    ...(l.product_ref ? { product_ref: l.product_ref } : {}),
    ...(l.channel ? { channel: l.channel } : {}),
  });

  for (const e of b.journal_entries) {
    const ls = (linesByEntry.get(e.id) || []).sort((x, y) => x.line_no - y.line_no);
    if (e.source_type === 'reversal') {
      steps.push({ op: 'reverse', id: e.id, reversesId: e.reverses_entry_id, date: e.entry_date, reason: reversalReason(e.description), recompute: /:recompute$/.test(e.idempotency_key || '') });
    } else if (e.source_type === 'opening_balance') {
      steps.push({ op: 'opening', id: e.id, date: e.entry_date, lines: ls.filter((l) => codeById.get(l.account_id) !== openingCode).map(lineOut) });
    } else {
      steps.push({
        op: 'post',
        id: e.id,
        entry: {
          entry_date: e.entry_date,
          description: e.description || '',
          source_type: e.source_type,
          ...(e.source_ref ? { source_ref: e.source_ref } : {}),
          idempotency_key: restoreKey(e),
        },
        lines: ls.map(lineOut),
      });
    }
  }
  for (const p of [...b.fiscal_periods].filter((x) => x.status === 'closed').sort((x, y) => (x.start_date < y.start_date ? -1 : 1))) {
    steps.push({ op: 'close', month: p.start_date });
  }

  // Satr lists (backup version 2). Last, so the ledger is whole even if these stop part way.
  for (const p of b.partners || []) {
    steps.push({ op: 'partner', row: { name: p.name, share: String(p.share), is_active: p.is_active !== false }, capitalCode: codeById.get(p.capital_account_id), drawingsCode: codeById.get(p.drawings_account_id) });
  }
  for (const x of b.suppliers || []) {
    steps.push({ op: 'supplier', row: { name: x.name, is_active: x.is_active !== false }, accountCode: codeById.get(x.account_id) });
  }
  for (const c of b.product_costs || []) {
    steps.push({ op: 'cost', row: { variant_ref: c.variant_ref, title: c.title || '', cost: money(c.cost).toString() } });
  }
  // A recurring expense gets a new id in the new shop, and its posted months are keyed
  // recurring:<old id>:<month>. So it starts after the last month already in the ledger,
  // or the next sync would post those months again.
  const postedThrough = new Map();
  for (const e of b.journal_entries) {
    const m = /^recurring:([^:]+):(\d{4}-\d{2})$/.exec(e.idempotency_key || '');
    if (m && (postedThrough.get(m[1]) || '') < m[2]) postedThrough.set(m[1], m[2]);
  }
  for (const r of b.recurring_expenses || []) {
    const start = String(r.start_month).slice(0, 7);
    const last = postedThrough.get(r.id);
    const next = last ? nextMonth(last) : start;
    steps.push({
      op: 'recurring',
      row: { name: r.name, category: r.category, amount: money(r.amount).toString(), paid_from: r.paid_from, day_of_month: r.day_of_month, start_month: `${next > start ? next : start}-01`, is_active: r.is_active !== false },
      paidFromCode: codeById.get(r.paid_from) || null,
    });
  }
  return steps;
}

function nextMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/**
 * When the target shop already has entries: are they an earlier, unfinished restore of this
 * same backup? Returns { ok, done: Map(backupEntryId → targetEntryId) } — ok=false means the shop
 * has other entries and must not be restored into.
 * existing: [{ id, entry_no, source_type, idempotency_key, reverses_entry_id, status }] of the target.
 */
function matchExisting(b, existing) {
  const done = new Map();
  if (!existing.length) return { ok: true, done };
  const byNo = new Map(b.journal_entries.map((e) => [Number(e.entry_no), e]));
  for (const x of [...existing].sort((p, q) => Number(p.entry_no) - Number(q.entry_no))) {
    const e = byNo.get(Number(x.entry_no));
    if (!e || e.source_type !== x.source_type) return { ok: false, done: new Map() };
    if (e.source_type === 'reversal') {
      if (done.get(e.reverses_entry_id) !== x.reverses_entry_id) return { ok: false, done: new Map() };
    } else if (e.source_type !== 'opening_balance' && x.idempotency_key !== restoreKey(e)) {
      return { ok: false, done: new Map() };
    }
    done.set(e.id, x.id);
  }
  return { ok: true, done };
}

module.exports = { FORMAT, VERSION, KEEP_DAYS, fileNameFor, makeBackup, checkBackup, filesToPrune, buildRestorePlan, matchExisting, restoreKey };
