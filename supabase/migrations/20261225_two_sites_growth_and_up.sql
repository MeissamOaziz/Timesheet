-- "Also works at" (20261224_employee_two_sites) moves from Starter to Growth and up. Owner's decision, 2026-12-22.
--
-- Who has it from now on:
--   * Growth, Business, Unlimited (company_plan_rank >= 2);
--   * every new account during its first 14 days, whatever its plan, so buying Starter on day 5 takes nothing away early;
--   * an account the owner made an exception for (plan_exceptions), whatever its paid plan. Free after the preview: no.
-- Nothing is deleted when it stops: extra sites stop counting and come back on an upgrade, exactly as before.
-- The same rule lives in index.html (multiSiteEntitled): change both together.
--
-- Exceptions are given by e-mail address with grant_multi_site('someone@example.com'), before or after the person signs
-- up. The first account whose owner has that address takes the exception and keeps it, even if the address changes later.
-- companies.multi_site_included only tells the website; a trigger works it out on every write, so whatever a browser
-- sends for it is ignored. No e-mail address belongs in this file: the repository is public.
--
-- Additive: one table, one column, one trigger, three functions; four functions change one word. All or nothing.
begin;
-- Tablets read companies all day: better to stop here and run it again than to make them wait behind a long transaction.
set local lock_timeout = '5s';

create table if not exists public.plan_exceptions (
  id          uuid primary key default gen_random_uuid(),
  feature     text not null check (feature in ('multi_site')),
  owner_email text not null check (owner_email = lower(btrim(owner_email)) and owner_email like '%_@_%'),
  admin_id    uuid references public.admins(id) on delete set null,
  created_at  timestamptz not null default now(),
  unique (feature, owner_email)
);
create index if not exists plan_exceptions_admin_idx on public.plan_exceptions (admin_id);
alter table public.plan_exceptions enable row level security;
revoke all on table public.plan_exceptions from public, anon, authenticated, service_role;
comment on table public.plan_exceptions is
  'Features given to one account outside its plan. Written only by grant_multi_site() and the companies trigger.';

alter table public.companies add column if not exists multi_site_included boolean not null default false;
comment on column public.companies.multi_site_included is
  'The account has an exception for "Also works at". Worked out by a trigger from plan_exceptions; never written by hand.';

create or replace function public._company_multi_site_included()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  update plan_exceptions x set admin_id = a.id
    from admins a
   where a.id = new.admin_id and x.feature = 'multi_site' and x.admin_id is null and x.owner_email = lower(btrim(a.email));
  new.multi_site_included := exists (select 1 from plan_exceptions x where x.feature = 'multi_site' and x.admin_id = new.admin_id);
  return new;
end;
$function$;
revoke all on function public._company_multi_site_included() from public, anon, authenticated;
drop trigger if exists companies_multi_site_included on public.companies;
create trigger companies_multi_site_included before insert or update on public.companies
  for each row execute function public._company_multi_site_included();

create or replace function public.grant_multi_site(p_email text)
returns text
language plpgsql
security definer
set search_path to 'public'
as $function$
declare v_n int;
begin
  insert into plan_exceptions (feature, owner_email) values ('multi_site', lower(btrim(p_email))) on conflict do nothing;
  update companies c set name = c.name from admins a where a.id = c.admin_id and lower(btrim(a.email)) = lower(btrim(p_email));
  get diagnostics v_n = row_count;
  return case when v_n = 0 then 'saved, waiting for the sign-up' else 'given to ' || v_n || ' company' end;
end;
$function$;
revoke all on function public.grant_multi_site(text) from public, anon, authenticated;
grant execute on function public.grant_multi_site(text) to service_role;

create or replace function public.company_has_multi_site(p_company uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select coalesce((
    select public.company_plan_rank(c.id) >= 2
        or now() < a.created_at + interval '14 days'
        or (c.multi_site_included and public.company_plan_rank(c.id) >= 1)
      from companies c left join admins a on a.id = c.admin_id
     where c.id = p_company), false);
$function$;
revoke all on function public.company_has_multi_site(uuid) from public, anon, authenticated;
grant execute on function public.company_has_multi_site(uuid) to service_role;

-- The four places that asked "does the account have the paid features" now ask the question above. Each must hold the
-- old question exactly once, otherwise the live function is not the expected one and nothing is applied.
do $$
declare f text; v_def text;
begin
  foreach f in array array['public._employee_extra_sites(uuid)', 'public._site_shared_employees(uuid)',
                           'public._sites_multi_people(uuid[])', 'public.set_employee_sites(uuid, uuid[], jsonb, boolean)'] loop
    v_def := pg_get_functiondef(f::regprocedure);
    if (length(v_def) - length(replace(v_def, 'company_has_paid_features(', ''))) <> length('company_has_paid_features(') then
      raise exception '% is not the expected version', f;
    end if;
    execute replace(v_def, 'company_has_paid_features(', 'company_has_multi_site(');
  end loop;
end $$;

commit;
