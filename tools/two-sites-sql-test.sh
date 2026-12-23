#!/usr/bin/env bash
# Runs supabase/migrations/20261224_employee_two_sites.sql and 20261225_two_sites_growth_and_up.sql against a throwaway local Postgres, on top of the REAL
# portal_punch (built by replaying the migrations that made it), with minimal stand-ins for the other live tables.
# A made-up company, "Acme Steel", with two shops 3 km apart; nothing here touches the live project.
#   - tablets: both shops list a shared person and know their latest punch; one-site people are unchanged;
#   - phones: the punch lands at the shop the person is standing in, only where the admin allowed it, and both strict
#     perimeters still refuse; people with one site get exactly the old answers;
#   - set_employee_sites refuses another account's employee or sites, the main site twice, and accounts without the plan;
#   - the preview ending switches the second site off without deleting it; deleting a site never deletes a shared person;
#   - nobody but set_employee_sites can write the table; anon can run only the two portal functions.
# Usage: PGHOST=/tmp/pg PGPORT=54329 PGUSER=postgres tools/two-sites-sql-test.sh   (needs a disposable server)
set -euo pipefail
cd "$(dirname "$0")/.."
M=supabase/migrations
# KEEP_DB=<name>: stop after the migration and keep the made-up company in that database (two-sites-e2e.mjs uses it).
DB=${KEEP_DB:-two_sites_test_$$}
psql -q -v ON_ERROR_STOP=1 -d postgres -c "create database $DB" >/dev/null
[ -n "${KEEP_DB:-}" ] || trap 'psql -q -d postgres -c "drop database if exists $DB" >/dev/null 2>&1 || true' EXIT
run() { psql -q -v ON_ERROR_STOP=1 -d "$DB" "$@"; }

run <<'SQL'
set check_function_bodies = off;
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto schema extensions;
grant usage on schema public, extensions to anon, authenticated, service_role;
create schema cron;
create table cron.job (jobid bigint, jobname text);
insert into cron.job values (1,'purge-expired-sessions');
create function cron.alter_job(p_job bigint, command text) returns void language sql as $f$ select $f$;
create table admins (id uuid primary key default gen_random_uuid(), plan text default 'free', created_at timestamptz default now(),
  parent_admin_id uuid, email text, scheduling_addon boolean default false, scheduling_trial_ends_at timestamptz, extra_seats int default 0);
create table companies (id uuid primary key default gen_random_uuid(), admin_id uuid references admins(id), name text, logo_url text,
  remote_punch_enabled boolean default false, digest_timezone text, punch_label_mode text default 'off',
  track_lunch_breaks boolean default false, visitor_checkin_enabled boolean default false);
create table sites (id uuid primary key default gen_random_uuid(), company_id uuid references companies(id), name text,
  geo_lat double precision, geo_lng double precision, geo_radius_m integer, geo_strict boolean default false, require_device_token boolean default false);
create table employees (id uuid primary key default gen_random_uuid(), company_id uuid references companies(id), site_id uuid references sites(id),
  name text, dept text, emp_code text, pin text, email text, photo_url text, active boolean default true, remote_punch_enabled boolean default false);
create table punches (id uuid primary key default gen_random_uuid(), emp_id uuid references employees(id) on delete cascade, emp_name text, company_id uuid,
  type text, punch_date text, punch_time text, punched_at timestamptz default now(), site_id uuid, site_name text, is_manual boolean default false,
  source text, synced_late boolean default false, geo_lat double precision, geo_lng double precision, geo_accuracy_m double precision,
  geo_distance_m double precision, geo_status text, label_id uuid, is_break boolean, is_switch boolean,
  client_op_id uuid, clock_skew_s integer, time_verified boolean not null default true, review_flags text[]);
create unique index punches_emp_client_op_uidx on punches (emp_id, client_op_id) where client_op_id is not null;
create table work_labels (id uuid primary key, company_id uuid, active boolean, name text, color text);
create table audit_log (id bigserial primary key, admin_id uuid, event text, detail jsonb, at timestamptz default now());
create table missed_punch_requests (id uuid primary key default gen_random_uuid(), company_id uuid, site_id uuid, emp_id uuid, emp_name text,
  type text, requested_date date, requested_time time, reason text, status text, requested_by text, punch_id uuid, created_at timestamptz default now());
create table portal_sessions (token text primary key, employee_id uuid);
create function _resolve_portal_session(p_token text) returns uuid language sql stable security definer set search_path to 'public' as
$f$ select s.employee_id from portal_sessions s join employees e on e.id=s.employee_id
     where s.token=p_token and e.active and company_has_paid_features(e.company_id) $f$;
