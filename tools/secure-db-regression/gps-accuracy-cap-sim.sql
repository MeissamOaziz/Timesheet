-- Rolled-back simulation of migration 20261214_portal_punch_cap_gps_accuracy.sql.
-- Run with tools/secure-db-regression/gps-accuracy-cap-sim.mjs, which wraps this file (and the migration, or not, for
-- the base run) in BEGIN ... ROLLBACK; the file also ends by raising an exception, so nothing here persists. Fixtures are invented (example.invalid).
-- Each check writes one row to t_res; the runner prints them. Checks named "ATTACK:" are the ones that must fail on
-- the code before the fix and pass after it; every other check must pass on both.

create temp table t_res(n serial, name text, ok boolean, detail text) on commit drop;

-- One live (or late) punch IN at the given point with the given claimed accuracy.
create or replace function pg_temp.pp(p_tok text, p_site uuid, p_north_m double precision, p_acc double precision,
                                      p_late interval default '0'::interval)
returns table(ok boolean, err text, dist double precision, flags text[]) language sql as $$
  select r.ok, r.error_code, r.distance_m, r.flags
    from public.portal_punch(p_session => p_tok, p_type => 'IN', p_site_id => p_site,
           p_punch_date => ((now() - p_late) at time zone 'America/Toronto')::date,
           p_punch_time => to_char((now() - p_late) at time zone 'America/Toronto', 'HH24:MI:SS'),
           p_client_time => now() - p_late,
           p_lat => 45.50 + p_north_m / 111195.0, p_lng => -73.57, p_accuracy_m => p_acc) r
$$;

do $t$
declare
  v_admin uuid; v_co uuid; v_strict uuid; v_lenient uuid;
  e uuid[] := '{}'; v_id uuid; v_pid uuid; i int; r record; v_acc_stored double precision;
  n_emp constant int := 16;
