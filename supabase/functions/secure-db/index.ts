// secure-db — Supabase Edge Function
// Proxies DB reads through server-side session verification.
// JWT verification: OFF (custom auth logic below)

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

const CORS = {
  'Access-Control-Allow-Origin':  'https://www.punchclock.ca',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Max-Age': '86400',
};

const PROTECTED_TABLES = new Set([
  'admins', 'punches', 'employees', 'companies', 'sites',
  'invitations', 'manager_sites', 'missed_punch_requests', 'join_requests',
  'time_off',
  // These three were readable by any anonymous caller: shift schedules, holiday calendars and
  // staff availability for every tenant. Read-only, but still cross-tenant customer data.
  'availability', 'holidays', 'shifts',
  // Holds the addresses payroll summaries get mailed to — must never be readable or writable
  // across tenants, or one company could redirect another's hours to itself.
  'report_recipients',
  // Which tablets are acting as punch terminals. Admin-visible only; the tablets themselves
  // check in through the kiosk_device_checkin RPC rather than this path.
  'kiosk_devices',
  // Portal login state per employee — email, status, and (while an invite is outstanding)
  // invite_token. Was reachable by any caller holding just the public anon key: no admin
  // session, no company match, nothing. invite_token is the credential that sets that
  // employee's password, so this wasn't just an email leak — it was an invite-hijack vector
  // across every tenant. The portal app itself never reads this table; it authenticates
  // through _resolve_portal_session and its own RPCs, entirely separate from this path.
  'employee_portal',
  // Visitor check-in log (name/company/phone/email + timestamps). Same tenant-data sensitivity
  // as employees/punches — PII tied to a specific company and site.
  'visitors',
  // Company-defined work labels (task / job / project names). Tenant data; managed only by owners
  // and admins on an account with the Scheduling add-on (enforced below).
  'work_labels',
  // The other sites an employee works at. Read here; written only by the employee_sites_set action.
  'employee_sites',
]);

// Every table the app may touch through this function: the protected set (each with its own access
// rules below) and the announcements feed (public to read, super admin only to write).
// Deliberately NOT here (deny by default, reached only through their own actions): mcp_*, calendar_feeds, referral_*,
// admin_watch_sessions and admin_punch_follows (the admin watch actions, see "Admin Apple Watch" below),
// qbo_* (QuickBooks keys, sign-in states, matches and sent hours: only the qbo edge function touches them).
const APP_TABLES = new Set<string>([...PROTECTED_TABLES, 'announcements']);

// ── Helpers ───────────────────────────────────────────────────────────────────

function errResp(msg: string, status = 500): Response {
  return new Response(JSON.stringify({ error: msg }), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

// Append a row to the audit_log without blocking the response (EdgeRuntime.waitUntil).
// Never logs the request body — bodies can contain secrets (e.g. password hashes).
function logAudit(adminId: string | null, event: string, tableName?: string, method?: string, filter?: string): void {
  try {
    const job = fetch(`${SUPABASE_URL}/rest/v1/audit_log`, {
      method: 'POST',
      headers: {
        'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`,
        'Content-Type': 'application/json', 'Prefer': 'return=minimal',
      },
      body: JSON.stringify({
        admin_id: adminId, event,
        table_name: tableName ?? null, method: method ?? null, filter: filter ?? null,
      }),
    }).then(() => {}).catch(() => {});
    // @ts-ignore EdgeRuntime is a Supabase Edge Functions global
    if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(job);
  } catch (_e) { /* auditing must never break the request */ }
}

// Verify admin session exists and is active/pending_invite
async function verifySession(sessionId: string): Promise<boolean> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/admins?id=eq.${sessionId}&status=in.(active,pending_invite)&select=id&limit=1`,
    { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } }
  );
  if (!res.ok) return false;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

// Verify kiosk site ID exists in the sites table
async function verifySite(siteId: string): Promise<boolean> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/sites?id=eq.${siteId}&select=id&limit=1`,
    { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } }
  );
  if (!res.ok) return false;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0;
}

// ── Tablet approval (WP1c, 2026-12-20) ─────────────────────────────────────────────────────────
// Each tablet keeps a random secret and sent only its SHA-256 at check-in (kiosk_device_checkin, first claim wins).
// Every kiosk request may carry deviceId + deviceSecret. A removed tablet, or one whose secret does not match, is
// refused. On a site that requires approval (sites.require_device_token) only a tablet an owner or co-admin approved
// on the Sites page gets through. A request with no credential at a site that does not require approval is served as
// before, so pages cached before this change keep working until they reload.
const DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{8,64}$/;
const DEVICE_SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;
const DEVICE_GATE_TTL_MS = 60_000; // load budget: at most one lookup per tablet per minute per isolate
const deviceGateCache = new Map<string, { at: number; v: unknown }>();
async function deviceGateCached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = deviceGateCache.get(key);
  if (hit && Date.now() - hit.at < DEVICE_GATE_TTL_MS) return hit.v as T;
  const v = await load();
  if (v !== null) {
    if (deviceGateCache.size >= 2000) { const oldest = deviceGateCache.keys().next().value; if (oldest !== undefined) deviceGateCache.delete(oldest); }
    deviceGateCache.set(key, { at: Date.now(), v });
  }
  return v;
}
async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, '0')).join('');
}
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
const refusalLoggedAt = new Map<string, number>();
function shouldLogRefusal(key: string): boolean {
  const now = Date.now(), last = refusalLoggedAt.get(key);
  if (last !== undefined && now - last < DEVICE_GATE_TTL_MS) return false;
  if (refusalLoggedAt.size >= 2000) { const oldest = refusalLoggedAt.keys().next().value; if (oldest !== undefined) refusalLoggedAt.delete(oldest); }
  refusalLoggedAt.set(key, now);
  return true;
}
// null = allowed; otherwise the reason: 'device_removed' | 'device_not_approved' | 'unavailable'.
async function kioskDeviceRefusal(siteId: string, deviceId: unknown, deviceSecret: unknown): Promise<string | null> {
  const hasCred = typeof deviceId === 'string' && DEVICE_ID_RE.test(deviceId) &&
    typeof deviceSecret === 'string' && DEVICE_SECRET_RE.test(deviceSecret);
  const site = await deviceGateCached(`site:${siteId}`, async () => {
    const r = await restJson(`sites?id=eq.${siteId}&select=require_device_token&limit=1`);
    return r === null ? null : { required: !!r[0]?.require_device_token };
  });
  if (site === null) return 'unavailable';
  if (!hasCred) return site.required ? 'device_not_approved' : null;
  const hash = await sha256Hex(deviceSecret as string);
  const dev = await deviceGateCached(`dev:${siteId}:${deviceId}`, async () => {
    const r = await restJson(`kiosk_devices?site_id=eq.${siteId}&device_id=eq.${encodeURIComponent(deviceId as string)}&select=secret_hash,revoked,approved_at&limit=1`);
    return r === null ? null : { row: r[0] ?? null };
  });
  if (dev === null) return 'unavailable';
  const row = dev.row as { secret_hash: string | null; revoked: boolean; approved_at: string | null } | null;
  if (!row) return site.required ? 'device_not_approved' : null; // not checked in yet
  if (row.revoked) return 'device_removed';
  if (row.secret_hash && !sameHex(row.secret_hash, hash)) return 'device_not_approved';
  if (site.required && (!row.secret_hash || !row.approved_at)) return 'device_not_approved';
  return null;
}

// Resolve the caller from an opaque session token (admin_sessions): returns their admin id,
// primary admin id (the parent for co-admins/managers — the tenant owner), and role, or null
// if the token is missing/expired or the admin isn't active/pending_invite. Token-only.
interface Caller { adminId: string; primaryAdminId: string; role: string; ownerSuspended?: boolean; }
async function resolveCaller(sessionToken: string | null): Promise<Caller | null> {
  if (!sessionToken) return null;
  // The database keeps only a SHA-256 of each session token (since 2026-11-20); _admin_session_lookup compares hashes,
  // so this function never needs to know how tokens are stored.
  const sres = await fetch(`${SUPABASE_URL}/rest/v1/rpc/_admin_session_lookup`, {
    method: 'POST',
    headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token: sessionToken }),
  });
  if (!sres.ok) return null;
  const srows = await sres.json();
  const srow = Array.isArray(srows) ? srows[0] : null;
  if (!srow || new Date(srow.expires_at) <= new Date()) return null;
  const ares = await fetch(
    `${SUPABASE_URL}/rest/v1/admins?id=eq.${srow.admin_id}&select=id,parent_admin_id,role,status&limit=1`,
    { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } }
  );
  if (!ares.ok) return null;
  const arows = await ares.json();
  const a = Array.isArray(arows) ? arows[0] : null;
  if (!a || !(a.status === 'active' || a.status === 'pending_invite')) return null;
  // A co-admin or manager works on the owner's account, so while the owner is suspended for non-payment they are
  // refused too (audit E-09, his rule 2026-12-20). Marked rather than nulled so the page can say why.
  let ownerSuspended = false;
  if (a.parent_admin_id) {
    const pres = await fetch(`${SUPABASE_URL}/rest/v1/admins?id=eq.${a.parent_admin_id}&select=status&limit=1`,
      { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } });
    if (!pres.ok) return null;
    const prows = await pres.json();
    const owner = Array.isArray(prows) ? prows[0] : null;
    if (!owner) return null;
    ownerSuspended = owner.status === 'suspended';
  }
  return {
    adminId: a.id as string,
    primaryAdminId: (a.parent_admin_id as string) || (a.id as string),
    role: a.role as string,
    ownerSuspended,
  };
}

// Company ids owned by a tenant (the primary admin's companies).
async function ownedCompanyIds(primaryAdminId: string): Promise<string[]> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/companies?admin_id=eq.${primaryAdminId}&select=id`,
    { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } }
  );
  if (!res.ok) return [];
  const rows = await res.json();
  return Array.isArray(rows) ? rows.map((r: { id: string }) => r.id) : [];
}

// availability has no company_id — it hangs off an employee — so it is scoped by resolving the
// caller's employees first.
async function ownedEmployeeIds(companyIds: string[]): Promise<string[]> {
  if (!companyIds.length) return [];
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/employees?company_id=in.(${companyIds.join(',')})&select=id`,
    { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } }
  );
  if (!res.ok) return [];
  const rows = await res.json();
  return Array.isArray(rows) ? rows.map((r: { id: string }) => r.id) : [];
}

async function idList(path: string): Promise<Set<string>> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` },
  });
  if (!res.ok) return new Set();
  const rows = await res.json();
  return new Set(Array.isArray(rows) ? rows.map((r: { id: string }) => r.id) : []);
}

// Reject a write whose payload points at another tenant.
//
// Reads/updates/deletes are already narrowed by filter, so a caller can only *touch* their own
// rows — but nothing stopped the body of an INSERT (or a PATCH) from naming another tenant's
// company, site or employee, which would plant a row in, or move one into, someone else's account.
// Every tenant-bearing key present in the payload must resolve to something the caller owns.
// Keys that are absent are left alone: the database's own NOT NULL and FK constraints still apply.
//
// Returns null when the payload is acceptable, or the offending field and why it was refused.
// The two reasons need different wording: one is "that row is not yours", the other is "that
// column is not yours to set" -- reporting an entitlement block as a tenant error would send
// anyone debugging it looking in the wrong place.
interface WriteViolation { field: string; reason: 'tenant' | 'entitlement' | 'plan' | 'invalid' }

// Plan checks run in the database (one definition, public.has_paid_features and friends, shared with
// the daily job that switches off whatever an account is no longer entitled to). They fail open: a
// lookup that cannot be answered never blocks a customer from saving their settings. Exception, on
// purpose: setting a pay rule (employees.fixed_paid_*) fails CLOSED, because it changes payroll.
// Do not "fix" that to match.
async function planRpc(fn: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}
async function validateWritePayload(
  table: string, body: unknown, caller: Caller,
): Promise<WriteViolation | null> {
  const rows: Record<string, unknown>[] = Array.isArray(body)
    ? body as Record<string, unknown>[]
    : (body && typeof body === 'object' ? [body as Record<string, unknown>] : []);
  if (!rows.length) return null;

  // Resolved lazily — most writes only need the company list.
  let companies: Set<string> | null = null;
  let sites: Set<string> | null = null;
  let employees: Set<string> | null = null;
  let adminIds: Set<string> | null = null;
  let labels: Set<string> | null = null;

  const companyIds = async () => {
    if (!companies) companies = new Set(await ownedCompanyIds(caller.primaryAdminId));
    return companies;
  };
  const siteIds = async () => {
    if (!sites) {
      const cs = [...(await companyIds())];
      sites = cs.length ? await idList(`sites?company_id=in.(${cs.join(',')})&select=id`) : new Set();
    }
    return sites;
  };
  const employeeIds = async () => {
    if (!employees) {
      const cs = [...(await companyIds())];
      employees = cs.length ? await idList(`employees?company_id=in.(${cs.join(',')})&select=id`) : new Set();
    }
    return employees;
  };
  const labelIds = async () => {
    if (!labels) {
      const cs = [...(await companyIds())];
      labels = cs.length ? await idList(`work_labels?company_id=in.(${cs.join(',')})&select=id`) : new Set();
    }
    return labels;
  };
  // The caller, the account owner, and everyone delegated under that owner.
  const teamIds = async () => {
    if (!adminIds) {
      adminIds = await idList(`admins?parent_admin_id=eq.${caller.primaryAdminId}&select=id`);
      adminIds.add(caller.adminId);
      adminIds.add(caller.primaryAdminId);
    }
    return adminIds;
  };

  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

  for (const row of rows) {
    const co = str(row.company_id);
    if (co && !(await companyIds()).has(co)) return { field: 'company_id', reason: 'tenant' };

    const site = str(row.site_id);
    if (site && !(await siteIds()).has(site)) return { field: 'site_id', reason: 'tenant' };

    for (const key of ['employee_id', 'emp_id']) {
      const emp = str(row[key]);
      if (emp && !(await employeeIds()).has(emp)) return { field: key, reason: 'tenant' };
    }

    // A shift/punch may only be tagged with one of the caller's own labels.
    const lab = str(row.label_id);
    if (lab && !(await labelIds()).has(lab)) return { field: 'label_id', reason: 'tenant' };

    // A punch reference (missed-punch approval) must be a punch of the caller's own companies.
    const pid = str(row.punch_id);
    if (pid) {
      if (!TOKEN_RE.test(pid)) return { field: 'punch_id', reason: 'tenant' };
      const cs = [...(await companyIds())];
      const own = cs.length ? await restJson(`punches?id=eq.${pid}&company_id=in.(${cs.join(',')})&select=id&limit=1`) : [];
      if (!own || !own.length) return { field: 'punch_id', reason: 'tenant' };
    }

    // An invitation lists the sites a manager is to be given (accept_invitation inserts manager_sites for
    // each); every one must be a site of the caller's own account.
    if (table === 'invitations' && row.site_ids !== undefined && row.site_ids !== null) {
      if (!Array.isArray(row.site_ids)) return { field: 'site_ids', reason: 'tenant' };
      for (const sid of row.site_ids as unknown[]) {
        if (typeof sid !== 'string' || !(await siteIds()).has(sid)) return { field: 'site_ids', reason: 'tenant' };
      }
    }

    // admin-ish references must stay inside the caller's own account
    for (const key of ['admin_id', 'inviter_admin_id', 'manager_id', 'parent_admin_id', 'reviewed_by', 'created_by', 'requester_id', 'target_admin_id']) {
      const a = str(row[key]);
      if (a && !(await teamIds()).has(a)) return { field: key, reason: 'tenant' };
    }

    // Plan limits. Overtime tracking, evening hours and automatic payroll recipients are Starter-and-up
    // (a Free account previews them for a while); lunch breaks and visitor check-in are Growth-and-up.
    // The browser already locks these controls; this is what stops a hand-made request.
    if (table === 'companies') {
      const wantsPaid = row.track_overtime === true || (row.evening_start != null && row.evening_start !== '');
      const wantsGrowth = row.track_lunch_breaks === true || row.visitor_checkin_enabled === true || row.arrival_prompts_enabled === true;
      // (Comped accounts carry the 'unlimited' plan. Exemptions by company name are gone: anyone could pick a name.)
      if (wantsPaid || wantsGrowth) {
        if (wantsPaid && (await planRpc('has_paid_features', { p_admin: caller.primaryAdminId })) === false) {
          return { field: row.track_overtime === true ? 'track_overtime' : 'evening_start', reason: 'plan' };
        }
        if (wantsGrowth) {
          const rank = await planRpc('admin_plan_rank', { p_admin: caller.primaryAdminId });
          if (typeof rank === 'number' && rank < 2) {
            return {
              field: row.track_lunch_breaks === true ? 'track_lunch_breaks'
                : row.visitor_checkin_enabled === true ? 'visitor_checkin_enabled' : 'arrival_prompts_enabled',
              reason: 'plan',
            };
          }
        }
      }
    }
    // Arrival reminders per employee are Growth-and-up too (portal_arrival_status checks the plan again live).
    if (table === 'employees' && row.arrival_prompts_enabled === true) {
      const rank = await planRpc('admin_plan_rank', { p_admin: caller.primaryAdminId });
      if (typeof rank === 'number' && rank < 2) return { field: 'arrival_prompts_enabled', reason: 'plan' };
    }
    // Fixed paid time per shift (per employee) is Growth-and-up. Switching it OFF (both null) is always
    // allowed, so a downgraded account can still remove it. Shape is checked here too (the database has the
    // same constraints): minutes 5..720 and a YYYY-MM-DD start date, both set or both null, sent together.
    if (table === 'employees' && ('fixed_paid_minutes' in row || 'fixed_paid_from' in row)) {
      const m = row.fixed_paid_minutes, f = row.fixed_paid_from;
      if (!('fixed_paid_minutes' in row) || !('fixed_paid_from' in row)) return { field: 'fixed_paid_minutes', reason: 'invalid' };
      if ((m === null) !== (f === null)) return { field: 'fixed_paid_minutes', reason: 'invalid' };
      if (m !== null) {
        if (typeof m !== 'number' || !Number.isInteger(m) || m < 5 || m > 720) return { field: 'fixed_paid_minutes', reason: 'invalid' };
        if (typeof f !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(f) || isNaN(Date.parse(f + 'T00:00:00Z'))
            || new Date(f + 'T00:00:00Z').toISOString().slice(0, 10) !== f) return { field: 'fixed_paid_from', reason: 'invalid' };
        const rank = await planRpc('admin_plan_rank', { p_admin: caller.primaryAdminId });
        if (typeof rank !== 'number' || rank < 2) return { field: 'fixed_paid_minutes', reason: 'plan' };
      }
    }
    if ((table === 'report_recipients' || table === 'time_off') && co &&
        (await planRpc('company_has_paid_features', { p_company: co })) === false) {
      return { field: 'company_id', reason: 'plan' };
    }
    // The employee portal (invitations, access) is a paid feature too. Revoking access sends no employee_id, so
    // it is never blocked.
    if (table === 'employee_portal') {
      const portalEmp = str(row.employee_id);
      if (portalEmp) {
        const owner = (await restJson(`employees?id=eq.${portalEmp}&select=company_id&limit=1`))?.[0];
        if (owner?.company_id && (await planRpc('company_has_paid_features', { p_company: owner.company_id as string })) === false) {
          return { field: 'employee_id', reason: 'plan' };
        }
      }
    }

    // Entitlements are billing state, not user data. The tenant scope above lets an admin write
    // to their OWN admins row, which is correct for a name or a co-admin's status -- but it also
    // meant a session holder could PATCH scheduling_addon or plan and grant themselves paid
    // features outright. These columns are writable only by Stripe webhooks and server-side
    // actions running under the service role, both of which bypass this check, and by super
    // admins, who are exempt from validateWritePayload entirely.
    if (table === 'admins') {
      for (const key of ENTITLEMENT_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(row, key)) return { field: key, reason: 'entitlement' };
      }
      // ...and nobody promotes themselves to super_admin through the co-admin editor.
      if (str(row.role) === 'super_admin') return { field: 'role', reason: 'entitlement' };
    }
  }
  return null;
}

// Columns on `admins` that a client session may never write. Changing any of these is either a
// billing event (Stripe webhook), a server-side action, or a super-admin operation.
const ENTITLEMENT_FIELDS = [
  'plan', 'scheduling_addon', 'scheduling_trial_ends_at', 'extra_seats',
  'stripe_customer_id', 'stripe_subscription_id', 'verified', 'password', 'unsub_token',
];

// Tables scoped to a tenant by their company_id column.
const COMPANY_SCOPED = new Set(['sites', 'employees', 'punches', 'missed_punch_requests', 'invitations', 'holidays', 'shifts', 'time_off', 'report_recipients', 'kiosk_devices', 'visitors', 'work_labels', 'employee_sites']);

// Fields a kiosk (no admin session) may set when checking a visitor out. Nothing else — a kiosk
// checking someone out must never be able to rewrite who they are, only that they've left.
const VISITOR_CHECKOUT_FIELDS = new Set(['checked_out_at']);
// Everything a clock-in tablet gets to see of a visitor and of an employee. A new column is hidden until it is added here.
const KIOSK_VISITOR_COLS = ['id', 'full_name', 'company_name', 'checked_in_at', 'checked_out_at', 'site_id'];
const KIOSK_EMPLOYEE_COLS = ['id', 'name', 'dept', 'emp_code', 'company_id', 'site_id', 'active', 'photo_url'];
const KIOSK_VISITORS_PER_SITE_HOUR = 200;

// Ownership constraint to AND onto a read/update/delete filter for `table`. '' = not scoped here.
function tenantScopeFilter(table: string, caller: Caller, owned: string[]): string {
  if (COMPANY_SCOPED.has(table)) {
    // Empty owned → a sentinel uuid that matches no row (deny), keeping in.() syntactically valid.
    return `company_id=in.(${owned.length ? owned.join(',') : '00000000-0000-0000-0000-000000000000'})`;
  }
  if (table === 'companies') return `admin_id=eq.${caller.primaryAdminId}`;
  // admins tenant view: the caller's own row, the primary (parent) admin's row, and everyone
  // under the same primary. Including the primary's own row is essential — co-admins/managers
  // read their parent admin for plan/permissions (C.primaryAdmin).
  if (table === 'admins')    return `or=(id.eq.${caller.adminId},id.eq.${caller.primaryAdminId},parent_admin_id.eq.${caller.primaryAdminId})`;
  return '';
}

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PATCH', 'DELETE']);
const TABLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;
// Session tokens, site ids and other opaque ids: letters, digits, '-' and '_' only. Nothing that
// could add a query parameter, a filter operator or a path segment when interpolated into a URL.
const TOKEN_RE = /^[A-Za-z0-9_-]{1,200}$/;
function safeDecode(s: string): string { try { return decodeURIComponent(s); } catch { return s; } }
// PostgREST resource embedding (select=*,employee_portal(*)) lets a caller pull columns from other
// tables through foreign keys, including ones this proxy never intended to expose. Client `select`
// parameters are only honoured when they are a plain column list. The parameter NAME is decoded
// first because PostgREST decodes it too (%73elect is "select").
function sanitizeSelect(filter: string): string {
  if (!filter) return filter;
  return filter.split('&').filter(p => {
    const i = p.indexOf('=');
    const key = safeDecode(i < 0 ? p : p.slice(0, i));
    if (key !== 'select' && key !== 'order') return true;
    const val = safeDecode(i < 0 ? '' : p.slice(i + 1));
    // `order` may also reach into related tables (order=employee_portal(password_hash)), which would
    // leak how hidden values compare; only plain "column.direction" lists are honoured.
    return key === 'order' ? /^[A-Za-z0-9_.,]+$/.test(val) : /^[A-Za-z0-9_,*]+$/.test(val);
  }).join('&');
}

// Whether a (sanitised) filter carries the caller's own column list. When it does, that list is the
// only projection sent upstream and `select=*` is NOT added: with both present PostgREST honours
// whichever comes first, so a caller that asked for fewer columns (the admin app asks for visitors
// without phone and email) must never depend on parameter order or on that undocumented habit.
// The parameter name is decoded as PostgREST decodes it (%73elect is "select").
function hasClientSelect(filter: string): boolean {
  if (!filter) return false;
  return filter.split('&').some(p => safeDecode(p.split('=')[0]) === 'select');
}

// Pre-auth: single equality lookup with no compound conditions.
// Covers login (email=eq.), invite acceptance (token=eq.), and
// specific-id lookups (id=eq.) needed before a session exists.
function isPreAuthAllowed(table: string, filter: string): boolean {
  if (!filter || !filter.includes('=eq.')) return false;
  // Strip select= projections and verified=eq.true before checking for compound conditions
  const parts = filter.split('&').filter(p =>
    !p.startsWith('select=') && p !== 'verified=eq.true'
  );
  if (parts.length !== 1) return false;
  const condition = parts[0];
  if (table === 'admins')      return condition.startsWith('email=eq.') || condition.startsWith('id=eq.');
  if (table === 'invitations') return condition.startsWith('token=eq.');
  return false;
}

// Strip sensitive admin fields. Password is always removed, and so are invitation credentials and
// onboarding bookkeeping: nothing in the apps reads them back, and invite_token is a bearer credential.
// Stripe fields and the unsubscribe token are kept only on the caller's OWN row (decided per returned
// row, not by looking for the caller's id inside the request's filter text).
// A super admin (the owner) also keeps the Stripe ids on every row: the Accounts tab needs them to tell a
// paying account from a comped one. Nobody else gets another account's.
function stripAdminRows(rows: unknown[], sessionId: string | null, callerIsSuper = false): unknown[] {
  return rows.map(row => {
    if (typeof row !== 'object' || row === null) return row;
    const r = { ...(row as Record<string, unknown>) };
    const isSelf = !!sessionId && r['id'] === sessionId;
    delete r['password'];
    delete r['invite_token'];
    delete r['invite_expires_at'];
    delete r['invite_used_at'];
    delete r['invite_site_ids'];
    delete r['onboarding_emails_sent'];
    if (!isSelf) {
      if (!callerIsSuper) {
        delete r['stripe_customer_id'];
        delete r['stripe_subscription_id'];
      }
      // The unsubscribe token silences that admin's digest from an unauthenticated link, so a
      // co-admin reading the team list must not be able to lift their owner's out of the API.
      delete r['unsub_token'];
    }
    return r;
  });
}

// A manager reads the account's admins rows only for the owner's plan (what their own pages unlock) and for names.
// Until 2026-11-28 they got every column of the owner's and the other admins' rows: email, last login, sign-up
// source, newsletter status, notification settings. Now every row but their own keeps only these columns.
const MANAGER_VISIBLE_ADMIN_COLS = ['id', 'name', 'first_name', 'last_name', 'role', 'status', 'parent_admin_id',
  'plan', 'extra_seats', 'scheduling_addon', 'scheduling_trial_ends_at', 'created_at'];
function managerAdminRows(rows: unknown[], selfId: string): unknown[] {
  return rows.map(row => {
    if (typeof row !== 'object' || row === null) return row;
    const r = row as Record<string, unknown>;
    if (r['id'] === selfId) return r;
    const out: Record<string, unknown> = {};
    for (const k of MANAGER_VISIBLE_ADMIN_COLS) if (k in r) out[k] = r[k];
    return out;
  });
}

// A request with no session may look an admin up before login (the sign-in, set-password and invitation
// screens, and the registration e-mail check). It used to get the whole row. Now: a lookup by e-mail
// learns only that the address exists, a lookup by id gets the handful of columns the sign-in screens
// build a session from. Nothing else (no billing ids, last login, tokens, counters).
const PREAUTH_ADMIN_COLS = ['id', 'name', 'email', 'role', 'plan', 'status', 'parent_admin_id', 'extra_seats', 'scheduling_addon', 'scheduling_trial_ends_at'];
function preAuthAdminRows(rows: unknown[], filter: string): unknown[] {
  const byEmail = filter.split('&').some(p => p.startsWith('email=eq.'));
  return rows.map(row => {
    if (typeof row !== 'object' || row === null) return row;
    const r = row as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of (byEmail ? ['email'] : PREAUTH_ADMIN_COLS)) if (k in r) out[k] = r[k];
    return out;
  });
}

// Strip employee_portal fields no admin client ever legitimately reads: password_hash is a
// bcrypt hash with no use outside portal_login/activate_employee_portal (both direct RPCs, not
// this path), and invite_token is a bearer credential — the admin re-invites by writing a new
// one (sendEmpPortalInvite in index.html), never by reading the current one back.
function stripPortalRows(rows: unknown[]): unknown[] {
  return rows.map(row => {
    if (typeof row !== 'object' || row === null) return row;
    const r = { ...(row as Record<string, unknown>) };
    delete r['password_hash'];
    delete r['invite_token'];
    return r;
  });
}

// Columns the responses above strip (from some or all callers). A filter, an or=/and= tree, an order or an upsert
// target that names one of them turns the response into a yes/no answer about the hidden value:
// "id=eq.<owner>&password=like.$2a$10$a*" returns the row or not, so a co-admin could rebuild the owner's hash one
// character at a time (audit E-03, 2026-12-19). Refused for every caller. Naming them in select= is still allowed: it
// answers nothing (the strip removes them) and the pages select the Stripe ids and unsubscribe token on their own row.
const HIDDEN_COLS: Record<string, string[]> = {
  admins: ['password', 'invite_token', 'invite_expires_at', 'invite_used_at', 'invite_site_ids', 'onboarding_emails_sent',
    'unsub_token', 'stripe_customer_id', 'stripe_subscription_id'],
  employee_portal: ['password_hash', 'invite_token'],
  kiosk_devices: ['secret_hash'],
};
// Every identifier-like word in a parameter name or value, lower-cased, from the text as sent and as decoded once
// and twice (PostgREST decodes once; the second pass costs nothing and can only refuse more). Each %XX is decoded on
// its own, as PostgREST's lenient decoder does, so one stray '%' cannot switch decoding off for the rest. Backslashes
// are dropped first: inside a quoted name PostgREST reads \x as x ("pass\word" is password). Quoting, casts and JSON
// paths ("password", password::text, password->>x) all leave the bare word behind.
function lenientDecode(s: string): string { return s.replace(/%([0-9a-fA-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16))); }
function identWords(s: string): Set<string> {
  const out = new Set<string>();
  const once = lenientDecode(s), twice = lenientDecode(once);
  for (const t of [s, once, twice, safeDecode(s)]) {
    for (const w of t.replace(/\\/g, '').toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? []) out.add(w);
  }
  return out;
}
// The first hidden column a filter names, or null. The value is checked only where it holds column names: logic trees
// (or, and, not.or, not.and), order and on_conflict. A plain "col=op.value" value is data, never a column.
function hiddenColumnNamed(table: string, filter: string): string | null {
  const hidden = Object.hasOwn(HIDDEN_COLS, table) ? HIDDEN_COLS[table] : undefined;
  if (!hidden || !filter) return null;
  // A filter that does not decode cleanly is refused outright on these tables (no page sends one).
  try { decodeURIComponent(filter); } catch { return '(undecodable filter)'; }
  for (const part of filter.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    const rawVal = eq < 0 ? '' : part.slice(eq + 1);
    const keyWords = identWords(rawKey);
    for (const c of hidden) if (keyWords.has(c)) return c;
    const key = safeDecode(rawKey).trim().toLowerCase();
    const last = key.split('.').pop() ?? '';
    const isTree = last === 'or' || last === 'and';
    if (isTree || key === 'order' || key === 'on_conflict') {
      const valWords = identWords(rawVal);
      for (const c of hidden) if (valWords.has(c)) return c;
    }
  }
  return null;
}

// ── Kiosk helpers ─────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// A kiosk read is forced onto its own site, which REPLACES whatever the terminal asked for. That
// meant "this employee's shifts this week" came back as every shift at the site, any week, and the
// terminal's My Shifts panel showed other people's schedules. Keep the terminal's own narrowing
// clauses when they are a short list of well-formed ones: they can only shrink the result, never
// widen it beyond the site, so honouring them is strictly safer than ignoring them.
function kioskNarrowing(table: string, clientFilter: string): string {
  const keep: string[] = [];
  for (const part of clientFilter.split('&')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq), val = part.slice(eq + 1);
    if (table === 'shifts') {
      if (key === 'employee_id' && val.startsWith('eq.') && UUID_RE.test(val.slice(3))) keep.push(part);
      else if (key === 'shift_date') {
        const m = /^(eq|gte|lte)\.(.+)$/.exec(val);
        if (m && DATE_RE.test(m[2])) keep.push(part);
      } else if (key === 'order' && val === 'shift_date.asc,start_time.asc') keep.push(part);
    }
  }
  return keep.join('&');
}

// ── People who work at more than one site (employee_sites, 2026-12-24) ─────────────────────────────
// employees.site_id is the main site. The extra ones are read through the database's own functions, so the rule (same
// company, active, plan with the paid features) is written once. Both answer "no" when the database cannot say.
async function sharedAtSite(siteId: string): Promise<string[]> {
  if (!UUID_RE.test(siteId)) return [];
  const rows = await planRpc('_site_shared_employees', { p_site_id: siteId });
  return Array.isArray(rows) ? rows.filter((v): v is string => typeof v === 'string' && UUID_RE.test(v)).map((v) => v.toLowerCase()) : [];
}
async function worksAtSite(empId: string, mainSite: unknown, siteId: string): Promise<boolean> {
  if (mainSite === siteId) return true;
  return (await sharedAtSite(siteId)).includes(empId.toLowerCase());
}
// The people with more than one site whom a manager meets at their sites: `shared` have their main site elsewhere, `all`
// also holds the manager's own people who work elsewhere too. Both empty once the plan no longer includes it.
async function multiSitePeople(sites: string[]): Promise<{ shared: string[]; all: string[] }> {
  const ids = sites.filter((id) => UUID_RE.test(id));
  const rows = ids.length ? await planRpc('_sites_multi_people', { p_sites: ids }) : [];
  const ok = (Array.isArray(rows) ? rows as { employee_id: unknown; main_here: unknown }[] : [])
    .filter((r) => !!r && typeof r.employee_id === 'string' && UUID_RE.test(r.employee_id));
  return { shared: ok.filter((r) => r.main_here !== true).map((r) => r.employee_id as string), all: ok.map((r) => r.employee_id as string) };
}

function pickCols(row: Record<string, unknown>, cols: string[]): Record<string, unknown> {
  return Object.fromEntries(cols.filter(c => c in row).map(c => [c, row[c]]));
}

async function restJson(path: string): Promise<any[] | null> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` },
  });
  if (!r.ok) return null;
  const j = await r.json();
  return Array.isArray(j) ? j : null;
}

