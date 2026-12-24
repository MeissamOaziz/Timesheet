-- Time zones a company can choose (2026-12-23).
--
-- British Columbia (UTC-7) and Alberta (UTC-6) stopped changing their clocks: from 2026-11-01 they keep the summer
-- time all year. This database's own time zone table (and the one on some tablets and computers) still moves
-- America/Vancouver and America/Edmonton back an hour in winter, and it cannot be updated from here. So the two
-- provinces are stored under a zone that keeps the same offset all year and gives the right time on every version
-- of the table:
--     British Columbia                   America/Dawson_Creek    UTC-7
--     Alberta (and southeastern BC)      America/Swift_Current   UTC-6
-- Saskatchewan has its own name (America/Regina), so if one province ever changes again its companies can be found.
-- No function has to change: they all read companies.digest_timezone.
--
-- A page that was open before the update may still send the two old names: the trigger stores the new one.
-- The US zones are here too, so an American company can pick its own.
begin;

create or replace function public._company_time_zone_canon()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.digest_timezone := case new.digest_timezone
    when 'America/Vancouver' then 'America/Dawson_Creek'
    when 'America/Edmonton'  then 'America/Swift_Current'
    else new.digest_timezone end;
  return new;
end $$;
revoke execute on function public._company_time_zone_canon() from public, anon, authenticated;

drop trigger if exists companies_time_zone_canon on public.companies;
create trigger companies_time_zone_canon before insert or update of digest_timezone on public.companies
  for each row execute function public._company_time_zone_canon();

alter table public.companies drop constraint if exists companies_digest_timezone_known;
update public.companies set digest_timezone = digest_timezone
 where digest_timezone in ('America/Vancouver', 'America/Edmonton');
alter table public.companies add constraint companies_digest_timezone_known check (
  digest_timezone is null or digest_timezone in (
    'America/St_Johns', 'America/Halifax', 'America/Toronto', 'America/Winnipeg', 'America/Regina',
    'America/Swift_Current', 'America/Dawson_Creek', 'America/Whitehorse',
    'America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles',
    'America/Anchorage', 'Pacific/Honolulu'));

commit;