begin
  insert into admins(email, name, password) values ('dryrun-gpscap@example.invalid', 'DryRun', 'x') returning id into v_admin;
  insert into companies(name, admin_id, remote_punch_enabled, digest_timezone)
    values ('DryRun GPS Co', v_admin, true, 'America/Toronto') returning id into v_co;
  insert into sites(name, company_id, geo_lat, geo_lng, geo_radius_m, geo_strict)
    values ('DryRun Strict', v_co, 45.50, -73.57, 150, true) returning id into v_strict;
  insert into sites(name, company_id, geo_lat, geo_lng, geo_radius_m, geo_strict)
    values ('DryRun Lenient', v_co, 45.50, -73.57, 150, false) returning id into v_lenient;
  for i in 1..n_emp loop
    insert into employees(name, pin, company_id, site_id, remote_punch_enabled)
      values ('DryRun G' || i, '0000', v_co, v_strict, true) returning id into v_id;
    e := e || v_id;
    insert into employee_portal(employee_id, email) values (v_id, 'dryrun-g' || i || '@example.invalid') returning id into v_pid;
    insert into portal_sessions(token, employee_id, portal_id, expires_at)
      values (public._session_hash('dryrun-gps-' || i), v_id, v_pid, now() + interval '1 hour');
  end loop;

  insert into t_res(name, ok, detail) values ('fixture company has paid features', public.company_has_paid_features(v_co), null);

  -- Attacks: huge or non-finite claimed accuracy from well outside radius + 150 m (radius 150 here).
  select * into r from pg_temp.pp('dryrun-gps-1', v_strict, 1000, 100000000);
  insert into t_res values (default, 'ATTACK: 1 km away, accuracy 100000000 -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));
  select * into r from pg_temp.pp('dryrun-gps-2', v_strict, 230000, 100000000);
  insert into t_res values (default, 'ATTACK: 230 km away, accuracy 100000000 -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));
  select * into r from pg_temp.pp('dryrun-gps-3', v_strict, 1000, 'NaN'::double precision);
  insert into t_res values (default, '1 km away, accuracy NaN -> too_far (already so: NaN compares as largest)', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));
  select * into r from pg_temp.pp('dryrun-gps-4', v_strict, 1000, 'Infinity'::double precision);
  insert into t_res values (default, 'ATTACK: 1 km away, accuracy Infinity -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));
  select * into r from pg_temp.pp('dryrun-gps-5', v_strict, 320, 5000);
  insert into t_res values (default, 'ATTACK: 320 m away (radius+170), coarse fix 5000 m -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));

  -- Honest fuzzy fixes inside the 150 m grace: still accepted, flagged low_accuracy (same as before).
  select * into r from pg_temp.pp('dryrun-gps-6', v_strict, 280, 100000000);
  insert into t_res values (default, '280 m away (radius+130), accuracy huge -> accepted, low_accuracy',
    r.ok and 'low_accuracy' = any(r.flags), format('%s %s %s', r.ok, r.err, r.flags));
  select * into r from pg_temp.pp('dryrun-gps-7', v_strict, 250, 120);
  insert into t_res values (default, '250 m away, accuracy 120 -> accepted, low_accuracy',
    r.ok and 'low_accuracy' = any(r.flags), format('%s %s %s', r.ok, r.err, r.flags));
  select p.geo_accuracy_m into v_acc_stored from punches p where p.emp_id = e[6] order by p.punched_at desc limit 1;
  insert into t_res values (default, 'stored geo_accuracy_m is the raw value sent', v_acc_stored = 100000000, v_acc_stored::text);

  -- Unchanged behaviour.
  select * into r from pg_temp.pp('dryrun-gps-8', v_strict, 250, 25);
  insert into t_res values (default, '250 m away, good fix 25 m -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));
  select * into r from pg_temp.pp('dryrun-gps-9', v_strict, 1000, 25);
  insert into t_res values (default, '1 km away, good fix 25 m -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));
  select * into r from pg_temp.pp('dryrun-gps-10', v_strict, 250, -500);
  insert into t_res values (default, '250 m away, negative accuracy -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));
  select * into r from pg_temp.pp('dryrun-gps-11', v_strict, 100, 100000000);
  insert into t_res values (default, 'inside radius (100 m), accuracy huge -> accepted, no low_accuracy',
    r.ok and not ('low_accuracy' = any(coalesce(r.flags, '{}'))), format('%s %s %s', r.ok, r.err, r.flags));
  select * into r from pg_temp.pp('dryrun-gps-12', v_strict, 50, 10);
  insert into t_res values (default, 'inside radius, good fix -> accepted, no flags',
    r.ok and cardinality(coalesce(r.flags, '{}')) = 0, format('%s %s %s', r.ok, r.err, r.flags));
  select * into r from pg_temp.pp('dryrun-gps-13', v_lenient, 1000, 100000000);
  insert into t_res values (default, 'lenient site, 1 km, accuracy huge -> accepted', r.ok, format('%s %s %s', r.ok, r.err, r.flags));
  select * into r from pg_temp.pp('dryrun-gps-14', v_lenient, 1000, 25);
  insert into t_res values (default, 'lenient site, 1 km, good fix -> accepted', r.ok, format('%s %s %s', r.ok, r.err, r.flags));
  select * into r from pg_temp.pp('dryrun-gps-15', v_strict, 1000, 100000000, interval '10 minutes');
  insert into t_res values (default, 'ATTACK: late offline sync, 1 km, accuracy huge -> kept, flagged outside_geofence (was low_accuracy)',
    r.ok and 'outside_geofence' = any(r.flags), format('%s %s %s', r.ok, r.err, r.flags));
  select * into r from pg_temp.pp('dryrun-gps-16', v_strict, 1000, null);
  insert into t_res values (default, '1 km away, no accuracy -> too_far', not r.ok and r.err = 'too_far', format('%s %s', r.ok, r.err));

  insert into t_res values (default, 'grants: anon yes, authenticated no',
    has_function_privilege('anon', 'public.portal_punch(text,text,uuid,date,text,timestamptz,double precision,double precision,double precision,uuid,uuid,bigint,text,bigint,text,text)'::regprocedure, 'execute')
    and not has_function_privilege('authenticated', 'public.portal_punch(text,text,uuid,date,text,timestamptz,double precision,double precision,double precision,uuid,uuid,bigint,text,bigint,text,text)'::regprocedure, 'execute'), null);
end
$t$;

-- Carry the results out in an error, so the transaction is aborted whatever the caller does: nothing persists.
do $r$ begin
  raise exception 'SIMRESULT %', (select json_agg(json_build_object('name', name, 'ok', ok, 'detail', detail) order by n) from t_res);
end $r$;
