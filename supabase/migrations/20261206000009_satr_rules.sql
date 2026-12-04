-- Satr accounting · 9 · What the approved posting rules need (docs/ACCOUNTING_RULES.md).
--   1. Four new accounts (§1): 1121 Vodafone Cash, 4400 forfeited deposits, 5150 inventory count
--      differences, 6500 rent. New shops get them with the default chart; existing shops now.
--      Two default names follow the rules document (2300, 1140).
--   2. Partners and suppliers: each gets its own accounts (capital 31xx + drawings 33xx;
--      supplier 21xx), created together with the row by create_partner / create_supplier.
--   3. Product costs (cost per variant when Shopify's Cost field is empty) and recurring expenses.
--   4. order_ledger: what the ledger already holds for a set of orders (keys, deposit balance),
--      so the app posts each order event once.
--   5. Reports: monthly activity, cash flow by source, profit per product, ads vs sales per day.

-- ─── 1. New accounts ─────────────────────────────────────────────────────────

create function private.seed_satr_accounts(p_org uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with chart (code, key, type, normal_balance, name_ar, name_en) as (
    values
      ('1121', 'vodafone_cash',        'asset',   'debit',  'فودافون كاش',        'Vodafone Cash'),
      ('4400', 'forfeited_deposits',   'revenue', 'credit', 'عرابين مُصادرة',     'Forfeited deposits'),
      ('5150', 'inventory_adjustment', 'expense', 'debit',  'فروق جرد المخزون',   'Inventory count differences'),
      ('6500', 'rent',                 'expense', 'debit',  'إيجار',              'Rent')
  ),
  missing as (
    select c.* from chart c
    where not exists (select 1 from public.account_mappings m where m.org_id = p_org and m.key = c.key)
  ),
  inserted as (
    insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance, is_system)
    select p_org,
           -- A shop that already made its own account with this code gets the next free one.
           (select min(x.code) from (
              select (m.code::int + g)::text as code from generate_series(0, 50) g
              where not exists (select 1 from public.accounts a where a.org_id = p_org and a.code = (m.code::int + g)::text)
            ) x),
           m.name_ar, m.name_en, m.type, m.normal_balance, true
    from missing m
    returning id, name_en
  )
  insert into public.account_mappings (org_id, key, account_id)
  select p_org, m.key, i.id from missing m join inserted i on i.name_en = m.name_en;

  update public.accounts set name_ar = 'عرابين ومدفوعات مقدمة', name_en = 'Customer deposits and prepayments'
   where org_id = p_org and code = '2300' and name_ar = 'دفعات مقدمة من العملاء';
  update public.accounts set name_ar = 'تحت التحصيل - بلاك هورس', name_en = 'Courier COD receivable (Black Horse)'
   where org_id = p_org and code = '1140' and name_ar = 'تحت التحصيل - شركات الشحن';
end;
$$;

create function private.organizations_after_insert_satr()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.seed_satr_accounts(new.id);
  return new;
end;
$$;

-- Fires after organizations_seed_chart (triggers run in name order).
create trigger organizations_seed_satr
  after insert on public.organizations
  for each row execute function private.organizations_after_insert_satr();

do $$
declare r record;
begin
  for r in select id from public.organizations loop
    perform private.seed_satr_accounts(r.id);
  end loop;
end;
$$;

-- ─── 2. Partners and suppliers ───────────────────────────────────────────────

create table public.partners (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 120),
  share numeric(7, 4) not null default 0 check (share >= 0 and share <= 100),
  capital_account_id uuid not null,
  drawings_account_id uuid not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  foreign key (org_id, capital_account_id) references public.accounts (org_id, id),
  foreign key (org_id, drawings_account_id) references public.accounts (org_id, id)
);

create table public.suppliers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 120),
  account_id uuid not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  foreign key (org_id, account_id) references public.accounts (org_id, id)
);

-- Next free code in [p_from, p_to], e.g. 3101–3199.
create function private.next_account_code(p_org uuid, p_from int, p_to int)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select min(g)::text from generate_series(p_from, p_to) g
  where not exists (select 1 from public.accounts a where a.org_id = p_org and a.code = g::text);
$$;

