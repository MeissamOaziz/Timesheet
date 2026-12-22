// PunchClock Crew — Period Summary Email
// Supabase Edge Function: send-period-summary
//
// Two audiences share one "period just closed" event: each employee gets their own hours
// (sendToEmployee), and whoever runs payroll gets everyone's hours in one sheet with a CSV
// (sendPayrollSummaries, to report_recipients). Admin-configurable delivery timing (2026-09-16):
// payroll_report_delay_days lets an admin push delivery back up to a week after the period
// actually closes (e.g. period closes Saturday, delay 3 -> sent Tuesday, once a manager has had
// the weekend + Monday to correct punches), at payroll_report_hour in the company's own
// timezone (digest_timezone — reused from the now-retired owner-digest feature rather than
// adding a duplicate per-company timezone column). Both audiences move together: splitting them
// into two settings wasn't asked for and would let an employee and their accountant see two
// different "final" numbers for the same period.
// Delivery (2026-12-22, audit WP4): a report is due from its send time for 72 h (catch-up after an outage), each
// person's email is claimed in report_deliveries before it goes, retried by later hourly runs when it fails, and the
// company's marker moves only once everyone is settled. A payroll report lost for good is reported to the team inbox.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

// ---- Caller authorisation (server-to-server only) --------------------------------------------
// verify_jwt is OFF on this function, so the gate is here: the Authorization bearer must equal the
// service-role key or the `cron_secret` row of internal_secrets (what pg_cron sends). Compared in
// constant time; the secret is loaded once per isolate. Anything else gets 401 before any work.
// Browsers never call this function: they ask secure-db, which checks who is asking and calls here.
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
      headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` },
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
  if (SUPABASE_SERVICE_KEY && safeEq(tok, SUPABASE_SERVICE_KEY)) return true;
  const cs = await loadCronSecret();
  return cs !== '' && safeEq(tok, cs);
}
function unauthorizedResponse(cors: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...cors, 'Content-Type': 'application/json' } });
}
// ----------------------------------------------------------------------------------------------

// HTML-escape for text that came from a person (company, site, employee names and codes).
function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
// Subjects are single-line text.
function oneLine(s: unknown): string { return String(s ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200); }
// Error text for the log: one line, short, no e-mail address. nameOnly for errors that can carry text an
// owner saved (an unexpected failure anywhere in a company's run): then only the error's type is logged.
function logSafe(e: unknown, nameOnly = false): string {
  if (nameOnly) {
    // Type, plus a database error code when there is one (SQLSTATE or PGRSTnnn): neither can carry owner text.
    const name = String((e as { name?: string })?.name || 'Error').replace(/[^\w]/g, '').slice(0, 40);
    const code = String((e as { code?: string })?.code ?? '');
    return /^[A-Z0-9]{5,8}$/.test(code) ? `${name} ${code}` : name;
  }
  return oneLine((e as { message?: string })?.message ?? e).replace(/\S+@\S+/g, '<address>').slice(0, 160);
}
function toDateStr(d) {
  return d.toLocaleDateString('en-CA');
}
function addDays(d, n) {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

// Company-local calendar parts for `date`, via ICU. Deno's timezone database is complete, so this
// needs no dependency — just Intl configured with the company's IANA zone. Mirrors the same
// helper in send-owner-digest.
function localParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short',
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), weekday: weekdayMap[parts.weekday] ?? 0,
  };
}

// Shifts a {year,month,day} local calendar date by N days and recomputes its weekday — used to
// find "what day was `delayDays` days before this one", since a delayed boundary check needs the
// weekday of the shifted date, not today's.
function shiftLocalDay(p, deltaDays) {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day));
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

// Is the local calendar day `p` the first day of a new payroll period? Anchor-aware for
// biweekly — a fresh weekly/monthly boundary is unambiguous from the weekday/day-of-month alone,
// but biweekly genuinely needs payroll_anchor_date to know which of the two weeks is the start
// (previously this function ignored the anchor entirely — a real inconsistency with the app's own
// getPayrollPeriods, fixed here as this logic was being touched anyway).
function isPeriodBoundaryDay(p, weekStart, frequency, anchorDate) {
  if (frequency === 'monthly') return p.day === 1;
  const startDow = weekStart === 'sunday' ? 0 : 1;
  if (frequency === 'weekly') return p.weekday === startDow;
  // biweekly
  if (anchorDate) {
    const anchor = new Date(anchorDate + 'T00:00:00Z');
    const dayUtc = Date.UTC(p.year, p.month - 1, p.day);
    const anchorUtc = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
    const daysSince = Math.round((dayUtc - anchorUtc) / 86400000);
    return daysSince >= 0 && daysSince % 14 === 0;
  }
  return p.weekday === startDow; // no anchor set — fall back to a plain weekly cadence
}

// Given a local calendar day that IS a period-boundary day, returns the {periodStart, periodEnd}
// Date objects for the period that just closed (periodEnd = the day before).
function periodBoundsForLocalDay(p, frequency) {
  const dayUtc = new Date(Date.UTC(p.year, p.month - 1, p.day));
  const periodEnd = addDays(dayUtc, -1);
  if (frequency === 'monthly') {
    const periodStart = new Date(Date.UTC(periodEnd.getUTCFullYear(), periodEnd.getUTCMonth(), 1));
    return { periodStart, periodEnd };
  }
  const days = frequency === 'weekly' ? 7 : 14;
  const periodStart = addDays(periodEnd, -(days - 1));
  return { periodStart, periodEnd };
}


// ── When is a period's report due (audit A2) ─────────────────────────────────────────────────────────────────────
// The hourly run used to send only during the one exact local hour of the due day: an outage over that hour, or
// 02:00 on the spring-forward day (an hour that does not exist), lost the period's report for good. Now a report is
// due from its send time until CATCHUP_HOURS later, so the next run after an outage still sends it.
const CATCHUP_HOURS = 72;
// Never anything whose send time is before this instant, so the catch-up cannot reach far back on its first run.
// Earlier than the deploy on purpose: a period the old exact-hour code handled has its marker set (it wrote the
// marker before sending) and is skipped; one it never handled (an outage) is still sent.
// REPORT_CATCHUP_NOT_BEFORE (an ISO time, optional) overrides it; the offline tests use it.
const CATCHUP_NOT_BEFORE_MS = Date.parse(Deno.env.get('REPORT_CATCHUP_NOT_BEFORE') || '2026-12-21T00:00:00Z') || Date.parse('2026-12-21T00:00:00Z');

// UTC instant of a local wall-clock hour in `timeZone`. An hour that does not exist (02:00 on the spring-forward day)
// resolves to the hour next to it (01:00 standard time); either way the report goes once that day.
function zonedHourToUtcMs(p, hour, timeZone) {
  const guess = Date.UTC(p.year, p.month - 1, p.day, hour);
  const offsetAt = (ms) => {
    const lp = localParts(new Date(ms), timeZone);
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', minute: '2-digit' });
    const minute = Number(fmt.formatToParts(new Date(ms)).find((x) => x.type === 'minute')?.value || 0);
    return Date.UTC(lp.year, lp.month - 1, lp.day, lp.hour, minute) - Math.floor(ms / 60000) * 60000;
  };
  let ms = guess - offsetAt(guess);
  ms = guess - offsetAt(ms);
  return ms;
}

// The closed period whose report is due now for this company, or null. dueMs = its send time.
function duePeriod(company, nowMs, tz) {
  const delayDays = company.payroll_report_delay_days ?? 0;
  const reportHour = company.payroll_report_hour ?? 8;
  const freq = company.payroll_frequency || 'biweekly';
  const today = localParts(new Date(nowMs), tz);
  // The send day is "boundary day + delay". Look at the last few local days for a send time inside the window.
  for (let k = 0; k <= Math.ceil(CATCHUP_HOURS / 24) + 1; k++) {
    const sendDay = shiftLocalDay(today, -k);
    const boundary = shiftLocalDay(sendDay, -delayDays);
    if (!isPeriodBoundaryDay(boundary, company.week_start || 'monday', freq, company.payroll_anchor_date)) continue;
    const dueMs = zonedHourToUtcMs(sendDay, reportHour, tz);
    if (dueMs > nowMs) continue;                                   // not yet its time
    if (nowMs - dueMs > CATCHUP_HOURS * 3600000) return null;      // older ones are out of the window too
    if (dueMs < CATCHUP_NOT_BEFORE_MS) return null;
    const { periodStart, periodEnd } = periodBoundsForLocalDay(boundary, freq);
    return { startStr: toDateStr(periodStart), endStr: toDateStr(periodEnd), dueMs };
  }
  return null;
}

// "Send a test": the most recently closed period, in the company's own time zone, with no delay (audit D2). Same
// boundary rule as the scheduled run, so weekly gives a real week, monthly a calendar month, biweekly follows the
// anchor.
function lastClosedPeriod(company, nowMs, tz) {
  const freq = company.payroll_frequency || 'biweekly';
  const today = localParts(new Date(nowMs), tz);
  for (let k = 0; k <= 31; k++) {
    const day = shiftLocalDay(today, -k);
    if (isPeriodBoundaryDay(day, company.week_start || 'monday', freq, company.payroll_anchor_date)) {
      const { periodStart, periodEnd } = periodBoundsForLocalDay(day, freq);
      return { startStr: toDateStr(periodStart), endStr: toDateStr(periodEnd) };
    }
  }
  return null;
}

// The company's zone, or the default when an owner saved one the runtime does not know (audit A3).
function companyZone(company) {
  const tz = company.digest_timezone || 'America/Toronto';
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); return tz; }
  catch { console.error('period summary invalid time zone, using America/Toronto', company.id); return 'America/Toronto'; }
}
// punch_time is a text column and goes into email HTML: anything that is not H:MM[:SS] prints as a dash,
// never as markup.
function formatTime(t) {
  if (!/^\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(String(t ?? ''))) return '—';
  const [hStr, mStr] = t.split(':');
  const h = parseInt(hStr, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${mStr} ${ampm}`;
}
// Whole minutes first, then split: 7.9995 h is "8h 0m", never "7h 60m".
function formatHours(h) {
  const totalMin = Math.round(Math.max(0, Number(h) || 0) * 60);
  return `${Math.floor(totalMin / 60)}h ${totalMin % 60}m`;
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

// A clock-out on a LATER day than its clock-in, more than the company's forgot-clock-out limit after it, is not
// a night shift: it is a forgotten clock-out closed days later. It is never paired (owner decision 2026-12-10:
// flagged, not paid, until someone corrects it). The clock-in shows as open. Same rule in the admin report and
// the portal.
function suspectPair(inP, outP, forgotOutHours) {
  return !!outP && outP.punch_date !== inP.punch_date &&
    new Date(outP.punched_at).getTime() - new Date(inP.punched_at).getTime() > (forgotOutHours || 14) * 3600000;
}
// Paid break minutes count only while the company tracks lunch breaks, as in the admin report and the portal
// (a downgrade switches tracking off but leaves the stored minutes).
function paidBreakMinutes(co) {
  return co && co.track_lunch_breaks ? (co.lunch_break_paid_minutes || 0) : 0;
}
// The day after a YYYY-MM-DD date. Punches are read one day past the period so a shift that starts on its last
// evening still finds its clock-out; only shifts that STARTED inside the period are counted.
function dayAfter(dateStr) {
  const d = new Date(dateStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10);
}
function buildEmailHtml(params) {
  const { empName, companyName, siteName, periodStart, periodEnd, frequency, punches, punchRounding, breakCapMinutes, fixedRule, forgotOutHours } = params;
  const _rMs = (iso) => { const ms = new Date(iso).getTime(); if (!punchRounding) return ms; const step = punchRounding * 60000; return Math.round(ms / step) * step; };
  const sortedAll = [
    ...punches
  ].sort((a, b)=>new Date(a.punched_at).getTime() - new Date(b.punched_at).getTime());
  // Fixed paid time per shift: those runs become one row each (paid time, real time beside it); every other
  // punch is paired, rounded and break-paid as before.
  const fx = fixedPaidRuns(sortedAll, fixedRule);
  const sorted = fx.covered.size ? sortedAll.filter((p)=>!fx.covered.has(p)) : sortedAll;
  // Sessions are paired in time order across the whole period, then shown under the day they STARTED --
  // the admin report's rule. Pairing day by day lost every shift that ran past midnight: its IN was left
  // "still in" and its OUT, alone on the next day, was dropped.
  const byDate = {};
  // Only shifts that started inside the period (punches are read through the next day).
  const addSession = (date, sess)=>{ if (periodEnd && date > periodEnd) return; (byDate[date] = byDate[date] || []).push(sess); };
  // Naive IN/OUT pairing already excludes every break gap by construction (a break is a
  // work-OUT/work-IN pair that straddles a break-IN/break-OUT pair, so the break time simply
  // never gets paired into a session) -- no filtering needed for the unpaid baseline.
  let si = 0;
  while(si < sorted.length){
    const p = sorted[si];
    if (p.type === 'IN') {
      const cand = sorted[si + 1]?.type === 'OUT' ? sorted[si + 1] : null;
      const next = cand && !suspectPair(p, cand, forgotOutHours) ? cand : null;
      const hours = next ? (_rMs(next.punched_at) - _rMs(p.punched_at)) / 3600000 : null;
      addSession(p.punch_date, { inTime: p.punch_time, outTime: next?.punch_time || null, hours, _ts: p.punched_at });
      if (next) si += 2;
      else si++;
    } else si++;
  }
  // Companies can pay part of a break rather than all-or-nothing (e.g. 30 of a 60-minute
  // break); the paid portion of each break -- capped at breakCapMinutes, and never more than
  // the break actually taken -- is added back as its own session row.
  const breakCapMs = (breakCapMinutes || 0) * 60000;
  if (breakCapMs > 0) {
    for (let bi = 0; bi < sorted.length - 1; bi++) {
      const a = sorted[bi], b = sorted[bi + 1];
      if (a.type === 'OUT' && a.is_break && b.type === 'IN' && b.is_break) {
        const gapMs = _rMs(b.punched_at) - _rMs(a.punched_at);
        const hours = Math.min(gapMs, breakCapMs) / 3600000;
        if (hours > 0) addSession(a.punch_date, { inTime: a.punch_time, outTime: b.punch_time, hours, isBreak: true, _ts: a.punched_at });
      }
    }
  }
  for (const run of fx.runs) addSession(run.date, { inTime: run.inP.punch_time, outTime: run.outP ? run.outP.punch_time : null,
    hours: run.open ? null : run.paidHours, realHours: run.realHours, isFixed: true, _ts: run.inP.punched_at });
  const freqLabel = {
    weekly: 'Weekly',
    biweekly: 'Bi-Weekly',
    monthly: 'Monthly'
  };
  let dayRowsHtml = '';
  let grandTotalHours = 0;
  let grandTotalSessions = 0;
  const dates = Object.keys(byDate).sort();
  for (const date of dates){
    const d = new Date(date + 'T12:00:00');
    const dayLabel = d.toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'short',
      day: 'numeric'
    });
    const sessions = byDate[date].slice().sort((s1, s2) => new Date(s1._ts).getTime() - new Date(s2._ts).getTime());
    const dayTotal = sessions.reduce((s, r)=>s + (r.hours ?? 0), 0);
    grandTotalHours += dayTotal;
    grandTotalSessions += sessions.length;
    const sessionRows = sessions.map((s)=>`
      <tr>
        <td style="padding:6px 12px;font-size:13px;color:#64748b;padding-left:28px">${s.isBreak ? '<span style="font-size:9.5px;font-weight:700;background:rgba(124,92,191,.15);color:#7c5cbf;padding:1px 6px;border-radius:4px">PAID BREAK</span>' : '↳'}</td>
        <td style="padding:6px 12px;font-size:13px;color:#22c55e;font-family:monospace">${formatTime(s.inTime)}</td>
        <td style="padding:6px 12px;font-size:13px;color:#ef4444;font-family:monospace">${s.outTime ? formatTime(s.outTime) : '<span style="color:#94a3b8">Still in</span>'}</td>
        <td style="padding:6px 12px;font-size:13px;font-family:monospace;color:#334155">${s.hours !== null ? formatHours(s.hours) : '—'}${s.isFixed && s.hours !== null ? `<div style="font-size:11px;color:#94a3b8;font-family:Arial,sans-serif">Fixed paid time · real ${formatHours(s.realHours)}</div>` : ''}</td>
      </tr>`).join('');
    dayRowsHtml += `
      <tr style="background:#f8fafc">
        <td colspan="4" style="padding:10px 12px;font-weight:600;font-size:13px;color:#1e293b;border-top:1px solid #e2e8f0">
          ${dayLabel}
          <span style="float:right;font-weight:700;color:#4f8ef7">${formatHours(dayTotal)}</span>
        </td>
      </tr>
      ${sessionRows}`;
  }
  if (!dayRowsHtml) {
    dayRowsHtml = `<tr>
      <td colspan="4" style="padding:32px 20px;text-align:center">
        <div style="font-size:28px;margin-bottom:10px">📋</div>
        <div style="font-size:14px;font-weight:600;color:#334155;margin-bottom:6px">No hours recorded</div>
        <div style="font-size:13px;color:#94a3b8;line-height:1.6">No punch records were found for this period.<br>If this seems incorrect, please contact your manager.</div>
      </td>
    </tr>`;
  }
  const contextLine = siteName ? `${esc(companyName)} — ${esc(siteName)}` : esc(companyName);
  const periodFmt = (d)=>{
    const dt = new Date(d + 'T12:00:00');
    return dt.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  };
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 16px">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08)">
  <tr>
    <td style="background:#ffffff;border-bottom:1px solid #e2e8f0;padding:24px 32px">
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr>
          <td>
            <div style="font-size:20px;font-weight:700;color:#4f8ef7;letter-spacing:-0.5px"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</div>
            <div style="font-size:13px;color:#64748b;margin-top:2px">${contextLine}</div>
          </td>
          <td align="right">
            <div style="background:rgba(79,142,247,0.12);border:1px solid rgba(79,142,247,0.3);border-radius:20px;padding:4px 14px;font-size:12px;font-weight:600;color:#2563eb;white-space:nowrap">
              ${freqLabel[frequency] || 'Period'} Summary
            </div>
          </td>
        </tr>
      </table>
    </td>
  </tr>
  <tr>
    <td style="padding:28px 32px 12px">
      <h1 style="margin:0 0 6px;font-size:22px;font-weight:700;color:#1e293b">Hi ${esc(empName)},</h1>
      <p style="margin:0;font-size:14px;color:#64748b;line-height:1.6">
        Here's your complete punch log for the ${freqLabel[frequency]?.toLowerCase() || ''} period ending
        <strong style="color:#334155">${periodFmt(periodEnd)}</strong>.
      </p>
    </td>
  </tr>
  <tr>
    <td style="padding:12px 32px">
      <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden">
        <tr>
          <td style="padding:16px 20px;text-align:center;border-right:1px solid #e2e8f0">
            <div style="font-size:11px;color:#94a3b8;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Period</div>
            <div style="font-size:13px;font-weight:700;color:#334155;margin-top:4px">${periodFmt(periodStart)}</div>
            <div style="font-size:11px;color:#94a3b8">to</div>
            <div style="font-size:13px;font-weight:700;color:#334155">${periodFmt(periodEnd)}</div>
          </td>
          <td style="padding:16px 20px;text-align:center;border-right:1px solid #e2e8f0">
            <div style="font-size:11px;color:#94a3b8;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Total Hours</div>
            <div style="font-size:28px;font-weight:700;color:${grandTotalHours > 0 ? '#22c55e' : '#94a3b8'};margin-top:4px;font-family:monospace">${grandTotalHours > 0 ? formatHours(grandTotalHours) : '0h 0m'}</div>
          </td>
          <td style="padding:16px 20px;text-align:center">
            <div style="font-size:11px;color:#94a3b8;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Sessions</div>
            <div style="font-size:28px;font-weight:700;color:${grandTotalSessions > 0 ? '#4f8ef7' : '#94a3b8'};margin-top:4px;font-family:monospace">${grandTotalSessions}</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>
  <tr>
    <td style="padding:16px 32px 8px">
      <div style="font-size:12px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px">Detailed Punch Log</div>
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:10px;overflow:hidden">
        <thead>
          <tr style="background:#f1f5f9">
            <th style="padding:9px 12px;text-align:left;font-size:11px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:0.4px">Day</th>
            <th style="padding:9px 12px;text-align:left;font-size:11px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:0.4px">Clock In</th>
            <th style="padding:9px 12px;text-align:left;font-size:11px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:0.4px">Clock Out</th>
            <th style="padding:9px 12px;text-align:left;font-size:11px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:0.4px">Duration</th>
          </tr>
        </thead>
        <tbody>
          ${dayRowsHtml}
        </tbody>
        <tfoot>
          <tr style="background:#f1f5f9">
            <td colspan="3" style="padding:12px 16px;font-weight:700;font-size:14px;color:#1e293b">Grand Total</td>
            <td style="padding:12px 16px;font-weight:700;font-size:16px;color:${grandTotalHours > 0 ? '#22c55e' : '#94a3b8'};font-family:monospace">${grandTotalHours > 0 ? formatHours(grandTotalHours) : '—'}</td>
          </tr>
        </tfoot>
      </table>
    </td>
  </tr>
  <tr>
    <td style="padding:24px 32px 32px">
      <p style="margin:0;font-size:12px;color:#94a3b8;line-height:1.6;text-align:center">
        This is an automated summary from <a href="https://www.punchclock.ca" style="color:#4f8ef7;text-decoration:none">PunchClock Crew</a>.<br>
        If you notice any errors, please contact your manager.
      </p>
    </td>
  </tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}