create function _resolve_portal_session_watch(p_token text) returns uuid language sql stable security definer set search_path to 'public' as
$f$ select _resolve_portal_session(p_token) $f$;
create function _portal_anchor_sig(p uuid, m bigint) returns text language sql as $f$ select 'x' $f$;
create function admin_plan_rank(p_admin uuid) returns int language sql stable security definer set search_path to 'public' as
$f$ select case plan when 'starter' then 1 when 'growth' then 2 when 'business' then 3 when 'unlimited' then 4 else 0 end from admins where id=p_admin $f$;
SQL
# The live rule of the paid features and the live portal_get_sites, cut out of their own migrations.
sed -n '/^create or replace function public.has_paid_features/,/^\$\$;/p' $M/20261024_plan_entitlements.sql | run
sed -n '/^CREATE OR REPLACE FUNCTION public.company_has_paid_features/,/^\$function\$;/p' $M/20261120_login_leak_grandfathered_session_lookup.sql | run
sed -n '/^CREATE OR REPLACE FUNCTION public.company_plan_rank/,/^\$function\$;/p' $M/20261120_login_leak_grandfathered_session_lookup.sql | run
sed -n '/^create function public.portal_get_sites/,/^\$function\$;/p' $M/20261104_mobile_sessions_push_config.sql | run
run -c "revoke all on function portal_get_sites(text) from public; grant execute on function portal_get_sites(text) to anon, service_role"
# portal_punch as it is live: created on 2026-11-04, then changed one line at a time.
run -f $M/20261104_punch_duplicate_guard_and_geo_note.sql >/dev/null 2>&1
run -f $M/20261113_portal_punch_strict_requires_location.sql
run <<'SQL'
create function admin_scheduling_active(p uuid) returns boolean language sql stable as $f$ select false $f$;
do $$ declare o oid := (select oid from pg_proc where proname='portal_punch'); begin
  execute replace(pg_get_functiondef(o), 'a.scheduling_addon or coalesce(a.scheduling_trial_ends_at > now(), false)', 'public.admin_scheduling_active(a.id)');  -- 20261126
end $$;
do $$ declare f text; begin
  foreach f in array array['portal_punch','portal_get_sites'] loop                                                                                  -- 20261128
    execute replace(pg_get_functiondef((select oid from pg_proc where proname=f)), '_resolve_portal_session(', '_resolve_portal_session_watch(');
  end loop; end $$;
SQL
run -f $M/20261213_refused_punch_request.sql >/dev/null 2>&1 || { echo "FAIL  20261213 refused to run: the replayed portal_punch is not the live one"; exit 1; }
run -f $M/20261214_portal_punch_cap_gps_accuracy.sql
if [ "${PRINT_MD5:-}" = 1 ]; then run -At -c "select md5(replace(prosrc, E'\r','')) from pg_proc where proname='portal_punch'"; exit 0; fi
run -f $M/20261104_kiosk_recent_punches_hide_review_columns.sql
sed -n '/^create or replace function public.get_kiosk_bootstrap_v2/,/^\$function\$;/p' $M/20261220_kiosk_device_approval.sql | (echo 'set check_function_bodies=off;'; cat) | run
run -c "revoke all on function kiosk_recent_punches(uuid, integer) from public; grant execute on function kiosk_recent_punches(uuid, integer) to service_role"

run <<'SQL'
create table r (n text, ok boolean, got text);
create function t(p_n text, p_ok boolean, p_got text default null) returns void language sql as $f$ insert into r values (p_n, coalesce(p_ok,false), p_got) $f$;
-- Acme Steel (Growth), shops A and B, 3 km apart, both strict at 100 m. Other Co is another account.
insert into admins(id,plan) values ('00000000-0000-0000-0000-0000000000a0','growth'),('00000000-0000-0000-0000-0000000000b0','starter');
insert into companies(id,admin_id,name,remote_punch_enabled,digest_timezone) values
 ('00000000-0000-0000-0000-0000000000c1','00000000-0000-0000-0000-0000000000a0','Acme Steel',true,'America/Edmonton'),
 ('00000000-0000-0000-0000-0000000000c2','00000000-0000-0000-0000-0000000000b0','Other Co',true,null);
