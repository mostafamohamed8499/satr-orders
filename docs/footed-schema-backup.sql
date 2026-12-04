-- Footed schema backup (public + private), taken before the Satr Orders rebuild.
-- Project: footed-prod (jxuvjkqhlcxdzcjaufmy). Every table had 0 rows; no auth users; no storage buckets.
-- Applied migrations at the time: 17 (20261023000001 .. 20261024000017; integration_secrets was not applied).
-- Generated from the Postgres catalogs (pg_get_functiondef, pg_get_constraintdef, pg_get_triggerdef,
-- pg_get_indexdef, pg_policies) because the Supabase CLI needs the database password, which must not be
-- shared in chat. The Footed repo's supabase/migrations/ is the original source.
-- Schema only. Not meant to be re-run as-is.

create schema if not exists private;

create table public.account_mappings (
  org_id uuid not null,
  key text not null,
  account_id uuid not null
);

create table public.accounts (
  id uuid default gen_random_uuid() not null,
  org_id uuid not null,
  code text not null,
  name_ar text not null,
  name_en text not null,
  type text not null,
  normal_balance text not null,
  parent_id uuid,
  is_system boolean default false not null,
  is_active boolean default true not null,
  created_at timestamp with time zone default now() not null
);

create table public.compliance_requests (
  id bigint generated always as identity not null,
  provider text default 'shopify'::text not null,
  external_account_id text not null,
  topic text not null,
  details jsonb default '{}'::jsonb not null,
  received_at timestamp with time zone default now() not null,
  completed_at timestamp with time zone
);

create table public.fiscal_period_events (
  id bigint generated always as identity not null,
  org_id uuid not null,
  period_start date not null,
  action text not null,
  actor uuid,
  reason text,
  created_at timestamp with time zone default now() not null
);

create table public.fiscal_periods (
  id uuid default gen_random_uuid() not null,
  org_id uuid not null,
  start_date date not null,
  end_date date generated always as ((((start_date + '1 mon'::interval) - '1 day'::interval))::date) stored,
  status text default 'open'::text not null,
  closed_by uuid,
  closed_at timestamp with time zone
);

create table public.inbox_events (
  id bigint generated always as identity not null,
  org_id uuid not null,
  provider text not null,
  topic text not null,
  external_id text not null,
  payload jsonb not null,
  status text default 'pending'::text not null,
  attempts integer default 0 not null,
  last_error text,
  received_at timestamp with time zone default now() not null,
  processed_at timestamp with time zone
);

create table public.integrations (
  id uuid default gen_random_uuid() not null,
  org_id uuid not null,
  provider text not null,
  external_account_id text not null,
  status text default 'active'::text not null,
  settings jsonb default '{}'::jsonb not null,
  secret_id uuid,
  installed_at timestamp with time zone default now() not null,
  uninstalled_at timestamp with time zone
);

create table public.journal_entries (
  id uuid default gen_random_uuid() not null,
  org_id uuid not null,
  entry_no bigint not null,
  entry_date date not null,
  description text default ''::text not null,
  source_type text not null,
  source_ref text,
  idempotency_key text,
  status text default 'posted'::text not null,
  reverses_entry_id uuid,
  created_by uuid,
  posted_at timestamp with time zone default now() not null
);

create table public.journal_lines (
  id uuid default gen_random_uuid() not null,
  entry_id uuid not null,
  org_id uuid not null,
  line_no smallint not null,
  account_id uuid not null,
  debit numeric(19,4) default 0 not null,
  credit numeric(19,4) default 0 not null,
  description text,
  contact_id uuid,
  order_ref text,
  product_ref text,
  channel text
);

create table public.memberships (
  org_id uuid not null,
  user_id uuid not null,
  role text not null,
  created_at timestamp with time zone default now() not null
);

create table public.org_counters (
  org_id uuid not null,
  next_entry_no bigint default 1 not null
);

create table public.organizations (
  id uuid default gen_random_uuid() not null,
  name text not null,
  country character(2) not null,
  base_currency character(3) not null,
  timezone text default 'UTC'::text not null,
  fiscal_year_start_month smallint default 1 not null,
  revenue_recognition text default 'on_fulfillment'::text not null,
  vat_enabled boolean default false not null,
  created_at timestamp with time zone default now() not null,
  books_start_date date,
  onboarded_at timestamp with time zone,
  ads_payment_key text default 'card_payable'::text not null
);

create table public.review_items (
  id uuid default gen_random_uuid() not null,
  org_id uuid not null,
  kind text not null,
  ref text,
  details jsonb default '{}'::jsonb not null,
  status text default 'open'::text not null,
  created_at timestamp with time zone default now() not null,
  resolved_by uuid,
  resolved_at timestamp with time zone
);

create table private.shopify_sessions (
  id text not null,
  shop text not null,
  state text default ''::text not null,
  is_online boolean default false not null,
  scope text,
  expires timestamp with time zone,
  online_access_info jsonb,
  token_secret_id uuid not null,
  updated_at timestamp with time zone default now() not null
);

alter table public.account_mappings add constraint account_mappings_key_check CHECK ((key ~ '^[a-z][a-z0-9_]*$'::text));

alter table public.account_mappings add constraint account_mappings_pkey PRIMARY KEY (org_id, key);

alter table public.accounts add constraint accounts_check CHECK (((parent_id IS NULL) OR (parent_id <> id)));

alter table public.accounts add constraint accounts_code_check CHECK ((code ~ '^[0-9A-Za-z][0-9A-Za-z.\-]{0,19}$'::text));

alter table public.accounts add constraint accounts_name_ar_check CHECK ((length(TRIM(BOTH FROM name_ar)) > 0));

alter table public.accounts add constraint accounts_name_en_check CHECK ((length(TRIM(BOTH FROM name_en)) > 0));

alter table public.accounts add constraint accounts_normal_balance_check CHECK ((normal_balance = ANY (ARRAY['debit'::text, 'credit'::text])));

alter table public.accounts add constraint accounts_org_id_code_key UNIQUE (org_id, code);

alter table public.accounts add constraint accounts_org_id_id_key UNIQUE (org_id, id);

alter table public.accounts add constraint accounts_pkey PRIMARY KEY (id);

alter table public.accounts add constraint accounts_type_check CHECK ((type = ANY (ARRAY['asset'::text, 'liability'::text, 'equity'::text, 'revenue'::text, 'expense'::text])));

alter table public.compliance_requests add constraint compliance_requests_pkey PRIMARY KEY (id);

alter table public.compliance_requests add constraint compliance_requests_topic_check CHECK ((topic = ANY (ARRAY['customers/data_request'::text, 'customers/redact'::text, 'shop/redact'::text])));

alter table public.fiscal_period_events add constraint fiscal_period_events_action_check CHECK ((action = ANY (ARRAY['close'::text, 'reopen'::text])));

alter table public.fiscal_period_events add constraint fiscal_period_events_pkey PRIMARY KEY (id);

alter table public.fiscal_periods add constraint fiscal_periods_check CHECK (((status = 'closed'::text) = (closed_at IS NOT NULL)));

alter table public.fiscal_periods add constraint fiscal_periods_org_id_start_date_key UNIQUE (org_id, start_date);

alter table public.fiscal_periods add constraint fiscal_periods_pkey PRIMARY KEY (id);

alter table public.fiscal_periods add constraint fiscal_periods_start_date_check CHECK ((start_date = (date_trunc('month'::text, (start_date)::timestamp with time zone))::date));

alter table public.fiscal_periods add constraint fiscal_periods_status_check CHECK ((status = ANY (ARRAY['open'::text, 'closed'::text])));

alter table public.inbox_events add constraint inbox_events_pkey PRIMARY KEY (id);

alter table public.inbox_events add constraint inbox_events_provider_topic_external_id_key UNIQUE (provider, topic, external_id);

alter table public.inbox_events add constraint inbox_events_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processed'::text, 'failed'::text, 'needs_review'::text])));

alter table public.integrations add constraint integrations_external_account_id_check CHECK (((length(external_account_id) >= 1) AND (length(external_account_id) <= 255)));

alter table public.integrations add constraint integrations_pkey PRIMARY KEY (id);

