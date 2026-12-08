-- Execute inside a transaction and roll back. Synthetic accounts only.
-- Users: 1 doctor, 2 nurse assigned to patient 1, 3 doctor in another clinic, 4 patient account.
create function pg_temp.ce_assert(condition boolean, label text) returns void language plpgsql as $$
begin if condition is distinct from true then raise exception 'Failed: %', label; end if; end $$;
create function pg_temp.ce_denied(statement text, state text, label text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Unexpected success: %', label;
exception when others then
  if sqlstate is distinct from state then raise; end if;
end $$;
create function pg_temp.ce_claims(n integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', 'ce600000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'session_id', 'ce700000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'aal', 'aal1', 'amr', jsonb_build_array(jsonb_build_object('method', 'password')))::text, true);
end $$;
create function pg_temp.ce_call(action text, args jsonb) returns jsonb language sql as $$select public.clinician_certificates(action, args)$$;
create function pg_temp.ce_args(n integer, template text, recipient text) returns jsonb language sql as $$
  select jsonb_build_object('patient', 'ce900000-0000-4000-8000-000000000001', 'id', 'cea00000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'template', template, 'title', 'Intyg', 'recipient', recipient, 'pdf', repeat('A', 200))
$$;
create function pg_temp.ce_context() returns jsonb language sql as $$
  select pg_temp.ce_call('context', '{"patient":"ce900000-0000-4000-8000-000000000001"}')
$$;
update clinical_private.portal_settings set mfa_required = false;
insert into auth.users(id, email, email_confirmed_at)
select ('ce600000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'cert-' || n || '@example.invalid', now() from generate_series(1, 4) n;
insert into auth.sessions(id, user_id)
select ('ce700000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('ce600000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 4) n;
insert into clinical_private.organizations(id, name) values
  ('ce800000-0000-4000-8000-000000000001', 'Certificate clinic'), ('ce800000-0000-4000-8000-000000000002', 'Other clinic');
insert into clinical_private.staff(user_id, organization_id, display_name, role, active) values
  ('ce600000-0000-4000-8000-000000000001', 'ce800000-0000-4000-8000-000000000001', 'Dr. Cert', 'doctor', true),
  ('ce600000-0000-4000-8000-000000000002', 'ce800000-0000-4000-8000-000000000001', 'Nurse Cert', 'nurse', true),
  ('ce600000-0000-4000-8000-000000000003', 'ce800000-0000-4000-8000-000000000002', 'Dr. Elsewhere', 'doctor', true);
insert into clinical_private.patients(id, account_id, display_name, identity_label, identity_verified) values
  ('ce900000-0000-4000-8000-000000000001', 'ce600000-0000-4000-8000-000000000004', 'Certificate patient', 'CERT-1', true),
  ('ce900000-0000-4000-8000-000000000002', null, 'Unverified patient', 'CERT-2', false);
insert into clinical_private.organization_patients(organization_id, patient_id, active)
select 'ce800000-0000-4000-8000-000000000001', id, true from clinical_private.patients where identity_label like 'CERT-%';
insert into clinical_private.assignments(patient_id, organization_id, clinician_id) values
  ('ce900000-0000-4000-8000-000000000001', 'ce800000-0000-4000-8000-000000000001', 'ce600000-0000-4000-8000-000000000002');

set local role authenticated;
select pg_temp.ce_claims(1);
select pg_temp.ce_assert(pg_temp.ce_context()->>'email' = 'cert-4@example.invalid', 'app account address is the default');
select pg_temp.ce_assert(pg_temp.ce_context()->'signer'->>'name' = 'Dr. Cert' and pg_temp.ce_context()->'items' = '[]'::jsonb, 'signer and empty list');
select pg_temp.ce_assert(pg_temp.ce_call('context', '{"patient":"ce900000-0000-4000-8000-000000000002"}')->'email' = 'null'::jsonb, 'no address without account');
select pg_temp.ce_denied($$select pg_temp.ce_call('create', pg_temp.ce_args(9, 'fritt', 'a@example.invalid') || '{"patient":"ce900000-0000-4000-8000-000000000002"}')$$, '22023', 'unverified patient');
select pg_temp.ce_assert(pg_temp.ce_call('create', pg_temp.ce_args(1, 'sjukintyg', ' New@Example.invalid '))->>'recipient' = 'new@example.invalid', 'create normalises the address');
select pg_temp.ce_assert(pg_temp.ce_context()->>'email' = 'new@example.invalid', 'entered address is saved on the patient');
select pg_temp.ce_denied($$select pg_temp.ce_call('create', pg_temp.ce_args(1, 'sjukintyg', 'a@example.invalid'))$$, '22023', 'same id twice');
select pg_temp.ce_denied($$select pg_temp.ce_call('retry', pg_temp.ce_args(1, 'sjukintyg', 'a@example.invalid'))$$, '22023', 'still sending');
select pg_temp.ce_call('result', pg_temp.ce_args(1, '', '') || '{"sent":false}');
select pg_temp.ce_assert(pg_temp.ce_context()->'items'->0->>'status' = 'failed', 'failure is recorded');
select pg_temp.ce_assert(pg_temp.ce_call('retry', pg_temp.ce_args(1, '', 'other@example.invalid'))->>'recipient' = 'other@example.invalid', 'retry with new address');
select pg_temp.ce_call('result', pg_temp.ce_args(1, '', '') || '{"sent":true}');
select pg_temp.ce_assert(pg_temp.ce_context()->'items'->0->>'status' = 'sent' and pg_temp.ce_context()->'items'->0->>'sentAt' is not null, 'sent');
select pg_temp.ce_denied($$select pg_temp.ce_call('retry', pg_temp.ce_args(1, '', 'a@example.invalid'))$$, '22023', 'sent is final');
select pg_temp.ce_denied($$select pg_temp.ce_call('result', pg_temp.ce_args(1, '', '') || '{"sent":false}')$$, '22023', 'sent cannot become failed');
select pg_temp.ce_assert(length(pg_temp.ce_call('pdf', pg_temp.ce_args(1, '', ''))->>'pdf') = 200, 'stored pdf is readable');
select pg_temp.ce_assert(pg_temp.ce_call('create', pg_temp.ce_args(4, 'utlatande', 'a@example.invalid'))->>'template' = 'utlatande', 'a doctor signs a statement');

select pg_temp.ce_claims(2);
select pg_temp.ce_denied($$select pg_temp.ce_call('create', pg_temp.ce_args(2, 'sjukintyg', 'a@example.invalid'))$$, '22023', 'nurse cannot sign a medical certificate');
select pg_temp.ce_denied($$select pg_temp.ce_call('create', pg_temp.ce_args(5, 'utlatande', 'a@example.invalid'))$$, '22023', 'nurse cannot sign a statement');
select pg_temp.ce_assert(pg_temp.ce_call('create', pg_temp.ce_args(3, 'narvaro', 'a@example.invalid'))->>'signedBy' = 'Nurse Cert', 'nurse signs attendance');

select pg_temp.ce_claims(3);
select pg_temp.ce_denied($$select pg_temp.ce_context()$$, '42501', 'other clinic context');
select pg_temp.ce_denied($$select pg_temp.ce_call('pdf', pg_temp.ce_args(1, '', ''))$$, '42501', 'other clinic pdf');
select pg_temp.ce_denied($$select pg_temp.ce_call('pdf', pg_temp.ce_args(77, '', ''))$$, '42501', 'unknown id');
select pg_temp.ce_claims(4);
select pg_temp.ce_denied($$select pg_temp.ce_context()$$, '42501', 'patient account');
select pg_temp.ce_denied($$select * from clinical_private.certificates$$, '42501', 'no direct table access');
reset role;
select pg_temp.ce_assert((select count(*) from clinical_private.audit where action = 'certificate.send' and patient_id = 'ce900000-0000-4000-8000-000000000001') = 1, 'send is audited');
select 'certificates passed' as result;
