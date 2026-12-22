// qbo — Supabase Edge Function: PunchClock Crew -> QuickBooks Online hours (v1).
//
// What it does, for the OWNER of an account only:
//   status          is this company connected, may this owner use it
//   connect_start   a QuickBooks sign-in address with a fresh single-use state
//   connect_finish  Intuit sent the owner back to www.punchclock.ca/app/qbo/ with a code: swap it for keys
//   employees       QuickBooks employees, PunchClock employees and the current matches
//   map_set         save matches (PunchClock employee -> QuickBooks employee)
//   preview         paid hours per employee per day for a period, and what Send would do with each day
//   hours_set       save or undo the owner's own hours for some days (e.g. 10:00 instead of the punched 10:15)
//   send            create / update / delete one QuickBooks TimeActivity per employee per day (total hours only)
//   disconnect      revoke the keys at Intuit and delete them here
//
// Security model (see also the migration 20261220_qbo_connection.sql):
//   - Identity comes from the admin session token (same lookup as secure-db), never from an id in the request.
//     Only the account owner (no co-admin, manager, pending invitation or super admin), on a company they own,
//     on an entitled plan, and while QBO_PILOT_ADMINS is set only the owners it lists.
//   - Hours come from send-period-summary (action day_totals): the same rule as the payroll summary. The page never
//     sends hours, names or QuickBooks ids that are trusted: every QuickBooks employee id is checked against the
//     live QuickBooks list, every PunchClock employee id against the company.
//   - QuickBooks keys and company number are encrypted with AES-256-GCM (QBO_TOKEN_KEY), bound to the company id
//     and the field, and never returned, logged or put in a URL. One token refresh at a time per company.
//   - The sign-in state is 32 random bytes, stored as sha-256, 10 minutes, single use, tied to the owner and company.
//   - Edited hours (qbo_hour_edits): the page sends only employee, day and minutes (0 to 24 h); the server checks the
//     employee is this company's, the day is in the period and has punched hours, and keeps the punched minutes beside
//     the edit. Punches changed since the edit: the day is held ('review') until the owner saves or undoes it again.
//   - Send: the page must echo the preview's fingerprint (hours changed since = refused), one send at a time per
//     company, a capped number per hour, one entry per employee and day (unique row + Intuit requestid).
//   - The audit log gets the event and counts only: no names, hours or QuickBooks ids.
// JWT verification: OFF at the gateway (deploy with --no-verify-jwt), the session token below is the check.

const g = globalThis as any;
const env = (k: string): string => (g.Deno ? g.Deno.env.get(k) : g.process?.env?.[k]) || '';

const CORS = {
  'Access-Control-Allow-Origin': 'https://www.punchclock.ca',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
};

const TOKEN_RE = /^[A-Za-z0-9_-]{1,200}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const QBO_ID_RE = /^[0-9]{1,20}$/;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_RE = /^[A-Za-z0-9._~-]{10,512}$/;

// Plan rank from admin_plan_rank (0 free, 1 starter, 2 growth, 3 business, 4 unlimited). Growth and up
// (decided by Meissam 2026-12-19). Pricing page, help and playbook must say the same at launch.
export const QBO_MIN_RANK = 2;
const MAX_PERIOD_DAYS = 31;
const STATES_PER_OWNER_HOUR = 10;
const SENDS_PER_COMPANY_HOUR = 20;
const READS_PER_OWNER_HOUR = 200;
const MAX_ROWS_PER_SEND = 100;
const MAPS_PER_OWNER_HOUR = 60;
const SEND_TRIES_PER_OWNER_HOUR = 60;
const HOUR_EDITS_PER_OWNER_HOUR = 120;
const MAX_EDITS_PER_CALL = 500;
const SEND_WORKERS = 4;                    // entries sent at the same time (Intuit allows 10 concurrent per company)
const SEND_BUDGET_MS = 90 * 1000;          // stop and say "more" well before the edge function's own limit
const STATE_TTL_MS = 10 * 60 * 1000;
const SEND_LOCK_MS = 5 * 60 * 1000;
const REFRESH_LOCK_MS = 30 * 1000;
const MINOR_VERSION = '75';

const AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const REVOKE_URL = 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';
const API_BASE: Record<string, string> = {
  sandbox: 'https://sandbox-quickbooks.api.intuit.com',
  production: 'https://quickbooks.api.intuit.com',
};

// ── small helpers ──────────────────────────────────────────────────────────────────────────────────────────────
const te = new TextEncoder();
const td = new TextDecoder();
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}
// Errors carry a short code the page translates; never a message from Intuit or the database.
const no = (code: string, status: number) => json({ ok: false, error: code }, status);
class QboError extends Error { code: string; status: number; constructor(code: string, status = 502) { super(code); this.code = code; this.status = status; } }

function b64u(bytes: Uint8Array): string {
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i); return out;
}
async function sha256hex(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s)));
  return [...h].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString();