insert into sites(id,company_id,name,geo_lat,geo_lng,geo_radius_m,geo_strict) values
 ('00000000-0000-0000-0000-00000000005a','00000000-0000-0000-0000-0000000000c1','Shop A',49.7300,-112.6200,100,true),
 ('00000000-0000-0000-0000-00000000005b','00000000-0000-0000-0000-0000000000c1','Shop B',49.7570,-112.6200,100,true),
 ('00000000-0000-0000-0000-00000000005c','00000000-0000-0000-0000-0000000000c1','Yard C',null,null,null,false),
 ('00000000-0000-0000-0000-00000000005f','00000000-0000-0000-0000-0000000000c2','Elsewhere',49.7300,-112.6200,100,true);
insert into employees(id,company_id,site_id,name,pin,email,remote_punch_enabled) values
 ('00000000-0000-0000-0000-0000000000e1','00000000-0000-0000-0000-0000000000c1','00000000-0000-0000-0000-00000000005a','Sam Shared','1111','sam@example.test',true),
 ('00000000-0000-0000-0000-0000000000e2','00000000-0000-0000-0000-0000000000c1','00000000-0000-0000-0000-00000000005a','Ann OnlyA','2222',null,true),
 ('00000000-0000-0000-0000-0000000000e3','00000000-0000-0000-0000-0000000000c1','00000000-0000-0000-0000-00000000005b','Bob OnlyB','3333',null,true),
 ('00000000-0000-0000-0000-0000000000e9','00000000-0000-0000-0000-0000000000c2','00000000-0000-0000-0000-00000000005f','Zed Other','9999',null,true);
insert into portal_sessions values ('sam','00000000-0000-0000-0000-0000000000e1'),('ann','00000000-0000-0000-0000-0000000000e2');
-- shorthand: a live phone punch; answers "ok|error|site name"
create function ph(p_tok text, p_type text, p_site text, p_lat double precision, p_lng double precision, p_acc double precision default 10) returns text language plpgsql as $f$
declare x record; s text; begin
  select * into x from portal_punch(p_tok, p_type, p_site::uuid, (now() at time zone 'America/Edmonton')::date, to_char(now() at time zone 'America/Edmonton','HH24:MI:SS'), clock_timestamp(), p_lat, p_lng, p_acc);
  select site_name into s from punches where id = x.punch_id;
  return x.ok||'|'||coalesce(x.error_code,'')||'|'||coalesce(s,''); end $f$;
create function back(p_emp text) returns void language sql as $f$ update punches set punched_at = punched_at - interval '1 hour' where emp_id=p_emp::uuid $f$;

-- ---- BEFORE the migration: what a one-site person gets, to compare afterwards
create table before_after (k text, v text);
insert into punches(emp_id,emp_name,company_id,type,punch_date,punch_time,punched_at,site_id,site_name,geo_lat) values
 ('00000000-0000-0000-0000-0000000000e2','Ann OnlyA','00000000-0000-0000-0000-0000000000c1','IN','2026-12-01','08:00:00',now()-interval '20 days','00000000-0000-0000-0000-00000000005a','Shop A',1),
 ('00000000-0000-0000-0000-0000000000e3','Bob OnlyB','00000000-0000-0000-0000-0000000000c1','IN','2026-12-21','08:00:00',now()-interval '3 hours','00000000-0000-0000-0000-00000000005b','Shop B',2);
insert into before_after select 'recentA', string_agg(k::text,',' order by k.id) from kiosk_recent_punches('00000000-0000-0000-0000-00000000005a') k;
insert into before_after select 'recentB', string_agg(k::text,',' order by k.id) from kiosk_recent_punches('00000000-0000-0000-0000-00000000005b') k;
insert into before_after select 'annsites', string_agg(s::text,',') from portal_get_sites('ann') s;
begin;
delete from punches where emp_id='00000000-0000-0000-0000-0000000000e2';
create temp table keep(k text, v text);
insert into keep select 'annA', ph('ann','IN','00000000-0000-0000-0000-00000000005a',49.73,-112.62);
insert into keep select 'annFar', ph('ann','OUT','00000000-0000-0000-0000-00000000005a',49.80,-112.62);
insert into keep select 'annAtB', ph('ann','OUT','00000000-0000-0000-0000-00000000005b',49.757,-112.62);
copy keep to '/tmp/two_sites_keep.txt';
rollback;
SQL

run -f $M/20261224_employee_two_sites.sql 2>&1 | grep -v NOTICE || true
run -c "select 1 from employee_sites limit 1" >/dev/null || { echo "FAIL  the migration did not apply"; exit 1; }
run -f $M/20261225_two_sites_growth_and_up.sql 2>&1 | grep -v NOTICE || true
run -c "select multi_site_included from companies limit 1" >/dev/null || { echo "FAIL  20261225 did not apply"; exit 1; }
if [ -n "${KEEP_DB:-}" ]; then exit 0; fi

