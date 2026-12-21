// send-period-summary, the hourly run, offline: the real handler with a stubbed database and stubbed mail.
// Nothing leaves this process: Resend is a stub that records each message, the database is an in-memory table set.
// Checks (audit 2026-12-19, WP3):
//   A3  one company with an invalid time zone does not stop the companies after it
//   B-1 overtime tracking off (or never set) gives regular = total and 0 overtime in the payroll email and CSV;
//       tracking on still splits it
//   C-1 a deactivated employee with hours in the period is on the payroll sheet, marked; one without hours is not;
//       a deactivated employee still gets no hours email of their own
//   and: no key = 401, nothing is sent for a company outside its hour
// Usage: node tools/period-summary-cron-test.mjs   (SPS_FILE=<path> runs it against another copy of the function)
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';

// The edge runtime runs in UTC; the function formats period dates in the process time zone.
process.env.TZ = 'UTC';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.env.SPS_FILE || join(ROOT, 'supabase/functions/send-period-summary/index.ts');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

// ── in-memory database with the small part of the supabase-js query API the function uses ──────────────────────
const db = { companies: [], employees: [], sites: [], punches: [], report_recipients: [], __updates: [] };
class Q {
  constructor(t) { this.t = t; this.f = []; this.op = 'select'; this.rng = null; this.one = false; this.ord = []; }
  select() { return this; }
  eq(c, v) { if (c === 'company_id') this.co = v; if (c === 'send_report') this.sr = true; this.f.push((r) => r[c] === v); return this; }
  in(c, vs) { this.f.push((r) => vs.includes(r[c])); return this; }
  gte(c, v) { this.f.push((r) => r[c] >= v); return this; }
  lte(c, v) { this.f.push((r) => r[c] <= v); return this; }
  not(c, op, v) { if (op === 'is' && v === null) this.f.push((r) => r[c] != null); return this; }
  order(c, o) { this.ord.push([c, !o || o.ascending !== false]); return this; }
  range(a, b) { this.rng = [a, b]; return this; }
  single() { this.one = true; return this; }
  update(patch) { this.op = 'update'; this.patch = patch; return this; }
  then(res, rej) { try { res(this.run()); } catch (e) { rej(e); } }
  run() {
    // A company whose employee read fails outright (the error text carries owner-written text on purpose).
    if (db.__throwCo && this.t === 'employees' && this.co === db.__throwCo) throw new Error('simulated failure: owner text Not/A_Zone');
    // A company whose "who gets their own hours email" read returns an error (with an address in its text).
    if (db.__errorCo && this.t === 'employees' && this.sr && this.co === db.__errorCo) return { data: null, error: { message: 'read failed near someone@example.test' } };
    let rows = (db[this.t] || []).filter((r) => this.f.every((f) => f(r)));
    if (this.op === 'update') { rows.forEach((r) => Object.assign(r, this.patch)); db.__updates.push({ t: this.t, patch: this.patch }); return { data: null, error: null }; }
    for (const [c, asc] of [...this.ord].reverse()) rows = [...rows].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (asc ? 1 : -1));
    if (this.rng) rows = rows.slice(this.rng[0], this.rng[1] + 1);
    rows = rows.map((r) => ({ ...r }));
    if (this.one) return rows.length ? { data: rows[0], error: null } : { data: null, error: { message: 'not found' } };
    return { data: rows, error: null };
  }
}
globalThis.__stubSupabase = { createClient: () => ({ from: (t) => new Q(t), rpc: async () => ({ data: true, error: null }) }) };

// ── Deno and fetch stubs ─────────────────────────────────────────────────────────────────────────────────────────
const SERVICE = 'test-service-key-not-a-real-one-000000000000';
const ENV = { SUPABASE_URL: 'http://db.invalid', SUPABASE_SERVICE_ROLE_KEY: SERVICE, RESEND_API_KEY: 're_test_stub' };
let handler = null;
globalThis.Deno = { env: { get: (k) => ENV[k] }, serve: (h) => { handler = h; } };
const mails = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url) === 'https://api.resend.com/emails') {
    mails.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'stub' }), { status: 200 });
  }
  return new Response('[]', { status: 200 });   // internal_secrets and anything else: nothing
};
const origErr = console.error; const logged = [];
console.error = (...a) => { logged.push(a.map(String).join(' ')); };

