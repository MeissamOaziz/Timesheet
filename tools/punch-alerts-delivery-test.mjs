// punch-alerts, delivery of the team email (audit 2026-12-19, A7 + A5/A6), offline: the real handler with a stubbed
// database, stubbed Resend and stubbed waits. Nothing leaves this process.
//   a  Resend 429 (Retry-After 2 s, or 30 s capped at 5 s) or a network error, then 200: one email each, ok true
//   b  every team email of a company fails: that run's claims are given back (DELETE by alert_type + ref_key), ok false,
//      (company_id on every DELETE), and the next run, with Resend healthy, emails those alerts to the team; the
//      employee is reminded once in all (their 'forgot_out_emp' claim is never released); another company keeps its claims
//   c  one of two team members fails: claims kept, ok false
//   d  a 422 is not retried (one attempt); a team that failed only with permanent errors (422, 403) keeps its claims,
//      one retryable error among the failures (nobody reached) releases them
//   e  no e-mail address in any console.error line (Resend's error text carries the recipient)
//   and: the waits of one run stay within the 20 s budget, then no more retries; a failed release is logged, the run goes on
// Usage: node tools/punch-alerts-delivery-test.mjs   (PA_FILE=<path> runs it against another copy of the function)
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';

process.env.TZ = 'UTC';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = process.env.PA_FILE || join(ROOT, 'supabase/functions/punch-alerts/index.ts');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.now();
const iso = (hAgo) => new Date(NOW - hAgo * 3600000).toISOString();
let db, sent, calls, delivered, deletes, sleeps, plans, pushes, allMails;
const logged = [];

// One company: an owner, optional co-admins, an employee still clocked in after 20 h (forgot_out) and, with ot, an
// employee who worked 11 h two days ago (ot_daily).
function company(n, { coAdmins = 0, ot = false } = {}) {
  const coId = id(n), ownerId = id(100 + n);
  const owner = { id: ownerId, email: `owner${n}@example.test`, name: `Owner ${n}`, role: 'owner', status: 'active', expires_at: null, parent_admin_id: null, mute_manager_alerts: false };
  const admins = [owner];
  for (let k = 1; k <= coAdmins; k++) admins.push({ id: id(100 + n * 10 + k + 1000), email: `co${n}-${k}@example.test`, name: `Co ${n}-${k}`, role: 'co_admin', status: 'active', expires_at: null, parent_admin_id: ownerId, mute_manager_alerts: false });
  const forgotEmp = { id: id(200 + n), name: `Forgot ${n}`, company_id: coId, site_id: null, fixed_paid_minutes: null, fixed_paid_from: null };
  const employees = [forgotEmp];
  const forgotPunch = { id: id(300 + n), emp_id: forgotEmp.id, company_id: coId, type: 'IN', punch_date: iso(20).slice(0, 10), punched_at: iso(20), is_break: false, is_switch: false };
  const punches = [forgotPunch];
  const keys = [{ alert_type: 'forgot_out', ref_key: forgotPunch.id }];
  if (ot) {
    const otEmp = { id: id(400 + n), name: `Over ${n}`, company_id: coId, site_id: null, fixed_paid_minutes: null, fixed_paid_from: null };
    employees.push(otEmp);
    const d = iso(44).slice(0, 10);
    punches.push({ id: id(500 + n), emp_id: otEmp.id, company_id: coId, type: 'IN', punch_date: d, punched_at: iso(44), is_break: false, is_switch: false },
      { id: id(600 + n), emp_id: otEmp.id, company_id: coId, type: 'OUT', punch_date: d, punched_at: iso(33), is_break: false, is_switch: false });
    keys.push({ alert_type: 'ot_daily', ref_key: `${otEmp.id}|${d}` });
  }
  return {
    n, admins, keys, addrs: admins.map((a) => a.email),
    row: { id: coId, name: `Co ${n}`, admin_id: ownerId, track_overtime: ot, punch_rounding: 0, alerts_enabled: true, alert_forgot_out: true, alert_overtime: true, forgot_out_hours: 14, ot_daily_hours: 8, digest_timezone: 'America/Toronto' },
    employees, punches, portal: [{ employee_id: forgotEmp.id, email: `emp${n}@example.test` }],
  };
}
function reset(cos) {
  db = { companies: cos.map((c) => c.row), employees: cos.flatMap((c) => c.employees), punches: cos.flatMap((c) => c.punches),
    admins: cos.flatMap((c) => c.admins), portal: cos.flatMap((c) => c.portal), failDelete: false };
  sent = new Set(); plans = {}; pushes = []; allMails = [];
  newRun();
}
function newRun() { calls = {}; delivered = {}; deletes = []; sleeps = []; }