create function public.create_partner(p_org uuid, p_name text, p_share numeric default 0)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
  v_cap uuid;
  v_draw uuid;
  v_cap_code text;
  v_draw_code text;
  v_id uuid;
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);
  if v_name = '' then raise exception 'partner name is required' using errcode = '22023'; end if;
  v_cap_code := private.next_account_code(p_org, 3101, 3199);
  v_draw_code := private.next_account_code(p_org, 3301, 3399);
  if v_cap_code is null or v_draw_code is null then
    raise exception 'no free account code for another partner' using errcode = '22023';
  end if;
  insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance)
  values (p_org, v_cap_code, 'رأس مال - ' || v_name, 'Capital - ' || v_name, 'equity', 'credit')
  returning id into v_cap;
  insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance)
  values (p_org, v_draw_code, 'مسحوبات - ' || v_name, 'Drawings - ' || v_name, 'equity', 'debit')
  returning id into v_draw;
  insert into public.partners (org_id, name, share, capital_account_id, drawings_account_id)
  values (p_org, v_name, coalesce(p_share, 0), v_cap, v_draw)
  returning id into v_id;
  return v_id;
end;
$$;

create function public.create_supplier(p_org uuid, p_name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
  v_code text;
  v_acc uuid;
  v_id uuid;
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);
  if v_name = '' then raise exception 'supplier name is required' using errcode = '22023'; end if;
  v_code := private.next_account_code(p_org, 2101, 2119);
  if v_code is null then v_code := private.next_account_code(p_org, 2130, 2199); end if;
  if v_code is null then raise exception 'no free account code for another supplier' using errcode = '22023'; end if;
  insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance)
  values (p_org, v_code, 'مورد - ' || v_name, 'Supplier - ' || v_name, 'liability', 'credit')
  returning id into v_acc;
  insert into public.suppliers (org_id, name, account_id) values (p_org, v_name, v_acc) returning id into v_id;
  return v_id;
end;
$$;

-- Restore only: link a partner / supplier to accounts the restore already created with their
-- original codes (create_partner / create_supplier would pick the next free codes instead).
create function public.link_partner(p_org uuid, p_name text, p_share numeric, p_capital_account uuid, p_drawings_account uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
  v_id uuid;
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);
  if v_name = '' then raise exception 'partner name is required' using errcode = '22023'; end if;
  if not exists (select 1 from public.accounts where org_id = p_org and id = p_capital_account and type = 'equity' and normal_balance = 'credit')
     or not exists (select 1 from public.accounts where org_id = p_org and id = p_drawings_account and type = 'equity' and normal_balance = 'debit') then
    raise exception 'partner accounts must be an equity credit (capital) and an equity debit (drawings) account of this shop' using errcode = '22023';
  end if;
  if exists (select 1 from public.partners where org_id = p_org
             and (capital_account_id in (p_capital_account, p_drawings_account) or drawings_account_id in (p_capital_account, p_drawings_account))) then
    raise exception 'these accounts already belong to a partner' using errcode = '23505';
  end if;
  insert into public.partners (org_id, name, share, capital_account_id, drawings_account_id)
  values (p_org, v_name, coalesce(p_share, 0), p_capital_account, p_drawings_account)
  returning id into v_id;
  return v_id;
end;
$$;

create function public.link_supplier(p_org uuid, p_name text, p_account uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
  v_id uuid;
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);
  if v_name = '' then raise exception 'supplier name is required' using errcode = '22023'; end if;
  if not exists (select 1 from public.accounts where org_id = p_org and id = p_account and type = 'liability' and not is_system) then
    raise exception 'a supplier account must be a non-system liability account of this shop' using errcode = '22023';
  end if;
  if exists (select 1 from public.suppliers where org_id = p_org and account_id = p_account) then
    raise exception 'this account already belongs to a supplier' using errcode = '23505';
  end if;
  insert into public.suppliers (org_id, name, account_id) values (p_org, v_name, p_account) returning id into v_id;
  return v_id;
end;
$$;

-- ─── 3. Product costs and recurring expenses ─────────────────────────────────

create table public.product_costs (
  org_id uuid not null references public.organizations (id) on delete cascade,
  variant_ref text not null check (length(variant_ref) between 1 and 100),
  title text not null default '' check (length(title) <= 300),
  cost numeric(19, 4) not null check (cost >= 0),
  updated_at timestamptz not null default now(),
  primary key (org_id, variant_ref)
);

create table public.recurring_expenses (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 120),
  category text not null check (category in ('ads', 'materials', 'tailoring', 'packaging', 'shipping', 'salaries', 'rent', 'other')),
  amount numeric(19, 4) not null check (amount > 0),
  -- A wallet key, 'card_payable', or a supplier account id (text).
  paid_from text not null check (length(paid_from) between 3 and 60),
  day_of_month int not null default 1 check (day_of_month between 1 and 28),
  start_month date not null check (extract(day from start_month) = 1),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ─── RLS ─────────────────────────────────────────────────────────────────────

