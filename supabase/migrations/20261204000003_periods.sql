-- Satr accounting · 3/7 · Monthly fiscal periods, close/reopen, and the per-org ledger lock.
-- Ported from Footed (20261023000003_periods.sql). (update_books_settings, from Footed's 000009,
-- lives in 4/7 because it reads journal_entries.)
--
-- Periods close in order, so the latest closed month is a watermark:
-- every date on or before it is closed, whether or not that month has a row.

-- One row per org. Locking it (FOR UPDATE) serializes everything that changes
-- the ledger for that org, and it holds the gapless entry counter.
create table public.org_counters (
  org_id uuid primary key references public.organizations (id) on delete cascade,
  next_entry_no bigint not null default 1 check (next_entry_no > 0)
);

create function private.organizations_after_insert_counter()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.org_counters (org_id) values (new.id);
  return new;
end;
$$;

create trigger organizations_create_counter
  after insert on public.organizations
  for each row execute function private.organizations_after_insert_counter();

create function private.lock_org_ledger(p_org uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1 from public.org_counters where org_id = p_org for update;
  if not found then
    raise exception 'organization % not found', p_org using errcode = 'P0002';
  end if;
end;
$$;

create table public.fiscal_periods (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  start_date date not null check (start_date = date_trunc('month', start_date)::date),
  end_date date generated always as ((start_date + interval '1 month' - interval '1 day')::date) stored,
  status text not null default 'open' check (status in ('open', 'closed')),
  closed_by uuid,
  closed_at timestamptz,
  unique (org_id, start_date),
  check ((status = 'closed') = (closed_at is not null))
);

create table public.fiscal_period_events (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.organizations (id) on delete cascade,
  period_start date not null,
  action text not null check (action in ('close', 'reopen')),
  actor uuid,
  reason text,
  created_at timestamptz not null default now()
);

create index fiscal_period_events_org_idx on public.fiscal_period_events (org_id, created_at);

-- Last day of the latest closed month, or null.
create function private.closed_through(p_org uuid)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select max(end_date) from public.fiscal_periods where org_id = p_org and status = 'closed';
$$;

create function private.ensure_period(p_org uuid, p_date date)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.fiscal_periods (org_id, start_date)
  values (p_org, date_trunc('month', p_date)::date)
  on conflict (org_id, start_date) do nothing;
$$;

create function private.org_today(p_org uuid)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select (now() at time zone o.timezone)::date from public.organizations o where o.id = p_org;
$$;

-- ─── Public API ──────────────────────────────────────────────────────────────

create function public.close_period(p_org uuid, p_month date)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start date := date_trunc('month', p_month)::date;
  v_end date := (date_trunc('month', p_month) + interval '1 month' - interval '1 day')::date;
  v_open_earlier date;
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);
  perform private.lock_org_ledger(p_org);

  if v_end >= private.org_today(p_org) then
    raise exception 'cannot close % before the month has ended', to_char(v_start, 'YYYY-MM')
      using errcode = '22023';
  end if;

  select min(start_date) into v_open_earlier
  from public.fiscal_periods
  where org_id = p_org and status = 'open' and start_date < v_start;
  if v_open_earlier is not null then
    raise exception 'close % first', to_char(v_open_earlier, 'YYYY-MM') using errcode = '22023';
  end if;

  if v_end <= coalesce(private.closed_through(p_org), '-infinity'::date) then
    raise exception '% is already closed', to_char(v_start, 'YYYY-MM') using errcode = '22023';
  end if;

  perform private.ensure_period(p_org, v_start);
  update public.fiscal_periods
     set status = 'closed', closed_by = auth.uid(), closed_at = now()
   where org_id = p_org and start_date = v_start;

  insert into public.fiscal_period_events (org_id, period_start, action, actor)
  values (p_org, v_start, 'close', auth.uid());
end;
$$;

create function public.reopen_period(p_org uuid, p_month date, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_start date := date_trunc('month', p_month)::date;
  v_latest date;
begin
  perform private.assert_can_write(p_org, array['owner']);
  perform private.lock_org_ledger(p_org);

  if coalesce(trim(p_reason), '') = '' then
    raise exception 'a reason is required to reopen a period' using errcode = '22004';
  end if;

  select max(start_date) into v_latest
  from public.fiscal_periods where org_id = p_org and status = 'closed';
  if v_latest is null or v_latest <> v_start then
    raise exception 'only the latest closed month can be reopened (latest: %)',
      coalesce(to_char(v_latest, 'YYYY-MM'), 'none') using errcode = '22023';
  end if;

  update public.fiscal_periods
     set status = 'open', closed_by = null, closed_at = null
   where org_id = p_org and start_date = v_start;

  insert into public.fiscal_period_events (org_id, period_start, action, actor, reason)
  values (p_org, v_start, 'reopen', auth.uid(), p_reason);
end;
$$;

-- ─── RLS & privileges ────────────────────────────────────────────────────────

alter table public.org_counters enable row level security;
alter table public.fiscal_periods enable row level security;
alter table public.fiscal_period_events enable row level security;

create policy fiscal_periods_select on public.fiscal_periods
  for select to authenticated using (private.is_member(org_id));
create policy fiscal_period_events_select on public.fiscal_period_events
  for select to authenticated using (private.is_member(org_id));

revoke all on public.org_counters from anon, authenticated, service_role;
revoke insert, update, delete, truncate on public.fiscal_periods from anon, authenticated, service_role;
revoke insert, update, delete, truncate on public.fiscal_period_events from anon, authenticated, service_role;
revoke all on public.fiscal_periods, public.fiscal_period_events from anon;

revoke all on function private.closed_through(uuid) from public;
revoke all on function private.ensure_period(uuid, date) from public;
revoke all on function private.lock_org_ledger(uuid) from public;
revoke all on function private.org_today(uuid) from public;
revoke all on function public.close_period(uuid, date) from public, anon;
revoke all on function public.reopen_period(uuid, date, text) from public, anon;
grant execute on function public.close_period(uuid, date) to authenticated, service_role;
grant execute on function public.reopen_period(uuid, date, text) to authenticated, service_role;
