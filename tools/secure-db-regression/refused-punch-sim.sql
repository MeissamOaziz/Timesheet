-- Rolled-back simulation of migration 20261213_refused_punch_request.sql: the feature and its attack cases.
-- Run with tools/secure-db-regression/refused-punch-sim.mjs, which wraps this file and the migration in
-- BEGIN ... ROLLBACK, so nothing here persists. Fixtures are invented (example.invalid), never customer rows.
-- Each check writes one row to t_res; the runner prints them and fails on any ok = false.

create temp table t_res(n serial, name text, ok boolean, detail text) on commit drop;

create or replace function pg_temp.lt(p_ago interval) returns table(d date, t text) language sql as $$
  select ((now() - p_ago) at time zone 'America/Toronto')::date,
         to_char((now() - p_ago) at time zone 'America/Toronto', 'HH24:MI')
$$;

-- portal_punch from far away (about 230 km from the site), live.
create or replace function pg_temp.far(p_tok text, p_type text, p_site uuid, p_late interval default '0'::interval)
returns table(f1 boolean, f2 text, f3 double precision, f4 text[]) language sql as $$
  select r.ok, r.error_code::text, r.distance_m::double precision, r.flags::text[]
    from public.portal_punch(p_session => p_tok, p_type => p_type, p_site_id => p_site,
           p_punch_date => ((now() - p_late) at time zone 'America/Toronto')::date,
           p_punch_time => to_char((now() - p_late) at time zone 'America/Toronto', 'HH24:MI:SS'),
           p_client_time => now() - p_late, p_lat => 46.81, p_lng => -71.21, p_accuracy_m => 25) r
$$;

do $t$
declare
  v_admin uuid; v_co uuid; v_strict uuid; v_lenient uuid; v_strict2 uuid; v_other_co uuid;
  e uuid[] := '{}'; v_id uuid; v_pid uuid; i int;
  tok text[] := array['dryrun-tok-1','dryrun-tok-2','dryrun-tok-3','dryrun-tok-4','dryrun-tok-5','dryrun-tok-6','dryrun-tok-7','dryrun-tok-8'];
  r record; v_err text; v_n int; v_row record; v_aid bigint; lt1 record;
