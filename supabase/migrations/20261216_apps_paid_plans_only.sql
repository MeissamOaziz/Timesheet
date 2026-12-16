-- Applied to production 2026-12-15 (after both app updates).
-- The phone apps are for paid plans only (owner, 2026-12-15): Starter and up, never Free, and not during the 14-day
-- Free preview either. The website's employee portal keeps its own rule (company_has_paid_features, preview included).
-- Employee app: every session that named itself an iPhone, an Android phone or an Apple Watch stops resolving when the
-- employer is on Free. Admin app: admin_app_allowed() answers for the signed-in admin; the app signs out on 'plan'.
-- Order: publish both app updates first, then apply this (older app builds name the device after the first call).
-- Rollback: recreate the two resolvers from 20261128_watch_scope_and_arrival_volatile (never 20261120, it lets watch tokens in), admin_register_push_token without
-- the plan check, and drop the two new functions.

create or replace function public._company_on_paid_plan(p_company uuid)
returns boolean language sql stable security definer set search_path to 'public'
as $$ select coalesce((select public.admin_plan_rank(c.admin_id) >= 1 from public.companies c where c.id = p_company), false) $$;
revoke all on function public._company_on_paid_plan(uuid) from public, anon, authenticated;
grant execute on function public._company_on_paid_plan(uuid) to service_role;

create or replace function public._resolve_portal_session(p_token text)
 returns uuid language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid; v_hash text; v_platform text;
begin
  if p_token is null then return null; end if;
  v_hash := public._session_hash(p_token);
  -- Phone and web sessions only: a watch session reaches only the functions that call _resolve_portal_session_watch.
  select employee_id, platform into v_emp, v_platform from portal_sessions where token = v_hash and expires_at > now() and parent_token is null;
  if v_emp is null then return null; end if;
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
 returns uuid language plpgsql security definer set search_path to 'public', 'extensions'
as $function$
declare v_emp uuid; v_hash text; v_parent text; v_platform text;
begin
  if p_token is null or p_token = '' then return null; end if;
  v_hash := public._session_hash(p_token);
  select employee_id, parent_token, platform into v_emp, v_parent, v_platform from portal_sessions where token = v_hash and expires_at > now();
  if v_emp is null then return null; end if;
  if v_parent is not null and p_token !~ '^[0-9a-f]{64}$' then return null; end if;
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

-- 'ok' | 'plan' | 'unauthorized'. The identity comes from the session token only; a co-admin or manager has the owner's plan.
create or replace function public.admin_app_allowed(p_session text)
returns text language plpgsql stable security definer set search_path to 'public', 'extensions'
as $function$
declare v_admin uuid;
begin
  v_admin := public._resolve_admin_push_session(p_session);
  if v_admin is null then return 'unauthorized'; end if;
  if coalesce(public.admin_plan_rank(v_admin), 0) < 1 then return 'plan'; end if;
  return 'ok';
end;
$function$;
revoke all on function public.admin_app_allowed(text) from public, authenticated;
grant execute on function public.admin_app_allowed(text) to anon, service_role;

-- A Free account's phone never registers for the admin app's notifications. Body otherwise unchanged.
do $$
declare v_def text; v_new text;
begin
  v_def := pg_get_functiondef('public.admin_register_push_token(text,text,text,text)'::regprocedure);
  if position('_plan_rank' in v_def) > 0 then return; end if;
  v_new := regexp_replace(v_def, 'if v_admin is null then', 'if v_admin is null or coalesce(public.admin_plan_rank(v_admin), 0) < 1 then');
  if v_new = v_def then raise exception 'admin_register_push_token: text not found'; end if;
  execute v_new;
end $$;
