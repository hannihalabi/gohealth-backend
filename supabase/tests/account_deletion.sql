-- Account deletion from the patient app (gohealth_delete_account). Synthetic accounts only; rolled back.
create function pg_temp.ad_assert(condition boolean, label text) returns void language plpgsql as $$
begin if condition is distinct from true then raise exception 'Failed: %', label; end if; end $$;
create function pg_temp.ad_denied(statement text, state text, label text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Unexpected success: %', label;
exception when others then
  if sqlstate is distinct from state then raise; end if;
end $$;
create function pg_temp.ad_claims(n integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', 'ad000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'session_id', 'ad100000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'aal', 'aal1', 'amr', jsonb_build_array(jsonb_build_object('method', 'password')))::text, true);
end $$;

-- 1 doctor, 2 patient with a clinical record, 3 signed-up patient without a record.
insert into auth.users(id, email, email_confirmed_at)
select ('ad000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'deletion-' || n || '@example.invalid', now() from generate_series(1, 3) n;
insert into auth.sessions(id, user_id)
select ('ad100000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('ad000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 3) n;
insert into auth.sessions(id, user_id) values ('ad100000-0000-4000-8000-000000000099', 'ad000000-0000-4000-8000-000000000002');
insert into clinical_private.organizations(id, name) values ('ad200000-0000-4000-8000-000000000001', 'Deletion clinic');
insert into clinical_private.staff(user_id, organization_id, display_name, role)
values ('ad000000-0000-4000-8000-000000000001', 'ad200000-0000-4000-8000-000000000001', 'Doctor', 'doctor');
insert into clinical_private.patients(id, account_id, display_name, identity_label, identity_verified)
values ('ad300000-0000-4000-8000-000000000001', 'ad000000-0000-4000-8000-000000000002', 'Synthetic patient', 'DELETE-1', true);
insert into clinical_private.patient_messages(organization_id, patient_id, sender, author_id, author_name, body) values
  ('ad200000-0000-4000-8000-000000000001', 'ad300000-0000-4000-8000-000000000001', 'clinician', 'ad000000-0000-4000-8000-000000000001', 'Doctor', 'Hej'),
  ('ad200000-0000-4000-8000-000000000001', 'ad300000-0000-4000-8000-000000000001', 'patient', 'ad000000-0000-4000-8000-000000000002', 'Synthetic patient', 'Tack');
insert into public.care_messages(patient_id, provider_id, provider_name, booking_url) values
  ('ad000000-0000-4000-8000-000000000002', 'ad000000-0000-4000-8000-000000000001', 'Clinic', 'https://booking.example.invalid'),
  ('ad000000-0000-4000-8000-000000000003', 'ad000000-0000-4000-8000-000000000001', 'Clinic', 'https://booking.example.invalid');
insert into clinical_private.patient_signups(account_id, display_name, identity_label)
values ('ad000000-0000-4000-8000-000000000003', 'Signed up', 'SIGNUP-1');
insert into clinical_private.meal_analyses(actor_id) values ('ad000000-0000-4000-8000-000000000002');
insert into clinical_private.leme_messages(actor_id) values ('ad000000-0000-4000-8000-000000000002');

set local role anon;
select pg_temp.ad_denied('select public.gohealth_delete_account()', '42501', 'anonymous callers cannot delete accounts');
reset role;

set local role authenticated;
select pg_temp.ad_claims(1);
select pg_temp.ad_denied('select public.gohealth_delete_account()', '42501', 'staff accounts are closed by an administrator, not from the app');

select pg_temp.ad_claims(2);
select pg_temp.ad_assert(public.gohealth_delete_account() = '{"deleted": true, "clinical_record_retained": true}'::jsonb,
  'a patient with a clinical record can delete the account');
select pg_temp.ad_denied('select public.gohealth_patient_data()', '42501', 'the deleted account''s token no longer works');
reset role;
select pg_temp.ad_assert(not exists (select 1 from auth.users where id = 'ad000000-0000-4000-8000-000000000002'), 'the login is removed');
select pg_temp.ad_assert(not exists (select 1 from auth.sessions where user_id = 'ad000000-0000-4000-8000-000000000002'), 'every session of the account is removed');
select pg_temp.ad_assert((select account_id is null and display_name = 'Synthetic patient' from clinical_private.patients
  where id = 'ad300000-0000-4000-8000-000000000001'), 'the clinical record is kept and detached from the login');
select pg_temp.ad_assert((select count(*) = 2 and bool_and(author_name is not null) from clinical_private.patient_messages
  where patient_id = 'ad300000-0000-4000-8000-000000000001'), 'the care conversation stays with the record');
select pg_temp.ad_assert((select patient_id is null and patient_record_id = 'ad300000-0000-4000-8000-000000000001' from public.care_messages
  where provider_name = 'Clinic' and patient_record_id is not null), 'legacy care messages move to the record');
select pg_temp.ad_assert(not exists (select 1 from clinical_private.meal_analyses where actor_id = 'ad000000-0000-4000-8000-000000000002'),
  'the meal analysis quota is removed');
select pg_temp.ad_assert(not exists (select 1 from clinical_private.leme_messages where actor_id = 'ad000000-0000-4000-8000-000000000002'),
  'the Leme quota is removed');
select pg_temp.ad_assert(exists (select 1 from clinical_private.audit where action = 'patient_account_deleted'
  and patient_id = 'ad300000-0000-4000-8000-000000000001'), 'the deletion is audited on the record');

set local role authenticated;
select pg_temp.ad_claims(3);
select pg_temp.ad_assert(public.gohealth_delete_account() = '{"deleted": true, "clinical_record_retained": false}'::jsonb,
  'a signed-up patient without a record can delete the account');
reset role;
select pg_temp.ad_assert(not exists (select 1 from clinical_private.patient_signups where account_id = 'ad000000-0000-4000-8000-000000000003'),
  'the signup application is removed');
select pg_temp.ad_assert(not exists (select 1 from public.care_messages where patient_id = 'ad000000-0000-4000-8000-000000000003'),
  'messages without a clinical record are removed');
select pg_temp.ad_assert(exists (select 1 from auth.users where id = 'ad000000-0000-4000-8000-000000000001'), 'the doctor account is untouched');

select 'Account deletion tests passed: staff refused, anonymous refused, record kept and detached, sessions and quota removed, signup and orphan messages removed, audit.' as result;
