#!/usr/bin/env bash
# Runs supabase/migrations/20261219_reviews_testimonials.sql against a throwaway local Postgres with minimal stand-ins
# for the live tables and session helpers, then checks the rules the feature promises:
#   - only owners and co-admins with a live session can write; managers, super admins and bad tokens cannot;
#   - consent is separate, stored with the exact server wording, and withdrawable;
#   - nothing is public until published, publishing needs consent, editing or withdrawing takes it off at once;
#   - the public list never carries emails, ids or anything but first name, company, rating, comment and language;
#   - anon can execute only the intended functions and touch no table.
# Usage: PGHOST=/tmp/pg PGPORT=54329 PGUSER=postgres tools/reviews-sql-test.sh   (needs a disposable server)
set -euo pipefail
cd "$(dirname "$0")/.."
DB=reviews_test_$$
psql -q -v ON_ERROR_STOP=1 -c "create database $DB" >/dev/null
trap 'psql -q -c "drop database if exists $DB" >/dev/null 2>&1 || true' EXIT
run() { psql -q -v ON_ERROR_STOP=1 -d "$DB" "$@"; }

run <<'SQL'
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin; end if;
end $$;
create schema if not exists extensions;
create extension if not exists pgcrypto schema extensions;
grant usage on schema public to anon, authenticated, service_role;
create table admins (id uuid primary key default gen_random_uuid(), name text, email text, role text default 'admin',
  status text default 'active', parent_admin_id uuid references admins(id), expires_at timestamptz, plan text default 'starter');
create table companies (id uuid primary key default gen_random_uuid(), admin_id uuid references admins(id), name text,
  created_at timestamptz default now());
create table admin_sessions (token text primary key, admin_id uuid references admins(id), expires_at timestamptz);
create table audit_log (id bigserial primary key, admin_id uuid, event text, detail jsonb, created_at timestamptz default now());
create function _session_hash(p text) returns text language sql immutable set search_path to 'public','extensions' as
$f$ select encode(extensions.digest(coalesce(p,''),'sha256'),'hex') $f$;
create function _resolve_admin_push_session(p_session text) returns uuid language plpgsql stable security definer
set search_path to 'public','extensions' as $f$
declare v uuid; begin
  if p_session is null or btrim(p_session)='' or p_session !~ '^[A-Za-z0-9_-]{16,128}$' then return null; end if;
  select s.admin_id into v from admin_sessions s join admins a on a.id=s.admin_id
   where s.token=_session_hash(p_session) and s.expires_at>now() and a.status='active'
     and (a.expires_at is null or a.expires_at>now());
  return v; end $f$;
create function _super_admin_id(p_token text) returns uuid language plpgsql security definer
set search_path to 'public','extensions' as $f$
declare v uuid; r text; begin
  select s.admin_id into v from admin_sessions s where s.token=_session_hash(p_token) and s.expires_at>now();
  select role into r from admins where id=v;
  return case when r='super_admin' then v end; end $f$;

-- People
insert into admins(id,name,email,role) values
 ('00000000-0000-0000-0000-00000000000a','Marie Tremblay','owner@example.test','admin'),
 ('00000000-0000-0000-0000-00000000000b','Luc Gagnon','coadmin@example.test','admin'),
 ('00000000-0000-0000-0000-00000000000c','Manon Roy','manager@example.test','manager'),
 ('00000000-0000-0000-0000-00000000000d','Root','super@example.test','super_admin'),
 ('00000000-0000-0000-0000-00000000000e','Old Owner','gone@example.test','admin');
update admins set parent_admin_id='00000000-0000-0000-0000-00000000000a' where id in
 ('00000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-00000000000c');
update admins set status='suspended' where id='00000000-0000-0000-0000-00000000000e';
insert into companies(admin_id,name) values ('00000000-0000-0000-0000-00000000000a','Boulangerie Soleil');
insert into admin_sessions values
 (_session_hash('tok_owner_aaaaaaaaaaaa'),'00000000-0000-0000-0000-00000000000a',now()+interval '1 day'),
 (_session_hash('tok_coadmin_bbbbbbbbbb'),'00000000-0000-0000-0000-00000000000b',now()+interval '1 day'),
 (_session_hash('tok_manager_cccccccccc'),'00000000-0000-0000-0000-00000000000c',now()+interval '1 day'),
 (_session_hash('tok_super_dddddddddddd'),'00000000-0000-0000-0000-00000000000d',now()+interval '1 day'),
 (_session_hash('tok_suspended_eeeeeeee'),'00000000-0000-0000-0000-00000000000e',now()+interval '1 day'),
 (_session_hash('tok_expired_ffffffffff'),'00000000-0000-0000-0000-00000000000a',now()-interval '1 day');
