// punch-alerts — scheduled manager alerts: (1) forgot to clock out (open IN punch older than
// FORGOT_OUT_HOURS), (2) daily overtime (a day's completed hours over OT_DAILY_HOURS, for
// companies that track overtime). Dedupes via sent_alerts. action=test mails a sample.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
// Where action=test sends its sample: a server setting, so no personal address sits in this public file.
const TEAM_INBOX = (Deno.env.get('TEAM_INBOX') ?? '').trim();
const FORGOT_OUT_HOURS = 14;
const OT_DAILY_HOURS = 8;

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
async function isAuthorised(req: Request): Promise<boolean> {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('authorization') || '');
  if (!m) return false;
  const tok = m[1];
  if (SERVICE_KEY && safeEq(tok, SERVICE_KEY)) return true;
  const cs = await loadCronSecret();
  return cs !== '' && safeEq(tok, cs);
}
function readFailed(table: string): Response {
  console.error('punch-alerts: recipient read failed, nothing marked as sent', table);
  return new Response(JSON.stringify({ ok: false, error: 'Read failed' }), { status: 503, headers: { ...CORS, 'Content-Type': 'application/json' } });
}
function unauthorizedResponse(cors: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...cors, 'Content-Type': 'application/json' } });
}
// ----------------------------------------------------------------------------------------------

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
}
function rest(path: string, init?: RequestInit) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
}
// PostgREST returns at most 1000 rows per request and says nothing when it cuts the rest off, so every
// list read here is ordered and paged. A failed page gives an empty list, as a failed read always did:
// alerts worked out from half the punches would report clock-outs that are really there as forgotten.
async function restAll(path: string): Promise<unknown[]> {
  return (await restPaged(path)) ?? [];
}
// null when a page failed or the cap was reached; never a list that was cut short.
async function restPaged(path: string): Promise<unknown[] | null> {
  const PAGE = 1000, out: unknown[] = [];
  for (let offset = 0; offset < 200000; offset += PAGE) {
    const r = await rest(`${path}&limit=${PAGE}&offset=${offset}`);
    if (!r.ok) { console.error('punch-alerts: read failed', r.status, path.split('?')[0]); return null; }
    const rows = await r.json();
    if (!Array.isArray(rows)) return null;
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
  console.error('punch-alerts: read stopped at the page cap', path.split('?')[0]);
  return null;
}
// The same paged read for a list of ids: the ids go out 100 at a time so the address stays short, and each
// group is ordered by id and paged like restAll. One failed group fails the whole list (null), so the caller can
// stop instead of alerting half a team. table, col and query are literals at every call site.
async function restIn(table: string, col: string, ids: string[], query: string): Promise<unknown[] | null> {
  // ids come from rows this function just read, never from the request; a malformed one is dropped alone.
  const clean = [...new Set(ids)].filter((x) => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x));
  const out: unknown[] = [];
  for (let i = 0; i < clean.length; i += 100) {
    const path = `${table}?${col}=in.(${clean.slice(i, i + 100).join(',')})${query ? '&' + query : ''}&order=id.asc`;
    const r = await restPaged(path);
    if (r === null) return null;
    out.push(...r);
  }
  return out;
}
// A Resend 429, 5xx or network error is tried up to twice more: after Retry-After seconds when given (at most 5 s),
// else 1 s then 3 s. Every wait of one run comes out of one budget, so an outage cannot hold the run for minutes;
// once it is spent a failure is final for this run. Any other 4xx is final at once. Resend echoes the recipient in
// its error text, so anything with an @ is cut from the message before it can reach a log.
const RETRY_BUDGET_MS = 20000;
let retryBudgetLeft = RETRY_BUDGET_MS;   // reset at the start of every request
const noAddr = (s: string) => s.replace(/\S*@\S*/g, '[address]');
async function sendEmail(to: string, subject: string, html: string) {
  const payload = JSON.stringify({ from: 'PunchClock Crew <noreply@punchclock.ca>', to: [to], subject, html });
  for (let attempt = 0; ; attempt++) {
    let status = 0, detail = '', retryAfter: string | null = null;
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: payload,
      });
      if (res.ok) return;
      status = res.status;
      retryAfter = res.headers.get('retry-after');
      detail = await res.text().catch(() => '');
    } catch (e) { detail = String((e as Error)?.message ?? e); }
    let wait = attempt === 0 ? 1000 : 3000;
    const ra = Number(retryAfter);
    if (retryAfter !== null && retryAfter.trim() !== '' && Number.isFinite(ra) && ra >= 0) wait = Math.min(ra * 1000, 5000);
    const transient = status === 0 || status === 429 || status >= 500;
    if (!transient || attempt >= 2 || wait > retryBudgetLeft) {
      const err = new Error(`Resend ${status || 'network error'}: ${noAddr(detail)}`) as Error & { transient?: boolean };
      err.transient = transient;   // the caller only gives claims back for a failure that may pass next run
      throw err;
    }
    retryBudgetLeft -= wait;
    await new Promise((r) => setTimeout(r, wait));
  }
}
/* FIXED-PAID-RUNS:BEGIN (identical copies: index.html, employee.html, supabase/functions/send-period-summary/index.ts,
   supabase/functions/punch-alerts/index.ts; tools/fixed-hours-parity-test.mjs fails if they differ or disagree) */
