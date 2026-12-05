-- Satr: «اعكس وأعد الحساب» is written on the reversal itself (ACCOUNTING_RULES.md §4, N3).
--
-- Before: a reversal carried nothing about why it was made, so the sync could not tell
-- «اعكس وأعد الحساب» (post the event again) from «اعكس وهسجّله بإيدي» (it was posted by hand).
-- After the «قيوده يدوي» mark was removed, the sync posted the delivery a second time on top of
-- the manual entry and the sales doubled. Now reverse_journal_entry takes p_recompute: when true,
-- the reversal gets the idempotency key 'reversal:<reversed entry id>:recompute', and only such a
-- reversal lets the sync post the order's event again (#2, #3…). Every other reversal keeps no key.
-- The 3-argument function is replaced; p_recompute defaults to false, so a 3-argument call (an
-- older Satr on another device) still works and posts an unmarked reversal.

drop function public.reverse_journal_entry(uuid, date, text);

create function public.reverse_journal_entry(p_entry_id uuid, p_date date default null, p_reason text default null, p_recompute boolean default false)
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
    case when coalesce(p_recompute, false) then 'reversal:' || v_entry.id || ':recompute' end,
    v_entry.id,
    v_lines
  );

  update public.journal_entries set status = 'reversed' where id = p_entry_id;
  return v_id;
end;
$$;

revoke all on function public.reverse_journal_entry(uuid, date, text, boolean) from public, anon;
grant execute on function public.reverse_journal_entry(uuid, date, text, boolean) to authenticated, service_role;
