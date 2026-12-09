-- In-app account deletion for patients (App Store Review Guideline 5.1.1(v)).
-- The login account and app-only data are deleted. Clinical records and care
-- messages stay with the care provider (patientdatalagen) and are detached
-- from the account instead of being deleted.

-- Care messages keep a link to the clinical patient record so they survive
-- when the patient's login account is removed.
alter table public.care_messages add column patient_record_id uuid references clinical_private.patients(id);
alter table public.care_messages alter column patient_id drop not null;
alter table public.care_messages drop constraint care_messages_patient_id_fkey;
alter table public.care_messages add constraint care_messages_patient_id_fkey
 foreign key(patient_id) references auth.users(id) on delete set null;
create index care_messages_patient_record_idx on public.care_messages(patient_record_id) where patient_record_id is not null;

create function clinical_private.delete_own_account() returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=clinical_private.live_actor(); record_id uuid;
begin
 -- Staff and administrator accounts are closed by an administrator, never from the patient app.
 if exists(select 1 from clinical_private.staff where user_id=actor)
  or exists(select 1 from clinical_private.administrators where user_id=actor)
  or exists(select 1 from public.imaging_admins where user_id=actor)
 then raise exception 'Staff accounts are closed by an administrator' using errcode='42501';end if;

 select id into record_id from clinical_private.patients where account_id=actor;
 if record_id is not null then
  update public.care_messages set patient_record_id=record_id where patient_id=actor and patient_record_id is null;
  update clinical_private.patients set account_id=null where id=record_id;
  insert into clinical_private.audit(actor_id,patient_id,action) values(actor,record_id,'patient_account_deleted');
 end if;

 -- Without a clinical record, messages have nothing to stay attached to.
 delete from public.care_messages where patient_id=actor and patient_record_id is null;
 delete from clinical_private.request_limits where actor_id=actor;
 -- Sessions are removed explicitly; cascades remove identities, the signup application and provider links.
 delete from auth.sessions where user_id=actor;
 delete from auth.users where id=actor;
 return jsonb_build_object('deleted',true,'clinical_record_retained',record_id is not null);
end $$;
revoke all on function clinical_private.delete_own_account() from public,anon,authenticated;
grant execute on function clinical_private.delete_own_account() to authenticated;
create function public.gohealth_delete_account() returns jsonb
language sql security invoker set search_path=pg_catalog as $$select clinical_private.delete_own_account()$$;
revoke all on function public.gohealth_delete_account() from public,anon;
grant execute on function public.gohealth_delete_account() to authenticated;
