-- QuickBooks hours: the owner's edits to a day's hours before sending (e.g. Oaziz pays 10:00 a day, never the real 10:15).
-- One row per company, employee and day. `minutes` is what is sent instead of the punched hours; `actual_minutes` is
-- what the punches said when the edit was saved: if the punches change later, the day is held for review instead of
-- sending a number that was decided on other punches. `admin_id` is who saved it (the owner; only the qbo function
-- writes here). Deleting the row (Undo) sends the punched hours again.
-- Browser roles get nothing: only the qbo edge function (service role) reads or writes it.

create table public.qbo_hour_edits (
  company_id      uuid not null references public.companies(id) on delete cascade,
  emp_id          uuid not null references public.employees(id) on delete cascade,
  work_date       date not null,
  minutes         integer not null check (minutes between 0 and 1440),
  actual_minutes  integer not null check (actual_minutes between 0 and 1440),
  admin_id        uuid not null references public.admins(id) on delete cascade,
  updated_at      timestamptz not null default now(),
  primary key (company_id, emp_id, work_date)
);

alter table public.qbo_hour_edits enable row level security;
revoke all on public.qbo_hour_edits from public, anon, authenticated;
grant select, insert, update, delete on public.qbo_hour_edits to service_role;