SQL

run -f supabase/migrations/20261219_reviews_testimonials.sql
# Applying it twice must not fail (create or replace / if not exists).
run -f supabase/migrations/20261219_reviews_testimonials.sql

run -o /dev/null <<'SQL'
create function pg_temp.ok(cond boolean, label text) returns void language plpgsql as $f$
begin if not coalesce(cond,false) then raise exception 'FAIL: %', label; end if; raise notice 'ok  %', label; end $f$;

-- Everything below runs as the public key, like the pages and the apps.
set role anon;
select pg_temp.ok((review_get_mine('nope')->>'error')='not_allowed', 'bad token refused');
select pg_temp.ok((review_get_mine('tok_manager_cccccccccc')->>'error')='not_allowed', 'manager refused');
select pg_temp.ok((review_get_mine('tok_super_dddddddddddd')->>'error')='not_allowed', 'super admin cannot write a review');
select pg_temp.ok((review_get_mine('tok_suspended_eeeeeeee')->>'error')='not_allowed', 'suspended account refused');
select pg_temp.ok((review_get_mine('tok_expired_ffffffffff')->>'error')='not_allowed', 'expired session refused');
select pg_temp.ok((review_get_mine('tok_owner_aaaaaaaaaaaa')->'suggest'->>'first_name')='Marie', 'suggests first name only');
select pg_temp.ok((review_get_mine('tok_coadmin_bbbbbbbbbb')->'suggest'->>'company')='Boulangerie Soleil', 'co-admin gets the owner company');
select pg_temp.ok(review_get_mine('tok_owner_aaaaaaaaaaaa')->'review' = 'null'::jsonb, 'no review yet');

-- Private review, no consent
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,'Super simple for our team',null,null,false,null,'fr','web')->>'ok')::boolean, 'private review saved');
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',9,'x',null,null,false,null,'en','web')->>'error')='rating', 'rating out of range refused');
select pg_temp.ok(public_testimonials('fr') = '[]'::jsonb, 'nothing public yet');

-- Consent rules
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,'Super simple pour notre équipe','Marie','Boulangerie Soleil',true,'v9','fr','web')->>'error')='consent_version', 'unknown wording version refused');
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,'Super simple pour notre équipe',null,'Boulangerie Soleil',true,'v1','fr','web')->>'error')='names', 'consent without a first name refused');
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,'Bien','Marie','Boulangerie Soleil',true,'v1','fr','web')->>'error')='comment_short', 'consent on an empty quote refused');
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,'Super simple pour notre équipe','Marie Tremblay','Boulangerie Soleil',true,'v1','fr','web')->>'error')='first_name', 'first and last name refused');
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,'Super simple pour notre équipe','marie@x.ca','Boulangerie Soleil',true,'v1','fr','web')->>'error')='first_name', 'email as name refused');
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,E'Super simple pour notre équipe\nMerci!','Marie','Boulangerie Soleil',true,'v1','fr','web')->>'publish_consent')::boolean, 'consent given');
reset role;
select pg_temp.ok((select count(*) from review_consent_log where action='granted' and consent_text like 'J’accepte que PunchClock Crew publie%' and display_first_name='Marie')=1, 'consent logged with French wording and the names shown');
select pg_temp.ok((select comment from reviews) like E'%\nMerci!', 'new line kept in the comment');
select pg_temp.ok((select status from reviews)='new', 'waits for approval');
set role anon;
select pg_temp.ok(public_testimonials(null) = '[]'::jsonb, 'still nothing public before publishing');

