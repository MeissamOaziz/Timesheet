-- Rolled-back simulation for supabase/migrations/20261213_admin_one_watch.sql (one Apple Watch per admin).
--
-- STATUS: 2026-12-11 dry run BEFORE applying (migration text executed inside the same DO block, live database):
-- SIM OK (rolled back), all 9 groups passed; afterwards the live function, index set and tables were unchanged.
--
-- Run it AFTER the migration is applied (SQL editor or execute_sql, as postgres). Before applying, the same block is
-- run with the migration text executed first inside it (see the dry run note in the migration's commit). It creates
-- throw-away admins and sessions inside one DO block and ALWAYS ends with RAISE EXCEPTION, so nothing persists.
-- Success = the exception text starts with 'SIM OK (rolled back)'; a failed assertion raises 'SIM FAILED: ...'.
-- Prints no token and no hash.

do $sim$
declare
  v_log text := '';
  v_a uuid; v_b uuid; v_m uuid;
  v_sa1 text := encode(extensions.gen_random_bytes(32), 'hex');   -- owner A, phone session 1
  v_sa2 text := encode(extensions.gen_random_bytes(32), 'hex');   -- owner A, phone session 2 (another phone)
  v_sb  text := encode(extensions.gen_random_bytes(32), 'hex');   -- owner B (another account)
  v_sm  text := encode(extensions.gen_random_bytes(32), 'hex');   -- manager M under A
  v_sx  text := encode(extensions.gen_random_bytes(32), 'hex');   -- owner A, expired session
  r record; v_n int; v_b_row text; v_dup boolean := false; i int;
begin
  insert into public.admins (name, email, password, verified, role, status, plan)
  values ('Sim A', 'sim-a-' || gen_random_uuid() || '@example.invalid', 'x', true, 'admin', 'active', 'growth') returning id into v_a;
  insert into public.admins (name, email, password, verified, role, status, plan)
  values ('Sim B', 'sim-b-' || gen_random_uuid() || '@example.invalid', 'x', true, 'admin', 'active', 'growth') returning id into v_b;
  insert into public.admins (name, email, password, verified, role, status, parent_admin_id)
  values ('Sim M', 'sim-m-' || gen_random_uuid() || '@example.invalid', 'x', true, 'manager', 'active', v_a) returning id into v_m;
  insert into public.admin_sessions (token, admin_id, expires_at) values
    (public._session_hash(v_sa1), v_a, now() + interval '1 day'),
    (public._session_hash(v_sa2), v_a, now() + interval '1 day'),
    (public._session_hash(v_sb),  v_b, now() + interval '1 day'),
    (public._session_hash(v_sm),  v_m, now() + interval '1 day'),
    (public._session_hash(v_sx),  v_a, now() - interval '1 minute');
  if public.admin_plan_rank(v_a) < 2 or public.admin_plan_rank(v_m) < 2 then raise exception 'SIM FAILED: fixture plan is not Growth'; end if;

  -- 1. A connects from phone 1, B connects: one watch each.
  select * into r from public.admin_issue_watch_session(v_sa1, 'Apple Watch');
  if r.result <> 'ok' then raise exception 'SIM FAILED: A issue 1 -> %', r.result; end if;
  select * into r from public.admin_issue_watch_session(v_sb, 'Apple Watch');
  if r.result <> 'ok' then raise exception 'SIM FAILED: B issue -> %', r.result; end if;
  select token_hash into v_b_row from public.admin_watch_sessions where admin_id = v_b;
  v_log := v_log || 'issue ok; ';

  -- 2. A connects again from ANOTHER phone session: A's first watch ends in the same call; still exactly one.
  select * into r from public.admin_issue_watch_session(v_sa2, 'Apple Watch');
  if r.result <> 'ok' then raise exception 'SIM FAILED: A issue 2 -> %', r.result; end if;
  select count(*) into v_n from public.admin_watch_sessions where admin_id = v_a;
  if v_n <> 1 then raise exception 'SIM FAILED: A has % watches after a second connect', v_n; end if;
  if not exists (select 1 from public.admin_watch_sessions where admin_id = v_a and admin_session_token = public._session_hash(v_sa2)) then
    raise exception 'SIM FAILED: the surviving watch of A is not the newest'; end if;
  if not exists (select 1 from public.audit_log where admin_id = v_a and event = 'admin_watch_replaced' and filter = '1') then
    raise exception 'SIM FAILED: the replacement was not logged'; end if;
  v_log := v_log || 'second connect replaces the first; ';

  -- 3. A can never end B's watch: B's row is the very same one after all of A's connects.
  if not exists (select 1 from public.admin_watch_sessions where admin_id = v_b and token_hash = v_b_row) then
    raise exception 'SIM FAILED: A connecting touched B''s watch'; end if;
  -- ...nor can A's manager end the owner's watch by connecting their own.
  select * into r from public.admin_issue_watch_session(v_sm, 'Apple Watch');
  if r.result <> 'ok' then raise exception 'SIM FAILED: manager issue -> %', r.result; end if;
  select count(*) into v_n from public.admin_watch_sessions where admin_id in (v_a, v_b, v_m);
  if v_n <> 3 then raise exception 'SIM FAILED: expected one watch each for A, B and M, found %', v_n; end if;
  v_log := v_log || 'other admins untouched; ';

  -- 4. Refused callers end nothing.
  foreach v_b_row in array array[v_sx, '', '   ', 'not-a-session'] loop
    select * into r from public.admin_issue_watch_session(v_b_row, 'x');
    if r.result <> 'unauthorized' then raise exception 'SIM FAILED: a bad session got %', r.result; end if;
  end loop;
  select * into r from public.admin_issue_watch_session(null, 'x');
  if r.result <> 'unauthorized' then raise exception 'SIM FAILED: NULL session got %', r.result; end if;
  select count(*) into v_n from public.admin_watch_sessions where admin_id in (v_a, v_b, v_m);
  if v_n <> 3 then raise exception 'SIM FAILED: a refused call changed the watches (%)', v_n; end if;
  v_log := v_log || 'refused callers end nothing; ';

  -- 5. Status: the admin's one watch, with this_phone; never another admin's.
  select * into r from public.admin_watch_status(v_sa1);
  if r.label is null or r.this_phone is distinct from false then raise exception 'SIM FAILED: status from phone 1 (connected elsewhere)'; end if;
  select * into r from public.admin_watch_status(v_sa2);
  if r.this_phone is distinct from true then raise exception 'SIM FAILED: status from phone 2 (its own)'; end if;
  select count(*) into v_n from public.admin_watch_status(v_sx);
  if v_n <> 0 then raise exception 'SIM FAILED: an expired session reads a status'; end if;
  select count(*) into v_n from public.admin_watch_status(null);
  if v_n <> 0 then raise exception 'SIM FAILED: a NULL session reads a status'; end if;
  v_log := v_log || 'status ok; ';

  -- 6. The database itself refuses a second watch for one admin.
  begin
    insert into public.admin_watch_sessions (token_hash, admin_id, admin_session_token, expires_at)
    values (md5('a') || md5('b'), v_a, public._session_hash(v_sa1), now() + interval '1 day');
  exception when unique_violation then v_dup := true;
  end;
  if not v_dup then raise exception 'SIM FAILED: a second watch row for one admin was accepted'; end if;
  v_log := v_log || 'unique per admin; ';

  -- 7. The 10-an-hour limit still holds (A has used 2).
  for i in 1..8 loop
    select * into r from public.admin_issue_watch_session(v_sa1, 'x');
    if r.result <> 'ok' then raise exception 'SIM FAILED: hand-over % refused early (%)', i + 2, r.result; end if;
  end loop;
  select * into r from public.admin_issue_watch_session(v_sa1, 'x');
  if r.result <> 'rate_limited' then raise exception 'SIM FAILED: 11th hand-over in an hour got %', r.result; end if;
  v_log := v_log || 'rate limit ok; ';

  -- 8. The phone's sign-out (what secure-db does with the session's own admin id) ends A's watch and only A's.
  delete from public.admin_watch_sessions where admin_id = v_a;
  select count(*) into v_n from public.admin_watch_sessions where admin_id in (v_b, v_m);
  if v_n <> 2 then raise exception 'SIM FAILED: signing A out touched B or M (%)', v_n; end if;
  v_log := v_log || 'sign-out scoped; ';

  -- 9. Grants: service_role only.
  if has_function_privilege('anon', 'public.admin_watch_status(text)', 'execute')
     or has_function_privilege('authenticated', 'public.admin_watch_status(text)', 'execute')
     or has_function_privilege('anon', 'public.admin_issue_watch_session(text, text)', 'execute')
     or has_function_privilege('authenticated', 'public.admin_issue_watch_session(text, text)', 'execute')
     or not has_function_privilege('service_role', 'public.admin_watch_status(text)', 'execute')
     or not has_function_privilege('service_role', 'public.admin_issue_watch_session(text, text)', 'execute') then
    raise exception 'SIM FAILED: function grants are not service_role only'; end if;
  if has_table_privilege('anon', 'public.admin_watch_sessions', 'select') or has_table_privilege('authenticated', 'public.admin_watch_sessions', 'select') then
    raise exception 'SIM FAILED: browser roles can read admin_watch_sessions'; end if;
  v_log := v_log || 'grants ok; ';

  raise exception 'SIM OK (rolled back): %', v_log;
end
$sim$;
