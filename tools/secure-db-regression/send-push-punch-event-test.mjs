// send-push mode punch_event (admin watch, 2026-11-28), offline: the function runs against a stubbed database and a stubbed
// Expo, nothing leaves this machine. Proves who gets a punch notification and what it says:
//   only followers who may see that punch right now (active, same account, a manager only for their own site, Growth and
//   up), at most 60 an hour each, plain one-line text, English or French by the admin's language, data {type:'punch', v:1};
//   the auth gate is unchanged (plus the trigger's own secret, for punch_event only); the 60-an-hour cap is claimed in the
//   database before sending; an old or future-dated punch is not announced; no device token or secret reaches a log.
// Usage: node --test tools/secure-db-regression/send-push-punch-event-test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SVC = 'svc-key-for-tests', CRON = 'c'.repeat(64), PUSH = 'e'.repeat(64);
const src = fs.readFileSync(new URL('../../supabase/functions/send-push/index.ts', import.meta.url), 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-push-punch-'));
const file = path.join(dir, 'send-push.ts');
fs.writeFileSync(file, `globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'${SVC}'}[k])},serve:(h)=>{globalThis.__H=h;}};\n` + src);
await import(pathToFileURL(file).href);
const handler = globalThis.__H;

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P_OK = U(1), P_OLD = U(2), P_STARTER = U(3), P_NOSITE = U(4), P_NOFOLLOW = U(5), P_FUTURE = U(6);
const E1 = U(11), E2 = U(12), E3 = U(13);
const C1 = U(21), C2 = U(22), C3 = U(23), S1 = U(31), S2 = U(32), S3 = U(33);
const O = U(41), CA = U(42), M1 = U(43), M2 = U(44), SUS = U(45), OTHER = U(46), EXP = U(47), CAP = U(48), O3 = U(49), SA = U(50);
const now = Date.now(), iso = (ms) => new Date(ms).toISOString();
const db = {
  punches: {
    [P_OK]: { id: P_OK, emp_id: E1, emp_name: 'stale name', company_id: C1, site_id: S1, site_name: 'old site name', type: 'IN', punch_time: '08:02:00', punched_at: iso(now - 60e3) },
    [P_OLD]: { id: P_OLD, emp_id: E1, emp_name: 'x', company_id: C1, site_id: S1, type: 'OUT', punch_time: '01:00:00', punched_at: iso(now - 7 * 3600e3) },
    [P_STARTER]: { id: P_STARTER, emp_id: E3, emp_name: 'x', company_id: C3, site_id: S3, type: 'IN', punch_time: '09:00:00', punched_at: iso(now - 60e3) },
    [P_NOSITE]: { id: P_NOSITE, emp_id: E2, emp_name: 'x', company_id: C1, site_id: null, site_name: null, type: 'OUT', punch_time: '17:45:10', punched_at: iso(now - 60e3) },
    [P_FUTURE]: { id: P_FUTURE, emp_id: E1, emp_name: 'x', company_id: C1, site_id: S1, type: 'IN', punch_time: '23:00:00', punched_at: iso(now + 10 * 60e3) },
    [P_NOFOLLOW]: { id: P_NOFOLLOW, emp_id: U(99), emp_name: 'x', company_id: C1, site_id: S1, type: 'IN', punch_time: '09:00:00', punched_at: iso(now - 60e3) },
  },
  employees: {
    [E1]: { name: 'Ann <b>\u202eLee\n\tthe second', site_id: S1, company_id: C1 },
    [E2]: { name: 'Bob', site_id: S2, company_id: C1 },
    [E3]: { name: 'Cy', site_id: S3, company_id: C3 },
  },
  companies: { [C1]: { admin_id: O }, [C2]: { admin_id: OTHER }, [C3]: { admin_id: O3 } },
  sites: { [S1]: { name: 'Site One', company_id: C1 }, [S2]: { name: 'Site Two', company_id: C1 }, [S3]: { name: 'Three', company_id: C3 } },
  admins: {
    [O]: { id: O, role: 'admin', status: 'active', parent_admin_id: null, lang: 'en' },
    [CA]: { id: CA, role: 'admin', status: 'active', parent_admin_id: O, lang: 'fr' },
    [M1]: { id: M1, role: 'manager', status: 'active', parent_admin_id: O, lang: null },
    [M2]: { id: M2, role: 'manager', status: 'active', parent_admin_id: O, lang: 'en' },
    [SUS]: { id: SUS, role: 'admin', status: 'suspended', parent_admin_id: O, lang: 'en' },
    [OTHER]: { id: OTHER, role: 'admin', status: 'active', parent_admin_id: null, lang: 'en' },
    [EXP]: { id: EXP, role: 'admin', status: 'active', parent_admin_id: O, lang: 'en', expires_at: iso(now - 1000) },
    [CAP]: { id: CAP, role: 'admin', status: 'active', parent_admin_id: O, lang: 'en' },
    [O3]: { id: O3, role: 'admin', status: 'active', parent_admin_id: null, lang: 'en' },
    [SA]: { id: SA, role: 'super_admin', status: 'active', parent_admin_id: null, lang: 'en' },
  },
  follows: { [E1]: [O, CA, M1, M2, SUS, OTHER, EXP, CAP, SA], [E2]: [O, M1, M2], [E3]: [O3] },
  managerSites: { [M1]: [S1], [M2]: [S2] },
  rank: { [O]: 2, [O3]: 1 },
};
let calls, expo, claims, logs, claimFails = false;
const j = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(String(u)); const method = (init.method || 'GET').toUpperCase();
  if (url.hostname === 'exp.host') { expo.push(...JSON.parse(init.body)); return j({ data: [] }); }
  const t = url.pathname.replace('/rest/v1/', ''); const q = url.searchParams; const eq = (k) => (q.get(k) || '').replace(/^eq\./, '');
  const inList = (k) => (q.get(k) || '').replace(/^in\.\(|\)$/g, '').split(',');
  calls.push(`${method} ${t}?${url.searchParams}`);
  if (t === 'internal_secrets') return j([{ value: eq('key') === 'punch_push_secret' ? PUSH : CRON }]);
  // the cap is the database's: it writes first, then answers who is still under 60 (CAP has used up its hour)
  if (t === 'rpc/admin_punch_push_claim') { const b = JSON.parse(init.body); claims.push(b); return claimFails ? j({ message: 'down' }, 503) : j(b.p_admin_ids.filter((a) => a !== CAP)); }
  if (t === 'rpc/admin_plan_rank') return j(db.rank[JSON.parse(init.body).p_admin] ?? 0);
  if (t === 'punches') return j(db.punches[eq('id')] ? [db.punches[eq('id')]] : []);
  if (t === 'admin_punch_follows') return j((db.follows[eq('employee_id')] || []).map((a) => ({ admin_id: a })));
  if (t === 'employees') return j(db.employees[eq('id')] ? [db.employees[eq('id')]] : []);
  if (t === 'companies') return j(db.companies[eq('id')] ? [db.companies[eq('id')]] : []);
  if (t === 'sites') return j(db.sites[eq('id')] ? [db.sites[eq('id')]] : []);
  if (t === 'admins') return j(q.has('id') && q.get('id').startsWith('in.(') ? inList('id').map((id) => db.admins[id]).filter(Boolean) : db.admins[eq('id')] ? [db.admins[eq('id')]] : []);
  if (t === 'manager_sites') return j(inList('manager_id').filter((m) => (db.managerSites[m] || []).includes(eq('site_id'))).map((m) => ({ manager_id: m })));
  if (t === 'admin_push_tokens') return j(inList('admin_id').map((a) => ({ token: `ExponentPushToken[dev-${a}]` })));
  return j([]);
};
for (const k of ['log', 'error', 'warn']) { const orig = console[k]; console[k] = (...a) => { logs.push(a.join(' ')); if (process.env.VERBOSE) orig(...a); }; }