// ── load the real function with the stubbed client ───────────────────────────────────────────────────────────────
const src = readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');
const IMPORT = "import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';";
if (!src.includes(IMPORT)) { console.log('  FAIL  the function imports supabase-js the expected way'); process.exit(1); }
const tmp = join(mkdtempSync(join(os.tmpdir(), 'sps-cron-')), 'sps.ts');
writeFileSync(tmp, src.replace(IMPORT, 'const { createClient } = globalThis.__stubSupabase;'));

// ── fixtures: dates relative to now, so the run is always "the report hour, the first day of a new week" ─────────
const TZ = 'America/Toronto';
const lp = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short' })
  .formatToParts(new Date()).map((p) => [p.type, p.value]));
const HOUR = Number(lp.hour);
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[lp.weekday];
const DELAY = (DOW + 6) % 7;                         // days since Monday: with this delay, "today minus delay" is a Monday
const day = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const TODAY = `${lp.year}-${lp.month}-${lp.day}`;
const MONDAY = day(TODAY, -DELAY);
const START = day(MONDAY, -7), END = day(MONDAY, -1);   // the week that just closed
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const punch = (n, emp, co, date, inT, outT) => [
  { id: id(9000 + n * 2), emp_id: emp, company_id: co, type: 'IN', punch_date: date, punch_time: inT, punched_at: new Date(`${date}T${inT}-05:00`).toISOString(), is_break: false, is_switch: false, site_name: 'Main' },
  { id: id(9001 + n * 2), emp_id: emp, company_id: co, type: 'OUT', punch_date: date, punch_time: outT, punched_at: new Date(`${date}T${outT}-05:00`).toISOString(), is_break: false, is_switch: false, site_name: 'Main' },
];
const company = (n, extra) => ({ id: id(n), name: `Co ${n}`, digest_timezone: TZ, payroll_frequency: 'weekly', week_start: 'monday', payroll_report_hour: HOUR,
  payroll_report_delay_days: DELAY, payroll_report_last_sent_end: null, punch_rounding: 0, ot_daily_hours: 8, ot_weekly_hours: 40, track_lunch_breaks: false, forgot_out_hours: 14, ...extra });
const A = company(1, { track_overtime: null });                    // never set: must count as off
const B = company(2, { digest_timezone: 'Not/A_Zone', track_overtime: true });   // owner saved a bad zone: falls back to Toronto
const E = company(5, { track_overtime: true });                    // its employee read fails outright
const C = company(3, { track_overtime: true });                    // tracking on: still split; after the failing one
const F = company(6, { track_overtime: true });                    // its "own hours email" read returns an error
const D = company(4, { track_overtime: false, payroll_report_hour: (HOUR + 1) % 24 });   // not its hour: nothing sent
const ALL = [A, B, E, C, F, D];
db.companies.push(...ALL);
db.__throwCo = E.id; db.__errorCo = F.id;
for (const co of ALL) db.sites.push({ id: id(co.id.slice(-2) * 1 + 100), name: 'Main', company_id: co.id });
const NORTH = id(399); db.sites.push({ id: NORTH, name: 'North', company_id: C.id });   // C's second site
const site = (co) => db.sites.find((s) => s.company_id === co.id).id;
const emp = (n, co, name, active, extra = {}) => ({ id: id(n), company_id: co.id, site_id: site(co), name, emp_code: '', active, send_report: true, email: `emp${n}@example.test`,
  fixed_paid_minutes: null, fixed_paid_from: null, ...extra });
const HOSTILE = '=HYPERLINK("x")<img src=x>';
db.employees.push(
  emp(11, A, 'Al Active', true), emp(12, A, 'Gil Gone', false), emp(13, A, 'Zed Gone NoHours', false), emp(14, A, HOSTILE, false),
  emp(21, B, 'Bo', true), emp(51, E, 'Eve', true), emp(31, C, 'Cara', true), emp(32, C, 'Nina North', false, { site_id: NORTH }),
  emp(61, F, 'Fay', true), emp(41, D, 'Dee', true));