// Fixed paid time per shift, set on one employee (employees.fixed_paid_minutes from fixed_paid_from).
// A shift is grouped the way the Activity "by shift" view groups it: an IN starts it, an OUT closes it, and an
// OUT followed by an IN that are both breaks (or both label switches) keep it going. Every shift whose first IN
// is dated on or after the start date is a "run". A run with its closing OUT counts exactly the fixed minutes:
// no rounding, no paid break, whatever its real length (breaks inside are ignored). A run still open (on the
// road, or a forgotten clock-out) counts nothing until the OUT exists. Real times stay on the punches.
// punches: ONE employee's punches sorted by punched_at. Returns the runs and the punches they cover; every
// punch not covered is counted by the normal rules exactly as before.
function fixedPaidRuns(punches, rule) {
  const minutes = rule && Number(rule.minutes), from = rule && rule.from;
  if (!minutes || !from) return { runs: [], covered: new Set() };
  const shifts = [];
  let cur = null;
  for (const p of punches || []) {
    if (p.type === 'IN') {
      const prev = cur && !cur.openIn ? cur.outP : null;
      if (prev && ((prev.is_break && p.is_break) || (prev.is_switch && p.is_switch))) {
        cur.openIn = p; cur.outP = null; cur.punches.push(p);
      } else {
        if (cur) shifts.push(cur);
        cur = { inP: p, openIn: p, outP: null, punches: [p], segs: [] };
      }
    } else if (p.type === 'OUT' && cur && cur.openIn) {
      cur.segs.push([cur.openIn, p]);
      cur.outP = p; cur.openIn = null; cur.punches.push(p);
    } else if (p.type === 'OUT') {
      if (cur) shifts.push(cur);
      cur = null;
    }
  }
  if (cur) shifts.push(cur);
  const runs = [], covered = new Set();
  for (const s of shifts) {
    if (!(String(s.inP.punch_date || '') >= String(from))) continue;
    const realMs = s.segs.reduce((a, g) => a + Math.max(0, new Date(g[1].punched_at).getTime() - new Date(g[0].punched_at).getTime()), 0);
    const open = !!s.openIn;
    runs.push({ date: s.inP.punch_date, inP: s.inP, outP: open ? null : s.outP, open,
      paidHours: open ? 0 : minutes / 60, realHours: realMs / 3600000, segs: s.segs, punches: s.punches });
    for (const p of s.punches) covered.add(p);
  }
  return { runs, covered };
}
function fixedRuleOf(emp) {
  return emp && emp.fixed_paid_minutes && emp.fixed_paid_from ? { minutes: Number(emp.fixed_paid_minutes), from: String(emp.fixed_paid_from) } : null;
}
/* FIXED-PAID-RUNS:END */

function roundMs(iso: string, mins: number): number {
  const ms = new Date(iso).getTime();
  if (!mins) return ms;
  const step = mins * 60000;
  return Math.round(ms / step) * step;
}

interface Alert { type: 'forgot_out' | 'ot_daily'; empName: string; detail: string; detailFr: string }

