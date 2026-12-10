-- The employee portal's "My hours" paid back break minutes even when the company no longer tracks lunch breaks
-- (a downgrade switches track_lunch_breaks off but leaves lunch_break_paid_minutes). The admin report counts them
-- only while tracking is on; the payroll emails now do the same. portal_get_company_payroll returns 0 paid break
-- minutes when tracking is off, so the portal (and the employee phone app, which reads the same function) agree.
-- Same columns as 20261211_portal_payroll_forgot_out_hours.sql, so create or replace keeps the grants.

create or replace function public.portal_get_company_payroll(p_session text)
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
         c.ot_daily_hours, c.ot_weekly_hours, c.punch_rounding,
         case when c.track_lunch_breaks then c.lunch_break_paid_minutes else 0 end,
         e.fixed_paid_minutes, e.fixed_paid_from, c.forgot_out_hours
  from companies c join employees e on e.id = v_emp
  where c.id = v_co;
end;
$function$;

revoke all on function public.portal_get_company_payroll(text) from public, anon, authenticated;
grant execute on function public.portal_get_company_payroll(text) to anon, service_role;

notify pgrst, 'reload schema';