// ── stubs ────────────────────────────────────────────────────────────────────────────────────────────────────────
const SERVICE = 'test-service-key-not-a-real-one-000000000000';
const ENV = { SUPABASE_URL: 'http://db.invalid', SUPABASE_SERVICE_ROLE_KEY: SERVICE, RESEND_API_KEY: 're_test_stub', TEAM_INBOX: 'team@example.test' };
let handler = null;
globalThis.Deno = { env: { get: (k) => ENV[k] }, serve: (h) => { handler = h; } };
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => { if (typeof ms === 'number' && ms > 0) sleeps.push(ms); return realSetTimeout(fn, 0, ...a); };
const j = (x, s = 200) => new Response(JSON.stringify(x), { status: s, headers: { 'content-type': 'application/json' } });
const inList = (v) => (/^in\.\((.*)\)$/.exec(v || '') || [, ''])[1].split(',').filter(Boolean);
globalThis.fetch = async (u, init = {}) => {
  const url = String(u);
  if (url === 'https://api.resend.com/emails') {
    const mail = JSON.parse(init.body); const to = mail.to[0];
    const k = calls[to] = (calls[to] || 0) + 1;
    allMails.push({ to, ok: false });
    const plan = plans[to] || [];
    const step = plan.length ? plan[Math.min(k, plan.length) - 1] : { status: 200 };
    if (step === 'throw') throw new TypeError(`fetch failed: connection reset while sending to ${to}`);
    if (step.status === 200) { allMails[allMails.length - 1].ok = true; (delivered[to] || (delivered[to] = [])).push(mail); return j({ id: 'stub' }); }
    return new Response(step.body ?? JSON.stringify({ message: `rejected ${to} for now` }),
      { status: step.status, headers: step.retryAfter ? { 'retry-after': step.retryAfter } : {} });
  }
  if (url.includes('/functions/v1/send-push')) { pushes.push(JSON.parse(init.body)); return j({ ok: true }); }
  const m = /\/rest\/v1\/([a-z_]+)\??(.*)$/.exec(url);
  if (!m) return j([]);
  const [, table, qs] = m; const q = new URLSearchParams(qs);
  if (Number(q.get('offset') || 0) > 0) return j([]);
  const method = init.method || 'GET';
  if (table === 'sent_alerts' && method === 'POST') {
    const b = JSON.parse(init.body); const key = `${b.alert_type}\u0000${b.ref_key}`;
    if (sent.has(key)) return j([]);
    sent.add(key); return j([b], 201);
  }
  if (table === 'sent_alerts' && method === 'DELETE') {
    const d = { alert_type: (q.get('alert_type') || '').replace(/^eq\./, ''), ref_key: (q.get('ref_key') || '').replace(/^eq\./, ''), company_id: (q.get('company_id') || '').replace(/^eq\./, '') };
    deletes.push(d);
    if (db.failDelete) return j({ message: 'stub failure' }, 500);
    sent.delete(`${d.alert_type}\u0000${d.ref_key}`);
    return new Response(null, { status: 204 });
  }
  if (method !== 'GET') { deletes.push({ unexpected: `${method} ${table}` }); return j([]); }
  if (table === 'companies') return j(db.companies);
  if (table === 'employees') return j(db.employees);
  if (table === 'punches') return j(db.punches);
  if (table === 'admins') {
    if (q.get('id')) { const ids = inList(q.get('id')); return j(db.admins.filter((a) => ids.includes(a.id))); }
    const ps = inList(q.get('parent_admin_id')); return j(db.admins.filter((a) => a.parent_admin_id && ps.includes(a.parent_admin_id) && a.status === 'active'));
  }
  if (table === 'employee_portal') { const ids = inList(q.get('employee_id')); return j(db.portal.filter((p) => ids.includes(p.employee_id)).map((p) => ({ ...p, status: 'active' }))); }
  return j([]);   // internal_secrets, manager_sites
};
const origErr = console.error;
console.error = (...a) => { logged.push(a.map(String).join(' ')); };

// ── load the real function ───────────────────────────────────────────────────────────────────────────────────────
const src = readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');
const tmp = join(mkdtempSync(join(os.tmpdir(), 'pa-delivery-')), 'pa.ts');
writeFileSync(tmp, src.replace(/^import .*$/gm, ''));
await import(pathToFileURL(tmp).href);
if (typeof handler !== 'function') { console.log('  FAIL  the function registered a handler'); process.exit(1); }
async function run() {
  newRun();
  const r = await handler(new Request('http://x/punch-alerts', { method: 'POST', headers: { Authorization: `Bearer ${SERVICE}` }, body: '{}' }));
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}
const okMails = (addr) => allMails.filter((m) => m.to === addr && m.ok).length;               // whole scenario, every run
const empPushes = (n) => pushes.filter((p) => (p.employee_ids || []).includes(id(200 + n))).length;
const adminPushes = (adminId) => pushes.filter((p) => (p.admin_ids || []).includes(adminId)).length;
const keyStr = (k) => `${k.alert_type}:${k.ref_key}`;
const sameKeys = (a, b) => JSON.stringify(a.map(keyStr).sort()) === JSON.stringify(b.map(keyStr).sort());

