// Test for the QuickBooks hours connection (supabase/functions/qbo): what it refuses and what it sends.
//
//   node tools/qbo-test.mjs
//
// Runs the function's code in this process against a fake database (PostgREST subset) and a fake Intuit.
// Nothing is deployed, nothing real is touched, no network leaves the process. No real token or secret exists here:
// every value below is made up for this run. Prints "N passed, M failed" last; exit code 1 on any failure.
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== '' ? '  -> ' + String(detail).slice(0, 300) : '')); }
}
const rnd = (n = 12) => randomBytes(n).toString('hex');
const uuid = () => crypto.randomUUID();
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ── environment ──────────────────────────────────────────────────────────────────────────────────────────────
const BASE = 'https://test-project.supabase.co';
process.env.SUPABASE_URL = BASE;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'svc-' + rnd();
process.env.QBO_CLIENT_ID = 'client-' + rnd(6);
process.env.QBO_CLIENT_SECRET = 'secret-' + rnd();
process.env.QBO_TOKEN_KEY = 'tokenkey-' + rnd(24);
process.env.QBO_REALM_KEY = 'realmkey-' + rnd(24);
process.env.QBO_ENVIRONMENT = 'sandbox';
process.env.QBO_REDIRECT_URI = 'https://www.punchclock.ca/app/qbo/';
delete process.env.QBO_PILOT_ADMINS;
process.env.QBO_OPEN_TO_ALL = '1';

// ── fake database ────────────────────────────────────────────────────────────────────────────────────────────
const T = { admins: [], companies: [], employees: [], audit_log: [], qbo_connections: [], qbo_oauth_states: [], qbo_employee_map: [], qbo_time_sends: [], qbo_send_batches: [], qbo_hour_edits: [] };
const UNIQUE = {
  qbo_connections: [['company_id']], qbo_oauth_states: [['state_hash']],
  qbo_employee_map: [['company_id', 'realm_hash', 'emp_id'], ['company_id', 'realm_hash', 'qbo_employee_id']],
  qbo_time_sends: [['company_id', 'realm_hash', 'emp_id', 'work_date']],
  qbo_hour_edits: [['company_id', 'emp_id', 'work_date']],
};
let seq = 1;
const sessions = new Map();   // token -> { admin_id, expires_at }
const plans = new Map();      // admin id -> rank
const mfa = new Map();        // admin id -> 'enrolled' | 'must_enroll' | 'none' (default 'none')
let dbDown = false;
let dayTotalsFor = () => ({ track_overtime: false, employees: [] });
const dbLog = [];

function parseFilters(params) {
  const fs = [];
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    if (k === 'or') {
      const inner = v.replace(/^\(|\)$/g, '').split(',').map((p) => { const [col, ...rest] = p.split('.'); return [col, rest.join('.')]; });
      fs.push((r) => inner.some(([c, e]) => test(r, c, e)));
    } else fs.push((r) => test(r, k, v));
  }
  return fs;
}
function test(r, col, expr) {
  const i = expr.indexOf('.'); const op = expr.slice(0, i); const val = expr.slice(i + 1);
  const cur = r[col];
  const s = cur === null || cur === undefined ? null : String(cur);
  switch (op) {
    case 'eq': return s === val;
    case 'neq': return s !== val;
    case 'is': return val === 'null' ? s === null : s === val;
    case 'gt': return s !== null && s > val;
    case 'gte': return s !== null && s >= val;
    case 'lt': return s !== null && s < val;
    case 'lte': return s !== null && s <= val;
    case 'like': return s !== null && new RegExp('^' + val.replace(/\*/g, '.*') + '$').test(s);
    case 'in': return val.replace(/^\(|\)$/g, '').split(',').includes(s);
    default: throw new Error('fake db: unknown op ' + op);
  }
}
function violates(table, row, except) {
  for (const cols of UNIQUE[table] || []) {
    if (T[table].some((x) => x !== except && cols.every((c) => String(x[c]) === String(row[c])))) return true;
  }
  return false;
}
function rest(method, url, body, prefer) {
  const u = new URL(url);
  const table = u.pathname.replace('/rest/v1/', '');
  dbLog.push({ method, table, query: u.search });
  if (!T[table]) return [404, { message: 'no table' }];
  const fs = parseFilters(u.searchParams);
  const match = (r) => fs.every((f) => f(r));
  const rep = (prefer || '').includes('return=representation');
  if (method === 'GET') {
    let rows = T[table].filter(match);
    const off = Number(u.searchParams.get('offset') || 0); if (off) rows = rows.slice(off);
    const lim = u.searchParams.get('limit'); if (lim) rows = rows.slice(0, Number(lim));
    return [200, rows.map((r) => ({ ...r }))];
  }
  if (method === 'POST') {
    const list = Array.isArray(body) ? body : [body];
    const out = [];
    for (const b of list) {
      const row = { ...b };
      if (table === 'qbo_time_sends' || table === 'qbo_send_batches' || table === 'audit_log') row.id = seq++;
      if (table === 'audit_log') row.at = new Date().toISOString();
      if (table === 'qbo_oauth_states' && !row.created_at) row.created_at = new Date().toISOString();
      if (table === 'qbo_send_batches') row.created_at = new Date().toISOString();
      if (u.searchParams.get('on_conflict') && (prefer || '').includes('merge-duplicates')) {
        const key = u.searchParams.get('on_conflict');
        const ex = T[table].find((x) => key.split(',').every((c) => String(x[c]) === String(row[c])));
        if (ex) { Object.assign(ex, row); out.push(ex); continue; }
      }
      if (violates(table, row)) return [409, { code: '23505' }];
      T[table].push(row); out.push(row);
    }
    return [201, rep ? out.map((r) => ({ ...r })) : ''];
  }
  if (method === 'PATCH') {
    const rows = T[table].filter(match);
    for (const r of rows) { const next = { ...r, ...body }; if (violates(table, next, r)) return [409, { code: '23505' }]; Object.assign(r, body); }
    return [200, rep ? rows.map((r) => ({ ...r })) : ''];
  }
  if (method === 'DELETE') {
    T[table] = T[table].filter((r) => !match(r));
    return [204, ''];
  }
  return [405, ''];
}

// ── fake Intuit ──────────────────────────────────────────────────────────────────────────────────────────────
const Q = {
  codes: new Map(),        // auth code -> realm
  refresh: new Map(),      // refresh token -> { realm, live }
  access: new Map(),       // access token -> { realm, exp }
  employees: { },          // realm -> [{Id, DisplayName}]
  activities: new Map(),   // id -> { realm, SyncToken, body }
  requestIds: new Map(),   // realm|requestid -> response
  refreshCalls: 0, revokes: [], creates: 0, failNextCreateAfterSaving: false, refreshDelay: 0, garbleRead: false,
};
let nextTa = 100;
function issue(realm) {
  const access = 'acc-' + rnd(), refresh = 'ref-' + rnd();
  Q.access.set(access, { realm, exp: Date.now() + 3600000 });
  Q.refresh.set(refresh, { realm, live: true });
  return { access_token: access, refresh_token: refresh, expires_in: 3600, x_refresh_token_expires_in: 8640000, token_type: 'bearer' };
}
async function intuit(method, url, headers, body) {
  const u = new URL(url);
  if (u.href.startsWith('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer')) {
    if (headers.Authorization !== 'Basic ' + btoa(`${process.env.QBO_CLIENT_ID}:${process.env.QBO_CLIENT_SECRET}`)) return [401, { error: 'invalid_client' }];
    const f = new URLSearchParams(body);
    if (f.get('grant_type') === 'authorization_code') {
      const realm = Q.codes.get(f.get('code'));
      if (!realm || f.get('redirect_uri') !== process.env.QBO_REDIRECT_URI) return [400, { error: 'invalid_grant' }];
      Q.codes.delete(f.get('code'));
      return [200, issue(realm)];
    }
    if (f.get('grant_type') === 'refresh_token') {
      Q.refreshCalls++;
      if (Q.refreshDelay) await new Promise((r) => setTimeout(r, Q.refreshDelay));
      const rt = Q.refresh.get(f.get('refresh_token'));
      if (!rt || !rt.live) return [400, { error: 'invalid_grant' }];
      rt.live = false;               // rolls over: the old one is dead
      return [200, issue(rt.realm)];
    }
    return [400, { error: 'unsupported_grant_type' }];
  }
  if (u.href === 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke') {
    const tok = JSON.parse(body).token;
    Q.revokes.push(tok);
    const rt = Q.refresh.get(tok); if (rt) rt.live = false;
    for (const [a, v] of Q.access) if (rt && v.realm === rt.realm) Q.access.delete(a);
    return [200, {}];
  }
  const m = /^https:\/\/sandbox-quickbooks\.api\.intuit\.com\/v3\/company\/([0-9]+)\/(.*)$/.exec(u.origin + u.pathname);
  if (!m) return [404, {}];
  const realm = m[1], rest_ = m[2];
  const at = Q.access.get((headers.Authorization || '').replace('Bearer ', ''));
  if (!at || at.realm !== realm || at.exp < Date.now()) return [401, { fault: 'auth' }];
  const ci = /^companyinfo\/([0-9]+)$/.exec(rest_);
  if (ci) return ci[1] === realm ? [200, { CompanyInfo: { Id: realm, CompanyName: 'Secret Co' } }] : [400, { Fault: { Error: [{ code: '610' }] } }];
  if (rest_ === 'query') {
    return [200, { QueryResponse: { Employee: (Q.employees[realm] || []).map((e) => ({ ...e, Active: true })) } }];
  }
  if (rest_ === 'timeactivity') {
    if (Q.busyOnce) { Q.busyOnce = false; return [429, {}]; }
    const b = JSON.parse(body);
    const rid = u.searchParams.get('requestid');
    if (rid && rid.length > 50) return [400, { Fault: { Error: [{ code: '2020' }] } }];
    const key = realm + '|' + rid;
    if (rid && Q.requestIds.has(key)) return [200, Q.requestIds.get(key)];
    if (u.searchParams.get('operation') === 'delete') {
      const a = Q.activities.get(b.Id);
      if (!a || a.realm !== realm) return [400, { Fault: { Error: [{ code: '610' }] } }];
      if (a.SyncToken !== b.SyncToken) return [400, { Fault: { Error: [{ code: '5010' }] } }];
      Q.activities.delete(b.Id);
      const res = { TimeActivity: { Id: b.Id, status: 'Deleted' } }; if (rid) Q.requestIds.set(key, res); return [200, res];
    }
    if (!(Q.employees[realm] || []).some((e) => e.Id === b.EmployeeRef?.value)) return [400, { Fault: { Error: [{ code: '2500', Message: 'Invalid Reference Id: employee Jane Secret' }] } }];
    if (b.Id) {
      const a = Q.activities.get(b.Id);
      if (!a || a.realm !== realm) return [400, { Fault: { Error: [{ code: '610' }] } }];
      if (a.SyncToken !== b.SyncToken) return [400, { Fault: { Error: [{ code: '5010' }] } }];
      a.SyncToken = String(Number(a.SyncToken) + 1); a.body = b.sparse ? { ...a.body, ...b } : b;
      const res = { TimeActivity: { Id: b.Id, SyncToken: a.SyncToken } }; if (rid) Q.requestIds.set(key, res); return [200, res];
    }
    const id = String(nextTa++);
    Q.activities.set(id, { realm, SyncToken: '0', body: b }); Q.creates++;
    const res = { TimeActivity: { Id: id, SyncToken: '0' } };
    if (rid) Q.requestIds.set(key, res);
    if (Q.failNextCreateAfterSaving) { Q.failNextCreateAfterSaving = false; return [503, {}]; }
    return [200, res];
  }
  const g = /^timeactivity\/([0-9]+)$/.exec(rest_);
  if (g) {
    if (Q.garbleRead) return [200, { unexpected: true }];
    const a = Q.activities.get(g[1]);
    if (!a || a.realm !== realm) return [400, { Fault: { Error: [{ code: '610' }] } }];
    return [200, { TimeActivity: { ...a.body, Id: g[1], SyncToken: a.SyncToken } }];
  }
  return [404, {}];
}

