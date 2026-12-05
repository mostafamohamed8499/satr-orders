/* Accounting service in the main process: the Supabase connection, the shop, keep-awake,
 * the offline queue, the daily backup and restore. The window talks to it only through IPC.
 * Posting rules themselves come in Phase 3 (docs/ACCOUNTING_RULES.md). */
'use strict';
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { SupabaseClient } = require('./supabase');
const { AcctQueue } = require('./acctQueue');
const core = require('../accounting');
const { t } = require('../shared/i18n');

const PING_EVERY_MS = 6 * 3600 * 1000; // free projects pause after 7 days without activity
const TICK_MS = 3600 * 1000; // hourly: keep-awake, daily backup, retry the queue
const RETRY_MS = 2 * 60 * 1000; // while something is queued, retry every 2 minutes

const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** The message the window shows for an error, in the interface language. */
function errorMessage(e) {
  if (!e) return '';
  switch (e.kind) {
    case 'offline': return t('مفيش إنترنت. اللي بتكتبه في الحسابات بيتحفظ على الجهاز ويتبعت لوحده لما النت يرجع.');
    case 'paused': return t('مشروع Supabase واقف (المشاريع المجانية بتقف لوحدها بعد 7 أيام من غير استخدام). افتح supabase.com/dashboard، اختار المشروع، ودوس «Restore project»، واستنى دقيقتين وبعدين دوس «اتصال تاني».');
    case 'auth': return e.code === 'invalid_credentials' ? t('الإيميل أو الباسورد غلط') : t('الدخول انتهى. سجّل دخول تاني من الإعدادات ← الحسابات.');
    case 'config': return t('حط رابط مشروع Supabase والـ anon key في الإعدادات ← الحسابات');
    case 'db': return e.code === '42501' ? t('مش مسموح لحسابك بالعملية دي') : t('قاعدة البيانات رفضت العملية: {error}', { error: e.message });
    default: return t('خطأ في الاتصال بـ Supabase: {error}', { error: e.message });
  }
}

class Accounting extends EventEmitter {
  /** settings: the settings module; dirs: { userData, documents }; fetchImpl / lookup for tests. */
  constructor({ settings, dirs, fetchImpl, lookup, now }) {
    super();
    this.settings = settings;
    this.dirs = dirs;
    this.now = now || (() => Date.now());
    this.client = new SupabaseClient({
      getConfig: () => ({ url: this.settings.load().supabaseUrl, anonKey: this.settings.load().supabaseAnonKey }),
      session: {
        get: () => { try { return JSON.parse(this.settings.load().supabaseSession || 'null'); } catch { return null; } },
        set: (s) => this.settings.saveInternal({ supabaseSession: s ? JSON.stringify(s) : '' }),
      },
      fetchImpl,
      lookup,
      now: this.now,
    });
    this.queue = new AcctQueue(path.join(dirs.userData, 'accounting-queue.json'));
    this.state = 'unknown'; // not_configured | signed_out | ok | offline | paused | error
    this.lastError = null;
    this.timers = [];
    this.pendingRestore = null;
    this.restoring = false;
  }

  configured() {
    const s = this.settings.load();
    return !!(s.supabaseUrl && s.supabaseAnonKey);
  }

  session() {
    try { return JSON.parse(this.settings.load().supabaseSession || 'null'); } catch { return null; }
  }

  backupDir() {
    return this.settings.load().backupDir || path.join(this.dirs.documents, 'Satr Backups');
  }

  status() {
    const s = this.settings.load();
    const sess = this.session();
    return {
      configured: this.configured(),
      signedIn: !!sess,
      email: (sess && sess.user && sess.user.email) || '',
      shopName: s.acctShopName || '',
      orgId: s.acctOrgId || '',
      state: !this.configured() ? 'not_configured' : !sess && this.state === 'ok' ? 'signed_out' : this.state,
      message: this.lastError ? errorMessage(this.lastError) : '',
      queued: this.queue.size,
      failed: this.queue.failed.map((f) => ({ id: f.id, label: f.label, error: f.lastError, at: f.failedAt })),
      lastBackup: s.acctLastBackup || '',
      backupDir: this.backupDir(),
      lastPingAt: s.acctLastPing || 0,
      restoring: this.restoring,
    };
  }

