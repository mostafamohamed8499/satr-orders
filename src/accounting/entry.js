/* Journal entries: validation before posting, and the arguments post_journal_entry expects.
 * Ported from Footed (packages/core/src/entry.ts, accounts.ts, reverse.ts). Mirrors the checks in
 * private.resolve_lines / private.assert_balanced so mistakes are caught before a round trip
 * (or before an entry is queued offline). The database stays the final authority. */
'use strict';
const { money, ZERO } = require('./money');

// Mapping keys of the default chart (supabase/migrations/…_chart_of_accounts.sql). Posting rules
// refer to these keys, never to account codes.
const MAPPING_KEYS = Object.freeze([
  'cash', 'bank', 'gateway_clearing', 'courier_receivable', 'accounts_receivable', 'inventory', 'vat_input',
  'accounts_payable', 'card_payable', 'vat_output', 'customer_deposits',
  'owner_capital', 'retained_earnings', 'owner_drawings', 'opening_balance',
  'sales_revenue', 'shipping_income', 'sales_discounts', 'sales_returns',
  'cogs', 'shipping_costs', 'cod_fees', 'payment_fees',
  'ads_meta', 'ads_google', 'ads_tiktok', 'software', 'salaries', 'packaging', 'other_expenses', 'rounding_diff',
  // Added for Satr (migration 009, docs/ACCOUNTING_RULES.md §1).
  'vodafone_cash', 'forfeited_deposits', 'inventory_adjustment', 'rent',
]);
const ACCOUNT_TYPES = Object.freeze(['asset', 'liability', 'equity', 'revenue', 'expense']);

// Same pattern as journal_entries.source_type. Names of automatic rules come in Phase 3
// (docs/ACCOUNTING_RULES.md). 'reversal' and 'opening_balance' have their own functions.
const SOURCE_TYPE = /^[a-z][a-z_]{1,39}$/;
const RESERVED_SOURCES = new Set(['reversal', 'opening_balance']);
const AMOUNT = /^\d{1,15}(\.\d{1,4})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isMappingKey = (k) => MAPPING_KEYS.includes(k);
const validDate = (s) => DATE.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

/** Normalise an amount the user typed (Arabic digits, number) to a DB string, or null if invalid. */
function amountString(v) {
  if (v === undefined || v === null || v === '') return '0';
  let m;
  try { m = money(v); } catch { return null; }
  if (m.isNegative()) return null;
  const s = m.toString();
  return AMOUNT.test(s) ? s : null;
}

/**
 * draft = { entryDate, description?, sourceType?, sourceRef?, idempotencyKey?, lines: [
 *   { account: { id } | { key }, debit?, credit?, description?, orderRef?, productRef?, channel? } ] }
 * Returns { ok: true, entry, totalDebit, totalCredit } or { ok: false, errors: [{ code, message, line? }] }.
 */
function validateEntry(draft) {
  const errors = [];
  const shape = (message, line) => errors.push({ code: 'invalid_shape', message, ...(line ? { line } : {}) });
  if (!draft || typeof draft !== 'object') return { ok: false, errors: [{ code: 'invalid_shape', message: 'entry must be an object' }] };

  const entry = {
    entryDate: draft.entryDate,
    description: draft.description == null ? '' : String(draft.description),
    sourceType: draft.sourceType == null ? 'manual' : String(draft.sourceType),
    sourceRef: draft.sourceRef ? String(draft.sourceRef) : undefined,
    idempotencyKey: draft.idempotencyKey ? String(draft.idempotencyKey) : undefined,
    lines: [],
  };
  if (!validDate(entry.entryDate)) shape('entryDate: must be a date (YYYY-MM-DD)');
  if (entry.description.length > 500) shape('description: at most 500 characters');
  if (!SOURCE_TYPE.test(entry.sourceType)) shape('sourceType: lowercase letters and _ only');
  else if (RESERVED_SOURCES.has(entry.sourceType)) shape(`sourceType: ${entry.sourceType} entries have their own function`);
  if (entry.idempotencyKey !== undefined && (entry.idempotencyKey.length < 3 || entry.idempotencyKey.length > 300)) shape('idempotencyKey: 3 to 300 characters');
  if (!Array.isArray(draft.lines)) {
    shape('lines: must be a list');
    return { ok: false, errors };
  }

  let totalDebit = ZERO;
  let totalCredit = ZERO;
  draft.lines.forEach((l, i) => {
    const n = i + 1;
    const a = l && l.account;
    let account = null;
    if (a && typeof a === 'object' && Object.keys(a).length === 1 && 'id' in a && UUID.test(String(a.id))) account = { id: String(a.id) };
    else if (a && typeof a === 'object' && Object.keys(a).length === 1 && 'key' in a && isMappingKey(a.key)) account = { key: a.key };
    else shape(`lines.${i}.account: give exactly one of a valid id or a known key`, n);
    const debit = amountString(l && l.debit);
    const credit = amountString(l && l.credit);
    if (debit === null || credit === null) {
      shape(`lines.${i}: amounts must be non-negative with at most 4 decimal places`, n);
      return;
    }
    const d = money(debit);
    const c = money(credit);
    if (d.gt(0) === c.gt(0)) errors.push({ code: 'line_not_one_sided', message: 'exactly one of debit or credit must be greater than zero', line: n });
    totalDebit = totalDebit.plus(d);
    totalCredit = totalCredit.plus(c);
    const line = { account, debit, credit };
    for (const k of ['description', 'orderRef', 'productRef', 'channel']) if (l[k]) line[k] = String(l[k]);
    if (line.description && line.description.length > 500) shape(`lines.${i}.description: at most 500 characters`, n);
    entry.lines.push(line);
  });

  if (draft.lines.length < 2) errors.push({ code: 'too_few_lines', message: 'an entry needs at least 2 lines' });
  if (!totalDebit.equals(totalCredit)) {
    errors.push({ code: 'unbalanced', message: `entry is not balanced: debit ${totalDebit.toFixed(4)} <> credit ${totalCredit.toFixed(4)}` });
  }
  return errors.length ? { ok: false, errors } : { ok: true, entry, totalDebit, totalCredit };
}

/** Arguments for rpc('post_journal_entry') from a validated entry. */
function toPostJournalEntryArgs(orgId, entry) {
  return {
    p_org: orgId,
    p_entry: {
      entry_date: entry.entryDate,
      description: entry.description,
      source_type: entry.sourceType,
      ...(entry.sourceRef ? { source_ref: entry.sourceRef } : {}),
      ...(entry.idempotencyKey ? { idempotency_key: entry.idempotencyKey } : {}),
    },
    p_lines: entry.lines.map((l) => ({
      ...(l.account.id ? { account_id: l.account.id } : { account_key: l.account.key }),
      debit: l.debit,
      credit: l.credit,
      ...(l.description ? { description: l.description } : {}),
      ...(l.orderRef ? { order_ref: l.orderRef } : {}),
      ...(l.productRef ? { product_ref: l.productRef } : {}),
      ...(l.channel ? { channel: l.channel } : {}),
    })),
  };
}

/** Same rule as public.reverse_journal_entry: every line flips sides. */
const mirrorLines = (lines) => lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }));

module.exports = { MAPPING_KEYS, ACCOUNT_TYPES, isMappingKey, validateEntry, toPostJournalEntryArgs, mirrorLines, amountString };
