-- Deleting a punch that came from an approved missed-punch request was refused by the database (23503), and with it
-- deleting the employee, the site or the company. Now the punch goes and the request simply loses its link.
-- Requests of a deleted employee are still removed with them (emp_id cascades).
set local lock_timeout = '3s';
alter table public.missed_punch_requests
  drop constraint missed_punch_requests_punch_id_fkey,
  add constraint missed_punch_requests_punch_id_fkey
    foreign key (punch_id) references public.punches(id) on delete set null;
-- The database looks up the request for every punch it deletes.
create index if not exists missed_punch_requests_punch_idx
  on public.missed_punch_requests (punch_id) where punch_id is not null;
