-- Daily quota for the analyze-meal Edge Function (gohealth_claim_meal_analysis). Synthetic accounts only; rolled back.
create function pg_temp.mq_assert(condition boolean, label text) returns void language plpgsql as $$
begin if condition is distinct from true then raise exception 'Failed: %', label; end if; end $$;
create function pg_temp.mq_denied(statement text, state text, label text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Unexpected success: %', label;
exception when others then
  if sqlstate is distinct from state then raise; end if;
end $$;

insert into auth.users(id, email, email_confirmed_at) values
  ('ae000000-0000-4000-8000-000000000001', 'meal-1@example.invalid', now()),
  ('ae000000-0000-4000-8000-000000000002', 'meal-2@example.invalid', now());
insert into auth.sessions(id, user_id) values
  ('ae100000-0000-4000-8000-000000000001', 'ae000000-0000-4000-8000-000000000001'),
  ('ae100000-0000-4000-8000-000000000002', 'ae000000-0000-4000-8000-000000000002');
-- Analyses older than 24 hours do not count.
insert into clinical_private.meal_analyses(actor_id, analyzed_at)
select 'ae000000-0000-4000-8000-000000000001', now() - interval '25 hours' from generate_series(1, 5);

set local role anon;
select pg_temp.mq_denied('select public.gohealth_claim_meal_analysis()', '42501', 'anonymous callers have no quota');
reset role;

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"ae000000-0000-4000-8000-000000000001","session_id":"ae100000-0000-4000-8000-000000000001"}', true);
select pg_temp.mq_assert(public.gohealth_claim_meal_analysis() = '{"remaining": 39}'::jsonb, 'the first analysis leaves 39');
select public.gohealth_claim_meal_analysis() from generate_series(2, 40);
select pg_temp.mq_denied('select public.gohealth_claim_meal_analysis()', '42501', 'the 41st analysis within 24 hours is refused');
select set_config('request.jwt.claims', '{"sub":"ae000000-0000-4000-8000-000000000002","session_id":"ae100000-0000-4000-8000-000000000002"}', true);
select pg_temp.mq_assert(public.gohealth_claim_meal_analysis() = '{"remaining": 39}'::jsonb, 'each account has its own quota');
select set_config('request.jwt.claims', '{"sub":"ae000000-0000-4000-8000-000000000002","session_id":"ae100000-0000-4000-8000-000000000001"}', true);
select pg_temp.mq_denied('select public.gohealth_claim_meal_analysis()', '42501', 'a session that belongs to another account is refused');
reset role;
select pg_temp.mq_assert((select count(*) = 40 from clinical_private.meal_analyses where actor_id = 'ae000000-0000-4000-8000-000000000001'),
  'expired analyses are cleared and only the time is kept');

select 'Meal analysis quota tests passed: 40 per 24 hours, per account, live session required, expiry, anonymous refused.' as result;
