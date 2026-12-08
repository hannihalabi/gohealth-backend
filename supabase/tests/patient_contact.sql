-- Execute inside a transaction and roll back. Synthetic accounts only.
-- Users: 1 assigned doctor, 2 colleague doctor (same clinic), 3 unassigned nurse, 4 doctor in another clinic, 5 patient.
create function pg_temp.pc_assert(condition boolean, label text) returns void language plpgsql as $$
begin if condition is distinct from true then raise exception 'Failed: %', label; end if; end $$;
create function pg_temp.pc_denied(statement text, state text, label text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Unexpected success: %', label;
exception when others then
  if sqlstate is distinct from state then raise; end if;
end $$;
create function pg_temp.pc_claims(n integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', 'ca000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'session_id', 'cb000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'aal', 'aal1', 'amr', jsonb_build_array(jsonb_build_object('method', 'password')))::text, true);
end $$;
create function pg_temp.pc_row(scope text) returns jsonb language sql as $$
  select r from jsonb_array_elements(public.clinician_patient_directory('', scope)) r where r->>'display_name' = 'Kontakt Patient'
$$;
update clinical_private.portal_settings set mfa_required = false;
insert into auth.users(id, email, email_confirmed_at)
select ('ca000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'contact-' || n || '@example.invalid', now() from generate_series(1, 5) n;
insert into auth.sessions(id, user_id)
select ('cb000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('ca000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 5) n;
insert into clinical_private.organizations(id, name) values
  ('cc000000-0000-4000-8000-000000000001', 'Contact clinic'), ('cc000000-0000-4000-8000-000000000002', 'Other clinic');
insert into clinical_private.staff(user_id, organization_id, display_name, role) values
  ('ca000000-0000-4000-8000-000000000001', 'cc000000-0000-4000-8000-000000000001', 'Dr. Assigned', 'doctor'),
  ('ca000000-0000-4000-8000-000000000002', 'cc000000-0000-4000-8000-000000000001', 'Dr. Colleague', 'doctor'),
  ('ca000000-0000-4000-8000-000000000003', 'cc000000-0000-4000-8000-000000000001', 'Nurse', 'nurse'),
  ('ca000000-0000-4000-8000-000000000004', 'cc000000-0000-4000-8000-000000000002', 'Dr. Elsewhere', 'doctor');
insert into clinical_private.patients(id, account_id, display_name, identity_label, identity_verified) values
  ('cd000000-0000-4000-8000-000000000001', 'ca000000-0000-4000-8000-000000000005', 'Kontakt Patient', 'CT-1', true);
insert into clinical_private.organization_patients(organization_id, patient_id)
values ('cc000000-0000-4000-8000-000000000001', 'cd000000-0000-4000-8000-000000000001');
insert into clinical_private.assignments(patient_id, organization_id, clinician_id)
values ('cd000000-0000-4000-8000-000000000001', 'cc000000-0000-4000-8000-000000000001', 'ca000000-0000-4000-8000-000000000001');
set local role authenticated;

-- The account's confirmed address is the e-mail until someone records another; no phone yet.
select pg_temp.pc_claims(1);
select pg_temp.pc_assert((select r->>'email' = 'contact-5@example.invalid' and r->'phone' = 'null'::jsonb
  from (select public.clinician_patient_contact('cd000000-0000-4000-8000-000000000001') as r) x), 'account e-mail, no phone');

-- Recording a phone; re-entering the account's own address (in any case) is not copied.
select pg_temp.pc_assert((select r->>'phone' = '070-123 45 67' and r->>'email' = 'contact-5@example.invalid'
  from (select public.clinician_set_patient_contact('cd000000-0000-4000-8000-000000000001', ' 070-123 45 67 ', 'Contact-5@Example.invalid') as r) x),
  'phone saved, account address kept');
reset role;
select pg_temp.pc_assert((select contact_email is null from clinical_private.patients where id = 'cd000000-0000-4000-8000-000000000001'),
  'the account address is followed, not copied');
set local role authenticated;
select pg_temp.pc_assert(public.clinician_set_patient_contact('cd000000-0000-4000-8000-000000000001', '070-123 45 67', 'Ny@Example.invalid')->>'email'
  = 'ny@example.invalid', 'another address is stored in lower case');
select pg_temp.pc_denied($$select public.clinician_set_patient_contact('cd000000-0000-4000-8000-000000000001', 'ring mig', '')$$, '22023', 'letters in a phone number');
select pg_temp.pc_denied($$select public.clinician_set_patient_contact('cd000000-0000-4000-8000-000000000001', '123', '')$$, '22023', 'too short a phone number');
select pg_temp.pc_denied($$select public.clinician_set_patient_contact('cd000000-0000-4000-8000-000000000001', '', 'inte-en-adress')$$, '22023', 'not an e-mail address');

-- The directory carries both to staff who may open the patient, and nothing to those who may not.
select pg_temp.pc_claims(2);
select pg_temp.pc_assert((select r->>'phone' = '070-123 45 67' and r->>'email' = 'ny@example.invalid' and (r->>'can_open')::boolean
  from (select pg_temp.pc_row('all') as r) x), 'a colleague doctor sees the contact details');
select pg_temp.pc_claims(1);
select pg_temp.pc_assert((select r->>'phone' = '070-123 45 67' from (select pg_temp.pc_row('mine') as r) x), 'in my own list too');
select pg_temp.pc_claims(3);
select pg_temp.pc_assert((select r->'phone' = 'null'::jsonb and r->'email' = 'null'::jsonb and not (r->>'can_open')::boolean
  from (select pg_temp.pc_row('all') as r) x), 'an unassigned nurse sees the name only');
select pg_temp.pc_denied($$select public.clinician_patient_contact('cd000000-0000-4000-8000-000000000001')$$, '42501', 'unassigned nurse cannot read');
select pg_temp.pc_denied($$select public.clinician_set_patient_contact('cd000000-0000-4000-8000-000000000001', '0701234567', '')$$, '42501', 'unassigned nurse cannot change');
select pg_temp.pc_claims(4);
select pg_temp.pc_denied($$select public.clinician_patient_contact('cd000000-0000-4000-8000-000000000001')$$, '42501', 'another clinic cannot read');

-- Clearing both: the e-mail falls back to the account, the phone is gone.
select pg_temp.pc_claims(1);
select pg_temp.pc_assert((select r->>'email' = 'contact-5@example.invalid' and r->'phone' = 'null'::jsonb
  from (select public.clinician_set_patient_contact('cd000000-0000-4000-8000-000000000001', '', '') as r) x), 'cleared');
reset role;
set local role anon;
select pg_temp.pc_denied($$select public.clinician_patient_contact('cd000000-0000-4000-8000-000000000001')$$, '42501', 'anonymous callers cannot read');
reset role;
select pg_temp.pc_assert((select count(*) = 3 from clinical_private.audit
  where patient_id = 'cd000000-0000-4000-8000-000000000001' and action = 'patient.contact'), 'every change is audited');
select 'Patient contact tests passed: account e-mail fallback, phone validation, directory visibility, care relation, audit.' as result;