// ── fetch stub ───────────────────────────────────────────────────────────────────────────────────────────────
const outbound = [];
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const headers = { ...(init.headers || {}) };
  const body = init.body === undefined ? undefined : String(init.body);
  outbound.push({ url, method, body: body || '' });
  const reply = (status, j) => new Response(j === '' ? null : JSON.stringify(j), { status, headers: { 'Content-Type': 'application/json' } });
  if (url.startsWith(BASE)) {
    if (headers.Authorization !== `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`) return reply(401, { message: 'no key' });
    if (dbDown) return reply(503, { message: 'down' });
    if (url === `${BASE}/rest/v1/rpc/_admin_session_lookup`) {
      const s = sessions.get(JSON.parse(body).p_token);
      return reply(200, s ? [s] : []);
    }
    if (url === `${BASE}/rest/v1/rpc/_admin_mfa_state`) return reply(200, mfa.get(JSON.parse(body).p_admin) ?? 'none');
    if (url === `${BASE}/rest/v1/rpc/admin_plan_rank`) return reply(200, plans.get(JSON.parse(body).p_admin) ?? 0);
    if (url === `${BASE}/functions/v1/send-period-summary`) {
      const b = JSON.parse(body);
      if (b.action !== 'day_totals') return reply(400, {});
      return reply(200, { ok: true, ...dayTotalsFor(b) });
    }
    const [st, j] = rest(method, url, body ? JSON.parse(body) : undefined, headers.Prefer);
    return reply(st, j);
  }
  const [st, j] = await intuit(method, url, headers, body);
  return reply(st, j);
};
const logs = [];
for (const k of ['log', 'error', 'warn', 'info']) { const orig = console[k]; console[k] = (...a) => { logs.push(a.map(String).join(' ')); if (k === 'log') orig(...a); }; }

const mod = await import(new URL('../supabase/functions/qbo/index.ts', import.meta.url).href);
const call = async (body, init = {}) => {
  const r = await mod.handler(new Request('https://x.supabase.co/functions/v1/qbo', { method: init.method || 'POST', body: init.method === 'GET' ? undefined : (init.raw ?? JSON.stringify(body)), headers: { 'Content-Type': 'application/json' } }));
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, text };
};

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────
function account({ rank = 2, role = 'admin', status = 'active', parent = null } = {}) {
  const id = uuid(); T.admins.push({ id, role, status, parent_admin_id: parent, expires_at: null }); plans.set(parent || id, rank);
  const token = 'tok_' + rnd(16); sessions.set(token, { admin_id: id, expires_at: new Date(Date.now() + 3600000).toISOString() });
  return { id, token };
}
function company(adminId) {
  const id = uuid(); T.companies.push({ id, admin_id: adminId, name: 'Co ' + rnd(3) }); return id;
}
function employee(companyId, name) { const id = uuid(); T.employees.push({ id, company_id: companyId, name, active: true }); return id; }

const A = account();                         // owner, Growth
const coA = company(A.id);
const e1 = employee(coA, 'Ana Lopez'), e2 = employee(coA, 'Ben Roy'), e3 = employee(coA, 'Cleo Tran');
const B = account();                         // another owner, Growth
const coB = company(B.id);
const eB = employee(coB, 'Other Person');
const coAdmin = account({ parent: A.id });   // co-admin of A
const manager = account({ role: 'manager', parent: A.id });
const superAdmin = account({ role: 'super_admin' });
const pending = account({ status: 'pending_invite' });
const starter = account({ rank: 1 }); const coStarter = company(starter.id);
const realmA = '9130350000000001', realmB = '9130350000000002';
Q.employees[realmA] = [{ Id: '55', DisplayName: 'Ana Lopez' }, { Id: '56', DisplayName: 'Ben Roy' }, { Id: '57', DisplayName: 'Cleo Tran' }];
Q.employees[realmB] = [{ Id: '91', DisplayName: 'Other Person' }];

// Hours per day as send-period-summary would return them (its own rule is tested by fixed-hours-parity-test).
let hoursA = {};
dayTotalsFor = (b) => {
  if (b.company_id !== coA) return { track_overtime: false, employees: [] };
  return { track_overtime: true, employees: Object.entries(hoursA).map(([emp_id, v]) => ({ emp_id, days: v.days || {}, open_dates: v.open || [], overtime: v.ot || 0 })) };
};

async function connect(owner, companyId, realm) {
  const s = await call({ action: 'connect_start', sessionToken: owner.token, companyId });
  const state = new URL(s.j.url).searchParams.get('state');
  const code = 'code_' + rnd(10); Q.codes.set(code, realm);
  const f = await call({ action: 'connect_finish', sessionToken: owner.token, code, state, realmId: realm });
  return { s, f, state };
}

// ═══ 1. who may call ════════════════════════════════════════════════════════════════════════════════════════
console.log('\n── who may call');
{
  let r = await call({ action: 'status', companyId: coA });
  check('no session token: 401', r.status === 401 && r.j.error === 'unauthorized', r.text);
  r = await call({ action: 'status', sessionToken: 'tok_' + rnd(16), companyId: coA });
  check('unknown session token: 401', r.status === 401, r.text);
  r = await call({ action: 'status', sessionToken: "x' or 1=1--", companyId: coA });
  check('malformed token never reaches the database lookup', r.status === 401 && !outbound.some((o) => o.body.includes("1=1")), r.text);
  const old = account(); const oldCo = company(old.id); sessions.get(old.token).expires_at = new Date(Date.now() - 1000).toISOString();
  r = await call({ action: 'status', sessionToken: old.token, companyId: oldCo });
  check('expired session: 401', r.status === 401, r.text);
  r = await call({ action: 'status', sessionToken: pending.token, companyId: coA });
  check('pending invitation: 401', r.status === 401, r.text);
  for (const [who, acc] of [['co-admin', coAdmin], ['manager', manager], ['super admin', superAdmin]]) {
    for (const action of ['status', 'connect_start', 'preview', 'send', 'disconnect', 'map_set']) {
      r = await call({ action, sessionToken: acc.token, companyId: coA, start: '2026-12-01', end: '2026-12-07' });
      check(`${who} refused for ${action} (owner only)`, r.status === 403 && r.j.error === 'owner_only', r.text);
    }
  }
  const needs2 = account(); const co2 = company(needs2.id); mfa.set(needs2.id, 'must_enroll');
  r = await call({ action: 'status', sessionToken: needs2.token, companyId: co2 });
  check('owner who must still set up the required second sign-in step: 401', r.status === 401, r.text);
  mfa.set(needs2.id, 'weird');
  r = await call({ action: 'status', sessionToken: needs2.token, companyId: co2 });
  check('second-step state unknown: refused, not allowed', r.status === 401, r.text);
  mfa.set(needs2.id, 'enrolled');
  r = await call({ action: 'status', sessionToken: needs2.token, companyId: co2 });
  check('owner with a second step: allowed', r.status === 200, r.text);
  r = await call({ action: 'status', sessionToken: A.token, companyId: coB });
  check("owner A naming owner B's company: 403", r.status === 403 && r.j.error === 'forbidden', r.text);
  r = await call({ action: 'status', sessionToken: A.token, companyId: 'not-a-uuid' });
  check('company id that is not a uuid: 403', r.status === 403, r.text);
  r = await call({ action: 'drop_tables', sessionToken: A.token, companyId: coA });
  check('unknown action: 400', r.status === 400 && r.j.error === 'bad_action', r.text);
  r = await call(null, { method: 'GET', raw: null });
  check('GET refused: 405', r.status === 405, r.text);
  r = await call(null, { raw: '{"action":' });
  check('broken JSON: 400', r.status === 400, r.text);
  r = await call(null, { raw: JSON.stringify({ action: 'status', pad: 'x'.repeat(250000) }) });
  check('oversized body: 413', r.status === 413, r.text);
  r = await call({ action: 'status', sessionToken: A.token, companyId: coA });
  check('owner status: allowed, not connected', r.status === 200 && r.j.ok && r.j.connected === false && r.j.plan_ok === true && r.j.available === true, r.text);
}