db.punches.push(...punch(1, id(11), A.id, START, '07:00:00', '17:00:00'),            // Al: 10 h
  ...punch(2, id(12), A.id, day(START, 1), '08:00:00', '16:00:00'),                   // Gil (deactivated): 8 h
  ...punch(6, id(14), A.id, day(START, 2), '09:00:00', '10:00:00'),                   // hostile name (deactivated): 1 h
  ...punch(3, id(21), B.id, START, '07:00:00', '17:00:00'),
  ...punch(7, id(51), E.id, START, '07:00:00', '17:00:00'),
  ...punch(4, id(31), C.id, START, '07:00:00', '17:00:00'),                           // Cara: 10 h, tracking on
  ...punch(8, id(32), C.id, START, '07:00:00', '11:00:00'),                           // Nina (deactivated, North): 4 h
  ...punch(9, id(61), F.id, START, '07:00:00', '15:00:00'),
  ...punch(5, id(41), D.id, START, '07:00:00', '17:00:00'));
const addr = (co) => `payroll-${co.name.replace(' ', '')}@example.test`;
for (const co of ALL) db.report_recipients.push({ id: id(500 + Number(co.id.slice(-2))), company_id: co.id, email: addr(co), site_id: null, label: null, active: true });
db.report_recipients.push({ id: id(599), company_id: C.id, email: 'payroll-CMain@example.test', site_id: site(C), label: null, active: true });   // site-scoped

await import(pathToFileURL(tmp).href);
if (typeof handler !== 'function') { console.log('  FAIL  the function registered a handler'); process.exit(1); }

// ── run ───────────────────────────────────────────────────────────────────────────────────────────────────────────
console.log(`\n── hourly run (period ${START} to ${END}, hour ${HOUR}, ${TZ})`);
const noKey = await handler(new Request('http://x/send-period-summary', { method: 'POST', body: '{}' }));
ok('no key: 401, nothing sent', noKey.status === 401 && mails.length === 0, String(noKey.status));

const res = await handler(new Request('http://x/send-period-summary', { method: 'POST', headers: { Authorization: `Bearer ${SERVICE}` }, body: '{}' }));
const body = await res.json().catch(() => ({}));
ok('A3: the run answers 200 even with one failing company', res.status === 200 && body.success === true, `${res.status} ${JSON.stringify(body).slice(0, 160)}`);
const byCo = Object.fromEntries((body.results || []).map((r) => [r.company, r]));
const errs = (co) => (byCo[co.id]?.errors || []);
ok('A3: every company has exactly one result', ALL.every((co) => byCo[co.id]) && (body.results || []).length === ALL.length, JSON.stringify(Object.keys(byCo)));
ok('A3: the failing company is reported as failed, the others are not', JSON.stringify(errs(E)) === '["company failed"]' && [A, B, C, D].every((co) => !errs(co).length),
  JSON.stringify(body.results || []).slice(0, 400));
ok('A3: the failure log names the company and the error type only (no owner text)', logged.some((l) => l.includes(E.id) && /company failed/.test(l)) && !logged.some((l) => /Not\/A_Zone|owner text/.test(l)),
  logged.join(' | ').slice(0, 300));
ok('no e-mail address in any log line', !logged.some((l) => /@/.test(l)), logged.join(' | ').slice(0, 300));

const toPayroll = (co) => mails.filter((m) => m.to[0] === addr(co));
const csvOf = (m) => Buffer.from(m.attachments[0].content, 'base64').toString('utf8').split('\r\n');
ok('A3: the company after the failing one still got its payroll email', toPayroll(C).length === 1);
ok('bad time zone: falls back to America/Toronto and still sends', toPayroll(B).length === 1 && mails.some((m) => m.to[0] === 'emp21@example.test') && !errs(B).length);
ok('bad time zone: logged once with the company id, not the saved value', logged.filter((l) => l.includes(B.id) && /invalid time zone/.test(l)).length === 1);
ok('the failing company sent nothing', toPayroll(E).length === 0 && !mails.some((m) => m.to[0] === 'emp51@example.test'));
ok('a failed "own hours" read still sends the payroll summary, and is reported', toPayroll(F).length === 1 && JSON.stringify(errs(F)) === '["employees: read failed"]' && !mails.some((m) => m.to[0] === 'emp61@example.test'),
  JSON.stringify(byCo[F.id]));
