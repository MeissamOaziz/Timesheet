// Two fixes of 2026-12-10, each checked against the code on origin/main so the test proves the old code was wrong:
//   1. employee.html "My hours": the weekly overtime cap resets on the company's week start (Sunday or Monday),
//      like the admin report and the payroll email. It used to assume Monday.
//   2. punch-alerts: punches, companies and employees are read in ordered pages of 1000. PostgREST cuts an
//      unpaged read at 1000 rows without saying so, and the alerts then missed everything after it.
// (The third fix, shifts past midnight in the payroll email, is checked in fixed-hours-parity-test.mjs.)
// Nothing leaves this process: pages are served locally, the network is stubbed.
// Usage: node tools/week-start-paging-test.mjs   (prints "N passed, M failed" last)
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';
import os from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(os.tmpdir(), 'week-paging-'));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const BASE = process.env.WEEK_PAGING_BASE || 'origin/main';
const gitShow = (rel) => {
  try { return execFileSync('git', ['show', `${BASE}:${rel}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 }).replace(/\r\n/g, '\n'); }
  catch { return null; }
};
// The old-code comparisons only make sense before this change lands; afterwards origin/main has the fix.
const OLD_PORTAL = gitShow('employee.html'), OLD_PA = gitShow('supabase/functions/punch-alerts/index.ts');
const oldPortalHasBug = !!OLD_PORTAL && OLD_PORTAL.includes('// weeks start Monday');
const oldPaHasBug = !!OLD_PA && !OLD_PA.includes('async function restAll(');

// ── 1. portal overtime week ───────────────────────────────────────────────────────────────────────
console.log('\n── employee portal: overtime week follows the company week start');
const oldRoot = join(scratch, 'old'); mkdirSync(oldRoot);
if (OLD_PORTAL) writeFileSync(join(oldRoot, 'employee.html'), OLD_PORTAL);
const OLD_ADMIN = gitShow('index.html');
if (OLD_ADMIN) writeFileSync(join(oldRoot, 'index.html'), OLD_ADMIN);
const oldAdminHasBug = !!OLD_ADMIN && OLD_ADMIN.includes('monday.setDate(now.getDate() - day + 1 + offset * 7);');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.webp': 'image/webp' };
const server = await new Promise((r) => { const s = createServer(async (q, res) => { try {
  let rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'employee.html';
  let base = ROOT;
  if (rel.startsWith('__old/')) { rel = rel.slice(6); base = oldRoot; }
  const f = normalize(join(base, rel));
  if (!f.startsWith(normalize(base)) || !(await stat(f)).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(f).pipe(res);
} catch { res.writeHead(404).end(); } }); s.listen(0, '127.0.0.1', () => r(s)); });
const URL0 = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();

// Sunday 2026-12-06 plus Monday to Friday, 8 h each (48 h). A Sunday-start week holds all six days:
// 8 h over the 40 h weekly cap. A Monday-start week puts the Sunday in the week before: no overtime.
const P = (id, type, date, time) => ({ id, type, punch_date: date, punch_time: time, punched_at: new Date(`${date}T${time}`).toISOString(),
  site_name: 'Plateau', label_id: null, label_name: null, label_color: null, is_break: false, is_switch: false });
const days = ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
const punches = days.flatMap((d, i) => [P(`i${i}`, 'IN', d, '08:00:00'), P(`o${i}`, 'OUT', d, '16:00:00')]);
async function portalOT(prefix, weekStart) {
  const page = await browser.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.goto(URL0 + prefix + 'employee.html', { waitUntil: 'load' });
  const vals = await page.evaluate(async ({ punches, weekStart }) => {
    _session = { token: 't' };
    rpc = async (name) => (name === 'portal_get_punches' ? punches : []);
    // Overtime shows only for a company that tracks it (WP5 B-2), as here.
    window._empCoPayroll = { week_start: weekStart, track_overtime: true, ot_daily_hours: 8, ot_weekly_hours: 40, punch_rounding: 0, lunch_break_paid_minutes: 0, payroll_frequency: 'weekly' };
    await loadPeriodData({ start: '2026-12-06', end: '2026-12-12' });
    // The stat cards are named (data-stat) since WP5; an older page without the names keeps its fixed order.
    const cards = [...document.querySelectorAll('#statsRow .stat-card')];
    const named = (k) => { const c = cards.find((x) => x.getAttribute('data-stat') === k); return c ? c.querySelector('.stat-val').textContent.trim() : null; };
    const vals = [...document.querySelectorAll('#statsRow .stat-val')].map((e) => e.textContent.trim());
    return cards.some((x) => x.hasAttribute('data-stat')) ? [named('total'), named('regular'), named('overtime')] : vals;
  }, { punches, weekStart });
  await page.close();
  const num = (s) => parseFloat(String(s).replace(',', '.').replace(/[^\d.\-]/g, ''));
  return { total: num(vals[0]), ot: num(vals[2]), errs };
}
{
  const sun = await portalOT('', 'sunday'), mon = await portalOT('', 'monday');
  ok('no page error', !sun.errs.length && !mon.errs.length, [...sun.errs, ...mon.errs].join(' | '));
  ok('total is 48 h either way', sun.total === 48 && mon.total === 48, `${sun.total} / ${mon.total}`);
  ok('Sunday-start company: 8 h overtime (Sunday to Friday is one week)', sun.ot === 8, String(sun.ot));
  ok('Monday-start company: no overtime (the Sunday belongs to the week before)', mon.ot === 0, String(mon.ot));
  if (oldPortalHasBug) {
    const old = await portalOT('__old/', 'sunday');
    ok('origin/main showed 0 h overtime for the Sunday-start company (the bug)', old.ot === 0, String(old.ot));
  }
}
// ── 3. admin schedule: "this week" on a Sunday ─────────────────────────────────────────────────────
console.log('\n── admin schedule: the week shown on a Sunday is the current one');
async function schedWeek(prefix, isoNow, offset = 0) {
  const page = await browser.newPage();
  await page.clock.setFixedTime(new Date(isoNow));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.goto(URL0 + prefix + 'index.html', { waitUntil: 'load' });
  const d = await page.evaluate((o) => schedDateStr(schedGetWeekStart(o)), offset);
  await page.close();
  return d;
}
ok('Saturday 12 Dec: week of Monday 7 Dec', (await schedWeek('', '2026-12-12T15:00:00')) === '2026-12-07');
ok('Sunday 13 Dec: week of Monday 7 Dec (was jumping to the 14th)', (await schedWeek('', '2026-12-13T15:00:00')) === '2026-12-07');
ok('Sunday 13 Dec, next week: Monday 14 Dec', (await schedWeek('', '2026-12-13T15:00:00', 1)) === '2026-12-14');
ok('Monday 14 Dec: week of Monday 14 Dec', (await schedWeek('', '2026-12-14T09:00:00')) === '2026-12-14');
if (oldAdminHasBug) ok('origin/main jumped to the next Monday on a Sunday (the bug)', (await schedWeek('__old/', '2026-12-13T15:00:00')) === '2026-12-14');

await browser.close();
server.close();

// ── 2. punch-alerts paging ────────────────────────────────────────────────────────────────────────
console.log('\n── punch-alerts: reads every punch, not only the first 1000');
// 1200 closed punches of one employee, then a clock-in 20 h ago of another, still open: a forgotten clock-out.
// Ordered by time, that clock-in is row 1201, past what one PostgREST answer returns.
const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString();
const rows = [];
for (let k = 0; k < 600; k++) {
  const t = 2 * 864e5 - k * 60000 * 2;   // two days ago, a minute apart, in time order
  rows.push({ id: `f${2 * k}`, emp_id: 'e0', company_id: 'co1', type: 'IN', punch_date: iso(t).slice(0, 10), punched_at: iso(t), is_break: false, is_switch: false });
  rows.push({ id: `f${2 * k + 1}`, emp_id: 'e0', company_id: 'co1', type: 'OUT', punch_date: iso(t - 30000).slice(0, 10), punched_at: iso(t - 30000), is_break: false, is_switch: false });
}
rows.push({ id: 'late-in', emp_id: 'e1', company_id: 'co1', type: 'IN', punch_date: iso(20 * 3600e3).slice(0, 10), punched_at: iso(20 * 3600e3), is_break: false, is_switch: false });
rows.sort((a, b) => (a.punched_at < b.punched_at ? -1 : a.punched_at > b.punched_at ? 1 : 0));

async function runAlerts(src, tag) {
  const SERVICE = 'svc-key-0123456789';
  const inserted = [], punchCalls = [];
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u);
    const body = init.body ? JSON.parse(init.body) : null;
    const j = (v) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    // Like PostgREST: limit/offset are honoured, and no answer is longer than 1000 rows.
    const page = (all) => { const q = new URL(url).searchParams; const off = +(q.get('offset') || 0), lim = Math.min(+(q.get('limit') || 1000), 1000); return all.slice(off, off + lim); };
    if (/api\.resend\.com/.test(url)) return j({ id: 'm' });
    if (/internal_secrets/.test(url)) return j([{ value: 'c'.repeat(64) }]);
    if (/\/rest\/v1\/companies/.test(url)) return j(page([{ id: 'co1', name: 'Test Co', admin_id: '00000000-0000-4000-8000-0000000000a1', track_overtime: false, punch_rounding: 0, alerts_enabled: true,
      alert_forgot_out: true, alert_overtime: false, forgot_out_hours: 14, ot_daily_hours: 8, digest_timezone: 'America/Toronto' }]));
    if (/\/rest\/v1\/employees/.test(url)) return j(page([{ id: 'e0', name: 'Filler', company_id: 'co1', site_id: 's1' }, { id: 'e1', name: 'Late Driver', company_id: 'co1', site_id: 's1' }]));
    if (/\/rest\/v1\/punches/.test(url)) { punchCalls.push(new URL(url).searchParams.get('offset')); return j(page(rows)); }
    if (/\/rest\/v1\/admins\?id=in/.test(url)) return j([{ id: '00000000-0000-4000-8000-0000000000a1', email: 'owner@example.test', name: 'Owner', role: 'admin', status: 'active', expires_at: null, parent_admin_id: null }]);
    if (/\/rest\/v1\/sent_alerts/.test(url)) { inserted.push(body); return j([body]); }
    return j([]);
  };
  const f = join(scratch, `pa-${tag}.ts`);
  writeFileSync(f, `globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'${SERVICE}',RESEND_API_KEY:'re_test'}[k])},serve:(h)=>{globalThis.__PA=h;}};\n` + src.replace(/^import .*$/gm, ''));
  await import(pathToFileURL(f).href);
  const r = await globalThis.__PA(new Request('https://fn/x', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SERVICE}` }, body: '{}' }));
  await r.text();
  return { inserted, punchCalls };
}
{
  const n = await runAlerts(read('supabase/functions/punch-alerts/index.ts'), 'new');
  ok('reads the punches in pages (offset 0, 1000)', JSON.stringify(n.punchCalls) === '["0","1000"]', JSON.stringify(n.punchCalls));
  ok('the forgotten clock-out after row 1000 is alerted', n.inserted.some((x) => x.alert_type === 'forgot_out' && x.emp_id === 'e1'), JSON.stringify(n.inserted));
  ok('no false alert for the employee whose punches are all closed', !n.inserted.some((x) => x.emp_id === 'e0'), JSON.stringify(n.inserted));
  if (oldPaHasBug) {
    const o = await runAlerts(OLD_PA, 'old');
    ok('origin/main missed it (the bug)', !o.inserted.some((x) => x.emp_id === 'e1'), JSON.stringify(o.inserted));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
