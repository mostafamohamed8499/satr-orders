-- Satr: a key that belongs to a reversed entry is refused (ACCOUNTING_RULES.md §4).
--
-- Before: post_journal_entry returned the existing entry's id for a known idempotency key even
-- when that entry had been reversed, so the new entry was silently never posted (a Meta day
-- imported 100 → 120 → 100 ended at zero). Now a key whose entry is reversed raises 23505 with
-- a clear message; a key whose entry is live still returns that entry (retries stay safe).
-- Same signature, so the grants of 005 stay as they are.

create or replace function public.post_journal_entry(p_org uuid, p_entry jsonb, p_lines jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source_type text := coalesce(p_entry ->> 'source_type', 'manual');
  v_key text := nullif(p_entry ->> 'idempotency_key', '');
  v_existing uuid;
  v_status text;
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
    select id, status into v_existing, v_status from public.journal_entries where org_id = p_org and idempotency_key = v_key;
    if v_existing is not null then
      if v_status = 'reversed' then
        raise exception 'idempotency key % belongs to a reversed entry; post the correction under a new key', v_key
          using errcode = '23505';
      end if;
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

revoke all on function public.post_journal_entry(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.post_journal_entry(uuid, jsonb, jsonb) to authenticated, service_role;
