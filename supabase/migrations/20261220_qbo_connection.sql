-- QuickBooks Online hours connection (v1: total hours per employee per day as TimeActivity).
-- Only the `qbo` edge function (service key) reads or writes these tables. No browser role has any privilege,
-- row level security is on with no policies, and secure-db does NOT list them (deny by default).
-- Secrets (refresh token, access token, QuickBooks company number) are stored encrypted by the function with
-- AES-256-GCM (key from the QBO_TOKEN_KEY secret, bound to the company id and the field name); the database never
-- sees them in clear. No function is created here.

-- One connection per company. Deleted on disconnect (keys gone), so a row means "connected or needs reconnecting".
create table public.qbo_connections (
  company_id          uuid primary key references public.companies(id) on delete cascade,
  admin_id            uuid not null references public.admins(id) on delete cascade,   -- the owner who connected
  environment         text not null check (environment in ('sandbox', 'production')),
  realm_enc           text not null,              -- encrypted QuickBooks company number
  realm_hash          text not null,              -- HMAC of the company number: "same QuickBooks company?" without decrypting
  refresh_enc         text,                       -- encrypted refresh token (null once Intuit refused it)
  access_enc          text,                       -- encrypted access token (60 min)
  access_expires_at   timestamptz,
  refresh_expires_at  timestamptz,
  status              text not null default 'active' check (status in ('active', 'reconnect')),
  refresh_lock_until  timestamptz,                -- one token refresh at a time per company
  send_lock_until     timestamptz,                -- one send at a time per company
  connected_at        timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- Sign-in states: random value given to Intuit, stored only as its sha-256, 10 minutes, single use,
-- tied to the owner and the company that started it.
create table public.qbo_oauth_states (
  state_hash  text primary key,
  admin_id    uuid not null references public.admins(id) on delete cascade,
  company_id  uuid not null references public.companies(id) on delete cascade,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);
create index qbo_oauth_states_admin_created on public.qbo_oauth_states (admin_id, created_at);

-- PunchClock employee -> QuickBooks employee, per QuickBooks company (realm_hash): one QuickBooks employee per
-- PunchClock employee and the reverse. A reconnect to another QuickBooks company starts with no matches.
create table public.qbo_employee_map (
  company_id       uuid not null references public.companies(id) on delete cascade,
  emp_id           uuid not null references public.employees(id) on delete cascade,
  qbo_employee_id  text not null check (qbo_employee_id ~ '^[0-9]{1,20}$'),
  realm_hash       text not null,
  updated_at       timestamptz not null default now(),
  primary key (company_id, realm_hash, emp_id),
  unique (company_id, realm_hash, qbo_employee_id)
);

-- One row per company, employee and day: what was sent and the QuickBooks entry it became. Sending again
-- updates that entry, never adds a second one. `request_id` is also given to Intuit (requestid) so a retried
-- create returns the first one instead of a duplicate. While a create waits for its answer, the exact content
-- sent with that request id is kept in pending_minutes / pending_qbo_employee_id, so a retry replays the same
-- content (never new hours under an old id) and then corrects it with an update.
create table public.qbo_time_sends (
  id                    bigint generated always as identity primary key,
  company_id            uuid not null references public.companies(id) on delete cascade,
  emp_id                uuid not null references public.employees(id) on delete cascade,
  work_date             date not null,
  realm_hash            text not null,
  minutes               integer not null default 0 check (minutes between 0 and 1440),
  qbo_employee_id       text not null,
  qbo_time_activity_id  text check (qbo_time_activity_id ~ '^[0-9]{1,20}$'),
  status                text not null check (status in ('pending', 'sent', 'failed')),
  request_id            text not null check (length(request_id) between 1 and 50),
  pending_minutes       integer check (pending_minutes between 0 and 1440),
  pending_qbo_employee_id text check (pending_qbo_employee_id ~ '^[0-9]{1,20}$'),
  error_code            text,
  batch_id              bigint,
  sent_at               timestamptz,
  updated_at            timestamptz not null default now(),
  unique (company_id, realm_hash, emp_id, work_date)
);

-- The send log: one row per Send, counts only (no names, no hours).
create table public.qbo_send_batches (
  id            bigint generated always as identity primary key,
  company_id    uuid not null references public.companies(id) on delete cascade,
  admin_id      uuid not null references public.admins(id) on delete cascade,
  period_start  date not null,
  period_end    date not null,
  created       integer not null default 0,
  updated       integer not null default 0,
  unchanged     integer not null default 0,
  held          integer not null default 0,
  failed        integer not null default 0,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz
);
create index qbo_send_batches_company_created on public.qbo_send_batches (company_id, created_at);

alter table public.qbo_connections   enable row level security;
alter table public.qbo_oauth_states  enable row level security;
alter table public.qbo_employee_map  enable row level security;
alter table public.qbo_time_sends    enable row level security;
alter table public.qbo_send_batches  enable row level security;

revoke all on public.qbo_connections, public.qbo_oauth_states, public.qbo_employee_map,
              public.qbo_time_sends, public.qbo_send_batches from public, anon, authenticated;
grant select, insert, update, delete on public.qbo_connections, public.qbo_oauth_states, public.qbo_employee_map,
              public.qbo_time_sends, public.qbo_send_batches to service_role;
grant usage, select on sequence public.qbo_time_sends_id_seq, public.qbo_send_batches_id_seq to service_role;
