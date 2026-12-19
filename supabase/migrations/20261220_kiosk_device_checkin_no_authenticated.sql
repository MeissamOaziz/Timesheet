-- Check-in is called by kiosk pages with the anon key only; signed-in (authenticated) callers never use it.
revoke execute on function public.kiosk_device_checkin(uuid, text, text, jsonb, text) from authenticated;
