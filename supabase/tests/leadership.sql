-- Execute inside a transaction and roll back. Synthetic accounts only.
-- Users: 1 administrator, 2 doctor (not an administrator), 3 administrator in another clinic.
create function pg_temp.ld_assert(condition boolean, label text) returns void language plpgsql as $$
begin if condition is distinct from true then raise exception 'Failed: %', label; end if; end $$;
create function pg_temp.ld_denied(statement text, state text, label text) returns void language plpgsql as $$
begin
  execute statement;
  raise exception 'Unexpected success: %', label;
exception when others then
  if sqlstate is distinct from state then raise; end if;
end $$;
create function pg_temp.ld_claims(n integer) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', 'c6000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'session_id', 'c7000000-0000-4000-8000-' || lpad(n::text, 12, '0'),
    'aal', 'aal1', 'amr', jsonb_build_array(jsonb_build_object('method', 'password')))::text, true);
end $$;
create function pg_temp.ld_list() returns jsonb language sql as $$select public.clinician_leadership('c8000000-0000-4000-8000-000000000001')$$;
create function pg_temp.ld_role(r text) returns jsonb language sql as $$
  select c from jsonb_array_elements(pg_temp.ld_list()) c where c->>'role' = r
$$;
update clinical_private.portal_settings set mfa_required = false;
insert into auth.users(id, email, email_confirmed_at)
select ('c6000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'leadership-' || n || '@example.invalid', now() from generate_series(1, 3) n;
insert into auth.sessions(id, user_id)
select ('c7000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, ('c6000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid from generate_series(1, 3) n;
insert into clinical_private.organizations(id, name) values
  ('c8000000-0000-4000-8000-000000000001', 'Leadership clinic'), ('c8000000-0000-4000-8000-000000000002', 'Other clinic');
insert into clinical_private.administrators(user_id, organization_id, display_name) values
  ('c6000000-0000-4000-8000-000000000001', 'c8000000-0000-4000-8000-000000000001', 'Admin A'),
  ('c6000000-0000-4000-8000-000000000003', 'c8000000-0000-4000-8000-000000000002', 'Admin B');
insert into clinical_private.staff(user_id, organization_id, display_name, role) values
  ('c6000000-0000-4000-8000-000000000002', 'c8000000-0000-4000-8000-000000000001', 'Dr. Lead', 'doctor');

set local role authenticated;
select pg_temp.ld_claims(1);
select pg_temp.ld_assert(jsonb_array_length(pg_temp.ld_list()) = 0, 'nothing set yet');
select pg_temp.ld_denied($$select public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','president','Alex',0)$$, '22023', 'unknown title');
select pg_temp.ld_assert(public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','ceo','Hanni Halabi',0)->>'ok' = 'true', 'first save');
select pg_temp.ld_assert(pg_temp.ld_role('ceo')->>'name' = 'Hanni Halabi' and (pg_temp.ld_role('ceo')->>'revision')::int = 1, 'ceo is set at revision 1');
select pg_temp.ld_denied($$select public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','ceo','Someone Else',0)$$, '40001', 'stale revision rejected');
select pg_temp.ld_assert(public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','ceo','  ',1)->>'name' = '', 'blank name clears the title');
select pg_temp.ld_assert((pg_temp.ld_role('ceo')->>'revision')::int = 2, 'revision advances on the second save');
select pg_temp.ld_assert(public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','cfo','Anna Dahl',0)->>'ok' = 'true', 'cfo can be set');
select pg_temp.ld_assert(public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','investor','Nordic Ventures',0)->>'ok' = 'true', 'the venture-capital investor can be set');
select pg_temp.ld_assert(jsonb_array_length(pg_temp.ld_list()) = 3, 'coo/cmo/cto stay unset while ceo/cfo/investor are written');

select pg_temp.ld_claims(2);
select pg_temp.ld_denied($$select public.clinician_leadership('c8000000-0000-4000-8000-000000000001')$$, '42501', 'a doctor cannot read the leadership list');
select pg_temp.ld_denied($$select public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','coo','Someone',0)$$, '42501', 'a doctor cannot set a title');

select pg_temp.ld_claims(3);
select pg_temp.ld_denied($$select public.clinician_set_leadership('c8000000-0000-4000-8000-000000000001','coo','Cross clinic',0)$$, '42501', 'an administrator of another clinic cannot set it');
reset role;
select pg_temp.ld_assert((select count(*) = 4 from clinical_private.administration_audit
  where action = 'administration.leadership' and organization_id = 'c8000000-0000-4000-8000-000000000001'), 'every successful change to this clinic is audited');
select 'Leadership tests passed: admin-only read and write, per-clinic isolation, optimistic concurrency, blank clears.' as result;
