-- Admin Apple Watch (admin app 1.1.0): the watch's own session, punch follows, and the server pieces the watch uses.
-- Design: watch-security-design.md (Feature 2) and admin-watch-api-contract.md in the owner's notes. NOT APPLIED until the
-- owner says go. Everything here is reached only by secure-db and send-push with the service key.
--
-- 1. admin_watch_sessions: the watch's token, stored only as _session_hash(token). A child of ONE phone session
--    (admin_sessions.token, which is itself a hash since 2026-11-20): when that session row goes, the watch goes too
--    (on delete cascade): a logout on the phone, a forgot-password reset (which removes the admin's sessions), the
--    daily purge of expired sessions, and (section 6, owner's OK 2026-11-29) a password change, which now ends every
--    OTHER session of the admin and every watch, including the one linked to the phone that made the change. The phone
--    action watch_signout_all also ends every watch of the admin. Expiry = the phone session's expiry, at most 30 days.
--    One watch per phone session (unique). Handing over is limited to 10 an hour per admin, counted under a per-admin
--    transaction lock so parallel calls cannot slip under it.
-- 2. admin_punch_follows: "notify me when this employee punches". At most 25 per admin, enforced in the database (a
--    per-admin lock, then a count) so two parallel requests cannot make 26.
-- 3. Functions, all service_role only: issue / look up / sign out / status of a watch session, who is in now (one
--    DISTINCT ON query, so the PostgREST 1000-row cap never applies), and the atomic missed-punch approval (the punch
--    and the decision in one transaction, only while the request is still pending and the punches around it are the
--    ones secure-db checked).
-- 4. AFTER INSERT trigger on punches: only when someone follows that employee and the punch is from the last 6 hours,
--    a pg_net call to send-push with the punch id and its OWN secret (internal_secrets 'punch_push_secret', made here
--    with gen_random_bytes, read at run time, never in a job or in git; send-push accepts it for mode punch_event only,
--    so the secret travelling in pg_net's queue cannot run any other push). Wrapped so it can never fail a punch.
--    admin_punch_push_claim: send-push's 60-an-hour cap per admin, written BEFORE it is judged, under a per-admin lock.
-- 5. The daily purge-expired-sessions job also removes expired watch sessions and the watch's high-volume audit rows
--    (punch_push, watch_decide) after 2 days; watch_decided is the decision trail and is kept like the rest.
-- 6. change_own_password (re-created from its live definition; same arguments, answers, grants and failures): after a
--    successful change, the admin's other sessions and all of their watches are removed (a stolen session or a lost
--    watch dies with the old password). The session that made the change keeps working.
--
-- Neither table is in secure-db's APP_TABLES: the table path refuses them (deny by default) and only the new actions reach
-- them. RLS on, no policies, no anon/authenticated privilege, service_role only (docs/new-table-checklist.md).

-- 1 ---------------------------------------------------------------------------------------------------------------
create table public.admin_watch_sessions (
  token_hash          text primary key,
  admin_id            uuid not null references public.admins(id) on delete cascade,
  admin_session_token text not null unique references public.admin_sessions(token) on delete cascade on update cascade,
  label               text not null default 'Apple Watch',
  created_at          timestamptz not null default now(),
  expires_at          timestamptz not null,
  last_used_at        timestamptz,
  constraint admin_watch_sessions_hash_shape check (token_hash ~ '^[0-9a-f]{64}$'),
  constraint admin_watch_sessions_label_len check (char_length(label) <= 60)
);
create index admin_watch_sessions_admin_idx on public.admin_watch_sessions (admin_id);
comment on table public.admin_watch_sessions is
  'Admin Apple Watch sessions. token_hash = _session_hash(raw token); the raw token exists only on the watch. Child of one admin session.';

alter table public.admin_watch_sessions enable row level security;
revoke all on table public.admin_watch_sessions from public, anon, authenticated;
grant select, insert, update, delete on table public.admin_watch_sessions to service_role;

-- 2 ---------------------------------------------------------------------------------------------------------------
create table public.admin_punch_follows (
  admin_id    uuid not null references public.admins(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (admin_id, employee_id)
);
create index admin_punch_follows_employee_idx on public.admin_punch_follows (employee_id);
comment on table public.admin_punch_follows is
  'Punch notifications an admin turned on, per employee (Growth and up, at most 25 per admin). send-push re-checks access on every send.';

alter table public.admin_punch_follows enable row level security;
revoke all on table public.admin_punch_follows from public, anon, authenticated;
grant select, insert, update, delete on table public.admin_punch_follows to service_role;

create or replace function public._admin_punch_follows_cap()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  perform pg_advisory_xact_lock(hashtextextended('punch_follows:' || new.admin_id::text, 0));
  if (select count(*) from public.admin_punch_follows f where f.admin_id = new.admin_id) >= 25 then
    raise exception 'follow_limit' using errcode = 'P0001';
  end if;
  return new;
end;
$function$;
revoke all on function public._admin_punch_follows_cap() from public, anon, authenticated;

create trigger admin_punch_follows_cap before insert on public.admin_punch_follows
  for each row execute function public._admin_punch_follows_cap();

-- 3 ---------------------------------------------------------------------------------------------------------------
-- Issue (or replace) the watch session of one phone session. secure-db has already checked role and plan; they are
-- checked again here so the function is safe on its own. result: ok | unauthorized | forbidden | plan | rate_limited.
create or replace function public.admin_issue_watch_session(p_session text, p_label text)
 returns table(result text, watch_token text, watch_expires_at timestamp with time zone)
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  v_hash text; v_sess public.admin_sessions%rowtype; v_me public.admins%rowtype; v_owner public.admins%rowtype;
  v_recent int; v_token text; v_exp timestamptz;
begin
  if p_session is null or btrim(p_session) = '' then
    return query select 'unauthorized'::text, null::text, null::timestamptz; return;
  end if;
  v_hash := public._session_hash(p_session);
  select * into v_sess from public.admin_sessions s where s.token = v_hash and s.expires_at > now();
  if v_sess.token is null then
    return query select 'unauthorized'::text, null::text, null::timestamptz; return;
  end if;

  -- Deny by default: an active, current owner, co-admin or manager of an active account; never the super admin.
  select * into v_me from public.admins a where a.id = v_sess.admin_id;
  if v_me.id is null or v_me.status is distinct from 'active' or (v_me.expires_at is not null and v_me.expires_at <= now())
     or v_me.role is null or v_me.role not in ('admin', 'manager') then
    return query select 'forbidden'::text, null::text, null::timestamptz; return;
  end if;
  if v_me.parent_admin_id is not null then
    select * into v_owner from public.admins a where a.id = v_me.parent_admin_id;
  else
    v_owner := v_me;
  end if;
  if v_owner.id is null or v_owner.status is distinct from 'active' or (v_owner.expires_at is not null and v_owner.expires_at <= now())
     or v_owner.role is distinct from 'admin' then
    return query select 'forbidden'::text, null::text, null::timestamptz; return;
  end if;
  -- Growth and up (comped accounts carry 'unlimited'); never Free or Starter (owner, 2026-11-29).
  if coalesce(public.admin_plan_rank(v_me.id), 0) < 2 then
    return query select 'plan'::text, null::text, null::timestamptz; return;
  end if;

  -- At most 10 hand-overs an hour per admin. The lock makes concurrent calls count one after the other.
  perform pg_advisory_xact_lock(hashtextextended('admin_watch:' || v_me.id::text, 0));
  select count(*) into v_recent from public.audit_log l
   where l.event = 'admin_watch_issued' and l.admin_id = v_me.id and l.at > now() - interval '1 hour';
  if v_recent >= 10 then
    return query select 'rate_limited'::text, null::text, null::timestamptz; return;
  end if;

  delete from public.admin_watch_sessions w where w.admin_session_token = v_hash;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_exp := least(v_sess.expires_at, now() + interval '30 days');
  insert into public.admin_watch_sessions (token_hash, admin_id, admin_session_token, label, expires_at)
  values (public._session_hash(v_token), v_me.id, v_hash,
          coalesce(nullif(btrim(regexp_replace(left(coalesce(p_label, ''), 60), '[[:cntrl:]]', '', 'g')), ''), 'Apple Watch'),
          v_exp);
  -- Never the token, never its hash.
  insert into public.audit_log (admin_id, event, table_name) values (v_me.id, 'admin_watch_issued', 'admin_watch_sessions');

  return query select 'ok'::text, v_token, v_exp;
end;
$function$;
revoke all on function public.admin_issue_watch_session(text, text) from public, anon, authenticated;
grant execute on function public.admin_issue_watch_session(text, text) to service_role;

-- The admin behind a watch token, while it and its phone session are valid. Marks it used (at most once a minute).
create or replace function public._admin_watch_session_lookup(p_token text)
 returns table(admin_id uuid, expires_at timestamp with time zone)
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_hash text; v_admin uuid; v_exp timestamptz; v_used timestamptz;
begin
  -- The only form admin_issue_watch_session makes: 64 lower-case hex characters.
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return; end if;
  v_hash := public._session_hash(p_token);
  select w.admin_id, w.expires_at, w.last_used_at into v_admin, v_exp, v_used
    from public.admin_watch_sessions w
    join public.admin_sessions s on s.token = w.admin_session_token and s.expires_at > now()
   where w.token_hash = v_hash and w.expires_at > now();
  if v_admin is null then return; end if;
  if v_used is null or v_used < now() - interval '1 minute' then
    update public.admin_watch_sessions w set last_used_at = now() where w.token_hash = v_hash;
  end if;
  return query select v_admin, v_exp;
end;
$function$;
revoke all on function public._admin_watch_session_lookup(text) from public, anon, authenticated;
grant execute on function public._admin_watch_session_lookup(text) to service_role;

-- Sign a watch out: by the watch's own token, or every watch of a phone session (exactly one of the two).
create or replace function public.admin_watch_signout(p_watch_token text, p_phone_session text)
 returns integer
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_admin uuid; v_n int := 0;
begin
  if (p_watch_token is null) = (p_phone_session is null) then return 0; end if;
  if p_watch_token is not null then
    if p_watch_token !~ '^[0-9a-f]{64}$' then return 0; end if;
    delete from public.admin_watch_sessions w where w.token_hash = public._session_hash(p_watch_token) returning w.admin_id into v_admin;
  else
    if btrim(p_phone_session) = '' then return 0; end if;
    delete from public.admin_watch_sessions w where w.admin_session_token = public._session_hash(p_phone_session) returning w.admin_id into v_admin;
  end if;
  get diagnostics v_n = row_count;
  if v_n > 0 then
    insert into public.audit_log (admin_id, event, table_name)
    values (v_admin, case when p_watch_token is not null then 'admin_watch_signout_watch' else 'admin_watch_signout_phone' end, 'admin_watch_sessions');
  end if;
  return v_n;
end;
$function$;
revoke all on function public.admin_watch_signout(text, text) from public, anon, authenticated;
grant execute on function public.admin_watch_signout(text, text) to service_role;

-- The watch of this phone session, if any (label and dates only).
create or replace function public.admin_watch_status(p_session text)
 returns table(label text, created_at timestamp with time zone, last_used_at timestamp with time zone)
 language sql
 stable
 security definer
 set search_path to 'public', 'extensions'
as $function$
  select w.label, w.created_at, w.last_used_at
    from public.admin_watch_sessions w
   where p_session is not null and btrim(p_session) <> ''
     and w.admin_session_token = public._session_hash(p_session)
     and w.expires_at > now()
   limit 1
$function$;
revoke all on function public.admin_watch_status(text) from public, anon, authenticated;
grant execute on function public.admin_watch_status(text) to service_role;

-- Who is in now: everyone whose latest punch of the last 16 hours is an IN, in the given companies, and (when
-- p_site_ids is not null, for a manager) at one of those sites. The latest punch is found over ALL of the person's
-- punches in the companies, then the site filter applies, so someone who clocked out at another site is not "in".
-- A punch without a site counts at the employee's own site. Only name, site and time leave this function.
create or replace function public.admin_watch_whos_in(p_company_ids uuid[], p_site_ids uuid[])
 returns table(site_id uuid, site_name text, employee_id uuid, name text, since timestamp with time zone)
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  with latest as (
    select distinct on (p.emp_id) p.emp_id, p.type, p.punched_at, p.site_id, p.site_name
      from public.punches p
     where p.company_id = any(p_company_ids)
       and p.emp_id is not null
       and p.punched_at > now() - interval '16 hours'
     order by p.emp_id, p.punched_at desc, p.id desc
  )
  select coalesce(l.site_id, e.site_id), coalesce(s.name, l.site_name, ''), l.emp_id, e.name, l.punched_at
    from latest l
    join public.employees e on e.id = l.emp_id and e.company_id = any(p_company_ids) and coalesce(e.active, true)
    left join public.sites s on s.id = coalesce(l.site_id, e.site_id) and s.company_id = any(p_company_ids)
   where l.type = 'IN'
     and (p_site_ids is null or coalesce(l.site_id, e.site_id) = any(p_site_ids))
   order by 2, 5
$function$;
revoke all on function public.admin_watch_whos_in(uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.admin_watch_whos_in(uuid[], uuid[]) to service_role;

-- Approve a missed punch from the watch, atomically. secure-db has run the admin app's sequence check (punchRules) on
-- the punches around the moment and found it clean; this inserts the punch and marks the request approved in ONE
-- transaction, and only if: the request is in scope and still pending, the instant secure-db checked is the request's
-- own (company time zone), and the punches just before and after are still the ones it saw (otherwise 'changed', and
-- the admin is sent to the phone). reviewed_by is the caller secure-db resolved, never anything from a request body.
-- The row has the shape of the admin app's buildPunchRow: is_manual, source 'admin', site columns only with a site.
-- result: done | already_decided | not_found | changed
create or replace function public.admin_watch_approve_missed(
  p_request uuid, p_admin uuid, p_company_ids uuid[], p_site_ids uuid[],
  p_punched_at timestamptz, p_prev_id uuid, p_next_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  r public.missed_punch_requests%rowtype; v_tz text; v_at timestamptz; v_prev uuid; v_next uuid; v_site_name text; v_punch uuid;
begin
  if p_request is null or p_admin is null then return 'not_found'; end if;
  select * into r from public.missed_punch_requests m where m.id = p_request for update;
  if r.id is null or r.company_id is null or p_company_ids is null or not coalesce(r.company_id = any(p_company_ids), false)
     or (p_site_ids is not null and not coalesce(r.site_id = any(p_site_ids), false)) then
    return 'not_found';
  end if;
  if r.status is distinct from 'pending' then return 'already_decided'; end if;
  if r.emp_id is null or r.type not in ('IN', 'OUT') or r.requested_date is null or r.requested_time is null then return 'changed'; end if;
  -- The punch is written for the request's own company: the employee must be one of its employees.
  if not exists (select 1 from public.employees e where e.id = r.emp_id and e.company_id = r.company_id) then return 'changed'; end if;

  select coalesce(nullif(c.digest_timezone, ''), 'America/Toronto') into v_tz from public.companies c where c.id = r.company_id;
  begin
    v_at := (r.requested_date + r.requested_time) at time zone v_tz;
  exception when others then
    return 'changed';
  end;
  if p_punched_at is null or v_at <> p_punched_at then return 'changed'; end if;

  -- Two approvals for the same person wait for each other, so the second one sees the first one's punch.
  perform pg_advisory_xact_lock(hashtextextended('punch_seq:' || r.emp_id::text, 0));
  select p.id into v_prev from public.punches p
   where p.emp_id = r.emp_id and p.punched_at <= v_at and p.punched_at >= v_at - interval '4 days'
   order by p.punched_at desc, p.id desc limit 1;
  select p.id into v_next from public.punches p
   where p.emp_id = r.emp_id and p.punched_at > v_at and p.punched_at <= v_at + interval '4 days'
   order by p.punched_at asc, p.id asc limit 1;
  if v_prev is distinct from p_prev_id or v_next is distinct from p_next_id then return 'changed'; end if;

  if r.site_id is not null then
    select s.name into v_site_name from public.sites s where s.id = r.site_id;
  end if;
  insert into public.punches (emp_id, emp_name, company_id, type, punch_date, punch_time, punched_at, is_manual, source, site_id, site_name)
  values (r.emp_id, coalesce(r.emp_name, ''), r.company_id, r.type, r.requested_date, to_char(r.requested_time, 'HH24:MI:SS'),
          v_at, true, 'admin', r.site_id, case when r.site_id is null then null else v_site_name end)
  returning id into v_punch;

  update public.missed_punch_requests m
     set status = 'approved', reviewed_by = p_admin, reviewed_at = now(), punch_id = v_punch
   where m.id = r.id and m.status = 'pending';
  return 'done';
end;
$function$;
revoke all on function public.admin_watch_approve_missed(uuid, uuid, uuid[], uuid[], timestamptz, uuid, uuid) from public, anon, authenticated;
grant execute on function public.admin_watch_approve_missed(uuid, uuid, uuid[], uuid[], timestamptz, uuid, uuid) to service_role;

-- 4 ---------------------------------------------------------------------------------------------------------------
-- The trigger's own secret: send-push accepts it for mode punch_event and nothing else. Generated here, never written down.
insert into public.internal_secrets (key, value)
values ('punch_push_secret', encode(extensions.gen_random_bytes(32), 'hex'))
on conflict (key) do nothing;

-- After a punch is written: only when somebody follows that employee and the punch is recent, ask send-push to notify
-- them. Only the punch id is sent; send-push re-reads the punch and re-checks every follower. The secret is read at run
-- time, as in 20261101_cron_secret_gate.sql. Any error is swallowed: a notification must never block or fail a punch.
create or replace function public._punch_follow_push()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_secret text;
begin
  begin
    if new.emp_id is not null and new.punched_at > now() - interval '6 hours'
       and exists (select 1 from public.admin_punch_follows f where f.employee_id = new.emp_id) then
      select s.value into v_secret from public.internal_secrets s where s.key = 'punch_push_secret';
      if v_secret is not null and length(v_secret) >= 32 then
        perform net.http_post(
          url := 'https://uziwymrwaeojhqaagqcm.supabase.co/functions/v1/send-push',
          body := jsonb_build_object('mode', 'punch_event', 'punch_id', new.id),
          headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_secret),
          timeout_milliseconds := 5000
        );
      end if;
    end if;
  exception when others then
    null;
  end;
  return null;
end;
$function$;
revoke all on function public._punch_follow_push() from public, anon, authenticated;

create trigger punches_follow_push after insert on public.punches
  for each row execute function public._punch_follow_push();

-- send-push's cap: each admin gets at most 60 punch notifications an hour. One audit row per admin is written FIRST, under
-- a per-admin lock (taken in id order, so two calls cannot deadlock), then counted; only the admins still at or under 60
-- come back. A burst of parallel punches therefore cannot slip past the cap.
create or replace function public.admin_punch_push_claim(p_admin_ids uuid[], p_punch uuid)
 returns setof uuid
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v_admin uuid; v_n int;
begin
  if p_admin_ids is null or p_punch is null then return; end if;
  for v_admin in select distinct a from unnest(p_admin_ids) a where a is not null order by 1 loop
    perform pg_advisory_xact_lock(hashtextextended('punch_push:' || v_admin::text, 0));
    insert into public.audit_log (admin_id, event, table_name, filter)
    values (v_admin, 'punch_push', 'punches', 'id=eq.' || p_punch::text);
    select count(*) into v_n from public.audit_log l
     where l.admin_id = v_admin and l.event = 'punch_push' and l.at > now() - interval '1 hour';
    if v_n <= 60 then return next v_admin; end if;
  end loop;
  return;
end;
$function$;
revoke all on function public.admin_punch_push_claim(uuid[], uuid) from public, anon, authenticated;
grant execute on function public.admin_punch_push_claim(uuid[], uuid) to service_role;

-- 5 ---------------------------------------------------------------------------------------------------------------
-- Same job, same schedule (20261101_purge_expired_sessions_cron.sql, live text), plus the watch's rows.
select cron.alter_job(
  (select jobid from cron.job where jobname = 'purge-expired-sessions'),
  command := $job$
    delete from public.admin_sessions  where expires_at < now();
    delete from public.portal_sessions where expires_at < now();
    delete from public.admin_watch_sessions where expires_at < now();
    delete from public.audit_log where event in ('punch_push', 'watch_decide') and at < now() - interval '2 days';
  $job$);

-- 6 ---------------------------------------------------------------------------------------------------------------
-- Live definition as of 2026-11-29, unchanged except the block after the UPDATE. Grants are kept by CREATE OR REPLACE
-- (postgres, service_role and anon, which the website calls it with; it is in anon-function-allowlist.txt).
CREATE OR REPLACE FUNCTION public.change_own_password(p_token text, p_curpass text, p_newpass text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE v_admin uuid; v_stored text; v_email text; v_key text; v_sessions int; v_watches int;
BEGIN
  IF p_token IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'no_session');
  END IF;
  SELECT s.admin_id INTO v_admin FROM admin_sessions s WHERE s.token = public._session_hash(p_token) AND s.expires_at > now();
  IF v_admin IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'no_session');
  END IF;
  SELECT a.password, a.email INTO v_stored, v_email FROM admins a
   WHERE a.id = v_admin AND a.status IN ('active','pending_invite') FOR UPDATE;
  IF v_stored IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'no_session');
  END IF;
  IF NOT public._password_ok(p_newpass, v_email) THEN
    RETURN json_build_object('ok', false, 'error', 'weak_password');
  END IF;
  v_key := 'id:' || v_admin::text;
  IF public._auth_locked(v_key) THEN
    RETURN json_build_object('ok', false, 'error', 'too_many_attempts');
  END IF;
  IF extensions.crypt(coalesce(p_curpass, ''), v_stored) IS DISTINCT FROM v_stored THEN
    PERFORM public._auth_fail(v_key, v_admin, 'change_password');
    RETURN json_build_object('ok', false, 'error', 'wrong_current');
  END IF;
  PERFORM public._auth_clear(v_key);

  UPDATE admins SET password = extensions.crypt(p_newpass, extensions.gen_salt('bf', 10))
   WHERE id = v_admin;

  -- New password: every other session of this admin ends (their watches go with them, on delete cascade), and so does
  -- every watch of this admin, including the one linked to the session that stays (it must be linked again), and every
  -- push registration (a lost phone stops showing names on its lock screen; the device that stays registers again on open).
  DELETE FROM admin_sessions s WHERE s.admin_id = v_admin AND s.token <> public._session_hash(p_token);
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  DELETE FROM admin_watch_sessions w WHERE w.admin_id = v_admin;
  GET DIAGNOSTICS v_watches = ROW_COUNT;
  DELETE FROM admin_push_tokens t WHERE t.admin_id = v_admin;
  BEGIN
    INSERT INTO audit_log (admin_id, event, table_name, detail)
    VALUES (v_admin, 'password_changed_sessions_ended', 'admin_sessions', jsonb_build_object('sessions', v_sessions, 'watches', v_watches));
  EXCEPTION WHEN OTHERS THEN NULL;   -- the log must never undo a password change (as in mint_admin_session)
  END;

  RETURN json_build_object('ok', true);
END;
$function$;