// ── a: transient failure, then success ──────────────────────────────────────────────────────────────────────────
console.log('\n── a: 429 / network error, then 200');
{
  const c1 = company(1), c2 = company(2), c3 = company(3);
  reset([c1, c2, c3]);
  plans['owner1@example.test'] = [{ status: 429, retryAfter: '2' }, { status: 200 }];
  plans['owner2@example.test'] = [{ status: 429, retryAfter: '30' }, { status: 200 }];
  plans['owner3@example.test'] = ['throw', { status: 200 }];
  const { status, body } = await run();
  ok('a: answers 200, ok true, nothing failed, nothing released', status === 200 && body.ok === true && body.failed === 0 && body.emailed === 3 && (body.released ?? 0) === 0, JSON.stringify(body));
  ok('a: each owner got exactly one email, after two tries', [1, 2, 3].every((n) => calls[`owner${n}@example.test`] === 2 && delivered[`owner${n}@example.test`]?.length === 1), JSON.stringify(calls));
  ok('a: waited Retry-After 2 s, Retry-After 30 s capped at 5 s, 1 s after the network error', JSON.stringify([...sleeps].sort((x, y) => x - y)) === '[1000,2000,5000]', JSON.stringify(sleeps));
  ok('a: no claim released', deletes.length === 0, JSON.stringify(deletes));
  ok('a: nothing failing: each employee reminded once (one email, one push) on the first run', [1, 2, 3].every((n) => okMails(`emp${n}@example.test`) === 1 && empPushes(n) === 1),
    JSON.stringify(pushes.map((p) => p.employee_ids || p.admin_ids)));
  const r2 = await run();
  ok('a: a second run reminds nobody again', r2.body.fresh === 0 && [1, 2, 3].every((n) => okMails(`emp${n}@example.test`) === 1 && empPushes(n) === 1), JSON.stringify(r2.body));
}

// ── b: every team email of a company fails ──────────────────────────────────────────────────────────────────────
console.log('\n── b: the whole team fails, then the next run');
{
  const c4 = company(4, { coAdmins: 1, ot: true }), c5 = company(5);
  reset([c4, c5]);
  for (const a of c4.addrs) plans[a] = [{ status: 500 }];
  const { status, body } = await run();
  ok('b: answers 200 with ok false, failed 2, released 2', status === 200 && body.ok === false && body.failed === 2 && body.released === 2 && body.emailed === 1, JSON.stringify(body));
  ok('b: each failing address was tried 3 times', c4.addrs.every((a) => calls[a] === 3), JSON.stringify(calls));
  ok('b: the DELETEs are exactly that company\'s two claims (forgot_out + ot_daily)', sameKeys(deletes.filter((d) => !d.unexpected), c4.keys) && !deletes.some((d) => d.unexpected), JSON.stringify(deletes));
  ok('b: every DELETE also names the company', deletes.length > 0 && deletes.every((d) => d.company_id === c4.row.id), JSON.stringify(deletes));
  ok('b: the employee\'s own claim is never released', !deletes.some((d) => /emp/.test(d.alert_type || '')) && [...sent].some((k) => k === `forgot_out_emp\u0000${c4.keys[0].ref_key}`), JSON.stringify([...sent]));
  ok('b: the healthy company got its email and kept its claim', delivered['owner5@example.test']?.length === 1 && sent.has(`forgot_out\u0000${c5.keys[0].ref_key}`));
  plans = {};
  const r2 = await run();
  ok('b: next run, Resend healthy: those alerts are fresh again and emailed to the team', r2.body.ok === true && r2.body.fresh === 2 && r2.body.released === 0
    && c4.addrs.every((a) => delivered[a]?.length === 1 && /Forgot 4/.test(delivered[a][0].html) && /Over 4/.test(delivered[a][0].html)), JSON.stringify(r2.body));
  ok('b: the healthy company is not emailed again', !delivered['owner5@example.test'], JSON.stringify(calls));
  ok('b: the claims are held again', c4.keys.every((k) => sent.has(`${k.alert_type}\u0000${k.ref_key}`)));
  ok('b: over both runs the employee got exactly one reminder email and one push', okMails('emp4@example.test') === 1 && calls['emp4@example.test'] === undefined && empPushes(4) === 1,
    `mails ${okMails('emp4@example.test')} pushes ${empPushes(4)}`);
  ok('b: the team push went out again with the retried email', adminPushes(c4.admins[0].id) === 2 && adminPushes(c4.admins[1].id) === 2);
}

