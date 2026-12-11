-- "Outside the perimeter? Send your real time."
--
-- At a strict site, a LIVE phone/portal punch that is confidently outside the radius is refused (too_far). An
-- employee who forgot to clock out before leaving could only wait for a manager. Now:
--
-- 1. portal_punch writes the refusal down itself (audit_log event geofence_refused: employee, company, site, IN/OUT,
--    distance, accuracy, radius; NO coordinates), at most 30 per employee per hour. Its answer does not change.
-- 2. portal_report_refused_punch(session, date, time, reason) files a normal missed-punch request with that evidence
--    attached. The type, the site and the evidence come from the server's own record of the refusal (the newest
--    unused one of the last 15 minutes), never from the phone. The manager approves or denies it in Requests as today.
--    Limits: reason required (3-300); not in the future; a clock-out not before the open clock-in and at most 16 h
--    back; a clock-in at most 2 h before the refusal and after the last clock-out; one pending request per shift;
--    one request per refusal; the same 5 pending / 10 per 24 h caps as portal_request_missed_punch.
-- 3. The evidence columns can only be written by that function (a trigger refuses them from any other writer, e.g.
--    a kiosk POST through secure-db).
-- 4. When such a request is approved (web, admin app or admin watch), the punch it created gets the review flag
--    from_refused_punch:<metres>, shown as a badge in Activity.
--
-- Not offered when location is off (location_required): location is the only evidence. Watch sessions cannot file
-- requests (_resolve_portal_session refuses them); the watch sends the employee to the phone.
-- portal_punch is changed by replacing one exact line in the live definition, like 20261113; the migration refuses to
-- run unless the live function is the expected one. CREATE OR REPLACE keeps the grants.

-- 1 -- evidence columns ------------------------------------------------------------------------------------------
alter table public.missed_punch_requests
  add column if not exists origin text,
  add column if not exists refusal_audit_id bigint,
  add column if not exists refused_at timestamptz,
  add column if not exists refused_distance_m double precision,
  add column if not exists refused_accuracy_m double precision,
  add column if not exists refused_radius_m integer,
  add column if not exists refused_site_id uuid;

alter table public.missed_punch_requests drop constraint if exists missed_punch_requests_origin_chk;
alter table public.missed_punch_requests add constraint missed_punch_requests_origin_chk
  check (origin is null or origin = 'geofence_refused');

comment on column public.missed_punch_requests.origin is
  'null = plain missed-punch report; geofence_refused = sent after a refused punch (portal_report_refused_punch)';

create unique index if not exists missed_punch_requests_refusal_uq
  on public.missed_punch_requests (refusal_audit_id) where refusal_audit_id is not null;

create index if not exists audit_log_geofence_refused_idx
  on public.audit_log ((detail->>'emp'), at desc) where event = 'geofence_refused';

-- 3 -- only portal_report_refused_punch may write the evidence ------------------------------------------------------
create or replace function public._missed_punch_evidence_guard()
returns trigger
language plpgsql
set search_path to 'public', 'extensions'
as $$
begin
  if coalesce(current_setting('pc.refused_punch_write', true), '') = 'on' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.origin is not null or new.refusal_audit_id is not null or new.refused_at is not null
       or new.refused_distance_m is not null or new.refused_accuracy_m is not null
       or new.refused_radius_m is not null or new.refused_site_id is not null then
      raise exception 'refused-punch evidence can only be written by portal_report_refused_punch' using errcode = '42501';
    end if;
  elsif new.origin is distinct from old.origin or new.refusal_audit_id is distinct from old.refusal_audit_id
     or new.refused_at is distinct from old.refused_at or new.refused_distance_m is distinct from old.refused_distance_m
     or new.refused_accuracy_m is distinct from old.refused_accuracy_m or new.refused_radius_m is distinct from old.refused_radius_m
     or new.refused_site_id is distinct from old.refused_site_id then
    raise exception 'refused-punch evidence cannot be changed' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public._missed_punch_evidence_guard() from public, anon, authenticated;

drop trigger if exists missed_punch_evidence_guard on public.missed_punch_requests;
create trigger missed_punch_evidence_guard
  before insert or update on public.missed_punch_requests
  for each row execute function public._missed_punch_evidence_guard();

-- 4 -- badge on the approved punch ---------------------------------------------------------------------------------
create or replace function public._missed_punch_refused_badge()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $$
begin
  update punches p
     set review_flags = coalesce(p.review_flags, '{}'::text[])
                        || ('from_refused_punch:' || coalesce(round(new.refused_distance_m)::bigint::text, ''))::text
   where p.id = new.punch_id
     and p.emp_id = new.emp_id
     and p.company_id = new.company_id
     and not exists (select 1 from unnest(coalesce(p.review_flags, '{}'::text[])) f where f like 'from_refused_punch%');
  return null;
end;
$$;
revoke all on function public._missed_punch_refused_badge() from public, anon, authenticated;

