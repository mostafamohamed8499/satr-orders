-- Satr accounting · 2/7 · Chart of accounts and mapping keys.
-- Ported unchanged from Footed (20261023000002_chart_of_accounts.sql).
-- The default chart is Footed's (footed/docs/ACCOUNTING_RULES.md §1). Phase 3 changes it, if
-- needed, in a new migration after docs/ACCOUNTING_RULES.md is approved.

create table public.accounts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  code text not null check (code ~ '^[0-9A-Za-z][0-9A-Za-z.\-]{0,19}$'),
  name_ar text not null check (length(trim(name_ar)) > 0),
  name_en text not null check (length(trim(name_en)) > 0),
  type text not null check (type in ('asset', 'liability', 'equity', 'revenue', 'expense')),
  -- Contra accounts (sales discounts/returns, drawings) flip the usual direction.
  normal_balance text not null check (normal_balance in ('debit', 'credit')),
  parent_id uuid,
  is_system boolean not null default false,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (org_id, code),
  unique (org_id, id),
  foreign key (org_id, parent_id) references public.accounts (org_id, id),
  check (parent_id is null or parent_id <> id)
);

create index accounts_parent_idx on public.accounts (org_id, parent_id) where parent_id is not null;

create table public.account_mappings (
  org_id uuid not null references public.organizations (id) on delete cascade,
  key text not null check (key ~ '^[a-z][a-z0-9_]*$'),
  account_id uuid not null,
  primary key (org_id, key),
  foreign key (org_id, account_id) references public.accounts (org_id, id)
);

create index account_mappings_account_idx on public.account_mappings (org_id, account_id);

-- ─── Integrity ───────────────────────────────────────────────────────────────

create function private.accounts_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_parent public.accounts;
  v_cursor uuid;
  v_depth int := 0;
begin
  if tg_op = 'DELETE' then
    if old.is_system then
      raise exception 'system account % cannot be deleted', old.code using errcode = '42501';
    end if;
    return old;
  end if;

  if tg_op = 'UPDATE' and old.is_system then
    if new.type <> old.type or new.normal_balance <> old.normal_balance
       or new.is_system <> old.is_system then
      raise exception 'system account %: type, normal balance and system flag are fixed', old.code
        using errcode = '42501';
    end if;
  end if;

  if tg_op = 'UPDATE' and old.is_active and not new.is_active
     and exists (select 1 from public.account_mappings m
                 where m.org_id = new.org_id and m.account_id = new.id) then
    raise exception 'account % is mapped to a posting key; remap it before deactivating', new.code
      using errcode = '23514';
  end if;

  if new.parent_id is not null then
    select * into v_parent from public.accounts where id = new.parent_id;
    if v_parent.type <> new.type then
      raise exception 'account % must have the same type as its parent %', new.code, v_parent.code
        using errcode = '23514';
    end if;
    -- No cycles.
    v_cursor := new.parent_id;
    while v_cursor is not null loop
      if v_cursor = new.id then
        raise exception 'account hierarchy cycle at %', new.code using errcode = '23514';
      end if;
      v_depth := v_depth + 1;
      if v_depth > 20 then
        raise exception 'account hierarchy too deep' using errcode = '23514';
      end if;
      select parent_id into v_cursor from public.accounts where id = v_cursor;
    end loop;
  end if;

  return new;
end;
$$;

create trigger accounts_guard
  before insert or update or delete on public.accounts
  for each row execute function private.accounts_guard();

create function private.account_mappings_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_old_type text;
  v_new public.accounts;
begin
  select * into v_new from public.accounts where id = new.account_id;
  if not v_new.is_active then
    raise exception 'mapping % must point to an active account', new.key using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' then
    select type into v_old_type from public.accounts where id = old.account_id;
    if v_new.type <> v_old_type then
      raise exception 'mapping % must stay on a % account (got %)', new.key, v_old_type, v_new.type
        using errcode = '23514';
    end if;
    if new.key <> old.key or new.org_id <> old.org_id then
      raise exception 'mapping key and organization are fixed' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

create trigger account_mappings_guard
  before insert or update on public.account_mappings
  for each row execute function private.account_mappings_guard();