// The employee's own copy of a forgot-to-clock-out alert. Only to an employee with an active portal login (so the
// link works and they expect mail from PunchClock), once per open IN (the same sent_alerts dedupe as the owners).
// It says when they clocked in, in the company's time zone, and how to send the real clock-out time. Nothing here
// writes a punch: the manager approves the request.
function localWhen(iso: string, tz: string, lang: 'fr' | 'en'): string {
  try {
    return new Intl.DateTimeFormat(lang === 'fr' ? 'fr-CA' : 'en-CA', {
      timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
}
function employeeForgotHtml(empName: string, companyName: string, inIso: string, tz: string): string {
  const fr = localWhen(inIso, tz, 'fr'), en = localWhen(inIso, tz, 'en');
  const link = 'https://www.punchclock.ca/employee.html#missed';
  const btn = (label: string) => `<a href="${link}" style="display:inline-block;background:#1B2A5C;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 18px;border-radius:9px">${label}</a>`;
  return `<!DOCTYPE html><html><body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 16px"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08)">
  <tr><td style="background:#ffffff;border-bottom:1px solid #e2e8f0;padding:20px 28px"><div style="font-size:18px;font-weight:700;color:#1B2A5C"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</div></td></tr>
  <tr><td style="padding:22px 28px">
    <h1 style="margin:0 0 10px;font-size:18px;color:#1e293b">Toujours pointé ? Avez-vous oublié de pointer votre sortie ?</h1>
    <p style="margin:0 0 12px;font-size:14px;color:#334155;line-height:1.6">Bonjour ${esc(empName)}, vous avez pointé votre arrivée chez ${esc(companyName)} le ${esc(fr)}, et aucune sortie n’est enregistrée.</p>
    <p style="margin:0 0 16px;font-size:14px;color:#334155;line-height:1.6">Si vous avez oublié, envoyez votre vraie heure de départ. Votre gestionnaire l’approuvera. Si vous travaillez encore, ignorez ce message.</p>
    <p style="margin:0 0 6px">${btn('Signaler mon heure de sortie')}</p>
    <p style="margin:0 0 4px;font-size:12px;color:#64748b">Ou dans l’application PunchClock Crew, à l’accueil.</p>
    <div style="border-top:1px solid #e2e8f0;margin:20px 0 16px"></div>
    <h1 style="margin:0 0 10px;font-size:18px;color:#1e293b">Still clocked in? Did you forget to clock out?</h1>
    <p style="margin:0 0 12px;font-size:14px;color:#334155;line-height:1.6">Hi ${esc(empName)}, you clocked in at ${esc(companyName)} on ${esc(en)}, and no clock-out has been recorded.</p>
    <p style="margin:0 0 16px;font-size:14px;color:#334155;line-height:1.6">If you forgot, send the time you actually left. Your manager will approve it. If you are still working, ignore this message.</p>
    <p style="margin:0 0 6px">${btn('Report my clock-out time')}</p>
    <p style="margin:0;font-size:12px;color:#64748b">Or in the PunchClock Crew app, on the Home screen.</p>
  </td></tr>
</table></td></tr></table></body></html>`;
}

function alertEmailHtml(adminName: string, companyName: string, alerts: Alert[]): string {
  const ico = (t: string) => t === 'forgot_out' ? '⏱️' : '⚠️';
  const rowsFr = alerts.map((a) => `<tr><td style="padding:9px 0;font-size:14px;color:#1e293b;border-top:1px solid #e2e8f0">${ico(a.type)} <strong>${esc(a.empName)}</strong> — ${esc(a.detailFr)}</td></tr>`).join('');
  const rowsEn = alerts.map((a) => `<tr><td style="padding:9px 0;font-size:14px;color:#1e293b;border-top:1px solid #e2e8f0">${ico(a.type)} <strong>${esc(a.empName)}</strong> — ${esc(a.detail)}</td></tr>`).join('');
  return `<!DOCTYPE html><html><body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 16px"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08)">
  <tr><td style="background:#ffffff;border-bottom:1px solid #e2e8f0;padding:20px 28px"><div style="font-size:18px;font-weight:700;color:#4f8ef7"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</div></td></tr>
  <tr><td style="padding:22px 28px">
    <h1 style="margin:0 0 4px;font-size:18px;color:#1e293b">Alertes pour ${esc(companyName)} / Alerts for ${esc(companyName)}</h1>
    <p style="margin:0 0 14px;font-size:13px;color:#64748b">Bonjour ${esc(adminName || '')}, voici ce qui demande votre attention. / Hi ${esc(adminName || '')}, here's what needs a look.</p>
    <table width="100%" cellpadding="0" cellspacing="0">${rowsFr}</table>
    <div style="border-top:1px solid #e2e8f0;margin:18px 0 14px"></div>
    <p style="margin:0 0 8px;font-size:12px;color:#94a3b8;text-transform:uppercase;letter-spacing:.5px">English</p>
    <table width="100%" cellpadding="0" cellspacing="0">${rowsEn}</table>
    <p style="margin:18px 0 0;font-size:12px;color:#94a3b8;line-height:1.6">Ouvrez PunchClock Crew pour corriger les pointages. / Open PunchClock Crew to review and fix the punches.</p>
  </td></tr>
</table></td></tr></table></body></html>`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (!(await isAuthorised(req))) return unauthorizedResponse(CORS);
  retryBudgetLeft = RETRY_BUDGET_MS;
  const body = await req.json().catch(() => ({} as Record<string, unknown>));

  // Harmless probe so a deployment can be verified without running the alert pass or sending mail.
  if (body.action === 'auth_probe') {
    return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  if (body.action === 'test') {
    try {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(TEAM_INBOX)) {
        return new Response(JSON.stringify({ ok: false, error: 'TEAM_INBOX is not set' }), { status: 503, headers: { ...CORS, 'Content-Type': 'application/json' } });
      }
      await sendEmail(TEAM_INBOX, 'Alertes PunchClock / PunchClock alerts (test)',
        alertEmailHtml('Admin', 'Test Co', [
          { type: 'forgot_out', empName: 'Marie L.', detail: 'still clocked in since yesterday 9:02 AM (16h) — forgot to clock out?', detailFr: 'toujours pointée depuis hier 9 h 02 (16 h) — oubli de pointer la sortie?' },
          { type: 'ot_daily', empName: 'David P.', detail: 'worked 9h 30m today — over the 8h daily overtime threshold.', detailFr: 'a travaillé 9 h 30 aujourd\'hui — au-dessus du seuil de 8 h.' },
        ]));
    } catch (_e) { /* ignore */ }
    return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  try {
    const now = Date.now();
    const sinceIso = new Date(now - 3 * 864e5).toISOString();
    const [companies, employees, punches] = await Promise.all([
      restAll('companies?select=id,name,admin_id,track_overtime,punch_rounding,alerts_enabled,alert_forgot_out,alert_overtime,forgot_out_hours,ot_daily_hours,digest_timezone&order=id.asc'),
      restAll('employees?active=eq.true&select=id,name,company_id,site_id,fixed_paid_minutes,fixed_paid_from&order=id.asc'),
      restAll(`punches?punched_at=gte.${sinceIso}&select=id,emp_id,company_id,type,punch_date,punched_at,is_break,is_switch&order=punched_at.asc,id.asc`),
    ]);

    const adminIds = [...new Set((companies as Array<{ admin_id: string }>).map((c) => c.admin_id).filter(Boolean))];
    // Owners plus everyone they delegated to. Alerts used to go to the account owner only, so
    // co-admins and managers never learned about a missed punch on a site they run.
    const adminCols = 'select=id,email,name,role,status,expires_at,parent_admin_id,mute_manager_alerts';
    type AdminRow = { id: string; email: string; name: string; role: string; status: string; expires_at: string | null; parent_admin_id: string | null; mute_manager_alerts?: boolean };
    const [ownersRead, delegatesRead] = await Promise.all([
      restIn('admins', 'id', adminIds, adminCols),
      restIn('admins', 'parent_admin_id', adminIds, `status=eq.active&${adminCols}`),
    ]);
    // A failed recipient read stops the run BEFORE anything is marked as sent, so the next run retries.
    if (ownersRead === null || delegatesRead === null) return readFailed('admins');
    const owners = ownersRead as AdminRow[], delegates = delegatesRead as AdminRow[];
    const adminById: Record<string, { email: string; name: string }> = {};
    for (const a of owners) adminById[a.id] = a;

    // Managers only hear about sites they are actually assigned to.
    const managerIds = delegates.filter((a) => a.role === 'manager').map((a) => a.id);
    const mgrSiteIds: Record<string, Set<string>> = {};
    if (managerIds.length) {
      const msRead = await restIn('manager_sites', 'manager_id', managerIds, 'select=manager_id,site_id');
      if (msRead === null) return readFailed('manager_sites');
      for (const r of msRead as Array<{ manager_id: string; site_id: string }>) {
        (mgrSiteIds[r.manager_id] || (mgrSiteIds[r.manager_id] = new Set())).add(r.site_id);
      }
    }

    const empById: Record<string, { name: string; company_id: string; site_id: string | null; fixed_paid_minutes?: number | null; fixed_paid_from?: string | null }> = {};
    for (const e of employees as Array<{ id: string; name: string; company_id: string; site_id: string | null; fixed_paid_minutes?: number | null; fixed_paid_from?: string | null }>) empById[e.id] = e;
    const coById: Record<string, { name: string; admin_id: string; track_overtime: boolean; punch_rounding: number; alerts_enabled: boolean; alert_forgot_out: boolean; alert_overtime: boolean; forgot_out_hours: number; ot_daily_hours: number }> = {};
    for (const c of companies as Array<{ id: string; name: string; admin_id: string; track_overtime: boolean; punch_rounding: number; alerts_enabled: boolean; alert_forgot_out: boolean; alert_overtime: boolean; forgot_out_hours: number; ot_daily_hours: number }>) coById[c.id] = c;

    // Group punches by employee (ascending)
    const byEmp: Record<string, Array<{ id: string; type: string; punch_date: string; punched_at: string }>> = {};
    for (const p of punches as Array<{ id: string; emp_id: string; type: string; punch_date: string; punched_at: string }>) {
      (byEmp[p.emp_id] || (byEmp[p.emp_id] = [])).push(p);
    }

    const candidates: Array<{ alert_type: string; ref_key: string; company_id: string; emp_id: string; site_id: string | null; alert: Alert }> = [];
    for (const empId of Object.keys(byEmp)) {
      const emp = empById[empId];
      if (!emp) continue;
      const co = coById[emp.company_id];
      if (!co || !co.alerts_enabled) continue;
      const eps = byEmp[empId];
      // (1) forgot to clock out — latest punch is IN and older than the threshold
      const last = eps[eps.length - 1];
      if (co.alert_forgot_out && last && last.type === 'IN') {
        const hoursOpen = (now - new Date(last.punched_at).getTime()) / 3600000;
        if (hoursOpen > (co.forgot_out_hours || FORGOT_OUT_HOURS)) {
          const since = new Date(last.punched_at).toISOString().slice(0, 16).replace('T', ' ');
          candidates.push({ alert_type: 'forgot_out', ref_key: last.id, company_id: emp.company_id, emp_id: empId, site_id: emp.site_id,
            alert: { type: 'forgot_out', empName: emp.name, detail: `still clocked in for ${Math.round(hoursOpen)}h (since ${since} UTC) — forgot to clock out?`, detailFr: `toujours pointé depuis ${Math.round(hoursOpen)} h (depuis ${since} UTC) — oubli de pointer la sortie?` } });
        }
      }
      // (2) daily overtime — completed hours per day over the threshold (track_overtime only)
      if (co.track_overtime && co.alert_overtime) {
        const dayHours: Record<string, number> = {};
        // Fixed paid time per shift: a completed run counts its fixed minutes, the same as the report.
        const fx = fixedPaidRuns(eps, fixedRuleOf(emp));
        for (const run of fx.runs) if (run.paidHours > 0) dayHours[run.date] = (dayHours[run.date] || 0) + run.paidHours;
        const epsN = fx.covered.size ? eps.filter((q) => !fx.covered.has(q)) : eps;
        let i = 0;
        while (i < epsN.length) {
          const p = epsN[i];
          if (p.type === 'IN') {
            const out = epsN[i + 1] && epsN[i + 1].type === 'OUT' ? epsN[i + 1] : null;
            if (out) { const hrs = (roundMs(out.punched_at, co.punch_rounding) - roundMs(p.punched_at, co.punch_rounding)) / 3600000; if (hrs > 0) dayHours[p.punch_date] = (dayHours[p.punch_date] || 0) + hrs; i += 2; } else i++;
          } else i++;
        }
        const dailyThreshold = co.ot_daily_hours || OT_DAILY_HOURS;
        for (const d of Object.keys(dayHours)) {
          if (dayHours[d] > dailyThreshold) {
            // Whole minutes first, then split: never "7h 60m" (audit B-10).
            const tm = Math.round(dayHours[d] * 60); const hh = Math.floor(tm / 60); const mm = tm % 60;
            candidates.push({ alert_type: 'ot_daily', ref_key: `${empId}|${d}`, company_id: emp.company_id, emp_id: empId, site_id: emp.site_id,
              alert: { type: 'ot_daily', empName: emp.name, detail: `worked ${hh}h ${mm}m on ${d} — over the ${dailyThreshold}h daily overtime threshold.`, detailFr: `a travaillé ${hh} h ${mm} le ${d} — au-dessus du seuil de ${dailyThreshold} h.` } });
          }
        }
      }
    }

    // Dedupe via sent_alerts (insert ignore-duplicates; only newly-inserted are emailed)
    const claim = async (alertType: string, c: typeof candidates[number]): Promise<boolean> => {
      const ins = await rest('sent_alerts', {
        method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
        body: JSON.stringify({ alert_type: alertType, ref_key: c.ref_key, company_id: c.company_id, emp_id: c.emp_id }),
      });
      if (!ins.ok) return false;
      const rows = await ins.json();
      return Array.isArray(rows) && rows.length > 0;
    };
    const fresh: typeof candidates = [];
    for (const c of candidates) if (await claim(c.alert_type, c)) fresh.push(c);

    // The employee's side of a forgot-to-clock-out alert (their push and their own reminder mail) has its own claim,
    // 'forgot_out_emp', that is never given back: when the team's claim is released for a retry (see below), the
    // employee is not reminded a second time. Only alerts whose team claim is fresh this run are claimed here.
    const forgotFresh: typeof candidates = [];
    for (const c of fresh) if (c.alert_type === 'forgot_out' && await claim('forgot_out_emp', c)) forgotFresh.push(c);

    // Forgot-to-clock-out was admin-facing only (an email the employee never sees). The employee
    // is the one who can actually act on it, so push it to their own phone if they have the app —
    // overtime alerts stay admin-only, an employee can't do anything about that one. Backgrounded
    // via waitUntil, same as this file's other post-response work would be — a push failure must
    // never delay or break the admin-email response above.
    const pushJob = Promise.all(
      forgotFresh.map((c) =>
        fetch(`${SUPABASE_URL}/functions/v1/send-push`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            employee_ids: [c.emp_id],
            title: '⏱️ Still clocked in? / Toujours pointé?',
            body: "You're still clocked in — don't forget to clock out. / Oubli de pointer la sortie?",
            data: { type: 'forgot_out', v: 1 }, // the employee app opens Home, where the "forgot to clock out?" card is
          }),
        }).catch(() => {})
      )
    );
    // @ts-ignore EdgeRuntime is a Supabase Edge Functions global
    if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(pushJob);
    else await pushJob;

    // The employee's own email for a forgot-to-clock-out alert (see employeeForgotHtml). Recipient and name come from
    // the database, never from the request; one per open IN through the employee's own claim (forgotFresh).
    let empEmailed = 0;
    if (forgotFresh.length) {
      const ids = [...new Set(forgotFresh.map((c) => c.emp_id))].filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 200);
      // A failed read here skips the employees' own reminder mails this run (the owner alerts are already out).
      const portal = ((await restIn('employee_portal', 'employee_id', ids, 'status=eq.active&select=employee_id,email')) ?? []) as Array<{ employee_id: string; email: string | null }>;
      const mailOf: Record<string, string> = {};
      for (const p of portal) if (p.email && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(p.email)) mailOf[p.employee_id] = p.email;
      for (const c of forgotFresh) {
        const to = mailOf[c.emp_id];
        const co = coById[c.company_id];
        const last = byEmp[c.emp_id]?.find((p) => p.id === c.ref_key);
        if (!to || !co || !last) continue;
        try {
          await sendEmail(to, `Toujours pointé ? / Still clocked in? — ${String(co.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80)}`,
            employeeForgotHtml(c.alert.empName, co.name, last.punched_at, (co as { digest_timezone?: string }).digest_timezone || 'America/Toronto'));
          empEmailed++;
        } catch (e) { console.error('punch-alerts: employee mail failed:', (e as Error).message.slice(0, 80)); }
      }
    }

    // Fan out per company: the owner and every co-admin see all of it; a manager sees only the
    // alerts for the sites assigned to them, so nobody gets another site's data.
    const nowMs = Date.now();
    const active = (a: AdminRow) =>
      a.status === 'active' && !!a.email && (!a.expires_at || new Date(a.expires_at).getTime() > nowMs);

    const freshByCo: Record<string, typeof fresh> = {};
    for (const c of fresh) (freshByCo[c.company_id] || (freshByCo[c.company_id] = [])).push(c);

    let emailed = 0;
    let failed = 0;
    let released = 0;
    // One low-noise push per recipient per company per run, to the same people who get the email
    // (same team, same mute_manager_alerts, same manager-site filter, same dedupe via `fresh`).
    const adminPushJobs: Promise<unknown>[] = [];
    for (const coId of Object.keys(freshByCo)) {
      const co = coById[coId];
      if (!co) continue;
      const items = freshByCo[coId];

      const team: AdminRow[] = [];
      const owner = owners.find((o) => o.id === co.admin_id);
      if (owner && active(owner) && !owner.mute_manager_alerts) team.push(owner);
      for (const d of delegates) {
        if (d.parent_admin_id === co.admin_id && active(d) && !d.mute_manager_alerts && (d.role === 'co_admin' || d.role === 'manager')) team.push(d);
      }

      const seen = new Set<string>();
      let coSent = 0, coFailed = 0, coTransient = 0;
      for (const person of team) {
        const key = person.email.toLowerCase();
        if (seen.has(key)) continue; // never mail the same address twice for one company
        seen.add(key);
        const mine = person.role === 'manager'
          ? items.filter((c) => c.site_id && (mgrSiteIds[person.id] || new Set()).has(c.site_id))
          : items;
        if (!mine.length) continue;
        adminPushJobs.push(
          fetch(`${SUPABASE_URL}/functions/v1/send-push`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              admin_ids: [person.id],
              title: '⏱️ Punch alerts / Alertes de pointage',
              body: `${mine.length} ${mine.length === 1 ? 'alert' : 'alerts'} / ${mine.length} ${mine.length === 1 ? 'alerte' : 'alertes'} — ${String(co.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60)}`,
              data: { type: 'alert', v: 1 },
            }),
          }).catch(() => {})
        );
        try {
          await sendEmail(person.email, `Alertes PunchClock / PunchClock alerts — ${co.name}`,
            alertEmailHtml(person.name, co.name, mine.map((c) => c.alert)));
          emailed++; coSent++;
        } catch (e) { failed++; coFailed++; if ((e as { transient?: boolean }).transient) coTransient++; console.error('punch-alerts: send failed:', (e as Error).message.slice(0, 80)); }
      }
      // Nobody on this company's team got the email: give back this run's claims (exactly the rows inserted above,
      // by alert_type + ref_key, and the company as an extra guard) so the next run, 6 h later, finds them fresh and
      // tries again. On that retry the team push goes out again with the email (they never got it); the employee's
      // push and reminder mail do not, their own 'forgot_out_emp' claim is never released. Only when at least one
      // failure was retryable (429, 5xx, network): a team that failed only with permanent errors (422, 403, other 4xx)
      // would fail the same way every run, so those claims are kept. A failed release is logged and the run goes on.
      if (coFailed > 0 && coSent === 0 && coTransient > 0) {
        for (const c of items) {
          try {
            const del = await rest(`sent_alerts?alert_type=eq.${encodeURIComponent(c.alert_type)}&ref_key=eq.${encodeURIComponent(c.ref_key)}&company_id=eq.${encodeURIComponent(coId)}`,
              { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
            if (del.ok) released++;
            else console.error('punch-alerts: claim release failed', del.status);
          } catch (_e) { console.error('punch-alerts: claim release failed', 'network'); }
        }
      }
    }
    // Backgrounded like the employee push above: a push failure must never affect the email result.
    if (adminPushJobs.length) {
      const adminPushAll = Promise.all(adminPushJobs);
      // @ts-ignore EdgeRuntime is a Supabase Edge Functions global
      if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(adminPushAll);
      else await adminPushAll;
    }
    return new Response(JSON.stringify({ ok: failed === 0, candidates: candidates.length, fresh: fresh.length, emailed, failed, empEmailed, released }),
      { headers: { ...CORS, 'Content-Type': 'application/json' } });
  } catch (e) {
    console.error('punch-alerts error:', (e as Error).message);
    return new Response(JSON.stringify({ ok: false, error: 'Internal error' }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }
});
