/* A stand-in for a Supabase project, for tests: GoTrue password sign-in and the parts of
 * PostgREST the app uses (rpc, select with eq filters / order / limit / offset, insert, update),
 * served from PGlite with the real migrations. Every request runs in its own transaction as
 * the caller's role (anon or authenticated + JWT claims), like PostgREST, so RLS and grants apply.
 * net.down = 'offline' | 'paused' makes fetch fail the way a dropped connection / paused project does. */
'use strict';
const { freshDb } = require('./run-db-tests');

const URL_BASE = 'https://abcdefghijklmnopqrst.supabase.co';
const ANON_KEY = 'test-anon-key';
const PASSWORD = 'test-password';
const SERVICE_KEY = 'test-service-role-key';

const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad identifier ${s}`);
  return `"${s}"`;
};

async function startFakeSupabase() {
  const db = await freshDb();
  const net = { down: null, failAfter: null, calls: [] };
  const passwords = new Map(); // email → password (GoTrue keeps a hash; this is a test double)

  const json = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const pgError = (e) => json(e.code === '42501' ? 403 : 400, { code: e.code || 'XX000', message: e.message, details: e.detail || null, hint: e.hint || null });

  async function addUser(email, password = PASSWORD) {
    const id = require('crypto').randomUUID();
    await db.query('insert into auth.users (id, email) values ($1, $2)', [id, email]);
    passwords.set(email, password);
    return id;
  }

  /** Run fn(tx) as the caller (anon key or 'tok-<user id>'), in one transaction. */
  async function asCaller(token, fn) {
    return db.transaction(async (tx) => {
      if (token === ANON_KEY) {
        await tx.query("select set_config('role', 'anon', true), set_config('request.jwt.claims', '{\"role\":\"anon\"}', true)");
      } else {
        const m = /^tok-([0-9a-f-]{36})$/.exec(token || '');
        if (!m) throw Object.assign(new Error('invalid JWT'), { code: 'PGRST301', status: 401 });
        await tx.query("select set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: m[1], role: 'authenticated' })]);
      }
      return fn(tx);
    });
  }

  async function rpc(tx, fn, args) {
    const { rows } = await tx.query(
      `select p.proargnames as names, p.proargtypes::oid[]::regtype[]::text[] as types, p.prorettype::regtype::text as ret, p.proretset as set
         from pg_proc p where p.proname = $1 and p.pronamespace = 'public'::regnamespace`, [fn]);
    if (rows.length !== 1) return json(404, { code: 'PGRST202', message: `function public.${fn} not found` });
    const { names, types, ret, set } = rows[0];
    // PostgREST takes a JSON array for an array argument.
    const pgArray = (v) => `{${v.map((x) => (x === null ? 'NULL' : `"${String(x).replace(/["\\]/g, '\\$&')}"`)).join(',')}}`;
    const params = [];
    const parts = Object.keys(args).map((k) => {
      const i = (names || []).indexOf(k);
      if (i < 0) throw Object.assign(new Error(`unknown argument ${k} for ${fn}`), { code: 'PGRST202' });
      const v = args[k];
      params.push(v === null || v === undefined ? null : Array.isArray(v) && types[i].endsWith('[]') ? pgArray(v) : typeof v === 'object' ? JSON.stringify(v) : String(v));
      return `${ident(k)} => $${params.length}::${types[i]}`;
    });
    const call = `public.${ident(fn)}(${parts.join(', ')})`;
    if (ret === 'void') {
      await tx.query(`select ${call}`, params);
      return json(200, null);
    }
    if (set) {
      const r = await tx.query(`select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text as j from ${call} t`, params);
      return new Response(r.rows[0].j, { status: 200 });
    }
    const r = await tx.query(`select to_jsonb(${call})::text as j`, params);
    return new Response(r.rows[0].j, { status: 200 });
  }

  function filters(search) {
    const where = [];
    const params = [];
    for (const [k, v] of search) {
      if (['select', 'order', 'limit', 'offset'].includes(k)) continue;
      const like = /^like\.([\s\S]*)$/.exec(v);
      if (like) {
        // PostgREST: * is the wildcard.
        params.push(like[1].replace(/\*/g, '%'));
        where.push(`${ident(k)}::text like $${params.length}`);
        continue;
      }
      const re = /^match\.([\s\S]*)$/.exec(v);
      if (re) {
        // PostgREST: match = the ~ operator (POSIX regex).
        params.push(re[1]);
        where.push(`${ident(k)}::text ~ $${params.length}`);
        continue;
      }
      const cmp = /^(gt|gte|lt|lte)\.([\s\S]*)$/.exec(v);
      if (cmp) {
        // PostgREST: compared in the column's own type (dates, numbers).
        params.push(cmp[2]);
        where.push(`${ident(k)} ${{ gt: '>', gte: '>=', lt: '<', lte: '<=' }[cmp[1]]} $${params.length}`);
        continue;
      }
      const inList = /^in\.\(([\s\S]*)\)$/.exec(v);
      if (inList) {
        params.push(inList[1] ? inList[1].split(',') : []);
        where.push(`${ident(k)}::text = any($${params.length}::text[])`);
        continue;
      }
      const m = /^eq\.([\s\S]*)$/.exec(v);
      if (!m) throw new Error(`unsupported filter ${k}=${v}`);
      params.push(m[1]);
      where.push(`${ident(k)}::text = $${params.length}`);
    }
    return { where: where.length ? `where ${where.join(' and ')}` : '', params };
  }

  async function select(tx, table, search) {
    const sel = search.get('select') || '*';
    const cols = sel === '*' ? '*' : sel.split(',').map(ident).join(', ');
    const { where, params } = filters(search);
    const order = search.get('order') ? `order by ${search.get('order').split(',').map((c) => ident(c.replace(/\.(asc|desc)$/, ''))).join(', ')}` : '';
    const limit = search.get('limit') ? `limit ${Number(search.get('limit'))}` : '';
    const offset = search.get('offset') ? `offset ${Number(search.get('offset'))}` : '';
    const r = await tx.query(
      `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text as j from (select ${cols} from public.${ident(table)} ${where} ${order} ${limit} ${offset}) t`, params);
    return new Response(r.rows[0].j, { status: 200 });
  }

  async function insert(tx, table, row) {
    const cols = Object.keys(row).map(ident).join(', ');
    const r = await tx.query(
      `with ins as (insert into public.${ident(table)} (${cols}) select ${cols} from jsonb_populate_record(null::public.${ident(table)}, $1::jsonb) returning *)
       select coalesce(jsonb_agg(to_jsonb(ins)), '[]'::jsonb)::text as j from ins`, [JSON.stringify(row)]);
    return new Response(r.rows[0].j, { status: 201 });
  }

  async function update(tx, table, search, patch) {
    const { where, params } = filters(search);
    const cols = Object.keys(patch).map(ident).join(', ');
    params.push(JSON.stringify(patch));
    const r = await tx.query(
      `with upd as (update public.${ident(table)} set (${cols}) = (select ${cols} from jsonb_populate_record(null::public.${ident(table)}, $${params.length}::jsonb)) ${where} returning *)
       select coalesce(jsonb_agg(to_jsonb(upd)), '[]'::jsonb)::text as j from upd`, params);
    return new Response(r.rows[0].j, { status: 200 });
  }

  async function handle(url, init) {
    const u = new URL(url);
    const method = (init && init.method) || 'GET';
    const headers = (init && init.headers) || {};
    const body = init && init.body ? JSON.parse(init.body) : undefined;
    // GoTrue admin API: service-role key only.
    if (u.pathname === '/auth/v1/admin/users' && method === 'POST') {
      if (headers.apikey !== SERVICE_KEY || headers.Authorization !== `Bearer ${SERVICE_KEY}`) return json(401, { message: 'This endpoint requires a valid service role key' });
      if (!body.email_confirm) return json(400, { msg: 'test double: email_confirm expected' });
      if (passwords.has(body.email)) return json(422, { code: 422, error_code: 'email_exists', msg: 'A user with this email address has already been registered' });
      const id = await addUser(body.email, body.password);
      return json(200, { id, email: body.email, email_confirmed_at: new Date().toISOString() });
    }
    if (headers.apikey !== ANON_KEY) return json(401, { message: 'Invalid API key' });

    if (u.pathname === '/auth/v1/token') {
      const grant = u.searchParams.get('grant_type');
      if (grant === 'password') {
        const { rows } = await db.query('select id, email from auth.users where email = $1', [body.email]);
        if (!rows.length || body.password !== passwords.get(body.email)) return json(400, { code: 'invalid_credentials', msg: 'Invalid login credentials' });
        return json(200, { access_token: `tok-${rows[0].id}`, refresh_token: `ref-${rows[0].id}`, expires_in: 3600, user: rows[0] });
      }
      if (grant === 'refresh_token') {
        const m = /^ref-(.+)$/.exec(body.refresh_token || '');
        if (!m) return json(400, { code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
        const { rows } = await db.query('select id, email from auth.users where id::text = $1', [m[1]]);
        return json(200, { access_token: `tok-${m[1]}`, refresh_token: `ref-${m[1]}`, expires_in: 3600, user: rows[0] });
      }
    }
    if (u.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });

    const rest = /^\/rest\/v1\/(?:rpc\/([a-z_]+)|([a-z_]+))$/.exec(u.pathname);
    if (!rest) return json(404, { message: `no route ${u.pathname}` });
    const token = String(headers.Authorization || '').replace(/^Bearer /, '');
    try {
      return await asCaller(token, async (tx) => {
        if (rest[1]) return rpc(tx, rest[1], body || {});
        if (method === 'GET') return select(tx, rest[2], u.searchParams);
        if (method === 'POST') return insert(tx, rest[2], body);
        if (method === 'PATCH') return update(tx, rest[2], u.searchParams, body);
        return json(405, { message: method });
      });
    } catch (e) {
      if (e.status === 401) return json(401, { code: e.code, message: e.message });
      return pgError(e);
    }
  }

  const fetchImpl = async (url, init) => {
    // Both look the same to fetch (the project's name stops resolving); lookup() tells them apart.
    if (net.down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    const path = new URL(url).pathname;
    net.calls.push(path);
    if (net.failAfter !== null && path.startsWith('/rest/v1/rpc/post_journal_entry')) {
      if (net.failAfter <= 0) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      net.failAfter -= 1;
    }
    return handle(url, init);
  };
  // supabase.com resolves unless the whole internet is down.
  const lookup = async () => { if (net.down === 'offline') throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); return { address: '1.2.3.4' }; };

  return { db, net, fetchImpl, lookup, addUser, url: URL_BASE, anonKey: ANON_KEY, serviceKey: SERVICE_KEY, password: PASSWORD, close: () => db.close() };
}

module.exports = { startFakeSupabase };