// A terminal polls its punches every minute or two, all day. It only needs to know who is clocked in
// and a little recent context, so instead of the latest 1000 rows (up to ~580 KB per refresh, per tablet)
// it gets the last 36 hours plus each person's latest punch, whatever its age (kiosk_recent_punches).
// Same columns, same newest-first order. Returns null if the function is unavailable, and the caller
// then falls back to the old read, so a missing migration can never leave a tablet without data.
async function kioskRecentPunches(siteId: string): Promise<unknown[] | null> {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/kiosk_recent_punches`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_site_id: siteId, p_hours: 36 }),
    });
    if (!r.ok) return null;
    const rows = await r.json();
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

// Scheduling is included in Growth, Business and Unlimited (since 2026-11-26). On Starter it is the paid add-on, or
// its free 14-day trial (an end date in the future, set once by start_scheduling_trial). One lookup on the owner's
// row. Same rule as the database's admin_scheduling_active and the website's hasSchedulingAddon: change all three.
const SCHEDULING_INCLUDED_PLANS = new Set(['growth', 'business', 'unlimited']);
async function schedulingActive(adminId: string): Promise<boolean> {
  const row = (await restJson(`admins?id=eq.${adminId}&select=plan,scheduling_addon,scheduling_trial_ends_at&limit=1`))?.[0];
  if (!row) return false;
  if (SCHEDULING_INCLUDED_PLANS.has(String(row.plan ?? ''))) return true;
  if (row.scheduling_addon) return true;
  const t = row.scheduling_trial_ends_at;
  return !!t && new Date(t as string).getTime() > Date.now();
}

// What a kiosk may know about work labels: its own company's, and only when that account has the
// Scheduling add-on. `mode` is the company's "labels at clock-in" setting (off / optional / required).
async function kioskLabelContext(siteId: string): Promise<{ companyId: string; addon: boolean; mode: string } | null> {
  const site = (await restJson(`sites?id=eq.${siteId}&select=company_id&limit=1`))?.[0];
  if (!site) return null;
  const co = (await restJson(`companies?id=eq.${site.company_id}&select=admin_id,punch_label_mode&limit=1`))?.[0];
  if (!co) return null;
  const addon = co.admin_id ? await schedulingActive(co.admin_id as string) : false;
  return { companyId: site.company_id as string, addon, mode: (co.punch_label_mode as string) || 'off' };
}

async function kioskLabelBelongs(siteId: string, labelId: string): Promise<boolean> {
  if (!UUID_RE.test(labelId)) return false;
  const lc = await kioskLabelContext(siteId);
  if (!lc) return false;
  const rows = await restJson(`work_labels?id=eq.${labelId}&company_id=eq.${lc.companyId}&select=id&limit=1`);
  return !!(rows && rows.length);
}

// ── Paged reads ───────────────────────────────────────────────────────────────

// PostgREST returns at most 1000 rows per request however large a limit the caller asks for, and
// does so silently. Every screen that reads a growing table (punches above all) was therefore one
// busy site away from quietly showing a truncated list. GETs are paged here instead, so no caller
// can be cut short: they get everything they asked for, or an explicit error -- never a quiet subset.
const PAGE_SIZE = 1000;
// Upper bound on what one request may pull back (~25 MB of JSON). Past it we refuse rather than
// truncate; the caller should narrow the date range.
const MAX_ROWS = 50000;

interface PagedResult { status: number; text: string }

async function getAllRows(table: string, filter: string, hdrs: Record<string, string>): Promise<PagedResult> {
  const rest: string[] = [];
  let wanted = Infinity, base = 0;
  for (const p of (filter ? filter.split('&') : []).filter(Boolean)) {
    if (p.startsWith('limit='))       { const n = parseInt(p.slice(6), 10);  if (n > 0) wanted = Math.min(wanted, n); }
    else if (p.startsWith('offset=')) { const n = parseInt(p.slice(7), 10);  if (n > 0) base = n; }
    else rest.push(p);
  }
  const projection = hasClientSelect(filter) ? [] : ['select=*'];
  const build = (extra: string[]) =>
    `${SUPABASE_URL}/rest/v1/${table}?${[...rest, ...extra, ...projection].join('&')}`;
  const offsetQ = (o: number) => (o > 0 ? [`offset=${o}`] : []);

  // Small, bounded reads (single-row lookups, kiosk windows) need no paging and no count.
  if (wanted <= PAGE_SIZE) {
    const r = await fetch(build(Number.isFinite(wanted) ? [`limit=${wanted}`, ...offsetQ(base)] : offsetQ(base)), { headers: hdrs });
    return { status: r.status, text: await r.text() };
  }

  // Multi-page read. Paging only works on a stable order, so fall back to the primary key when the
  // caller specified none.
  // A caller's own order (e.g. punched_at.desc) can tie -- two people punching in the same second --
  // and ties straddling a page boundary would duplicate or drop rows, so the primary key is
  // always the final tiebreaker.
  const ordAt = rest.findIndex(p => p.startsWith('order='));
  let order: string[];
  if (ordAt === -1) order = ['order=id.asc'];
  else {
    const o = rest.splice(ordAt, 1)[0];
    order = [/(^order=|,)id\./.test(o) ? o : `${o},id.asc`];
  }
  const first = await fetch(
    build([...order, `limit=${PAGE_SIZE}`, ...offsetQ(base)]),
    { headers: { ...hdrs, 'Prefer': 'count=exact' } },
  );
  const firstText = await first.text();
  if (!first.ok) return { status: first.status, text: firstText };
  const rows = JSON.parse(firstText);
  if (!Array.isArray(rows)) return { status: first.status, text: firstText };

  const total = parseInt((first.headers.get('content-range') || '').split('/')[1], 10);
  if (!Number.isFinite(total)) return { status: 200, text: firstText };
  const target = Math.min(wanted, total - base);
  if (target > MAX_ROWS) {
    return { status: 413, text: JSON.stringify({ error: `Too many records (${target}) for one request. Narrow the date range.` }) };
  }
  if (rows.length >= target || rows.length === 0) return { status: 200, text: firstText };

  // Use the page size the server actually honoured, in case its cap is below ours.
  const size = rows.length;
  const jobs: { offset: number; limit: number }[] = [];
  for (let got = size; got < target; got += size) {
    jobs.push({ offset: base + got, limit: Math.min(size, target - got) });
  }
  const all: unknown[] = rows;
  for (let i = 0; i < jobs.length; i += 6) {
    const batch = await Promise.all(jobs.slice(i, i + 6).map(async j => {
      const r = await fetch(build([...order, `limit=${j.limit}`, `offset=${j.offset}`]), { headers: hdrs });
      return { ok: r.ok, status: r.status, text: await r.text() };
    }));
    for (const b of batch) {
      if (!b.ok) return { status: b.status, text: b.text };
      all.push(...JSON.parse(b.text));
    }
  }
  return { status: 200, text: JSON.stringify(all) };
}

// ── Emails sent on behalf of a signed-in admin ───────────────────────────────────────────────
// The browser used to call send-verification directly with the public key, which meant anyone could
// make us send mail from noreply@punchclock.ca to any address with any wording. Now the browser asks
// *here*, with its session, and names a row (an invitation token, an employee, a join request). The
// server reads that row, checks it belongs to the caller's account, takes the recipient and every
// link from the row itself, and only then calls send-verification with the service key. Nothing the
// browser sends decides who gets the email or where its buttons point.
const NOTIFY_EMAIL = 'meissam.h.p@gmail.com';

function jsonResp(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
const strOf = (v: unknown, max = 200): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

// ── Private images (employee photos and company logos) ───────────────────────────────────────────
// The avatars and logos buckets are PRIVATE. photo_url / logo_url keep the stored, public-style value
// (.../storage/v1/object/public/<bucket>/<object>), which no longer opens by itself; every response that
// carries one hands the page a short-lived SIGNED url instead (minted here with the service key, many paths
// in one Storage call, cached per isolate so a kiosk that refreshes every 90 s does not cost a call each
// time). Whatever the page writes back (it may hold a signed url from an earlier read) is turned back into
// the stored form before it reaches the database, and must point at an object this account may use.
const IMG_SIGN_SECS = 4 * 3600;            // lifetime of a url handed to a page
const IMG_CACHE_MS = 20 * 60 * 1000;       // a cached url is reused for this long (so it always has >3 h left)
const IMG_EMAIL_SECS = 30 * 24 * 3600;     // lifetime of a logo url put into an email (opened days later)
const IMG_BUCKET_OF: Record<string, string> = { employees: 'avatars', companies: 'logos' };
const IMG_COL_OF: Record<string, string> = { employees: 'photo_url', companies: 'logo_url' };
const imgCache = new Map<string, { url: string; at: number }>();
const IMG_OBJECT_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

// Reads a stored or signed url of OUR storage into {bucket, path}; anything else gives null.
function parseImageRef(v: unknown): { bucket: string; path: string } | null {
  if (typeof v !== 'string' || v.length > 600) return null;
  const prefix = `${SUPABASE_URL}/storage/v1/object/`;
  if (!v.startsWith(prefix)) return null;
  const m = v.slice(prefix.length).split(/[?#]/)[0].match(/^(public|sign|authenticated)\/(avatars|logos)\/(.+)$/);
  if (!m || !IMG_OBJECT_RE.test(m[3]) || m[3].split('/').some((s) => s === '.' || s === '..')) return null;
  return { bucket: m[2], path: m[3] };
}
const canonicalImageUrl = (r: { bucket: string; path: string }) =>
  `${SUPABASE_URL}/storage/v1/object/public/${r.bucket}/${r.path}`;

// Signs the given objects, batching one Storage call per bucket. Returns "bucket/path" -> full signed url;
// objects that could not be signed are simply absent (the caller keeps the stored value, which then shows
// the page's initials fallback rather than failing the whole read).
async function signImages(refs: { bucket: string; path: string }[], secs = IMG_SIGN_SECS, useCache = true): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const now = Date.now();
  const need: Record<string, Set<string>> = {};
  for (const r of refs) {
    const key = `${r.bucket}/${r.path}`;
    const hit = useCache ? imgCache.get(key) : undefined;
    if (hit && now - hit.at < IMG_CACHE_MS) { if (hit.url) out.set(key, hit.url); continue; }
    (need[r.bucket] ||= new Set()).add(r.path);
  }
  for (const [bucket, set] of Object.entries(need)) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 3000);
      const res = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${bucket}`, {
        method: 'POST',
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresIn: secs, paths: [...set] }),
        signal: ctl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const rows = await res.json().catch(() => null);
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const rel = row && typeof row.signedURL === 'string' && !row.error ? row.signedURL : '';
        if (!rel || typeof row.path !== 'string') continue;
        const full = rel.startsWith('http') ? rel : `${SUPABASE_URL}/storage/v1${rel.startsWith('/') ? '' : '/'}${rel}`;
        const key = `${bucket}/${row.path}`;
        out.set(key, full);
        if (useCache) {
          if (imgCache.size > 2000) imgCache.clear();
          imgCache.set(key, { url: full, at: now });
        }
      }
    } catch (_e) { /* signing is best effort: the stored value is kept */ }
    // An object that could not be signed (deleted, or a failed call) is remembered for a while too, so a dangling
    // reference does not cost a Storage call on every 90 s terminal refresh.
    if (useCache) for (const pth of set) if (!out.has(`${bucket}/${pth}`)) imgCache.set(`${bucket}/${pth}`, { url: '', at: now });
  }
  return out;
}

// Replaces the stored url with a signed one on every row/object that has `col`.
async function signImageFields(items: Record<string, unknown>[], col: string): Promise<void> {
  const refs: { bucket: string; path: string }[] = [];
  for (const it of items) {
    const r = it && typeof it === 'object' ? parseImageRef(it[col]) : null;
    if (r) refs.push(r);
  }
  if (!refs.length) return;
  const signed = await signImages(refs);
  for (const it of items) {
    const r = it && typeof it === 'object' ? parseImageRef(it[col]) : null;
    const s = r ? signed.get(`${r.bucket}/${r.path}`) : undefined;
    if (s) it[col] = s;
  }
}

// A logo url good for 30 days, for an email. Empty string when it cannot be signed (the email then has no logo).
async function emailLogoUrl(stored: unknown): Promise<string> {
  const r = parseImageRef(stored);
  if (!r) return '';
  return (await signImages([r], IMG_EMAIL_SECS, false)).get(`${r.bucket}/${r.path}`) || '';
}

// Turns whatever photo_url / logo_url a write carries into the stored form and refuses anything that is not
// an object of this account's own: a url of ours, in the right bucket, either inside the folder of a company
// the caller owns (every upload since the buckets went private) or an older flat object this account already
// uses. Super admins are not tenant-scoped. Returns an error message, or null.
async function normaliseImageWrite(table: string, body: unknown, caller: Caller | null): Promise<string | null> {
  const col = IMG_COL_OF[table], bucket = IMG_BUCKET_OF[table];
  if (!col) return null;
  let owned: string[] | null = null;
  for (const row of bodyRows(body)) {
    if (!(col in row)) continue;
    const v = row[col];
    if (v === null || v === '') { row[col] = null; continue; }
    const ref = parseImageRef(v);
    if (!ref || ref.bucket !== bucket) return `Invalid ${col}`;
    row[col] = canonicalImageUrl(ref);
    if (caller && caller.role !== 'super_admin') {
      owned ||= await ownedCompanyIds(caller.primaryAdminId);
      const folder = ref.path.split('/')[0];
      if (ref.path.includes('/') && UUID_RE.test(folder)) {
        if (!owned.includes(folder)) return `Forbidden: ${col} does not belong to your account`;
      } else {
        const scope = table === 'companies' ? `admin_id=eq.${caller.primaryAdminId}`
          : `company_id=in.(${owned.length ? owned.join(',') : '00000000-0000-0000-0000-000000000000'})`;
        const used = await restJson(`${table}?${col}=eq.${encodeURIComponent(row[col] as string)}&${scope}&select=id&limit=1`);
        if (!used || !used.length) return `Forbidden: ${col} does not belong to your account`;
      }
    }
  }
  return null;
}

// Bounded, well-formed shifts only: whatever the browser sent, the email gets at most 60 rows of
// short text, real clock times and a real colour.
function cleanShifts(raw: unknown) {
  const rows = Array.isArray(raw) ? (raw as unknown[]).slice(0, 60) : [];
  return rows.map((r) => {
    const x = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
    const st = strOf(x.startTime, 5), en = strOf(x.endTime, 5);
    const col = strOf(x.labelColor, 7);
    return { day: strOf(x.day, 60), startTime: HHMM_RE.test(st) ? st : '', endTime: HHMM_RE.test(en) ? en : '',
      note: strOf(x.note, 200), label: strOf(x.label, 60), labelColor: HEX_RE.test(col) ? col : '' };
  });
}