alter table public.integrations add constraint integrations_provider_check CHECK ((provider ~ '^[a-z][a-z0-9_]*$'::text));

alter table public.integrations add constraint integrations_provider_external_account_id_key UNIQUE (provider, external_account_id);

alter table public.integrations add constraint integrations_settings_check CHECK ((jsonb_typeof(settings) = 'object'::text));

alter table public.integrations add constraint integrations_status_check CHECK ((status = ANY (ARRAY['active'::text, 'disconnected'::text])));

alter table public.journal_entries add constraint journal_entries_check CHECK (((source_type = 'reversal'::text) = (reverses_entry_id IS NOT NULL)));

alter table public.journal_entries add constraint journal_entries_check1 CHECK (((source_type <> 'reversal'::text) OR (status = 'posted'::text)));

alter table public.journal_entries add constraint journal_entries_description_check CHECK ((length(description) <= 500));

alter table public.journal_entries add constraint journal_entries_entry_no_check CHECK ((entry_no > 0));

alter table public.journal_entries add constraint journal_entries_idempotency_key_check CHECK (((idempotency_key IS NULL) OR ((length(idempotency_key) >= 3) AND (length(idempotency_key) <= 300))));

alter table public.journal_entries add constraint journal_entries_org_id_entry_no_key UNIQUE (org_id, entry_no);

alter table public.journal_entries add constraint journal_entries_org_id_id_key UNIQUE (org_id, id);

alter table public.journal_entries add constraint journal_entries_org_id_idempotency_key_key UNIQUE (org_id, idempotency_key);

alter table public.journal_entries add constraint journal_entries_pkey PRIMARY KEY (id);

alter table public.journal_entries add constraint journal_entries_reverses_entry_id_key UNIQUE (reverses_entry_id);

alter table public.journal_entries add constraint journal_entries_source_type_check CHECK ((source_type = ANY (ARRAY['manual'::text, 'opening_balance'::text, 'shopify_order'::text, 'shopify_fulfillment'::text, 'shopify_refund'::text, 'shopify_payout'::text, 'courier_settlement'::text, 'ad_spend'::text, 'cost_adjustment'::text, 'reversal'::text])));

alter table public.journal_entries add constraint journal_entries_status_check CHECK ((status = ANY (ARRAY['posted'::text, 'reversed'::text])));

alter table public.journal_entries add constraint trg_entry_balanced TRIGGER DEFERRABLE INITIALLY DEFERRED;

alter table public.journal_lines add constraint journal_lines_check CHECK ((((debit > (0)::numeric) AND (credit = (0)::numeric)) OR ((credit > (0)::numeric) AND (debit = (0)::numeric))));

alter table public.journal_lines add constraint journal_lines_credit_check CHECK ((credit >= (0)::numeric));

alter table public.journal_lines add constraint journal_lines_debit_check CHECK ((debit >= (0)::numeric));

alter table public.journal_lines add constraint journal_lines_description_check CHECK (((description IS NULL) OR (length(description) <= 500)));

alter table public.journal_lines add constraint journal_lines_entry_id_line_no_key UNIQUE (entry_id, line_no);

alter table public.journal_lines add constraint journal_lines_line_no_check CHECK ((line_no > 0));

alter table public.journal_lines add constraint journal_lines_pkey PRIMARY KEY (id);

alter table public.journal_lines add constraint trg_lines_balanced TRIGGER DEFERRABLE INITIALLY DEFERRED;

alter table public.memberships add constraint memberships_pkey PRIMARY KEY (org_id, user_id);

alter table public.memberships add constraint memberships_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'accountant'::text, 'viewer'::text])));

alter table public.org_counters add constraint org_counters_next_entry_no_check CHECK ((next_entry_no > 0));

alter table public.org_counters add constraint org_counters_pkey PRIMARY KEY (org_id);

alter table public.organizations add constraint organizations_ads_payment_key_check CHECK ((ads_payment_key = ANY (ARRAY['card_payable'::text, 'bank'::text])));

alter table public.organizations add constraint organizations_base_currency_check CHECK ((base_currency ~ '^[A-Z]{3}$'::text));

alter table public.organizations add constraint organizations_country_check CHECK ((country ~ '^[A-Z]{2}$'::text));

alter table public.organizations add constraint organizations_fiscal_year_start_month_check CHECK (((fiscal_year_start_month >= 1) AND (fiscal_year_start_month <= 12)));

alter table public.organizations add constraint organizations_name_check CHECK ((length(TRIM(BOTH FROM name)) > 0));

alter table public.organizations add constraint organizations_pkey PRIMARY KEY (id);

alter table public.organizations add constraint organizations_revenue_recognition_check CHECK ((revenue_recognition = ANY (ARRAY['on_fulfillment'::text, 'on_delivery'::text])));

alter table public.organizations add constraint organizations_timezone_check CHECK (private.is_valid_timezone(timezone));

alter table public.review_items add constraint review_items_kind_check CHECK ((kind = ANY (ARRAY['missing_cost'::text, 'cod_mismatch'::text, 'unmapped_event'::text, 'rounding_over_limit'::text, 'currency_changed'::text])));

alter table public.review_items add constraint review_items_pkey PRIMARY KEY (id);

alter table public.review_items add constraint review_items_status_check CHECK ((status = ANY (ARRAY['open'::text, 'resolved'::text])));

alter table private.shopify_sessions add constraint shopify_sessions_pkey PRIMARY KEY (id);

alter table public.account_mappings add constraint account_mappings_org_id_account_id_fkey FOREIGN KEY (org_id, account_id) REFERENCES accounts(org_id, id);

alter table public.account_mappings add constraint account_mappings_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.accounts add constraint accounts_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.accounts add constraint accounts_org_id_parent_id_fkey FOREIGN KEY (org_id, parent_id) REFERENCES accounts(org_id, id);

alter table public.fiscal_period_events add constraint fiscal_period_events_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.fiscal_periods add constraint fiscal_periods_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.inbox_events add constraint inbox_events_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.integrations add constraint integrations_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.journal_entries add constraint journal_entries_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE RESTRICT;

alter table public.journal_entries add constraint journal_entries_org_id_reverses_entry_id_fkey FOREIGN KEY (org_id, reverses_entry_id) REFERENCES journal_entries(org_id, id);

alter table public.journal_lines add constraint journal_lines_org_id_account_id_fkey FOREIGN KEY (org_id, account_id) REFERENCES accounts(org_id, id);

alter table public.journal_lines add constraint journal_lines_org_id_entry_id_fkey FOREIGN KEY (org_id, entry_id) REFERENCES journal_entries(org_id, id);

alter table public.memberships add constraint memberships_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.memberships add constraint memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

alter table public.org_counters add constraint org_counters_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

alter table public.review_items add constraint review_items_org_id_fkey FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

CREATE INDEX account_mappings_account_idx ON public.account_mappings USING btree (org_id, account_id);

CREATE INDEX accounts_parent_idx ON public.accounts USING btree (org_id, parent_id) WHERE (parent_id IS NOT NULL);

CREATE INDEX fiscal_period_events_org_idx ON public.fiscal_period_events USING btree (org_id, created_at);

CREATE INDEX inbox_events_order_id_idx ON public.inbox_events USING btree (org_id, ((payload ->> 'id'::text))) WHERE (topic ~~ 'orders/%'::text);

CREATE INDEX inbox_events_order_name_idx ON public.inbox_events USING btree (org_id, ltrim((payload ->> 'name'::text), '#'::text)) WHERE (topic ~~ 'orders/%'::text);

CREATE INDEX inbox_events_org_idx ON public.inbox_events USING btree (org_id, received_at);

CREATE INDEX inbox_events_queue_idx ON public.inbox_events USING btree (status, received_at) WHERE (status = ANY (ARRAY['pending'::text, 'failed'::text]));

CREATE INDEX integrations_org_idx ON public.integrations USING btree (org_id);

CREATE UNIQUE INDEX journal_entries_one_opening_balance ON public.journal_entries USING btree (org_id) WHERE ((source_type = 'opening_balance'::text) AND (status = 'posted'::text));

CREATE INDEX journal_entries_org_date_idx ON public.journal_entries USING btree (org_id, entry_date);

