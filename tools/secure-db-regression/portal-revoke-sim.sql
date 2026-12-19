do $sim$

declare c uuid; ea uuid := gen_random_uuid(); eb uuid := gen_random_uuid(); pa uuid := gen_random_uuid(); pb uuid := gen_random_uuid();
  n int; msg text := '';
  procedure_ok boolean;
begin
  select co.id into c from companies co where public._company_on_paid_plan(co.id) and coalesce(public.company_has_paid_features(co.id), true) limit 1;
  if c is null then raise exception 'SIM FAIL: no paid company'; end if;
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
as $f$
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
$f$;

create or replace function public._resolve_portal_session_watch(p_token text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $f$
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
$f$;

create or replace function public._employee_portal_end_sessions()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $f$
begin
  -- Any status change or a move to another employee ends the old sessions (activation issues its new session after
  -- the update, so it is not affected); a session that slipped in during a revoke can never come back to life.
  if tg_op = 'DELETE' or new.status is distinct from old.status or new.employee_id is distinct from old.employee_id then
    delete from portal_sessions where employee_id = old.employee_id;
    delete from employee_push_tokens where employee_id = old.employee_id;
  end if;
  return null;
end;
$f$;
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

  insert into employees (id, company_id, name, pin, active) values (ea, c, 'SIM A', '0000', true), (eb, c, 'SIM B', '0000', true);
  insert into employee_portal (id, employee_id, email, status) values (pa, ea, 'sim-a@sim.invalid', 'active'), (pb, eb, 'sim-b@sim.invalid', 'active');
  insert into portal_sessions (token, employee_id, portal_id, expires_at, platform) values
    (public._session_hash('simtokA1'), ea, pa, now() + interval '1 day', 'web'),
    (public._session_hash('simtokA2'), ea, pa, now() + interval '1 day', 'ios'),
    (public._session_hash('simtokB1'), eb, pb, now() + interval '1 day', 'web'),
    (public._session_hash('simtokX1'), eb, pa, now() + interval '1 day', 'web');
  insert into portal_sessions (token, employee_id, portal_id, expires_at, platform, parent_token) values
    (public._session_hash(repeat('a',64)), ea, pa, now() + interval '1 day', 'watchos', public._session_hash('simtokA2'));
  insert into employee_push_tokens (token, employee_id, platform) values ('ExponentPushToken[sim-a]', ea, 'ios'), ('ExponentPushToken[sim-b]', eb, 'ios');
  if public._resolve_portal_session('simtokA1') is distinct from ea then raise exception 'SIM FAIL 1 active A'; end if;
  if public._resolve_portal_session_watch(repeat('a',64)) is distinct from ea then raise exception 'SIM FAIL 2 watch A'; end if;
  if public._resolve_portal_session('simtokX1') is not null then raise exception 'SIM FAIL 3 mismatched portal_id resolves'; end if;
  update employee_portal set last_login = now() where id = pa;
  if public._resolve_portal_session('simtokA1') is distinct from ea then raise exception 'SIM FAIL 4 non-status update ended sessions'; end if;
  update employee_portal set status = 'active' where id = pa;
  if public._resolve_portal_session('simtokA1') is distinct from ea then raise exception 'SIM FAIL 5 active->active ended sessions'; end if;
  update employee_portal set status = 'invited', invite_token = 'x' where id = pa;
  select count(*) into n from portal_sessions where employee_id = ea; if n <> 0 then raise exception 'SIM FAIL 6 sessions left %', n; end if;
  select count(*) into n from employee_push_tokens where employee_id = ea; if n <> 0 then raise exception 'SIM FAIL 7 push left'; end if;
  if public._resolve_portal_session('simtokA1') is not null or public._resolve_portal_session_watch(repeat('a',64)) is not null then raise exception 'SIM FAIL 8 revoked resolves'; end if;
  if public._resolve_portal_session('simtokB1') is distinct from eb then raise exception 'SIM FAIL 9 other employee hit'; end if;
  select count(*) into n from employee_push_tokens where employee_id = eb; if n <> 1 then raise exception 'SIM FAIL 10 other push hit'; end if;
  -- a session created while the row is not active never resolves, trigger or not
  insert into portal_sessions (token, employee_id, portal_id, expires_at, platform) values (public._session_hash('simtokA3'), ea, pa, now() + interval '1 day', 'web');
  if public._resolve_portal_session('simtokA3') is not null then raise exception 'SIM FAIL 11 invited row resolves'; end if;
  update employee_portal set status = 'active' where id = pa;
  if public._resolve_portal_session('simtokA1') is not null then raise exception 'SIM FAIL 12 old token back after re-activate'; end if;
  if public._resolve_portal_session('simtokA3') is not null then raise exception 'SIM FAIL 13 a session from the invited period survived activation'; end if;
  insert into portal_sessions (token, employee_id, portal_id, expires_at, platform) values (public._session_hash('simtokA4'), ea, pa, now() + interval '1 day', 'web');
  if public._resolve_portal_session('simtokA4') is distinct from ea then raise exception 'SIM FAIL 13b new session after re-activate'; end if;
  delete from employee_portal where id = pa;
  select count(*) into n from portal_sessions where employee_id = ea; if n <> 0 then raise exception 'SIM FAIL 14 delete left sessions'; end if;
  if public._resolve_portal_session('simtokB1') is distinct from eb then raise exception 'SIM FAIL 15 B after A delete'; end if;
  select count(*) into n from portal_sessions s where not exists (select 1 from employee_portal ep where ep.id = s.portal_id and ep.employee_id = s.employee_id and ep.status = 'active');
  raise exception 'SIM OK: all 15 checks passed; orphan sessions after cleanup = %', n;
end
$sim$;