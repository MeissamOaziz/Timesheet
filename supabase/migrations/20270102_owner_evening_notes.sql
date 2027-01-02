-- Queue for the owner's 8 pm email: the support agent's routine summaries wait here until the evening. Applied 2027-01-01 (Montreal).
--
-- Written by send-support-reply ("evening": true), read and emptied by send-weekly-digest (action daily_signups).
-- A summary quotes customers, so rows are deleted as soon as the email is accepted, and no browser can reach the table:
-- RLS on, no policy, service_role only, and not on secure-db's allowlist on purpose.
--
-- Go-live order: 1. this migration  2. deploy send-weekly-digest  3. deploy send-support-reply
--                4. claude-ops (the agent starts to ask for "evening"). Until step 4 nothing changes.
-- Rollback: undo step 4 (summaries are emailed one by one again); the evening email still sends what is waiting.

create table if not exists public.owner_evening_notes (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  subject    text not null check (char_length(subject) between 1 and 300),
  message    text not null check (char_length(message) between 1 and 10000)
);

alter table public.owner_evening_notes enable row level security;
revoke all on public.owner_evening_notes from public, anon, authenticated;
grant select, insert, delete on public.owner_evening_notes to service_role;
