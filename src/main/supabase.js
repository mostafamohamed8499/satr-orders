/* Supabase from the main process: email/password sign-in (GoTrue) and the database API
 * (PostgREST) over plain fetch. Only the project URL, the anon (publishable) key and the
 * signed-in user's session are used; RLS in the database limits everything to the user's shop.
 * The service-role key is never used here.
 *
 * Errors are SupabaseError with a kind the app can act on:
 *   offline  no internet           paused  the free project is paused (its address stops resolving)
 *   auth     signed out / expired  db      the database refused (code = SQLSTATE, e.g. 22023)
 *   config   URL / key missing     http    anything else */
'use strict';
const dns = require('dns');

class SupabaseError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind;
    Object.assign(this, extra);
  }
}

const NET_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);
const errCode = (e) => (e && (e.code || (e.cause && (e.cause.code || (e.cause.errors && e.cause.errors[0] && e.cause.errors[0].code))))) || '';

/** https://<ref>.supabase.co → <ref>; anything else → null. */
const projectRef = (url) => {
  const m = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/i.exec(String(url || '').trim());
  return m ? m[1].toLowerCase() : null;
};

class SupabaseClient {
  /**
   * getConfig() → { url, anonKey }
   * session: { get() → session|null, set(session|null) } — persisted encrypted by the caller.
   */
  constructor({ getConfig, session, fetchImpl, lookup, now } = {}) {
    this.getConfig = getConfig;
    this.session = session;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.lookup = lookup || ((host) => dns.promises.lookup(host));
    this.now = now || (() => Date.now());
    this.refreshing = null;
  }

  config() {
    const { url, anonKey } = this.getConfig() || {};
    const base = String(url || '').trim().replace(/\/+$/, '');
    if (!/^https:\/\/[^\s/]+$/.test(base) || !anonKey) throw new SupabaseError('config', 'Supabase URL and anon key are not set');
    return { base, anonKey: String(anonKey).trim() };
  }

  /** fetch wrapper: network failures become offline / paused. */
  async raw(url, init) {
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined });
    } catch (e) {
      const code = errCode(e);
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || NET_CODES.has(code) || /fetch failed|network|timeout|aborted/i.test(e.message || '')) {
        // A paused free project's address stops resolving. If supabase.com itself resolves,
        // the internet works and the project is paused (or the URL is wrong).
        if (code === 'ENOTFOUND') {
          let online = false;
          try { await this.lookup('supabase.com'); online = true; } catch { /* offline */ }
          if (online) throw new SupabaseError('paused', 'the Supabase project is paused or the URL is wrong', { code });
        }
        throw new SupabaseError('offline', 'no internet connection', { code });
      }
      throw new SupabaseError('http', e.message || String(e));
    }
  }

  async readError(res) {
    let body = null;
    let text = '';
    try { text = await res.text(); body = JSON.parse(text); } catch { /* not JSON */ }
    const msg = (body && (body.message || body.msg || body.error_description || body.error)) || text || `HTTP ${res.status}`;
    const code = body && (body.code || body.error_code);
    if (res.status === 540 || /project.*paused|paused.*project/i.test(text)) return new SupabaseError('paused', 'the Supabase project is paused', { status: res.status });
    if (res.status === 401 || code === 'PGRST301' || code === 'PGRST303' || /jwt expired|invalid jwt|refresh token/i.test(msg)) {
      return new SupabaseError('auth', msg, { status: res.status, code });
    }
    if (body && typeof body.code === 'string' && /^[0-9A-Z]{5}$/.test(body.code)) {
      return new SupabaseError('db', body.message || msg, { status: res.status, code: body.code, details: body.details, hint: body.hint });
    }
    if (res.status === 400 && (code === 'invalid_credentials' || /invalid login credentials/i.test(msg))) {
      return new SupabaseError('auth', 'invalid login credentials', { status: 400, code: 'invalid_credentials' });
    }
    return new SupabaseError('http', msg, { status: res.status, code });
  }

  // ─── Auth ──────────────────────────────────────────────────────────────────

  async authRequest(path, body, token) {
    const { base, anonKey } = this.config();
    const res = await this.raw(`${base}/auth/v1/${path}`, {
      method: 'POST',
      headers: { apikey: anonKey, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body || {}),
    });
    if (!res.ok) throw await this.readError(res);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  static toSession(r, now) {
    if (!r || !r.access_token || !r.refresh_token) throw new SupabaseError('auth', 'no session returned');
    return {
      access_token: r.access_token,
      refresh_token: r.refresh_token,
      expires_at: r.expires_at ? r.expires_at * 1000 : now + (r.expires_in || 3600) * 1000,
      user: { id: r.user && r.user.id, email: r.user && r.user.email },
    };
  }

  async signIn(email, password) {
    const r = await this.authRequest('token?grant_type=password', { email: String(email || '').trim(), password: String(password || '') });
    const s = SupabaseClient.toSession(r, this.now());
    this.session.set(s);
    return s;
  }

  async signOut() {
    const s = this.session.get();
    this.session.set(null);
    if (s) {
      try { await this.authRequest('logout', {}, s.access_token); } catch { /* already gone or offline: the local session is cleared anyway */ }
    }
  }

  /** A valid access token, refreshing it when it expires within a minute. */
  async accessToken() {
    const s = this.session.get();
    if (!s) throw new SupabaseError('auth', 'not signed in');
    if (s.expires_at - 60000 > this.now()) return s.access_token;
    if (!this.refreshing) {
      this.refreshing = (async () => {
        try {
          const r = await this.authRequest('token?grant_type=refresh_token', { refresh_token: s.refresh_token });
          const next = SupabaseClient.toSession(r, this.now());
          this.session.set(next);
          return next.access_token;
        } catch (e) {
          if (e.kind === 'auth' || (e.kind === 'http' && e.status >= 400 && e.status < 500)) {
            this.session.set(null);
            throw new SupabaseError('auth', 'session expired');
          }
          throw e;
        } finally {
          this.refreshing = null;
        }
      })();
    }
    return this.refreshing;
  }

  // ─── Database ──────────────────────────────────────────────────────────────

  async rest(method, path, { body, anon = false, headers = {} } = {}) {
    const { base, anonKey } = this.config();
    const token = anon ? anonKey : await this.accessToken();
    const res = await this.raw(`${base}/rest/v1/${path}`, {
      method,
      headers: { apikey: anonKey, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw await this.readError(res);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  rpc(fn, args = {}, opts = {}) {
    return this.rest('POST', `rpc/${encodeURIComponent(fn)}`, { body: args, ...opts });
  }

  /** Keep-awake / health check; works without signing in. */
  ping() {
    return this.rpc('app_ping', {}, { anon: true });
  }

  /** Every row of a table the user can see (RLS), 1000 at a time. query: e.g. 'org_id=eq.<id>&order=code'. */
  async selectAll(table, query = '', pageSize = 1000) {
    const out = [];
    for (let offset = 0; ; offset += pageSize) {
      const page = await this.rest('GET', `${table}?select=*${query ? '&' + query : ''}&limit=${pageSize}&offset=${offset}`);
      out.push(...page);
      if (page.length < pageSize) return out;
    }
  }

  insert(table, row) {
    return this.rest('POST', table, { body: row, headers: { Prefer: 'return=representation' } });
  }

  update(table, filter, patch) {
    return this.rest('PATCH', `${table}?${filter}`, { body: patch, headers: { Prefer: 'return=representation' } });
  }
}

module.exports = { SupabaseClient, SupabaseError, projectRef };
