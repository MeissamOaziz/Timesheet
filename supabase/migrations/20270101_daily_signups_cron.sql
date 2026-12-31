-- One evening email with the day's new registrations, instead of one email per registration. APPLIED 2026-12-31 (04:56 UTC).
--
-- Go-live order, as done (a registration in between is at worst announced twice, never missed):
--   1. deploy send-weekly-digest (knows the "daily_signups" action; a version without it would send the weekly digest);
--      check: a call with {"action":"daily_signups","dry_run":true} must answer with "listed"
--   2. apply this migration
--   3. deploy send-verification (stops the one-by-one email)
--
-- No new table: sent_alerts (RLS on, service role only) already has the unique (alert_type, ref_key) this needs.
-- Everything registered before this moment was announced by the old email, so it is marked as told.
-- Only before the job exists: running this file again must not mark accounts that no email has listed yet.
insert into public.sent_alerts (alert_type, ref_key, company_id)
select 'signup_digest', a.id::text, (select c.id from public.companies c where c.admin_id = a.id order by c.created_at, c.id limit 1)
  from public.admins a
 where a.parent_admin_id is null
   and not exists (select 1 from cron.job where jobname = 'daily-signups')
on conflict (alert_type, ref_key) do nothing;

-- 8:05 pm to 11:05 pm in Montreal, in summer (UTC-4: 0 to 3) and winter (UTC-5: 1 to 4). The function checks the Montreal
-- hour itself and sends at most one email an evening, so the extra calls are only retries.
-- The secret is read at run time (20261101_cron_secret_gate.sql): none is stored in the job or in git.
select cron.schedule('daily-signups', '5 0-4 * * *', $cmd$
  select net.http_post(
    url := 'https://uziwymrwaeojhqaagqcm.supabase.co/functions/v1/send-weekly-digest',
    headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' || (select value from public.internal_secrets where key = 'cron_secret')),
    body := '{"action":"daily_signups"}'::jsonb,
    timeout_milliseconds := 60000
  ) as request_id;
$cmd$);

-- Rollback: select cron.unschedule('daily-signups');  then deploy the previous send-verification.