drop trigger if exists missed_punch_refused_badge on public.missed_punch_requests;
create trigger missed_punch_refused_badge
  after update of status, punch_id on public.missed_punch_requests
  for each row
  when (new.origin = 'geofence_refused' and new.status = 'approved' and new.punch_id is not null
        and (old.status is distinct from new.status or old.punch_id is distinct from new.punch_id))
  execute function public._missed_punch_refused_badge();

-- 1 -- portal_punch writes the refusal down ------------------------------------------------------------------------
do $mig$
declare
  v_proc regprocedure := 'public.portal_punch(text,text,uuid,date,text,timestamptz,double precision,double precision,double precision,uuid,uuid,bigint,text,bigint,text,text)'::regprocedure;
  v_def text;
  v_src_old text;
  v_old_txt text := E'        return query select false, ''too_far''::text, null::uuid, v_distance, false, null::text[], false, null::timestamptz, null::text; return;';
  v_new_txt text := E'        -- Written down by the server so the employee can send their real time with this evidence attached\n'
                 || E'        -- (portal_report_refused_punch). Distance, accuracy, radius only: no coordinates. At most 30 an hour.\n'
                 || E'        perform pg_advisory_xact_lock(hashtextextended(''geofence_refused:'' || v_emp::text, 0));\n'
                 || E'        if (select count(*) from audit_log a where a.event = ''geofence_refused'' and a.detail->>''emp'' = v_emp::text\n'
                 || E'              and a.at > now() - interval ''1 hour'') < 30 then\n'
                 || E'          insert into audit_log(event, detail) values (''geofence_refused'', jsonb_build_object(\n'
                 || E'            ''emp'', v_emp, ''co'', v_company_id, ''site'', v_site_id, ''type'', p_type,\n'
                 || E'            ''dist'', round(v_distance::numeric, 1), ''acc'', round(least(v_acc, 100000)::numeric, 1),\n'
                 || E'            ''radius'', v_geo_radius_m));\n'
                 || E'        end if;\n'
                 || v_old_txt;
begin
  if (select md5(replace(prosrc, E'\r', '')) from pg_proc where oid = v_proc) <> 'b7d7933c9f479372f1c44052b6fc4846' then
    raise exception 'portal_punch is not the expected live version; rewrite this migration against the current definition';
  end if;
  v_def := pg_get_functiondef(v_proc);
  v_src_old := (select replace(prosrc, E'\r', '') from pg_proc where oid = v_proc);
  if (length(v_def) - length(replace(v_def, v_old_txt, ''))) / length(v_old_txt) <> 1 then
    raise exception 'expected the too_far refusal exactly once';
  end if;
  execute replace(v_def, v_old_txt, v_new_txt);
  if (select md5(replace(prosrc, E'\r', '')) from pg_proc where oid = v_proc) <> md5(replace(v_src_old, v_old_txt, v_new_txt)) then
    raise exception 'portal_punch after the change is not the expected definition';
  end if;
  if has_function_privilege('authenticated', v_proc, 'execute') or not has_function_privilege('anon', v_proc, 'execute') then
    raise exception 'portal_punch grants changed';
  end if;
end
$mig$;

-- 2 -- the request ---------------------------------------------------------------------------------------------------
create or replace function public.portal_report_refused_punch(
  p_session text, p_date date, p_time text, p_reason text
)
returns table(id uuid, err text)
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $$
declare
  v_emp uuid; v_co uuid; v_name text; v_emp_remote boolean; v_co_remote boolean; v_tz text; v_at timestamptz;
  v_ref record; v_type text; v_site uuid; v_last record; v_reason text; v_new uuid;
