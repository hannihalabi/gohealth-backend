-- Company leadership shown above the organisation chart: CEO, COO, CMO and CTO. These are display labels only —
-- holding one of them grants no portal access; access still comes from the person's own staff or administrator role.
create table clinical_private.leadership (
  organization_id uuid not null references clinical_private.organizations(id),
  role text not null check (role in ('ceo', 'coo', 'cmo', 'cto')),
  name text not null default '' check (length(name) <= 160),
  revision integer not null default 1 check (revision > 0),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id),
  primary key (organization_id, role)
);
alter table clinical_private.leadership enable row level security;
revoke all on clinical_private.leadership from public, anon, authenticated;

create function clinical_private.leadership_overview(org uuid) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare actor uuid := clinical_private.live_actor();
begin
  if not clinical_private.portal_assurance_sufficient()
    or not exists (select 1 from clinical_private.administrators where organization_id = org and user_id = actor and active)
  then raise exception 'Administrator required' using errcode = '42501'; end if;
  perform clinical_private.take_request(actor);
  return coalesce((
    select jsonb_agg(jsonb_build_object('role', role, 'name', name, 'revision', revision)
      order by array_position(array['ceo', 'coo', 'cmo', 'cto'], role))
    from clinical_private.leadership where organization_id = org
  ), '[]'::jsonb);
end $$;
revoke all on function clinical_private.leadership_overview(uuid) from public, anon, authenticated;
grant execute on function clinical_private.leadership_overview(uuid) to authenticated;
create function public.clinician_leadership(p_organization_id uuid) returns jsonb
language sql security invoker set search_path = pg_catalog as $$select clinical_private.leadership_overview(p_organization_id)$$;
revoke all on function public.clinician_leadership(uuid) from public, anon;
grant execute on function public.clinician_leadership(uuid) to authenticated;

-- Sets one title's name. An empty name clears it back to vacant. Optimistic concurrency, like the care team editor.
create function clinical_private.set_leadership(org uuid, p_role text, p_name text, expected_revision integer) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare actor uuid := clinical_private.live_actor(); current_revision integer; cleaned text := nullif(btrim(p_name), '');
begin
  if not clinical_private.portal_assurance_sufficient()
    or not exists (select 1 from clinical_private.administrators where organization_id = org and user_id = actor and active)
  then raise exception 'Administrator required' using errcode = '42501'; end if;
  if p_role not in ('ceo', 'coo', 'cmo', 'cto') then raise exception 'Invalid role' using errcode = '22023'; end if;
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
revoke all on function clinical_private.set_leadership(uuid, text, text, integer) from public, anon, authenticated;
grant execute on function clinical_private.set_leadership(uuid, text, text, integer) to authenticated;
create function public.clinician_set_leadership(p_organization_id uuid, p_role text, p_name text, p_revision integer) returns jsonb
language sql security invoker set search_path = pg_catalog as $$select clinical_private.set_leadership(p_organization_id, p_role, p_name, p_revision)$$;
revoke all on function public.clinician_set_leadership(uuid, text, text, integer) from public, anon;
grant execute on function public.clinician_set_leadership(uuid, text, text, integer) to authenticated;