// ═══ 2. plan and pilot gates ═══════════════════════════════════════════════════════════════════════════════
console.log('\n── plan and pilot gates');
{
  let r = await call({ action: 'status', sessionToken: starter.token, companyId: coStarter });
  check('Starter owner: status answers plan_ok=false', r.status === 200 && r.j.plan_ok === false, r.text);
  for (const action of ['connect_start', 'employees', 'preview', 'send', 'map_set']) {
    r = await call({ action, sessionToken: starter.token, companyId: coStarter, start: '2026-12-01', end: '2026-12-07', mappings: [] });
    check(`Starter owner refused for ${action}: 402`, r.status === 402 && r.j.error === 'plan', r.text);
  }
  r = await call({ action: 'disconnect', sessionToken: starter.token, companyId: coStarter });
  check('Starter owner may still disconnect (take the keys back)', r.status === 200 && r.j.ok, r.text);
  delete process.env.QBO_OPEN_TO_ALL;
  r = await call({ action: 'status', sessionToken: A.token, companyId: coA });
  check('no pilot list and not opened to all: closed (available=false)', r.status === 200 && r.j.available === false, r.text);
  r = await call({ action: 'connect_start', sessionToken: A.token, companyId: coA });
  check('...and connect_start refused', r.status === 403 && r.j.error === 'not_available', r.text);
  process.env.QBO_PILOT_ADMINS = B.id;
  r = await call({ action: 'connect_start', sessionToken: A.token, companyId: coA });
  check('pilot list set, owner not on it: 403 not_available', r.status === 403 && r.j.error === 'not_available', r.text);
  r = await call({ action: 'status', sessionToken: A.token, companyId: coA });
  check('pilot list: status says available=false', r.status === 200 && r.j.available === false, r.text);
  process.env.QBO_PILOT_ADMINS = `${B.id}, ${A.id}`;
  r = await call({ action: 'status', sessionToken: A.token, companyId: coA });
  check('pilot list with the owner on it: available', r.j.available === true, r.text);
  delete process.env.QBO_PILOT_ADMINS;
  process.env.QBO_OPEN_TO_ALL = '1';
}

// ═══ 3. connecting ═════════════════════════════════════════════════════════════════════════════════════════
console.log('\n── connecting');
let stateA;
{
  const s = await call({ action: 'connect_start', sessionToken: A.token, companyId: coA });
  const url = new URL(s.j.url);
  check('connect_start gives an Intuit address', s.status === 200 && url.origin === 'https://appcenter.intuit.com' && url.searchParams.get('scope') === 'com.intuit.quickbooks.accounting', s.text);
  check('redirect is the PunchClock return page', url.searchParams.get('redirect_uri') === 'https://www.punchclock.ca/app/qbo/');
  stateA = url.searchParams.get('state');
  check('state is 32 random bytes', /^[A-Za-z0-9_-]{43}$/.test(stateA));
  check('only the hash of the state is stored', T.qbo_oauth_states.some((x) => x.state_hash === sha(stateA)) && !JSON.stringify(T.qbo_oauth_states).includes(stateA));

  const code = 'code_' + rnd(10); Q.codes.set(code, realmA);
  let r = await call({ action: 'connect_finish', sessionToken: B.token, code, state: stateA, realmId: realmA });
  check("another owner cannot finish A's sign-in", r.status === 400 && r.j.error === 'bad_state', r.text);
  check('...and A is not connected by it', !T.qbo_connections.some((c) => c.company_id === coA));
  r = await call({ action: 'connect_finish', sessionToken: coAdmin.token, code, state: stateA, realmId: realmA });
  check("A's co-admin cannot finish it either", r.status === 403, r.text);
  r = await call({ action: 'connect_finish', sessionToken: A.token, code, state: 'A'.repeat(43), realmId: realmA });
  check('a made-up state: refused', r.status === 400 && r.j.error === 'bad_state', r.text);
  r = await call({ action: 'connect_finish', sessionToken: A.token, code, state: stateA, realmId: '../../etc' });
  check('a realm that is not a number: refused (state burned)', r.status === 400, r.text);
  r = await call({ action: 'connect_finish', sessionToken: A.token, code, state: stateA, realmId: realmA });
  check('a used state cannot be used again', r.status === 400 && r.j.error === 'bad_state', r.text);

  // expired state
  const s2 = await call({ action: 'connect_start', sessionToken: A.token, companyId: coA });
  const st2 = new URL(s2.j.url).searchParams.get('state');
  T.qbo_oauth_states.find((x) => x.state_hash === sha(st2)).expires_at = new Date(Date.now() - 1000).toISOString();
  r = await call({ action: 'connect_finish', sessionToken: A.token, code, state: st2, realmId: realmA });
  check('an expired state: refused', r.status === 400 && r.j.error === 'bad_state', r.text);

  // a refused code (invalid_grant) on a good state
  const s3 = await call({ action: 'connect_start', sessionToken: A.token, companyId: coA });
  r = await call({ action: 'connect_finish', sessionToken: A.token, code: 'code_never_issued', state: new URL(s3.j.url).searchParams.get('state'), realmId: realmA });
  check('a code Intuit refuses: 400 bad_code, nothing stored', r.status === 400 && r.j.error === 'bad_code' && !T.qbo_connections.some((c) => c.company_id === coA), r.text);

  // the realm id comes back through the browser: a key for realm A presented as realm B is refused
  const s4 = await call({ action: 'connect_start', sessionToken: A.token, companyId: coA });
  const code4 = 'code_' + rnd(10); Q.codes.set(code4, realmA);
  const revBefore = Q.revokes.length;
  r = await call({ action: 'connect_finish', sessionToken: A.token, code: code4, state: new URL(s4.j.url).searchParams.get('state'), realmId: realmB });
  check('a realm id that the new key does not open: refused, nothing stored', r.status === 400 && r.j.error === 'bad_code' && !T.qbo_connections.some((c) => c.company_id === coA), r.text);
  check('...and the key Intuit just gave is revoked', Q.revokes.length === revBefore + 1);

  const ok = await connect(A, coA, realmA);
  check('owner A connects', ok.f.status === 200 && ok.f.j.ok === true, ok.f.text);
  const row = T.qbo_connections.find((c) => c.company_id === coA);
  const plain = JSON.stringify(row);
  const issuedRefresh = [...Q.refresh.keys()].pop(), issuedAccess = [...Q.access.keys()].pop();
  check('tokens are stored encrypted, never in clear', row && !plain.includes(issuedRefresh) && !plain.includes(issuedAccess) && row.refresh_enc.startsWith('v1.'));
  check('the QuickBooks company number is stored encrypted', !plain.includes(realmA) && row.realm_enc.startsWith('v1.'));
  check('responses never carry a token or the company number', !ok.f.text.includes(issuedRefresh) && !ok.f.text.includes(realmA));
  const st = await call({ action: 'status', sessionToken: A.token, companyId: coA });
  check('status: connected, sandbox', st.j.connected === true && st.j.environment === 'sandbox' && !st.text.includes(realmA), st.text);

  // too many sign-in starts
  let last;
  for (let i = 0; i < 12; i++) last = await call({ action: 'connect_start', sessionToken: B.token, companyId: coB });
  check('sign-in starts are capped per owner per hour (429)', last.status === 429 && last.j.error === 'too_many', last.text);
  T.qbo_oauth_states = T.qbo_oauth_states.filter((x) => x.admin_id !== B.id);
  T.audit_log = T.audit_log.filter((a) => !(a.admin_id === B.id && a.event === 'qbo_connect_try'));
  const okB = await connect(B, coB, realmB);
  check('owner B connects their own company', okB.f.status === 200, okB.f.text);
}

