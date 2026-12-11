-- Strict geofence: the GPS accuracy a phone claims counts for at most 150 m.
--
-- Before: at a strict site a LIVE phone/portal punch outside the radius was refused (too_far) only when
-- distance - accuracy > radius. The accuracy is whatever the client sends (p_accuracy_m) and had no upper bound, so a
-- request with p_accuracy_m = 100000000 was accepted from anywhere, flagged only low_accuracy. Honest phones can do
-- the same by accident: a coarse network fix reports 2 to 20 km, which let a clock-in from home through.
--
-- Now: distance - least(accuracy, 150) > radius is refused. A fuzzy fix still gets up to 150 m of grace beyond the
-- radius (flagged low_accuracy, as today); further than radius + 150 m is too_far whatever accuracy is claimed.
-- NaN and Infinity count as 150 (least() treats NaN as the largest value); negative stays 0 (unchanged).
-- Strict-site data, last 60 days: worst accuracy 97 m, no punch outside the radius, so no real punch changes outcome.
--
-- Unchanged: lenient sites, sites without geolocation, late (offline) syncs (still kept, flagged outside_geofence),
-- location_required, the stored geo_accuracy_m (still the raw value the phone sent), the answer shape and error codes.
--
-- Not closed by this (and not closable server-side): a modified client can send made-up coordinates. This removes
-- the one-field bypass and the accidental coarse-fix case.
--
-- Replaces one exact line in the stored definition, like 20261113. Accepts either live state: the current one
-- (20261104 + 20261113) or the one after 20261213_refused_punch_request.sql, which changes another line. NOTE:
-- 20261213 itself checks for the current hash, so apply 20261213 FIRST, then this one; if this one goes first,
-- 20261213 will refuse to run (safely) and its hash check must be widened.
-- CREATE OR REPLACE keeps the grants (anon + service_role only).

do $mig$
declare
  v_proc regprocedure := 'public.portal_punch(text,text,uuid,date,text,timestamptz,double precision,double precision,double precision,uuid,uuid,bigint,text,bigint,text,text)'::regprocedure;
  v_def text;
  v_src_old text;
  v_old_txt text := '    if v_distance - v_acc > v_geo_radius_m then';
  v_new_txt text := '    if v_distance - least(v_acc, 150) > v_geo_radius_m then  -- claimed accuracy counts for at most 150 m (20261214)';
begin
  v_src_old := (select replace(prosrc, E'\r', '') from pg_proc where oid = v_proc);
  if md5(v_src_old) not in ('b7d7933c9f479372f1c44052b6fc4846',   -- 20261104 + 20261113 (live on 2026-12-11)
                            '536ff89dbe5e0424d7150b981c06c3c2') then -- the same + 20261213_refused_punch_request
    raise exception 'portal_punch is not an expected version; rewrite this migration against the current definition';
  end if;
  v_def := pg_get_functiondef(v_proc);
  if (length(v_def) - length(replace(v_def, v_old_txt, ''))) / length(v_old_txt) <> 1 then
    raise exception 'expected the strict distance condition exactly once';
  end if;
  execute replace(v_def, v_old_txt, v_new_txt);
  if (select md5(replace(prosrc, E'\r', '')) from pg_proc where oid = v_proc) <> md5(replace(v_src_old, v_old_txt, v_new_txt)) then
    raise exception 'portal_punch after the change is not the expected definition';
  end if;
  if has_function_privilege('authenticated', v_proc, 'execute') or not has_function_privilege('anon', v_proc, 'execute') then
    raise exception 'portal_punch grants changed';
  end if;
end
$mig$;
