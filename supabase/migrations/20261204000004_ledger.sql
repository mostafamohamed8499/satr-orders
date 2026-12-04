-- Satr accounting · 4/7 · The ledger: journal entries and lines, and the triggers that keep it honest.
-- Ported from Footed (20261023000004_ledger.sql, with the 000009 books-start check).
-- The rules, all enforced here in the database:
--   1. Every entry balances (sum of debits = sum of credits, at least 2 lines), checked at COMMIT.
--   2. Posted entries and lines can't be changed or deleted. A mistake is fixed by a reversing
--      entry (reverse_journal_entry); the only allowed UPDATE is status 'posted' → 'reversed'.
--   3. Posting goes through one function: private.insert_entry (next migration). Both tables
--      reject inserts that don't come from it, and no client role can insert at all.
--   4. Entries dated in a closed period (or before the books start date) are rejected.
--   5. Every table has RLS; clients can only read their own shop's rows.

create table public.journal_entries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete restrict,
  entry_no bigint not null check (entry_no > 0),
  entry_date date not null,
  description text not null default '' check (length(description) <= 500),
  -- What produced the entry: 'manual', 'opening_balance', 'reversal', or an automatic rule
  -- (names fixed in docs/ACCOUNTING_RULES.md, Phase 3).
  source_type text not null check (source_type ~ '^[a-z][a-z_]{1,39}$'),
  source_ref text,
  idempotency_key text check (idempotency_key is null or length(idempotency_key) between 3 and 300),
  status text not null default 'posted' check (status in ('posted', 'reversed')),
  reverses_entry_id uuid,
  created_by uuid,
  posted_at timestamptz not null default now(),
  unique (org_id, entry_no),
  unique (org_id, idempotency_key),
  unique (org_id, id),
  unique (reverses_entry_id),
  foreign key (org_id, reverses_entry_id) references public.journal_entries (org_id, id),
  check ((source_type = 'reversal') = (reverses_entry_id is not null)),
  check (source_type <> 'reversal' or status = 'posted')
);

create index journal_entries_org_date_idx on public.journal_entries (org_id, entry_date);
create unique index journal_entries_one_opening_balance
  on public.journal_entries (org_id)
  where source_type = 'opening_balance' and status = 'posted';

create table public.journal_lines (
  id uuid primary key default gen_random_uuid(),
  entry_id uuid not null,
  org_id uuid not null,
  line_no smallint not null check (line_no > 0),
  account_id uuid not null,
  debit numeric(19, 4) not null default 0 check (debit >= 0),
  credit numeric(19, 4) not null default 0 check (credit >= 0),
  description text check (description is null or length(description) <= 500),
  contact_id uuid,
  order_ref text,
  product_ref text,
  channel text,
  unique (entry_id, line_no),
  -- Composite keys make cross-org lines impossible (the "same org" rule).
  foreign key (org_id, entry_id) references public.journal_entries (org_id, id),
  foreign key (org_id, account_id) references public.accounts (org_id, id),
  check ((debit > 0 and credit = 0) or (credit > 0 and debit = 0))
);

create index journal_lines_entry_idx on public.journal_lines (entry_id);
create index journal_lines_org_account_idx on public.journal_lines (org_id, account_id);
create index journal_lines_order_idx on public.journal_lines (org_id, order_ref) where order_ref is not null;
create index journal_lines_product_idx on public.journal_lines (org_id, product_ref) where product_ref is not null;

-- ─── trg_entry_balanced: checked at COMMIT (deferred) ────────────────────────

create function private.check_entry_balanced()
returns trigger
language plpgsql
set search_path = ''
as $$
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
$$;

create constraint trigger trg_entry_balanced
  after insert on public.journal_entries
  deferrable initially deferred
  for each row execute function private.check_entry_balanced();

create constraint trigger trg_lines_balanced
  after insert on public.journal_lines
  deferrable initially deferred
  for each row execute function private.check_entry_balanced();

