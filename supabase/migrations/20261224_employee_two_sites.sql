-- One employee, more than one site ("Also works at").
--
-- Until now an employee belonged to exactly one site (employees.site_id): only that site's tablet listed them, and the
-- employee portal measured the geofence from that site alone. employees.site_id stays the MAIN site (payroll emails,
-- reports, time off and the main manager all keep using it). This adds the other sites a person works at, and for each
-- site whether they may clock in there from their phone:
--   employee_sites              one row per extra site, with its own phone switch (phone_ok)
--   employees.main_site_phone_ok  the same switch for the main site; only read while the person has an extra site
-- The company's Remote Access switch and the employee's Remote Clock-In switch still come first: with either off,
-- nobody clocks in by phone anywhere.
--
-- What changes for a person with an extra site:
--   * every tablet of their sites lists them, and knows their latest punch whichever site it was made at, so a clock-in
--     at one shop can be closed at the other and is never doubled;
--   * a phone punch is recorded at the site whose perimeter they are in, among the sites where their phone is allowed;
--   * the phone app offers only the sites where their phone is allowed.
-- People without an extra site: nothing changes (every new branch is behind "has an extra site").
-- Part of the paid features (Starter and up, and the 14-day preview): when the account no longer has them, the extra
-- sites stop counting at once and come back on an upgrade. Nothing is deleted.
--
-- Only set_employee_sites() writes the new table; secure-db calls it for owners and co-admins. The table is not
-- granted for writing to anyone, service_role included.
-- Additive: one table, one column, one trigger, new helper functions, five functions changed. All or nothing.
begin;

-- 1 -- data ------------------------------------------------------------------------------------------------------
create table if not exists public.employee_sites (
  id          uuid primary key default gen_random_uuid(),   -- secure-db pages every read on id
  employee_id uuid not null references public.employees(id) on delete cascade,
  site_id     uuid not null references public.sites(id) on delete cascade,
  company_id  uuid not null references public.companies(id) on delete cascade,
  phone_ok    boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (employee_id, site_id)
);
create index if not exists employee_sites_site_idx on public.employee_sites (site_id);
create index if not exists employee_sites_company_idx on public.employee_sites (company_id);
alter table public.employee_sites enable row level security;
revoke all on table public.employee_sites from public, anon, authenticated, service_role;
grant select on table public.employee_sites to service_role;
comment on table public.employee_sites is
  'Sites an employee works at besides employees.site_id. Written only by set_employee_sites().';

alter table public.employees
  add column if not exists main_site_phone_ok boolean not null default true;
comment on column public.employees.main_site_phone_ok is
  'Phone clock-in allowed at the main site. Read only while the employee has a row in employee_sites.';

-- A person whose main site becomes one of their extra sites keeps one entry for it, not two; a person moved to another
-- company loses the old company's sites. The phone choice of that site moves with it: "tablet only" stays tablet only.
create or replace function public._employee_sites_follow_main()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare v_phone boolean;
begin
  delete from employee_sites x where x.employee_id = new.id and x.company_id is distinct from new.company_id;
  delete from employee_sites x where x.employee_id = new.id and x.site_id = new.site_id returning x.phone_ok into v_phone;
  if v_phone is not null then
    update employees e set main_site_phone_ok = v_phone where e.id = new.id and e.main_site_phone_ok is distinct from v_phone;
  end if;
  return null;
end;
$function$;
revoke all on function public._employee_sites_follow_main() from public, anon, authenticated;

drop trigger if exists employee_sites_follow_main on public.employees;
create trigger employee_sites_follow_main
  after update of site_id, company_id on public.employees
  for each row
  when (old.site_id is distinct from new.site_id or old.company_id is distinct from new.company_id)
  execute function public._employee_sites_follow_main();

-- 2 -- the one reading of the rule ---------------------------------------------------------------------------------
-- The extra sites that count right now: same company, and the account has the paid features.
create or replace function public._employee_extra_sites(p_emp uuid)
returns table(site_id uuid, phone_ok boolean)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select x.site_id, x.phone_ok
    from employee_sites x
    join employees e on e.id = x.employee_id
    join sites s on s.id = x.site_id and s.company_id = e.company_id
   where x.employee_id = p_emp
     and x.site_id is distinct from e.site_id
     and public.company_has_paid_features(e.company_id);
