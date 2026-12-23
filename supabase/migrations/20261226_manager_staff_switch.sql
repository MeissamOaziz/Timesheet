-- "Managers can add or deactivate employees" (Settings > Managers and alerts > What managers can do).
-- On by default, which is how managers have always worked; nothing changes until an owner or co-admin switches it off.
-- Off: secure-db refuses a manager who creates an employee or switches one off or back on. They still see and edit the
-- employees at their own sites. Deleting an employee was never open to managers.
-- Managers cannot change this themselves: secure-db refuses every manager write to companies.
alter table public.companies
  add column if not exists managers_can_manage_staff boolean not null default true;