begin
  -- Phone or portal session only: _resolve_portal_session refuses watch sessions.
  v_emp := public._resolve_portal_session(p_session);
  if v_emp is null then return query select null::uuid, 'not_authenticated'; return; end if;

  if p_date is null or p_time is null or p_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    return query select null::uuid, 'invalid_time'; return;
  end if;
  v_reason := nullif(btrim(regexp_replace(regexp_replace(left(coalesce(p_reason, ''), 600), '[[:cntrl:]]', ' ', 'g'), '\s+', ' ', 'g')), '');
  v_reason := left(v_reason, 300);
  if v_reason is null or char_length(v_reason) < 3 then
    return query select null::uuid, 'reason_required'; return;
  end if;

  select e.company_id, e.name, e.remote_punch_enabled into v_co, v_name, v_emp_remote from employees e where e.id = v_emp;
  if v_co is null then return query select null::uuid, 'no_company'; return; end if;
  select c.remote_punch_enabled, coalesce(nullif(c.digest_timezone, ''), 'America/Toronto')
    into v_co_remote, v_tz from companies c where c.id = v_co;
  if not coalesce(v_co_remote, false) then return query select null::uuid, 'remote_punch_disabled'; return; end if;
  if not coalesce(v_emp_remote, false) then return query select null::uuid, 'employee_not_authorized'; return; end if;

  -- One at a time per employee: parallel calls cannot slip past the counts or share a refusal.
  perform pg_advisory_xact_lock(hashtextextended('missed_request:' || v_emp::text, 0));

  -- The newest refusal of this employee in the last 15 minutes that no request uses yet.
  select a.id, a.at, a.detail into v_ref
    from audit_log a
   where a.event = 'geofence_refused' and a.detail->>'emp' = v_emp::text and a.at > now() - interval '15 minutes'
     and not exists (select 1 from missed_punch_requests r where r.refusal_audit_id = a.id)
   order by a.at desc, a.id desc
   limit 1;
  if v_ref.id is null then return query select null::uuid, 'no_refusal'; return; end if;
  v_type := v_ref.detail->>'type';
  if v_type is null or v_type not in ('IN', 'OUT') or (v_ref.detail->>'co') is distinct from v_co::text then
    return query select null::uuid, 'no_refusal'; return;
  end if;
  select s.id into v_site from sites s where s.id::text = v_ref.detail->>'site' and s.company_id = v_co;
  if v_site is null then return query select null::uuid, 'no_refusal'; return; end if;

  begin
    v_at := (p_date + p_time::time) at time zone v_tz;
  exception when others then
    v_tz := 'America/Toronto';
    v_at := (p_date + p_time::time) at time zone v_tz;
  end;
  if v_at > now() + interval '5 minutes' then return query select null::uuid, 'in_future'; return; end if;

  select p.type, p.punched_at, p.site_id into v_last
    from punches p where p.emp_id = v_emp and p.punched_at <= now() + interval '5 minutes'
   order by p.punched_at desc, p.id desc limit 1;

  if v_type = 'OUT' then
    if v_last.type is distinct from 'IN' then return query select null::uuid, 'not_in'; return; end if;
    -- The refusal must be at the site of the open clock-in, so the evidence and the approvers are the right ones.
    if v_last.site_id is not null and v_last.site_id <> v_site then
      return query select null::uuid, 'no_refusal'; return;
    end if;
    if v_at < v_last.punched_at then return query select null::uuid, 'before_clock_in'; return; end if;
    if v_at < now() - interval '16 hours' then return query select null::uuid, 'too_old'; return; end if;
    -- One pending clock-out request per shift (an overnight shift counts once).
    if exists (select 1 from missed_punch_requests r
                where r.emp_id = v_emp and r.status = 'pending' and r.type = 'OUT'
                  and ((r.requested_date + r.requested_time) at time zone v_tz) >= v_last.punched_at) then
      return query select null::uuid, 'already_requested'; return;
    end if;
  else
    if v_last.type = 'IN' then return query select null::uuid, 'already_in'; return; end if;
    if v_at < v_ref.at - interval '2 hours' then return query select null::uuid, 'too_old'; return; end if;
    if v_last.punched_at is not null and v_at <= v_last.punched_at then
      return query select null::uuid, 'before_clock_out'; return;
    end if;
    if exists (select 1 from missed_punch_requests r
                where r.emp_id = v_emp and r.status = 'pending' and r.type = 'IN' and r.requested_date = p_date) then
      return query select null::uuid, 'already_requested'; return;
    end if;
  end if;

  -- The same caps as portal_request_missed_punch, counted together.
  if (select count(*) from missed_punch_requests r where r.emp_id = v_emp and r.status = 'pending') >= 5 then
    return query select null::uuid, 'too_many_pending'; return;
  end if;
  if (select count(*) from missed_punch_requests r where r.emp_id = v_emp and r.created_at > now() - interval '24 hours') >= 10 then
    return query select null::uuid, 'too_many'; return;
  end if;

  perform set_config('pc.refused_punch_write', 'on', true);
  insert into missed_punch_requests(company_id, site_id, emp_id, emp_name, type, requested_date, requested_time,
                                    reason, status, requested_by, origin, refusal_audit_id, refused_at,
                                    refused_distance_m, refused_accuracy_m, refused_radius_m, refused_site_id)
  values (v_co, v_site, v_emp, v_name, v_type, p_date, (p_time || ':00')::time, v_reason, 'pending', 'employee',
          'geofence_refused', v_ref.id, v_ref.at,
          (v_ref.detail->>'dist')::double precision, (v_ref.detail->>'acc')::double precision,
          (v_ref.detail->>'radius')::integer, v_site)
  returning missed_punch_requests.id into v_new;
  perform set_config('pc.refused_punch_write', 'off', true);

  return query select v_new, null::text;
end;
$$;

revoke all on function public.portal_report_refused_punch(text, date, text, text) from public;
revoke all on function public.portal_report_refused_punch(text, date, text, text) from authenticated;
grant execute on function public.portal_report_refused_punch(text, date, text, text) to anon, service_role;

-- 5 -- the refusal log is kept 7 days ----------------------------------------------------------------------------------
-- Same job, same schedule (20261201_admin_watch.sql, live text), plus the refusals. A request keeps its own copy.
select cron.alter_job(
  (select jobid from cron.job where jobname = 'purge-expired-sessions'),
  command := $job$
    delete from public.admin_sessions  where expires_at < now();
    delete from public.portal_sessions where expires_at < now();
    delete from public.admin_watch_sessions where expires_at < now();
    delete from public.audit_log where event in ('punch_push', 'watch_decide') and at < now() - interval '2 days';
    delete from public.audit_log where event = 'geofence_refused' and at < now() - interval '7 days';
  $job$);
