-- Employee app 1.1.0 review fixes (server side).
--
-- 1. portal_arrival_status was declared STABLE, but it calls _resolve_portal_session, which updates last_seen_at.
--    A rolled-back test on 2026-11-28 showed it still works today (the nested write is allowed), so this is a
--    correctness fix, not a repair: a function that writes is declared VOLATILE like every other portal_* function.
-- 2. A watch session (portal_sessions.parent_token is not null) could call every portal_* function, like the phone.
--    The watch needs five: portal_get_me, portal_get_sites, portal_get_punches, portal_get_punch_labels, portal_punch.
--    _resolve_portal_session now refuses watch sessions; those five call _resolve_portal_session_watch instead, which
--    accepts both kinds (a watch token must be 64 hex characters, the only form portal_issue_watch_session makes).
--    The five are re-created from their live definitions with only that one call renamed (each contains exactly one),
--    so nothing else in them changes; grants survive CREATE OR REPLACE.
-- 3. One watch per phone session (unique index), and the 10-per-hour hand-over limit holds under concurrent calls
--    (a per-employee transaction lock before counting).

-- 1 ---------------------------------------------------------------------------------------------------------------
alter function public.portal_arrival_status(text) volatile;

-- 2 ---------------------------------------------------------------------------------------------------------------
create or replace function public._resolve_portal_session_watch(p_token text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid; v_hash text; v_parent text;
begin
  if p_token is null or p_token = '' then return null; end if;
  v_hash := public._session_hash(p_token);
  select employee_id, parent_token into v_emp, v_parent from portal_sessions where token = v_hash and expires_at > now();
  if v_emp is null then return null; end if;
  if v_parent is not null and p_token !~ '^[0-9a-f]{64}$' then return null; end if;
  if not exists (select 1 from employees e where e.id = v_emp and coalesce(e.active, true)) then
    return null;
  end if;
  if not coalesce((select public.company_has_paid_features(e.company_id) from employees e where e.id = v_emp), true) then
    return null;
  end if;
  update portal_sessions set last_seen_at = now() where token = v_hash;
  return v_emp;
end;
$function$;
revoke all on function public._resolve_portal_session_watch(text) from public, anon, authenticated;
grant execute on function public._resolve_portal_session_watch(text) to service_role;

create or replace function public._resolve_portal_session(p_token text)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid; v_hash text;
begin
  if p_token is null then return null; end if;
  v_hash := public._session_hash(p_token);
  -- Phone and web sessions only: a watch session reaches only the functions that call _resolve_portal_session_watch.
  select employee_id into v_emp from portal_sessions where token = v_hash and expires_at > now() and parent_token is null;
  if v_emp is null then return null; end if;
  if not exists (select 1 from employees e where e.id = v_emp and coalesce(e.active, true)) then
    return null;
  end if;
  if not coalesce((select public.company_has_paid_features(e.company_id) from employees e where e.id = v_emp), true) then
    return null;
  end if;
  update portal_sessions set last_seen_at = now() where token = v_hash;
  return v_emp;
end;
$function$;

do $$
declare
  f text;
  v_oid oid;
  v_def text;
begin
  foreach f in array array['portal_get_me', 'portal_get_sites', 'portal_get_punches', 'portal_get_punch_labels', 'portal_punch'] loop
    select p.oid into strict v_oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = f;
    v_def := pg_get_functiondef(v_oid);
    if (select count(*) from regexp_matches(v_def, '_resolve_portal_session\(', 'g')) <> 1 then
      raise exception '% does not call _resolve_portal_session exactly once', f;
    end if;
    execute replace(v_def, '_resolve_portal_session(', '_resolve_portal_session_watch(');
  end loop;
end $$;

-- 3 ---------------------------------------------------------------------------------------------------------------
drop index if exists public.portal_sessions_parent_idx;
create unique index if not exists portal_sessions_parent_uidx on public.portal_sessions (parent_token) where parent_token is not null;

create or replace function public.portal_issue_watch_session(p_session text, p_label text)
 returns table(session_token text, expires_at timestamp with time zone)
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  v_emp uuid; v_hash text; v_parent portal_sessions%rowtype; v_token text; v_recent int;
begin
  v_emp := public._resolve_portal_session(p_session); -- refuses watch sessions: a watch never hands out another
  if v_emp is null then return; end if;
  v_hash := public._session_hash(p_session);
  select * into v_parent from portal_sessions s where s.token = v_hash and s.employee_id = v_emp;
  if v_parent.token is null or v_parent.parent_token is not null then return; end if;

  -- At most 10 hand-overs an hour per employee (each one replaces the last, so this only stops a runaway loop).
  -- The lock makes concurrent calls count one after the other.
  perform pg_advisory_xact_lock(hashtextextended('watch_session:' || v_emp::text, 0));
  select count(*) into v_recent from audit_log a
   where a.event = 'watch_session_issued' and a.detail->>'emp' = v_emp::text and a.at > now() - interval '1 hour';
  if v_recent >= 10 then return; end if;

  delete from portal_sessions s where s.parent_token = v_hash;

  v_token := encode(gen_random_bytes(32), 'hex');
  insert into portal_sessions(token, employee_id, portal_id, expires_at, parent_token, device_label, platform)
  values (public._session_hash(v_token), v_emp, v_parent.portal_id, v_parent.expires_at, v_hash,
          coalesce(nullif(btrim(regexp_replace(left(coalesce(p_label, ''), 60), '[[:cntrl:]]', '', 'g')), ''), 'Apple Watch'),
          'watchos');
  insert into audit_log(event, detail) values ('watch_session_issued', jsonb_build_object('emp', v_emp));

  return query select v_token, v_parent.expires_at;
end;
$function$;