run <<'SQL' >/dev/null
create temp table keep(k text, v text); copy keep from '/tmp/two_sites_keep.txt';
\set A '''00000000-0000-0000-0000-00000000005a'''
\set B '''00000000-0000-0000-0000-00000000005b'''
\set C '''00000000-0000-0000-0000-00000000005c'''
\set F '''00000000-0000-0000-0000-00000000005f'''
\set SAM '''00000000-0000-0000-0000-0000000000e1'''
\set ANN '''00000000-0000-0000-0000-0000000000e2'''
\set CO 'array[''00000000-0000-0000-0000-0000000000c1'']::uuid[]'
\set CO2 'array[''00000000-0000-0000-0000-0000000000c2'']::uuid[]'

-- ---- one-site people: nothing changed
select t('one site: tablet A punches identical', (select v from before_after where k='recentA') is not distinct from (select string_agg(k::text,',' order by k.id) from kiosk_recent_punches(:A) k));
select t('one site: tablet B punches identical', (select v from before_after where k='recentB') is not distinct from (select string_agg(k::text,',' order by k.id) from kiosk_recent_punches(:B) k));
select t('one site: sites offered by the phone app identical', (select v from before_after where k='annsites') is not distinct from (select string_agg(s::text,',') from portal_get_sites('ann') s));
begin; delete from punches where emp_id=:ANN;
create temp table k2 as select 'annA' k, ph('ann','IN',:A,49.73,-112.62) v;
insert into k2 select 'annFar', ph('ann','OUT',:A,49.80,-112.62);
insert into k2 select 'annAtB', ph('ann','OUT',:B,49.757,-112.62);
create temp table cmp as select bool_and(a.v=b.v) ok, string_agg(b.k||'='||b.v,' ') got from keep a join k2 b using(k);
copy cmp to '/tmp/two_sites_cmp.txt'; rollback;
create temp table cmp(ok boolean, got text); copy cmp from '/tmp/two_sites_cmp.txt';
select t('one site: phone punches answer exactly as before', ok, got) from cmp;
select t('one site: portal_get_work_sites is empty', (select count(*) from portal_get_work_sites('ann'))=0);

-- ---- the writer
select t('set: another account cannot touch the employee', set_employee_sites(:SAM, :CO2, '[]', true)='not_found');
select t('set: no companies refused', set_employee_sites(:SAM, null, '[]', true)='not_found');
select t('set: a site of another account refused', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:F,'phone_ok',true)), true)='bad_sites');
select t('set: the main site as an extra refused', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:A,'phone_ok',true)), true)='bad_sites');
select t('set: the same site twice refused', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true),jsonb_build_object('site_id',:B,'phone_ok',false)), true)='bad_sites');
select t('set: garbage refused', set_employee_sites(:SAM, :CO, '[{"site_id":"x'' or 1=1","phone_ok":true}]', true)='bad_sites' and set_employee_sites(:SAM, :CO, '{"a":1}', true)='bad_sites' and set_employee_sites(:SAM, :CO, '[1,null]', true)='bad_sites');
select t('set: a missing phone switch refused', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B)), true)='bad_sites');
select t('set: refused calls wrote nothing', (select count(*) from employee_sites)=0);
select t('set: Shop B added', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true)='ok');
select t('set: saving again replaces, not doubles', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true)='ok' and (select count(*) from employee_sites)=1);

-- ---- tablets
create function names(p_site text) returns text language sql as $f$ select string_agg(e->>'name', ',' order by e->>'name') from json_array_elements(_kiosk_bootstrap_core(p_site::uuid)->'employees') e $f$;
select t('tablet A lists Ann and Sam', names(:A)='Ann OnlyA,Sam Shared', names(:A));
select t('tablet B lists Bob and Sam', names(:B)='Bob OnlyB,Sam Shared', names(:B));
select t('tablet C lists nobody', names(:C) is null, names(:C));
select t('tablet B: Sam carries Shop B as his site (older tablets filter on it)', (select bool_and(e->>'site_id'=:B) from json_array_elements(_kiosk_bootstrap_core(:B)->'employees') e));
select t('tablet: no PIN or email in the list', _kiosk_bootstrap_core(:B)::text not like '%1111%' and _kiosk_bootstrap_core(:B)::text not like '%sam@%');
select t('direct bootstrap (older tablets) lists Sam too', get_kiosk_bootstrap_v2(:B)::text like '%Sam Shared%');

