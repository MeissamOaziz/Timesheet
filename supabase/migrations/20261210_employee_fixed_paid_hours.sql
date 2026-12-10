-- Fixed paid time per shift, set per employee (plan approved 2026-12-10).
-- A delivery driver's run (clock-in when leaving, clock-out when back) counts as exactly
-- fixed_paid_minutes, whatever its real length, for shifts that start on or after fixed_paid_from.
-- Both null = off (the default for every existing employee, so applying this changes nothing).
--
-- No new table: employees already has RLS on and no browser-role grants; secure-db is the only
-- writer and refuses managers and plans below Growth for these two columns.
-- The portal needs the employee's OWN rule for "My hours", so portal_get_company_payroll gains two
-- columns. It returns a TABLE, so it must be dropped and created again (42P13); the grants below are
-- the live ones read on 2026-12-10: postgres (owner), service_role and anon execute.

alter table public.employees
  add column if not exists fixed_paid_minutes integer null,
  add column if not exists fixed_paid_from date null;

alter table public.employees
  drop constraint if exists employees_fixed_paid_minutes_range,
  add constraint employees_fixed_paid_minutes_range
    check (fixed_paid_minutes is null or fixed_paid_minutes between 5 and 720),
  drop constraint if exists employees_fixed_paid_both_or_neither,
  add constraint employees_fixed_paid_both_or_neither
    check ((fixed_paid_minutes is null) = (fixed_paid_from is null));

comment on column public.employees.fixed_paid_minutes is
  'Fixed paid minutes per completed shift (5..720), null = off. Real punch times are kept; hours maths uses this.';
comment on column public.employees.fixed_paid_from is
  'First day (punch_date of the shift''s clock-in) the fixed paid time applies. Null exactly when fixed_paid_minutes is null.';

drop function if exists public.portal_get_company_payroll(text);

create function public.portal_get_company_payroll(p_session text)
returns table(
  company_id uuid, payroll_frequency text, week_start text, payroll_anchor_date date,
  track_overtime boolean, remote_punch_enabled boolean,
  ot_daily_hours integer, ot_weekly_hours integer, punch_rounding integer, lunch_break_paid_minutes integer,
  fixed_paid_minutes integer, fixed_paid_from date
)
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid; v_co uuid;
begin
  v_emp := public._resolve_portal_session(p_session);
  if v_emp is null then return; end if;
  select e.company_id into v_co from employees e where e.id = v_emp;
  if v_co is null then return; end if;
  -- The fixed rule comes from the signed-in employee's own row only.
  return query
  select c.id, c.payroll_frequency, c.week_start, c.payroll_anchor_date, c.track_overtime, c.remote_punch_enabled,
         c.ot_daily_hours, c.ot_weekly_hours, c.punch_rounding, c.lunch_break_paid_minutes,
         e.fixed_paid_minutes, e.fixed_paid_from
  from companies c join employees e on e.id = v_emp
  where c.id = v_co;
end;
$function$;

revoke all on function public.portal_get_company_payroll(text) from public, anon, authenticated;
grant execute on function public.portal_get_company_payroll(text) to anon, service_role;

-- "My hours" must group a run the way the admin side does (a break or a label switch inside a run keeps it one
-- run), so the portal's punch list gains is_break and is_switch. Same body as the live function read on
-- 2026-12-10 (watch-aware session resolver, label join, order), two columns appended at the end. Side effect,
-- intended: the portal's existing paid-break rows (which test is_break) start showing, as the admin report does.
drop function if exists public.portal_get_punches(text, date, date);

create function public.portal_get_punches(p_session text, p_from date, p_to date)
returns table(
  id uuid, type text, punch_date date, punch_time text, punched_at timestamp with time zone, site_name text,
  label_id uuid, label_name text, label_color text, source text, review_flags text[], geo_note text, time_verified boolean,
  is_break boolean, is_switch boolean
)
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid;
begin
  v_emp := public._resolve_portal_session_watch(p_session);
  if v_emp is null then return; end if;
  return query
  select p.id, p.type, p.punch_date, p.punch_time, p.punched_at, p.site_name,
         w.id, w.name, w.color,
         p.source, p.review_flags, p.geo_note, p.time_verified,
         coalesce(p.is_break, false), coalesce(p.is_switch, false)
  from punches p
  left join work_labels w on w.id = p.label_id and w.company_id = p.company_id
  where p.emp_id = v_emp
    and p.punch_date >= p_from
    and p.punch_date <= p_to
  order by p.punched_at asc;
end;
$function$;

revoke all on function public.portal_get_punches(text, date, date) from public, anon, authenticated;
grant execute on function public.portal_get_punches(text, date, date) to anon, service_role;

-- Terminals: the kiosk bootstrap returns each employee row minus what a terminal must not see. The pay rule
-- is not a terminal's business (co-workers could read it), so it is removed like the PIN and the email.
-- Same signature and return type, so CREATE OR REPLACE keeps the grants; body otherwise identical to live.
create or replace function public.get_kiosk_bootstrap_v2(p_site_id uuid)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  v_site sites%rowtype;
  v_co companies%rowtype;
  v_emps json;
begin
  select * into v_site from sites where id = p_site_id;
  if v_site.id is null then
    return json_build_object('ok', false, 'error', 'site_not_found');
  end if;
  select * into v_co from companies where id = v_site.company_id;
  select coalesce(json_agg(
           ((to_jsonb(e) - 'pin' - 'email' - 'fixed_paid_minutes' - 'fixed_paid_from')
            || jsonb_build_object('has_pin', coalesce(e.pin, '') <> '', 'has_email', coalesce(e.email, '') <> ''))
           order by e.name), '[]'::json)
    into v_emps
    from employees e
   where e.site_id = p_site_id and e.active = true;
  return json_build_object(
    'ok', true,
    'site', (to_jsonb(v_site) - 'access_code')::json,
    'company', (to_jsonb(v_co) - 'admin_id')::json,
    'employees', v_emps);
end;
$function$;

notify pgrst, 'reload schema';