$function$;
revoke all on function public._employee_extra_sites(uuid) from public, anon, authenticated;
grant execute on function public._employee_extra_sites(uuid) to service_role;

-- The active people a site's tablet lists although their main site is another one.
create or replace function public._site_shared_employees(p_site_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path to 'public'
as $function$
  select x.employee_id
    from employee_sites x
    join sites s on s.id = x.site_id
    join employees e on e.id = x.employee_id and e.company_id = s.company_id
   where x.site_id = p_site_id
     and e.active = true
     and e.site_id is distinct from p_site_id
     and public.company_has_paid_features(s.company_id);
$function$;
revoke all on function public._site_shared_employees(uuid) from public, anon, authenticated;
grant execute on function public._site_shared_employees(uuid) to service_role;

-- For a manager: the people with more than one site whom the manager meets at these sites, and whether their main site
-- is one of them. Empty when the account no longer has the paid features, so nothing stays visible past the plan.
create or replace function public._sites_multi_people(p_sites uuid[])
returns table(employee_id uuid, main_here boolean)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select distinct e.id, coalesce(e.site_id = any(p_sites), false)
    from employee_sites x
    join employees e on e.id = x.employee_id
    join sites s on s.id = x.site_id and s.company_id = e.company_id
   where (x.site_id = any(p_sites) or e.site_id = any(p_sites))
     and x.site_id is distinct from e.site_id
     and public.company_has_paid_features(e.company_id);
$function$;
revoke all on function public._sites_multi_people(uuid[]) from public, anon, authenticated;
grant execute on function public._sites_multi_people(uuid[]) to service_role;

-- Which site a phone punch belongs to. Null = this person may not clock in by phone at any site they could be at.
-- Without an extra site the answer is the site the phone sent, exactly as before.
--   1. inside the perimeter of one or more allowed sites: the nearest one (the claimed accuracy counts for at most
--      150 m, the same grace portal_punch gives);
--   2. otherwise the site the phone sent, when it is allowed and does not insist on the perimeter;
--   3. otherwise, for a clock-out, the site of the open clock-in, when allowed;
--   4. otherwise the site the phone sent, then any other allowed site. portal_punch then applies that site's rule
--      (at a strict site: too_far or location_required).
-- A clock-out from a shift opened at a strict site where the phone is allowed never falls back to a looser site (2 is
-- skipped, 3 applies): otherwise picking the site without a perimeter would close the shift from anywhere.
create or replace function public._portal_punch_site(p_emp uuid, p_site uuid, p_type text,
                                                     p_lat double precision, p_lng double precision, p_acc double precision)
returns uuid
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_open uuid;
  v_site uuid;
  v_held boolean := false;
  v_grace double precision := least(greatest(coalesce(p_acc, 0), 0), 150);
begin
  if not exists (select 1 from public._employee_extra_sites(p_emp)) then
    return p_site;
  end if;
  if p_type = 'OUT' then
    select p.site_id into v_open from punches p
     where p.emp_id = p_emp and p.punched_at <= now() + interval '5 minutes'
     order by p.punched_at desc limit 1;
    v_held := exists (select 1 from sites s where s.id = v_open and s.geo_strict)
      and (exists (select 1 from employees e where e.id = p_emp and e.site_id = v_open and e.main_site_phone_ok)
           or exists (select 1 from public._employee_extra_sites(p_emp) x where x.site_id = v_open and x.phone_ok));
  end if;
  with allowed as (
    select e.site_id as sid from employees e where e.id = p_emp and e.site_id is not null and e.main_site_phone_ok
    union
    select x.site_id from public._employee_extra_sites(p_emp) x where x.phone_ok
  ), placed as (
    select s.id, s.name, coalesce(s.geo_strict, false) as strict, s.geo_radius_m,
           case when s.geo_lat is not null and s.geo_lng is not null
                 and p_lat between -90 and 90 and p_lng between -180 and 180 then
             6371000 * acos(least(1.0, greatest(-1.0,
               cos(radians(s.geo_lat)) * cos(radians(p_lat)) * cos(radians(p_lng) - radians(s.geo_lng))
               + sin(radians(s.geo_lat)) * sin(radians(p_lat))))) end as dist
      from allowed a join sites s on s.id = a.sid
  )
  select q.id into v_site
    from placed q
   order by case when q.dist is not null and q.geo_radius_m is not null and q.dist - v_grace <= q.geo_radius_m then 0
                 when q.id = p_site and not q.strict and not v_held then 1
                 when q.id = v_open then 2
                 when q.id = p_site then 3
                 else 4 end,
            q.dist asc nulls last, q.name, q.id
   limit 1;
  return v_site;
end;
$function$;
revoke all on function public._portal_punch_site(uuid, uuid, text, double precision, double precision, double precision) from public, anon, authenticated;
grant execute on function public._portal_punch_site(uuid, uuid, text, double precision, double precision, double precision) to service_role;

-- 3 -- the only writer ---------------------------------------------------------------------------------------------
-- p_companies: the companies of the signed-in account (secure-db works them out from the session, never the browser).
-- p_sites: [{"site_id": "...", "phone_ok": true}, ...], the full list of extra sites; [] removes them all.
create or replace function public.set_employee_sites(p_employee uuid, p_companies uuid[], p_sites jsonb, p_main_phone boolean)
returns text
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_co uuid; v_main uuid; v_n int; v_ok int;
begin
  select e.company_id, e.site_id into v_co, v_main from employees e where e.id = p_employee for update;
  if v_co is null or p_companies is null or not (v_co = any(p_companies)) then return 'not_found'; end if;
  if p_sites is null or jsonb_typeof(p_sites) <> 'array' or jsonb_array_length(p_sites) > 200 then return 'bad_sites'; end if;
  v_n := jsonb_array_length(p_sites);
  if v_n > 0 and v_main is null then return 'no_main_site'; end if;
  if v_n > 0 and not public.company_has_paid_features(v_co) then return 'plan'; end if;
  select count(distinct s.id) into v_ok
    from jsonb_array_elements(p_sites) j
    join sites s on s.id::text = lower(j->>'site_id') and s.company_id = v_co and s.id <> v_main
   where jsonb_typeof(j->'phone_ok') = 'boolean';
  if v_ok <> v_n then return 'bad_sites'; end if;

  delete from employee_sites x where x.employee_id = p_employee;
  insert into employee_sites (employee_id, site_id, company_id, phone_ok)
  select p_employee, (j->>'site_id')::uuid, v_co, (j->>'phone_ok')::boolean from jsonb_array_elements(p_sites) j;
  update employees e set main_site_phone_ok = case when v_n = 0 then true else coalesce(p_main_phone, true) end
   where e.id = p_employee;
  return 'ok';
end;
$function$;
revoke all on function public.set_employee_sites(uuid, uuid[], jsonb, boolean) from public, anon, authenticated;
grant execute on function public.set_employee_sites(uuid, uuid[], jsonb, boolean) to service_role;

-- Before a site is deleted: everyone whose main site it is and who also works elsewhere gets their other site as main site,
-- so deleting "the people of this site" never takes them or their hours. Returns how many were moved, null when the
-- site is not one of p_companies. Someone left with one site where the phone was not allowed has Remote Clock-In off.
create or replace function public.rehome_shared_employees(p_site uuid, p_companies uuid[])
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare v_n integer := 0; r record;
begin
  if p_companies is null or not exists (select 1 from sites s where s.id = p_site and s.company_id = any(p_companies)) then return null; end if;
  for r in
    select e.id, (select x.site_id from employee_sites x join sites s on s.id = x.site_id and s.company_id = e.company_id
                   where x.employee_id = e.id and x.site_id <> p_site order by x.created_at, x.site_id limit 1) as next_site
      from employees e where e.site_id = p_site for update of e
  loop
    if r.next_site is null then continue; end if;
    update employees e set site_id = r.next_site where e.id = r.id;
    update employees e set remote_punch_enabled = false
     where e.id = r.id and not e.main_site_phone_ok and e.remote_punch_enabled
       and not exists (select 1 from employee_sites x where x.employee_id = e.id and x.site_id <> p_site and x.phone_ok);
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$function$;
revoke all on function public.rehome_shared_employees(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.rehome_shared_employees(uuid, uuid[]) to service_role;

-- 4 -- tablets -------------------------------------------------------------------------------------------------------
-- Same body as 20261220_kiosk_device_approval.sql plus the shared people. They come back with THIS site as their
-- site_id, because that is what a tablet needs to know ("works here"), and so tablets on an older page or app version
-- list them too.
create or replace function public._kiosk_bootstrap_core(p_site_id uuid)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  v_site json;
  v_company uuid;
  v_co json;
  v_emps json;
begin
  select s.company_id,
         json_build_object('id', s.id, 'name', s.name, 'company_id', s.company_id,
                           'require_device_token', s.require_device_token)
    into v_company, v_site
    from sites s where s.id = p_site_id;
  if v_site is null then
    return json_build_object('ok', false, 'error', 'site_not_found');
  end if;
  select json_build_object('id', c.id, 'name', c.name, 'logo_url', c.logo_url,
                           'track_lunch_breaks', c.track_lunch_breaks,
                           'visitor_checkin_enabled', c.visitor_checkin_enabled,
                           'punch_label_mode', c.punch_label_mode)
    into v_co
    from companies c where c.id = v_company;
  select coalesce(json_agg(
           json_build_object('id', e.id, 'name', e.name, 'dept', e.dept, 'emp_code', e.emp_code,
                             'company_id', e.company_id, 'site_id', p_site_id, 'active', e.active,
                             'photo_url', e.photo_url,
                             'has_pin', coalesce(e.pin, '') <> '', 'has_email', coalesce(e.email, '') <> '')
           order by e.name), '[]'::json)
    into v_emps
    from employees e
   where e.active = true
     and (e.site_id = p_site_id or e.id in (select public._site_shared_employees(p_site_id)));
  return json_build_object('ok', true, 'site', v_site, 'company', v_co, 'employees', v_emps);
end;
$function$;
revoke all on function public._kiosk_bootstrap_core(uuid) from public, anon, authenticated;
grant execute on function public._kiosk_bootstrap_core(uuid) to service_role;

-- Everyone at this site who works at more than one: the tablet gets their punches from every site (without the
-- location details of the other sites' punches, and under this site's own id: a tablet is never told another site's
-- id, only its name), so "clocked in" means the same thing on each tablet.
create or replace function public._site_multi_employees(p_site_id uuid)
returns setof uuid
language sql
stable
security definer
set search_path to 'public'
as $function$
  select public._site_shared_employees(p_site_id)
  union
  select e.id from employees e
   where e.site_id = p_site_id and e.active = true
     and exists (select 1 from employee_sites x where x.employee_id = e.id)
     and exists (select 1 from public._employee_extra_sites(e.id));
$function$;
revoke all on function public._site_multi_employees(uuid) from public, anon, authenticated;
grant execute on function public._site_multi_employees(uuid) to service_role;

create or replace function public.kiosk_recent_punches(p_site_id uuid, p_hours integer default 36)
returns setof public.punches
language sql
stable
set search_path to 'public'
as $function$
  with multi as materialized (select array(select public._site_multi_employees(p_site_id)) as ids)
  select (jsonb_populate_record(null::public.punches,
            to_jsonb(p) - 'geo_note' - 'review_flags' - 'client_op_id' - 'clock_skew_s'
            - case when p.site_id is distinct from p_site_id
                   then array['geo_lat', 'geo_lng', 'geo_accuracy_m', 'geo_distance_m'] else array[]::text[] end
            || jsonb_build_object('site_id', p_site_id))).*
  from public.punches p
  where (p.site_id = p_site_id or p.emp_id = any ((select ids from multi)::uuid[]))
    and (
      p.punched_at >= now() - make_interval(hours => least(greatest(coalesce(p_hours, 36), 1), 168))
      or p.id in (
        select distinct on (q.emp_id) q.id
        from public.punches q
        where q.site_id = p_site_id or q.emp_id = any ((select ids from multi)::uuid[])
        order by q.emp_id, q.punched_at desc
      )
    )
  order by p.punched_at desc
  limit 1000;
$function$;

-- 5 -- phones --------------------------------------------------------------------------------------------------------
-- portal_punch: one line changes, in the stored definition (like 20261113, 20261213 and 20261214).
-- portal_get_sites: a person with extra sites is offered only the sites where their phone is allowed.
-- portal_report_refused_punch: the refusal and the open clock-in may be at two different sites of the same person.
do $mig$
declare
  v_proc regprocedure; v_def text; v_old text; v_new text; v_src text;
begin
  v_proc := 'public.portal_punch(text,text,uuid,date,text,timestamptz,double precision,double precision,double precision,uuid,uuid,bigint,text,bigint,text,text)'::regprocedure;
  v_src := (select replace(prosrc, E'\r', '') from pg_proc where oid = v_proc);
  if md5(v_src) <> 'f7c8209eba37422eee39381516891325' then   -- 20261104 + 20261113 + 20261126 + 20261128 + 20261213 + 20261214
    raise exception 'portal_punch is not the expected version; rewrite this migration against the current definition';
  end if;
  v_old := '    where s.id = p_site_id and s.company_id = v_company_id;';
  v_new := '    where s.id = public._portal_punch_site(v_emp, p_site_id, p_type, p_lat, p_lng, p_accuracy_m) and s.company_id = v_company_id;  -- 20261224: people with two sites';
  v_def := pg_get_functiondef(v_proc);
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'expected the site lookup of portal_punch exactly once';
  end if;
  execute replace(v_def, v_old, v_new);
  if (select md5(replace(prosrc, E'\r', '')) from pg_proc where oid = v_proc) <> md5(replace(v_src, v_old, v_new)) then
    raise exception 'portal_punch after the change is not the expected definition';
  end if;
  if has_function_privilege('authenticated', v_proc, 'execute') or not has_function_privilege('anon', v_proc, 'execute') then
    raise exception 'portal_punch grants changed';
  end if;

  v_proc := 'public.portal_get_sites(text)'::regprocedure;
  v_old := '  where s.company_id = v_company_id';
  v_new := '  where s.company_id = v_company_id
    and (not exists (select 1 from public._employee_extra_sites(v_emp))
         or s.id in (select x.site_id from public._employee_extra_sites(v_emp) x where x.phone_ok)
         or exists (select 1 from employees m where m.id = v_emp and m.site_id = s.id and m.main_site_phone_ok))';
  v_def := pg_get_functiondef(v_proc);
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'expected the company condition of portal_get_sites exactly once';
  end if;
  execute replace(v_def, v_old, v_new);
  if has_function_privilege('authenticated', v_proc, 'execute') or not has_function_privilege('anon', v_proc, 'execute') then
    raise exception 'portal_get_sites grants changed';
  end if;

  v_proc := 'public.portal_report_refused_punch(text,date,text,text)'::regprocedure;
  v_old := '    if v_last.site_id is not null and v_last.site_id <> v_site then';
  v_new := '    if v_last.site_id is not null and v_last.site_id <> v_site
       and not exists (select 1 from public._employee_extra_sites(v_emp)) then';
  v_def := pg_get_functiondef(v_proc);
  if (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 then
    raise exception 'expected the site comparison of portal_report_refused_punch exactly once';
  end if;
  execute replace(v_def, v_old, v_new);
  if has_function_privilege('authenticated', v_proc, 'execute') or not has_function_privilege('anon', v_proc, 'execute') then
    raise exception 'portal_report_refused_punch grants changed';
  end if;
end
$mig$;

-- The web portal asks which sites to offer. Empty for everyone who works at one site, so the page stays as it is.
create or replace function public.portal_get_work_sites(p_session text)
returns table(id uuid, name text, is_main boolean, phone_ok boolean)
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid;
begin
  v_emp := public._resolve_portal_session(p_session);
  if v_emp is null or not exists (select 1 from public._employee_extra_sites(v_emp)) then return; end if;
  return query
  select s.id, s.name, s.id = e.site_id,
         case when s.id = e.site_id then e.main_site_phone_ok
              else coalesce((select x.phone_ok from public._employee_extra_sites(v_emp) x where x.site_id = s.id), false) end
    from employees e
    join sites s on s.id = e.site_id or s.id in (select x.site_id from public._employee_extra_sites(v_emp) x)
   where e.id = v_emp
   order by (s.id = e.site_id) desc, s.name;
end;
$function$;
revoke all on function public.portal_get_work_sites(text) from public, anon, authenticated;
grant execute on function public.portal_get_work_sites(text) to anon, service_role;

notify pgrst, 'reload schema';
commit;