insert into punches(emp_id,emp_name,company_id,type,punch_date,punch_time,punched_at,site_id,site_name,geo_lat,geo_lng) values (:SAM,'Sam Shared',(:CO)[1],'IN','2026-12-22','08:00:00',now()-interval '2 hours',:A,'Shop A',49.73,-112.62);
create function lastp(p_site text, p_emp text) returns text language sql as $f$ select type||'@'||site_name from kiosk_recent_punches(p_site::uuid) where emp_id=p_emp::uuid order by punched_at desc limit 1 $f$;
select t('IN at A: tablet A knows', lastp(:A,:SAM)='IN@Shop A');
select t('IN at A: tablet B knows too, so it cannot clock him in twice', lastp(:B,:SAM)='IN@Shop A', lastp(:B,:SAM));
select t('IN at A: tablet B does not get the location of that punch', (select geo_lat is null and geo_lng is null from kiosk_recent_punches(:B) where emp_id=:SAM));
select t('IN at A: tablet A still gets it, as before', (select geo_lat is not null from kiosk_recent_punches(:A) where emp_id=:SAM));
insert into punches(emp_id,emp_name,company_id,type,punch_date,punch_time,punched_at,site_id,site_name) values (:SAM,'Sam Shared',(:CO)[1],'OUT','2026-12-22','09:00:00',now()-interval '1 hour',:B,'Shop B');
select t('OUT at B: tablet A sees him out', lastp(:A,:SAM)='OUT@Shop B', lastp(:A,:SAM));
select t('tablet B never gets Ann, tablet A never gets Bob', (select count(*) from kiosk_recent_punches(:B) where emp_id=:ANN)=0 and (select count(*) from kiosk_recent_punches(:A) where emp_name='Bob OnlyB')=0);
select t('tablet C gets nothing', (select count(*) from kiosk_recent_punches(:C))=0);
delete from punches where emp_id=:SAM;

-- ---- phones: both shops allowed, both strict. The web portal always sends the main site (A).
select t('phone: at A', ph('sam','IN',:A,49.7300,-112.6200)='true||Shop A'); select back(:SAM);
select t('phone: at B while the page sent A: recorded at B', ph('sam','OUT',:A,49.7570,-112.6200)='true||Shop B'); select back(:SAM);
select t('phone: at B, IN', ph('sam','IN',:A,49.7571,-112.6201)='true||Shop B'); select back(:SAM);
select t('phone: a second IN at A is refused (already in)', ph('sam','IN',:A,49.7300,-112.6200) like 'false|already_in|%');
select t('phone: OUT between the shops is refused', ph('sam','OUT',:A,49.7430,-112.6200)='false|too_far|', ph('sam','OUT',:A,49.7430,-112.6200));
select t('phone: ...and the refusal is written down for the shop he was clocked in at', (select detail->>'site' from audit_log where event='geofence_refused' order by id desc limit 1)=:B);
select t('phone: ...so he can send his real time', (select err from portal_report_refused_punch('sam',(now() at time zone 'America/Edmonton')::date,to_char((now()-interval '10 minutes') at time zone 'America/Edmonton','HH24:MI'),'left before clocking out')) is null);
select t('phone: claiming a huge GPS error does not get past the perimeter', ph('sam','OUT',:A,49.7430,-112.6200,1e8) like 'false|too_far|%');
select t('phone: no location at strict shops is refused', ph('sam','OUT',:A,null,null) like 'false|location_required|%');
select t('phone: OUT at A', ph('sam','OUT',:A,49.7300,-112.6200)='true||Shop A'); select back(:SAM);
select t('phone app offers A and B only', (select string_agg(name,',') from portal_get_sites('sam'))='Shop A,Shop B', (select string_agg(name,',') from portal_get_sites('sam')));
select t('portal is told both sites, main first', (select string_agg(name||is_main||phone_ok,',') from portal_get_work_sites('sam'))='Shop Atruetrue,Shop Bfalsetrue', (select string_agg(name||is_main||phone_ok,',') from portal_get_work_sites('sam')));

