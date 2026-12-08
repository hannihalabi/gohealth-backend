-- Adds CFO and the venture-capital investor (the apex funder, shown above the CEO) to the leadership titles.
alter table clinical_private.leadership drop constraint leadership_role_check;
alter table clinical_private.leadership add constraint leadership_role_check
  check (role in ('ceo', 'coo', 'cmo', 'cfo', 'cto', 'investor'));

create or replace function clinical_private.leadership_overview(org uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare actor uuid := clinical_private.live_actor();
begin
  if not clinical_private.portal_assurance_sufficient()
    or not exists (select 1 from clinical_private.administrators where organization_id = org and user_id = actor and active)
  then raise exception 'Administrator required' using errcode = '42501'; end if;
  perform clinical_private.take_request(actor);
  return coalesce((
    select jsonb_agg(jsonb_build_object('role', role, 'name', name, 'revision', revision)
      order by array_position(array['investor', 'ceo', 'coo', 'cmo', 'cfo', 'cto'], role))
    from clinical_private.leadership where organization_id = org
  ), '[]'::jsonb);
end $$;

create or replace function clinical_private.set_leadership(org uuid, p_role text, p_name text, expected_revision integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare actor uuid := clinical_private.live_actor(); current_revision integer; cleaned text := nullif(btrim(p_name), '');
begin
  if not clinical_private.portal_assurance_sufficient()
    or not exists (select 1 from clinical_private.administrators where organization_id = org and user_id = actor and active)
  then raise exception 'Administrator required' using errcode = '42501'; end if;
  if p_role not in ('ceo', 'coo', 'cmo', 'cfo', 'cto', 'investor') then raise exception 'Invalid role' using errcode = '22023'; end if;
  if cleaned is not null and length(cleaned) > 160 then raise exception 'Name too long' using errcode = '22023'; end if;
  perform clinical_private.take_request(actor);
  perform pg_advisory_xact_lock(hashtextextended('leadership:' || org::text || ':' || p_role, 0));
  select revision into current_revision from clinical_private.leadership where organization_id = org and role = p_role;
  if expected_revision is null or expected_revision < 0 or coalesce(current_revision, 0) <> expected_revision
  then raise exception 'Revision conflict' using errcode = '40001'; end if;
  insert into clinical_private.leadership(organization_id, role, name, updated_by) values (org, p_role, coalesce(cleaned, ''), actor)
  on conflict (organization_id, role) do update set name = excluded.name,
    revision = clinical_private.leadership.revision + 1, updated_at = now(), updated_by = actor;
  insert into clinical_private.administration_audit(organization_id, actor_id, action, details)
  values (org, actor, 'administration.leadership', jsonb_build_object('role', p_role, 'name', cleaned));
  return jsonb_build_object('ok', true, 'name', coalesce(cleaned, ''));
end $$;
