-- Employees could mark themselves "not available" (and take it back) in the portal and the employee app, with no way
-- for the employer to say no. It is now a company setting, OFF unless an owner or admin turns it on (owner decision
-- 2026-12-15); time off goes through a request that a manager approves.
--
-- Nothing is deleted: entries already made stay visible to the managers on the schedule, and managers still add and
-- remove them from the employee's profile (secure-db, not these functions).
--
-- portal_add_availability / portal_delete_availability: live bodies of 2026-12-15 plus one check. They raise when the
-- setting is off, so a page or an app version that still shows the section reports an error instead of "saved".
-- portal_get_availability (the employee reading their own entries) is unchanged.
--
-- Apply BEFORE the website and the apps: they save and read the new column.
-- Undo: update companies set employee_availability_enabled = true;  (everyone has the section again)

-- Adding the column is instant, but it waits behind any open transaction on companies while every read waits behind it:
-- give up instead of holding up punches. Run it again if it does.
set lock_timeout = '5s';

alter table public.companies
  add column if not exists employee_availability_enabled boolean not null default false;

-- Is it on for the company of this employee? Internal: takes a bare id, so no page may call it.
create or replace function public._employee_availability_on(p_emp uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select coalesce((select c.employee_availability_enabled
                   from employees e join companies c on c.id = e.company_id
                   where e.id = p_emp), false);
$function$;
revoke all on function public._employee_availability_on(uuid) from public, anon, authenticated;
grant execute on function public._employee_availability_on(uuid) to service_role;

-- What the portal and the app ask before showing the section. Identity comes from the session only; an unknown or
-- expired session reads false.
create or replace function public.portal_availability_allowed(p_session text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid;
begin
  v_emp := public._resolve_portal_session(p_session);
  if v_emp is null then return false; end if;
  return public._employee_availability_on(v_emp);
end;
$function$;
revoke all on function public.portal_availability_allowed(text) from public, anon, authenticated;
grant execute on function public.portal_availability_allowed(text) to anon, service_role;

create or replace function public.portal_add_availability(p_session text, p_avail_type text, p_day_of_week integer, p_specific_date date, p_end_date date, p_note text)
 returns table(id uuid)
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
DECLARE v_emp uuid; v_new uuid;
BEGIN
  v_emp := public._resolve_portal_session(p_session);
  IF v_emp IS NULL THEN RETURN; END IF;
  IF NOT public._employee_availability_on(v_emp) THEN
    RAISE EXCEPTION 'availability_disabled';
  END IF;
  IF p_avail_type NOT IN ('recurring','specific') THEN
    RAISE EXCEPTION 'invalid_avail_type';
  END IF;
  INSERT INTO availability(id, employee_id, avail_type, day_of_week, specific_date, end_date, start_time, end_time, note, created_at)
  VALUES (gen_random_uuid(), v_emp, p_avail_type, p_day_of_week, p_specific_date, p_end_date, NULL, NULL, COALESCE(p_note,''), now())
  RETURNING availability.id INTO v_new;
  RETURN QUERY SELECT v_new;
END;
$function$;

create or replace function public.portal_delete_availability(p_session text, p_id uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
DECLARE v_emp uuid; v_deleted int;
BEGIN
  v_emp := public._resolve_portal_session(p_session);
  IF v_emp IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'invalid_session'); END IF;
  IF NOT public._employee_availability_on(v_emp) THEN
    RAISE EXCEPTION 'availability_disabled';
  END IF;
  DELETE FROM availability
  WHERE id = p_id AND employee_id = v_emp;  -- scoped: only own rows
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN jsonb_build_object('ok', v_deleted > 0, 'deleted', v_deleted);
END;
$function$;

-- Stop here, and keep nothing, if a second version of either function exists (it would still be open to everyone).
do $$
declare f text;
begin
  foreach f in array array['portal_add_availability', 'portal_delete_availability'] loop
    if (select count(*) from pg_proc where pronamespace = 'public'::regnamespace and proname = f) <> 1 then
      raise exception '% exists more than once', f;
    end if;
  end loop;
end $$;

reset lock_timeout;
notify pgrst, 'reload schema';