// The one email a person at a kiosk can ask for without an admin session: "email me my schedule".
// It is tied to that kiosk's own site, needs the employee's PIN (checked here, not in the browser),
// sends to the address on file (or, when none is on file, the address they typed, once), and is
// rate-limited so it cannot be used as a mail cannon.
const KIOSK_EMAIL_PER_EMPLOYEE_HOUR = 5;
const KIOSK_EMAIL_PER_SITE_HOUR = 60;
const EMAIL_SCHEDULE_PER_ADMIN_HOUR = 300;
const EMAIL_OTHER_PER_ADMIN_HOUR = 30;
const EMAIL_SHAPE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;
async function sendKioskScheduleEmail(siteId: string, rawBody: unknown): Promise<Response> {
  const b = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  if (strOf(b.type, 40) !== 'schedule') return jsonResp({ ok: false, error: 'Unauthorized' }, 401);
  if (!(await verifySite(siteId))) return jsonResp({ ok: false, error: 'Unauthorized' }, 401);
  const empId = strOf(b.employee_id, 60).toLowerCase();   // one spelling: wrong PINs are counted per id
  if (!UUID_RE.test(empId)) return jsonResp({ ok: false, error: 'Invalid employee' }, 400);
  const pin = strOf(b.pin, 8);
  if (!/^\d{4}$/.test(pin)) return jsonResp({ ok: false, error: 'PIN required' }, 400);
  // Wrong guesses are throttled exactly like the punch PIN: this check was an open PIN oracle.
  const attempt = await pinAttemptStart(siteId, empId);
  if (attempt.locked) return jsonResp({ ok: false, error: 'Too many wrong PINs. Please wait a few minutes.' }, 429);
  const emp = (await restJson(`employees?id=eq.${empId}&select=id,name,email,pin,site_id&limit=1`))?.[0];
  // Same answer for "no such employee", "employee at another site" and "wrong PIN": nothing to probe.
  if (!emp || !emp.pin || String(emp.pin) !== pin || !(await worksAtSite(empId, emp.site_id, siteId))) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
  await pinAttemptClear(attempt.id);

  const since = new Date(Date.now() - 3600 * 1000).toISOString();
  const perEmp = await restJson(`audit_log?event=eq.email_sent:schedule_kiosk&filter=eq.emp:${empId}&at=gte.${since}&select=id`);
  const perSite = await restJson(`audit_log?event=eq.email_sent:schedule_kiosk&table_name=eq.site:${siteId}&at=gte.${since}&select=id`);
  if ((perEmp?.length ?? 0) >= KIOSK_EMAIL_PER_EMPLOYEE_HOUR || (perSite?.length ?? 0) >= KIOSK_EMAIL_PER_SITE_HOUR) {
    return jsonResp({ ok: false, error: 'Too many emails requested. Please try again later.' }, 429);
  }
  const onFile = strOf(emp.email, 200).toLowerCase();
  const to = onFile || strOf(b.email, 200).toLowerCase();
  if (!EMAIL_SHAPE.test(to)) return jsonResp({ ok: false, error: 'Please enter a valid email address.' }, 400);
  const payload = { email: to, name: emp.name || to, type: 'schedule', weekLabel: strOf(b.weekLabel, 60),
    shifts: cleanShifts(b.shifts), lang: b.lang === 'fr' ? 'fr' : 'en' };
  try {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/send-verification`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || data.success !== true) return jsonResp({ ok: false, error: (data && data.error) || 'Could not send the email' }, 502);
    logAudit(null, 'email_sent:schedule_kiosk', `site:${siteId}`, 'POST', `emp:${empId}`);
    return jsonResp({ ok: true });
  } catch {
    return jsonResp({ ok: false, error: 'Could not send the email' }, 502);
  }
}

async function sendEmailAction(caller: Caller, rawBody: unknown): Promise<Response> {
  const b = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const type = strOf(b.type, 40);
  const dry = b.dry_run === true;
  const isSuper = caller.role === 'super_admin';
  const one = async (path: string) => (await restJson(path))?.[0] ?? null;
  const ownsCompany = async (companyId: unknown) =>
    isSuper || (typeof companyId === 'string' && (await ownedCompanyIds(caller.primaryAdminId)).includes(companyId));
  const me = async () => (await one(`admins?id=eq.${caller.adminId}&select=name,email,plan,created_at&limit=1`)) as
    { name?: string; email?: string; plan?: string; created_at?: string } | null;
  const lang = b.lang === 'fr' ? 'fr' : 'en';

  let payload: Record<string, unknown>;

  if (type === 'invitation') {
    const token = strOf(b.token, 60);
    if (!UUID_RE.test(token)) return jsonResp({ ok: false, error: 'Invalid invitation' }, 400);
    const inv = await one(`invitations?token=eq.${token}&select=email,role,company_id,status,expires_at&limit=1`);
    if (!inv || inv.status !== 'pending') return jsonResp({ ok: false, error: 'Invitation not found' }, 404);
    if (inv.expires_at && new Date(inv.expires_at) < new Date()) return jsonResp({ ok: false, error: 'Invitation has expired' }, 400);
    if (!(await ownsCompany(inv.company_id))) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    const co = await one(`companies?id=eq.${inv.company_id}&select=name&limit=1`);
    const m = await me();
    payload = { email: inv.email, name: inv.email, type: 'invitation', inviterName: m?.name || m?.email || 'Your administrator',
      companyName: co?.name || '', role: inv.role, token };

  } else if (type === 'employee_invite') {
    const empId = strOf(b.employee_id, 60);
    if (!UUID_RE.test(empId)) return jsonResp({ ok: false, error: 'Invalid employee' }, 400);
    const emp = await one(`employees?id=eq.${empId}&select=id,name,company_id&limit=1`);
    if (!emp) return jsonResp({ ok: false, error: 'Employee not found' }, 404);
    if (!(await ownsCompany(emp.company_id))) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    if ((await planRpc('company_has_paid_features', { p_company: emp.company_id as string })) === false) {
      return jsonResp({ ok: false, error: 'The employee portal is part of the paid plans' }, 403);
    }
    const portal = await one(`employee_portal?employee_id=eq.${empId}&select=email,invite_token,token_expires_at,status&limit=1`);
    if (!portal || portal.status !== 'invited' || !portal.invite_token || !portal.email) {
      return jsonResp({ ok: false, error: 'No pending portal invitation for this employee' }, 409);
    }
    const co = await one(`companies?id=eq.${emp.company_id}&select=name,logo_url&limit=1`);
    payload = { type: 'employee_invite', email: portal.email, name: emp.name || portal.email,
      portalUrl: `https://www.punchclock.ca/employee.html?token=${encodeURIComponent(portal.invite_token)}`,
      lang, companyName: co?.name || '', logoUrl: await emailLogoUrl(co?.logo_url) };

  } else if (type === 'join_approved' || type === 'join_denied') {
    const reqId = strOf(b.request_id, 60);
    if (!UUID_RE.test(reqId)) return jsonResp({ ok: false, error: 'Invalid request' }, 400);
    const jr = await one(`join_requests?id=eq.${reqId}&select=requester_email,requester_name,target_admin_id,status&limit=1`);
    if (!jr) return jsonResp({ ok: false, error: 'Request not found' }, 404);
    if (!(isSuper || jr.target_admin_id === caller.primaryAdminId || jr.target_admin_id === caller.adminId)) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    }
    const wanted = type === 'join_approved' ? 'approved' : 'denied';
    if (jr.status !== wanted || !jr.requester_email) return jsonResp({ ok: false, error: `This request is not ${wanted}` }, 409);
    if (type === 'join_approved') {
      const m = await me();
      payload = { email: jr.requester_email, name: jr.requester_name || jr.requester_email, type: 'join_approved', adminName: m?.name || m?.email || 'your administrator' };
    } else {
      const target = await one(`admins?id=eq.${jr.target_admin_id}&select=name&limit=1`);
      const co = await one(`companies?admin_id=eq.${jr.target_admin_id}&select=name&order=created_at.asc&limit=1`);
      payload = { email: jr.requester_email, name: jr.requester_name || jr.requester_email, type: 'join_request_denied',
        companyName: co?.name || '', adminName: target?.name || '' };
    }

  } else if (type === 'schedule') {
    const empId = strOf(b.employee_id, 60);
    if (!UUID_RE.test(empId)) return jsonResp({ ok: false, error: 'Invalid employee' }, 400);
    const emp = await one(`employees?id=eq.${empId}&select=id,name,email,company_id&limit=1`);
    if (!emp) return jsonResp({ ok: false, error: 'Employee not found' }, 404);
    if (!(await ownsCompany(emp.company_id))) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    const to = strOf(emp.email, 200).toLowerCase();
    if (!to) return jsonResp({ ok: false, error: 'This employee has no email address' }, 400);
    payload = { email: to, name: emp.name || to, type: 'schedule', weekLabel: strOf(b.weekLabel, 60), shifts: cleanShifts(b.shifts), lang };

  } else if (type === 'new_account_notification') {
    // A notice to us, built entirely from the caller's own account row, and only in the first
    // minutes after the account exists: it cannot be replayed later or aimed at anyone else.
    const m = await me();
    if (!m || !m.created_at || Date.now() - new Date(m.created_at).getTime() > 30 * 60 * 1000) {
      return jsonResp({ ok: false, error: 'Not available' }, 403);
    }
    const plan = (m.plan || 'free').toString();
    payload = { email: NOTIFY_EMAIL, name: m.name || m.email || 'New account', type: 'new_account_notification',
      userEmail: m.email || '', plan: plan.charAt(0).toUpperCase() + plan.slice(1), regType: 'New Company',
      timestamp: new Date().toLocaleString('en-CA', { timeZone: 'America/Toronto' }) };

  } else {
    return jsonResp({ ok: false, error: 'Unknown email type' }, 400);
  }

  // Rate limit per signed-in admin. Real use is a few invitations, or one schedule per employee (a
  // 60-person schedule is 60 emails), so those get a high ceiling; a stolen session or a script
  // gets neither. If the count cannot be read the email is sent: bookkeeping never blocks a customer.
  if (!dry && !isSuper) {
    const since = new Date(Date.now() - 3600 * 1000).toISOString();
    const recent = await restJson(`audit_log?admin_id=eq.${caller.adminId}&event=like.email_sent:*&at=gte.${since}&select=event&limit=500`);
    if (Array.isArray(recent)) {
      const schedules = recent.filter((r: { event?: string }) => r.event === 'email_sent:schedule').length;
      const others = recent.length - schedules;
      const tooMany = type === 'schedule' ? schedules >= EMAIL_SCHEDULE_PER_ADMIN_HOUR : others >= EMAIL_OTHER_PER_ADMIN_HOUR;
      if (tooMany) return jsonResp({ ok: false, error: 'Too many emails sent in the last hour. Please try again later.' }, 429);
    }
  }

  try {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/send-verification`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(dry ? { 'x-dry-run': '1' } : {}) },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || data.success !== true) {
      return jsonResp({ ok: false, error: (data && data.error) || 'Could not send the email' }, 502);
    }
    logAudit(caller.adminId, dry ? `email_dry_run:${type}` : `email_sent:${type}`);
    return dry ? jsonResp({ ok: true, dry: true, to: data.to, subject: data.subject, html: data.html }) : jsonResp({ ok: true });
  } catch {
    return jsonResp({ ok: false, error: 'Could not send the email' }, 502);
  }
}

// ── Kiosk PIN proof ───────────────────────────────────────────────────────────────────────────
// The PIN used to be shipped to every tablet (and to anyone holding the site id) and compared in the
// browser. Now the browser sends the PIN HERE, this function compares it against the database,
// throttles wrong guesses, and answers with a short-lived proof bound to that employee and that site.
// A kiosk punch is only accepted with a valid proof, so knowing a site id and an employee id is no
// longer enough to write punches. The proof is an HMAC under a key derived from the service key (it
// never leaves this function), so no new secret has to be stored.
// Strict kiosk mode (no PINs or emails sent to terminals, a PIN proof required for every kiosk punch)
// applies to every request from a moment in time. Before it, only clients that announce `kioskV: 2`
// get it, so tablets still running the previous page keep working while they update themselves
// (they check for a new version every 30 seconds). Pages from before this change stop punching
// after that moment until they reload. The moment is read from internal_secrets key
// 'kiosk_strict_from' (an ISO timestamp, cached for a minute) so it can be set without a redeploy;
// if the row is missing, the built-in fallback below applies, so strict mode can never stay off.
const KIOSK_STRICT_FALLBACK = Date.parse('2026-11-01T12:46:00Z');
let _strictCache = { at: 0, from: KIOSK_STRICT_FALLBACK };
async function kioskStrictFrom(): Promise<number> {
  if (Date.now() - _strictCache.at < 60_000) return _strictCache.from;
  let from = KIOSK_STRICT_FALLBACK;
  try {
    const v = (await restJson(`internal_secrets?key=eq.kiosk_strict_from&select=value&limit=1`))?.[0]?.value;
    const t = v ? Date.parse(String(v)) : NaN;
    if (Number.isFinite(t)) from = t;
  } catch { /* keep the fallback */ }
  _strictCache = { at: Date.now(), from };
  return from;
}
const PIN_PROOF_TTL_MS = 120_000;
const PIN_ATTEMPTS_PER_EMPLOYEE = 5;
const PIN_ATTEMPTS_PER_SITE = 40;
const PIN_WINDOW_MS = 10 * 60 * 1000;
let _pinKeyP: Promise<CryptoKey> | null = null;
function pinKey(): Promise<CryptoKey> {
  if (!_pinKeyP) {
    _pinKeyP = crypto.subtle.importKey('raw', new TextEncoder().encode('kiosk-pin-proof-v1:' + SERVICE_KEY),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }
  return _pinKeyP;
}
function b64url(buf: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function pinProofSig(empId: string, siteId: string, exp: number): Promise<string> {
  return b64url(await crypto.subtle.sign('HMAC', await pinKey(), new TextEncoder().encode(`${empId}.${siteId}.${exp}`)));
}
async function mintPinProof(empId: string, siteId: string): Promise<string> {
  const exp = Date.now() + PIN_PROOF_TTL_MS;
  return `${exp}.${await pinProofSig(empId, siteId, exp)}`;
}
async function verifyPinProof(proof: unknown, empId: string, siteId: string): Promise<boolean> {
  if (typeof proof !== 'string' || proof.length > 200) return false;
  const dot = proof.indexOf('.');
  if (dot < 1) return false;
  const exp = Number(proof.slice(0, dot));
  if (!Number.isFinite(exp) || exp < Date.now() || exp > Date.now() + PIN_PROOF_TTL_MS + 5000) return false;
  const want = await pinProofSig(empId, siteId, exp);
  const got = proof.slice(dot + 1);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

// ── Kiosk rows are built by the server (2026-12-19, audit E-01) ────────────────────────────────────────
// A PIN proof only says "this person is at this terminal now". It must not let them choose WHEN or HOW the punch is
// recorded, so a kiosk insert keeps only the fields below; the company, names, site, source and review flags come from
// the server, and punched_at is the database's now(). The wall-clock date and time the tablet sends are kept only when
// they look like a correct clock in some real time zone (UTC-12 to UTC+14, within 3 minutes of a quarter-hour offset);
// otherwise the server's time in the company's zone is stored and the punch is flagged time_mismatch for review.
const KIOSK_GEO_STATUS = new Set(['kiosk', 'ok', 'outside', 'unavailable', 'skipped']);
// Fields the shipped clients send that the server now sets itself: dropping them is expected and not logged.
const KIOSK_SERVER_SET = new Set(['company_id', 'emp_name', 'site_id', 'site_name', 'status']);
const KIOSK_CLOCK_SLACK_MIN = 3;
const finiteIn = (v: unknown, lo: number, hi: number): number | undefined =>
  (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi) ? v : undefined;
const DATE_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WALL_TIME_RE = /^([01]\d|2[0-4]):([0-5]\d)(?::([0-5]\d))?$/;

// British Columbia and Alberta stopped changing their clocks on 2026-11-01. A tablet with an older time zone table still
// goes back an hour in winter, so its wall clock is an hour early. Such a tablet names its zone; when that is the zone of
// its company, the time stored is this server's own clock there (also right when someone moved the tablet's clock by hand).
// Otherwise the tablet's own time is kept: a company that has not chosen its zone, a site in another province, or a BC
// tablet that someone set to "Calgary" to get the right time. The two US names are what a computer or tablet with a US
// region says in the same places.
const KIOSK_FIXED_ZONE = new Map([
  ['America/Vancouver', 'America/Dawson_Creek'], ['Canada/Pacific', 'America/Dawson_Creek'], ['America/Los_Angeles', 'America/Dawson_Creek'],
  ['America/Edmonton', 'America/Swift_Current'], ['Canada/Mountain', 'America/Swift_Current'], ['America/Denver', 'America/Swift_Current'],
]);

function kioskWallTimeOk(date: unknown, time: unknown, nowMs = Date.now()): boolean {
  const d = typeof date === 'string' ? DATE_PARTS_RE.exec(date) : null;
  const t = typeof time === 'string' ? WALL_TIME_RE.exec(time) : null;
  if (!d || !t) return false;
  const wall = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1] % 24, +t[2], +(t[3] || 0));
  if (!Number.isFinite(wall) || new Date(wall).getUTCDate() !== +d[3] || new Date(wall).getUTCMonth() !== +d[2] - 1) return false;
  const diffMin = (wall - nowMs) / 60000;
  if (diffMin < -12 * 60 - KIOSK_CLOCK_SLACK_MIN || diffMin > 14 * 60 + KIOSK_CLOCK_SLACK_MIN) return false;
  return Math.abs(diffMin - Math.round(diffMin / 15) * 15) <= KIOSK_CLOCK_SLACK_MIN;
}

function wallNowIn(tz: string, nowMs = Date.now()): { date: string; time: string } {
  const opts: Intl.DateTimeFormatOptions = { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' };
  let fmt: Intl.DateTimeFormat;
  try { fmt = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: tz }); }
  catch { fmt = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'America/Toronto' }); }
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(nowMs))) p[part.type] = part.value;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${String(+p.hour % 24).padStart(2, '0')}:${p.minute}:${p.second}` };
}

function validDate(date: unknown): boolean {
  const d = typeof date === 'string' ? DATE_PARTS_RE.exec(date) : null;
  if (!d) return false;
  const ms = Date.UTC(+d[1], +d[2] - 1, +d[3]);
  return new Date(ms).getUTCDate() === +d[3] && new Date(ms).getUTCMonth() === +d[2] - 1;
}

// Session writes to punches: a field that is sent must have the stored shape (YYYY-MM-DD, HH:MM or HH:MM:SS,
// IN or OUT). These columns are text and every report page shows them (security review 2026-12-21, F1).
function punchShapeError(row: Record<string, unknown>): string | null {
  if ('punch_date' in row && !validDate(row.punch_date)) return 'punch_date';
  if ('punch_time' in row && !(typeof row.punch_time === 'string' && WALL_TIME_RE.test(row.punch_time))) return 'punch_time';
  if ('type' in row && row.type !== 'IN' && row.type !== 'OUT') return 'type';
  return null;
}

// "24:05" (some old browsers' midnight) becomes "00:05:00" and "09:05" becomes "09:05:00"; anything else gives null.
function normWallTime(time: unknown): string | null {
  const t = typeof time === 'string' ? WALL_TIME_RE.exec(time) : null;
  return t ? `${String(+t[1] % 24).padStart(2, '0')}:${t[2]}:${t[3] || '00'}` : null;
}

async function companyTimeZone(companyId: unknown): Promise<string> {
  if (typeof companyId !== 'string' || !TOKEN_RE.test(companyId)) return 'America/Toronto';
  const co = (await restJson(`companies?id=eq.${companyId}&select=digest_timezone&limit=1`))?.[0];
  return typeof co?.digest_timezone === 'string' && co.digest_timezone ? co.digest_timezone : 'America/Toronto';
}

// Names of the request fields that were neither kept nor expected (for the audit log; never values).
function droppedKioskFields(src: Record<string, unknown>, kept: Set<string>): string[] {
  return Object.keys(src).filter(k => !kept.has(k) && !KIOSK_SERVER_SET.has(k))
    .map(k => (/^[a-z_][a-z0-9_]{0,40}$/.test(k) ? k : '?')).sort();
}

// Every PIN attempt is written down BEFORE it is judged (so a burst of parallel guesses cannot all
// slip under the limit) and removed again when the PIN turns out to be right, which leaves only wrong
// guesses to count. The audit_log write is awaited here, unlike the usual fire-and-forget logging.
// A try made while already locked is never judged, so it is kept for the record under another name and does not
// count: otherwise every extra tap on the keypad would push the end of the lock further away.
async function pinAttemptStart(siteId: string, empId: string): Promise<{ locked: boolean; id: string | null }> {
  let id: string | null = null;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/audit_log`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
      body: JSON.stringify({ admin_id: null, event: 'kiosk_pin_attempt', table_name: `site:${siteId}`, method: 'POST', filter: `emp:${empId}` }),
    });
    const rows = r.ok ? await r.json().catch(() => null) : null;
    // audit_log.id is a bigint, which arrives as a JSON number
    const rid = Array.isArray(rows) && rows[0] ? rows[0].id : null;
    id = (typeof rid === 'number' || (typeof rid === 'string' && /^\d+$/.test(rid))) ? String(rid) : null;
  } catch { /* if the log is unavailable the PIN check itself still runs */ }
  const since = new Date(Date.now() - PIN_WINDOW_MS).toISOString();
  const perEmp = await restJson(`audit_log?event=eq.kiosk_pin_attempt&filter=eq.emp:${empId}&at=gte.${since}&select=id&limit=${PIN_ATTEMPTS_PER_EMPLOYEE + 1}`);
  const perSite = await restJson(`audit_log?event=eq.kiosk_pin_attempt&table_name=eq.site:${siteId}&at=gte.${since}&select=id&limit=${PIN_ATTEMPTS_PER_SITE + 1}`);
  const locked = (perEmp?.length ?? 0) > PIN_ATTEMPTS_PER_EMPLOYEE || (perSite?.length ?? 0) > PIN_ATTEMPTS_PER_SITE;
  if (locked && id) {
    await fetch(`${SUPABASE_URL}/rest/v1/audit_log?id=eq.${id}`, {
      method: 'PATCH',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'kiosk_pin_locked' }),
    }).catch(() => { /* left as it is, it only makes the lock slightly longer */ });
  }
  return { locked, id };
}
async function pinAttemptClear(id: string | null): Promise<void> {
  if (!id || !/^\d{1,18}$/.test(id)) return;
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/audit_log?id=eq.${id}`, {
      method: 'DELETE', headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` },
    });
  } catch { /* a leftover row only makes the throttle slightly stricter */ }
}

// ── Notifications and summaries triggered from the apps ──────────────────────────────────────
// notify-missed-punch, notify-time-off, send-period-summary and churn-survey used to be called by the
// browsers directly with the public key, so anybody could re-send mail, or make us send it, with only
// an id. Now the browser asks HERE, this function proves who is asking (admin session for their own
// company, kiosk PIN proof for the missed-punch report it has just filed, portal session for the time
// off request the employee has just filed, the single-use survey link for the survey just answered),
// reads the row itself, and only then calls the mail function with the service key. Recipients and
// content always come from the database. Every send is recorded once in audit_log, so repeating the
// same request cannot send the same mail twice.
const NOTIFY_KINDS: Record<string, { fn: string; table: string }> = {
  missed_punch: { fn: 'notify-missed-punch', table: 'missed_punch_requests' },
  time_off: { fn: 'notify-time-off', table: 'time_off' },
};
const NOTIFY_FRESH_MS = 15 * 60 * 1000;

async function markAudit(event: string, tableName: string, filter: string): Promise<string | null> {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/audit_log`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=representation' },
      body: JSON.stringify({ admin_id: null, event, table_name: tableName, method: 'POST', filter }),
    });
    const rows = r.ok ? await r.json().catch(() => null) : null;
    const rid = Array.isArray(rows) && rows[0] ? rows[0].id : null;
    return (typeof rid === 'number' || (typeof rid === 'string' && /^\d+$/.test(rid))) ? String(rid) : null;
  } catch { return null; }
}

async function callMailFunction(fn: string, payload: Record<string, unknown>): Promise<{ ok: boolean; data: any }> {
  try {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/${fn}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json().catch(() => null);
    return { ok: r.ok, data };
  } catch { return { ok: false, data: null }; }
}

// The sites a manager has been assigned.
async function managerSiteSet(managerId: string): Promise<Set<string>> {
  const rows = await restJson(`manager_sites?manager_id=eq.${managerId}&select=site_id`);
  return new Set((rows || []).map((r: { site_id: string }) => r.site_id));
}

async function notifyRequestAction(
  caller: Caller | null, kioskSiteId: string | null, pinProof: string | null, rawBody: unknown,
): Promise<Response> {
  const b = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const kind = strOf(b.kind, 30);
  const mode = b.mode === 'decision' ? 'decision' : 'submitted';
  const spec = NOTIFY_KINDS[kind];
  const reqId = strOf(b.request_id, 60);
  if (!spec || !UUID_RE.test(reqId)) return jsonResp({ ok: false, error: 'Invalid request' }, 400);
  const row = (await restJson(`${spec.table}?id=eq.${reqId}&select=*&limit=1`))?.[0];
  if (!row) return jsonResp({ ok: false, error: 'Request not found' }, 404);

  const fresh = row.created_at && Date.now() - new Date(row.created_at as string).getTime() < NOTIFY_FRESH_MS;
  let allowed = false;
  if (caller) {
    // A signed-in admin: the request must belong to a company of their own account (managers: a site they run).
    if (caller.role === 'super_admin') allowed = true;
    else if (typeof row.company_id === 'string' && (await ownedCompanyIds(caller.primaryAdminId)).includes(row.company_id)) {
      allowed = true;
      if (caller.role === 'manager' && row.site_id && !(await managerSiteSet(caller.adminId)).has(row.site_id as string)) allowed = false;
    }
  } else if (mode === 'submitted' && fresh && row.status === 'pending') {
    if (kind === 'missed_punch' && kioskSiteId) {
      // The report just filed at this terminal: same site, and the PIN proof of the employee who filed it.
      allowed = row.site_id === kioskSiteId && typeof row.emp_id === 'string' && TOKEN_RE.test(row.emp_id) &&
        await verifyPinProof(pinProof, row.emp_id as string, kioskSiteId);
    } else if (kind === 'time_off' || kind === 'missed_punch') {
      // The request just filed from the employee portal or app (requested_by 'employee', written only by
      // portal_request_time_off / portal_request_missed_punch): the portal session must be that employee's.
      const tok = strOf(b.portal_token, 200);
      if (TOKEN_RE.test(tok) && row.requested_by === 'employee' && typeof row.emp_id === 'string') {
        const emp = await planRpc('_resolve_portal_session', { p_token: tok });
        allowed = typeof emp === 'string' && emp === row.emp_id;
      }
    }
  }
  if (!allowed) return jsonResp({ ok: false, error: 'Forbidden' }, 403);

  // One notice per request, per mode and per status (an approval and a later denial are different notices).
  const event = `notify:${kind}:${mode}`, tbl = `req:${reqId}`, flt = String(row.status ?? '');
  const prior = await restJson(`audit_log?event=eq.${event}&table_name=eq.${tbl}&filter=eq.${encodeURIComponent(flt)}&select=id&limit=1`);
  if (prior && prior.length) return jsonResp({ ok: true, skipped: 'already_sent' });
  const markId = await markAudit(event, tbl, flt);
  const out = await callMailFunction(spec.fn, { requestId: reqId, mode });
  if (!out.ok) {
    // Let the person try again: nothing was delivered.
    await pinAttemptClear(markId);
    return jsonResp({ ok: false, error: 'Could not send the notification' }, 502);
  }
  return jsonResp({ ok: true });
}

// The survey page is opened from an emailed link with a single-use token. After the answers are saved
// (submit_survey_response consumes the token), the page asks for the team copy. The text comes from the
// saved response, never from the request, and only for a survey answered in the last half hour.
async function surveyNotifyAction(rawBody: unknown): Promise<Response> {
  const b = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const tok = strOf(b.token, 200);
  if (!TOKEN_RE.test(tok)) return jsonResp({ ok: false, error: 'Invalid survey' }, 400);
  const inv = (await restJson(`survey_invites?token=eq.${tok}&select=id,status,responded_at&limit=1`))?.[0];
  if (!inv || inv.status !== 'responded' || !inv.responded_at ||
      Date.now() - new Date(inv.responded_at as string).getTime() > 30 * 60 * 1000) {
    return jsonResp({ ok: false, error: 'Forbidden' }, 403);
  }
  const prior = await restJson(`audit_log?event=eq.notify:survey&table_name=eq.invite:${inv.id}&select=id&limit=1`);
  if (prior && prior.length) return jsonResp({ ok: true, skipped: 'already_sent' });
  const since = new Date(Date.now() - 3600 * 1000).toISOString();
  const recent = await restJson(`audit_log?event=eq.notify:survey&at=gte.${since}&select=id&limit=61`);
  if ((recent?.length ?? 0) > 60) return jsonResp({ ok: false, error: 'Busy, try later' }, 429);
  const resp = (await restJson(`survey_responses?invite_id=eq.${inv.id}&select=email,company_name,reason,liked,disliked,wanted_feature,rating&limit=1`))?.[0];
  if (!resp) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
  const markId = await markAudit('notify:survey', `invite:${inv.id}`, '');
  const out = await callMailFunction('churn-survey', {
    action: 'notify', email: resp.email, company: resp.company_name, reason: resp.reason,
    liked: resp.liked, disliked: resp.disliked, wanted: resp.wanted_feature, rating: resp.rating,
  });
  if (!out.ok) { await pinAttemptClear(markId); return jsonResp({ ok: false, error: 'Could not send the notification' }, 502); }
  return jsonResp({ ok: true });
}

// "Send a test summary" (payroll recipients) and "email this employee their hours". The admin must own
// the company; the function itself works out recipients and content from the database. Only the
// outcome comes back (never names or addresses), and sends are capped per admin per hour.
const PERIOD_TEST_PER_ADMIN_HOUR = 20;
const PERIOD_MANUAL_PER_ADMIN_HOUR = 300;
async function periodSummaryAction(caller: Caller, rawBody: unknown): Promise<Response> {
  const b = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const mode = strOf(b.mode, 30);
  const isSuper = caller.role === 'super_admin';
  const startD = strOf(b.start_date, 10), endD = strOf(b.end_date, 10);
  const hasDates = startD !== '' || endD !== '';
  if (hasDates) {
    if (!DATE_RE.test(startD) || !DATE_RE.test(endD) || startD > endD ||
        (Date.parse(endD) - Date.parse(startD)) / 86400000 > 400) {
      return jsonResp({ ok: false, error: 'Invalid dates' }, 400);
    }
  }
  const owns = async (companyId: unknown) =>
    isSuper || (typeof companyId === 'string' && (await ownedCompanyIds(caller.primaryAdminId)).includes(companyId));
  let payload: Record<string, unknown>;
  if (mode === 'test_recipients') {
    // Payroll recipients are an owner/admin matter; the panel is hidden from managers.
    if (caller.role === 'manager') return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    const coId = strOf(b.company_id, 60);
    if (!TOKEN_RE.test(coId) || !(await owns(coId))) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    // The Test button of one recipient sends to that recipient only (audit D2). It must be a recipient of this
    // company. An older cached page sends no id: then every recipient gets the [TEST] copy, as before.
    let recipientId = '';
    if (b.recipient_id !== undefined && b.recipient_id !== null && b.recipient_id !== '') {
      recipientId = strOf(b.recipient_id, 60);
      if (!UUID_RE.test(recipientId)) return jsonResp({ ok: false, error: 'Invalid request' }, 400);
      const rc = await restJson(`report_recipients?id=eq.${recipientId}&company_id=eq.${coId}&select=id&limit=1`);
      if (!rc?.length) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    }
    payload = { test_recipients: true, company_id: coId, ...(recipientId ? { recipient_id: recipientId } : {}), ...(hasDates ? { start_date: startD, end_date: endD } : {}) };
  } else if (mode === 'manual') {
    const empId = strOf(b.emp_id, 60);
    if (!TOKEN_RE.test(empId) || !hasDates) return jsonResp({ ok: false, error: 'Invalid request' }, 400);
    const emp = (await restJson(`employees?id=eq.${empId}&select=id,company_id,site_id&limit=1`))?.[0];
    if (!emp || !(await owns(emp.company_id))) return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    if (caller.role === 'manager' && !(emp.site_id && (await managerSiteSet(caller.adminId)).has(emp.site_id as string))) {
      return jsonResp({ ok: false, error: 'Forbidden' }, 403);
    }
    payload = { manual: true, emp_id: empId, start_date: startD, end_date: endD };
  } else {
    return jsonResp({ ok: false, error: 'Unknown request' }, 400);
  }
  if (!isSuper) {
    const since = new Date(Date.now() - 3600 * 1000).toISOString();
    const cap = mode === 'manual' ? PERIOD_MANUAL_PER_ADMIN_HOUR : PERIOD_TEST_PER_ADMIN_HOUR;
    const recent = await restJson(`audit_log?admin_id=eq.${caller.adminId}&event=eq.period_summary:${mode}&at=gte.${since}&select=id&limit=${cap + 1}`);
    if ((recent?.length ?? 0) >= cap) return jsonResp({ ok: false, success: false, error: 'Too many sends in the last hour. Please try again later.' }, 429);
  }
  logAudit(caller.adminId, `period_summary:${mode}`);
  const out = await callMailFunction('send-period-summary', payload);
  const d = out.data && typeof out.data === 'object' ? out.data : null;
  if (!d) return jsonResp({ ok: false, success: false, error: 'Could not send the summary' }, 502);
  if (d.success === false) {
    const msg = typeof d.error === 'string' ? d.error.slice(0, 160) : '';
    const known = /^(Automated email reports are part of the paid plans|Employee has no email address)$/.test(msg);
    return jsonResp({ ok: false, success: false, error: known ? msg : 'Send failed' });
  }
  if (mode === 'manual') return jsonResp({ ok: true, success: true, manual_sent: true });
  const errs = Array.isArray(d.errors) ? d.errors.slice(0, 3).map(() => 'Some recipients could not be reached') : [];
  return jsonResp({ ok: true, success: errs.length === 0, test: true, period: d.period || null, recipientsSent: d.recipientsSent || 0, errors: errs });
}

// ── Role rules for writes ────────────────────────────────────────────────────────────────────
// The tenant scope says WHICH ROWS a signed-in admin may touch (their own account's). It said nothing
// about WHO inside the account may do what, so the lowest role could do anything the owner could: a
// manager could rewrite the owner's email (then reset the password to the new address), promote
// themselves, delete admins or companies. The browser hides those controls from managers; this is the
// server enforcing the same rules, so a hand-made request gets no further than the buttons do.
//
//   owner       the primary admin (no parent): everything in their account
//   co-admin    role 'admin' with a parent: edits and removes the account's other admins and managers
//               (as the Admins tab lets them), but never the owner, and never themselves beyond profile
//   manager     employees at their assigned sites, schedules, punches, time off; reads the rest. No
//               admins, invitations, sites, companies, recipients, manager assignments.
// Super admins are exempt (they never reach this function).
const SELF_ADMIN_FIELDS = new Set(['name', 'mute_manager_alerts', 'mute_approval_emails', 'last_login', 'last_seen_announcement_at', 'lang', 'weekly_digest']);
const CHILD_ADMIN_FIELDS = new Set(['name', 'role', 'status']);
const KIOSK_DEVICE_FIELDS = new Set(['revoked', 'label']);
const PORTAL_WRITE_FIELDS = new Set(['employee_id', 'email', 'invite_token', 'token_expires_at', 'status']);
const JOIN_REQUEST_FIELDS = new Set(['status']);

