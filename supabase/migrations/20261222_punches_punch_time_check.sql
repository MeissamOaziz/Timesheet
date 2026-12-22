-- punches.punch_time is text and every report page shows it. Since secure-db v86 (F1, 2026-12-21) every writer
-- stores HH:MM:SS (kiosk clock, session writes normalised, portal_punch and admin_watch_approve_missed use
-- to_char HH24:MI:SS). This CHECK makes the database refuse anything else, so markup can never be stored even
-- if a future code path forgets the shape check. Hour 24 and HH:MM are still accepted, as secure-db accepts them.
-- Checked before applying (2026-12-22): 7543 rows, 0 that fail this pattern.
alter table public.punches
  add constraint punches_punch_time_shape
  check (punch_time ~ '^([01][0-9]|2[0-4]):[0-5][0-9](:[0-5][0-9])?$');
