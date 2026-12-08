-- Certificates ("Skriv intyg"): a signed PDF per patient, e-mailed by the portal server.
-- The PDF is kept as part of the care documentation. Every read, creation and send is audited.
alter table clinical_private.patients add column contact_email text
  check (contact_email is null or (length(contact_email) between 3 and 254 and contact_email like '%_@_%'));

create table clinical_private.certificates (
  id uuid primary key,
  patient_id uuid not null references clinical_private.patients,
  organization_id uuid not null references clinical_private.organizations,
  template text not null check (template in ('sjukintyg', 'friskintyg', 'narvaro', 'reseintyg', 'fritt')),
  title text not null check (length(title) between 1 and 160),
  recipient text not null check (length(recipient) between 3 and 254 and recipient like '%_@_%'),
  pdf text not null check (length(pdf) between 100 and 400000),
  status text not null default 'sending' check (status in ('sending', 'sent', 'failed')),
  signed_by uuid not null references auth.users(id),
  signer_name text not null,
  clinic_name text not null,
  created_at timestamptz not null default now(),
  attempted_at timestamptz not null default now(),
  sent_at timestamptz,
  check ((status = 'sent') = (sent_at is not null))
);
create index certificates_patient on clinical_private.certificates(patient_id, created_at desc);
alter table clinical_private.certificates enable row level security;
revoke all on clinical_private.certificates from public, anon, authenticated;

create function clinical_private.certificates(p_action text, args jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog as $$
declare actor uuid := clinical_private.live_actor(); pid uuid; org uuid; me clinical_private.staff;
  pat clinical_private.patients; cert clinical_private.certificates; result jsonb; new_recipient text;
begin
  if not clinical_private.portal_assurance_sufficient()
    or not exists (select 1 from clinical_private.staff where user_id = actor and active)
  then raise exception 'Staff authentication required' using errcode = '42501'; end if;
  if p_action is null or p_action not in ('context', 'create', 'retry', 'result', 'pdf') then
    raise exception 'Invalid action' using errcode = '22023'; end if;
  perform clinical_private.take_request(actor);

  if p_action in ('context', 'create') then
    pid := (args->>'patient')::uuid;
  else
    select * into cert from clinical_private.certificates where id = (args->>'id')::uuid for update;
    pid := cert.patient_id;
  end if;
  org := clinical_private.care_organization(actor, pid);
  if org is null or (cert.id is not null and cert.organization_id <> org) then
    raise exception 'Active care relation required' using errcode = '42501'; end if;
  select * into me from clinical_private.staff where user_id = actor and organization_id = org and active;
  if me.role not in ('doctor', 'nurse') then raise exception 'Role not allowed' using errcode = '42501'; end if;
  select * into pat from clinical_private.patients where id = pid;

  if p_action = 'context' then
    select jsonb_build_object(
      'patient', jsonb_build_object('name', pat.display_name, 'identity', pat.identity_label, 'verified', pat.identity_verified),
      'signer', jsonb_build_object('name', me.display_name, 'role', me.role),
      'clinic', (select name from clinical_private.organizations where id = org),
      -- An address entered for certificates wins over the app account's confirmed address.
      'email', coalesce(pat.contact_email,
        (select u.email from auth.users u where u.id = pat.account_id and u.email_confirmed_at is not null)),
      'items', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'template', c.template, 'title', c.title,
          'recipient', c.recipient, 'status', c.status, 'signedBy', c.signer_name,
          'createdAt', clinical_private.iso_utc(c.created_at), 'sentAt', clinical_private.iso_utc(c.sent_at)) order by c.created_at desc)
        from clinical_private.certificates c where c.patient_id = pid and c.organization_id = org), '[]'::jsonb)) into result;
    insert into clinical_private.audit (actor_id, patient_id, action) values (actor, pid, 'certificate.list');
    return result;
  end if;

  if p_action = 'pdf' then
    insert into clinical_private.audit (actor_id, patient_id, action) values (actor, pid, 'certificate.read');
    return jsonb_build_object('pdf', cert.pdf, 'template', cert.template,
      'issued', to_char(cert.created_at at time zone 'Europe/Stockholm', 'YYYY-MM-DD'));
  end if;

  if p_action = 'result' then
    if cert.status <> 'sending' then raise exception 'Invalid state' using errcode = '22023'; end if;
    if (args->>'sent')::boolean then
      update clinical_private.certificates set status = 'sent', sent_at = now() where id = cert.id;
      insert into clinical_private.audit (actor_id, patient_id, action) values (actor, pid, 'certificate.send');
    else
      update clinical_private.certificates set status = 'failed' where id = cert.id;
      insert into clinical_private.audit (actor_id, patient_id, action) values (actor, pid, 'certificate.send_failed');
    end if;
    return jsonb_build_object('ok', true);
  end if;

  -- create or retry: both end with a certificate in 'sending' that the server then mails.
  if not pat.identity_verified then raise exception 'Verified identity required' using errcode = '22023'; end if;
  new_recipient := lower(btrim(args->>'recipient'));
  if p_action = 'create' then
    if me.role <> 'doctor' and args->>'template' is distinct from 'narvaro' then
      raise exception 'Role not allowed' using errcode = '22023'; end if;
    -- The id comes from the browser, so pressing Send twice can never create two certificates.
    if exists (select 1 from clinical_private.certificates where id = (args->>'id')::uuid) then
      raise exception 'Certificate already sent' using errcode = '22023'; end if;
    insert into clinical_private.certificates (id, patient_id, organization_id, template, title, recipient, pdf,
        signed_by, signer_name, clinic_name)
      values ((args->>'id')::uuid, pid, org, args->>'template', args->>'title', new_recipient, args->>'pdf',
        actor, me.display_name, (select name from clinical_private.organizations where id = org))
      returning * into cert;
    insert into clinical_private.audit (actor_id, patient_id, action) values (actor, pid, 'certificate.sign');
  else
    if cert.status = 'sent' then raise exception 'Certificate already sent' using errcode = '22023'; end if;
    if cert.status = 'sending' and cert.attempted_at > now() - interval '2 minutes' then
      raise exception 'Certificate sending' using errcode = '22023'; end if;
    -- Only whoever signed it, or a doctor in the clinic, may send it again.
    if cert.signed_by <> actor and me.role <> 'doctor' then
      raise exception 'Role not allowed' using errcode = '22023'; end if;
    update clinical_private.certificates set status = 'sending', recipient = new_recipient, attempted_at = now()
      where id = cert.id returning * into cert;
  end if;
  update clinical_private.patients set contact_email = cert.recipient where id = pid and contact_email is distinct from cert.recipient;
  return jsonb_build_object('pdf', cert.pdf, 'template', cert.template, 'recipient', cert.recipient,
    'signedBy', cert.signer_name, 'clinic', cert.clinic_name,
    'issued', to_char(cert.created_at at time zone 'Europe/Stockholm', 'YYYY-MM-DD'));
end $$;
revoke all on function clinical_private.certificates(text, jsonb) from public, anon, authenticated;
grant execute on function clinical_private.certificates(text, jsonb) to authenticated;
create function public.clinician_certificates(p_action text, p_args jsonb) returns jsonb
language sql security invoker set search_path = pg_catalog as $$select clinical_private.certificates(p_action, p_args)$$;
revoke all on function public.clinician_certificates(text, jsonb) from public, anon;
grant execute on function public.clinician_certificates(text, jsonb) to authenticated;
