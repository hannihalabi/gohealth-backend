-- Read-only fingerprint of the GoHealth schema: functions, columns, policies, table access, indexes, triggers,
-- storage buckets and the portal MFA setting. It reads structure only, never patient rows.
-- Run it against production (Supabase SQL editor) and compare with `npm run fingerprint`:
--   npm run fingerprint -- --compare production.json
with ours(nsp) as (values ('public'), ('clinical_private'), ('care_private'), ('imaging_private')),
fn as (
  select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as k,
    left(md5(pg_get_functiondef(p.oid)), 12) || ' ' || coalesce((select string_agg(a.grantee::regrole::text, ',' order by a.grantee::regrole::text)
      from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where a.privilege_type = 'EXECUTE' and a.grantee::regrole::text in ('anon', 'authenticated', '-')), '') as v
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in (select nsp from ours) and p.proname <> 'rls_auto_enable'),
col as (
  select table_schema || '.' || table_name as k,
    left(md5(string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, ''), ',' order by column_name)), 12) as v
  from information_schema.columns where table_schema in (select nsp from ours) group by 1),
pol as (
  select schemaname || '.' || tablename || '.' || policyname as k,
    left(md5(cmd || ':' || roles::text || ':' || coalesce(qual, '') || ':' || coalesce(with_check, '')), 12) as v
  from pg_policies where schemaname in (select nsp from ours) or schemaname = 'storage'),
acl as (
  select n.nspname || '.' || c.relname as k,
    'rls=' || c.relrowsecurity::text || ' ' || coalesce((select string_agg(a.grantee::regrole::text || ':' || a.privilege_type, ','
      order by a.grantee::regrole::text, a.privilege_type) from aclexplode(c.relacl) a
      where a.grantee::regrole::text in ('anon', 'authenticated', '-')), '') as v
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in (select nsp from ours) and c.relkind in ('r', 'v', 'm', 'p')),
idx as (
  select schemaname || '.' || indexname as k, left(md5(indexdef), 12) as v
  from pg_indexes where schemaname in (select nsp from ours)),
trg as (
  select t.tgrelid::regclass::text || '.' || t.tgname as k, left(md5(pg_get_triggerdef(t.oid)), 12) as v
  from pg_trigger t join pg_proc p on p.oid = t.tgfoid
  where not t.tgisinternal and p.pronamespace::regnamespace::text in (select nsp from ours)),
bucket as (
  select id as k, public::text || ' ' || coalesce(file_size_limit::text, '') || ' ' || coalesce(array_to_string(allowed_mime_types, ','), '') as v
  from storage.buckets)
select jsonb_build_object(
  'functions', (select jsonb_object_agg(k, v) from fn),
  'columns', (select jsonb_object_agg(k, v) from col),
  'policies', (select jsonb_object_agg(k, v) from pol),
  'table_access', (select jsonb_object_agg(k, v) from acl),
  'indexes', (select jsonb_object_agg(k, v) from idx),
  'triggers', (select jsonb_object_agg(k, v) from trg),
  'storage_buckets', (select jsonb_object_agg(k, v) from bucket),
  'settings', jsonb_build_object('portal_mfa_required', (select mfa_required from clinical_private.portal_settings where singleton))
) as fingerprint;