function bodyRows(body: unknown): Record<string, unknown>[] {
  return Array.isArray(body) ? (body as Record<string, unknown>[]).filter(r => r && typeof r === 'object')
    : (body && typeof body === 'object' ? [body as Record<string, unknown>] : []);
}
// The filter with its projection and paging removed, for reading which rows a write would hit.
function targetFilter(filter: string): string {
  return filter.split('&').filter(p => p && !/^(select|order|limit|offset)=/.test(safeDecode(p))).join('&');
}
const JR_NAME_MAX = 100, JR_EMAIL_MAX = 200;
// join_requests rows are shown to the super admin and mailed from; whoever writes one gets the same
// shape checks (super admins included): short text, no markup characters, real addresses, real ids.
function joinRequestShapeError(row: Record<string, unknown>): string | null {
  for (const k of ['requester_name']) {
    const v = row[k];
    if (v != null && (typeof v !== 'string' || v.length > JR_NAME_MAX || /[<>\u0000-\u001f]/.test(v))) return k;
  }
  for (const k of ['requester_email', 'target_admin_email']) {
    const v = row[k];
    if (v != null && (typeof v !== 'string' || v.length > JR_EMAIL_MAX || !EMAIL_SHAPE.test(v))) return k;
  }
  for (const k of ['requester_id', 'target_admin_id']) {
    const v = row[k];
    if (v != null && (typeof v !== 'string' || !UUID_RE.test(v))) return k;
  }
  if (row.status != null && !['pending', 'approved', 'denied'].includes(String(row.status))) return 'status';
  return null;
}

// ── Manager write scope ───────────────────────────────────────────────────────────────────────
// A manager runs one or more sites (manager_sites). The tenant scope above only keeps them inside the
// account; without this they could edit, add or delete punches, time off, missed-punch decisions,
// schedules, visitor rows and portal invitations of ANY site of the company with a hand-made request
// (the website and the phone apps only hide those rows). A manager's write must now land on a row at one
// of their own sites. The site comes from the row itself, and for a row without one from the employee it
// belongs to; a row that cannot be tied to any site is refused. Owners and co-admins are not affected.
// "Managers can schedule staff from all sites" (companies.managers_see_all_sites) widens SCHEDULING only
// (shifts, availability), exactly as the website words it; it never widens punches or time off.
const MANAGER_SCOPED: Record<string, { emp: string | null; site: string | null; company: boolean }> = {
  punches:               { emp: 'emp_id',      site: 'site_id', company: true },
  time_off:              { emp: 'emp_id',      site: 'site_id', company: true },
  missed_punch_requests: { emp: 'emp_id',      site: 'site_id', company: true },
  shifts:                { emp: 'employee_id', site: 'site_id', company: true },
  visitors:              { emp: null,          site: 'site_id', company: true },
  availability:          { emp: 'employee_id', site: null,      company: false },
  employee_portal:       { emp: 'employee_id', site: null,      company: false },
  kiosk_devices:         { emp: null,          site: 'site_id', company: true },
};
const MANAGER_ROW_CAP = 1000;
const MGR_SCOPE_MSG = 'Forbidden: that record is not at one of your sites';

async function managerScopeViolation(
  table: string, method: string, rows: Record<string, unknown>[], filter: string, caller: Caller,
): Promise<string | null> {
  const spec = MANAGER_SCOPED[table];
  if (!spec) return null;
  const mine = await managerSiteSet(caller.adminId);
  const scheduling = table === 'shifts' || table === 'availability';
  let wide = new Set<string>();
  if (scheduling) {
    const cs = await restJson(`companies?admin_id=eq.${caller.primaryAdminId}&managers_see_all_sites=eq.true&select=id`);
    if (cs === null) return 'Forbidden';
    wide = new Set(cs.map((c: { id: string }) => c.id));
  }
  const siteOk = (siteId: unknown, companyId: unknown) =>
    typeof siteId === 'string' && (mine.has(siteId) || (typeof companyId === 'string' && wide.has(companyId)));

  // The rows this write touches or creates: what the filter hits now (PATCH, DELETE), and what the body writes.
  type Item = { site: unknown; emp: unknown; company: unknown; fromBody: boolean; hasSite: boolean; hasEmp: boolean };
  const items: Item[] = [];
  if (method === 'PATCH' || method === 'DELETE') {
    const cols = ['id', spec.emp, spec.site, spec.company ? 'company_id' : null].filter(Boolean).join(',');
    const targets = await restJson(`${table}?${targetFilter(filter)}&select=${cols}&limit=${MANAGER_ROW_CAP + 1}`);
    if (targets === null) return 'Forbidden';
    if (targets.length > MANAGER_ROW_CAP) return 'Forbidden: too many records, narrow the request';
    for (const t of targets) {
      items.push({
        site: spec.site ? t[spec.site] : null, emp: spec.emp ? t[spec.emp] : null,
        company: t.company_id ?? null, fromBody: false, hasSite: true, hasEmp: true,
      });
    }
  }
  if (method === 'POST' || method === 'PATCH') {
    for (const r of rows) {
      items.push({
        site: spec.site ? r[spec.site] : null, emp: spec.emp ? r[spec.emp] : null,
        company: r.company_id ?? null, fromBody: true,
        hasSite: !!spec.site && r[spec.site] !== undefined,
        hasEmp: !!spec.emp && r[spec.emp] !== undefined,
      });
    }
  }

  // The employees behind the rows (site and company), looked up once.
  const empIds = [...new Set(items.map(i => i.emp).filter(e => e != null))];
  for (const e of empIds) if (typeof e !== 'string' || !TOKEN_RE.test(e)) return MGR_SCOPE_MSG;
  const emps = new Map<string, { site_id: string | null; company_id: string | null }>();
  if (empIds.length) {
    const found = await restJson(`employees?id=in.(${empIds.join(',')})&select=id,site_id,company_id&limit=${empIds.length}`);
    if (found === null) return 'Forbidden';
    for (const e of found) emps.set(e.id, { site_id: e.site_id ?? null, company_id: e.company_id ?? null });
  }
  // Which company a site belongs to (only needed when a company switched the scheduling flag on).
  const siteCompany = new Map<string, string>();
  if (wide.size) {
    const siteIds = [...new Set(items.map(i => i.site).filter((s): s is string => typeof s === 'string' && TOKEN_RE.test(s)))];
    if (siteIds.length) {
      const found = await restJson(`sites?id=in.(${siteIds.join(',')})&select=id,company_id&limit=${siteIds.length}`);
      if (found === null) return 'Forbidden';
      for (const s of found) siteCompany.set(s.id, s.company_id);
    }
  }

  let sharedMine: Set<string> | null = null;
  for (const it of items) {
    const emp = typeof it.emp === 'string' ? emps.get(it.emp) : undefined;
    // An employee id that does not resolve to an employee is never accepted on a write.
    if (spec.emp && it.hasEmp && it.emp != null && !emp) return MGR_SCOPE_MSG;
    // A PATCH body only has to be checked for what it changes.
    if (it.fromBody && method === 'PATCH' && !it.hasSite && !it.hasEmp) continue;
    const siteForRow = (spec.site && it.hasSite && it.site != null) ? it.site : (emp?.site_id ?? null);
    const company = it.company ?? emp?.company_id ?? (typeof siteForRow === 'string' ? siteCompany.get(siteForRow) : null) ?? null;
    if (!siteOk(siteForRow, company)) return MGR_SCOPE_MSG;
    // A schedule is for staff the manager runs: the employee's own site must be theirs too.
    // (or one of the manager's sites must be a site this person also works at).
    if (table === 'shifts' && emp && it.hasEmp && !siteOk(emp.site_id, emp.company_id ?? company)) {
      sharedMine ??= new Set((await multiSitePeople([...mine])).shared);
      if (!sharedMine.has(it.emp as string)) return MGR_SCOPE_MSG;
    }
  }
  return null;
}

// ── Manager punch switches (Settings > Managers and alerts) ─────────────────────────────────────
// The owner or a co-admin can stop managers from clocking people in and out from their own sign-in, from adding punches
// (+ Add Punch, approving a missed punch request) and from editing or deleting punches. All three are on by default
// (companies.managers_can_clock / _add_punches / _edit_punches). Kiosk tablets never come through here: they have no session.
const MGR_PUNCH_SWITCHES = 'id,managers_can_clock,managers_can_add_punches,managers_can_edit_punches';
const LIVE_PUNCH_DAY_MS = 86_400_000;
// A punch from the Clock In/Out page: no instant of its own (the database stamps now), not marked as entered by hand,
// and dated within a day and a half of now (the browser writes its own local date). Anything else is an added punch.
export function isLivePunchRow(r: Record<string, unknown>, now = Date.now()): boolean {
  if (r.is_manual === true || r.punched_at !== undefined) return false;
  if (r.source !== undefined && r.source !== null) return false;
  const d = typeof r.punch_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.punch_date) ? Date.parse(`${r.punch_date}T12:00:00Z`) : NaN;
  return Number.isFinite(d) && Math.abs(d - now) <= 1.5 * LIVE_PUNCH_DAY_MS;
}
export function punchSwitchRefusal(
  method: string, rows: Record<string, unknown>[], companies: Record<string, unknown>[], targetCompanyIds: string[], now = Date.now(),
): string | null {
  const co = new Map(companies.map(c => [String(c.id), c]));
  if (method === 'PATCH' || method === 'DELETE') {
    for (const id of targetCompanyIds) {
      if (co.get(id)?.managers_can_edit_punches === false) return 'Forbidden: the account owner has turned off editing punches for managers';
    }
    return null;
  }
  if (method === 'POST') {
    for (const r of rows) {
      const c = co.get(String(r.company_id ?? ''));
      if (!c) continue;   // not this account's company: the scope check refuses it
      if (isLivePunchRow(r, now)) {
        if (c.managers_can_clock === false) return 'Forbidden: the account owner has turned off Clock In/Out for managers';
      } else if (c.managers_can_add_punches === false) {
        return 'Forbidden: the account owner has turned off adding punches for managers';
      }
    }
  }
  return null;
}
async function managerPunchSwitchViolation(
  method: string, rows: Record<string, unknown>[], filter: string, caller: Caller,
): Promise<string | null> {
  let ids: string[] = [];
  if (method === 'POST') {
    ids = rows.map(r => r.company_id).filter((v): v is string => typeof v === 'string' && UUID_RE.test(v));
  } else if (method === 'PATCH' || method === 'DELETE') {
    const targets = await restJson(`punches?${targetFilter(filter)}&select=company_id&limit=${MANAGER_ROW_CAP + 1}`);
    if (targets === null) return 'Forbidden';
    ids = targets.map((t: { company_id: unknown }) => t.company_id).filter((v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v));
  }
  const uniq = [...new Set(ids)];
  if (!uniq.length) return null;
  const cos = await restJson(`companies?id=in.(${uniq.join(',')})&admin_id=eq.${caller.primaryAdminId}&select=${MGR_PUNCH_SWITCHES}`);
  if (cos === null) return 'Forbidden: could not check what managers may do, please try again';
  return punchSwitchRefusal(method, rows, cos, uniq);
}

// "Managers can add or deactivate employees" (companies.managers_can_manage_staff, on by default). Off: a manager's sign-in
// may not create an employee, nor switch one off or back on. Editing the rest of the record stays allowed, and an edit that
// sends the same `active` value back is not a change. Deleting is refused to managers whatever the switch says.
const MGR_STAFF_OFF = 'Forbidden: the account owner has turned off adding and deactivating employees for managers';
const MGR_STAFF_UNKNOWN = 'Forbidden: could not check what managers may do, please try again';
async function managerStaffSwitchViolation(
  method: string, rows: Record<string, unknown>[], filter: string, caller: Caller,
): Promise<string | null> {
  const activeSent = method === 'PATCH' && rows.some(r => 'active' in r);
  if (method !== 'POST' && !activeSent) return null;
  const cos = await restJson(`companies?admin_id=eq.${caller.primaryAdminId}&managers_can_manage_staff=eq.false&select=id&limit=500`);
  if (cos === null) return MGR_STAFF_UNKNOWN;
  const off = new Set<string>(cos.map((c: { id: string }) => c.id));
  if (!off.size) return null;
  if (method === 'POST') {
    if (rows.some(r => typeof r.company_id !== 'string' || off.has(r.company_id))) return MGR_STAFF_OFF;
    // The site decides too, so a row naming one company and another company's site does not get past the switch.
    const siteIds = [...new Set(rows.map(r => r.site_id).filter((v): v is string => typeof v === 'string' && UUID_RE.test(v)))];
    if (!siteIds.length) return null;
    const hit = await restJson(`sites?id=in.(${siteIds.join(',')})&company_id=in.(${[...off].join(',')})&select=id&limit=1`);
    if (hit === null) return MGR_STAFF_UNKNOWN;
    return hit.length ? MGR_STAFF_OFF : null;
  }
  const targets = await restJson(`employees?${targetFilter(filter)}&company_id=in.(${[...off].join(',')})&select=id,active&limit=${MANAGER_ROW_CAP}`);
  if (targets === null) return MGR_STAFF_UNKNOWN;
  if (targets.length >= MANAGER_ROW_CAP) return 'Forbidden: too many records, narrow the request';
  const changes = targets.some((t: { active: unknown }) => rows.some(r => 'active' in r && r.active !== t.active));
  return changes ? MGR_STAFF_OFF : null;
}

// ── Manager read scope ────────────────────────────────────────────────────────────────────────
// The write rules above keep a manager's changes on their own sites; this keeps their READS there too. Until now the
// server handed a manager every row of the company and left the narrowing to the website and the phone app, so a
// hand-made request could read other sites' punches, requests, schedules, visitors and staff (names, emails, PINs).
// The scope matches what the website shows a manager: rows at their assigned sites. Time-off requests without a site stay
// visible (the website shows them). The company setting "managers can schedule staff from all sites" widens only what
// scheduling needs: shifts, the staff list and availability. Owners, co-admins and super admins are not narrowed.
// Since 2026-11-20 also the account's settings tables: payroll recipients (their emails) and manager assignments only at
// the manager's sites; sites, companies, work labels and holidays only for the companies the manager works in (their
// sites' companies, plus any company that lets managers schedule all sites).
const MANAGER_READ_SCOPED = new Set([
  'punches', 'employees', 'time_off', 'missed_punch_requests', 'shifts', 'availability', 'visitors', 'employee_portal', 'kiosk_devices',
  'report_recipients', 'manager_sites', 'holidays', 'sites', 'companies', 'work_labels', 'employee_sites',
  // 2026-11-28: invitations carry each pending invitation's token and email, join requests the owner's email.
  // Both belong to the admin-only Admins tab, so a manager reads none (managerReadScope's default: no rows).
  'invitations', 'join_requests',
]);
const MATCH_NOTHING = 'id=eq.00000000-0000-0000-0000-000000000000';

// The extra filter to AND onto a manager's read. It always narrows: an unknown state yields "no rows", never "all rows".
async function managerReadScope(table: string, caller: Caller): Promise<string> {
  const mine = [...(await managerSiteSet(caller.adminId))].filter(id => TOKEN_RE.test(id));
  const scheduling = table === 'shifts' || table === 'availability' || table === 'employees' ||
    table === 'sites' || table === 'companies' || table === 'work_labels' || table === 'holidays';
  let wide: string[] = [];
  if (scheduling) {
    const cs = await restJson(`companies?admin_id=eq.${caller.primaryAdminId}&managers_see_all_sites=eq.true&select=id`);
    if (cs === null) return MATCH_NOTHING;
    wide = cs.map((c: { id: string }) => c.id).filter((id: string) => TOKEN_RE.test(id));
  }
  const bySite = mine.length ? `site_id.in.(${mine.join(',')})` : '';
  const byCompany = wide.length ? `company_id.in.(${wide.join(',')})` : '';
  // "site_id.in.(..)" or "company_id.in.(..)" as one filter, or the two joined with OR
  const siteOrCompany = (): string => {
    if (bySite && byCompany) return `or=(${bySite},${byCompany})`;
    if (bySite) return bySite.replace('.in.', '=in.');
    if (byCompany) return byCompany.replace('.in.', '=in.');
    return MATCH_NOTHING;
  };
  // The companies a manager works in: their sites' companies plus the "schedule all sites" ones.
  const myCompanies = async (): Promise<string[] | null> => {
    const own = mine.length ? await restJson(`sites?id=in.(${mine.join(',')})&select=company_id&limit=1000`) : [];
    if (own === null) return null;
    const ids = new Set<string>(wide);
    for (const r of own) if (typeof r.company_id === 'string' && TOKEN_RE.test(r.company_id)) ids.add(r.company_id);
    return [...ids];
  };
  switch (table) {
    case 'punches': {
      // Plus every punch of the people who work at more than one site, one of them the manager's: without them a manager
      // would see "in" or "out" wrongly after a punch at the other site, and could clock someone in twice.
      if (!mine.length) return MATCH_NOTHING;
      const { all } = await multiSitePeople(mine);
      return all.length ? `or=(${bySite},emp_id.in.(${all.join(',')}))` : bySite.replace('.in.', '=in.');
    }
    case 'employee_sites': {
      // Who else works at the manager's sites, and where the manager's own people also work.
      if (!mine.length) return MATCH_NOTHING;
      const own = await restJson(`employees?site_id=in.(${mine.join(',')})&select=id&limit=1000`);
      if (own === null) return MATCH_NOTHING;
      const ids = own.map((e: { id: string }) => e.id).filter((id: string) => TOKEN_RE.test(id));
      return ids.length ? `or=(${bySite},employee_id.in.(${ids.join(',')}))` : bySite.replace('.in.', '=in.');
    }
    case 'missed_punch_requests': case 'visitors': case 'kiosk_devices':
    case 'report_recipients': case 'manager_sites':
      return mine.length ? `site_id=in.(${mine.join(',')})` : MATCH_NOTHING;
    case 'sites': {
      const byId = mine.length ? `id.in.(${mine.join(',')})` : '';
      if (byId && byCompany) return `or=(${byId},${byCompany})`;
      if (byId) return byId.replace('.in.', '=in.');
      if (byCompany) return byCompany.replace('.in.', '=in.');
      return MATCH_NOTHING;
    }
    case 'companies': case 'work_labels': case 'holidays': {
      const cos = await myCompanies();
      if (cos === null || !cos.length) return MATCH_NOTHING;
      const col = table === 'companies' ? 'id' : 'company_id';
      if (table !== 'holidays') return `${col}=in.(${cos.join(',')})`;
      // a holiday for the whole company, or one at the manager's own sites
      return mine.length
        ? `company_id=in.(${cos.join(',')})&or=(site_id.is.null,site_id.in.(${mine.join(',')}))`
        : `company_id=in.(${cos.join(',')})&site_id=is.null`;
    }
    case 'time_off':
      return mine.length ? `or=(site_id.in.(${mine.join(',')}),site_id.is.null)` : 'site_id=is.null';
    case 'employees': {
      const { shared } = await multiSitePeople(mine);
      if (!shared.length) return siteOrCompany();
      return `or=(${[bySite, byCompany, `id.in.(${shared.join(',')})`].filter(Boolean).join(',')})`;
    }
    case 'shifts': {
      // Their shifts at the other site too, so nobody is scheduled at two places at once.
      const { all } = await multiSitePeople(mine);
      if (!all.length) return siteOrCompany();
      return `or=(${[bySite, byCompany, `employee_id.in.(${all.join(',')})`].filter(Boolean).join(',')})`;
    }
    case 'availability': case 'employee_portal': {
      // These hang off employee_id: scope through the employees the manager may see (availability is part of scheduling).
      const empScope = table === 'availability' ? siteOrCompany() : (mine.length ? `site_id=in.(${mine.join(',')})` : MATCH_NOTHING);
      if (empScope === MATCH_NOTHING) return MATCH_NOTHING;
      const ids = await restJson(`employees?${empScope}&select=id&limit=1000`);
      if (ids === null) return MATCH_NOTHING;
      const also = table === 'availability' ? (await multiSitePeople(mine)).shared : [];
      const list = [...new Set([...ids.map((e: { id: string }) => e.id).filter((id: string) => TOKEN_RE.test(id)), ...also])];
      return list.length ? `employee_id=in.(${list.join(',')})` : MATCH_NOTHING;
    }
  }
  return MATCH_NOTHING;
}

// ── Plan limits ───────────────────────────────────────────────────────────────────────────────
// The website checks how many employees, sites and companies a plan includes in the browser only, so a hand-made request
// (or any new client) could go past what the account pays for. The server now applies the same table (index.html PLANS):
//   plan       employees  sites  companies      (extra seats raise the employee limit)
//   free           10       1       1
//   starter        25       2       1
//   growth         60       6       3
//   business / unlimited: no limit
// The account owner's plan counts (co-admins and managers inherit it). Comped accounts carry the 'unlimited' plan.
// Only creating is limited: reactivating an employee counts as creating,
// deleting never does, and an account that is already above a limit can still edit and deactivate, just not add.
const PLAN_CAPS: Record<string, { employees: number; sites: number; companies: number }> = {
  free:      { employees: 10, sites: 1, companies: 1 },
  starter:   { employees: 25, sites: 2, companies: 1 },
  growth:    { employees: 60, sites: 6, companies: 1 },
  business:  { employees: Infinity, sites: Infinity, companies: 1 },
  unlimited: { employees: Infinity, sites: Infinity, companies: Infinity },
};

const PREVIEW_SITES = 2;

async function planLimitViolation(
  table: string, method: string, body: unknown, filter: string, caller: Caller,
): Promise<string | null> {
  if (caller.role === 'super_admin' || method === 'DELETE') return null;
  const rows = bodyRows(body);
  const employees = table === 'employees' && (method === 'POST' || (method === 'PATCH' && rows.some(r => r.active === true)));
  const sites = table === 'sites' && method === 'POST';
  const companies = table === 'companies' && method === 'POST';
  if (!employees && !sites && !companies) return null;

  const owner = (await restJson(`admins?id=eq.${caller.primaryAdminId}&select=plan,extra_seats&limit=1`))?.[0];
  if (!owner) return 'Forbidden: could not check your plan, please try again';
  const caps = PLAN_CAPS[String(owner.plan ?? 'free')] ?? PLAN_CAPS.free;
  const extraSeats = Math.max(0, Number(owner.extra_seats ?? 0)) || 0;
  const cos = await restJson(`companies?admin_id=eq.${caller.primaryAdminId}&select=id&limit=500`);
  if (cos === null) return 'Forbidden: could not check your plan, please try again';
  const ownedIds = cos.map((c: { id: string }) => c.id);

  if (companies) {
    if (ownedIds.length + rows.length > caps.companies) {
      return `Forbidden: your plan allows ${caps.companies} ${caps.companies === 1 ? 'company' : 'companies'}`;
    }
    return null;
  }

  if (sites) {
    // The 14-day preview of the paid features on a Free account includes a second site, so that "works at two sites"
    // can be tried. Same rule in index.html canAddSite. Existing sites are never removed when it ends.
    let siteCap = caps.sites;
    if (siteCap === 1 && (await planRpc('has_paid_features', { p_admin: caller.primaryAdminId })) === true) siteCap = PREVIEW_SITES;
    const perCompany = new Map<string, number>();
    for (const r of rows) {
      const cid = typeof r.company_id === 'string' ? r.company_id : '';
      if (!TOKEN_RE.test(cid)) return 'Forbidden: choose a company';
      perCompany.set(cid, (perCompany.get(cid) ?? 0) + 1);
    }
    for (const [cid, adding] of perCompany) {
      const cap = siteCap;
      if (cap === Infinity) continue;
      const cur = await restJson(`sites?company_id=eq.${cid}&select=id&limit=${cap + 1}`);
      if (cur === null) return 'Forbidden: could not check your plan, please try again';
      if (cur.length + adding > cap) return `Forbidden: your plan allows ${cap} ${cap === 1 ? 'site' : 'sites'} per company`;
    }
    return null;
  }

  // employees: new rows, or inactive ones being switched back on
  let adding = 0;
  const involved = new Set<string>();
  if (method === 'POST') {
    for (const r of rows) {
      if (r.active === false) continue;
      adding++;
      involved.add(typeof r.company_id === 'string' ? r.company_id : '');
    }
  } else {
    const targets = await restJson(`employees?${targetFilter(filter)}&active=eq.false&select=id,company_id&limit=1001`);
    if (targets === null) return 'Forbidden: could not check your plan, please try again';
    adding = targets.length;
    for (const t of targets) involved.add(String(t.company_id ?? ''));
  }
  if (!adding) return null;
  const limit = caps.employees === Infinity ? Infinity : caps.employees + extraSeats;
  if (limit === Infinity) return null;
  if (!ownedIds.length) return null;
  const cur = await restJson(`employees?company_id=in.(${ownedIds.join(',')})&active=eq.true&select=id&limit=${limit + 1}`);
  if (cur === null) return 'Forbidden: could not check your plan, please try again';
  if (cur.length + adding > limit) return `Forbidden: your plan allows ${limit} active employees`;
  return null;
}

// Is each site a site of the company beside it? An unanswered lookup reads as "no".
async function sitesMatchCompanies(pairs: { site: string; co: unknown }[]): Promise<boolean> {
  if (!pairs.length) return true;
  const ids = [...new Set(pairs.map(p => p.site))];
  const found = await restJson(`sites?id=in.(${ids.join(',')})&select=id,company_id&limit=${ids.length}`);
  if (found === null) return false;
  const coOf = new Map(found.map((s: { id: string; company_id: string }) => [s.id, s.company_id]));
  return pairs.every(p => typeof p.co === 'string' && coOf.get(p.site) === p.co);
}
// PostgREST's `columns=` picks which columns a write touches and empties the ones the body leaves out, so every rule that
// reads the body's keys could be passed by. Neither it nor `on_conflict=` is sent by any page or app.
function hasWriteOption(filter: string): boolean {
  return filter.split('&').some(p => /^(columns|on_conflict)$/i.test(safeDecode(p.split('=')[0].replace(/\+/g, ' ')).trim()));
}