  setState(state, err = null) {
    this.state = state;
    this.lastError = err;
    this.emit('status', this.status());
  }

  /** Record the outcome of a call; returns the error kind (or null). */
  noteError(e) {
    const kind = e && e.kind;
    if (kind === 'offline' || kind === 'paused' || kind === 'config') this.setState(kind === 'config' ? 'not_configured' : kind, e);
    else if (kind === 'auth' && e.code !== 'invalid_credentials') this.setState(this.session() ? 'error' : 'signed_out', e);
    else this.setState(this.state === 'unknown' ? 'error' : this.state, e);
    return kind;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  start() {
    this.stop();
    const tick = () => this.tick().catch(() => {});
    setTimeout(tick, 5000);
    this.timers.push(setInterval(tick, TICK_MS));
    this.timers.push(setInterval(() => { if (this.queue.size && this.state !== 'not_configured') this.flush().catch(() => {}); }, RETRY_MS));
  }

  stop() {
    for (const tm of this.timers) clearInterval(tm);
    this.timers = [];
  }

  /** Hourly: keep the project awake, send the queue, make today's backup. */
  async tick() {
    if (!this.configured()) return this.setState('not_configured');
    await this.ping({ force: true });
    if (this.state !== 'ok') return;
    if (this.session()) {
      await this.flush();
      await this.ensureShop().catch((e) => this.noteError(e));
      if (this.settings.load().acctLastBackup !== localDay()) await this.backupNow({ auto: true }).catch((e) => this.noteError(e));
    }
  }

  /** Keep-awake. Cheap; also called after each Shopify sync, but at most every 6 hours. */
  async ping({ force = false } = {}) {
    if (!this.configured()) return this.setState('not_configured');
    const last = Number(this.settings.load().acctLastPing) || 0;
    if (!force && this.state === 'ok' && this.now() - last < PING_EVERY_MS) return;
    try {
      await this.client.ping();
      this.settings.saveInternal({ acctLastPing: this.now() });
      this.setState(this.session() ? 'ok' : 'signed_out');
      if (this.queue.size && this.session()) this.flush().catch(() => {});
    } catch (e) {
      this.noteError(e);
    }
  }

  // ─── Sign-in and the shop ──────────────────────────────────────────────────

  async signIn(email, password) {
    if (!this.configured()) throw Object.assign(new Error(errorMessage({ kind: 'config' })), { kind: 'config' });
    try {
      await this.client.signIn(email, password);
      await this.ensureShop();
      this.settings.saveInternal({ acctLastPing: this.now() });
      this.setState('ok');
      this.flush().catch(() => {});
      return this.status();
    } catch (e) {
      this.noteError(e);
      throw new Error(errorMessage(e));
    }
  }

  async signOut() {
    await this.client.signOut();
    this.settings.saveInternal({ acctOrgId: '', acctShopName: '' });
    this.setState(this.configured() ? 'signed_out' : 'not_configured');
    return this.status();
  }

  /** The signed-in user's shop: created on first sign-in (Satr has one shop per user). */
  async ensureShop() {
    const orgId = await this.client.rpc('create_organization', { p_name: 'ستر', p_timezone: 'Africa/Cairo' });
    const rows = await this.client.rest('GET', `organizations?select=id,name&id=eq.${encodeURIComponent(orgId)}`);
    this.settings.saveInternal({ acctOrgId: orgId, acctShopName: (rows && rows[0] && rows[0].name) || '' });
    return orgId;
  }

  orgId() {
    const id = this.settings.load().acctOrgId;
    if (!id) throw new Error(t('سجّل دخول الحسابات الأول من الإعدادات'));
    return id;
  }

  // ─── Writes go through the queue ───────────────────────────────────────────

  /** Run one queued item against Supabase. */
  async runItem(item) {
    const a = item.args;
    switch (item.op) {
      case 'post':
        return this.client.rpc('post_journal_entry', a);
      case 'reverse':
        try {
          return await this.client.rpc('reverse_journal_entry', a);
        } catch (e) {
          // Sent before but the answer was lost: it's done.
          if (e.kind === 'db' && /already reversed/.test(e.message)) return null;
          throw e;
        }
      default:
        throw Object.assign(new Error(`unknown queued operation ${item.op}`), { kind: 'db' });
    }
  }

  /**
   * Post a journal entry (validated here first). It's queued on disk before anything is sent,
   * so it survives no internet, a paused project or the app closing.
   * Returns { queued: true } or { id } when it went through right away.
   */
  async postEntry(draft, label = '') {
    const v = core.validateEntry({ ...draft, idempotencyKey: draft.idempotencyKey || `app:${require('crypto').randomUUID()}` });
    if (!v.ok) throw new Error(t('القيد مش سليم: {error}', { error: v.errors.map((x) => x.message).join('; ') }));
    const item = this.queue.add('post', core.toPostJournalEntryArgs(this.orgId(), v.entry), label || v.entry.description);
    return this.sendQueued(item.id);
  }

  /** Queue an entry without sending it yet (the caller flushes once for a batch). */
  enqueue(draft, label = '') {
    const v = core.validateEntry({ ...draft, idempotencyKey: draft.idempotencyKey || `app:${require('crypto').randomUUID()}` });
    if (!v.ok) throw new Error(t('القيد مش سليم: {error}', { error: v.errors.map((x) => x.message).join('; ') }));
    return this.queue.add('post', core.toPostJournalEntryArgs(this.orgId(), v.entry), label || v.entry.description);
  }

  /** recompute: «اعكس وأعد الحساب» — only such a reversal lets the sync post the event again (§4). */
  enqueueReverse(entryId, date, reason, label = '', recompute = false) {
    return this.queue.add('reverse', { p_entry_id: entryId, p_date: date || null, p_reason: reason || null, p_recompute: !!recompute }, label);
  }

  /** Posts still waiting in the queue, shaped like order_ledger rows' entries (for planning). */
  queuedEntries() {
    return this.queue.items.filter((i) => i.op === 'post').map((i) => ({
      id: `queued:${i.id}`,
      idempotency_key: i.args.p_entry.idempotency_key,
      status: 'posted',
      source_type: i.args.p_entry.source_type,
      entry_date: i.args.p_entry.entry_date,
      lines: i.args.p_lines.map((l) => ({ account_key: l.account_key || null, debit: l.debit, credit: l.credit, order_ref: l.order_ref || null })),
    }));
  }

  async reverseEntry(entryId, date, reason, label = '', recompute = false) {
    const item = this.enqueueReverse(entryId, date, reason, label, recompute);
    return this.sendQueued(item.id);
  }

  async sendQueued(id) {
    const r = await this.flush();
    const done = r.sent.find((x) => x.item.id === id);
    if (done) return { id: done.result };
    const failed = this.queue.failed.find((f) => f.id === id);
    if (failed) throw new Error(t('قاعدة البيانات رفضت العملية: {error}', { error: failed.lastError }));
    return { queued: true };
  }

  async flush() {
    if (!this.configured() || !this.session()) return { sent: [], stoppedBy: null };
    const r = await this.queue.flush((item) => this.runItem(item));
    if (r.stoppedBy) this.noteError(r.stoppedBy);
    else if (r.sent.length || this.state !== 'ok') this.setState('ok');
    this.emit('status', this.status());
    return r;
  }

  retryFailed(id) { this.queue.retryFailed(id); return this.flush().then(() => this.status()); }
  dismissFailed(id) { this.queue.dismissFailed(id); this.emit('status', this.status()); return this.status(); }

  // ─── Backup ────────────────────────────────────────────────────────────────

  async exportAll() {
    const org = this.orgId();
    const q = `org_id=eq.${org}`;
    const [orgs, accounts, mappings, entries, lines, periods, events, partners, suppliers, costs, recurring] = await Promise.all([
      this.client.selectAll('organizations', `id=eq.${org}`),
      this.client.selectAll('accounts', `${q}&order=code`),
      this.client.selectAll('account_mappings', `${q}&order=key`),
      this.client.selectAll('journal_entries', `${q}&order=entry_no`),
      this.client.selectAll('journal_lines', `${q}&order=entry_id,line_no`),
      this.client.selectAll('fiscal_periods', `${q}&order=start_date`),
      this.client.selectAll('fiscal_period_events', `${q}&order=id`),
      this.client.selectAll('partners', `${q}&order=created_at`),
      this.client.selectAll('suppliers', `${q}&order=created_at`),
      this.client.selectAll('product_costs', `${q}&order=variant_ref`),
      this.client.selectAll('recurring_expenses', `${q}&order=created_at`),
    ]);
    return core.makeBackup({
      organization: orgs[0] || null,
      accounts,
      account_mappings: mappings,
      journal_entries: entries,
      journal_lines: lines,
      fiscal_periods: periods,
      fiscal_period_events: events,
      partners,
      suppliers,
      product_costs: costs,
      recurring_expenses: recurring,
    }, new Date(this.now()));
  }

  /** Writes today's backup (replacing an earlier one from today) and keeps the last 30 days. */
  async backupNow({ auto = false } = {}) {
    if (this.restoring) return null;
    const backup = await this.exportAll();
    const check = core.checkBackup(backup);
    if (!check.ok) throw new Error(t('النسخة الاحتياطية فيها مشكلة: {error}', { error: check.errors.join('; ') }));
    const dir = this.backupDir();
    fs.mkdirSync(dir, { recursive: true });
    const day = localDay(new Date(this.now()));
    const file = path.join(dir, core.fileNameFor(day));
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(backup, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
    for (const old of core.filesToPrune(fs.readdirSync(dir))) {
      try { fs.unlinkSync(path.join(dir, old)); } catch { /* keep going */ }
    }
    this.settings.saveInternal({ acctLastBackup: day });
    this.emit('status', this.status());
    return { file, auto, summary: check.summary };
  }

  // ─── Restore ───────────────────────────────────────────────────────────────

  /** Read and check a backup file; the window shows the summary and asks before restoring. */
  prepareRestore(file) {
    let b;
    try { b = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(t('الملف ده مش نسخة احتياطية من ستر')); }
    const check = core.checkBackup(b);
    if (!check.ok) throw new Error(t('الملف ده مش نسخة احتياطية سليمة: {error}', { error: check.errors.join('; ') }));
    const token = require('crypto').randomUUID();
    this.pendingRestore = { token, backup: b, file };
    return { token, file: path.basename(file), summary: check.summary };
  }

  /**
   * Rebuild the backup into the signed-in shop. Allowed only when the shop's ledger is empty, or
   * holds an unfinished restore of this same backup (then it continues where it stopped).
   */
  async runRestore(token, onProgress = () => {}) {
    if (!this.pendingRestore || this.pendingRestore.token !== token) throw new Error(t('اختار ملف النسخة تاني'));
    const b = this.pendingRestore.backup;
    const org = this.orgId();
    const c = this.client;
    this.restoring = true;
    this.emit('status', this.status());
    try {
      const q = `org_id=eq.${org}`;
      const [accounts, mappings, existing, periods, orgRows, partners, suppliers, costs, recurring] = await Promise.all([
        c.selectAll('accounts', q),
        c.selectAll('account_mappings', q),
        c.selectAll('journal_entries', `${q}&order=entry_no`),
        c.selectAll('fiscal_periods', q),
        c.selectAll('organizations', `id=eq.${org}`),
        c.selectAll('partners', q),
        c.selectAll('suppliers', q),
        c.selectAll('product_costs', q),
        c.selectAll('recurring_expenses', q),
      ]);
      const match = core.matchExisting(b, existing);
      if (!match.ok) throw new Error(t('الحسابات على Supabase فيها قيود مش من النسخة دي، فمينفعش نسترجع فوقيها. الاسترجاع بيشتغل على محل فاضي بس.'));
      const done = match.done;
      const codeById = new Map(accounts.map((a) => [a.id, a.code]));
      const idByCode = new Map(accounts.map((a) => [a.code, a.id]));
      const steps = core.buildRestorePlan(b, {
        accounts,
        mappings: mappings.map((m) => ({ key: m.key, code: codeById.get(m.account_id) })),
      });
      const closedThrough = periods.filter((p) => p.status === 'closed').map((p) => p.end_date).sort().pop() || '';
      const curOrg = orgRows[0] || {};
      const lines = (ls) => ls.map(({ account_code: code, ...rest }) => {
        if (!idByCode.has(code)) throw new Error(`account ${code} is missing`);
        return { account_id: idByCode.get(code), ...rest };
      });

      let i = 0;
      for (const s of steps) {
        i += 1;
        onProgress({ step: i, of: steps.length });
        if (s.op === 'books') {
          if (curOrg.books_start_date !== s.startDate || !!curOrg.vat_enabled !== s.vatEnabled) {
            await c.rpc('update_books_settings', { p_org: org, p_start_date: s.startDate, p_vat_enabled: s.vatEnabled });
          }
        } else if (s.op === 'account') {
          const { parent_code: pc, ...row } = s.row;
          const [r] = await c.insert('accounts', { ...row, org_id: org, parent_id: pc ? idByCode.get(pc) : null });
          idByCode.set(r.code, r.id);
        } else if (s.op === 'account_update') {
          await c.update('accounts', `${q}&code=eq.${encodeURIComponent(s.code)}`, s.patch);
        } else if (s.op === 'mapping') {
          await c.update('account_mappings', `${q}&key=eq.${encodeURIComponent(s.key)}`, { account_id: idByCode.get(s.code) });
        } else if (s.op === 'post') {
          if (done.has(s.id)) continue;
          done.set(s.id, await c.rpc('post_journal_entry', { p_org: org, p_entry: s.entry, p_lines: lines(s.lines) }));
        } else if (s.op === 'opening') {
          if (done.has(s.id)) continue;
          done.set(s.id, await c.rpc('post_opening_balances', { p_org: org, p_date: s.date, p_lines: lines(s.lines) }));
        } else if (s.op === 'reverse') {
          if (done.has(s.id)) continue;
          done.set(s.id, await c.rpc('reverse_journal_entry', { p_entry_id: done.get(s.reversesId), p_date: s.date, p_reason: s.reason, p_recompute: !!s.recompute }));
        } else if (s.op === 'close') {
          const end = new Date(Date.UTC(+s.month.slice(0, 4), +s.month.slice(5, 7), 0)).toISOString().slice(0, 10);
          if (end > closedThrough) await c.rpc('close_period', { p_org: org, p_month: s.month });
        } else if (s.op === 'partner') {
          // A restore run again after a cut skips what the first run already linked.
          const cap = idByCode.get(s.capitalCode);
          if (partners.some((p) => p.capital_account_id === cap)) continue;
          const id = await c.rpc('link_partner', { p_org: org, p_name: s.row.name, p_share: s.row.share, p_capital_account: cap, p_drawings_account: idByCode.get(s.drawingsCode) });
          if (!s.row.is_active) await c.update('partners', `${q}&id=eq.${id}`, { is_active: false });
        } else if (s.op === 'supplier') {
          const acc = idByCode.get(s.accountCode);
          if (suppliers.some((x) => x.account_id === acc)) continue;
          const id = await c.rpc('link_supplier', { p_org: org, p_name: s.row.name, p_account: acc });
          if (!s.row.is_active) await c.update('suppliers', `${q}&id=eq.${id}`, { is_active: false });
        } else if (s.op === 'cost') {
          if (costs.some((x) => x.variant_ref === s.row.variant_ref)) continue;
          await c.insert('product_costs', { ...s.row, org_id: org });
        } else if (s.op === 'recurring') {
          const row = { ...s.row, paid_from: s.paidFromCode ? idByCode.get(s.paidFromCode) : s.row.paid_from };
          if (recurring.some((x) => x.name === row.name && x.category === row.category && core.money(x.amount).equals(row.amount) && x.day_of_month === row.day_of_month)) continue;
          await c.insert('recurring_expenses', { ...row, org_id: org });
        }
      }
      this.pendingRestore = null;
      return { steps: steps.length, entries: b.journal_entries.length };
    } catch (e) {
      if (e.kind) { this.noteError(e); throw new Error(errorMessage(e)); }
      throw e;
    } finally {
      this.restoring = false;
      this.emit('status', this.status());
    }
  }
}

module.exports = { Accounting, errorMessage, localDay };
