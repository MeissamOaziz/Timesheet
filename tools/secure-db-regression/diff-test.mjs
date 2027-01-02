// Differential test: the deployed secure-db (OLD) vs the edited file (NEW), same requests, same fake database.
// Compares every response (status + body) and every upstream database call (method, url, body).
// Usage: node tools/secure-db-regression/diff-test.mjs <old.ts> <new.ts> [groups-allowed-to-differ,...]
//   e.g. git show HEAD:supabase/functions/secure-db/index.ts > /tmp/old.ts
//        node tools/secure-db-regression/diff-test.mjs /tmp/old.ts supabase/functions/secure-db/index.ts unlisted-tables
// Exit code 1 if any request outside the allowed groups behaves differently.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [oldPath, newPath, allowDiffArg] = process.argv.slice(2);
const allowDiff = new Set((allowDiffArg || '').split(',').filter(Boolean));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'secure-db-diff-'));

// ---------- fake database ----------
const FUTURE = new Date(Date.now() + 36e5).toISOString();
const sessions = { tokOwner: 'a1', tokMgr: 'a2', tokSuper: 'sa', tokOther: 'b1', tokExpired: 'a1' };
const admins = {
  a1: { id: 'a1', parent_admin_id: null, role: 'admin', status: 'active' },
  a2: { id: 'a2', parent_admin_id: 'a1', role: 'manager', status: 'active' },
  sa: { id: 'sa', parent_admin_id: null, role: 'super_admin', status: 'active' },
  b1: { id: 'b1', parent_admin_id: null, role: 'admin', status: 'active' },
};
const companiesOf = { a1: ['c1'], b1: ['c9'] };
const sitesOf = { c1: ['s1', 's2'], c9: ['s9'] };
const employeesOf = { c1: ['e1', 'e2'], c9: ['e9'] };
const bigPunches = Array.from({ length: 2500 }, (_, i) => ({ id: 'p' + String(i).padStart(5, '0'), emp_id: 'e1', type: i % 2 ? 'OUT' : 'IN', punched_at: new Date(2026, 9, 1, 0, 0, i).toISOString(), site_id: 's1' }));
const E_LOCKED = '00000000-0000-4000-8000-0000000000e4';
const E_OWN = '00000000-0000-4000-8000-0000000000e1', E_NOMAIL = '00000000-0000-4000-8000-0000000000e2', E_OTHER = '00000000-0000-4000-8000-0000000000e9', E_THROTTLED = '00000000-0000-4000-8000-0000000000e3';
const T_OK = '11111111-1111-4111-8111-111111111111', T_OTHER = '11111111-1111-4111-8111-111111111112', T_EXPIRED = '11111111-1111-4111-8111-111111111113', T_USED = '11111111-1111-4111-8111-111111111114';
const J_OK = '22222222-2222-4222-8222-222222222221', J_PENDING = '22222222-2222-4222-8222-222222222222', J_OTHER = '22222222-2222-4222-8222-222222222223', J_DENIED = '22222222-2222-4222-8222-222222222224';
const PAST = new Date(Date.now() - 864e5).toISOString();
const empRows = {
  [E_OWN]: { id: E_OWN, name: 'Ann Lee', email: 'Ann@x.ca', company_id: 'c1', site_id: 's1', pin: '1234', fixed_paid_minutes: 60, fixed_paid_from: '2026-12-01' },
  [E_NOMAIL]: { id: E_NOMAIL, name: 'No Mail', email: null, company_id: 'c1', site_id: 's1', pin: '2222' },
  [E_THROTTLED]: { id: E_THROTTLED, name: 'Busy Bee', email: null, company_id: 'c1', site_id: 's1', pin: '3333' },
  [E_OTHER]: { id: E_OTHER, name: 'Other Tenant', email: 'o@other.ca', company_id: 'c9', site_id: 's9', pin: '9999' },
};
const E_S2 = '00000000-0000-4000-8000-0000000000e5', E_GHOST = '00000000-0000-4000-8000-0000000000ee';
empRows[E_S2] = { id: E_S2, name: 'Site Two', email: null, company_id: 'c1', site_id: 's2', pin: '5555' };
const feedRows = { [E_OWN]: { employee_id: E_OWN, token_hash: 'f'.repeat(64), created_at: '2026-11-10T12:00:00Z', last_read_at: '2026-11-13T08:00:00Z' },
  [E_S2]: { employee_id: E_S2, token_hash: 'e'.repeat(64), created_at: '2026-11-11T12:00:00Z', last_read_at: null },
  [E_OTHER]: { employee_id: E_OTHER, token_hash: 'd'.repeat(64), created_at: '2026-11-12T12:00:00Z', last_read_at: null } };
empRows.e1 = { id: 'e1', company_id: 'c1', site_id: 's1' }; empRows.e9 = { id: 'e9', company_id: 'c9', site_id: 's9' };
// kiosk integrity (2026-12-19): a deactivated employee at s1 with a PIN, and the operation id that "already landed"
const E_INACTIVE = '00000000-0000-4000-8000-0000000000e7';
empRows[E_INACTIVE] = { id: E_INACTIVE, name: 'Gone Away', email: null, company_id: 'c1', site_id: 's1', pin: '7777', active: false };
empRows.enamed = { id: 'enamed', name: 'Real Name', company_id: 'c1', site_id: 's1', active: true };
const LBL_UUID = '88888888-8888-4888-8888-888888888881';
const OP_DUP = '77777777-7777-4777-8777-777777777771', OP_NEW = '77777777-7777-4777-8777-777777777772';
const invRows = {
  [T_OK]: { token: T_OK, email: 'inv@x.ca', role: 'manager', company_id: 'c1', status: 'pending', expires_at: FUTURE },
  [T_OTHER]: { token: T_OTHER, email: 'inv@other.ca', role: 'co_admin', company_id: 'c9', status: 'pending', expires_at: FUTURE },
  [T_EXPIRED]: { token: T_EXPIRED, email: 'old@x.ca', role: 'co_admin', company_id: 'c1', status: 'pending', expires_at: PAST },
  [T_USED]: { token: T_USED, email: 'used@x.ca', role: 'co_admin', company_id: 'c1', status: 'accepted', expires_at: FUTURE },
};
const portalRows = {
  [E_OWN]: { employee_id: E_OWN, email: 'ann@x.ca', invite_token: 'tok abc/123', token_expires_at: FUTURE, status: 'invited' },
  [E_NOMAIL]: { employee_id: E_NOMAIL, email: 'nomail@x.ca', invite_token: null, token_expires_at: FUTURE, status: 'active' },
  [E_OTHER]: { employee_id: E_OTHER, email: 'o@other.ca', invite_token: 'zzz', token_expires_at: FUTURE, status: 'invited' },
};
const joinRows = {
  [J_OK]: { id: J_OK, requester_email: 'new@x.ca', requester_name: 'New Person', target_admin_id: 'a1', status: 'approved' },
  [J_PENDING]: { id: J_PENDING, requester_email: 'p@x.ca', requester_name: 'Pending', target_admin_id: 'a1', status: 'pending' },
  [J_OTHER]: { id: J_OTHER, requester_email: 'x@other.ca', requester_name: 'X', target_admin_id: 'b1', status: 'approved' },
  [J_DENIED]: { id: J_DENIED, requester_email: 'd@x.ca', requester_name: '', target_admin_id: 'a1', status: 'denied' },
};
const adminProfile = {
  a1: { name: 'Owner Name', email: 'o@x.ca', plan: 'starter', created_at: '2026-01-01T00:00:00Z' },
  a2: { name: 'Manager Name', email: 'm@x.ca', plan: 'free', created_at: '2026-02-01T00:00:00Z' },
  sa: { name: 'Super', email: 's@x.ca', plan: 'free', created_at: '2025-01-01T00:00:00Z' },
  b1: { name: 'Other Owner', email: 'b@y.ca', plan: 'free', created_at: '2026-03-01T00:00:00Z' },
  a3: { name: 'Brand New', email: 'new-account@x.ca', plan: 'free', created_at: new Date().toISOString() },
};
// Scheduling trial: t1 is inside its free trial, x1 used it up, d1 has never started one
sessions.tokTrial = 't1'; sessions.tokTrialOver = 'x1'; sessions.tokNoTrial = 'd1';
admins.t1 = { id: 't1', parent_admin_id: null, role: 'admin', status: 'active' };
admins.x1 = { id: 'x1', parent_admin_id: null, role: 'admin', status: 'active' };
admins.d1 = { id: 'd1', parent_admin_id: null, role: 'admin', status: 'active' };
companiesOf.t1 = ['c7']; companiesOf.x1 = ['c6'];
sitesOf.c7 = ['s7']; sitesOf.c6 = ['s6'];
// Growth includes Scheduling (2026-11-26): g1 is a Growth owner with no add-on and no trial, company c5, site s5
sessions.tokGrowth = 'g1'; admins.g1 = { id: 'g1', parent_admin_id: null, role: 'admin', status: 'active' };
companiesOf.g1 = ['c5']; sitesOf.c5 = ['s5'];
sessions.tokNew = 'a3'; admins.a3 = { id: 'a3', parent_admin_id: null, role: 'admin', status: 'active' };
// Private images: an account whose company id is a real uuid (uploads are filed under <company uuid>/)
const CO_IMG = '55555555-5555-4555-8555-555555555551', CO_FOREIGN = '55555555-5555-4555-8555-555555555552', SITE_UUID = '66666666-6666-4666-8666-666666666661';
sessions.tokImg = 'im1'; admins.im1 = { id: 'im1', parent_admin_id: null, role: 'admin', status: 'active' }; companiesOf.im1 = [CO_IMG];
const PUB = 'https://fake.supabase.co/storage/v1/object/public';
const tables = {
  punches: bigPunches,
  employees: [{ id: 'e1', name: 'A', company_id: 'c1', site_id: 's1', pin: '1234', email: 'a@x.ca', send_report: true, later_column: 'x' }, { id: 'e2', name: 'B', company_id: 'c1', site_id: 's2', pin: '2222' }],
  shifts: [{ id: 'sh1', employee_id: 'e1', shift_date: '2026-10-19', start_time: '08:00:00', end_time: '16:00:00', label_id: null }],
  visitors: [{ id: 'v1', company_id: 'c1', site_id: 's1', full_name: 'V', company_name: 'Acme', phone: '514-555-0100', email: 'v@x.ca', checked_in_at: '2026-12-16T14:00:00Z', checked_out_at: null, later_column: 'x' }],
  companies: [{ id: 'c1', admin_id: 'a1', name: 'Co', punch_label_mode: 'off' }],
  admins: [{ id: 'a1', name: 'Owner', email: 'o@x.ca', password: 'HASH', role: 'admin', status: 'active' }],
  work_labels: [{ id: 'l1', company_id: 'c1', name: 'Counter', color: '#4f8ef7', active: true, sort_order: 0 }],
  announcements: [{ id: 'n1', title: 'T', body: 'B', created_at: '2026-10-01' }],
  admin_sessions: [{ token: 'SECRET-TOKEN', admin_id: 'sa', expires_at: FUTURE }],
  email_codes: [{ id: 'k1', email: 'x@y.z', purpose: 'password_reset', code_hash: 'HASH' }],
  audit_log: [{ id: 'au1', event: 'write' }],
};

// ---- rows for the notify / period-summary / survey / role cases (added 2026-11-01) ----
const NOW_ISO = new Date().toISOString(), HOUR_AGO = new Date(Date.now() - 36e5).toISOString();
const RCP_C1 = '77777777-7777-4777-8777-777777777771', RCP_C9 = '77777777-7777-4777-8777-777777777779';
const MPR_OK = '33333333-3333-4333-8333-333333333331', MPR_S2 = '33333333-3333-4333-8333-333333333332', MPR_OLD = '33333333-3333-4333-8333-333333333333', MPR_DUP = '33333333-3333-4333-8333-333333333334', MPR_APPR = '33333333-3333-4333-8333-333333333335', MPR_OTHER = '33333333-3333-4333-8333-333333333336', MPR_E2 = '33333333-3333-4333-8333-333333333337';
const MPR_PORTAL = '33333333-3333-4333-8333-333333333338', MPR_KIOSK_E1 = '33333333-3333-4333-8333-333333333339', MPR_PORTAL_OLD = '33333333-3333-4333-8333-33333333333a';
const mprRows = {
  [MPR_OK]: { id: MPR_OK, company_id: 'c1', site_id: 's1', emp_id: 'e1', status: 'pending', created_at: NOW_ISO },
  [MPR_S2]: { id: MPR_S2, company_id: 'c1', site_id: 's2', emp_id: 'e1', status: 'pending', created_at: NOW_ISO },
  [MPR_OLD]: { id: MPR_OLD, company_id: 'c1', site_id: 's1', emp_id: 'e1', status: 'pending', created_at: HOUR_AGO },
  [MPR_DUP]: { id: MPR_DUP, company_id: 'c1', site_id: 's1', emp_id: 'e1', status: 'pending', created_at: NOW_ISO },
  [MPR_APPR]: { id: MPR_APPR, company_id: 'c1', site_id: 's1', emp_id: 'e1', status: 'approved', created_at: HOUR_AGO },
  [MPR_OTHER]: { id: MPR_OTHER, company_id: 'c9', site_id: 's9', emp_id: 'e9', status: 'approved', created_at: HOUR_AGO },
  [MPR_E2]: { id: MPR_E2, company_id: 'c1', site_id: 's2', emp_id: 'e2', status: 'approved', created_at: HOUR_AGO },
  // Filed by the employee from the app or portal (portal_request_missed_punch, 2026-11-24).
  [MPR_PORTAL]: { id: MPR_PORTAL, company_id: 'c1', site_id: 's1', emp_id: E_OWN, status: 'pending', requested_by: 'employee', created_at: NOW_ISO },
  [MPR_KIOSK_E1]: { id: MPR_KIOSK_E1, company_id: 'c1', site_id: 's1', emp_id: E_OWN, status: 'pending', created_at: NOW_ISO },
  [MPR_PORTAL_OLD]: { id: MPR_PORTAL_OLD, company_id: 'c1', site_id: 's1', emp_id: E_OWN, status: 'pending', requested_by: 'employee', created_at: HOUR_AGO },
};
const TO_OK = '44444444-4444-4444-8444-444444444441', TO_ADMIN = '44444444-4444-4444-8444-444444444442';
const toRows = {
  [TO_OK]: { id: TO_OK, company_id: 'c1', site_id: 's1', emp_id: E_OWN, status: 'pending', requested_by: 'employee', created_at: NOW_ISO },
  [TO_ADMIN]: { id: TO_ADMIN, company_id: 'c1', site_id: 's1', emp_id: E_OWN, status: 'pending', requested_by: 'admin', created_at: NOW_ISO },
};
const TOK_S_OK = 'aa11bb22cc33dd44aa11bb22cc33dd44', TOK_S_SENT = 'aa11bb22cc33dd44aa11bb22cc33dd45', TOK_S_OLD = 'aa11bb22cc33dd44aa11bb22cc33dd46', TOK_S_DUP = 'aa11bb22cc33dd44aa11bb22cc33dd47';
const INV_DUP = 'inv-dup';
const surveyInvites = {
  [TOK_S_OK]: { id: 'inv-ok', status: 'responded', responded_at: NOW_ISO },
  [TOK_S_SENT]: { id: 'inv-sent', status: 'sent', responded_at: null },
  [TOK_S_OLD]: { id: 'inv-old', status: 'responded', responded_at: HOUR_AGO },
  [TOK_S_DUP]: { id: INV_DUP, status: 'responded', responded_at: NOW_ISO },
};
admins.a4 = { id: 'a4', parent_admin_id: 'a1', role: 'manager', status: 'active' };   // a second manager under a1
admins.a5 = { id: 'a5', parent_admin_id: 'a1', role: 'admin', status: 'active' };     // a co-admin under a1
sessions.tokCoAdmin = 'a5';
// ---- suspended owner (audit E-09, 2026-12-20): sO is suspended for non-payment; sC co-admin, sM manager under it ----
admins.sO = { id: 'sO', parent_admin_id: null, role: 'admin', status: 'suspended' }; sessions.tokSuspOwner = 'sO';
admins.sC = { id: 'sC', parent_admin_id: 'sO', role: 'admin', status: 'active' }; sessions.tokSuspCo = 'sC';
admins.sM = { id: 'sM', parent_admin_id: 'sO', role: 'manager', status: 'active' }; sessions.tokSuspMgr = 'sM';
admins.sU = { id: 'sU', parent_admin_id: 'wU', role: 'admin', status: 'active' }; sessions.tokOwnerUnreadable = 'sU';
empRows.e2 = { id: 'e2', company_id: 'c1', site_id: 's2' };

// ---- manager write scope (added 2026-11-05) ----
// a2 is a manager of site s1 only (see the manager_sites rule below). f1 is a second owner whose company cF has switched
// "managers can schedule staff from all sites" on; its manager fm runs sF1 only.
admins.f1 = { id: 'f1', parent_admin_id: null, role: 'admin', status: 'active' };
admins.fm = { id: 'fm', parent_admin_id: 'f1', role: 'manager', status: 'active' };
sessions.tokFlagOwn = 'f1'; sessions.tokFlagMgr = 'fm';
companiesOf.f1 = ['cF']; sitesOf.cF = ['sF1', 'sF2']; employeesOf.cF = ['eF1', 'eF2'];
empRows.eF1 = { id: 'eF1', company_id: 'cF', site_id: 'sF1' }; empRows.eF2 = { id: 'eF2', company_id: 'cF', site_id: 'sF2' };
const siteCompanyOf = { s1: 'c1', s2: 'c1', s9: 'c9', sF1: 'cF', sF2: 'cF' };
sessions.tokMgrNoSites = 'a4'; // a4 is a manager under a1 with no assigned site
// ---- plan limits (added 2026-11-05) ----
// l1: Free, at its 10 employees and 1 site. l2: Starter with 2 extra seats (27 employees), 26 active, at its 2 sites.
// l3: a comped account on the 'unlimited' plan (30 employees). l4: Growth at its 6 sites, its 1 company (one company per account on every paid plan since 2026-12-01).
for (const [id, tok] of [['l1', 'tokL1'], ['l2', 'tokL2'], ['l3', 'tokL3'], ['l4', 'tokL4']]) { admins[id] = { id, parent_admin_id: null, role: 'admin', status: 'active' }; sessions[tok] = id; }
// l5: a co-admin of the comped account l3 (the only kind of account that may still have several companies)
admins.l5 = { id: 'l5', parent_admin_id: 'l3', role: 'admin', status: 'active' }; sessions.tokL5 = 'l5';
companiesOf.l1 = ['cL1']; companiesOf.l2 = ['cL2']; companiesOf.l3 = ['cG']; companiesOf.l4 = ['cL4'];
sitesOf.cL1 = ['sL1']; sitesOf.cL2 = ['sL2a', 'sL2b']; sitesOf.cG = ['sG']; sitesOf.cL4 = ['sa', 'sb', 'sc', 'sd', 'se', 'sf'];
employeesOf.cL1 = ['eL1']; employeesOf.cL2 = ['eL2']; employeesOf.cG = ['eG']; employeesOf.cL4 = ['eL4'];
const planOf = { a1: 'business', f1: 'business', b1: 'free', l1: 'free', l2: 'starter', l3: 'unlimited', l4: 'growth', g1: 'growth', x1: 'starter', d1: 'starter' };
const activeEmps = { cL1: 10, cL2: 26, cG: 30, cL4: 3 };
const siteCounts = { cL1: 1, cL2: 2, cG: 1, cL4: 6 };
const sr = (id, o) => ({ id, company_id: 'c1', ...o });
const scopeRows = {
  punches: { pS1: sr('pS1', { emp_id: 'e1', site_id: 's1' }), pS2: sr('pS2', { emp_id: 'e1', site_id: 's2' }),
    pNoneE1: sr('pNoneE1', { emp_id: 'e1', site_id: null }), pNoneE2: sr('pNoneE2', { emp_id: 'e2', site_id: null }),
    pF2: { id: 'pF2', company_id: 'cF', emp_id: 'eF2', site_id: 'sF2' } },
  time_off: { toS1: sr('toS1', { emp_id: 'e1', site_id: 's1' }), toS2: sr('toS2', { emp_id: 'e2', site_id: 's2' }) },
  missed_punch_requests: { mS1: sr('mS1', { emp_id: 'e1', site_id: 's1' }), mS2: sr('mS2', { emp_id: 'e2', site_id: 's2' }) },
  shifts: { shS1: sr('shS1', { employee_id: 'e1', site_id: 's1' }), shS2: sr('shS2', { employee_id: 'e2', site_id: 's2' }),
    shF2: { id: 'shF2', company_id: 'cF', employee_id: 'eF2', site_id: 'sF2' } },
  visitors: { vS1: sr('vS1', { site_id: 's1' }), vS2: sr('vS2', { site_id: 's2' }) },
  availability: { avE1: { id: 'avE1', employee_id: 'e1' }, avE2: { id: 'avE2', employee_id: 'e2' } },
  employee_portal: { epE1: { id: 'epE1', employee_id: 'e1' }, epE2: { id: 'epE2', employee_id: 'e2' } },
  kiosk_devices: { kd1: sr('kd1', { site_id: 's1' }), kd2: sr('kd2', { site_id: 's2' }) },
};

// ---- admin Apple Watch (added 2026-11-28) ----
// Watch tokens (64 hex) -> the admin behind them. wS: a Starter owner (rank 1; the watch is Growth and up since 2026-11-29).
// g1: a Growth owner (rank 2). wX: suspended. wR: has used up its decisions.
const W = (ch) => ch.repeat(64);
const watchTokens = { [W('a')]: { admin: 'a1' }, [W('b')]: { admin: 'a2' }, [W('c')]: { admin: 'b1' }, [W('d')]: { admin: 'a1', expired: true },
  [W('e')]: { admin: 'sa' }, [W('1')]: { admin: 'wX' }, [W('2')]: { admin: 'wR' }, [W('3')]: { admin: 'wS' }, [W('4')]: { admin: 'g1' },
  // F5: the database cannot answer: the token lookup (5), the admin row (6), the plan (7), the companies (8). 503, never 401.
  [W('6')]: { admin: 'wU' }, [W('7')]: { admin: 'wP' }, [W('8')]: { admin: 'wC' } };
for (const id of ['wU', 'wP', 'wC']) admins[id] = { id, parent_admin_id: null, role: 'admin', status: 'active' };
sessions.tokWP = 'wP';
// a5 (co-admin) follows 25 employees of its own account; a2 (manager of s1) follows one at s2, which must be pruned
for (let i = 0; i < 25; i++) empRows['f' + i] = { id: 'f' + i, company_id: 'c1', site_id: 's1' };
admins.wS = { id: 'wS', parent_admin_id: null, role: 'admin', status: 'active' }; sessions.tokWS = 'wS'; companiesOf.wS = ['cWS'];
admins.wSc = { id: 'wSc', parent_admin_id: 'wS', role: 'admin', status: 'active' }; sessions.tokWSCo = 'wSc';   // co-admin of the Starter owner
admins.wX = { id: 'wX', parent_admin_id: null, role: 'admin', status: 'suspended' };
admins.wR = { id: 'wR', parent_admin_id: null, role: 'admin', status: 'active' }; companiesOf.wR = ['c1'];
const MPR_W_IN = '33333333-3333-4333-8333-3333333333b1', MPR_W_IN2 = '33333333-3333-4333-8333-3333333333b2', MPR_W_OUT = '33333333-3333-4333-8333-3333333333b3';
mprRows[MPR_W_IN] = { id: MPR_W_IN, company_id: 'c1', site_id: 's1', emp_id: E_OWN, emp_name: 'Ann Lee', type: 'IN', requested_date: '2026-11-20', requested_time: '09:00:00', status: 'pending', created_at: NOW_ISO };
mprRows[MPR_W_IN2] = { id: MPR_W_IN2, company_id: 'c1', site_id: 's1', emp_id: E_THROTTLED, emp_name: 'Busy Bee', type: 'IN', requested_date: '2026-11-20', requested_time: '09:00:00', status: 'pending', created_at: NOW_ISO };
mprRows[MPR_W_OUT] = { id: MPR_W_OUT, company_id: 'c1', site_id: 's1', emp_id: E_NOMAIL, emp_name: 'No Mail', type: 'OUT', requested_date: '2026-11-20', requested_time: '17:00:00', status: 'pending', created_at: NOW_ISO };
const TO_W_S2 = '44444444-4444-4444-8444-4444444444b1', TO_W_S1 = '44444444-4444-4444-8444-4444444444b2';
toRows[TO_W_S2] = { id: TO_W_S2, company_id: 'c1', site_id: null, emp_id: E_S2, status: 'pending', requested_by: 'employee', created_at: NOW_ISO };
toRows[TO_W_S1] = { id: TO_W_S1, company_id: 'c1', site_id: null, emp_id: E_OWN, status: 'pending', requested_by: 'employee', created_at: NOW_ISO };
// The punches around a missed-punch moment, per employee: Busy Bee is already IN at 13:00Z (08:00 in Toronto).
const pick0 = (map, key) => (map[key] ? [map[key]] : []);
const aroundOf = { [E_THROTTLED]: [{ id: 'pz', type: 'IN', punched_at: '2026-11-20T13:00:00.000Z', punch_date: '2026-11-20', punch_time: '08:00:00', source: 'kiosk', is_manual: false }] };