-- ─── Default chart (Footed's ACCOUNTING_RULES.md §1) ──────────────────────────

create function private.seed_default_chart(p_org uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with chart (code, key, type, normal_balance, name_ar, name_en) as (
    values
      ('1110', 'cash',                'asset',     'debit',  'الخزينة',                        'Cash'),
      ('1120', 'bank',                'asset',     'debit',  'البنك',                          'Bank'),
      ('1130', 'gateway_clearing',    'asset',     'debit',  'تحت التحصيل - بوابات الدفع',      'Payment gateway clearing'),
      ('1140', 'courier_receivable',  'asset',     'debit',  'تحت التحصيل - شركات الشحن',       'Courier COD receivable'),
      ('1150', 'accounts_receivable', 'asset',     'debit',  'العملاء',                        'Accounts receivable'),
      ('1200', 'inventory',           'asset',     'debit',  'المخزون',                        'Inventory'),
      ('1300', 'vat_input',           'asset',     'debit',  'ضريبة القيمة المضافة - مدخلات',  'VAT input'),
      ('2100', 'accounts_payable',    'liability', 'credit', 'الموردين',                       'Accounts payable'),
      ('2120', 'card_payable',        'liability', 'credit', 'بطاقة ائتمان',                   'Credit card payable'),
      ('2200', 'vat_output',          'liability', 'credit', 'ضريبة القيمة المضافة - مخرجات',  'VAT output'),
      ('2300', 'customer_deposits',   'liability', 'credit', 'دفعات مقدمة من العملاء',         'Customer deposits'),
      ('3100', 'owner_capital',       'equity',    'credit', 'رأس المال',                      'Owner''s capital'),
      ('3200', 'retained_earnings',   'equity',    'credit', 'أرباح محتجزة',                   'Retained earnings'),
      ('3300', 'owner_drawings',      'equity',    'debit',  'مسحوبات شخصية',                  'Owner''s drawings'),
      ('3900', 'opening_balance',     'equity',    'credit', 'أرصدة افتتاحية',                 'Opening balance equity'),
      ('4100', 'sales_revenue',       'revenue',   'credit', 'المبيعات',                       'Sales'),
      ('4110', 'shipping_income',     'revenue',   'credit', 'إيراد الشحن',                    'Shipping income'),
      ('4200', 'sales_discounts',     'revenue',   'debit',  'خصم المبيعات',                   'Sales discounts'),
      ('4300', 'sales_returns',       'revenue',   'debit',  'مردودات المبيعات',               'Sales returns'),
      ('5100', 'cogs',                'expense',   'debit',  'تكلفة البضاعة المباعة',          'Cost of goods sold'),
      ('5200', 'shipping_costs',      'expense',   'debit',  'مصاريف الشحن',                   'Shipping costs'),
      ('5210', 'cod_fees',            'expense',   'debit',  'رسوم التحصيل',                   'COD fees'),
      ('5300', 'payment_fees',        'expense',   'debit',  'رسوم بوابات الدفع',              'Payment processing fees'),
      ('6100', 'ads_meta',            'expense',   'debit',  'إعلانات Meta',                   'Meta ads'),
      ('6110', 'ads_google',          'expense',   'debit',  'إعلانات Google',                 'Google ads'),
      ('6120', 'ads_tiktok',          'expense',   'debit',  'إعلانات TikTok',                 'TikTok ads'),
      ('6200', 'software',            'expense',   'debit',  'اشتراكات وبرامج',                'Software and subscriptions'),
      ('6300', 'salaries',            'expense',   'debit',  'مرتبات',                         'Salaries'),
      ('6400', 'packaging',           'expense',   'debit',  'تغليف',                          'Packaging'),
      ('6900', 'other_expenses',      'expense',   'debit',  'مصروفات أخرى',                   'Other expenses'),
      ('6950', 'rounding_diff',       'expense',   'debit',  'فروق تقريب',                     'Rounding differences')
  ),
  inserted as (
    insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance, is_system)
    select p_org, c.code, c.name_ar, c.name_en, c.type, c.normal_balance, true
    from chart c
    returning id, code
  )
  insert into public.account_mappings (org_id, key, account_id)
  select p_org, c.key, i.id
  from chart c
  join inserted i on i.code = c.code;
end;
$$;

revoke all on function private.seed_default_chart(uuid) from public;

create function private.organizations_after_insert_seed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.seed_default_chart(new.id);
  return new;
end;
$$;

create trigger organizations_seed_chart
  after insert on public.organizations
  for each row execute function private.organizations_after_insert_seed();

-- ─── RLS & privileges ────────────────────────────────────────────────────────

alter table public.accounts enable row level security;
alter table public.account_mappings enable row level security;

create policy accounts_select on public.accounts
  for select to authenticated using (private.is_member(org_id));
create policy accounts_insert on public.accounts
  for insert to authenticated
  with check (private.has_role(org_id, array['owner', 'accountant']));
create policy accounts_update on public.accounts
  for update to authenticated
  using (private.has_role(org_id, array['owner', 'accountant']))
  with check (private.has_role(org_id, array['owner', 'accountant']));
create policy accounts_delete on public.accounts
  for delete to authenticated
  using (private.has_role(org_id, array['owner', 'accountant']));

create policy account_mappings_select on public.account_mappings
  for select to authenticated using (private.is_member(org_id));
create policy account_mappings_update on public.account_mappings
  for update to authenticated
  using (private.has_role(org_id, array['owner', 'accountant']))
  with check (private.has_role(org_id, array['owner', 'accountant']));

revoke all on public.accounts, public.account_mappings from anon;
revoke insert, update, truncate on public.accounts from authenticated;
grant insert (org_id, code, name_ar, name_en, type, normal_balance, parent_id, is_active)
  on public.accounts to authenticated;
grant update (code, name_ar, name_en, type, normal_balance, parent_id, is_active)
  on public.accounts to authenticated;
revoke insert, update, delete, truncate on public.account_mappings from authenticated;
grant update (account_id) on public.account_mappings to authenticated;