// ═══ 4. encryption is bound to the company ═════════════════════════════════════════════════════════════════
console.log('\n── keys cannot move between companies');
{
  const a = await mod.seal('secret-value', coA, 'refresh');
  check('sealed value opens for its own company and field', (await mod.unseal(a, coA, 'refresh')) === 'secret-value');
  check("...not for another company", (await mod.unseal(a, coB, 'refresh')) === null);
  check('...not for another field', (await mod.unseal(a, coA, 'access')) === null);
  const tampered = a.slice(0, -2) + (a.at(-2) === 'A' ? 'B' : 'A') + a.slice(-1);   // always a different character
  check('a tampered value does not open', (await mod.unseal(tampered, coA, 'refresh')) === null);
  // Copy A's keys into B's row: B must not reach A's QuickBooks.
  const rowA = T.qbo_connections.find((c) => c.company_id === coA), rowB = T.qbo_connections.find((c) => c.company_id === coB);
  const saved = { ...rowB };
  Object.assign(rowB, { realm_enc: rowA.realm_enc, access_enc: rowA.access_enc, refresh_enc: rowA.refresh_enc, access_expires_at: rowA.access_expires_at });
  const before = outbound.length;
  const r = await call({ action: 'employees', sessionToken: B.token, companyId: coB });
  check("A's keys copied into B's row are useless to B", r.status !== 200 && !outbound.slice(before).some((o) => o.url.includes(realmA)), r.text);
  Object.assign(rowB, saved);
}

// ═══ 5. matching employees ═════════════════════════════════════════════════════════════════════════════════
console.log('\n── matching employees');
{
  let r = await call({ action: 'employees', sessionToken: A.token, companyId: coA });
  check('employees: QuickBooks list and PunchClock list', r.status === 200 && r.j.qbo_employees.length === 3 && r.j.employees.length === 3, r.text);
  check("...only A's PunchClock employees", !r.text.includes(eB) && !r.text.includes('Other Person'));
  r = await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: eB, qbo_employee_id: '55' }] });
  check("mapping B's employee into A: 403", r.status === 403, r.text);
  r = await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: e1, qbo_employee_id: '91' }] });
  check("mapping to a QuickBooks id from B's company: refused", r.status === 400 && r.j.error === 'bad_mappings', r.text);
  r = await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: e1, qbo_employee_id: '55' }, { emp_id: e2, qbo_employee_id: '55' }] });
  check('the same QuickBooks employee twice: refused', r.status === 400, r.text);
  const nOut = outbound.length;
  r = await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: e1, qbo_employee_id: '55 or 1=1' }] });
  check('a QuickBooks id that is not a number: refused before anything is asked of Intuit', r.status === 400 && !outbound.slice(nOut).some((o) => o.url.includes('intuit')), r.text);
  r = await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: e1, qbo_employee_id: '55' }, { emp_id: e2, qbo_employee_id: '56' }] });
  check('owner saves two matches', r.status === 200 && T.qbo_employee_map.filter((m) => m.company_id === coA).length === 2, r.text);
  r = await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: e3, qbo_employee_id: '56' }] });
  check('a QuickBooks employee already matched to someone else: 409', r.status === 409 && r.j.error === 'already_matched', r.text);
  r = await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: e1, qbo_employee_id: '56' }, { emp_id: e2, qbo_employee_id: '55' }] });
  check('swapping two matches works', r.status === 200 && T.qbo_employee_map.find((m) => m.emp_id === e1).qbo_employee_id === '56', r.text);
  await call({ action: 'map_set', sessionToken: A.token, companyId: coA, mappings: [{ emp_id: e1, qbo_employee_id: '55' }, { emp_id: e2, qbo_employee_id: '56' }] });
}