// ── encryption of what Intuit gives us ─────────────────────────────────────────────────────────────────────────
function tokenSecret(): string {
  const k = env('QBO_TOKEN_KEY');
  if (k.length < 16) throw new QboError('not_configured', 503);
  return k;
}
async function aesKey(): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', te.encode('pc-qbo-aes-v1:' + tokenSecret()));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
// The company id and the field name are bound in as additional data: a value copied to another company's row,
// or from the refresh column to the access column, does not decrypt.
export async function seal(plain: string, companyId: string, field: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(companyId + '|' + field) }, await aesKey(), te.encode(plain)));
  return 'v1.' + b64u(iv) + '.' + b64u(ct);
}
export async function unseal(sealed: unknown, companyId: string, field: string): Promise<string | null> {
  if (typeof sealed !== 'string') return null;
  const m = /^v1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{20,8000})$/.exec(sealed);
  if (!m) return null;
  const key = await aesKey();   // outside the try: a missing key is "not configured", not "reconnect"
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(m[1]), additionalData: te.encode(companyId + '|' + field) }, key, unb64u(m[2]));
    return td.decode(pt);
  } catch { return null; }
}
// Keyed with QBO_REALM_KEY, NOT the token key: rotating the token key must not change which QuickBooks company a
// sent day belongs to, or every sent day would look new and be sent twice. Never rotate QBO_REALM_KEY.
function realmSecret(): string {
  const k = env('QBO_REALM_KEY');
  if (k.length < 16) throw new QboError('not_configured', 503);
  return k;
}
async function realmHash(realm: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', te.encode('pc-qbo-realm-v1:' + realmSecret()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, te.encode(realm)));
  return [...sig].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ── database (service key, PostgREST) ──────────────────────────────────────────────────────────────────────────
function dbHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const k = env('SUPABASE_SERVICE_ROLE_KEY');
  return { apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', ...extra };
}
// null = the database did not answer; the caller answers 503 rather than guessing.
async function db(method: string, path: string, body?: unknown, prefer?: string): Promise<any[] | null> {
  const base = env('SUPABASE_URL');
  if (!base || !env('SUPABASE_SERVICE_ROLE_KEY')) return null;
  try {
    const r = await fetch(`${base}/rest/v1/${path}`, {
      method, headers: dbHeaders(prefer ? { Prefer: prefer } : {}), body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) return null;
    const t = await r.text();
    if (!t) return [];
    const j = JSON.parse(t);
    return Array.isArray(j) ? j : [j];
  } catch { return null; }
}
async function rpc(name: string, args: unknown): Promise<unknown> {
  const base = env('SUPABASE_URL');
  try {
    const r = await fetch(`${base}/rest/v1/rpc/${name}`, { method: 'POST', headers: dbHeaders(), body: JSON.stringify(args), signal: AbortSignal.timeout(15000) });
    return r.ok ? await r.json() : undefined;
  } catch { return undefined; }
}
function must<T>(v: T | null): T { if (v === null) throw new QboError('unavailable', 503); return v; }
async function audit(adminId: string, event: string, detail = ''): Promise<void> {
  await db('POST', 'audit_log', { admin_id: adminId, event, table_name: 'qbo', filter: detail.slice(0, 200) || null }, 'return=minimal');
}
async function countSince(path: string, limit: number): Promise<number> {
  return must(await db('GET', `${path}&select=id&limit=${limit + 1}`)).length;
}
// Every row of a read, in pages: PostgREST returns at most 1000 rows per request without saying so.
// The path must carry its own order (a stable one, ending in a unique column).
async function dbAll(path: string): Promise<any[]> {
  const PAGE = 1000, out: any[] = [];
  for (let offset = 0; offset < 100000; offset += PAGE) {
    const rows = must(await db('GET', `${path}&limit=${PAGE}&offset=${offset}`));
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}
// Per-owner cap for an action: the attempt is written FIRST, then counted, so a parallel burst cannot slip through.
async function overLimit(ownerId: string, event: string, cap: number): Promise<boolean> {
  await audit(ownerId, event);
  const since = new Date(Date.now() - 3600000).toISOString();
  return (await countSince(`audit_log?admin_id=eq.${ownerId}&event=eq.${event}&at=gte.${encodeURIComponent(since)}`, cap)) > cap;
}

// ── who is calling ─────────────────────────────────────────────────────────────────────────────────────────────
interface Owner { id: string }
interface Company { id: string; name: string }
async function resolveOwner(token: unknown): Promise<Owner | 'denied' | 'not_owner'> {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return 'denied';
  const s = (await rpc('_admin_session_lookup', { p_token: token })) as any;
  const row = Array.isArray(s) ? s[0] : undefined;
  if (!row || typeof row.admin_id !== 'string' || !UUID_RE.test(row.admin_id) || !(new Date(row.expires_at).getTime() > Date.now())) return 'denied';
  const a = (await db('GET', `admins?id=eq.${row.admin_id}&select=id,parent_admin_id,role,status,expires_at&limit=1`))?.[0];
  if (!a) return 'denied';
  if (a.status !== 'active' || (a.expires_at && !(new Date(a.expires_at).getTime() > Date.now()))) return 'denied';
  // The account owner only: a co-admin or manager has a parent, the super admin spans every customer.
  if (a.parent_admin_id || a.role !== 'admin') return 'not_owner';
  // The account requires a second sign-in step and this owner has none yet: refused, and "cannot tell" is refused too.
  const mfa = await rpc('_admin_mfa_state', { p_admin: a.id });
  if (mfa !== 'enrolled' && mfa !== 'none') return 'denied';
  return { id: a.id };
}
// Closed by default: only the owners listed in QBO_PILOT_ADMINS, until QBO_OPEN_TO_ALL is set to 1 for the launch.
function pilotAllows(ownerId: string): boolean {
  if (env('QBO_OPEN_TO_ALL') === '1') return true;
  return env('QBO_PILOT_ADMINS').split(',').map((x) => x.trim()).filter(Boolean).includes(ownerId);
}
async function planAllows(ownerId: string): Promise<boolean> {
  const rank = await rpc('admin_plan_rank', { p_admin: ownerId });
  return typeof rank === 'number' && rank >= QBO_MIN_RANK;
}
async function ownedCompany(ownerId: string, companyId: unknown): Promise<Company | null> {
  if (typeof companyId !== 'string' || !UUID_RE.test(companyId)) return null;
  const c = must(await db('GET', `companies?id=eq.${companyId}&admin_id=eq.${ownerId}&select=id,name&limit=1`))[0];
  return c ? { id: c.id, name: String(c.name || '') } : null;
}

// ── Intuit ─────────────────────────────────────────────────────────────────────────────────────────────────────
function environment(): 'sandbox' | 'production' {
  const e = env('QBO_ENVIRONMENT');
  if (e !== 'sandbox' && e !== 'production') throw new QboError('not_configured', 503);
  return e;
}
function redirectUri(): string {
  const r = env('QBO_REDIRECT_URI');
  if (!/^https:\/\/www\.punchclock\.ca\/[A-Za-z0-9/_-]*$/.test(r)) throw new QboError('not_configured', 503);
  return r;
}
function basicAuth(): string {
  const id = env('QBO_CLIENT_ID'), secret = env('QBO_CLIENT_SECRET');
  if (!id || !secret) throw new QboError('not_configured', 503);
  return 'Basic ' + btoa(`${id}:${secret}`);
}
interface Tokens { access: string; refresh: string; accessExp: string; refreshExp: string }
async function tokenCall(form: Record<string, string>): Promise<Tokens | 'invalid_grant'> {
  let r: Response;
  try {
    r = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: basicAuth(), Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(20000),
    });
  } catch { throw new QboError('qbo_unavailable'); }
  const j: any = await r.json().catch(() => null);
  if (!r.ok) {
    if (r.status === 400 && j && j.error === 'invalid_grant') return 'invalid_grant';
    if (r.status === 401) throw new QboError('qbo_client_rejected');
    throw new QboError('qbo_unavailable');
  }
  if (!j || typeof j.access_token !== 'string' || typeof j.refresh_token !== 'string') throw new QboError('qbo_unavailable');
  const secs = (v: unknown, d: number) => (typeof v === 'number' && v > 0 && v < 10 ** 9 ? v : d);
  return {
    access: j.access_token, refresh: j.refresh_token,
    accessExp: isoIn(secs(j.expires_in, 3600) * 1000), refreshExp: isoIn(secs(j.x_refresh_token_expires_in, 8640000) * 1000),
  };
}

interface Conn { company_id: string; admin_id: string; environment: string; realm_enc: string; realm_hash: string; refresh_enc: string | null; access_enc: string | null; access_expires_at: string | null; refresh_lock_until: string | null; send_lock_until: string | null; status: string; connected_at: string }
const CONN_COLS = 'company_id,admin_id,environment,realm_enc,realm_hash,refresh_enc,access_enc,access_expires_at,refresh_lock_until,send_lock_until,status,connected_at';
// The stored key or company id cannot be read back (key changed, row damaged): the owner must connect again.
async function markReconnect(companyId: string, adminId: string): Promise<never> {
  await db('PATCH', `qbo_connections?company_id=eq.${companyId}`,
    { status: 'reconnect', refresh_enc: null, access_enc: null, access_expires_at: null, refresh_lock_until: null, updated_at: new Date().toISOString() }, 'return=minimal');
  await audit(adminId, 'qbo_key_unreadable');
  throw new QboError('reconnect', 409);
}
// Best effort: Intuit forgets the grant. Never throws.
async function revokeToken(token: string): Promise<boolean> {
  try {
    const r = await fetch(REVOKE_URL, {
      method: 'POST', headers: { Authorization: basicAuth(), Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }), signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch { return false; }
}
async function loadConn(companyId: string): Promise<Conn | null> {
  return (must(await db('GET', `qbo_connections?company_id=eq.${companyId}&select=${CONN_COLS}&limit=1`))[0] as Conn) || null;
}

// A valid access token for this company. One refresh at a time: Intuit rolls the refresh token over, so two
// refreshes racing would leave the loser with a dead key and the customer disconnected.
async function accessToken(companyId: string, force = false): Promise<{ token: string; conn: Conn }> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const conn = await loadConn(companyId);
    if (!conn) throw new QboError('not_connected', 409);
    if (conn.status !== 'active' || !conn.refresh_enc) throw new QboError('reconnect', 409);
    if (conn.environment !== environment()) throw new QboError('reconnect', 409);
    const fresh = conn.access_enc && conn.access_expires_at && new Date(conn.access_expires_at).getTime() > Date.now() + 120000;
    if (fresh && !force) {
      const t = await unseal(conn.access_enc, companyId, 'access');
      if (t) return { token: t, conn };
    }
    const now = new Date().toISOString();
    const claimed = must(await db('PATCH',
      `qbo_connections?company_id=eq.${companyId}&or=(refresh_lock_until.is.null,refresh_lock_until.lt.${encodeURIComponent(now)})&select=${CONN_COLS}`,
      { refresh_lock_until: isoIn(REFRESH_LOCK_MS) }, 'return=representation'))[0] as Conn | undefined;
    if (!claimed) { await sleep(600); force = false; continue; }   // someone else is refreshing: wait, read again
    try {
      const refresh = await unseal(claimed.refresh_enc, companyId, 'refresh');
      if (!refresh) await markReconnect(companyId, claimed.admin_id);
      const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: refresh as string });
      if (t === 'invalid_grant') {
        await db('PATCH', `qbo_connections?company_id=eq.${companyId}`,
          { status: 'reconnect', refresh_enc: null, access_enc: null, access_expires_at: null, refresh_lock_until: null, updated_at: now }, 'return=minimal');
        await audit(claimed.admin_id, 'qbo_refresh_refused');
        throw new QboError('reconnect', 409);
      }
      const saved = await db('PATCH', `qbo_connections?company_id=eq.${companyId}`, {
        access_enc: await seal(t.access, companyId, 'access'), refresh_enc: await seal(t.refresh, companyId, 'refresh'),
        access_expires_at: t.accessExp, refresh_expires_at: t.refreshExp, refresh_lock_until: null, updated_at: new Date().toISOString(),
      }, 'return=minimal');
      if (saved === null) throw new QboError('unavailable', 503);
      return { token: t.access, conn: { ...claimed, access_expires_at: t.accessExp } };
    } catch (e) {
      if (!(e instanceof QboError && e.code === 'reconnect')) await db('PATCH', `qbo_connections?company_id=eq.${companyId}`, { refresh_lock_until: null }, 'return=minimal');
      throw e;
    }
  }
  throw new QboError('busy', 409);
}

