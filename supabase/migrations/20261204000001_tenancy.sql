-- Satr accounting · 1/7 · Tenancy: the shop (organization), its members, and who is calling.
-- Ported from Footed (supabase/migrations/20261023000001_tenancy.sql + books_start_date from 000009).
-- Satr has no server and never holds the service-role key: the desktop app signs in as a
-- Supabase user, so the first user creates the shop with public.create_organization().

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated, service_role;

-- ─── Helpers ─────────────────────────────────────────────────────────────────

create function private.is_valid_timezone(tz text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from pg_catalog.pg_timezone_names where name = tz);
$$;

-- Who is calling? Works inside SECURITY DEFINER functions (current_user is the owner there,
-- but the session role and JWT claims survive).
--   'system' — service role or a direct admin connection (migrations, the dashboard)
--   'user'   — a signed-in Supabase user (the Satr app)
--   'anon'   — anything else
create function private.caller_kind()
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when coalesce(pg_catalog.current_setting('role', true), 'none') = 'service_role'
      or coalesce(auth.role(), '') = 'service_role'
      then 'system'
    when coalesce(pg_catalog.current_setting('role', true), 'none') in ('none', 'postgres')
      and coalesce(auth.role(), '') = ''
      and session_user in ('postgres', 'supabase_admin')
      then 'system'
    when auth.uid() is not null
      then 'user'
    else 'anon'
  end;
$$;

-- ─── Tables ──────────────────────────────────────────────────────────────────

create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  country char(2) not null default 'EG' check (country ~ '^[A-Z]{2}$'),
  base_currency char(3) not null default 'EGP' check (base_currency ~ '^[A-Z]{3}$'),
  timezone text not null default 'Africa/Cairo' check (private.is_valid_timezone(timezone)),
  fiscal_year_start_month smallint not null default 1
    check (fiscal_year_start_month between 1 and 12),
  -- Nothing can be posted before this date (set once, locked when the first entry exists).
  books_start_date date,
  vat_enabled boolean not null default false,
  created_at timestamptz not null default now()
);

comment on table public.organizations is
  'The shop. Every business table hangs off org_id.';

create table public.memberships (
  org_id uuid not null references public.organizations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'accountant', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);

create index memberships_user_id_idx on public.memberships (user_id);

-- ─── Membership helpers (SECURITY DEFINER so policies don't recurse into memberships' RLS) ─

create function private.has_role(p_org uuid, p_roles text[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.memberships m
    where m.org_id = p_org
      and m.user_id = auth.uid()
      and m.role = any (p_roles)
  );
$$;

create function private.is_member(p_org uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.has_role(p_org, array['owner', 'accountant', 'viewer']);
$$;

-- Raise unless the caller is the system or a member with one of p_roles.
create function private.assert_can_write(p_org uuid, p_roles text[])
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_kind text := private.caller_kind();
begin
  if p_org is null then
    raise exception 'organization is required' using errcode = '22004';
  end if;
  if v_kind = 'system' then
    return;
  end if;
  if v_kind = 'user' and private.has_role(p_org, p_roles) then
    return;
  end if;
  raise exception 'permission denied for organization %', p_org using errcode = '42501';
end;
$$;

create function private.assert_can_read(p_org uuid)
returns void
language sql
stable
security definer
set search_path = ''
as $$
  select private.assert_can_write(p_org, array['owner', 'accountant', 'viewer']);
$$;

-- ─── create_organization: the first signed-in user creates the shop and owns it ─

create function public.create_organization(p_name text, p_timezone text default 'Africa/Cairo')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_org uuid;
begin
  if private.caller_kind() <> 'user' then
    raise exception 'sign in first' using errcode = '42501';
  end if;
  -- One shop per user: return the existing one instead of creating a second.
  select org_id into v_org from public.memberships where user_id = v_user order by created_at limit 1;
  if v_org is not null then
    return v_org;
  end if;

  insert into public.organizations (name, timezone)
  values (p_name, coalesce(nullif(p_timezone, ''), 'Africa/Cairo'))
  returning id into v_org;
  insert into public.memberships (org_id, user_id, role) values (v_org, v_user, 'owner');
  return v_org;
end;
$$;

revoke all on all functions in schema private from public;
grant execute on function private.is_member(uuid) to anon, authenticated, service_role;
grant execute on function private.has_role(uuid, text[]) to anon, authenticated, service_role;
grant execute on function private.is_valid_timezone(text) to anon, authenticated, service_role;
grant execute on function private.caller_kind() to anon, authenticated, service_role;
revoke all on function public.create_organization(text, text) from public, anon;
grant execute on function public.create_organization(text, text) to authenticated;

-- ─── RLS ─────────────────────────────────────────────────────────────────────

alter table public.organizations enable row level security;
alter table public.memberships enable row level security;

create policy organizations_select on public.organizations
  for select to authenticated
  using (private.is_member(id));

create policy organizations_update on public.organizations
  for update to authenticated
  using (private.has_role(id, array['owner']))
  with check (private.has_role(id, array['owner']));

create policy memberships_select on public.memberships
  for select to authenticated
  using (private.is_member(org_id));

-- Organizations and memberships are only created through create_organization().
revoke all on public.organizations, public.memberships from anon;
revoke insert, update, delete, truncate on public.organizations from authenticated;
revoke insert, update, delete, truncate on public.memberships from authenticated;
-- Owners may rename the shop and change its time zone; currency and books start date are
-- changed through functions that check the ledger first.
grant update (name, timezone, fiscal_year_start_month) on public.organizations to authenticated;