CREATE INDEX journal_entries_org_reverses_idx ON public.journal_entries USING btree (org_id, reverses_entry_id) WHERE (reverses_entry_id IS NOT NULL);

CREATE INDEX journal_lines_entry_idx ON public.journal_lines USING btree (entry_id);

CREATE INDEX journal_lines_order_idx ON public.journal_lines USING btree (org_id, order_ref) WHERE (order_ref IS NOT NULL);

CREATE INDEX journal_lines_org_account_idx ON public.journal_lines USING btree (org_id, account_id);

CREATE INDEX journal_lines_org_entry_idx ON public.journal_lines USING btree (org_id, entry_id);

CREATE INDEX journal_lines_product_idx ON public.journal_lines USING btree (org_id, product_ref) WHERE (product_ref IS NOT NULL);

CREATE INDEX memberships_user_id_idx ON public.memberships USING btree (user_id);

CREATE UNIQUE INDEX review_items_one_open ON public.review_items USING btree (org_id, kind, ref) WHERE (status = 'open'::text);

CREATE INDEX review_items_open_idx ON public.review_items USING btree (org_id, created_at) WHERE (status = 'open'::text);

CREATE INDEX shopify_sessions_shop_idx ON private.shopify_sessions USING btree (shop);

CREATE OR REPLACE FUNCTION private.account_key(p_org uuid, p_account uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select min(m.key) from public.account_mappings m where m.org_id = p_org and m.account_id = p_account;
$function$
;

CREATE OR REPLACE FUNCTION private.account_mappings_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION private.accounts_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_parent public.accounts;
  v_cursor uuid;
  v_depth int := 0;
begin
  if tg_op = 'DELETE' then
    if old.is_system
       and coalesce(pg_catalog.current_setting('footed.purge_org', true), '') <> old.org_id::text then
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
$function$
;

CREATE OR REPLACE FUNCTION private.accounts_ledger_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if new.parent_id is not null
     and (tg_op = 'INSERT' or new.parent_id is distinct from old.parent_id)
     and exists (select 1 from public.journal_lines l where l.account_id = new.parent_id) then
    raise exception 'account % has postings and cannot become a group account', new.parent_id
      using errcode = '23514';
  end if;
  if tg_op = 'UPDATE'
     and (new.type <> old.type or new.normal_balance <> old.normal_balance)
     and exists (select 1 from public.journal_lines l where l.account_id = new.id) then
    raise exception 'account % has postings; its type and normal balance are fixed', new.code
      using errcode = '23514';
  end if;
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.add_review_item(p_org uuid, p_kind text, p_ref text, p_details jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_id uuid;
begin
  perform private.assert_no_pii(coalesce(p_details, '{}'::jsonb));
  insert into public.review_items (org_id, kind, ref, details)
  values (p_org, p_kind, p_ref, coalesce(p_details, '{}'::jsonb))
  on conflict (org_id, kind, ref) where status = 'open' do nothing
  returning id into v_id;
  return v_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.assert_balanced(p_lines jsonb)
 RETURNS void
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  v_count int;
  v_debit numeric;
  v_credit numeric;
begin
  select count(*), coalesce(sum((l ->> 'debit')::numeric), 0), coalesce(sum((l ->> 'credit')::numeric), 0)
    into v_count, v_debit, v_credit
  from jsonb_array_elements(p_lines) l;
  if v_count < 2 then
    raise exception 'an entry needs at least 2 lines (got %)', v_count using errcode = '22023';
  end if;
  if v_debit <> v_credit then
    raise exception 'entry is not balanced: debit % <> credit %', v_debit, v_credit using errcode = '22023';
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.assert_can_read(p_org uuid)
 RETURNS void
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select private.assert_can_write(p_org, array['owner', 'accountant', 'viewer']);
$function$
;

CREATE OR REPLACE FUNCTION private.assert_can_write(p_org uuid, p_roles text[])
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION private.assert_no_pii(p_doc jsonb)
 RETURNS void
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
declare
  v_keys text[] := private.pii_keys(p_doc);
begin
  if cardinality(v_keys) > 0 then
    raise exception 'payload contains personal data keys: %', array_to_string(v_keys, ', ')
      using errcode = '22023';
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.assert_report_range(p_from date, p_to date)
 RETURNS void
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
begin
  if p_to is null then
    raise exception 'report end date is required' using errcode = '22004';
  end if;
  if p_from is not null and p_from > p_to then
    raise exception 'report start date % is after end date %', p_from, p_to using errcode = '22023';
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.block_ledger_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if tg_op = 'DELETE'
     and coalesce(pg_catalog.current_setting('footed.purge_org', true), '') = old.org_id::text then
    return old;
  end if;
  if tg_table_name = 'journal_entries' and tg_op = 'UPDATE' then
    if old.status = 'posted' and new.status = 'reversed'
       and (to_jsonb(new) - 'status') = (to_jsonb(old) - 'status') then
      return new;  -- the only allowed change, made by reverse_journal_entry
    end if;
  end if;
  raise exception 'posted ledger rows are immutable (% on %); post a reversal instead', tg_op, tg_table_name
    using errcode = '42501';
end;
$function$
;

CREATE OR REPLACE FUNCTION private.caller_kind()
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION private.check_entry_balanced()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_entry_id uuid;
  v_lines int;
  v_debit numeric;
  v_credit numeric;
begin
  if tg_table_name = 'journal_entries' then
    v_entry_id := new.id;
  else
    v_entry_id := new.entry_id;
  end if;

  select count(*), coalesce(sum(debit), 0), coalesce(sum(credit), 0)
    into v_lines, v_debit, v_credit
  from public.journal_lines where entry_id = v_entry_id;

  if v_lines < 2 then
    raise exception 'journal entry % needs at least 2 lines (has %)', v_entry_id, v_lines
      using errcode = '23514';
  end if;
  if v_debit <> v_credit then
    raise exception 'journal entry % is not balanced: debit % <> credit %', v_entry_id, v_debit, v_credit
      using errcode = '23514';
  end if;
  return null;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.check_open_period()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_closed_through date := private.closed_through(new.org_id);
  v_start date;
begin
  if v_closed_through is not null and new.entry_date <= v_closed_through then
    raise exception 'period % is closed (books closed through %)',
      to_char(new.entry_date, 'YYYY-MM'), v_closed_through using errcode = '22023';
  end if;
  select books_start_date into v_start from public.organizations where id = new.org_id;
  if v_start is not null and new.entry_date < v_start then
    raise exception 'entry date % is before the books start date %', new.entry_date, v_start
      using errcode = '22023';
  end if;
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.check_postable_account()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_account public.accounts;
begin
  select * into v_account from public.accounts where id = new.account_id;
  if not v_account.is_active then
    raise exception 'account % is inactive', v_account.code using errcode = '23514';
  end if;
  if exists (select 1 from public.accounts c where c.org_id = new.org_id and c.parent_id = new.account_id) then
    raise exception 'account % is a group account; post to one of its sub-accounts', v_account.code
      using errcode = '23514';
  end if;
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.close_period(p_org uuid, p_month date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION private.closed_through(p_org uuid)
 RETURNS date
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select max(end_date) from public.fiscal_periods where org_id = p_org and status = 'closed';
$function$
;

CREATE OR REPLACE FUNCTION public.complete_compliance_request(p_id bigint)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  update public.compliance_requests set completed_at = now() where id = p_id and completed_at is null;
$function$
;

CREATE OR REPLACE FUNCTION public.complete_onboarding(p_org uuid, p_start_date date, p_vat_enabled boolean, p_revenue_recognition text, p_opening_lines jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_entry uuid;
begin
  perform private.assert_can_write(p_org, array['owner']);
  perform private.lock_org_ledger(p_org);

  if exists (select 1 from public.organizations where id = p_org and onboarded_at is not null) then
    raise exception 'onboarding is already complete' using errcode = '22023';
  end if;
  if p_start_date is null then
    raise exception 'books start date is required' using errcode = '22004';
  end if;
  if p_start_date > private.org_today(p_org) then
    raise exception 'books start date cannot be in the future' using errcode = '22023';
  end if;
  if exists (select 1 from public.journal_entries where org_id = p_org) then
    raise exception 'books already have entries' using errcode = '22023';
  end if;

  update public.organizations
     set books_start_date = p_start_date,
         vat_enabled = coalesce(p_vat_enabled, false),
         revenue_recognition = coalesce(p_revenue_recognition, revenue_recognition)
   where id = p_org;

  if p_opening_lines is not null and jsonb_array_length(p_opening_lines) > 0 then
    v_entry := public.post_opening_balances(p_org, p_start_date, p_opening_lines);
  end if;

  update public.organizations set onboarded_at = now() where id = p_org;
  return v_entry;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.courier_order_balances(p_org uuid, p_refs text[])
 RETURNS TABLE(ref text, order_ref text, order_name text, owed numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.assert_can_read(p_org);
  if coalesce(array_length(p_refs, 1), 0) > 5000 then
    raise exception 'too many order references (max 5000)' using errcode = '22023';
  end if;

  return query
  with wanted as (
    select distinct ltrim(trim(r), '#') as ref from unnest(p_refs) r where trim(r) <> ''
  ),
  found as (
    -- Newest snapshot per order name (a name belongs to one order per shop).
    select distinct on (w.ref) w.ref, ie.payload ->> 'id' as order_ref, ie.payload ->> 'name' as order_name
    from wanted w
    join public.inbox_events ie
      on ie.org_id = p_org and ie.topic like 'orders/%'
     and ltrim(ie.payload ->> 'name', '#') = w.ref
    order by w.ref, ie.id desc
  )
  select f.ref, f.order_ref, f.order_name,
         coalesce((
           select sum(l.debit - l.credit)
           from public.journal_lines l
           where l.org_id = p_org and l.order_ref = f.order_ref
             and l.account_id = (select m.account_id from public.account_mappings m
                                  where m.org_id = p_org and m.key = 'courier_receivable')
         ), 0)::numeric(19, 4)
  from found f
  order by f.ref;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.enqueue_event(p_provider text, p_topic text, p_external_id text, p_external_account_id text, p_payload jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org uuid;
  v_id bigint;
begin
  select org_id into v_org
  from public.integrations
  where provider = p_provider and external_account_id = p_external_account_id;
  if v_org is null then
    raise exception 'no % integration for %', p_provider, p_external_account_id using errcode = 'P0002';
  end if;
  if coalesce(p_external_id, '') = '' or coalesce(p_topic, '') = '' then
    raise exception 'topic and external_id are required' using errcode = '22004';
  end if;

  perform private.assert_no_pii(p_payload);

  insert into public.inbox_events (org_id, provider, topic, external_id, payload)
  values (v_org, p_provider, p_topic, p_external_id, p_payload)
  on conflict (provider, topic, external_id) do nothing
  returning id into v_id;

  return v_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.ensure_period(p_org uuid, p_date date)
 RETURNS void
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  insert into public.fiscal_periods (org_id, start_date)
  values (p_org, date_trunc('month', p_date)::date)
  on conflict (org_id, start_date) do nothing;
$function$
;

CREATE OR REPLACE FUNCTION private.has_role(p_org uuid, p_roles text[])
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (
    select 1
    from public.memberships m
    where m.org_id = p_org
      and m.user_id = auth.uid()
      and m.role = any (p_roles)
  );
$function$
;

CREATE OR REPLACE FUNCTION private.insert_entry(p_org uuid, p_entry_date date, p_description text, p_source_type text, p_source_ref text, p_idempotency_key text, p_reverses uuid, p_lines jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_entry_no bigint;
  v_id uuid;
begin
  if p_entry_date is null then
    raise exception 'entry_date is required' using errcode = '22004';
  end if;

  perform private.ensure_period(p_org, p_entry_date);

  update public.org_counters
     set next_entry_no = next_entry_no + 1
   where org_id = p_org
  returning next_entry_no - 1 into v_entry_no;

  insert into public.journal_entries
    (org_id, entry_no, entry_date, description, source_type, source_ref, idempotency_key,
     reverses_entry_id, created_by)
  values
    (p_org, v_entry_no, p_entry_date, coalesce(p_description, ''), p_source_type, p_source_ref,
     p_idempotency_key, p_reverses, auth.uid())
  returning id into v_id;

  perform pg_catalog.set_config('footed.posting_entry', v_id::text, true);

  insert into public.journal_lines
    (entry_id, org_id, line_no, account_id, debit, credit, description, order_ref, product_ref, channel)
  select v_id, p_org, t.ord, (t.l ->> 'account_id')::uuid, (t.l ->> 'debit')::numeric,
         (t.l ->> 'credit')::numeric, t.l ->> 'description', t.l ->> 'order_ref',
         t.l ->> 'product_ref', t.l ->> 'channel'
  from jsonb_array_elements(p_lines) with ordinality as t(l, ord);

  perform pg_catalog.set_config('footed.posting_entry', '', true);
  return v_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.is_member(p_org uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select private.has_role(p_org, array['owner', 'accountant', 'viewer']);
$function$
;

CREATE OR REPLACE FUNCTION private.is_valid_timezone(tz text)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  select exists (select 1 from pg_catalog.pg_timezone_names where name = tz);
$function$
;

CREATE OR REPLACE FUNCTION private.lines_same_transaction()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  if coalesce(pg_catalog.current_setting('footed.posting_entry', true), '') <> new.entry_id::text then
    raise exception 'lines can only be added when their entry is posted' using errcode = '42501';
  end if;
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.lock_org_ledger(p_org uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform 1 from public.org_counters where org_id = p_org for update;
  if not found then
    raise exception 'organization % not found', p_org using errcode = 'P0002';
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.log_compliance_request(p_shop text, p_topic text, p_details jsonb)
 RETURNS bigint
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_id bigint;
begin
  perform private.assert_no_pii(coalesce(p_details, '{}'::jsonb));
  insert into public.compliance_requests (external_account_id, topic, details)
  values (p_shop, p_topic, coalesce(p_details, '{}'::jsonb))
  returning id into v_id;
  return v_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.mark_inbox_events(p_org uuid, p_ids bigint[], p_status text, p_error text DEFAULT NULL::text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_count int;
begin
  if p_status not in ('processed', 'failed', 'needs_review') then
    raise exception 'invalid inbox status %', p_status using errcode = '22023';
  end if;
  update public.inbox_events
     set status = p_status,
         attempts = attempts + 1,
         last_error = case when p_status = 'processed' then null else left(p_error, 1000) end,
         processed_at = case when p_status = 'processed' then now() else processed_at end
   where org_id = p_org and id = any (p_ids);
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.mark_shopify_uninstalled(p_shop text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  update public.integrations
     set status = 'disconnected', uninstalled_at = now()
   where provider = 'shopify' and external_account_id = p_shop;
  perform public.shopify_session_delete(null, p_shop);
end;
$function$
;

CREATE OR REPLACE FUNCTION private.org_today(p_org uuid)
 RETURNS date
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select (now() at time zone o.timezone)::date from public.organizations o where o.id = p_org;
$function$
;

CREATE OR REPLACE FUNCTION private.organizations_after_insert_counter()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  insert into public.org_counters (org_id) values (new.id);
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.organizations_after_insert_seed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.seed_default_chart(new.id);
  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.pii_keys(p_doc jsonb)
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select coalesce(array_agg(k order by k), '{}')
  from unnest(array[
    'email', 'contact_email', 'phone', 'first_name', 'last_name', 'address1', 'address2',
    'zip', 'customer', 'billing_address', 'shipping_address', 'browser_ip', 'client_details',
    'latitude', 'longitude', 'note_attributes'
  ]) as k
  where jsonb_path_exists(p_doc, ('$.**.' || k)::jsonpath);
$function$
;

CREATE OR REPLACE FUNCTION public.post_journal_entry(p_org uuid, p_entry jsonb, p_lines jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_source_type text := coalesce(p_entry ->> 'source_type', 'manual');
  v_key text := nullif(p_entry ->> 'idempotency_key', '');
  v_existing uuid;
  v_lines jsonb;
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);

  if v_source_type in ('reversal', 'opening_balance') then
    raise exception 'use % for % entries',
      case v_source_type when 'reversal' then 'reverse_journal_entry' else 'post_opening_balances' end,
      v_source_type using errcode = '22023';
  end if;
  if private.caller_kind() = 'user' and v_source_type <> 'manual' then
    raise exception 'users can only post manual entries' using errcode = '42501';
  end if;

  perform private.lock_org_ledger(p_org);

  if v_key is not null then
    select id into v_existing from public.journal_entries where org_id = p_org and idempotency_key = v_key;
    if v_existing is not null then
      return v_existing;  -- already posted: no duplicate, no error (CLAUDE.md rule 7)
    end if;
  end if;

  v_lines := private.resolve_lines(p_org, p_lines);
  perform private.assert_balanced(v_lines);

  return private.insert_entry(
    p_org,
    (p_entry ->> 'entry_date')::date,
    p_entry ->> 'description',
    v_source_type,
    p_entry ->> 'source_ref',
    v_key,
    null,
    v_lines
  );
end;
$function$
;

CREATE OR REPLACE FUNCTION public.post_opening_balances(p_org uuid, p_date date, p_lines jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_lines jsonb;
  v_opening uuid;
  v_diff numeric;
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);
  perform private.lock_org_ledger(p_org);

  if exists (select 1 from public.journal_entries
             where org_id = p_org and source_type = 'opening_balance' and status = 'posted') then
    raise exception 'opening balances are already posted; reverse that entry first' using errcode = '22023';
  end if;

  select account_id into v_opening
  from public.account_mappings where org_id = p_org and key = 'opening_balance';

  v_lines := private.resolve_lines(p_org, p_lines);
  if jsonb_array_length(v_lines) = 0 then
    raise exception 'at least one opening balance is required' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_lines) l where (l ->> 'account_id')::uuid = v_opening) then
    raise exception 'do not post to the opening balance account directly; it takes the difference'
      using errcode = '22023';
  end if;

  select sum((l ->> 'debit')::numeric) - sum((l ->> 'credit')::numeric) into v_diff
  from jsonb_array_elements(v_lines) l;

  if v_diff <> 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object(
      'account_id', v_opening,
      'debit', greatest(-v_diff, 0),
      'credit', greatest(v_diff, 0),
      'description', 'Opening balance difference'
    ));
  end if;

  perform private.assert_balanced(v_lines);

  return private.insert_entry(p_org, p_date, 'Opening balances', 'opening_balance', null, null, null, v_lines);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.provision_shopify_shop(p_shop text, p_name text, p_currency text, p_country text, p_timezone text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org uuid;
begin
  if p_shop !~ '^[a-z0-9][a-z0-9\-]*\.myshopify\.com$' then
    raise exception 'invalid shop domain %', p_shop using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('shopify_provision:' || p_shop, 0));

  select org_id into v_org from public.integrations
  where provider = 'shopify' and external_account_id = p_shop;

  if v_org is not null then
    update public.integrations
       set status = 'active', uninstalled_at = null
     where provider = 'shopify' and external_account_id = p_shop;
    return v_org;
  end if;

  insert into public.organizations (name, country, base_currency, timezone)
  values (
    coalesce(nullif(trim(p_name), ''), p_shop),
    upper(coalesce(nullif(p_country, ''), 'EG')),
    upper(p_currency),
    case when private.is_valid_timezone(p_timezone) then p_timezone else 'UTC' end
  )
  returning id into v_org;

  insert into public.integrations (org_id, provider, external_account_id)
  values (v_org, 'shopify', p_shop);

  return v_org;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.purge_shopify_shop(p_shop text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org uuid := public.shopify_org_for_shop(p_shop);
begin
  perform public.shopify_session_delete(null, p_shop);
  if v_org is null then
    return null;  -- already purged or never installed: idempotent
  end if;

  perform private.lock_org_ledger(v_org);
  perform pg_catalog.set_config('footed.purge_org', v_org::text, true);

  delete from vault.secrets
   where id in (select secret_id from public.integrations where org_id = v_org and secret_id is not null);
  delete from public.journal_lines where org_id = v_org;
  delete from public.journal_entries where org_id = v_org;
  delete from public.organizations where id = v_org;  -- cascades to everything else

  perform pg_catalog.set_config('footed.purge_org', '', true);
  return v_org;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.reopen_period(p_org uuid, p_month date, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.report_account_activity(p_org uuid, p_from date, p_to date)
 RETURNS TABLE(account_id uuid, code text, key text, name_ar text, name_en text, type text, normal_balance text, opening numeric, debit numeric, credit numeric, closing numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.report_daily_summary(p_org uuid, p_from date, p_to date)
 RETURNS TABLE(day date, net_sales numeric, returns numeric, cogs numeric, ad_spend numeric, other_expenses numeric, net_profit numeric, orders_shipped integer, orders_returned integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);

  return query
  with x as (
    select e.entry_date, e.source_type, l.order_ref, a.type,
           private.account_key(p_org, a.id) as key, l.debit, l.credit
    from public.journal_lines l
    join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
    join public.accounts a on a.org_id = l.org_id and a.id = l.account_id
    where l.org_id = p_org and a.type in ('revenue', 'expense')
      and e.entry_date <= p_to and (p_from is null or e.entry_date >= p_from)
  ),
  g as (
    select x.entry_date,
           sum(case when x.type = 'revenue' then x.credit - x.debit else 0 end) as net_sales,
           sum(case when x.key = 'sales_returns' then x.debit - x.credit else 0 end) as returns,
           sum(case when x.key = 'cogs' then x.debit - x.credit else 0 end) as cogs,
           sum(case when x.key in ('ads_meta', 'ads_google', 'ads_tiktok')
                    then x.debit - x.credit else 0 end) as ad_spend,
           sum(case when x.type = 'expense'
                     and x.key is distinct from 'cogs'
                     and x.key not in ('ads_meta', 'ads_google', 'ads_tiktok')
                    then x.debit - x.credit
                    when x.type = 'expense' and x.key is null then x.debit - x.credit
                    else 0 end) as other_expenses,
           count(distinct x.order_ref) filter (where x.source_type = 'shopify_fulfillment'
                                                 and x.key = 'sales_revenue')::int as orders_shipped,
           count(distinct x.order_ref) filter (where x.key = 'sales_returns')::int as orders_returned
    from x
    group by x.entry_date
  )
  select g.entry_date, g.net_sales::numeric(19, 4), g.returns::numeric(19, 4),
         g.cogs::numeric(19, 4), g.ad_spend::numeric(19, 4), g.other_expenses::numeric(19, 4),
         (g.net_sales - g.cogs - g.ad_spend - g.other_expenses)::numeric(19, 4),
         g.orders_shipped, g.orders_returned
  from g
  order by g.entry_date;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.report_ledger(p_org uuid, p_account uuid, p_from date, p_to date, p_limit integer DEFAULT 1000)
 RETURNS TABLE(entry_id uuid, entry_no bigint, entry_date date, description text, source_type text, order_ref text, debit numeric, credit numeric, balance numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.report_order_profit(p_org uuid, p_from date, p_to date, p_limit integer DEFAULT 500)
 RETURNS TABLE(order_ref text, order_name text, first_date date, last_date date, net_sales numeric, returns numeric, cogs numeric, fees numeric, profit numeric, shipped_on date)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);

  return query
  with x as (
    select * from private.tagged_lines(p_org, p_from, p_to) t where t.order_ref is not null
  ),
  g as (
    select x.order_ref,
           min(x.entry_date) as first_date,
           max(x.entry_date) as last_date,
           sum(case when x.type = 'revenue' then x.credit - x.debit else 0 end) as net_sales,
           sum(case when x.key = 'sales_returns' then x.debit - x.credit else 0 end) as returns,
           sum(case when x.key = 'cogs' then x.debit - x.credit else 0 end) as cogs,
           sum(case when x.type = 'expense' and x.key is distinct from 'cogs'
                    then x.debit - x.credit else 0 end) as fees,
           min(x.entry_date) filter (where x.source_type = 'shopify_fulfillment'
                                       and x.key = 'sales_revenue') as shipped_on
    from x
    group by x.order_ref
  )
  select g.order_ref,
         (select ie.payload ->> 'name' from public.inbox_events ie
           where ie.org_id = p_org and ie.topic like 'orders/%' and ie.payload ->> 'id' = g.order_ref
           order by ie.id desc limit 1),
         g.first_date, g.last_date,
         g.net_sales::numeric(19, 4), g.returns::numeric(19, 4), g.cogs::numeric(19, 4),
         g.fees::numeric(19, 4), (g.net_sales - g.cogs - g.fees)::numeric(19, 4), g.shipped_on
  from g
  order by g.first_date desc, g.order_ref desc
  limit greatest(1, least(coalesce(p_limit, 500), 5000));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.report_product_profit(p_org uuid, p_from date, p_to date, p_limit integer DEFAULT 500)
 RETURNS TABLE(product_ref text, net_sales numeric, returns numeric, cogs numeric, gross_profit numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.assert_can_read(p_org);
  perform private.assert_report_range(p_from, p_to);

  return query
  with g as (
    select x.product_ref,
           sum(case when x.type = 'revenue' then x.credit - x.debit else 0 end) as net_sales,
           sum(case when x.key = 'sales_returns' then x.debit - x.credit else 0 end) as returns,
           sum(case when x.key = 'cogs' then x.debit - x.credit else 0 end) as cogs
    from private.tagged_lines(p_org, p_from, p_to) x
    where x.product_ref is not null
    group by x.product_ref
  )
  select g.product_ref, g.net_sales::numeric(19, 4), g.returns::numeric(19, 4),
         g.cogs::numeric(19, 4), (g.net_sales - g.cogs)::numeric(19, 4)
  from g
  order by g.net_sales - g.cogs desc, g.product_ref
  limit greatest(1, least(coalesce(p_limit, 500), 5000));
end;
$function$
;

CREATE OR REPLACE FUNCTION public.report_trial_balance(p_org uuid, p_as_of date)
 RETURNS TABLE(account_id uuid, code text, name_ar text, name_en text, type text, normal_balance text, total_debit numeric, total_credit numeric, balance numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.requeue_review_events(p_org uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_count int;
begin
  update public.inbox_events
     set status = 'pending', attempts = 0, last_error = null
   where org_id = p_org and status = 'needs_review';
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.resolve_lines(p_org uuid, p_lines jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_line jsonb;
  v_idx int := 0;
  v_account_id uuid;
  v_debit numeric;
  v_credit numeric;
  v_out jsonb := '[]'::jsonb;
begin
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'lines must be a JSON array' using errcode = '22023';
  end if;

  for v_line in select value from jsonb_array_elements(p_lines) loop
    v_idx := v_idx + 1;
    if jsonb_typeof(v_line) <> 'object' then
      raise exception 'line %: must be an object', v_idx using errcode = '22023';
    end if;

    if (v_line ? 'account_id') = (v_line ? 'account_key') then
      raise exception 'line %: give exactly one of account_id or account_key', v_idx using errcode = '22023';
    end if;

    if v_line ? 'account_key' then
      select m.account_id into v_account_id
      from public.account_mappings m
      where m.org_id = p_org and m.key = v_line ->> 'account_key';
      if v_account_id is null then
        raise exception 'line %: unknown account key "%"', v_idx, v_line ->> 'account_key'
          using errcode = '22023';
      end if;
    else
      select a.id into v_account_id
      from public.accounts a
      where a.org_id = p_org and a.id = (v_line ->> 'account_id')::uuid;
      if v_account_id is null then
        raise exception 'line %: account % not found in this organization', v_idx, v_line ->> 'account_id'
          using errcode = '22023';
      end if;
    end if;

    v_debit := coalesce(nullif(v_line ->> 'debit', ''), '0')::numeric;
    v_credit := coalesce(nullif(v_line ->> 'credit', ''), '0')::numeric;

    if v_debit < 0 or v_credit < 0 then
      raise exception 'line %: amounts cannot be negative', v_idx using errcode = '22023';
    end if;
    if v_debit <> round(v_debit, 4) or v_credit <> round(v_credit, 4) then
      raise exception 'line %: amounts allow at most 4 decimal places', v_idx using errcode = '22023';
    end if;
    if (v_debit > 0) = (v_credit > 0) then
      raise exception 'line %: exactly one of debit or credit must be greater than zero', v_idx
        using errcode = '22023';
    end if;
    if greatest(v_debit, v_credit) >= 1e15 then
      raise exception 'line %: amount too large', v_idx using errcode = '22023';
    end if;

    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'account_id', v_account_id,
      'debit', v_debit,
      'credit', v_credit,
      'description', v_line ->> 'description',
      'order_ref', v_line ->> 'order_ref',
      'product_ref', v_line ->> 'product_ref',
      'channel', v_line ->> 'channel'
    ));
  end loop;

  return v_out;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.resolve_review_items(p_org uuid, p_kind text, p_refs text[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_count int;
begin
  update public.review_items
     set status = 'resolved', resolved_at = now()
   where org_id = p_org and kind = p_kind and ref = any (p_refs) and status = 'open';
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.reverse_journal_entry(p_entry_id uuid, p_date date DEFAULT NULL::date, p_reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_entry public.journal_entries;
  v_org uuid;
  v_lines jsonb;
  v_id uuid;
begin
  select org_id into v_org from public.journal_entries where id = p_entry_id;
  if v_org is null then
    raise exception 'journal entry % not found', p_entry_id using errcode = 'P0002';
  end if;

  perform private.assert_can_write(v_org, array['owner', 'accountant']);
  perform private.lock_org_ledger(v_org);

  select * into v_entry from public.journal_entries where id = p_entry_id;
  if v_entry.source_type = 'reversal' then
    raise exception 'entry #% is itself a reversal; post a new entry instead', v_entry.entry_no
      using errcode = '22023';
  end if;
  if v_entry.status = 'reversed' then
    raise exception 'entry #% is already reversed', v_entry.entry_no using errcode = '22023';
  end if;

  select jsonb_agg(jsonb_build_object(
           'account_id', l.account_id,
           'debit', l.credit,
           'credit', l.debit,
           'description', l.description,
           'order_ref', l.order_ref,
           'product_ref', l.product_ref,
           'channel', l.channel
         ) order by l.line_no)
    into v_lines
  from public.journal_lines l where l.entry_id = p_entry_id;

  v_id := private.insert_entry(
    v_org,
    coalesce(p_date, v_entry.entry_date),
    left('Reversal of #' || v_entry.entry_no || coalesce(': ' || nullif(trim(p_reason), ''), ''), 500),
    'reversal',
    v_entry.source_ref,
    null,
    v_entry.id,
    v_lines
  );

  update public.journal_entries set status = 'reversed' where id = p_entry_id;
  return v_id;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.seed_default_chart(p_org uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$
;

CREATE OR REPLACE FUNCTION public.set_integration_settings(p_org uuid, p_provider text, p_patch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_settings jsonb;
begin
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'settings patch must be an object' using errcode = '22023';
  end if;
  perform private.assert_no_pii(p_patch);
  update public.integrations
     set settings = settings || p_patch
   where org_id = p_org and provider = p_provider
  returning settings into v_settings;
  if v_settings is null then
    raise exception 'no % integration for this organization', p_provider using errcode = 'P0002';
  end if;
  return v_settings;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.shopify_org_for_shop(p_shop text)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select org_id from public.integrations where provider = 'shopify' and external_account_id = p_shop;
$function$
;

CREATE OR REPLACE FUNCTION public.shopify_session_delete(p_ids text[] DEFAULT NULL::text[], p_shop text DEFAULT NULL::text)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_secrets uuid[];
  v_count int;
begin
  with gone as (
    delete from private.shopify_sessions s
    where (p_ids is not null and s.id = any (p_ids))
       or (p_ids is null and p_shop is not null and s.shop = p_shop)
    returning s.token_secret_id
  )
  select array_agg(token_secret_id), count(*) into v_secrets, v_count from gone;

  delete from vault.secrets where id = any (coalesce(v_secrets, '{}'));
  return coalesce(v_count, 0);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.shopify_session_load(p_ids text[] DEFAULT NULL::text[], p_shop text DEFAULT NULL::text)
 RETURNS TABLE(id text, shop text, state text, is_online boolean, scope text, expires timestamp with time zone, online_access_info jsonb, access_token text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select s.id, s.shop, s.state, s.is_online, s.scope, s.expires, s.online_access_info,
         d.decrypted_secret
  from private.shopify_sessions s
  join vault.decrypted_secrets d on d.id = s.token_secret_id
  where (p_ids is not null and s.id = any (p_ids))
     or (p_ids is null and p_shop is not null and s.shop = p_shop);
$function$
;

CREATE OR REPLACE FUNCTION public.shopify_session_store(p_id text, p_shop text, p_state text, p_is_online boolean, p_scope text, p_expires timestamp with time zone, p_access_token text, p_online_access_info jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_secret uuid;
begin
  if coalesce(p_access_token, '') = '' then
    raise exception 'access token is required' using errcode = '22004';
  end if;
  perform private.assert_no_pii(coalesce(p_online_access_info, '{}'::jsonb));

  select token_secret_id into v_secret from private.shopify_sessions where id = p_id for update;
  if v_secret is null then
    v_secret := vault.create_secret(p_access_token, 'shopify_session:' || p_id, 'Shopify access token');
  else
    perform vault.update_secret(v_secret, p_access_token);
  end if;

  insert into private.shopify_sessions
    (id, shop, state, is_online, scope, expires, online_access_info, token_secret_id, updated_at)
  values
    (p_id, p_shop, coalesce(p_state, ''), coalesce(p_is_online, false), p_scope, p_expires,
     p_online_access_info, v_secret, now())
  on conflict (id) do update set
    shop = excluded.shop, state = excluded.state, is_online = excluded.is_online,
    scope = excluded.scope, expires = excluded.expires,
    online_access_info = excluded.online_access_info, updated_at = now();
end;
$function$
;

CREATE OR REPLACE FUNCTION public.sync_shopify_shop(p_shop text, p_name text, p_currency text, p_timezone text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_org uuid := public.shopify_org_for_shop(p_shop);
  v_currency text;
begin
  if v_org is null then
    raise exception 'unknown shop %', p_shop using errcode = 'P0002';
  end if;
  update public.organizations
     set name = coalesce(nullif(trim(p_name), ''), name),
         timezone = case when private.is_valid_timezone(p_timezone) then p_timezone else timezone end
   where id = v_org
  returning base_currency into v_currency;

  if p_currency is not null and upper(p_currency) <> v_currency
     and not exists (select 1 from public.review_items
                     where org_id = v_org and kind = 'currency_changed' and status = 'open'
                       and ref = upper(p_currency)) then
    insert into public.review_items (org_id, kind, ref, details)
    values (v_org, 'currency_changed', upper(p_currency),
            jsonb_build_object('books_currency', v_currency, 'shop_currency', upper(p_currency)));
  end if;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.tagged_lines(p_org uuid, p_from date, p_to date)
 RETURNS TABLE(order_ref text, product_ref text, entry_date date, source_type text, type text, key text, debit numeric, credit numeric)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select l.order_ref, l.product_ref, e.entry_date, e.source_type, a.type,
         private.account_key(p_org, a.id), l.debit, l.credit
  from public.journal_lines l
  join public.journal_entries e on e.org_id = l.org_id and e.id = l.entry_id
  join public.accounts a on a.org_id = l.org_id and a.id = l.account_id
  where l.org_id = p_org
    and (l.order_ref is not null or l.product_ref is not null)
    and e.entry_date <= p_to
    and (p_from is null or e.entry_date >= p_from);
$function$
;

CREATE OR REPLACE FUNCTION public.update_ads_settings(p_org uuid, p_payment_key text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.assert_can_write(p_org, array['owner', 'accountant']);
  if p_payment_key not in ('card_payable', 'bank') then
    raise exception 'ads are paid by card_payable or bank' using errcode = '22023';
  end if;
  update public.organizations set ads_payment_key = p_payment_key where id = p_org;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.update_books_settings(p_org uuid, p_start_date date, p_vat_enabled boolean, p_revenue_recognition text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_current date;
begin
  perform private.assert_can_write(p_org, array['owner']);
  perform private.lock_org_ledger(p_org);

  select books_start_date into v_current from public.organizations where id = p_org;
  if p_start_date is distinct from v_current
     and exists (select 1 from public.journal_entries where org_id = p_org) then
    raise exception 'the books start date is locked once entries exist' using errcode = '22023';
  end if;

  update public.organizations
     set books_start_date = p_start_date,
         vat_enabled = coalesce(p_vat_enabled, vat_enabled),
         revenue_recognition = coalesce(p_revenue_recognition, revenue_recognition)
   where id = p_org;
end;
$function$
;

CREATE TRIGGER account_mappings_guard BEFORE INSERT OR UPDATE ON public.account_mappings FOR EACH ROW EXECUTE FUNCTION private.account_mappings_guard();

CREATE TRIGGER accounts_guard BEFORE INSERT OR DELETE OR UPDATE ON public.accounts FOR EACH ROW EXECUTE FUNCTION private.accounts_guard();

CREATE TRIGGER accounts_ledger_guard BEFORE INSERT OR UPDATE ON public.accounts FOR EACH ROW EXECUTE FUNCTION private.accounts_ledger_guard();

CREATE TRIGGER organizations_create_counter AFTER INSERT ON public.organizations FOR EACH ROW EXECUTE FUNCTION private.organizations_after_insert_counter();

CREATE TRIGGER organizations_seed_chart AFTER INSERT ON public.organizations FOR EACH ROW EXECUTE FUNCTION private.organizations_after_insert_seed();

CREATE CONSTRAINT TRIGGER trg_entry_balanced AFTER INSERT ON public.journal_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION private.check_entry_balanced();

CREATE TRIGGER trg_immutable_entries BEFORE DELETE OR UPDATE ON public.journal_entries FOR EACH ROW EXECUTE FUNCTION private.block_ledger_change();

CREATE TRIGGER trg_immutable_lines BEFORE DELETE OR UPDATE ON public.journal_lines FOR EACH ROW EXECUTE FUNCTION private.block_ledger_change();

CREATE CONSTRAINT TRIGGER trg_lines_balanced AFTER INSERT ON public.journal_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION private.check_entry_balanced();

CREATE TRIGGER trg_lines_same_transaction BEFORE INSERT ON public.journal_lines FOR EACH ROW EXECUTE FUNCTION private.lines_same_transaction();

CREATE TRIGGER trg_no_truncate_entries BEFORE TRUNCATE ON public.journal_entries FOR EACH STATEMENT EXECUTE FUNCTION private.block_ledger_change();

CREATE TRIGGER trg_no_truncate_lines BEFORE TRUNCATE ON public.journal_lines FOR EACH STATEMENT EXECUTE FUNCTION private.block_ledger_change();

CREATE TRIGGER trg_open_period BEFORE INSERT ON public.journal_entries FOR EACH ROW EXECUTE FUNCTION private.check_open_period();

CREATE TRIGGER trg_postable_account BEFORE INSERT ON public.journal_lines FOR EACH ROW EXECUTE FUNCTION private.check_postable_account();

alter table public.account_mappings enable row level security;

alter table public.accounts enable row level security;

alter table public.compliance_requests enable row level security;

alter table public.fiscal_period_events enable row level security;

alter table public.fiscal_periods enable row level security;

alter table public.inbox_events enable row level security;

alter table public.integrations enable row level security;

alter table public.journal_entries enable row level security;

alter table public.journal_lines enable row level security;

alter table public.memberships enable row level security;

alter table public.org_counters enable row level security;

alter table public.organizations enable row level security;

alter table public.review_items enable row level security;

alter table private.shopify_sessions enable row level security;

create policy account_mappings_select on public.account_mappings as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy account_mappings_update on public.account_mappings as PERMISSIVE for UPDATE to authenticated
  using (private.has_role(org_id, ARRAY['owner'::text, 'accountant'::text]))
  with check (private.has_role(org_id, ARRAY['owner'::text, 'accountant'::text]));

create policy accounts_delete on public.accounts as PERMISSIVE for DELETE to authenticated
  using (private.has_role(org_id, ARRAY['owner'::text, 'accountant'::text]));

create policy accounts_insert on public.accounts as PERMISSIVE for INSERT to authenticated
  with check (private.has_role(org_id, ARRAY['owner'::text, 'accountant'::text]));

create policy accounts_select on public.accounts as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy accounts_update on public.accounts as PERMISSIVE for UPDATE to authenticated
  using (private.has_role(org_id, ARRAY['owner'::text, 'accountant'::text]))
  with check (private.has_role(org_id, ARRAY['owner'::text, 'accountant'::text]));

create policy fiscal_period_events_select on public.fiscal_period_events as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy fiscal_periods_select on public.fiscal_periods as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy integrations_select on public.integrations as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy journal_entries_select on public.journal_entries as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy journal_lines_select on public.journal_lines as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy memberships_select on public.memberships as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

create policy organizations_select on public.organizations as PERMISSIVE for SELECT to authenticated
  using (private.is_member(id));

create policy organizations_update on public.organizations as PERMISSIVE for UPDATE to authenticated
  using (private.has_role(id, ARRAY['owner'::text]))
  with check (private.has_role(id, ARRAY['owner'::text]));

create policy review_items_select on public.review_items as PERMISSIVE for SELECT to authenticated
  using (private.is_member(org_id));

grant REFERENCES, SELECT, TRIGGER on public.account_mappings to authenticated;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.account_mappings to service_role;

grant DELETE, REFERENCES, SELECT, TRIGGER on public.accounts to authenticated;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.accounts to service_role;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.compliance_requests to service_role;

grant REFERENCES, SELECT, TRIGGER on public.fiscal_period_events to service_role;

grant REFERENCES, SELECT, TRIGGER on public.fiscal_period_events to authenticated;

grant REFERENCES, SELECT, TRIGGER on public.fiscal_periods to authenticated;

grant REFERENCES, SELECT, TRIGGER on public.fiscal_periods to service_role;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.inbox_events to service_role;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.integrations to service_role;

grant REFERENCES, SELECT, TRIGGER on public.journal_entries to authenticated;

grant REFERENCES, SELECT, TRIGGER on public.journal_entries to service_role;

grant REFERENCES, SELECT, TRIGGER on public.journal_lines to authenticated;

grant REFERENCES, SELECT, TRIGGER on public.journal_lines to service_role;

grant REFERENCES, SELECT, TRIGGER on public.memberships to authenticated;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.memberships to service_role;

grant REFERENCES, SELECT, TRIGGER on public.organizations to authenticated;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.organizations to service_role;

grant REFERENCES, SELECT, TRIGGER on public.review_items to authenticated;

grant DELETE, INSERT, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE on public.review_items to service_role;

-- execute on private.account_key(p_org uuid, p_account uuid): postgres

-- execute on private.account_mappings_guard(): default

-- execute on private.accounts_guard(): default

-- execute on private.accounts_ledger_guard(): default

-- execute on public.add_review_item(p_org uuid, p_kind text, p_ref text, p_details jsonb): postgres, service_role

-- execute on private.assert_balanced(p_lines jsonb): postgres

-- execute on private.assert_can_read(p_org uuid): postgres

-- execute on private.assert_can_write(p_org uuid, p_roles text[]): postgres

-- execute on private.assert_no_pii(p_doc jsonb): postgres

-- execute on private.assert_report_range(p_from date, p_to date): postgres

-- execute on private.block_ledger_change(): default

-- execute on private.caller_kind(): postgres, anon, authenticated, service_role

-- execute on private.check_entry_balanced(): default

-- execute on private.check_open_period(): default

-- execute on private.check_postable_account(): default

-- execute on public.close_period(p_org uuid, p_month date): postgres, authenticated, service_role

-- execute on private.closed_through(p_org uuid): postgres

-- execute on public.complete_compliance_request(p_id bigint): postgres, service_role

-- execute on public.complete_onboarding(p_org uuid, p_start_date date, p_vat_enabled boolean, p_revenue_recognition text, p_opening_lines jsonb): postgres, authenticated, service_role

-- execute on public.courier_order_balances(p_org uuid, p_refs text[]): postgres, authenticated, service_role

-- execute on public.enqueue_event(p_provider text, p_topic text, p_external_id text, p_external_account_id text, p_payload jsonb): postgres, service_role

-- execute on private.ensure_period(p_org uuid, p_date date): postgres

-- execute on private.has_role(p_org uuid, p_roles text[]): postgres, anon, authenticated, service_role

-- execute on private.insert_entry(p_org uuid, p_entry_date date, p_description text, p_source_type text, p_source_ref text, p_idempotency_key text, p_reverses uuid, p_lines jsonb): postgres

-- execute on private.is_member(p_org uuid): postgres, anon, authenticated, service_role

-- execute on private.is_valid_timezone(tz text): postgres, anon, authenticated, service_role

-- execute on private.lines_same_transaction(): default

-- execute on private.lock_org_ledger(p_org uuid): postgres

-- execute on public.log_compliance_request(p_shop text, p_topic text, p_details jsonb): postgres, service_role

-- execute on public.mark_inbox_events(p_org uuid, p_ids bigint[], p_status text, p_error text): postgres, service_role

-- execute on public.mark_shopify_uninstalled(p_shop text): postgres, service_role

-- execute on private.org_today(p_org uuid): postgres

-- execute on private.organizations_after_insert_counter(): default

-- execute on private.organizations_after_insert_seed(): default

-- execute on private.pii_keys(p_doc jsonb): postgres

-- execute on public.post_journal_entry(p_org uuid, p_entry jsonb, p_lines jsonb): postgres, authenticated, service_role

-- execute on public.post_opening_balances(p_org uuid, p_date date, p_lines jsonb): postgres, authenticated, service_role

-- execute on public.provision_shopify_shop(p_shop text, p_name text, p_currency text, p_country text, p_timezone text): postgres, service_role

-- execute on public.purge_shopify_shop(p_shop text): postgres, service_role

-- execute on public.reopen_period(p_org uuid, p_month date, p_reason text): postgres, authenticated, service_role

-- execute on public.report_account_activity(p_org uuid, p_from date, p_to date): postgres, authenticated, service_role

-- execute on public.report_daily_summary(p_org uuid, p_from date, p_to date): postgres, authenticated, service_role

-- execute on public.report_ledger(p_org uuid, p_account uuid, p_from date, p_to date, p_limit integer): postgres, authenticated, service_role

-- execute on public.report_order_profit(p_org uuid, p_from date, p_to date, p_limit integer): postgres, authenticated, service_role

-- execute on public.report_product_profit(p_org uuid, p_from date, p_to date, p_limit integer): postgres, authenticated, service_role

-- execute on public.report_trial_balance(p_org uuid, p_as_of date): postgres, authenticated, service_role

-- execute on public.requeue_review_events(p_org uuid): postgres, service_role

-- execute on private.resolve_lines(p_org uuid, p_lines jsonb): postgres

-- execute on public.resolve_review_items(p_org uuid, p_kind text, p_refs text[]): postgres, service_role

-- execute on public.reverse_journal_entry(p_entry_id uuid, p_date date, p_reason text): postgres, authenticated, service_role

-- execute on private.seed_default_chart(p_org uuid): postgres

-- execute on public.set_integration_settings(p_org uuid, p_provider text, p_patch jsonb): postgres, service_role

-- execute on public.shopify_org_for_shop(p_shop text): postgres, service_role

-- execute on public.shopify_session_delete(p_ids text[], p_shop text): postgres, service_role

-- execute on public.shopify_session_load(p_ids text[], p_shop text): postgres, service_role

-- execute on public.shopify_session_store(p_id text, p_shop text, p_state text, p_is_online boolean, p_scope text, p_expires timestamp with time zone, p_access_token text, p_online_access_info jsonb): postgres, service_role

-- execute on public.sync_shopify_shop(p_shop text, p_name text, p_currency text, p_timezone text): postgres, service_role

-- execute on private.tagged_lines(p_org uuid, p_from date, p_to date): postgres

-- execute on public.update_ads_settings(p_org uuid, p_payment_key text): postgres, authenticated, service_role

-- execute on public.update_books_settings(p_org uuid, p_start_date date, p_vat_enabled boolean, p_revenue_recognition text): postgres, authenticated, service_role