// One QuickBooks API call. A 401 forces one token refresh and one retry.
async function qbo(companyId: string, method: string, path: string, body?: unknown, expectRh?: string): Promise<any> {
  let { token, conn } = await accessToken(companyId);
  // Reconnected to another QuickBooks company while this request was running: stop, never write across companies.
  if (expectRh && conn.realm_hash !== expectRh) throw new QboError('reconnect', 409);
  const realm = await unseal(conn.realm_enc, companyId, 'realm');
  if (!realm || !QBO_ID_RE.test(realm)) await markReconnect(companyId, conn.admin_id);
  for (let i = 0; i < 2; i++) {
    const sep = path.includes('?') ? '&' : '?';
    let r: Response;
    try {
      r = await fetch(`${API_BASE[conn.environment]}/v3/company/${realm}/${path}${sep}minorversion=${MINOR_VERSION}`, {
        method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
      });
    } catch { throw new QboError('qbo_unavailable'); }
    if (r.status === 401 && i === 0) { ({ token, conn } = await accessToken(companyId, true)); continue; }
    const j: any = await r.json().catch(() => null);
    if (r.ok) return j;
    if (r.status === 401 || r.status === 403) throw new QboError('qbo_forbidden', 409);
    if (r.status === 429) throw new QboError('qbo_busy', 429);
    if (r.status === 400) {
      // Intuit error codes (numbers) are safe to pass on; their messages may quote customer data, so they are not.
      const codeOf = j?.Fault?.Error?.[0]?.code;
      throw new QboError('qbo_rejected' + (typeof codeOf === 'string' && /^[0-9]{1,6}$/.test(codeOf) ? ':' + codeOf : ''), 422);
    }
    throw new QboError('qbo_unavailable');
  }
  throw new QboError('qbo_unavailable');
}

async function qboEmployees(companyId: string, expectRh?: string): Promise<{ id: string; name: string }[]> {
  const q = encodeURIComponent('select Id, DisplayName, Active from Employee where Active = true maxresults 1000');
  const j = await qbo(companyId, 'GET', `query?query=${q}`, undefined, expectRh);
  const list = Array.isArray(j?.QueryResponse?.Employee) ? j.QueryResponse.Employee : [];
  return list.filter((e: any) => typeof e?.Id === 'string' && QBO_ID_RE.test(e.Id))
    .map((e: any) => ({ id: e.Id, name: String(e.DisplayName || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100) }));
}