async function call(body, auth = `Bearer ${SVC}`) {
  calls = []; expo = []; claims = []; logs = [];
  const r = await handler(new Request('https://fn/send-push', { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) }));
  return { status: r.status, body: await r.json().catch(() => null) };
}
const deviceOf = (m) => /dev-(.+)\]$/.exec(m.to)[1];

test('the auth gate is unchanged: no bearer, the public key, a wrong secret', async () => {
  for (const auth of [null, 'Bearer anon-public-key', `Bearer ${'d'.repeat(64)}`]) {
    const r = await call({ mode: 'punch_event', punch_id: P_OK }, auth);
    assert.equal(r.status, 401);
    assert.equal(expo.length, 0);
    assert.ok(!calls.some((c) => /punches|admin_punch_follows/.test(c)));
  }
});

test('the cron secret is accepted for punch_event too', async () => {
  const r = await call({ mode: 'punch_event', punch_id: P_OK }, `Bearer ${CRON}`);
  assert.equal(r.status, 200);
  assert.ok(expo.length > 0);
});

test('only followers who may see the punch now are notified, in their language', async () => {
  const r = await call({ mode: 'punch_event', punch_id: P_OK });
  assert.equal(r.status, 200);
  assert.deepEqual(expo.map(deviceOf).sort(), [CA, M1, O].sort());
  const en = expo.find((m) => deviceOf(m) === O), fr = expo.find((m) => deviceOf(m) === CA);
  assert.equal(en.title, 'Ann <b> Lee the second');
  assert.equal(en.body, 'Clocked in · Site One · 08:02');
  assert.equal(fr.body, 'Arrivée · Site One · 08:02');
  assert.deepEqual(en.data, { type: 'punch', v: 1 });
  for (const m of expo) assert.ok(!/[\u0000-\u001f\u202e]/.test(m.title + m.body));
  // the cap is claimed in the database for exactly the admins who may see the punch, before anything is sent
  assert.equal(claims.length, 1);
  assert.deepEqual([...claims[0].p_admin_ids].sort(), [CA, CAP, M1, O].sort());
  assert.equal(claims[0].p_punch, P_OK);
  assert.ok(!calls.some((c) => c.startsWith('POST audit_log') || c.startsWith('GET audit_log')));
});

