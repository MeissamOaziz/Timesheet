// Fixed paid time per shift (employees.fixed_paid_minutes from fixed_paid_from): every place that adds up hours
// must agree, because the number decides what a person is paid. The places:
//   index.html     Reports (generateReport, also the exports), Activity "by shift" (buildActShifts)
//   employee.html  My hours (loadPeriodData)
//   send-period-summary  payroll summary + CSV (totalsForPunches) and the employee hours email (buildEmailHtml)
//   punch-alerts   daily overtime alert
// Checks:
//   1. the rule itself (fixedPaidRuns) is the same text in all four files
//   2. with the rule on, every implementation gives the expected paid total and overtime, on realistic
//      settings (7 h / 35 h, rounding 15, 30 paid break minutes), not the 8/40 default
//   3. for an employee WITHOUT the rule, every implementation gives exactly what the code on origin/main gives
// Nothing leaves this process (pages are served locally, the network is stubbed).
// Usage: node tools/fixed-hours-parity-test.mjs   (prints "N passed, M failed" last)
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';
import os from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(os.tmpdir(), 'fixed-parity-'));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const near = (a, b, tol = 0.01) => typeof a === 'number' && Math.abs(a - b) < tol;
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

// The previous version of each file, for the "no rule = no change" comparison.
let BASE = process.env.FIXED_PARITY_BASE || 'origin/main';
const gitShow = (rel) => {
  try { return execFileSync('git', ['show', `${BASE}:${rel}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 }).replace(/\r\n/g, '\n'); }
  catch { return null; }
};

// A shallow CI checkout may not have the base: then the "= origin/main" comparisons are skipped, not failed.
const HAVE_BASE = !!gitShow('index.html');
if (!HAVE_BASE) console.log(`  (base ${BASE} not available: the comparisons with the previous code are skipped)`);

// ── 1. one rule, four copies ──────────────────────────────────────────────────────────────────────
console.log('\n── the rule is the same text everywhere');
const FILES = ['index.html', 'employee.html', 'supabase/functions/send-period-summary/index.ts', 'supabase/functions/punch-alerts/index.ts'];
const block = (src) => { const a = src.indexOf('/* FIXED-PAID-RUNS:BEGIN'), b = src.indexOf('/* FIXED-PAID-RUNS:END */'); return a < 0 || b < 0 ? null : src.slice(a, b); };
const blocks = FILES.map((f) => block(read(f)));
FILES.forEach((f, i) => ok(`${f} carries the rule`, !!blocks[i]));
ok('all four copies are identical', blocks.every((b) => b && b === blocks[0]));

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA'); };
const P = (id, type, date, time, extra = {}) => ({ id, emp_id: 'e1', emp_name: 'Driver One', type, punch_date: date, punch_time: time,
  punched_at: new Date(`${date}T${time}`).toISOString(), company_id: 'co1', site_id: 's1', is_break: false, is_switch: false, is_manual: false, ...extra });
function scenario(base) {
  const d = (k) => addDays(base, k);
  return [
    P('0a', 'IN', d(-3), '08:07:00'), P('0b', 'OUT', d(-3), '16:08:00'),                   // before the rule: normal rules
    P('1', 'IN', d(0), '09:00:00'), P('2', 'OUT', d(0), '09:10:00'),                       // 10 min run
    P('3', 'IN', d(0), '10:00:00'), P('4', 'OUT', d(0), '10:55:00'),                       // 55 min run
    P('5', 'IN', d(0), '11:30:00'), P('6', 'OUT', d(0), '13:30:00'),                       // 2 h run
    P('7', 'IN', d(1), '14:00:00'), P('8', 'OUT', d(1), '14:20:00', { is_break: true }),    // a break inside a run
    P('9', 'IN', d(1), '14:40:00', { is_break: true }), P('10', 'OUT', d(1), '15:00:00'),
    P('11', 'IN', d(1), '16:00:00', { label_id: 'L1' }), P('12', 'OUT', d(1), '16:30:00', { is_switch: true }), // label switch inside
    P('13', 'IN', d(1), '16:30:00', { is_switch: true, label_id: 'L2' }), P('14', 'OUT', d(1), '17:00:00'),
    P('15', 'IN', d(1), '22:30:00'), P('16', 'OUT', d(2), '00:45:00'),                     // across midnight
    P('17', 'IN', d(2), '08:00:00'),                                                       // forgotten clock-out
    P('18', 'IN', d(2), '12:00:00'), P('19', 'OUT', d(2), '12:05:00'),                     // next run is intact
  ];
}
const CO = { id: 'co1', name: 'Test Co', admin_id: '00000000-0000-4000-8000-0000000000a1', punch_rounding: 15, track_overtime: true, ot_daily_hours: 7, ot_weekly_hours: 35,
  week_start: 'monday', track_lunch_breaks: true, lunch_break_paid_minutes: 30, forgot_out_hours: 14, payroll_frequency: 'weekly' };
const BASE_DAY = '2026-12-07';   // a Monday
// Before the rule (Fri): 08:07 -> 08:00, 16:08 -> 16:15 = 8.25 h, 1.25 over the 7 h day.
const CASES = [
  { name: 'rule 60 min', rule: 60, total: 8.25 + 3 + 3 + 1, ot: 1.25, days: { 0: 3, 1: 3, 2: 1 } },
  { name: 'rule 150 min (runs push the day into overtime)', rule: 150, total: 8.25 + 7.5 + 7.5 + 2.5, ot: 1.25 + 0.5 + 0.5, days: { 0: 7.5, 1: 7.5, 2: 2.5 } },
];

// ── 2 + 3. payroll email (send-period-summary): pure functions pulled out of the file ───────────────
function extractFn(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return null;
  let depth = 0, j = src.indexOf('{', src.indexOf(')', i));
  for (let k = j; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}') { depth--; if (!depth) { j = k; break; } } }
  return src.slice(i, j + 1);
}
async function loadSummary(src, tag) {
  if (!src) return null;
  const parts = [block(src) || '', ...['esc', 'oneLine', 'formatTime', 'formatHours', 'suspectPair', 'dayAfter', 'totalsForPunches', 'buildEmailHtml'].map((n) => extractFn(src, n) || '')];
  // The payroll summary's own output (CSV + HTML), with the constants the CSV helpers use.
  const consts = ['FORMULA_START', 'PLAIN_NUMBER'].map((n) => (new RegExp(`^const ${n} = .*$`, 'm').exec(src) || [''])[0]);
  const payroll = ['csvEscape', 'csvText', 'buildPayrollCsv', 'buildPayrollSummaryHtml'].map((n) => extractFn(src, n) || '');
  const hasPayroll = payroll.every(Boolean) && consts.every(Boolean);
  if (hasPayroll) parts.push(...consts, ...payroll);
  const core = block(src) ? 'fixedPaidRuns, fixedRuleOf, ' : '';
  const f = join(scratch, `sps-${tag}.ts`);
  writeFileSync(f, parts.join('\n') + `\nexport { ${core}totalsForPunches, buildEmailHtml, formatHours${hasPayroll ? ', buildPayrollCsv, buildPayrollSummaryHtml' : ''} };\n`);
  return import(pathToFileURL(f).href);
}
const spsNew = await loadSummary(read('supabase/functions/send-period-summary/index.ts'), 'new');
const spsOld = await loadSummary(gitShow('supabase/functions/send-period-summary/index.ts'), 'old');
const emailTotal = (html) => { const m = /font-size:28px;font-weight:700;[^>]*>(\d+)h (\d+)m</.exec(html); return m ? (+m[1]) + (+m[2]) / 60 : 0; };
const totOpts = (rule) => ({ roundMin: CO.punch_rounding, dailyCap: CO.ot_daily_hours, weeklyCap: CO.ot_weekly_hours, weekStartsSunday: false,
  breakCapMinutes: CO.lunch_break_paid_minutes, fixedRule: rule ? { minutes: rule, from: BASE_DAY } : null });
const emailParams = (punches, rule) => ({ empName: 'Driver One', companyName: 'Test Co', siteName: null, periodStart: addDays(BASE_DAY, -3), periodEnd: addDays(BASE_DAY, 6),
  frequency: 'weekly', punches, punchRounding: CO.punch_rounding, breakCapMinutes: CO.lunch_break_paid_minutes, fixedRule: rule ? { minutes: rule, from: BASE_DAY } : null });

console.log('\n── payroll summary and employee email (send-period-summary)');
for (const c of CASES) {
  const t = spsNew.totalsForPunches(scenario(BASE_DAY), totOpts(c.rule));
  ok(`summary, ${c.name}: total ${c.total}`, near(t.total, c.total), String(t.total));
  ok(`summary, ${c.name}: overtime ${c.ot}`, near(t.overtime, c.ot), String(t.overtime));
  ok(`summary, ${c.name}: the forgotten clock-out is reported as open`, t.openPunches === 1, String(t.openPunches));
  const h = spsNew.buildEmailHtml(emailParams(scenario(BASE_DAY), c.rule));
  ok(`employee email, ${c.name}: total ${c.total}`, near(emailTotal(h), c.total, 0.02), String(emailTotal(h)));
  ok(`employee email, ${c.name}: says fixed paid time and the real time`, /Fixed paid time · real 0h 10m/.test(h));
}
{
  // the rule's start date: nothing before it changes
  const t = spsNew.totalsForPunches(scenario(BASE_DAY), { ...totOpts(60), fixedRule: { minutes: 60, from: addDays(BASE_DAY, 2) } });
  // (the shift from 22:30 that ends at 00:45 the next day started before the start date: it stays in)
  const tNone = spsNew.totalsForPunches(scenario(BASE_DAY).filter((p) => p.punch_date < addDays(BASE_DAY, 2) || p.id === '16'), totOpts(0));
  ok('summary: shifts before the start date keep the normal rules', near(t.total, tNone.total + 1), `${t.total} vs ${tNone.total}+1`);
}
if (spsOld) {
  // Without the rule nothing changes, except one fix made on purpose (2026-12-10): a shift that runs past
  // midnight is paired in time order and counted on the day it started, like the admin report. The old
  // code paired day by day and dropped it. So: identical without that shift, and exactly its hours more with it.
  const noMidnight = (sc) => sc.filter((p) => p.id !== '15' && p.id !== '16');
  // Once the fix is on the base itself (after it lands on main) old and new are the same code: then they must agree.
  const baseHasOldPairing = (gitShow('supabase/functions/send-period-summary/index.ts') || '').includes('const byDay = {};');
  for (const sc of [scenario(BASE_DAY), scenario('2026-11-30').map((p) => ({ ...p, is_switch: undefined }))]) {
    if (!baseHasOldPairing) {
      // dayHours / openDates (added for the QuickBooks hours) are extra per-day detail: the totals must not move.
      const pick = (x) => ({ regular: x.regular, overtime: x.overtime, total: x.total, openPunches: x.openPunches, days: x.days });
      const a = pick(spsOld.totalsForPunches(sc, totOpts(0))), b = pick(spsNew.totalsForPunches(sc, totOpts(0)));
      ok('summary without the rule = base', JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
      const full = spsNew.totalsForPunches(sc, totOpts(0));
      if (full.dayHours) ok('per-day hours add up to the total', Math.abs(Object.values(full.dayHours).reduce((s, h) => s + h, 0) - full.total) < 1e-9, JSON.stringify(full));
      ok('employee email without the rule = base (same HTML)', spsOld.buildEmailHtml(emailParams(sc, 0)) === spsNew.buildEmailHtml(emailParams(sc, 0)));
      continue;
    }
    const a = spsOld.totalsForPunches(noMidnight(sc), totOpts(0)), b = spsNew.totalsForPunches(noMidnight(sc), totOpts(0));
    // Same hours. The open-punch warning now also counts a clock-in followed by another clock-in on the same
    // day (08:00 forgotten, 12:00-12:05 next): the old code overwrote it and reported 0; the admin report shows it.
    const hrs = (x) => JSON.stringify({ regular: x.regular, overtime: x.overtime, total: x.total, days: x.days });
    ok('summary without the rule = origin/main hours (no shift past midnight)', hrs(a) === hrs(b), `${hrs(a)} vs ${hrs(b)}`);
    ok('summary: the forgotten 08:00 clock-in is reported as open (was missed)', a.openPunches === 0 && b.openPunches === 1, `${a.openPunches} -> ${b.openPunches}`);
    const ha = spsOld.buildEmailHtml(emailParams(noMidnight(sc), 0)), hb = spsNew.buildEmailHtml(emailParams(noMidnight(sc), 0));
    ok('employee email without the rule = origin/main (same HTML, no shift past midnight)', ha === hb);
    const a2 = spsOld.totalsForPunches(sc, totOpts(0)), b2 = spsNew.totalsForPunches(sc, totOpts(0));
    ok('summary: the 22:30-00:45 shift now counts its 2.25 h (rounded 15)', near(b2.total, a2.total + 2.25) && b2.openPunches === a2.openPunches, `${a2.total} -> ${b2.total}, open ${a2.openPunches} -> ${b2.openPunches}`);
    const ea = emailTotal(spsOld.buildEmailHtml(emailParams(sc, 0))), eb = emailTotal(spsNew.buildEmailHtml(emailParams(sc, 0)));
    ok('employee email: the 22:30-00:45 shift now counts its 2.25 h', near(eb, ea + 2.25, 0.02) && near(eb, b2.total, 0.02), `${ea} -> ${eb}`);
  }
}

// ── WP3 (audit 2026-12-19): overtime switched off, "7h 60m", deactivated people on the payroll sheet ──────────
// B-1: with overtime tracking off, the payroll summary and CSV split a 10 h day into 8 regular + 2 overtime, while
// the admin report and the admin app say 10 regular. Expected: regular = total, overtime 0. Tracking ON must not move.
// B-10: 07:59:58-15:59:40 printed "7h 60m". C-1: a deactivated person is marked, and the CSV gains a LAST column.
console.log('\n── WP3: overtime off, minutes, inactive (send-period-summary)');
const OT_OFF_S1 = [P('s1a', 'IN', '2026-12-08', '07:00:00'), P('s1b', 'OUT', '2026-12-08', '17:00:00')];
const OT_OFF_S5 = [0, 1, 2, 3, 4].flatMap((k) => [P(`s5i${k}`, 'IN', addDays('2026-12-07', k), '07:00:00'), P(`s5o${k}`, 'OUT', addDays('2026-12-07', k), '17:00:00')]);
const S4_TOOR = [0, 1, 2, 3, 4, 5].flatMap((k) => [P(`t${k}i`, 'IN', addDays('2026-12-07', k), '07:00:00'), P(`t${k}o`, 'OUT', addDays('2026-12-07', k), '17:00:00')]);
const plain = (cap, wk) => ({ roundMin: 0, dailyCap: cap, weeklyCap: wk, weekStartsSunday: false, breakCapMinutes: 0, fixedRule: null, periodEnd: '2026-12-13' });
const rgt = (t) => [+t.total.toFixed(2), +t.regular.toFixed(2), +t.overtime.toFixed(2)].join('/');
{
  const s1 = spsNew.totalsForPunches(OT_OFF_S1, { ...plain(8, 40), trackOvertime: false });
  ok('B-1 S1: tracking off, one 10 h day = 10/10/0', rgt(s1) === '10/10/0', rgt(s1));
  const s5 = spsNew.totalsForPunches(OT_OFF_S5, { ...plain(8, 40), trackOvertime: false });
  ok('B-1 S5: tracking off, 5 x 10 h = 50/50/0', rgt(s5) === '50/50/0', rgt(s5));
  // Tracking on: unchanged, on the real customer settings (7 h / 35 h and 12 h / 50 h), not only 8/40.
  const on8 = spsNew.totalsForPunches(OT_OFF_S1, { ...plain(8, 40), trackOvertime: true });
  ok('tracking on, 8/40, one 10 h day = 10/8/2', rgt(on8) === '10/8/2', rgt(on8));
  const thrive = spsNew.totalsForPunches(OT_OFF_S5.map((p) => p.type === 'OUT' ? { ...p, punched_at: new Date(`${p.punch_date}T15:00:00`).toISOString(), punch_time: '15:00:00' } : p), { ...plain(7, 35), trackOvertime: true });
  ok('tracking on, 7/35 (5 x 8 h) = 40/35/5', rgt(thrive) === '40/35/5', rgt(thrive));
  const toor = spsNew.totalsForPunches(S4_TOOR, { ...plain(12, 50), trackOvertime: true });
  ok('tracking on, 12/50 (6 x 10 h) = 60/50/10', rgt(toor) === '60/50/10', rgt(toor));
  ok('the default (no option given, as QuickBooks day_totals calls it) still splits overtime', rgt(spsNew.totalsForPunches(OT_OFF_S1, plain(8, 40))) === '10/8/2');
  if (spsOld) {
    for (const [name, sc, cap, wk] of [['8/40', OT_OFF_S5, 8, 40], ['12/50', S4_TOOR, 12, 50], ['7/35 + rule scenario', scenario(BASE_DAY), 7, 35]]) {
      const a = spsOld.totalsForPunches(sc, plain(cap, wk)), b = spsNew.totalsForPunches(sc, { ...plain(cap, wk), trackOvertime: true });
      ok(`tracking on = base (${name})`, rgt(a) === rgt(b), `${rgt(a)} vs ${rgt(b)}`);
    }
  }
  // B-10
  ok('B-10: 7.9995 h reads "8h 0m"', spsNew.formatHours((Date.parse('2026-12-08T15:59:40') - Date.parse('2026-12-08T07:59:58')) / 3600000) === '8h 0m');
  ok('B-10: 0.5 h reads "0h 30m", 0 reads "0h 0m"', spsNew.formatHours(0.5) === '0h 30m' && spsNew.formatHours(0) === '0h 0m');
  const h60 = spsNew.buildEmailHtml({ ...emailParams([P('m1', 'IN', '2026-12-08', '07:59:58'), P('m2', 'OUT', '2026-12-08', '15:59:40')], 0), punchRounding: 0, breakCapMinutes: 0 });
  ok('B-10: employee email has no "60m"', !/\b60m\b/.test(h60) && /8h 0m/.test(h60));
  // B-1 + C-1 on the rendered payroll output
  if (spsNew.buildPayrollCsv) {
    const rows = [
      { name: 'Active Al', code: 'A1', site: 'Plateau', days: 1, ...s1, inactive: false },
      { name: 'Gone Gil', code: '', site: 'Plateau', days: 5, ...s5, inactive: true },
    ];
    const csv = spsNew.buildPayrollCsv(rows, '2026-12-07', '2026-12-13').split('\r\n');
    ok('CSV: existing columns keep their positions, Status is the last column',
      csv[0] === 'Employee,Employee code,Site,Days worked,Regular hours,Overtime hours,Total hours,Period start,Period end,Status', csv[0]);
    ok('CSV, tracking off: 10.00 regular, 0.00 overtime, 10.00 total, Active', csv[1] === 'Active Al,A1,Plateau,1,10.00,0.00,10.00,2026-12-07,2026-12-13,Active', csv[1]);
    ok('CSV: the deactivated person is listed and marked Inactive', csv[2] === 'Gone Gil,,Plateau,5,50.00,0.00,50.00,2026-12-07,2026-12-13,Inactive', csv[2]);
    const html = spsNew.buildPayrollSummaryHtml({ companyName: 'Test Co', scopeLabel: null, periodStart: '2026-12-07', periodEnd: '2026-12-13', freqLabel: 'Weekly',
      rows, trackOvertime: false, roundMin: 0, dailyCap: 8, weeklyCap: 40, breakCapMinutes: 0 });
    ok('HTML, tracking off: no overtime column, regular = total (10h 0m twice for Al)', !/>Overtime</.test(html) && (html.match(/>10h 0m</g) || []).length === 2);
    ok('HTML: the deactivated person is marked (inactive)', /Gone Gil[\s\S]{0,80}\(inactive\)/.test(html) && !/Active Al[^<]*<span[^>]*>\(inactive\)/.test(html));
  } else ok('payroll CSV/HTML helpers found in send-period-summary', false);
}

// ── punch-alerts: run the real handler with a stubbed database; a tiny threshold makes every day report its hours
console.log('\n── daily overtime alert (punch-alerts)');
async function runAlerts(src, punches, rule, tag, coExtra = {}) {
  const SERVICE = 'svc-key-0123456789';
  const alerts = [], mails = [];
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u);
    const body = init.body ? JSON.parse(init.body) : null;
    const j = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    if (/api\.resend\.com/.test(url)) { mails.push(body); return j({ id: 'm' }); }
    if (/internal_secrets/.test(url)) return j([{ value: 'c'.repeat(64) }]);
    if (/\/rest\/v1\/companies/.test(url)) return j([{ ...CO, alerts_enabled: true, alert_forgot_out: false, alert_overtime: true, ot_daily_hours: 0.01, digest_timezone: 'America/Toronto', ...coExtra }]);
    if (/\/rest\/v1\/employees/.test(url)) return j([{ id: 'e1', name: 'Driver One', company_id: 'co1', site_id: 's1', ...(rule ? { fixed_paid_minutes: rule, fixed_paid_from: BASE_DAY } : {}) }]);
    if (/\/rest\/v1\/punches/.test(url)) return j(punches);
    if (/\/rest\/v1\/admins\?id=in/.test(url)) return j([{ id: '00000000-0000-4000-8000-0000000000a1', email: 'owner@example.test', name: 'Owner', role: 'admin', status: 'active', expires_at: null, parent_admin_id: null }]);
    if (/\/rest\/v1\/sent_alerts/.test(url)) { alerts.push(body); return j([body]); }
    return j([]);
  };
  const f = join(scratch, `pa-${tag}.ts`);
  writeFileSync(f, `globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'${SERVICE}',RESEND_API_KEY:'re_test'}[k])},serve:(h)=>{globalThis.__PA=h;}};\n` + src.replace(/^import .*$/gm, ''));
  await import(pathToFileURL(f).href);
  const r = await globalThis.__PA(new Request('https://fn/x', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SERVICE}` }, body: '{}' }));
  await r.text();
  const days = {};
  // The owner's alert email lists "worked 3h 0m on 2026-12-07 — over the ..." per day.
  for (const m of mails) for (const x of String(m.html || '').matchAll(/worked (\d+)h (\d+)m on (\d{4}-\d{2}-\d{2})/g)) days[x[3]] = (+x[1]) + (+x[2]) / 60;
  if (!Object.keys(days).length && !alerts.length) days.__none = true;
  return { days, n: alerts.length, html: mails.map((m) => String(m.html || '')).join('\n') };
}
const paNewSrc = read('supabase/functions/punch-alerts/index.ts'), paOldSrc = gitShow('supabase/functions/punch-alerts/index.ts');
for (const c of CASES) {
  const { days } = await runAlerts(paNewSrc, scenario(BASE_DAY), c.rule, `new-${c.rule}`);
  for (const [k, v] of Object.entries(c.days)) {
    const d = addDays(BASE_DAY, +k);
    ok(`alert, ${c.name}: ${d} counts ${v} h`, near(days[d], v, 0.02), String(days[d]));
  }
}
if (paOldSrc && HAVE_BASE) {
  const a = await runAlerts(paOldSrc, scenario(BASE_DAY), 0, 'old0'), b = await runAlerts(paNewSrc, scenario(BASE_DAY), 0, 'new0');
  ok('alert without the rule = origin/main', JSON.stringify(a.days) === JSON.stringify(b.days), `${JSON.stringify(a.days)} vs ${JSON.stringify(b.days)}`);
}
{
  // B-10 in the alert email: 07:59:58-15:59:40 unrounded is 7.9995 h; it printed "worked 7h 60m".
  const r = await runAlerts(paNewSrc, [P('m1', 'IN', '2026-12-08', '07:59:58'), P('m2', 'OUT', '2026-12-08', '15:59:40')], 0, 'b10', { punch_rounding: 0, track_lunch_breaks: false });
  ok('alert email: 7.9995 h reads "8h 0m", never "60m"', /worked 8h 0m on 2026-12-08/.test(r.html) && !/\b60m\b/.test(r.html) && !/ 60 le /.test(r.html), (r.html.match(/worked [^<]{0,40}/) || [''])[0]);
}

