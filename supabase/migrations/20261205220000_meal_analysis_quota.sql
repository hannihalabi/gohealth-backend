-- Meal photo analysis (the analyze-meal Edge Function): a daily quota per account, so one account cannot run up the
-- AI bill. Only the time of each analysis is kept, never the photo or what it showed.

create table clinical_private.meal_analyses (
 id bigint generated always as identity primary key,
 actor_id uuid not null references auth.users(id) on delete cascade,
 analyzed_at timestamptz not null default now()
);
create index meal_analyses_actor_time on clinical_private.meal_analyses(actor_id, analyzed_at desc);
alter table clinical_private.meal_analyses enable row level security;
revoke all on clinical_private.meal_analyses from public, anon, authenticated;

-- Claims one analysis for the signed-in account: at most 40 in 24 hours. Raises 42501 when the quota is used up.
create function clinical_private.claim_meal_analysis() returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=clinical_private.live_actor(); used integer;
begin
 delete from clinical_private.meal_analyses where actor_id=actor and analyzed_at<now()-interval '24 hours';
 select count(*) into used from clinical_private.meal_analyses where actor_id=actor;
 if used>=40 then raise exception 'Meal analysis limit' using errcode='42501';end if;
 insert into clinical_private.meal_analyses(actor_id) values(actor);
 return jsonb_build_object('remaining', 39-used);
end $$;
revoke all on function clinical_private.claim_meal_analysis() from public, anon, authenticated;
grant execute on function clinical_private.claim_meal_analysis() to authenticated;
create function public.gohealth_claim_meal_analysis() returns jsonb
language sql security invoker set search_path=pg_catalog as $$select clinical_private.claim_meal_analysis()$$;
revoke all on function public.gohealth_claim_meal_analysis() from public, anon;
grant execute on function public.gohealth_claim_meal_analysis() to authenticated;
