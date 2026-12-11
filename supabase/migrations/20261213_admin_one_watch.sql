-- One Apple Watch per admin (owner's decision, 2026-12-11). NOT APPLIED until the owner says go.
--
-- Before: one watch per PHONE SESSION, so every "Connect" from a new sign-in (reinstall, second phone) left the older
-- watch signed in, and the app needed "Sign out all my watches" to clear them. Now:
-- 1. admin_issue_watch_session ends EVERY earlier watch of the admin, in the same transaction, under the per-admin lock
--    it already takes, before minting the new one. Everything else is as live (re-created from its live definition,
--    checked 2026-12-11: identical to 20261201_admin_watch.sql minus comments): same arguments, answers, grants, checks
--    (session, role, owner, plan, 10 an hour). Identity comes only from the session token; no admin id is accepted.
--    A replacement is logged as admin_watch_replaced with the number of watches ended (never a token or a hash).
-- 2. A unique index on admin_watch_sessions(admin_id) makes "one watch per admin" a database fact, not only a habit of
--    one function. Existing duplicates (none live on 2026-12-11: 1 row, 1 admin) are reduced to the newest first.
--    It replaces the plain index on admin_id.
-- 3. admin_watch_status answers for the ADMIN behind the phone session (their one watch, whichever phone connected it)
--    and adds this_phone (that watch was connected from this phone session), so the app refreshes a watch by itself
--    only when it is its own. The return type changes, so the function is dropped and created again (42P13);
--    service_role only, as before. secure-db is the only caller.
-- 4. Sign-out needs no database change: the app's single "Sign out the watch" calls secure-db's watch_signout_all
--    (every watch of the session's admin, live since 2026-11-30). admin_watch_signout is unchanged: the watch signs
--    itself out with it, and the phone's logout / kiosk mode end only that phone session's watch with it.
-- Apply as ONE transaction (apply_migration does): between the drop and the create of admin_watch_status, secure-db's
-- watch_status would answer 503 (fails closed).
-- No new table, no new grant to anon or authenticated; RLS on admin_watch_sessions is unchanged (on, no policies).

-- 2 (before 1, so the function below can rely on the index) --------------------------------------------------------
delete from public.admin_watch_sessions w
 using public.admin_watch_sessions newer
 where newer.admin_id = w.admin_id
   and (newer.created_at, newer.token_hash) > (w.created_at, w.token_hash);
create unique index admin_watch_sessions_one_per_admin on public.admin_watch_sessions (admin_id);
drop index if exists public.admin_watch_sessions_admin_idx;

-- 1 ---------------------------------------------------------------------------------------------------------------
create or replace function public.admin_issue_watch_session(p_session text, p_label text)
 returns table(result text, watch_token text, watch_expires_at timestamp with time zone)
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare
  v_hash text; v_sess public.admin_sessions%rowtype; v_me public.admins%rowtype; v_owner public.admins%rowtype;
  v_recent int; v_token text; v_exp timestamptz; v_ended int;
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

  -- At most 10 hand-overs an hour per admin. The lock makes concurrent calls count (and replace) one after the other.
  perform pg_advisory_xact_lock(hashtextextended('admin_watch:' || v_me.id::text, 0));
  select count(*) into v_recent from public.audit_log l
   where l.event = 'admin_watch_issued' and l.admin_id = v_me.id and l.at > now() - interval '1 hour';
  if v_recent >= 10 then
    return query select 'rate_limited'::text, null::text, null::timestamptz; return;
  end if;

  -- One watch per admin: every earlier watch of THIS admin ends here, whichever phone session connected it.
  -- (v_me.id comes from the session row above; nothing in the request names an admin.)
  delete from public.admin_watch_sessions w where w.admin_id = v_me.id;
  get diagnostics v_ended = row_count;
  if v_ended > 0 then
    insert into public.audit_log (admin_id, event, table_name, filter)
    values (v_me.id, 'admin_watch_replaced', 'admin_watch_sessions', v_ended::text);
  end if;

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

-- 3 ---------------------------------------------------------------------------------------------------------------
drop function if exists public.admin_watch_status(text);
create function public.admin_watch_status(p_session text)
 returns table(label text, created_at timestamp with time zone, last_used_at timestamp with time zone, this_phone boolean)
 language sql
 stable
 security definer
 set search_path to 'public', 'extensions'
as $function$
  -- The admin's one watch. The admin comes from a valid (unexpired) phone session; nothing else names them.
  select w.label, w.created_at, w.last_used_at, (w.admin_session_token = s.token) as this_phone
    from public.admin_sessions s
    join public.admin_watch_sessions w on w.admin_id = s.admin_id
   where p_session is not null and btrim(p_session) <> ''
     and s.token = public._session_hash(p_session)
     and s.expires_at > now()
     and w.expires_at > now()
   order by w.created_at desc
   limit 1
$function$;
revoke all on function public.admin_watch_status(text) from public, anon, authenticated;
grant execute on function public.admin_watch_status(text) to service_role;

notify pgrst, 'reload schema';
