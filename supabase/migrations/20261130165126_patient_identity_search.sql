-- Extend the existing clinic-scoped directory with Swedish personal number matching.
create or replace function clinical_private.patient_directory(p_query text, p_scope text) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare
  actor uuid := clinical_private.live_actor();
  n integer;
  search_term text := btrim(coalesce(p_query, ''));
  search_digits text := case
    when search_term ~ '^([0-9]{6,12}|[0-9]{6,8}[-+ ][0-9]{0,4})$'
    then translate(search_term, '-+ ', '')
  end;
begin
  if not clinical_private.portal_assurance_sufficient() then
    raise exception 'Staff authentication required' using errcode = '42501';
  end if;
  if p_scope is null or p_scope not in ('mine', 'all') or length(coalesce(p_query, '')) > 120 then
    raise exception 'Invalid directory request' using errcode = '22023';
  end if;
  delete from clinical_private.request_limits where actor_id = actor and bucket < date_trunc('minute', now()) - interval '1 minute';
  insert into clinical_private.request_limits values (actor, date_trunc('minute', now()), 1)
  on conflict (actor_id, bucket) do update set requests = clinical_private.request_limits.requests + 1 returning requests into n;
  if n > 120 then raise exception 'Request limit' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.display_name, x.id) from (
    select p.id, p.display_name, p.identity_label, p.identity_verified, p.last_sync_at,
      exists (select 1 from clinical_private.assignments a
        join clinical_private.staff s on s.user_id = a.clinician_id and s.organization_id = a.organization_id
        where a.patient_id = p.id and a.organization_id = op.organization_id and a.clinician_id = actor and a.active and s.active) as assigned_to_me,
      clinical_private.care_organization(actor, p.id) is not null as can_open,
      coalesce((select jsonb_agg(s2.display_name order by s2.display_name) from clinical_private.assignments a2
        join clinical_private.staff s2 on s2.user_id = a2.clinician_id and s2.organization_id = a2.organization_id
        where a2.patient_id = p.id and a2.organization_id = op.organization_id and a2.active and s2.active and s2.role = 'doctor'), '[]'::jsonb) as doctors
    from clinical_private.organization_patients op
    join clinical_private.patients p on p.id = op.patient_id
    cross join lateral (select case
      when p.identity_label ~ '^([0-9]{10}|[0-9]{12}|[0-9]{6}[-+ ][0-9]{4}|[0-9]{8}[-+ ][0-9]{4})$'
      then translate(p.identity_label, '-+ ', '')
    end as digits) identity_number
    where op.active
      and exists (select 1 from clinical_private.staff s where s.user_id = actor and s.organization_id = op.organization_id and s.active)
      and (p_scope = 'all' or exists (select 1 from clinical_private.assignments a
        join clinical_private.staff s on s.user_id = a.clinician_id and s.organization_id = a.organization_id
        where a.patient_id = p.id and a.organization_id = op.organization_id and a.clinician_id = actor and a.active and s.active))
      and (
        search_term = '' or p.identity_label = search_term or position(lower(search_term) in lower(p.display_name)) > 0
        or case length(search_digits)
          when 12 then identity_number.digits = search_digits
            or (length(identity_number.digits) = 10 and identity_number.digits = right(search_digits, 10))
          when 10 then right(identity_number.digits, 10) = search_digits
          else starts_with(identity_number.digits, search_digits)
            or starts_with(right(identity_number.digits, 10), search_digits)
            or (length(identity_number.digits) = 10 and length(search_digits) between 8 and 9
              and search_digits ~ '^(18|19|20)' and starts_with(identity_number.digits, substring(search_digits from 3)))
        end
      )
    order by p.display_name, p.id limit 200) x), '[]'::jsonb);
end $$;
