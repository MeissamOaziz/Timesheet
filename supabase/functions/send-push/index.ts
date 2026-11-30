// send-push — Supabase Edge Function
// Sends Expo push notifications to one or more employees' registered devices (employee_ids) and/or
// to admins' devices (admin_ids: owners, co-admins, managers, registered by the admin app).
// Mode punch_event {punch_id} (2026-11-28, admin watch): called by the punches_follow_push trigger; the recipients and
// the text are worked out here from the database (see punchEvent), never taken from the request.
// Zero-infra choice matching "I have Expo Go": Expo's own hosted push API, no Firebase/APNs
// integration needed. Same shape as the email functions (punch-alerts, send-weekly-digest) —
// this is push's equivalent of Resend.
// JWT verification: OFF — called server-to-server from other edge functions (service role),
// never directly by a client. The gate is in code: the bearer must be the service-role key or
// the cron secret (see isAuthorised below), or for mode punch_event only the trigger's punch_push_secret; anything else
// gets 401 before any work.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// ---- Caller authorisation (server-to-server only) --------------------------------------------
// verify_jwt is OFF on this function, so the gate is here: the Authorization bearer must equal the
// service-role key or the `cron_secret` row of internal_secrets (what pg_cron sends). Compared in
// constant time; the secret is loaded once per isolate. Anything else gets 401 before any work.
const _enc = new TextEncoder();
function safeEq(a: string, b: string): boolean {
  const x = _enc.encode(a), y = _enc.encode(b);
  let r = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) r |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return r === 0;
}
let _cronSecret = '';
async function loadCronSecret(): Promise<string> {
  if (_cronSecret) return _cronSecret;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/internal_secrets?key=eq.cron_secret&select=value`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    if (r.ok) {
      const rows = await r.json();
      const v = rows?.[0]?.value;
      if (typeof v === 'string' && v.length >= 32) _cronSecret = v;
    }
  } catch (_e) { /* fail closed */ }
  return _cronSecret;
}
// The punches trigger's own secret (internal_secrets 'punch_push_secret', 2026-11-28). It travels through pg_net's queue,
// so it is worth less than the cron secret: it is accepted for mode punch_event and nothing else.
let _punchSecret = '';
let _punchSecretMissAt = 0;   // a missing row is remembered for 60 s, so unauthorised requests do not each cost a read
async function loadPunchSecret(): Promise<string> {
  if (_punchSecret) return _punchSecret;
  if (Date.now() - _punchSecretMissAt < 60_000) return '';
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/internal_secrets?key=eq.punch_push_secret&select=value`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    if (r.ok) {
      const rows = await r.json();
      const v = rows?.[0]?.value;
      if (typeof v === 'string' && v.length >= 32) _punchSecret = v;
    }
  } catch (_e) { /* fail closed */ }
  if (!_punchSecret) _punchSecretMissAt = Date.now();
  return _punchSecret;
}
// 'full' = service key or cron secret (everything, as before); 'punch' = the trigger's secret (punch_event only).
async function isAuthorised(req: Request): Promise<'full' | 'punch' | null> {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const tok = m[1];
  if (SERVICE_KEY && safeEq(tok, SERVICE_KEY)) return 'full';
  const cs = await loadCronSecret();
  if (cs !== '' && safeEq(tok, cs)) return 'full';
  const ps = await loadPunchSecret();
  return ps !== '' && safeEq(tok, ps) ? 'punch' : null;
}
function unauthorizedResponse(cors: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...cors, 'Content-Type': 'application/json' } });
}
// ----------------------------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IDS = 200;

interface PushRequest {
  employee_ids?: string[];
  admin_ids?: string[];   // owners / co-admins / managers: tokens live in admin_push_tokens
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

function rest(path: string, init?: RequestInit) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
}

// Expo asks for batches no larger than 100 messages per request.
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Every registered device of these admins (admin app), one entry per device.
async function adminTokens(adminIds: string[]): Promise<string[]> {
  const tokens: string[] = [];
  // Up to MAX_IDS admins x 10 devices can exceed PostgREST's 1000-row cap, so order and page.
  for (let offset = 0; offset < 5000; offset += 1000) {
    const res = await rest(`admin_push_tokens?admin_id=in.(${adminIds.join(',')})&select=token&order=token.asc&limit=1000&offset=${offset}`);
    if (!res.ok) break;
    const rows: Array<{ token: string }> = await res.json();
    tokens.push(...rows.map((r) => r.token));
    if (rows.length < 1000) break;
  }
  return tokens;
}