begin
  insert into admins(email, name, password) values ('dryrun-refused@example.invalid', 'DryRun', 'x') returning id into v_admin;
  insert into companies(name, admin_id, remote_punch_enabled, digest_timezone)
    values ('DryRun Co', v_admin, true, 'America/Toronto') returning id into v_co;
  insert into sites(name, company_id, geo_lat, geo_lng, geo_radius_m, geo_strict)
    values ('DryRun Strict', v_co, 45.50, -73.57, 150, true) returning id into v_strict;
  insert into sites(name, company_id, geo_lat, geo_lng, geo_radius_m, geo_strict)
    values ('DryRun Lenient', v_co, 45.50, -73.57, 150, false) returning id into v_lenient;
  insert into sites(name, company_id, geo_lat, geo_lng, geo_radius_m, geo_strict)
    values ('DryRun Strict 2', v_co, 45.60, -73.60, 150, true) returning id into v_strict2;
  for i in 1..8 loop
    insert into employees(name, pin, company_id, site_id, remote_punch_enabled)
      values ('DryRun E' || i, '0000', v_co, v_strict, true) returning id into v_id;
    e := e || v_id;
    insert into employee_portal(employee_id, email) values (v_id, 'dryrun-e' || i || '@example.invalid') returning id into v_pid;
    insert into portal_sessions(token, employee_id, portal_id, expires_at)
      values (public._session_hash(tok[i]), v_id, v_pid, now() + interval '1 hour');
  end loop;
  -- A watch session for E1 and an expired session for E2.
  insert into portal_sessions(token, employee_id, portal_id, expires_at, parent_token)
    select public._session_hash('dryrun-watch-1'), e[1], ep.id, now() + interval '1 hour', public._session_hash(tok[1])
      from employee_portal ep where ep.employee_id = e[1];
  insert into portal_sessions(token, employee_id, portal_id, expires_at)
    select public._session_hash('dryrun-expired-2'), e[2], ep.id, now() - interval '1 minute'
      from employee_portal ep where ep.employee_id = e[2];

  -- Open shifts: E1, E4, E6, E7, E8 clocked IN; E1 3 h ago, E4 20 h ago. E5 clocked OUT 1 h ago.
  insert into punches(emp_id, emp_name, company_id, site_id, type, punch_date, punch_time, punched_at)
  select x.emp, 'DryRun', v_co, v_strict, x.typ, ((now() - x.ago) at time zone 'America/Toronto')::date,
         to_char((now() - x.ago) at time zone 'America/Toronto', 'HH24:MI:SS'), now() - x.ago
    from (values (e[1], 'IN', interval '3 hours'), (e[4], 'IN', interval '20 hours'),
                 (e[5], 'IN', interval '5 hours'), (e[5], 'OUT', interval '1 hour'),
                 (e[6], 'IN', interval '2 hours'), (e[7], 'IN', interval '2 hours'),
                 (e[8], 'IN', interval '2 hours')) x(emp, typ, ago);

  insert into t_res(name, ok, detail) values ('fixture company has paid features',
    public.company_has_paid_features(v_co), null);

  -- 1. A live too_far at a strict site is refused AND written down, without coordinates.
  select * into r from pg_temp.far(tok[1], 'OUT', v_strict);
  select * into v_row from audit_log a where a.event = 'geofence_refused' and a.detail->>'emp' = e[1]::text order by id desc limit 1;
  insert into t_res(name, ok, detail) values ('too_far still refused, answer unchanged',
    (r).f1 = false and (r).f2 = 'too_far' and (r).f3 > 200000, format('%s %s %s', (r).f1, (r).f2, round((r).f3::numeric)));
  insert into t_res(name, ok, detail) values ('refusal logged with distance, accuracy, radius, type, site',
    v_row.id is not null and v_row.detail->>'type' = 'OUT' and v_row.detail->>'site' = v_strict::text
      and (v_row.detail->>'dist')::numeric > 200000 and (v_row.detail->>'acc')::numeric = 25 and (v_row.detail->>'radius')::int = 150,
    coalesce(v_row.detail::text, 'none'));
  insert into t_res(name, ok, detail) values ('refusal keeps no coordinates',
    not (v_row.detail ? 'lat') and not (v_row.detail ? 'lng') and v_row.detail::text !~ '46\.81|71\.21', v_row.detail::text);

  -- 2. Nothing written for a lenient site, a late offline sync, or location off.
  select * into r from pg_temp.far(tok[2], 'IN', v_lenient);
  insert into t_res(name, ok, detail) values ('lenient site: punch accepted, nothing logged',
    (r).f1 and not exists (select 1 from audit_log a where a.event = 'geofence_refused' and a.detail->>'emp' = e[2]::text), (r).f2);
  select * into r from pg_temp.far(tok[3], 'IN', v_strict, interval '10 minutes');
  insert into t_res(name, ok, detail) values ('late sync: kept and flagged outside_geofence, nothing logged',
    (r).f1 and 'outside_geofence' = any((r).f4)
      and not exists (select 1 from audit_log a where a.event = 'geofence_refused' and a.detail->>'emp' = e[3]::text), (r).f4::text);
  select pp.error_code into v_err from public.portal_punch(p_session => tok[6], p_type => 'OUT', p_site_id => v_strict,
    p_punch_date => current_date, p_punch_time => '12:00:00', p_client_time => now()) pp;
  insert into t_res(name, ok, detail) values ('location off: location_required, nothing logged',
    v_err = 'location_required' and not exists (select 1 from audit_log a where a.event = 'geofence_refused' and a.detail->>'emp' = e[6]::text), v_err);

  -- 3. Attacks on the request before the real one.
  select * into lt1 from pg_temp.lt(interval '1 hour');
  select x.err into v_err from public.portal_report_refused_punch(tok[2], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('E2 cannot use E1''s refusal (no refusal of its own)', v_err = 'no_refusal', v_err);
  select x.err into v_err from public.portal_report_refused_punch('dryrun-watch-1', lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('watch session refused', v_err = 'not_authenticated', v_err);
  select x.err into v_err from public.portal_report_refused_punch('dryrun-expired-2', lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('expired session refused', v_err = 'not_authenticated', v_err);
  select x.err into v_err from public.portal_report_refused_punch(null, lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('null session refused', v_err = 'not_authenticated', v_err);
  select x.err into v_err from public.portal_report_refused_punch('', lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('empty session refused', v_err = 'not_authenticated', v_err);
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, '') x;
  insert into t_res(name, ok, detail) values ('empty reason refused', v_err = 'reason_required', v_err);
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, E' a\u0001 ') x;
  insert into t_res(name, ok, detail) values ('2-character reason refused', v_err = 'reason_required', v_err);
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, '25:00', 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('bad time refused', v_err = 'invalid_time', v_err);
  select * into lt1 from pg_temp.lt(interval '-1 hour');
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('time in the future refused', v_err = 'in_future', v_err);
  select * into lt1 from pg_temp.lt(interval '4 hours');
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('clock-out before the open clock-in refused', v_err = 'before_clock_in', v_err);
  select * into lt1 from pg_temp.lt(interval '3 days');
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('time 3 days back refused', v_err in ('before_clock_in', 'too_old'), v_err);

  -- 4. The real request.
  select * into lt1 from pg_temp.lt(interval '1 hour');
  select x.id, x.err into v_id, v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, E'  Forgot <b>to</b>\n clock out  ') x;
  select * into v_row from missed_punch_requests where id = v_id;
  insert into t_res(name, ok, detail) values ('request filed with server evidence',
    v_err is null and v_row.emp_id = e[1] and v_row.type = 'OUT' and v_row.site_id = v_strict and v_row.status = 'pending'
      and v_row.requested_by = 'employee' and v_row.origin = 'geofence_refused' and v_row.refused_distance_m > 200000
      and v_row.refused_accuracy_m = 25 and v_row.refused_radius_m = 150 and v_row.refused_site_id = v_strict
      and v_row.refusal_audit_id is not null and v_row.refused_at is not null,
    coalesce(v_err, '') || ' ' || coalesce(v_row.reason, ''));
  insert into t_res(name, ok, detail) values ('reason stored trimmed, controls removed (escaping is the pages'' job)',
    v_row.reason = 'Forgot <b>to</b> clock out', v_row.reason);
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('the same refusal cannot be used twice', v_err = 'no_refusal', v_err);
  select * into r from pg_temp.far(tok[1], 'OUT', v_strict);
  select x.err into v_err from public.portal_report_refused_punch(tok[1], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('one pending clock-out request per shift', v_err = 'already_requested', v_err);

  -- 5. Evidence can only come from the function.
  begin
    insert into missed_punch_requests(company_id, site_id, emp_id, emp_name, type, requested_date, requested_time, status, origin, refused_distance_m)
      values (v_co, v_strict, e[2], 'x', 'OUT', current_date, '12:00', 'pending', 'geofence_refused', 5);
    insert into t_res(name, ok, detail) values ('forged evidence insert refused', false, 'inserted');
  exception when insufficient_privilege then
    insert into t_res(name, ok, detail) values ('forged evidence insert refused', true, sqlerrm);
  end;
  begin
    update missed_punch_requests set refused_distance_m = 1 where id = v_id;
    insert into t_res(name, ok, detail) values ('evidence cannot be edited', false, 'updated');
  exception when insufficient_privilege then
    insert into t_res(name, ok, detail) values ('evidence cannot be edited', true, sqlerrm);
  end;
  begin
    update missed_punch_requests set origin = null where id = v_id;
    insert into t_res(name, ok, detail) values ('origin cannot be cleared', false, 'updated');
  exception when insufficient_privilege then
    insert into t_res(name, ok, detail) values ('origin cannot be cleared', true, sqlerrm);
  end;
  insert into missed_punch_requests(company_id, site_id, emp_id, emp_name, type, requested_date, requested_time, status)
    values (v_co, v_strict, e[2], 'x', 'IN', current_date, '08:00', 'pending');
  insert into t_res(name, ok, detail) values ('a plain request (no evidence) still inserts', true, null);
  begin
    perform set_config('pc.refused_punch_write', 'on', true);
    insert into missed_punch_requests(company_id, site_id, emp_id, emp_name, type, requested_date, requested_time, status, origin, refusal_audit_id)
      values (v_co, v_strict, e[2], 'x', 'OUT', current_date, '12:00', 'pending', 'geofence_refused', v_row.refusal_audit_id);
    insert into t_res(name, ok, detail) values ('one request per refusal (unique index)', false, 'inserted');
  exception when unique_violation then
    insert into t_res(name, ok, detail) values ('one request per refusal (unique index)', true, sqlerrm);
  end;
  perform set_config('pc.refused_punch_write', 'off', true);

  -- 6. Approval puts the badge on the punch (as the web, the admin app and the watch approve: insert, then update).
  if v_id is null then
    insert into t_res(name, ok, detail) values ('approval badge (skipped: no request to approve)', false, null);
  else
  insert into punches(emp_id, emp_name, company_id, site_id, type, punch_date, punch_time, punched_at, is_manual, source)
    values (e[1], 'DryRun', v_co, v_strict, 'OUT', v_row.requested_date, v_row.requested_time::text,
            (v_row.requested_date + v_row.requested_time) at time zone 'America/Toronto', true, 'admin') returning id into v_pid;
  update missed_punch_requests set status = 'approved', punch_id = v_pid, reviewed_at = now() where id = v_id;
  insert into t_res(name, ok, detail) values ('approved punch carries from_refused_punch:<m>',
    (select review_flags from punches where id = v_pid) = array['from_refused_punch:' || round(v_row.refused_distance_m)::bigint::text],
    (select review_flags::text from punches where id = v_pid));
  update missed_punch_requests set reviewed_at = now() where id = v_id;
  insert into t_res(name, ok, detail) values ('badge added once',
    cardinality((select review_flags from punches where id = v_pid)) = 1, null);
  end if;

  -- 7. Clock-out 16 h rule (E4 clocked in 20 h ago).
  select * into r from pg_temp.far(tok[4], 'OUT', v_strict);
  select * into lt1 from pg_temp.lt(interval '17 hours');
  select x.err into v_err from public.portal_report_refused_punch(tok[4], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('clock-out more than 16 h back refused', v_err = 'too_old', v_err);
  select * into lt1 from pg_temp.lt(interval '15 hours');
  select x.err into v_err from public.portal_report_refused_punch(tok[4], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('clock-out 15 h back accepted', v_err is null, v_err);

  -- 8. Clock-in rules (E5 clocked out 1 h ago).
  select * into r from pg_temp.far(tok[5], 'IN', v_strict);
  select * into lt1 from pg_temp.lt(interval '3 hours');
  select x.err into v_err from public.portal_report_refused_punch(tok[5], lt1.d, lt1.t, 'GPS put me in the lot') x;
  insert into t_res(name, ok, detail) values ('clock-in more than 2 h before the refusal refused', v_err = 'too_old', v_err);
  select * into lt1 from pg_temp.lt(interval '90 minutes');
  select x.err into v_err from public.portal_report_refused_punch(tok[5], lt1.d, lt1.t, 'GPS put me in the lot') x;
  insert into t_res(name, ok, detail) values ('clock-in before the last clock-out refused', v_err = 'before_clock_out', v_err);
  select * into lt1 from pg_temp.lt(interval '30 minutes');
  select x.id, x.err into v_id, v_err from public.portal_report_refused_punch(tok[5], lt1.d, lt1.t, 'GPS put me in the lot') x;
  insert into t_res(name, ok, detail) values ('clock-in 30 min ago accepted, type from the refusal',
    v_err is null and (select type from missed_punch_requests where id = v_id) = 'IN', v_err);

  -- 9. Refusal log capped at 30 an hour (E6), punch still refused.
  for i in 1..35 loop select * into r from pg_temp.far(tok[6], 'OUT', v_strict); end loop;
  select count(*) into v_n from audit_log a where a.event = 'geofence_refused' and a.detail->>'emp' = e[6]::text;
  insert into t_res(name, ok, detail) values ('refusal log capped at 30 per hour', v_n = 30 and (r).f2 = 'too_far', v_n::text);

  -- 10. The shared caps (E7 already has 5 pending plain requests).
  insert into missed_punch_requests(company_id, site_id, emp_id, emp_name, type, requested_date, requested_time, status)
    select v_co, v_strict, e[7], 'x', 'IN', current_date - g, '08:00', 'pending' from generate_series(1, 5) g;
  select * into r from pg_temp.far(tok[7], 'OUT', v_strict);
  select * into lt1 from pg_temp.lt(interval '30 minutes');
  select x.err into v_err from public.portal_report_refused_punch(tok[7], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('5 pending cap shared with plain reports', v_err = 'too_many_pending', v_err);

  -- 11. Remote clock-in switched off after the refusal (E8).
  select * into r from pg_temp.far(tok[8], 'OUT', v_strict);
  update employees set remote_punch_enabled = false where id = e[8];
  select x.err into v_err from public.portal_report_refused_punch(tok[8], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('employee remote clock-in off: refused', v_err = 'employee_not_authorized', v_err);
  update employees set remote_punch_enabled = true where id = e[8];
  update companies set remote_punch_enabled = false where id = v_co;
  select x.err into v_err from public.portal_report_refused_punch(tok[8], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('company remote clock-in off: refused', v_err = 'remote_punch_disabled', v_err);
  update companies set remote_punch_enabled = true where id = v_co;

  -- 12. Refusal older than 15 minutes (E8's, aged by hand).
  update audit_log set at = now() - interval '16 minutes' where event = 'geofence_refused' and detail->>'emp' = e[8]::text;
  select x.err into v_err from public.portal_report_refused_punch(tok[8], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('refusal older than 15 minutes refused', v_err = 'no_refusal', v_err);

  -- 13. A refusal at another site than the open clock-in (E3 is clocked in at the strict site).
  select * into r from pg_temp.far(tok[3], 'OUT', v_strict2);
  select * into lt1 from pg_temp.lt(interval '2 minutes');
  select x.err into v_err from public.portal_report_refused_punch(tok[3], lt1.d, lt1.t, 'Forgot to clock out') x;
  insert into t_res(name, ok, detail) values ('clock-out refusal at another site than the open clock-in refused', v_err = 'no_refusal', v_err);
  insert into t_res(name, ok, detail) values ('purge job removes refusals after 7 days',
    (select command from cron.job where jobname = 'purge-expired-sessions') like '%geofence_refused%7 days%', null);

  -- 14. Grants.
  insert into t_res(name, ok, detail) values ('grants: anon yes, authenticated no; triggers not callable',
    has_function_privilege('anon', 'public.portal_report_refused_punch(text,date,text,text)', 'execute')
    and not has_function_privilege('authenticated', 'public.portal_report_refused_punch(text,date,text,text)', 'execute')
    and not has_function_privilege('anon', 'public._missed_punch_evidence_guard()', 'execute')
    and not has_function_privilege('anon', 'public._missed_punch_refused_badge()', 'execute')
    and has_function_privilege('anon', 'public.portal_punch(text,text,uuid,date,text,timestamptz,double precision,double precision,double precision,uuid,uuid,bigint,text,bigint,text,text)', 'execute'),
    null);
end
$t$;

select n, name, ok, detail from t_res order by n;