// ── pages: index.html (Reports, Activity) and employee.html (My hours), current and origin/main ─────
const oldRoot = join(scratch, 'old'); mkdirSync(oldRoot);
for (const f of ['index.html', 'employee.html']) { const s = gitShow(f); if (s) writeFileSync(join(oldRoot, f), s); }
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.webp': 'image/webp' };
const server = await new Promise((r) => { const s = createServer(async (q, res) => { try {
  let rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  let base = ROOT;
  if (rel.startsWith('__old/')) { rel = rel.slice(6); if (['index.html', 'employee.html'].includes(rel)) base = oldRoot; }
  const f = normalize(join(base, rel));
  if (!f.startsWith(normalize(base)) || !(await stat(f)).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(f).pipe(res);
} catch { res.writeHead(404).end(); } }); s.listen(0, '127.0.0.1', () => r(s)); });
const URL0 = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();

async function reportOf(prefix, punches, rule, co = CO) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.goto(URL0 + prefix + 'index.html', { waitUntil: 'load' });
  const out = await page.evaluate(async ({ punches, rule, CO, from }) => {
    window._demoMode = false;
    Sess.set({ id: 'a1', email: 'o@t.ca', status: 'active', role: 'admin', token: 't' }, false);
    C.companies = [CO];
    C.sites = [{ id: 's1', name: 'Plateau', company_id: 'co1' }];
    C.employees = [{ id: 'e1', name: 'Driver One', site_id: 's1', company_id: 'co1', active: true, ...(rule ? { fixed_paid_minutes: rule, fixed_paid_from: from } : {}) }];
    C.punches = punches;
    Ctx.set({ co: { id: 'co1', name: 'Test Co' }, site: { id: 's1', name: 'Plateau' } });
    window.isPaidCompany = () => true; window.isCurrentCompanyPaid = () => true;
    window.fetchPunchRange = async () => punches.slice();
    window.generateVisitorReport = () => {};
    window.getEmpStatus = () => ({ last: null });
    DB.all = async () => [];
    document.getElementById('reportStart').value = '2026-12-01'; document.getElementById('reportEnd').value = '2026-12-13';
    const sel = document.getElementById('reportCompany'); sel.innerHTML = '<option value="co1">Test Co</option>'; sel.value = 'co1';
    const ss = document.getElementById('reportSite'); ss.innerHTML = '<option value="all">All</option>'; ss.value = 'all';
    document.querySelectorAll('.emp-check').forEach((c) => c.remove());
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'emp-check'; cb.value = 'e1'; cb.checked = true; document.body.appendChild(cb);
    await generateReport();
    const sub = reportData.find((r) => r.isSubtotal);
    const rows = reportData.filter((r) => !r.isSubtotal && !r.isSiteHeader && !r.isSiteTotal)
      .map((r) => ({ date: r.date, in: r.punchIn, out: r.punchOut, hours: r.hours, reg: r.regHours, ot: r.otHours, fixed: !!r.isFixed, real: r.realHours }));
    const act = buildActShifts(punches, new Date('2026-12-20T12:00:00').getTime()).map((s) => ({ date: s.date, state: s.state, hours: s.hours, fixed: !!s.fixed }));
    return { total: sub ? sub.hours : null, ot: sub ? sub.otHours : null, label: sub ? sub.subtotalLabel : '', rows, act };
  }, { punches, rule, CO: co, from: BASE_DAY });
  await page.close();
  return { ...out, errs };
}
async function portalOf(prefix, punches, rule) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.goto(URL0 + prefix + 'employee.html', { waitUntil: 'load' });
  const out = await page.evaluate(async ({ punches, rule, CO, from }) => {
    _session = { token: 't' };
    // The live RPC returns these columns only (is_break/is_switch since the fixed-pay migration).
    rpc = async (name) => name === 'portal_get_punches'
      ? punches.map((p) => ({ id: p.id, type: p.type, punch_date: p.punch_date, punch_time: p.punch_time, punched_at: p.punched_at, site_name: 'Plateau',
        label_id: p.label_id || null, label_name: null, label_color: null, is_break: p.is_break, is_switch: p.is_switch }))
      : [];
    window._empCoPayroll = { ...CO, fixed_paid_minutes: rule || null, fixed_paid_from: rule ? from : null };
    await loadPeriodData({ start: '2026-12-01', end: '2026-12-13' });
    const vals = [...document.querySelectorAll('#statsRow .stat-val')].map((e) => e.textContent.trim());
    const rowHours = [...document.querySelectorAll('#punchBody tr td:last-child')].map((td) => parseFloat((td.firstChild && td.firstChild.textContent) || td.textContent)).filter((x) => !isNaN(x));
    return { vals, rowSum: rowHours.reduce((a, b) => a + b, 0), html: document.getElementById('punchBody').innerHTML };
  }, { punches, rule, CO, from: BASE_DAY });
  await page.close();
  return { ...out, errs };
}
const num = (s) => parseFloat(String(s).replace(',', '.').replace(/[^\d.\-]/g, ''));

