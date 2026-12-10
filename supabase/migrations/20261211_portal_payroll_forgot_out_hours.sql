-- The employee portal's "My hours" leaves a clock-in open (not paid) when its clock-out lands on a later day
-- more than the company's forgot-clock-out limit after it, the same rule as the admin report and the payroll
-- emails (owner decision 2026-12-10). The portal needs that limit, so portal_get_company_payroll returns
-- companies.forgot_out_hours as one more column at the end. Everything else is the live body read on
-- 2026-12-10, unchanged. A changed return type needs drop + create (42P13); the grants are put back exactly as
-- they were (anon for the portal page, service_role).

drop function if exists public.portal_get_company_payroll(text);

create function public.portal_get_company_payroll(p_session text)
returns table(
  company_id uuid, payroll_frequency text, week_start text, payroll_anchor_date date,
  track_overtime boolean, remote_punch_enabled boolean,
  ot_daily_hours integer, ot_weekly_hours integer, punch_rounding integer, lunch_break_paid_minutes integer,
  fixed_paid_minutes integer, fixed_paid_from date, forgot_out_hours integer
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
         e.fixed_paid_minutes, e.fixed_paid_from, c.forgot_out_hours
  from companies c join employees e on e.id = v_emp
  where c.id = v_co;
end;
$function$;

revoke all on function public.portal_get_company_payroll(text) from public, anon, authenticated;
grant execute on function public.portal_get_company_payroll(text) to anon, service_role;

notify pgrst, 'reload schema';