-- Super admin
select pg_temp.ok((admin_list_reviews('tok_owner_aaaaaaaaaaaa')->>'error')='forbidden', 'owner cannot list all reviews');
select pg_temp.ok((admin_set_review_status('tok_owner_aaaaaaaaaaaa',(select (admin_list_reviews('tok_super_dddddddddddd')->'reviews'->0->>'id')::uuid),'published')->>'error')='forbidden', 'owner cannot publish');
select pg_temp.ok(jsonb_array_length(admin_list_reviews('tok_super_dddddddddddd')->'reviews')=1, 'super admin sees the review');
select pg_temp.ok(jsonb_array_length(admin_list_reviews('tok_super_dddddddddddd')->'reviews'->0->'consent_log')=1, 'super admin sees the consent record');
select pg_temp.ok((admin_set_review_status('tok_super_dddddddddddd',(admin_list_reviews('tok_super_dddddddddddd')->'reviews'->0->>'id')::uuid,'published')->>'ok')::boolean, 'published');
select pg_temp.ok(jsonb_array_length(public_testimonials('fr'))=1, 'public after publishing');
select pg_temp.ok((select array_agg(k order by k) from jsonb_object_keys(public_testimonials('fr')->0) k) = array['comment','company','first_name','lang','rating'], 'public row has only the five agreed fields');
select pg_temp.ok(public_testimonials('fr')::text !~ '(@|Tremblay|0000-0000)', 'no email, last name or id in public output');

-- Saving again with the same names keeps the earlier consent: no new record, same date
reset role;
create temp table c0 as select consent_at from reviews;
grant select on c0 to anon;
set role anon;
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',5,E'Super simple pour notre équipe\nMerci!','Marie','Boulangerie Soleil',true,'v1','fr','web')->>'ok')::boolean, 'saved again unchanged');
reset role;
select pg_temp.ok((select count(*) from review_consent_log where action='granted')=1, 'no second consent record for an unchanged consent');
select pg_temp.ok((select r.consent_at = c0.consent_at from reviews r, c0), 'consent date kept');
set role anon;
select pg_temp.ok((admin_set_review_status('tok_super_dddddddddddd',(admin_list_reviews('tok_super_dddddddddddd')->'reviews'->0->>'id')::uuid,'published')->>'ok')::boolean, 'published after the unchanged save');

-- Editing takes it off until published again
select pg_temp.ok((review_submit('tok_owner_aaaaaaaaaaaa',4,'Super simple pour notre équipe, encore mieux','Marie','Boulangerie Soleil',true,'v1','fr','web')->>'ok')::boolean, 'edited');
select pg_temp.ok(public_testimonials('fr') = '[]'::jsonb, 'edited review leaves the public list');
select pg_temp.ok((admin_set_review_status('tok_super_dddddddddddd',(admin_list_reviews('tok_super_dddddddddddd')->'reviews'->0->>'id')::uuid,'published')->>'ok')::boolean, 'published again');

-- Withdrawal
select pg_temp.ok((review_withdraw_consent('tok_owner_aaaaaaaaaaaa')->>'changed')::boolean, 'consent withdrawn');
select pg_temp.ok(public_testimonials(null) = '[]'::jsonb, 'withdrawn review is not public');
select pg_temp.ok((admin_set_review_status('tok_super_dddddddddddd',(admin_list_reviews('tok_super_dddddddddddd')->'reviews'->0->>'id')::uuid,'published')->>'error')='no_consent', 'cannot publish without consent');
select pg_temp.ok((review_get_mine('tok_owner_aaaaaaaaaaaa')->'review'->>'publish_consent')='false', 'author sees consent off');
reset role;
select pg_temp.ok((select display_first_name is null and display_company is null and status='hidden' from reviews), 'names dropped and review hidden after withdrawal');
select pg_temp.ok((select count(*) from review_consent_log where action='withdrawn')=1, 'withdrawal logged');
-- The table itself refuses a published row without consent, whoever writes it.
do $$ begin
  begin update reviews set status='published'; raise exception 'FAIL: constraint let a published row through';
  exception when check_violation then raise notice 'ok  table refuses published without consent'; end;
end $$;

-- Invisible characters that can hide or reverse text are dropped
select pg_temp.ok((review_submit('tok_coadmin_bbbbbbbbbb',5,E'Great app\u200b for us','L'||E'\u202e'||'uc','Acme',true,'v1','en','web')->>'ok')::boolean, 'co-admin consents');
reset role;
select pg_temp.ok((select display_first_name='Luc' and comment='Great app for us' from reviews where admin_id='00000000-0000-0000-0000-00000000000b'), 'bidi and zero-width characters stripped');
-- A consent given in English and withdrawn by unticking is recorded in English
set role anon;
select pg_temp.ok((review_submit('tok_coadmin_bbbbbbbbbb',5,'Great app for us',null,null,false,null,'fr','web')->>'ok')::boolean, 'co-admin unticks');
reset role;
select pg_temp.ok((select lang='en' from review_consent_log where admin_id='00000000-0000-0000-0000-00000000000b' and action='withdrawn'), 'withdrawal recorded in the consent language');