-- ---- phone allowed at the main shop only
select t('set: phone off at B', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',false)), true)='ok');
select t('phone off at B: refused when standing at B', ph('sam','IN',:A,49.7570,-112.6200) like 'false|too_far|%');
select t('phone off at B: refused even when the phone names B', ph('sam','IN',:B,49.7570,-112.6200) like 'false|too_far|%');
select t('phone off at B: still fine at A', ph('sam','IN',:A,49.7300,-112.6200)='true||Shop A'); select back(:SAM);
select t('phone off at B: tablet B still lists him', names(:B)='Bob OnlyB,Sam Shared');
select t('phone off at B: the app offers A only', (select string_agg(name,',') from portal_get_sites('sam'))='Shop A');
select t('phone: OUT at A', ph('sam','OUT',:A,49.7300,-112.6200)='true||Shop A'); select back(:SAM);
-- ---- phone allowed at the second shop only
select t('set: phone only at B', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), false)='ok');
select t('phone only at B: refused at A', ph('sam','IN',:A,49.7300,-112.6200) like 'false|too_far|%');
select t('phone only at B: fine at B', ph('sam','IN',:A,49.7570,-112.6200)='true||Shop B'); select back(:SAM);
select t('phone: OUT at B', ph('sam','OUT',:A,49.7570,-112.6200)='true||Shop B'); select back(:SAM);
-- ---- phone nowhere
select t('set: phone nowhere', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',false)), false)='ok');
select t('phone nowhere: refused at A and at B', ph('sam','IN',:A,49.7300,-112.6200) like 'false|invalid_site|%' and ph('sam','IN',:B,49.7570,-112.6200) like 'false|invalid_site|%');
-- ---- a second site without a perimeter (Yard C)
select t('set: B and C', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true),jsonb_build_object('site_id',:C,'phone_ok',true)), true)='ok');
select t('no perimeter at C: choosing C works from anywhere, as C allows', ph('sam','IN',:C,49.9000,-112.6200)='true||Yard C'); select back(:SAM);
select t('clocking out goes to the site of the open clock-in, whatever site the page sent', ph('sam','OUT',:A,49.9000,-112.6200)='true||Yard C');
select t('standing at A with C chosen: recorded at A', (ph('sam','IN',:C,49.7300,-112.6200))='true||Shop A'); select back(:SAM);
select t('in at strict Shop A: choosing Yard C does not close the shift from far away', ph('sam','OUT',:C,49.9000,-112.6200) like 'false|too_far|%' and ph('sam','OUT',:C,null,null) like 'false|location_required|%');
select t('...inside Shop B it does', ph('sam','OUT',:C,49.7570,-112.6200)='true||Shop B'); select back(:SAM);
delete from punches where emp_id=:SAM;
-- ---- switches above it
update companies set remote_punch_enabled=false where id=(:CO)[1];
select t('company Remote Access off beats everything', ph('sam','IN',:A,49.7300,-112.6200) like 'false|remote_punch_disabled|%');
update companies set remote_punch_enabled=true where id=(:CO)[1]; update employees set remote_punch_enabled=false where id=:SAM;
select t('employee Remote Clock-In off beats everything', ph('sam','IN',:A,49.7300,-112.6200) like 'false|employee_not_authorized|%');
update employees set remote_punch_enabled=true where id=:SAM;

-- ---- main site changes, deactivation, deletes
select set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true);
update employees set site_id=:B where id=:SAM;
select t('main site moved to B: no double entry', (select count(*) from employee_sites where employee_id=:SAM)=0 and names(:A)='Ann OnlyA');
update employees set site_id=:A where id=:SAM;
select set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true);
update employees set active=false where id=:SAM;
select t('deactivated: on neither tablet', names(:A)='Ann OnlyA' and names(:B)='Bob OnlyB');
update employees set active=true where id=:SAM;

-- ---- the 14-day preview, then its end, then an upgrade
update admins set plan='free', created_at=now()-interval '3 days' where id='00000000-0000-0000-0000-0000000000a0';
select t('Free, day 3 of the preview: works', names(:B)='Bob OnlyB,Sam Shared' and set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true)='ok');
update admins set created_at=now()-interval '15 days' where id='00000000-0000-0000-0000-0000000000a0';
select t('preview over: tablet B no longer lists Sam, tablet A does', names(:B)='Bob OnlyB' and names(:A)='Ann OnlyA,Sam Shared', names(:B));
select t('preview over: adding a second site refused', set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true)='plan');
select t('preview over: the second site does not count for phones either', (select count(*) from _employee_extra_sites(:SAM))=0);
select t('preview over: nothing deleted', (select count(*) from employee_sites)=1);
update admins set plan='growth' where id='00000000-0000-0000-0000-0000000000a0';
select t('upgraded: back by itself', names(:B)='Bob OnlyB,Sam Shared');
select t('removing the second site always works', set_employee_sites(:SAM, :CO, '[]', false)='ok' and (select main_site_phone_ok from employees where id=:SAM));
select set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true);

