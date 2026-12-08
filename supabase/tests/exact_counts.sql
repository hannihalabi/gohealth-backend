-- Execute inside a transaction and roll back. Synthetic accounts only.
-- A clinic with 130 patients, more than the lists carry: the totals must still be exact, also during a search.
-- Users: 1 administrator, 2 doctor, 3 unassigned nurse, 4 inactive doctor, 5 patient.
create function pg_temp.ec_assert(condition boolean, label text) returns void language plpgsql as $$
begin if condition is distinct from true then raise exception 'Failed: %', label; end if; end $$;
create function pg_temp.ec_denied(statement text, state text, label text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Unexpected success: %', label;
exception when others then
  if sqlstate is distinct from state then raise; end if;
end $$;
create function pg_temp.ec_claims(n integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', 'da000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'session_id', 'db000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'aal', 'aal1', 'amr', jsonb_build_array(jsonb_build_object('method', 'password')))::text, true);
end $$;
create function pg_temp.ec_snapshot(query text) returns jsonb language sql as $$
  select public.clinician_administration('snapshot', jsonb_build_object('organizationId', 'dc000000-0000-4000-8000-000000000001', 'query', query))
$$;
update clinical_private.portal_settings set mfa_required = false;
insert into auth.users(id, email, email_confirmed_at)
select ('da000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'counts-' || n || '@example.invalid', now() from generate_series(1, 5) n;
insert into auth.sessions(id, user_id)
select ('db000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('da000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 5) n;
insert into clinical_private.organizations(id, name) values
  ('dc000000-0000-4000-8000-000000000001', 'Counting clinic'), ('dc000000-0000-4000-8000-000000000002', 'Other clinic');
insert into clinical_private.administrators(user_id, organization_id, display_name) values
  ('da000000-0000-4000-8000-000000000001', 'dc000000-0000-4000-8000-000000000001', 'Admin');
insert into clinical_private.staff(user_id, organization_id, display_name, role, active) values
  ('da000000-0000-4000-8000-000000000002', 'dc000000-0000-4000-8000-000000000001', 'Dr. Busy', 'doctor', true),
  ('da000000-0000-4000-8000-000000000003', 'dc000000-0000-4000-8000-000000000001', 'Nurse', 'nurse', true),
  ('da000000-0000-4000-8000-000000000004', 'dc000000-0000-4000-8000-000000000001', 'Dr. Gone', 'doctor', false);
insert into clinical_private.patients(id, account_id, display_name, identity_label, identity_verified)
select ('dd000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
  case when n = 1 then 'da000000-0000-4000-8000-000000000005'::uuid end, 'Patient ' || lpad(n::text, 3, '0'), 'EC-' || n, n > 4
from generate_series(1, 131) n;
-- 130 active patients in the clinic, one inactive.
insert into clinical_private.organization_patients(organization_id, patient_id, active)
select 'dc000000-0000-4000-8000-000000000001', ('dd000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, n <= 130 from generate_series(1, 131) n;
-- The doctor has 120 of them (and the inactive one); the inactive doctor's assignment does not count as care.
insert into clinical_private.assignments(patient_id, organization_id, clinician_id)
select ('dd000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'dc000000-0000-4000-8000-000000000001', 'da000000-0000-4000-8000-000000000002'
from generate_series(1, 131) n where n <= 120 or n = 131;
insert into clinical_private.assignments(patient_id, organization_id, clinician_id) values
  ('dd000000-0000-4000-8000-000000000121', 'dc000000-0000-4000-8000-000000000001', 'da000000-0000-4000-8000-000000000004');
-- Patient 1 shares three metrics: two in the current table, one only in the older one. A deleted one does not count.
insert into clinical_private.health_measurements(patient_id, source_id, kind, value, unit, start_at, end_at, source, definition, metadata, deleted_at) values
  ('dd000000-0000-4000-8000-000000000001', gen_random_uuid(), 'hrv', 40, 'ms', now() - interval '1 hour', now() - interval '1 hour', 'Test', 'hrv', '{}', null),
  ('dd000000-0000-4000-8000-000000000001', gen_random_uuid(), 'hrv', 42, 'ms', now() - interval '2 hours', now() - interval '2 hours', 'Test', 'hrv', '{}', null),
  ('dd000000-0000-4000-8000-000000000001', gen_random_uuid(), 'oxygen', 97, '%', now() - interval '1 hour', now() - interval '1 hour', 'Test', 'oxygen', '{}', null),
  ('dd000000-0000-4000-8000-000000000001', gen_random_uuid(), 'weight', 70, 'kg', now() - interval '1 hour', now() - interval '1 hour', 'Test', 'weight', '{}', now());
insert into clinical_private.vitals(patient_id, source_id, kind, value, unit, start_at, end_at, source, definition) values
  ('dd000000-0000-4000-8000-000000000001', gen_random_uuid(), 'resting-heart-rate', 58, 'beats/min', now() - interval '1 hour', now() - interval '1 hour', 'Test', 'resting-heart-rate');
set local role authenticated;

select pg_temp.ec_claims(1);
select pg_temp.ec_assert(jsonb_array_length(pg_temp.ec_snapshot('')->'patients') = 100, 'the list itself is bounded');
select pg_temp.ec_assert(pg_temp.ec_snapshot('')->'totals' = '{"patients":130,"unassigned":10,"unverified":4}'::jsonb, 'totals cover the whole clinic');
select pg_temp.ec_assert((select jsonb_array_length(r->'patients') = 1 and r->'totals' = '{"patients":130,"unassigned":10,"unverified":4}'::jsonb
  from (select pg_temp.ec_snapshot('Patient 007') as r) x), 'a search does not change the totals');
select pg_temp.ec_assert((select (m->>'patient_count')::int = 120 from jsonb_array_elements(pg_temp.ec_snapshot('')->'members') m
  where m->>'display_name' = 'Dr. Busy'), 'patients per clinician, active patients only');
select pg_temp.ec_assert((select m->'patient_count' = 'null'::jsonb from jsonb_array_elements(pg_temp.ec_snapshot('')->'members') m
  where m->>'role' = 'admin'), 'administrators carry no patient count');

select pg_temp.ec_claims(2);
select pg_temp.ec_assert(public.clinician_patient_metric_count('dd000000-0000-4000-8000-000000000001') = 3, 'distinct shared metrics');
select pg_temp.ec_assert(public.clinician_patient_metric_count('dd000000-0000-4000-8000-000000000001')
  = jsonb_array_length(public.clinician_health_v3('dd000000-0000-4000-8000-000000000001')->'metrics'), 'same number as Vitalparametrar shows');
select pg_temp.ec_assert(public.clinician_patient_metric_count('dd000000-0000-4000-8000-000000000002') = 0, 'nothing shared');
select pg_temp.ec_claims(3);
select pg_temp.ec_denied($$select public.clinician_patient_metric_count('dd000000-0000-4000-8000-000000000001')$$, '42501', 'unassigned nurse');
reset role;
set local role anon;
select pg_temp.ec_denied($$select public.clinician_patient_metric_count('dd000000-0000-4000-8000-000000000001')$$, '42501', 'anonymous callers');
reset role;
select 'Exact count tests passed: clinic totals beyond the list limits, during a search, per clinician, and shared metrics.' as result;