alter table public.partners enable row level security;
alter table public.suppliers enable row level security;
alter table public.product_costs enable row level security;
alter table public.recurring_expenses enable row level security;

create policy partners_select on public.partners for select to authenticated using (private.is_member(org_id));
create policy partners_update on public.partners for update to authenticated
  using (private.has_role(org_id, array['owner', 'accountant'])) with check (private.has_role(org_id, array['owner', 'accountant']));
create policy suppliers_select on public.suppliers for select to authenticated using (private.is_member(org_id));
create policy suppliers_update on public.suppliers for update to authenticated
  using (private.has_role(org_id, array['owner', 'accountant'])) with check (private.has_role(org_id, array['owner', 'accountant']));

create policy product_costs_select on public.product_costs for select to authenticated using (private.is_member(org_id));
create policy product_costs_insert on public.product_costs for insert to authenticated
  with check (private.has_role(org_id, array['owner', 'accountant']));
create policy product_costs_update on public.product_costs for update to authenticated
  using (private.has_role(org_id, array['owner', 'accountant'])) with check (private.has_role(org_id, array['owner', 'accountant']));
create policy product_costs_delete on public.product_costs for delete to authenticated
  using (private.has_role(org_id, array['owner', 'accountant']));

create policy recurring_select on public.recurring_expenses for select to authenticated using (private.is_member(org_id));
create policy recurring_insert on public.recurring_expenses for insert to authenticated
  with check (private.has_role(org_id, array['owner', 'accountant']));
create policy recurring_update on public.recurring_expenses for update to authenticated
  using (private.has_role(org_id, array['owner', 'accountant'])) with check (private.has_role(org_id, array['owner', 'accountant']));
create policy recurring_delete on public.recurring_expenses for delete to authenticated
  using (private.has_role(org_id, array['owner', 'accountant']));

revoke all on public.partners, public.suppliers, public.product_costs, public.recurring_expenses from anon;
revoke insert, update, delete, truncate on public.partners, public.suppliers from authenticated;
grant select on public.partners, public.suppliers to authenticated;
grant update (name, share, is_active) on public.partners to authenticated;
grant update (name, is_active) on public.suppliers to authenticated;
revoke truncate on public.product_costs, public.recurring_expenses from authenticated;
grant select, insert, update, delete on public.product_costs, public.recurring_expenses to authenticated;

-- ─── 4. order_ledger ─────────────────────────────────────────────────────────
-- Every line carrying one of these order refs, with its entry's key, status and type, and the
-- account's mapping key (null for accounts without one). Reversals come along (same order_ref).

create function public.order_ledger(p_org uuid, p_refs text[])
returns table (
  entry_id uuid,
  idempotency_key text,
  status text,
  source_type text,
  entry_date date,
  account_key text,
  debit numeric(19, 4),
  credit numeric(19, 4),
  order_ref text,
  product_ref text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.assert_can_read(p_org);
  if coalesce(array_length(p_refs, 1), 0) > 500 then
    raise exception 'at most 500 orders at a time' using errcode = '22023';
  end if;
  return query
  select e.id, e.idempotency_key, e.status, e.source_type, e.entry_date,
         (select m.key from public.account_mappings m where m.org_id = p_org and m.account_id = l.account_id),
         l.debit, l.credit, l.order_ref, l.product_ref
  from public.journal_lines l
  join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
  where l.org_id = p_org and l.order_ref = any (p_refs)
  order by e.entry_no, l.line_no;
end;
$$;

-- ─── 5. Reports ──────────────────────────────────────────────────────────────

-- Debit/credit per account per month in [p_from, p_to] (P&L by month).
create function public.report_monthly_activity(p_org uuid, p_from date, p_to date)
returns table (month date, account_id uuid, code text, key text, name_ar text, name_en text, type text,
               normal_balance text, debit numeric(19, 4), credit numeric(19, 4))
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);
  return query
  select date_trunc('month', e.entry_date)::date, a.id, a.code, private.account_key(p_org, a.id), a.name_ar, a.name_en,
         a.type, a.normal_balance, sum(l.debit)::numeric(19, 4), sum(l.credit)::numeric(19, 4)
  from public.journal_lines l
  join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
  join public.accounts a on a.org_id = l.org_id and a.id = l.account_id
  where l.org_id = p_org and (p_from is null or e.entry_date >= p_from) and e.entry_date <= p_to
  group by 1, a.id
  order by 1, a.code;
end;
$$;

