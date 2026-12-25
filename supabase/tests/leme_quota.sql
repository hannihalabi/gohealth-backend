-- Daily quota for the leme-chat Edge Function (gohealth_claim_leme_message). Synthetic accounts only; rolled back.
create function pg_temp.lq_assert(condition boolean, label text) returns void language plpgsql as $$
begin if condition is distinct from true then raise exception 'Failed: %', label; end if; end $$;
create function pg_temp.lq_denied(statement text, state text, label text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Unexpected success: %', label;
exception when others then
  if sqlstate is distinct from state then raise; end if;
end $$;

insert into auth.users(id, email, email_confirmed_at) values
  ('af000000-0000-4000-8000-000000000001', 'leme-1@example.invalid', now()),
  ('af000000-0000-4000-8000-000000000002', 'leme-2@example.invalid', now());
insert into auth.sessions(id, user_id) values
  ('af100000-0000-4000-8000-000000000001', 'af000000-0000-4000-8000-000000000001'),
  ('af100000-0000-4000-8000-000000000002', 'af000000-0000-4000-8000-000000000002');
-- Questions older than 24 hours do not count.
insert into clinical_private.leme_messages(actor_id, asked_at)
select 'af000000-0000-4000-8000-000000000001', now() - interval '25 hours' from generate_series(1, 5);

set local role anon;
select pg_temp.lq_denied('select public.gohealth_claim_leme_message()', '42501', 'anonymous callers have no quota');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"af000000-0000-4000-8000-000000000001","session_id":"af100000-0000-4000-8000-000000000001"}', true);
select pg_temp.lq_assert(public.gohealth_claim_leme_message() = '{"remaining": 59}'::jsonb, 'the first question leaves 59');
select public.gohealth_claim_leme_message() from generate_series(2, 60);
select pg_temp.lq_denied('select public.gohealth_claim_leme_message()', '42501', 'the 61st question within 24 hours is refused');
select set_config('request.jwt.claims', '{"sub":"af000000-0000-4000-8000-000000000002","session_id":"af100000-0000-4000-8000-000000000002"}', true);
select pg_temp.lq_assert(public.gohealth_claim_leme_message() = '{"remaining": 59}'::jsonb, 'each account has its own quota');
select set_config('request.jwt.claims', '{"sub":"af000000-0000-4000-8000-000000000002","session_id":"af100000-0000-4000-8000-000000000001"}', true);
select pg_temp.lq_denied('select public.gohealth_claim_leme_message()', '42501', 'a session that belongs to another account is refused');
reset role;
select pg_temp.lq_assert((select count(*) = 60 from clinical_private.leme_messages where actor_id = 'af000000-0000-4000-8000-000000000001'),
  'expired questions are cleared and only the time is kept');

select 'Leme quota tests passed: 60 per 24 hours, per account, live session required, expiry, anonymous refused.' as result;
