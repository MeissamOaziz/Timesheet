-- Private notices: a message in the What's New panel for one account only.
-- A separate table on purpose: `announcements` is readable by anyone, signed in or not, so nothing meant for one
-- customer may ever be stored there. secure-db adds these rows to the feed of the account's own admins (never managers,
-- terminals or visitors). The table is not in secure-db's allowlist, so no request can read or write it directly.
create table public.account_notices (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references public.admins(id) on delete cascade,
  title text not null check (length(title) between 1 and 200),
  body text not null check (length(body) between 1 and 5000),
  created_at timestamptz not null default now()
);
create index account_notices_admin_idx on public.account_notices (admin_id, created_at desc);
alter table public.account_notices enable row level security;
revoke all on public.account_notices from public, anon, authenticated;
grant select, insert, update, delete on public.account_notices to service_role;
