-- Survey feedback joins the owner's 8 pm email: one more kind of row in the queue. Applied 2027-01-02.
-- Table rights do not change: RLS on, no policy, service_role only (20270102_owner_evening_notes.sql).
--
-- Go-live order: 1. this migration  2. deploy send-weekly-digest  3. deploy churn-survey
-- Rollback: redeploy the previous churn-survey (feedback is mailed one by one again); the wider check can stay.

alter table public.owner_evening_notes
  drop constraint owner_evening_notes_kind_check,
  add constraint owner_evening_notes_kind_check check (kind in ('support', 'payment', 'referral', 'survey'));