// A failed send carries a short code (stored in report_deliveries.last_error, never an address) and whether trying
// again could help: 429, 5xx and network errors are worth a retry, a refused address (422) is not.
class SendError extends Error {
  code: string; permanent: boolean;
  constructor(code: string, permanent: boolean) { super(`Resend ${code}`); this.name = 'SendError'; this.code = code; this.permanent = permanent; }
}
// Time this run may spend waiting before retries; past it, a temporary failure is left for the next hourly run.
let _retrySleepBudgetMs = 20000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// idempotencyKey: Resend sends at most one message per key (24 h), so a retry after a lost answer cannot make a
// second email. Returns Resend's message id.
async function sendEmail(to, subject, html, attachments, idempotencyKey = '') {
  const payload = {
    from: 'PunchClock Crew <noreply@punchclock.ca>',
    to: [
      to
    ],
    subject,
    html
  };
  if (attachments && attachments.length) payload.attachments = attachments;
  const headers: Record<string, string> = { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey.slice(0, 256);
  const waits = [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    let err: SendError | null = null;
    let retryAfterMs = 0;
    try {
      const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const j = await res.json().catch(() => ({}));
        return typeof j?.id === 'string' ? j.id.slice(0, 100) : '';
      }
      const errBody = await res.text().catch(() => '');   // the body can quote the address: only its error name is read
      let errName = '';
      try { errName = String(JSON.parse(errBody)?.name || ''); } catch { /* not JSON */ }
      // This key was already used with a different email: the first send went through (its answer was lost and the
      // email was rebuilt since). Counted as sent, never sent again.
      if (res.status === 409 && errName === 'invalid_idempotent_request') return '';
      const temporary = res.status === 429 || res.status === 409 || res.status >= 500;
      err = new SendError(`resend_${res.status}`, res.status === 422);
      if (!temporary) throw err;
      const ra = Number(res.headers.get('retry-after'));
      if (Number.isFinite(ra) && ra > 0) retryAfterMs = Math.min(ra, 5) * 1000;
    } catch (e) {
      if (e instanceof SendError && (e.permanent || !/^resend_(429|409|5\d\d)$/.test(e.code))) throw e;
      err = e instanceof SendError ? e : new SendError('network', false);
    }
    const wait = retryAfterMs || waits[attempt] || 0;
    if (!err) err = new SendError('unknown', false);
    if (attempt >= waits.length || wait > _retrySleepBudgetMs) throw err;
    _retrySleepBudgetMs -= wait;
    await sleep(wait);
  }
}
// ── Consolidated payroll summary ─────────────────────────────────────────────
// The per-employee email above tells one person their own hours. Whoever actually runs payroll
// needs the opposite shape: every employee's totals for the closed period, on one page, in an
// order they can type straight into a payroll system. Overtime is split out because it's paid
// at a different rate, and a CSV rides along so the numbers don't have to be retyped at all.

