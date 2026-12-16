-- A clock-in tablet gets exactly the columns its screen uses, listed by name. It used to get whole rows minus a few,
-- so every column added to sites, companies or employees reached the tablets unless someone remembered to remove it.
-- Same signature and return type, so CREATE OR REPLACE keeps the grants. get_kiosk_bootstrap calls this one.
-- Used by: index.html (kiosk start, punch page, missed punch, send my schedule) and the admin app's kiosk mode.
-- secure-db applies the same employee list to its own terminal reads (KIOSK_EMPLOYEE_COLS): change both together.
create or replace function public.get_kiosk_bootstrap_v2(p_site_id uuid)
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
                             'company_id', e.company_id, 'site_id', e.site_id, 'active', e.active,
                             'photo_url', e.photo_url,
                             'has_pin', coalesce(e.pin, '') <> '', 'has_email', coalesce(e.email, '') <> '')
           order by e.name), '[]'::json)
    into v_emps
    from employees e
   where e.site_id = p_site_id and e.active = true;
  return json_build_object('ok', true, 'site', v_site, 'company', v_co, 'employees', v_emps);
end;
$function$;

notify pgrst, 'reload schema';
