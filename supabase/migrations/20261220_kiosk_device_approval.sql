-- Tablets approved by the server (WP1c, 2026-12-20).
--
-- Until now "Only registered devices" (sites.require_device_token) was checked only by the tablet's own browser,
-- and "Unlink" (kiosk_devices.revoked) only hid a tablet from the list: neither stopped a punch.
-- Each tablet now keeps a random secret of its own and sends only its SHA-256 here when it checks in; secure-db
-- compares the secret on every kiosk request, refuses a removed tablet, and on a site that requires approval refuses
-- any tablet an owner has not approved on the Sites page. Additive: three columns, two functions changed, one added.
-- Rollback: 20261220_kiosk_device_approval_rollback.sql (in the private notes, not applied).

alter table public.kiosk_devices
  add column if not exists secret_hash text,
  add column if not exists approved_at timestamptz,
  add column if not exists approved_by uuid references public.admins(id) on delete set null;

-- Check-in: one more argument, the hash of the tablet's secret. It is stored only while the row has none (the first
-- claim wins), never replaced, and check-in still never un-revokes. Old pages call it without the hash.
drop function if exists public.kiosk_device_checkin(uuid, text, text, jsonb);
create function public.kiosk_device_checkin(p_site_id uuid, p_device_id text, p_user_agent text default null::text,
                                            p_info jsonb default null::jsonb, p_secret_hash text default null::text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_company uuid;
  v_hdr json;
  v_ip text;
  v_hash text;
  v_info jsonb;
begin
  select s.company_id into v_company from sites s where s.id = p_site_id;
  if v_company is null then return; end if;
  if p_device_id is null or p_device_id !~ '^[A-Za-z0-9_.:-]{8,64}$' then return; end if;
  v_hash := case when p_secret_hash ~ '^[0-9a-f]{64}$' then p_secret_hash else null end;
  -- Device details are shown to the owner: keep only short plain values under short plain keys.
  if p_info is not null and jsonb_typeof(p_info) = 'object' then
    select jsonb_object_agg(k, v) into v_info from (
      select e.key as k, e.value as v from jsonb_each(p_info) e
       where e.key ~ '^[A-Za-z]{1,20}$'
         and (jsonb_typeof(e.value) in ('number', 'boolean')
              or (jsonb_typeof(e.value) = 'string' and length(e.value #>> '{}') <= 80))
       limit 15) x;
  end if;

  -- A new device is refused once the site lists 50 that are not removed, or 10 new ones in the last hour;
  -- known devices keep checking in.
  if not exists (select 1 from kiosk_devices d where d.site_id = p_site_id and d.device_id = p_device_id)
     and ((select count(*) from kiosk_devices d where d.site_id = p_site_id and not d.revoked) >= 50
          or (select count(*) from kiosk_devices d where d.site_id = p_site_id and d.first_seen > now() - interval '1 hour') >= 10) then
    return;
  end if;

  -- PostgREST exposes the inbound request headers; the first x-forwarded-for hop is the client.
  begin
    v_hdr := current_setting('request.headers', true)::json;
  exception when others then
    v_hdr := null;
  end;
  v_ip := nullif(trim(split_part(coalesce(v_hdr->>'cf-connecting-ip', v_hdr->>'x-forwarded-for', ''), ',', 1)), '');
  if v_ip is not null then v_ip := left(v_ip, 64); end if;

  insert into kiosk_devices (company_id, site_id, device_id, user_agent, ip_address, device_info, secret_hash)
  values (v_company, p_site_id, p_device_id, left(coalesce(p_user_agent,''), 200), v_ip,
          v_info,
          v_hash)
  on conflict (site_id, device_id) do update
    set last_seen   = now(),
        user_agent  = excluded.user_agent,
        ip_address  = coalesce(excluded.ip_address, kiosk_devices.ip_address),
        device_info = coalesce(excluded.device_info, kiosk_devices.device_info),
        -- First claim only: whoever knows a tablet's device id cannot swap in their own secret.
        secret_hash = coalesce(kiosk_devices.secret_hash, excluded.secret_hash);
        -- revoked and approval are deliberately NOT touched here.
end;
$function$;
revoke all on function public.kiosk_device_checkin(uuid, text, text, jsonb, text) from public;
grant execute on function public.kiosk_device_checkin(uuid, text, text, jsonb, text) to anon, authenticated, service_role;

-- The bootstrap body moves to a server-only function. secure-db calls it after checking the tablet.
create or replace function public._kiosk_bootstrap_core(p_site_id uuid)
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
revoke all on function public._kiosk_bootstrap_core(uuid) from public, anon, authenticated;
grant execute on function public._kiosk_bootstrap_core(uuid) to service_role;

-- The direct (anon) bootstrap stays for sites that do not require approval, so tablets on an old cached page keep
-- working. A site that requires approval answers only through secure-db, which checks the tablet first.
-- Same signature and return type: CREATE OR REPLACE keeps the grants. get_kiosk_bootstrap (v1) calls this one.
create or replace function public.get_kiosk_bootstrap_v2(p_site_id uuid)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
begin
  if exists (select 1 from sites s where s.id = p_site_id and s.require_device_token) then
    return json_build_object('ok', false, 'error', 'device_required');
  end if;
  return public._kiosk_bootstrap_core(p_site_id);
end;
$function$;

notify pgrst, 'reload schema';
