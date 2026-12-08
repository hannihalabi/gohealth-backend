-- Keep the same sample ID as the legacy iOS app so re-imports replace each day.
-- Only Apple Health daily snapshots can update an existing sample.
create or replace function clinical_private.automatic_health(action text,args jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor uuid:=clinical_private.live_actor(); pid uuid; item jsonb; rows jsonb; metrics jsonb; displays jsonb; series jsonb; night jsonb; cursor_at timestamptz; cursor_id uuid; n int; state text; metric text; mode text;
begin
 delete from clinical_private.request_limits where actor_id=actor and bucket<date_trunc('minute',now())-interval '1 minute';
 insert into clinical_private.request_limits values(actor,date_trunc('minute',now()),1)
 on conflict(actor_id,bucket) do update set requests=clinical_private.request_limits.requests+1 returning requests into n;
 if n>120 then raise exception 'Request limit' using errcode='42501';end if;
 if action='ingest' then
  select id into pid from clinical_private.patients where account_id=actor and identity_verified;
  if pid is null then raise exception 'Verified patient account required' using errcode='42501';end if;
  if jsonb_typeof(args->'samples') is distinct from 'array' or jsonb_array_length(args->'samples')>500
    or jsonb_typeof(args->'deleted') is distinct from 'array' or jsonb_array_length(args->'deleted')>500
    or jsonb_typeof(args->'display') is distinct from 'array' or jsonb_array_length(args->'display')>200
  then raise exception 'Invalid batch' using errcode='22023';end if;
  state:=args->>'state';
  if state is null or state not in ('syncing','complete','retrying') then raise exception 'Invalid sync state' using errcode='22023';end if;
  for item in select value from jsonb_array_elements(args->'samples') loop
   if item->>'kind' = 'steps' and (
     item->>'definition' is distinct from 'steps-daily' or item->>'unit' is distinct from 'count'
     or coalesce((item->>'value')::double precision between 0 and 999999, false) = false
     or (item->>'value')::double precision <> trunc((item->>'value')::double precision)
     or (item->'metadata'->>'observed_at') is null
     or (item->'metadata'->>'observed_at') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
     or (item->'metadata'->>'observed_at')::timestamptz > now() + interval '5 minutes'
     or (item->'metadata'->>'observed_at')::timestamptz < (item->>'end_at')::timestamptz
     or ((item->>'start_at')::timestamptz at time zone 'Europe/Stockholm')::time <> time '00:00'
     or ((item->>'end_at')::timestamptz at time zone 'Europe/Stockholm')::date <>
        ((item->>'start_at')::timestamptz at time zone 'Europe/Stockholm')::date
     or (item->>'end_at')::timestamptz <= (item->>'start_at')::timestamptz
   ) then raise exception 'Invalid daily steps' using errcode='22023';end if;
   if item->>'end_at' is null or item->>'start_at' is null or (item->>'end_at')::timestamptz>now()+interval '5 minutes'
     or (item->>'start_at') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$' or (item->>'end_at') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
     or jsonb_typeof(item->'metadata') is distinct from 'object'
   then raise exception 'Invalid sample/time' using errcode='22023';end if;
   if not exists(select 1 from clinical_private.health_sample_deletions where patient_id=pid and source_id=(item->>'source_id')::uuid) then
    insert into clinical_private.health_measurements as m(patient_id,source_id,kind,value,unit,start_at,end_at,source,definition,metadata)
    values(pid,(item->>'source_id')::uuid,item->>'kind',(item->>'value')::double precision,item->>'unit',(item->>'start_at')::timestamptz,(item->>'end_at')::timestamptz,item->>'source',item->>'definition',item->'metadata')
    on conflict(patient_id,source_id) do update
      set value=excluded.value,end_at=excluded.end_at,metadata=excluded.metadata,received_at=now()
      where m.kind='steps' and excluded.kind='steps' and m.definition='steps-daily' and m.deleted_at is null
        and m.start_at=excluded.start_at
        and (m.metadata->>'observed_at' is null or
             (excluded.metadata->>'observed_at')::timestamptz > (m.metadata->>'observed_at')::timestamptz);
   end if;
  end loop;
  insert into clinical_private.health_sample_deletions(patient_id,source_id)
   select pid,value::uuid from jsonb_array_elements_text(args->'deleted') on conflict do nothing;
  update clinical_private.health_measurements set deleted_at=now() where patient_id=pid and source_id in(select value::uuid from jsonb_array_elements_text(args->'deleted')) and deleted_at is null;
  update clinical_private.vitals set deleted_at=now() where patient_id=pid and source_id in(select value::uuid from jsonb_array_elements_text(args->'deleted')) and deleted_at is null;
  for item in select value from jsonb_array_elements(args->'display') loop
   if item->>'observed_at' is null or (item->>'observed_at')::timestamptz>now()+interval '5 minutes'
     or (item->>'observed_at') !~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
     or (nullif(item->>'measured_at',''))::timestamptz>now()+interval '5 minutes'
   then raise exception 'Invalid display time' using errcode='22023';end if;
   insert into clinical_private.app_health_values(event_id,patient_id,key,display_kind,title,section,value,unit,source,record_id,measured_at,observed_at)
   values((item->>'event_id')::uuid,pid,item->>'key',item->>'display_kind',item->>'title',item->>'section',item->>'value',item->>'unit',item->>'source',item->>'record_id',nullif(item->>'measured_at','')::timestamptz,(item->>'observed_at')::timestamptz)
   on conflict(patient_id,event_id) do nothing;
  end loop;
  insert into clinical_private.health_sync_status(patient_id,state) values(pid,state)
   on conflict(patient_id) do update set state=excluded.state,updated_at=now();
  update clinical_private.patients set last_sync_at=now() where id=pid;
  insert into clinical_private.audit(actor_id,patient_id,action) values(actor,pid,'patient.sync_all_app_values');
  return jsonb_build_object('ok',true);
 end if;
 pid:=(args->>'patient')::uuid;
 if not clinical_private.portal_assurance_sufficient() or clinical_private.care_organization(actor, pid) is null then raise exception 'Active clinical care relation required' using errcode='42501';end if;
 mode:=coalesce(args->>'mode','overview');metric:=args->>'kind';
 if mode='overview' then
  select coalesce(jsonb_agg(jsonb_build_object('kind',g.kind,'count',g.n,'first_at',g.first_at,'last_at',g.last_at,'latest',
   (select to_jsonb(v)-'patient_id' from (
    (select m.id,m.patient_id,m.source_id,m.kind,m.value,m.unit,m.start_at,m.end_at,m.source,m.definition,m.metadata,m.received_at
     from clinical_private.health_measurements m where m.patient_id=pid and m.kind=g.kind and m.deleted_at is null order by m.end_at desc,m.id desc limit 1)
    union all
    (select w.id,w.patient_id,w.source_id,w.kind,w.value,w.unit,w.start_at,w.end_at,w.source,w.definition,w.metadata,w.received_at
     from clinical_private.vitals w where w.patient_id=pid and w.kind=g.kind and w.deleted_at is null and not w.superseded
     and not exists(select 1 from clinical_private.health_sample_deletions d where d.patient_id=w.patient_id and d.source_id=w.source_id)
     order by w.end_at desc,w.id desc limit 1)
   ) v order by v.end_at desc,v.id desc limit 1)) order by g.kind),'[]') into metrics
  from (select x.kind,sum(x.n)::bigint n,min(x.first_at) first_at,max(x.last_at) last_at from (
    select k.kind,k.n,k.first_at,k.last_at from clinical_private.health_kind_summary k where k.patient_id=pid and k.n>0
    union all
    select v.kind,count(*),min(v.start_at),max(v.end_at) from clinical_private.vitals v
    where v.patient_id=pid and v.deleted_at is null and not v.superseded
      and not exists(select 1 from clinical_private.health_sample_deletions d where d.patient_id=v.patient_id and d.source_id=v.source_id)
    group by v.kind) x(kind,n,first_at,last_at) group by x.kind) g;
  select coalesce(jsonb_agg(to_jsonb(v)-'patient_id' order by v.section,v.title),'[]') into displays from (
   select distinct on (key) * from clinical_private.app_health_values where patient_id=pid and display_kind='current' order by key,received_order desc
  ) v;
  select coalesce(jsonb_agg(jsonb_build_object('key',key,'count',v.n,'first_at',first_at,'last_at',last_at,'title',title)),'[]') into series
  from (select key,count(*) n,min(coalesce(measured_at,observed_at)) first_at,max(coalesce(measured_at,observed_at)) last_at,max(title) title
   from clinical_private.app_health_values where patient_id=pid group by key) v;
  with latest as (
   select ((max(end_at) at time zone 'Europe/Stockholm')-interval '12 hours'-interval '1 microsecond')::date night_day from clinical_private.all_health_measurements where patient_id=pid and kind='sleep'
  ), bounds as (
   select night_day,(night_day+time '12:00') at time zone 'Europe/Stockholm' lo,((night_day+1)+time '12:00') at time zone 'Europe/Stockholm' hi from latest where night_day is not null
  ), merged as (
   select b.night_day,range_agg(tstzrange(greatest(v.start_at,b.lo),least(v.end_at,b.hi),'[)')) spans from bounds b
   join clinical_private.all_health_measurements v on v.patient_id=pid and v.kind='sleep' and v.start_at<b.hi and v.end_at>b.lo group by b.night_day
  ) select jsonb_build_object('day',night_day+1,'seconds',(select sum(extract(epoch from upper(x)-lower(x))) from unnest(spans) x)) into night from merged;
  insert into clinical_private.audit(actor_id,patient_id,action) values(actor,pid,'patient.all_app_values_overview');
  return jsonb_build_object('metrics',metrics,'display_values',displays,'display_series',series,'sleep_night',night,'sync',
   (select jsonb_build_object('state',s.state,'updated_at',s.updated_at) from clinical_private.health_sync_status s where s.patient_id=pid));
 end if;
 if mode not in ('raw','display') or metric is null or length(metric) not between 1 and 200 then raise exception 'Invalid history request' using errcode='22023';end if;
 if args->'cursor' is not null and args->'cursor'<>'null'::jsonb then
  cursor_at:=(args->'cursor'->>'at')::timestamptz;cursor_id:=(args->'cursor'->>'id')::uuid;
  if cursor_at is null or cursor_id is null then raise exception 'Invalid cursor' using errcode='22023';end if;
 end if;
 if mode='raw' then
  select coalesce(jsonb_agg(to_jsonb(v)-'patient_id' order by v.end_at desc,v.id desc),'[]') into rows from (
   (select m.id,m.patient_id,m.source_id,m.kind,m.value,m.unit,m.start_at,m.end_at,m.source,m.definition,m.metadata,m.received_at
    from clinical_private.health_measurements m where m.patient_id=pid and m.kind=metric and m.deleted_at is null
     and (m.end_at,m.id)<(coalesce(cursor_at,'infinity'::timestamptz),coalesce(cursor_id,'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)) order by m.end_at desc,m.id desc limit 201)
   union all
   (select w.id,w.patient_id,w.source_id,w.kind,w.value,w.unit,w.start_at,w.end_at,w.source,w.definition,w.metadata,w.received_at
    from clinical_private.vitals w where w.patient_id=pid and w.kind=metric and w.deleted_at is null and not w.superseded
     and not exists(select 1 from clinical_private.health_sample_deletions d where d.patient_id=w.patient_id and d.source_id=w.source_id)
     and (w.end_at,w.id)<(coalesce(cursor_at,'infinity'::timestamptz),coalesce(cursor_id,'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)) order by w.end_at desc,w.id desc limit 201)
   order by end_at desc,id desc limit 201
  ) v;
 else
  select coalesce(jsonb_agg(to_jsonb(v)-'patient_id' order by v.end_at desc,v.id desc),'[]') into rows from (
   select a.*,a.event_id id,a.observed_at end_at from clinical_private.app_health_values a where patient_id=pid and key=metric
   and (cursor_at is null or (observed_at,event_id)<(cursor_at,cursor_id)) order by observed_at desc,event_id desc limit 201
  ) v;
 end if;
 insert into clinical_private.audit(actor_id,patient_id,action) values(actor,pid,'patient.read_all_app_values');
 return jsonb_build_object('samples',case when jsonb_array_length(rows)>200 then rows-200 else rows end,
  'next',case when jsonb_array_length(rows)>200 then jsonb_build_object('at',rows->199->>'end_at','id',rows->199->>'id') else null end);
end $$;

-- Legacy daily samples end at midnight. Align their exclusive upper bound with
-- the recorded Swedish day so the daily rollup puts them on the correct date.
update clinical_private.vitals
set end_at = end_at - interval '1 second'
where kind = 'steps' and definition = 'steps-daily' and deleted_at is null and not superseded
  and end_at = ((calendar_day + 1)::timestamp at time zone 'Europe/Stockholm')
  and start_at < end_at - interval '1 second';

-- Calculate activity deviations only with a week of completed HealthKit days.
create or replace function clinical_private.patient_deviations(p_actor uuid) returns jsonb
language sql stable security definer set search_path = pg_catalog as $$
with pool as (
  select distinct p.id, p.display_name, p.last_sync_at
  from clinical_private.assignments a
  join clinical_private.staff s on s.user_id = a.clinician_id and s.organization_id = a.organization_id and s.active
  join clinical_private.patients p on p.id = a.patient_id
  where a.clinician_id = p_actor and a.active
), today as (select (now() at time zone 'Europe/Stockholm')::date as d),
win as (
  select h.*, case when h.day > t.d - 7 or (h.kind = 'steps' and h.day = t.d - 7) then 'recent' else 'base' end as w
  from clinical_private.health_daily h join pool on pool.id = h.patient_id cross join today t
  where h.day > t.d - 67 and h.day <= t.d and h.kind in ('resting-heart-rate', 'hrv', 'sleep', 'oxygen', 'steps')
    and (h.kind <> 'steps' or h.day < t.d)
), step_coverage as (
  select p.id as patient_id, max(h.day) filter (where h.kind = 'steps') as daily_day,
    max(h.day) filter (where h.kind = 'raw.steps') as raw_day
  from pool p join clinical_private.health_daily h on h.patient_id = p.id
  where h.kind in ('steps', 'raw.steps') and h.n > 0
  group by p.id
), stats as (
  select patient_id, kind,
    count(*) filter (where w = 'recent' and n > 0) as rn, count(*) filter (where w = 'base' and n > 0) as bn,
    sum(total) filter (where w = 'recent') / nullif(sum(n) filter (where w = 'recent'), 0) as rmean,
    sum(total) filter (where w = 'base') / nullif(sum(n) filter (where w = 'base'), 0) as bmean,
    avg(total) filter (where w = 'recent' and n > 0) as rday, avg(total) filter (where w = 'base' and n > 0) as bday,
    min(lo) filter (where w = 'recent') as rmin,
    count(*) filter (where w = 'recent' and seconds is not null) as rnights, count(*) filter (where w = 'base' and seconds is not null) as bnights,
    avg(seconds) filter (where w = 'recent') as rsleep, avg(seconds) filter (where w = 'base') as bsleep,
    max(day) filter (where w = 'recent') as last_day
  from win group by patient_id, kind
), labs as (
  -- The newest published value per analysis; custom analyses are told apart by name.
  select distinct on (r.patient_id, coalesce(nullif(o->>'code', 'custom'), 'custom:' || lower(o->>'name')))
    r.patient_id, r.id as record_id, o, (r.payload->>'sampledAt')::timestamptz as sampled,
    coalesce(nullif(o->>'code', 'custom'), 'custom:' || lower(o->>'name')) as analysis
  from clinical_private.records r join pool on pool.id = r.patient_id
  cross join lateral jsonb_array_elements(r.payload->'observations') o
  where r.kind = 'lab' and r.status = 'published' and r.superseded_at is null and r.annulled_at is null
    and r.published_at > now() - interval '90 days'
  order by r.patient_id, coalesce(nullif(o->>'code', 'custom'), 'custom:' || lower(o->>'name')), (r.payload->>'sampledAt')::timestamptz desc
), lab_values as (
  select l.*, replace(o->>'value', ',', '.')::numeric as v,
    case when jsonb_typeof(o->'referenceLow') = 'number' then (o->>'referenceLow')::numeric end as low,
    case when jsonb_typeof(o->'referenceHigh') = 'number' then (o->>'referenceHigh')::numeric end as high
  from labs l where o->>'comparator' = '=' and o->>'value' ~ '^-?[0-9]+([.,][0-9]+)?$'
), found as (
  select patient_id, 'resting-heart-rate' as rule, 'vitals' as category, 'warn' as severity, 'Stigande vilopuls' as title,
    round(rmean)::text || ' slag/min senaste 7 dagarna mot ' || round(bmean)::text || ' slag/min tidigare' as detail, last_day as at,
    'resting-heart-rate:' || to_char(last_day, 'IYYY-IW') as key, null::uuid as record_id,
    jsonb_build_object('recent', round(rmean::numeric, 1), 'base', round(bmean::numeric, 1), 'unit', 'slag/min', 'direction', 'up') as data
  from stats where kind = 'resting-heart-rate' and rn >= 3 and bn >= 14 and rmean - bmean >= 5 and rmean >= bmean * 1.1
  union all
  select patient_id, 'hrv', 'vitals', 'warn', 'Sjunkande HRV',
    round(rmean)::text || ' ms senaste 7 dagarna mot ' || round(bmean)::text || ' ms tidigare', last_day,
    'hrv:' || to_char(last_day, 'IYYY-IW'), null,
    jsonb_build_object('recent', round(rmean::numeric, 1), 'base', round(bmean::numeric, 1), 'unit', 'ms', 'direction', 'down')
  from stats where kind = 'hrv' and rn >= 3 and bn >= 14 and rmean <= bmean * 0.8
  union all
  select patient_id, 'sleep', 'vitals', 'info', 'Kortare sömn',
    replace(round((rsleep / 3600)::numeric, 1)::text, '.', ',') || ' tim per natt senaste veckan mot '
      || replace(round((bsleep / 3600)::numeric, 1)::text, '.', ',') || ' tim tidigare', last_day,
    'sleep:' || to_char(last_day, 'IYYY-IW'), null,
    jsonb_build_object('recent', round((rsleep / 3600)::numeric, 1), 'base', round((bsleep / 3600)::numeric, 1), 'unit', 'tim', 'direction', 'down')
  from stats where kind = 'sleep' and rnights >= 3 and bnights >= 14 and rsleep <= bsleep - 3600 and rsleep < 6.5 * 3600
  union all
  select patient_id, 'oxygen', 'vitals', case when rmin < 90 then 'high' else 'warn' end, 'Låg syremättnad',
    'Lägsta ' || round(rmin)::text || ' % senaste 7 dagarna', last_day,
    'oxygen:' || to_char(last_day, 'IYYY-IW'), null,
    jsonb_build_object('recent', round(rmin::numeric, 1), 'low', 92, 'unit', '%', 'direction', 'down')
  from stats where kind = 'oxygen' and rmin < 92
  union all
  select s.patient_id, 'steps', 'vitals', 'info', 'Minskad aktivitet',
    round(s.rday)::text || ' steg per dag senaste veckan mot ' || round(s.bday)::text || ' tidigare', s.last_day,
    'steps:' || to_char(s.last_day, 'IYYY-IW'), null,
    jsonb_build_object('recent', round(s.rday), 'base', round(s.bday), 'unit', 'steg/dag', 'direction', 'down')
  from stats s
  where s.kind = 'steps' and s.rn = 7 and s.bn >= 14 and s.rday <= s.bday * 0.6
  union all
  select c.patient_id, 'steps-sync', 'sync', 'info', 'Dygnssummor för steg saknas',
    case when c.daily_day is null then 'Inga delade dygnssummor.'
      else 'Senaste dygnssumma ' || to_char(c.daily_day, 'YYYY-MM-DD') || '.' end
      || ' Nyare råmätningar finns.',
    c.daily_day, 'steps-sync:' || coalesce(c.daily_day::text, 'missing'), null, '{}'::jsonb
  from step_coverage c cross join today t
  where c.raw_day >= t.d - 1 and (c.daily_day is null or c.daily_day < t.d - 1)
  union all
  select id, 'sync', 'sync', 'info', 'Ingen datasynk',
    'Senaste synk för ' || ((now() at time zone 'Europe/Stockholm')::date - (last_sync_at at time zone 'Europe/Stockholm')::date)::text || ' dagar sedan',
    (last_sync_at at time zone 'Europe/Stockholm')::date,
    'sync:' || ((last_sync_at at time zone 'Europe/Stockholm')::date)::text, null, '{}'::jsonb
  from pool where last_sync_at is not null and last_sync_at < now() - interval '14 days'
  union all
  select patient_id, 'lab', 'lab', 'warn', 'Provsvar utanför referens',
    (o->>'name') || ' ' || (o->>'value') || coalesce(' ' || nullif(o->>'unit', ''), ''), (sampled at time zone 'Europe/Stockholm')::date,
    'lab:' || record_id::text || ':' || analysis, record_id,
    jsonb_build_object('name', o->>'name', 'value', v, 'unit', nullif(o->>'unit', ''), 'low', low, 'high', high,
      'direction', case when low is not null and v < low then 'low' else 'high' end)
  from lab_values
  where (low is not null and v < low) or (high is not null and v > high)
)
select coalesce(jsonb_agg(jsonb_build_object('patient_id', f.patient_id, 'display_name', pool.display_name, 'rule', f.rule,
    'category', f.category, 'severity', f.severity, 'title', f.title, 'detail', f.detail, 'at', f.at, 'key', f.key,
    'record_id', f.record_id, 'data', f.data)
  order by case f.severity when 'high' then 0 when 'warn' then 1 else 2 end, f.at desc nulls last, pool.display_name), '[]'::jsonb)
from found f join pool on pool.id = f.patient_id
$$;
