-- 2026-12-19: customer reviews and testimonials, with a separate, recorded, revocable consent to publish.
--
-- An account owner or co-admin can leave a star rating and a comment (private feedback by default). Publishing is a
-- second, separate choice: a box that is never ticked for them, whose exact wording is stored with the date each time it
-- is given or withdrawn. What may be shown publicly is the first name and the company name they typed; never the last
-- name, the email or anything else. Nothing is public until the PunchClock super admin publishes that one review, and a
-- review leaves the public list the moment its consent is withdrawn or the review is edited or deleted.
--
-- Access follows docs/new-table-checklist.md: RLS on, no policies, service_role only. The pages call the functions below
-- with the public key; each one resolves the caller from the session token itself (never from an id the client sends).
-- The tables are deliberately NOT in secure-db's PROTECTED_TABLES / APP_TABLES: no page reads them as tables, so
-- secure-db refuses them (403) and only these functions touch them.

-- ── Tables ──────────────────────────────────────────────────────────────────────────────────────────────────────────

create table if not exists public.reviews (
  id                  uuid primary key default gen_random_uuid(),
  admin_id            uuid not null unique references public.admins(id) on delete cascade,
  company_id          uuid references public.companies(id) on delete set null,
  rating              smallint not null check (rating between 1 and 5),
  comment             text not null default '' check (char_length(comment) <= 2000),
  source              text not null default 'web' check (source in ('web', 'admin_app')),
  lang                text not null default 'en' check (lang in ('en', 'fr')),
  -- What they agreed to show. Only filled while consent is given.
  display_first_name  text check (display_first_name is null or char_length(display_first_name) between 1 and 40),
  display_company     text check (display_company is null or char_length(display_company) between 1 and 80),
  publish_consent     boolean not null default false,
  consent_version     text,
  consent_at          timestamptz,
  consent_withdrawn_at timestamptz,
  -- new: waiting for a decision; published: shown (only while consent holds); hidden: kept private.
  status              text not null default 'new' check (status in ('new', 'published', 'hidden')),
  published_at        timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint reviews_published_needs_consent check (status <> 'published' or publish_consent)
);

-- One row per consent given or withdrawn, with the exact words shown. Kept while the review exists; deleting the review
-- (or the account) deletes its record too, so nothing about a person outlives their own deletion.
create table if not exists public.review_consent_log (
  id                 bigint generated always as identity primary key,
  review_id          uuid not null references public.reviews(id) on delete cascade,
  admin_id           uuid not null references public.admins(id) on delete cascade,
  action             text not null check (action in ('granted', 'withdrawn')),
  consent_version    text not null,
  lang               text not null check (lang in ('en', 'fr')),
  consent_text       text not null,
  display_first_name text,
  display_company    text,
  source             text not null,
  created_at         timestamptz not null default now()
);
create index if not exists review_consent_log_review_idx on public.review_consent_log(review_id, created_at);

-- Saves per person per day. Kept apart from reviews so that deleting a review does not reset the count.
create table if not exists public.review_save_counts (
  admin_id uuid primary key references public.admins(id) on delete cascade,
  day      date not null,
  n        smallint not null
);

alter table public.reviews enable row level security;
alter table public.review_consent_log enable row level security;
alter table public.review_save_counts enable row level security;
revoke all on public.reviews, public.review_consent_log, public.review_save_counts from public, anon, authenticated;
grant select, insert, update, delete on public.reviews to service_role;
grant select, insert, update, delete on public.review_consent_log to service_role;
grant select, insert, update, delete on public.review_save_counts to service_role;

-- ── Consent wording (the one source; the pages show the same words, checked by tools/reviews-consent-test.mjs) ─────────────