console.log('\n── Reports and Activity (index.html)');
for (const c of CASES) {
  const r = await reportOf('', scenario(BASE_DAY), c.rule);
  ok(`report, ${c.name}: no page error`, !r.errs.length, r.errs.join(' | '));
  ok(`report, ${c.name}: total ${c.total}`, near(r.total, c.total), String(r.total));
  ok(`report, ${c.name}: overtime ${c.ot}`, near(r.ot, c.ot), String(r.ot));
  const fx = r.rows.filter((x) => x.fixed);
  ok(`report, ${c.name}: one row per run (8), the open one has no hours yet`, fx.length === 8 && fx.filter((x) => x.hours == null).length === 1, JSON.stringify(fx.map((x) => x.hours)));
  ok(`report, ${c.name}: rows keep the real clock-in and clock-out`, fx.some((x) => x.in === '09:00:00' && x.out === '09:10:00' && near(x.real, 10 / 60)));
  ok(`report, ${c.name}: the subtotal says how many fixed shifts`, /7 fixed shifts/.test(r.label), r.label);
  const actFixed = r.act.filter((x) => x.fixed && x.state === 'done');
  ok(`activity, ${c.name}: each completed run shows the paid time`, actFixed.length === 7 && actFixed.every((x) => near(x.hours, c.rule / 60)), JSON.stringify(r.act));
  const actSum = r.act.reduce((a, x) => a + (x.state === 'done' ? x.hours : 0), 0);
  ok(`activity, ${c.name}: adds up to the report`, near(actSum, c.total), `${actSum} vs ${c.total}`);
}
if (HAVE_BASE) {
  const a = await reportOf('__old/', scenario(BASE_DAY), 0), b = await reportOf('', scenario(BASE_DAY), 0);
  // WP5 B-5 (on purpose, 2026-12-21): the paid part of a break now comes from the rounded punch times, like the payroll
  // email and the portal. While the base still uses the raw gap, the 14:20-14:40 break differs: raw 20 min, rounded
  // 14:15-14:45 = 30 min (the cap), so exactly 10 minutes more on that row and that shift; everything else identical.
  const oldIdx = gitShow('index.html') || '';
  const baseRawBreak = oldIdx.includes('const gapMs=(new Date(b.punched_at)-new Date(a.punched_at));') && !oldIdx.includes('paidGapMs');
  if (!baseRawBreak) {
    ok('report without the rule = origin/main', near(a.total, b.total) && near(a.ot, b.ot) && JSON.stringify(a.rows) === JSON.stringify(b.rows), `${a.total}/${a.ot} vs ${b.total}/${b.ot}`);
    ok('activity without the rule = origin/main', JSON.stringify(a.act) === JSON.stringify(b.act));
  } else {
    const isBrk = (x) => x.in === '14:20:00' && x.out === '14:40:00';
    const rest = (rows) => JSON.stringify(rows.filter((x) => !isBrk(x)));
    const ba = a.rows.find(isBrk), bb = b.rows.find(isBrk);
    ok('report without the rule = origin/main, except the paid break now 10 min more (rounded times)',
      near(b.total, a.total + 10 / 60) && near(a.ot, b.ot) && rest(a.rows) === rest(b.rows) && ba && bb && near(ba.hours, 20 / 60) && near(bb.hours, 30 / 60),
      `${a.total}/${a.ot} vs ${b.total}/${b.ot}`);
    const brkShift = (x) => x.date === addDays(BASE_DAY, 1) && x.state === 'done';
    const ia = a.act.findIndex(brkShift), ib = b.act.findIndex(brkShift);
    const restAct = (arr, i) => JSON.stringify(arr.filter((_, k) => k !== i));
    ok('activity without the rule = origin/main, except the shift with the paid break now 10 min more',
      ia === ib && ia >= 0 && near(b.act[ib].hours, a.act[ia].hours + 10 / 60) && restAct(a.act, ia) === restAct(b.act, ib), JSON.stringify([a.act[ia], b.act[ib]]));
  }
}