// ═══ 6. preview and send ═══════════════════════════════════════════════════════════════════════════════════
console.log('\n── preview and send');
const P = { start: '2026-12-06', end: '2026-12-12' };
const base = { sessionToken: A.token, companyId: coA, ...P };
{
  hoursA = {
    [e1]: { days: { '2026-12-07': 8, '2026-12-08': 7.5 } },
    [e2]: { days: { '2026-12-07': 6.25, '2026-12-09': 4 }, open: ['2026-12-09'] },   // 9th has an unclosed punch
    [e3]: { days: { '2026-12-07': 5 } },                                             // not matched
    [eB]: { days: { '2026-12-07': 12 } },                                            // B's employee: must be ignored
  };
  let r = await call({ action: 'preview', ...base, start: '2026-12-12', end: '2026-12-06' });
  check('period backwards: refused', r.status === 400 && r.j.error === 'bad_period', r.text);
  r = await call({ action: 'preview', ...base, start: '2026-10-01', end: '2026-12-12' });
  check('period over 31 days: refused', r.status === 400 && r.j.error === 'period_too_long', r.text);
  r = await call({ action: 'preview', ...base, start: '2026-02-30', end: '2026-03-02' });
  check('a date that does not exist: refused', r.status === 400, r.text);
  r = await call({ action: 'preview', ...base, start: '2099-01-01', end: '2099-01-07' });
  check('a period in the future: refused', r.status === 400 && r.j.error === 'period_in_future', r.text);

  r = await call({ action: 'preview', ...base });
  const rows = r.j.rows;
  const st = (e, d) => rows.find((x) => x.emp_id === e && x.date === d)?.status;
  check('preview answers', r.status === 200 && /^[0-9a-f]{64}$/.test(r.j.fingerprint), r.text);
  check('new days are "new"', st(e1, '2026-12-07') === 'new' && st(e1, '2026-12-08') === 'new' && st(e2, '2026-12-07') === 'new');
  check('a day with an unclosed punch is held back', st(e2, '2026-12-09') === 'held');
  check('an unmatched employee is not sent', st(e3, '2026-12-07') === 'unmapped');
  check("another company's employee in the totals is ignored", !rows.some((x) => x.emp_id === eB));
  check('hours become minutes exactly (6.25 h = 375 min)', rows.find((x) => x.emp_id === e2 && x.date === '2026-12-07').minutes === 375);
  check('overtime warning data is passed on', r.j.track_overtime === true);
  check('preview carries no QuickBooks entry or internal ids', !r.text.includes('qbo_time_activity_id') && !r.text.includes('send_id') && !r.text.includes('qbo_employee_id'));
  const fp1 = r.j.fingerprint;

  r = await call({ action: 'send', ...base });
  check('send without a preview fingerprint: refused', r.status === 400 && r.j.error === 'preview_first', r.text);
  r = await call({ action: 'send', ...base, fingerprint: '0'.repeat(64) });
  check('send with a stale fingerprint: 409 changed, nothing sent', r.status === 409 && r.j.error === 'changed' && Q.creates === 0, r.text);
  r = await call({ action: 'send', sessionToken: B.token, companyId: coA, ...P, fingerprint: fp1 });
  check("owner B sending A's hours: 403", r.status === 403 && Q.creates === 0, r.text);

  // two taps at once
  const [s1, s2] = await Promise.all([call({ action: 'send', ...base, fingerprint: fp1 }), call({ action: 'send', ...base, fingerprint: fp1 })]);
  const okOne = [s1, s2].filter((x) => x.status === 200), busy = [s1, s2].filter((x) => x.status === 409);
  check('two sends at once: one runs, the other is refused', okOne.length === 1 && busy.length === 1, s1.text + ' | ' + s2.text);
  check('three entries created, once', Q.creates === 3 && okOne[0].j.created === 3, okOne[0]?.text);
  const acts = [...Q.activities.values()].filter((a) => a.realm === realmA);
  check('entries carry the right QuickBooks employee, date and hours', acts.some((a) => a.body.EmployeeRef.value === '55' && a.body.TxnDate === '2026-12-08' && a.body.Hours === 7 && a.body.Minutes === 30)
    && acts.some((a) => a.body.EmployeeRef.value === '56' && a.body.TxnDate === '2026-12-07' && a.body.Hours === 6 && a.body.Minutes === 15));
  check('nothing was sent for the held day or the unmatched employee', !acts.some((a) => a.body.TxnDate === '2026-12-09') && !acts.some((a) => a.body.EmployeeRef.value === '57'));
  check('every create carried a requestid', outbound.filter((o) => o.url.includes('/timeactivity?') && o.method === 'POST').every((o) => /requestid=[0-9a-f]{48}(&|$)/.test(o.url)));
  check('the send log has one batch with counts only', T.qbo_send_batches.filter((b) => b.company_id === coA).length === 1);

  r = await call({ action: 'send', ...base, fingerprint: fp1 });
  check('replaying the same send: refused as changed, no new entries', r.status === 409 && Q.creates === 3, r.text);
  r = await call({ action: 'preview', ...base });
  check('after sending, those days read "already sent"', r.j.rows.filter((x) => x.status === 'same').length === 3, r.text);
  r = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('sending again with nothing changed: no new entry', r.status === 200 && r.j.created === 0 && r.j.updated === 0 && Q.creates === 3, r.text);

  // an hour is corrected, a day is deleted, the held day is fixed
  hoursA[e1].days['2026-12-07'] = 8.5;
  delete hoursA[e1].days['2026-12-08'];
  hoursA[e2].open = [];
  r = await call({ action: 'preview', ...base });
  const st2 = (e, d) => r.j.rows.find((x) => x.emp_id === e && x.date === d)?.status;
  check('corrected hours read "changed", deleted day "remove", fixed day "new"', st2(e1, '2026-12-07') === 'changed' && st2(e1, '2026-12-08') === 'remove' && st2(e2, '2026-12-09') === 'new', r.text);
  const idBefore = T.qbo_time_sends.find((x) => x.emp_id === e1 && x.work_date === '2026-12-07').qbo_time_activity_id;
  r = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('send: 1 created, 1 updated, 1 removed', r.status === 200 && r.j.created === 1 && r.j.updated === 1 && r.j.removed === 1, r.text);
  const upd = Q.activities.get(idBefore);
  check('the update changed the same QuickBooks entry (no second one)', upd && upd.body.Hours === 8 && upd.body.Minutes === 30 && upd.SyncToken === '1');
  check('the removed day is deleted in QuickBooks', ![...Q.activities.values()].some((a) => a.realm === realmA && a.body.TxnDate === '2026-12-08'));

  // an entry deleted by hand in QuickBooks, then hours change: a new one is made, not an error
  Q.activities.delete(idBefore);
  hoursA[e1].days['2026-12-07'] = 9;
  r = await call({ action: 'preview', ...base });
  r = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('entry deleted in QuickBooks by hand: recreated once (counted as added)', r.status === 200 && r.j.created === 1 && r.j.updated === 0 && [...Q.activities.values()].filter((a) => a.realm === realmA && a.body.TxnDate === '2026-12-07' && a.body.EmployeeRef.value === '55').length === 1, r.text);

  // Intuit made the entry but the answer was lost: the retry reuses the requestid, no duplicate
  hoursA[e1].days['2026-12-10'] = 3;
  r = await call({ action: 'preview', ...base });
  Q.failNextCreateAfterSaving = true;
  const createsBefore = Q.creates;
  let s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('lost answer: reported as failed', s.status === 200 && s.j.failed === 1, s.text);
  r = await call({ action: 'preview', ...base });
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('retry after a lost answer: Intuit returns the first entry, no duplicate', s.j.created === 1 && Q.creates === createsBefore + 1
    && [...Q.activities.values()].filter((a) => a.realm === realmA && a.body.TxnDate === '2026-12-10').length === 1, s.text);

  // lost answer, then the hours change before the retry: the first request is replayed as it was, then corrected
  hoursA[e2].days['2026-12-10'] = 2;
  r = await call({ action: 'preview', ...base });
  Q.failNextCreateAfterSaving = true;
  const cb2 = Q.creates;
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('lost answer (2 h): failed', s.j.failed === 1, s.text);
  hoursA[e2].days['2026-12-10'] = 4.5;
  r = await call({ action: 'preview', ...base });
  check('a day waiting on a lost answer reads "new" with the new hours', r.j.rows.find((x) => x.emp_id === e2 && x.date === '2026-12-10')?.status === 'new', r.text);
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  const ta10 = [...Q.activities.values()].filter((a) => a.realm === realmA && a.body.TxnDate === '2026-12-10' && a.body.EmployeeRef.value === '56');
  check('retry with changed hours: one entry, holding the NEW hours (no orphan, no stale value)', s.status === 200 && s.j.created === 1 && Q.creates === cb2 + 1 && ta10.length === 1 && ta10[0].body.Hours === 4 && ta10[0].body.Minutes === 30, s.text);
  r = await call({ action: 'preview', ...base });
  check('...and it then reads "already sent"', r.j.rows.find((x) => x.emp_id === e2 && x.date === '2026-12-10')?.status === 'same', r.text);

  // lost answer, then the day loses all its hours: the possible entry is settled and removed
  hoursA[e1].days['2026-12-12'] = 1;
  r = await call({ action: 'preview', ...base });
  Q.failNextCreateAfterSaving = true;
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  delete hoursA[e1].days['2026-12-12'];
  r = await call({ action: 'preview', ...base });
  check('a day waiting on a lost answer with no hours now reads "remove"', r.j.rows.find((x) => x.emp_id === e1 && x.date === '2026-12-12')?.status === 'remove', r.text);
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('...and Send leaves no entry for it in QuickBooks', s.j.removed === 1 && ![...Q.activities.values()].some((a) => a.realm === realmA && a.body.TxnDate === '2026-12-12'), s.text);
  // same, but the day is still listed with 0 hours (punches there, nothing counted)
  hoursA[e2].days['2026-12-12'] = 1;
  r = await call({ action: 'preview', ...base });
  Q.failNextCreateAfterSaving = true;
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  hoursA[e2].days['2026-12-12'] = 0;
  r = await call({ action: 'preview', ...base });
  check('a day waiting on a lost answer now at 0 h reads "remove"', r.j.rows.find((x) => x.emp_id === e2 && x.date === '2026-12-12')?.status === 'remove', r.text);
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('...and Send leaves no entry for it either', s.j.removed === 1 && ![...Q.activities.values()].some((a) => a.realm === realmA && a.body.TxnDate === '2026-12-12'), s.text);
  delete hoursA[e2].days['2026-12-12'];

  // an update keeps what a bookkeeper set on the entry (sparse update)
  const e107 = T.qbo_time_sends.find((x) => x.emp_id === e1 && x.work_date === '2026-12-07');
  Q.activities.get(e107.qbo_time_activity_id).body.CustomerRef = { value: '7' };
  hoursA[e1].days['2026-12-07'] = 9.25;
  r = await call({ action: 'preview', ...base });
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  const kept = Q.activities.get(e107.qbo_time_activity_id).body;
  check('an update is sparse: fields set in QuickBooks stay', s.j.updated === 1 && kept.CustomerRef?.value === '7' && kept.Hours === 9 && kept.Minutes === 15, s.text);

  // more than 1000 rows in the send log: reads are paged, sent days are still known
  const real = T.qbo_time_sends.slice();
  const rhA = T.qbo_connections.find((c) => c.company_id === coA).realm_hash;
  const junk = Array.from({ length: 1200 }, (_, i) => ({ id: seq++, company_id: coA, emp_id: uuid(), work_date: '2026-12-07', realm_hash: rhA, minutes: 60, qbo_employee_id: '1', qbo_time_activity_id: String(900000 + i), status: 'sent', request_id: 'x', pending_minutes: null, pending_qbo_employee_id: null }));
  T.qbo_time_sends = [...junk, ...real];
  r = await call({ action: 'preview', ...base });
  check('send log over 1000 rows: sent days still read "already sent" (paged reads)', r.status === 200 && r.j.rows.filter((x) => x.status === 'same').length >= 3 && !r.j.rows.some((x) => x.status === 'new'), r.text);
  T.qbo_time_sends = T.qbo_time_sends.filter((x) => !junk.includes(x));

  // the send lock is released only if it is still ours
  hoursA[e1].days['2026-12-11'] = 2;
  r = await call({ action: 'preview', ...base });
  const connA = T.qbo_connections.find((c) => c.company_id === coA);
  const prevDT = dayTotalsFor;
  let stole = false;
  dayTotalsFor = (b) => { if (!stole && connA.send_lock_until) { stole = true; connA.send_lock_until = '2999-01-01T00:00:00.000Z'; } return prevDT(b); };
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  dayTotalsFor = prevDT;
  check("a send whose lock was taken over leaves the other send's lock in place", s.status === 200 && connA.send_lock_until === '2999-01-01T00:00:00.000Z', s.text + ' lock=' + connA.send_lock_until);
  connA.send_lock_until = null;

  // the connection is switched to another QuickBooks company while a send runs: it stops, nothing crosses over
  hoursA[e1].days['2026-12-09'] = 1;
  r = await call({ action: 'preview', ...base });
  const connX = T.qbo_connections.find((c) => c.company_id === coA);
  const realRh = connX.realm_hash, prevDT2 = dayTotalsFor, cBefore = Q.creates;
  dayTotalsFor = (b) => { connX.realm_hash = 'f'.repeat(64); return prevDT2(b); };
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  dayTotalsFor = prevDT2; connX.realm_hash = realRh;
  check('connection switched to another QuickBooks company mid-send: stopped, nothing written', s.j.stopped === 'reconnect' && Q.creates === cBefore, s.text);

  // an answer from Intuit we cannot read is an outage, never "deleted by hand"
  const sendsBefore = T.qbo_time_sends.length;
  hoursA[e1].days['2026-12-07'] = 9.5;
  r = await call({ action: 'preview', ...base });
  Q.garbleRead = true; const cB2 = Q.creates;
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  Q.garbleRead = false;
  check('unreadable answer when reading an entry: no second entry, the sent record is kept', [...Q.activities.values()].filter((a) => a.realm === realmA && a.body.TxnDate === '2026-12-07' && a.body.EmployeeRef.value === '55').length === 1 && T.qbo_time_sends.some((x) => x.emp_id === e1 && x.work_date === '2026-12-07' && x.status === 'sent'), s.text);
  r = await call({ action: 'preview', ...base });
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });

  // QuickBooks refuses one entry (e.g. employee not set up): its message never reaches the page
  Q.employees[realmA] = Q.employees[realmA].filter((e) => e.Id !== '56');
  hoursA[e2].days['2026-12-11'] = 2;
  r = await call({ action: 'preview', ...base });
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('QuickBooks refusal: counted as failed with a code only', s.j.failed === 1 && s.j.failures[0].error === 'qbo_rejected:2500' && !s.text.includes('Jane Secret'), s.text);
  Q.employees[realmA].push({ Id: '56', DisplayName: 'Ben Roy' });

  // send rate limit
  const now = new Date().toISOString();
  for (let i = 0; i < 25; i++) T.qbo_send_batches.push({ id: seq++, company_id: coA, admin_id: A.id, created_at: now });
  r = await call({ action: 'preview', ...base });
  s = await call({ action: 'send', ...base, fingerprint: r.j.fingerprint });
  check('sends are capped per company per hour (429)', s.status === 429 && s.j.error === 'too_many', s.text);
  T.qbo_send_batches = T.qbo_send_batches.filter((b) => b.created_at !== now);
}

