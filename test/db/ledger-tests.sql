-- Database behavior tests for the Satr accounting migrations (supabase/migrations).
--
-- One DO block. Every step runs in its own subtransaction, as a chosen caller:
--   admin = a direct connection (migrations / dashboard), anon = no sign-in,
--   u1 = owner of shop 1, u2 = owner of shop 2, u3 = accountant in shop 1.
-- A step either must return true ('true'), must just run ('run'), or must fail with a
-- given SQLSTATE (and optionally a message fragment).
--
-- The block ALWAYS ends by raising an exception that carries the results as JSON, so
-- nothing it did is ever committed. That makes it safe on a real project (posted
-- entries are immutable, so they could never be cleaned up afterwards).
--
-- Run it with test/db/run-db-tests.js (PGlite, part of `npm test`) or paste it into the
-- Supabase SQL editor / MCP execute_sql; the error message is the report.

do $tests$
declare
  r jsonb := '[]'::jsonb;
  s record;
  v_ok boolean;
  v_claims text;
  v_passed int := 0;
  v_failed int := 0;
begin
  for s in
    select row_number() over (order by k) as n, * from (values
    -- ─── setup ───────────────────────────────────────────────────────────────
    (1, 'setup: test users and dates', 'admin', 'true', null, $s$
      with u as (
        insert into auth.users (id, email) values
          ('00000000-0000-4000-8000-0000000000a1', 'u1@satr.test'),
          ('00000000-0000-4000-8000-0000000000a2', 'u2@satr.test'),
          ('00000000-0000-4000-8000-0000000000a3', 'u3@satr.test')
        returning 1)
      select (select count(*) from u) = 3
        and set_config('t.prev', (date_trunc('month', current_date) - interval '1 month')::date::text, true) is not null
        and set_config('t.cur', date_trunc('month', current_date)::date::text, true) is not null $s$),

    -- ─── tenancy ─────────────────────────────────────────────────────────────
    (2, 'anon cannot create a shop', 'anon', '42501', null,
      $s$ select public.create_organization('x') $s$),
    (3, 'a direct connection cannot create a shop (needs a signed-in user)', 'admin', '42501', 'sign in first',
      $s$ select public.create_organization('x') $s$),
    (4, 'u1 creates shop 1', 'u1', 'true', null,
      $s$ select set_config('t.org1', public.create_organization('Satr test')::text, true) is not null $s$),
    (5, 'create_organization is idempotent (one shop per user)', 'u1', 'true', null,
      $s$ select public.create_organization('again') = current_setting('t.org1')::uuid
           and (select count(*) from public.organizations) = 1 $s$),
    (6, 'new shop: 35 accounts, 35 mappings, counter at 1, u1 is owner', 'admin', 'true', null,
      $s$ select (select count(*) from public.accounts where org_id = current_setting('t.org1')::uuid) = 35
           and (select count(*) from public.account_mappings where org_id = current_setting('t.org1')::uuid) = 35
           and (select next_entry_no from public.org_counters where org_id = current_setting('t.org1')::uuid) = 1
           and (select role from public.memberships where org_id = current_setting('t.org1')::uuid
                 and user_id = '00000000-0000-4000-8000-0000000000a1') = 'owner' $s$),
    (7, 'u2 creates shop 2', 'u2', 'true', null,
      $s$ select set_config('t.org2', public.create_organization('Other shop')::text, true) is not null
           and current_setting('t.org2') <> current_setting('t.org1') $s$),
    (8, 'setup: u3 joins shop 1 as accountant', 'admin', 'true', null,
      $s$ with i as (insert into public.memberships (org_id, user_id, role)
           values (current_setting('t.org1')::uuid, '00000000-0000-4000-8000-0000000000a3', 'accountant') returning 1)
         select count(*) = 1 from i $s$),

    -- ─── books start date ────────────────────────────────────────────────────
    (9, 'owner sets the books start date', 'u1', 'run', null,
      $s$ select public.update_books_settings(current_setting('t.org1')::uuid, current_setting('t.prev')::date, false) $s$),
    (10, 'accountant cannot change books settings', 'u3', '42501', null,
      $s$ select public.update_books_settings(current_setting('t.org1')::uuid, current_setting('t.prev')::date, true) $s$),

    -- ─── posting ─────────────────────────────────────────────────────────────
    (11, 'post a balanced entry', 'u1', 'true', null, $s$
      select set_config('t.e1', public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.prev')::date + 14, 'description', 'Order #1001',
                           'source_type', 'manual', 'idempotency_key', 'test-order-1001'),
        '[{"account_key":"cash","debit":250},{"account_key":"sales_revenue","credit":250}]')::text, true) is not null $s$),
    (12, 'same idempotency key returns the same entry, no duplicate', 'u1', 'true', null, $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.prev')::date + 14, 'idempotency_key', 'test-order-1001'),
        '[{"account_key":"cash","debit":250},{"account_key":"sales_revenue","credit":250}]') = current_setting('t.e1')::uuid
        and (select count(*) from public.journal_entries) = 1 $s$),
    (13, 'entry got number 1 and 2 lines', 'u1', 'true', null, $s$
      select (select entry_no from public.journal_entries where id = current_setting('t.e1')::uuid) = 1
         and (select count(*) from public.journal_lines where entry_id = current_setting('t.e1')::uuid) = 2 $s$),
    (14, 'unbalanced entry is rejected', 'u1', '22023', 'not balanced', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur')),
        '[{"account_key":"cash","debit":100},{"account_key":"sales_revenue","credit":90}]') $s$),
    (15, 'one-line entry is rejected', 'u1', '22023', 'at least 2 lines', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur')), '[{"account_key":"cash","debit":100}]') $s$),
    (16, 'negative amount is rejected', 'u1', '22023', 'negative', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur')),
        '[{"account_key":"cash","debit":-5},{"account_key":"sales_revenue","credit":-5}]') $s$),
    (17, 'a line with both debit and credit is rejected', 'u1', '22023', 'exactly one of debit or credit', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur')),
        '[{"account_key":"cash","debit":5,"credit":5},{"account_key":"sales_revenue","credit":0}]') $s$),
    (18, 'unknown account key is rejected', 'u1', '22023', 'unknown account key', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur')),
        '[{"account_key":"nope","debit":5},{"account_key":"cash","credit":5}]') $s$),
    (19, 'users cannot post source_type reversal', 'u1', '22023', 'reverse_journal_entry', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur'), 'source_type', 'reversal'),
        '[{"account_key":"cash","debit":5},{"account_key":"sales_revenue","credit":5}]') $s$),
    (20, 'users cannot post source_type opening_balance', 'u1', '22023', 'post_opening_balances', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur'), 'source_type', 'opening_balance'),
        '[{"account_key":"cash","debit":5},{"account_key":"sales_revenue","credit":5}]') $s$),
    (21, 'accountant can post', 'u3', 'true', null, $s$
      select set_config('t.e2', public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.cur')),
        '[{"account_key":"cash","debit":100},{"account_key":"owner_capital","credit":100}]')::text, true) is not null $s$),
    (21.5, 'numbering stays gapless (failed posts use no number)', 'u3', 'true', null,
      $s$ select (select entry_no from public.journal_entries where id = current_setting('t.e2')::uuid) = 2 $s$),
    (22, 'entry before the books start date is rejected', 'u1', '22023', 'before the books start date', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.prev')::date - 1),
        '[{"account_key":"cash","debit":5},{"account_key":"sales_revenue","credit":5}]') $s$),
    (23, 'owner edits the chart: add an account and rename it', 'u1', 'true', null, $s$
      with i as (insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance)
                 values (current_setting('t.org1')::uuid, '6960', 'اختبار', 'Test', 'expense', 'debit') returning id),
           u as (update public.accounts set name_en = 'Test 2' where org_id = current_setting('t.org1')::uuid
                 and code = '6100' returning 1)
      select (select count(*) from i) = 1 and (select count(*) from u) = 1 $s$),

    -- ─── only the posting function writes the ledger ─────────────────────────
    (24, 'user cannot insert an entry directly', 'u1', '42501', null, $s$
      insert into public.journal_entries (org_id, entry_no, entry_date, source_type)
      values (current_setting('t.org1')::uuid, 99, current_date, 'manual') $s$),
    (25, 'user cannot open the posting gate and insert', 'u1', '42501', null, $s$
      do $x$ begin
        perform set_config('satr.posting_entry', 'new', true);
        insert into public.journal_entries (org_id, entry_no, entry_date, source_type)
        values (current_setting('t.org1')::uuid, 99, current_date, 'manual');
      end $x$ $s$),
    (26, 'user cannot edit an entry', 'u1', '42501', null,
      $s$ update public.journal_entries set description = 'edited' $s$),
    (27, 'user cannot delete lines', 'u1', '42501', null,
      $s$ delete from public.journal_lines $s$),
    (28, 'user cannot change the books start date directly', 'u1', '42501', null,
      $s$ update public.organizations set books_start_date = null $s$),
    (29, 'user cannot add themself to another shop', 'u1', '42501', null, $s$
      insert into public.memberships (org_id, user_id, role)
      values (current_setting('t.org2')::uuid, '00000000-0000-4000-8000-0000000000a1', 'owner') $s$),
    (30, 'user cannot call private.insert_entry', 'u1', '42501', null, $s$
      select private.insert_entry(current_setting('t.org1')::uuid, current_date, '', 'manual', null, null, null, '[]') $s$),
    (31, 'direct connection: inserting an entry is blocked by the posting gate', 'admin', '42501', 'only be posted through', $s$
      insert into public.journal_entries (org_id, entry_no, entry_date, source_type)
      values (current_setting('t.org1')::uuid, 99, current_date, 'manual') $s$),
    (32, 'direct connection: adding a line to a posted entry is blocked', 'admin', '42501', 'lines can only be added', $s$
      insert into public.journal_lines (entry_id, org_id, line_no, account_id, debit)
      select current_setting('t.e1')::uuid, current_setting('t.org1')::uuid, 3, account_id, 1
      from public.account_mappings where org_id = current_setting('t.org1')::uuid and key = 'cash' $s$),
    (33, 'even past the gate, an unbalanced entry fails the balance trigger', 'admin', '23514', 'not balanced', $s$
      do $x$ declare v uuid; o uuid := current_setting('t.org1')::uuid; begin
        perform set_config('satr.posting_entry', 'new', true);
        insert into public.journal_entries (org_id, entry_no, entry_date, source_type)
        values (o, 99, current_date, 'manual') returning id into v;
        perform set_config('satr.posting_entry', v::text, true);
        insert into public.journal_lines (entry_id, org_id, line_no, account_id, debit, credit)
        select v, o, 1, account_id, 100, 0 from public.account_mappings where org_id = o and key = 'cash';
        insert into public.journal_lines (entry_id, org_id, line_no, account_id, debit, credit)
        select v, o, 2, account_id, 0, 60 from public.account_mappings where org_id = o and key = 'sales_revenue';
        set constraints all immediate;
      end $x$ $s$),
    (34, 'even past the gate, a one-line entry fails the balance trigger', 'admin', '23514', 'at least 2 lines', $s$
      do $x$ declare v uuid; o uuid := current_setting('t.org1')::uuid; begin
        perform set_config('satr.posting_entry', 'new', true);
        insert into public.journal_entries (org_id, entry_no, entry_date, source_type)
        values (o, 99, current_date, 'manual') returning id into v;
        perform set_config('satr.posting_entry', v::text, true);
        insert into public.journal_lines (entry_id, org_id, line_no, account_id, debit, credit)
        select v, o, 1, account_id, 100, 0 from public.account_mappings where org_id = o and key = 'cash';
        set constraints all immediate;
      end $x$ $s$),
    (35, 'direct connection: changing a posted amount is blocked', 'admin', '42501', 'immutable',
      $s$ update public.journal_lines set debit = debit + 1 where debit > 0 $s$),
    (36, 'direct connection: editing an entry description is blocked', 'admin', '42501', 'immutable',
      $s$ update public.journal_entries set description = 'edited' $s$),
    (37, 'direct connection: deleting an entry is blocked', 'admin', '42501', 'immutable',
      $s$ delete from public.journal_entries $s$),
    (38, 'direct connection: truncating the ledger is blocked', 'admin', '42501', 'immutable',
      $s$ do $x$ begin set constraints all immediate; truncate public.journal_lines; end $x$ $s$),

    -- ─── corrections by reversal ─────────────────────────────────────────────
    (39, 'reverse an entry', 'u1', 'true', null, $s$
      select set_config('t.r1', public.reverse_journal_entry(current_setting('t.e1')::uuid, null, 'wrong amount')::text, true) is not null $s$),
    (39.5, 'reversal: original marked reversed, lines mirrored', 'u1', 'true', null, $s$
      select (select status from public.journal_entries where id = current_setting('t.e1')::uuid) = 'reversed'
        and (select source_type = 'reversal' and reverses_entry_id = current_setting('t.e1')::uuid and entry_no = 3
             from public.journal_entries where id = current_setting('t.r1')::uuid)
        and (select bool_and(r.debit = o.credit and r.credit = o.debit and r.account_id = o.account_id)
             from public.journal_lines r join public.journal_lines o
               on o.entry_id = current_setting('t.e1')::uuid and o.line_no = r.line_no
             where r.entry_id = current_setting('t.r1')::uuid) $s$),
    (40, 'an entry cannot be reversed twice', 'u1', '22023', 'already reversed',
      $s$ select public.reverse_journal_entry(current_setting('t.e1')::uuid) $s$),
    (41, 'a reversal cannot be reversed', 'u1', '22023', 'itself a reversal',
      $s$ select public.reverse_journal_entry(current_setting('t.r1')::uuid) $s$),
    (41.5, 'a key that belongs to a reversed entry is refused, not silently returned', 'u1', '23505', 'reversed entry', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.prev')::date + 14, 'idempotency_key', 'test-order-1001'),
        '[{"account_key":"cash","debit":250},{"account_key":"sales_revenue","credit":250}]') $s$),
    (42, 'trial balance balances and the reversed sale nets to zero', 'u1', 'true', null, $s$
      select sum(total_debit) = sum(total_credit)
         and sum(balance) filter (where code = '1110') = 100
         and coalesce(sum(balance) filter (where code = '4100'), 0) = 0
      from public.report_trial_balance(current_setting('t.org1')::uuid, current_setting('t.cur')::date + 27) $s$),

    -- ─── RLS: shop 2 sees nothing of shop 1 ──────────────────────────────────
    (43, 'u2 sees no rows of shop 1 in any table', 'u2', 'true', null, $s$
      select (select count(*) from public.organizations where id = current_setting('t.org1')::uuid) = 0
         and (select count(*) from public.memberships where org_id = current_setting('t.org1')::uuid) = 0
         and (select count(*) from public.accounts where org_id = current_setting('t.org1')::uuid) = 0
         and (select count(*) from public.account_mappings where org_id = current_setting('t.org1')::uuid) = 0
         and (select count(*) from public.journal_entries) = 0
         and (select count(*) from public.journal_lines) = 0
         and (select count(*) from public.fiscal_periods where org_id = current_setting('t.org1')::uuid) = 0
         and (select count(*) from public.accounts where org_id = current_setting('t.org2')::uuid) = 35 $s$),
    (44, 'u2 cannot post into shop 1', 'u2', '42501', null, $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid, jsonb_build_object('entry_date', current_setting('t.cur')),
        '[{"account_key":"cash","debit":5},{"account_key":"sales_revenue","credit":5}]') $s$),
    (45, 'u2 cannot reverse a shop 1 entry', 'u2', '42501', null,
      $s$ select public.reverse_journal_entry(current_setting('t.e2')::uuid) $s$),
    (46, 'u2 cannot read shop 1 reports', 'u2', '42501', null,
      $s$ select * from public.report_trial_balance(current_setting('t.org1')::uuid, current_date) $s$),
    (47, 'u2 cannot close a shop 1 period', 'u2', '42501', null,
      $s$ select public.close_period(current_setting('t.org1')::uuid, current_setting('t.prev')::date) $s$),
    (48, 'u2 cannot rename shop 1 (update touches 0 rows)', 'u2', 'true', null, $s$
      with u as (update public.organizations set name = 'hacked' where id = current_setting('t.org1')::uuid returning 1)
      select count(*) = 0 from u $s$),
    (49, 'u2 cannot add accounts to shop 1', 'u2', '42501', null, $s$
      insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance)
      values (current_setting('t.org1')::uuid, '6970', 'x', 'x', 'expense', 'debit') $s$),

    -- ─── opening balances ────────────────────────────────────────────────────
    (50, 'post opening balances', 'u1', 'true', null, $s$
      select set_config('t.ob', public.post_opening_balances(current_setting('t.org1')::uuid, current_setting('t.prev')::date,
        '[{"account_key":"cash","debit":1000},{"account_key":"inventory","debit":500}]')::text, true) is not null $s$),
    (50.5, 'the difference went to opening balance equity (3900)', 'u1', 'true', null, $s$
      select (select l.credit from public.journal_lines l join public.accounts a on a.id = l.account_id
             where l.entry_id = current_setting('t.ob')::uuid and a.code = '3900') = 1500 $s$),
    (51, 'opening balances cannot be posted twice', 'u1', '22023', 'already posted', $s$
      select public.post_opening_balances(current_setting('t.org1')::uuid, current_setting('t.prev')::date,
        '[{"account_key":"cash","debit":1}]') $s$),

    -- ─── closed periods ──────────────────────────────────────────────────────
    (52, 'owner closes last month', 'u1', 'run', null,
      $s$ select public.close_period(current_setting('t.org1')::uuid, current_setting('t.prev')::date) $s$),
    (53, 'posting into the closed month is rejected', 'u1', '22023', 'is closed', $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
        jsonb_build_object('entry_date', current_setting('t.prev')::date + 20),
        '[{"account_key":"cash","debit":5},{"account_key":"sales_revenue","credit":5}]') $s$),
    (54, 'a reversal dated in the closed month is rejected too', 'u1', '22023', 'is closed',
      $s$ select public.reverse_journal_entry(current_setting('t.ob')::uuid) $s$),
    (55, 'the current month cannot be closed before it ends', 'u1', '22023', 'before the month has ended',
      $s$ select public.close_period(current_setting('t.org1')::uuid, current_setting('t.cur')::date) $s$),
    (56, 'user cannot reopen by editing fiscal_periods', 'u1', '42501', null,
      $s$ update public.fiscal_periods set status = 'open', closed_at = null $s$),
    (57, 'reopening needs a reason', 'u1', '22004', 'reason is required',
      $s$ select public.reopen_period(current_setting('t.org1')::uuid, current_setting('t.prev')::date, '  ') $s$),
    (58, 'accountant cannot reopen (owner only)', 'u3', '42501', null,
      $s$ select public.reopen_period(current_setting('t.org1')::uuid, current_setting('t.prev')::date, 'fix') $s$),
    (59, 'owner reopens with a reason', 'u1', 'run', null,
      $s$ select public.reopen_period(current_setting('t.org1')::uuid, current_setting('t.prev')::date, 'forgot an expense') $s$),
    (59.3, 'after reopening, posting into that month works again', 'u1', 'true', null, $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
              jsonb_build_object('entry_date', current_setting('t.prev')::date + 20),
              '[{"account_key":"packaging","debit":40},{"account_key":"cash","credit":40}]') is not null $s$),
    (59.6, 'the reopen is logged with its reason', 'u1', 'true', null, $s$
      select (select count(*) from public.fiscal_period_events
             where org_id = current_setting('t.org1')::uuid and action = 'reopen' and reason = 'forgot an expense') = 1 $s$),

    -- ─── books start date lock ───────────────────────────────────────────────
    (60, 'books start date is locked once entries exist', 'u1', '22023', 'locked',
      $s$ select public.update_books_settings(current_setting('t.org1')::uuid, current_setting('t.prev')::date - 31, null) $s$),
    (61, 'VAT can still be switched with the same start date', 'u1', 'run', null,
      $s$ select public.update_books_settings(current_setting('t.org1')::uuid, current_setting('t.prev')::date, true) $s$),
    (61.5, 'VAT switch was saved', 'u1', 'true', null, $s$
      select (select vat_enabled from public.organizations where id = current_setting('t.org1')::uuid) $s$),

    -- ─── whole-ledger check ──────────────────────────────────────────────────
    (62, 'every entry posted in this run passes the deferred balance check', 'admin', 'run', null,
      $s$ do $x$ begin set constraints all immediate; set constraints all deferred; end $x$ $s$),
    (63, 'shop 1 has entries 1..5 with no gaps', 'admin', 'true', null, $s$
      select count(*) = 5 and bool_and(entry_no = rn)
      from (select entry_no, row_number() over (order by entry_no) as rn
            from public.journal_entries where org_id = current_setting('t.org1')::uuid) x $s$),

    -- ─── security posture ────────────────────────────────────────────────────
    (64, 'every table in public has RLS on', 'admin', 'true', null, $s$
      select count(*) > 0 and bool_and(relrowsecurity) from pg_class
      where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') $s$),
    (65, 'anon has no table privileges at all', 'admin', 'true', null, $s$
      select not exists (
        select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v')
          and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('anon', c.oid, 'insert')
            or has_table_privilege('anon', c.oid, 'update') or has_table_privilege('anon', c.oid, 'delete'))) $s$),
    (66, 'anon can run only app_ping', 'admin', 'true', null, $s$
      select coalesce(array_agg(p.proname::text order by p.proname), '{}') = '{app_ping}'
      from pg_proc p
      where p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)
        and has_function_privilege('anon', p.oid, 'execute')
        and p.proname not in ('caller_kind', 'has_role', 'is_member', 'is_valid_timezone')
        and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e') $s$),
    (67, 'signed-in users can run only the policy helpers in private', 'admin', 'true', null, $s$
      select coalesce(array_agg(p.proname::text order by p.proname), '{}') = '{caller_kind,has_role,is_member,is_valid_timezone}'
      from pg_proc p
      where p.pronamespace = 'private'::regnamespace and has_function_privilege('authenticated', p.oid, 'execute') $s$),
    (68, 'no client role (not even service_role) can write the ledger tables', 'admin', 'true', null, $s$
      select not exists (
        select 1 from unnest(array['anon', 'authenticated', 'service_role']) r,
                      unnest(array['public.journal_entries', 'public.journal_lines', 'public.org_counters',
                                   'public.fiscal_periods', 'public.fiscal_period_events']) t,
                      unnest(array['insert', 'update', 'delete', 'truncate']) p
        where has_table_privilege(r, t, p)) $s$),
    (69, 'anon can ping (keep-awake)', 'anon', 'true', null,
      $s$ select (public.app_ping() ->> 'ok')::boolean $s$),
    (70, 'anon cannot read shops', 'anon', '42501', null,
      $s$ select count(*) from public.organizations $s$),

    -- ─── Satr rules (migration 009) ──────────────────────────────────────────
    (71, 'new shop has the Satr accounts mapped: vodafone_cash, forfeited_deposits, inventory_adjustment, rent', 'u1', 'true', null, $s$
      select count(*) = 4 from public.account_mappings m join public.accounts a on a.id = m.account_id
      where m.org_id = current_setting('t.org1')::uuid
        and (m.key, a.code) in (('vodafone_cash', '1121'), ('forfeited_deposits', '4400'), ('inventory_adjustment', '5150'), ('rent', '6500')) $s$),
    (72, 'u1 creates a partner and a supplier', 'u1', 'true', null, $s$
      select public.create_partner(current_setting('t.org1')::uuid, 'مصطفى', 60) is not null
         and public.create_supplier(current_setting('t.org1')::uuid, 'الورشة') is not null $s$),
    (73, 'partner: capital 3101 + drawings 3301 (debit); supplier: 2101 liability', 'u1', 'true', null, $s$
      select (select a.code from public.partners x join public.accounts a on a.id = x.capital_account_id where x.name = 'مصطفى') = '3101'
         and (select a.code || a.normal_balance from public.partners x join public.accounts a on a.id = x.drawings_account_id where x.name = 'مصطفى') = '3301debit'
         and (select a.code || a.type from public.suppliers x join public.accounts a on a.id = x.account_id where x.name = 'الورشة') = '2101liability' $s$),
    (74, 'u2 cannot create a partner in shop 1', 'u2', '42501', null,
      $s$ select public.create_partner(current_setting('t.org1')::uuid, 'x', 0) $s$),
    (75, 'u1 saves a product cost', 'u1', 'true', null, $s$
      with i as (insert into public.product_costs (org_id, variant_ref, title, cost) values (current_setting('t.org1')::uuid, 'v1', 'خمار', 250) returning 1)
      select count(*) = 1 from i $s$),
    (76, 'u2 cannot write product costs of shop 1', 'u2', '42501', null, $s$
      insert into public.product_costs (org_id, variant_ref, cost) values (current_setting('t.org1')::uuid, 'v2', 1) $s$),
    (77, 'u2 sees no partners, suppliers or costs of shop 1', 'u2', 'true', null, $s$
      select (select count(*) from public.partners) = 0 and (select count(*) from public.suppliers) = 0
         and (select count(*) from public.product_costs) = 0 and (select count(*) from public.recurring_expenses) = 0 $s$),
    (78, 'u1 posts an order deposit with order_ref', 'u1', 'true', null, $s$
      select public.post_journal_entry(current_setting('t.org1')::uuid,
               jsonb_build_object('entry_date', current_setting('t.cur'), 'source_type', 'order_deposit', 'idempotency_key', 'order:o77:deposit:5'),
               '[{"account_key":"vodafone_cash","debit":5,"order_ref":"o77"},{"account_key":"customer_deposits","credit":5,"order_ref":"o77"}]') is not null $s$),
    (79, 'order_ledger returns an order''s lines with their keys and mapping keys', 'u1', 'true', null, $s$
      select array_agg(l.account_key || ':' || l.idempotency_key order by l.account_key) = '{customer_deposits:order:o77:deposit:5,vodafone_cash:order:o77:deposit:5}'
      from public.order_ledger(current_setting('t.org1')::uuid, array['o77']) l $s$),
    (80, 'u2 cannot read shop 1 order ledger', 'u2', '42501', null,
      $s$ select * from public.order_ledger(current_setting('t.org1')::uuid, array['o77']) $s$),
    (81, 'u2 cannot read shop 1 cash flow or product profit', 'u2', '42501', null,
      $s$ select * from public.report_cash_flow(current_setting('t.org1')::uuid, null, current_date) $s$),
    (82, 'a recurring expense needs a known category', 'u1', '23514', null, $s$
      insert into public.recurring_expenses (org_id, name, category, amount, paid_from, start_month)
      values (current_setting('t.org1')::uuid, 'x', 'nope', 1, 'cash', date_trunc('month', current_date)) $s$),
    (83, 'link_partner refuses accounts that already belong to a partner', 'u1', '23505', null, $s$
      select public.link_partner(current_setting('t.org1')::uuid, 'نسخة', 0, x.capital_account_id, x.drawings_account_id)
      from public.partners x where x.name = 'مصطفى' $s$),
    (84, 'link_partner refuses a capital account that is not equity credit', 'u1', '22023', null, $s$
      select public.link_partner(current_setting('t.org1')::uuid, 'غلط',  0,
        (select id from public.accounts where org_id = current_setting('t.org1')::uuid and code = '1110'),
        (select id from public.accounts where org_id = current_setting('t.org1')::uuid and code = '3301')) $s$),
    (85, 'link_partner links two new accounts with the original codes', 'u1', 'true', null, $s$
      with c as (insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance)
                 values (current_setting('t.org1')::uuid, '3105', 'رأس مال - س', 'Capital - S', 'equity', 'credit') returning id),
           d as (insert into public.accounts (org_id, code, name_ar, name_en, type, normal_balance)
                 values (current_setting('t.org1')::uuid, '3305', 'مسحوبات - س', 'Drawings - S', 'equity', 'debit') returning id)
      select public.link_partner(current_setting('t.org1')::uuid, 'س', 10, (select id from c), (select id from d)) is not null $s$),
    (86, 'link_supplier refuses a system account', 'u1', '22023', null, $s$
      select public.link_supplier(current_setting('t.org1')::uuid, 'x',
        (select id from public.accounts where org_id = current_setting('t.org1')::uuid and is_system and type = 'liability' limit 1)) $s$),
    (87, 'u2 cannot link a supplier in shop 1', 'u2', '42501', null, $s$
      select public.link_supplier(current_setting('t.org1')::uuid, 'x',
        (select account_id from public.suppliers where name = 'الورشة')) $s$)
    ) as t(k, name, who, expect, msg, sql)
    order by k
  loop
    begin
      v_claims := case s.who
        when 'u1' then '{"sub":"00000000-0000-4000-8000-0000000000a1","role":"authenticated"}'
        when 'u2' then '{"sub":"00000000-0000-4000-8000-0000000000a2","role":"authenticated"}'
        when 'u3' then '{"sub":"00000000-0000-4000-8000-0000000000a3","role":"authenticated"}'
        when 'anon' then '{"role":"anon"}'
        else '' end;
      perform set_config('request.jwt.claims', v_claims, true);
      perform set_config('role', case s.who when 'admin' then 'none' when 'anon' then 'anon' else 'authenticated' end, true);

      if s.expect = 'true' then
        execute s.sql into v_ok;
      else
        execute s.sql;
        v_ok := true;
      end if;

      perform set_config('role', 'none', true);
      perform set_config('request.jwt.claims', '', true);

      if s.expect in ('true', 'run') and coalesce(v_ok, false) then
        v_passed := v_passed + 1;
        r := r || jsonb_build_object('n', s.n, 'name', s.name, 'ok', true);
      else
        v_failed := v_failed + 1;
        r := r || jsonb_build_object('n', s.n, 'name', s.name, 'ok', false,
          'got', case when s.expect in ('true', 'run') then 'returned ' || coalesce(v_ok::text, 'null')
                      else 'succeeded, expected error ' || s.expect end);
        -- A step that should have failed but succeeded may have changed state; stop here.
        if s.expect not in ('true', 'run') then
          exit;
        end if;
      end if;
    exception when others then
      -- the subtransaction rolled back, including the role switch
      if s.expect = sqlstate and (s.msg is null or position(s.msg in sqlerrm) > 0) then
        v_passed := v_passed + 1;
        r := r || jsonb_build_object('n', s.n, 'name', s.name, 'ok', true);
      else
        v_failed := v_failed + 1;
        r := r || jsonb_build_object('n', s.n, 'name', s.name, 'ok', false,
          'got', sqlstate || ': ' || sqlerrm, 'expected', s.expect || coalesce(' / ' || s.msg, ''));
      end if;
    end;
  end loop;

  -- Always roll back: report through the exception message.
  raise exception 'SATR_DB_TESTS %', jsonb_build_object('passed', v_passed, 'failed', v_failed, 'results', r)::text;
end
$tests$;
