-- A closed conversation is a historical record, not something every doctor in the clinic needs for coverage:
-- unlike a live conversation (clinic-wide, for continuity), an archived one only stays visible to whoever is
-- individually connected to it — the patient's active assignment, or someone who actually wrote in it.
create or replace function clinical_private.message_inbox(p_action text) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare actor uuid := clinical_private.live_actor(); result jsonb;
begin
  if not clinical_private.portal_assurance_sufficient()
    or not exists (select 1 from clinical_private.staff where user_id = actor and active)
  then raise exception 'Staff authentication required' using errcode = '42501'; end if;
  if p_action is null or p_action not in ('list', 'poll') then raise exception 'Invalid action' using errcode = '22023'; end if;
  perform clinical_private.take_request(actor);
  with conv as (
    select m.patient_id, m.organization_id,
      count(*) filter (where m.sender = 'patient' and m.handled_at is null) as waiting,
      max(m.created_at) as last_at, bool_and(m.archived_at is not null) as archived, max(m.archived_at) as archived_at
    from clinical_private.patient_messages m
    join clinical_private.staff me on me.user_id = actor and me.active and me.organization_id = m.organization_id
    group by m.patient_id, m.organization_id
  ), visible as (
    select c.*, p.display_name, p.identity_label,
      (exists (select 1 from clinical_private.assignments a where a.patient_id = c.patient_id and a.organization_id = c.organization_id
                and a.clinician_id = actor and a.active)
        or exists (select 1 from clinical_private.patient_messages x where x.patient_id = c.patient_id
                and x.organization_id = c.organization_id and x.author_id = actor)) as mine
    from conv c join clinical_private.patients p on p.id = c.patient_id
    where clinical_private.care_organization(actor, c.patient_id) = c.organization_id
  ), scoped as (
    select * from visible where not archived or mine
  )
  select case when p_action = 'poll' then
      jsonb_build_object('marker', concat_ws('|', count(*), max(last_at), sum(waiting), max(archived_at)),
        'waiting', count(*) filter (where mine and waiting > 0))
    else jsonb_build_object('waiting', count(*) filter (where mine and waiting > 0),
      'conversations', coalesce(jsonb_agg(jsonb_build_object('patient_id', v.patient_id, 'display_name', v.display_name,
          'identity_label', v.identity_label, 'mine', v.mine, 'waiting', v.waiting, 'last_at', v.last_at,
          'archived', v.archived, 'archived_at', v.archived_at, 'last_sender', l.sender, 'last_kind', l.kind, 'last_body', l.body)
        order by (v.waiting > 0) desc, v.last_at desc), '[]'::jsonb))
    end into result
  from scoped v
  left join lateral (select x.sender, x.kind, left(x.body, 200) as body from clinical_private.patient_messages x
    where x.patient_id = v.patient_id and x.organization_id = v.organization_id order by x.created_at desc, x.id desc limit 1) l on true;
  if p_action = 'list' then insert into clinical_private.audit (actor_id, action) values (actor, 'messages.inbox'); end if;
  return result;
end $$;