console.log('\n── My hours (employee.html)');
for (const c of CASES) {
  const r = await portalOf('', scenario(BASE_DAY), c.rule);
  ok(`portal, ${c.name}: no page error`, !r.errs.length, r.errs.join(' | '));
  ok(`portal, ${c.name}: rows add up to ${c.total}`, near(r.rowSum, c.total, 0.02), String(r.rowSum));
  ok(`portal, ${c.name}: total card ${c.total}`, near(num(r.vals[0]), c.total, 0.051), r.vals[0]);
  ok(`portal, ${c.name}: overtime card ${c.ot}`, near(num(r.vals[2]), c.ot, 0.051), r.vals[2]);
  ok(`portal, ${c.name}: rows say fixed and show the real time`, /Fixed · real 0:10/.test(r.html) && /On a run/.test(r.html));
}
if (HAVE_BASE) {
  // Portal without the rule: same as origin/main once both see the same punches (is_break now arrives, so
  // paid break rows show in both the new page and the old page fed the same rows).
  const a = await portalOf('__old/', scenario(BASE_DAY), 0), b = await portalOf('', scenario(BASE_DAY), 0);
  ok('portal without the rule = origin/main', JSON.stringify(a.vals) === JSON.stringify(b.vals) && near(a.rowSum, b.rowSum), `${a.vals}/${a.rowSum} vs ${b.vals}/${b.rowSum}`);
}