// Returns a refusal message, or null when the caller's role may make this write.
async function roleViolation(
  table: string, method: string, body: unknown, filter: string, caller: Caller,
): Promise<string | null> {
  const isMgr = caller.role === 'manager';
  const rows = bodyRows(body);
  const keysIn = (allowed: Set<string>) => rows.every(r => Object.keys(r).every(k => allowed.has(k)));

  switch (table) {
    case 'admins': {
      // Accounts are made by registration, invitation and the super admin: never by a row insert.
      if (method === 'POST') return 'Forbidden: accounts are created by invitation';
      const targets = await restJson(`admins?${targetFilter(filter)}&select=id,role,parent_admin_id&limit=100`);
      if (targets === null) return 'Forbidden';
      for (const t of targets) {
        if (t.id === caller.adminId) {
          if (method === 'DELETE') return 'Forbidden: you cannot delete your own account here';
          if (!keysIn(SELF_ADMIN_FIELDS)) return 'Forbidden: that field of your account cannot be changed from the app';
        } else if (t.id === caller.primaryAdminId) {
          return 'Forbidden: the account owner cannot be changed from here';
        } else if (t.parent_admin_id === caller.primaryAdminId && !isMgr) {
          if (method === 'PATCH') {
            if (rows.length !== 1 || !keysIn(CHILD_ADMIN_FIELDS)) return 'Forbidden: that field cannot be changed';
            const r = rows[0];
            if (r.role !== undefined && !['admin', 'manager'].includes(String(r.role))) return 'Forbidden: invalid role';
            if (r.status !== undefined && !['active', 'suspended'].includes(String(r.status))) return 'Forbidden: invalid status';
          }
        } else {
          return 'Forbidden: only the account owner or an admin can manage admins';
        }
      }
      return null;
    }
    case 'manager_sites':
    case 'sites':
    case 'companies':
    case 'report_recipients':
      if (isMgr) return 'Forbidden: managers cannot change this';
      if (table === 'companies') {
        if (method === 'POST') {
          // A company belongs to the account, not to whichever co-admin typed it in.
          for (const r of rows) if (r.admin_id !== undefined && r.admin_id !== caller.primaryAdminId) r.admin_id = caller.primaryAdminId;
        } else if (method === 'PATCH') {
          for (const r of rows) if (r.admin_id !== undefined && r.admin_id !== caller.primaryAdminId) return 'Forbidden: a company cannot be moved to another admin';
        }
      }
      return null;
    case 'invitations': {
      if (isMgr) return 'Forbidden: managers cannot invite';
      if (method === 'PATCH') return 'Forbidden: an invitation is cancelled by deleting it';
      if (method === 'POST') {
        for (const r of rows) {
          // Website pages from before the 2026-12-16 fix send the invite window's 'co_admin': store it as 'admin'.
          if (r.role === 'co_admin') r.role = 'admin';
          if (!['admin', 'manager'].includes(String(r.role))) return 'Forbidden: invalid role';
          if (r.status !== undefined && r.status !== 'pending') return 'Forbidden: invalid status';
          if (r.inviter_admin_id !== undefined && r.inviter_admin_id !== caller.adminId && r.inviter_admin_id !== caller.primaryAdminId) return 'Forbidden: invitations are sent as yourself';
        }
      }
      return null;
    }
    case 'kiosk_devices':
      // Tablets register themselves through kiosk_device_checkin; the app only revokes or renames.
      if (method !== 'PATCH') return 'Forbidden';
      if (!keysIn(KIOSK_DEVICE_FIELDS)) return 'Forbidden: that field cannot be changed';
      // Since 2026-12-20 tablets are approved and removed by owners and co-admins (kiosk_device_set); a removed
      // tablet comes back only through "Allow again", which also clears its secret and approval.
      if (isMgr) return 'Forbidden: only the owner or a co-admin can change tablets';
      if (rows.some(r => r.revoked !== undefined && r.revoked !== true)) return 'Forbidden: use Allow again';
      return null;
    case 'employee_portal':
      if (method === 'POST' || method === 'PATCH') {
        if (!keysIn(PORTAL_WRITE_FIELDS)) return 'Forbidden: that field cannot be changed';
        if (rows.some(r => r.status !== undefined && !['invited', 'revoked'].includes(String(r.status)))) return 'Forbidden: invalid status';
      }
      return isMgr ? await managerScopeViolation(table, method, rows, filter, caller) : null;
    case 'join_requests':
      // Managers read none of these rows (GET path); a write would hand them back (return=representation).
      if (method === 'POST' || isMgr) return 'Forbidden';
      if (method === 'PATCH') {
        if (!keysIn(JOIN_REQUEST_FIELDS)) return 'Forbidden: that field cannot be changed';
        if (rows.some(r => !['approved', 'denied'].includes(String(r.status)))) return 'Forbidden: invalid status';
      }
      return null;
    case 'employees': {
      if (!isMgr) return null;
      if (method === 'DELETE') return 'Forbidden: managers cannot delete employees';
      // Pay rules (fixed paid time per shift) are set by the owner or a co-admin only.
      if (rows.some(r => 'fixed_paid_minutes' in r || 'fixed_paid_from' in r)) return 'Forbidden: managers cannot change pay rules';
      if (rows.some(r => 'main_site_phone_ok' in r)) return 'Forbidden: only the owner or a co-admin can change where someone works';
      // An employee without a company, or moved to another one, leaves everyone's lists: that is a delete, or a way round
      // the staff switch of one company through another. No page or app sends it for a manager (security review, 2026-12-23).
      if (method === 'PATCH' && rows.some(r => 'company_id' in r)) return 'Forbidden: managers cannot move an employee to another company';
      const mine = await managerSiteSet(caller.adminId);
      for (const r of rows) {
        if (method === 'POST' && r.site_id === undefined) return 'Forbidden: choose one of your sites';
        if (r.site_id !== undefined && !(typeof r.site_id === 'string' && mine.has(r.site_id))) return 'Forbidden: that site is not assigned to you';
      }
      if (method === 'PATCH') {
        const targets = await restJson(`employees?${targetFilter(filter)}&select=id,site_id,company_id&limit=${MANAGER_ROW_CAP}`);
        if (targets === null) return 'Forbidden';
        if (targets.length >= MANAGER_ROW_CAP) return 'Forbidden: too many records, narrow the request';
        for (const t of targets) if (!(typeof t.site_id === 'string' && mine.has(t.site_id))) return 'Forbidden: that employee is not at one of your sites';
        const moves = rows.filter(r => typeof r.site_id === 'string')
          .flatMap(r => targets.filter((t: { site_id: unknown }) => t.site_id !== r.site_id).map((t: { company_id: unknown }) => ({ site: r.site_id as string, co: t.company_id })));
        if (!(await sitesMatchCompanies(moves))) return 'Forbidden: that site belongs to another company';
      } else if (!(await sitesMatchCompanies(rows.map(r => ({ site: r.site_id as string, co: r.company_id }))))) {
        return 'Forbidden: that site belongs to another company';
      }
      return await managerStaffSwitchViolation(method, rows, filter, caller);
    }
    case 'punches': {
      if (!isMgr) return null;
      const off = await managerPunchSwitchViolation(method, rows, filter, caller);
      return off ?? await managerScopeViolation(table, method, rows, filter, caller);
    }
    case 'time_off':
    case 'missed_punch_requests':
    case 'shifts':
    case 'availability':
    case 'visitors':
      return isMgr ? await managerScopeViolation(table, method, rows, filter, caller) : null;
    default:
      return null;
  }
}

// ── AI connector (Claude / ChatGPT): consent, connections, the owner's switch ─────────────────
// The `mcp` function is the sign-in service the two apps talk to. It never sees a website session. The consent
// page (connect.html) and the "AI apps" card come here instead, with the signed-in person's session token:
//   mcp_consent_info   what the consent page shows (which app, the person's role, the companies or sites in scope)
//   mcp_consent        Allow: writes a one-time code (hash only, 60 s) and answers where to send the person back.
//                      Cancel: answers the same address with error=access_denied. Needs no session.
//   mcp_list_grants    the connections of the account (owner) or of the caller (co-admin, manager)
//   mcp_revoke_grant   Disconnect: one's own connection, or anyone's on the account for the owner
//   set_ai_apps        the owner's "Allow AI apps" switch; switching off cancels every connection on the account
// The sign-in request arrives as a value signed by the mcp function (same key derivation there): nobody can alter
// which app is named or where the code will be sent. The callback allowlist is checked again here anyway.
// The mcp_* tables are deliberately not in APP_TABLES: these actions are the only way a page reaches them.
const MCP_ISSUER = `${SUPABASE_URL}/functions/v1/mcp`;
const MCP_CODE_TTL_MS = 60_000;
const MCP_CONSENTS_PER_HOUR = 20;
const MCP_MAX_STATE = 2000;
const MCP_REDIRECTS: Record<string, (u: string) => boolean> = {
  claude: (u) => u === 'https://claude.ai/api/mcp/auth_callback' || u === 'https://claude.com/api/mcp/auth_callback',
  chatgpt: (u) => u === 'https://chatgpt.com/connector_platform_oauth_redirect'
    || /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,200}$/.test(u),
};
const MCP_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const MCP_REQUEST_GONE = 'This connection request is not valid any more. Start again from Claude or ChatGPT.';

let _mcpKeyP: Promise<CryptoKey> | null = null;
function mcpKey(): Promise<CryptoKey> {
  if (!_mcpKeyP) {
    _mcpKeyP = crypto.subtle.importKey('raw', new TextEncoder().encode('mcp-connector-v1:' + SERVICE_KEY),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  }
  return _mcpKeyP;
}
interface McpRequest { app: string; redirect: string; challenge: string; state: string | null }
async function mcpOpenRequest(value: unknown): Promise<McpRequest | null> {
  if (typeof value !== 'string' || !value || value.length > 6000) return null;
  const dot = value.indexOf('.');
  if (dot < 1 || dot !== value.lastIndexOf('.')) return null;
  const payload = value.slice(0, dot), got = value.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return null;
  const want = b64url(await crypto.subtle.sign('HMAC', await mcpKey(), new TextEncoder().encode(`req.${payload}`)));
  if (got.length !== want.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const bin = atob(payload.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((payload.length + 3) % 4));
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (!p || typeof p !== 'object' || typeof p.exp !== 'number' || p.exp <= Math.floor(Date.now() / 1000)) return null;
    const allowed = typeof p.c === 'string' && Object.prototype.hasOwnProperty.call(MCP_REDIRECTS, p.c) ? MCP_REDIRECTS[p.c] : null;
    if (!allowed || typeof p.r !== 'string' || p.r.length > 400 || !allowed(p.r)) return null;
    if (typeof p.ch !== 'string' || !MCP_CHALLENGE_RE.test(p.ch)) return null;
    if (!(p.s === null || (typeof p.s === 'string' && p.s.length <= MCP_MAX_STATE))) return null;
    return { app: p.c, redirect: p.r, challenge: p.ch, state: p.s };
  } catch { return null; }
}
function mcpReturnUrl(rq: McpRequest, params: Record<string, string>): string {
  const to = new URL(rq.redirect);
  for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
  if (rq.state !== null) to.searchParams.set('state', rq.state);
  to.searchParams.set('iss', MCP_ISSUER);
  return to.toString();
}
async function svcWrite(method: string, path: string, body?: unknown, wantRows = false): Promise<{ ok: boolean; rows: any[] }> {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      method,
      headers: {
        'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'Prefer': wantRows ? 'return=representation' : 'return=minimal',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!r.ok) return { ok: false, rows: [] };
    if (!wantRows) return { ok: true, rows: [] };
    const j = await r.json().catch(() => null);
    return { ok: Array.isArray(j), rows: Array.isArray(j) ? j : [] };
  } catch { return { ok: false, rows: [] }; }
}
// The signed-in person and their account owner, read now. A session alone is not enough for the connector: the
// person must be fully active (not a pending invitation), and neither they nor the owner may be the super admin,
// whose view spans every customer and must never reach a chat.
interface McpPerson { id: string; name: string; kind: 'owner' | 'admin' | 'manager'; ownerId: string; enabled: boolean; superAdmin: boolean; active: boolean }
async function mcpPerson(caller: Caller): Promise<McpPerson | null> {
  if (!UUID_RE.test(caller.adminId) || !UUID_RE.test(caller.primaryAdminId)) return null;
  const cols = 'id,parent_admin_id,role,status,name,expires_at,ai_apps_enabled';
  const me = (await restJson(`admins?id=eq.${caller.adminId}&select=${cols}&limit=1`))?.[0];
  const owner = caller.primaryAdminId === caller.adminId ? me
    : (await restJson(`admins?id=eq.${caller.primaryAdminId}&select=${cols}&limit=1`))?.[0];
  // Temporary accounts carry an end date. The website only checks it when signing in; for the connector it always counts.
  const current = (row: any): boolean => row.status === 'active' && (!row.expires_at || new Date(row.expires_at).getTime() > Date.now());
  if (!me || !owner) return null;
  return {
    id: caller.adminId, name: typeof me.name === 'string' ? me.name : '',
    kind: caller.adminId === caller.primaryAdminId ? 'owner' : me.role === 'manager' ? 'manager' : 'admin',
    ownerId: caller.primaryAdminId,
    enabled: owner.ai_apps_enabled === true,
    superAdmin: me.role === 'super_admin' || owner.role === 'super_admin',
    active: current(me) && current(owner),
  };
}
// Growth and up. Only used to tell the person what to expect: the mcp function decides
// on every call. An unanswered lookup reads as "not included".
async function mcpPlanIncluded(ownerId: string, _companyNames: string[]): Promise<boolean> {
  const rank = await planRpc('admin_plan_rank', { p_admin: ownerId });
  return typeof rank === 'number' && rank >= 2;
}
async function mcpAccountAdmins(ownerId: string): Promise<{ id: string; name: string }[]> {
  const rows = await restJson(`admins?or=(id.eq.${ownerId},parent_admin_id.eq.${ownerId})&select=id,name&limit=500`);
  return (rows || []).filter((r: { id: unknown }) => typeof r.id === 'string' && UUID_RE.test(r.id as string));
}
async function mcpRevokeGrants(grantFilter: string, reason: string): Promise<number> {
  const done = await svcWrite('PATCH', `mcp_grants?${grantFilter}&revoked_at=is.null`,
    { revoked_at: new Date().toISOString(), revoked_reason: reason }, true);
  const ids = done.rows.map((r: { id: unknown }) => r.id).filter((id: unknown) => typeof id === 'string' && UUID_RE.test(id as string));
  if (ids.length) await svcWrite('DELETE', `mcp_tokens?grant_id=in.(${ids.join(',')})`);
  return ids.length;
}

// ── Calendar links ("Add my shifts to my calendar") ───────────────────────────────────────────────
// An employee makes, replaces and turns off their own calendar link in the portal (database functions that check
// the portal session). An account's admins get two things here, for ONE employee of their own account (a manager:
// an employee at one of their sites): whether a link exists (calendar_feed_status) and cancelling it
// (calendar_feed_cancel). Nobody can create a link for someone else, and the link's hash never leaves the database.
// The calendar_feeds table is deliberately not in APP_TABLES: these actions are the only way a page reaches it.
// An employee of another account, or outside a manager's sites, gets the same answer as one that does not exist.
async function calendarFeedAction(action: string, caller: Caller | null, rawBody: unknown): Promise<Response> {
  if (!caller) return errResp('Unauthorized', 401);
  const b = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const empId = typeof b.employee_id === 'string' ? b.employee_id : '';
  if (!UUID_RE.test(empId)) return errResp('Invalid employee', 400);
  const emp = (await restJson(`employees?id=eq.${empId}&select=id,company_id,site_id&limit=1`))?.[0];
  if (!emp || !emp.company_id) return errResp('Not found', 404);
  if (!(await ownedCompanyIds(caller.primaryAdminId)).includes(emp.company_id)) return errResp('Not found', 404);
  if (caller.role === 'manager') {
    if (!emp.site_id || !(await managerSiteSet(caller.adminId)).has(emp.site_id)) return errResp('Not found', 404);
  }
  if (action === 'calendar_feed_status') {
    const rows = await restJson(`calendar_feeds?employee_id=eq.${empId}&select=created_at,last_read_at&limit=1`);
    if (rows === null) return errResp('Could not read the calendar link', 502);
    const feed = rows[0];
    return jsonResp({ ok: true, active: !!feed, created_at: feed?.created_at ?? null, last_read_at: feed?.last_read_at ?? null });
  }
  const del = await svcWrite('DELETE', `calendar_feeds?employee_id=eq.${empId}&select=employee_id`, undefined, true);
  if (!del.ok) return errResp('Could not cancel the calendar link', 502);
  if (del.rows.length) logAudit(caller.adminId, 'calendar_feed_removed', 'calendar_feeds', 'DELETE', `employee_id=eq.${empId}`);
  return jsonResp({ ok: true, cancelled: del.rows.length > 0 });
}

// ── Referral program ("Refer a business") ────────────────────────────────────────────────────────
// Rules and design: docs/referral-program.md. The four referral_* tables are deliberately not in APP_TABLES:
// these three actions are the only way a page reaches them, and each answers with the least it can.
//   referral_check  no session. "Is this code usable right now?" Yes or no, never whose code it is.
//   referral_apply  the OWNER of a new account attaches one code to it, once, before any payment.
//   referral_info   the owner or a co-admin reads the account's own code and its own totals.
// The discount and the rewards themselves are stripe-handler's job; nothing here touches money.
const REFERRAL_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // no 0/O, 1/I/L
const REFERRAL_CODE_RE = /^[A-HJKMNP-Z2-9]{8}$/;
// Mailbox providers anyone can sign up with: sharing one of these domains says nothing about two accounts.
const PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'outlook.fr', 'hotmail.com', 'hotmail.ca', 'hotmail.fr', 'live.com', 'live.ca',
  'live.fr', 'msn.com', 'yahoo.com', 'yahoo.ca', 'yahoo.fr', 'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com',
  'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.fr', 'mail.com', 'zoho.com', 'fastmail.com', 'hey.com',
  'videotron.ca', 'videotron.qc.ca', 'bell.net', 'sympatico.ca', 'rogers.com', 'shaw.ca', 'telus.net', 'cogeco.ca',
  'cgocable.ca', 'globetrotter.net', 'eastlink.ca', 'sasktel.net', 'mts.net', 'teksavvy.com', 'ebox.ca',
]);
// What a person types ("7kq2-m9xa") reduced to the stored shape, or '' when it cannot be a code.
function referralCodeOf(v: unknown): string {
  const s = (typeof v === 'string' ? v : '').toUpperCase().replace(/[\s-]/g, '');
  return REFERRAL_CODE_RE.test(s) ? s : '';
}
const mailDomain = (email: string): string => email.toLowerCase().split('@')[1] || '';
// The same mailbox written two ways (a.b+promo@gmail.com and ab@gmail.com) is one person.
function mailboxKey(email: string): string {
  const [rawLocal, domain = ''] = email.toLowerCase().trim().split('@');
  let local = (rawLocal || '').split('+')[0];
  const d = domain === 'googlemail.com' ? 'gmail.com' : domain;
  if (d === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${d}`;
}
function newReferralCode(): string {
  let out = '';
  while (out.length < 8) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 248 && out.length < 8) out += REFERRAL_ALPHABET[b % 31];   // 248 = 8 x 31: no bias
    }
  }
  return out;
}
// The latest promotion row. "Open" = switched on and the given instant is inside its window.
async function referralPromotion(): Promise<Record<string, any> | null> {
  return (await restJson('referral_promotions?select=*&order=starts_at.desc&limit=1'))?.[0] ?? null;
}
function promoOpenAt(promo: Record<string, any> | null, whenMs: number): boolean {
  return !!promo && promo.enabled === true && whenMs >= Date.parse(promo.starts_at) && whenMs < Date.parse(promo.ends_at);
}
async function referralCodeOwner(code: string): Promise<Record<string, any> | null> {
  const row = (await restJson(`referral_codes?code=eq.${code}&select=admin_id&limit=1`))?.[0];
  if (!row) return null;
  const owner = (await restJson(`admins?id=eq.${row.admin_id}&select=id,email,status,parent_admin_id,role&limit=1`))?.[0];
  if (!owner || owner.status !== 'active' || owner.parent_admin_id || owner.role === 'super_admin') return null;
  return owner;
}
async function referralAction(action: string, caller: Caller | null, rawBody: unknown): Promise<Response> {
  const b = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}) as Record<string, unknown>;
  const no = (code: string, status = 200) => jsonResp({ ok: false, code }, status);

  if (action === 'referral_check') {
    const promo = await referralPromotion();
    if (!promoOpenAt(promo, Date.now())) return jsonResp({ ok: true, valid: false, open: false });
    const code = referralCodeOf(b.code);
    return jsonResp({ ok: true, open: true, valid: !!code && !!(await referralCodeOwner(code)) });
  }

  if (!caller) return errResp('Unauthorized', 401);
  if (caller.role === 'super_admin' || caller.role === 'manager') return errResp('Forbidden', 403);
  const ownerId = caller.primaryAdminId;
  const me = (await restJson(`admins?id=eq.${ownerId}&select=id,email,created_at,plan,stripe_subscription_id&limit=1`))?.[0];
  if (!me) return errResp('Account not found', 404);
  const promo = await referralPromotion();
  const mine = (await restJson(`referrals?referred_admin_id=eq.${ownerId}&select=status,discount_used_at&limit=1`))?.[0] ?? null;
  const neverPaid = (!me.plan || me.plan === 'free') && !me.stripe_subscription_id;
  // A code can be attached by an account created inside the window, that has no code yet and has not paid.
  const createdInWindow = promoOpenAt(promo, Date.parse(me.created_at));

  if (action === 'referral_apply') {
    if (caller.adminId !== ownerId) return no('not_owner', 403);
    if (!promo || promo.enabled !== true) return no('closed');
    if (mine) return no('already_used');
    if (!neverPaid) return no('already_paid');
    if (!createdInWindow) return no('not_eligible');
    const code = referralCodeOf(b.code);
    const referrer = code ? await referralCodeOwner(code) : null;
    if (!referrer) return no('invalid');
    const myMail = String(me.email || ''), theirMail = String(referrer.email || '');
    if (referrer.id === ownerId || mailboxKey(myMail) === mailboxKey(theirMail)) return no('own_code');
    const dom = mailDomain(myMail);
    if (dom && dom === mailDomain(theirMail) && !PUBLIC_MAIL_DOMAINS.has(dom)) return no('same_domain');
    // referred_admin_id is unique: of two requests racing each other, exactly one row is written.
    const made = await svcWrite('POST', 'referrals', {
      promotion_id: promo.id, referrer_admin_id: referrer.id, referred_admin_id: ownerId, code,
    }, true);
    if (!made.ok) {
      const again = (await restJson(`referrals?referred_admin_id=eq.${ownerId}&select=id&limit=1`))?.[0];
      return again ? no('already_used') : errResp('Could not save the referral code. Please try again.', 503);
    }
    logAudit(caller.adminId, 'referral_applied', 'referrals', 'POST', promo.id);
    return jsonResp({ ok: true, discount_percent: promo.discount_percent });
  }

  // referral_info: this account's code (made the first time it is asked for) and its own totals. Nothing about
  // the referred accounts beyond how many there are and how far each one is.
  let code = (await restJson(`referral_codes?admin_id=eq.${ownerId}&select=code&limit=1`))?.[0]?.code as string | undefined;
  for (let i = 0; !code && i < 4; i++) {
    const made = await svcWrite('POST', 'referral_codes', { admin_id: ownerId, code: newReferralCode() }, true);
    // Refused = this account's row was written by a parallel request, or (very rarely) the code is taken.
    code = made.ok ? made.rows[0]?.code : (await restJson(`referral_codes?admin_id=eq.${ownerId}&select=code&limit=1`))?.[0]?.code;
  }
  if (!code) return errResp('Could not load your referral code', 503);
  const refs = (await restJson(`referrals?referrer_admin_id=eq.${ownerId}&select=status&limit=1000`)) || [];
  const rewards = (await restJson(`referral_rewards?referrer_admin_id=eq.${ownerId}&select=status,amount_cents,earned_at&limit=2000`)) || [];
  // A waiting credit expires 12 months after it was earned (stripe-handler voids it when it next looks at it).
  const expiry = (earned: string) => { const d = new Date(earned); d.setUTCMonth(d.getUTCMonth() + 12); return d.getTime(); };
  const live = rewards.filter((r: { status: string; earned_at: string }) => r.status !== 'waiting' || expiry(r.earned_at) > Date.now());
  const count = (s: string) => refs.filter((r: { status: string }) => r.status === s).length;
  const cents = (s: string) => live.filter((r: { status: string }) => r.status === s)
    .reduce((n: number, r: { amount_cents: number }) => n + (Number(r.amount_cents) || 0), 0);
  const waitingExpiries = live.filter((r: { status: string }) => r.status === 'waiting').map((r: { earned_at: string }) => expiry(r.earned_at));
  return jsonResp({
    ok: true, code, is_owner: caller.adminId === ownerId, on_free_plan: !me.plan || me.plan === 'free',
    promo: promo ? {
      open: promoOpenAt(promo, Date.now()), starts_at: promo.starts_at, ends_at: promo.ends_at,
      discount_percent: promo.discount_percent, reward_cents: promo.reward_cents, currency: promo.currency,
    } : null,
    referred: { pending: count('pending'), first_paid: count('first_paid'), completed: count('completed') },
    credit: { delivered_cents: cents('delivered'), waiting_cents: cents('waiting'),
      waiting_first_expires_at: waitingExpiries.length ? new Date(Math.min(...waitingExpiries)).toISOString() : null },
    mine: mine ? { status: mine.status, discount_used: !!mine.discount_used_at } : null,
    can_enter: !!promo && promo.enabled === true && createdInWindow && !mine && neverPaid && caller.adminId === ownerId,
  });
}

async function mcpAction(action: string, caller: Caller | null, rawBody: unknown): Promise<Response> {
  const b = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}) as Record<string, unknown>;

  if (action === 'mcp_consent_info' || action === 'mcp_consent') {
    const rq = await mcpOpenRequest(b.request);
    if (!rq) return jsonResp({ ok: false, error: MCP_REQUEST_GONE, code: 'request_invalid' }, 400);
    // Cancel needs no account: it only sends the person back to the app that asked, saying "no".
    if (action === 'mcp_consent' && b.decision === 'deny') {
      return jsonResp({ ok: true, redirect: mcpReturnUrl(rq, { error: 'access_denied', error_description: 'The request was cancelled' }) });
    }
    if (action === 'mcp_consent' && b.decision !== 'allow') return errResp('Invalid decision', 400);
    if (!caller) return errResp('Unauthorized', 401);
    const me = await mcpPerson(caller);
    if (!me || !me.active) return errResp('Unauthorized', 401);
    const refused = me.superAdmin ? 'super_admin' : !me.enabled ? 'ai_apps_off' : null;

    if (action === 'mcp_consent_info') {
      if (me.superAdmin) return jsonResp({ ok: true, app: rq.app, refused });
      // What this person would be sharing: every company of the account, or for a manager their own sites only.
      const cos = (await restJson(`companies?admin_id=eq.${me.ownerId}&select=id,name&order=name.asc&limit=200`)) || [];
      let companies = cos.map((c: { name: unknown }) => String(c.name ?? ''));
      let sites: string[] | null = null;
      if (me.kind === 'manager') {
        const mine = [...(await managerSiteSet(me.id))].filter((id) => UUID_RE.test(id));
        const rows = mine.length ? (await restJson(`sites?id=in.(${mine.join(',')})&select=id,name,company_id&order=name.asc&limit=200`)) || [] : [];
        const coIds = new Set(cos.map((c: { id: string }) => c.id));
        const own = rows.filter((s: { company_id: string }) => coIds.has(s.company_id));
        sites = own.map((s: { name: unknown }) => String(s.name ?? ''));
        const used = new Set(own.map((s: { company_id: string }) => s.company_id));
        companies = cos.filter((c: { id: string }) => used.has(c.id)).map((c: { name: unknown }) => String(c.name ?? ''));
      }
      return jsonResp({
        ok: true, app: rq.app, refused, person: me.name, role: me.kind, companies, sites,
        plan_included: await mcpPlanIncluded(me.ownerId, cos.map((c: { name: unknown }) => String(c.name ?? ''))),
      });
    }

    if (refused) {
      logAudit(me.id, 'mcp_consent_refused', 'mcp_grants', undefined, `${rq.app}:${refused}`);
      return jsonResp({ ok: false, code: refused, error: refused === 'ai_apps_off'
        ? 'AI apps are switched off for this account. The account owner can allow them in the AI apps settings.'
        : 'This account cannot be connected to an AI app.' }, 403);
    }
    // The one-time code: random, kept here only as a hash, tied to this person, the app, its callback and its PKCE
    // challenge. Written BEFORE the hourly limit is counted, so a burst of parallel requests cannot slip under it.
    const code = 'pcc_ac_' + b64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
    const codeHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))), (x) => x.toString(16).padStart(2, '0')).join('');
    const made = await svcWrite('POST', 'mcp_auth_codes', {
      code_hash: codeHash, admin_id: me.id, client: rq.app, redirect_uri: rq.redirect, code_challenge: rq.challenge,
      expires_at: new Date(Date.now() + MCP_CODE_TTL_MS).toISOString(),
    });
    if (!made.ok) return errResp('Could not connect. Please try again.', 503);
    const recent = await restJson(`mcp_auth_codes?admin_id=eq.${me.id}&created_at=gt.${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}&select=code_hash&limit=${MCP_CONSENTS_PER_HOUR + 1}`);
    if (recent === null || recent.length > MCP_CONSENTS_PER_HOUR) {
      await svcWrite('DELETE', `mcp_auth_codes?code_hash=eq.${codeHash}`);
      logAudit(me.id, 'mcp_consent_rate_limited', 'mcp_grants', undefined, rq.app);
      return jsonResp({ ok: false, code: 'rate_limited', error: 'Too many connection attempts. Please wait an hour and try again.' }, 429);
    }
    logAudit(me.id, 'mcp_consent', 'mcp_grants', undefined, rq.app);
    return jsonResp({ ok: true, redirect: mcpReturnUrl(rq, { code }) });
  }

  if (!caller) return errResp('Unauthorized', 401);
  const me = await mcpPerson(caller);
  if (!me || !me.active) return errResp('Unauthorized', 401);

  if (action === 'mcp_list_grants') {
    if (me.superAdmin) return jsonResp({ ok: true, refused: 'super_admin', enabled: false, is_owner: false, plan_included: false, url: MCP_ISSUER, grants: [] });
    const people = me.kind === 'owner' ? await mcpAccountAdmins(me.ownerId) : [{ id: me.id, name: me.name }];
    const nameOf = new Map(people.map((p) => [p.id, typeof p.name === 'string' ? p.name : '']));
    const rows = people.length
      ? (await restJson(`mcp_grants?admin_id=in.(${people.map((p) => p.id).join(',')})&revoked_at=is.null&select=id,admin_id,client,created_at,last_used_at&order=created_at.desc&limit=200`)) || []
      : [];
    const cos = (await restJson(`companies?admin_id=eq.${me.ownerId}&select=name&limit=200`)) || [];
    return jsonResp({
      ok: true, enabled: me.enabled, is_owner: me.kind === 'owner', url: MCP_ISSUER,
      plan_included: await mcpPlanIncluded(me.ownerId, cos.map((c: { name: unknown }) => String(c.name ?? ''))),
      grants: rows.map((r: Record<string, unknown>) => ({
        id: r.id, app: r.client, person: nameOf.get(r.admin_id as string) ?? '', mine: r.admin_id === me.id,
        connected_at: r.created_at, last_used_at: r.last_used_at ?? null,
      })),
    });
  }

  if (action === 'mcp_revoke_grant') {
    const gid = b.grant_id;
    if (typeof gid !== 'string' || !UUID_RE.test(gid)) return errResp('Invalid connection', 400);
    const grant = (await restJson(`mcp_grants?id=eq.${gid}&revoked_at=is.null&select=id,admin_id&limit=1`))?.[0];
    // Unknown, already cancelled and somebody else's all answer the same, so there is nothing to probe.
    const notFound = () => errResp('Connection not found', 404);
    if (!grant || typeof grant.admin_id !== 'string') return notFound();
    const mine = grant.admin_id === me.id;
    if (!mine) {
      if (me.kind !== 'owner' || me.superAdmin) return notFound();
      if (!(await mcpAccountAdmins(me.ownerId)).some((p) => p.id === grant.admin_id)) return notFound();
    }
    const n = await mcpRevokeGrants(`id=eq.${gid}`, mine ? 'user' : 'owner');
    if (n) logAudit(me.id, 'mcp_grant_revoked', 'mcp_grants', undefined, mine ? 'user' : 'owner');
    return jsonResp({ ok: true });
  }

  if (action === 'set_ai_apps') {
    // The owner decides whether employee data may go to an AI service. Not a co-admin, not a manager, not support.
    if (me.kind !== 'owner' || me.superAdmin || caller.role !== 'admin') return errResp('Only the account owner can change this setting', 403);
    if (typeof b.enabled !== 'boolean') return errResp('Invalid value', 400);
    const upd = await svcWrite('PATCH', `admins?id=eq.${me.ownerId}`, { ai_apps_enabled: b.enabled }, true);
    if (!upd.ok || !upd.rows.length) return errResp('Could not save. Please try again.', 503);
    let cancelled = 0;
    if (!b.enabled) {
      const ids = (await mcpAccountAdmins(me.ownerId)).map((p) => p.id);
      if (ids.length) {
        cancelled = await mcpRevokeGrants(`admin_id=in.(${ids.join(',')})`, 'ai_apps_off');
        await svcWrite('DELETE', `mcp_auth_codes?admin_id=in.(${ids.join(',')})`);
      }
    }
    logAudit(me.id, b.enabled ? 'ai_apps_on' : 'ai_apps_off', 'admins', 'PATCH', String(cancelled));
    return jsonResp({ ok: true, enabled: b.enabled, cancelled });
  }
  return errResp('Unknown action', 400);
}

// ── punchRules port (BEGIN) ────────────────────────────────────────────────────────────────────
// A copy of sequenceVerdict and findTwin (with what they need) from the admin app, src/lib/punchRules.ts, which mirrors
// index.html. The watch approves a missed punch HERE, so it must judge a punch exactly as the phone would. Same behaviour,
// same test cases: tools/secure-db-regression/watch-punch-rules-test.mjs extracts this block (between the BEGIN and END
// lines) and runs the admin app's cases on it, and compares it with the app's own file when that repo is on the machine.
// Change the three together.
type PunchKind = 'IN' | 'OUT';
type PunchRef = {
  id: string; type: PunchKind; punched_at: string; punch_date: string; punch_time: string;
  source?: string | null; is_manual?: boolean | null;
};
type Verdict =
  | { kind: 'error'; code: 'alreadyIn' | 'notIn' | 'duplicate' | 'overlap'; other?: PunchRef }
  | { kind: 'warn'; code: 'nextIn' | 'nextOut' | 'alreadyIn' | 'notIn'; other?: PunchRef };
const DUP_PUNCH_WINDOW_MS = 10 * 60 * 1000;
const NEIGHBOUR_WINDOW_MS = 4 * 86400000;
const TWIN_WINDOW_MS = 16 * 3600 * 1000;

function neighbours<P extends { id: string; punched_at: string }>(
  rows: readonly P[], atIso: string, ignoreId?: string | null,
): { prev: P | null; next: P | null } {
  const t = new Date(atIso).getTime();
  const sorted = rows
    .filter((p) => p.id !== ignoreId)
    .slice()
    .sort((a, b) => new Date(a.punched_at).getTime() - new Date(b.punched_at).getTime());
  let prev: P | null = null;
  let next: P | null = null;
  for (const p of sorted) {
    const pt = new Date(p.punched_at).getTime();
    if (pt <= t) prev = p;
    else { next = p; break; }
  }
  return { prev, next };
}

function isNearDuplicate(other: { punched_at: string } | null | undefined, atIso: string): boolean {
  if (!other || !atIso) return false;
  const d = Math.abs(new Date(other.punched_at).getTime() - new Date(atIso).getTime());
  return Number.isFinite(d) && d <= DUP_PUNCH_WINDOW_MS;
}

function sequenceVerdict(type: PunchKind, prev: PunchRef | null, next: PunchRef | null, atIso: string): Verdict | null {
  if (type === 'IN') {
    if (prev && prev.type === 'IN') return { kind: 'error', code: 'alreadyIn', other: prev };
    if (next && next.type === 'IN' && isNearDuplicate(next, atIso)) return { kind: 'error', code: 'duplicate', other: next };
    if (next && next.type === 'IN') return { kind: 'warn', code: 'nextIn', other: next };
  } else {
    if (!prev || prev.type === 'OUT') return { kind: 'error', code: 'notIn', other: prev ?? undefined };
    if (next && next.type === 'OUT' && isNearDuplicate(next, atIso)) return { kind: 'error', code: 'duplicate', other: next };
    if (next && next.type === 'OUT') return { kind: 'warn', code: 'nextOut', other: next };
  }
  return null;
}

function findTwin<P extends PunchRef>(type: PunchKind, rows: readonly P[], atIso: string): { twin: P; after: Verdict | null } | null {
  const { prev, next } = neighbours(rows, atIso);
  const twin = prev && prev.type === type ? prev : next && next.type === type ? next : null;
  if (!twin) return null;
  const gap = Math.abs(new Date(twin.punched_at).getTime() - new Date(atIso).getTime());
  if (!Number.isFinite(gap) || gap > TWIN_WINDOW_MS) return null;
  const n = neighbours(rows, atIso, twin.id);
  const after = sequenceVerdict(type, n.prev, n.next, atIso);
  if (after?.kind === 'error') return null;
  return { twin, after };
}

// The phone turns the requested date and time into an instant in ITS time zone (toIso); the server has none, so it uses
// the company's (companies.digest_timezone, as portal_request_missed_punch does). admin_watch_approve_missed computes
// the same instant in SQL and refuses ('changed') if the two ever differ (e.g. a time skipped by a DST change).
function zonedTimeToUtcIso(date: string, time: string, tz: string): string | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(time);
  if (!d || !t) return null;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch { return null; }
  const wall = Date.UTC(+d[1], +d[2] - 1, +d[3], +t[1], +t[2], +(t[3] || 0));
  const offsetAt = (ms: number): number => {
    const p: Record<string, string> = {};
    for (const part of fmt.formatToParts(new Date(ms))) p[part.type] = part.value;
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms;
  };
  const first = wall - offsetAt(wall);
  const ms = wall - offsetAt(first);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
// ── punchRules port (END) ──────────────────────────────────────────────────────────────────────

// ── Admin Apple Watch (2026-11-28) ─────────────────────────────────────────────────────────────
// Contract: admin-watch-api-contract.md (owner's notes); design: watch-security-design.md, Feature 2.
// The watch has its OWN token (admin_watch_sessions, a child of one phone session, hashed, 30 days at most), minted only
// by the phone action watch_issue. ONE watch per admin (owner, 2026-12-11): watch_issue ends every earlier watch of the
// admin in the same transaction (admin_issue_watch_session, migration 20261213_admin_one_watch). The app's single
// "Sign out the watch" button calls watch_signout_all (every watch of the admin, whichever phone connected it). The
// phone's watch_signout stays scoped to THIS phone session: the app calls it on every logout and when a device becomes
// a kiosk, and signing out of a tablet must not end the watch on the owner's wrist. A request carrying a watchToken reaches the four WATCH_ACTIONS and nothing else: no
// table route, no other action, never together with a sessionToken or a kiosk id. Role, status and plan are read again
// on every call, so a removed manager or a downgraded account loses the watch at once. Managers only ever see and decide
// what is at their own sites. Phone actions (sessionToken): watch_issue, watch_status, watch_signout, follows_get,
// follows_set, watch_signout_all. The two tables are deliberately NOT in APP_TABLES: these actions are the only way to them.
// A lookup that cannot be answered (database error) gives 503, never 401: the watch must not forget a good token because
// of an outage. 401 means the lookup was answered and the token or the person is not valid.
// Plans (owner, 2026-11-29): the watch and punch notifications (follows) from Growth up. Free and Starter are refused.
const WATCH_ACTIONS = new Set(['watch_whos_in', 'watch_requests', 'watch_decide', 'watch_signout']);
const WATCH_PHONE_ACTIONS = new Set(['watch_issue', 'watch_status', 'watch_signout', 'watch_signout_all', 'follows_get', 'follows_set']);
const WATCH_TOKEN_RE = /^[0-9a-f]{64}$/;
const FOLLOWS_MAX = 25;
const WATCH_DECIDE_PER_10MIN = 30;
const WATCH_LIST_MAX = 50;

const watchNo = (error: string, status: number) => jsonResp({ ok: false, error }, status);

// A function that answers one value (text, number). null when it cannot be called.
async function rpcValue(fn: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    return r.ok ? await r.json().catch(() => null) : null;
  } catch { return null; }
}
async function rpcRows(fn: string, args: Record<string, unknown>): Promise<any[] | null> {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return Array.isArray(j) ? j : null;
  } catch { return null; }
}

// The caller as of now: active (not a pending invitation), not past an end date, owner / co-admin / manager of an active
// account, never the super admin. rank = the account's plan (admin_plan_rank: 0 free, 1 starter, 2 growth, ...).
// 'unavailable' = a lookup could not be answered; 'invalid' = answered, and this person may not use the watch.
type WatchPersonResult = { caller: Caller; rank: number } | 'invalid' | 'unavailable';
async function watchPerson(adminId: string): Promise<WatchPersonResult> {
  if (!TOKEN_RE.test(adminId)) return 'invalid';
  const cols = 'id,parent_admin_id,role,status,expires_at';
  const meRows = await restJson(`admins?id=eq.${adminId}&select=${cols}&limit=1`);
  if (meRows === null) return 'unavailable';
  const me = meRows[0];
  if (!me) return 'invalid';
  const ownerId = typeof me.parent_admin_id === 'string' && me.parent_admin_id ? me.parent_admin_id : me.id;
  if (!TOKEN_RE.test(ownerId)) return 'invalid';
  let owner = me;
  if (ownerId !== me.id) {
    const ownerRows = await restJson(`admins?id=eq.${ownerId}&select=${cols}&limit=1`);
    if (ownerRows === null) return 'unavailable';
    owner = ownerRows[0];
    if (!owner) return 'invalid';
  }
  const current = (row: any): boolean => row.status === 'active' && (!row.expires_at || new Date(row.expires_at).getTime() > Date.now());
  if (!current(me) || !current(owner)) return 'invalid';
  if (me.role !== 'admin' && me.role !== 'manager') return 'invalid';
  if (owner.role !== 'admin') return 'invalid';
  let rank: unknown = null;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/admin_plan_rank`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_admin: adminId }),
    });
    if (!r.ok) return 'unavailable';
    rank = await r.json();
  } catch { return 'unavailable'; }
  return { caller: { adminId, primaryAdminId: ownerId, role: me.role }, rank: typeof rank === 'number' ? rank : 0 };
}