test('a punch without a site counts at the employee\'s own site (manager of that site only)', async () => {
  const r = await call({ mode: 'punch_event', punch_id: P_NOSITE });
  assert.equal(r.status, 200);
  assert.deepEqual(expo.map(deviceOf).sort(), [M2, O].sort());
  assert.equal(expo.find((m) => deviceOf(m) === O).body, 'Clocked out · Site Two · 17:45');
});

test('under Growth nobody is notified', async () => {
  const r = await call({ mode: 'punch_event', punch_id: P_STARTER });
  assert.equal(r.status, 200);
  assert.equal(expo.length, 0);
  assert.equal(claims.length, 0);
});

test('an old punch is not announced', async () => {
  const r = await call({ mode: 'punch_event', punch_id: P_OLD });
  assert.equal(r.status, 200);
  assert.equal(expo.length, 0);
});

test('no follower, unknown punch, bad id', async () => {
  assert.equal((await call({ mode: 'punch_event', punch_id: P_NOFOLLOW })).body.sent, 0);
  assert.equal((await call({ mode: 'punch_event', punch_id: U(777) })).body.sent, 0);
  assert.equal(expo.length, 0);
  for (const bad of ['x', `${P_OK}&select=*`, null, 42, [P_OK]]) {
    const r = await call({ mode: 'punch_event', punch_id: bad });
    assert.equal(r.status, 400);
    assert.ok(!calls.some((c) => c.startsWith('GET punches')));
  }
});

test('recipients and text never come from the request', async () => {
  const r = await call({ mode: 'punch_event', punch_id: P_OK, admin_ids: [OTHER], title: 'Pay me', body: 'evil', data: { type: 'x' } });
  assert.equal(r.status, 200);
  assert.ok(!expo.some((m) => deviceOf(m) === OTHER || m.title === 'Pay me' || m.body === 'evil'));
});

test('no device token or secret in any log line', async () => {
  await call({ mode: 'punch_event', punch_id: P_OK });
  assert.ok(logs.every((l) => !l.includes('ExponentPushToken') && !l.includes(CRON) && !l.includes(PUSH) && !l.includes(SVC)));
});

test('the trigger\'s own secret runs punch_event and nothing else', async () => {
  const ok = await call({ mode: 'punch_event', punch_id: P_OK }, `Bearer ${PUSH}`);
  assert.equal(ok.status, 200);
  assert.ok(expo.length > 0);
  for (const body of [{ admin_ids: [O], title: 'T', body: 'B' }, { employee_ids: [E1], title: 'T', body: 'B' }, { action: 'auth_probe' }, { action: 'test' }, { mode: 'other' },
    { mode: 'punch_event', action: 'test' }, { mode: 'punch_event', action: 'auth_probe' }, { mode: 'punch_event', punch_id: P_OK, action: 'test' }]) {
    const r = await call(body, `Bearer ${PUSH}`);
    assert.equal(r.status, 401, JSON.stringify(body));
    assert.equal(expo.length, 0);
    assert.ok(!calls.some((c) => /admin_push_tokens|employee_push_tokens|punches/.test(c)));
  }
});

test('the cron secret still runs everything, the service key too', async () => {
  assert.equal((await call({ action: 'auth_probe' }, `Bearer ${CRON}`)).status, 200);
  assert.equal((await call({ admin_ids: [O], title: 'T', body: 'B' }, `Bearer ${CRON}`)).status, 200);
  assert.equal((await call({ action: 'auth_probe' })).status, 200);
});

test('a punch dated more than 5 minutes ahead is not announced', async () => {
  const r = await call({ mode: 'punch_event', punch_id: P_FUTURE });
  assert.equal(r.status, 200);
  assert.equal(expo.length, 0);
  assert.equal(claims.length, 0);
});

test('when the cap cannot be checked, nothing is sent (503)', async () => {
  claimFails = true;
  try {
    const r = await call({ mode: 'punch_event', punch_id: P_OK });
    assert.equal(r.status, 503);
    assert.equal(expo.length, 0);
  } finally { claimFails = false; }
});
