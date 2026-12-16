-- What managers may do with punches, chosen by the owner or a co-admin (Settings > Managers).
-- All three are on by default, which is how managers have always worked; nothing changes until an owner switches one off.
--   managers_can_clock        the Clock In/Out page from a manager's own sign-in (website and admin app).
--                             Tablets set up with the kiosk link or the admin app's kiosk mode are not a manager's
--                             sign-in and keep working.
--   managers_can_add_punches  + Add Punch, and approving a missed punch request (which adds a punch)
--   managers_can_edit_punches editing, moving or deleting punches
-- secure-db refuses a manager's punch write that the company has switched off; the apps only hide the buttons.
-- Managers cannot change these: secure-db refuses every manager write to companies.
alter table public.companies
  add column if not exists managers_can_clock boolean not null default true,
  add column if not exists managers_can_add_punches boolean not null default true,
  add column if not exists managers_can_edit_punches boolean not null default true;
