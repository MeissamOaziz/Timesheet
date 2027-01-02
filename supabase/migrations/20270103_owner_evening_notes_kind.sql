-- Payments received join the owner's 8 pm email: the queue says what each row is. Applied 2027-01-02.
-- Rows written without a kind (send-support-reply, unchanged) stay support summaries.
-- Table rights do not change: RLS on, no policy, service_role only (20270102_owner_evening_notes.sql).
--
-- Go-live order: 1. this migration  2. deploy send-weekly-digest  3. deploy stripe-handler
-- Rollback: redeploy the previous stripe-handler (payments are mailed one by one again); the column can stay.

alter table public.owner_evening_notes
  add column if not exists kind text not null default 'support' check (kind in ('support', 'payment'));