-- ─── trg_immutable_ledger ────────────────────────────────────────────────────

create function private.block_ledger_change()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_table_name = 'journal_entries' and tg_op = 'UPDATE' then
    if old.status = 'posted' and new.status = 'reversed'
       and (to_jsonb(new) - 'status') = (to_jsonb(old) - 'status') then
      return new;  -- the only allowed change, made by reverse_journal_entry
    end if;
  end if;
  raise exception 'posted ledger rows are immutable (% on %); post a reversal instead', tg_op, tg_table_name
    using errcode = '42501';
end;
$$;

create trigger trg_immutable_entries
  before update or delete on public.journal_entries
  for each row execute function private.block_ledger_change();

create trigger trg_immutable_lines
  before update or delete on public.journal_lines
  for each row execute function private.block_ledger_change();

create trigger trg_no_truncate_entries
  before truncate on public.journal_entries
  for each statement execute function private.block_ledger_change();

create trigger trg_no_truncate_lines
  before truncate on public.journal_lines
  for each statement execute function private.block_ledger_change();

-- ─── trg_posting_gate: rule 3 ────────────────────────────────────────────────
-- private.insert_entry sets satr.posting_entry (transaction-local) to 'new' before it inserts the
-- header, then to the new entry id before it inserts that entry's lines, and clears it after.
-- Anything else that tries to insert (even an admin connection) is rejected.

create function private.posting_gate()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_gate text := coalesce(pg_catalog.current_setting('satr.posting_entry', true), '');
begin
  if tg_table_name = 'journal_entries' then
    if v_gate <> 'new' then
      raise exception 'entries can only be posted through private.insert_entry' using errcode = '42501';
    end if;
  elsif v_gate <> new.entry_id::text then
    raise exception 'lines can only be added when their entry is posted' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger trg_posting_gate_entries
  before insert on public.journal_entries
  for each row execute function private.posting_gate();

create trigger trg_posting_gate_lines
  before insert on public.journal_lines
  for each row execute function private.posting_gate();

-- ─── trg_open_period ─────────────────────────────────────────────────────────

create function private.check_open_period()
returns trigger
language plpgsql
set search_path = ''
as $$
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
$$;

create trigger trg_open_period
  before insert on public.journal_entries
  for each row execute function private.check_open_period();

-- ─── trg_postable_account ────────────────────────────────────────────────────

create function private.check_postable_account()
returns trigger
language plpgsql
set search_path = ''
as $$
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
$$;

create trigger trg_postable_account
  before insert on public.journal_lines
  for each row execute function private.check_postable_account();

-- Accounts that already carry lines can't become parents or change their nature.
create function private.accounts_ledger_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

create trigger accounts_ledger_guard
  before insert or update on public.accounts
  for each row execute function private.accounts_ledger_guard();

-- ─── RLS & privileges: read-only for every client role ───────────────────────

alter table public.journal_entries enable row level security;
alter table public.journal_lines enable row level security;

create policy journal_entries_select on public.journal_entries
  for select to authenticated using (private.is_member(org_id));
create policy journal_lines_select on public.journal_lines
  for select to authenticated using (private.is_member(org_id));

revoke all on public.journal_entries, public.journal_lines from anon;
revoke insert, update, delete, truncate on public.journal_entries, public.journal_lines
  from authenticated, service_role;

-- ─── Books start date and VAT (owner only) ───────────────────────────────────

create function public.update_books_settings(p_org uuid, p_start_date date, p_vat_enabled boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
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
         vat_enabled = coalesce(p_vat_enabled, vat_enabled)
   where id = p_org;
end;
$$;

revoke all on function public.update_books_settings(uuid, date, boolean) from public, anon;
grant execute on function public.update_books_settings(uuid, date, boolean) to authenticated, service_role;
revoke all on function private.posting_gate() from public;
