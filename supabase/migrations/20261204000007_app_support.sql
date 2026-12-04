-- Satr accounting · 7/7 · Small helpers the desktop app needs.
--
-- app_ping(): the keep-awake call. A free Supabase project pauses after about a week with no
-- requests; the app calls this on start and once a day. It also returns the schema version, so
-- the app can say clearly when the database is older than the app expects. Readable without
-- signing in, and returns nothing about any shop.

create function public.app_ping()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object('ok', true, 'schema', 7, 'at', now());
$$;

revoke all on function public.app_ping() from public;
grant execute on function public.app_ping() to anon, authenticated, service_role;