// Pair IN/OUT punches into worked hours. Mirrors the pairing the per-employee email and the
// in-app report use, so an accountant and an employee never see different numbers for the same
// week. An unclosed IN is skipped and surfaced separately as a warning rather than guessed at.
//
// Thresholds come from the company's own settings, not a hardcoded 8/40 -- this used to ignore
// companies.ot_daily_hours/ot_weekly_hours entirely and never computed weekly overtime at all,
// so a company running e.g. 7h/35h (a real customer's actual settings) got the wrong regular/OT
// split on the exact email their accountant runs payroll from. Two-stage rule, same as the
// admin report and the employee portal: daily overtime first, then a weekly cap on top.
function totalsForPunches(punches, opts) {
  // trackOvertime false: every hour is regular (the company does not pay overtime), as in the admin report.
  // Defaults to true so callers that do their own overtime handling (QuickBooks day_totals) are unchanged.
  const { roundMin = 0, dailyCap = 8, weeklyCap = 40, weekStartsSunday = false, breakCapMinutes = 0, fixedRule = null, forgotOutHours = 14, periodEnd = null, trackOvertime = true } = opts || {};
  // Punches are read one day past the period: only what STARTED inside it counts here.
  const inPeriod = (date) => !periodEnd || date <= periodEnd;
  const round = (iso) => {
    const ms = new Date(iso).getTime();
    if (!roundMin) return ms;
    const step = roundMin * 60000;
    return Math.round(ms / step) * step;
  };
  // Fixed paid time per shift: each completed run counts the fixed minutes on the day it started; its punches
  // skip the pairing below. Overtime then counts those paid hours like worked hours.
  const fx = fixedPaidRuns([...punches].sort((a, b) => new Date(a.punched_at).getTime() - new Date(b.punched_at).getTime()), fixedRule);
  // Paired in time order across the period and counted on the day the shift STARTED, like the admin
  // report and the per-employee email. Pairing day by day dropped every shift that ran past midnight.
  const list = punches.filter((p) => !fx.covered.has(p)).sort((a, b) => new Date(a.punched_at).getTime() - new Date(b.punched_at).getTime());
  const breakCapMs = (breakCapMinutes || 0) * 60000;
  let openPunches = 0, days = 0;
  const dayHoursMap = {};
  const addHours = (date, h) => { if (inPeriod(date)) dayHoursMap[date] = (dayHoursMap[date] || 0) + h; };
  // Naive IN/OUT pairing already excludes every break gap by construction -- no filtering
  // needed for the unpaid baseline. An IN followed by another IN was never closed: it is counted
  // as open, as it was when it was the last IN of its day.
  // A clock-out more than the forgot-clock-out limit later, on another day, does not close the shift (see
  // suspectPair): the clock-in stays open and is listed for correction, and nothing is paid for it.
  const openDates = new Set();
  const openAt = (p) => { if (inPeriod(p.punch_date)) { openPunches++; openDates.add(p.punch_date); } };
  let openIn = null;
  for (const p of list) {
    if (p.type === 'IN') { if (openIn) openAt(openIn); openIn = p; }
    else if (p.type === 'OUT' && openIn) {
      if (suspectPair(openIn, p, forgotOutHours)) { openAt(openIn); openIn = null; continue; }
      addHours(openIn.punch_date, Math.max(0, (round(p.punched_at) - round(openIn.punched_at)) / 3600000));
      openIn = null;
    }
  }
  if (openIn) openAt(openIn);
  // Companies can pay part of a break rather than all-or-nothing; the paid portion of each
  // break -- capped at breakCapMinutes, never more than the break actually taken -- is added
  // back on top, same rule as buildEmailHtml.
  if (breakCapMs > 0) {
    for (let bi = 0; bi < list.length - 1; bi++) {
      const a = list[bi], b = list[bi + 1];
      if (a.type === 'OUT' && a.is_break && b.type === 'IN' && b.is_break) {
        addHours(a.punch_date, Math.min(round(b.punched_at) - round(a.punched_at), breakCapMs) / 3600000);
      }
    }
  }
  for (const date of Object.keys(dayHoursMap)) if (dayHoursMap[date] > 0) days++;
  for (const run of fx.runs) {
    if (!inPeriod(run.date)) continue;
    if (run.open) { openPunches++; openDates.add(run.date); continue; }
    if (!(dayHoursMap[run.date] > 0)) days++;
    dayHoursMap[run.date] = (dayHoursMap[run.date] || 0) + run.paidHours;
  }

  // Which week a date belongs to, honouring the company's week-start setting -- the same rule
  // the dashboard and calcOT use, so "this week" means one thing across the product.
  const weekKey = (dateStr) => {
    const d = new Date(dateStr + 'T00:00:00Z');
    const dow = d.getUTCDay();
    d.setUTCDate(d.getUTCDate() - (weekStartsSunday ? dow : (dow + 6) % 7));
    return d.toISOString().slice(0, 10);
  };
  let regular = 0, overtime = 0, weeklyReg = 0, curWeek = null;
  for (const date of Object.keys(dayHoursMap).sort()) {
    const wk = weekKey(date);
    if (wk !== curWeek) { curWeek = wk; weeklyReg = 0; }
    const dayHours = dayHoursMap[date];
    const dailyOT = dayHours > dailyCap ? dayHours - dailyCap : 0;
    let reg = dayHours - dailyOT, ot = dailyOT;
    if (weeklyReg + reg > weeklyCap) {
      const over = weeklyReg + reg - weeklyCap;
      ot += over; reg -= over;
    }
    weeklyReg += Math.max(0, reg);
    regular += Math.max(0, reg);
    overtime += Math.max(0, ot);
  }
  if (!trackOvertime) { regular += overtime; overtime = 0; }
  // dayHours / openDates: the same figures per day, for the QuickBooks hours (one entry per employee per day; a day
  // with an unclosed punch is held back). Nothing else reads them.
  return { regular, overtime, total: regular + overtime, openPunches, days, dayHours: { ...dayHoursMap }, openDates: [...openDates].sort() };
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Spreadsheet formula injection: an employee name, code or site name that begins with = + - @ (or a tab / CR)
// runs as a formula when the bookkeeper opens the CSV in Excel or Google Sheets. Text cells get a leading '
// (the usual fix); plain numbers ("8.00", "-1.50") are not text and are left as they are.
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?(\d+([.,]\d+)?|[.,]\d+)$/;
function csvText(v) {
  const s = String(v ?? '');
  return FORMULA_START.test(s) && !PLAIN_NUMBER.test(s) ? "'" + s : s;
}

function buildPayrollCsv(rows, periodStart, periodEnd) {
  // Status is the LAST column so the earlier columns keep their positions for existing imports.
  const head = ['Employee', 'Employee code', 'Site', 'Days worked', 'Regular hours', 'Overtime hours', 'Total hours', 'Period start', 'Period end', 'Status'];
  const body = rows.map((r) => [
    csvText(r.name), csvText(r.code || ''), csvText(r.site || ''), r.days,
    r.regular.toFixed(2), r.overtime.toFixed(2), r.total.toFixed(2),
    periodStart, periodEnd, r.inactive ? 'Inactive' : 'Active'
  ].map(csvEscape).join(','));
  return [head.join(','), ...body].join('\r\n');
}

function buildPayrollSummaryHtml(params) {
  const { companyName, scopeLabel, periodStart, periodEnd, freqLabel, rows, trackOvertime } = params;
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  const warn = rows.filter((r) => r.openPunches > 0);
  const fmt = (h) => formatHours(h);

  const otHead = trackOvertime ? '<th style="padding:9px 12px;text-align:right;font-size:12px;color:#64748b;font-weight:600">Overtime</th>' : '';
  const rowsHtml = rows.map((r, i) => `
    <tr style="background:${i % 2 ? '#f8fafc' : '#ffffff'}">
      <td style="padding:9px 12px;font-size:13px;color:#0f172a">${esc(r.name)}${r.code ? ` <span style="color:#94a3b8">${esc(r.code)}</span>` : ''}${r.inactive ? ' <span style="color:#b45309">(inactive)</span>' : ''}</td>
      <td style="padding:9px 12px;font-size:13px;color:#64748b">${r.site ? esc(r.site) : '—'}</td>
      <td style="padding:9px 12px;font-size:13px;color:#64748b;text-align:right">${r.days}</td>
      <td style="padding:9px 12px;font-size:13px;color:#0f172a;text-align:right;font-variant-numeric:tabular-nums">${fmt(r.regular)}</td>
      ${trackOvertime ? `<td style="padding:9px 12px;font-size:13px;text-align:right;color:${r.overtime > 0 ? '#b45309' : '#94a3b8'};font-variant-numeric:tabular-nums">${r.overtime > 0 ? fmt(r.overtime) : '—'}</td>` : ''}
      <td style="padding:9px 12px;font-size:13px;font-weight:700;color:#0f172a;text-align:right;font-variant-numeric:tabular-nums">${fmt(r.total)}</td>
    </tr>`).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 14px"><tr><td align="center">
<table width="680" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 4px 22px rgba(15,23,42,.08)">
  <tr><td style="padding:20px 26px;border-bottom:1px solid #e2e8f0">
    <div style="font-size:18px;font-weight:700;color:#4f8ef7"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</div>
  </td></tr>
  <tr><td style="padding:24px 26px 8px">
    <h1 style="margin:0 0 6px;font-size:20px;color:#0f172a">${freqLabel} payroll summary</h1>
    <p style="margin:0 0 4px;font-size:14px;color:#475569">${esc(companyName)}${scopeLabel ? ` · ${esc(scopeLabel)}` : ''}</p>
    <p style="margin:0 0 18px;font-size:14px;color:#475569">Period <strong style="color:#0f172a">${periodStart}</strong> to <strong style="color:#0f172a">${periodEnd}</strong> (now closed)</p>
  </td></tr>
  <tr><td style="padding:0 26px">
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:10px;border-collapse:separate;border-spacing:0;overflow:hidden">
      <thead><tr style="background:#f1f5f9">
        <th style="padding:9px 12px;text-align:left;font-size:12px;color:#64748b;font-weight:600">Employee</th>
        <th style="padding:9px 12px;text-align:left;font-size:12px;color:#64748b;font-weight:600">Site</th>
        <th style="padding:9px 12px;text-align:right;font-size:12px;color:#64748b;font-weight:600">Days</th>
        <th style="padding:9px 12px;text-align:right;font-size:12px;color:#64748b;font-weight:600">Regular</th>
        ${otHead}
        <th style="padding:9px 12px;text-align:right;font-size:12px;color:#64748b;font-weight:600">Total</th>
      </tr></thead>
      <tbody>${rowsHtml || `<tr><td colspan="6" style="padding:22px;text-align:center;font-size:13px;color:#94a3b8">No hours recorded in this period.</td></tr>`}</tbody>
      ${rows.length ? `<tfoot><tr style="background:#f8fafc;border-top:2px solid #e2e8f0">
        <td style="padding:11px 12px;font-size:13px;font-weight:700;color:#0f172a" colspan="2">${rows.length} employee${rows.length === 1 ? '' : 's'}</td>
        <td style="padding:11px 12px;font-size:13px;font-weight:700;color:#0f172a;text-align:right">${sum('days')}</td>
        <td style="padding:11px 12px;font-size:13px;font-weight:700;color:#0f172a;text-align:right;font-variant-numeric:tabular-nums">${fmt(sum('regular'))}</td>
        ${trackOvertime ? `<td style="padding:11px 12px;font-size:13px;font-weight:700;color:#b45309;text-align:right;font-variant-numeric:tabular-nums">${fmt(sum('overtime'))}</td>` : ''}
        <td style="padding:11px 12px;font-size:14px;font-weight:700;color:#0f172a;text-align:right;font-variant-numeric:tabular-nums">${fmt(sum('total'))}</td>
      </tr></tfoot>` : ''}
    </table>
  </td></tr>
  ${warn.length ? `<tr><td style="padding:16px 26px 0">
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px 14px;font-size:13px;color:#92400e;line-height:1.6">
      <strong>Check before you run payroll.</strong> ${warn.length} employee${warn.length === 1 ? '' : 's'} had a clock-in with no matching clock-out
      (${warn.map((w) => esc(w.name)).join(', ')}). Those shifts are not counted above until an admin corrects them in PunchClock.
    </div></td></tr>` : ''}
  <tr><td style="padding:18px 26px 26px">
    <p style="margin:0;font-size:12.5px;color:#64748b;line-height:1.65">
      The attached CSV has the same figures, ready to import or copy into payroll.
      Hours are paired clock-in to clock-out${params.roundMin ? `, rounded to the nearest ${params.roundMin} minutes` : ''}${trackOvertime ? `, with anything past ${params.dailyCap || 8}h in a day or ${params.weeklyCap || 40}h in a week counted as overtime` : ''}${params.breakCapMinutes ? `, with up to ${params.breakCapMinutes} minutes of each break counted as paid time` : ''}.
    </p>
  </td></tr>
  <tr><td style="padding:14px 26px;border-top:1px solid #e2e8f0;background:#f8fafc">
    <p style="margin:0;font-size:11.5px;color:#94a3b8;line-height:1.6">
      You receive this because an administrator at ${esc(companyName)} added you as a payroll report recipient in PunchClock Crew.
      Ask them to remove you if you'd rather not get it.
    </p>
  </td></tr>
</table></td></tr></table></body></html>`;
}

// One employee's punches for the period, ascending, in pages: PostgREST returns at most 1000 rows per
// request, and a driver paid per run can pass that in a month. A short page ends the loop.
async function allPunches(cols, empId, startStr, endStr) {
  const PAGE = 1000, out = [];
  for (let from = 0; from < 100000; from += PAGE) {
    const { data, error } = await supabase.from('punches').select(cols).eq('emp_id', empId)
      .gte('punch_date', startStr).lte('punch_date', endStr)
      .order('punched_at', { ascending: true }).order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return { data: null, error };
    out.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return { data: out, error: null };
}

// Build the rows once per scope, then mail them to everyone in that scope.
// Every employee, deactivated ones included: someone deactivated on their last day still has hours to be
// paid. Like everyone else, they only appear when they have hours or an open punch in the period, and are
// marked inactive. Read in pages, ordered: PostgREST stops silently at 1000 rows.
async function buildSummaryRows(company, siteId, startStr, endStr) {
  const emps = [];
  for (let from = 0; from < 100000; from += 1000) {
    let q = supabase.from('employees').select('id,name,emp_code,site_id,active,fixed_paid_minutes,fixed_paid_from').eq('company_id', company.id);
    if (siteId) q = q.eq('site_id', siteId);
    const { data: page, error } = await q.order('id', { ascending: true }).range(from, from + 999);
    if (error) throw error;
    emps.push(...(page || []));
    if (!page || page.length < 1000) break;
  }
  // Deactivated people are added up only when they have a punch dated in the period: one cheap lookup per
  // hundred of them, instead of a full punch read for everyone ever deactivated (years of turnover would
  // slow the shared hourly run). Looked up by employee id, not by the punch's company column.
  const active = emps.filter((e) => e.active === true);
  const inactive = emps.filter((e) => e.active !== true);
  const punchedInPeriod = new Set();
  for (let i = 0; i < inactive.length; i += 100) {
    const ids = inactive.slice(i, i + 100).map((e) => e.id);
    for (let from = 0; from < 100000; from += 1000) {
      const { data: page, error } = await supabase.from('punches').select('emp_id').in('emp_id', ids)
        .gte('punch_date', startStr).lte('punch_date', endStr)
        .order('id', { ascending: true }).range(from, from + 999);
      if (error) throw error;
      for (const p of page || []) punchedInPeriod.add(p.emp_id);
      if (!page || page.length < 1000) break;
    }
  }

  const { data: sites } = await supabase.from('sites').select('id,name').eq('company_id', company.id);
  const siteName = (id) => (sites || []).find((s) => s.id === id)?.name || null;

  const rows = [];
  for (const e of [...active, ...inactive.filter((x) => punchedInPeriod.has(x.id))]) {
    const { data: punches, error: pErr } = await allPunches('type,punch_date,punched_at,is_break,is_switch', e.id, startStr, dayAfter(endStr));
    if (pErr) throw pErr;
    const tot = totalsForPunches(punches || [], {
      roundMin: company.punch_rounding || 0,
      dailyCap: company.ot_daily_hours || 8,
      weeklyCap: company.ot_weekly_hours || 40,
      weekStartsSunday: company.week_start === 'sunday',
      breakCapMinutes: paidBreakMinutes(company),
      fixedRule: fixedRuleOf(e),
      forgotOutHours: company.forgot_out_hours || 14,
      periodEnd: endStr,
      // Only an explicit "on" splits overtime; off or never set means every hour is regular.
      trackOvertime: company.track_overtime === true,
    });
    // Someone with no punches at all in the period is noise on a payroll sheet; someone with an
    // unclosed punch still needs to be seen, so they stay in.
    if (tot.total === 0 && tot.openPunches === 0) continue;
    rows.push({ name: e.name, code: e.emp_code, site: siteName(e.site_id), inactive: e.active !== true, ...tot });
  }
  rows.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
  return rows;
}

// ── Delivery records (audit A1, A4, A6) ──────────────────────────────────────────────────────────────────────────
// One report_deliveries row per person per period: claimed BEFORE sending (the unique key makes an overlapping run
// skip it), then marked sent, failed (a later hourly run tries again) or gave_up (refused address, or out of tries).
// The company's "last sent" marker moves only once every person is settled. Ids and short codes only in the table.
const MAX_ATTEMPTS = 6;
const STALE_CLAIM_MS = 15 * 60000;   // a claim older than this was left by a run that died
// How long a failed email waits before the next try, by attempts so far: the next hourly run, then 3 h, 8 h, 12 h,
// 20 h. Six tries span about 44 h, inside the 72 h window, so a provider outage of a day is still covered.
const RETRY_AFTER_MS = [0, 45 * 60000, 3 * 3600000, 8 * 3600000, 12 * 3600000, 20 * 3600000];
const DELIVERY_KEY = 'company_id,kind,target_id,period_end';

// { state: 'mine', id, attempts } = send it now; 'settled' = already sent or given up; 'busy' = another run has it,
// or it failed less than STALE_CLAIM_MS ago. Throws on a database error (the caller counts the person as pending).
async function claimDelivery(companyId, kind, targetId, startStr, endStr) {
  const nowIso = new Date().toISOString();
  const { data: ins, error: iErr } = await supabase.from('report_deliveries')
    .upsert({ company_id: companyId, kind, target_id: targetId, period_start: startStr, period_end: endStr, status: 'claimed', attempts: 1, claimed_at: nowIso },
      { onConflict: DELIVERY_KEY, ignoreDuplicates: true })
    .select('id,attempts');
  if (iErr) throw iErr;
  if (ins && ins.length) return { state: 'mine', id: ins[0].id, attempts: 1 };
  const { data: cur, error: rErr } = await supabase.from('report_deliveries').select('id,status,attempts,claimed_at')
    .eq('company_id', companyId).eq('kind', kind).eq('target_id', targetId).eq('period_end', endStr).maybeSingle();
  if (rErr) throw rErr;
  if (!cur) return { state: 'busy' };
  if (cur.status === 'sent' || cur.status === 'gave_up') return { state: 'settled', status: cur.status };
  const waitMs = cur.status === 'failed' ? Math.max(STALE_CLAIM_MS, RETRY_AFTER_MS[cur.attempts] ?? RETRY_AFTER_MS[RETRY_AFTER_MS.length - 1]) : STALE_CLAIM_MS;
  if (Date.now() - Date.parse(cur.claimed_at) < waitMs) return { state: 'busy' };
  if (cur.attempts >= MAX_ATTEMPTS) {
    // Out of tries (its last run died mid-send, or it failed for the last time without being marked): give up.
    const { data: gu } = await supabase.from('report_deliveries').update({ status: 'gave_up', last_error: 'no_attempts_left' })
      .eq('id', cur.id).eq('attempts', cur.attempts).in('status', ['claimed', 'failed']).select('id');
    return gu && gu.length ? { state: 'gave_up_now', id: cur.id, code: 'no_attempts_left' } : { state: 'busy' };
  }
  // Take it back only if nobody else did in between (same attempts count, still open).
  const next = cur.attempts + 1;
  const { data: got, error: uErr } = await supabase.from('report_deliveries').update({ status: 'claimed', attempts: next, claimed_at: nowIso })
    .eq('id', cur.id).eq('attempts', cur.attempts).in('status', ['claimed', 'failed']).select('id,attempts');
  if (uErr) throw uErr;
  return got && got.length ? { state: 'mine', id: cur.id, attempts: next } : { state: 'busy' };
}

// Records the outcome of a claimed send; returns the row's new status. Only while this run still holds the claim.
async function settleDelivery(claim, providerId, err) {
  const patch = err
    ? { status: (err.permanent || claim.attempts >= MAX_ATTEMPTS) ? 'gave_up' : 'failed', last_error: String(err.code || 'error').slice(0, 40) }
    : { status: 'sent', provider_id: providerId || null, sent_at: new Date().toISOString(), last_error: null };
  const { error } = await supabase.from('report_deliveries').update(patch).eq('id', claim.id).eq('attempts', claim.attempts).eq('status', 'claimed');
  if (error) console.error('period summary delivery mark failed', claim.id, logSafe(error));
  return patch.status;
}

// One delivery-tracked send. track: { pending, sent, failed, gaveUp: [{ kind, code }] } for the company's run.
async function deliverOne(company, kind, targetId, startStr, endStr, track, send) {
  let claim;
  try {
    claim = await claimDelivery(company.id, kind, targetId, startStr, endStr);
  } catch (e) {
    track.pending++;
    track.errors.push(`${kind}: claim failed`);
    console.error('period summary claim failed', company.id, kind, logSafe(e, true));
    return;
  }
  if (claim.state === 'settled') return;
  if (claim.state === 'busy') { track.pending++; return; }
  if (claim.state === 'gave_up_now') { track.gaveUp.push({ kind, code: claim.code }); return; }
  let providerId = '', err = null;
  try {
    // Same key on every attempt for this person and period: Resend sends it at most once.
    providerId = await send(`pps/${company.id}/${kind}/${targetId}/${endStr}`);
  } catch (e) {
    err = e instanceof SendError ? e : new SendError('build', false);
    console.error(`period summary ${kind} send failed`, company.id, targetId, logSafe(e, !(e instanceof SendError)));
  }
  const status = await settleDelivery(claim, providerId, err);
  if (status === 'sent') track.sent++;
  else if (status === 'gave_up') { track.gaveUp.push({ kind, code: err?.code || 'error' }); track.errors.push(`${kind} ${targetId}: gave up`); }
  else { track.pending++; track.errors.push(`${kind} ${targetId}: send failed`); }
}

// The payroll email for one scope (whole company, or one site). Throws when the figures cannot be read.
async function payrollEmailFor(company, siteId, sites, startStr, endStr, test = false) {
  const freqLabel = { weekly: 'Weekly', biweekly: 'Bi-weekly', monthly: 'Monthly' }[company.payroll_frequency || 'biweekly'] || 'Period';
  const scopeLabel = siteId ? ((sites || []).find((s) => s.id === siteId)?.name || null) : null;
  const rows = await buildSummaryRows(company, siteId, startStr, endStr);
  let html = buildPayrollSummaryHtml({
    companyName: company.name, scopeLabel, periodStart: startStr, periodEnd: endStr,
    freqLabel, rows, trackOvertime: company.track_overtime === true, roundMin: company.punch_rounding || 0,
    dailyCap: company.ot_daily_hours || 8, weeklyCap: company.ot_weekly_hours || 40,
    breakCapMinutes: paidBreakMinutes(company)
  });
  if (test) {
    html = html.replace(/(<body[^>]*>)/, '$1<div style="background:#fef3c7;color:#92400e;padding:12px 16px;font:600 14px \'Segoe UI\',Arial,sans-serif;text-align:center">TEST — sent from “Send a test” to check this address. The real report goes out on its usual schedule. / ESSAI — envoyé avec « Envoyer un essai » pour vérifier cette adresse.</div>');
  }
  const csv = buildPayrollCsv(rows, startStr, endStr);
  const attachments = [{
    filename: `payroll-hours-${startStr}-to-${endStr}.csv`,
    content: btoa(unescape(encodeURIComponent(csv)))
  }];
  const subject = oneLine(`${test ? '[TEST] ' : ''}${freqLabel} payroll summary — ${company.name}${scopeLabel ? ` (${scopeLabel})` : ''} · ${startStr} to ${endStr}`);
  return { subject, html, attachments };
}

// Scheduled run: every active payroll recipient of the company, delivery-tracked.
async function sendPayrollSummaries(company, startStr, endStr, track) {
  const { data: recips, error } = await supabase.from('report_recipients')
    .select('id,email,site_id,label').eq('company_id', company.id).eq('active', true).order('id', { ascending: true });
  if (error) throw error;
  if (!recips || !recips.length) return;
  const { data: sites } = await supabase.from('sites').select('id,name').eq('company_id', company.id);
  // One set of figures per distinct scope, built only when someone on it still needs the email.
  const scopes = [...new Set(recips.map((r) => r.site_id || ''))];
  for (const scope of scopes) {
    let built = null, buildFailed = false;
    const getEmail = async () => {
      if (buildFailed) throw new SendError('build', false);
      if (!built) {
        try { built = await payrollEmailFor(company, scope || null, sites, startStr, endStr); }
        catch (e) { buildFailed = true; console.error('period summary rows failed', company.id, scope || 'all', logSafe(e)); throw new SendError('build', false); }
      }
      return built;
    };
    for (const r of recips.filter((x) => (x.site_id || '') === scope)) {
      await deliverOne(company, 'payroll', r.id, startStr, endStr, track, async (key) => {
        const m = await getEmail();
        return await sendEmail(r.email, m.subject, m.html, m.attachments, key);
      });
    }
  }
}

// "Send a test": one recipient (or, for a page that sends no id, all of them), marked [TEST], not recorded.
async function sendTestSummaries(company, startStr, endStr, recipientId, result) {
  let q = supabase.from('report_recipients').select('id,email,site_id,label').eq('company_id', company.id).eq('active', true);
  if (recipientId) q = q.eq('id', recipientId);
  const { data: recips, error } = await q.order('id', { ascending: true });
  if (error) throw error;
  if (recipientId && (!recips || !recips.length)) throw new Error('Recipient not found');
  const { data: sites } = await supabase.from('sites').select('id,name').eq('company_id', company.id);
  for (const scope of [...new Set((recips || []).map((r) => r.site_id || ''))]) {
    let m;
    try { m = await payrollEmailFor(company, scope || null, sites, startStr, endStr, true); }
    catch (e) { result.errors.push('summary rows: read failed'); console.error('period summary rows failed', company.id, scope || 'all', logSafe(e)); continue; }
    for (const r of (recips || []).filter((x) => (x.site_id || '') === scope)) {
      try { await sendEmail(r.email, m.subject, m.html, m.attachments); result.recipientsSent++; }
      catch (e) { result.errors.push('recipient: send failed'); console.error('period summary recipient failed', company.id, logSafe(e)); }
    }
  }
}

// One short note to the team inbox when a payroll report could not be delivered after every try (his decision,
// 2026-12-21). Company id, period, count and error codes only: no address, no name.
async function alertLostPayroll(companyId, startStr, endStr, lost) {
  const inbox = (Deno.env.get('TEAM_INBOX') ?? '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inbox)) { console.error('period summary lost report, TEAM_INBOX not set', companyId); return; }
  const codes = [...new Set(lost.map((x) => x.code))].join(', ');
  const html = `<p>A payroll report could not be delivered after every try.</p>
<p>Company: ${esc(companyId)}<br>Period: ${esc(startStr)} to ${esc(endStr)}<br>Recipients not reached: ${lost.length}<br>Errors: ${esc(codes)}</p>
<p>Details: table report_deliveries (company_id, period_end). A refused address (resend_422) needs the owner to fix it in Reports &gt; Payroll recipients.</p>`;
  try { await sendEmail(inbox, `PunchClock: payroll report not delivered (${startStr} to ${endStr})`, html, null); }
  catch (e) { console.error('period summary lost-report alert failed', companyId, logSafe(e)); }
}

async function sendToEmployee(emp, startStr, endStr, frequency, companyName, roundMin, breakCapMinutes, forgotOutHours, idempotencyKey = '') {
  const { data: punches, error: pErr } = await allPunches('type,punch_date,punch_time,punched_at,site_name,is_break,is_switch', emp.id, startStr, dayAfter(endStr));
  if (pErr) throw pErr;
  let siteName = null;
  if (emp.site_id) {
    const { data: site } = await supabase.from('sites').select('name').eq('id', emp.site_id).single();
    siteName = site?.name || null;
  }
  const freqLabel = {
    weekly: 'Weekly',
    biweekly: 'Bi-Weekly',
    monthly: 'Monthly'
  };
  const subject = oneLine(`${freqLabel[frequency] || 'Period'} Hours Summary — ${companyName} (${startStr} → ${endStr})`);
  const html = buildEmailHtml({
    empName: emp.name,
    companyName,
    siteName,
    periodStart: startStr,
    periodEnd: endStr,
    frequency,
    punches: punches || [],
    punchRounding: roundMin || 0,
    breakCapMinutes: breakCapMinutes || 0,
    fixedRule: fixedRuleOf(emp),
    forgotOutHours: forgotOutHours || 14
  });
  return await sendEmail(emp.email, subject, html, null, idempotencyKey);
}
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS'
};
// Automated email reports are a paid feature (the pricing page says so). Free accounts have them during
// the preview window (see public.has_paid_features); after that the report is skipped, not deleted:
// the recipients stay on file and resume the day the account upgrades.
async function reportsEntitled(companyId) {
  const { data, error } = await supabase.rpc('company_has_paid_features', { p_company: companyId });
  if (error) { console.error('entitlement check failed, sending anyway', error.message); return true; }
  return data !== false;
}
Deno.serve(async (req)=>{
  if (req.method === 'OPTIONS') {
    return new Response('ok', {
      headers: corsHeaders
    });
  }
  if (!(await isAuthorised(req))) return unauthorizedResponse(corsHeaders);
  _retrySleepBudgetMs = 20000;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  try {
    if (req.method === 'POST') {
      const body = await req.json().catch(()=>({}));
      if (body && body.action === 'auth_probe') {
        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      // QuickBooks hours (the qbo function, service key only, see isAuthorised above): paid hours per employee per day
      // for one company and period, from totalsForPunches, the same rule as the payroll summary. Nothing is sent from
      // here. Returns ids and numbers only. track_overtime uses the payroll email's rule (=== true, so NULL counts as off).
      if (body && body.action === 'day_totals') {
        const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const D = /^\d{4}-\d{2}-\d{2}$/;
        if (typeof body.company_id !== 'string' || !UUID.test(body.company_id)) throw new Error('Invalid company');
        if (typeof body.start_date !== 'string' || !D.test(body.start_date) || typeof body.end_date !== 'string' || !D.test(body.end_date) || body.start_date > body.end_date) throw new Error('Invalid dates');
        const { data: co, error: cErr } = await supabase.from('companies').select('*').eq('id', body.company_id).single();
        if (cErr || !co) throw new Error('Company not found');
        // Every employee, in pages: a silent 1000-row cap would make missing people's sent days look deleted.
        const emps = [];
        for (let from = 0; from < 100000; from += 1000) {
          const { data: page, error: eErr } = await supabase.from('employees').select('id,fixed_paid_minutes,fixed_paid_from')
            .eq('company_id', co.id).order('id', { ascending: true }).range(from, from + 999);
          if (eErr) throw eErr;
          emps.push(...(page || []));
          if (!page || page.length < 1000) break;
        }
        const employees = [];
        for (const e of emps || []) {
          const { data: punches, error: pErr } = await allPunches('type,punch_date,punched_at,is_break,is_switch', e.id, body.start_date, dayAfter(body.end_date));
          if (pErr) throw pErr;
          const tot = totalsForPunches(punches || [], {
            roundMin: co.punch_rounding || 0,
            dailyCap: co.ot_daily_hours || 8,
            weeklyCap: co.ot_weekly_hours || 40,
            weekStartsSunday: co.week_start === 'sunday',
            breakCapMinutes: paidBreakMinutes(co),
            fixedRule: fixedRuleOf(e),
            forgotOutHours: co.forgot_out_hours || 14,
            periodEnd: body.end_date,
          });
          const days = {};
          for (const [d, h] of Object.entries(tot.dayHours)) if (d >= body.start_date && d <= body.end_date && h > 0) days[d] = h;
          const open = tot.openDates.filter((d) => d >= body.start_date && d <= body.end_date);
          if (Object.keys(days).length || open.length) employees.push({ emp_id: e.id, days, open_dates: open, overtime: tot.overtime });
        }
        return new Response(JSON.stringify({ ok: true, track_overtime: co.track_overtime === true, employees }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      // "Send a test now" from the recipients panel: same email the cron would send, for the
      // period the admin picked, so a typo'd address gets caught before payroll day. Runs as if
      // today with no delay — a test should show the most recently closed period regardless of
      // the company's configured delay/hour, so a typo is caught immediately rather than waiting.
      const okDate = (d: unknown) => d === undefined || d === null || d === '' || (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
      if (!okDate(body.start_date) || !okDate(body.end_date)) throw new Error('Invalid dates');
      if (body.test_recipients && body.company_id) {
        const { data: co, error: cErr } = await supabase.from('companies').select('*').eq('id', body.company_id).single();
        if (cErr || !co) throw new Error('Company not found');
        if (!(await reportsEntitled(co.id))) throw new Error('Automated email reports are part of the paid plans');
        // The last closed period in the company's own zone (not the server's UTC date), same rule as the scheduled run.
        const last = lastClosedPeriod(co, Date.now(), companyZone(co));
        const endStr = body.end_date || last?.endStr || toDateStr(addDays(today, -1));
        const startStr = body.start_date || last?.startStr || endStr;
        // One recipient: the one whose Test button was clicked (secure-db checked it belongs to this company).
        // A page that sends no id (an older cached copy) still tests every recipient, marked [TEST].
        const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (body.recipient_id !== undefined && body.recipient_id !== null && (typeof body.recipient_id !== 'string' || !UUID.test(body.recipient_id))) throw new Error('Invalid recipient');
        const result = { company: co.id, sent: 0, skipped: 0, errors: [], recipientsSent: 0 };
        await sendTestSummaries(co, startStr, endStr, body.recipient_id || null, result);
        return new Response(JSON.stringify({
          success: result.errors.length === 0,
          test: true,
          period: { start: startStr, end: endStr },
          ...result
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }
      if (body.manual && body.emp_id) {
        const { data: emp, error: empErr } = await supabase.from('employees').select('*').eq('id', body.emp_id).single();
        if (empErr || !emp) throw new Error('Employee not found');
        if (!emp.email) throw new Error('Employee has no email address');
        if (!(await reportsEntitled(emp.company_id))) throw new Error('Automated email reports are part of the paid plans');
        const { data: co } = await supabase.from('companies').select('*').eq('id', emp.company_id).single();
        await sendToEmployee(emp, body.start_date, body.end_date, co?.payroll_frequency || 'biweekly', co?.name || 'Your Company', co?.punch_rounding || 0, paidBreakMinutes(co), co?.forgot_out_hours);
        return new Response(JSON.stringify({
          success: true,
          manual_sent: true,
          to: emp.email
        }), {
          headers: {
            ...corsHeaders,
            'Content-Type': 'application/json'
          }
        });
      }
    }
    const nowMs = Date.now();
    const results = [];
    // Named columns, ordered and paged: an unordered read stops silently at 1000 rows (audit A8).
    const COLS = 'id,name,digest_timezone,payroll_report_delay_days,payroll_report_hour,payroll_frequency,week_start,payroll_anchor_date,'
      + 'payroll_report_last_sent_end,punch_rounding,ot_daily_hours,ot_weekly_hours,track_overtime,track_lunch_breaks,lunch_break_paid_minutes,forgot_out_hours';
    const companies = [];
    for (let from = 0; from < 1000000; from += 1000) {
      const { data: page, error: coErr } = await supabase.from('companies').select(COLS).order('id', { ascending: true }).range(from, from + 999);
      if (coErr) throw coErr;
      companies.push(...(page || []));
      if (!page || page.length < 1000) break;
    }
    for (const company of companies){
      const companyResult = {
        company: company.id,
        sent: 0,
        skipped: 0,
        errors: []
      };
      // One company's problem (an invalid time zone an owner saved, a failed read) is recorded for that
      // company only; the loop goes on, so every company after it still gets its reports this hour.
      try {
        const tz = companyZone(company);
        // Due = the send time (boundary day + delay, at the report hour, company zone) has passed, within the
        // catch-up window. A period at or before the marker is done: never sent again.
        const due = duePeriod(company, nowMs, tz);
        const marker = company.payroll_report_last_sent_end;
        if (!due || (marker && marker >= due.endStr)) {
          companyResult.skipped++;
          results.push(companyResult);
          continue;
        }
        if (!(await reportsEntitled(company.id))) {
          companyResult.skipped++;
          results.push(companyResult);
          continue;
        }
        const { startStr, endStr } = due;
        companyResult.period = { start: startStr, end: endStr };
        const track = { pending: 0, sent: 0, gaveUp: [], errors: companyResult.errors };

        const employees = [];
        let empErr = null;
        for (let from = 0; from < 100000; from += 1000) {
          const { data: page, error } = await supabase.from('employees').select('id,name,email,site_id,fixed_paid_minutes,fixed_paid_from')
            .eq('company_id', company.id).eq('active', true).eq('send_report', true).not('email', 'is', null).order('id', { ascending: true }).range(from, from + 999);
          if (error) { empErr = error; break; }
          employees.push(...(page || []));
          if (!page || page.length < 1000) break;
        }
        // A failed read must not also skip the payroll summary below; the period stays open for the next run.
        if (empErr) {
          track.pending++;
          companyResult.errors.push('employees: read failed');
          console.error('period summary employees read failed', company.id, logSafe(empErr));
        }
        for (const emp of (empErr ? [] : employees || [])){
          if (!emp.email) {
            companyResult.skipped++;
            continue;
          }
          await deliverOne(company, 'employee', emp.id, startStr, endStr, track, async (key) => {
            return await sendToEmployee(emp, startStr, endStr, company.payroll_frequency || 'biweekly', company.name, company.punch_rounding || 0, paidBreakMinutes(company), company.forgot_out_hours, key);
          });
        }
        // Whoever runs payroll gets the consolidated version. In its own try so a failure here can't stop
        // employees getting their own summaries.
        try {
          await sendPayrollSummaries(company, startStr, endStr, track);
        } catch (e) {
          track.pending++;
          companyResult.errors.push('payroll recipients: read failed');
          console.error('period summary recipients failed', company.id, logSafe(e));
        }
        companyResult.sent = track.sent;
        companyResult.pending = track.pending;
        const lostPayroll = track.gaveUp.filter((x) => x.kind === 'payroll');
        if (lostPayroll.length) await alertLostPayroll(company.id, startStr, endStr, lostPayroll);
        // Everyone is settled (sent or given up): the period is done. Only ever moves the marker forward, so two
        // runs can never move it back.
        if (track.pending === 0) {
          const { error: mErr } = await supabase.from('companies').update({ payroll_report_last_sent_end: endStr }).eq('id', company.id)
            .or(`payroll_report_last_sent_end.is.null,payroll_report_last_sent_end.lt.${endStr}`);
          if (mErr) { companyResult.errors.push('marker: write failed'); console.error('period summary marker failed', company.id, logSafe(mErr)); }
        }
        results.push(companyResult);
      } catch (e) {
        companyResult.errors.push('company failed');
        console.error('period summary company failed', company.id, logSafe(e, true));
        results.push(companyResult);
      }
    }
    // success only when nothing failed anywhere (audit A5); still 200, the cron does not read it.
    return new Response(JSON.stringify({
      success: results.every((r) => !r.errors.length),
      date: toDateStr(today),
      results
    }, null, 2), {
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  } catch (e) {
    return new Response(JSON.stringify({
      success: false,
      error: e.message
    }), {
      status: 500,
      headers: {
        ...corsHeaders,
        'Content-Type': 'application/json'
      }
    });
  }
});
