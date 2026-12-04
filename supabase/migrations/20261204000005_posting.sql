-- Satr accounting · 5/7 · Posting API. The only way anything gets into the ledger.
-- Ported from Footed (20261023000005_posting.sql). Every path below ends in private.insert_entry,
-- the single function that writes journal rows (the ledger triggers reject anything else).
--
--   post_journal_entry(org, entry, lines)   manual entries (users) and connector entries (system)
--   reverse_journal_entry(entry_id, date, reason)
--   post_opening_balances(org, date, lines)
--
-- Line JSON: {"account_id": uuid | "account_key": mapping key,
--             "debit": "123.45", "credit": "0", "description"?, "order_ref"?,
--             "product_ref"?, "channel"?}
-- Amounts are decimal strings (or JSON numbers), at most 4 decimal places.

-- Validate and normalise lines; resolves account_key → account_id.
create function private.resolve_lines(p_org uuid, p_lines jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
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
$$;

create function private.assert_balanced(p_lines jsonb)
returns void
language plpgsql
immutable
set search_path = ''
as $$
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
$$;

-- Insert an entry and its (already resolved, balanced) lines. Caller holds the org lock.
create function private.insert_entry(
  p_org uuid,
  p_entry_date date,
  p_description text,
  p_source_type text,
  p_source_ref text,
  p_idempotency_key text,
  p_reverses uuid,
  p_lines jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entry_no bigint;
  v_id uuid;
begin
  if p_entry_date is null then
    raise exception 'entry_date is required' using errcode = '22004';
  end if;

  perform private.ensure_period(p_org, p_entry_date);
  perform pg_catalog.set_config('satr.posting_entry', 'new', true);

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

  perform pg_catalog.set_config('satr.posting_entry', v_id::text, true);

  insert into public.journal_lines
    (entry_id, org_id, line_no, account_id, debit, credit, description, order_ref, product_ref, channel)
  select v_id, p_org, t.ord, (t.l ->> 'account_id')::uuid, (t.l ->> 'debit')::numeric,
         (t.l ->> 'credit')::numeric, t.l ->> 'description', t.l ->> 'order_ref',
         t.l ->> 'product_ref', t.l ->> 'channel'
  from jsonb_array_elements(p_lines) with ordinality as t(l, ord);

  perform pg_catalog.set_config('satr.posting_entry', '', true);
  return v_id;
end;
$$;

-- ─── post_journal_entry ──────────────────────────────────────────────────────

create function public.post_journal_entry(p_org uuid, p_entry jsonb, p_lines jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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

  perform private.lock_org_ledger(p_org);

  if v_key is not null then
    select id into v_existing from public.journal_entries where org_id = p_org and idempotency_key = v_key;
    if v_existing is not null then
      return v_existing;  -- already posted: no duplicate, no error (safe to retry from the offline queue)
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
$$;

-- ─── reverse_journal_entry ───────────────────────────────────────────────────

create function public.reverse_journal_entry(p_entry_id uuid, p_date date default null, p_reason text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- ─── post_opening_balances ───────────────────────────────────────────────────

create function public.post_opening_balances(p_org uuid, p_date date, p_lines jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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
$$;

-- ─── Privileges ──────────────────────────────────────────────────────────────

revoke all on function private.resolve_lines(uuid, jsonb) from public;
revoke all on function private.assert_balanced(jsonb) from public;
revoke all on function private.insert_entry(uuid, date, text, text, text, text, uuid, jsonb) from public;

revoke all on function public.post_journal_entry(uuid, jsonb, jsonb) from public, anon;
revoke all on function public.reverse_journal_entry(uuid, date, text) from public, anon;
revoke all on function public.post_opening_balances(uuid, date, jsonb) from public, anon;
grant execute on function public.post_journal_entry(uuid, jsonb, jsonb) to authenticated, service_role;
grant execute on function public.reverse_journal_entry(uuid, date, text) to authenticated, service_role;
grant execute on function public.post_opening_balances(uuid, date, jsonb) to authenticated, service_role;