// ═══ 6b. edited hours (hours_set) and the parallel send ═══════════════════════════════════════════════════
console.log('\n── edited hours');
{
  // A fresh owner, company and QuickBooks company, so earlier sections cannot change what is checked here.
  const O = account(); const coO = company(O.id);
  const o1 = employee(coO, 'Dana Fox'), o2 = employee(coO, 'Eli Park'), o3 = employee(coO, 'Fay Wong');
  const realmO = '9130350000000009';
  Q.employees[realmO] = [{ Id: '71', DisplayName: 'Dana Fox' }, { Id: '72', DisplayName: 'Eli Park' }, { Id: '73', DisplayName: 'Fay Wong' }];
  const hoursO = {
    [o1]: { days: { '2026-12-13': 10.25, '2026-12-14': 9.9167, '2026-12-15': 10 } },
    [o2]: { days: { '2026-12-13': 10.5, '2026-12-16': 3 }, open: ['2026-12-16'] },
    [o3]: { days: { '2026-12-13': 8 } },
  };
  const prev = dayTotalsFor;
  dayTotalsFor = (b) => b.company_id === coO
    ? { track_overtime: false, employees: Object.entries(hoursO).map(([emp_id, v]) => ({ emp_id, days: v.days || {}, open_dates: v.open || [], overtime: 0 })) }
    : prev(b);
  await connect(O, coO, realmO);
  await call({ action: 'map_set', sessionToken: O.token, companyId: coO, mappings: [{ emp_id: o1, qbo_employee_id: '71' }, { emp_id: o2, qbo_employee_id: '72' }, { emp_id: o3, qbo_employee_id: '73' }] });
  const PO = { start: '2026-12-13', end: '2026-12-19' };
  const bo = { sessionToken: O.token, companyId: coO, ...PO };
  const row = (j, e, d) => j.rows.find((x) => x.emp_id === e && x.date === d);
  const set = (edits, extra = {}) => call({ action: 'hours_set', ...bo, edits, ...extra });

  // who may edit
  for (const [who, acc] of [['co-admin', coAdmin], ['manager', manager], ['super admin', superAdmin]]) {
    const r = await call({ action: 'hours_set', sessionToken: acc.token, companyId: coO, ...PO, edits: [{ emp_id: o1, date: '2026-12-13', minutes: 600 }] });
    check(`${who} cannot edit hours (owner only)`, r.status === 403, r.text);
  }
  let r = await call({ action: 'hours_set', sessionToken: B.token, companyId: coO, ...PO, edits: [{ emp_id: o1, date: '2026-12-13', minutes: 600 }] });
  check("another owner cannot edit this company's hours", r.status === 403, r.text);
  r = await set([{ emp_id: eB, date: '2026-12-13', minutes: 600 }]);
  check("an employee of another company: refused", r.status === 403 && T.qbo_hour_edits.length === 0, r.text);
  r = await call({ action: 'hours_set', sessionToken: starter.token, companyId: coStarter, ...PO, edits: [{ emp_id: o1, date: '2026-12-13', minutes: 600 }] });
  check('a plan without QuickBooks: refused', r.status === 402 || r.status === 403, r.text);

  // what is accepted
  for (const [what, edits] of [
    ['minutes over 24 h', [{ emp_id: o1, date: '2026-12-13', minutes: 1441 }]],
    ['negative minutes', [{ emp_id: o1, date: '2026-12-13', minutes: -5 }]],
    ['fractional minutes', [{ emp_id: o1, date: '2026-12-13', minutes: 600.5 }]],
    ['minutes as text', [{ emp_id: o1, date: '2026-12-13', minutes: '600' }]],
    ['a day outside the period', [{ emp_id: o1, date: '2026-12-20', minutes: 600 }]],
    ['a date that does not exist', [{ emp_id: o1, date: '2026-02-30', minutes: 600 }]],
    ['an employee id that is not a uuid', [{ emp_id: "x' or 1=1", date: '2026-12-13', minutes: 600 }]],
    ['the same day twice', [{ emp_id: o1, date: '2026-12-13', minutes: 600 }, { emp_id: o1, date: '2026-12-13', minutes: 590 }]],
    ['no edits', []],
  ]) {
    r = await set(edits);
    check(`refused: ${what}`, r.status === 400 && r.j.error === 'bad_edits' && T.qbo_hour_edits.length === 0, r.text);
  }
  r = await set(Array.from({ length: 501 }, (_, i) => ({ emp_id: o1, date: '2026-12-13', minutes: i })));
  check('refused: more than 500 edits in one call', r.status === 400, r.text);
  r = await set([{ emp_id: o2, date: '2026-12-16', minutes: 180 }]);
  check('a day with an unclosed punch cannot be edited', r.status === 409 && r.j.error === 'day_open', r.text);
  r = await set([{ emp_id: o3, date: '2026-12-14', minutes: 480 }]);
  check('hours cannot be added to a day without punches', r.status === 409 && r.j.error === 'no_hours', r.text);

  // the owner rounds Dana's days to 10:00 and Eli's 13th to 10:00
  r = await set([{ emp_id: o1, date: '2026-12-13', minutes: 600 }, { emp_id: o1, date: '2026-12-14', minutes: 600 }, { emp_id: o1, date: '2026-12-15', minutes: 600 }, { emp_id: o2, date: '2026-12-13', minutes: 600 }]);
  check('owner saves edits (a day already at 10:00 keeps no edit)', r.status === 200 && r.j.saved === 3 && r.j.undone === 1 && T.qbo_hour_edits.filter((x) => x.company_id === coO).length === 3, r.text);
  const ed = T.qbo_hour_edits.find((x) => x.emp_id === o1 && x.work_date === '2026-12-13');
  check('the edit keeps the punched minutes from the server, and who saved it', ed.actual_minutes === 615 && ed.minutes === 600 && ed.admin_id === O.id);
  check('the audit log has counts only', T.audit_log.some((a) => a.event === 'qbo_hours_edited' && a.filter === 's=3 u=1') && !JSON.stringify(T.audit_log.filter((a) => a.event === 'qbo_hours_edited')).includes('600'));

  r = await call({ action: 'preview', ...bo });
  check('preview shows the edited hours, marked, with the punched hours beside', row(r.j, o1, '2026-12-13').minutes === 600 && row(r.j, o1, '2026-12-13').edited === true && row(r.j, o1, '2026-12-13').actual_minutes === 615 && row(r.j, o1, '2026-12-13').status === 'new', r.text);
  check('an unedited day is shown as punched', row(r.j, o3, '2026-12-13').minutes === 480 && row(r.j, o3, '2026-12-13').edited === false);

  // parallel send: everything goes, once, with the edited hours
  const c0 = Q.creates;
  let s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  const actsO = [...Q.activities.values()].filter((a) => a.realm === realmO);
  check('send (a few at a time): every day created once', s.status === 200 && s.j.created === 5 && Q.creates - c0 === 5 && actsO.length === 5, s.text);
  check('QuickBooks got the edited hours (10:00), not the punched 10:15 or 10:30', actsO.filter((a) => ['71', '72'].includes(a.body.EmployeeRef.value) && a.body.TxnDate !== '2026-12-16').every((a) => a.body.Hours === 10 && a.body.Minutes === 0));
  check('the held day was not sent', !actsO.some((a) => a.body.TxnDate === '2026-12-16'));
  check('the lock was released after the parallel send', !T.qbo_connections.find((c) => c.company_id === coO).send_lock_until);
  r = await call({ action: 'preview', ...bo });
  check('after sending, edited days read "already sent" (a resend does not bring back 10:15)', row(r.j, o1, '2026-12-13').status === 'same' && row(r.j, o2, '2026-12-13').status === 'same', r.text);

  // punches change after the edit: the day is held for review, nothing is sent for it
  hoursO[o1].days['2026-12-13'] = 11;
  r = await call({ action: 'preview', ...bo });
  check('punches changed since the edit: the day waits for review', row(r.j, o1, '2026-12-13').status === 'review' && row(r.j, o1, '2026-12-13').actual_minutes === 660, r.text);
  const c1 = Q.creates, upd0 = JSON.stringify([...Q.activities.values()]);
  s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  check('...and Send leaves it alone', s.status === 200 && s.j.updated === 0 && Q.creates === c1 && JSON.stringify([...Q.activities.values()]) === upd0 && s.j.held >= 1, s.text);
  r = await set([{ emp_id: o1, date: '2026-12-13', minutes: 600 }]);
  check('saving the edit again settles it', r.status === 200 && T.qbo_hour_edits.find((x) => x.emp_id === o1 && x.work_date === '2026-12-13').actual_minutes === 660, r.text);
  r = await call({ action: 'preview', ...bo });
  check('...the day reads "already sent" again', row(r.j, o1, '2026-12-13').status === 'same', r.text);

  // undo: the punched hours go back
  r = await set([{ emp_id: o1, date: '2026-12-14', minutes: null }]);
  check('undo removes the edit', r.status === 200 && r.j.undone === 1 && !T.qbo_hour_edits.some((x) => x.emp_id === o1 && x.work_date === '2026-12-14'), r.text);
  r = await call({ action: 'preview', ...bo });
  check('...and the day shows the punched hours as changed', row(r.j, o1, '2026-12-14').minutes === 595 && row(r.j, o1, '2026-12-14').status === 'changed', r.text);
  s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  check('...sending updates the same QuickBooks entry', s.j.updated === 1 && s.j.created === 0, s.text);

  // an edit to 0 removes the day from QuickBooks
  r = await set([{ emp_id: o3, date: '2026-12-13', minutes: 0 }]);
  r = await call({ action: 'preview', ...bo });
  check('an edit to 0:00 reads "remove"', row(r.j, o3, '2026-12-13').status === 'remove', r.text);
  s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  check('...and removes the QuickBooks entry', s.j.removed === 1 && ![...Q.activities.values()].some((a) => a.realm === realmO && a.body.EmployeeRef.value === '73'), s.text);

  // an edit saved between preview and send changes the fingerprint
  hoursO[o2].days['2026-12-17'] = 9;
  r = await call({ action: 'preview', ...bo });
  await set([{ emp_id: o2, date: '2026-12-17', minutes: 600 }]);
  s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  check('an edit after the preview: send refused as changed', s.status === 409 && s.j.error === 'changed', s.text);

  // no edit while a send is running
  const cO = T.qbo_connections.find((c) => c.company_id === coO);
  cO.send_lock_until = new Date(Date.now() + 60000).toISOString();
  r = await set([{ emp_id: o2, date: '2026-12-17', minutes: 540 }]);
  check('no edit while a send is running', r.status === 409 && r.j.error === 'busy', r.text);
  cO.send_lock_until = null;

  // a stop halts every worker
  hoursO[o3].days['2026-12-18'] = 1; hoursO[o3].days['2026-12-19'] = 1; hoursO[o1].days['2026-12-18'] = 1; hoursO[o1].days['2026-12-19'] = 1; hoursO[o2].days['2026-12-18'] = 1;
  for (const d of ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17']) hoursO[o3].days[d] = 2;   // more days than workers
  r = await call({ action: 'preview', ...bo });
  Q.busyOnce = true; const cB = Q.creates;
  s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  check('QuickBooks says slow down: every worker stops (at most the ones already running finish)', s.status === 200 && s.j.stopped === 'qbo_busy' && Q.creates - cB <= 3 && s.j.more === false, s.text);
  r = await call({ action: 'preview', ...bo });
  cO.access_expires_at = new Date(Date.now() - 1000).toISOString();
  const rc = Q.refreshCalls;
  s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  check('an expired key at the start of a parallel send is refreshed once, not by every worker', s.status === 200 && Q.refreshCalls - rc === 1 && !s.j.failed, s.text);
  hoursO[o1].days['2026-12-16'] = 1; hoursO[o3].days['2026-12-14'] = 3; hoursO[o3].days['2026-12-15'] = 3; hoursO[o3].days['2026-12-16'] = 3; hoursO[o3].days['2026-12-17'] = 3;
  r = await call({ action: 'preview', ...bo });
  Q.access.forEach((v, k) => { if (v.realm === realmO) Q.access.delete(k); });
  Q.refresh.forEach((v) => { if (v.realm === realmO) v.live = false; });   // Intuit refuses the key: every worker must stop
  const cS = Q.creates;
  s = await call({ action: 'send', ...bo, fingerprint: r.j.fingerprint });
  check('a refused connection stops the whole parallel send', s.status === 200 && s.j.stopped === 'reconnect' && Q.creates === cS && s.j.failed <= 4 && s.j.unchanged + s.j.failed < r.j.rows.length, s.text);

  // rate limit
  const at = new Date().toISOString();
  for (let i = 0; i < 125; i++) T.audit_log.push({ id: seq++, admin_id: O.id, event: 'qbo_hours', at, detail: '' });
  r = await set([{ emp_id: o2, date: '2026-12-17', minutes: 540 }]);
  check('hour edits are capped per owner per hour (429)', r.status === 429, r.text);
  T.audit_log = T.audit_log.filter((a) => !(a.event === 'qbo_hours' && a.admin_id === O.id));
  dayTotalsFor = prev;
}

// ═══ 7. tokens: expiry, refresh, one refresh at a time, refused refresh ═════════════════════════════════════
console.log('\n── tokens');
{
  const row = T.qbo_connections.find((c) => c.company_id === coA);
  row.access_expires_at = new Date(Date.now() - 1000).toISOString();
  const encBefore = row.refresh_enc;
  Q.refreshCalls = 0; Q.refreshDelay = 150;
  const rs = await Promise.all([1, 2, 3].map(() => call({ action: 'employees', sessionToken: A.token, companyId: coA })));
  Q.refreshDelay = 0;
  check('expired access token: three requests at once all succeed', rs.every((r) => r.status === 200), rs.map((r) => r.text).join(' | '));
  check('...with exactly one refresh (the refresh token rolls over)', Q.refreshCalls === 1, String(Q.refreshCalls));
  check('the new refresh token is stored, encrypted', row.refresh_enc !== encBefore && row.refresh_enc.startsWith('v1.') && !JSON.stringify(row).includes('ref-'));
  check('the refresh lock is released', row.refresh_lock_until === null);

  // Intuit rejects the access token early (401): one forced refresh, then success
  for (const k of Q.access.keys()) Q.access.delete(k);
  Q.refreshCalls = 0;
  let r = await call({ action: 'employees', sessionToken: A.token, companyId: coA });
  check('access token refused by Intuit: refreshed once and retried', r.status === 200 && Q.refreshCalls === 1, r.text);

  // the refresh token is dead (revoked at Intuit or older than 100 days)
  for (const v of Q.refresh.values()) v.live = false;
  row.access_expires_at = new Date(Date.now() - 1000).toISOString();
  r = await call({ action: 'preview', ...base });
  r = await call({ action: 'employees', sessionToken: A.token, companyId: coA });
  check('refused refresh: 409 reconnect', r.status === 409 && r.j.error === 'reconnect', r.text);
  check('...the keys are wiped and the row says reconnect', row.status === 'reconnect' && row.refresh_enc === null && row.access_enc === null);
  const st = await call({ action: 'status', sessionToken: A.token, companyId: coA });
  check('status: needs_reconnect', st.j.connected === false && st.j.needs_reconnect === true, st.text);
  r = await call({ action: 'send', ...base, fingerprint: 'a'.repeat(64) });
  check('send on a dead connection: refused, nothing sent', r.status === 409, r.text);
  T.audit_log = T.audit_log.filter((a) => !(a.admin_id === A.id && a.event === 'qbo_connect_try'));
  const again = await connect(A, coA, realmA);
  check('owner reconnects', again.f.status === 200 && T.qbo_connections.find((c) => c.company_id === coA).status === 'active', again.f.text);
  r = await call({ action: 'preview', ...base });
  check('after reconnecting the same QuickBooks company, sent days are still known (no double send)', r.status === 200 && r.j.rows.filter((x) => x.status === 'same').length >= 3, r.text);
}

// ═══ 8. disconnect ═════════════════════════════════════════════════════════════════════════════════════════
console.log('\n── disconnect');
{
  const row = T.qbo_connections.find((c) => c.company_id === coA);
  let r = await call({ action: 'disconnect', sessionToken: B.token, companyId: coA });
  check("owner B cannot disconnect A", r.status === 403 && T.qbo_connections.some((c) => c.company_id === coA), r.text);
  const liveRefresh = [...Q.refresh.entries()].filter(([, v]) => v.live && v.realm === realmA).map(([k]) => k);
  r = await call({ action: 'disconnect', sessionToken: A.token, companyId: coA });
  check('owner disconnects: revoked at Intuit', r.status === 200 && r.j.revoked === true && liveRefresh.every((t) => Q.revokes.includes(t)), r.text);
  check('...and the keys are deleted here', !T.qbo_connections.some((c) => c.company_id === coA) && !T.qbo_oauth_states.some((s) => s.company_id === coA));
  check("...B's connection is untouched", T.qbo_connections.some((c) => c.company_id === coB));
  r = await call({ action: 'preview', ...base });
  check('after disconnect: preview says not connected', r.status === 409 && r.j.error === 'not_connected', r.text);
  r = await call({ action: 'send', ...base, fingerprint: 'a'.repeat(64) });
  check('after disconnect: send refused', r.status === 409, r.text);
  check('the old keys are dead at Intuit', liveRefresh.every((t) => !Q.refresh.get(t).live));
  void row;
}

// ═══ 8b. reconnect, unreadable keys, caps, inactive people ═════════════════════════════════════════════════
console.log('\n── reconnect, unreadable keys, caps');
{
  const C = account(); const coC = company(C.id); const realmC = '9130350000000003';
  Q.employees[realmC] = [{ Id: '71', DisplayName: 'Cara Diaz' }];
  const eC = employee(coC, 'Cara Diaz'); const eCold = employee(coC, 'Old Worker');
  T.employees.find((e) => e.id === eCold).active = false;
  await connect(C, coC, realmC);
  const firstRefresh = [...Q.refresh.entries()].filter(([, v]) => v.live && v.realm === realmC).map(([k]) => k);
  let again = await connect(C, coC, realmC);
  check('reconnecting the SAME QuickBooks company does not revoke (it may share the connection at Intuit)', again.f.status === 200 && firstRefresh.length === 1 && !Q.revokes.includes(firstRefresh[0]), again.f.text);
  const realmC2 = '9130350000000004'; Q.employees[realmC2] = [{ Id: '81', DisplayName: 'Cara Diaz' }];
  const secondRefresh = [...Q.refresh.entries()].filter(([, v]) => v.live && v.realm === realmC).map(([k]) => k).pop();
  again = await connect(C, coC, realmC2);
  check('reconnecting ANOTHER QuickBooks company revokes the previous grant', again.f.status === 200 && Q.revokes.includes(secondRefresh), again.f.text);
  again = await connect(C, coC, realmC);
  // no reconnect while a send holds the lock
  const rowL = T.qbo_connections.find((c) => c.company_id === coC);
  rowL.send_lock_until = new Date(Date.now() + 60000).toISOString();
  const encBefore = rowL.realm_enc;
  again = await connect(C, coC, realmC2);
  check('reconnect while a send is running: 409 busy, the connection is unchanged', again.f.status === 409 && again.f.j.error === 'busy' && rowL.realm_enc === encBefore, again.f.text);
  rowL.send_lock_until = null;
  T.audit_log = T.audit_log.filter((a) => !(a.admin_id === C.id && a.event === 'qbo_connect_try'));

  let r = await call({ action: 'employees', sessionToken: C.token, companyId: coC });
  const old = r.j.employees.find((e) => e.id === eCold);
  check('inactive PunchClock employees are listed, marked inactive', r.status === 200 && old && old.active === false && r.j.employees.find((e) => e.id === eC).active === true, r.text);
  r = await call({ action: 'map_set', sessionToken: C.token, companyId: coC, mappings: [{ emp_id: eCold, qbo_employee_id: '71' }] });
  check('...and can be matched (their past hours may need sending)', r.status === 200, r.text);

  // matches belong to one QuickBooks company: a match made for another realm does not block this one
  const rhC = T.qbo_connections.find((c) => c.company_id === coC).realm_hash;
  T.qbo_employee_map.push({ company_id: coC, emp_id: eC, qbo_employee_id: '71', realm_hash: 'other-realm', updated_at: new Date().toISOString() });
  r = await call({ action: 'map_set', sessionToken: C.token, companyId: coC, mappings: [{ emp_id: eCold, qbo_employee_id: null }, { emp_id: eC, qbo_employee_id: '71' }] });
  check('a match kept for another QuickBooks company does not collide with this one', r.status === 200 && T.qbo_employee_map.filter((m) => m.company_id === coC && m.realm_hash === rhC).length === 1, r.text);

  // the stored key cannot be read back: the connection is marked "reconnect", not left half-alive
  const rowC = T.qbo_connections.find((c) => c.company_id === coC);
  rowC.refresh_enc = await mod.seal('ref-x', coB, 'refresh');      // sealed for another company: will not open here
  rowC.access_expires_at = new Date(Date.now() - 1000).toISOString();
  r = await call({ action: 'employees', sessionToken: C.token, companyId: coC });
  check('unreadable refresh key: 409 reconnect and the row says reconnect', r.status === 409 && r.j.error === 'reconnect' && rowC.status === 'reconnect' && rowC.refresh_enc === null && rowC.refresh_lock_until === null, r.text);
  await connect(C, coC, realmC);
  const rowC2 = T.qbo_connections.find((c) => c.company_id === coC);
  rowC2.realm_enc = await mod.seal('9130350000000001', coA, 'realm');
  r = await call({ action: 'employees', sessionToken: C.token, companyId: coC });
  check('unreadable company number: 409 reconnect, nothing asked of Intuit for another realm', r.status === 409 && rowC2.status === 'reconnect' && !outbound.slice(-3).some((o) => o.url.includes('9130350000000001')), r.text);
  await connect(C, coC, realmC);

  // rotating the token key: connections must be made again, but sent days stay known (no double send)
  const rhBefore = T.qbo_connections.find((c) => c.company_id === coC).realm_hash;
  process.env.QBO_TOKEN_KEY = 'tokenkey-' + rnd(24);
  r = await call({ action: 'employees', sessionToken: C.token, companyId: coC });
  check('after a token key change the old keys do not open: reconnect', r.status === 409 && r.j.error === 'reconnect', r.text);
  T.audit_log = T.audit_log.filter((a) => !(a.admin_id === C.id && a.event === 'qbo_connect_try'));
  await connect(C, coC, realmC);
  check('...and after reconnecting, the QuickBooks company is recognised as the same one (send history kept)', T.qbo_connections.find((c) => c.company_id === coC).realm_hash === rhBefore);
  const savedRealmKey = process.env.QBO_REALM_KEY; delete process.env.QBO_REALM_KEY;
  const s5 = await call({ action: 'connect_start', sessionToken: C.token, companyId: coC });
  const code5 = 'code_' + rnd(10); Q.codes.set(code5, realmC);
  r = await call({ action: 'connect_finish', sessionToken: C.token, code: code5, state: new URL(s5.j.url).searchParams.get('state'), realmId: realmC });
  process.env.QBO_REALM_KEY = savedRealmKey;
  check('no realm key configured: 503 not_configured', r.status === 503 && r.j.error === 'not_configured', r.text);

  // caps count the attempt first
  const at = new Date().toISOString();
  for (let i = 0; i < 200; i++) T.audit_log.push({ id: seq++, admin_id: C.id, event: 'qbo_read', at });
  r = await call({ action: 'employees', sessionToken: C.token, companyId: coC });
  check('reads that reach Intuit are capped per owner per hour (429)', r.status === 429 && r.j.error === 'too_many', r.text);
  for (let i = 0; i < 60; i++) T.audit_log.push({ id: seq++, admin_id: C.id, event: 'qbo_map', at });
  r = await call({ action: 'map_set', sessionToken: C.token, companyId: coC, mappings: [] });
  check('match saves are capped per owner per hour (429)', r.status === 429, r.text);
  for (let i = 0; i < 60; i++) T.audit_log.push({ id: seq++, admin_id: C.id, event: 'qbo_send_try', at });
  r = await call({ action: 'send', sessionToken: C.token, companyId: coC, ...P, fingerprint: 'a'.repeat(64) });
  check('send attempts (even with a wrong fingerprint) are capped per owner per hour (429)', r.status === 429, r.text);
}

// ═══ 9. outages and hygiene ════════════════════════════════════════════════════════════════════════════════
console.log('\n── outages and hygiene');
{
  dbDown = true;
  const r = await call({ action: 'status', sessionToken: B.token, companyId: coB });
  dbDown = false;
  check('database down: refused, not allowed', r.status === 401 || r.status === 503, r.text);
  delete process.env.QBO_TOKEN_KEY;
  const r2 = await call({ action: 'employees', sessionToken: B.token, companyId: coB });
  check('no encryption key configured: 503, nothing reaches Intuit in clear', r2.status === 503 && r2.j.error === 'not_configured', r2.text);
  const allOut = JSON.stringify(logs);
  const secrets = [...Q.refresh.keys(), ...Q.access.keys(), process.env.QBO_CLIENT_SECRET, process.env.SUPABASE_SERVICE_ROLE_KEY];
  check('no token or secret was ever written to the log', !secrets.some((x) => x && allOut.includes(x)));
  const audits = JSON.stringify(T.audit_log);
  check('the audit log has events and counts only (no tokens, realm, names, hours)', T.audit_log.some((a) => a.event === 'qbo_send') && !secrets.some((x) => x && audits.includes(x)) && !audits.includes(realmA) && !audits.includes('Ana'));
  const dbWrites = outbound.filter((o) => o.url.startsWith(BASE) && o.method !== 'GET').map((o) => o.body).join('\n');
  check('nothing written to the database holds a token in clear', ![...Q.refresh.keys(), ...Q.access.keys()].some((x) => dbWrites.includes(x)));
  check('no URL ever carried a token', !outbound.some((o) => [...Q.refresh.keys(), ...Q.access.keys()].some((x) => o.url.includes(x))));
  // The hours really come from the payroll summary's rule: day_totals is built on totalsForPunches.
  const sps = readFileSync(new URL('../supabase/functions/send-period-summary/index.ts', import.meta.url), 'utf8');
  const blk = sps.slice(sps.indexOf("body.action === 'day_totals'"), sps.indexOf("body.action === 'day_totals'") + 2500);
  check('day_totals reuses totalsForPunches (no fourth hours rule)', blk.includes('totalsForPunches(') && blk.includes('fixedRuleOf(e)') && blk.includes('paidBreakMinutes(co)'));
  // Overtime flag: the QuickBooks preview and the payroll email must agree; NULL counts as off in both (WP3 rule).
  const dtStart = sps.indexOf("body.action === 'day_totals'");
  const dtBlk = sps.slice(dtStart, sps.indexOf('return new Response', dtStart) + 200);
  check('day_totals overtime flag: NULL counts as off, like the payroll email', /track_overtime: co\.track_overtime === true/.test(dtBlk) && !/track_overtime !== false/.test(dtBlk));
  check('the payroll email uses the same overtime rule', (sps.match(/company\.track_overtime === true/g) || []).length >= 2);
  const src = readFileSync(new URL('../supabase/functions/qbo/index.ts', import.meta.url), 'utf8');
  check('the qbo function holds no hours rule of its own', !/punched_at|punch_rounding|ot_daily_hours/.test(src));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