-- an extra site becomes the main one: its phone choice comes along
select set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',false),jsonb_build_object('site_id',:C,'phone_ok',true)), true);
update employees set site_id=:B where id=:SAM;
select t('B (tablet only) becomes the main site: still tablet only', (select not main_site_phone_ok from employees where id=:SAM) and ph('sam','IN',:B,49.7570,-112.6200)='true||Yard C');
delete from punches where emp_id=:SAM;
-- deleting the main site
select t('rehome: a site of another account refused', rehome_shared_employees(:F, :CO) is null and rehome_shared_employees(:B, array['00000000-0000-0000-0000-0000000000c2']::uuid[]) is null);
select t('rehome: one person moved', rehome_shared_employees(:B, :CO)=1);
select t('rehome: Sam moves from B to C, Bob does not', (select site_id from employees where id=:SAM)=:C and (select site_id from employees where name='Bob OnlyB')=:B and (select remote_punch_enabled from employees where id=:SAM));
update employees set site_id=:B where id=:SAM;
select set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:A,'phone_ok',false)), true);
select rehome_shared_employees(:B, :CO);
select t('rehome to a tablet-only site: Remote Clock-In goes off', (select site_id=:A and not remote_punch_enabled from employees where id=:SAM));
update employees set remote_punch_enabled=true where id=:SAM;
select set_employee_sites(:SAM, :CO, jsonb_build_array(jsonb_build_object('site_id',:B,'phone_ok',true)), true);
select t('manager view: who works at more than one site', (select count(*) from _sites_multi_people(array[:B]::uuid[]) where employee_id=:SAM and not main_here)=1 and (select count(*) from _sites_multi_people(array[:A]::uuid[]) where main_here)=1 and (select count(*) from _sites_multi_people(array[:C]::uuid[]))=0);
update admins set plan='free', created_at=now()-interval '60 days' where id='00000000-0000-0000-0000-0000000000a0';
select t('manager view: empty once the plan is over', (select count(*) from _sites_multi_people(array[:A,:B]::uuid[]))=0);
update admins set plan='growth' where id='00000000-0000-0000-0000-0000000000a0';

-- ---- Growth and up (20261225): Starter, the preview, and an exception
create function plan(p_plan text, p_days int, p_mail text default null) returns void language sql as $f$ update admins set plan=p_plan, created_at=now()-make_interval(days=>p_days), email=p_mail where id='00000000-0000-0000-0000-0000000000a0' $f$;
create function counts_at_b() returns boolean language sql as $f$ select names('00000000-0000-0000-0000-00000000005b')='Bob OnlyB,Sam Shared' $f$;
create function addb() returns text language sql as $f$ select set_employee_sites('00000000-0000-0000-0000-0000000000e1', array['00000000-0000-0000-0000-0000000000c1']::uuid[], jsonb_build_array(jsonb_build_object('site_id','00000000-0000-0000-0000-00000000005b','phone_ok',true)), true) $f$;
select t('growth: yes', counts_at_b() and addb()='ok');
select plan('business',60); select t('business: yes', counts_at_b() and addb()='ok');
select plan('starter',60);
select t('starter: the second site stops counting, everywhere', not counts_at_b() and names(:A)='Ann OnlyA,Sam Shared' and (select count(*) from _employee_extra_sites(:SAM))=0 and (select count(*) from _sites_multi_people(array[:A,:B]::uuid[]))=0);
select t('starter: adding a second site refused, removing allowed', addb()='plan' and (select count(*) from employee_sites where employee_id=:SAM)=1);
select t('starter: by phone only the main site counts', (select string_agg(name,',') from portal_get_sites('sam')) not like '%Shop B,Shop B%' and ph('sam','IN',:A,49.7570,-112.6200) like 'false|too_far|%');
select plan('starter',5); select t('starter bought during the first 14 days: kept until they end', counts_at_b() and addb()='ok');
select plan('free',5); select t('free, first 14 days: yes', counts_at_b() and addb()='ok');
select plan('free',60); select t('free after: no', not counts_at_b() and addb()='plan');
-- the exception
select plan('starter',60,'Boss@Acme.test');
update admins set created_at=now()-interval '60 days' where id='00000000-0000-0000-0000-0000000000b0';
select t('exception: given to an existing account', grant_multi_site(' boss@acme.test ')='given to 1 company'); select t('exception: the website is told', (select multi_site_included from companies where id=(:CO)[1]));
select t('exception: starter works', counts_at_b() and addb()='ok');
select t('exception: nobody else gets it', (select count(*) from companies where multi_site_included)=1 and not company_has_multi_site((:CO2)[1]));
select t('exception: giving it twice changes nothing', grant_multi_site('boss@acme.test')='given to 1 company' and (select count(*) from plan_exceptions)=1);
select plan('free',60,'boss@acme.test'); select t('exception: not on Free once the first 14 days are over', not counts_at_b() and addb()='plan');
select plan('starter',60,'new@acme.test'); update companies set name=name; select t('exception: stays when the address changes', counts_at_b());
update admins set email='boss@acme.test' where id='00000000-0000-0000-0000-0000000000b0'; update companies set multi_site_included=true where id=(:CO2)[1];
select t('exception: whoever takes the old address, or writes the column, gets nothing', not (select multi_site_included from companies where id=(:CO2)[1]) and not company_has_multi_site((:CO2)[1]));
select t('exception: saved before the sign-up', grant_multi_site('soon@later.test')='saved, waiting for the sign-up');
insert into admins(id,plan,email) values ('00000000-0000-0000-0000-0000000000f0','starter','Soon@Later.test');
insert into companies(id,admin_id,name) values ('00000000-0000-0000-0000-0000000000cf','00000000-0000-0000-0000-0000000000f0','Later Co');
select t('exception: ...taken at the sign-up', (select multi_site_included from companies where name='Later Co'));
insert into companies(admin_id,name,multi_site_included) values ('00000000-0000-0000-0000-0000000000b0','Sneaky',true); insert into companies(admin_id,name,multi_site_included) values (null,'Nobody',true);
select t('exception: a new company cannot give it to itself', not exists (select 1 from companies where name in ('Sneaky','Nobody') and multi_site_included));
delete from companies where name in ('Sneaky','Nobody','Later Co'); delete from admins where email='Soon@Later.test';
select t('exception: free again after the account is deleted', (select admin_id is null from plan_exceptions where owner_email='soon@later.test'));
select t('exceptions: nobody reads or writes the table, only service_role gives one', not has_table_privilege('anon','plan_exceptions','select') and not has_table_privilege('authenticated','plan_exceptions','select') and not has_table_privilege('service_role','plan_exceptions','select') and not has_table_privilege('service_role','plan_exceptions','insert') and (select relrowsecurity from pg_class where relname='plan_exceptions')
  and not exists (select 1 from pg_proc where proname in ('grant_multi_site','company_has_multi_site','_company_multi_site_included') and (has_function_privilege('anon',oid,'execute') or has_function_privilege('authenticated',oid,'execute'))) and has_function_privilege('service_role','grant_multi_site(text)','execute'));
