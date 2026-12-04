/* Creates the Satr accounting user. Run through create-satr-user.command, which asks for the
 * email and password (hidden) and pipes them here on stdin: "email\npassword".
 *
 * - The service-role key is fetched at run time with the Supabase CLI (its own login) and kept
 *   in memory only: never printed, never written to a file, never passed on a command line.
 * - The user is created confirmed (no email is sent), since sign-ups are off for the project.
 * - Then it signs in as that user and calls create_organization, exactly what the app does on
 *   first sign-in: it makes Satr's shop with the user as owner (or returns the existing one).
 * Prints only "done", or a clear error.
 * createSatrUser() is exported for the tests (test/accounting-tests.js, against PGlite). */
'use strict';
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const P = require('../src/shared/supabase-project');

class UserError extends Error {}
const fail = (msg) => { throw new UserError(msg); };

function cli(args) {
  try {
    return execFileSync('supabase', args, { cwd: os.tmpdir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 20 });
  } catch (e) {
    if (e.code === 'ENOENT') fail('Supabase CLI مش متسطّب. سطّبيه بـ: brew install supabase/tap/supabase');
    // Only stderr is shown: stdout may hold keys.
    const why = String(e.stderr || e.message || '').trim().split('\n').filter(Boolean).pop() || 'unknown error';
    return fail(`Supabase CLI: ${why}`);
  }
}

/** The project's service-role key (legacy JWT), or its secret key (sb_secret_…). Memory only. */
function serviceKeyFromCli(ref) {
  const usable = (k) => k && typeof k.api_key === 'string' && k.api_key.length > 20 && !/[*•·]/.test(k.api_key);
  const list = (extra) => { try { return JSON.parse(cli(['projects', 'api-keys', `--remote=${ref}`, ...extra, '-o', 'json'])); } catch (e) { if (e instanceof UserError) throw e; return []; } };
  const legacy = list([]).find((k) => k.name === 'service_role' && !k.disabled && usable(k));
  if (legacy) return legacy.api_key;
  const secret = list(['--reveal']).find((k) => k.type === 'secret' && !k.disabled && usable(k));
  if (secret) return secret.api_key;
  return fail('مقدرتش أجيب مفتاح الـ service role من Supabase CLI (اتأكدي إنك عاملة supabase login بحساب المشروع).');
}

const msgOf = (r) => (r.json && (r.json.msg || r.json.message || r.json.error_description || r.json.error)) || r.text || `HTTP ${r.status}`;

/**
 * { email, password, url, anonKey, serviceKey: () => string, fetchImpl } → resolves when the user
 * exists, can sign in, and owns Satr's shop. Throws UserError with a clear (Arabic) message.
 */
async function createSatrUser({ email, password, url, anonKey, serviceKey, fetchImpl = fetch }) {
  email = String(email || '').trim().toLowerCase();
  password = String(password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('الإيميل مش مظبوط.');
  if (password.length < 8) fail('الباسورد لازم يبقى 8 حروف على الأقل.');

  const call = async (path, { method = 'POST', key, token, body } = {}) => {
    let res;
    try {
      res = await fetchImpl(url + path, {
        method,
        headers: { apikey: key, Authorization: `Bearer ${token || key}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      return fail(`مفيش اتصال بـ Supabase (${(e.cause && e.cause.code) || e.message}).`);
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, json, text };
  };

  // 1) Create the user, already confirmed. The key lives only in this call.
  const created = await call('/auth/v1/admin/users', { key: serviceKey(), body: { email, password, email_confirm: true } });
  const exists = created.status === 422 && /already|exists|registered/i.test(msgOf(created) + ((created.json && created.json.error_code) || ''));
  if (!created.ok && !exists) fail(`Supabase رفض إنشاء الحساب: ${msgOf(created)}`);

  // 2) Sign in as the user and make Satr's shop with them as owner (what the app does too).
  const login = await call('/auth/v1/token?grant_type=password', { key: anonKey, body: { email, password } });
  if (!login.ok || !login.json || !login.json.access_token) {
    fail(exists
      ? 'الإيميل ده عليه حساب قبل كده بباسورد تاني. ادخلي بالباسورد القديم، أو امسحي الحساب من لوحة Supabase وشغّلي السكريبت تاني.'
      : `الحساب اتعمل بس الدخول بيه فشل: ${msgOf(login)}`);
  }
  const token = login.json.access_token;
  const userId = login.json.user && login.json.user.id;
  const org = await call('/rest/v1/rpc/create_organization', { key: anonKey, token, body: { p_name: 'ستر', p_timezone: 'Africa/Cairo' } });
  if (!org.ok || typeof org.json !== 'string') fail(`مقدرتش أربط الحساب بمحل ستر: ${msgOf(org)}`);
  const member = await call(`/rest/v1/memberships?select=role&org_id=eq.${org.json}&user_id=eq.${userId}`, { method: 'GET', key: anonKey, token });
  if (!member.ok || !Array.isArray(member.json) || !member.json[0] || member.json[0].role !== 'owner') {
    fail('الحساب اتعمل بس مش متسجّل كصاحب المحل (owner).');
  }
  await call('/auth/v1/logout', { key: anonKey, token });
  return { orgId: org.json, existed: exists };
}

module.exports = { createSatrUser, serviceKeyFromCli, UserError };

if (require.main === module) {
  const input = fs.readFileSync(0, 'utf8');
  const nl = input.indexOf('\n');
  createSatrUser({
    email: nl < 0 ? input : input.slice(0, nl),
    password: nl < 0 ? '' : input.slice(nl + 1),
    url: P.url,
    anonKey: P.anonKey,
    serviceKey: () => serviceKeyFromCli(P.ref),
  }).then(
    () => console.log('done'),
    (e) => { console.error(`\nخطأ: ${e instanceof UserError ? e.message : e.message || e}`); process.exit(1); },
  );
}
