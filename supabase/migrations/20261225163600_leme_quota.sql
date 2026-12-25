-- Leme, the chat in the app (the leme-chat Edge Function): a daily quota per account, apart from the meal photos', so one
-- account cannot run up the AI bill. Only the time of each question is kept, never what was asked or answered.

create table clinical_private.leme_messages (
 id bigint generated always as identity primary key,
 actor_id uuid not null references auth.users(id) on delete cascade,
 asked_at timestamptz not null default now()
);
create index leme_messages_actor_time on clinical_private.leme_messages(actor_id, asked_at desc);
alter table clinical_private.leme_messages enable row level security;
revoke all on clinical_private.leme_messages from public, anon, authenticated;

-- Claims one question for the signed-in account: at most 60 in 24 hours. Raises 42501 when the quota is used up.
create function clinical_private.claim_leme_message() returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=clinical_private.live_actor(); used integer;
begin
 delete from clinical_private.leme_messages where actor_id=actor and asked_at<now()-interval '24 hours';
 select count(*) into used from clinical_private.leme_messages where actor_id=actor;
 if used>=60 then raise exception 'Leme message limit' using errcode='42501';end if;
 insert into clinical_private.leme_messages(actor_id) values(actor);
 return jsonb_build_object('remaining', 59-used);
end $$;
revoke all on function clinical_private.claim_leme_message() from public, anon, authenticated;
grant execute on function clinical_private.claim_leme_message() to authenticated;
create function public.gohealth_claim_leme_message() returns jsonb
language sql security invoker set search_path=pg_catalog as $$select clinical_private.claim_leme_message()$$;
revoke all on function public.gohealth_claim_leme_message() from public, anon;
grant execute on function public.gohealth_claim_leme_message() to authenticated;
