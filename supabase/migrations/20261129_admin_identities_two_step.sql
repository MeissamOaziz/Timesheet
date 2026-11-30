-- 2026-11-29 (NOT APPLIED until the owner says so). Storage and the password door for:
--   * Google / Apple sign-in for admins (owners, co-admins, managers)
--   * two-step sign-in (authenticator code or passkey), which an owner can require for every admin of the account
--
-- What changes for today's accounts: nothing. Nobody has a second step yet and no owner has required one, so
-- mint_admin_session and verify_admin_login answer exactly as before. The new behaviour starts for an account the
-- moment it enrols a second step, or its owner switches "require" on.
--
-- Rules this file enforces:
--   1. No admin session is issued on a password alone once two-step applies to the account. mint_admin_session then
--      returns ok:false with a short-lived, single-use ticket; old clients read that as a failed sign-in (they only
--      accept ok:true with a session_token), new clients take the ticket to the sign-in edge function.
--   2. verify_admin_login returns nothing about a two-step account on a password alone.
--   3. Every new table is closed to browsers (RLS on, no policy, service_role only) and is NOT added to secure-db's
--      table list: only the sign-in edge function reads and writes them.
--   4. Every new function is service_role only. No new function is callable with the anon key.
--   5. Second-step guesses are counted BEFORE they are judged: 5 per ticket, and for authenticator codes 5 per
--      15 minutes and 20 per day per admin across all tickets (own table, serialised per admin with an advisory
--      lock, so parallel guesses on many tickets cannot slip through and no clean-up job shortens the day).
--   6. Nothing secret is readable here: authenticator secrets are encrypted by the edge function with a key that
--      lives only in its settings; tickets, mailbox codes and recovery codes are stored as SHA-256 hashes.
--   7. One SQL door, _first_factor_passed, decides "session or ticket" for the password and for Google / Apple.
--      The sign-in edge function must never call _issue_admin_session itself.
--   8. The second step is consumed inside _login_ticket_finish (authenticator time-step, recovery code, passkey
--      ownership), in the same transaction that burns the ticket: one code can never give two sessions.
--   9. An admin who is REQUIRED to set up a second step and arrived with only a password must first prove the
--      mailbox (a code mailed to the account's address) before anything can be enrolled or finished. Otherwise a
--      stolen password could enrol the thief's own authenticator.

set local lock_timeout = '3s';

-- 1. Tables ------------------------------------------------------------------------------------------------------

-- A Google or Apple account linked to an admin. The account is always found again by (provider, subject), the
-- provider's own permanent id for the person, never by email.
create table public.admin_identities (
  id           uuid primary key default gen_random_uuid(),
  admin_id     uuid not null references public.admins(id) on delete cascade,
  provider     text not null check (provider in ('google', 'apple')),
  subject      text not null check (length(subject) between 1 and 255),
  email        text check (email is null or length(email) <= 320),   -- as given at link time, for display only
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  unique (provider, subject),
  unique (admin_id, provider)
);

-- Authenticator app (TOTP). One per admin. Counts as a second step only once confirmed_at is set.
create table public.admin_totp (
  admin_id           uuid primary key references public.admins(id) on delete cascade,
  secret_enc         text check (secret_enc is null or length(secret_enc) between 1 and 1000),          -- ciphertext
  pending_secret_enc text check (pending_secret_enc is null or length(pending_secret_enc) between 1 and 1000),
                                   -- a set-up or replacement in progress; never weakens the confirmed one
  key_version        smallint not null default 1,   -- which encryption key made the ciphertexts (for rotation)
  confirmed_at       timestamptz,
  last_step          bigint,       -- last accepted 30-second step, so a code cannot be used twice
  created_at         timestamptz not null default now(),
  check (secret_enc is not null or pending_secret_enc is not null),
  check (confirmed_at is null or secret_enc is not null)
);

-- Passkeys (Windows Hello, Touch ID, Face ID, fingerprint, security key). Public keys only.
create table public.admin_passkeys (
  id              uuid primary key default gen_random_uuid(),
  admin_id        uuid not null references public.admins(id) on delete cascade,
  credential_id   text not null unique check (length(credential_id) between 1 and 1400),
  public_key      text not null check (length(public_key) between 1 and 4000),
  sign_count      bigint not null default 0,
  backup_eligible boolean,         -- a synced passkey (iCloud, Google): its counter stays 0, that is normal
  backup_state    boolean,
  transports      text[],
  label           text check (label is null or length(label) <= 80),
  created_at      timestamptz not null default now(),
  last_used_at    timestamptz
);
create index admin_passkeys_admin_idx on public.admin_passkeys(admin_id);

-- Recovery codes, shown once to the admin, stored hashed, each usable once.
create table public.admin_recovery_codes (
  id         uuid primary key default gen_random_uuid(),
  admin_id   uuid not null references public.admins(id) on delete cascade,
  code_hash  text not null check (length(code_hash) = 64),
  used_at    timestamptz,
  created_at timestamptz not null default now(),
  unique (admin_id, code_hash)
);

-- The owner's switch: every admin of the account must have a second step.
create table public.admin_security_settings (
  owner_id    uuid primary key references public.admins(id) on delete cascade,
  require_2fa boolean not null default false,
  updated_at  timestamptz not null default now()
);

-- Short-lived, single-use sign-in tickets: "first step passed, second step still owed" (mfa), "must set up a
-- second step before getting in" (enroll), and "signed-in admin is adding a method" (setup, never becomes a session).
create table public.auth_tickets (
  token_hash          text primary key check (length(token_hash) = 64),
  admin_id            uuid not null references public.admins(id) on delete cascade,
  purpose             text not null check (purpose in ('mfa', 'enroll', 'setup')),
  first_factor        text not null check (first_factor in ('password', 'google', 'apple', 'session')),
  challenge           text check (challenge is null or length(challenge) <= 400),   -- passkey challenge, set by the edge function
  attempts            integer not null default 0,
  last_method         text,        -- method of the last counted guess ('locked' when it was refused)
  email_code_hash     text check (email_code_hash is null or length(email_code_hash) = 64),
  email_code_attempts integer not null default 0,
  email_verified_at   timestamptz, -- mailbox proven (rule 9)
  created_at          timestamptz not null default now(),
  expires_at          timestamptz not null,
  used_at             timestamptz
);
create index auth_tickets_expires_idx on public.auth_tickets(expires_at);
create index auth_tickets_admin_idx on public.auth_tickets(admin_id, created_at);

-- A Google or Apple proof may be used once: its hash is kept until the proof itself expires.
create table public.auth_used_proofs (
  proof_hash text primary key check (length(proof_hash) = 64),
  expires_at timestamptz not null
);
create index auth_used_proofs_expires_idx on public.auth_used_proofs(expires_at);

-- Authenticator-code guesses per admin, across tickets. Its own table: the existing clean-up job empties
-- auth_attempts after an hour, which would make a daily limit meaningless.
create table public.auth_second_step_attempts (
  id       uuid primary key default gen_random_uuid(),
  admin_id uuid not null references public.admins(id) on delete cascade,
  at       timestamptz not null default now()
);
create index auth_second_step_attempts_idx on public.auth_second_step_attempts(admin_id, at);

alter table public.admin_identities          enable row level security;
alter table public.admin_totp                enable row level security;
alter table public.admin_passkeys            enable row level security;
alter table public.admin_recovery_codes      enable row level security;
alter table public.admin_security_settings   enable row level security;
alter table public.auth_tickets              enable row level security;
alter table public.auth_used_proofs          enable row level security;
alter table public.auth_second_step_attempts enable row level security;

revoke all on public.admin_identities, public.admin_totp, public.admin_passkeys, public.admin_recovery_codes,
              public.admin_security_settings, public.auth_tickets, public.auth_used_proofs,
              public.auth_second_step_attempts
  from public, anon, authenticated;
grant select, insert, update, delete
   on public.admin_identities, public.admin_totp, public.admin_passkeys, public.admin_recovery_codes,
      public.admin_security_settings, public.auth_tickets, public.auth_used_proofs,
      public.auth_second_step_attempts
   to service_role;

-- 2. Does two-step apply to this admin? ---------------------------------------------------------------------------
--   'enrolled'    has a confirmed authenticator or a passkey: the second step is always asked
--   'must_enroll' has none, but the owner of the account requires it
--   'none'        otherwise
-- The plan (Starter or higher) is checked when someone switches a protection ON, never here: a payment lapse or a
-- downgrade must not silently remove a protection that is already in place.
create function public._admin_mfa_state(p_admin uuid)
 returns text
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select coalesce((
    select case
      when exists (select 1 from public.admin_totp t
                    where t.admin_id = a.id and t.confirmed_at is not null and t.secret_enc is not null)
        or exists (select 1 from public.admin_passkeys k where k.admin_id = a.id)
        then 'enrolled'
      when coalesce((select s.require_2fa from public.admin_security_settings s
                      where s.owner_id = coalesce(a.parent_admin_id, a.id)), false)
        then 'must_enroll'
      else 'none'
    end
    from public.admins a where a.id = p_admin), 'none')
$function$;

-- 3. Tickets -----------------------------------------------------------------------------------------------------
-- Returns NULL when this admin already drew 20 tickets in the last hour (caps guessing and mail to one mailbox).
create function public._issue_login_ticket(p_admin uuid, p_purpose text, p_first text)
 returns text
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_token text; v_recent int;
begin
  if p_admin is null
     or p_purpose is null or p_purpose not in ('mfa', 'enroll', 'setup')
     or p_first is null or p_first not in ('password', 'google', 'apple', 'session')
     or ((p_purpose = 'setup') <> (p_first = 'session')) then
    raise exception 'bad_ticket_request';
  end if;
  delete from public.auth_tickets where expires_at < now() - interval '1 day';
  delete from public.auth_used_proofs where expires_at < now() - interval '1 day';
  delete from public.auth_second_step_attempts where at < now() - interval '2 days';
  perform pg_advisory_xact_lock(hashtextextended('t:' || p_admin::text, 0));
  select count(*) into v_recent from public.auth_tickets t
   where t.admin_id = p_admin and t.created_at > now() - interval '1 hour';
  if v_recent >= 20 then
    return null;
  end if;
  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.auth_tickets(token_hash, admin_id, purpose, first_factor, expires_at)
  values (public._session_hash(v_token), p_admin, p_purpose, p_first, now() + interval '10 minutes');
  return v_token;
end;
$function$;

-- The one door after a first step (password, Google or Apple) has been checked by its caller: a session when
-- two-step does not apply, a ticket when it does. The password path keeps today's account checks exactly
-- (verified, not suspended); Google and Apple are held to the stricter set (active, not expired).
create function public._first_factor_passed(p_admin uuid, p_first text)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_ok boolean; v_state text; v_token text;
begin
  if p_admin is null or p_first is null or p_first not in ('password', 'google', 'apple') then
    return json_build_object('ok', false);
  end if;
  select true into v_ok from public.admins a
   where a.id = p_admin and a.verified = true and a.status is distinct from 'suspended'
     and (p_first = 'password'
          or (coalesce(a.status, 'active') = 'active' and (a.expires_at is null or a.expires_at > now())));
  if v_ok is not true then
    return json_build_object('ok', false);
  end if;
  v_state := public._admin_mfa_state(p_admin);
  if v_state <> 'none' then
    -- ok stays false so a client that predates two-step treats this as a failed sign-in; a current client reads
    -- mfa_required and takes the ticket to the sign-in function.
    v_token := public._issue_login_ticket(p_admin, case when v_state = 'enrolled' then 'mfa' else 'enroll' end, p_first);
    begin
      insert into public.audit_log(admin_id, event, detail)
      values (p_admin, 'login_step1', jsonb_build_object('first', p_first, 'state', v_state, 'ticket', v_token is not null));
    exception when others then null;
    end;
    if v_token is null then
      return json_build_object('ok', false, 'mfa_required', true, 'too_many', true);
    end if;
    return json_build_object('ok', false, 'mfa_required', true, 'enroll', v_state = 'must_enroll', 'ticket', v_token);
  end if;
  v_token := public._issue_admin_session(p_admin);
  begin
    if p_first = 'password' then
      insert into public.audit_log(admin_id, event) values (p_admin, 'login');
    else
      insert into public.audit_log(admin_id, event, detail) values (p_admin, 'login', jsonb_build_object('first', p_first));
    end if;
  exception when others then null;
  end;
  return json_build_object('ok', true, 'session_token', v_token, 'admin_id', p_admin);
end;
$function$;

-- Rule 9, part 1: draw the mailbox code for a password-started 'enroll' ticket. One code per ticket. The edge
-- function mails it to the address returned here (the account's own, from the database) and never shows it.
create function public._login_ticket_email_code(p_token text)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_code text; v_th text; v_admin uuid; v_email text; v_name text; v_lang text;
begin
  if p_token is null or p_token = '' then
    return json_build_object('ok', false);
  end if;
  v_th := public._session_hash(p_token);
  v_code := lpad(((('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint) % 100000000)::text, 8, '0');
  update public.auth_tickets t set email_code_hash = public._session_hash(v_code || ':' || v_th)
   where t.token_hash = v_th and t.used_at is null and t.expires_at > now()
     and t.purpose = 'enroll' and t.first_factor = 'password'
     and t.email_code_hash is null and t.email_verified_at is null
  returning t.admin_id into v_admin;
  if v_admin is null then
    return json_build_object('ok', false);
  end if;
  select a.email, a.name, a.lang into v_email, v_name, v_lang from public.admins a where a.id = v_admin;
  return json_build_object('ok', true, 'code', v_code, 'email', v_email, 'name', v_name, 'lang', v_lang);
end;
$function$;

-- Rule 9, part 2: check the mailbox code. Counted first, 5 tries per ticket.
create function public._login_ticket_email_check(p_token text, p_code text)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_th text; v_hash text; v_admin uuid;
begin
  if p_token is null or p_token = '' or p_code is null or p_code !~ '^[0-9]{8}$' then
    return json_build_object('ok', false);
  end if;
  v_th := public._session_hash(p_token);
  update public.auth_tickets t set email_code_attempts = t.email_code_attempts + 1
   where t.token_hash = v_th and t.used_at is null and t.expires_at > now()
     and t.purpose = 'enroll' and t.email_code_hash is not null and t.email_verified_at is null
     and t.email_code_attempts < 5
  returning t.email_code_hash, t.admin_id into v_hash, v_admin;
  if v_admin is null then
    return json_build_object('ok', false);
  end if;
  if v_hash = public._session_hash(p_code || ':' || v_th) then
    update public.auth_tickets t set email_verified_at = now() where t.token_hash = v_th;
    return json_build_object('ok', true);
  end if;
  begin
    insert into public.audit_log(admin_id, event, detail)
    values (v_admin, 'login_failed', jsonb_build_object('kind', 'enroll_email_code'));
  exception when others then null;
  end;
  return json_build_object('ok', false);
end;
$function$;

-- One guess at the second step. Counts first, judges nothing: the edge function checks the code or the passkey
-- only when this answers ok:true and locked:false. p_method 'peek' reads the ticket without counting (to show
-- which methods exist, and during set-up). may_enroll says whether this ticket may add a first second step
-- (rule 9); a counted guess on an 'enroll' ticket that may not enrol is refused here.
create function public._login_ticket_attempt(p_token text, p_method text)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_admin uuid; v_purpose text; v_first text; v_challenge text; v_th text; v_may boolean; v_15 int; v_day int;
begin
  if p_token is null or p_token = '' or p_method is null
     or p_method not in ('peek', 'totp', 'passkey', 'recovery') then
    return json_build_object('ok', false);
  end if;
  v_th := public._session_hash(p_token);
  if p_method = 'peek' then
    select t.admin_id, t.purpose, t.first_factor, t.challenge,
           (t.purpose = 'enroll' and (t.first_factor <> 'password' or t.email_verified_at is not null))
      into v_admin, v_purpose, v_first, v_challenge, v_may
      from public.auth_tickets t
     where t.token_hash = v_th and t.used_at is null and t.expires_at > now() and t.attempts < 5;
  else
    update public.auth_tickets t set attempts = t.attempts + 1, last_method = p_method
     where t.token_hash = v_th and t.used_at is null and t.expires_at > now()
       and t.attempts < 5 and t.purpose in ('mfa', 'enroll')
       and (t.purpose <> 'enroll' or t.first_factor <> 'password' or t.email_verified_at is not null)
    returning t.admin_id, t.purpose, t.first_factor, t.challenge, (t.purpose = 'enroll')
      into v_admin, v_purpose, v_first, v_challenge, v_may;
  end if;
  if v_admin is null then
    return json_build_object('ok', false);
  end if;
  if p_method = 'totp' then
    perform pg_advisory_xact_lock(hashtextextended('m:' || v_admin::text, 0));
    insert into public.auth_second_step_attempts(admin_id) values (v_admin);
    select count(*) filter (where x.at > now() - interval '15 minutes'), count(*) into v_15, v_day
      from public.auth_second_step_attempts x where x.admin_id = v_admin and x.at > now() - interval '24 hours';
    if v_15 > 5 or v_day > 20 then
      update public.auth_tickets t set last_method = 'locked' where t.token_hash = v_th;
      begin
        insert into public.audit_log(admin_id, event, detail)
        values (v_admin, 'login_failed', jsonb_build_object('kind', 'second_step_locked'));
      exception when others then null;
      end;
      return json_build_object('ok', true, 'locked', true, 'admin_id', v_admin, 'purpose', v_purpose);
    end if;
  end if;
  return json_build_object('ok', true, 'locked', false, 'admin_id', v_admin, 'purpose', v_purpose,
                           'first_factor', v_first, 'challenge', v_challenge, 'may_enroll', coalesce(v_may, false));
end;
$function$;

-- The second step passed (the edge function checked the code or the passkey signature): burn the ticket, CONSUME
-- the proof, issue the session, all in one transaction. p_proof is, by method:
--   totp     the 30-second step number the accepted code belongs to (must be newer than the last one used)
--   recovery the SHA-256 of the recovery code (must be an unused code of this admin)
--   passkey  the credential id (must be a passkey of this admin)
-- Refuses unless the ticket is live and unused, its last counted guess was this same method and was not locked,
-- the mailbox was proven where rule 9 asks for it, the admin is active, and the admin has a second step now.
create function public._login_ticket_finish(p_token text, p_method text, p_proof text)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_admin uuid; v_purpose text; v_first text; v_ok boolean; v_session text; v_hit uuid;
begin
  if p_token is null or p_token = '' or p_method is null or p_method not in ('totp', 'passkey', 'recovery')
     or p_proof is null or p_proof = '' or length(p_proof) > 1400 then
    return json_build_object('ok', false);
  end if;
  update public.auth_tickets t set used_at = now()
   where t.token_hash = public._session_hash(p_token) and t.used_at is null and t.expires_at > now()
     and t.purpose in ('mfa', 'enroll') and t.attempts between 1 and 5 and t.last_method = p_method
     and (t.purpose <> 'enroll' or t.first_factor <> 'password' or t.email_verified_at is not null)
  returning t.admin_id, t.purpose, t.first_factor into v_admin, v_purpose, v_first;
  if v_admin is null then
    return json_build_object('ok', false);
  end if;
  select true into v_ok from public.admins a
   where a.id = v_admin and a.verified = true and coalesce(a.status, 'active') = 'active'
     and (a.expires_at is null or a.expires_at > now());
  if v_ok is not true or public._admin_mfa_state(v_admin) <> 'enrolled' then
    return json_build_object('ok', false);
  end if;
  if p_method = 'totp' then
    if p_proof !~ '^[0-9]{1,12}$' then
      return json_build_object('ok', false);
    end if;
    update public.admin_totp o set last_step = p_proof::bigint
     where o.admin_id = v_admin and o.confirmed_at is not null and o.secret_enc is not null
       and (o.last_step is null or o.last_step < p_proof::bigint)
    returning o.admin_id into v_hit;
  elsif p_method = 'recovery' then
    update public.admin_recovery_codes c set used_at = now()
     where c.admin_id = v_admin and c.code_hash = p_proof and c.used_at is null
    returning c.id into v_hit;
  else
    update public.admin_passkeys k set last_used_at = now()
     where k.admin_id = v_admin and k.credential_id = p_proof
    returning k.id into v_hit;
  end if;
  if v_hit is null then
    return json_build_object('ok', false);
  end if;
  if p_method = 'totp' then
    -- a correct code is not a failed guess: take back the row _login_ticket_attempt counted for it
    delete from public.auth_second_step_attempts x
     where x.id = (select y.id from public.auth_second_step_attempts y
                    where y.admin_id = v_admin order by y.at desc, y.id limit 1);
  end if;
  v_session := public._issue_admin_session(v_admin);
  begin
    insert into public.audit_log(admin_id, event, detail)
    values (v_admin, 'login', jsonb_build_object('first', v_first, 'second', p_method, 'purpose', v_purpose));
  exception when others then null;
  end;
  return json_build_object('ok', true, 'session_token', v_session, 'admin_id', v_admin);
end;
$function$;

-- 4. The owner's switch ------------------------------------------------------------------------------------------
-- p_owner comes from the caller's session token, resolved by the edge function, never from the request.
-- Switching on needs Starter or higher and an owner who has a second step themself; it ends the sessions of the
-- account's other admins who have none, so they meet the set-up screen at their next visit.
create function public._set_require_2fa(p_owner uuid, p_on boolean)
 returns json
 language plpgsql
 security definer
 set search_path to 'public', 'extensions'
as $function$
declare v_ok boolean; v_ended int := 0;
begin
  if p_owner is null or p_on is null then
    return json_build_object('ok', false, 'error', 'bad_request');
  end if;
  select true into v_ok from public.admins a
   where a.id = p_owner and a.parent_admin_id is null and a.role in ('admin', 'super_admin')
     and a.verified = true and coalesce(a.status, 'active') = 'active';
  if v_ok is not true then
    return json_build_object('ok', false, 'error', 'not_owner');
  end if;
  if p_on then
    if coalesce(public.admin_plan_rank(p_owner), 0) < 1 then
      return json_build_object('ok', false, 'error', 'plan');
    end if;
    if public._admin_mfa_state(p_owner) <> 'enrolled' then
      return json_build_object('ok', false, 'error', 'owner_not_enrolled');
    end if;
  end if;
  insert into public.admin_security_settings(owner_id, require_2fa, updated_at) values (p_owner, p_on, now())
  on conflict (owner_id) do update set require_2fa = excluded.require_2fa, updated_at = now();
  if p_on then
    delete from public.admin_sessions s using public.admins a
     where s.admin_id = a.id and a.parent_admin_id = p_owner and public._admin_mfa_state(a.id) <> 'enrolled';
    get diagnostics v_ended = row_count;
  end if;
  begin
    insert into public.audit_log(admin_id, event, detail)
    values (p_owner, 'require_2fa_set', jsonb_build_object('on', p_on, 'sessions_ended', v_ended));
  exception when others then null;
  end;
  return json_build_object('ok', true, 'require_2fa', p_on, 'sessions_ended', v_ended);
end;
$function$;

revoke all on function public._admin_mfa_state(uuid)                   from public, anon, authenticated;
revoke all on function public._issue_login_ticket(uuid, text, text)    from public, anon, authenticated;
revoke all on function public._first_factor_passed(uuid, text)         from public, anon, authenticated;
revoke all on function public._login_ticket_email_code(text)           from public, anon, authenticated;
revoke all on function public._login_ticket_email_check(text, text)    from public, anon, authenticated;
revoke all on function public._login_ticket_attempt(text, text)        from public, anon, authenticated;
revoke all on function public._login_ticket_finish(text, text, text)   from public, anon, authenticated;
revoke all on function public._set_require_2fa(uuid, boolean)          from public, anon, authenticated;
grant execute on function public._admin_mfa_state(uuid)                to service_role;
grant execute on function public._issue_login_ticket(uuid, text, text) to service_role;
grant execute on function public._first_factor_passed(uuid, text)      to service_role;
grant execute on function public._login_ticket_email_code(text)        to service_role;
grant execute on function public._login_ticket_email_check(text, text) to service_role;
grant execute on function public._login_ticket_attempt(text, text)     to service_role;
grant execute on function public._login_ticket_finish(text, text, text) to service_role;
grant execute on function public._set_require_2fa(uuid, boolean)       to service_role;

-- 5. The password door ---------------------------------------------------------------------------------------------
-- Same function, same grants (anon may call it: it is the sign-in). After the password is accepted, the decision
-- "session or ticket" now belongs to _first_factor_passed; for an account without two-step the answer is the same.
CREATE OR REPLACE FUNCTION public.mint_admin_session(p_email text, p_pass text)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE v_admin admins%ROWTYPE; v_key text;
BEGIN
  v_key := 'a:' || lower(coalesce(p_email, ''));
  IF public._auth_locked(v_key) THEN
    RETURN json_build_object('ok', false);
  END IF;
  SELECT * INTO v_admin FROM admins a
  WHERE a.email = p_email
    AND a.password = extensions.crypt(p_pass, a.password)
    AND a.verified = true
    AND a.status IS DISTINCT FROM 'suspended';
  IF NOT FOUND THEN
    IF NOT EXISTS (SELECT 1 FROM admins a WHERE a.email = p_email) THEN
      PERFORM extensions.crypt(coalesce(p_pass, ''), extensions.gen_salt('bf', 10));
    END IF;
    PERFORM public._auth_fail(v_key, (SELECT a.id FROM admins a WHERE a.email = p_email LIMIT 1), 'admin');
    RETURN json_build_object('ok', false);
  END IF;
  PERFORM public._auth_clear(v_key);
  IF v_admin.password ~ '^\$2[abxy]\$0' THEN
    UPDATE admins SET password = extensions.crypt(p_pass, extensions.gen_salt('bf', 10)) WHERE id = v_admin.id;
  END IF;
  RETURN public._first_factor_passed(v_admin.id, 'password');
END;
$function$;

-- verify_admin_login: same signature and columns. A correct password on an ACTIVE two-step account now returns no
-- row (and is not counted as a failed guess). A pending invitation still answers as before, so the invitation page
-- keeps working; that admin gets no session until they have set up a second step.
CREATE OR REPLACE FUNCTION public.verify_admin_login(p_email text, p_pass text)
 RETURNS TABLE(id uuid, name text, email text, password text, verified boolean, created_at timestamp with time zone, role text, plan text, status text, lang text, parent_admin_id uuid, invited_by text, expires_at timestamp with time zone, stripe_customer_id text, stripe_subscription_id text, extra_seats integer, scheduling_addon boolean, last_login timestamp with time zone, onboarding_emails_sent jsonb, first_name text, last_name text, invite_token text, invite_expires_at timestamp with time zone, invite_used_at timestamp with time zone, invite_site_ids uuid[], weekly_digest boolean, scheduling_trial_ends_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE v_key text; v_id uuid; v_status text;
BEGIN
  v_key := 'a:' || lower(coalesce(p_email, ''));
  IF public._auth_locked(v_key) THEN
    RAISE EXCEPTION 'too_many_attempts';
  END IF;
  SELECT a.id, a.status INTO v_id, v_status
  FROM admins a
  WHERE a.email = p_email
    AND a.password = crypt(p_pass, a.password)
    AND a.verified = true
    AND a.status IS DISTINCT FROM 'suspended';
  IF v_id IS NOT NULL THEN
    PERFORM public._auth_clear(v_key);
    IF coalesce(v_status, 'active') = 'active' AND public._admin_mfa_state(v_id) <> 'none' THEN
      RETURN;
    END IF;
    RETURN QUERY
    SELECT a.id, a.name, a.email, NULL::text AS password, a.verified, a.created_at, a.role,
           a.plan, a.status, a.lang, a.parent_admin_id, a.invited_by, a.expires_at,
           a.stripe_customer_id, a.stripe_subscription_id, a.extra_seats, a.scheduling_addon,
           a.last_login, a.onboarding_emails_sent, a.first_name, a.last_name, NULL::text AS invite_token,
           a.invite_expires_at, a.invite_used_at, a.invite_site_ids, a.weekly_digest,
           a.scheduling_trial_ends_at
    FROM admins a
    WHERE a.id = v_id;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM admins a2 WHERE a2.email = p_email) THEN
    PERFORM extensions.crypt(coalesce(p_pass, ''), extensions.gen_salt('bf', 10));
  END IF;
  PERFORM public._auth_fail(v_key, (SELECT a3.id FROM admins a3 WHERE a3.email = p_email LIMIT 1), 'admin');
  RETURN;
END;
$function$;

-- Rollback (nothing depends on these objects until the sign-in edge function is deployed):
--   re-create mint_admin_session from 20261101_credential_hardening.sql and verify_admin_login from
--   20261120_login_leak_grandfathered_session_lookup.sql, then
--   drop function public._set_require_2fa(uuid, boolean), public._login_ticket_finish(text, text, text),
--     public._login_ticket_attempt(text, text), public._login_ticket_email_check(text, text),
--     public._login_ticket_email_code(text), public._first_factor_passed(uuid, text),
--     public._issue_login_ticket(uuid, text, text), public._admin_mfa_state(uuid);
--   drop table public.auth_second_step_attempts, public.auth_used_proofs, public.auth_tickets,
--     public.admin_security_settings, public.admin_recovery_codes, public.admin_passkeys, public.admin_totp,
--     public.admin_identities;
