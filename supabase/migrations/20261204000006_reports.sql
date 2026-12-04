-- Satr accounting · 6/7 · Reports: trial balance, account activity (income statement / balance
-- sheet), and the ledger of one account. Read-only, members only.
-- Ported from Footed (20261023000006 and the generic part of 20261024000014). Profit per order
-- and per product come in Phase 3, after the posting rules are approved.
-- Reversed entries and their reversals both count, so they net out.

-- One row per account with activity up to p_as_of (inclusive). Reversed entries and
-- their reversals both count, so they net out. Balance is in the account's normal
-- direction (positive = normal). Raises if total debits <> total credits.
create function public.report_trial_balance(p_org uuid, p_as_of date)
returns table (
  account_id uuid,
  code text,
  name_ar text,
  name_en text,
  type text,
  normal_balance text,
  total_debit numeric(19, 4),
  total_credit numeric(19, 4),
  balance numeric(19, 4)
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_debit numeric;
  v_credit numeric;
begin
  perform private.assert_can_read(p_org);

  select coalesce(sum(l.debit), 0), coalesce(sum(l.credit), 0)
    into v_debit, v_credit
  from public.journal_lines l
  join public.journal_entries e on e.id = l.entry_id
  where l.org_id = p_org and e.entry_date <= p_as_of;

  if v_debit <> v_credit then
    raise exception 'trial balance does not balance: debit % <> credit %', v_debit, v_credit
      using errcode = 'XX000';
  end if;

  return query
  select a.id, a.code, a.name_ar, a.name_en, a.type, a.normal_balance,
         sum(l.debit)::numeric(19, 4),
         sum(l.credit)::numeric(19, 4),
         (case when a.normal_balance = 'debit' then sum(l.debit) - sum(l.credit)
               else sum(l.credit) - sum(l.debit) end)::numeric(19, 4)
  from public.journal_lines l
  join public.journal_entries e on e.id = l.entry_id
  join public.accounts a on a.id = l.account_id
  where l.org_id = p_org and e.entry_date <= p_as_of
  group by a.id, a.code, a.name_ar, a.name_en, a.type, a.normal_balance
  order by a.code;
end;
$$;

revoke all on function public.report_trial_balance(uuid, date) from public, anon;
grant execute on function public.report_trial_balance(uuid, date) to authenticated, service_role;

create function private.account_key(p_org uuid, p_account uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select min(m.key) from public.account_mappings m where m.org_id = p_org and m.account_id = p_account;
$$;

revoke all on function private.account_key(uuid, uuid) from public;

create function private.assert_report_range(p_from date, p_to date)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_to is null then
    raise exception 'report end date is required' using errcode = '22004';
  end if;
  if p_from is not null and p_from > p_to then
    raise exception 'report start date % is after end date %', p_from, p_to using errcode = '22023';
  end if;
end;
$$;

revoke all on function private.assert_report_range(date, date) from public;

-- Per account: balance before p_from (opening), activity in [p_from, p_to], balance at p_to
-- (closing). Balances are in the account's normal direction. p_from null = from the start.
-- Feeds the income statement (activity) and the balance sheet (closing).
create function public.report_account_activity(p_org uuid, p_from date, p_to date)
returns table (
  account_id uuid,
  code text,
  key text,
  name_ar text,
  name_en text,
  type text,
  normal_balance text,
  opening numeric(19, 4),
  debit numeric(19, 4),
  credit numeric(19, 4),
  closing numeric(19, 4)
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);

  return query
  with sums as (
    select l.account_id,
           coalesce(sum(l.debit) filter (where e.entry_date < p_from), 0) as od,
           coalesce(sum(l.credit) filter (where e.entry_date < p_from), 0) as oc,
           coalesce(sum(l.debit) filter (where p_from is null or e.entry_date >= p_from), 0) as pd,
           coalesce(sum(l.credit) filter (where p_from is null or e.entry_date >= p_from), 0) as pc
    from public.journal_lines l
    join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
    where l.org_id = p_org and e.entry_date <= p_to
    group by l.account_id
  )
  select a.id, a.code, private.account_key(p_org, a.id), a.name_ar, a.name_en, a.type,
         a.normal_balance,
         (case when a.normal_balance = 'debit' then s.od - s.oc else s.oc - s.od end)::numeric(19, 4),
         s.pd::numeric(19, 4),
         s.pc::numeric(19, 4),
         (case when a.normal_balance = 'debit' then (s.od + s.pd) - (s.oc + s.pc)
               else (s.oc + s.pc) - (s.od + s.pd) end)::numeric(19, 4)
  from sums s
  join public.accounts a on a.org_id = p_org and a.id = s.account_id
  order by a.code;
end;
$$;

-- Every line on one account in [p_from, p_to] with the running balance (normal direction,
-- including everything before p_from). Newest last; capped at p_limit lines.
create function public.report_ledger(
  p_org uuid,
  p_account uuid,
  p_from date,
  p_to date,
  p_limit int default 1000
)
returns table (
  entry_id uuid,
  entry_no bigint,
  entry_date date,
  description text,
  source_type text,
  order_ref text,
  debit numeric(19, 4),
  credit numeric(19, 4),
  balance numeric(19, 4)
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_normal text;
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);
  select a.normal_balance into v_normal from public.accounts a where a.org_id = p_org and a.id = p_account;
  if v_normal is null then
    raise exception 'account not found' using errcode = 'P0002';
  end if;

  return query
  with lines as (
    select e.id, e.entry_no, e.entry_date, coalesce(nullif(l.description, ''), e.description) as description,
           e.source_type, l.order_ref, l.debit, l.credit,
           sum(case when v_normal = 'debit' then l.debit - l.credit else l.credit - l.debit end)
             over (order by e.entry_date, e.entry_no, l.line_no rows unbounded preceding) as running
    from public.journal_lines l
    join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
    where l.org_id = p_org and l.account_id = p_account and e.entry_date <= p_to
  )
  select x.id, x.entry_no, x.entry_date, x.description, x.source_type, x.order_ref,
         x.debit, x.credit, x.running::numeric(19, 4)
  from lines x
  where p_from is null or x.entry_date >= p_from
  order by x.entry_date, x.entry_no
  limit greatest(1, least(coalesce(p_limit, 1000), 5000));
end;
$$;

revoke all on function public.report_account_activity(uuid, date, date) from public, anon;
revoke all on function public.report_ledger(uuid, uuid, date, date, int) from public, anon;
grant execute on function public.report_account_activity(uuid, date, date) to authenticated, service_role;
grant execute on function public.report_ledger(uuid, uuid, date, date, int) to authenticated, service_role;