// ---- Punch events (admin watch, 2026-11-28) -----------------------------------------------------
// The punches_follow_push trigger sends ONLY {mode:'punch_event', punch_id} (with its own punch_push_secret) when someone follows
// that employee. Everything else is read again here: the punch, its followers, and for each follower whether they may
// still see it right now. Dropped: an admin who is not active (or past an end date), the super admin, anyone outside the
// account that owns the punch's company, a manager not assigned to the punch's site (else the employee's site), and
// everyone when the account is under Growth. Each admin gets at most 60 an hour. Lock-screen text is the employee's
// name, IN/OUT, site and time, control characters removed and trimmed; English or French by the admin's language.
// An old punch (an approved missed punch from last week, a late sync) is not announced as if it had just happened.
const PUNCH_PUSH_PER_ADMIN_HOUR = 60;
const PUNCH_PUSH_MAX_AGE_MS = 6 * 3600 * 1000;
const PUNCH_PUSH_MAX_AHEAD_MS = 5 * 60 * 1000;   // a punch dated in the future (clock skew, a typed date) is not announced
const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
async function restRows(path: string): Promise<any[] | null> {
  try {
    const r = await rest(path);
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return Array.isArray(j) ? j : null;
  } catch { return null; }
}
// Plain text for a lock screen: no control, bidi or zero-width characters, one line, at most `max` characters.
function pushText(s: unknown, max = 60): string {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
const PLAIN_ID = /^[A-Za-z0-9_-]{1,200}$/;

async function punchEvent(punchId: unknown): Promise<Response> {
  if (typeof punchId !== 'string' || !UUID_RE.test(punchId)) return json({ ok: false, error: 'valid punch_id is required' }, 400);
  const p = (await restRows(`punches?id=eq.${punchId}&select=id,emp_id,emp_name,company_id,site_id,site_name,type,punch_time,punched_at&limit=1`))?.[0];
  if (!p || !PLAIN_ID.test(String(p.emp_id ?? '')) || !PLAIN_ID.test(String(p.company_id ?? ''))) return json({ ok: true, sent: 0 });
  if (p.type !== 'IN' && p.type !== 'OUT') return json({ ok: true, sent: 0 });
  const at = p.punched_at ? Date.parse(p.punched_at) : NaN;
  if (!Number.isFinite(at) || Date.now() - at > PUNCH_PUSH_MAX_AGE_MS || at - Date.now() > PUNCH_PUSH_MAX_AHEAD_MS) {
    return json({ ok: true, sent: 0, note: 'not a recent punch' });
  }

  const follows = (await restRows(`admin_punch_follows?employee_id=eq.${p.emp_id}&select=admin_id&order=admin_id.asc&limit=1000`)) || [];
  const followerIds = [...new Set(follows.map((f) => f.admin_id).filter((a) => typeof a === 'string' && UUID_RE.test(a)))];
  if (!followerIds.length) return json({ ok: true, sent: 0 });

  const emp = (await restRows(`employees?id=eq.${p.emp_id}&select=name,site_id,company_id&limit=1`))?.[0];
  const company = (await restRows(`companies?id=eq.${p.company_id}&select=admin_id&limit=1`))?.[0];
  if (!emp || emp.company_id !== p.company_id || !company || !PLAIN_ID.test(String(company.admin_id ?? ''))) return json({ ok: true, sent: 0 });
  const ownerId = company.admin_id as string;
  const current = (a: any) => !!a && a.status === 'active' && (!a.expires_at || Date.parse(a.expires_at) > Date.now());
  const owner = (await restRows(`admins?id=eq.${ownerId}&select=id,role,status,expires_at,parent_admin_id&limit=1`))?.[0];
  if (!current(owner) || owner.role !== 'admin' || owner.parent_admin_id) return json({ ok: true, sent: 0 });
  // Punch notifications are Growth and up (admin_plan_rank: 2 growth, 3 business, 4 unlimited). One account, one plan.
  const rankRes = await rest('rpc/admin_plan_rank', { method: 'POST', body: JSON.stringify({ p_admin: ownerId }) });
  const rank = rankRes.ok ? await rankRes.json().catch(() => null) : null;
  if (typeof rank !== 'number' || rank < 2) return json({ ok: true, sent: 0 });

  const siteId = PLAIN_ID.test(String(p.site_id ?? '')) ? p.site_id as string : PLAIN_ID.test(String(emp.site_id ?? '')) ? emp.site_id as string : null;
  const people = (await restRows(`admins?id=in.(${followerIds.join(',')})&select=id,role,status,expires_at,parent_admin_id,lang&limit=${followerIds.length}`)) || [];
  let eligible = people.filter((a) => current(a) && (a.role === 'admin' || a.role === 'manager') && (a.id === ownerId || a.parent_admin_id === ownerId));
  const managers = eligible.filter((a) => a.role === 'manager').map((a) => a.id as string);
  if (managers.length) {
    const assigned = siteId
      ? new Set(((await restRows(`manager_sites?manager_id=in.(${managers.join(',')})&site_id=eq.${siteId}&select=manager_id&limit=${managers.length}`)) || []).map((m) => m.manager_id))
      : new Set();
    eligible = eligible.filter((a) => a.role !== 'manager' || assigned.has(a.id));
  }
  if (!eligible.length) return json({ ok: true, sent: 0 });
  // At most 60 an hour per admin (PUNCH_PUSH_PER_ADMIN_HOUR, enforced in admin_punch_push_claim): the database writes one
  // audit row per admin FIRST, under a per-admin lock, then answers which admins are still at or under the cap.
  const claimRes = await rest('rpc/admin_punch_push_claim', {
    method: 'POST', body: JSON.stringify({ p_admin_ids: eligible.map((a) => a.id), p_punch: punchId }),
  }).catch(() => null);
  const claimed = claimRes && claimRes.ok ? await claimRes.json().catch(() => null) : null;
  if (!Array.isArray(claimed)) return json({ ok: false, error: 'Could not check the notification limit' }, 503);
  const allowed = new Set(claimed.map((x: unknown) => (x && typeof x === 'object' ? (x as Record<string, unknown>).admin_punch_push_claim : x))
    .filter((x): x is string => typeof x === 'string'));
  eligible = eligible.filter((a) => allowed.has(a.id));
  if (!eligible.length) return json({ ok: true, sent: 0 });

  let siteName = '';
  if (siteId) {
    const s = (await restRows(`sites?id=eq.${siteId}&select=name,company_id&limit=1`))?.[0];
    siteName = s && s.company_id === p.company_id ? pushText(s.name, 40) : '';
  }
  if (!siteName) siteName = pushText(p.site_name, 40);
  const hm = /^(\d{2}):(\d{2})/.exec(String(p.punch_time ?? ''));
  const time = hm ? `${hm[1]}:${hm[2]}` : '';
  const title = pushText(emp.name || p.emp_name, 60) || 'PunchClock Crew';
  const line = (fr: boolean) => [p.type === 'IN' ? (fr ? 'Arrivée' : 'Clocked in') : (fr ? 'Sortie' : 'Clocked out'), siteName, time]
    .filter(Boolean).join(' · ');

  let sent = 0, failed = 0;
  for (const fr of [false, true]) {
    const group = eligible.filter((a) => (String(a.lang ?? '').toLowerCase().startsWith('fr')) === fr).map((a) => a.id as string);
    if (!group.length) continue;
    const tokens = [...new Set(await adminTokens(group))];
    if (tokens.length) {
      const r = await sendToTokens(tokens, title, line(fr), { type: 'punch', v: 1 });
      sent += r.sent; failed += r.errors.length;
    }
  }
  return json({ ok: true, sent, failed });
}

async function sendToTokens(tokens: string[], title: string, body: string, data?: Record<string, unknown>) {
  let sent = 0;
  const errors: string[] = [];
  for (const batch of chunk(tokens, 100)) {
    const messages = batch.map((to) => ({ to, title, body, data: data ?? {}, sound: 'default' }));
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Encoding': 'gzip, deflate' },
        body: JSON.stringify(messages),
      });
      if (!res.ok) { errors.push(`Expo ${res.status}: ${await res.text()}`); continue; }
      sent += batch.length;
      // Not polling per-message receipts (DeviceNotRegistered cleanup, delivery confirmation) —
      // a reasonable v1 gap, not a correctness issue: a stale/invalid token just silently fails
      // to deliver, the same fate an email to a dead address has today.
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return { sent, errors };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const auth = await isAuthorised(req);
  if (!auth) return unauthorizedResponse(CORS);

  let body: Partial<PushRequest> & { action?: string };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid request body' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }
  // The trigger's secret runs punch_event and nothing else (no probe, no test, no free-form push): a hard branch, so no
  // later branch can be reached with it whatever else the body carries.
  if (auth === 'punch') {
    const b = body as { mode?: unknown; action?: unknown; punch_id?: unknown };
    if (b.mode !== 'punch_event' || b.action !== undefined) return unauthorizedResponse(CORS);
    try {
      return await punchEvent(b.punch_id);
    } catch (e) {
      console.error('send-push punch_event error:', (e as Error).message);
      return new Response(JSON.stringify({ ok: false, error: 'Internal error' }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
  }

  // Harmless probe so a deployment can be verified without contacting Expo or any device.
  if (body.action === 'auth_probe') {
    return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  if (body.action === 'test') {
    // Smoke test: exercises the Expo call shape without needing a real registered device —
    // Expo's own API rejects the token format harmlessly, which is enough to confirm the
    // function is reachable and talks to Expo correctly.
    const result = await sendToTokens(['ExponentPushToken[test-000000000000000000]'], 'Test', 'send-push smoke test');
    return new Response(JSON.stringify({ ok: true, test: true, sent: result.sent, failed: result.errors.length }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  // A punch by an employee someone follows (admin watch). Only the punch id is taken from the request.
  if ((body as { mode?: unknown }).mode === 'punch_event') {
    try {
      return await punchEvent((body as { punch_id?: unknown }).punch_id);
    } catch (e) {
      console.error('send-push punch_event error:', (e as Error).message);
      return new Response(JSON.stringify({ ok: false, error: 'Internal error' }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
  }

  // Every id is interpolated into a PostgREST in.(...) list, so only well-formed UUIDs get through.
  const employeeIds = Array.isArray(body.employee_ids)
    ? body.employee_ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)).slice(0, MAX_IDS)
    : [];
  // Admin recipients (admin app): same UUID filtering and cap, tokens from admin_push_tokens.
  const adminIds = Array.isArray(body.admin_ids)
    ? body.admin_ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)).slice(0, MAX_IDS)
    : [];
  const title = typeof body.title === 'string' ? body.title : '';
  const msg = typeof body.body === 'string' ? body.body : '';
  if ((!employeeIds.length && !adminIds.length) || !title || !msg) {
    return new Response(JSON.stringify({ ok: false, error: 'valid employee_ids or admin_ids, title and body are required' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  try {
    let tokens: string[] = [];
    if (employeeIds.length) {
      const res = await rest(`employee_push_tokens?employee_id=in.(${employeeIds.join(',')})&select=token`);
      const rows: Array<{ token: string }> = res.ok ? await res.json() : [];
      tokens = rows.map((r) => r.token);
    }
    if (adminIds.length) {
      tokens.push(...(await adminTokens(adminIds)));
      tokens = [...new Set(tokens)]; // one message per device even if a token were ever in both tables
    }
    if (!tokens.length) {
      return new Response(JSON.stringify({ ok: true, sent: 0, note: adminIds.length ? 'no registered devices for these recipients' : 'no registered devices for these employees' }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
    const result = await sendToTokens(tokens, title, msg, body.data);
    return new Response(JSON.stringify({ ok: true, sent: result.sent, failed: result.errors.length }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  } catch (e) {
    console.error('send-push error:', (e as Error).message);
    return new Response(JSON.stringify({ ok: false, error: 'Internal error' }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }
});
