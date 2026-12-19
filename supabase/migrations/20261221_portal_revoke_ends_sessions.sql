-- Audit E-02 (2026-12-19): revoking an employee's portal access must end their live sessions.
-- Before this, the session resolvers checked the session, the employee and the plan, but not the portal row, so a
-- phone or browser that was already signed in kept working after the admin removed or re-invited the login.
--
-- 1. Both resolvers also require the session's own portal row to exist, belong to that employee and be 'active'.
-- 2. A trigger on employee_portal deletes the employee's sessions (watch sessions follow through parent_token
--    cascade) and push tokens when the row is deleted, its status changes (revoked, re-invited) or it moves employee.
-- 3. One-time cleanup of live sessions whose portal row is no longer active.
-- Side effect, accepted: re-sending an invitation to someone who already signs in logs them out until they accept it.
-- CREATE OR REPLACE keeps the existing grants of the two resolvers.

create or replace function public._resolve_portal_session(p_token text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid; v_hash text; v_platform text; v_portal uuid;
begin
  if p_token is null then return null; end if;
  v_hash := public._session_hash(p_token);
  -- Phone and web sessions only: a watch session reaches only the functions that call _resolve_portal_session_watch.
  select employee_id, platform, portal_id into v_emp, v_platform, v_portal from portal_sessions where token = v_hash and expires_at > now() and parent_token is null;
  if v_emp is null then return null; end if;
  -- The login this session was opened with must still exist and be active (E-02).
  if not exists (select 1 from employee_portal ep where ep.id = v_portal and ep.employee_id = v_emp and ep.status = 'active') then
    return null;
  end if;
  if not exists (select 1 from employees e where e.id = v_emp and coalesce(e.active, true)) then
    return null;
  end if;
  if not coalesce((select public.company_has_paid_features(e.company_id) from employees e where e.id = v_emp), true) then
    return null;
  end if;
  if v_platform in ('ios', 'android', 'watchos')
     and not coalesce((select public._company_on_paid_plan(e.company_id) from employees e where e.id = v_emp), false) then
    return null;
  end if;
  update portal_sessions set last_seen_at = now() where token = v_hash;
  return v_emp;
end;
$function$;

create or replace function public._resolve_portal_session_watch(p_token text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid; v_hash text; v_parent text; v_platform text; v_portal uuid;
begin
  if p_token is null or p_token = '' then return null; end if;
  v_hash := public._session_hash(p_token);
  select employee_id, parent_token, platform, portal_id into v_emp, v_parent, v_platform, v_portal from portal_sessions where token = v_hash and expires_at > now();
  if v_emp is null then return null; end if;
  if v_parent is not null and p_token !~ '^[0-9a-f]{64}$' then return null; end if;
  -- The login this session was opened with must still exist and be active (E-02).
  if not exists (select 1 from employee_portal ep where ep.id = v_portal and ep.employee_id = v_emp and ep.status = 'active') then
    return null;
  end if;
  if not exists (select 1 from employees e where e.id = v_emp and coalesce(e.active, true)) then
    return null;
  end if;
  if not coalesce((select public.company_has_paid_features(e.company_id) from employees e where e.id = v_emp), true) then
    return null;
  end if;
  if (v_parent is not null or v_platform in ('ios', 'android', 'watchos'))
     and not coalesce((select public._company_on_paid_plan(e.company_id) from employees e where e.id = v_emp), false) then
    return null;
  end if;
  update portal_sessions set last_seen_at = now() where token = v_hash;
  return v_emp;
end;
$function$;

create or replace function public._employee_portal_end_sessions()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  -- Any status change or a move to another employee ends the old sessions (activation issues its new session after
  -- the update, so it is not affected); a session that slipped in during a revoke can never come back to life.
  if tg_op = 'DELETE' or new.status is distinct from old.status or new.employee_id is distinct from old.employee_id then
    delete from portal_sessions where employee_id = old.employee_id;
    delete from employee_push_tokens where employee_id = old.employee_id;
  end if;
  return null;
end;
$function$;
revoke all on function public._employee_portal_end_sessions() from public, anon, authenticated;

drop trigger if exists employee_portal_end_sessions on public.employee_portal;
create trigger employee_portal_end_sessions
  after delete or update of status, employee_id on public.employee_portal
  for each row execute function public._employee_portal_end_sessions();

-- One-time cleanup: sessions whose login is gone or no longer active can never resolve again, and push tokens of
-- employees with no active login (revoked before this migration) stop receiving notifications.
delete from public.portal_sessions s
 where not exists (select 1 from public.employee_portal ep where ep.id = s.portal_id and ep.employee_id = s.employee_id and ep.status = 'active');
delete from public.employee_push_tokens t
 where not exists (select 1 from public.employee_portal ep where ep.employee_id = t.employee_id and ep.status = 'active');