-- Someone suspended since can still withdraw and delete, and a suspended author is never public
set role anon;
select pg_temp.ok((review_submit('tok_coadmin_bbbbbbbbbb',5,'Great app for us','Luc','Acme',true,'v1','en','web')->>'ok')::boolean, 'co-admin consents again');
select pg_temp.ok((admin_set_review_status('tok_super_dddddddddddd',(select (x->>'id')::uuid from jsonb_array_elements(admin_list_reviews('tok_super_dddddddddddd')->'reviews') x where x->>'display_first_name'='Luc'),'published')->>'ok')::boolean, 'co-admin review published');
select pg_temp.ok(public_testimonials('en')::text like '%Luc%', 'co-admin review public');
reset role;
update admins set status='suspended' where id='00000000-0000-0000-0000-00000000000b';
set role anon;
select pg_temp.ok(public_testimonials('en')::text not like '%Luc%', 'suspended author leaves the public list');
select pg_temp.ok((review_submit('tok_coadmin_bbbbbbbbbb',5,'x',null,null,false,null,'en','web')->>'error')='not_allowed', 'suspended cannot write');
select pg_temp.ok((review_withdraw_consent('tok_coadmin_bbbbbbbbbb')->>'changed')::boolean, 'suspended can still withdraw');
select pg_temp.ok((review_delete_mine('tok_coadmin_bbbbbbbbbb')->>'ok')::boolean, 'suspended can still delete');
reset role;
update admins set status='active' where id='00000000-0000-0000-0000-00000000000b';
delete from review_save_counts;
set role anon;

-- Rate limit: 20 saves a day
set role anon;
do $$ declare i int; r jsonb; begin
  for i in 1..25 loop r := review_submit('tok_coadmin_bbbbbbbbbb',5,'Great','Luc','Boulangerie Soleil',false,null,'en','admin_app'); end loop;
  if r->>'error' <> 'rate_limited' then raise exception 'FAIL: no rate limit (%)', r; end if;
  raise notice 'ok  rate limited after 20 saves';
  perform review_delete_mine('tok_coadmin_bbbbbbbbbb');
  r := review_submit('tok_coadmin_bbbbbbbbbb',5,'Great','Luc','Boulangerie Soleil',false,null,'en','admin_app');
  if r->>'error' <> 'rate_limited' then raise exception 'FAIL: deleting reset the limit (%)', r; end if;
  raise notice 'ok  deleting the review does not reset the limit';
end $$;

-- Deleting removes the review and its record
select pg_temp.ok((review_delete_mine('tok_owner_aaaaaaaaaaaa')->>'ok')::boolean, 'deleted');
reset role;
select pg_temp.ok((select count(*) from reviews where admin_id='00000000-0000-0000-0000-00000000000a')=0
  and (select count(*) from review_consent_log where admin_id='00000000-0000-0000-0000-00000000000a')=0, 'review and consent record gone');

-- Grants: anon touches no table and runs only the eight intended functions from this file.
select pg_temp.ok(not has_table_privilege('anon','reviews','select') and not has_table_privilege('anon','review_consent_log','select') and not has_table_privilege('anon','review_save_counts','select'), 'anon cannot read the tables');
select pg_temp.ok(not has_function_privilege('anon','_review_consent_text(text,text)','execute')
  and not has_function_privilege('anon','_review_author(text)','execute')
  and not has_function_privilege('anon','_review_clean(text,int,boolean)','execute')
  and not has_function_privilege('anon','_review_session_admin(text)','execute'), 'helpers closed to anon');
select pg_temp.ok((select count(*) from pg_proc p where p.pronamespace='public'::regnamespace
   and p.proname in ('review_get_mine','review_submit','review_withdraw_consent','review_delete_mine','admin_list_reviews',
                     'admin_set_review_status','admin_delete_review','public_testimonials')
   and has_function_privilege('anon', p.oid, 'execute') and p.prosecdef)=8, 'eight entry points, all security definer');
select pg_temp.ok(not has_function_privilege('authenticated','review_submit(text,int,text,text,text,boolean,text,text,text)','execute'), 'authenticated not granted');
SQL
echo "reviews-sql-test: all checks passed"
