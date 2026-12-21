// Two follow-ups of the 2026-12-10 hours fixes:
//   1. Paid break minutes count only while the company tracks lunch breaks (track_lunch_breaks), in the
//      payroll emails (send-period-summary) and the portal (portal_get_company_payroll returns 0 when off),
//      as the admin report already did.
//   2. punch-alerts reads admins, manager_sites and employee_portal in id groups of 100, ordered and paged;
//      a failed group fails the whole list (no alert sent to half a team).
// Run: node tools/lunch-tracking-alert-reads-test.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(os.tmpdir(), 'lunch-reads-'));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function extractFn(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return null;
  let d = 0, j = src.indexOf('{', i);
  for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}' && --d === 0) break; }
  return src.slice(i, j + 1);
}

// ── 1. payroll emails
console.log('── payroll emails: paid break minutes follow track_lunch_breaks');
const sps = read('supabase/functions/send-period-summary/index.ts');
const fixedBlock = sps.slice(sps.indexOf('/* FIXED-PAID-RUNS:BEGIN'), sps.indexOf('/* FIXED-PAID-RUNS:END */'));
const f1 = join(scratch, 'sps.ts');
writeFileSync(f1, [fixedBlock, ...['suspectPair', 'dayAfter', 'paidBreakMinutes', 'totalsForPunches'].map((n) => extractFn(sps, n) || '')].join('\n')
  + '\nexport { paidBreakMinutes, totalsForPunches };\n');