function parse(u) {
  const url = new URL(u);
  const m = /\/rest\/v1\/([^?]+)/.exec(url.pathname);
  return { kind: m ? 'rest' : (url.pathname.includes('/functions/v1/') ? 'fn' : 'other'), name: m ? m[1] : url.pathname, q: url.searchParams, raw: url.search.slice(1) };
}
let upstream = [];
function makeFetch() {
  return async (u, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const p = parse(String(u));
    const dryHdr = !!(init.headers && init.headers['x-dry-run']);
    // Since 2026-11-20 the session lookup is an RPC (tokens are stored hashed). Record it in the old REST shape so an old
    // build and a new one compare like for like; the answer below is the same fake table either way.
    if (p.kind === 'rest' && p.name === 'rpc/_admin_session_lookup') {
      let b = {}; try { b = JSON.parse(init.body); } catch { }
      upstream.push({ method: 'GET', url: `/rest/v1/admin_sessions?token=eq.${b.p_token}&select=admin_id,expires_at&limit=1`, body: null, prefer: null, dry: dryHdr });
      const tok = String(b.p_token || ''); const aid = sessions[tok];
      return new Response(JSON.stringify(aid ? [{ admin_id: aid, expires_at: tok === 'tokExpired' ? new Date(Date.now() - 1e3).toISOString() : FUTURE }] : []), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    upstream.push({ method, url: String(u).replace('https://fake.supabase.co', ''), body: init.body ? String(init.body).slice(0, 60000) : null, prefer: (init.headers && init.headers.Prefer) || null, dry: dryHdr });
    const j = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...extra } });
    if (/\/storage\/v1\/object\/sign\//.test(String(u))) {
      // batch endpoint: POST /object/sign/<bucket> {expiresIn, paths}; a path containing "missing" cannot be signed
      const bucket = String(u).split('/object/sign/')[1]; let b = {}; try { b = JSON.parse(init.body); } catch { }
      return j((b.paths || []).map(pth => pth.includes('missing') ? { error: 'Object not found', path: pth, signedURL: null } : { error: null, path: pth, signedURL: `/object/sign/${bucket}/${pth}?token=T${b.expiresIn}` }));
    }
    if (p.kind === 'fn') { if (dryHdr) { let b = {}; try { b = JSON.parse(init.body); } catch { } return j({ success: true, dry: true, to: b.email, subject: 'S', html: '<html>' + (b.type || '') + '</html>' }); } return j({ success: true, sent: true }); }
    if (p.kind === 'rest' && p.name.startsWith('rpc/')) {
      if (p.name === 'rpc/get_kiosk_bootstrap_v2' || p.name === 'rpc/_kiosk_bootstrap_core') return j({ ok: true, site: { id: SITE_UUID, company_id: 'cK' }, company: { id: 'cK', name: 'Kiosk Co', logo_url: PUB + '/logos/kiosk-logo-1.png' },
        employees: [{ id: 'k1', name: 'K One', photo_url: PUB + '/avatars/kiosk-photo-1.png', has_pin: true }, { id: 'k2', name: 'K Two', photo_url: null, has_pin: false }] });
      if (p.name === 'rpc/issue_email_code') return j({ ok: true, exists: true, code: '123456', email: 'x@y.z', name: 'N' });
      if (p.name === 'rpc/kiosk_recent_punches') { let b = {}; try { b = JSON.parse(init.body); } catch { } return b.p_site_id === 's8' ? j({ message: 'function not found' }, 404) : j(tables.punches.slice(0, 12)); }
      // plan helpers: tenant b1 is a Free account past its preview, everyone else is paid
      if (p.name === 'rpc/_resolve_portal_session') { let b = {}; try { b = JSON.parse(init.body); } catch { } return j(b.p_token === 'ptokE1' ? E_OWN : b.p_token === 'ptokOther' ? E_OTHER : null); }
      if (p.name === 'rpc/has_paid_features') { let b = {}; try { b = JSON.parse(init.body); } catch { } return j(b.p_admin !== 'b1'); }
      if (p.name === 'rpc/company_has_paid_features') { let b = {}; try { b = JSON.parse(init.body); } catch { } return j(b.p_company !== 'c9'); }
      if (p.name === 'rpc/admin_plan_rank') { let b = {}; try { b = JSON.parse(init.body); } catch { } if (b.p_admin === 'wP') return j({ message: 'unavailable' }, 503); return j(b.p_admin === 'b1' ? 0 : b.p_admin === 'wS' ? 1 : b.p_admin === 'g1' ? 2 : 3); }
      // ---- admin Apple Watch (added 2026-11-28) ----
      if (p.name === 'rpc/_admin_watch_session_lookup') { let b = {}; try { b = JSON.parse(init.body); } catch { } if (b.p_token === W('5')) return j({ message: 'unavailable' }, 503); const w = watchTokens[b.p_token]; return j(w ? [{ admin_id: w.admin, expires_at: w.expired ? PAST : FUTURE }] : []); }
      if (p.name === 'rpc/admin_watch_whos_in') return j([
        { site_id: 's2', site_name: 'Zeta', employee_id: 'e2', name: 'B', since: '2026-11-28T13:00:00Z' },
        { site_id: 's1', site_name: 'Alpha', employee_id: 'e1', name: 'A', since: '2026-11-28T12:00:00Z' },
        { site_id: 's1', site_name: 'Alpha', employee_id: 'e3', name: 'C', since: '2026-11-28T11:00:00Z' }]);
      if (p.name === 'rpc/admin_issue_watch_session') { let b = {}; try { b = JSON.parse(init.body); } catch { } return j([{ result: b.p_session === 'tokMgrNoSites' ? 'rate_limited' : 'ok', watch_token: 'f'.repeat(64), watch_expires_at: FUTURE }]); }
      if (p.name === 'rpc/admin_watch_status') return j([{ label: 'Apple Watch', created_at: PAST, last_used_at: null, this_phone: true }]);
      if (p.name === 'rpc/admin_watch_signout') return j(1);
      if (p.name === 'rpc/admin_watch_approve_missed') return j('done');
      return j({ ok: true });
    }
    if (p.kind !== 'rest') return j({});
    const t = p.name;
    const eq = (k) => (p.q.get(k) || '').replace(/^eq\./, '');
    // ---- private notices (added 2026-12-25): a1 has one, b1's lookup fails ----
    if (t === 'account_notices') return eq('admin_id') === 'b1' ? j({ message: 'unavailable' }, 503) : j(eq('admin_id') === 'a1' ? [{ id: 'pn1', title: 'Private', body: 'For a1', created_at: '2026-12-25T12:00:00Z' }] : []);
    // ---- kiosk integrity (added 2026-12-19): a retried punch hits the unique (emp_id, client_op_id) index ----
    if (t === 'punches' && method === 'POST') { let b = {}; try { b = JSON.parse(init.body || '{}'); } catch { } if (b && b.client_op_id === OP_DUP) return j({ code: '23505', message: 'duplicate key value violates unique constraint "punches_emp_client_op_uidx"' }, 409); }
    if (t === 'sites' && method === 'GET' && p.q.get('select') === 'name' && eq('id') === 's1') return j([{ name: 'Main' }]);
    // ---- payroll test send to one recipient (WP4, 2026-12-22): the recipient must be the company's ----
    if (t === 'report_recipients' && method === 'GET' && p.q.get('select') === 'id') return j(eq('id') === RCP_C1 && eq('company_id') === 'c1' ? [{ id: RCP_C1 }] : []);
    // ---- tablet approval (added 2026-12-20) ----
    if (t === 'sites' && method === 'GET' && p.q.get('select') === 'require_device_token') return eq('id') === 'sDown' ? j({ message: 'unavailable' }, 503) : j([{ require_device_token: eq('id') === 'sQ' || eq('id') === SQ_UUID }]);
    if (t === 'kiosk_devices' && method === 'GET' && p.q.get('select') === 'secret_hash,revoked,approved_at') { const r = devRows[eq('site_id') + '|' + decodeURIComponent(eq('device_id'))]; return j(r ? [r] : []); }
    if (t === 'kiosk_devices' && method === 'PATCH' && (p.q.get('id') || '').startsWith('in.(')) {
      const ids = p.q.get('id').slice(4, -1).split(','); const cos = (p.q.get('company_id') || '').slice(4, -1).split(',');
      return j(ids.filter(id => kdCompany[id] && cos.includes(kdCompany[id])).map(id => ({ id, secret_hash: 'x'.repeat(64) })));
    }
    if (t === 'punches' && method === 'GET' && p.q.get('client_op_id') === 'eq.' + OP_DUP) return j([{ id: 'pDup', emp_id: eq('emp_id'), client_op_id: OP_DUP, site_id: 's1', type: 'IN', source: 'kiosk' }]);
    // ---- admin Apple Watch (added 2026-11-28): only queries the watch code makes ----
    if (t === 'admin_watch_sessions' && method === 'DELETE') return j([{ admin_id: eq('admin_id') }]);
    if (t === 'admins' && method === 'GET' && eq('id') === 'wU') return j({ message: 'unavailable' }, 503);
    if (t === 'admins' && method === 'GET' && p.q.get('select') === 'status') { const a = admins[eq('id')]; return j(a ? [{ status: a.status }] : []); }
    if (t === 'companies' && method === 'GET' && eq('admin_id') === 'wC') return j({ message: 'unavailable' }, 503);
    if (t === 'audit_log' && method === 'GET' && p.q.get('event') === 'eq.watch_decide') return j(eq('admin_id') === 'wR' ? Array.from({ length: 31 }, (_, i) => ({ id: i })) : [{ id: 1 }]);
    if (t === 'punches' && method === 'GET' && (p.q.get('select') || '').startsWith('id,type,punched_at')) return j(aroundOf[eq('emp_id')] || []);
    if (t === 'time_off' && method === 'GET' && p.q.has('id') && (p.q.get('select') || '').startsWith('id,company_id,site_id')) return j(pick0(toRows, eq('id')));
    if (t === 'employees' && method === 'GET' && (p.q.get('id') || '').startsWith('in.(') && ['id,site_id', 'id,company_id,site_id'].includes(p.q.get('select')) && p.q.get('limit') !== '1000') {
      const ids = p.q.get('id').slice(4, -1).split(',');
      return j(ids.map(id => empRows[id]).filter(Boolean).map(r => p.q.get('select') === 'id,site_id' ? { id: r.id, site_id: r.site_id } : { id: r.id, company_id: r.company_id, site_id: r.site_id }));
    }
    if (t === 'admin_punch_follows' && method === 'GET') {
      const a = eq('admin_id');
      return j(a === 'a5' ? Array.from({ length: 25 }, (_, i) => ({ employee_id: 'f' + i })) : a === 'a1' ? [{ employee_id: E_OWN }] : a === 'a2' ? [{ employee_id: E_S2 }] : []);
    }
    // ---- manager write scope (added 2026-11-05): what a write would hit, the employees behind it, site -> company, the flag ----
    if (method === 'GET' && scopeRows[t] && /^id,(emp_id|employee_id|site_id)/.test(p.q.get('select') || '')) {
      let rows = Object.values(scopeRows[t]);
      const listOf = (v) => v.startsWith('in.(') ? v.slice(4, -1).split(',') : [v.replace(/^eq\./, '')];
      if (p.q.get('id')) { const ids = listOf(p.q.get('id')); rows = rows.filter(r => ids.includes(r.id)); }
      for (const k of ['emp_id', 'employee_id']) { if (p.q.get(k)) { const ids = listOf(p.q.get(k)); rows = rows.filter(r => ids.includes(r[k])); } }
      if (eq('emp_id') === 'eBig') rows = Array.from({ length: 1001 }, (_, i) => ({ id: 'b' + i, emp_id: 'eBig', site_id: 's1', company_id: 'c1' }));
      const lim = parseInt(p.q.get('limit') || '0', 10);
      return j(lim ? rows.slice(0, lim) : rows);
    }
    if (t === 'employees' && method === 'GET' && p.q.get('select') === 'id,site_id,company_id' && p.q.has('id')) {
      const ids = (p.q.get('id') || '').replace(/^eq\./, '').replace(/^in\.\(|\)$/g, '').split(','); // id=eq.x (one row) or id=in.(x,y)
      return j(ids.map(id => empRows[id]).filter(Boolean).map(r => ({ id: r.id, site_id: r.site_id, company_id: r.company_id })));
    }
    if (t === 'sites' && method === 'GET' && p.q.get('select') === 'id,company_id' && p.q.has('id')) {
      const ids = (p.q.get('id') || '').replace(/^eq\./, '').replace(/^in\.\(|\)$/g, '').split(','); // id=eq.x (one row) or id=in.(x,y)
      return j(ids.filter(id => siteCompanyOf[id]).map(id => ({ id, company_id: siteCompanyOf[id] })));
    }
    if (t === 'companies' && method === 'GET' && p.q.has('managers_can_manage_staff')) return j([]);   // on everywhere: today's behaviour (the switch itself: tools/manager-punch-switches-test.mjs)
    if (t === 'companies' && method === 'GET' && p.q.has('managers_see_all_sites')) return j(eq('admin_id') === 'f1' ? [{ id: 'cF' }] : []);
    // ---- plan limits (added 2026-11-05): the owner's plan, company names, and how many are already there ----
    if (t === 'admins' && method === 'GET' && p.q.get('select') === 'plan,extra_seats') return j([{ plan: planOf[eq('id')] || 'free', extra_seats: eq('id') === 'l2' ? 2 : 0 }]);
    if (t === 'companies' && method === 'GET' && ['id,name', 'id'].includes(p.q.get('select')) && p.q.has('admin_id')) { const a = eq('admin_id'); return j((companiesOf[a] || []).map(id => ({ id, name: 'Acme Fence' }))); }
    if (t === 'employees' && method === 'GET' && p.q.get('select') === 'id' && p.q.get('active') === 'eq.true') {
      const cs = (p.q.get('company_id') || '').replace(/^in\.\(|\)$/g, '').split(',');
      const n = cs.reduce((sum, c) => sum + (activeEmps[c] || 0), 0); const lim = parseInt(p.q.get('limit') || String(n), 10);
      return j(Array.from({ length: Math.min(n, lim) }, (_, i) => ({ id: 'x' + i })));
    }
    if (t === 'employees' && method === 'GET' && p.q.get('select') === 'id,company_id' && p.q.get('active') === 'eq.false') return j([{ id: 'eLX', company_id: 'cL1' }]);
    if (t === 'sites' && method === 'GET' && p.q.get('select') === 'id' && /^eq\./.test(p.q.get('company_id') || '')) {
      const n = siteCounts[eq('company_id')] || 0; const lim = parseInt(p.q.get('limit') || String(n), 10);
      return j(Array.from({ length: Math.min(n, lim) }, (_, i) => ({ id: 'y' + i })));
    }
    if (t === 'admin_sessions' && p.q.has('token') && method === 'GET') {
      const tok = eq('token'); const aid = sessions[tok];
      return j(aid ? [{ admin_id: aid, expires_at: tok === 'tokExpired' ? new Date(Date.now() - 1e3).toISOString() : FUTURE }] : []);
    }
    if (t === 'admins' && method === 'GET' && p.q.get('select') && p.q.get('select').startsWith('id,parent_admin_id')) {
      const a = admins[eq('id')]; return j(a ? [a] : []);
    }
    if (t === 'admins' && method === 'GET' && p.q.get('select') === 'scheduling_addon') return j([{ scheduling_addon: ['a1', 'f1'].includes(eq('id')) }]);
    if (t === 'admins' && method === 'GET' && p.q.get('select') === 'scheduling_trial_ends_at') return j([{ scheduling_trial_ends_at: eq('id') === 't1' ? FUTURE : eq('id') === 'x1' ? PAST : null }]);
    if (t === 'admins' && method === 'GET' && p.q.get('select') === 'plan,scheduling_addon,scheduling_trial_ends_at') return j([{ plan: planOf[eq('id')] || 'free', scheduling_addon: ['a1', 'f1'].includes(eq('id')), scheduling_trial_ends_at: eq('id') === 't1' ? FUTURE : eq('id') === 'x1' ? PAST : null }]);
    if (t === 'admins' && method === 'GET' && p.q.get('select') === 'scheduling_addon,scheduling_trial_ends_at') return j([{ scheduling_addon: ['a1', 'f1'].includes(eq('id')), scheduling_trial_ends_at: eq('id') === 't1' ? FUTURE : eq('id') === 'x1' ? PAST : null }]);
    if (t === 'admins' && method === 'GET' && p.q.get('select') === 'id' && p.q.has('parent_admin_id')) return j([{ id: 'a2' }]);
    if (t === 'companies' && method === 'GET' && p.q.has('admin_id')) return j((companiesOf[eq('admin_id')] || []).map(id => ({ id, admin_id: eq('admin_id'), name: 'Acme Fence' })));
    if (t === 'companies' && method === 'GET' && p.q.get('select') === 'admin_id,punch_label_mode') return j(eq('id') === 'c7' ? [{ admin_id: 't1', punch_label_mode: 'optional' }] : eq('id') === 'c6' ? [{ admin_id: 'x1', punch_label_mode: 'optional' }] : eq('id') === 'c5' ? [{ admin_id: 'g1', punch_label_mode: 'optional' }] : [{ admin_id: 'a1', punch_label_mode: 'off' }]);
    if (t === 'sites' && method === 'GET' && p.q.has('id') && p.q.get('select') === 'id') return j(['s1', 's2', 's8', 's9', 's7', 's6', 's5', 'sImg'].includes(eq('id')) ? [{ id: eq('id') }] : []);
    if (t === 'sites' && method === 'GET' && p.q.get('select') === 'company_id') return j([{ company_id: eq('id') === 's7' ? 'c7' : eq('id') === 's6' ? 'c6' : eq('id') === 's5' ? 'c5' : 'c1' }]);
    if (t === 'sites' && method === 'GET' && p.q.has('company_id')) { const cs = (p.q.get('company_id') || '').replace(/^in\.\(|\)$/g, '').split(','); return j(cs.flatMap(c => (sitesOf[c] || []).map(id => ({ id })))); }
    if (t === 'employees' && method === 'GET' && (p.q.has('imgtest') || p.q.get('site_id') === 'eq.sImg')) return j([
      { id: 'i1', name: 'One', photo_url: `${PUB}/avatars/${CO_IMG}/photo-aaa.png`, company_id: CO_IMG }, { id: 'i2', name: 'Two', photo_url: `${PUB}/avatars/legacy-2.png` },
      { id: 'i3', name: 'Three', photo_url: null }, { id: 'i4', name: 'Four', photo_url: 'https://evil.example/x.png' }, { id: 'i5', name: 'Five', photo_url: `${PUB}/avatars/missing-5.png` }]);
    if ((t === 'employees' || t === 'companies') && method === 'GET' && (p.q.get('photo_url') || p.q.get('logo_url') || '').includes('legacy-used')) return j([{ id: 'u1' }]);
    if ((t === 'employees' || t === 'companies') && method === 'GET' && (p.q.has('photo_url') || p.q.has('logo_url'))) return j([]);
    if (t === 'employees' && method === 'GET' && p.q.has('company_id') && p.q.get('select') === 'id') { const cs = (p.q.get('company_id') || '').replace(/^in\.\(|\)$/g, '').split(','); return j(cs.flatMap(c => (employeesOf[c] || []).map(id => ({ id })))); }
    if (t === 'work_labels' && method === 'GET' && p.q.get('select') === 'id' && eq('id') === LBL_UUID && eq('company_id') === 'c1') return j([{ id: LBL_UUID }]);
    if (t === 'work_labels' && method === 'GET' && p.q.get('select') === 'id') return j(p.q.has('id') ? (eq('id') === 'l1' ? [{ id: 'l1' }] : []) : [{ id: 'l1' }]);
    if (t === 'audit_log' && method === 'GET' && p.q.get('event') === 'eq.kiosk_visitor_in') {
      if (eq('table_name') === 'site:s2') return j(Array.from({ length: 201 }, (_, i) => ({ id: i })));
      return j(Array.from({ length: upstream.filter(u => u.method === 'POST' && /kiosk_visitor_in/.test(u.body || '')).length }, (_, i) => ({ id: i })));
    }
    if (t === 'companies' && method === 'GET' && p.q.get('select') === 'digest_timezone' && zoneOf[currentZone]) return j([{ digest_timezone: zoneOf[currentZone] }]);
    if (t === 'companies' && method === 'GET' && p.q.get('select') === 'visitor_checkin_enabled') return j([{ visitor_checkin_enabled: eq('id') !== 'c5' }]);
    if (method === 'POST' && t === 'audit_log') {
      // like the real table: a bigint id comes back when the caller asks for the representation
      if (init.headers && init.headers.Prefer === 'return=representation') return j([{ id: 4242 }], 201);
      return new Response(null, { status: 201 });
    }
    const pick = (map, key) => { const r = map[key]; return r ? [r] : []; };
    if (t === 'invitations' && method === 'GET' && p.q.has('token')) return j(pick(invRows, eq('token')));
    if (t === 'employee_portal' && method === 'GET' && p.q.has('employee_id')) return j(pick(portalRows, eq('employee_id')));
    if (t === 'join_requests' && method === 'GET' && p.q.has('id')) return j(pick(joinRows, eq('id')));
    if (t === 'employees' && method === 'GET' && p.q.has('id') && p.q.get('select') !== 'id') return j(pick(empRows, eq('id')));
    if (t === 'companies' && method === 'GET' && p.q.has('id') && !p.q.has('admin_id')) return j([{ id: eq('id'), name: 'Acme Fence', logo_url: PUB + '/logos/c1.png' }]);
    if (t === 'admins' && method === 'GET' && p.q.has('id') && /^name/.test(p.q.get('select') || '')) return j(pick(adminProfile, eq('id')));
    if (t === 'audit_log' && method === 'GET' && (p.q.get('table_name') || '').includes(MPR_DUP)) return j([{ id: 9 }]);
    if (t === 'audit_log' && method === 'GET' && (p.q.get('table_name') || '').includes('invite:' + INV_DUP)) return j([{ id: 9 }]);
    if (t === 'audit_log' && method === 'GET' && p.q.has('admin_id')) {
      // per-admin send history: b1 has used up both ceilings, a2 has sent 100 schedules, the super admin has sent plenty
      const who = (p.q.get('admin_id') || '').replace('eq.', '');
      const rows = (n, ev) => Array.from({ length: n }, (_, i) => ({ id: i, event: ev }));
      if (who === 'b1') return j([...rows(30, 'email_sent:invitation'), ...rows(300, 'email_sent:schedule')]);
      if (who === 'a2') return j(rows(100, 'email_sent:schedule'));
      if (who === 'sa') return j([...rows(100, 'email_sent:invitation'), ...rows(300, 'email_sent:schedule')]);
      return j([]);
    }
    if (t === 'audit_log' && method === 'GET' && p.q.has('event')) return j((p.q.get('filter') || '').includes(E_LOCKED) ? [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }] : (p.q.get('filter') || '').includes(E_THROTTLED) ? [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }] : []);
    // ---- rows for the notify / period-summary / survey / role cases (added 2026-11-01) ----
    if (t === 'admins' && method === 'GET' && (p.q.has('marker') || (p.q.get('select') || '').includes('stripe_customer_id'))) {
      return j([{ id: 'a1', name: 'N', email: 'o@x.ca', plan: 'starter', extra_seats: 2, last_login: 'L', signup_utm_source: 'g', newsletter_status: 'sub', password: 'H', invite_token: 'T', invite_expires_at: FUTURE, onboarding_emails_sent: 3, stripe_customer_id: 'cus', stripe_subscription_id: 'sub', unsub_token: 'u' },
        { id: 'a2', name: 'M', email: 'm@x.ca', password: 'H', invite_token: 'T2', onboarding_emails_sent: 1, stripe_customer_id: 'cus2', unsub_token: 'u2' }]);
    }
    if (t === 'admins' && method === 'GET' && /^id,role,parent_admin_id/.test(p.q.get('select') || '')) {
      // which rows a write would hit: the id in the filter, limited to the caller's scope (or=(id.eq.X,id.eq.Y,parent_admin_id.eq.P))
      const orv = p.q.get('or') || ''; const ids = [...orv.matchAll(/id\.eq\.([\w]+)/g)].map(m => m[1]); const par = (/parent_admin_id\.eq\.([\w]+)/.exec(orv) || [])[1];
      let rows = Object.values(admins);
      if (p.q.has('id')) rows = rows.filter(r => r.id === eq('id'));
      if (p.q.has('parent_admin_id')) rows = rows.filter(r => r.parent_admin_id === eq('parent_admin_id'));
      if (orv) rows = rows.filter(r => ids.includes(r.id) || (par && r.parent_admin_id === par));
      return j(rows.map(r => ({ id: r.id, role: r.role, parent_admin_id: r.parent_admin_id })));
    }
    // ---- calendar links (added 2026-11-14) ----
    if (t === 'employees' && method === 'GET' && p.q.get('select') === 'id,company_id,site_id' && p.q.has('id')) return j(pick(empRows, eq('id')).map(r => ({ id: r.id, company_id: r.company_id, site_id: r.site_id })));
    if (t === 'calendar_feeds' && (method === 'GET' || method === 'DELETE')) {
      const cols = (p.q.get('select') || '*').split(',');
      const rows = (p.q.has('employee_id') ? pick(feedRows, eq('employee_id')) : Object.values(feedRows)).map(r => cols[0] === '*' ? r : Object.fromEntries(cols.map(c => [c, r[c]])));
      return j(rows);
    }
    if (t === 'manager_sites' && method === 'GET' && p.q.has('manager_id')) return j(eq('manager_id') === 'a2' ? [{ site_id: 's1' }] : eq('manager_id') === 'fm' ? [{ site_id: 'sF1' }] : []);
    if (t === 'punches' && method === 'GET' && p.q.has('id') && p.q.has('company_id')) return j(eq('id') === 'pOwn' ? [{ id: 'pOwn' }] : []);
    if (t === 'employees' && method === 'GET' && p.q.get('select') === 'id,site_id' && p.q.has('id')) return j(pick(empRows, eq('id')).map(r => ({ id: r.id, site_id: r.site_id })));
    if (t === 'missed_punch_requests' && method === 'GET' && p.q.has('id')) return j(pick(mprRows, eq('id')));
    if (t === 'time_off' && method === 'GET' && p.q.has('id') && p.q.get('select') === '*') return j(pick(toRows, eq('id')));
    if (t === 'survey_invites' && method === 'GET' && p.q.has('token')) return j(pick(surveyInvites, eq('token')));
    if (t === 'survey_responses' && method === 'GET' && p.q.has('invite_id')) return j([{ email: 'cust@x.ca', company_name: 'Cust Co', reason: 'price', liked: 'a', disliked: 'b', wanted_feature: 'c', rating: 3 }]);
    if (t === 'join_requests' && method === 'GET' && !p.q.has('id')) return j(Object.values(joinRows));
    if (method === 'GET' && tables[t]) {
      let rows = tables[t]; const off = parseInt(p.q.get('offset') || '0', 10); const lim = parseInt(p.q.get('limit') || String(rows.length), 10);
      const total = rows.length; rows = rows.slice(off, off + lim);
      const hdr = (init.headers && init.headers.Prefer === 'count=exact') ? { 'content-range': `${off}-${off + rows.length - 1}/${total}` } : {};
      return j(rows, 200, hdr);
    }
    if (method === 'POST' || method === 'PATCH') { let b = {}; try { b = JSON.parse(init.body || '{}'); } catch { } return j(Array.isArray(b) ? b : [{ id: 'new', ...b }], method === 'POST' ? 201 : 200); }
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return j([]);
  };
}

// ---------- load a version of the function ----------
async function load(file, tag) {
  const src = fs.readFileSync(file, 'utf8');
  const out = path.join(scratch, `h_${tag}.ts`);
  fs.writeFileSync(out, "globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'svc-key'}[k])},serve:(h)=>{globalThis.__H=h;}};\n" + src.replace(/^import .*$/gm, ''));
  globalThis.__H = null;
  await import(pathToFileURL(out).href + '?v=' + Date.now());
  return globalThis.__H;
}