// The account's companies and, for a manager, their sites (null = every site of those companies). null when the database
// could not answer (the caller then gets 503).
type WatchScope = { companies: string[]; sites: string[] | null };
async function watchScope(c: Caller): Promise<WatchScope | null> {
  const cos = await restJson(`companies?admin_id=eq.${c.primaryAdminId}&select=id`);
  if (cos === null) return null;
  const companies = cos.map((r: { id: unknown }) => r.id).filter((id): id is string => typeof id === 'string' && TOKEN_RE.test(id));
  if (c.role !== 'manager') return { companies, sites: null };
  const ms = await restJson(`manager_sites?manager_id=eq.${c.adminId}&select=site_id`);
  if (ms === null) return null;
  return { companies, sites: ms.map((r: { site_id: unknown }) => r.site_id).filter((id): id is string => typeof id === 'string' && TOKEN_RE.test(id)) };
}

// This admin's follows that they may still see (of the account; a manager: at their own sites). Follows that fell out of
// scope (a manager moved, an employee moved site) are deleted here, so they never count toward the 25 and never come back
// by surprise. null when the database could not answer.
async function followsInScope(c: Caller, sc: WatchScope): Promise<string[] | null> {
  const rows = await restJson(`admin_punch_follows?admin_id=eq.${c.adminId}&select=employee_id&order=created_at.asc&limit=100`);
  if (rows === null) return null;
  const ids = rows.map((r) => r.employee_id).filter((e) => typeof e === 'string' && TOKEN_RE.test(e));
  if (!ids.length) return [];
  const emps = await restJson(`employees?id=in.(${ids.join(',')})&select=id,company_id,site_id&limit=${ids.length}`);
  if (emps === null) return null;
  const ok = new Set(emps.filter((e: any) => sc.companies.includes(e.company_id) && (!sc.sites || (typeof e.site_id === 'string' && sc.sites.includes(e.site_id))))
    .map((e: any) => e.id));
  const gone = ids.filter((e) => !ok.has(e));
  if (gone.length) {
    const del = await svcWrite('DELETE', `admin_punch_follows?admin_id=eq.${c.adminId}&employee_id=in.(${gone.join(',')})`);
    if (!del.ok) return null;
    logAudit(c.adminId, 'punch_follow_pruned', 'admin_punch_follows', 'DELETE', String(gone.length));
  }
  return ids.filter((e) => ok.has(e));
}

async function siteNames(ids: unknown[], companies: string[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((s): s is string => typeof s === 'string' && TOKEN_RE.test(s)))];
  const out = new Map<string, string>();
  if (!list.length || !companies.length) return out;
  const rows = await restJson(`sites?id=in.(${list.join(',')})&company_id=in.(${companies.join(',')})&select=id,name&limit=${list.length}`);
  for (const r of rows || []) out.set(r.id, typeof r.name === 'string' ? r.name : '');
  return out;
}

// A time-off request is a manager's when it is at one of their sites, or has no site and the employee's site is theirs
// (the write rule of managerScopeViolation). Missed punches: the request's own site (the read rule).
async function timeOffInScope(rows: any[], mine: Set<string>): Promise<any[]> {
  const noSite = rows.filter((r) => !r.site_id).map((r) => r.emp_id).filter((e) => typeof e === 'string' && TOKEN_RE.test(e));
  const empSite = new Map<string, string | null>();
  if (noSite.length) {
    const emps = await restJson(`employees?id=in.(${[...new Set(noSite)].join(',')})&select=id,site_id&limit=${noSite.length}`);
    for (const e of emps || []) empSite.set(e.id, e.site_id ?? null);
  }
  return rows.filter((r) => r.site_id ? mine.has(r.site_id) : mine.has(empSite.get(r.emp_id) ?? ''));
}