create or replace function public._review_consent_text(p_version text, p_lang text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when p_version = 'v1' and p_lang = 'en' then
      'I agree that PunchClock Crew may publish this review with my first name and my company name (never my last name) on punchclock.ca, in its marketing and advertising, and in social media posts and videos. I can withdraw this consent at any time; PunchClock Crew will then remove it from its website and stop using it in anything new.'
    when p_version = 'v1' and p_lang = 'fr' then
      'J’accepte que PunchClock Crew publie cet avis avec mon prénom et le nom de mon entreprise (jamais mon nom de famille) sur punchclock.ca, dans son marketing et sa publicité, et dans des publications et vidéos sur les réseaux sociaux. Je peux retirer ce consentement en tout temps; PunchClock Crew le retirera alors de son site et cessera de l’utiliser dans tout nouveau contenu.'
    else null
  end
$$;
revoke all on function public._review_consent_text(text, text) from public, anon, authenticated;
grant execute on function public._review_consent_text(text, text) to service_role;

-- The caller, when they may write a review: an active owner or co-admin (not a manager, not the super admin).
create or replace function public._review_author(p_session text)
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_admin uuid;
  v_role  text;
begin
  v_admin := public._resolve_admin_push_session(p_session);
  if v_admin is null then return null; end if;
  select a.role into v_role from admins a where a.id = v_admin;
  if coalesce(v_role, 'admin') <> 'admin' then return null; end if;
  return v_admin;
end;
$$;
revoke all on function public._review_author(text) from public, anon, authenticated;
grant execute on function public._review_author(text) to service_role;

-- For withdrawing or deleting only: whoever holds an unexpired session, whatever their status or role now. Someone
-- suspended or made a manager since must still be able to take back their own consent.
create or replace function public._review_session_admin(p_session text)
returns uuid
language plpgsql
stable
security definer
set search_path = public, extensions, pg_temp
as $$
declare v_admin uuid;
begin
  if p_session is null or p_session !~ '^[A-Za-z0-9_-]{16,128}$' then return null; end if;
  select s.admin_id into v_admin from admin_sessions s
   where s.token = public._session_hash(p_session) and s.expires_at > now();
  return v_admin;
end;
$$;
revoke all on function public._review_session_admin(text) from public, anon, authenticated;
grant execute on function public._review_session_admin(text) to service_role;

-- Removes characters that have no place in a display name or a comment (control characters except new lines).
create or replace function public._review_clean(p text, p_max int, p_keep_newlines boolean default false)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  -- Cut first (cheap), then drop control characters, and the invisible ones that can reverse or hide text
  -- (bidi overrides, zero-width characters, byte-order mark).
  select nullif(btrim(left(
    regexp_replace(
      case when p_keep_newlines
        then regexp_replace(left(coalesce(p, ''), p_max * 2), '[\x00-\x09\x0B-\x1F\x7F]', '', 'g')
        else regexp_replace(left(coalesce(p, ''), p_max * 2), '[\x00-\x1F\x7F]+', ' ', 'g')
      end, '[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]', '', 'g'),
    p_max)), '')
$$;
revoke all on function public._review_clean(text, int, boolean) from public, anon, authenticated;
grant execute on function public._review_clean(text, int, boolean) to service_role;

-- ── Author functions (pages and admin app, public key + session token) ──────────────────────────────────────────────

-- Their own review, plus the names to suggest when they have none: their first name and their company's name.
create or replace function public.review_get_mine(p_session text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_admin uuid;
  v_r     reviews%rowtype;
  v_name  text;
  v_co    text;
begin
  v_admin := public._review_author(p_session);
  if v_admin is null then return jsonb_build_object('ok', false, 'error', 'not_allowed'); end if;

  select split_part(btrim(coalesce(a.name, '')), ' ', 1) into v_name from admins a where a.id = v_admin;
  select c.name into v_co from companies c
   where c.admin_id = (select coalesce(a.parent_admin_id, a.id) from admins a where a.id = v_admin)
   order by c.created_at limit 1;

  select * into v_r from reviews where admin_id = v_admin;
  return jsonb_build_object(
    'ok', true,
    'suggest', jsonb_build_object('first_name', nullif(v_name, ''), 'company', v_co),
    'review', case when v_r.id is null then null else jsonb_build_object(
      'rating', v_r.rating, 'comment', v_r.comment,
      'display_first_name', v_r.display_first_name, 'display_company', v_r.display_company,
      'publish_consent', v_r.publish_consent, 'consent_at', v_r.consent_at,
      'published', v_r.status = 'published', 'updated_at', v_r.updated_at) end);
end;
$$;

-- Saves (or replaces) their review. p_consent true records a new consent with the server's own wording for
-- p_consent_version/p_lang; false withdraws any earlier one. Any save puts the review back to "new", so an edited text
-- is never public until the super admin publishes it again.
create or replace function public.review_submit(
  p_session text, p_rating int, p_comment text, p_first_name text, p_company text,
  p_consent boolean, p_consent_version text, p_lang text, p_source text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_admin   uuid;
  v_co_id   uuid;
  v_lang    text := case when p_lang = 'fr' then 'fr' else 'en' end;
  v_source  text := case when p_source = 'admin_app' then 'admin_app' else 'web' end;
  v_consent boolean := coalesce(p_consent, false);
  v_comment text;
  v_first   text;
  v_company text;
  v_text    text;
  v_r       reviews%rowtype;
  v_old     reviews%rowtype;
  v_cnt     review_save_counts%rowtype;
  v_grant   boolean;
begin
  -- Who is asking comes first, before any work on what they sent.
  v_admin := public._review_author(p_session);
  if v_admin is null then return jsonb_build_object('ok', false, 'error', 'not_allowed'); end if;
  if p_rating is null or p_rating < 1 or p_rating > 5 then
    return jsonb_build_object('ok', false, 'error', 'rating');
  end if;
  v_comment := coalesce(public._review_clean(p_comment, 2000, true), '');
  v_first   := public._review_clean(p_first_name, 40);
  v_company := public._review_clean(p_company, 80);

  if v_consent then
    v_text := public._review_consent_text(p_consent_version, v_lang);
    if v_text is null then return jsonb_build_object('ok', false, 'error', 'consent_version'); end if;
    -- Consent covers a quote with a name and a company; it means nothing without both and some words.
    if v_first is null or v_company is null then return jsonb_build_object('ok', false, 'error', 'names'); end if;
    if char_length(v_comment) < 10 then return jsonb_build_object('ok', false, 'error', 'comment_short'); end if;
    -- A first name only: one word (Marie-Ève, Jean-Paul), no space, no email address.
    if v_first ~ '[@\s]' then return jsonb_build_object('ok', false, 'error', 'first_name'); end if;
  end if;

  -- At most 20 saves a day per person, counted apart from the review so deleting it does not reset the count, and
  -- one save at a time per person so parallel calls are counted one after the other.
  perform pg_advisory_xact_lock(hashtext('review_save:' || v_admin::text));
  select * into v_cnt from review_save_counts where admin_id = v_admin;
  if v_cnt.admin_id is not null and v_cnt.day = current_date and v_cnt.n >= 20 then
    return jsonb_build_object('ok', false, 'error', 'rate_limited');
  end if;
  insert into review_save_counts (admin_id, day, n) values (v_admin, current_date, 1)
  on conflict (admin_id) do update
    set n = case when review_save_counts.day = current_date then review_save_counts.n + 1 else 1 end,
        day = current_date;

  select c.id into v_co_id from companies c
   where c.admin_id = (select coalesce(a.parent_admin_id, a.id) from admins a where a.id = v_admin)
   order by c.created_at limit 1;

  select * into v_old from reviews where admin_id = v_admin for update;
  -- A consent is recorded when it is new, or when what it covers changed (names shown, wording version or language).
  -- Saving again with the same box still ticked keeps the earlier consent and its date.
  v_grant := v_consent and (v_old.id is null or not v_old.publish_consent
             or v_old.consent_version is distinct from p_consent_version or v_old.lang is distinct from v_lang
             or v_old.display_first_name is distinct from v_first or v_old.display_company is distinct from v_company);

  if v_old.id is not null then
    update reviews set
      company_id = v_co_id, rating = p_rating, comment = v_comment, source = v_source, lang = v_lang,
      display_first_name = case when v_consent then v_first end,
      display_company    = case when v_consent then v_company end,
      publish_consent    = v_consent,
      consent_version    = case when v_consent then p_consent_version end,
      consent_at         = case when not v_consent then null when v_grant then now() else v_old.consent_at end,
      consent_withdrawn_at = case when not v_consent and v_old.publish_consent then now() else consent_withdrawn_at end,
      -- Any change goes back to "new": an edited text is never public until it is published again.
      status = 'new',
      published_at = null,
      updated_at = now()
     where id = v_old.id
     returning * into v_r;
  else
    insert into reviews (admin_id, company_id, rating, comment, source, lang, display_first_name, display_company,
                         publish_consent, consent_version, consent_at)
    values (v_admin, v_co_id, p_rating, v_comment, v_source, v_lang,
            case when v_consent then v_first end, case when v_consent then v_company end,
            v_consent, case when v_consent then p_consent_version end, case when v_consent then now() end)
    returning * into v_r;
  end if;

  if v_grant then
    insert into review_consent_log (review_id, admin_id, action, consent_version, lang, consent_text,
                                    display_first_name, display_company, source)
    values (v_r.id, v_admin, 'granted', p_consent_version, v_lang, v_text, v_first, v_company, v_source);
  elsif not v_consent and v_old.publish_consent then
    -- Withdrawn by unticking: recorded in the language and version the consent was given in.
    insert into review_consent_log (review_id, admin_id, action, consent_version, lang, consent_text, source)
    values (v_r.id, v_admin, 'withdrawn', coalesce(v_old.consent_version, 'v1'), v_old.lang,
            coalesce(public._review_consent_text(coalesce(v_old.consent_version, 'v1'), v_old.lang), ''), v_source);
  end if;

  begin
    insert into audit_log(admin_id, event, detail)
    values (v_admin, 'review_saved', jsonb_build_object('rating', p_rating, 'consent', v_consent));
  exception when others then null; end;

  return jsonb_build_object('ok', true, 'publish_consent', v_r.publish_consent);
end;
$$;

-- Withdraws the consent to publish. The review stays as private feedback, out of every public list at once.
create or replace function public.review_withdraw_consent(p_session text, p_source text default 'web')
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_admin uuid;
  v_r     reviews%rowtype;
begin
  v_admin := public._review_session_admin(p_session);
  if v_admin is null then return jsonb_build_object('ok', false, 'error', 'not_allowed'); end if;
  select * into v_r from reviews where admin_id = v_admin for update;
  if v_r.id is null or not v_r.publish_consent then return jsonb_build_object('ok', true, 'changed', false); end if;

  update reviews set publish_consent = false, display_first_name = null, display_company = null,
                     consent_withdrawn_at = now(), status = case when status = 'published' then 'hidden' else status end,
                     published_at = null, updated_at = now()
   where id = v_r.id;
  insert into review_consent_log (review_id, admin_id, action, consent_version, lang, consent_text, source)
  values (v_r.id, v_admin, 'withdrawn', coalesce(v_r.consent_version, 'v1'), v_r.lang,
          coalesce(public._review_consent_text(coalesce(v_r.consent_version, 'v1'), v_r.lang), ''),
          case when p_source = 'admin_app' then 'admin_app' else 'web' end);
  return jsonb_build_object('ok', true, 'changed', true);
end;
$$;

-- Deletes their review and its consent record.
create or replace function public.review_delete_mine(p_session text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_admin uuid;
begin
  v_admin := public._review_session_admin(p_session);
  if v_admin is null then return jsonb_build_object('ok', false, 'error', 'not_allowed'); end if;
  delete from reviews where admin_id = v_admin;
  return jsonb_build_object('ok', true);
end;
$$;

-- ── Super admin (Accounts page) ─────────────────────────────────────────────────────────────────────────────────────

create or replace function public.admin_list_reviews(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if public._super_admin_id(p_token) is null then return jsonb_build_object('ok', false, 'error', 'forbidden'); end if;
  return jsonb_build_object('ok', true, 'reviews', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', r.id, 'rating', r.rating, 'comment', r.comment, 'source', r.source, 'lang', r.lang,
      'display_first_name', r.display_first_name, 'display_company', r.display_company,
      'publish_consent', r.publish_consent, 'consent_version', r.consent_version, 'consent_at', r.consent_at,
      'consent_withdrawn_at', r.consent_withdrawn_at, 'status', r.status, 'published_at', r.published_at,
      'created_at', r.created_at, 'updated_at', r.updated_at,
      'account_email', a.email, 'account_company', c.name, 'plan', o.plan,
      'consent_log', coalesce((select jsonb_agg(jsonb_build_object('action', l.action, 'at', l.created_at,
                                 'version', l.consent_version, 'lang', l.lang, 'text', l.consent_text,
                                 'first_name', l.display_first_name, 'company', l.display_company, 'source', l.source)
                                 order by l.created_at)
                               from review_consent_log l where l.review_id = r.id), '[]'::jsonb))
      order by r.updated_at desc)
    from reviews r
    join admins a on a.id = r.admin_id
    left join admins o on o.id = coalesce(a.parent_admin_id, a.id)
    left join companies c on c.id = r.company_id), '[]'::jsonb));
end;
$$;

-- Publish, hide or put back to new. Publishing needs a live consent (also enforced by a table constraint).
create or replace function public.admin_set_review_status(p_token text, p_id uuid, p_status text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_n int;
begin
  if public._super_admin_id(p_token) is null then return jsonb_build_object('ok', false, 'error', 'forbidden'); end if;
  if p_status not in ('new', 'published', 'hidden') then return jsonb_build_object('ok', false, 'error', 'status'); end if;
  if p_status = 'published' then
    update reviews set status = 'published', published_at = now()
     where id = p_id and publish_consent and display_first_name is not null and display_company is not null;
  else
    update reviews set status = p_status, published_at = null where id = p_id;
  end if;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    return jsonb_build_object('ok', false, 'error', case when p_status = 'published' then 'no_consent' else 'not_found' end);
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_delete_review(p_token text, p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if public._super_admin_id(p_token) is null then return jsonb_build_object('ok', false, 'error', 'forbidden'); end if;
  delete from reviews where id = p_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ── Public list (landing page) ─────────────────────────────────────────────────────────────────────────────────────
-- No session: it only ever returns what its authors agreed to make public and the super admin published. No ids, no
-- emails, no last names.
create or replace function public.public_testimonials(p_lang text default null)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(x.j order by x.lang_first, x.published_at desc), '[]'::jsonb)
  from (
    select jsonb_build_object('first_name', r.display_first_name, 'company', r.display_company,
                              'rating', r.rating, 'comment', r.comment, 'lang', r.lang) as j,
           case when r.lang = p_lang then 0 else 1 end as lang_first,
           r.published_at
      from reviews r
      join admins a on a.id = r.admin_id
      join admins o on o.id = coalesce(a.parent_admin_id, a.id)
     where r.status = 'published' and r.publish_consent
       and a.status = 'active' and (a.expires_at is null or a.expires_at > now())
       and o.status = 'active' and (o.expires_at is null or o.expires_at > now())
       and r.display_first_name is not null and r.display_company is not null
     order by case when r.lang = p_lang then 0 else 1 end, r.published_at desc
     limit 24
  ) x
$$;

-- ── Grants ──────────────────────────────────────────────────────────────────────────────────────────────────────────
revoke all on function public.review_get_mine(text) from public, anon, authenticated;
revoke all on function public.review_submit(text, int, text, text, text, boolean, text, text, text) from public, anon, authenticated;
revoke all on function public.review_withdraw_consent(text, text) from public, anon, authenticated;
revoke all on function public.review_delete_mine(text) from public, anon, authenticated;
revoke all on function public.admin_list_reviews(text) from public, anon, authenticated;
revoke all on function public.admin_set_review_status(text, uuid, text) from public, anon, authenticated;
revoke all on function public.admin_delete_review(text, uuid) from public, anon, authenticated;
revoke all on function public.public_testimonials(text) from public, anon, authenticated;

grant execute on function public.review_get_mine(text) to anon, service_role;
grant execute on function public.review_submit(text, int, text, text, text, boolean, text, text, text) to anon, service_role;
grant execute on function public.review_withdraw_consent(text, text) to anon, service_role;
grant execute on function public.review_delete_mine(text) to anon, service_role;
grant execute on function public.admin_list_reviews(text) to anon, service_role;
grant execute on function public.admin_set_review_status(text, uuid, text) to anon, service_role;
grant execute on function public.admin_delete_review(text, uuid) to anon, service_role;
grant execute on function public.public_testimonials(text) to anon, service_role;