delete from punches where emp_id=:SAM; select plan('growth',60);

-- deleting Shop B the way the website does: its people, then the site
delete from employees where site_id=:B; delete from sites where id=:B;
select t('Shop B deleted: Sam is still there, back to one site', (select count(*) from employees where id=:SAM)=1 and (select count(*) from employee_sites)=0 and (select count(*) from employees where name='Bob OnlyB')=0);

-- ---- who can reach what
select t('table: row security on', (select relrowsecurity from pg_class where relname='employee_sites'));
select t('table: anon and authenticated have nothing', not has_table_privilege('anon','employee_sites','select') and not has_table_privilege('authenticated','employee_sites','select'));
select t('table: service_role reads only', has_table_privilege('service_role','employee_sites','select') and not has_table_privilege('service_role','employee_sites','insert') and not has_table_privilege('service_role','employee_sites','update') and not has_table_privilege('service_role','employee_sites','delete'));
select t('anon runs none of the inner functions', not exists (select 1 from pg_proc where proname in ('_employee_extra_sites','_site_shared_employees','_site_multi_employees','_portal_punch_site','set_employee_sites','rehome_shared_employees','_sites_multi_people','_kiosk_bootstrap_core','kiosk_recent_punches','_employee_sites_follow_main') and (has_function_privilege('anon',oid,'execute') or has_function_privilege('authenticated',oid,'execute'))));
select t('anon runs portal_get_work_sites, and a bad token gets nothing', has_function_privilege('anon','portal_get_work_sites(text)','execute') and (select count(*) from portal_get_work_sites('nope'))=0);
grant usage on schema public to service_role; grant select on punches, employees, sites to service_role;
set role service_role;
select count(*) from kiosk_recent_punches('00000000-0000-0000-0000-00000000005a');
reset role;
select t('kiosk_recent_punches runs as service_role', true);
SQL
run -At -c "select 'FAIL  '||n||coalesce('  (got '||got||')','') from r where not ok"
P=$(run -At -c "select count(*) from r where ok"); F=$(run -At -c "select count(*) from r where not ok")
echo "$P passed, $F failed"; [ "$F" = 0 ]