// ── forgotten clock-out closed days later, and a night shift across the end of the period (2026-12-10) ──
// Owner decision: a clock-out on a later day, more than the company's forgot-clock-out limit (14 h here) after
// the clock-in, is not paired: the clock-in stays open and nothing is paid until it is corrected. A real night
// shift is paid. Every place reads one day past the period and counts only shifts that STARTED inside it.
console.log('\n── forgotten clock-out and period end: same answer everywhere');
{
  const EDGE = [
    P('a1', 'IN', '2026-12-04', '08:00:00'), P('a2', 'OUT', '2026-12-07', '08:00:00'),   // Fri -> Mon: 72 h, flagged
    P('b1', 'IN', '2026-12-08', '22:00:00'), P('b2', 'OUT', '2026-12-09', '02:00:00'),   // night shift: 4 h
    P('c1', 'IN', '2026-12-13', '22:30:00'), P('c2', 'OUT', '2026-12-14', '00:45:00'),   // last evening of the period: 2.25 h
    P('d1', 'IN', '2026-12-14', '08:00:00'), P('d2', 'OUT', '2026-12-14', '16:00:00'),   // next period: not counted
  ];
  const END = '2026-12-13', WANT = 4 + 2.25;
  const sumOpts = { ...totOpts(0), forgotOutHours: CO.forgot_out_hours, periodEnd: END };
  const t = spsNew.totalsForPunches(EDGE, sumOpts);
  ok('summary: pays the night shift and the last-evening shift only', near(t.total, WANT), String(t.total));
  ok('summary: the Friday clock-in closed on Monday is listed as open', t.openPunches === 1, String(t.openPunches));
  const h = spsNew.buildEmailHtml({ ...emailParams(EDGE, 0), periodStart: '2026-12-01', periodEnd: END, forgotOutHours: CO.forgot_out_hours });
  ok('employee email: same total', near(emailTotal(h), WANT, 0.02), String(emailTotal(h)));
  ok('employee email: the Friday clock-in shows "Still in", the next period is not shown', /Still in/.test(h) && !/December 14/.test(h));
  const r = await reportOf('', EDGE, 0);
  ok('admin report: no page error', !r.errs.length, r.errs.join(' | '));
  ok('admin report: same total', near(r.total, WANT), String(r.total));
  const po = await portalOf('', EDGE, 0);
  ok('portal: no page error', !po.errs.length, po.errs.join(' | '));
  ok('portal: same total', near(num(po.vals[0]), WANT, 0.06) && near(po.rowSum, WANT, 0.06), `${po.vals[0]} / ${po.rowSum}`);
  const t2 = spsNew.totalsForPunches(EDGE, { ...sumOpts, forgotOutHours: 80 });
  ok('a company whose forgot-clock-out limit is longer than the gap pays it (limit is per company)', near(t2.total, WANT + 72), String(t2.total));
}

// ── WP3 B-1: the payroll summary now agrees with the admin report when overtime tracking is off ─────────────────
console.log('\n── overtime off: payroll summary = admin report');
for (const [name, sc, want] of [['S1 one 10 h day', OT_OFF_S1, 10], ['S5 5 x 10 h', OT_OFF_S5, 50]]) {
  const r = await reportOf('', sc, 0, { ...CO, track_overtime: false, ot_daily_hours: 8, ot_weekly_hours: 40, punch_rounding: 0, track_lunch_breaks: false });
  const t = spsNew.totalsForPunches(sc, { ...plain(8, 40), trackOvertime: false });
  ok(`${name}: admin report total ${want}, no overtime`, !r.errs.length && near(r.total, want) && !(r.ot > 0), `${r.total}/${r.ot} ${r.errs.join(' | ')}`);
  ok(`${name}: payroll summary = admin report`, near(t.total, r.total) && near(t.regular, r.total) && t.overtime === 0, `${rgt(t)} vs ${r.total}/${r.ot}`);
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