-- Money in and out of the wallets (cash, Vodafone Cash, bank) per month and source type.
create function public.report_cash_flow(p_org uuid, p_from date, p_to date)
returns table (month date, wallet text, source_type text, inflow numeric(19, 4), outflow numeric(19, 4))
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);
  return query
  select date_trunc('month', e.entry_date)::date, m.key,
         -- A reversal counts under the type of the entry it reverses.
         coalesce(o.source_type, e.source_type),
         sum(l.debit)::numeric(19, 4), sum(l.credit)::numeric(19, 4)
  from public.journal_lines l
  join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
  left join public.journal_entries o on o.org_id = e.org_id and o.id = e.reverses_entry_id
  join public.account_mappings m on m.org_id = l.org_id and m.account_id = l.account_id
  where l.org_id = p_org and m.key in ('cash', 'vodafone_cash', 'bank')
    and (p_from is null or e.entry_date >= p_from) and e.entry_date <= p_to
  group by 1, 2, 3
  order by 1, 2, 3;
end;
$$;

-- Sales and cost per product (variant) in [p_from, p_to], from the lines' product_ref.
create function public.report_product_profit(p_org uuid, p_from date, p_to date)
returns table (product_ref text, sales numeric(19, 4), cogs numeric(19, 4))
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);
  return query
  select l.product_ref,
         coalesce(sum(l.credit - l.debit) filter (where m.key = 'sales_revenue'), 0)::numeric(19, 4),
         coalesce(sum(l.debit - l.credit) filter (where m.key = 'cogs'), 0)::numeric(19, 4)
  from public.journal_lines l
  join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
  join public.account_mappings m on m.org_id = l.org_id and m.account_id = l.account_id
  where l.org_id = p_org and l.product_ref is not null and m.key in ('sales_revenue', 'cogs')
    and (p_from is null or e.entry_date >= p_from) and e.entry_date <= p_to
  group by l.product_ref
  order by 2 desc;
end;
$$;

-- Per day: Meta ad spend, sales recognized (at delivery) and the number of delivered orders.
create function public.report_ads_vs_sales(p_org uuid, p_from date, p_to date)
returns table (day date, ads numeric(19, 4), sales numeric(19, 4), orders bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);
  return query
  select e.entry_date,
         coalesce(sum(l.debit - l.credit) filter (where m.key = 'ads_meta'), 0)::numeric(19, 4),
         coalesce(sum(l.credit - l.debit) filter (where m.key = 'sales_revenue'), 0)::numeric(19, 4),
         count(distinct l.order_ref) filter (where m.key = 'sales_revenue' and l.credit > 0 and e.source_type = 'order_delivered')
  from public.journal_lines l
  join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
  join public.account_mappings m on m.org_id = l.org_id and m.account_id = l.account_id
  where l.org_id = p_org and m.key in ('ads_meta', 'sales_revenue')
    and (p_from is null or e.entry_date >= p_from) and e.entry_date <= p_to
  group by e.entry_date
  order by e.entry_date;
end;
$$;

-- ─── Privileges ──────────────────────────────────────────────────────────────

revoke all on function private.seed_satr_accounts(uuid) from public, anon, authenticated;
revoke all on function private.organizations_after_insert_satr() from public, anon, authenticated;
revoke all on function private.next_account_code(uuid, int, int) from public, anon, authenticated;

revoke all on function public.create_partner(uuid, text, numeric) from public, anon;
revoke all on function public.create_supplier(uuid, text) from public, anon;
revoke all on function public.link_partner(uuid, text, numeric, uuid, uuid) from public, anon;
revoke all on function public.link_supplier(uuid, text, uuid) from public, anon;
revoke all on function public.order_ledger(uuid, text[]) from public, anon;
revoke all on function public.report_monthly_activity(uuid, date, date) from public, anon;
revoke all on function public.report_cash_flow(uuid, date, date) from public, anon;
revoke all on function public.report_product_profit(uuid, date, date) from public, anon;
revoke all on function public.report_ads_vs_sales(uuid, date, date) from public, anon;
grant execute on function public.create_partner(uuid, text, numeric) to authenticated, service_role;
grant execute on function public.create_supplier(uuid, text) to authenticated, service_role;
grant execute on function public.link_partner(uuid, text, numeric, uuid, uuid) to authenticated, service_role;
grant execute on function public.link_supplier(uuid, text, uuid) to authenticated, service_role;
grant execute on function public.order_ledger(uuid, text[]) to authenticated, service_role;
grant execute on function public.report_monthly_activity(uuid, date, date) to authenticated, service_role;
grant execute on function public.report_cash_flow(uuid, date, date) to authenticated, service_role;
grant execute on function public.report_product_profit(uuid, date, date) to authenticated, service_role;
grant execute on function public.report_ads_vs_sales(uuid, date, date) to authenticated, service_role;
