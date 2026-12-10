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

notify pgrst, 'reload schema';