// ── dates and hours ────────────────────────────────────────────────────────────────────────────────────────────
function realDate(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(s + 'T12:00:00Z');
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
function todayMontreal(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
}
function periodOk(start: unknown, end: unknown): string | null {
  if (!realDate(start) || !realDate(end) || start > end) return 'bad_period';
  const days = (new Date(end + 'T12:00:00Z').getTime() - new Date(start + 'T12:00:00Z').getTime()) / 86400000 + 1;
  if (days > MAX_PERIOD_DAYS) return 'period_too_long';
  if (end > todayMontreal()) return 'period_in_future';
  return null;
}
interface DayTotals { track_overtime: boolean; employees: { emp_id: string; days: Record<string, number>; open_dates: string[]; overtime: number }[] }
async function dayTotals(companyId: string, start: string, end: string): Promise<DayTotals> {
  const base = env('SUPABASE_URL');
  let r: Response;
  try {
    r = await fetch(`${base}/functions/v1/send-period-summary`, {
      method: 'POST', headers: dbHeaders(), body: JSON.stringify({ action: 'day_totals', company_id: companyId, start_date: start, end_date: end }),
      signal: AbortSignal.timeout(60000),
    });
  } catch { throw new QboError('unavailable', 503); }
  const j: any = r.ok ? await r.json().catch(() => null) : null;
  if (!j || j.ok !== true || !Array.isArray(j.employees)) throw new QboError('unavailable', 503);
  return j;
}

// A row of qbo_time_sends. status 'sent' + qbo_time_activity_id: `minutes` / `qbo_employee_id` are what QuickBooks holds.
// pending_minutes not null: a create was sent with `request_id` and that content, and its answer never came back: the
// entry may or may not exist at Intuit. It is resolved (same request id, same content: Intuit replays the first answer)
// before anything else is done for that day, so a lost answer can neither leave an orphan nor hide stale hours.
interface SendRow { id: number; emp_id: string; work_date: string; minutes: number; qbo_employee_id: string; qbo_time_activity_id: string | null; status: string; request_id: string; pending_minutes: number | null; pending_qbo_employee_id: string | null }
const SEND_COLS = 'id,emp_id,work_date,minutes,qbo_employee_id,qbo_time_activity_id,status,request_id,pending_minutes,pending_qbo_employee_id';
const isSent = (s: SendRow | undefined) => !!s && s.status === 'sent' && !!s.qbo_time_activity_id;
const isOutstanding = (s: SendRow | undefined) => !!s && !isSent(s) && s.pending_minutes !== null && s.pending_minutes !== undefined && !!s.pending_qbo_employee_id;

// review: the owner edited this day's hours, then its punches changed: nothing is sent until the edit is saved or undone again.
type RowStatus = 'new' | 'changed' | 'same' | 'remove' | 'held' | 'review' | 'unmapped';
interface PreviewRow { emp_id: string; name: string; date: string; minutes: number; actual_minutes: number; edited: boolean; sent_minutes: number | null; status: RowStatus; qbo_employee_id: string | null }
interface Preview { rows: PreviewRow[]; fingerprint: string; track_overtime: boolean; overtime_hours: number; realm_hash: string }

async function buildPreview(companyId: string, start: string, end: string): Promise<Preview> {
  const conn = await loadConn(companyId);
  if (!conn) throw new QboError('not_connected', 409);
  if (conn.status !== 'active') throw new QboError('reconnect', 409);
  const rh = conn.realm_hash;
  const [totals, emps, maps, sends, edits] = await Promise.all([
    dayTotals(companyId, start, end),
    dbAll(`employees?company_id=eq.${companyId}&select=id,name&order=id.asc`),
    dbAll(`qbo_employee_map?company_id=eq.${companyId}&realm_hash=eq.${rh}&select=emp_id,qbo_employee_id&order=emp_id.asc`),
    dbAll(`qbo_time_sends?company_id=eq.${companyId}&realm_hash=eq.${rh}&work_date=gte.${start}&work_date=lte.${end}&select=${SEND_COLS}&order=id.asc`),
    dbAll(`qbo_hour_edits?company_id=eq.${companyId}&work_date=gte.${start}&work_date=lte.${end}&select=emp_id,work_date,minutes,actual_minutes&order=emp_id.asc,work_date.asc`),
  ]);
  const editOf = new Map<string, { minutes: number; actual_minutes: number }>(edits.map((x: any) => [`${x.emp_id}|${x.work_date}`, { minutes: Number(x.minutes), actual_minutes: Number(x.actual_minutes) }]));
  const nameOf = new Map(emps.map((e: any) => [e.id, String(e.name || '')]));
  const mapOf = new Map(maps.map((m: any) => [m.emp_id, m.qbo_employee_id]));
  const sentOf = new Map<string, SendRow>(sends.map((s: SendRow) => [`${s.emp_id}|${s.work_date}`, s]));
  const rows: PreviewRow[] = [];
  const seen = new Set<string>();
  let overtime = 0;
  for (const e of totals.employees) {
    if (!nameOf.has(e.emp_id)) continue;   // not this company's employee: never trusted
    overtime += Number(e.overtime) || 0;
    const qid = mapOf.get(e.emp_id) || null;
    const open = new Set(e.open_dates || []);
    const dates = new Set([...Object.keys(e.days || {}), ...open]);
    for (const k of editOf.keys()) if (k.startsWith(e.emp_id + '|')) dates.add(k.slice(e.emp_id.length + 1));
    for (const date of [...dates].sort()) {
      if (!realDate(date) || date < start || date > end) continue;
      const key = `${e.emp_id}|${date}`; seen.add(key);
      const actual = Math.max(0, Math.min(1440, Math.round((Number(e.days?.[date]) || 0) * 60)));
      const ed = editOf.get(key);
      const minutes = ed ? ed.minutes : actual;
      const s = sentOf.get(key);
      let status: RowStatus;
      if (!qid) status = 'unmapped';
      else if (open.has(date)) status = 'held';
      else if (ed && ed.actual_minutes !== actual) status = 'review';
      else if (isSent(s)) status = minutes === 0 ? 'remove' : (s!.minutes === minutes && s!.qbo_employee_id === qid) ? 'same' : 'changed';
      else if (isOutstanding(s)) status = minutes > 0 ? 'new' : 'remove';
      else status = minutes > 0 ? 'new' : 'same';
      rows.push({ emp_id: e.emp_id, name: nameOf.get(e.emp_id) || '', date, minutes, actual_minutes: actual, edited: !!ed, sent_minutes: isSent(s) ? s!.minutes : null, status, qbo_employee_id: qid });
    }
  }
  // Sent (or possibly sent) before, no hours now (punches deleted): the QuickBooks entry is removed on Send.
  for (const s of sends as SendRow[]) {
    const key = `${s.emp_id}|${s.work_date}`;
    if (seen.has(key) || !nameOf.has(s.emp_id) || !(isSent(s) || isOutstanding(s))) continue;
    rows.push({ emp_id: s.emp_id, name: nameOf.get(s.emp_id) || '', date: s.work_date, minutes: 0, actual_minutes: 0, edited: false, sent_minutes: isSent(s) ? s.minutes : null, status: 'remove', qbo_employee_id: mapOf.get(s.emp_id) || null });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.emp_id.localeCompare(b.emp_id) || a.date.localeCompare(b.date));
  const canon = rows.map((r) => [r.emp_id, r.date, r.minutes, r.actual_minutes, r.edited ? 1 : 0, r.status, r.qbo_employee_id, r.sent_minutes].join(':')).join(';');
  const sendState = sends.map((s: SendRow) => [s.id, s.status, s.minutes, s.qbo_time_activity_id, s.pending_minutes].join(':')).join(';');
  const fingerprint = await sha256hex(`${companyId}|${rh}|${start}|${end}|${canon}|${sendState}`);
  return { rows, fingerprint, track_overtime: totals.track_overtime, overtime_hours: Math.round(overtime * 100) / 100, realm_hash: rh };
}

// What the page sees of a preview: no QuickBooks ids, no internal row ids.
function publicRows(rows: PreviewRow[]) {
  return rows.map((r) => ({ emp_id: r.emp_id, name: r.name, date: r.date, minutes: r.minutes, actual_minutes: r.actual_minutes, edited: r.edited, sent_minutes: r.sent_minutes, status: r.status }));
}

// ── sending ────────────────────────────────────────────────────────────────────────────────────────────────────
// Intuit accepts a requestid of at most 50 characters: 48 hex characters of a sha-256.
const requestId = async (s: string) => (await sha256hex(s)).slice(0, 48);
function createBody(date: string, qid: string, minutes: number) {
  return { TxnDate: date, NameOf: 'Employee', EmployeeRef: { value: qid }, Hours: Math.floor(minutes / 60), Minutes: minutes % 60, Description: 'PunchClock Crew' };
}
async function existingActivity(companyId: string, id: string, rh: string): Promise<{ SyncToken: string } | null> {
  let j: any;
  try {
    j = await qbo(companyId, 'GET', `timeactivity/${id}`, undefined, rh);
  } catch (e) {
    // Deleted in QuickBooks by hand: Intuit answers 400 "object not found" (code 610).
    if (e instanceof QboError && e.code === 'qbo_rejected:610') return null;
    throw e;
  }
  // Only Intuit's "not found" means gone; an answer we cannot read is an outage, never "deleted by hand".
  const t = j?.TimeActivity;
  if (!t || typeof t.SyncToken !== 'string') throw new QboError('qbo_unavailable');
  return { SyncToken: t.SyncToken };
}
const definiteRefusal = (e: unknown) => e instanceof QboError && e.code.startsWith('qbo_rejected');

// One create at Intuit for a row whose request id and content are already saved as pending. Success: the row becomes
// 'sent' with what QuickBooks holds. A definite refusal (400): nothing was made, so the request id is retired. Anything
// else (timeout, 5xx): the row stays outstanding and the next send replays the same request.
async function createFor(companyId: string, rh: string, row: SendRow, batchId: number): Promise<SendRow> {
  const minutes = row.pending_minutes!, qid = row.pending_qbo_employee_id!;
  let j: any;
  try {
    j = await qbo(companyId, 'POST', `timeactivity?requestid=${row.request_id}`, createBody(row.work_date, qid, minutes), rh);
  } catch (e) {
    if (definiteRefusal(e)) {
      await db('PATCH', `qbo_time_sends?id=eq.${row.id}&company_id=eq.${companyId}`,
        { status: 'failed', pending_minutes: null, pending_qbo_employee_id: null, error_code: (e as QboError).code.slice(0, 40), updated_at: new Date().toISOString() }, 'return=minimal');
    }
    throw e;
  }
  const id = j?.TimeActivity?.Id;
  if (typeof id !== 'string' || !QBO_ID_RE.test(id)) throw new QboError('qbo_unavailable');
  const now = new Date().toISOString();
  must(await db('PATCH', `qbo_time_sends?id=eq.${row.id}&company_id=eq.${companyId}`, {
    status: 'sent', qbo_time_activity_id: id, minutes, qbo_employee_id: qid, pending_minutes: null, pending_qbo_employee_id: null,
    error_code: null, batch_id: batchId, sent_at: now, updated_at: now,
  }, 'return=minimal'));
  return { ...row, status: 'sent', qbo_time_activity_id: id, minutes, qbo_employee_id: qid, pending_minutes: null, pending_qbo_employee_id: null };
}

// Bring one employee-day in QuickBooks to `target` minutes (0 = no entry). Reads its own row fresh: the preview row only
// says what the day should hold.
async function sendOne(companyId: string, rh: string, r: PreviewRow, batchId: number): Promise<'created' | 'updated' | 'removed' | 'unchanged'> {
  const target = r.status === 'remove' ? 0 : r.minutes;
  const key = `company_id=eq.${companyId}&realm_hash=eq.${rh}&emp_id=eq.${r.emp_id}&work_date=eq.${r.date}`;
  let row = must(await db('GET', `qbo_time_sends?${key}&select=${SEND_COLS}&limit=1`))[0] as SendRow | undefined;
  let resolved = false;
  // 1. a create whose answer was lost is settled first, with its original content.
  if (row && isOutstanding(row)) {
    try { row = await createFor(companyId, rh, row, batchId); resolved = true; }
    catch (e) {
      if (!definiteRefusal(e)) throw e;
      row = must(await db('GET', `qbo_time_sends?${key}&select=${SEND_COLS}&limit=1`))[0] as SendRow | undefined;
    }
  }
  const now = new Date().toISOString();
  // 2. an existing entry: update it in place (sparse, so fields a bookkeeper set stay), or delete it.
  if (row && isSent(row)) {
    const cur = await existingActivity(companyId, row.qbo_time_activity_id!, rh);
    if (cur && target === 0) {
      await qbo(companyId, 'POST', `timeactivity?operation=delete&requestid=${await requestId(`del|${companyId}|${row.qbo_time_activity_id}|${cur.SyncToken}`)}`,
        { Id: row.qbo_time_activity_id, SyncToken: cur.SyncToken }, rh);
    }
    if (target === 0 || !cur) {
      must(await db('DELETE', `qbo_time_sends?id=eq.${row.id}&company_id=eq.${companyId}`, undefined, 'return=minimal'));
      if (target === 0) return 'removed';
      row = undefined;   // deleted in QuickBooks by hand: a new entry is made below
    } else if (row.minutes === target && row.qbo_employee_id === r.qbo_employee_id) {
      return resolved ? 'created' : 'unchanged';
    } else {
      const rid = await requestId(`upd|${companyId}|${row.qbo_time_activity_id}|${cur.SyncToken}|${target}|${r.qbo_employee_id}`);
      const j = await qbo(companyId, 'POST', `timeactivity?requestid=${rid}`,
        { Id: row.qbo_time_activity_id, SyncToken: cur.SyncToken, sparse: true, ...createBody(r.date, r.qbo_employee_id!, target) }, rh);
      if (!j?.TimeActivity?.Id) throw new QboError('qbo_unavailable');
      must(await db('PATCH', `qbo_time_sends?id=eq.${row.id}&company_id=eq.${companyId}`,
        { minutes: target, qbo_employee_id: r.qbo_employee_id, status: 'sent', error_code: null, batch_id: batchId, sent_at: now, updated_at: now }, 'return=minimal'));
      return resolved ? 'created' : 'updated';
    }
  }
  if (target === 0) {
    if (row) must(await db('DELETE', `qbo_time_sends?id=eq.${row.id}&company_id=eq.${companyId}`, undefined, 'return=minimal'));
    return 'removed';
  }
  // 3. a new entry: content and a fresh request id are saved first, then sent.
  const rid = await requestId(`new|${companyId}|${rh}|${r.emp_id}|${r.date}|${crypto.randomUUID()}`);
  const pend = { status: 'pending', request_id: rid, pending_minutes: target, pending_qbo_employee_id: r.qbo_employee_id, qbo_time_activity_id: null, batch_id: batchId, updated_at: now };
  if (row) {
    must(await db('PATCH', `qbo_time_sends?id=eq.${row.id}&company_id=eq.${companyId}`, pend, 'return=minimal'));
    row = { ...row, ...pend } as SendRow;
  } else {
    row = must(await db('POST', `qbo_time_sends?select=${SEND_COLS}`, {
      company_id: companyId, emp_id: r.emp_id, work_date: r.date, realm_hash: rh, minutes: 0, qbo_employee_id: r.qbo_employee_id, ...pend,
    }, 'return=representation'))[0] as SendRow | undefined;
    if (!row) throw new QboError('unavailable', 503);
  }
  await createFor(companyId, rh, row, batchId);
  return 'created';
}

// ── actions ────────────────────────────────────────────────────────────────────────────────────────────────────
async function handle(body: any): Promise<Response> {
  const action = body?.action;
  const ACTIONS = ['status', 'connect_start', 'connect_finish', 'employees', 'map_set', 'preview', 'hours_set', 'send', 'disconnect'];
  if (typeof action !== 'string' || !ACTIONS.includes(action)) return no('bad_action', 400);

  const owner = await resolveOwner(body.sessionToken);
  if (owner === 'denied') return no('unauthorized', 401);
  if (owner === 'not_owner') return no('owner_only', 403);
  const pilot = pilotAllows(owner.id);
  const plan = await planAllows(owner.id);

  // connect_finish carries no company: the state says which one, and it must be this owner's.
  if (action === 'connect_finish') {
    if (!pilot) return no('not_available', 403);
    if (!plan) return no('plan', 402);
    if (typeof body.state !== 'string' || !STATE_RE.test(body.state)) return no('bad_state', 400);
    const stateHash = await sha256hex(body.state);
    const now = new Date().toISOString();
    // Single use: the update succeeds only for an unused, unexpired state of THIS owner.
    const st = must(await db('PATCH',
      `qbo_oauth_states?state_hash=eq.${stateHash}&admin_id=eq.${owner.id}&used_at=is.null&expires_at=gt.${encodeURIComponent(now)}&select=company_id`,
      { used_at: now }, 'return=representation'))[0];
    if (!st) { await audit(owner.id, 'qbo_state_refused'); return no('bad_state', 400); }
    if (typeof body.code !== 'string' || !CODE_RE.test(body.code)) return no('bad_code', 400);
    if (typeof body.realmId !== 'string' || !QBO_ID_RE.test(body.realmId)) return no('bad_code', 400);
    const company = await ownedCompany(owner.id, st.company_id);
    if (!company) return no('forbidden', 403);
    const env0 = environment();
    const previous = await loadConn(company.id);
    // A send is running: reconnecting now could point it at another QuickBooks company half way through.
    if (previous?.send_lock_until && new Date(previous.send_lock_until).getTime() > Date.now()) return no('busy', 409);
    const t = await tokenCall({ grant_type: 'authorization_code', code: body.code, redirect_uri: redirectUri() });
    if (t === 'invalid_grant') return no('bad_code', 400);
    // The realm id comes back through the browser: prove the new key really opens that QuickBooks company.
    let realmOk = false;
    try {
      const r = await fetch(`${API_BASE[env0]}/v3/company/${body.realmId}/companyinfo/${body.realmId}?minorversion=${MINOR_VERSION}`, {
        headers: { Authorization: `Bearer ${t.access}`, Accept: 'application/json' }, signal: AbortSignal.timeout(20000),
      });
      const j: any = await r.json().catch(() => null);
      realmOk = r.ok && !!j && typeof j.CompanyInfo === 'object' && j.CompanyInfo !== null;
    } catch { realmOk = false; }
    if (!realmOk) {
      await revokeToken(t.refresh);
      await audit(owner.id, 'qbo_realm_refused');
      return no('bad_code', 400);
    }
    const rh = await realmHash(body.realmId);
    const row = {
      company_id: company.id, admin_id: owner.id, environment: env0,
      realm_enc: await seal(body.realmId, company.id, 'realm'), realm_hash: rh,
      refresh_enc: await seal(t.refresh, company.id, 'refresh'), access_enc: await seal(t.access, company.id, 'access'),
      access_expires_at: t.accessExp, refresh_expires_at: t.refreshExp, status: 'active',
      refresh_lock_until: null, connected_at: now, updated_at: now,
    };
    const saved = await db('POST', 'qbo_connections?on_conflict=company_id', row, 'resolution=merge-duplicates,return=minimal');
    if (saved === null) { await revokeToken(t.refresh); throw new QboError('unavailable', 503); }   // never leave a grant we could not keep
    // A reconnect to ANOTHER QuickBooks company replaces the old grant: let Intuit forget it. For the same company the
    // new grant may share the old one's connection at Intuit, so it is left alone (it is dead or rolled over anyway).
    if (previous?.refresh_enc && previous.realm_hash !== rh) {
      const old = await unseal(previous.refresh_enc, company.id, 'refresh').catch(() => null);
      if (old && old !== t.refresh) await revokeToken(old);
    }
    await audit(owner.id, 'qbo_connected', env0);
    return json({ ok: true });
  }

  const company = await ownedCompany(owner.id, body.companyId);
  if (!company) return no('forbidden', 403);

  if (action === 'status') {
    const c = await loadConn(company.id);
    return json({
      ok: true, available: pilot, plan_ok: plan,
      connected: !!c && c.status === 'active', needs_reconnect: !!c && c.status !== 'active',
      environment: c ? c.environment : null, connected_at: c ? c.connected_at : null,
    });
  }

  if (action === 'disconnect') {
    // Allowed even after a downgrade or the end of the pilot: an owner can always take the keys back.
    const c = await loadConn(company.id);
    let revoked = false;
    if (c) {
      const refresh = await unseal(c.refresh_enc, company.id, 'refresh');
      if (refresh) revoked = await revokeToken(refresh);
      must(await db('DELETE', `qbo_connections?company_id=eq.${company.id}`, undefined, 'return=minimal'));
    }
    must(await db('DELETE', `qbo_oauth_states?company_id=eq.${company.id}`, undefined, 'return=minimal'));
    await audit(owner.id, 'qbo_disconnected', revoked ? 'revoked' : 'deleted');
    return json({ ok: true, revoked });
  }

  if (!pilot) return no('not_available', 403);
  if (!plan) return no('plan', 402);

  if (action === 'connect_start') {
    const since = new Date(Date.now() - 3600000).toISOString();
    if (await overLimit(owner.id, 'qbo_connect_try', STATES_PER_OWNER_HOUR)) return no('too_many', 429);
    const clientId = env('QBO_CLIENT_ID');
    if (!clientId) throw new QboError('not_configured', 503);
    const uri = redirectUri(); environment();
    const state = b64u(crypto.getRandomValues(new Uint8Array(32)));
    must(await db('POST', 'qbo_oauth_states', {
      state_hash: await sha256hex(state), admin_id: owner.id, company_id: company.id, expires_at: isoIn(STATE_TTL_MS),
    }, 'return=minimal'));
    await db('DELETE', `qbo_oauth_states?admin_id=eq.${owner.id}&expires_at=lt.${encodeURIComponent(since)}`, undefined, 'return=minimal');
    const url = `${AUTHORIZE_URL}?${new URLSearchParams({ client_id: clientId, response_type: 'code', scope: 'com.intuit.quickbooks.accounting', redirect_uri: uri, state })}`;
    await audit(owner.id, 'qbo_connect_started');
    return json({ ok: true, url });
  }

  // Reads that reach Intuit are capped per owner.
  if (action === 'employees' || action === 'preview') {
    if (await overLimit(owner.id, 'qbo_read', READS_PER_OWNER_HOUR)) return no('too_many', 429);
  }
  if (action === 'map_set' && await overLimit(owner.id, 'qbo_map', MAPS_PER_OWNER_HOUR)) return no('too_many', 429);
  if (action === 'send' && await overLimit(owner.id, 'qbo_send_try', SEND_TRIES_PER_OWNER_HOUR)) return no('too_many', 429);
  if (action === 'hours_set' && await overLimit(owner.id, 'qbo_hours', HOUR_EDITS_PER_OWNER_HOUR)) return no('too_many', 429);

  if (action === 'employees') {
    const c = await loadConn(company.id);
    if (!c) return no('not_connected', 409);
    const [list, emps, maps] = await Promise.all([
      qboEmployees(company.id),
      dbAll(`employees?company_id=eq.${company.id}&select=id,name,active&order=name.asc,id.asc`),
      dbAll(`qbo_employee_map?company_id=eq.${company.id}&realm_hash=eq.${c.realm_hash}&select=emp_id,qbo_employee_id&order=emp_id.asc`),
    ]);
    return json({
      ok: true, qbo_employees: list,
      // Inactive people are listed too (marked): their past hours may still need sending.
      employees: emps.map((e: any) => ({ id: e.id, name: String(e.name || ''), active: e.active !== false })),
      mappings: maps.map((m: any) => ({ emp_id: m.emp_id, qbo_employee_id: m.qbo_employee_id })),
    });
  }

  if (action === 'map_set') {
    const c = await loadConn(company.id);
    if (!c || c.status !== 'active') return no('not_connected', 409);
    const input = Array.isArray(body.mappings) ? body.mappings : null;
    if (!input || input.length > 1000) return no('bad_mappings', 400);
    const pairs: { emp_id: string; qbo_employee_id: string | null }[] = [];
    const seenEmp = new Set<string>(), seenQ = new Set<string>();
    for (const m of input) {
      const e = m?.emp_id, q = m?.qbo_employee_id;
      if (typeof e !== 'string' || !UUID_RE.test(e) || seenEmp.has(e)) return no('bad_mappings', 400);
      if (q !== null && (typeof q !== 'string' || !QBO_ID_RE.test(q) || seenQ.has(q))) return no('bad_mappings', 400);
      seenEmp.add(e); if (q) seenQ.add(q);
      pairs.push({ emp_id: e, qbo_employee_id: q });
    }
    // Every employee must be this company's; every QuickBooks id must be in this QuickBooks company's list now.
    const mine = new Set((await dbAll(`employees?company_id=eq.${company.id}&select=id&order=id.asc`)).map((x: any) => x.id));
    if (pairs.some((p) => !mine.has(p.emp_id))) return no('forbidden', 403);
    const live = new Set((await qboEmployees(company.id, c.realm_hash)).map((x) => x.id));
    if (pairs.some((p) => p.qbo_employee_id && !live.has(p.qbo_employee_id))) return no('bad_mappings', 400);
    // A QuickBooks employee already matched to someone NOT in this request stays theirs: refuse a second match.
    const others = (await dbAll(`qbo_employee_map?company_id=eq.${company.id}&realm_hash=eq.${c.realm_hash}&select=emp_id,qbo_employee_id&order=emp_id.asc`))
      .filter((x: any) => !seenEmp.has(x.emp_id));
    if (others.some((x: any) => seenQ.has(x.qbo_employee_id))) return no('already_matched', 409);
    const now = new Date().toISOString();
    const drop = pairs.filter((p) => !p.qbo_employee_id).map((p) => p.emp_id);
    const keep = pairs.filter((p) => p.qbo_employee_id);
    // Removed first, then the new ones, so swapping two people never collides with the unique rule.
    const changing = keep.map((p) => p.emp_id).concat(drop);
    if (changing.length) must(await db('DELETE', `qbo_employee_map?company_id=eq.${company.id}&realm_hash=eq.${c.realm_hash}&emp_id=in.(${changing.join(',')})`, undefined, 'return=minimal'));
    if (keep.length) must(await db('POST', 'qbo_employee_map', keep.map((p) => ({ company_id: company.id, emp_id: p.emp_id, qbo_employee_id: p.qbo_employee_id, realm_hash: c.realm_hash, updated_at: now })), 'return=minimal'));
    await audit(owner.id, 'qbo_mapping_saved', `n=${pairs.length}`);
    return json({ ok: true, saved: pairs.length });
  }

  if (action === 'preview') {
    const bad = periodOk(body.start, body.end);
    if (bad) return no(bad, 400);
    const p = await buildPreview(company.id, body.start, body.end);
    return json({ ok: true, fingerprint: p.fingerprint, track_overtime: p.track_overtime, overtime_hours: p.overtime_hours, rows: publicRows(p.rows) });
  }

  if (action === 'hours_set') {
    const bad = periodOk(body.start, body.end);
    if (bad) return no(bad, 400);
    const c = await loadConn(company.id);
    if (!c || c.status !== 'active') return no('not_connected', 409);
    // Never change the hours under a send that is running.
    if (c.send_lock_until && new Date(c.send_lock_until).getTime() > Date.now()) return no('busy', 409);
    const input = Array.isArray(body.edits) ? body.edits : null;
    if (!input || !input.length || input.length > MAX_EDITS_PER_CALL) return no('bad_edits', 400);
    const edits: { emp_id: string; date: string; minutes: number | null }[] = [];
    const seen = new Set<string>();
    for (const x of input) {
      const e = x?.emp_id, d = x?.date, m = x?.minutes;
      if (typeof e !== 'string' || !UUID_RE.test(e) || !realDate(d) || d < body.start || d > body.end) return no('bad_edits', 400);
      if (m !== null && !(Number.isInteger(m) && m >= 0 && m <= 1440)) return no('bad_edits', 400);
      const k = `${e.toLowerCase()}|${d}`;
      if (seen.has(k)) return no('bad_edits', 400);
      seen.add(k);
      edits.push({ emp_id: e.toLowerCase(), date: d, minutes: m });
    }
    const mine = new Set((await dbAll(`employees?company_id=eq.${company.id}&select=id&order=id.asc`)).map((x: any) => String(x.id).toLowerCase()));
    if (edits.some((x) => !mine.has(x.emp_id))) return no('forbidden', 403);
    // The punched minutes come from the server's own totals, never from the page.
    const totals = await dayTotals(company.id, body.start, body.end);
    const actualOf = new Map<string, number>(), openOf = new Set<string>();
    for (const e of totals.employees) {
      const id = String(e.emp_id).toLowerCase();
      for (const [d, h] of Object.entries(e.days || {})) actualOf.set(`${id}|${d}`, Math.max(0, Math.min(1440, Math.round((Number(h) || 0) * 60))));
      for (const d of e.open_dates || []) openOf.add(`${id}|${d}`);
    }
    const now = new Date().toISOString();
    const had = new Set((await dbAll(`qbo_hour_edits?company_id=eq.${company.id}&work_date=gte.${body.start}&work_date=lte.${body.end}&select=emp_id,work_date&order=emp_id.asc,work_date.asc`))
      .map((x: any) => `${String(x.emp_id).toLowerCase()}|${x.work_date}`));
    const save: any[] = [], undo: { emp_id: string; date: string }[] = [];
    for (const x of edits) {
      const k = `${x.emp_id}|${x.date}`;
      const actual = actualOf.get(k) || 0;
      if (x.minutes !== null && openOf.has(k)) return no('day_open', 409);   // an unclosed punch: its hours are not known yet
      if (x.minutes === null || x.minutes === actual) { undo.push(x); continue; }   // same as the punches: nothing to keep
      if (actual === 0) return no('no_hours', 409);     // hours only for a day that has punches
      save.push({ company_id: company.id, emp_id: x.emp_id, work_date: x.date, minutes: x.minutes, actual_minutes: actual, admin_id: owner.id, updated_at: now });
    }
    // Checked again right before writing: a send may have started while the totals were read.
    const c2 = await loadConn(company.id);
    if (!c2 || (c2.send_lock_until && new Date(c2.send_lock_until).getTime() > Date.now())) return no('busy', 409);
    for (const u of undo.filter((x) => had.has(`${x.emp_id}|${x.date}`))) must(await db('DELETE', `qbo_hour_edits?company_id=eq.${company.id}&emp_id=eq.${u.emp_id}&work_date=eq.${u.date}`, undefined, 'return=minimal'));
    if (save.length) must(await db('POST', 'qbo_hour_edits?on_conflict=company_id,emp_id,work_date', save, 'resolution=merge-duplicates,return=minimal'));
    await audit(owner.id, 'qbo_hours_edited', `s=${save.length} u=${undo.length}`);
    return json({ ok: true, saved: save.length, undone: undo.length });
  }

  if (action === 'send') {
    const bad = periodOk(body.start, body.end);
    if (bad) return no(bad, 400);
    if (typeof body.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(body.fingerprint)) return no('preview_first', 400);
    const since = new Date(Date.now() - 3600000).toISOString();
    const n = await countSince(`qbo_send_batches?company_id=eq.${company.id}&created_at=gte.${encodeURIComponent(since)}`, SENDS_PER_COMPANY_HOUR);
    if (n >= SENDS_PER_COMPANY_HOUR) return no('too_many', 429);
    // One send at a time per company (a double tap, two tabs, two owners' devices).
    const now = new Date().toISOString();
    const myLock = isoIn(SEND_LOCK_MS);
    const locked = must(await db('PATCH',
      `qbo_connections?company_id=eq.${company.id}&status=eq.active&or=(send_lock_until.is.null,send_lock_until.lt.${encodeURIComponent(now)})&select=company_id`,
      { send_lock_until: myLock }, 'return=representation'))[0];
    if (!locked) return no('busy', 409);
    const startedAt = Date.now();
    try {
      // Recomputed here: the page's copy is only compared, never used.
      const p = await buildPreview(company.id, body.start, body.end);
      if (p.fingerprint !== body.fingerprint) return no('changed', 409);
      // One key for all workers: refreshed here once (not four at a time), and a dead connection stops before anything is written.
      await accessToken(company.id);
      const todo = p.rows.filter((r) => r.status === 'new' || r.status === 'changed' || r.status === 'remove');
      const batch = must(await db('POST', 'qbo_send_batches?select=id', {
        company_id: company.id, admin_id: owner.id, period_start: body.start, period_end: body.end,
      }, 'return=representation'))[0];
      if (!batch) throw new QboError('unavailable', 503);
      const counts = { created: 0, updated: 0, removed: 0, unchanged: 0, failed: 0 };
      const failures: { emp_id: string; date: string; error: string }[] = [];
      let stopped: string | null = null;
      let done = 0;
      // A bounded slice per call, and a time budget, so a send never outlives its lock; the page sends the rest.
      // A few workers at once (each day is its own row and its own QuickBooks entry); a stop halts them all.
      const queue = todo.slice(0, MAX_ROWS_PER_SEND);
      const worker = async () => { for (;;) {
        if (stopped || Date.now() - startedAt > SEND_BUDGET_MS) return;
        const r = queue.shift();
        if (!r) return;
        done++;
        try {
          const res = await sendOne(company.id, p.realm_hash, r, batch.id);
          counts[res]++;
        } catch (e) {
          const code = e instanceof QboError ? e.code : 'error';
          counts.failed++;
          failures.push({ emp_id: r.emp_id, date: r.date, error: code });
          // The reason only: a row still waiting on an answer keeps its pending content, so the next send replays it.
          await db('PATCH', `qbo_time_sends?company_id=eq.${company.id}&realm_hash=eq.${p.realm_hash}&emp_id=eq.${r.emp_id}&work_date=eq.${r.date}&status=neq.sent`,
            { status: 'failed', error_code: code.slice(0, 40), updated_at: new Date().toISOString() }, 'return=minimal');
          // The connection itself is gone or refused: nothing after this can succeed.
          if (['reconnect', 'not_connected', 'qbo_forbidden', 'qbo_client_rejected', 'not_configured', 'unavailable', 'qbo_busy'].includes(code)) { stopped = stopped || code; return; }
        }
      } };
      await Promise.all(Array.from({ length: SEND_WORKERS }, worker));
      const held = p.rows.filter((r) => r.status === 'held' || r.status === 'review').length;
      const unchanged = p.rows.filter((r) => r.status === 'same').length + counts.unchanged;
      await db('PATCH', `qbo_send_batches?id=eq.${batch.id}`, {
        created: counts.created, updated: counts.updated + counts.removed, unchanged, held, failed: counts.failed, finished_at: new Date().toISOString(),
      }, 'return=minimal');
      await audit(owner.id, 'qbo_send', `c=${counts.created} u=${counts.updated} r=${counts.removed} f=${counts.failed} h=${held}`);
      return json({ ok: true, created: counts.created, updated: counts.updated, removed: counts.removed, failed: counts.failed,
        held, unchanged, unmapped: p.rows.filter((r) => r.status === 'unmapped').length,
        more: !stopped && done < todo.length, stopped, failures: failures.slice(0, 100) });
    } finally {
      // Only our own lock: if it ran out and another send took over, that one keeps it.
      await db('PATCH', `qbo_connections?company_id=eq.${company.id}&send_lock_until=eq.${encodeURIComponent(myLock)}`, { send_lock_until: null }, 'return=minimal');
    }
  }
  return no('bad_action', 400);
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return no('method', 405);
  const len = Number(req.headers.get('content-length') || '0');
  if (len > 200000) return no('too_large', 413);
  let body: any;
  try {
    const text = await req.text();
    if (text.length > 200000) return no('too_large', 413);
    body = JSON.parse(text);
  } catch { return no('bad_request', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return no('bad_request', 400);
  try {
    return await handle(body);
  } catch (e) {
    if (e instanceof QboError) return no(e.code, e.status);
    // Never the message: it could carry a token or a customer value.
    console.error('qbo: unexpected error', e instanceof Error ? e.name : typeof e);
    return no('error', 500);
  }
}

if (g.Deno) g.Deno.serve(handler);