// Watch side: the caller is whoever owns the watch token. Signing out works whatever has happened to the account since.
async function watchTokenAction(action: string, watchToken: string, rawBody: unknown): Promise<Response> {
  if (!WATCH_TOKEN_RE.test(watchToken)) return watchNo('Unauthorized', 401);
  const found = await rpcRows('_admin_watch_session_lookup', { p_token: watchToken });
  if (found === null) return watchNo('Service unavailable', 503);
  const sess = found[0];
  if (!sess || typeof sess.admin_id !== 'string' || !TOKEN_RE.test(sess.admin_id) || !sess.expires_at || new Date(sess.expires_at).getTime() <= Date.now()) {
    return watchNo('Unauthorized', 401);
  }
  if (action === 'watch_signout') {
    if ((await rpcValue('admin_watch_signout', { p_watch_token: watchToken, p_phone_session: null })) === null) return watchNo('Service unavailable', 503);
    return jsonResp({ ok: true });
  }
  const person = await watchPerson(sess.admin_id);
  if (person === 'unavailable') return watchNo('Service unavailable', 503);
  if (person === 'invalid' || person.rank < 2) return watchNo('Unauthorized', 401);
  const c = person.caller;
  const sc = await watchScope(c);
  if (!sc) return watchNo('Service unavailable', 503);
  const b = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}) as Record<string, unknown>;

  if (action === 'watch_whos_in') {
    const asOf = new Date().toISOString();
    if (!sc.companies.length || (sc.sites && !sc.sites.length)) return jsonResp({ ok: true, as_of: asOf, sites: [] });
    const rows = await rpcRows('admin_watch_whos_in', { p_company_ids: sc.companies, p_site_ids: sc.sites });
    if (rows === null) return watchNo('Could not load who is in', 503);
    const bySite = new Map<string, { site_id: string | null; site_name: string; people: { employee_id: string; name: string; since: string }[] }>();
    for (const r of rows) {
      const key = typeof r.site_id === 'string' ? r.site_id : '';
      if (!bySite.has(key)) bySite.set(key, { site_id: key || null, site_name: typeof r.site_name === 'string' ? r.site_name : '', people: [] });
      bySite.get(key)!.people.push({ employee_id: String(r.employee_id), name: typeof r.name === 'string' ? r.name : '', since: String(r.since) });
    }
    const sites = [...bySite.values()].sort((x, y) => x.site_name.localeCompare(y.site_name));
    for (const s of sites) s.people.sort((x, y) => Date.parse(x.since) - Date.parse(y.since));
    return jsonResp({ ok: true, as_of: asOf, sites });
  }

  if (action === 'watch_requests') {
    if (!sc.companies.length || (sc.sites && !sc.sites.length)) return jsonResp({ ok: true, missed: [], time_off: [] });
    const cos = `company_id=in.(${sc.companies.join(',')})`;
    const missedScope = sc.sites ? `&site_id=in.(${sc.sites.join(',')})` : '';
    const toScope = sc.sites ? `&or=(site_id.in.(${sc.sites.join(',')}),site_id.is.null)` : '';
    const missed = await restJson(`missed_punch_requests?status=eq.pending&${cos}${missedScope}&select=id,company_id,site_id,emp_name,type,requested_date,requested_time,reason,created_at&order=created_at.asc,id.asc&limit=${WATCH_LIST_MAX}`);
    let off = await restJson(`time_off?status=eq.pending&${cos}${toScope}&select=id,company_id,site_id,emp_id,emp_name,kind,start_date,end_date,hours_per_day,reason,created_at&order=created_at.asc,id.asc&limit=${WATCH_LIST_MAX}`);
    if (missed === null || off === null) return watchNo('Could not load the requests', 503);
    if (sc.sites) off = await timeOffInScope(off, new Set(sc.sites));
    const names = await siteNames([...missed.map((r) => r.site_id), ...off.map((r) => r.site_id)], sc.companies);
    const inCo = (r: any) => sc.companies.includes(r.company_id);
    return jsonResp({
      ok: true,
      missed: missed.filter(inCo).map((r) => ({
        id: r.id, emp_name: r.emp_name ?? '', type: r.type, requested_date: r.requested_date, requested_time: r.requested_time,
        reason: r.reason ?? null, site_name: names.get(r.site_id) ?? '', created_at: r.created_at ?? null,
      })),
      time_off: off.filter(inCo).map((r) => ({
        id: r.id, emp_name: r.emp_name ?? '', kind: r.kind, start_date: r.start_date, end_date: r.end_date,
        hours_per_day: r.hours_per_day == null ? null : Number(r.hours_per_day), reason: r.reason ?? null,
        site_name: names.get(r.site_id) ?? '', created_at: r.created_at ?? null,
      })),
    });
  }

  // watch_decide
  const kind = b.kind, id = b.id, decision = b.decision;
  if ((kind !== 'missed_punch' && kind !== 'time_off') || typeof id !== 'string' || !UUID_RE.test(id)
      || (decision !== 'approved' && decision !== 'denied')) {
    return watchNo('Invalid request', 400);
  }
  // Every attempt is written down BEFORE it is counted, so a burst of parallel taps cannot slip under the limit.
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/audit_log`, {
      method: 'POST',
      headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
      body: JSON.stringify({ admin_id: c.adminId, event: 'watch_decide', table_name: kind, method: decision, filter: `id=eq.${id}` }),
    });
  } catch { /* counted below either way */ }
  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recent = await restJson(`audit_log?admin_id=eq.${c.adminId}&event=eq.watch_decide&at=gte.${since}&select=id&limit=${WATCH_DECIDE_PER_10MIN + 1}`);
  if (recent === null || recent.length > WATCH_DECIDE_PER_10MIN) return watchNo('rate_limited', 429);

  const result = await watchDecide(c, sc, kind, id, decision);
  logAudit(c.adminId, 'watch_decided', kind, decision, `${result}:${id}`);
  if (result === 'error') return watchNo('Could not save the decision', 503);
  if (result === 'done') {
    // The usual decision notice (email / employee push), by the same path as the phone and the website. Not awaited: the
    // decision is saved, and the watch gets its answer without waiting for the mail.
    const notice = notifyRequestAction(c, null, null, { kind, request_id: id, mode: 'decision' }).then(() => {}).catch(() => {});
    // @ts-ignore EdgeRuntime is a Supabase Edge Functions global
    if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(notice);
  }
  return jsonResp({ ok: true, result });
}

type DecideResult = 'done' | 'already_decided' | 'needs_phone' | 'not_found' | 'error';
async function watchDecide(
  c: Caller, sc: WatchScope, kind: string, id: string, decision: string,
): Promise<DecideResult> {
  if (!sc.companies.length || (sc.sites && !sc.sites.length)) return 'not_found';
  const cos = `company_id=in.(${sc.companies.join(',')})`;
  const table = kind === 'time_off' ? 'time_off' : 'missed_punch_requests';
  const cols = kind === 'time_off' ? 'id,company_id,site_id,emp_id,status'
    : 'id,company_id,site_id,emp_id,emp_name,type,requested_date,requested_time,status';
  const found = await restJson(`${table}?id=eq.${id}&${cos}&select=${cols}&limit=1`);
  if (found === null) return 'error';
  const row = found[0];
  // Another account's request, one outside a manager's sites and one that does not exist all answer the same.
  if (!row || !sc.companies.includes(row.company_id)) return 'not_found';
  if (sc.sites) {
    const mine = new Set(sc.sites);
    const ok = kind === 'time_off' ? (await timeOffInScope([row], mine)).length === 1 : (typeof row.site_id === 'string' && mine.has(row.site_id));
    if (!ok) return 'not_found';
  }
  if (row.status !== 'pending') return 'already_decided';
  // reviewed_by is always the caller of this watch token. Nothing in the request body is written.
  const stamp = { status: decision, reviewed_by: c.adminId, reviewed_at: new Date().toISOString() };

  if (kind === 'time_off' || decision === 'denied') {
    // Pinned to the site the scope was checked on: a request moved to another site in between matches nothing.
    const atSite = row.site_id == null ? 'site_id=is.null' : TOKEN_RE.test(String(row.site_id)) ? `site_id=eq.${row.site_id}` : '';
    if (!atSite) return 'not_found';
    const upd = await svcWrite('PATCH', `${table}?id=eq.${id}&status=eq.pending&${cos}&${atSite}`, stamp, true);
    if (!upd.ok) return 'error';
    return upd.rows.length ? 'done' : 'already_decided';
  }

  // Approving a missed punch writes a real punch: the phone's sequence check first, then one atomic write.
  if ((row.type !== 'IN' && row.type !== 'OUT') || typeof row.emp_id !== 'string' || !TOKEN_RE.test(row.emp_id)) return 'needs_phone';
  const co = TOKEN_RE.test(String(row.company_id)) ? (await restJson(`companies?id=eq.${row.company_id}&select=digest_timezone&limit=1`))?.[0] : null;
  const tz = typeof co?.digest_timezone === 'string' && co.digest_timezone ? co.digest_timezone : 'America/Toronto';
  const iso = zonedTimeToUtcIso(String(row.requested_date ?? ''), String(row.requested_time ?? ''), tz);
  if (!iso) return 'needs_phone';
  const t = Date.parse(iso);
  const from = new Date(t - NEIGHBOUR_WINDOW_MS).toISOString(), to = new Date(t + NEIGHBOUR_WINDOW_MS).toISOString();
  const around = await restJson(`punches?emp_id=eq.${row.emp_id}&punched_at=gte.${encodeURIComponent(from)}&punched_at=lte.${encodeURIComponent(to)}` +
    `&select=id,type,punched_at,punch_date,punch_time,source,is_manual&order=punched_at.asc,id.asc&limit=1000`);
  if (around === null || around.length >= 1000) return 'needs_phone';
  const { prev, next } = neighbours(around as PunchRef[], iso);
  if (sequenceVerdict(row.type, prev, next, iso) || findTwin(row.type, around as PunchRef[], iso)) return 'needs_phone';
  const res = await rpcValue('admin_watch_approve_missed', {
    p_request: id, p_admin: c.adminId, p_company_ids: sc.companies, p_site_ids: sc.sites,
    p_punched_at: iso, p_prev_id: prev?.id ?? null, p_next_id: next?.id ?? null,
  });
  if (res === 'done' || res === 'already_decided' || res === 'not_found') return res;
  if (res === 'changed') return 'needs_phone';
  return 'error';
}

// Phone side: a full admin session (sessionToken). Signing the watch out needs nothing more; the rest needs an active
// owner, co-admin or manager on Growth or up (turning a follow off always works).
async function watchPhoneAction(action: string, caller: Caller | null, sessionToken: string | null, rawBody: unknown): Promise<Response> {
  if (!caller || !sessionToken) return watchNo('Unauthorized', 401);
  const b = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}) as Record<string, unknown>;
  if (action === 'watch_signout') {
    if ((await rpcValue('admin_watch_signout', { p_watch_token: null, p_phone_session: sessionToken })) === null) return watchNo('Service unavailable', 503);
    return jsonResp({ ok: true });
  }
  // "Sign out the watch" (and, in older app versions, "Sign out all my watches"): every watch of THIS admin, whichever
  // phone session issued it. The admin comes from the server-checked session (caller), never from the body.
  // Any plan, any role: ending access is never refused.
  if (action === 'watch_signout_all') {
    if (!TOKEN_RE.test(caller.adminId)) return watchNo('Unauthorized', 401);
    const del = await svcWrite('DELETE', `admin_watch_sessions?admin_id=eq.${caller.adminId}&select=admin_id`, undefined, true);
    if (!del.ok) return watchNo('Service unavailable', 503);
    logAudit(caller.adminId, 'admin_watch_signout_all', 'admin_watch_sessions', 'DELETE', String(del.rows.length));
    return jsonResp({ ok: true, signed_out: del.rows.length });
  }
  const person = await watchPerson(caller.adminId);
  if (person === 'unavailable') return watchNo('Service unavailable', 503);
  if (person === 'invalid') return watchNo('Forbidden', 403);
  // Turning a follow OFF is never refused for the plan (an account that moved down can still tidy up).
  if (person.rank < 2 && !(action === 'follows_set' && b.on === false)) return watchNo('plan', 402);
  const c = person.caller;

  if (action === 'watch_issue') {
    const label = typeof b.label === 'string' ? b.label.slice(0, 60) : null;
    const row = (await rpcRows('admin_issue_watch_session', { p_session: sessionToken, p_label: label }))?.[0];
    if (!row) return watchNo('Could not connect the watch. Please try again.', 503);
    if (row.result === 'ok' && typeof row.watch_token === 'string' && WATCH_TOKEN_RE.test(row.watch_token)) {
      // The token is in this answer and nowhere else: never logged, never stored in the clear.
      return jsonResp({ ok: true, token: row.watch_token, expires_at: row.watch_expires_at });
    }
    if (row.result === 'rate_limited') return watchNo('rate_limited', 429);
    if (row.result === 'plan') return watchNo('plan', 402);
    if (row.result === 'unauthorized') return watchNo('Unauthorized', 401);
    return watchNo('Forbidden', 403);
  }

  if (action === 'watch_status') {
    const rows = await rpcRows('admin_watch_status', { p_session: sessionToken });
    if (rows === null) return watchNo('Could not read the watch status', 503);
    // The admin's one watch, whichever phone connected it; this_phone = it was connected from this phone session (the app
    // only refreshes a watch by itself when it is its own, so two phones never take the watch from each other).
    const w = rows[0];
    return jsonResp({ ok: true, connected: !!w, label: w?.label ?? null, created_at: w?.created_at ?? null, last_used_at: w?.last_used_at ?? null, this_phone: w?.this_phone === true });
  }

  const sc = await watchScope(c);
  if (!sc) return watchNo('Service unavailable', 503);
  // Employees this caller may follow: of the account, and for a manager at their own sites.
  const inScope = (e: any): boolean => !!e && sc.companies.includes(e.company_id) && (!sc.sites || (typeof e.site_id === 'string' && sc.sites.includes(e.site_id)));

  if (action === 'follows_get') {
    const ids = await followsInScope(c, sc);
    if (ids === null) return watchNo('Could not read your notifications', 503);
    return jsonResp({ ok: true, allowed: person.rank >= 2, max: FOLLOWS_MAX, employee_ids: ids });
  }

  // follows_set
  const empId = b.employee_id, on = b.on;
  if (typeof empId !== 'string' || !UUID_RE.test(empId) || typeof on !== 'boolean') return watchNo('Invalid request', 400);
  if (!on) {
    const del = await svcWrite('DELETE', `admin_punch_follows?admin_id=eq.${c.adminId}&employee_id=eq.${empId}`);
    if (!del.ok) return watchNo('Could not save. Please try again.', 503);
    logAudit(c.adminId, 'punch_follow_off', 'admin_punch_follows', 'DELETE', `employee_id=eq.${empId}`);
    return jsonResp({ ok: true });
  }
  if (person.rank < 2) return watchNo('plan', 402);
  const emp = (await restJson(`employees?id=eq.${empId}&select=id,company_id,site_id&limit=1`))?.[0];
  if (!inScope(emp)) return watchNo('Forbidden', 403);
  const mineNow = await followsInScope(c, sc);
  if (mineNow === null) return watchNo('Could not save. Please try again.', 503);
  if (mineNow.includes(empId)) return jsonResp({ ok: true });
  if (mineNow.length >= FOLLOWS_MAX) return watchNo('limit', 409);
  // The database holds the limit too (a per-admin lock, then a count), so two parallel taps cannot make 26.
  const made = await svcWrite('POST', 'admin_punch_follows', { admin_id: c.adminId, employee_id: empId });
  if (!made.ok) {
    const again = await restJson(`admin_punch_follows?admin_id=eq.${c.adminId}&select=employee_id&limit=${FOLLOWS_MAX + 1}`);
    if (again?.some((r) => r.employee_id === empId)) return jsonResp({ ok: true });
    if (again && again.length >= FOLLOWS_MAX) return watchNo('limit', 409);
    return watchNo('Could not save. Please try again.', 503);
  }
  logAudit(c.adminId, 'punch_follow_on', 'admin_punch_follows', 'POST', `employee_id=eq.${empId}`);
  return jsonResp({ ok: true });
}

// ── Main handler ──────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (req.method !== 'POST') return errResp('Method not allowed', 405);

  // Parse request body
  let filter: string;
  let table: string, method: string, body: unknown,
      sessionToken: string | null,
      kioskSiteId: string | null, action: string | null,
      pinProof: string | null, kioskStrict: boolean,
      watchToken: unknown, hasSession: boolean,
      deviceId: unknown, deviceSecret: unknown;
  try {
    const p = await req.json();
    table        = p.table;
    method       = p.method;
    filter       = p.filter || '';
    body         = p.body   || null;
    sessionToken = p.sessionToken || null;
    // Presence, not validity: a watch request that also carries any session token is refused below.
    hasSession   = p.sessionToken !== undefined && p.sessionToken !== null;
    watchToken   = p.watchToken ?? null;
    kioskSiteId  = p.kioskSiteId  || null;
    deviceId     = p.deviceId ?? null;
    deviceSecret = p.deviceSecret ?? null;
    action       = p.action || null;
    pinProof     = typeof p.pinToken === 'string' ? p.pinToken : null;
    kioskStrict  = p.kioskV === 2 || Date.now() >= await kioskStrictFrom();
  } catch {
    return errResp('Invalid request body', 400);
  }
  // Set on a kiosk punch that carries an operation id, so a retried insert answers with the row the first try wrote.
  let kioskOp: { empId: string; opId: string; type: string } | null = null;
  // ── Request-shape validation (security) ──────────────────────────────────────────────────────
  // `method` used to be compared with exact upper-case strings below, so any other spelling
  // ('post', 'get', 'delete') skipped the auth gate, the protected-table gate and the tenant scoping
  // but was still forwarded upstream with the service key (fetch normalises the case). Normalise it
  // once and refuse anything outside the four verbs the apps use.
  if (typeof method === 'string') method = method.toUpperCase();
  // action requests don't need table/method
  if (!action && (!table || !method)) return errResp('Missing table or method', 400);
  if (!action && !ALLOWED_METHODS.has(method)) return errResp('Method not allowed', 405);
  if (!action && (typeof table !== 'string' || !TABLE_NAME_RE.test(table))) return errResp('Invalid table', 400);
  // A literal '#' ends the URL's query, so everything appended after it (the tenant scope!) would
  // be dropped from the upstream request. Control characters have no place in a filter either.
  // PostgREST also splits the query on ';' (2026-11-28): a raw ';' let a caller add a second select= that wins over ours,
  // renaming hidden columns past every strip and allowlist. Values that need one are sent encoded (%3B), which is safe.
  if (typeof filter !== 'string' || filter.length > 8000 || /[#;\u0000-\u001f\u007f]/.test(filter)) {
    return errResp('Invalid filter', 400);
  }
  filter = sanitizeSelect(filter);
  if (table === 'kiosk_devices') {
    let plain = '';
    try { plain = decodeURIComponent(filter); } catch { return errResp('Invalid filter', 400); }
    if (/secret_hash/i.test(plain) || /secret_hash/i.test(filter)) return errResp('Invalid filter', 400);
  }
  // Identifiers that are interpolated into upstream URLs must be plain tokens, never query syntax.
  if (sessionToken !== null && (typeof sessionToken !== 'string' || !TOKEN_RE.test(sessionToken))) sessionToken = null;
  if (kioskSiteId !== null && (typeof kioskSiteId !== 'string' || !TOKEN_RE.test(kioskSiteId))) return errResp('Unauthorized', 401);
  // One spelling per site: the wrong-PIN counters are kept by this text, so another casing must not start a fresh count.
  if (kioskSiteId !== null && UUID_RE.test(kioskSiteId)) kioskSiteId = kioskSiteId.toLowerCase();

  // ── Admin Apple Watch: a watch token reaches the four watch actions and nothing else ─────────────────
  // Resolved here, before any other route: no table path (table, method and filter are never used), no other action,
  // and never together with a session token or a kiosk id.
  if (watchToken !== null) {
    if (hasSession || kioskSiteId !== null || pinProof !== null || typeof action !== 'string' || !WATCH_ACTIONS.has(action)) {
      return watchNo('Forbidden', 403);
    }
    if (typeof watchToken !== 'string') return watchNo('Unauthorized', 401);
    return await watchTokenAction(action, watchToken, body);
  }
  // ...and the watch-only actions need a watch token (watch_signout is also the phone's, with its session).
  if (action !== null && WATCH_ACTIONS.has(action) && action !== 'watch_signout') return watchNo('Forbidden', 403);

  // ── Tablet approval: every request that speaks for a kiosk site is checked here, before any route ─────────
  if (kioskSiteId !== null) {
    const why = await kioskDeviceRefusal(kioskSiteId, deviceId, deviceSecret);
    if (why === 'unavailable') return errResp('The server is temporarily unavailable', 503);
    if (why) {
      const devTag = typeof deviceId === 'string' && DEVICE_ID_RE.test(deviceId) ? deviceId : '-';
      if (shouldLogRefusal(`${kioskSiteId}|${devTag}|${why}`)) logAudit(null, 'kiosk_device_refused', `site:${kioskSiteId}`, `${why} device:${devTag}`, '');
      return jsonResp({ ok: false, error: why, code: why }, 401);
    }
  }

  // ── Server-side actions (non-CRUD) ──────────────────────────────────────
  // Same shape as request_reset_code below, for the employee portal. Kept separate rather
  // than parameterised so the two cannot be confused: an employee's code must never be able
  // to reset an admin account, and vice versa — the purpose string is the whole boundary.
  if (action === 'portal_request_reset') {
    const email = (typeof (body as any)?.email === 'string') ? (body as any).email.trim() : '';
    if (!email) return errResp('Missing email', 400);
    try {
      const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/issue_email_code`, {
        method: 'POST',
        headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_email: email, p_purpose: 'portal_reset' }),
      });
      const issued = await rpcRes.json().catch(() => null);
      if (issued && issued.ok && issued.exists && issued.code) {
        // Sent in the background so the response time is identical whether or not the account
        // exists — otherwise the delay itself reveals which addresses are real.
        const emailJob = fetch(`${SUPABASE_URL}/functions/v1/send-verification`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: issued.email,
            name: issued.name || '',
            code: issued.code,
            subject: 'Reset your PunchClock password | Réinitialisez votre mot de passe',
            purpose: 'password_reset',
          }),
        }).then(() => {}).catch(() => {});
        // @ts-ignore EdgeRuntime is a Supabase Edge Functions global
        if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(emailJob);
      }
      // Always ok:true — never reveal whether that address has a portal account.
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    } catch {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }
  }

  if (action === 'request_reset_code') {
    const email = (typeof (body as any)?.email === 'string') ? (body as any).email.trim() : '';
    if (!email) return errResp('Missing email', 400);
    try {
      // 1. Issue code server-side (service role). Plaintext code stays on the server.
      const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/issue_email_code`, {
        method: 'POST',
        headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_email: email, p_purpose: 'password_reset' }),
      });
      const issued = await rpcRes.json().catch(() => null);
      // Always respond ok:true to avoid revealing whether the account exists.
      if (issued && issued.ok && issued.exists && issued.code) {
        // 2. Email the code in the background (EdgeRuntime.waitUntil) so the response
        // returns at the same time whether or not the account exists — this closes the
        // reset timing side-channel. Failures are swallowed and never surfaced.
        const emailJob = fetch(`${SUPABASE_URL}/functions/v1/send-verification`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: issued.email,
            name: issued.name || '',
            code: issued.code,
            subject: 'Reset your PunchClock Crew password',
            purpose: 'password_reset',
          }),
        }).then(() => {}).catch(() => {});
        // @ts-ignore EdgeRuntime is a Supabase Edge Functions global
        if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(emailJob);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    } catch {
      // Even on internal error, return ok:true (don't reveal anything to caller).
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    }
  }

  if (action === 'request_registration_code') {
    const email = (typeof (body as any)?.email === 'string') ? (body as any).email.trim().toLowerCase() : '';
    const name  = (typeof (body as any)?.name === 'string') ? (body as any).name : '';
    if (!email) return errResp('Missing email', 400);
    try {
      const rpcRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/issue_email_code`, {
        method: 'POST',
        headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_email: email, p_purpose: 'registration' }),
      });
      const issued = await rpcRes.json().catch(() => null);

      // Registration legitimately reveals email-taken so the user can go log in.
      if (issued && issued.ok === false && issued.error === 'email_taken') {
        return new Response(JSON.stringify({ ok: false, error: 'email_taken' }), {
          status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
        });
      }

      if (issued && issued.ok && issued.exists && issued.code) {
        // Email in the background (see request_reset_code) — keeps the response snappy
        // and timing uniform. Failures are swallowed.
        const emailJob = fetch(`${SUPABASE_URL}/functions/v1/send-verification`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: issued.email,
            name: name || '',
            code: issued.code,
          }),
        }).then(() => {}).catch(() => {});
        // @ts-ignore EdgeRuntime is a Supabase Edge Functions global
        if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(emailJob);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
      });
    } catch {
      return errResp('Internal server error');
    }
  }

  // Resolve the authenticated caller once, from the opaque session token.
  const caller = await resolveCaller(sessionToken);
  const authedAdminId = caller?.adminId ?? null;
  // The owner is suspended for non-payment: their co-admins and managers get nothing until billing is fixed (E-09).
  // Kiosks and the employee portal do not come through here with a session and keep punching.
  if (caller?.ownerSuspended) {
    logAudit(authedAdminId, 'owner_suspended_blocked', typeof table === 'string' ? table : undefined, typeof method === 'string' ? method : undefined, action ?? undefined);
    return new Response(JSON.stringify({ error: 'The account owner needs to update billing.', code: 'owner_billing' }),
      { status: 403, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  // A table request may not filter, sort or upsert on a column the response hides (audit E-03). Checked before any
  // role check or tenant scoping reads upstream with the caller's filter, so no answer depends on the hidden value.
  if (!action && typeof table === 'string' && Object.hasOwn(HIDDEN_COLS, table)) {
    const named = hiddenColumnNamed(table, filter);
    if (named) {
      if (shouldLogRefusal(`hidden:${authedAdminId ?? 'anon'}:${table}`)) logAudit(authedAdminId, 'hidden_filter_blocked', table, method, named);
      return errResp('Forbidden', 403);
    }
  }

  // -- Start the 14-day scheduling add-on trial --
  // The end date is computed here, never accepted from the client, and the trial is offered
  // exactly once: a non-null scheduling_trial_ends_at (past or future) makes the account
  // ineligible. The trial belongs to the tenant owner, so a co-admin cannot start a second one
  // on their own row; only the account owner may start it at all, since it precedes a charge.
  if (action === 'start_scheduling_trial') {
    if (!caller) return errResp('Unauthorized', 401);
    if (caller.adminId !== caller.primaryAdminId) {
      return errResp('Only the account owner can start the scheduling trial', 403);
    }
    const ownerRows = await fetch(
      `${SUPABASE_URL}/rest/v1/admins?id=eq.${caller.primaryAdminId}&select=plan,scheduling_addon,scheduling_trial_ends_at&limit=1`,
      { headers: { 'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}` } }
    ).then(r => r.ok ? r.json() : null).catch(() => null);
    const owner = Array.isArray(ownerRows) ? ownerRows[0] : null;
    if (!owner) return errResp('Account not found', 404);
    // Growth and up include Scheduling: nothing to try, and the trial stays unused should the account move to Starter.
    if (SCHEDULING_INCLUDED_PLANS.has(String(owner.plan ?? ''))) return errResp('Scheduling is already included in your plan', 400);
    if (owner.scheduling_addon) return errResp('Scheduling is already active on this account', 400);
    if (owner.scheduling_trial_ends_at) return errResp('The scheduling trial has already been used', 400);

    const endsAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
    // The is.null filter makes this idempotent under a double-click: the second request matches
    // no row, and an empty result set means the trial was already started.
    const upd = await fetch(
      `${SUPABASE_URL}/rest/v1/admins?id=eq.${caller.primaryAdminId}&scheduling_trial_ends_at=is.null`,
      {
        method: 'PATCH',
        headers: {
          'apikey': SERVICE_KEY, 'Authorization': `Bearer ${SERVICE_KEY}`,
          'Content-Type': 'application/json', 'Prefer': 'return=representation',
        },
        body: JSON.stringify({ scheduling_trial_ends_at: endsAt }),
      }
    );
    if (!upd.ok) return errResp('Could not start the trial. Please try again.');
    const updated = await upd.json().catch(() => null);
    if (!Array.isArray(updated) || !updated.length) {
      return errResp('The scheduling trial has already been used', 400);
    }
    logAudit(caller.adminId, 'scheduling_trial_started', 'admins', 'PATCH', endsAt);
    return new Response(JSON.stringify({ ok: true, endsAt }), {
      status: 200, headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }

  // A person at a kiosk proves their PIN to the server (see "Kiosk PIN proof" above). The answer for a
  // wrong PIN, an unknown employee, an employee of another site and an employee without a PIN is the
  // same, so there is nothing to probe; repeated wrong guesses lock that employee for a few minutes.
  if (action === 'kiosk_verify_pin') {
    if (caller || !kioskSiteId) return errResp('Unauthorized', 401);
    if (!(await verifySite(kioskSiteId))) return errResp('Unauthorized', 401);
    const vb = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const vEmp = strOf(vb.employee_id, 60).toLowerCase(), vPin = strOf(vb.pin, 8);
    if (!UUID_RE.test(vEmp) || !/^\d{4}$/.test(vPin)) return jsonResp({ ok: false, error: 'invalid' }, 400);
    const attempt = await pinAttemptStart(kioskSiteId, vEmp);
    if (attempt.locked) return jsonResp({ ok: false, locked: true, error: 'Too many wrong PINs. Please wait a few minutes.' }, 429);
    const emp = (await restJson(`employees?id=eq.${vEmp}&select=id,site_id,pin,active&limit=1`))?.[0];
    // A deactivated employee gets the same answer as a wrong PIN (nothing to probe).
    if (!emp || emp.active === false || !emp.pin || String(emp.pin) !== vPin || !(await worksAtSite(vEmp, emp.site_id, kioskSiteId))) return jsonResp({ ok: false, error: 'incorrect' }, 200);
    await pinAttemptClear(attempt.id);
    return jsonResp({ ok: true, proof: await mintPinProof(vEmp, kioskSiteId), ttl: PIN_PROOF_TTL_MS });
  }

  // A terminal's one read of its site, company and employees. The database function returns named columns; the
  // photo and logo urls in them are swapped for short-lived signed ones here, because the buckets are private.
  if (action === 'kiosk_bootstrap') {
    if (caller || !kioskSiteId || !UUID_RE.test(kioskSiteId)) return errResp('Unauthorized', 401);
    // _kiosk_bootstrap_core is service-role only; the tablet was checked above (get_kiosk_bootstrap_v2, the anon
    // fallback, refuses a site that requires approval).
    const br = await fetch(`${SUPABASE_URL}/rest/v1/rpc/_kiosk_bootstrap_core`, {
      method: 'POST',
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_site_id: kioskSiteId }),
    });
    const boot = await br.json().catch(() => null);
    if (!br.ok || !boot || typeof boot !== 'object') return errResp('Could not load this terminal', 502);
    if (boot.ok) {
      if (boot.company && typeof boot.company === 'object') await signImageFields([boot.company], 'logo_url');
      if (Array.isArray(boot.employees)) await signImageFields(boot.employees, 'photo_url');
      // The company's zone and this server's clock let a BC or Alberta tablet show the right time (KIOSK_FIXED_ZONE).
      boot.time_zone = await companyTimeZone(boot.company?.id);
      boot.server_now = Date.now();
    }
    return jsonResp(boot);
  }

  // Tablets on the Sites page: approve, remove, allow again. Owners and co-admins only (his decision, 2026-12-19).
  if (action === 'kiosk_device_set') {
    if (!caller) return errResp('Unauthorized', 401);
    if (caller.role !== 'admin' && caller.role !== 'super_admin') return errResp('Forbidden: only the owner or a co-admin can approve or remove tablets', 403);
    const kb = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const op = kb.op;
    const ids = Array.isArray(kb.ids) ? kb.ids : [];
    if (!['approve', 'remove', 'restore'].includes(String(op))) return errResp('Invalid operation', 400);
    if (!ids.length || ids.length > 50 || !ids.every((i) => typeof i === 'string' && UUID_RE.test(i))) return errResp('Invalid tablets', 400);
    const cos = (await ownedCompanyIds(caller.primaryAdminId)).filter((c) => TOKEN_RE.test(c));
    if (!cos.length) return errResp('Forbidden', 403);
    const patch = op === 'approve' ? { approved_at: new Date().toISOString(), approved_by: caller.adminId }
      : op === 'remove' ? { revoked: true, approved_at: null, approved_by: null }
      // allowed again: the tablet claims its secret again at its next check-in and waits for approval
      : { revoked: false, secret_hash: null, approved_at: null, approved_by: null };
    const only = op === 'approve' ? '&revoked=eq.false&secret_hash=not.is.null' : op === 'restore' ? '&revoked=eq.true' : '';
    const ur = await fetch(`${SUPABASE_URL}/rest/v1/kiosk_devices?id=in.(${(ids as string[]).map((i) => i.toLowerCase()).join(',')})&company_id=in.(${cos.join(',')})${only}`, {
      method: 'PATCH',
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(patch),
    });
    if (!ur.ok) return errResp('Could not update the tablets', 502);
    const changed = await ur.json().catch(() => []);
    deviceGateCache.clear();
    logAudit(caller.adminId, `kiosk_device_${op}`, 'kiosk_devices', 'PATCH', `n:${Array.isArray(changed) ? changed.length : 0}`);
    return jsonResp({ ok: true, changed: Array.isArray(changed) ? changed.map((d: any) => d.id) : [] });
  }

  // Where else an employee works, and at which of their sites they may clock in by phone. Owners and co-admins only.
  // The database function checks the employee and every site against the companies worked out here from the session.
  if (action === 'employee_sites_set') {
    if (!caller) return errResp('Unauthorized', 401);
    if (caller.role !== 'admin' && caller.role !== 'super_admin') return errResp('Forbidden: only the owner or a co-admin can change where someone works', 403);
    const eb = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const empId = strOf(eb.employee_id, 60).toLowerCase();
    const list = Array.isArray(eb.sites) ? eb.sites as Record<string, unknown>[] : null;
    if (!UUID_RE.test(empId) || !list || list.length > 200 || typeof eb.main_phone_ok !== 'boolean' ||
        !list.every((x) => !!x && typeof x === 'object' && typeof x.site_id === 'string' && UUID_RE.test(x.site_id) && typeof x.phone_ok === 'boolean')) {
      return errResp('Invalid sites', 400);
    }
    let cos: string[];
    if (caller.role === 'super_admin') {
      const e = (await restJson(`employees?id=eq.${empId}&select=company_id&limit=1`))?.[0];
      cos = e && typeof e.company_id === 'string' ? [e.company_id] : [];
    } else cos = (await ownedCompanyIds(caller.primaryAdminId)).filter((c) => TOKEN_RE.test(c));
    if (!cos.length) return errResp('Forbidden', 403);
    const sr = await fetch(`${SUPABASE_URL}/rest/v1/rpc/set_employee_sites`, {
      method: 'POST',
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        p_employee: empId, p_companies: cos, p_main_phone: eb.main_phone_ok,
        p_sites: list.map((x) => ({ site_id: (x.site_id as string).toLowerCase(), phone_ok: x.phone_ok })),
      }),
    });
    const res = sr.ok ? await sr.json().catch(() => null) : null;
    if (res === 'ok') {
      logAudit(caller.adminId, 'employee_sites_set', 'employee_sites', 'POST', `emp:${empId} sites:${list.length}`);
      return jsonResp({ ok: true });
    }
    if (res === 'plan') return errResp('Forbidden: working at more than one site is not included in your plan', 403);
    if (res === 'not_found') return errResp('Forbidden', 403);
    if (res === 'no_main_site') return errResp('Choose a main site first', 400);
    if (res === 'bad_sites') return errResp('Invalid sites', 400);
    return errResp('Could not save the sites', 502);
  }

  // Called by the site list right before it deletes a site: people who also work elsewhere move to their other site first.
  if (action === 'site_rehome_shared') {
    if (!caller) return errResp('Unauthorized', 401);
    if (caller.role !== 'admin' && caller.role !== 'super_admin') return errResp('Forbidden', 403);
    const siteId = strOf((body && typeof body === 'object' ? body as Record<string, unknown> : {}).site_id, 60).toLowerCase();
    if (!UUID_RE.test(siteId)) return errResp('Invalid site', 400);
    let cos: string[];
    if (caller.role === 'super_admin') {
      const s = (await restJson(`sites?id=eq.${siteId}&select=company_id&limit=1`))?.[0];
      cos = s && typeof s.company_id === 'string' ? [s.company_id] : [];
    } else cos = (await ownedCompanyIds(caller.primaryAdminId)).filter((c) => TOKEN_RE.test(c));
    const moved = cos.length ? await planRpc('rehome_shared_employees', { p_site: siteId, p_companies: cos }) : null;
    if (typeof moved !== 'number') return errResp('Forbidden', 403);
    if (moved) logAudit(caller.adminId, 'site_rehome_shared', 'employees', 'PATCH', `site:${siteId} moved:${moved}`);
    return jsonResp({ ok: true, moved });
  }

  if (action === 'send_email') {
    if (caller) return await sendEmailAction(caller, body);
    if (kioskSiteId) return await sendKioskScheduleEmail(kioskSiteId, body);
    return errResp('Unauthorized', 401);
  }

  // Notices about a request that was just filed or decided (missed punch, time off), the team copy of a
  // survey answer, and the payroll / employee hours e-mails. See the section above for who may ask.
  if (action === 'notify_request') return await notifyRequestAction(caller, kioskSiteId, pinProof, body);
  if (action === 'survey_notify') return await surveyNotifyAction(body);
  if (action === 'send_period_summary') {
    if (!caller) return errResp('Unauthorized', 401);
    return await periodSummaryAction(caller, body);
  }

  // Demoting a manager used to be a public RPC that trusted a caller id sent by the browser. Now the
  // caller is the signed-in admin of this session; the database function still decides whether the
  // manager belongs to that admin's account.
  if (action === 'demote_manager') {
    if (!caller) return errResp('Unauthorized', 401);
    if (caller.role === 'manager') return errResp('Forbidden', 403);
    const mgrId = (body as Record<string, unknown> | null)?.manager_id;
    if (typeof mgrId !== 'string' || !UUID_RE.test(mgrId)) return errResp('Invalid manager', 400);
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/demote_manager_to_employee`, {
      method: 'POST',
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_caller_id: caller.adminId, p_manager_id: mgrId }),
    });
    const out = await r.json().catch(() => null);
    if (!r.ok || !out) return errResp('Could not update this manager', 502);
    if (out.ok) logAudit(caller.adminId, 'demote_manager', `admins:${mgrId}`);
    return jsonResp(out);
  }

  // The AI connector's consent page and "AI apps" card (see the section above the handler).
  if (action === 'mcp_consent_info' || action === 'mcp_consent' || action === 'mcp_list_grants'
    || action === 'mcp_revoke_grant' || action === 'set_ai_apps') {
    return await mcpAction(action, caller, body);
  }

  // Calendar links: an admin sees whether an employee has one, and can cancel it.
  if (action === 'calendar_feed_status' || action === 'calendar_feed_cancel') {
    return await calendarFeedAction(action, caller, body);
  }

  // Referral program: check a code, attach one to a new account, read the account's own code and totals.
  if (action === 'referral_check' || action === 'referral_apply' || action === 'referral_info') {
    return await referralAction(action, caller, body);
  }

  // Admin Apple Watch, phone side: hand a session to the watch, its status, sign it out, punch notifications.
  if (action !== null && WATCH_PHONE_ACTIONS.has(action)) {
    return await watchPhoneAction(action, caller, sessionToken, body);
  }

  // An `action` that none of the handlers above recognised must stop here. It used to fall through
  // into the table path below with whatever method/table came along in the same body.
  if (action) return errResp('Unknown action', 400);

  // ── Table allowlist: deny by default ─────────────────────────────────────────────────────────
  // The gates below only knew about PROTECTED_TABLES; any other table was forwarded untouched. That
  // left `admin_sessions` (live admin session tokens, super admin included), `email_codes` (reset
  // and registration code hashes) and `audit_log` readable by anyone holding the public anon key,
  // and writable by any signed-in admin. The app reads and writes exactly the tables listed in
  // PROTECTED_TABLES, plus the public announcements feed; nothing else is reachable from here.
  // Server-side actions (sessions, codes) use the service key directly and never come through this
  // path. Anything new must be added to the list on purpose.
  if (!APP_TABLES.has(table)) {
    return errResp('Forbidden', 403);
  }

  // ── Auth gate: writes (POST/PATCH/DELETE) — deny by default ──
  // Without this, any holder of the public anon key could insert/update/delete arbitrary
  // rows via the service-role forward below. Allow only an authenticated admin, or a
  // narrowly-scoped kiosk insert. (Action requests are handled earlier and never reach here.)
  if (method === 'POST' || method === 'PATCH' || method === 'DELETE') {
    // Announcements are a global broadcast feed (not tenant data) -- read by every admin, but
    // authored only by Meissam. Checked first since the tenant-payload validation below has
    // nothing to say about a table with no company/site/employee columns.
    // Written only through the employee_sites_set action (the database refuses it too).
    if (table === 'employee_sites') return errResp('Forbidden', 403);
    if (table === 'announcements' && (!caller || caller.role !== 'super_admin')) {
      return errResp('Unauthorized', 401);
    }
    if (table === 'work_labels' && caller && caller.role !== 'super_admin') {
      // Managing labels is an owner/admin task, and the feature belongs to Scheduling (Growth and up, or the Starter add-on).
      if (caller.role === 'manager') return errResp('Forbidden: managers cannot manage work labels', 403);
      if (!(await schedulingActive(caller.primaryAdminId))) {
        return errResp('Forbidden: work labels are part of the Scheduling add-on', 403);
      }
    }
    // Shifts and holidays are Scheduling (Growth and up; on Starter the paid add-on or its free 14-day trial). The website shows the page read-only
    // without it; this is what stops a hand-made request. Deleting stays open so an account whose add-on lapsed can still
    // clean up (and company or employee deletes can cascade).
    if ((table === 'shifts' || table === 'holidays') && method !== 'DELETE' && caller && caller.role !== 'super_admin') {
      if (!(await schedulingActive(caller.primaryAdminId))) {
        logAudit(caller.adminId, 'plan_write_blocked', table, method, 'scheduling_addon');
        return errResp('Forbidden: scheduling is part of the Scheduling add-on', 403);
      }
    }
    if (authedAdminId) {
      // Authenticated admin — allowed, but the payload must not point at another tenant.
      // Super admins are deliberately unscoped, matching the read path.
      if (caller && caller.role !== 'super_admin' && (method === 'POST' || method === 'PATCH')) {
        const bad = await validateWritePayload(table, body, caller);
        if (bad) {
          logAudit(authedAdminId,
            bad.reason === 'entitlement' ? 'entitlement_write_blocked'
              : bad.reason === 'plan' ? 'plan_write_blocked'
                : bad.reason === 'invalid' ? 'invalid_write_blocked' : 'cross_tenant_write_blocked',
            table, method, bad.field);
          return errResp(bad.reason === 'entitlement'
            ? `Forbidden: ${bad.field} cannot be changed from the app`
            : bad.reason === 'plan'
              ? `Forbidden: ${bad.field} is not included in your plan`
              : bad.reason === 'invalid'
                ? `Forbidden: ${bad.field} has an invalid value`
                : `Forbidden: ${bad.field} does not belong to your account`, 403);
        }
      }
    } else if (
      kioskSiteId &&
      method === 'POST' &&
      (table === 'punches' || table === 'missed_punch_requests' || table === 'visitors') &&
      !!body && typeof body === 'object' &&
      (body as Record<string, unknown>).site_id === kioskSiteId
    ) {
      // Kiosk clock-punch / missed-punch / visitor check-in insert, scoped to the kiosk's own site.
      if (!(await verifySite(kioskSiteId))) return errResp('Unauthorized', 401);
      // A punch may only carry a label from the site's own company.
      const punchLabel = (body as Record<string, unknown>).label_id;
      if (table === 'punches' && punchLabel != null && !(await kioskLabelBelongs(kioskSiteId, String(punchLabel)))) {
        return errResp("Forbidden: that label does not belong to this site's company", 403);
      }
      // The employee on a kiosk punch / missed-punch must really work at THIS site, and the company
      // is taken from the site, never from the request. Without this, anyone holding one valid site
      // id could write punches for any employee id they had seen, in any company.
      if (table === 'punches' || table === 'missed_punch_requests') {
        const kb = body as Record<string, unknown>;
        const empId = typeof kb.emp_id === 'string' ? kb.emp_id.toLowerCase() : kb.emp_id;
        if (typeof empId !== 'string' || !TOKEN_RE.test(empId)) return errResp('Forbidden: employee does not belong to this site', 403);
        const emp = (await restJson(`employees?id=eq.${empId}&select=id,site_id,company_id,name,active&limit=1`))?.[0];
        // A deactivated employee is refused like a stranger: same answer, nothing to probe.
        if (!emp || emp.active === false || !(await worksAtSite(empId, emp.site_id, kioskSiteId))) return errResp('Forbidden: employee does not belong to this site', 403);
        if (kb.company_id !== undefined && kb.company_id !== null && kb.company_id !== emp.company_id) {
          return errResp('Forbidden: employee does not belong to this site', 403);
        }
        // ...and the person at the terminal must have just proved that employee's PIN to the server.
        if ((kioskStrict || pinProof) && !(await verifyPinProof(pinProof, empId, kioskSiteId))) return errResp('PIN required', 401);

        // The row is rebuilt here (see "Kiosk rows are built by the server"): nothing else from the request is stored,
        // and the request's filter is dropped, so it cannot carry columns=, on_conflict= or any other PostgREST option.
        filter = '';
        const site = (await restJson(`sites?id=eq.${kioskSiteId}&select=name&limit=1`))?.[0];
        const siteName = typeof site?.name === 'string' ? site.name : null;
        const empName = typeof emp.name === 'string' ? emp.name : null;
        if (table === 'punches') {
          if (kb.type !== 'IN' && kb.type !== 'OUT') return errResp('Invalid punch type', 400);
          const row: Record<string, unknown> = {
            emp_id: empId, emp_name: empName, company_id: emp.company_id, site_id: kioskSiteId, site_name: siteName,
            type: kb.type, source: 'kiosk', is_manual: false,
          };
          const kept = new Set(['emp_id', 'type']);
          const keep = (k: string, v: unknown) => { if (v !== undefined) { row[k] = v; kept.add(k); } };
          if (typeof kb.is_break === 'boolean') keep('is_break', kb.is_break);
          if (typeof kb.is_switch === 'boolean') keep('is_switch', kb.is_switch);
          if (kb.label_id === null || (typeof kb.label_id === 'string' && TOKEN_RE.test(kb.label_id))) keep('label_id', kb.label_id);
          if (typeof kb.client_op_id === 'string' && UUID_RE.test(kb.client_op_id)) keep('client_op_id', kb.client_op_id.toLowerCase());
          keep('geo_lat', finiteIn(kb.geo_lat, -90, 90));
          keep('geo_lng', finiteIn(kb.geo_lng, -180, 180));
          keep('geo_accuracy_m', finiteIn(kb.geo_accuracy_m, 0, 1e6));
          keep('geo_distance_m', finiteIn(kb.geo_distance_m, 0, 2e7));
          if (typeof kb.geo_status === 'string' && KIOSK_GEO_STATUS.has(kb.geo_status)) keep('geo_status', kb.geo_status);
          const fixedZone = typeof kb.tz === 'string' ? KIOSK_FIXED_ZONE.get(kb.tz) : undefined;
          kept.add('tz');
          if (fixedZone && kioskWallTimeOk(kb.punch_date, kb.punch_time) && (await companyTimeZone(emp.company_id)) === fixedZone) {
            const now = wallNowIn(fixedZone);
            keep('punch_date', now.date);
            keep('punch_time', now.time);
          } else if (kioskWallTimeOk(kb.punch_date, kb.punch_time)) {
            keep('punch_date', kb.punch_date);
            keep('punch_time', normWallTime(kb.punch_time));
          } else {
            const now = wallNowIn(await companyTimeZone(emp.company_id));
            row.punch_date = now.date;
            row.punch_time = now.time;
            // A claimed time that is not a plausible clock is replaced and flagged; no claim at all is just filled in.
            if (kb.punch_date !== undefined || kb.punch_time !== undefined) {
              row.review_flags = ['time_mismatch'];
              kept.add('punch_date'); kept.add('punch_time');
              logAudit(null, 'kiosk_time_mismatch', 'punches', 'POST', `site:${kioskSiteId}`);
            }
          }
          if (typeof row.client_op_id === 'string') kioskOp = { empId, opId: row.client_op_id, type: kb.type };
          const dropped = droppedKioskFields(kb, kept);
          if (dropped.length) logAudit(null, 'kiosk_field_dropped', 'punches', 'POST', dropped.join(',').slice(0, 200));
          body = row;
        } else {
          const row: Record<string, unknown> = {
            emp_id: empId, emp_name: empName, company_id: emp.company_id, site_id: kioskSiteId, status: 'pending',
          };
          if (kb.type !== 'IN' && kb.type !== 'OUT') return errResp('Invalid punch type', 400);
          if (!validDate(kb.requested_date) || !normWallTime(kb.requested_time)) {
            return errResp('Invalid date or time', 400);
          }
          row.type = kb.type; row.requested_date = kb.requested_date; row.requested_time = kb.requested_time;
          const kept = new Set(['emp_id', 'type', 'requested_date', 'requested_time', 'reason']);
          if (typeof kb.reason === 'string') row.reason = kb.reason.slice(0, 500);
          else if (kb.reason !== null && kb.reason !== undefined) kept.delete('reason');
          const dropped = droppedKioskFields(kb, kept);
          if (dropped.length) logAudit(null, 'kiosk_field_dropped', 'missed_punch_requests', 'POST', dropped.join(',').slice(0, 200));
          body = row;
        }
      }
      // A visitor row is written by the server: the company comes from the site, the arrival time is now, and only the
      // four things the form asks for are taken from the request. Only for a company that switched visitor check-in on.
      // The hourly cap stops a flood of made-up visitors: each try is written down before it is counted, so a burst of
      // parallel requests cannot all slip under it.
      if (table === 'visitors') {
        const vb = body as Record<string, unknown>;
        const fullName = strOf(vb.full_name, 200);
        if (!fullName) return errResp('Full name is required', 400);
        filter = '';
        const site = (await restJson(`sites?id=eq.${kioskSiteId}&select=company_id&limit=1`))?.[0];
        const co = site?.company_id ? (await restJson(`companies?id=eq.${site.company_id}&select=visitor_checkin_enabled&limit=1`))?.[0] : null;
        if (!co) return errResp('Could not check this visitor in', 502);
        if (co.visitor_checkin_enabled !== true) return errResp('Visitor check-in is turned off', 403);
        const mark = await markAudit('kiosk_visitor_in', `site:${kioskSiteId}`, '');
        const since = new Date(Date.now() - 3600 * 1000).toISOString();
        const tries = await restJson(`audit_log?event=eq.kiosk_visitor_in&table_name=eq.site:${kioskSiteId}&at=gte.${since}&select=id&limit=${KIOSK_VISITORS_PER_SITE_HOUR + 1}`);
        if (!mark || !tries) return errResp('Could not check this visitor in', 502);
        if (tries.length > KIOSK_VISITORS_PER_SITE_HOUR) return errResp('Too many visitors checked in this hour. Please try again later.', 429);
        body = {
          company_id: site.company_id, site_id: kioskSiteId, full_name: fullName,
          company_name: strOf(vb.company_name, 200) || null, phone: strOf(vb.phone, 200) || null, email: strOf(vb.email, 200) || null,
        };
      }

    } else if (
      kioskSiteId &&
      method === 'PATCH' &&
      table === 'visitors' &&
      filter.split('&').includes(`site_id=eq.${kioskSiteId}`) &&
      !!body && typeof body === 'object' &&
      Object.keys(body as Record<string, unknown>).every(k => VISITOR_CHECKOUT_FIELDS.has(k))
    ) {
      // Kiosk visitor check-OUT: one visit, at this site, still open, stamped with the server's time. The filter is
      // rebuilt from the visit id alone, so it cannot carry other conditions, and a past visit cannot be reopened.
      const visitId = filter.split('&').find(p => p.startsWith('id=eq.'))?.slice(6) ?? '';
      if (!TOKEN_RE.test(visitId)) return errResp('Invalid visitor', 400);
      if (!(await verifySite(kioskSiteId))) return errResp('Unauthorized', 401);
      filter = `id=eq.${visitId}&site_id=eq.${kioskSiteId}&checked_out_at=is.null`;
      body = { checked_out_at: new Date().toISOString() };

    } else {
      return errResp('Unauthorized', 401);
    }
    // Audit the authorized admin write (kiosk inserts are intentionally not logged here).
    if (authedAdminId) logAudit(authedAdminId, 'write', table, method, filter);
    // A pay-rule change rewrites an employee's totals since its start date, so record its new value too
    // (the previous value is the previous pay_rule_write row for the same employee).
    if (authedAdminId && table === 'employees' && (method === 'PATCH' || method === 'POST')) {
      for (const r of bodyRows(body)) {
        if ('fixed_paid_minutes' in r || 'fixed_paid_from' in r) {
          const v = r.fixed_paid_minutes == null ? 'off' : `${Number(r.fixed_paid_minutes)}min@${String(r.fixed_paid_from).slice(0, 10)}`;
          logAudit(authedAdminId, 'pay_rule_write', table, method, `${filter || ''} ${v}`.trim().slice(0, 500));
        }
      }
    }
  }

  // ── Auth gate: GET on protected tables requires one of three valid paths ──
  let kioskLabelMode = 'off';
  if (method === 'GET' && PROTECTED_TABLES.has(table)) {

    if (authedAdminId) {
      // Path 1 — authenticated admin (token or, during transition, legacy admin id)

    } else if (kioskSiteId && (table === 'employees' || table === 'punches' || table === 'shifts' || table === 'visitors')) {
      // Path 2 — kiosk: verify site exists, then force site_id filter so the kiosk can only
      // read its own site's employees and punches (the latter drives the clocked-in board).
      // 'shifts' is included because an employee at the terminal can PIN in to have their own
      // schedule emailed; the forced filter keeps that to the terminal's own site. 'visitors' is
      // included so the terminal can show who from this site is currently checked in.
      const validSite = await verifySite(kioskSiteId);
      if (!validSite) return errResp('Unauthorized', 401);
      const clientFilter = filter;
      if (table === 'punches') {
        const recent = await kioskRecentPunches(kioskSiteId);
        if (recent) return new Response(JSON.stringify(recent), { status: 200, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      filter = `site_id=eq.${kioskSiteId}`;
      if (table === 'employees') {
        // Also the people whose main site is another one but who work here too.
        const shared = await sharedAtSite(kioskSiteId);
        if (shared.length) filter = `or=(site_id.eq.${kioskSiteId},id.in.(${shared.join(',')}))`;
      }
      // The forced filter above replaces whatever the kiosk asked for, including its ordering.
      // PostgREST caps a response at 1000 rows, so once a site passed ~1000 punches an unordered
      // read returned an arbitrary 1000 in table order — admin-added OUTs (inserted later) fell
      // past the cut and the board showed people clocked in who had long since left. Newest
      // first guarantees every employee's latest punch is inside the window.
      if (table === 'punches') filter += '&order=punched_at.desc&limit=1000';
      else if (table === 'visitors') filter += `&checked_out_at=is.null&select=${KIOSK_VISITOR_COLS.join(',')}&order=checked_in_at.desc&limit=500`;
      const narrowing = kioskNarrowing(table, clientFilter);
      if (narrowing) filter += '&' + narrowing;

    } else if (kioskSiteId && table === 'work_labels') {
      // A terminal may see its own company's active labels, and only when the account has the
      // Scheduling add-on AND the company has switched labels on at clock-in. Otherwise an empty
      // list, so a terminal that isn't using labels behaves exactly as it always has.
      const lc = await kioskLabelContext(kioskSiteId);
      if (!lc) return errResp('Unauthorized', 401);
      if (!lc.addon || lc.mode === 'off') {
        return new Response('[]', { status: 200, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      kioskLabelMode = lc.mode;
      filter = `company_id=eq.${lc.companyId}&active=eq.true&order=sort_order.asc,name.asc`;

    } else if (isPreAuthAllowed(table, filter)) {
      // Path 3 — pre-auth single-row lookup (login, invite, password reset)
      // Falls through; password always stripped from admins results below

    } else {
      return errResp('Unauthorized', 401);
    }
  }

  // A manager's read of admins may filter and sort only on the columns they are allowed to see. Otherwise
  // "id=eq.<owner>&email=like.a*" answers yes or no about a column the response hides (2026-11-28).
  // Every method, not just GET: a PATCH's "row not found" versus "not allowed" answers the same question (2026-12-20).
  if (caller && caller.role === 'manager' && table === 'admins') {
    const okKey = new Set([...MANAGER_VISIBLE_ADMIN_COLS, 'select', 'limit', 'offset', 'order']);
    for (const part of filter.split('&').filter(Boolean)) {
      const eqAt = part.indexOf('=');
      const key = (eqAt < 0 ? part : part.slice(0, eqAt)).trim();
      const val = eqAt < 0 ? '' : part.slice(eqAt + 1);
      const orderBad = key === 'order' && val.split(',').some(o => !MANAGER_VISIBLE_ADMIN_COLS.includes(o.split('.')[0].trim()));
      if (!okKey.has(key) || orderBad) {
        logAudit(authedAdminId, 'role_read_blocked', table, method, key.slice(0, 60));
        return errResp('Forbidden', 403);
      }
    }
  }

  // ── Per-tenant scoping (reads + updates + deletes) ───────────────────────
  // Narrow GET/PATCH/DELETE to the caller's own tenant rows so a logged-in admin cannot read
  // or modify another tenant's data. Narrowing is safe-by-design: a legitimate op still matches
  // the caller's rows; only cross-tenant rows fall out (0 rows). Super admins are unscoped.
  // Inserts and updates are validated separately (validateWritePayload: every tenant-bearing column in
  // the body must point at the caller's own account) and by role (roleViolation) before forwarding.
  // Pre-auth lookups and kiosk paths have no caller and are unaffected.
  if (caller && caller.role !== 'super_admin' &&
      (method === 'GET' || method === 'PATCH' || method === 'DELETE') &&
      (COMPANY_SCOPED.has(table) || table === 'companies' || table === 'admins' ||
       table === 'availability' || table === 'employee_portal' ||
       table === 'manager_sites' || table === 'join_requests')) {
    if (table === 'availability' || table === 'employee_portal') {
      // Neither table has a company_id column — both hang off employee_id — so scope through
      // the caller's employees. An empty list yields a sentinel that matches nothing, so the
      // failure mode is "no rows" rather than "everyone's rows".
      const empIds = await ownedEmployeeIds(await ownedCompanyIds(caller.primaryAdminId));
      const scope = `employee_id=in.(${empIds.length ? empIds.join(',') : '00000000-0000-0000-0000-000000000000'})`;
      filter = filter ? `${filter}&${scope}` : scope;
    } else if (table === 'manager_sites') {
      // Manager assignments hang off sites: only those at the caller's own account's sites.
      const cs = await ownedCompanyIds(caller.primaryAdminId);
      const siteList = cs.length ? [...await idList(`sites?company_id=in.(${cs.join(',')})&select=id`)] : [];
      const scope = `site_id=in.(${siteList.length ? siteList.join(',') : '00000000-0000-0000-0000-000000000000'})`;
      filter = filter ? `${filter}&${scope}` : scope;
    } else if (table === 'join_requests') {
      // Access requests: only those aimed at this account (or filed by the caller).
      const scope = `or=(target_admin_id.eq.${caller.primaryAdminId},target_admin_id.eq.${caller.adminId},requester_id.eq.${caller.adminId})`;
      filter = filter ? `${filter}&${scope}` : scope;
    } else {
      const owned = (COMPANY_SCOPED.has(table) || table === 'companies')
        ? await ownedCompanyIds(caller.primaryAdminId) : [];
      const scope = tenantScopeFilter(table, caller, owned);
      if (scope) filter = filter ? `${filter}&${scope}` : scope;
    }
  }

  // A manager reads only the rows at their own sites (see managerReadScope).
  if (caller && caller.role === 'manager' && method === 'GET' && MANAGER_READ_SCOPED.has(table)) {
    const scope = await managerReadScope(table, caller);
    filter = filter ? `${filter}&${scope}` : scope;
  }

  // ── Role rules and shape checks for writes (see roleViolation) ───────────────
  if (authedAdminId && (method === 'POST' || method === 'PATCH' || method === 'DELETE')) {
    if (hasWriteOption(filter)) {
      logAudit(authedAdminId, 'role_write_blocked', table, method, 'write option in the filter');
      return errResp('Invalid filter', 400);
    }
    if (caller && caller.role !== 'super_admin') {
      const denied = await roleViolation(table, method, body, filter, caller);
      if (denied) {
        logAudit(authedAdminId, 'role_write_blocked', table, method, denied.slice(0, 100));
        return errResp(denied, 403);
      }
      // What the plan includes: how many employees, sites and companies an account may have.
      const limited = await planLimitViolation(table, method, body, filter, caller);
      if (limited) {
        logAudit(authedAdminId, 'plan_limit_blocked', table, method, limited.slice(0, 100));
        return errResp(limited, 403);
      }
    }
    if (table === 'join_requests' && method !== 'DELETE') {
      for (const r of bodyRows(body)) {
        const badField = joinRequestShapeError(r);
        if (badField) return errResp(`Invalid ${badField}`, 400);
      }
    }
    // A company's time zone decides the time stored on every phone punch, so a change is written down. A page left open from
    // before 2026-12 does not know the new zones and sends Eastern together with the payroll email hour: that one is ignored.
    if (table === 'companies' && method === 'PATCH') {
      for (const r of bodyRows(body)) {
        if (!r || typeof r !== 'object' || !('digest_timezone' in r)) continue;
        if (r.digest_timezone === 'America/Toronto' && 'payroll_report_hour' in r) delete r.digest_timezone;
        else logAudit(authedAdminId, 'company_time_zone', table, method,
          `${String(filter).slice(0, 80)} ${/^[A-Za-z_\/]{1,40}$/.test(String(r.digest_timezone)) ? r.digest_timezone : '?'}`);
      }
    }
    // punch_date / punch_time are text columns shown on every report page: whoever writes them through a
    // session (owners, co-admins, managers, super admins) must send a real date and a wall time, nothing else.
    if (table === 'punches' && method !== 'DELETE') {
      // Only a row or a list of rows is checked, so only those are forwarded.
      const isRow = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
      if (!(isRow(body) || (Array.isArray(body) && body.length > 0 && body.every(isRow)))) {
        logAudit(authedAdminId, 'punch_shape_blocked', table, method, 'body');
        return errResp('Invalid body', 400);
      }
      for (const r of bodyRows(body)) {
        const badField = punchShapeError(r);
        if (badField) {
          logAudit(authedAdminId, 'punch_shape_blocked', table, method, badField);
          return errResp(`Invalid ${badField}`, 400);
        }
        // Stored like the kiosk stores it: HH:MM:SS, and an old browser's "24:05" as "00:05".
        if ('punch_time' in r) r.punch_time = normWallTime(r.punch_time);
      }
    }
  }

  // photo_url / logo_url: back to the stored form, and only an object this account may use (see above).
  if (authedAdminId && (method === 'POST' || method === 'PATCH') && IMG_COL_OF[table]) {
    const imgBad = await normaliseImageWrite(table, body, caller);
    if (imgBad) return errResp(imgBad, imgBad.startsWith('Forbidden') ? 403 : 400);
  }

  // ── Build and forward upstream request ───────────────────────────────────
  const qp: string[] = [];
  if (filter) qp.push(filter);
  if (method === 'GET' && !hasClientSelect(filter)) qp.push('select=*');
  const url = `${SUPABASE_URL}/rest/v1/${table}${qp.length ? '?' + qp.join('&') : ''}`;

  const upstreamHeaders: Record<string, string> = {
    'apikey': SERVICE_KEY,
    'Authorization': `Bearer ${SERVICE_KEY}`,
    'Content-Type': 'application/json',
  };
  if (method === 'POST' || method === 'PATCH') {
    upstreamHeaders['Prefer'] = 'return=representation';
  }

  try {
    let upstreamStatus: number;
    let text: string;
    if (method === 'GET') {
      const paged = await getAllRows(table, filter, upstreamHeaders);
      upstreamStatus = paged.status;
      text = paged.text;
    } else {
      const upstream = await fetch(url, {
        method,
        headers: upstreamHeaders,
        body: body != null ? JSON.stringify(body) : undefined,
      });
      upstreamStatus = upstream.status;
      text = await upstream.text();
      // A kiosk retry of a punch that already landed (same employee, same operation id: unique index
      // punches_emp_client_op_uidx) answers with the stored row instead of an error, so a lost reply never doubles a punch.
      if (kioskOp && upstreamStatus === 409) {
        const prior = await restJson(`punches?emp_id=eq.${kioskOp.empId}&client_op_id=eq.${kioskOp.opId}&site_id=eq.${kioskSiteId}` +
          `&select=id,emp_id,emp_name,company_id,type,punch_date,punch_time,punched_at,site_id,site_name,is_break,is_switch,label_id,source,client_op_id&limit=1`);
        if (prior && prior.length === 1 && prior[0].type === kioskOp.type) {
          upstreamStatus = 201;
          text = JSON.stringify(prior);
        }
      }
    }

    // 204 No Content — must not have a body (HTTP spec)
    if (upstreamStatus === 204 || !text) {
      return new Response(null, {
        status: upstreamStatus,
        headers: CORS,
      });
    }

    let data: unknown;
    try { data = JSON.parse(text); } catch { data = text; }

    // Strip sensitive fields from every admins response, not just GET. PATCH is sent back with
    // Prefer: return=representation, so renaming a co-admin was handing the caller that person's
    // bcrypt hash -- the same secret the GET path has always been careful to remove.
    if (table === 'admins' && Array.isArray(data)) {
      data = stripAdminRows(data, authedAdminId, caller?.role === 'super_admin');
      if (!authedAdminId) data = preAuthAdminRows(data, filter);
      // Deny by default: only owners, co-admins (role 'admin') and super admins get other people's full rows.
      // GET only, because a manager may write nothing but their own row (roleViolation).
      else if (method === 'GET' && caller?.role !== 'admin' && caller?.role !== 'super_admin') data = managerAdminRows(data, authedAdminId);
    }
    // Private notices for this account only (account_notices) join the public feed, newest first. The account comes from
    // the session, never the request. Owners and co-admins only. If they cannot be read, the public feed still answers.
    if (table === 'announcements' && method === 'GET' && caller?.role === 'admin' && Array.isArray(data) && upstreamStatus < 300) {
      const own = await restJson(`account_notices?admin_id=eq.${caller.primaryAdminId}&select=id,title,body,created_at&order=created_at.desc&limit=20`).catch(() => null);
      if (own?.length) data = [...own, ...data].sort((a: any, b: any) => Date.parse(b.created_at) - Date.parse(a.created_at));
    }
    if (table === 'employee_portal' && Array.isArray(data)) {
      data = stripPortalRows(data);
    }
    if (table === 'kiosk_devices' && Array.isArray(data)) {
      data = data.map((d: any) => { if (d && typeof d === 'object') { const r = { ...d }; if ('secret_hash' in r) r.claimed = !!r.secret_hash; delete r.secret_hash; return r; } return d; });
    }
    // Employee photos and company logos live in private buckets: reads (and the rows a write sends back)
    // carry short-lived signed urls, never the bare storage address.
    if (IMG_COL_OF[table] && Array.isArray(data) && upstreamStatus < 300) {
      await signImageFields(data as Record<string, unknown>[], IMG_COL_OF[table]);
    }
    // A terminal learns who works at its site, never their PIN or email: it only needs to know whether
    // each of them has one (the PIN itself is checked by kiosk_verify_pin).
    if (table === 'employees' && kioskSiteId && !authedAdminId && Array.isArray(data)) {
      // Its own site id for everyone, shared people included: "works here" is all a terminal needs, and pages filter on it.
      data = data.map((e: any) => ({ ...pickCols(e, KIOSK_EMPLOYEE_COLS), site_id: kioskSiteId, has_pin: !!e.pin, has_email: !!e.email }));
    }
    // Also the row a check-in or check-out sends back: never the phone number or email a visitor left.
    if (table === 'visitors' && kioskSiteId && !authedAdminId && Array.isArray(data)) {
      data = data.map((v: any) => pickCols(v, KIOSK_VISITOR_COLS));
    }
    // A terminal has no other way to learn the company's "labels at clock-in" setting, so it rides
    // along on each label it is allowed to see.
    if (table === 'work_labels' && kioskSiteId && !authedAdminId && Array.isArray(data)) {
      data = data.map((l: any) => ({ ...l, punch_label_mode: kioskLabelMode }));
    }

    return new Response(JSON.stringify(data), {
      status: upstreamStatus,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  } catch {
    return errResp('Internal server error');
  }
});