// ── c: one of two team members fails ────────────────────────────────────────────────────────────────────────────
console.log('\n── c: one of two fails');
{
  const c6 = company(6, { coAdmins: 1 });
  reset([c6]);
  plans['owner6@example.test'] = [{ status: 500 }];
  const { body } = await run();
  ok('c: ok false, failed 1, emailed 1, nothing released', body.ok === false && body.failed === 1 && body.emailed === 1 && body.released === 0, JSON.stringify(body));
  ok('c: no DELETE', deletes.length === 0, JSON.stringify(deletes));
  plans = {};
  const r2 = await run();
  ok('c: next run sends nothing again (claim kept)', r2.body.fresh === 0 && Object.keys(calls).length === 0, JSON.stringify(r2.body));
}

// ── d: 422 is final ─────────────────────────────────────────────────────────────────────────────────────────────
console.log('\n── d: 422');
{
  const c7 = company(7);
  reset([c7]);
  plans['owner7@example.test'] = [{ status: 422, body: JSON.stringify({ message: 'Invalid `to` field: owner7@example.test' }) }];
  const { body } = await run();
  ok('d: exactly one attempt, no wait', calls['owner7@example.test'] === 1 && sleeps.length === 0, JSON.stringify(calls));
  ok('d: ok false, failed 1', body.ok === false && body.failed === 1, JSON.stringify(body));
}

// ── permanent errors only: claims kept; one retryable error among them: released ────────────────────────────────
console.log('\n── permanent-only failure');
{
  const c11 = company(11, { coAdmins: 1 });
  reset([c11]);
  plans['owner11@example.test'] = [{ status: 422 }];
  plans['co11-1@example.test'] = [{ status: 403 }];
  const { body } = await run();
  ok('permanent only (422 + 403): no DELETE, released 0, ok false, failed 2', deletes.length === 0 && body.released === 0 && body.ok === false && body.failed === 2, JSON.stringify(body));
  ok('permanent only: the claim is kept', sent.has(`forgot_out\u0000${c11.keys[0].ref_key}`));
}
{
  const c12 = company(12, { coAdmins: 1 });
  reset([c12]);
  plans['owner12@example.test'] = [{ status: 422 }];
  plans['co12-1@example.test'] = [{ status: 500 }];
  const { body } = await run();
  ok('mixed (422 + 500, nobody reached): the claim is released', body.released === 1 && sameKeys(deletes, c12.keys), JSON.stringify(body));
}

// ── retry budget: 20 s of waits per run, then no more retries ───────────────────────────────────────────────────
console.log('\n── retry budget');
{
  const c8 = company(8, { coAdmins: 5 });
  reset([c8]);
  for (const a of c8.addrs) plans[a] = [{ status: 503 }];
  const { body } = await run();
  const tries = c8.addrs.map((a) => calls[a]);
  ok('budget: waits add up to exactly 20 s (budget reset for this run)', sleeps.reduce((s, x) => s + x, 0) === 20000, JSON.stringify(sleeps));
  ok('budget: the first five tried 3 times, the sixth once', JSON.stringify(tries) === '[3,3,3,3,3,1]', JSON.stringify(tries));
  ok('budget: all six counted as failed', body.failed === 6 && body.ok === false, JSON.stringify(body));
}

// ── a failed release is logged and the run goes on ──────────────────────────────────────────────────────────────
console.log('\n── release fails');
{
  const c9 = company(9), c10 = company(10);
  reset([c9, c10]);
  plans['owner9@example.test'] = [{ status: 500 }];
  db.failDelete = true;
  const before = logged.length;
  const { status, body } = await run();
  ok('release fails: logged, released 0, the next company still emailed', status === 200 && body.released === 0 && deletes.length === 1
    && logged.slice(before).some((l) => /claim release failed/.test(l)) && delivered['owner10@example.test']?.length === 1, JSON.stringify(body));
}

// ── e: logs ─────────────────────────────────────────────────────────────────────────────────────────────────────
console.log('\n── e: logs');
ok('e: send failures were logged', logged.some((l) => /send failed/.test(l)), String(logged.length));
ok('e: no e-mail address in any console.error line', !logged.some((l) => /@/.test(l)), logged.filter((l) => /@/.test(l)).join(' | ').slice(0, 300));

console.error = origErr;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