ok('the company outside its hour sent nothing', toPayroll(D).length === 0 && !mails.some((m) => m.to[0] === 'emp41@example.test'));

const ma = toPayroll(A)[0];
ok('company A got one payroll email', toPayroll(A).length === 1);
if (ma) {
  const csv = csvOf(ma);
  ok('CSV: Status is the last column', csv[0].endsWith(',Period end,Status'), csv[0]);
  const al = csv.find((l) => l.startsWith('Al Active,')), gil = csv.find((l) => l.startsWith('Gil Gone,'));
  ok('B-1: tracking never set = off: Al 10.00 regular, 0.00 overtime', al === `Al Active,,Main,1,10.00,0.00,10.00,${START},${END},Active`, al);
  ok('C-1: the deactivated person with hours is listed, marked Inactive', gil === `Gil Gone,,Main,1,8.00,0.00,8.00,${START},${END},Inactive`, gil);
  ok('C-1: a deactivated person without hours is not listed', !csv.some((l) => l.startsWith('Zed Gone')));
  ok('CSV: a hostile name on a deactivated person is neutralised (leading apostrophe, quoted)',
    csv.some((l) => l.startsWith(`"'=HYPERLINK(""x"")<img src=x>",`) && l.endsWith(',Inactive')) && !csv.some((l) => /^"?=/.test(l)), csv.join(' | ').slice(0, 300));
  ok('B-1: the email has no overtime column', !/>Overtime</.test(ma.html));
  ok('C-1: the email marks the deactivated person', /Gil Gone[\s\S]{0,80}\(inactive\)/.test(ma.html) && !/Al Active[^<]*<span[^>]*>\(inactive\)/.test(ma.html));
  ok('HTML: the hostile name is escaped', ma.html.includes('&lt;img src=x&gt;') && !ma.html.includes('<img src=x>'));
}
const mc = toPayroll(C)[0];
if (mc) {
  const csv = csvOf(mc);
  const cara = csv.find((l) => l.startsWith('Cara,'));
  ok('tracking on: still 8.00 regular + 2.00 overtime', cara === `Cara,,Main,1,8.00,2.00,10.00,${START},${END},Active`, cara);
  ok('tracking on: the email shows the overtime column', />Overtime</.test(mc.html));
  ok('whole-company recipient: the deactivated person at the other site is listed', csv.some((l) => l.startsWith('Nina North,,North,1,4.00,') && l.endsWith(',Inactive')), csv.join(' | '));
}
const mMain = mails.filter((m) => m.to[0] === 'payroll-CMain@example.test');
ok('site-scoped recipient: one email', mMain.length === 1);
if (mMain[0]) {
  const csv = csvOf(mMain[0]);
  ok('site-scoped recipient: their site only, no deactivated person from another site', csv.some((l) => l.startsWith('Cara,')) && !csv.some((l) => l.startsWith('Nina')) && !/Nina/.test(mMain[0].html), csv.join(' | '));
}
ok('an active employee still gets their own hours email', mails.some((m) => m.to[0] === 'emp11@example.test'));
ok('a deactivated employee gets no hours email of their own', !mails.some((m) => ['emp12', 'emp13', 'emp14', 'emp32'].some((e) => m.to[0] === `${e}@example.test`)));
ok('A, B, C, F are marked sent for this period; D (not its hour) is not',
  [A, B, C, F].every((co) => co.payroll_report_last_sent_end === END) && D.payroll_report_last_sent_end === null,
  ALL.map((co) => `${co.name}:${co.payroll_report_last_sent_end}`).join(' '));

// A second run in the same hour sends nothing new (the period marker).
const before = mails.length;
await handler(new Request('http://x/send-period-summary', { method: 'POST', headers: { Authorization: `Bearer ${SERVICE}` }, body: '{}' }));
ok('a second run in the same hour sends nothing again', mails.length === before, `${before} -> ${mails.length}`);

console.error = origErr;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