const S = await import(pathToFileURL(f1).href);
ok('paidBreakMinutes: tracking off -> 0', S.paidBreakMinutes({ track_lunch_breaks: false, lunch_break_paid_minutes: 30 }) === 0);
ok('paidBreakMinutes: tracking on -> stored minutes', S.paidBreakMinutes({ track_lunch_breaks: true, lunch_break_paid_minutes: 30 }) === 30);
ok('paidBreakMinutes: no company -> 0', S.paidBreakMinutes(null) === 0);
const at = (h, m) => `2026-12-07T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;
const P = (type, h, m, br = false) => ({ type, punch_date: '2026-12-07', punched_at: at(h, m), is_break: br, is_switch: false });
// 8:00-12:00 work, 45 min break, 12:45-17:00 work = 8.25 h worked.
const day = [P('IN', 8, 0), P('OUT', 12, 0, true), P('IN', 12, 45, true), P('OUT', 17, 0)];
const tot = (co) => S.totalsForPunches(day, { breakCapMinutes: S.paidBreakMinutes(co), periodEnd: '2026-12-07' }).total;
ok('summary, tracking off with 30 stored: 8.25 h (no paid break)', Math.abs(tot({ track_lunch_breaks: false, lunch_break_paid_minutes: 30 }) - 8.25) < 0.01, String(tot({ track_lunch_breaks: false, lunch_break_paid_minutes: 30 })));
ok('summary, tracking on with 30: 8.75 h (30 min paid back)', Math.abs(tot({ track_lunch_breaks: true, lunch_break_paid_minutes: 30 }) - 8.75) < 0.01, String(tot({ track_lunch_breaks: true, lunch_break_paid_minutes: 30 })));
const rawUses = sps.split('\n').filter((l) => l.includes('lunch_break_paid_minutes') && !l.includes('co.lunch_break_paid_minutes || 0') && !/^\s*\+ '[a-z_,]+';$/.test(l));   // the hourly run's column list only names it
ok('no other place reads lunch_break_paid_minutes directly', rawUses.length === 0, rawUses.join(' | '));

// ── portal migration
console.log('── portal: portal_get_company_payroll masks the minutes');
const mig = read('supabase/migrations/20261212_portal_payroll_lunch_tracking.sql');
ok('returns 0 paid break minutes when tracking is off', /case when c\.track_lunch_breaks then c\.lunch_break_paid_minutes else 0 end/.test(mig));
ok('same columns as before (create or replace, no drop)', !/drop function/i.test(mig) && /forgot_out_hours integer\s*\)/.test(mig));
ok('grants restated: anon + service_role only', /revoke all on function public\.portal_get_company_payroll\(text\) from public, anon, authenticated;/.test(mig) && /grant execute on function public\.portal_get_company_payroll\(text\) to anon, service_role;/.test(mig));

// ── 2. punch-alerts reads
console.log('── punch-alerts: id lists read in ordered, paged groups of 100');
const pa = read('supabase/functions/punch-alerts/index.ts');
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// opts: owners (count), failOwnerGroup (index of the admins?id=in group that answers 500), withManager,
// failManagerSites, extraIds (strings added to company admin_id values, e.g. hostile ones)
async function runAlerts(opts) {
  const { owners: n = 250, failOwnerGroup = null, withManager = false, failManagerSites = false, extraIds = [] } = opts;
  const SERVICE = 'svc-key-0123456789';
  const calls = [], mails = [], marked = [], urls = [];
  const owners = Array.from({ length: n }, (_, i) => uid(i + 1));
  const last = owners[n - 1], mgr = uid(9000);
  globalThis.fetch = async (u, init = {}) => {
    const raw = String(u), url = decodeURIComponent(raw);
    urls.push(raw);
    const body = init.body ? JSON.parse(init.body) : null;
    const j = (v, st = 200) => new Response(JSON.stringify(v), { status: st, headers: { 'content-type': 'application/json' } });
    if (/api\.resend\.com/.test(url)) { mails.push(body); return j({ id: 'm' }); }
    if (/internal_secrets/.test(url)) return j([{ value: 'c'.repeat(64) }]);
    if (/\/rest\/v1\/companies/.test(url)) {
      if (!/offset=0/.test(url)) return j([]);
      const cos = owners.map((a, i) => ({ id: `co${i}`, name: `Co ${i}`, admin_id: a, alerts_enabled: i === n - 1, alert_forgot_out: true, alert_overtime: false, forgot_out_hours: 1, ot_daily_hours: 8, digest_timezone: 'America/Toronto' }));
      extraIds.forEach((x, k) => cos.push({ id: `bad${k}`, name: 'Bad', admin_id: x, alerts_enabled: false }));
      return j(cos);
    }
    if (/\/rest\/v1\/employees/.test(url)) return j([{ id: 'e1', name: 'Worker', company_id: `co${n - 1}`, site_id: 's1' }]);
    if (/\/rest\/v1\/punches/.test(url)) return j(/offset=0/.test(url) ? [{ id: 'p1', emp_id: 'e1', company_id: `co${n - 1}`, type: 'IN', punch_date: new Date().toISOString().slice(0, 10), punched_at: new Date(Date.now() - 5 * 3600e3).toISOString(), is_break: false, is_switch: false }] : []);
    if (/\/rest\/v1\/admins\?id=in/.test(url)) {
      calls.push(url);
      if (failOwnerGroup !== null && calls.length === failOwnerGroup + 1) return j({ message: 'boom' }, 500);
      if (!/offset=0/.test(url)) return j([]);
      const ids = /in\.\(([^)]*)\)/.exec(url)[1].split(',');
      return j(ids.map((id) => ({ id, email: `owner-${id.slice(-4)}@example.test`, name: 'Owner', role: 'admin', status: 'active', expires_at: null, parent_admin_id: null })));
    }
    if (/\/rest\/v1\/admins\?parent_admin_id=in/.test(url)) {
      if (!withManager || !/offset=0/.test(url) || !url.includes(last)) return j([]);
      return j([{ id: mgr, email: 'manager@example.test', name: 'Manager', role: 'manager', status: 'active', expires_at: null, parent_admin_id: last }]);
    }
    if (/\/rest\/v1\/manager_sites/.test(url)) {
      if (failManagerSites) return j({ message: 'boom' }, 500);
      return j(/offset=0/.test(url) ? [{ manager_id: mgr, site_id: 's1' }] : []);
    }
    if (/\/rest\/v1\/sent_alerts/.test(url) && init.method === 'POST') { marked.push(body); return j(Array.isArray(body) ? body : [body]); }
    return j([]);
  };
  const f = join(scratch, `pa-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(f, `globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'${SERVICE}',RESEND_API_KEY:'re_test'}[k])},serve:(h)=>{globalThis.__PA=h;}};\n` + pa.replace(/^import .*$/gm, ''));
  await import(pathToFileURL(f).href);
  const r = await globalThis.__PA(new Request('https://fn/x', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${SERVICE}` }, body: '{}' }));
  await r.text();
  const to = mails.flatMap((m) => m.to || []);
  return { status: r.status, calls, to, marked, urls, lastMail: `owner-${last.slice(-4)}@example.test` };
}
{
  const { calls, to, lastMail, status } = await runAlerts({ owners: 250 });
  const groups = calls.map((u) => /in\.\(([^)]*)\)/.exec(u)[1].split(',').length);
  ok('250 owners are read in groups of 100, 100, 50', JSON.stringify(groups) === '[100,100,50]', JSON.stringify(groups));
  ok('every group is ordered and paged', calls.every((u) => /order=id\.asc/.test(u) && /limit=1000/.test(u) && /offset=0/.test(u)));
  ok('the owner in the last group (row 250) gets the forgot-clock-out alert', status === 200 && to.includes(lastMail), `${status} ${to.join(',')}`);
}
{
  const { status, to, marked } = await runAlerts({ owners: 250, failOwnerGroup: 1 });
  ok('a failed owner group stops the run with 503', status === 503, String(status));
  ok('... nothing is marked as sent, so the next run retries', marked.length === 0, `${marked.length} insert(s)`);
  ok('... and nobody is mailed', to.length === 0, to.join(','));
}
{
  const { to, lastMail, status } = await runAlerts({ owners: 3, withManager: true });
  ok('a manager of the site is mailed with the owner', status === 200 && to.includes(lastMail) && to.includes('manager@example.test'), to.join(','));
}
{
  const { status, to, marked } = await runAlerts({ owners: 3, withManager: true, failManagerSites: true });
  ok('a failed manager_sites read stops the run with 503 and marks nothing', status === 503 && marked.length === 0 && to.length === 0, `${status} ${marked.length} ${to.join(',')}`);
}
{
  const hostile = ['x),id.not.is.null', 'a&select=*', 'null', 'abc;drop', uid(1) + ',' + uid(2)];
  const { urls, status } = await runAlerts({ owners: 3, extraIds: hostile });
  const adminUrls = urls.filter((u) => /\/rest\/v1\/admins/.test(u)).map((u) => decodeURIComponent(u));
  ok('malformed or hostile ids never reach an address', status === 200 && adminUrls.every((u) => !/not\.is|select=\*|null|drop|abc/.test(u.split('&select=')[0])), adminUrls[0]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