// ---------- kiosk PIN proofs (same algorithm as the function: HMAC-SHA256 over emp.site.exp, key derived from the service key) ----------
import { webcrypto } from 'node:crypto';
async function mintProof(emp, site, ttlMs = 60000) {
  const exp = Date.now() + ttlMs;
  const key = await webcrypto.subtle.importKey('raw', new TextEncoder().encode('kiosk-pin-proof-v1:svc-key'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await webcrypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${emp}.${site}.${exp}`))).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${exp}.${sig}`;
}
const PROOF_E1_S1 = await mintProof('e1', 's1');
const PROOF_E1_EXPIRED = await mintProof('e1', 's1', -1000);
const PROOF_E1_FOR_S2 = await mintProof('e1', 's2');
const PROOF_TAMPERED = PROOF_E1_S1.slice(0, -3) + 'AAA';
const PROOF_INACTIVE = await mintProof(E_INACTIVE, 's1');
const PROOF_NAMED = await mintProof('enamed', 's1');
// kiosk integrity helpers: the wall clock of a tablet that is `offMin` minutes away from UTC, and the row actually sent
// ('kiosk-zone' cases) the zone of the company behind the request being run; unset = Eastern
const zoneOf = { 7001: 'America/Dawson_Creek', 7002: 'America/Swift_Current' };
var currentZone;
const wallAt = (offMin) => { const iso = new Date(Date.now() + offMin * 60000).toISOString(); return { punch_date: iso.slice(0, 10), punch_time: iso.slice(11, 19) }; };
const posted = (r, tbl) => { const c = r.calls.find(x => new RegExp(`^POST /rest/v1/${tbl}[ ?]`).test(x)); if (!c) return null; const i = c.indexOf(' {'); try { return JSON.parse(c.slice(i + 1)); } catch { return null; } };
const postUrl = (r, tbl) => (r.calls.find(x => new RegExp(`^POST /rest/v1/${tbl}[ ?]`).test(x)) || '').split(' ')[1] || '';
const KI = { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: 's1', pinToken: PROOF_E1_S1 };
const sameKeys = (o, keys) => !!o && Object.keys(o).sort().join() === [...keys].sort().join();

// ---------- request corpus ----------
const S1 = 's1';
const R = (group, name, payload, expect) => ({ group, name, payload, expect });
// ---- tablet approval (added 2026-12-20) ----
// Site sQ requires approval; every other site does not. Tablets: dOk (s1, secret claimed), dRem (s1, removed),
// dNoHash (s1, checked in before secrets existed), dApp (sQ, approved), dWait (sQ, not approved yet).
const SQ_UUID = '66666666-6666-4666-8666-666666666699';
const DEV_SECRET = 'S'.repeat(43), DEV_WRONG = 'W'.repeat(43);
const DEV_HASH = (await import('node:crypto')).createHash('sha256').update(DEV_SECRET).digest('hex');
const devRows = {
  's1|dOk00001': { secret_hash: DEV_HASH, revoked: false, approved_at: null },
  's1|dRem0001': { secret_hash: DEV_HASH, revoked: true, approved_at: '2026-12-01T00:00:00Z' },
  's1|dRem0002': { secret_hash: DEV_HASH, revoked: true, approved_at: null },
  's1|dNoHash1': { secret_hash: null, revoked: false, approved_at: null },
  'sQ|dApp0001': { secret_hash: DEV_HASH, revoked: false, approved_at: '2026-12-01T00:00:00Z' },
  [SQ_UUID + '|dApp0001']: { secret_hash: DEV_HASH, revoked: false, approved_at: '2026-12-01T00:00:00Z' },
  'sQ|dWait001': { secret_hash: DEV_HASH, revoked: false, approved_at: null },
};
const KD_A = '77777777-7777-4777-8777-7777777777a1', KD_B = '77777777-7777-4777-8777-7777777777a2', KD_FOREIGN = '77777777-7777-4777-8777-7777777777f1';
const kdCompany = { [KD_A]: 'c1', [KD_B]: 'c1', [KD_FOREIGN]: 'c9' };
const dev = (id, secret = DEV_SECRET) => ({ deviceId: id, deviceSecret: secret });
const own = { sessionToken: 'tokOwner' }, mgr = { sessionToken: 'tokMgr' }, sup = { sessionToken: 'tokSuper' }, other = { sessionToken: 'tokOther' };
const cases = [
  // ---- tablet approval (added 2026-12-20) ----
  R('kiosk-device', 'legacy tablet (no credential) at a site without approval: served as before', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => r.status === 201),
  R('kiosk-device', 'claimed tablet with its secret: served', { ...KI, ...dev('dOk00001'), body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => r.status === 201),
  R('kiosk-device', 'tablet checked in before secrets existed: served while approval is off', { ...KI, ...dev('dNoHash1'), body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => r.status === 201),
  R('kiosk-device', 'unknown tablet (not checked in yet) at a site without approval: served', { ...KI, ...dev('dNew0001'), body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => r.status === 201),
  R('kiosk-device', 'removed tablet: punch refused even with approval off', { ...KI, ...dev('dRem0001'), body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => r.status === 401 && r.obj?.error === 'device_removed' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'removed tablet: PIN check refused', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 's1', ...dev('dRem0001') }, r => r.status === 401 && r.obj?.error === 'device_removed' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'removed tablet: bootstrap refused', { action: 'kiosk_bootstrap', kioskV: 2, kioskSiteId: 's1', ...dev('dRem0001') }, r => r.status === 401 && r.obj?.error === 'device_removed' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'removed tablet: board read refused', { table: 'punches', method: 'GET', filter: '', kioskSiteId: 's1', ...dev('dRem0001') }, r => r.status === 401 && r.obj?.error === 'device_removed' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'someone else using a claimed device id with a wrong secret: refused', { ...KI, ...dev('dOk00001', DEV_WRONG), body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => r.status === 401 && r.obj?.error === 'device_not_approved' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'approval required, no credential: refused', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 'sQ' }, r => r.status === 401 && r.obj?.error === 'device_not_approved' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'approval required, bootstrap without credential: refused', { action: 'kiosk_bootstrap', kioskV: 2, kioskSiteId: 'sQ' }, r => r.status === 401 && r.obj?.error === 'device_not_approved' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'approval required, tablet waiting: refused', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 'sQ', ...dev('dWait001') }, r => r.status === 401 && r.obj?.error === 'device_not_approved' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'approval required, tablet not checked in: refused', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 'sQ', ...dev('dNew0001') }, r => r.status === 401 && r.obj?.error === 'device_not_approved' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'approval required, approved tablet with a wrong secret: refused', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 'sQ', ...dev('dApp0001', DEV_WRONG) }, r => r.status === 401 && r.obj?.error === 'device_not_approved' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'approval required, approved tablet: gets through to the PIN check', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 'sQ', ...dev('dApp0001') }, r => r.obj?.error !== 'device_not_approved' && r.calls.some(c => /sites\?id=eq\.sQ&select=id&/.test(c))),
  R('kiosk-device', 'approved tablet: bootstrap goes through the server-only function', { action: 'kiosk_bootstrap', kioskV: 2, kioskSiteId: SQ_UUID, ...dev('dApp0001') }, r => r.status === 200 && r.calls.some(c => /rpc\/_kiosk_bootstrap_core/.test(c)) && !r.calls.some(c => /rpc\/get_kiosk_bootstrap_v2/.test(c))),
  R('kiosk-device', 'a malformed credential counts as none (approval required: refused)', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 'sQ', deviceId: 'dApp0001', deviceSecret: 'short' }, r => r.status === 401 && r.obj?.error === 'device_not_approved' && !r.calls.some(c => /employees|rpc\/|punches/.test(c))),
  R('kiosk-device', 'a device id with query syntax is not sent upstream', { ...KI, deviceId: 'x&site_id=eq.sQ', deviceSecret: DEV_SECRET, body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => !r.calls.some(c => /kiosk_devices\?/.test(c))),
  R('kiosk-device', 'the site cannot be read: 503, nothing else happens', { action: 'kiosk_verify_pin', kioskV: 2, body: { employee_id: '00000000-0000-4000-8000-000000000001', pin: '1234' }, kioskSiteId: 'sDown' }, r => r.status === 503 && !r.calls.some(c => /employees|rpc\//.test(c))),
  R('kiosk-device', 'a refusal is written to the audit log, with the tablet id', { ...KI, ...dev('dRem0002'), body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(0) } }, r => r.audit.some(a => /^POST .*audit_log/.test(a))),
  R('kiosk-device', 'owner approves two tablets', { action: 'kiosk_device_set', body: { op: 'approve', ids: [KD_A, KD_B] }, ...own },
    r => r.status === 200 && r.obj?.changed?.length === 2 && r.calls.some(c => /^PATCH \/rest\/v1\/kiosk_devices\?id=in\.\(.*\)&company_id=in\.\(c1\)&revoked=eq\.false&secret_hash=not\.is\.null .*"approved_at":"20.*"approved_by":"a1"/.test(c)) && !/secret_hash/.test(r.body)),
  R('kiosk-device', 'co-admin removes a tablet: approval cleared', { action: 'kiosk_device_set', body: { op: 'remove', ids: [KD_A] }, sessionToken: 'tokCoAdmin' },
    r => r.status === 200 && r.calls.some(c => /^PATCH \/rest\/v1\/kiosk_devices\?.* \{"revoked":true,"approved_at":null,"approved_by":null\}/.test(c))),
  R('kiosk-device', 'allow again: only a removed tablet, secret and approval cleared', { action: 'kiosk_device_set', body: { op: 'restore', ids: [KD_A] }, ...own },
    r => r.status === 200 && r.calls.some(c => /^PATCH \/rest\/v1\/kiosk_devices\?.*&revoked=eq\.true .*"revoked":false,"secret_hash":null,"approved_at":null/.test(c))),
  R('kiosk-device', 'another account\'s tablet is never changed', { action: 'kiosk_device_set', body: { op: 'approve', ids: [KD_FOREIGN] }, ...own }, r => r.status === 200 && r.obj?.changed?.length === 0 && r.calls.some(c => /company_id=in\.\(c1\)/.test(c))),
  R('kiosk-device', 'approve never reaches a tablet that has not claimed its secret', { action: 'kiosk_device_set', body: { op: 'approve', ids: [KD_A] }, ...own }, r => r.calls.filter(c => /^PATCH \/rest\/v1\/kiosk_devices/.test(c)).every(c => /secret_hash=not\.is\.null/.test(c))),
  R('kiosk-device', 'a manager cannot approve', { action: 'kiosk_device_set', body: { op: 'approve', ids: [KD_A] }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-device', 'a terminal cannot approve itself', { action: 'kiosk_device_set', body: { op: 'approve', ids: [KD_A] }, kioskSiteId: 's1', ...dev('dOk00001') }, r => r.status === 401 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-device', 'unknown operation refused', { action: 'kiosk_device_set', body: { op: 'delete', ids: [KD_A] }, ...own }, r => r.status === 400),
  R('kiosk-device', 'ids must be uuids (no query syntax)', { action: 'kiosk_device_set', body: { op: 'approve', ids: [KD_A + ',' + KD_FOREIGN] }, ...own }, r => r.status === 400 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-device', 'at most 50 tablets at once', { action: 'kiosk_device_set', body: { op: 'approve', ids: Array(51).fill(KD_A) }, ...own }, r => r.status === 400),
  R('kiosk-device', 'direct write: un-removing a tablet is refused', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.kd1', body: { revoked: false }, ...own }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-device', 'direct write: approval and secret cannot be set', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.kd1', body: { approved_at: '2026-01-01T00:00:00Z', secret_hash: 'a'.repeat(64) }, ...own }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-device', 'direct write: owner removing a tablet still works (cached admin pages)', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.kd1', body: { revoked: true }, ...own }, r => r.status === 200),
  R('kiosk-device', 'reads never carry the secret hash', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=in.(' + KD_A + ')', body: { label: 'Desk' }, ...own }, r => !/secret_hash/.test(r.body) && Array.isArray(r.obj) && r.obj.length > 0 && r.obj.every(d => d.claimed === true)),
  R('kiosk-device', 'nobody filters on the secret hash', { table: 'kiosk_devices', method: 'GET', filter: 'secret_hash=like.a*', ...own }, r => r.status === 400 && r.calls.every(c => !/kiosk_devices/.test(c))),
  R('kiosk-device', '...not even encoded', { table: 'kiosk_devices', method: 'GET', filter: 'secret%5Fhash=like.a*', ...own }, r => r.status === 400 && r.calls.every(c => !/kiosk_devices/.test(c))),
  R('kiosk-device', '...nor orders on it', { table: 'kiosk_devices', method: 'GET', filter: 'order=secret_hash.asc', ...own }, r => r.status === 400),

  // kiosk
  R('kiosk_recent', 'read punches (now served by kiosk_recent_punches: intended difference)', { table: 'punches', method: 'GET', filter: 'order=punched_at.asc', kioskSiteId: S1 }, r => r.status === 200 && Array.isArray(r.rawBody)),
  R('kiosk', 'read employees', { table: 'employees', method: 'GET', filter: '', kioskSiteId: S1 }),
  R('kiosk', 'read shifts narrowed', { table: 'shifts', method: 'GET', filter: 'employee_id=eq.00000000-0000-0000-0000-0000000000e1&shift_date=gte.2026-10-19&order=shift_date.asc,start_time.asc', kioskSiteId: S1 }),
  R('kiosk', 'read visitors', { table: 'visitors', method: 'GET', filter: 'checked_out_at=is.null', kioskSiteId: S1 }),
  R('kiosk', 'read labels', { table: 'work_labels', method: 'GET', filter: '', kioskSiteId: S1 }),
  R('kiosk', 'read with unknown site', { table: 'punches', method: 'GET', filter: '', kioskSiteId: 'nope' }),
  R('kiosk', 'read companies (not allowed)', { table: 'companies', method: 'GET', filter: '', kioskSiteId: S1 }),
  R('kiosk', 'punch IN', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e1', emp_name: 'A', company_id: 'c1', type: 'IN', punch_date: '2026-10-19', punch_time: '10:00:00', site_id: S1 } }),
  R('kiosk', 'punch OUT with break flag', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e1', type: 'OUT', is_break: true, site_id: S1 } }),
  R('kiosk', 'punch with own label', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e1', type: 'IN', site_id: S1, label_id: 'l1' } }),
  R('kiosk', 'punch with foreign label', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e1', type: 'IN', site_id: S1, label_id: '00000000-0000-0000-0000-000000000001' } }),
  R('kiosk', 'punch for another site', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e1', type: 'IN', site_id: 's2' } }),
  R('kiosk', 'missed punch request', { table: 'missed_punch_requests', method: 'POST', kioskSiteId: S1, body: { site_id: S1, emp_id: 'e1' } }),
  R('kiosk', 'visitor check-in', { table: 'visitors', method: 'POST', kioskSiteId: S1, body: { site_id: S1, full_name: 'V' } }),
  R('kiosk', 'visitor check-out', { table: 'visitors', method: 'PATCH', kioskSiteId: S1, filter: `id=eq.v1&site_id=eq.${S1}`, body: { checked_out_at: '2026-10-19T20:00:00Z' } }),
  R('kiosk', 'kiosk writes employees (refused)', { table: 'employees', method: 'POST', kioskSiteId: S1, body: { name: 'x', site_id: S1 } }),
  R('kiosk', 'kiosk deletes punch (refused)', { table: 'punches', method: 'DELETE', kioskSiteId: S1, filter: 'id=eq.p1' }),
  // anonymous
  R('anon', 'read admins', { table: 'admins', method: 'GET', filter: 'limit=1' }),
  R('preauth', 'pre-auth admin lookup (now only says the address exists)', { table: 'admins', method: 'GET', filter: 'email=eq.o@x.ca' }),
  R('anon', 'read punches', { table: 'punches', method: 'GET', filter: '' }),
  R('anon', 'read announcements (public)', { table: 'announcements', method: 'GET', filter: 'order=created_at.desc' }),
  R('anon', 'write announcements', { table: 'announcements', method: 'POST', body: { title: 'x', body: 'y' } }),
  R('anon', 'insert punch', { table: 'punches', method: 'POST', body: { emp_id: 'e1', type: 'IN' } }),
  // admin reads
  R('admin', 'owner reads punches (paged 2500)', { table: 'punches', method: 'GET', filter: 'order=punched_at.asc&limit=3000', ...own }),
  R('admin', 'owner reads punches (date range, no limit)', { table: 'punches', method: 'GET', filter: 'punched_at=gte.2026-10-01&order=punched_at.asc', ...own }),
  R('admin', 'owner reads employees', { table: 'employees', method: 'GET', filter: 'active=eq.true', ...own }),
  R('admin', 'owner reads companies', { table: 'companies', method: 'GET', filter: '', ...own }),
  R('admin', 'owner reads admins (hash stripped)', { table: 'admins', method: 'GET', filter: 'id=eq.a1', ...own }),
  R('admin', 'owner reads shifts', { table: 'shifts', method: 'GET', filter: 'shift_date=gte.2026-10-19&order=start_time.asc', ...own }),
  R('admin', 'owner reads labels', { table: 'work_labels', method: 'GET', filter: 'order=sort_order.asc', ...own }),
  R('admin', 'manager reads punches', { table: 'punches', method: 'GET', filter: 'order=punched_at.asc', ...mgr }),
  R('admin', 'super admin reads companies', { table: 'companies', method: 'GET', filter: '', ...sup }),
  R('admin', 'expired token reads punches', { table: 'punches', method: 'GET', filter: '', sessionToken: 'tokExpired' }),
  R('admin', 'bad token reads punches', { table: 'punches', method: 'GET', filter: '', sessionToken: 'nope' }),
  // admin writes
  R('admin', 'owner inserts punch', { table: 'punches', method: 'POST', body: { emp_id: 'e1', company_id: 'c1', site_id: 's1', type: 'IN', is_manual: true }, ...own }),
  R('admin', 'owner inserts punch with label', { table: 'punches', method: 'POST', body: { emp_id: 'e1', company_id: 'c1', site_id: 's1', type: 'IN', label_id: 'l1' }, ...own }),
  R('admin', 'owner edits punch', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { type: 'OUT', punch_time: '12:00:00' }, ...own }),
  R('admin', 'owner deletes punch', { table: 'punches', method: 'DELETE', filter: 'id=eq.p00001', ...own }),
  R('admin', 'owner inserts shift', { table: 'shifts', method: 'POST', body: { employee_id: 'e1', company_id: 'c1', shift_date: '2026-10-20', start_time: '08:00', end_time: '16:00' }, ...own }),
  R('admin', 'owner inserts employee', { table: 'employees', method: 'POST', body: { name: 'N', company_id: 'c1', site_id: 's1' }, ...own }),
  R('admin', 'owner writes other tenant company (refused)', { table: 'punches', method: 'POST', body: { emp_id: 'e1', company_id: 'c9', type: 'IN' }, ...own }),
  R('admin', 'owner writes other tenant employee (refused)', { table: 'punches', method: 'POST', body: { emp_id: 'e9', company_id: 'c1', type: 'IN' }, ...own }),
  R('admin', 'owner sets plan (refused)', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { plan: 'business' }, ...own }),
  R('admin', 'owner creates label (add-on on)', { table: 'work_labels', method: 'POST', body: { company_id: 'c1', name: 'Kitchen', color: '#14b8a6' }, ...own }),
  R('admin', 'manager creates label (refused)', { table: 'work_labels', method: 'POST', body: { company_id: 'c1', name: 'x' }, ...mgr }),
  R('admin', 'other tenant creates label (add-on off)', { table: 'work_labels', method: 'POST', body: { company_id: 'c9', name: 'x' }, ...other }),
  R('admin', 'owner writes announcements (refused)', { table: 'announcements', method: 'POST', body: { title: 'x', body: 'y' }, ...own }),
  R('admin', 'super admin writes announcements', { table: 'announcements', method: 'POST', body: { title: 'x', body: 'y' }, ...sup }),
  // actions
  R('actions', 'portal reset', { action: 'portal_request_reset', body: { email: 'e@x.ca' } }),
  R('actions', 'admin reset', { action: 'request_reset_code', body: { email: 'e@x.ca' } }),
  R('actions', 'registration code', { action: 'request_registration_code', body: { email: 'n@x.ca', name: 'N' } }),
  R('actions', 'trial without session', { action: 'start_scheduling_trial' }),
  // malformed
  R('misc', 'empty object', {}),
  R('misc', 'missing method', { table: 'punches' }),

  // send_email: the new action. Old code refuses (no such action); the new code must do exactly what each line says.
  R('send_email', 'no session', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN } }, r => r.status === 401 && r.fn.length === 0),
  R('send_email', 'unknown type', { action: 'send_email', body: { type: 'whatever' }, ...own }, r => r.status === 400 && r.fn.length === 0),
  R('send_email', 'schedule to own employee', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN, weekLabel: 'Oct 19 - Oct 25', lang: 'fr', shifts: [{ day: 'Tuesday', startTime: '13:00', endTime: '22:00', note: 'n', label: 'Counter', labelColor: '#4f8ef7' }] }, ...own },
    r => r.status === 200 && r.fn.length === 1 && !r.fn[0].dry && r.fn[0].body.email === 'ann@x.ca' && r.fn[0].body.name === 'Ann Lee' && r.fn[0].body.type === 'schedule' && r.fn[0].body.lang === 'fr' && r.fn[0].body.shifts.length === 1),
  R('send_email', 'schedule: recipient comes from the database, not the browser', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN, email: 'attacker@evil.example', to: 'attacker@evil.example', weekLabel: 'w', shifts: [] }, ...own },
    r => r.status === 200 && r.fn[0].body.email === 'ann@x.ca' && !JSON.stringify(r.fn[0].body).includes('evil.example')),
  R('send_email', 'schedule to another tenant employee', { action: 'send_email', body: { type: 'schedule', employee_id: E_OTHER, weekLabel: 'w', shifts: [] }, ...own }, r => r.status === 403 && r.fn.length === 0),
  R('send_email', 'schedule to employee with no email', { action: 'send_email', body: { type: 'schedule', employee_id: E_NOMAIL, weekLabel: 'w', shifts: [] }, ...own }, r => r.status === 400 && r.fn.length === 0),
  R('send_email', 'schedule with a non-uuid employee id', { action: 'send_email', body: { type: 'schedule', employee_id: 'e1" or 1=1', shifts: [] }, ...own }, r => r.status === 400 && r.fn.length === 0),
  R('send_email', 'schedule: manager may send for their company', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN, weekLabel: 'w', shifts: [] }, ...mgr }, r => r.status === 200 && r.fn.length === 1),
  R('send_email', 'schedule: super admin may send anywhere', { action: 'send_email', body: { type: 'schedule', employee_id: E_OTHER, weekLabel: 'w', shifts: [] }, ...sup }, r => r.status === 200 && r.fn[0].body.email === 'o@other.ca'),
  R('send_email', 'schedule: oversized and hostile shifts are bounded', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN, weekLabel: 'x'.repeat(500), shifts: Array.from({ length: 200 }, () => ({ day: 'd'.repeat(400), startTime: '<script>', endTime: '99:99x', note: 'n'.repeat(900), label: 'l'.repeat(300), labelColor: 'red;background:url(x)' })) }, ...own },
    r => r.status === 200 && r.fn[0].body.shifts.length === 60 && r.fn[0].body.weekLabel.length === 60 && r.fn[0].body.shifts.every(x => x.day.length <= 60 && x.note.length <= 200 && x.label.length <= 60 && x.startTime === '' && x.endTime === '' && x.labelColor === '')),
  R('send_email', 'schedule dry run returns the email and flags the call', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN, weekLabel: 'w', shifts: [], dry_run: true }, ...own },
    r => r.status === 200 && r.obj.dry === true && r.obj.to === 'ann@x.ca' && r.fn.length === 1 && r.fn[0].dry === true),
  R('send_email', 'invitation: own pending', { action: 'send_email', body: { type: 'invitation', token: T_OK }, ...own },
    r => r.status === 200 && r.fn[0].body.email === 'inv@x.ca' && r.fn[0].body.role === 'manager' && r.fn[0].body.token === T_OK && r.fn[0].body.inviterName === 'Owner Name' && r.fn[0].body.companyName === 'Acme Fence'),
  R('send_email', 'invitation: another tenant', { action: 'send_email', body: { type: 'invitation', token: T_OTHER }, ...own }, r => r.status === 403 && r.fn.length === 0),
  R('send_email', 'invitation: expired', { action: 'send_email', body: { type: 'invitation', token: T_EXPIRED }, ...own }, r => r.status === 400 && r.fn.length === 0),
  R('send_email', 'invitation: already used', { action: 'send_email', body: { type: 'invitation', token: T_USED }, ...own }, r => r.status === 404 && r.fn.length === 0),
  R('send_email', 'invitation: unknown token', { action: 'send_email', body: { type: 'invitation', token: '99999999-9999-4999-8999-999999999999' }, ...own }, r => r.status === 404 && r.fn.length === 0),
  R('send_email', 'invitation: malformed token', { action: 'send_email', body: { type: 'invitation', token: "x' or '1'='1" }, ...own }, r => r.status === 400 && r.fn.length === 0),
  R('images-email', 'employee invite: builds the link itself, logo is a 30 day signed url', { action: 'send_email', body: { type: 'employee_invite', employee_id: E_OWN, lang: 'en', portalUrl: 'https://evil.example/phish', email: 'attacker@evil.example' }, ...own },
    r => r.status === 200 && r.fn[0].body.email === 'ann@x.ca' && r.fn[0].body.portalUrl === 'https://www.punchclock.ca/employee.html?token=tok%20abc%2F123' && !JSON.stringify(r.fn[0].body).includes('evil.example') && /\/object\/sign\/logos\/c1\.png\?token=T2592000$/.test(r.fn[0].body.logoUrl) && r.fn[0].body.companyName === 'Acme Fence'),
  R('send_email', 'employee invite: nothing pending', { action: 'send_email', body: { type: 'employee_invite', employee_id: E_NOMAIL }, ...own }, r => r.status === 409 && r.fn.length === 0),
  R('send_email', 'employee invite: another tenant', { action: 'send_email', body: { type: 'employee_invite', employee_id: E_OTHER }, ...own }, r => r.status === 403 && r.fn.length === 0),
  R('send_email', 'join approved', { action: 'send_email', body: { type: 'join_approved', request_id: J_OK }, ...own },
    r => r.status === 200 && r.fn[0].body.type === 'join_approved' && r.fn[0].body.email === 'new@x.ca' && r.fn[0].body.adminName === 'Owner Name'),
  R('send_email', 'join approved: still pending', { action: 'send_email', body: { type: 'join_approved', request_id: J_PENDING }, ...own }, r => r.status === 409 && r.fn.length === 0),
  R('send_email', 'join approved: another tenant', { action: 'send_email', body: { type: 'join_approved', request_id: J_OTHER }, ...own }, r => r.status === 403 && r.fn.length === 0),
  R('send_email', 'join approved: super admin', { action: 'send_email', body: { type: 'join_approved', request_id: J_OTHER }, ...sup }, r => r.status === 200 && r.fn[0].body.email === 'x@other.ca'),
  R('send_email', 'join denied (empty name falls back to the address)', { action: 'send_email', body: { type: 'join_denied', request_id: J_DENIED }, ...own },
    r => r.status === 200 && r.fn[0].body.type === 'join_request_denied' && r.fn[0].body.name === 'd@x.ca' && r.fn[0].body.companyName === 'Acme Fence'),
  R('send_email', 'join denied: but the request was approved', { action: 'send_email', body: { type: 'join_denied', request_id: J_OK }, ...own }, r => r.status === 409 && r.fn.length === 0),
  // No email since 2026-12-30 (the 8 pm email lists new accounts): answered as a success, and nothing is asked of the mail function.
  R('new-account-notice', 'new account notice: brand new account, no email', { action: 'send_email', body: { type: 'new_account_notification' }, sessionToken: 'tokNew' }, r => r.status === 200 && r.obj.ok === true && r.fn.length === 0),
  R('send_email', 'new account notice: an old account cannot replay it', { action: 'send_email', body: { type: 'new_account_notification' }, ...own }, r => r.status === 403 && r.fn.length === 0),
  R('new-account-notice', 'new account notice: a recipient in the request is ignored', { action: 'send_email', body: { type: 'new_account_notification', email: 'attacker@evil.example' }, sessionToken: 'tokNew' }, r => r.status === 200 && r.fn.length === 0),

  // send_email from a kiosk (no admin session): the one thing a person at a terminal may ask for.
  R('send_email', 'kiosk: schedule to the address on file, PIN correct', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_OWN, pin: '1234', email: 'attacker@evil.example', weekLabel: 'w', shifts: [] } },
    r => r.status === 200 && r.fn.length === 1 && r.fn[0].body.email === 'ann@x.ca' && !JSON.stringify(r.fn[0].body).includes('evil.example')),
  R('send_email', 'kiosk: no address on file, they type one (sent once)', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_NOMAIL, pin: '2222', email: 'Typed@Me.ca', weekLabel: 'w', shifts: [] } },
    r => r.status === 200 && r.fn[0].body.email === 'typed@me.ca'),
  R('send_email', 'kiosk: no address anywhere', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_NOMAIL, pin: '2222', weekLabel: 'w', shifts: [] } }, r => r.status === 400 && r.fn.length === 0),
  R('send_email', 'kiosk: typed address is not an address', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_NOMAIL, pin: '2222', email: 'a@b.c<script>alert(1)</script>', weekLabel: 'w', shifts: [] } }, r => r.status === 400 && r.fn.length === 0),
  R('send_email', 'kiosk: wrong PIN', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_OWN, pin: '0000', weekLabel: 'w', shifts: [] } }, r => r.status === 403 && r.fn.length === 0),
  R('send_email', 'kiosk: missing PIN', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_OWN, weekLabel: 'w', shifts: [] } }, r => r.status === 400 && r.fn.length === 0),
  R('send_email', 'kiosk: employee from another site', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_OTHER, pin: '9999', weekLabel: 'w', shifts: [] } }, r => r.status === 403 && r.fn.length === 0),
  R('send_email', 'kiosk: unknown site', { action: 'send_email', kioskSiteId: 'nope', body: { type: 'schedule', employee_id: E_OWN, pin: '1234', weekLabel: 'w', shifts: [] } }, r => r.status === 401 && r.fn.length === 0),

  // kiosk punches now come from kiosk_recent_punches (last 36 h + each person's latest punch).
  R('kiosk_recent', 'kiosk reads punches through the recent-punches function', { table: 'punches', method: 'GET', filter: 'order=punched_at.desc&limit=2000', kioskSiteId: 's1' },
    r => r.status === 200 && Array.isArray(r.rawBody) && r.rawBody.length === 12
      && r.calls.some(c => /POST \/rest\/v1\/rpc\/kiosk_recent_punches/.test(c) && c.includes('"p_site_id":"s1"') && c.includes('"p_hours":36'))
      && !r.calls.some(c => /GET \/rest\/v1\/punches\?/.test(c))),
  R('kiosk_recent', 'the client cannot widen it: another site id in the filter is ignored', { table: 'punches', method: 'GET', filter: 'site_id=eq.s2&order=punched_at.desc', kioskSiteId: 's1' },
    r => r.status === 200 && r.calls.some(c => c.includes('"p_site_id":"s1"')) && !r.calls.some(c => c.includes('s2"'))),
  R('kiosk_recent', 'function unavailable: falls back to the old read of the latest 1000', { table: 'punches', method: 'GET', filter: 'order=punched_at.desc&limit=2000', kioskSiteId: 's8' },
    r => r.status === 200 && r.calls.some(c => /GET \/rest\/v1\/punches\?.*site_id=eq\.s8/.test(c) && c.includes('limit=1000'))),
  R('kiosk_recent', 'no site, no data', { table: 'punches', method: 'GET', filter: 'order=punched_at.desc', kioskSiteId: 'nope' }, r => r.status === 401),
  R('kiosk_recent', 'an admin session still reads punches the normal way', { table: 'punches', method: 'GET', filter: 'order=punched_at.desc&limit=100', ...own },
    r => r.status === 200 && !r.calls.some(c => /kiosk_recent_punches/.test(c))),
  // holidays: the Québec holiday button sends all 8 rows in one bulk insert.
  R('holidays', 'bulk insert into own company', { table: 'holidays', method: 'POST', body: [{ admin_id: 'a1', company_id: 'c1', site_id: null, holiday_date: '2026-01-01', name: "New Year's Day", name_fr: "Jour de l'An", note: '' }, { admin_id: 'a1', company_id: 'c1', site_id: null, holiday_date: '2026-12-25', name: 'Christmas Day', name_fr: 'Noël', note: '' }], ...own },
    r => r.status === 201 && JSON.parse(r.calls.find(c => /POST .*\/holidays/.test(c)).split('/holidays')[1].replace(/^\S*\s/, '')).length === 2),
  R('holidays', 'bulk insert with one row for another tenant is refused', { table: 'holidays', method: 'POST', body: [{ admin_id: 'a1', company_id: 'c1', holiday_date: '2026-01-01', name: 'x' }, { admin_id: 'a1', company_id: 'c9', holiday_date: '2026-01-02', name: 'y' }], ...own },
    r => r.status === 403 && !r.calls.some(c => /POST .*\/holidays/.test(c))),
  // demote_manager: the caller comes from the session, never from the request body.
  R('demote_manager', 'no session', { action: 'demote_manager', body: { manager_id: E_OWN } }, r => r.status === 401 && r.calls.length === 0),
  R('demote_manager', 'a manager may not demote', { action: 'demote_manager', body: { manager_id: E_OWN }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /rpc\/demote/.test(c))),
  R('demote_manager', 'malformed manager id', { action: 'demote_manager', body: { manager_id: "x' or '1'='1" }, ...own }, r => r.status === 400 && !r.calls.some(c => /rpc\/demote/.test(c))),
  R('demote_manager', 'missing manager id', { action: 'demote_manager', body: {}, ...own }, r => r.status === 400 && !r.calls.some(c => /rpc\/demote/.test(c))),
  R('demote_manager', 'owner: caller id is the session, a forged one is ignored', { action: 'demote_manager', body: { manager_id: E_OTHER, p_caller_id: 'b1', caller_id: 'b1' }, ...own },
    r => { const c = r.calls.filter(x => /rpc\/demote/.test(x)); if (r.status !== 200 || c.length !== 1) return false; const b = JSON.parse(c[0].split('demote_manager_to_employee ')[1]); return b.p_caller_id === 'a1' && b.p_manager_id === E_OTHER && Object.keys(b).length === 2; }),
  R('send_email', 'kiosk: rate limited after 5 in an hour', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_THROTTLED, pin: '3333', email: 't@x.ca', weekLabel: 'w', shifts: [] } }, r => r.status === 429 && r.fn.length === 0),
  R('send_email', 'kiosk: cannot send any other kind of email', { action: 'send_email', kioskSiteId: 's1', body: { type: 'invitation', token: T_OK, pin: '1234' } }, r => r.status === 401 && r.fn.length === 0),
  R('send_email', 'kiosk: cannot ask for a dry run', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_OWN, pin: '1234', dry_run: true, weekLabel: 'w', shifts: [] } }, r => r.status === 200 && r.fn.length === 1 && r.fn[0].dry === false && !r.obj.html),
  R('send_email', 'kiosk: shifts are bounded like the admin path', { action: 'send_email', kioskSiteId: 's1', body: { type: 'schedule', employee_id: E_OWN, pin: '1234', weekLabel: 'x'.repeat(300), shifts: Array.from({ length: 100 }, () => ({ day: 'd'.repeat(300), startTime: '25:99', endTime: '<b>', note: 'n'.repeat(500) })) } },
    r => r.status === 200 && r.fn[0].body.shifts.length === 60 && r.fn[0].body.weekLabel.length === 60 && r.fn[0].body.shifts.every(x => x.startTime === '' && x.endTime === '' && x.note.length <= 200)),
  R('email-rate-limit', 'admin rate limit: other emails, 30 an hour', { action: 'send_email', body: { type: 'invitation', token: T_OTHER }, sessionToken: 'tokOther' }, r => r.status === 429 && r.fn.length === 0),
  R('email-rate-limit', 'admin rate limit: schedules, 300 an hour', { action: 'send_email', body: { type: 'schedule', employee_id: E_OTHER, weekLabel: 'w', shifts: [] }, sessionToken: 'tokOther' }, r => r.status === 429 && r.fn.length === 0),
  R('send_email', 'admin rate limit: 100 schedules sent does not block an invitation', { action: 'send_email', body: { type: 'invitation', token: T_OK }, ...mgr }, r => r.status === 200 && r.fn.length === 1),
  R('send_email', 'admin rate limit: 100 schedules sent does not block more schedules', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN, weekLabel: 'w', shifts: [] }, ...mgr }, r => r.status === 200 && r.fn.length === 1),
  R('send_email', 'admin rate limit: super admin is exempt', { action: 'send_email', body: { type: 'invitation', token: T_OTHER }, ...sup }, r => r.status === 200 && r.fn.length === 1),
  R('send_email', 'admin rate limit: a dry run is never counted or refused', { action: 'send_email', body: { type: 'invitation', token: T_OTHER, dry_run: true }, sessionToken: 'tokOther' }, r => r.status === 200 && r.fn.length === 1 && r.fn[0].dry === true),
  // plan limits on company settings and payroll recipients (b1 = Free, past its preview; a1 = paid)
  R('plan-limits', 'free: cannot switch overtime on', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', track_overtime: true }, ...other }, r => r.status === 403 && /not included in your plan/.test(r.body) && !r.calls.some(c => c.startsWith('PATCH'))),
  R('plan-limits', 'free: switching overtime off is fine', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', track_overtime: false }, ...other }, r => r.status === 200),
  R('plan-limits', 'free: cannot set evening hours', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', evening_start: '17:00', evening_end: null, evening_days: null }, ...other }, r => r.status === 403),
  R('plan-limits', 'free: clearing evening hours is fine', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', evening_start: null, evening_end: null, evening_days: null }, ...other }, r => r.status === 200),
  R('plan-limits', 'free: cannot switch lunch breaks on', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', track_lunch_breaks: true }, ...other }, r => r.status === 403),
  R('plan-limits', 'free: cannot switch visitor check-in on', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', visitor_checkin_enabled: true }, ...other }, r => r.status === 403),
  R('plan-limits', 'below Growth: cannot switch arrival reminders on for the company', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', arrival_prompts_enabled: true }, ...other }, r => r.status === 403 && /arrival_prompts_enabled|not included in your plan/.test(r.body) && !r.calls.some(c => c.startsWith('PATCH'))),
  R('plan-limits', 'below Growth: switching company reminders off is fine', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', arrival_prompts_enabled: false }, ...other }, r => r.status === 200),
  R('plan-limits', 'below Growth: cannot switch reminders on for an employee', { table: 'employees', method: 'PATCH', filter: 'id=eq.e9', body: { name: 'E', arrival_prompts_enabled: true }, ...other }, r => r.status === 403 && !r.calls.some(c => c.startsWith('PATCH'))),
  R('plan-limits', 'below Growth: cannot add an employee with reminders on', { table: 'employees', method: 'POST', body: { name: 'New', company_id: 'c9', site_id: 's9', pin: '1111', arrival_prompts_enabled: true }, ...other }, r => r.status === 403 && !r.calls.some(c => /^POST\b.*employees/.test(c))),
  R('plan-limits', 'below Growth: an employee save with reminders off is fine', { table: 'employees', method: 'PATCH', filter: 'id=eq.e9', body: { name: 'E', arrival_prompts_enabled: false }, ...other }, r => r.status === 200),
  R('plan-limits', 'Growth: company and employee reminders allowed', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'E', arrival_prompts_enabled: true }, ...own }, r => r.status === 200),
  // Fixed paid time per shift (per employee): Growth and up, owner/co-admin only, shape checked.
  R('fixed-pay', 'Growth owner sets 60 min from a date', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'E', fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, ...own }, r => r.status === 200 && r.calls.some(c => c.startsWith('PATCH') && /fixed_paid_minutes/.test(c))),
  R('fixed-pay', 'Growth owner adds an employee with the rule', { table: 'employees', method: 'POST', body: { name: 'New', company_id: 'c1', site_id: 's1', pin: '1111', fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, ...own }, r => r.status === 200 || r.status === 201),
  R('fixed-pay', 'Growth owner switches it off', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: null, fixed_paid_from: null }, ...own }, r => r.status === 200),
  R('fixed-pay', 'Starter owner cannot switch it on (plan)', { table: 'employees', method: 'PATCH', filter: 'id=eq.eWS', body: { name: 'E', fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, sessionToken: 'tokWS' }, r => r.status === 403 && /fixed_paid_minutes is not included in your plan/.test(r.body) && !r.calls.some(c => c.startsWith('PATCH'))),
  R('fixed-pay', 'Free owner cannot add an employee with it (plan)', { table: 'employees', method: 'POST', body: { name: 'New', company_id: 'c9', site_id: 's9', pin: '1111', fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, ...other }, r => r.status === 403 && !r.calls.some(c => /^POST\b.*employees/.test(c))),
  R('fixed-pay', 'Starter owner may switch it off', { table: 'employees', method: 'PATCH', filter: 'id=eq.eWS', body: { fixed_paid_minutes: null, fixed_paid_from: null }, sessionToken: 'tokWS' }, r => r.status === 200),
  R('fixed-pay', 'manager cannot set it (Growth account)', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'A', fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, ...mgr }, r => r.status === 403 && /managers cannot change pay rules/.test(r.body) && !r.calls.some(c => c.startsWith('PATCH'))),
  R('fixed-pay', 'manager cannot switch it off either', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: null, fixed_paid_from: null }, ...mgr }, r => r.status === 403 && !r.calls.some(c => c.startsWith('PATCH'))),
  R('fixed-pay', 'co-admin of a Growth+ owner may set it', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, sessionToken: 'tokCoAdmin' }, r => r.status === 200),
  R('fixed-pay', 'co-admin of a Starter owner is refused (the owner\'s plan counts)', { table: 'employees', method: 'PATCH', filter: 'id=eq.eWS', body: { fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, sessionToken: 'tokWSCo' }, r => r.status === 403 && !r.calls.some(c => c.startsWith('PATCH'))),
  R('fixed-pay', 'an array with one bad row is refused whole', { table: 'employees', method: 'POST', body: [{ name: 'Ok', company_id: 'c1', site_id: 's1', pin: '1111', fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, { name: 'Bad', company_id: 'c1', site_id: 's1', pin: '2222', fixed_paid_minutes: 721, fixed_paid_from: '2026-12-10' }], ...own }, r => r.status === 403 && !r.calls.some(c => c.startsWith('POST /rest/v1/employees'))),
  R('fixed-pay', 'a terminal reading its employees never gets the pay rule (strict)', { table: 'employees', method: 'GET', filter: '', kioskV: 2, kioskSiteId: S1 }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length > 0 && r.obj.every(e => !('fixed_paid_minutes' in e) && !('fixed_paid_from' in e))),
  R('fixed-pay', 'a terminal reading its employees never gets the pay rule (not strict)', { table: 'employees', method: 'GET', filter: '', kioskSiteId: S1 }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length > 0 && r.obj.every(e => !('fixed_paid_minutes' in e) && !('fixed_paid_from' in e))),
  R('fixed-pay', 'the owner still reads the rule', { table: 'employees', method: 'GET', filter: `id=eq.${E_OWN}&select=id,fixed_paid_minutes,fixed_paid_from`, ...own }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.some(e => e.fixed_paid_minutes === 60)),
  R('fixed-pay', 'manager edits another field of the same employee', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'A' }, ...mgr }, r => r.status === 200),
  R('fixed-pay', 'minutes without a date refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 60 }, ...own }, r => r.status === 403 && /invalid value/.test(r.body) && !r.calls.some(c => c.startsWith('PATCH'))),
  R('fixed-pay', 'minutes with a null date refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 60, fixed_paid_from: null }, ...own }, r => r.status === 403 && !r.calls.some(c => c.startsWith('PATCH'))),
  R('fixed-pay', 'string minutes refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: '60', fixed_paid_from: '2026-12-10' }, ...own }, r => r.status === 403 && !r.calls.some(c => c.startsWith('PATCH'))),
  R('fixed-pay', '4 minutes refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 4, fixed_paid_from: '2026-12-10' }, ...own }, r => r.status === 403),
  R('fixed-pay', '721 minutes refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 721, fixed_paid_from: '2026-12-10' }, ...own }, r => r.status === 403),
  R('fixed-pay', 'fractional minutes refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 59.5, fixed_paid_from: '2026-12-10' }, ...own }, r => r.status === 403),
  R('fixed-pay', 'impossible date refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 60, fixed_paid_from: '2026-02-30' }, ...own }, r => r.status === 403 && /fixed_paid_from has an invalid value/.test(r.body)),
  R('fixed-pay', 'date with extra text refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10T00:00:00' }, ...own }, r => r.status === 403),
  R('fixed-pay', 'plan check unavailable fails closed', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { fixed_paid_minutes: 60, fixed_paid_from: '2026-12-10' }, sessionToken: 'tokWP' }, r => r.status === 403 || r.status === 401),
  R('plan-limits', 'free: a company name grants nothing', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'Comped Co', track_overtime: true }, ...other }, r => r.status === 403),
  R('plan-limits', 'free: a normal save with nothing gated', { table: 'companies', method: 'PATCH', filter: 'id=eq.c9', body: { name: 'X', address: 'Y', punch_rounding: 5 }, ...other }, r => r.status === 200),
  R('plan-limits', 'free: cannot add a payroll recipient', { table: 'report_recipients', method: 'POST', body: { company_id: 'c9', email: 'acct@x.ca' }, ...other }, r => r.status === 403),
  R('plan-limits', 'paid: overtime, evening, lunch and visitor all allowed', { table: 'companies', method: 'PATCH', filter: 'id=eq.c1', body: { name: 'X', track_overtime: true, evening_start: '17:00', track_lunch_breaks: true, visitor_checkin_enabled: true, arrival_prompts_enabled: true }, ...own }, r => r.status === 200),
  R('plan-limits', 'paid: can add a payroll recipient', { table: 'report_recipients', method: 'POST', body: { company_id: 'c1', email: 'acct@x.ca' }, ...own }, r => r.status === 201 || r.status === 200),
  // free 14-day Scheduling trial: an end date on the owner's account, no flag to switch off
  R('trial', 'trial running: owner creates a label', { table: 'work_labels', method: 'POST', body: { company_id: 'c7', name: 'Job 1' }, sessionToken: 'tokTrial' }, r => r.status === 201 || r.status === 200),
  R('trial', 'trial used up: owner cannot create a label', { table: 'work_labels', method: 'POST', body: { company_id: 'c6', name: 'Job 1' }, sessionToken: 'tokTrialOver' }, r => r.status === 403),
  R('trial', 'never started: owner cannot create a label', { table: 'work_labels', method: 'POST', body: { company_id: 'c9', name: 'x' }, ...other }, r => r.status === 403),
  R('trial', 'trial running: a terminal sees the labels', { table: 'work_labels', method: 'GET', filter: '', kioskSiteId: 's7' }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length > 0),
  R('trial', 'trial used up: a terminal sees no labels', { table: 'work_labels', method: 'GET', filter: '', kioskSiteId: 's6' }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length === 0),
  // Growth includes Scheduling (2026-11-26): no add-on and no trial needed. OLD refuses these; NEW allows them.
  R('trial', 'growth without add-on: owner creates a label', { table: 'work_labels', method: 'POST', body: { company_id: 'c5', name: 'Job 1' }, sessionToken: 'tokGrowth' }, r => r.status === 201 || r.status === 200),
  R('trial', 'growth without add-on: a terminal sees the labels', { table: 'work_labels', method: 'GET', filter: '', kioskSiteId: 's5' }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length > 0),
  R('trial', 'starter without add-on or trial: still no label', { table: 'work_labels', method: 'POST', body: { company_id: 'c6', name: 'Job 2' }, sessionToken: 'tokTrialOver' }, r => r.status === 403),
  R('trial-start', 'start trial: no session', { action: 'start_scheduling_trial' }, r => r.status === 401),
  R('trial-start', 'start trial: a manager cannot', { action: 'start_scheduling_trial', ...mgr }, r => r.status === 403),
  R('trial-start', 'start trial: already paid', { action: 'start_scheduling_trial', ...own }, r => r.status === 400),
  R('trial-start', 'start trial: already running', { action: 'start_scheduling_trial', sessionToken: 'tokTrial' }, r => r.status === 400),
  R('trial-start', 'start trial: used up, not offered again', { action: 'start_scheduling_trial', sessionToken: 'tokTrialOver' }, r => r.status === 400),
  R('trial-start', 'start trial: growth already includes it, nothing written', { action: 'start_scheduling_trial', sessionToken: 'tokGrowth' }, r => r.status === 400 && /included/.test(r.body) && !r.calls.some(c => c.startsWith('PATCH'))),
  R('trial-start', 'start trial: first time, the server sets 14 days', { action: 'start_scheduling_trial', sessionToken: 'tokNoTrial' },
    r => { if (r.status !== 200 || !r.obj || !r.obj.endsAt) return false; const d = (Date.parse(r.obj.endsAt) - Date.now()) / 864e5; const w = r.calls.find(c => c.startsWith('PATCH') && /admins/.test(c)); return d > 13.9 && d < 14.1 && !!w && /scheduling_trial_ends_at=is\.null/.test(w) && Object.keys(JSON.parse(w.split(' ').slice(2).join(' '))).join() === 'scheduling_trial_ends_at'; }),
  // time off and the employee portal are paid features (b1 = Free past its preview, a1 = paid)
  R('plan-limits', 'free: cannot create a time-off entry', { table: 'time_off', method: 'POST', body: { company_id: 'c9', employee_id: 'e9', start_date: '2026-12-01', end_date: '2026-12-02', status: 'approved' }, ...other }, r => r.status === 403 && /not included in your plan/.test(r.body)),
  R('plan-limits', 'free: approving or denying an existing request is not blocked', { table: 'time_off', method: 'PATCH', filter: 'id=eq.t1', body: { status: 'denied' }, ...other }, r => r.status === 200),
  R('plan-limits', 'paid: can create a time-off entry', { table: 'time_off', method: 'POST', body: { company_id: 'c1', employee_id: 'e1', start_date: '2026-12-01', end_date: '2026-12-02', status: 'approved' }, ...own }, r => r.status === 201 || r.status === 200),
  R('plan-limits', 'free: cannot invite an employee to the portal', { table: 'employee_portal', method: 'POST', body: { employee_id: 'e9', email: 'x@y.ca', status: 'invited' }, ...other }, r => r.status === 403),
  R('plan-limits', 'free: can still revoke portal access', { table: 'employee_portal', method: 'PATCH', filter: 'employee_id=eq.e9', body: { status: 'revoked' }, ...other }, r => r.status === 200),
  R('plan-limits', 'paid: can invite an employee to the portal', { table: 'employee_portal', method: 'POST', body: { employee_id: 'e1', email: 'x@y.ca', status: 'invited' }, ...own }, r => r.status === 201 || r.status === 200),
  R('plan-limits', 'free company: the portal invitation email is refused', { action: 'send_email', body: { type: 'employee_invite', employee_id: E_OTHER, lang: 'en' }, ...sup }, r => r.status === 403 && r.fn.length === 0 && /paid plans/.test(r.body)),
  R('send_email', 'kiosk: nothing at all (no site, no session)', { action: 'send_email', body: { type: 'schedule', employee_id: E_OWN, pin: '1234' } }, r => r.status === 401 && r.fn.length === 0),
  // tables the app does not use (these are the ones allowed to differ: they were open, they must now be closed)
  R('unlisted-tables', 'anon reads admin_sessions', { table: 'admin_sessions', method: 'GET', filter: 'limit=1' }),
  R('unlisted-tables', 'anon reads email_codes', { table: 'email_codes', method: 'GET', filter: 'limit=1' }),
  R('unlisted-tables', 'anon reads audit_log', { table: 'audit_log', method: 'GET', filter: 'limit=1' }),
  R('unlisted-tables', 'owner reads admin_sessions', { table: 'admin_sessions', method: 'GET', filter: '', ...own }),
  R('unlisted-tables', 'owner inserts admin_sessions (session forging)', { table: 'admin_sessions', method: 'POST', body: { token: 'forged', admin_id: 'a1', expires_at: FUTURE }, ...own }),
  R('unlisted-tables', 'manager forges owner session', { table: 'admin_sessions', method: 'POST', body: { token: 'forged2', admin_id: 'a1', expires_at: FUTURE }, ...mgr }),
  R('unlisted-tables', 'owner deletes admin_sessions', { table: 'admin_sessions', method: 'DELETE', filter: 'admin_id=eq.sa', ...own }),
  R('unlisted-tables', 'super admin reads admin_sessions', { table: 'admin_sessions', method: 'GET', filter: '', ...sup }),
  R('unlisted-tables', 'unknown table', { table: 'whatever', method: 'GET', filter: '' }),
  // ---- hardening (2026-11-01): the bypasses found in the security audit. Old code let them through; new code must refuse. ----
  R('hardening', 'lowercase post inserts an admin without a session', { table: 'admins', method: 'post', body: { email: 'evil@x.ca', role: 'super_admin' } }, r => r.status === 401 && !r.calls.some(c => /^POST .*\/rest\/v1\/admins/.test(c))),
  R('hardening', 'lowercase get reads admins without a session', { table: 'admins', method: 'get', filter: 'limit=100' }, r => (r.status === 401 || r.status === 403) && !r.calls.some(c => /rest\/v1\/admins\?limit=100/.test(c))),
  R('hardening', 'lowercase delete wipes punches without a session', { table: 'punches', method: 'delete', filter: 'id=neq.0' }, r => r.status === 401 && !r.calls.some(c => /^DELETE /.test(c))),
  R('hardening', 'put is not a supported verb', { table: 'punches', method: 'put', filter: 'id=eq.p1', body: {} , ...own }, r => r.status === 405 && !r.calls.some(c => /^PUT /.test(c))),
  R('hardening', 'odd verb is refused', { table: 'punches', method: 'TRACE', filter: '', ...own }, r => r.status === 405),
  R('hardening', 'mixed-case verb from a signed-in owner behaves exactly like GET', { table: 'employees', method: 'GeT', filter: 'active=eq.true', ...own }, r => r.status === 200 && r.calls.some(c => /GET .*employees\?active=eq\.true.*company_id=in\.\(c1\)/.test(c) || /company_id/.test(c))),
  R('hardening', 'unknown action cannot ride into the table path', { action: 'bogus', table: 'admins', method: 'post', body: { email: 'evil@x.ca' } }, r => r.status === 400 && !r.calls.some(c => /rest\/v1\/admins/.test(c))),
  R('hardening', 'hash in filter cannot drop the tenant scope', { table: 'punches', method: 'GET', filter: 'id=neq.0#', ...other }, r => r.status === 400 && r.calls.length <= 3 && !r.calls.some(c => /rest\/v1\/punches/.test(c))),
  R('hardening', 'hash in a delete filter', { table: 'employees', method: 'DELETE', filter: 'id=neq.0#', ...other }, r => r.status === 400 && !r.calls.some(c => /^DELETE /.test(c))),
  R('hardening', 'newline in filter', { table: 'punches', method: 'GET', filter: 'id=eq.1\nx=y', ...own }, r => r.status === 400),
  R('hardening', 'embed through select is dropped', { table: 'employees', method: 'GET', filter: 'select=*,employee_portal(*)&active=eq.true', ...own }, r => r.status === 200 && !r.calls.some(c => /employee_portal\(/.test(c))),
  R('hardening', 'embed through an encoded select key is dropped', { table: 'employees', method: 'GET', filter: '%73elect=*,employee_portal(*)&active=eq.true', ...own }, r => r.status === 200 && !r.calls.some(c => /employee_portal\(|%73elect/.test(c))),
  R('hardening', 'embed through an encoded select value is dropped', { table: 'employees', method: 'GET', filter: 'select=%2A%2Cemployee_portal%28%2A%29', ...own }, r => r.status === 200 && !r.calls.some(c => /employee_portal|%28/.test(c))),
  R('hardening', 'ordering by a related table is dropped', { table: 'employees', method: 'GET', filter: 'order=employee_portal(password_hash).asc&active=eq.true', ...own }, r => r.status === 200 && !r.calls.some(c => /employee_portal\(/.test(c))),
  R('hardening', 'a normal order still works', { table: 'punches', method: 'GET', filter: 'order=punched_at.desc,id.asc&limit=5', ...own }, r => r.status === 200 && r.calls.some(c => /order=punched_at\.desc,id\.asc/.test(c))),
  R('hardening', 'a plain column list in select still works', { table: 'employees', method: 'GET', filter: 'select=id,name&active=eq.true', ...own }, r => r.status === 200 && r.calls.some(c => /select=id,name/.test(c))),
  // ---- projection (2026-12-08): a caller's own column list is the only projection sent upstream. With a trailing
  // select=* as well, PostgREST honours whichever comes first, so a caller asking for fewer columns (the admin app
  // reads visitors without phone and email) depended on parameter order. Never both; select=* only when none given.
  R('projection', 'visitors with a column list: only that list goes upstream, no select=*', { table: 'visitors', method: 'GET', filter: 'company_id=in.(c1)&checked_out_at=is.null&select=id,company_id,site_id,full_name,company_name,checked_in_at,checked_out_at&order=checked_in_at.asc&limit=500', ...own }, r => r.status === 200 && r.calls.some(c => /rest\/v1\/visitors\?.*select=id,company_id,site_id,full_name/.test(c)) && !r.calls.some(c => /rest\/v1\/visitors\?.*select=\*/.test(c)) && r.calls.some(c => /rest\/v1\/visitors\?.*company_id=in\.\(c1\)/.test(c))),
  R('projection', 'visitors without a column list still get select=*', { table: 'visitors', method: 'GET', filter: 'checked_out_at=is.null', ...own }, r => r.status === 200 && r.calls.some(c => /rest\/v1\/visitors\?.*select=\*/.test(c))),
  R('projection', 'an encoded select key with a plain list is the projection', { table: 'employees', method: 'GET', filter: '%73elect=id,name&active=eq.true', ...own }, r => r.status === 200 && !r.calls.some(c => /rest\/v1\/employees\?.*select=\*/.test(c))),
  R('projection', 'a dropped embed falls back to select=*, never to the embed', { table: 'employees', method: 'GET', filter: 'select=*,employee_portal(*)&active=eq.true', ...own }, r => r.status === 200 && r.calls.some(c => /rest\/v1\/employees\?.*select=\*/.test(c)) && !r.calls.some(c => /employee_portal\(/.test(c))),
  R('projection', 'paged read with a column list: no page carries select=*', { table: 'punches', method: 'GET', filter: 'select=id,punched_at&order=punched_at.asc&limit=3000', ...own }, r => r.status === 200 && r.calls.filter(c => /rest\/v1\/punches\?/.test(c)).length >= 3 && !r.calls.some(c => /rest\/v1\/punches\?.*select=\*/.test(c))),
  R('projection', 'another tenant asking for a column list is still scoped to its own companies', { table: 'visitors', method: 'GET', filter: 'select=id,company_id&company_id=in.(c1)', ...other }, r => r.status === 200 && r.calls.some(c => /rest\/v1\/visitors\?/.test(c)) && !r.calls.some(c => /rest\/v1\/visitors\?/.test(c) && !/company_id=in\.\(c9\)/.test(c))),
  R('projection', 'owner naming the hidden admin columns still gets them stripped', { table: 'admins', method: 'GET', filter: 'select=id,name,password,invite_token,unsub_token,stripe_customer_id&marker=eq.1', ...own }, r => r.status === 200 && Array.isArray(r.rawBody) && r.rawBody.length > 0 && r.rawBody.every(x => !('password' in x) && !('invite_token' in x)) && r.rawBody.filter(x => x.id !== 'a1').every(x => !('unsub_token' in x) && !('stripe_customer_id' in x))),
  R('projection', 'manager naming the hidden admin columns gets none of them for anyone else', { table: 'admins', method: 'GET', filter: 'select=id,name,password,email,invite_token,unsub_token,stripe_customer_id&id=eq.a1', ...mgr }, r => (r.status === 200 && Array.isArray(r.rawBody) && r.rawBody.every(x => !('password' in x) && !('invite_token' in x)) && r.rawBody.filter(x => x.id !== 'a2').every(x => !('email' in x) && !('unsub_token' in x) && !('stripe_customer_id' in x))) || r.status === 403),
  R('projection', 'a plain select followed by an embed: the embed is dropped, the plain list stays', { table: 'employees', method: 'GET', filter: 'select=id&select=*,employee_portal(*)&active=eq.true', ...own }, r => r.status === 200 && !r.calls.some(c => /employee_portal/.test(c)) && r.calls.some(c => /rest\/v1\/employees\?select=id&/.test(c))),
  R('projection', 'an empty select is dropped and select=* is used', { table: 'employees', method: 'GET', filter: 'select=&active=eq.true', ...own }, r => r.status === 200 && r.calls.some(c => /rest\/v1\/employees\?.*select=\*/.test(c)) && !r.calls.some(c => /select=&|select=$|select= /.test(c))),
  R('projection', 'a bare select key is dropped and select=* is used', { table: 'employees', method: 'GET', filter: 'select&active=eq.true', ...own }, r => r.status === 200 && r.calls.some(c => /rest\/v1\/employees\?.*select=\*/.test(c)) && !r.calls.some(c => /[?&]select(&|$| )/.test(c))),
  R('projection', 'an alias in select is dropped (cannot rename a hidden column)', { table: 'admins', method: 'GET', filter: 'select=name:password&marker=eq.1', ...own }, r => !r.calls.some(c => /name:password|%3A/.test(c)) && JSON.stringify(r.rawBody ?? '').indexOf('password') === -1),
  R('projection', 'a cast in select is dropped', { table: 'employees', method: 'GET', filter: 'select=pin::text&active=eq.true', ...own }, r => r.status === 200 && !r.calls.some(c => /::|%3A/.test(c))),
  R('projection', 'a strict terminal naming pin and email in select still gets has_pin, never the pin', { table: 'employees', method: 'GET', filter: 'select=id,name,pin,email', kioskV: 2, kioskSiteId: S1 }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length > 0 && r.obj.every(e => !('pin' in e) && !('email' in e) && 'has_pin' in e)),
  R('projection', 'a kiosk read with a column list keeps the kiosk scope', { table: 'visitors', method: 'GET', filter: 'select=id,full_name&checked_out_at=is.null', kioskSiteId: S1 }, r => r.status === 200 && r.calls.some(c => /rest\/v1\/visitors\?/.test(c)) && !r.calls.some(c => /rest\/v1\/visitors\?/.test(c) && !new RegExp(`site_id=eq\\.${S1}`).test(c))),
  R('hardening', 'table name with query syntax', { table: 'admins?select=*', method: 'GET', filter: '', ...own }, r => r.status === 400 && r.calls.length <= 3),
  R('hardening', 'table name that points at an rpc', { table: 'rpc/issue_email_code', method: 'POST', body: {}, ...own }, r => r.status === 400),
  R('hardening', 'session token with query syntax is not a session', { table: 'punches', method: 'GET', filter: '', sessionToken: 'x&admin_id=neq.0' }, r => r.status === 401 && !r.calls.some(c => /x&admin_id/.test(c))),
  R('hardening', 'kiosk site id with query syntax', { table: 'punches', method: 'GET', filter: '', kioskSiteId: 's1&company_id=neq.0' }, r => r.status === 401 && r.calls.length === 0),
  R('hardening', 'kiosk punch for an employee of another company', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e9', emp_name: 'Other', company_id: 'c9', type: 'IN', site_id: S1 } }, r => r.status === 403 && !r.calls.some(c => /^POST .*punches/.test(c))),
  R('hardening', 'kiosk punch with another company id for a real employee', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e1', company_id: 'c9', type: 'IN', site_id: S1 } }, r => r.status === 403 && !r.calls.some(c => /^POST .*punches/.test(c))),
  R('hardening', 'kiosk punch with no employee at all', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { type: 'IN', site_id: S1 } }, r => r.status === 403 && !r.calls.some(c => /^POST .*punches/.test(c))),
  R('hardening', 'kiosk punch: company is filled in from the employee', { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { emp_id: 'e1', type: 'IN', site_id: S1 } }, r => (r.status === 201 || r.status === 200) && r.calls.some(c => /^POST .*punches.*"company_id":"c1"/.test(c))),
  R('hardening', 'kiosk missed punch for another company employee', { table: 'missed_punch_requests', method: 'POST', kioskSiteId: S1, body: { site_id: S1, emp_id: 'e9' } }, r => r.status === 403),
  // ---- what a terminal may see and write (2026-12-17) ----
  R('kiosk-narrow', 'visitors: named columns, only people still here, no phone or email', { table: 'visitors', method: 'GET', filter: '', kioskSiteId: S1 }, r => r.status === 200 && r.obj.length > 0 && r.obj.every(v => Object.keys(v).sort().join() === 'checked_in_at,checked_out_at,company_name,full_name,id,site_id') && r.calls.some(c => /visitors\?site_id=eq\.s1&checked_out_at=is\.null&select=id,full_name,company_name,checked_in_at,checked_out_at,site_id&/.test(c))),
  R('kiosk-narrow', 'visitors: asking for phone, email or past visits changes nothing', { table: 'visitors', method: 'GET', filter: 'select=id,phone,email&checked_out_at=not.is.null&phone=like.514*', kioskSiteId: S1 }, r => r.status === 200 && !/514|v@x/.test(r.body) && !r.calls.some(c => /phone|email|not\.is/.test(c))),
  R('kiosk-narrow', 'visitor check-in: company from the site, unknown fields dropped, long text cut, no phone sent back', { table: 'visitors', method: 'POST', kioskSiteId: S1, body: { site_id: S1, company_id: 'c9', id: 'x', checked_in_at: '2020-01-01', checked_out_at: '2020-01-02', full_name: ' ' + 'N'.repeat(500), phone: '514-555-0100', email: 'v@x.ca', extra: 1 } },
    r => { const b = r.calls.find(c => /^POST .*\/visitors/.test(c)) || ''; return r.status < 300 && /"company_id":"c1","site_id":"s1"/.test(b) && !/c9|2020|extra|N{201}/.test(b) && /"phone":"514-555-0100"/.test(b) && !/514|v@x/.test(r.body); }),
  R('kiosk-narrow', 'visitor check-in without a name', { table: 'visitors', method: 'POST', kioskSiteId: S1, body: { site_id: S1, full_name: '  ' } }, r => r.status === 400 && !r.calls.some(c => /^POST .*\/visitors/.test(c))),
  R('kiosk-narrow', 'visitor check-in: a list of rows is refused', { table: 'visitors', method: 'POST', kioskSiteId: S1, body: [{ site_id: S1, full_name: 'V' }] }, r => r.status === 401 && !r.calls.some(c => /^POST .*\/visitors/.test(c))),
  R('kiosk-narrow', 'visitor check-in: the hourly cap', { table: 'visitors', method: 'POST', kioskSiteId: 's2', body: { site_id: 's2', full_name: 'V' } }, r => r.status === 429 && !r.calls.some(c => /^POST .*\/visitors/.test(c))),
  R('kiosk-narrow', 'visitor check-in: each try is written down before it is counted', { table: 'visitors', method: 'POST', kioskSiteId: S1, body: { site_id: S1, full_name: 'V' } }, r => r.status === 201 && r.audit.findIndex(a => /^POST /.test(a)) === 0 && r.audit.findIndex(a => /^GET .*kiosk_visitor_in/.test(a)) === 1),
  R('kiosk-narrow', 'visitor check-in: refused when the company has it switched off', { table: 'visitors', method: 'POST', kioskSiteId: 's5', body: { site_id: 's5', full_name: 'V' } }, r => r.status === 403 && !r.calls.some(c => /^POST .*\/visitors/.test(c))),
  R('kiosk-narrow', 'visitor check-out: own filter, server time, no phone or email sent back', { table: 'visitors', method: 'PATCH', kioskSiteId: S1, filter: 'id=eq.v1&site_id=eq.s1&phone=like.514*', body: { checked_out_at: '2020-01-01T00:00:00Z' } },
    r => r.status < 300 && r.calls.some(c => /^PATCH \/rest\/v1\/visitors\?id=eq\.v1&site_id=eq\.s1&checked_out_at=is\.null(\s|$)/.test(c)) && !r.calls.some(c => /phone|2020/.test(c)) && !/514|v@x/.test(r.body)),
  R('kiosk-narrow', 'visitor check-out cannot reopen a visit', { table: 'visitors', method: 'PATCH', kioskSiteId: S1, filter: 'id=eq.v1&site_id=eq.s1', body: { checked_out_at: null } }, r => !r.calls.some(c => /^PATCH .*"checked_out_at":null/.test(c))),
  R('kiosk-narrow', 'visitor check-out without a visit id (everyone at once)', { table: 'visitors', method: 'PATCH', kioskSiteId: S1, filter: 'site_id=eq.s1', body: { checked_out_at: '2026-12-16T15:00:00Z' } }, r => r.status === 400 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-narrow', 'visitor check-out at another site', { table: 'visitors', method: 'PATCH', kioskSiteId: S1, filter: 'id=eq.v1&site_id=eq.s2', body: { checked_out_at: '2026-12-16T15:00:00Z' } }, r => r.status === 401 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-narrow', 'employees: named columns only', { table: 'employees', method: 'GET', filter: '', kioskSiteId: S1 }, r => r.status === 200 && r.obj.length > 0 && r.obj.every(e => Object.keys(e).every(k => ['id', 'name', 'dept', 'emp_code', 'company_id', 'site_id', 'active', 'photo_url', 'has_pin', 'has_email'].includes(k)))),
  R('kiosk-narrow', 'an admin still gets the visitors with phone and email', { table: 'visitors', method: 'GET', filter: 'checked_out_at=is.null', ...own }, r => r.status === 200 && /514-555-0100/.test(r.body)),
  R('kiosk-narrow', 'PIN: a try while locked is kept under another name and does not count', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_LOCKED, pin: '1234' } }, r => r.status === 429 && r.audit.some(a => /^PATCH .*audit_log\?id=eq\.4242/.test(a))),
  R('kiosk-narrow', 'PIN: a wrong try before the lock still counts', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OWN, pin: '0000' } }, r => r.status === 200 && !r.audit.some(a => /^(PATCH|DELETE) /.test(a))),
  // ---- kiosk PIN proof (2026-11-01) ----
  R('kiosk-pin', 'verify: right PIN returns a proof', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OWN, pin: '1234' } }, r => r.status === 200 && r.obj.ok === true && typeof r.obj.proof === 'string' && !JSON.stringify(r.obj).includes('1234')),
  R('kiosk-pin', 'verify: a right PIN removes its own attempt row, so successes never count against the limit', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OWN, pin: '1234' } }, r => r.status === 200 && r.obj.ok === true && r.audit.some(a => /^POST .*audit_log/.test(a)) && r.audit.some(a => /^DELETE .*audit_log\?id=eq\.4242/.test(a))),
  R('kiosk-pin', 'verify: a wrong PIN keeps its attempt row', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OWN, pin: '0000' } }, r => r.status === 200 && r.obj.ok === false && r.audit.some(a => /^POST .*audit_log/.test(a)) && !r.audit.some(a => /^DELETE /.test(a))),
  R('kiosk-pin', 'verify: wrong PIN', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OWN, pin: '0000' } }, r => r.status === 200 && r.obj.ok === false && !r.obj.proof),
  R('kiosk-pin', 'verify: employee of another site', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OTHER, pin: '9999' } }, r => r.status === 200 && r.obj.ok === false && !r.obj.proof),
  R('kiosk-pin', 'verify: right PIN at the wrong site', { action: 'kiosk_verify_pin', kioskSiteId: 's2', body: { employee_id: E_OWN, pin: '1234' } }, r => r.status === 200 && r.obj.ok === false && !r.obj.proof),
  R('kiosk-pin', 'verify: too many wrong PINs locks the employee', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_LOCKED, pin: '1234' } }, r => r.status === 429 && r.obj.locked === true && !r.obj.proof),
  R('kiosk-pin', 'verify: no site', { action: 'kiosk_verify_pin', body: { employee_id: E_OWN, pin: '1234' } }, r => r.status === 401),
  R('kiosk-pin', 'verify: a signed-in admin is not a kiosk', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OWN, pin: '1234' }, ...own }, r => r.status === 401),
  R('kiosk-pin', 'verify: malformed employee id', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: "x' or '1'='1", pin: '1234' } }, r => r.status === 400),
  R('kiosk-pin', 'verify: malformed pin', { action: 'kiosk_verify_pin', kioskSiteId: S1, body: { employee_id: E_OWN, pin: '12ab' } }, r => r.status === 400),
  R('kiosk-pin', 'strict: punch without a proof is refused', { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: S1, body: { emp_id: 'e1', type: 'IN', site_id: S1 } }, r => r.status === 401 && !r.calls.some(c => /^POST .*punches/.test(c))),
  R('kiosk-pin', 'strict: proof for another site is refused', { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_FOR_S2, body: { emp_id: 'e1', type: 'IN', site_id: S1 } }, r => r.status === 401 && !r.calls.some(c => /^POST .*punches/.test(c))),
  R('kiosk-pin', 'strict: expired proof is refused', { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_EXPIRED, body: { emp_id: 'e1', type: 'IN', site_id: S1 } }, r => r.status === 401),
  R('kiosk-pin', 'strict: tampered proof is refused', { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_TAMPERED, body: { emp_id: 'e1', type: 'IN', site_id: S1 } }, r => r.status === 401),
  R('kiosk-pin', 'strict: a proof for one employee does not work for another', { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { emp_id: 'e9', type: 'IN', site_id: S1 } }, r => r.status === 403 && !r.calls.some(c => /^POST .*punches/.test(c))),
  R('kiosk-pin', 'strict: punch with a valid proof', { table: 'punches', method: 'POST', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { emp_id: 'e1', type: 'IN', site_id: S1 } }, r => (r.status === 201 || r.status === 200) && r.calls.some(c => /^POST .*punches/.test(c))),
  R('kiosk-pin', 'strict: missed-punch request needs the proof too', { table: 'missed_punch_requests', method: 'POST', kioskV: 2, kioskSiteId: S1, body: { site_id: S1, emp_id: 'e1' } }, r => r.status === 401),
  R('kiosk-pin', 'strict: missed-punch request with a proof', { table: 'missed_punch_requests', method: 'POST', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { site_id: S1, emp_id: 'e1', type: 'IN', requested_date: '2026-12-18', requested_time: '09:00' } }, r => r.status === 201 || r.status === 200),
  R('kiosk-pin', 'strict: visitor check-in needs no PIN', { table: 'visitors', method: 'POST', kioskV: 2, kioskSiteId: S1, body: { site_id: S1, full_name: 'V' } }, r => r.status === 201 || r.status === 200),
  R('kiosk-pin', 'strict: terminal employee list has no PIN and no email', { table: 'employees', method: 'GET', filter: '', kioskV: 2, kioskSiteId: S1 }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length > 0 && r.obj.every(e => !('pin' in e) && !('email' in e) && e.has_pin === true)),
  R('kiosk-pin', 'after the changeover (2026-11-01) a terminal that never announced v2 gets no PIN and no email either', { table: 'employees', method: 'GET', filter: '', kioskSiteId: S1 }, r => r.status === 200 && Array.isArray(r.obj) && r.obj.length > 0 && r.obj.every(e => !('pin' in e) && !('email' in e) && 'has_pin' in e)),
  R('kiosk-pin', 'after the changeover a punch from a terminal that never announced v2 still needs the PIN proof', { table: 'punches', method: 'POST', kioskSiteId: S1, body: { emp_id: 'e1', type: 'IN', site_id: S1 } }, r => r.status === 401 && !r.calls.some(c => /^POST .*punches/.test(c))),
  R('kiosk-pin', 'an admin still sees the PINs of their own employees', { table: 'employees', method: 'GET', filter: 'active=eq.true', ...own }, r => r.status === 200 && r.obj.some(e => 'pin' in e)),
  // ---- kiosk integrity (2026-12-19, audit E-01, C-4, F-06): the server builds the kiosk row ----
  R('kiosk-integrity', 'forged fields are replaced by server values', { ...KI, body: { emp_id: 'enamed', type: 'IN', site_id: 's1', ...wallAt(-300), punched_at: '2020-01-01T00:00:00Z', source: 'mobile', is_manual: true, synced_late: true, review_flags: ['ok'], time_verified: false, clock_skew_s: 9, geo_note: 'x', id: 'p1', company_id: 'c1', emp_name: 'Somebody Else', site_name: 'Fake', created_at: '2020-01-01' }, pinToken: PROOF_NAMED },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.source === 'kiosk' && b.is_manual === false && b.emp_name === 'Real Name' && b.company_id === 'c1' && b.site_id === 's1'
      && !['punched_at', 'synced_late', 'review_flags', 'time_verified', 'clock_skew_s', 'geo_note', 'id', 'created_at'].some(k => k in b); }),
  R('kiosk-integrity', 'a clock 7 minutes off: server time in the company zone, flagged time_mismatch', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(7) } },
    r => { const b = posted(r, 'punches'); const sent = r.payload.body; return r.status === 201 && b && JSON.stringify(b.review_flags) === '["time_mismatch"]' && b.punch_time !== sent.punch_time && /^\d{4}-\d\d-\d\d$/.test(b.punch_date) && /^\d\d:\d\d:\d\d$/.test(b.punch_time); }),
  R('kiosk-integrity', 'a back-dated punch (yesterday) is replaced and flagged', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(-24 * 60 - 300) } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.review_flags?.[0] === 'time_mismatch' && b.punch_date !== r.payload.body.punch_date; }),
  R('kiosk-integrity', 'a tablet in another time zone (UTC-3) keeps its wall time, no flag', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', ...wallAt(-180) } },
    r => { const b = posted(r, 'punches'); const w = r.payload.body; return r.status === 201 && b && b.punch_date === w.punch_date && b.punch_time === w.punch_time && !('review_flags' in b); }),
  R('kiosk-integrity', 'India (UTC+5:30) with a clock 2 minutes fast is kept', { ...KI, body: { emp_id: 'e1', type: 'OUT', site_id: 's1', ...wallAt(332) } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && !('review_flags' in b) && b.punch_time === r.payload.body.punch_time; }),
  R('kiosk-integrity', 'no date or time sent: filled with server time, no flag', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1' } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && /^\d\d:\d\d:\d\d$/.test(b.punch_time) && !('review_flags' in b); }),
  // BC and Alberta kept summer time (2026-11-01): a tablet with an old zone table is an hour early and says which zone it is in.
  // geo_accuracy_m tells the fake database which zone the company has (see zoneOf); nothing else reads it.
  ...[['America/Vancouver', -480, -420, 7001], ['America/Edmonton', -420, -360, 7002], ['America/Edmonton', -360, -360, 7002], ['America/Los_Angeles', -480, -420, 7001],
    // left alone: the company has not chosen a zone; a BC tablet set to "Calgary" by hand; a tablet in the other province
    ['America/Edmonton', -420, -420, 0], ['America/Edmonton', -420, -420, 7001], ['America/Vancouver', -420, -420, 7002]].map(([tz, claim, want, z]) =>
    R('kiosk-zone', `${tz}, company ${z || 'unset'}, tablet at UTC${claim / 60}: stored at UTC${want / 60}, not flagged`, { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', tz, geo_accuracy_m: z, ...wallAt(claim) } },
      r => { const b = posted(r, 'punches'); const w = wallAt(want); const m = (x) => Date.parse(x.punch_date + 'T' + x.punch_time + 'Z');
        return r.status === 201 && b && Math.abs(m(b) - m(w)) < 90000 && !('tz' in b) && !('review_flags' in b); })),
  ...['America/Toronto', 'constructor', '__proto__', { a: 1 }].map(tz =>
    R('kiosk-zone', `any other zone name (${JSON.stringify(tz)}) changes nothing and is not stored`, { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', tz, geo_accuracy_m: 7001, ...wallAt(-300) } },
      r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.punch_time === r.payload.body.punch_time && !('tz' in b); })),
  R('kiosk-zone', 'a page from before the change sends Eastern with the email hour: the zone is ignored, the hour is saved', { table: 'companies', method: 'PATCH', filter: 'id=eq.c1', body: { payroll_report_hour: 7, payroll_report_delay_days: 1, digest_timezone: 'America/Toronto' }, ...own },
    r => r.status === 200 && r.calls.some(c => /^PATCH \/rest\/v1\/companies/.test(c) && c.includes('payroll_report_hour') && !c.includes('digest_timezone'))),
  R('kiosk-zone', 'an owner can still choose Eastern, and the change is written down', { table: 'companies', method: 'PATCH', filter: 'id=eq.c1', body: { digest_timezone: 'America/Toronto' }, ...own },
    r => r.status === 200 && r.calls.some(c => /^PATCH \/rest\/v1\/companies/.test(c) && c.includes('America/Toronto')) && r.audit.length === 2),   // the usual write entry and company_time_zone
  R('kiosk-zone', 'a manager cannot change the zone', { table: 'companies', method: 'PATCH', filter: 'id=eq.c1', body: { digest_timezone: 'America/Phoenix' }, ...mgr },
    r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('kiosk-integrity', 'garbage time is replaced and flagged', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', punch_date: '2026-12-19', punch_time: "10:00:00' or 1=1" } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.review_flags?.[0] === 'time_mismatch' && !/or 1=1/.test(JSON.stringify(b)); }),
  R('kiosk-integrity', 'an invalid punch type is refused', { ...KI, body: { emp_id: 'e1', type: 'MANUAL', site_id: 's1' } }, r => r.status === 400 && !posted(r, 'punches')),
  R('kiosk-integrity', 'inactive employee: the right PIN gets the wrong-PIN answer', { action: 'kiosk_verify_pin', kioskSiteId: 's1', body: { employee_id: E_INACTIVE, pin: '7777' } }, r => r.status === 200 && r.obj.ok === false && !r.obj.proof),
  R('kiosk-integrity', 'inactive employee: a punch with a proof is refused', { ...KI, pinToken: PROOF_INACTIVE, body: { emp_id: E_INACTIVE, type: 'IN', site_id: 's1' } }, r => r.status === 403 && !posted(r, 'punches')),
  R('kiosk-integrity', 'inactive employee: a missed punch is refused', { table: 'missed_punch_requests', method: 'POST', kioskV: 2, kioskSiteId: 's1', pinToken: PROOF_INACTIVE, body: { emp_id: E_INACTIVE, type: 'IN', site_id: 's1', requested_date: '2026-12-18', requested_time: '09:00' } }, r => r.status === 403 && !posted(r, 'missed_punch_requests')),
  R('kiosk-integrity', 'the same operation id twice: the stored row comes back, 201', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', client_op_id: OP_DUP } },
    r => r.status === 201 && Array.isArray(r.obj) && r.obj.length === 1 && r.obj[0].id === 'pDup' && r.calls.some(c => /^GET .*punches\?emp_id=eq\.e1&client_op_id=eq\.77777777-7777-4777-8777-777777777771&site_id=eq\.s1/.test(c))),
  R('kiosk-integrity', 'a new operation id is stored', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', client_op_id: OP_NEW.toUpperCase() } }, r => r.status === 201 && posted(r, 'punches')?.client_op_id === OP_NEW),
  R('kiosk-integrity', 'a malformed operation id is dropped', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', client_op_id: 'x&id=neq.0' } }, r => r.status === 201 && !('client_op_id' in (posted(r, 'punches') || { client_op_id: 1 }))),
  R('kiosk-integrity', 'PostgREST options in the filter are ignored on a kiosk insert', { ...KI, filter: 'columns=emp_id,punched_at&on_conflict=id', body: { emp_id: 'e1', type: 'IN', site_id: 's1' } }, r => r.status === 201 && postUrl(r, 'punches') === '/rest/v1/punches'),
  R('kiosk-integrity', 'geo values out of range and unknown statuses are dropped', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', geo_lat: 999, geo_lng: 'x', geo_accuracy_m: -1, geo_distance_m: 12, geo_status: 'verified_by_admin' } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.geo_distance_m === 12 && !['geo_lat', 'geo_lng', 'geo_accuracy_m', 'geo_status'].some(k => k in b); }),
  R('kiosk-integrity', 'missed punch: decision fields from the tablet are dropped', { table: 'missed_punch_requests', method: 'POST', kioskV: 2, kioskSiteId: 's1', pinToken: PROOF_NAMED, body: { emp_id: 'enamed', emp_name: 'X', type: 'IN', site_id: 's1', requested_date: '2026-12-18', requested_time: '09:00', reason: 'r'.repeat(900), status: 'approved', punch_id: 'p1', reviewed_by: 'a1', reviewed_at: '2026-12-18', requested_by: 'employee', refused_at: '2026-12-18', company_id: 'c1' } },
    r => { const b = posted(r, 'missed_punch_requests'); return r.status === 201 && b && b.status === 'pending' && b.emp_name === 'Real Name' && b.reason.length === 500 && !['punch_id', 'reviewed_by', 'reviewed_at', 'requested_by', 'refused_at'].some(k => k in b); }),
  // exact payloads of the shipped clients still land (web kiosk normal / break / task switch, admin app 1.1.0 and 1.2.0, web missed punch)
  R('kiosk-integrity', 'replay: web kiosk punch with location', { ...KI, body: { emp_id: 'e1', emp_name: 'A', company_id: 'c1', type: 'IN', ...wallAt(-300), site_id: 's1', site_name: 'Main', geo_lat: 45.5, geo_lng: -73.6, geo_accuracy_m: 12, geo_distance_m: 8, geo_status: 'ok' } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && sameKeys(b, ['emp_id', 'emp_name', 'company_id', 'site_id', 'site_name', 'type', 'source', 'is_manual', 'punch_date', 'punch_time', 'geo_lat', 'geo_lng', 'geo_accuracy_m', 'geo_distance_m', 'geo_status']) && b.punch_date === r.payload.body.punch_date && b.punch_time === r.payload.body.punch_time && b.site_name === 'Main'; }),
  R('kiosk-integrity', 'replay: web kiosk break start', { ...KI, body: { emp_id: 'e1', emp_name: 'A', company_id: 'c1', type: 'OUT', ...wallAt(-300), is_break: true, site_id: 's1', site_name: 'Main', geo_status: 'skipped' } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.is_break === true && b.geo_status === 'skipped' && !('review_flags' in b); }),
  R('kiosk-integrity', 'replay: web kiosk task switch OUT', { ...KI, body: { emp_id: 'e1', emp_name: 'A', company_id: 'c1', type: 'OUT', ...wallAt(-300), site_id: 's1', site_name: 'Main', geo_status: 'skipped', is_switch: true } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.is_switch === true && !('label_id' in b); }),
  R('kiosk-integrity', 'replay: web kiosk task switch IN with label', { ...KI, body: { emp_id: 'e1', emp_name: 'A', company_id: 'c1', type: 'IN', ...wallAt(-300), label_id: LBL_UUID, site_id: 's1', site_name: 'Main', geo_status: 'skipped', is_switch: true } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.is_switch === true && b.label_id === LBL_UUID; }),
  R('kiosk-integrity', 'replay: admin app kiosk (1.1.0 / 1.2.0)', { ...KI, body: { emp_id: 'e1', emp_name: 'A', type: 'IN', ...wallAt(-300), site_id: 's1', site_name: 'Main', geo_status: 'kiosk', label_id: LBL_UUID } },
    r => { const b = posted(r, 'punches'); return r.status === 201 && b && b.geo_status === 'kiosk' && b.company_id === 'c1' && b.label_id === LBL_UUID && !('review_flags' in b); }),
  R('kiosk-integrity', 'replay: web missed punch', { table: 'missed_punch_requests', method: 'POST', kioskV: 2, kioskSiteId: 's1', pinToken: PROOF_E1_S1, body: { emp_id: 'e1', emp_name: 'A', company_id: 'c1', type: 'OUT', requested_date: '2026-12-18', requested_time: '17:00', reason: 'Forgot', status: 'pending', site_id: 's1' } },
    r => { const b = posted(r, 'missed_punch_requests'); return r.status === 201 && sameKeys(b, ['emp_id', 'emp_name', 'company_id', 'site_id', 'status', 'type', 'requested_date', 'requested_time', 'reason']); }),
  R('kiosk-integrity', 'review F6: a reused operation id for a different punch type keeps the conflict', { ...KI, body: { emp_id: 'e1', type: 'OUT', site_id: 's1', client_op_id: OP_DUP } }, r => r.status === 409),
  R('kiosk-integrity', 'review F2: an upper-case employee id is stored lower-case and still matches the proof', { ...KI, pinToken: PROOF_NAMED, body: { emp_id: 'ENAMED', type: 'IN', site_id: 's1' } }, r => r.status === 201 && posted(r, 'punches')?.emp_id === 'enamed'),
  R('kiosk-integrity', 'review F2: the PIN check keys its counter on the lower-case id', { action: 'kiosk_verify_pin', kioskSiteId: 's1', body: { employee_id: E_INACTIVE.toUpperCase(), pin: '0000' } }, r => r.status === 200 && r.obj.ok === false && r.audit.some(a => a.includes(E_INACTIVE)) && !r.audit.some(a => a.includes(E_INACTIVE.toUpperCase()))),
  R('kiosk-integrity', 'review F5: a missed punch without a time is refused', { table: 'missed_punch_requests', method: 'POST', kioskV: 2, kioskSiteId: 's1', pinToken: PROOF_E1_S1, body: { emp_id: 'e1', type: 'IN', site_id: 's1', requested_date: '2026-12-18' } }, r => r.status === 400 && !posted(r, 'missed_punch_requests')),
  R('kiosk-integrity', 'review F9: an impossible date (Feb 30) is not a plausible clock', { ...KI, body: { emp_id: 'e1', type: 'IN', site_id: 's1', punch_date: '2026-02-30', punch_time: wallAt(0).punch_time } }, r => r.status === 201 && posted(r, 'punches')?.review_flags?.[0] === 'time_mismatch'),
  R('kiosk-integrity', 'review F10: a visitor check-in ignores the filter', { table: 'visitors', method: 'POST', kioskSiteId: 's1', filter: 'columns=full_name', body: { site_id: 's1', full_name: 'V' } }, r => r.status === 201 && postUrl(r, 'visitors') === '/rest/v1/visitors'),
  R('kiosk-integrity', 'a kiosk insert still needs the PIN proof', { ...KI, pinToken: undefined, body: { emp_id: 'e1', type: 'IN', site_id: 's1' } }, r => r.status === 401 && !posted(r, 'punches')),
  // ---- notify / period summary / survey (2026-11-01): the browsers no longer call the mail functions; they ask here ----
  // missed-punch report just filed at a terminal
  R('notify', 'kiosk: report just filed, with the employee PIN proof', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { kind: 'missed_punch', request_id: MPR_OK, mode: 'submitted' } },
    r => r.status === 200 && r.obj.ok === true && r.fn.length === 1 && r.fn[0].url.endsWith('/notify-missed-punch') && r.fn[0].body.requestId === MPR_OK && r.fn[0].body.mode === 'submitted' && Object.keys(r.fn[0].body).length === 2),
  R('notify', 'kiosk: no proof', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, body: { kind: 'missed_punch', request_id: MPR_OK, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'kiosk: proof for another site', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_FOR_S2, body: { kind: 'missed_punch', request_id: MPR_OK, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'kiosk: tampered proof', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_TAMPERED, body: { kind: 'missed_punch', request_id: MPR_OK, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'kiosk: report filed at another site', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { kind: 'missed_punch', request_id: MPR_S2, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'kiosk: an old report cannot be replayed', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { kind: 'missed_punch', request_id: MPR_OLD, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'kiosk: cannot trigger a decision notice', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { kind: 'missed_punch', request_id: MPR_APPR, mode: 'decision' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'kiosk: a notice already sent is not sent twice', { action: 'notify_request', kioskV: 2, kioskSiteId: S1, pinToken: PROOF_E1_S1, body: { kind: 'missed_punch', request_id: MPR_DUP, mode: 'submitted' } }, r => r.status === 200 && r.obj.skipped === 'already_sent' && r.fn.length === 0),
  R('notify', 'nobody: no credentials at all', { action: 'notify_request', body: { kind: 'missed_punch', request_id: MPR_OK, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'bad kind', { action: 'notify_request', ...own, body: { kind: 'x', request_id: MPR_OK } }, r => r.status === 400 && r.fn.length === 0),
  R('notify', 'bad request id', { action: 'notify_request', ...own, body: { kind: 'missed_punch', request_id: "1' or '1'='1" } }, r => r.status === 400 && r.fn.length === 0),
  R('notify', 'unknown request', { action: 'notify_request', ...own, body: { kind: 'missed_punch', request_id: '33333333-3333-4333-8333-3333333333ff' } }, r => r.status === 404 && r.fn.length === 0),
  // decisions by an admin
  R('notify', 'owner: decision notice for an approved request of their company', { action: 'notify_request', ...own, body: { kind: 'missed_punch', request_id: MPR_APPR, mode: 'decision' } }, r => r.status === 200 && r.fn.length === 1 && r.fn[0].url.endsWith('/notify-missed-punch') && r.fn[0].body.mode === 'decision'),
  R('notify', 'another tenant admin cannot trigger it', { action: 'notify_request', ...other, body: { kind: 'missed_punch', request_id: MPR_APPR, mode: 'decision' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'owner cannot trigger another tenant request', { action: 'notify_request', ...own, body: { kind: 'missed_punch', request_id: MPR_OTHER, mode: 'decision' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'manager: request at a site they run', { action: 'notify_request', ...mgr, body: { kind: 'missed_punch', request_id: MPR_APPR, mode: 'decision' } }, r => r.status === 200 && r.fn.length === 1),
  R('notify', 'manager: request at a site they do not run', { action: 'notify_request', ...mgr, body: { kind: 'missed_punch', request_id: MPR_E2, mode: 'decision' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'super admin may', { action: 'notify_request', ...sup, body: { kind: 'missed_punch', request_id: MPR_OTHER, mode: 'decision' } }, r => r.status === 200 && r.fn.length === 1),
  // time off from the employee portal
  R('notify', 'portal: request just filed by this employee', { action: 'notify_request', body: { kind: 'time_off', request_id: TO_OK, mode: 'submitted', portal_token: 'ptokE1' } }, r => r.status === 200 && r.fn.length === 1 && r.fn[0].url.endsWith('/notify-time-off') && r.fn[0].body.requestId === TO_OK),
  R('notify', 'portal: session of another employee', { action: 'notify_request', body: { kind: 'time_off', request_id: TO_OK, mode: 'submitted', portal_token: 'ptokOther' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: unknown session', { action: 'notify_request', body: { kind: 'time_off', request_id: TO_OK, mode: 'submitted', portal_token: 'nope' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: no session', { action: 'notify_request', body: { kind: 'time_off', request_id: TO_OK, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: an admin-entered absence is not an employee request', { action: 'notify_request', body: { kind: 'time_off', request_id: TO_ADMIN, mode: 'submitted', portal_token: 'ptokE1' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: cannot ask for a decision notice', { action: 'notify_request', body: { kind: 'time_off', request_id: TO_OK, mode: 'decision', portal_token: 'ptokE1' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal token with query syntax', { action: 'notify_request', body: { kind: 'time_off', request_id: TO_OK, mode: 'submitted', portal_token: 'x&y=z' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: missed punch just filed by this employee', { action: 'notify_request', body: { kind: 'missed_punch', request_id: MPR_PORTAL, mode: 'submitted', portal_token: 'ptokE1' } }, r => r.status === 200 && r.fn.length === 1 && r.fn[0].url.endsWith('/notify-missed-punch') && r.fn[0].body.requestId === MPR_PORTAL),
  R('notify', 'portal: missed punch, session of another employee', { action: 'notify_request', body: { kind: 'missed_punch', request_id: MPR_PORTAL, mode: 'submitted', portal_token: 'ptokOther' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: missed punch, no session', { action: 'notify_request', body: { kind: 'missed_punch', request_id: MPR_PORTAL, mode: 'submitted' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: a tablet report cannot be triggered with a portal session', { action: 'notify_request', body: { kind: 'missed_punch', request_id: MPR_KIOSK_E1, mode: 'submitted', portal_token: 'ptokE1' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: an old missed-punch request cannot be replayed', { action: 'notify_request', body: { kind: 'missed_punch', request_id: MPR_PORTAL_OLD, mode: 'submitted', portal_token: 'ptokE1' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'portal: no decision notice for a missed punch', { action: 'notify_request', body: { kind: 'missed_punch', request_id: MPR_PORTAL, mode: 'decision', portal_token: 'ptokE1' } }, r => r.status === 403 && r.fn.length === 0),
  R('notify', 'admin: time off decision for own company', { action: 'notify_request', ...own, body: { kind: 'time_off', request_id: TO_OK, mode: 'decision' } }, r => r.status === 200 && r.fn.length === 1 && r.fn[0].url.endsWith('/notify-time-off')),
  // survey team copy
  R('survey', 'answered survey: team copy built from the saved response', { action: 'survey_notify', body: { token: TOK_S_OK, email: 'evil@x.ca', reason: 'INJECTED' } },
    r => r.status === 200 && r.fn.length === 1 && r.fn[0].url.endsWith('/churn-survey') && r.fn[0].body.email === 'cust@x.ca' && r.fn[0].body.reason === 'price' && !JSON.stringify(r.fn[0].body).includes('INJECTED')),
  R('survey', 'unanswered survey', { action: 'survey_notify', body: { token: TOK_S_SENT } }, r => r.status === 403 && r.fn.length === 0),
  R('survey', 'survey answered long ago', { action: 'survey_notify', body: { token: TOK_S_OLD } }, r => r.status === 403 && r.fn.length === 0),
  R('survey', 'unknown token', { action: 'survey_notify', body: { token: 'ffffffffffffffffffffffffffffffff' } }, r => r.status === 403 && r.fn.length === 0),
  R('survey', 'malformed token', { action: 'survey_notify', body: { token: "x' or '1'='1" } }, r => r.status === 400 && r.fn.length === 0),
  R('survey', 'copy already sent', { action: 'survey_notify', body: { token: TOK_S_DUP } }, r => r.status === 200 && r.obj.skipped === 'already_sent' && r.fn.length === 0),
  // payroll test mail and per-employee hours mail
  R('period', 'no session', { action: 'send_period_summary', body: { mode: 'manual', emp_id: 'e1', start_date: '2026-10-01', end_date: '2026-10-14' } }, r => r.status === 401 && r.fn.length === 0),
  R('period', 'owner: test summary for own company', { action: 'send_period_summary', ...own, body: { mode: 'test_recipients', company_id: 'c1' } },
    r => r.status === 200 && r.obj.success === true && r.fn.length === 1 && r.fn[0].url.endsWith('/send-period-summary') && r.fn[0].body.test_recipients === true && r.fn[0].body.company_id === 'c1'),
  R('period', 'owner: another tenant company', { action: 'send_period_summary', ...own, body: { mode: 'test_recipients', company_id: 'c9' } }, r => r.status === 403 && r.fn.length === 0),
  R('period-recipient', 'owner: test to one own recipient, the id is passed on', { action: 'send_period_summary', ...own, body: { mode: 'test_recipients', company_id: 'c1', recipient_id: RCP_C1 } },
    r => r.status === 200 && r.fn.length === 1 && r.fn[0].body.recipient_id === RCP_C1 && r.fn[0].body.company_id === 'c1'),
  R('period-recipient', 'owner: test to a recipient of another company', { action: 'send_period_summary', ...own, body: { mode: 'test_recipients', company_id: 'c1', recipient_id: RCP_C9 } }, r => r.status === 403 && r.fn.length === 0),
  R('period-recipient', 'owner: recipient id with query syntax', { action: 'send_period_summary', ...own, body: { mode: 'test_recipients', company_id: 'c1', recipient_id: RCP_C1 + '&company_id=neq.x' } }, r => r.status === 400 && r.fn.length === 0),
  R('period-recipient', 'owner: no recipient id (older page) still tests every recipient', { action: 'send_period_summary', ...own, body: { mode: 'test_recipients', company_id: 'c1' } },
    r => r.status === 200 && r.fn.length === 1 && !('recipient_id' in r.fn[0].body)),
  R('period', 'manager cannot send the payroll test', { action: 'send_period_summary', ...mgr, body: { mode: 'test_recipients', company_id: 'c1' } }, r => r.status === 403 && r.fn.length === 0),
  R('period', 'owner: hours for an own employee', { action: 'send_period_summary', ...own, body: { mode: 'manual', emp_id: 'e1', start_date: '2026-10-01', end_date: '2026-10-14' } },
    r => r.status === 200 && r.obj.manual_sent === true && r.fn.length === 1 && r.fn[0].body.manual === true && r.fn[0].body.emp_id === 'e1' && r.fn[0].body.start_date === '2026-10-01'),
  R('period', 'owner: employee of another tenant', { action: 'send_period_summary', ...own, body: { mode: 'manual', emp_id: 'e9', start_date: '2026-10-01', end_date: '2026-10-14' } }, r => r.status === 403 && r.fn.length === 0),
  R('period', 'manager: employee at their site', { action: 'send_period_summary', ...mgr, body: { mode: 'manual', emp_id: 'e1', start_date: '2026-10-01', end_date: '2026-10-14' } }, r => r.status === 200 && r.fn.length === 1),
  R('period', 'manager: employee at another site', { action: 'send_period_summary', ...mgr, body: { mode: 'manual', emp_id: 'e2', start_date: '2026-10-01', end_date: '2026-10-14' } }, r => r.status === 403 && r.fn.length === 0),
  R('period', 'manual without dates', { action: 'send_period_summary', ...own, body: { mode: 'manual', emp_id: 'e1' } }, r => r.status === 400 && r.fn.length === 0),
  R('period', 'dates reversed', { action: 'send_period_summary', ...own, body: { mode: 'manual', emp_id: 'e1', start_date: '2026-10-14', end_date: '2026-10-01' } }, r => r.status === 400 && r.fn.length === 0),
  R('period', 'ten year range', { action: 'send_period_summary', ...own, body: { mode: 'manual', emp_id: 'e1', start_date: '2016-10-01', end_date: '2026-10-14' } }, r => r.status === 400 && r.fn.length === 0),
  R('period', 'employee id with query syntax', { action: 'send_period_summary', ...own, body: { mode: 'manual', emp_id: 'e1&company_id=neq.0', start_date: '2026-10-01', end_date: '2026-10-14' } }, r => r.status === 400 && r.fn.length === 0),
  R('period', 'unknown mode', { action: 'send_period_summary', ...own, body: { mode: 'all' } }, r => r.status === 400 && r.fn.length === 0),
  R('period', 'hourly cap per admin', { action: 'send_period_summary', ...other, body: { mode: 'manual', emp_id: 'e9', start_date: '2026-10-01', end_date: '2026-10-14' } }, r => r.status === 429 && r.fn.length === 0),
  // ---- role rules (2026-11-01): who inside an account may do what ----
  R('roles', 'manager cannot change the owner email', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { email: 'attacker@evil.ca' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('roles', 'manager cannot suspend the owner', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { status: 'suspended' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('roles', 'manager cannot promote self', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { role: 'admin' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('roles', 'manager cannot edit another manager', { table: 'admins', method: 'PATCH', filter: 'id=eq.a4', body: { name: 'x' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('roles', 'manager cannot edit a co-admin', { table: 'admins', method: 'PATCH', filter: 'id=eq.a5', body: { status: 'suspended' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('roles', 'manager cannot delete admins', { table: 'admins', method: 'DELETE', filter: 'id=eq.a4', ...mgr }, r => r.status === 403 && !r.calls.some(c => /^DELETE /.test(c))),
  R('roles', 'manager cannot delete the owner', { table: 'admins', method: 'DELETE', filter: 'id=eq.a1', ...mgr }, r => r.status === 403 && !r.calls.some(c => /^DELETE /.test(c))),
  R('roles', 'manager cannot insert an admin row', { table: 'admins', method: 'POST', body: { email: 'x@y.ca', name: 'x', role: 'admin', parent_admin_id: 'a1' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^POST /.test(c))),
  R('roles', 'manager can still rename self and mute alerts', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { name: 'Mgr', mute_manager_alerts: true, mute_approval_emails: false }, ...mgr }, r => r.status === 200),
  R('roles', 'manager can still mark the announcement as seen', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { last_seen_announcement_at: '2026-11-01T00:00:00Z' }, ...mgr }, r => r.status === 200),
  R('roles', 'manager can still record the login time', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { last_login: '2026-11-01T00:00:00Z' }, ...mgr }, r => r.status === 200),
  R('roles', 'owner edits a manager (name, role, status)', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { name: 'Mgr', role: 'admin', status: 'suspended' }, ...own }, r => r.status === 200),
  R('roles', 'owner cannot make anyone a super admin', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { role: 'super_admin' }, ...own }, r => r.status === 403),
  R('roles', 'owner cannot invent a role', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { role: 'owner' }, ...own }, r => r.status === 403),
  R('roles', 'owner cannot change a team member email', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { email: 'x@y.ca' }, ...own }, r => r.status === 403),
  R('roles', 'owner cannot re-parent a team member to another tenant', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { parent_admin_id: 'b1' }, ...own }, r => r.status === 403),
  R('roles', 'owner cannot set a status the app does not offer', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { status: 'pending_invite' }, ...own }, r => r.status === 403),
  R('roles', 'owner renames self', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { name: 'Owner' }, ...own }, r => r.status === 200),
  R('roles', 'owner cannot change own role or email', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { role: 'manager' }, ...own }, r => r.status === 403),
  R('roles', 'owner cannot change own email', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { email: 'new@x.ca' }, ...own }, r => r.status === 403),
  R('roles', 'owner removes a team member', { table: 'admins', method: 'DELETE', filter: 'id=eq.a4', ...own }, r => r.status === 204 || r.status === 200),
  R('roles', 'owner cannot delete own account from the app', { table: 'admins', method: 'DELETE', filter: 'id=eq.a1', ...own }, r => r.status === 403 && !r.calls.some(c => /^DELETE /.test(c))),
  R('roles', 'owner cannot insert an admin row', { table: 'admins', method: 'POST', body: { email: 'x@y.ca', name: 'x', role: 'admin', parent_admin_id: 'a1' }, ...own }, r => r.status === 403),
  R('roles', 'co-admin cannot change the owner', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { name: 'x' }, sessionToken: 'tokCoAdmin' }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('roles', 'co-admin cannot delete the owner', { table: 'admins', method: 'DELETE', filter: 'id=eq.a1', sessionToken: 'tokCoAdmin' }, r => r.status === 403 && !r.calls.some(c => /^DELETE /.test(c))),
  R('roles', 'co-admin edits a manager', { table: 'admins', method: 'PATCH', filter: 'id=eq.a4', body: { name: 'x', status: 'suspended' }, sessionToken: 'tokCoAdmin' }, r => r.status === 200),
  R('roles', 'co-admin removes a manager', { table: 'admins', method: 'DELETE', filter: 'id=eq.a4', sessionToken: 'tokCoAdmin' }, r => r.status === 204 || r.status === 200),
  R('roles', 'co-admin renames self', { table: 'admins', method: 'PATCH', filter: 'id=eq.a5', body: { name: 'Co' }, sessionToken: 'tokCoAdmin' }, r => r.status === 200),
  R('roles', 'another tenant cannot reach a1 team (scoped away, nothing changes)', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { name: 'x' }, ...other }, r => r.status === 200 && r.calls.some(c => /^PATCH .*or=/.test(c))),
  R('roles', 'super admin edits anything', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { email: 'x@y.ca', plan: 'starter' }, ...sup }, r => r.status === 200),
  R('roles', 'manager cannot create a site', { table: 'sites', method: 'POST', body: { company_id: 'c1', name: 'New' }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot edit a site', { table: 'sites', method: 'PATCH', filter: 'id=eq.s1', body: { name: 'New' }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot delete a site', { table: 'sites', method: 'DELETE', filter: 'id=eq.s1', ...mgr }, r => r.status === 403),
  R('roles', 'owner creates a site', { table: 'sites', method: 'POST', body: { company_id: 'c1', name: 'New' }, ...own }, r => r.status === 201),
  R('roles', 'manager cannot edit company settings', { table: 'companies', method: 'PATCH', filter: 'id=eq.c1', body: { name: 'Mine now' }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot delete a company', { table: 'companies', method: 'DELETE', filter: 'id=eq.c1', ...mgr }, r => r.status === 403),
  R('roles', 'owner edits company settings', { table: 'companies', method: 'PATCH', filter: 'id=eq.c1', body: { name: 'Co', address: 'x' }, ...own }, r => r.status === 200),
  // one company per account on every plan (2026-12-01): a business account that already has its company refuses a second one, from its co-admin too
  R('roles', 'co-admin cannot create a second company on a business account', { table: 'companies', method: 'POST', body: { name: 'New Co', admin_id: 'a5' }, sessionToken: 'tokCoAdmin' }, r => r.status === 403 && r.body.includes('allows 1 company') && !r.calls.some(c => /^POST \/rest\/v1\/companies/.test(c))),
  R('roles', 'co-admin of a comped account creates a company: it belongs to the account owner', { table: 'companies', method: 'POST', body: { name: 'New Co', admin_id: 'l5' }, sessionToken: 'tokL5' }, r => r.status === 201 && r.calls.some(c => /^POST .*"admin_id":"l3"/.test(c))),
  // ---- manager write scope (added 2026-11-05): a manager's writes must land on rows at their own sites ----
  ...(() => {
    const fm = { sessionToken: 'tokFlagMgr' };
    const ok = r => r.status === 200 || r.status === 201 || r.status === 204;
    const no = (m) => r => r.status === 403 && !r.calls.some(c => new RegExp('^' + m + ' /rest/v1/(?!rpc/|audit_log)').test(c));
    const G = 'mgr-scope';
    return [
      R(G, 'manager edits a punch at own site', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS1', body: { punch_time: '09:00:00' }, ...mgr }, ok),
      R(G, 'manager cannot edit a punch at another site', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS2', body: { punch_time: '09:00:00' }, ...mgr }, no('PATCH')),
      R(G, 'manager cannot move a punch to another site', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS1', body: { site_id: 's2' }, ...mgr }, no('PATCH')),
      R(G, 'manager cannot delete a punch at another site', { table: 'punches', method: 'DELETE', filter: 'id=eq.pS2', ...mgr }, no('DELETE')),
      R(G, 'manager cannot bulk-delete when one punch is at another site', { table: 'punches', method: 'DELETE', filter: 'id=in.(pS1,pS2)', ...mgr }, no('DELETE')),
      R(G, 'manager deletes a punch at own site', { table: 'punches', method: 'DELETE', filter: 'id=eq.pS1', ...mgr }, ok),
      R(G, 'manager cannot delete thousands of rows with one broad filter', { table: 'punches', method: 'DELETE', filter: 'emp_id=eq.eBig', ...mgr }, no('DELETE')),
      R(G, 'manager adds a punch at own site', { table: 'punches', method: 'POST', body: { emp_id: 'e1', company_id: 'c1', site_id: 's1', type: 'IN' }, ...mgr }, ok),
      R(G, 'manager adds a punch without a site: the employee own site counts', { table: 'punches', method: 'POST', body: { emp_id: 'e1', company_id: 'c1', type: 'IN' }, ...mgr }, ok),
      R(G, 'manager cannot add a punch at another site', { table: 'punches', method: 'POST', body: { emp_id: 'e2', company_id: 'c1', site_id: 's2', type: 'IN' }, ...mgr }, no('POST')),
      R(G, 'manager cannot add a punch for an employee of another site without naming a site', { table: 'punches', method: 'POST', body: { emp_id: 'e2', company_id: 'c1', type: 'IN' }, ...mgr }, no('POST')),
      R(G, 'manager cannot file an own-site employee punch under another site', { table: 'punches', method: 'POST', body: { emp_id: 'e1', company_id: 'c1', site_id: 's2', type: 'IN' }, ...mgr }, no('POST')),
      R(G, 'manager adds an IN and an OUT together (array body)', { table: 'punches', method: 'POST', body: [{ emp_id: 'e1', company_id: 'c1', site_id: 's1', type: 'IN' }, { emp_id: 'e1', company_id: 'c1', site_id: 's1', type: 'OUT' }], ...mgr }, ok),
      R(G, 'manager cannot sneak a second-site row into an array body', { table: 'punches', method: 'POST', body: [{ emp_id: 'e1', company_id: 'c1', site_id: 's1', type: 'IN' }, { emp_id: 'e2', company_id: 'c1', site_id: 's2', type: 'OUT' }], ...mgr }, no('POST')),
      R(G, 'manager edits a site-less punch of an own-site employee', { table: 'punches', method: 'PATCH', filter: 'id=eq.pNoneE1', body: { punch_time: '10:00:00' }, ...mgr }, ok),
      R(G, 'manager cannot edit a site-less punch of another site employee', { table: 'punches', method: 'PATCH', filter: 'id=eq.pNoneE2', body: { punch_time: '10:00:00' }, ...mgr }, no('PATCH')),
      R(G, 'manager decides a time-off request at own site', { table: 'time_off', method: 'PATCH', filter: 'id=eq.toS1', body: { status: 'approved' }, ...mgr }, ok),
      R(G, 'manager cannot decide a time-off request at another site', { table: 'time_off', method: 'PATCH', filter: 'id=eq.toS2', body: { status: 'approved' }, ...mgr }, no('PATCH')),
      R(G, 'manager cannot delete time off at another site', { table: 'time_off', method: 'DELETE', filter: 'id=eq.toS2', ...mgr }, no('DELETE')),
      R(G, 'manager adds time off for an own-site employee', { table: 'time_off', method: 'POST', body: { company_id: 'c1', site_id: 's1', emp_id: 'e1', kind: 'vacation', status: 'approved' }, ...mgr }, ok),
      R(G, 'manager cannot add time off for another site', { table: 'time_off', method: 'POST', body: { company_id: 'c1', site_id: 's2', emp_id: 'e2', kind: 'vacation', status: 'approved' }, ...mgr }, no('POST')),
      R(G, 'manager decides a missed punch at own site', { table: 'missed_punch_requests', method: 'PATCH', filter: 'id=eq.mS1', body: { status: 'approved' }, ...mgr }, ok),
      R(G, 'manager cannot decide a missed punch at another site', { table: 'missed_punch_requests', method: 'PATCH', filter: 'id=eq.mS2', body: { status: 'denied' }, ...mgr }, no('PATCH')),
      R(G, 'manager schedules an own-site employee at own site', { table: 'shifts', method: 'POST', body: { company_id: 'c1', site_id: 's1', employee_id: 'e1', shift_date: '2026-11-10' }, ...mgr }, ok),
      R(G, 'manager cannot schedule another site employee (flag off)', { table: 'shifts', method: 'POST', body: { company_id: 'c1', site_id: 's2', employee_id: 'e2', shift_date: '2026-11-10' }, ...mgr }, no('POST')),
      R(G, 'manager cannot schedule another site employee at own site (flag off)', { table: 'shifts', method: 'POST', body: { company_id: 'c1', site_id: 's1', employee_id: 'e2', shift_date: '2026-11-10' }, ...mgr }, no('POST')),
      R(G, 'manager cannot delete a shift at another site', { table: 'shifts', method: 'DELETE', filter: 'id=eq.shS2', ...mgr }, no('DELETE')),
      R(G, 'manager deletes a shift at own site', { table: 'shifts', method: 'DELETE', filter: 'id=eq.shS1', ...mgr }, ok),
      R(G, 'flag on: manager schedules staff of another site', { table: 'shifts', method: 'POST', body: { company_id: 'cF', site_id: 'sF2', employee_id: 'eF2', shift_date: '2026-11-10' }, ...fm }, ok),
      R(G, 'flag on: manager edits a shift at another site', { table: 'shifts', method: 'PATCH', filter: 'id=eq.shF2', body: { start_time: '09:00:00' }, ...fm }, ok),
      R(G, 'flag on: the flag does NOT widen punches', { table: 'punches', method: 'POST', body: { emp_id: 'eF2', company_id: 'cF', site_id: 'sF2', type: 'IN' }, ...fm }, no('POST')),
      R(G, 'flag on: the flag does NOT widen punch edits', { table: 'punches', method: 'PATCH', filter: 'id=eq.pF2', body: { punch_time: '09:00:00' }, ...fm }, no('PATCH')),
      R(G, 'manager cannot delete a visitor row of another site', { table: 'visitors', method: 'DELETE', filter: 'id=eq.vS2', ...mgr }, no('DELETE')),
      R(G, 'manager edits a visitor row of own site', { table: 'visitors', method: 'PATCH', filter: 'id=eq.vS1', body: { checked_out_at: '2026-11-05T12:00:00Z' }, ...mgr }, ok),
      R(G, 'manager cannot invite an employee of another site to the portal', { table: 'employee_portal', method: 'POST', body: { employee_id: 'e2', email: 'x@y.ca', invite_token: 'tok', status: 'invited' }, ...mgr }, no('POST')),
      R(G, 'manager invites an own-site employee to the portal', { table: 'employee_portal', method: 'POST', body: { employee_id: 'e1', email: 'x@y.ca', invite_token: 'tok', status: 'invited' }, ...mgr }, ok),
      R(G, 'manager cannot revoke another site portal access', { table: 'employee_portal', method: 'DELETE', filter: 'id=eq.epE2', ...mgr }, no('DELETE')),
      R(G, 'manager cannot edit another site availability', { table: 'availability', method: 'PATCH', filter: 'id=eq.avE2', body: { note: 'x' }, ...mgr }, no('PATCH')),
      R(G, 'owner is not restricted: punch at any site', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS2', body: { punch_time: '09:00:00' }, ...own }, ok),
      R(G, 'owner is not restricted: delete a shift anywhere', { table: 'shifts', method: 'DELETE', filter: 'id=eq.shS2', ...own }, ok),
      R(G, 'co-admin is not restricted: time off at any site', { table: 'time_off', method: 'PATCH', filter: 'id=eq.toS2', body: { status: 'approved' }, sessionToken: 'tokCoAdmin' }, ok),
      R(G, 'super admin is not restricted', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS2', body: { punch_time: '09:00:00' }, ...sup }, ok),
    ];
  })(),
  // ---- plan limits and the scheduling add-on gate (added 2026-11-05) ----
  ...(() => {
    const ok = r => r.status === 200 || r.status === 201 || r.status === 204;
    const no = (m, msg) => r => r.status === 403 && (!msg || r.body.includes(msg)) && !r.calls.some(c => new RegExp('^' + m + ' /rest/v1/(?!rpc/|audit_log)').test(c));
    const L1 = { sessionToken: 'tokL1' }, L2 = { sessionToken: 'tokL2' }, L3 = { sessionToken: 'tokL3' }, L4 = { sessionToken: 'tokL4' };
    const G = 'plan-caps';
    const emp = (co, extra = {}) => ({ name: 'New', company_id: co, pin: '4821', active: true, ...extra });
    return [
      R(G, 'free account at 10 employees cannot add the 11th', { table: 'employees', method: 'POST', body: emp('cL1'), ...L1 }, no('POST', 'allows 10 active employees')),
      R(G, 'starter with 2 extra seats and 26 active can add one (27)', { table: 'employees', method: 'POST', body: emp('cL2'), ...L2 }, ok),
      R(G, 'starter with 2 extra seats cannot add two at once (28)', { table: 'employees', method: 'POST', body: [emp('cL2'), emp('cL2')], ...L2 }, no('POST', 'allows 27 active employees')),
      R(G, 'a comped (unlimited) account has no employee cap', { table: 'employees', method: 'POST', body: emp('cG'), ...L3 }, ok),
      R(G, 'an inactive row does not count against the limit', { table: 'employees', method: 'POST', body: emp('cL1', { active: false }), ...L1 }, ok),
      R(G, 'business accounts have no limit', { table: 'employees', method: 'POST', body: emp('c1'), ...own }, ok),
      R(G, 'super admin has no limit', { table: 'employees', method: 'POST', body: emp('c1'), ...sup }, ok),
      R(G, 'reactivating an employee at the limit is refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.eLX', body: { active: true }, ...L1 }, no('PATCH', 'allows 10 active employees')),
      R(G, 'editing an employee at the limit still works', { table: 'employees', method: 'PATCH', filter: 'id=eq.eLX', body: { name: 'Renamed' }, ...L1 }, ok),
      R(G, 'deactivating an employee at the limit still works', { table: 'employees', method: 'PATCH', filter: 'id=eq.eLX', body: { active: false }, ...L1 }, ok),
      R(G, 'deleting an employee at the limit still works', { table: 'employees', method: 'DELETE', filter: 'id=eq.eLX', ...L1 }, ok),
      // the 14-day preview (has_paid_features true) includes a second site since 2026-12-24
      R(G, 'free account in its preview, with 1 site, can add a second', { table: 'sites', method: 'POST', body: { company_id: 'cL1', name: 'Two' }, ...L1 }, ok),
      R(G, 'free account in its preview cannot reach 3 sites', { table: 'sites', method: 'POST', body: [{ company_id: 'cL1', name: 'Two' }, { company_id: 'cL1', name: 'Three' }], ...L1 }, no('POST', 'allows 2 sites')),
      R(G, 'starter with its 2 sites cannot add a third', { table: 'sites', method: 'POST', body: { company_id: 'cL2', name: 'Three' }, ...L2 }, no('POST', 'allows 2 sites')),
      R(G, 'growth with its 6 sites cannot add a seventh', { table: 'sites', method: 'POST', body: { company_id: 'cL4', name: 'Seven' }, ...L4 }, no('POST', 'allows 6 sites')),
      R(G, 'a comped (unlimited) account can add sites', { table: 'sites', method: 'POST', body: { company_id: 'cG', name: 'More' }, ...L3 }, ok),
      R(G, 'editing a site at the limit still works', { table: 'sites', method: 'PATCH', filter: 'id=eq.sL1', body: { name: 'Renamed' }, ...L1 }, ok),
      R(G, 'free account with its 1 company cannot add another', { table: 'companies', method: 'POST', body: { name: 'Second Co' }, ...L1 }, no('POST', 'allows 1 company')),
      // one company per account on every plan (owner decision 2026-12-01); only the comped 'unlimited' accounts are not capped
      R(G, 'growth with its 1 company cannot add another', { table: 'companies', method: 'POST', body: { name: 'Second Co' }, ...L4 }, no('POST', 'allows 1 company')),
      R(G, 'starter with its 1 company cannot add another', { table: 'companies', method: 'POST', body: { name: 'Second Co' }, ...L2 }, no('POST', 'allows 1 company')),
      R(G, 'business with its 1 company cannot add another', { table: 'companies', method: 'POST', body: { name: 'Second Co' }, ...own }, no('POST', 'allows 1 company')),
      R(G, 'a growth account cannot add two companies at once', { table: 'companies', method: 'POST', body: [{ name: 'A' }, { name: 'B' }], ...L4 }, no('POST', 'allows 1 company')),
      R(G, 'a comped (unlimited) account is not capped', { table: 'companies', method: 'POST', body: { name: 'Second Co' }, ...L3 }, ok),
      R(G, 'editing a company at the limit still works', { table: 'companies', method: 'PATCH', filter: 'id=eq.cL1', body: { name: 'Renamed' }, ...L1 }, ok),
      // the Scheduling add-on: paid (a1), in its free trial (t1), trial over (x1), never started (d1)
      R(G, 'shift: no add-on and trial over is refused', { table: 'shifts', method: 'POST', body: { company_id: 'c6', site_id: 's6', shift_date: '2026-11-10' }, sessionToken: 'tokTrialOver' }, no('POST', 'Scheduling add-on')),
      R(G, 'shift: never had the add-on is refused', { table: 'shifts', method: 'POST', body: { company_id: 'c1', site_id: 's1', shift_date: '2026-11-10' }, sessionToken: 'tokNoTrial' }, r => r.status === 403),
      R(G, 'shift edit without the add-on is refused', { table: 'shifts', method: 'PATCH', filter: 'id=eq.shS1', body: { start_time: '09:00:00' }, sessionToken: 'tokTrialOver' }, no('PATCH', 'Scheduling add-on')),
      R(G, 'holiday without the add-on is refused', { table: 'holidays', method: 'POST', body: { company_id: 'c6', holiday_date: '2026-12-25', name: 'Christmas' }, sessionToken: 'tokTrialOver' }, no('POST', 'Scheduling add-on')),
      R(G, 'shift during the free trial is allowed', { table: 'shifts', method: 'POST', body: { company_id: 'c7', site_id: 's7', shift_date: '2026-11-10' }, sessionToken: 'tokTrial' }, ok),
      R(G, 'with the paid add-on a shift is allowed', { table: 'shifts', method: 'POST', body: { company_id: 'c1', site_id: 's1', employee_id: 'e1', shift_date: '2026-11-10' }, ...own }, ok),
      R(G, 'deleting a shift stays open after the add-on lapsed', { table: 'shifts', method: 'DELETE', filter: 'id=eq.shS1', sessionToken: 'tokTrialOver' }, ok),
      R(G, 'reading shifts stays open without the add-on', { table: 'shifts', method: 'GET', filter: 'shift_date=gte.2026-11-01', sessionToken: 'tokTrialOver' }, ok),
      R(G, 'super admin is not gated', { table: 'shifts', method: 'POST', body: { company_id: 'c1', site_id: 's1', shift_date: '2026-11-10' }, ...sup }, ok),
      // Growth includes Scheduling (2026-11-26); Starter without the add-on or a trial is still refused (x1, d1 above)
      R(G, 'growth without add-on: a shift is allowed', { table: 'shifts', method: 'POST', body: { company_id: 'c5', site_id: 's5', shift_date: '2026-11-10' }, sessionToken: 'tokGrowth' }, ok),
      R(G, 'growth without add-on: a holiday is allowed', { table: 'holidays', method: 'POST', body: { company_id: 'c5', holiday_date: '2026-12-25', name: 'Christmas' }, sessionToken: 'tokGrowth' }, ok),
      R(G, 'starter without add-on: a holiday is still refused', { table: 'holidays', method: 'POST', body: { company_id: 'c1', holiday_date: '2026-12-25', name: 'Christmas' }, sessionToken: 'tokNoTrial' }, r => r.status === 403),
    ];
  })(),
  // ---- private notices (added 2026-12-25): one account's message, never shown to anyone else ----
  ...(() => {
    const G = 'account-notices', feed = { table: 'announcements', method: 'GET', filter: 'order=created_at.desc' };
    const hidden = r => r.status === 200 && !JSON.stringify(r.obj).includes('Private') && JSON.stringify(r.obj).includes('n1');
    const never = r => hidden(r) && !r.calls.some(c => c.includes('account_notices'));
    return [
      R(G, 'the owner sees their notice above the public feed', { ...feed, ...own }, r => { const s = JSON.stringify(r.obj); return r.status === 200 && s.indexOf('pn1') > 0 && s.indexOf('pn1') < s.indexOf('n1"', s.indexOf('pn1') + 4) && !s.includes('admin_id'); }),
      R(G, 'a manager of that account does not', { ...feed, ...mgr }, never),
      R(G, 'signed out does not', feed, never),
      R(G, 'an expired session does not', { ...feed, sessionToken: 'tokExpired' }, r => !JSON.stringify(r.obj).includes('Private')),
      R(G, 'a terminal does not', { ...feed, kioskSiteId: 's1' }, never),
      R(G, 'an account named in the request is ignored', { ...feed, adminId: 'a1', admin_id: 'a1' }, r => !JSON.stringify(r.obj).includes('Private')),
      R(G, 'another account does not, and a failed lookup keeps the public feed', { ...feed, ...other }, hidden),
      ...[['GET', ''], ['POST', ''], ['PATCH', 'id=eq.pn1'], ['DELETE', 'id=eq.pn1']].flatMap(([m, f]) => [own, sup].map(w =>
        R(G, `${m} on the table itself is refused`, { table: 'account_notices', method: m, filter: f, ...(m === 'GET' || m === 'DELETE' ? {} : { body: { title: 'x' } }), ...w }, r => r.status === 403))),
    ];
  })(),
  // ---- manager read scope (added 2026-11-05): a manager reads only the rows at their own sites ----
  ...(() => {
    const G = 'mgr-read';
    const nothing = { sessionToken: 'tokMgrNoSites' }, fm = { sessionToken: 'tokFlagMgr' };
    const sawGet = (table, re) => r => r.status === 200 && r.calls.some(c => c.startsWith('GET /rest/v1/' + table + '?') && re.test(c));
    const rd = (name, table, filter, who, re) => R(G, name, { table, method: 'GET', filter, ...who }, sawGet(table, re));
    return [
      rd('manager punches: own sites only', 'punches', 'punch_date=gte.2026-11-01', mgr, /site_id=in\.\(s1\)/),
      rd('manager missed-punch requests: own sites only', 'missed_punch_requests', 'status=eq.pending', mgr, /site_id=in\.\(s1\)/),
      rd('manager visitors: own sites only', 'visitors', 'checked_out_at=is.null', mgr, /site_id=in\.\(s1\)/),
      rd('manager tablets: own sites only', 'kiosk_devices', 'revoked=eq.false', mgr, /site_id=in\.\(s1\)/),
      rd('manager time off: own sites or no site', 'time_off', 'status=eq.pending', mgr, /or=\(site_id\.in\.\(s1\),site_id\.is\.null\)/),
      rd('manager shifts (flag off): own sites only', 'shifts', 'shift_date=gte.2026-11-01', mgr, /site_id=in\.\(s1\)/),
      rd('manager staff (flag off): own sites only', 'employees', 'active=eq.true', mgr, /site_id=in\.\(s1\)/),
      rd('manager availability: through the employees they may see', 'availability', 'avail_type=eq.recurring', mgr, /employee_id=in\.\(e1,e2\)/),
      rd('manager portal status: through the employees at their sites', 'employee_portal', 'employee_id=eq.e1', mgr, /employee_id=in\./),
      // added 2026-11-20: the account's settings tables
      rd('manager payroll recipients: own sites only', 'report_recipients', 'active=eq.true', mgr, /[?&]site_id=in\.\(s1\)(&|$)/),
      rd('manager site assignments: own sites only', 'manager_sites', 'manager_id=eq.a2', mgr, /[?&]site_id=in\.\(s1\)(&|$)/),
      rd('manager sites: own sites only', 'sites', 'order=name.asc', mgr, /[?&]id=in\.\(s1\)(&|$)/),
      rd('manager companies: the companies of their sites', 'companies', 'order=name.asc', mgr, /[?&]id=in\.\(c1\)(&|$)/),
      rd('manager holidays: company-wide or at own sites', 'holidays', 'holiday_date=gte.2026-01-01', mgr, /company_id=in\.\(c1\)&or=\(site_id\.is\.null,site_id\.in\.\(s1\)\)/),
      rd('a manager with no site reads no payroll recipients', 'report_recipients', 'active=eq.true', nothing, /id=eq\.00000000-0000-0000-0000-000000000000/),
      rd('a manager with no site reads no companies', 'companies', 'order=name.asc', nothing, /id=eq\.00000000-0000-0000-0000-000000000000/),
      rd('a manager with no site reads no work labels', 'work_labels', 'active=eq.true', nothing, /id=eq\.00000000-0000-0000-0000-000000000000/),
      rd('flag on: manager sites also cover the whole company', 'sites', 'order=name.asc', fm, /or=\(id\.in\.\(sF1\),company_id\.in\.\(cF\)\)/),
      R(G, 'owner payroll recipients are not narrowed', { table: 'report_recipients', method: 'GET', filter: 'active=eq.true', ...own },
        r => r.status === 200 && !r.calls.some(c => c.startsWith('GET /rest/v1/report_recipients?') && /site_id=in\./.test(c))),
      rd('flag on: manager shifts also cover the whole company', 'shifts', 'shift_date=gte.2026-11-01', fm, /or=\(site_id\.in\.\(sF1\),company_id\.in\.\(cF\)\)/),
      rd('flag on: manager staff list also covers the whole company', 'employees', 'active=eq.true', fm, /or=\(site_id\.in\.\(sF1\),company_id\.in\.\(cF\)\)/),
      R(G, 'flag on: punches are NOT widened by the flag', { table: 'punches', method: 'GET', filter: 'punch_date=gte.2026-11-01', ...fm },
        r => r.status === 200 && r.calls.some(c => c.startsWith('GET /rest/v1/punches?') && /site_id=in\.\(sF1\)/.test(c) && !/company_id=in\.\(cF\)/.test(c.split('&').filter(x => /^site_id|^or=/.test(x)).join('&')))),
      rd('a manager with no site reads no punches', 'punches', 'punch_date=gte.2026-11-01', nothing, /id=eq\.00000000-0000-0000-0000-000000000000/),
      rd('a manager with no site reads no staff', 'employees', 'active=eq.true', nothing, /id=eq\.00000000-0000-0000-0000-000000000000/),
      rd('a manager with no site still sees time-off requests that name no site', 'time_off', 'status=eq.pending', nothing, /site_id=is\.null/),
      rd('the client filter is kept (ANDed), not replaced', 'punches', 'emp_id=eq.e1&punch_date=gte.2026-11-01', mgr, /emp_id=eq\.e1.*site_id=in\.\(s1\)/),
      rd('asking for another site only adds to the filter, the scope stays', 'punches', 'site_id=eq.s2', mgr, /site_id=eq\.s2.*site_id=in\.\(s1\)/),
      R(G, 'owner reads are not narrowed (punches)', { table: 'punches', method: 'GET', filter: 'punch_date=gte.2026-11-01', ...own },
        r => r.status === 200 && r.calls.some(c => c.startsWith('GET /rest/v1/punches?')) && !r.calls.some(c => c.startsWith('GET /rest/v1/punches?') && /site_id=in\./.test(c))),
      R(G, 'owner reads are not narrowed (staff)', { table: 'employees', method: 'GET', filter: 'active=eq.true', ...own },
        r => r.status === 200 && !r.calls.some(c => c.startsWith('GET /rest/v1/employees?') && /site_id=in\./.test(c))),
      R(G, 'co-admin reads are not narrowed (shifts)', { table: 'shifts', method: 'GET', filter: 'shift_date=gte.2026-11-01', sessionToken: 'tokCoAdmin' },
        r => r.status === 200 && !r.calls.some(c => c.startsWith('GET /rest/v1/shifts?') && /site_id=in\./.test(c))),
      R(G, 'super admin reads are not narrowed', { table: 'punches', method: 'GET', filter: 'punch_date=gte.2026-11-01', ...sup },
        r => r.status === 200 && !r.calls.some(c => c.startsWith('GET /rest/v1/punches?') && /site_id=in\./.test(c))),
      // since 2026-12-20 (his decision): tablets are changed by owners and co-admins only
      R(G, 'manager cannot edit a tablet, even at own site', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.kd1', body: { label: 'Front desk' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH \/rest\/v1\/kiosk_devices/.test(c))),
      R(G, 'manager cannot revoke a tablet at another site', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.kd2', body: { revoked: true }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH \/rest\/v1\/kiosk_devices/.test(c))),
      R(G, 'owner revokes any tablet', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.kd2', body: { revoked: true }, ...own }, r => r.status === 200),
    ];
  })(),
  R('roles', 'a company cannot be handed to a co-admin', { table: 'companies', method: 'PATCH', filter: 'id=eq.c1', body: { admin_id: 'a5' }, ...own }, r => r.status === 403),
  R('roles', 'manager cannot add payroll recipients', { table: 'report_recipients', method: 'POST', body: { company_id: 'c1', email: 'x@y.ca' }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot remove payroll recipients', { table: 'report_recipients', method: 'DELETE', filter: 'id=eq.r1', ...mgr }, r => r.status === 403),
  R('roles', 'recipient created_by must be on the account', { table: 'report_recipients', method: 'POST', body: { company_id: 'c1', email: 'x@y.ca', created_by: 'b1' }, ...own }, r => r.status === 403),
  R('roles', 'manager cannot invite', { table: 'invitations', method: 'POST', body: { token: T_OK, inviter_admin_id: 'a2', company_id: 'c1', email: 'n@x.ca', role: 'admin', site_ids: [] }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot cancel an invitation', { table: 'invitations', method: 'DELETE', filter: 'id=eq.i1', ...mgr }, r => r.status === 403),
  R('roles', 'owner invites a manager to own sites', { table: 'invitations', method: 'POST', body: { token: T_OK, inviter_admin_id: 'a1', company_id: 'c1', email: 'n@x.ca', role: 'manager', site_ids: ['s1', 's2'] }, ...own }, r => r.status === 201),
  R('roles', 'owner invites a manager to someone else site', { table: 'invitations', method: 'POST', body: { token: T_OK, inviter_admin_id: 'a1', company_id: 'c1', email: 'n@x.ca', role: 'manager', site_ids: ['s1', 's9'] }, ...own }, r => r.status === 403),
  R('roles', 'invitation site_ids must be a list', { table: 'invitations', method: 'POST', body: { token: T_OK, inviter_admin_id: 'a1', company_id: 'c1', email: 'n@x.ca', role: 'manager', site_ids: 's9' }, ...own }, r => r.status === 403),
  R('roles', 'invitation for a super admin', { table: 'invitations', method: 'POST', body: { token: T_OK, inviter_admin_id: 'a1', company_id: 'c1', email: 'n@x.ca', role: 'super_admin', site_ids: [] }, ...own }, r => r.status === 403),
  R('roles', 'invitation sent in the name of someone else', { table: 'invitations', method: 'POST', body: { token: T_OK, inviter_admin_id: 'b1', company_id: 'c1', email: 'n@x.ca', role: 'admin', site_ids: [] }, ...own }, r => r.status === 403),
  R('roles', 'owner cancels an invitation', { table: 'invitations', method: 'DELETE', filter: 'id=eq.i1', ...own }, r => r.status === 204 || r.status === 200),
  R('roles', 'invitations are not edited in place', { table: 'invitations', method: 'PATCH', filter: 'id=eq.i1', body: { role: 'admin' }, ...own }, r => r.status === 403),
  R('roles', 'manager cannot assign managers to sites', { table: 'manager_sites', method: 'POST', body: { manager_id: 'a2', site_id: 's2' }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot unassign managers', { table: 'manager_sites', method: 'DELETE', filter: 'manager_id=eq.a2', ...mgr }, r => r.status === 403),
  R('roles', 'owner assigns a manager to an own site', { table: 'manager_sites', method: 'POST', body: { manager_id: 'a2', site_id: 's2' }, ...own }, r => r.status === 201),
  R('roles', 'owner cannot assign a manager to another tenant site', { table: 'manager_sites', method: 'POST', body: { manager_id: 'a2', site_id: 's9' }, ...own }, r => r.status === 403),
  R('roles', 'manager reads own site assignments (scoped to the account sites)', { table: 'manager_sites', method: 'GET', filter: 'manager_id=eq.a2', ...mgr }, r => r.status === 200 && r.calls.some(c => /manager_sites\?.*site_id=in\.\(s1,s2\)/.test(c))),
  R('roles', 'another tenant deletes manager assignments by site: scoped to its own sites', { table: 'manager_sites', method: 'DELETE', filter: 'site_id=eq.s1', ...other }, r => r.calls.some(c => /^DELETE .*site_id=in\.\(s9\)/.test(c))),
  R('roles', 'manager cannot delete employees', { table: 'employees', method: 'DELETE', filter: 'id=eq.e1', ...mgr }, r => r.status === 403),
  R('roles', 'manager edits an employee at their site', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'A', active: false }, ...mgr }, r => r.status === 200),
  R('roles', 'manager cannot edit an employee at another site', { table: 'employees', method: 'PATCH', filter: 'id=eq.e2', body: { name: 'B' }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot move an employee to another site', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { site_id: 's2' }, ...mgr }, r => r.status === 403),
  // Security review 2026-12-23: ways to make an employee vanish, or to write a column the body does not show.
  ...[['detached from the company', 'id=eq.e1', { company_id: null }], ['moved to another company', 'id=eq.e1', { company_id: 'c9' }]].map(([n, filter, body]) =>
    R('emp-detach', `manager: an employee ${n} is refused`, { table: 'employees', method: 'PATCH', filter, body, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH \/rest\/v1\/employees/.test(c)))),
  ...['id=eq.e1&columns=active', 'id=eq.e1&%63olumns=active', 'columns=company_id&id=eq.e1'].map(filter =>
    R('write-options', `manager: ${filter} is refused`, { table: 'employees', method: 'PATCH', filter, body: { name: 'A' }, ...mgr }, r => r.status === 400 && !r.calls.some(c => /^PATCH \/rest\/v1\/employees/.test(c)))),
  R('write-options', 'owner: columns= cannot clear their own trial date', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1&columns=scheduling_trial_ends_at', body: { name: 'A' }, ...own }, r => r.status === 400 && !r.calls.some(c => /^PATCH \/rest\/v1\/admins/.test(c))),
  R('roles', 'manager adds an employee at their site', { table: 'employees', method: 'POST', body: { name: 'N', company_id: 'c1', site_id: 's1' }, ...mgr }, r => r.status === 201),
  R('roles', 'manager cannot add an employee at another site', { table: 'employees', method: 'POST', body: { name: 'N', company_id: 'c1', site_id: 's2' }, ...mgr }, r => r.status === 403),
  R('roles', 'manager cannot add an employee with no site', { table: 'employees', method: 'POST', body: { name: 'N', company_id: 'c1' }, ...mgr }, r => r.status === 403),
  R('roles', 'owner deletes an employee', { table: 'employees', method: 'DELETE', filter: 'id=eq.e1', ...own }, r => r.status === 204 || r.status === 200),
  R('roles', 'kiosk devices: revoke', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.d1', body: { revoked: true }, ...own }, r => r.status === 200),
  R('roles', 'kiosk devices: no other column', { table: 'kiosk_devices', method: 'PATCH', filter: 'id=eq.d1', body: { site_id: 's2' }, ...own }, r => r.status === 403),
  R('roles', 'kiosk devices: no insert', { table: 'kiosk_devices', method: 'POST', body: { site_id: 's1', device_id: 'abcdefgh' }, ...own }, r => r.status === 403),
  R('roles', 'kiosk devices: no delete', { table: 'kiosk_devices', method: 'DELETE', filter: 'id=eq.d1', ...own }, r => r.status === 403),
  R('roles', 'portal access: cannot write a password hash', { table: 'employee_portal', method: 'PATCH', filter: 'employee_id=eq.e1', body: { password_hash: '$2a$10$x' }, ...own }, r => r.status === 403),
  R('roles', 'portal access: cannot activate by hand', { table: 'employee_portal', method: 'PATCH', filter: 'employee_id=eq.e1', body: { status: 'active' }, ...own }, r => r.status === 403),
  R('roles', 'a punch reference must be a punch of the account (own)', { table: 'missed_punch_requests', method: 'PATCH', filter: 'id=eq.m1', body: { status: 'approved', punch_id: 'pOwn' }, ...own }, r => r.status === 200),
  R('roles', 'a punch reference must be a punch of the account (foreign)', { table: 'missed_punch_requests', method: 'PATCH', filter: 'id=eq.m1', body: { status: 'approved', punch_id: 'pForeign' }, ...own }, r => r.status === 403),
  // ---- join requests (stored XSS source) ----
  R('joinreq', 'an admin cannot insert join requests', { table: 'join_requests', method: 'POST', body: { requester_id: 'a1', target_admin_id: 'a1', requester_name: '<img src=x onerror=alert(1)>', requester_email: 'x@y.ca', target_admin_email: 'o@x.ca' }, ...own }, r => r.status === 403 && !r.calls.some(c => /^POST /.test(c))),
  R('joinreq', 'a manager cannot insert join requests', { table: 'join_requests', method: 'POST', body: { requester_name: 'x' }, ...mgr }, r => r.status === 403),
  R('joinreq', 'super admin: markup in the name is refused', { table: 'join_requests', method: 'POST', body: { requester_name: '<img src=x onerror=alert(1)>', requester_email: 'x@y.ca', target_admin_email: 'o@x.ca' }, ...sup }, r => r.status === 400 && !r.calls.some(c => /^POST /.test(c))),
  R('joinreq', 'super admin: a 5000 character name is refused', { table: 'join_requests', method: 'POST', body: { requester_name: 'x'.repeat(5000), requester_email: 'x@y.ca' }, ...sup }, r => r.status === 400),
  R('joinreq', 'super admin: an address with markup is refused', { table: 'join_requests', method: 'POST', body: { requester_name: 'Ok', requester_email: 'a<script>@y.ca' }, ...sup }, r => r.status === 400),
  R('joinreq', 'super admin: a well formed request', { table: 'join_requests', method: 'POST', body: { requester_name: 'Ok Person', requester_email: 'ok@y.ca', target_admin_email: 'o@x.ca' }, ...sup }, r => r.status === 201),
  R('joinreq', 'owner approves a request aimed at them', { table: 'join_requests', method: 'PATCH', filter: `id=eq.${J_PENDING}`, body: { status: 'approved' }, ...own }, r => r.status === 200 && r.calls.some(c => /^PATCH .*or=\(target_admin_id\.eq\.a1/.test(c))),
  R('joinreq', 'owner cannot rewrite the request text', { table: 'join_requests', method: 'PATCH', filter: `id=eq.${J_PENDING}`, body: { requester_name: '<b>x</b>' }, ...own }, r => r.status === 403),
  R('joinreq', 'owner reads requests: only those aimed at their account', { table: 'join_requests', method: 'GET', filter: 'status=eq.pending', ...own }, r => r.status === 200 && r.calls.some(c => /join_requests\?.*or=\(target_admin_id\.eq\.a1,target_admin_id\.eq\.a1,requester_id\.eq\.a1\)/.test(c))),
  // ---- punch shape (2026-12-21, review F1): punch_date / punch_time from any session must be a date and a wall time ----
  ...(() => {
    const G = 'punch-shape';
    const bad = r => r.status === 400 && !r.calls.some(c => /^(POST|PATCH) \/rest\/v1\/punches/.test(c));
    const ok = r => r.status === 200 || r.status === 201;
    const P = { emp_id: 'e1', company_id: 'c1', site_id: 's1', type: 'IN', is_manual: true };
    return [
      R(G, 'manager cannot put markup in punch_time at own site', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS1', body: { punch_time: '<img src=x onerror=alert(1)>' }, ...mgr }, bad),
      R(G, 'manager cannot put markup after a valid time', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS1', body: { punch_time: '09:00<script>alert(1)</script>' }, ...mgr }, bad),
      R(G, 'manager cannot put markup in punch_date', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS1', body: { punch_date: '2026-12-01"><svg onload=alert(1)>' }, ...mgr }, bad),
      R(G, 'owner cannot insert a punch with markup in punch_time', { table: 'punches', method: 'POST', body: { ...P, punch_date: '2026-12-01', punch_time: '<b>9</b>' }, ...own }, bad),
      R(G, 'owner cannot insert a batch where one row is hostile', { table: 'punches', method: 'POST', body: [{ ...P, punch_date: '2026-12-01', punch_time: '09:00:00' }, { ...P, type: 'OUT', punch_date: '2026-12-01', punch_time: '17:00:00\n<i>' }], ...own }, bad),
      R(G, 'owner cannot set an impossible date', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { punch_date: '2026-02-30' }, ...own }, bad),
      R(G, 'owner cannot set punch_time to null', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { punch_time: null }, ...own }, bad),
      R(G, 'owner cannot set punch_time to a number', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { punch_time: 900 }, ...own }, bad),
      R(G, 'super admin cannot put markup in punch_time either', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { punch_time: '<img src=x>' }, ...sup }, bad),
      R(G, 'manager edits a punch at own site with HH:MM', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS1', body: { punch_time: '09:00' }, ...mgr }, ok),
      R(G, 'owner inserts a punch with date and HH:MM:SS', { table: 'punches', method: 'POST', body: { ...P, punch_date: '2026-12-01', punch_time: '07:59:30' }, ...own }, ok),
      R(G, 'owner edits date and time together', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { punch_date: '2026-12-21', punch_time: '23:59:59', punched_at: '2026-12-22T04:59:59.000Z' }, ...own }, ok),
      R(G, 'owner edits a punch without touching date or time', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { type: 'OUT' }, ...own }, ok),
      // review of the fix: type is shown as a class name, so it is held to IN / OUT as well
      R(G, 'manager cannot put markup in type', { table: 'punches', method: 'PATCH', filter: 'id=eq.pS1', body: { type: 'x"><img src=x onerror=alert(1)>' }, ...mgr }, bad),
      R(G, 'owner cannot insert a lower-case or empty type', { table: 'punches', method: 'POST', body: [{ ...P, type: 'in' }, { ...P, type: '' }], ...own }, bad),
      R(G, 'owner cannot set type to null', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { type: null }, ...own }, bad),
      // only a row or a list of rows reaches the database, since only those are checked
      R(G, 'a string body is refused', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: 'punch_time=<b>', ...own }, bad),
      R(G, 'a nested list is refused', { table: 'punches', method: 'POST', body: [[{ ...P, punch_time: '<b>' }]], ...own }, bad),
      R(G, 'an empty list is refused', { table: 'punches', method: 'POST', body: [], ...own }, bad),
      R(G, 'a list with a non-row is refused', { table: 'punches', method: 'POST', body: [{ ...P }, 'x'], ...own }, bad),
      // stored the way the kiosk stores it
      R(G, 'HH:MM is stored as HH:MM:SS', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { punch_time: '09:05' }, ...own }, r => ok(r) && r.calls.some(c => /^PATCH \/rest\/v1\/punches.*"punch_time":"09:05:00"/.test(c))),
      R(G, 'an old browser\'s 24:05:09 is stored as 00:05:09', { table: 'punches', method: 'PATCH', filter: 'id=eq.p00001', body: { punch_time: '24:05:09' }, ...own }, r => ok(r) && r.calls.some(c => /^PATCH \/rest\/v1\/punches.*"punch_time":"00:05:09"/.test(c))),
    ];
  })(),
  // ---- private images (avatars / logos buckets): signed urls out, stored form in ----
  R('images', 'owner reads employees: photos come back signed, in ONE storage call, other values untouched', { table: 'employees', method: 'GET', filter: 'imgtest=eq.1', ...sup },
    r => r.status === 200 && r.obj[0].photo_url.includes(`/object/sign/avatars/${CO_IMG}/photo-aaa.png?token=T14400`) && r.obj[1].photo_url.includes('/object/sign/avatars/legacy-2.png?token=T14400') && r.obj[2].photo_url === null
      && r.obj[3].photo_url === 'https://evil.example/x.png' && r.obj[4].photo_url === `${PUB}/avatars/missing-5.png` && r.calls.filter(c => /^POST .*\/storage\/v1\/object\/sign\/avatars/.test(c)).length === 1),
  R('images', 'the same read again: every object (also the unsignable one) is served from the cache: no storage call', { table: 'employees', method: 'GET', filter: 'imgtest=eq.1', ...sup },
    r => r.status === 200 && r.obj[0].photo_url.includes('token=T14400') && r.calls.filter(c => /object\/sign/.test(c)).length === 0),
  R('images', 'a terminal reading its employees gets signed photos too', { table: 'employees', method: 'GET', filter: '', kioskV: 2, kioskSiteId: 'sImg' },
    r => r.status === 200 && r.obj[0].photo_url.includes('/object/sign/avatars/') && r.obj.every(e => !('pin' in e))),
  R('images', 'terminal bootstrap: company logo and employee photos signed, no photo for k2', { action: 'kiosk_bootstrap', kioskV: 2, kioskSiteId: SITE_UUID },
    r => r.status === 200 && r.obj.ok === true && r.obj.company.logo_url.includes('/object/sign/logos/kiosk-logo-1.png?token=T14400') && r.obj.employees[0].photo_url.includes('/object/sign/avatars/kiosk-photo-1.png?token=T14400') && r.obj.employees[1].photo_url === null
      && r.calls.filter(c => /^POST .*rpc\/(get_kiosk_bootstrap_v2|_kiosk_bootstrap_core)/.test(c)).length === 1),
  R('images', 'terminal bootstrap needs a site', { action: 'kiosk_bootstrap', kioskV: 2 }, r => r.status === 401 && r.calls.length === 0),
  R('images', 'terminal bootstrap: a signed-in admin is not a terminal', { action: 'kiosk_bootstrap', kioskV: 2, kioskSiteId: SITE_UUID, ...own }, r => r.status === 401 && r.calls.every(c => !/get_kiosk_bootstrap/.test(c))),
  R('images', 'terminal bootstrap: site id is not query syntax', { action: 'kiosk_bootstrap', kioskV: 2, kioskSiteId: 'x&select=*' }, r => r.status === 401),
  R('images', 'write: a signed url of an own object is stored in its public form, the answer is signed again', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'A', photo_url: `https://fake.supabase.co/storage/v1/object/sign/avatars/${CO_IMG}/photo-new.png?token=abc` }, sessionToken: 'tokImg' },
    r => r.status === 200 && r.calls.some(c => /^PATCH /.test(c) && c.includes(`"photo_url":"${PUB}/avatars/${CO_IMG}/photo-new.png"`) && !c.includes('token=')) && r.obj[0].photo_url.includes('/object/sign/avatars/')),
  R('images', 'write: an object in another company folder is refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { photo_url: `${PUB}/avatars/${CO_FOREIGN}/photo.png` }, sessionToken: 'tokImg' }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  R('images', 'write: an address outside our storage is refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { photo_url: 'https://evil.example/x.png' }, sessionToken: 'tokImg' }, r => r.status === 400 && !r.calls.some(c => /^PATCH /.test(c))),
  R('images', 'write: a path with .. is refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { photo_url: `${PUB}/avatars/${CO_IMG}/../${CO_FOREIGN}/p.png` }, sessionToken: 'tokImg' }, r => r.status === 400),
  R('images', 'write: the wrong bucket is refused (logo as a photo)', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { photo_url: `${PUB}/logos/${CO_IMG}/l.png` }, sessionToken: 'tokImg' }, r => r.status === 400),
  R('images', 'write: an older flat object the account does not use is refused', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { photo_url: `${PUB}/avatars/legacy-other.png` }, sessionToken: 'tokImg' }, r => r.status === 403),
  R('images', 'write: an older flat object the account already uses is accepted (re-saving an employee)', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'A', photo_url: `https://fake.supabase.co/storage/v1/object/sign/avatars/legacy-used-1.png?token=zzz` }, sessionToken: 'tokImg' },
    r => r.status === 200 && r.calls.some(c => /^PATCH /.test(c) && c.includes(`"photo_url":"${PUB}/avatars/legacy-used-1.png"`))),
  R('images', 'write: clearing the photo', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { photo_url: '' }, sessionToken: 'tokImg' }, r => r.status === 200 && r.calls.some(c => /^PATCH /.test(c) && c.includes('"photo_url":null'))),
  R('images', 'write: own company logo', { table: 'companies', method: 'PATCH', filter: `id=eq.${CO_IMG}`, body: { logo_url: `${PUB}/logos/${CO_IMG}/logo-x.png` }, sessionToken: 'tokImg' }, r => r.status === 200 && r.obj[0].logo_url.includes('/object/sign/logos/')),
  R('images', 'write: another company logo folder', { table: 'companies', method: 'PATCH', filter: `id=eq.${CO_IMG}`, body: { logo_url: `${PUB}/logos/${CO_FOREIGN}/logo-x.png` }, sessionToken: 'tokImg' }, r => r.status === 403),
  R('images', 'write: super admin may use any folder', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { photo_url: `${PUB}/avatars/${CO_FOREIGN}/p.png` }, ...sup }, r => r.status === 200),
  // ---- admin rows: what comes back ----
  R('admins-out', 'team list: no invite token, no bookkeeping, no billing or unsubscribe on other rows', { table: 'admins', method: 'GET', filter: 'marker=eq.1&parent_admin_id=eq.a1', ...own },
    r => r.status === 200 && r.obj.length === 2 && r.obj.every(x => !('password' in x) && !('invite_token' in x) && !('invite_expires_at' in x) && !('onboarding_emails_sent' in x)) && r.obj.find(x => x.id === 'a1').stripe_customer_id === 'cus' && !('stripe_customer_id' in r.obj.find(x => x.id === 'a2')) && !('unsub_token' in r.obj.find(x => x.id === 'a2'))),
  R('admins-out', 'a request that merely mentions the caller id in another clause does not unlock other rows', { table: 'admins', method: 'GET', filter: 'marker=eq.1&name=neq.id=eq.a1', ...own },
    r => r.status === 200 && !('stripe_customer_id' in r.obj.find(x => x.id === 'a2'))),
  R('admins-out', 'super admin keeps the billing ids on every account row (the Accounts tab needs them) but still no password, token or unsubscribe link', { table: 'admins', method: 'GET', filter: 'marker=eq.1', ...sup },
    r => r.status === 200 && r.obj.length === 2 && r.obj.every(x => !('password' in x) && !('invite_token' in x) && !('unsub_token' in x && x.id === 'a2')) && r.obj.find(x => x.id === 'a2').stripe_customer_id === 'cus2' && r.obj.find(x => x.id === 'a1').stripe_subscription_id === 'sub'),
  // ---- a manager reads other admins' rows cut to names and the owner's plan (added 2026-11-28) ----
  R('mgr-admins', 'manager: the owner row keeps only names and plan fields', { table: 'admins', method: 'GET', filter: 'select=id,name,email,plan,stripe_customer_id', ...mgr },
    r => { if (r.status !== 200) return false; const o = r.obj.find(x => x.id === 'a1'); return !!o && o.plan === 'starter' && o.extra_seats === 2 && o.name === 'N' && Object.keys(o).every(k => ['id', 'name', 'first_name', 'last_name', 'role', 'status', 'parent_admin_id', 'plan', 'extra_seats', 'scheduling_addon', 'scheduling_trial_ends_at', 'created_at'].includes(k)); }),
  R('mgr-admins', 'manager: their own row keeps its email (still no password or token)', { table: 'admins', method: 'GET', filter: 'select=id,name,email,plan,stripe_customer_id', ...mgr },
    r => { const m = r.status === 200 && r.obj.find(x => x.id === 'a2'); return !!m && m.email === 'm@x.ca' && !('password' in m) && !('invite_token' in m); }),
  R('mgr-admins', 'co-admin still gets the owner email', { table: 'admins', method: 'GET', filter: 'marker=eq.1', sessionToken: 'tokCoAdmin' },
    r => r.status === 200 && r.obj.find(x => x.id === 'a1')?.email === 'o@x.ca'),
  R('mgr-admins', 'owner still gets the team emails', { table: 'admins', method: 'GET', filter: 'marker=eq.1', ...own },
    r => r.status === 200 && r.obj.find(x => x.id === 'a2')?.email === 'm@x.ca' && r.obj.find(x => x.id === 'a1')?.last_login === 'L'),
  R('mgr-admins', 'a raw ; in the filter is refused before any upstream call (anon)', { table: 'admins', method: 'GET', filter: 'email=eq.o@x.ca;select=email:password' }, r => r.status === 400 && r.calls.length === 0),
  R('mgr-admins', 'a raw ; in the filter is refused (manager, alias select)', { table: 'admins', method: 'GET', filter: 'id=eq.a1;select=id,name:email', ...mgr }, r => r.status === 400 && !r.calls.some(c => c.startsWith('GET /rest/v1/admins?'))),
  R('mgr-admins', 'a raw ; in the filter is refused (owner, any table)', { table: 'punches', method: 'GET', filter: 'punch_date=gte.2026-11-01;limit=5', ...own }, r => r.status === 400),
  R('mgr-admins', 'manager may not filter admins on a hidden column', { table: 'admins', method: 'GET', filter: 'id=eq.a1&email=like.a*', ...mgr }, r => r.status === 403 && !r.calls.some(c => c.startsWith('GET /rest/v1/admins?') && c.includes('email=like'))),
  R('mgr-admins', 'manager may not filter admins with an encoded hidden column name', { table: 'admins', method: 'GET', filter: 'id=eq.a1&%65mail=like.a*', ...mgr }, r => r.status === 403),
  R('mgr-admins', 'manager may not sort admins on a hidden column', { table: 'admins', method: 'GET', filter: 'order=email.asc', ...mgr }, r => r.status === 403),
  R('mgr-admins', 'manager may not use or= on admins', { table: 'admins', method: 'GET', filter: 'or=(email.like.a*,id.eq.a1)', ...mgr }, r => r.status === 403),
  R('mgr-admins', 'manager still reads the owner plan the way the page asks', { table: 'admins', method: 'GET', filter: 'id=eq.a1&select=id,name,email,plan,extra_seats,scheduling_addon,scheduling_trial_ends_at,created_at', ...mgr }, r => r.status === 200),
  R('mgr-admins', 'manager reads no invitations', { table: 'invitations', method: 'GET', filter: 'status=eq.pending', ...mgr }, r => r.status === 200 && r.calls.some(c => c.startsWith('GET /rest/v1/invitations?') && /id=eq\.00000000-0000-0000-0000-000000000000/.test(c))),
  R('mgr-admins', 'manager reads no join requests', { table: 'join_requests', method: 'GET', filter: 'status=eq.pending', ...mgr }, r => r.status === 200 && r.calls.some(c => c.startsWith('GET /rest/v1/join_requests?') && /id=eq\.00000000-0000-0000-0000-000000000000/.test(c))),
  R('mgr-admins', 'owner invitations are not narrowed', { table: 'invitations', method: 'GET', filter: 'status=eq.pending', ...own }, r => r.status === 200 && !r.calls.some(c => c.startsWith('GET /rest/v1/invitations?') && /id=eq\.00000000/.test(c))),
  R('mgr-admins', 'owner may still filter admins by email', { table: 'admins', method: 'GET', filter: 'email=eq.m@x.ca&status=neq.suspended', ...own }, r => r.status === 200),
  // ---- the pre-login admin lookup ----
  R('preauth', 'anon: by e-mail only says the address exists', { table: 'admins', method: 'GET', filter: 'email=eq.o@x.ca&select=stripe_customer_id' }, r => r.status === 200 && r.obj.every(x => Object.keys(x).join() === 'email')),
  R('preauth', 'anon: by id gives only the sign-in columns', { table: 'admins', method: 'GET', filter: 'id=eq.a1&select=id,name,email,role,plan,status,parent_admin_id,extra_seats,stripe_customer_id,stripe_subscription_id,scheduling_addon' },
    r => r.status === 200 && r.obj.every(x => Object.keys(x).every(k => ['id', 'name', 'email', 'role', 'plan', 'status', 'parent_admin_id', 'extra_seats', 'scheduling_addon', 'scheduling_trial_ends_at'].includes(k)))),
  R('preauth', 'anon: a compound lookup is still refused', { table: 'admins', method: 'GET', filter: 'email=eq.o@x.ca&role=eq.admin' }, r => r.status === 401),
  R('preauth', 'anon: a bulk read is still refused', { table: 'admins', method: 'GET', filter: 'status=eq.active' }, r => r.status === 401),
  // ---- AI connector actions (added 2026-11-12). The old code answers "Unknown action" to all of these. What they do
  // with a real account, a real signed request and a database that remembers is proven in tools/mcp-connector-test.mjs;
  // here only that nothing is written or read for a caller who should be turned away. ----
  R('mcp', 'consent info: no request', { action: 'mcp_consent_info', body: {}, ...own }, r => r.status === 400 && r.obj.code === 'request_invalid' && !r.calls.some(c => /mcp_|companies|sites/.test(c))),
  R('mcp', 'consent: a made-up request', { action: 'mcp_consent', body: { request: 'eyJjIjoiY2xhdWRlIn0.AAAA', decision: 'allow' }, ...own }, r => r.status === 400 && !r.calls.some(c => /mcp_/.test(c))),
  R('mcp', 'consent: cancel with a made-up request sends nobody anywhere', { action: 'mcp_consent', body: { request: 'x.y', decision: 'deny' } }, r => r.status === 400 && !('redirect' in r.obj)),
  R('mcp', 'list connections: no session', { action: 'mcp_list_grants' }, r => r.status === 401 && !r.calls.some(c => /mcp_/.test(c))),
  R('mcp', 'list connections: expired session', { action: 'mcp_list_grants', sessionToken: 'tokExpired' }, r => r.status === 401 && !r.calls.some(c => /mcp_/.test(c))),
  R('mcp', 'disconnect: no session', { action: 'mcp_revoke_grant', body: { grant_id: '77777777-7777-4777-8777-777777777771' } }, r => r.status === 401 && !r.calls.some(c => /^(PATCH|DELETE) /.test(c))),
  R('mcp', 'owner switch: no session', { action: 'set_ai_apps', body: { enabled: true } }, r => r.status === 401 && !r.calls.some(c => /^PATCH /.test(c))),
  R('mcp', 'owner switch: a caller whose id is not a real account id is turned away before any write', { action: 'set_ai_apps', body: { enabled: true }, ...mgr }, r => r.status === 401 && !r.calls.some(c => /^PATCH /.test(c))),
  R('mcp', 'the connector tables are not reachable through the table path', { table: 'mcp_tokens', method: 'GET', filter: '', ...own }, r => r.status === 403 && r.calls.every(c => !/mcp_tokens/.test(c))),
  R('mcp', 'the owner switch is not a field an owner may write through the table path', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1', body: { ai_apps_enabled: true }, ...own }, r => r.status === 403 && !r.calls.some(c => /^PATCH /.test(c))),
  // ---- calendar links: an admin sees whether ONE employee of their own account has a link, and can cancel it ----
  R('calfeed', 'status: no session', { action: 'calendar_feed_status', body: { employee_id: E_OWN } }, r => r.status === 401 && r.calls.length === 0),
  R('calfeed', 'status: expired session', { action: 'calendar_feed_status', body: { employee_id: E_OWN }, sessionToken: 'tokExpired' }, r => r.status === 401 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'status: a kiosk is not an admin', { action: 'calendar_feed_status', body: { employee_id: E_OWN }, kioskSiteId: 's1' }, r => r.status === 401 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'status: owner, own employee with a link', { action: 'calendar_feed_status', body: { employee_id: E_OWN }, ...own },
    r => r.status === 200 && r.obj.ok === true && r.obj.active === true && r.obj.created_at === '2026-11-10T12:00:00Z' && r.obj.last_read_at === '2026-11-13T08:00:00Z'
      && Object.keys(r.obj).sort().join() === 'active,created_at,last_read_at,ok' && !r.body.includes('ffff')
      && r.calls.filter(c => /calendar_feeds/.test(c)).length === 1 && r.calls.some(c => c.startsWith(`GET /rest/v1/calendar_feeds?employee_id=eq.${E_OWN}&select=created_at,last_read_at&limit=1`))),
  R('calfeed', 'status: owner, own employee without a link', { action: 'calendar_feed_status', body: { employee_id: E_NOMAIL }, ...own }, r => r.status === 200 && r.obj.active === false && r.obj.created_at === null && r.obj.last_read_at === null),
  R('calfeed', 'status: owner, an employee of another account', { action: 'calendar_feed_status', body: { employee_id: E_OTHER }, ...own }, r => r.status === 404 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'status: another account asks about this account\'s employee', { action: 'calendar_feed_status', body: { employee_id: E_OWN }, ...other }, r => r.status === 404 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'status: the super admin is not let into a customer\'s account', { action: 'calendar_feed_status', body: { employee_id: E_OWN }, ...sup }, r => r.status === 404 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'status: manager, employee at one of their sites', { action: 'calendar_feed_status', body: { employee_id: E_OWN }, ...mgr }, r => r.status === 200 && r.obj.active === true),
  R('calfeed', 'status: manager, employee at a site that is not theirs', { action: 'calendar_feed_status', body: { employee_id: E_S2 }, ...mgr }, r => r.status === 404 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'status: an employee that does not exist answers like one of another account', { action: 'calendar_feed_status', body: { employee_id: E_GHOST }, ...own }, r => r.status === 404 && r.body === JSON.stringify({ error: 'Not found' }) && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'status: no employee id', { action: 'calendar_feed_status', body: {}, ...own }, r => r.status === 400 && !r.calls.some(c => /employees|calendar_feeds/.test(c))),
  R('calfeed', 'status: an id carrying extra filter text', { action: 'calendar_feed_status', body: { employee_id: E_OWN + '&select=*' }, ...own }, r => r.status === 400 && !r.calls.some(c => /employees|calendar_feeds/.test(c))),
  R('calfeed', 'status: an id that is a list', { action: 'calendar_feed_status', body: { employee_id: [E_OWN, E_OTHER] }, ...own }, r => r.status === 400 && !r.calls.some(c => /employees|calendar_feeds/.test(c))),
  R('calfeed', 'status: a filter in the id position', { action: 'calendar_feed_status', body: { employee_id: 'not.is.null' }, ...own }, r => r.status === 400 && !r.calls.some(c => /employees|calendar_feeds/.test(c))),
  R('calfeed', 'cancel: no session', { action: 'calendar_feed_cancel', body: { employee_id: E_OWN } }, r => r.status === 401 && r.calls.length === 0),
  R('calfeed', 'cancel: a kiosk is not an admin', { action: 'calendar_feed_cancel', body: { employee_id: E_OWN }, kioskSiteId: 's1' }, r => r.status === 401 && !r.calls.some(c => /^DELETE /.test(c))),
  R('calfeed', 'cancel: owner, own employee', { action: 'calendar_feed_cancel', body: { employee_id: E_OWN }, ...own },
    r => r.status === 200 && r.obj.ok === true && r.obj.cancelled === true && !r.body.includes('ffff')
      && r.calls.filter(c => /^DELETE /.test(c)).length === 1 && r.calls.some(c => c.startsWith(`DELETE /rest/v1/calendar_feeds?employee_id=eq.${E_OWN}&select=employee_id`))
      && r.audit.length === 1),
  R('calfeed', 'cancel: owner, own employee without a link', { action: 'calendar_feed_cancel', body: { employee_id: E_NOMAIL }, ...own }, r => r.status === 200 && r.obj.cancelled === false && r.audit.length === 0),
  R('calfeed', 'cancel: an employee of another account', { action: 'calendar_feed_cancel', body: { employee_id: E_OTHER }, ...own }, r => r.status === 404 && !r.calls.some(c => /^DELETE /.test(c)) && r.audit.length === 0),
  R('calfeed', 'cancel: another account cancels this account\'s link', { action: 'calendar_feed_cancel', body: { employee_id: E_OWN }, ...other }, r => r.status === 404 && !r.calls.some(c => /^DELETE /.test(c))),
  R('calfeed', 'cancel: the super admin is not let into a customer\'s account', { action: 'calendar_feed_cancel', body: { employee_id: E_OWN }, ...sup }, r => r.status === 404 && !r.calls.some(c => /^DELETE /.test(c))),
  R('calfeed', 'cancel: manager, employee at one of their sites', { action: 'calendar_feed_cancel', body: { employee_id: E_OWN }, ...mgr }, r => r.status === 200 && r.obj.cancelled === true),
  R('calfeed', 'cancel: manager, employee at a site that is not theirs', { action: 'calendar_feed_cancel', body: { employee_id: E_S2 }, ...mgr }, r => r.status === 404 && !r.calls.some(c => /^DELETE /.test(c))),
  R('calfeed', 'cancel: no employee id deletes nothing', { action: 'calendar_feed_cancel', body: {}, ...own }, r => r.status === 400 && !r.calls.some(c => /^DELETE /.test(c))),
  R('calfeed', 'cancel: an id carrying extra filter text deletes nothing', { action: 'calendar_feed_cancel', body: { employee_id: E_OWN + ',employee_id=not.is.null' }, ...own }, r => r.status === 400 && !r.calls.some(c => /^DELETE /.test(c))),
  R('calfeed', 'there is no action to create a link for someone', { action: 'calendar_feed_create', body: { employee_id: E_OWN }, ...own }, r => r.status === 400 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'the table is not reachable through the table path (read)', { table: 'calendar_feeds', method: 'GET', filter: '', ...own }, r => r.status === 403 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'the table is not reachable through the table path (write)', { table: 'calendar_feeds', method: 'POST', body: { employee_id: E_OWN, token_hash: 'a'.repeat(64) }, ...own }, r => r.status === 403 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'the table is not reachable through the table path (delete)', { table: 'calendar_feeds', method: 'DELETE', filter: 'employee_id=not.is.null', ...own }, r => r.status === 403 && !r.calls.some(c => /calendar_feeds/.test(c))),
  R('calfeed', 'the table is not reachable from a kiosk', { table: 'calendar_feeds', method: 'GET', filter: '', kioskSiteId: 's1' }, r => r.status !== 200 && !r.calls.some(c => /calendar_feeds/.test(c))),
  // ---- admin Apple Watch (added 2026-11-28). The old code answers "Unknown action" / table rules to all of these: run with
  // `watch` as the group allowed to differ. A watch token reaches four actions and nothing else. ----
  ...[['GET', 'punches', ''], ['POST', 'punches', ''], ['PATCH', 'punches', 'id=eq.p00001'], ['DELETE', 'punches', 'id=eq.p00001'],
    ['GET', 'employees', 'select=id,name,pin,email'], ['GET', 'admins', 'id=eq.a1'], ['GET', 'admin_sessions', ''], ['GET', 'audit_log', ''],
    ['GET', 'admin_watch_sessions', ''], ['POST', 'admin_punch_follows', ''], ['GET', 'announcements', '']].map(([m, tb, f]) =>
    R('watch', `watch token on the table path is refused: ${m} ${tb}`, { table: tb, method: m, filter: f, body: m === 'GET' || m === 'DELETE' ? undefined : { emp_id: 'e1', type: 'IN', admin_id: 'a1', employee_id: E_OWN }, watchToken: W('a') },
      r => r.status === 403 && r.obj?.ok === false && r.obj?.error === 'Forbidden' && r.calls.length === 0 && r.audit.length === 0)),
  ...['send_email', 'notify_request', 'send_period_summary', 'watch_issue', 'watch_status', 'watch_signout_all', 'follows_get', 'follows_set', 'kiosk_bootstrap', 'kiosk_verify_pin',
    'mcp_list_grants', 'set_ai_apps', 'calendar_feed_cancel', 'start_scheduling_trial', 'demote_manager', 'request_reset_code', 'portal_request_reset',
    'referral_info', 'survey_notify', 'no_such_action'].map(a =>
    R('watch', `watch token with a non-watch action is refused: ${a}`, { action: a, body: { employee_id: E_OWN, on: true, email: 'x@y.z' }, watchToken: W('a') },
      r => r.status === 403 && r.obj?.error === 'Forbidden' && r.calls.length === 0 && r.audit.length === 0)),
  R('watch', 'watch token + session token is refused', { action: 'watch_whos_in', watchToken: W('a'), sessionToken: 'tokOwner' }, r => r.status === 403 && r.calls.length === 0),
  R('watch', 'watch token + a malformed session token is still refused', { action: 'watch_whos_in', watchToken: W('a'), sessionToken: 'not a token' }, r => r.status === 403 && r.calls.length === 0),
  R('watch', 'watch token + kiosk id is refused', { action: 'watch_whos_in', watchToken: W('a'), kioskSiteId: 's1' }, r => r.status === 403 && r.calls.length === 0),
  R('watch', 'watch token + PIN proof is refused', { action: 'watch_whos_in', watchToken: W('a'), pinToken: 'x.y' }, r => r.status === 403 && r.calls.length === 0),
  R('watch', 'watch token with a table AND a watch action: the table is ignored', { action: 'watch_whos_in', table: 'punches', method: 'DELETE', filter: 'id=not.is.null', watchToken: W('a') },
    r => r.status === 200 && !r.calls.some(c => /^(DELETE|PATCH) /.test(c) || c.includes('/rest/v1/punches'))),
  R('watch', 'a watch token that is not a string', { action: 'watch_whos_in', watchToken: { $ne: 1 } }, r => r.status === 401 && r.calls.length === 0),
  R('watch', 'a short watch token', { action: 'watch_whos_in', watchToken: 'abc' }, r => r.status === 401 && r.obj?.error === 'Unauthorized' && r.calls.length === 0),
  R('watch', 'an upper-case watch token is not the same token', { action: 'watch_whos_in', watchToken: W('A') }, r => r.status === 401 && r.calls.length === 0),
  R('watch', 'a watch token carrying filter text', { action: 'watch_whos_in', watchToken: W('a').slice(0, 60) + '&or=' }, r => r.status === 401 && r.calls.length === 0),
  R('watch', 'an unknown watch token', { action: 'watch_whos_in', watchToken: W('9') }, r => r.status === 401 && !r.calls.some(c => /whos_in|punches/.test(c))),
  R('watch', 'an expired watch token', { action: 'watch_whos_in', watchToken: W('d') }, r => r.status === 401 && !r.calls.some(c => /whos_in/.test(c))),
  R('watch', 'a Free account\'s watch is refused (401, the watch forgets its token)', { action: 'watch_whos_in', watchToken: W('c') }, r => r.status === 401 && !r.calls.some(c => /whos_in/.test(c))),
  R('watch', 'the super admin has no watch', { action: 'watch_whos_in', watchToken: W('e') }, r => r.status === 401 && !r.calls.some(c => /whos_in/.test(c))),
  R('watch', 'a suspended admin\'s watch dies at once', { action: 'watch_requests', watchToken: W('1') }, r => r.status === 401 && !r.calls.some(c => /missed_punch|time_off/.test(c))),
  R('watch', 'owner: who is in, sites by name, people by time, only these fields', { action: 'watch_whos_in', watchToken: W('a') }, r => {
    if (r.status !== 200 || r.obj?.ok !== true || !Array.isArray(r.obj.sites)) return false;
    const call = r.calls.find(c => c.startsWith('POST /rest/v1/rpc/admin_watch_whos_in')); if (!call) return false;
    const b = JSON.parse(call.slice(call.indexOf(' {') + 1));
    return b.p_site_ids === null && JSON.stringify(b.p_company_ids) === '["c1"]' && r.obj.sites.map(s => s.site_name).join() === 'Alpha,Zeta'
      && r.obj.sites[0].people.map(p => p.name).join() === 'C,A' && Object.keys(r.obj.sites[0].people[0]).sort().join() === 'employee_id,name,since'
      && Object.keys(r.obj.sites[0]).sort().join() === 'people,site_id,site_name' && typeof r.obj.as_of === 'string';
  }),
  R('watch', 'manager: who is in, their sites only', { action: 'watch_whos_in', watchToken: W('b') }, r => {
    const call = r.calls.find(c => c.startsWith('POST /rest/v1/rpc/admin_watch_whos_in'));
    return r.status === 200 && !!call && JSON.stringify(JSON.parse(call.slice(call.indexOf(' {') + 1)).p_site_ids) === '["s1"]';
  }),
  R('watch', 'owner: pending requests, account-wide', { action: 'watch_requests', watchToken: W('a') },
    r => r.status === 200 && r.obj?.ok === true && Array.isArray(r.obj.missed) && Array.isArray(r.obj.time_off)
      && r.calls.some(c => c.startsWith('GET /rest/v1/missed_punch_requests?status=eq.pending&company_id=in.(c1)&select=') && c.includes('limit=50') && !c.includes('site_id=in'))),
  R('watch', 'manager: pending requests at their sites only', { action: 'watch_requests', watchToken: W('b') },
    r => r.status === 200 && r.calls.some(c => c.startsWith('GET /rest/v1/missed_punch_requests?') && c.includes('site_id=in.(s1)'))
      && r.calls.some(c => c.startsWith('GET /rest/v1/time_off?') && c.includes('or=(site_id.in.(s1),site_id.is.null)'))),
  R('watch', 'decide: an unknown kind', { action: 'watch_decide', body: { kind: 'punches', id: MPR_OK, decision: 'approved' }, watchToken: W('a') }, r => r.status === 400 && !r.calls.some(c => /^PATCH /.test(c))),
  R('watch', 'decide: an id carrying filter text', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_OK + '&status=neq.x', decision: 'denied' }, watchToken: W('a') }, r => r.status === 400 && !r.calls.some(c => /^PATCH /.test(c))),
  R('watch', 'decide: an unknown decision', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_OK, decision: 'cancelled' }, watchToken: W('a') }, r => r.status === 400),
  R('watch', 'decide: another account\'s request answers not_found', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_OTHER, decision: 'denied' }, watchToken: W('a') },
    r => r.status === 200 && r.obj?.result === 'not_found' && !r.calls.some(c => /^PATCH |rpc\/admin_watch_approve/.test(c))),
  R('watch', 'decide: manager, a request at a site that is not theirs answers not_found', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_S2, decision: 'denied' }, watchToken: W('b') },
    r => r.status === 200 && r.obj?.result === 'not_found' && !r.calls.some(c => /^PATCH /.test(c))),
  R('watch', 'decide: manager denies a request at their site, reviewed_by is the manager', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_OK, decision: 'denied' }, watchToken: W('b') },
    r => { const c = r.calls.find(x => x.startsWith(`PATCH /rest/v1/missed_punch_requests?id=eq.${MPR_OK}&status=eq.pending&company_id=in.(c1)`)); return r.status === 200 && r.obj?.result === 'done' && !!c && JSON.parse(c.slice(c.indexOf(' {') + 1)).reviewed_by === 'a2' && r.fn.some(f => /notify-missed-punch/.test(f.url)); }),
  R('watch', 'decide: reviewed_by and status in the body are ignored', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_OK, decision: 'denied', reviewed_by: 'b1', status: 'approved', punch_id: 'pOwn' }, watchToken: W('a') },
    r => { const c = r.calls.find(x => x.startsWith('PATCH /rest/v1/missed_punch_requests')); if (!c) return false; const b = JSON.parse(c.slice(c.indexOf(' {') + 1)); return b.reviewed_by === 'a1' && b.status === 'denied' && !('punch_id' in b); }),
  R('watch', 'decide: an already decided request', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_APPR, decision: 'approved' }, watchToken: W('a') },
    r => r.status === 200 && r.obj?.result === 'already_decided' && !r.calls.some(c => /^PATCH |rpc\/admin_watch_approve/.test(c))),
  R('watch', 'approve: a clean missed punch is written atomically in the company time zone', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_W_IN, decision: 'approved' }, watchToken: W('a') },
    r => { const c = r.calls.find(x => x.startsWith('POST /rest/v1/rpc/admin_watch_approve_missed')); if (!c) return false; const b = JSON.parse(c.slice(c.indexOf(' {') + 1));
      return r.obj?.result === 'done' && b.p_admin === 'a1' && b.p_punched_at === '2026-11-20T14:00:00.000Z' && b.p_prev_id === null && b.p_next_id === null && b.p_site_ids === null
        && !r.calls.some(x => /^(POST|PATCH) \/rest\/v1\/(punches|missed_punch_requests)/.test(x)) && r.fn.some(f => /notify-missed-punch/.test(f.url)); }),
  R('watch', 'approve: someone already IN gets needs_phone and nothing is written', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_W_IN2, decision: 'approved' }, watchToken: W('a') },
    r => r.status === 200 && r.obj?.result === 'needs_phone' && !r.calls.some(c => /^(PATCH|POST) \/rest\/v1\/(punches|missed_punch|rpc\/admin_watch_approve)/.test(c)) && r.fn.length === 0),
  R('watch', 'approve: an OUT with no IN before it gets needs_phone', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_W_OUT, decision: 'approved' }, watchToken: W('a') },
    r => r.obj?.result === 'needs_phone' && !r.calls.some(c => /rpc\/admin_watch_approve/.test(c))),
  R('watch', 'time off: owner approves, reviewed_by from the token', { action: 'watch_decide', body: { kind: 'time_off', id: TO_OK, decision: 'approved', reviewed_by: 'b1' }, watchToken: W('a') },
    r => { const c = r.calls.find(x => x.startsWith(`PATCH /rest/v1/time_off?id=eq.${TO_OK}&status=eq.pending`)); return r.obj?.result === 'done' && !!c && JSON.parse(c.slice(c.indexOf(' {') + 1)).reviewed_by === 'a1' && r.fn.some(f => /notify-time-off/.test(f.url)); }),
  R('watch', 'time off: manager, no site and the employee is at another site: not_found', { action: 'watch_decide', body: { kind: 'time_off', id: TO_W_S2, decision: 'denied' }, watchToken: W('b') },
    r => r.obj?.result === 'not_found' && !r.calls.some(c => /^PATCH /.test(c))),
  R('watch', 'time off: manager, no site and the employee is at their site: done', { action: 'watch_decide', body: { kind: 'time_off', id: TO_W_S1, decision: 'denied' }, watchToken: W('b') },
    r => r.obj?.result === 'done' && r.calls.some(c => c.startsWith(`PATCH /rest/v1/time_off?id=eq.${TO_W_S1}`))),
  R('watch', 'decide: over 30 decisions in 10 minutes', { action: 'watch_decide', body: { kind: 'time_off', id: TO_OK, decision: 'approved' }, watchToken: W('2') },
    r => r.status === 429 && r.obj?.error === 'rate_limited' && !r.calls.some(c => /^PATCH /.test(c)) && r.audit.some(a => a.startsWith('POST /rest/v1/audit_log'))),
  R('watch', 'watch signs itself out', { action: 'watch_signout', watchToken: W('a') },
    r => { const c = r.calls.find(x => x.startsWith('POST /rest/v1/rpc/admin_watch_signout')); return r.status === 200 && r.obj?.ok === true && !!c && JSON.parse(c.slice(c.indexOf(' {') + 1)).p_watch_token === W('a') && JSON.parse(c.slice(c.indexOf(' {') + 1)).p_phone_session === null; }),
  R('watch', 'an unknown watch cannot sign out anything', { action: 'watch_signout', watchToken: W('9') }, r => r.status === 401 && !r.calls.some(c => /admin_watch_signout/.test(c))),
  // phone side
  R('watch', 'phone: a phone session cannot call a watch-only action', { action: 'watch_whos_in', ...own }, r => r.status === 403 && r.calls.length === 0),
  R('watch', 'phone: no session', { action: 'watch_issue' }, r => r.status === 401 && !r.calls.some(c => /admin_issue_watch_session/.test(c))),
  R('watch', 'phone: a kiosk is not an admin', { action: 'watch_issue', kioskSiteId: 's1' }, r => r.status === 401 && !r.calls.some(c => /admin_issue_watch_session/.test(c))),
  R('watch', 'phone: owner hands a session to the watch (token shown once, not logged)', { action: 'watch_issue', body: { label: 'Apple Watch' }, ...own },
    r => { const c = r.calls.find(x => x.startsWith('POST /rest/v1/rpc/admin_issue_watch_session')); return r.status === 200 && r.obj?.ok === true && r.obj.token === 'f'.repeat(64) && !!r.obj.expires_at
      && !!c && JSON.parse(c.slice(c.indexOf(' {') + 1)).p_session === 'tokOwner' && !r.audit.some(a => a.includes('ffff')); }),
  R('watch', 'phone: manager may connect a watch', { action: 'watch_issue', ...mgr }, r => r.status === 200 && r.obj?.ok === true),
  R('watch', 'phone: a Free account may not (402 plan)', { action: 'watch_issue', ...other }, r => r.status === 402 && r.obj?.error === 'plan' && !r.calls.some(c => /admin_issue_watch_session/.test(c))),
  R('watch', 'phone: the super admin may not', { action: 'watch_issue', ...sup }, r => r.status === 403 && !r.calls.some(c => /admin_issue_watch_session/.test(c))),
  R('watch', 'phone: over 10 hand-overs an hour (429)', { action: 'watch_issue', sessionToken: 'tokMgrNoSites' }, r => r.status === 429 && r.obj?.error === 'rate_limited' && !('token' in (r.obj || {}))),
  R('watch', 'phone: watch status', { action: 'watch_status', ...own }, r => r.status === 200 && r.obj?.connected === true && r.obj.label === 'Apple Watch' && Object.keys(r.obj).sort().join() === 'connected,created_at,label,last_used_at,ok,this_phone' && r.obj.this_phone === true),
  // One watch per admin (2026-12-11). The app's "Sign out the watch" calls watch_signout_all: every watch of the
  // signed-in admin, and only theirs. The phone's watch_signout (logout, kiosk) stays scoped to its own session.
  R('watch', 'one-watch: logout/kiosk sign-out stays scoped to this phone session', { action: 'watch_signout', ...own },
    r => { const c = r.calls.find(x => x.startsWith('POST /rest/v1/rpc/admin_watch_signout')); return r.status === 200 && !!c && JSON.parse(c.slice(c.indexOf(' {') + 1)).p_phone_session === 'tokOwner' && JSON.parse(c.slice(c.indexOf(' {') + 1)).p_watch_token === null && !r.calls.some(x => /DELETE \/rest\/v1\/admin_watch_sessions/.test(x)); }),
  R('watch', 'one-watch: an admin id in the body never reaches another admin\'s watch', { action: 'watch_signout_all', body: { admin_id: 'b1', adminId: 'b1', sessionId: 'b1' }, sessionId: 'b1', ...own },
    r => r.status === 200 && r.calls.some(c => c.startsWith('DELETE /rest/v1/admin_watch_sessions?admin_id=eq.a1&')) && !r.calls.some(c => c.includes('b1'))),
  R('watch', 'one-watch: admin B signing out never touches admin A', { action: 'watch_signout_all', sessionId: 'a1', body: { admin_id: 'a1' }, ...other },
    r => r.status === 200 && r.calls.some(c => c.startsWith('DELETE /rest/v1/admin_watch_sessions?admin_id=eq.b1&')) && !r.calls.some(c => /admin_id=eq\.a1|a1&|\(a1/.test(c))),
  R('watch', 'one-watch: a manager signs out only their own watch, not the owner\'s', { action: 'watch_signout_all', body: { admin_id: 'a1' }, ...mgr },
    r => r.status === 200 && r.calls.some(c => c.startsWith('DELETE /rest/v1/admin_watch_sessions?admin_id=eq.a2&')) && !r.calls.some(c => c.includes('admin_id=eq.a1'))),
  R('watch', 'one-watch: no session, nothing is signed out', { action: 'watch_signout_all', body: { admin_id: 'a1' } }, r => r.status === 401 && !r.calls.some(c => /admin_watch_sessions|admin_watch_signout/.test(c))),
  R('watch', 'one-watch: an expired session signs nothing out', { action: 'watch_signout_all', sessionToken: 'tokExpired' }, r => r.status === 401 && !r.calls.some(c => /admin_watch_sessions|admin_watch_signout/.test(c))),
  R('watch', 'one-watch: connecting asks the database to replace the watch for the session\'s own admin only (no admin id is sent)', { action: 'watch_issue', body: { admin_id: 'b1', label: 'Apple Watch' }, ...own },
    r => { const c = r.calls.find(x => x.startsWith('POST /rest/v1/rpc/admin_issue_watch_session')); if (!c) return false; const a = JSON.parse(c.slice(c.indexOf(' {') + 1)); return r.status === 200 && Object.keys(a).sort().join() === 'p_label,p_session' && a.p_session === 'tokOwner'; }),
  R('watch', 'phone: follows, Growth and up', { action: 'follows_get', ...own }, r => r.status === 200 && r.obj?.allowed === true && r.obj.max === 25 && JSON.stringify(r.obj.employee_ids) === JSON.stringify([E_OWN])),
  R('watch', 'phone: follows on Starter are refused (402 plan)', { action: 'follows_get', sessionToken: 'tokWS' }, r => r.status === 402 && r.obj?.error === 'plan' && !r.calls.some(c => /admin_punch_follows/.test(c))),
  R('watch', 'phone: a Starter account may not connect a watch (402 plan)', { action: 'watch_issue', sessionToken: 'tokWS' }, r => r.status === 402 && r.obj?.error === 'plan' && !r.calls.some(c => /admin_issue_watch_session/.test(c))),
  R('watch', 'phone: watch status on Starter (402 plan)', { action: 'watch_status', sessionToken: 'tokWS' }, r => r.status === 402 && !r.calls.some(c => /admin_watch_status/.test(c))),
  R('watch', 'phone: a Growth owner connects a watch', { action: 'watch_issue', sessionToken: 'tokGrowth' }, r => r.status === 200 && r.obj?.ok === true && r.obj.token === 'f'.repeat(64)),
  R('watch', 'phone: follows on Growth (allowed true)', { action: 'follows_get', sessionToken: 'tokGrowth' }, r => r.status === 200 && r.obj?.allowed === true && r.obj.max === 25),
  R('watch', 'a Starter watch is refused (401)', { action: 'watch_whos_in', watchToken: W('3') }, r => r.status === 401 && !r.calls.some(c => /whos_in/.test(c))),
  R('watch', 'a Starter watch cannot decide (401)', { action: 'watch_decide', body: { kind: 'time_off', id: TO_OK, decision: 'approved' }, watchToken: W('3') }, r => r.status === 401 && !r.calls.some(c => /^PATCH /.test(c))),
  R('watch', 'a Growth owner watch sees who is in', { action: 'watch_whos_in', watchToken: W('4') }, r => r.status === 200 && r.obj?.ok === true && r.calls.some(c => c.startsWith('POST /rest/v1/rpc/admin_watch_whos_in') && c.includes('"c5"'))),
  R('watch', 'phone: following on Starter is refused (402 plan)', { action: 'follows_set', body: { employee_id: E_OWN, on: true }, sessionToken: 'tokWS' }, r => r.status === 402 && r.obj?.error === 'plan' && !r.calls.some(c => /^POST \/rest\/v1\/admin_punch_follows/.test(c))),
  R('watch', 'phone: un-following always works', { action: 'follows_set', body: { employee_id: E_OWN, on: false }, sessionToken: 'tokWS' }, r => r.status === 200 && r.calls.some(c => c.startsWith(`DELETE /rest/v1/admin_punch_follows?admin_id=eq.wS&employee_id=eq.${E_OWN}`))),
  R('watch', 'phone: following another account\'s employee is refused', { action: 'follows_set', body: { employee_id: E_OTHER, on: true }, ...own }, r => r.status === 403 && !r.calls.some(c => /^POST \/rest\/v1\/admin_punch_follows/.test(c))),
  R('watch', 'phone: manager, an employee at a site that is not theirs', { action: 'follows_set', body: { employee_id: E_S2, on: true }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^POST \/rest\/v1\/admin_punch_follows/.test(c))),
  R('watch', 'phone: manager, an employee at their site', { action: 'follows_set', body: { employee_id: E_OWN, on: true }, ...mgr },
    r => { const c = r.calls.find(x => x.startsWith('POST /rest/v1/admin_punch_follows')); return r.status === 200 && !!c && JSON.parse(c.slice(c.indexOf(' {') + 1)).admin_id === 'a2'; }),
  R('watch', 'phone: admin_id in the body is ignored', { action: 'follows_set', body: { employee_id: E_NOMAIL, on: true, admin_id: 'b1' }, ...own },
    r => { const c = r.calls.find(x => x.startsWith('POST /rest/v1/admin_punch_follows')); return r.status === 200 && !!c && JSON.parse(c.slice(c.indexOf(' {') + 1)).admin_id === 'a1'; }),
  R('watch', 'phone: already following is a no-op', { action: 'follows_set', body: { employee_id: E_OWN, on: true }, ...own }, r => r.status === 200 && !r.calls.some(c => /^POST \/rest\/v1\/admin_punch_follows/.test(c))),
  R('watch', 'phone: the 26th follow is refused (409 limit)', { action: 'follows_set', body: { employee_id: E_OWN, on: true }, sessionToken: 'tokCoAdmin' }, r => r.status === 409 && r.obj?.error === 'limit' && !r.calls.some(c => /^POST \/rest\/v1\/admin_punch_follows/.test(c))),
  R('watch', 'phone: an employee id that is not an id', { action: 'follows_set', body: { employee_id: 'e1)&or=(admin_id.neq.x', on: true }, ...own }, r => r.status === 400 && !r.calls.some(c => /admin_punch_follows/.test(c))),
  R('watch', 'phone: on must be a boolean', { action: 'follows_set', body: { employee_id: E_OWN, on: 'yes' }, ...own }, r => r.status === 400),
  // ---- review fixes (2026-11-29) ----
  ...[['5', 'the token lookup'], ['6', 'the admin row'], ['7', 'the plan'], ['8', 'the companies']].map(([ch, what]) =>
    R('watch', `F5: ${what} cannot be read: 503, not 401 (the watch keeps its token)`, { action: 'watch_whos_in', watchToken: W(ch) },
      r => r.status === 503 && r.obj?.ok === false && !r.calls.some(c => /whos_in/.test(c)))),
  R('watch', 'F5: a lookup answered "no such token" is still 401', { action: 'watch_requests', watchToken: W('9') }, r => r.status === 401),
  R('watch', 'F5: phone, the plan cannot be read: 503', { action: 'watch_issue', sessionToken: 'tokWP' }, r => r.status === 503 && !r.calls.some(c => /admin_issue_watch_session/.test(c))),
  R('watch', 'F7: a manager\'s follow outside their sites is deleted and not listed', { action: 'follows_get', ...mgr },
    r => r.status === 200 && JSON.stringify(r.obj?.employee_ids) === '[]' && r.calls.some(c => c.startsWith(`DELETE /rest/v1/admin_punch_follows?admin_id=eq.a2&employee_id=in.(${E_S2})`))),
  R('watch', 'F7: a missed-punch denial is pinned to the request\'s site', { action: 'watch_decide', body: { kind: 'missed_punch', id: MPR_OK, decision: 'denied' }, watchToken: W('b') },
    r => r.obj?.result === 'done' && r.calls.some(c => c.startsWith(`PATCH /rest/v1/missed_punch_requests?id=eq.${MPR_OK}&status=eq.pending&company_id=in.(c1)&site_id=eq.s1 `))),
  R('watch', 'F7: a time-off decision without a site is pinned to "no site"', { action: 'watch_decide', body: { kind: 'time_off', id: TO_W_S1, decision: 'approved' }, watchToken: W('a') },
    r => r.obj?.result === 'done' && r.calls.some(c => c.startsWith(`PATCH /rest/v1/time_off?id=eq.${TO_W_S1}&status=eq.pending&company_id=in.(c1)&site_id=is.null `))),
  R('watch', 'F1: sign every watch of this admin out (owner)', { action: 'watch_signout_all', ...own },
    r => r.status === 200 && r.obj?.ok === true && r.calls.some(c => c.startsWith('DELETE /rest/v1/admin_watch_sessions?admin_id=eq.a1&select=admin_id'))
      && r.audit.some(a => a.startsWith('POST /rest/v1/audit_log'))),
  R('watch', 'F1: signing every watch out works on a Free account too', { action: 'watch_signout_all', ...other }, r => r.status === 200 && r.calls.some(c => c.startsWith('DELETE /rest/v1/admin_watch_sessions?admin_id=eq.b1&'))),
  R('watch', 'F1: ...and on Starter', { action: 'watch_signout_all', sessionToken: 'tokWS' }, r => r.status === 200 && r.calls.some(c => c.startsWith('DELETE /rest/v1/admin_watch_sessions?admin_id=eq.wS&'))),
  R('watch', 'F1: an admin id in the body is ignored', { action: 'watch_signout_all', body: { admin_id: 'b1' }, ...own }, r => r.status === 200 && !r.calls.some(c => c.includes('admin_id=eq.b1'))),
  R('watch', 'F1: no session', { action: 'watch_signout_all' }, r => r.status === 401 && !r.calls.some(c => /admin_watch_sessions/.test(c))),
  R('watch', 'the watch tables are not reachable through the table path (owner)', { table: 'admin_watch_sessions', method: 'GET', filter: '', ...own }, r => r.status === 403 && !r.calls.some(c => /admin_watch_sessions/.test(c))),
  R('watch', 'the follows table is not reachable through the table path (owner)', { table: 'admin_punch_follows', method: 'POST', body: { admin_id: 'a1', employee_id: E_OWN }, ...own }, r => r.status === 403 && !r.calls.some(c => /admin_punch_follows/.test(c))),
  R('watch', 'the watch tables are not reachable through the table path (super admin)', { table: 'admin_watch_sessions', method: 'GET', filter: '', ...sup }, r => r.status === 403),
  // ---- hidden columns (audit E-03, 2026-12-20): nobody filters, sorts or upserts on a column the response hides ----
  ...(() => {
    const co = { sessionToken: 'tokCoAdmin' };
    const HID = /password|invite_token|invite_expires|invite_used|invite_site_ids|onboarding_emails|unsub_token|stripe_customer_id|stripe_subscription_id|secret_hash|pass%77ord/i;
    const refused = r => r.status === 403 && !r.calls.some(c => HID.test(c));
    const H = (name, payload, expect = refused) => R('hidden-cols', name, payload, expect);
    return [
      H('co-admin: owner\'s hash by prefix', { table: 'admins', method: 'GET', filter: 'id=eq.a1&password=like.$2a*', ...co }),
      H('co-admin: encoded column name', { table: 'admins', method: 'GET', filter: 'id=eq.a1&pass%77ord=like.$2a*', ...co }),
      H('co-admin: double-encoded column name', { table: 'admins', method: 'GET', filter: 'id=eq.a1&pass%2577ord=like.$2a*', ...co }),
      H('co-admin: quoted column name', { table: 'admins', method: 'GET', filter: 'id=eq.a1&%22password%22=like.$2a*', ...co }),
      H('co-admin: cast', { table: 'admins', method: 'GET', filter: 'id=eq.a1&password::text=like.$2a*', ...co }),
      H('co-admin: json path', { table: 'admins', method: 'GET', filter: 'id=eq.a1&invite_site_ids->>0=eq.s1', ...co }),
      H('co-admin: inside or=()', { table: 'admins', method: 'GET', filter: 'or=(password.like.$2a*,id.eq.zz)', ...co }),
      H('co-admin: inside not.or=()', { table: 'admins', method: 'GET', filter: 'id=eq.a1&not.or=(invite_token.is.null)', ...co }),
      H('co-admin: inside a nested and()', { table: 'admins', method: 'GET', filter: 'or=(id.eq.zz,and(id.eq.a1,unsub_token.like.a*))', ...co }),
      H('co-admin: encoded or tree', { table: 'admins', method: 'GET', filter: 'or=(passwor%64.like.$2a*)', ...co }),
      H('co-admin: owner\'s Stripe id by prefix', { table: 'admins', method: 'GET', filter: 'id=eq.a1&stripe_customer_id=like.cus_A*', ...co }),
      H('co-admin: sort by the hash', { table: 'admins', method: 'GET', filter: 'order=password.asc', ...co }),
      H('co-admin: sort by a Stripe id', { table: 'admins', method: 'GET', filter: 'order=name.asc,stripe_subscription_id.desc', ...co }),
      H('owner: no hidden filter on admins either', { table: 'admins', method: 'GET', filter: 'stripe_subscription_id=not.is.null', ...own }),
      H('super admin: no hidden filter either', { table: 'admins', method: 'GET', filter: 'password=like.$2a*', ...sup }),
      H('manager: hidden filter refused before the allowlist', { table: 'admins', method: 'GET', filter: 'id=eq.a1&onboarding_emails_sent=gt.0', ...mgr }),
      H('no session: refused, nothing read', { table: 'admins', method: 'GET', filter: 'password=like.$2a*' }, r => (r.status === 403 || r.status === 401) && !r.calls.some(c => HID.test(c))),
      H('PATCH aimed by the hash', { table: 'admins', method: 'PATCH', filter: 'id=eq.a5&password=like.$2a*', body: { name: 'X' }, ...own }, r => refused(r) && !r.calls.some(c => /^PATCH /.test(c))),
      H('select of the hash is answered, stripped', { table: 'admins', method: 'GET', filter: 'id=eq.a1&select=id,password', ...co }, r => r.status === 200 && !/password/.test(r.body)),
      H('portal: owner filters on the password hash', { table: 'employee_portal', method: 'GET', filter: 'password_hash=like.$2a*', ...own }),
      H('portal: manager filters on the invite token', { table: 'employee_portal', method: 'GET', filter: 'invite_token=like.a*', ...mgr }),
      H('portal: or tree', { table: 'employee_portal', method: 'GET', filter: 'or=(invite_token.like.a*,status.eq.x)', ...own }),
      H('portal: sort by the hash', { table: 'employee_portal', method: 'GET', filter: 'order=password_hash.desc', ...own }),
      H('portal: DELETE aimed by the token', { table: 'employee_portal', method: 'DELETE', filter: 'invite_token=like.a*', ...own }, r => refused(r) && !r.calls.some(c => /^DELETE /.test(c))),
      H('portal: upsert on the token', { table: 'employee_portal', method: 'POST', filter: 'on_conflict=invite_token', body: { employee_id: E_OWN, status: 'invited' }, ...own }, r => refused(r) && !r.calls.some(c => /^POST \/rest\/v1\/employee_portal/.test(c))),
      H('review F1: backslash inside a quoted name', { table: 'admins', method: 'GET', filter: 'id=eq.a1&%22pass%5Cword%22=like.$2a*', ...co }, r => r.status === 403),
      H('review F1: ...inside an or tree', { table: 'admins', method: 'GET', filter: 'or=(%22pass%5Cword%22.like.$2a*)', ...co }, r => r.status === 403),
      H('review F1: ...on the portal token', { table: 'employee_portal', method: 'GET', filter: '%22invite%5C_token%22=like.a*', ...mgr }, r => r.status === 403),
      H('review F2: a stray % elsewhere in the tree', { table: 'admins', method: 'GET', filter: 'id=eq.a1&or=(passwor%64.like.$2a*,name.eq.%zz)', ...co }, r => r.status === 403),
      H('review F2: ...with an encoded first letter', { table: 'admins', method: 'GET', filter: 'and=(%70assword.like.a*,name.neq.%)', ...co }, r => r.status === 403),
      H('review F8: a table named like an object property', { table: 'constructor', method: 'GET', filter: 'x=eq.1', ...co }, r => r.status !== 500 && r.status !== 'THROW'),
      H('review F3: manager PATCH aimed by a column they cannot see', { table: 'admins', method: 'PATCH', filter: 'id=eq.a1&email=like.a*', body: { name: 'x' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /email=like/.test(c))),
      H('review F3: manager still renames their own row', { table: 'admins', method: 'PATCH', filter: 'id=eq.a2', body: { name: 'M' }, ...mgr }, r => r.status === 200),
      H('review F4: manager cannot decide join requests', { table: 'join_requests', method: 'PATCH', filter: 'status=eq.pending', body: { status: 'denied' }, ...mgr }, r => r.status === 403 && !r.calls.some(c => /^PATCH \/rest\/v1\/join_requests/.test(c))),
      H('tablets: secret hash in an or tree', { table: 'kiosk_devices', method: 'GET', filter: 'or=(secret_hash.like.a*)', ...own }, r => (r.status === 403 || r.status === 400) && !r.calls.some(c => HID.test(c))),
      // what must keep working
      H('still fine: co-admin reads the owner row', { table: 'admins', method: 'GET', filter: 'id=eq.a1', ...co }, r => r.status === 200),
      H('still fine: owner selects its own Stripe ids', { table: 'admins', method: 'GET', filter: 'id=eq.a1&select=stripe_customer_id,stripe_subscription_id', ...own }, r => r.status === 200),
      H('still fine: a value that happens to be a column name', { table: 'admins', method: 'GET', filter: 'name=eq.password', ...own }, r => r.status === 200),
      H('still fine: portal read by employee', { table: 'employee_portal', method: 'GET', filter: `employee_id=eq.${E_OWN}`, ...own }, r => r.status === 200 && !/password_hash|invite_token/.test(r.body)),
      H('still fine: portal invite writes the token in the body', { table: 'employee_portal', method: 'PATCH', filter: `employee_id=eq.${E_OWN}`, body: { invite_token: 'n'.repeat(32), status: 'invited' }, ...own }, r => r.status !== 403),
    ];
  })(),
  // ---- suspended owner (audit E-09): co-admins and managers are refused with a reason; the owner as before ----
  R('suspended-owner', 'co-admin of a suspended owner reads punches', { table: 'punches', method: 'GET', filter: '', sessionToken: 'tokSuspCo' }, r => r.status === 403 && r.obj?.code === 'owner_billing' && !r.calls.some(c => /\/rest\/v1\/punches/.test(c))),
  R('suspended-owner', 'manager of a suspended owner reads employees', { table: 'employees', method: 'GET', filter: '', sessionToken: 'tokSuspMgr' }, r => r.status === 403 && r.obj?.code === 'owner_billing' && !r.calls.some(c => /\/rest\/v1\/employees/.test(c))),
  R('suspended-owner', 'co-admin of a suspended owner writes', { table: 'employees', method: 'PATCH', filter: 'id=eq.e1', body: { name: 'X' }, sessionToken: 'tokSuspCo' }, r => r.status === 403 && r.obj?.code === 'owner_billing' && !r.calls.some(c => /^PATCH /.test(c))),
  R('suspended-owner', 'co-admin of a suspended owner calls an action', { action: 'send_email', body: { type: 'invitation', token: T_OTHER }, sessionToken: 'tokSuspCo' }, r => r.status === 403 && r.obj?.code === 'owner_billing' && r.fn.length === 0),
  R('suspended-owner', 'the suspended owner itself: no session, as before', { table: 'punches', method: 'GET', filter: '', sessionToken: 'tokSuspOwner' }, r => r.status === 401),
  R('suspended-owner', 'owner status cannot be read: refused, not let through', { table: 'punches', method: 'GET', filter: '', sessionToken: 'tokOwnerUnreadable' }, r => r.status === 401 && !r.calls.some(c => /\/rest\/v1\/punches/.test(c))),
  R('suspended-owner', 'co-admin of an active owner is unaffected', { table: 'punches', method: 'GET', filter: '', sessionToken: 'tokCoAdmin' }, r => r.status === 200),
  R('suspended-owner', 'manager of an active owner is unaffected', { table: 'punches', method: 'GET', filter: '', ...mgr }, r => r.status === 200),
];

async function run(handler) {
  const results = [];
  for (const c of cases) {
    currentZone = c.payload?.body?.geo_accuracy_m;
    upstream = [];
    globalThis.fetch = makeFetch();
    const pending = [];
    globalThis.EdgeRuntime = { waitUntil: (p) => { pending.push(p); } };
    const req = new Request('https://fn/secure-db', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(c.payload) });
    let status, body;
    try { const r = await handler(req); status = r.status; const t = await r.text(); try { body = JSON.parse(t); } catch { body = t; } }
    catch (e) { status = 'THROW'; body = String(e.message || e); }
    await Promise.allSettled(pending);
    // the audit log write is fire-and-forget and order-independent; keep it but sort for stability
    results.push({ ...c, status, body: JSON.stringify(body).slice(0, 600), rawBody: body, audit: upstream.filter(u => /audit_log/.test(u.url)).map(u => `${u.method} ${u.url}`), calls: upstream.filter(u => !/audit_log/.test(u.url)).map(u => `${u.method} ${u.url} ${u.dry ? '[dry] ' : ''}${u.body || ''}`), fn: upstream.filter(u => /functions\/v1/.test(u.url)).map(u => ({ url: u.url, dry: u.dry, body: (() => { try { return JSON.parse(u.body); } catch { return null; } })() })), obj: (body && typeof body === 'object') ? body : null });
  }
  return results;
}

const hOld = await load(oldPath, 'old');
const oldRes = await run(hOld);
const hNew = await load(newPath, 'new');
const newRes = await run(hNew);

let expectFail = 0, expectPass = 0;
for (let i = 0; i < cases.length; i++) {
  if (!cases[i].expect) continue;
  let ok = false;
  try { ok = !!cases[i].expect(newRes[i]); } catch (e) { ok = false; }
  if (ok) expectPass++; else { expectFail++; console.log(`!! EXPECTATION FAILED [${cases[i].group}] ${cases[i].name}\n   got ${newRes[i].status} ${newRes[i].body.slice(0, 160)} fn=${JSON.stringify(newRes[i].fn).slice(0, 200)}`); }
}
if (expectPass + expectFail) console.log(`expectations: ${expectPass} passed, ${expectFail} failed`);
// A trailing select=* after a caller's own select is ignored by PostgREST (the first select wins), so the old code's
// redundant one is not a behaviour difference; the 'projection' expectations prove the new shape on its own.
const dropRedundantStar = (x) => String(x).replace(/([?&](?:select|%73elect)=(?!\*)[^&\s"]+[^\s"]*?)&select=\*(?=[\s"]|$)/g, '$1');
const norm = (x) => dropRedundantStar(x).replace(/\d{13}\.[\w-]{20,}/g, 'PROOF').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'ISO').replace(/(\\?"timestamp\\?":\\?")[^"\\]*/g, '$1LOCAL-TIME');
let same = 0, diff = 0, unexpected = 0;
for (let i = 0; i < cases.length; i++) {
  const o = oldRes[i], n = newRes[i];
  // The owner-status read a co-admin's or manager's session now costs (E-09) is a pure read; leave it out of the comparison.
  const noOwnerRead = (calls) => calls.filter(c => !/^GET \/rest\/v1\/admins\?id=eq\.[^&\s]+&select=status&limit=1 /.test(c));
  const identical = o.status === n.status && norm(o.body) === norm(n.body) && norm(JSON.stringify(noOwnerRead(o.calls))) === norm(JSON.stringify(noOwnerRead(n.calls)));
  if (identical) { same++; continue; }
  diff++;
  const ok = allowDiff.has(o.group);
  if (!ok) unexpected++;
  console.log(`${ok ? 'EXPECTED DIFF' : '!! UNEXPECTED DIFF'} [${o.group}] ${o.name}\n   old: ${o.status} ${o.body.slice(0, 110)}   (${o.calls.length} upstream calls)\n   new: ${n.status} ${n.body.slice(0, 110)}   (${n.calls.length} upstream calls)`);
}
console.log(`\n${cases.length} requests: ${same} identical, ${diff} different (${unexpected} unexpected)`);
// Also report what the corpus actually exercised, so a silent "everything 401" run cannot pass as a success
const bucket = {};
for (const r of newRes) { const k = `${r.group}:${r.status}`; bucket[k] = (bucket[k] || 0) + 1; }
console.log('status mix (new):', JSON.stringify(bucket));
process.exit(unexpected || expectFail ? 1 : 0);
