// Attack-first test for the admin sign-in door (supabase/functions/admin-auth): Google and Apple sign-in, the second
// step (authenticator code, passkey, recovery code), set-up of a second step and the owner's actions.
//
//   node tools/admin-auth-test.mjs
//       Runs the function's code in this process against an in-memory database that re-plays the SQL functions of
//       supabase/migrations/20261129_admin_identities_two_step.sql line by line (tickets, limits, single use) and
//       enforces the same table rules. Google and Apple are played by two throw-away signing keys made here; the
//       authenticator app and the passkey device are played by Node's own crypto. Nothing is deployed, nothing real
//       is touched, no mail is sent.
//   ADMIN_AUTH_SRC=<other copy of index.ts>  runs the same suite against that copy (see admin-auth-mutation-check.mjs).
// No ticket, session token, code or key is printed.
import { createCipheriv, createHash, createHmac, createSign, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const BASE = 'https://test-project.supabase.co';
const SERVICE_KEY = 'local-test-key-' + randomBytes(16).toString('hex');
const GOOGLE_WEB = 'web-123.apps.googleusercontent.com', GOOGLE_IOS = 'ios-456.apps.googleusercontent.com';
const APPLE_WEB = 'ca.punchclock.signin', APPLE_APP = 'ca.punchclock.crew.admin';
const ORIGIN = 'https://www.punchclock.ca';
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs', APPLE_JWKS = 'https://appleid.apple.com/auth/keys';
const out = console.log.bind(console);

let pass = 0, fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; if (!process.env.QUIET) out('  ok   ' + name); }
  else { fail++; out('  FAIL ' + name + (detail !== '' ? '  -> ' + String(detail).slice(0, 300) : '')); }
}
const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const shaBuf = (s) => createHash('sha256').update(s).digest();

// A clock the test can move: the function and the fake database both read Date.now().
const realNow = Date.now.bind(Date);
let skew = 0;
Date.now = () => realNow() + skew;
const tick = (seconds) => { skew += seconds * 1000; };
const iso = (ms = Date.now()) => new Date(ms).toISOString();

// ════════════════════════════════════════════════════════════════════════════════════════════
// In-memory database: tables with their rules, and the SQL functions re-played in JavaScript
// ════════════════════════════════════════════════════════════════════════════════════════════
const T = {
  admins: [], companies: [], admin_sessions: [], admin_identities: [], admin_totp: [], admin_passkeys: [],
  admin_recovery_codes: [], admin_security_settings: [], auth_tickets: [], auth_used_proofs: [],
  auth_second_step_attempts: [], audit_log: [], mcp_grants: [], mcp_tokens: [], mcp_auth_codes: [],
};
const dbLog = [];             // every database call: "METHOD table?query" or "RPC name"
const mails = [];             // every mail handed to the mail provider
const logLines = [];          // everything the function wrote to its log
const secrets = new Set();    // raw tickets, sessions, codes, authenticator secrets, proofs (none may be stored or logged)
const unexpected = [];        // any outbound call to an address the function has no business calling
let dbDown = false, jwksDown = false, mailDown = false, sessionsIssued = 0;
let tableDown = null;         // one table that does not answer (a partial outage)
let onWrite = null;           // called with (table, method) just before a write is applied: lets a test act between two steps of the function
let barrier = null;           // { match, need, waiting }: holds matching reads until `need` of them have arrived, so two requests race for real
const jwksFetches = { google: 0, apple: 0 };
const pwFails = new Map();

const admin = (id) => T.admins.find((a) => a.id === id);
const HEX64 = /^[0-9a-f]{64}$/;
const lenOk = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;
function constraintError(table, r, others) {
  const fk = () => (admin(r.admin_id) ? null : 'fk admin');
  switch (table) {
    case 'admin_identities':
      if (!['google', 'apple'].includes(r.provider)) return 'provider';
      if (!lenOk(r.subject, 1, 255)) return 'subject';
      if (r.email != null && !lenOk(r.email, 0, 320)) return 'email';
      if (others.some((x) => x.provider === r.provider && x.subject === r.subject)) return 'duplicate key (provider, subject)';
      if (others.some((x) => x.admin_id === r.admin_id && x.provider === r.provider)) return 'duplicate key (admin_id, provider)';
      return fk();
    case 'admin_totp':
      if (r.secret_enc != null && !lenOk(r.secret_enc, 1, 1000)) return 'secret_enc';
      if (r.pending_secret_enc != null && !lenOk(r.pending_secret_enc, 1, 1000)) return 'pending_secret_enc';
      if (r.secret_enc == null && r.pending_secret_enc == null) return 'check secret or pending';
      if (r.confirmed_at != null && r.secret_enc == null) return 'check confirmed needs secret';
      if (others.some((x) => x.admin_id === r.admin_id)) return 'duplicate key (admin_id)';
      return fk();
    case 'admin_passkeys':
      if (!lenOk(r.credential_id, 1, 1400)) return 'credential_id';
      if (!lenOk(r.public_key, 1, 4000)) return 'public_key';
      if (r.label != null && !lenOk(r.label, 0, 80)) return 'label';
      if (others.some((x) => x.credential_id === r.credential_id)) return 'duplicate key (credential_id)';
      return fk();
    case 'admin_recovery_codes':
      if (!lenOk(r.code_hash, 64, 64)) return 'code_hash';
      if (others.some((x) => x.admin_id === r.admin_id && x.code_hash === r.code_hash)) return 'duplicate key';
      return fk();
    case 'auth_tickets':
      if (r.challenge != null && !lenOk(r.challenge, 0, 400)) return 'challenge';
      return null;
    case 'auth_used_proofs':
      if (!HEX64.test(r.proof_hash || '')) return 'proof_hash';
      if (!r.expires_at) return 'expires_at';
      if (others.some((x) => x.proof_hash === r.proof_hash)) return 'duplicate key (proof_hash)';
      return null;
    case 'auth_second_step_attempts': return fk();
    case 'mcp_grants':   // the real table's rules: only these reasons, and revoked_at / revoked_reason come as a pair
      if (r.revoked_reason != null && !['user', 'owner', 'password_change', 'deactivated', 'ai_apps_off', 'token_reuse', 'support'].includes(r.revoked_reason)) return 'mcp_grants_reason_check';
      if ((r.revoked_at == null) !== (r.revoked_reason == null)) return 'mcp_grants_revoked_pair';
      return fk();
    case 'admins':
      if (!lenOk(r.email, 3, 320) || !lenOk(r.password, 1, 200) || !lenOk(r.name, 1, 200)) return 'not null';
      return null;
    case 'companies':
      if (!lenOk(r.name, 1, 300) || !admin(r.admin_id)) return 'company';
      return null;
    default: return null;
  }
}
function withDefaults(table, r) {
  const now = iso();
  switch (table) {
    case 'admins': return { id: randomUUID(), created_at: now, parent_admin_id: null, expires_at: null, invite_used_at: null, lang: 'en', ...r };
    case 'companies': return { id: randomUUID(), created_at: now, ...r };
    case 'admin_identities': return { id: randomUUID(), email: null, created_at: now, last_used_at: null, ...r };
    case 'admin_totp': return { secret_enc: null, pending_secret_enc: null, key_version: 1, confirmed_at: null, last_step: null, created_at: now, ...r };
    case 'admin_passkeys': return { id: randomUUID(), sign_count: 0, backup_eligible: null, backup_state: null, transports: null, label: null, created_at: now, last_used_at: null, ...r };
    case 'admin_recovery_codes': return { id: randomUUID(), used_at: null, created_at: now, ...r };
    case 'auth_second_step_attempts': return { id: randomUUID(), at: now, ...r };
    case 'mcp_grants': return { id: randomUUID(), client: 'claude', created_at: now, last_used_at: null, revoked_at: null, revoked_reason: null, ...r };
    case 'audit_log': return { id: T.audit_log.length + 1, at: now, ...r };
    default: return { ...r };
  }
}
const CHILDREN = ['admin_sessions', 'admin_identities', 'admin_totp', 'admin_passkeys', 'admin_recovery_codes', 'auth_tickets', 'auth_second_step_attempts'];
const asTime = (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : NaN);
function cmp(a, b) {
  const ta = asTime(a), tb = asTime(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) return ta - tb;
  if (typeof a === 'number') return a - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
}
function likeToRe(p) {
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\' && i + 1 < p.length) { re += p[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    if (c === '*' || c === '%') re += '.*';
    else if (c === '_') re += '.';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', 'i');
}
function test1(row, col, expr) {
  const dot = expr.indexOf('.');
  const op = expr.slice(0, dot), val = expr.slice(dot + 1);
  const v = row[col];
  switch (op) {
    case 'eq': return v != null && String(v) === val;
    case 'neq': return v == null || String(v) !== val;
    case 'is': return val === 'null' ? v == null : String(v) === val;
    case 'not': return !test1(row, col, val);
    case 'in': return v != null && val.slice(1, -1).split(',').includes(String(v));
    case 'gt': return v != null && cmp(v, val) > 0;
    case 'gte': return v != null && cmp(v, val) >= 0;
    case 'lt': return v != null && cmp(v, val) < 0;
    case 'lte': return v != null && cmp(v, val) <= 0;
    case 'ilike': return v != null && likeToRe(val).test(String(v));
    default: throw new Error('fake db: unsupported operator ' + op);
  }
}
function pickRows(rows, params) {
  let res = rows;
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    if (k === 'or') {
      const parts = v.slice(1, -1).split(',').map((p) => { const i = p.indexOf('.'); return [p.slice(0, i), p.slice(i + 1)]; });
      res = res.filter((r) => parts.some(([c, e]) => test1(r, c, e)));
    } else res = res.filter((r) => test1(r, k, v));
  }
  return res;
}
function shape(rows, params) {
  let res = rows.slice();
  const order = params.get('order');
  if (order) { const [col, dir] = order.split(',')[0].split('.'); res.sort((a, b) => (dir === 'desc' ? -1 : 1) * cmp(a[col], b[col])); }
  if (params.has('limit')) res = res.slice(0, parseInt(params.get('limit'), 10));
  const sel = params.get('select');
  if (sel && sel !== '*') { const cols = sel.split(','); res = res.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null]))); }
  else res = res.map((r) => ({ ...r }));
  return res;
}

// ── the SQL functions of the migration, re-played ────────────────────────────────────────────
const auditRow = (admin_id, event, detail) => T.audit_log.push(withDefaults('audit_log', { admin_id, event, detail: detail ?? null }));
function mfaState(aid) {
  const a = admin(aid);
  if (!a) return 'none';
  if (T.admin_totp.some((t) => t.admin_id === aid && t.confirmed_at && t.secret_enc) || T.admin_passkeys.some((k) => k.admin_id === aid)) return 'enrolled';
  if (T.admin_security_settings.some((s) => s.owner_id === (a.parent_admin_id || a.id) && s.require_2fa)) return 'must_enroll';
  return 'none';
}
function issueTicket(aid, purpose, first) {
  if (!aid || !['mfa', 'enroll', 'setup'].includes(purpose) || !['password', 'google', 'apple', 'session'].includes(first)
      || ((purpose === 'setup') !== (first === 'session'))) throw new Error('bad_ticket_request');
  const now = Date.now();
  if (T.auth_tickets.filter((t) => t.admin_id === aid && Date.parse(t.created_at) > now - 3600e3).length >= 20) return null;
  const token = randomBytes(32).toString('hex');
  secrets.add(token);
  T.auth_tickets.push({ token_hash: sha(token), admin_id: aid, purpose, first_factor: first, challenge: null, attempts: 0, last_method: null,
    email_code_hash: null, email_code_attempts: 0, email_verified_at: null, created_at: iso(now), expires_at: iso(now + 600e3), used_at: null });
  return token;
}
function issueSession(aid) {
  const token = randomBytes(32).toString('hex');
  secrets.add(token);
  T.admin_sessions.push({ token: sha(token), admin_id: aid, expires_at: iso(Date.now() + 30 * 86400e3) });
  sessionsIssued++;
  return token;
}
const activeNow = (a) => (a.status ?? 'active') === 'active' && (a.expires_at == null || Date.parse(a.expires_at) > Date.now());
function firstFactorPassed(aid, first) {
  if (!aid || !['password', 'google', 'apple'].includes(first)) return { ok: false };
  const a = admin(aid);
  if (!a || a.verified !== true || a.status === 'suspended' || !(first === 'password' || activeNow(a))) return { ok: false };
  const state = mfaState(aid);
  if (state !== 'none') {
    const token = issueTicket(aid, state === 'enrolled' ? 'mfa' : 'enroll', first);
    auditRow(aid, 'login_step1', { first, state, ticket: token != null });
    if (token == null) return { ok: false, mfa_required: true, too_many: true };
    return { ok: false, mfa_required: true, enroll: state === 'must_enroll', ticket: token };
  }
  const session = issueSession(aid);
  auditRow(aid, 'login', first === 'password' ? null : { first });
  return { ok: true, session_token: session, admin_id: aid };
}
const liveTicket = (token) => { const th = sha(token); return T.auth_tickets.find((t) => t.token_hash === th && !t.used_at && Date.parse(t.expires_at) > Date.now()); };
function ticketEmailCode(token) {
  if (!token) return { ok: false };
  const t = liveTicket(token);
  if (!t || t.purpose !== 'enroll' || t.first_factor !== 'password' || t.email_code_hash || t.email_verified_at) return { ok: false };
  const code = String(randomBytes(4).readUInt32BE(0) % 100000000).padStart(8, '0');
  secrets.add(code);
  t.email_code_hash = sha(code + ':' + t.token_hash);
  const a = admin(t.admin_id);
  return { ok: true, code, email: a.email, name: a.name, lang: a.lang };
}
function ticketEmailCheck(token, code) {
  if (!token || typeof code !== 'string' || !/^[0-9]{8}$/.test(code)) return { ok: false };
  const t = liveTicket(token);
  if (!t || t.purpose !== 'enroll' || !t.email_code_hash || t.email_verified_at || t.email_code_attempts >= 5) return { ok: false };
  t.email_code_attempts++;
  if (t.email_code_hash === sha(code + ':' + t.token_hash)) { t.email_verified_at = iso(); return { ok: true }; }
  auditRow(t.admin_id, 'login_failed', { kind: 'enroll_email_code' });
  return { ok: false };
}
const mayEnroll = (t) => t.purpose === 'enroll' && (t.first_factor !== 'password' || !!t.email_verified_at);
function ticketAttempt(token, method) {
  if (!token || !['peek', 'totp', 'passkey', 'recovery'].includes(method)) return { ok: false };
  const t = liveTicket(token);
  if (!t || t.attempts >= 5) return { ok: false };
  let may;
  if (method === 'peek') may = mayEnroll(t);
  else {
    if (!['mfa', 'enroll'].includes(t.purpose) || (t.purpose === 'enroll' && !mayEnroll(t))) return { ok: false };
    t.attempts++; t.last_method = method; may = t.purpose === 'enroll';
  }
  if (method === 'totp') {
    const now = Date.now();
    T.auth_second_step_attempts.push(withDefaults('auth_second_step_attempts', { admin_id: t.admin_id }));
    const day = T.auth_second_step_attempts.filter((x) => x.admin_id === t.admin_id && Date.parse(x.at) > now - 86400e3);
    if (day.filter((x) => Date.parse(x.at) > now - 900e3).length > 5 || day.length > 20) {
      t.last_method = 'locked';
      auditRow(t.admin_id, 'login_failed', { kind: 'second_step_locked' });
      return { ok: true, locked: true, admin_id: t.admin_id, purpose: t.purpose };
    }
  }
  return { ok: true, locked: false, admin_id: t.admin_id, purpose: t.purpose, first_factor: t.first_factor, challenge: t.challenge, may_enroll: !!may };
}
function ticketFinish(token, method, proof) {
  if (!token || !['totp', 'passkey', 'recovery'].includes(method) || typeof proof !== 'string' || proof === '' || proof.length > 1400) return { ok: false };
  const t = liveTicket(token);
  if (!t || !['mfa', 'enroll'].includes(t.purpose) || t.attempts < 1 || t.attempts > 5 || t.last_method !== method
      || (t.purpose === 'enroll' && !mayEnroll(t))) return { ok: false };
  t.used_at = iso();
  const a = admin(t.admin_id);
  if (!a || a.verified !== true || !activeNow(a) || mfaState(a.id) !== 'enrolled') return { ok: false };
  let hit = null;
  if (method === 'totp') {
    if (!/^[0-9]{1,12}$/.test(proof)) return { ok: false };
    hit = T.admin_totp.find((o) => o.admin_id === a.id && o.confirmed_at && o.secret_enc && (o.last_step == null || o.last_step < Number(proof)));
    if (hit) hit.last_step = Number(proof);
  } else if (method === 'recovery') {
    hit = T.admin_recovery_codes.find((c) => c.admin_id === a.id && c.code_hash === proof && !c.used_at);
    if (hit) hit.used_at = iso();
  } else {
    hit = T.admin_passkeys.find((k) => k.admin_id === a.id && k.credential_id === proof);
    if (hit) hit.last_used_at = iso();
  }
  if (!hit) return { ok: false };
  if (method === 'totp') {
    const mine = T.auth_second_step_attempts.filter((x) => x.admin_id === a.id).sort((x, y) => cmp(y.at, x.at));
    if (mine[0]) T.auth_second_step_attempts.splice(T.auth_second_step_attempts.indexOf(mine[0]), 1);
  }
  const session = issueSession(a.id);
  auditRow(a.id, 'login', { first: t.first_factor, second: method, purpose: t.purpose });
  return { ok: true, session_token: session, admin_id: a.id };
}
function planRank(aid) {
  const a = admin(aid);
  if (!a) return null;
  if (a.role === 'super_admin') return 4;
  const plan = (a.parent_admin_id ? admin(a.parent_admin_id)?.plan : a.plan) || 'free';
  return { unlimited: 4, business: 3, growth: 2, starter: 1 }[plan] ?? 0;
}
function setRequire(owner, on) {
  if (on === 'true') on = true; else if (on === 'false') on = false;   // PostgREST casts text to boolean
  if (!owner || typeof on !== 'boolean') return { ok: false, error: 'bad_request' };
  const a = admin(owner);
  if (!a || a.parent_admin_id || !['admin', 'super_admin'].includes(a.role) || a.verified !== true || (a.status ?? 'active') !== 'active') return { ok: false, error: 'not_owner' };
  if (on) {
    if ((planRank(owner) ?? 0) < 1) return { ok: false, error: 'plan' };
    if (mfaState(owner) !== 'enrolled') return { ok: false, error: 'owner_not_enrolled' };
  }
  const row = T.admin_security_settings.find((s) => s.owner_id === owner);
  if (row) { row.require_2fa = on; row.updated_at = iso(); } else T.admin_security_settings.push({ owner_id: owner, require_2fa: on, updated_at: iso() });
  let ended = 0;
  if (on) {
    const before = T.admin_sessions.length;
    T.admin_sessions = T.admin_sessions.filter((s) => { const x = admin(s.admin_id); return !(x && x.parent_admin_id === owner && mfaState(x.id) !== 'enrolled'); });
    ended = before - T.admin_sessions.length;
  }
  auditRow(owner, 'require_2fa_set', { on, sessions_ended: ended });
  return { ok: true, require_2fa: on, sessions_ended: ended };
}
// The password door as the database plays it today (throttled, and silent about a two-step account).
function verifyAdminLogin(email, passw) {
  const key = 'a:' + String(email ?? '').toLowerCase();
  if ((pwFails.get(key) || 0) >= 10) throw new Error('too_many_attempts');
  const a = T.admins.find((x) => x.email === email && x.password === 'PW:' + passw && x.verified === true && x.status !== 'suspended');
  if (a) {
    pwFails.delete(key);
    if ((a.status ?? 'active') === 'active' && mfaState(a.id) !== 'none') return [];
    const { password: _p, ...rest } = a;
    return [{ ...rest, password: null }];
  }
  pwFails.set(key, (pwFails.get(key) || 0) + 1);
  return [];
}
const forbiddenRpc = [];
function rpcCall(name, a) {
  switch (name) {
    case '_admin_session_lookup': return a.p_token ? T.admin_sessions.filter((s) => s.token === sha(a.p_token)).slice(0, 1).map((s) => ({ admin_id: s.admin_id, expires_at: s.expires_at })) : [];
    case '_admin_mfa_state': return mfaState(a.p_admin);
    case '_issue_login_ticket': return issueTicket(a.p_admin, a.p_purpose, a.p_first);
    case '_first_factor_passed': return firstFactorPassed(a.p_admin, a.p_first);
    case '_login_ticket_email_code': return ticketEmailCode(a.p_token);
    case '_login_ticket_email_check': return ticketEmailCheck(a.p_token, a.p_code);
    case '_login_ticket_attempt': return ticketAttempt(a.p_token, a.p_method);
    case '_login_ticket_finish': return ticketFinish(a.p_token, a.p_method, a.p_proof);
    case '_set_require_2fa': return setRequire(a.p_owner, a.p_on);
    case 'admin_plan_rank': return planRank(a.p_admin);
    case 'verify_admin_login': return verifyAdminLogin(a.p_email, a.p_pass);
    default: forbiddenRpc.push(name); throw new Error('function not available: ' + name);
  }
}

const jr = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const rsa = (kid) => { const kp = generateKeyPairSync('rsa', { modulusLength: 2048 }); return { kid, privateKey: kp.privateKey, jwk: { ...kp.publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } }; };
const KEYS = { google: rsa('g-kid-1'), apple: rsa('a-kid-1'), rogue: rsa('g-kid-1') };
async function fakeFetch(u, init = {}) {
  const url = new URL(String(u));
  if (url.href === GOOGLE_JWKS || url.href === APPLE_JWKS) {
    const who = url.href === GOOGLE_JWKS ? 'google' : 'apple';
    jwksFetches[who]++;
    if (jwksDown) return jr({ error: 'down' }, 503);
    return jr({ keys: [KEYS[who].jwk] });
  }
  if (url.hostname === 'api.resend.com') {
    if (mailDown) return jr({ message: 'down' }, 500);
    const b = JSON.parse(init.body);
    mails.push({ to: [].concat(b.to).join(','), subject: b.subject, html: b.html, auth: init.headers?.Authorization || '' });
    return jr({ id: 'fake' });
  }
  const m = /^\/rest\/v1\/(.+)$/.exec(url.pathname);
  if (url.origin !== BASE || !m) { unexpected.push(url.href); return jr({}, 404); }
  const method = (init.method || 'GET').toUpperCase();
  const table = m[1];
  if (dbDown) { dbLog.push(`${method} ${table} (down)`); return jr({ message: 'upstream unavailable' }, 503); }
  if ((init.headers?.Authorization || '') !== 'Bearer ' + SERVICE_KEY) return jr({ message: 'no key' }, 401);
  const prefer = init.headers?.Prefer || '';
  const wantRows = prefer.includes('return=representation');
  if (table.startsWith('rpc/')) {
    const name = table.slice(4), args = JSON.parse(init.body || '{}');
    dbLog.push(`RPC ${name}${name === '_issue_login_ticket' ? ` ${args.p_purpose}/${args.p_first}` : ''}`);
    try { return jr(rpcCall(name, args)); } catch (e) { return jr({ message: String(e.message) }, 400); }
  }
  dbLog.push(`${method} ${table}${url.search}`);
  if (tableDown === table) return jr({ message: 'upstream unavailable' }, 503);
  if (onWrite && method !== 'GET') onWrite(table, method);
  if (barrier && method === 'GET' && barrier.match.test(table + url.search)) {
    await new Promise((res) => {
      barrier.waiting.push(res);
      if (barrier.waiting.length >= barrier.need) barrier.waiting.splice(0).forEach((go) => go());
      else setTimeout(res, 300);
    });
  }
  const rows = T[table];
  if (!rows) return jr({ message: 'no such table' }, 404);
  if (method === 'GET') return jr(shape(pickRows(rows, url.searchParams), url.searchParams));
  if (method === 'POST') {
    const body = JSON.parse(init.body);
    const conflictCol = url.searchParams.get('on_conflict');
    const made = [];
    for (const raw of (Array.isArray(body) ? body : [body])) {
      const existing = conflictCol && prefer.includes('resolution=merge-duplicates') ? rows.find((x) => x[conflictCol] === raw[conflictCol]) : null;
      if (existing) {
        const bad = constraintError(table, { ...existing, ...raw }, rows.filter((x) => x !== existing));
        if (bad) return jr({ message: 'violates constraint: ' + bad }, bad.startsWith('duplicate') ? 409 : 400);
        Object.assign(existing, raw); made.push(existing);
      } else {
        const r = withDefaults(table, raw);
        const bad = constraintError(table, r, rows.concat(made));
        if (bad) return jr({ message: 'violates constraint: ' + bad }, bad.startsWith('duplicate') ? 409 : 400);
        made.push(r);
      }
    }
    for (const r of made) if (!rows.includes(r)) rows.push(r);
    return wantRows ? jr(made.map((r) => ({ ...r })), 201) : new Response(null, { status: 201 });
  }
  if (method === 'PATCH') {
    const hit = pickRows(rows, url.searchParams);
    const patch = JSON.parse(init.body);
    for (const r of hit) {
      const bad = constraintError(table, { ...r, ...patch }, rows.filter((x) => x !== r));
      if (bad) return jr({ message: 'violates constraint: ' + bad }, bad.startsWith('duplicate') ? 409 : 400);
    }
    for (const r of hit) Object.assign(r, patch);
    return wantRows ? jr(hit.map((r) => ({ ...r }))) : new Response(null, { status: 204 });
  }
  if (method === 'DELETE') {
    const hit = pickRows(rows, url.searchParams);
    const gone = new Set(hit);
    T[table] = rows.filter((r) => !gone.has(r));
    if (table === 'admins') for (const c of CHILDREN) T[c] = T[c].filter((r) => !hit.some((a) => a.id === r.admin_id));
    return wantRows ? jr(hit.map((r) => ({ ...r }))) : new Response(null, { status: 204 });
  }
  return jr({ message: 'method' }, 405);
}

// ── people ───────────────────────────────────────────────────────────────────────────────────
const ids = {};
function A(key, name, email, o = {}) {
  ids[key] = randomUUID();
  T.admins.push({ id: ids[key], name, first_name: name.split(' ')[0], last_name: name.split(' ')[1] || '', email, password: 'PW:pw-' + key, verified: true,
    role: 'admin', plan: 'free', status: 'active', lang: 'en', parent_admin_id: null, expires_at: null, invite_used_at: null, created_at: iso(), ...o });
  return ids[key];
}
const link = (key, provider, subject, email = null) => T.admin_identities.push(withDefaults('admin_identities', { admin_id: ids[key], provider, subject, email }));
A('owner', 'Olivia Owner', 'olivia@example.test', { plan: 'starter' });
A('co', 'Carl Coadmin', 'carl@example.test', { parent_admin_id: ids.owner });
A('mgr', 'Mia <b>Manager</b>', 'mia@example.test', { parent_admin_id: ids.owner, role: 'manager' });
A('sub2', 'Sam Second', 'sam@example.test', { parent_admin_id: ids.owner });
A('sub3', 'Tess Third', 'tess@gmail.com', { parent_admin_id: ids.owner });
A('free', 'Fred Free', 'fred@example.test');
A('other', 'Rita Rival', 'rita@example.test', { plan: 'growth' });
A('othersub', 'Ron Rivalsub', 'ron@example.test', { parent_admin_id: ids.other });
A('glink', 'Gina Google', 'gina@gmail.com'); link('glink', 'google', 'g-100', 'gina@gmail.com');
A('alink', 'Abe Apple', 'abe@icloud.example'); link('alink', 'apple', 'a-100', 'abe@icloud.example');
A('eve', 'Eve Emailonly', 'eve@gmail.com');
A('will', 'Will Workspace', 'will@corp.example');
A('nora', 'Nora Nonvouched', 'nora@outlook.example');
A('anna', 'Anna Appleid', 'anna@me.example');
A('pat', 'Pat Pending', 'pat@gmail.com', { parent_admin_id: ids.owner, status: 'pending_invite' });
A('sue', 'Sue Suspended', 'sue@gmail.com', { status: 'suspended' });
A('susplink', 'Seth Suspended', 'seth@gmail.com', { status: 'suspended' }); link('susplink', 'google', 'g-susp');
A('explink', 'Ed Expired', 'ed@gmail.com', { expires_at: iso(Date.now() - 1000) }); link('explink', 'google', 'g-exp');
A('root', 'Platform Root', 'root@gmail.com', { role: 'super_admin', plan: 'unlimited' });
A('under', 'Una Underscore', 'victimx@gmail.com');
A('casey', 'Casey Case', 'casey@gmail.com', { plan: 'starter' });
A('twice', 'Tia Twice', 'tia@gmail.com'); link('twice', 'google', 'g-tia-old');
A('totpa', 'Tom Totp', 'tom@example.test', { plan: 'starter' });
A('totpb', 'Tina Totp', 'tina@example.test', { plan: 'starter' });
A('pk', 'Paula Passkey', 'paula@example.test', { plan: 'starter' });
A('stepper', 'Stan Stepup', 'stan@example.test', { plan: 'starter' });
A('legacy', "Lee O'Legacy", "lee.o'legacy@example.test", { status: null });   // an old row: no status, an apostrophe in the address
A('m1a', 'Max Authenticator', 'max@example.test', { plan: 'starter' });
A('m1b', 'Pia Passkey', 'pia@example.test', { plan: 'starter' });
A('m1c', 'Nan NoApps', 'nan@example.test', { plan: 'starter' });
A('m1d', 'Dan Substaff', 'dan@example.test', { parent_admin_id: ids.other });
A('m1e', 'Eli Race', 'eli@example.test', { parent_admin_id: ids.other });
A('m1f', 'Fay Racepasskey', 'fay@example.test', { parent_admin_id: ids.other });
A('m1g', 'Gus Halfcut', 'gus@example.test', { parent_admin_id: ids.other });
A('m1h', 'Hal Lateoutage', 'hal@example.test', { parent_admin_id: ids.other });
const mkSession = (key, o = {}) => { const token = randomBytes(32).toString('hex'); secrets.add(token); T.admin_sessions.push({ token: sha(token), admin_id: ids[key] ?? key, expires_at: iso(Date.now() + (o.ms ?? 30 * 86400e3)) }); return token; };
const passwordDoor = (key) => firstFactorPassed(ids[key] ?? key, 'password');   // what mint_admin_session answers after a right password

// ── the function under test ──────────────────────────────────────────────────────────────────
const TOTP_KEY = randomBytes(32).toString('base64');
Object.assign(process.env, { SUPABASE_URL: BASE, SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, GOOGLE_CLIENT_IDS: `${GOOGLE_WEB},${GOOGLE_IOS}`,
  APPLE_CLIENT_IDS: `${APPLE_WEB},${APPLE_APP}`, TOTP_KEY_V1: TOTP_KEY, RESEND_API_KEY: 're_test_key' });
globalThis.fetch = fakeFetch;
for (const k of ['log', 'warn', 'error', 'info']) console[k] = (...a) => { logLines.push(a.map(String).join(' ')); };
const served = [];
globalThis.Deno = { env: { get: (k) => process.env[k] }, serve: (h) => { served.push(h); } };
const SRC = process.env.ADMIN_AUTH_SRC ? pathToFileURL(process.env.ADMIN_AUTH_SRC).href : new URL('../supabase/functions/admin-auth/index.ts', import.meta.url).href;
const mod = await import(SRC);
const handler = mod.handler;

async function call(action, payload = {}, o = {}) {
  const headers = { 'content-type': 'application/json', ...(o.origin === null ? {} : { origin: o.origin || ORIGIN }), ...(o.headers || {}) };
  const method = o.method || 'POST';
  const req = new Request('https://edge.internal/admin-auth', { method, headers, body: method === 'POST' ? (o.raw ?? JSON.stringify({ action, ...payload })) : undefined });
  const r = await (o.handler || handler)(req);
  let body = null;
  try { body = await r.json(); } catch { /* no body */ }
  return { status: r.status, body, headers: r.headers };
}
const refused = (r, statuses = [400, 401, 403, 404, 409, 429]) => statuses.includes(r.status) && r.body?.ok !== true && !r.body?.session_token && !r.body?.stepup;

// ── Google and Apple, played here ────────────────────────────────────────────────────────────
function idToken(provider, claims = {}, o = {}) {
  const raw = o.rawNonce ?? b64u(randomBytes(24));
  const now = Math.floor(Date.now() / 1000);
  const base = provider === 'google'
    ? { iss: 'https://accounts.google.com', aud: GOOGLE_WEB, sub: 'g-' + randomBytes(8).toString('hex'), email_verified: true }
    : { iss: 'https://appleid.apple.com', aud: APPLE_WEB, sub: 'a-' + randomBytes(8).toString('hex'), email_verified: 'true' };
  const payload = { ...base, iat: now, exp: now + 3600, nonce: sha(raw), ...claims };
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  const header = { alg: 'RS256', kid: KEYS[provider].kid, typ: 'JWT', ...(o.header || {}) };
  const signing = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(o.payloadOverride ?? payload));
  let sig;
  if (o.sign === 'none') sig = '';
  else if (o.sign === 'hs256') sig = b64u(createHmac('sha256', Buffer.from(KEYS[provider].jwk.n, 'base64url')).update(signing).digest());
  else sig = b64u(createSign('RSA-SHA256').update(signing).sign(o.key || KEYS[provider].privateKey));
  const token = signing + '.' + sig;
  secrets.add(token);
  return { provider, id_token: token, nonce: raw };
}
const signin = (t, extra = {}) => call('provider_signin', { provider: t.provider, id_token: t.id_token, nonce: t.nonce, ...extra });

// ── the authenticator app and the passkey device, played here ────────────────────────────────
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32decode(s) {
  let bits = '';
  for (const c of s.replace(/=+$/, '')) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  return Buffer.from((bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)));
}
function totp(secretB32, stepOffset = 0, ms = Date.now()) {
  const counter = Math.floor(ms / 30000) + stepOffset;
  const buf = Buffer.alloc(8); buf.writeBigUInt64BE(BigInt(counter));
  const h = createHmac('sha1', b32decode(secretB32)).update(buf).digest();
  const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1000000).padStart(6, '0');
}
const cborHead = (major, n) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([cborHead(3, b.length), b]); }
  if (v instanceof Map) return Buffer.concat([cborHead(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor');
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
class Device {
  constructor(kind = 'ec') {   // 'ec': phones, Macs, security keys. 'rsa': what Windows Hello usually makes.
    this.kind = kind;
    const kp = kind === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.priv = kp.privateKey;
    const jwk = kp.publicKey.export({ format: 'jwk' });
    this.cose = kind === 'rsa'
      ? new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]])
      : new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
    this.credId = randomBytes(32); this.count = 0;
  }
  get id() { return b64u(this.credId); }
  create(publicKey, o = {}) {
    const clientData = Buffer.from(JSON.stringify({ type: o.type || 'webauthn.create', challenge: o.challenge ?? publicKey.challenge, origin: o.origin || ORIGIN, crossOrigin: false }));
    const cose = cbor(this.cose);
    const idLen = Buffer.alloc(2); idLen.writeUInt16BE(this.credId.length);
    const authData = Buffer.concat([shaBuf(o.rpId || 'punchclock.ca'), Buffer.from([o.flags ?? 0x45]), u32(0), Buffer.alloc(16), idLen, this.credId, cose]);
    const att = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return { id: this.id, rawId: this.id, type: 'public-key', response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ['internal'] } };
  }
  get(publicKey, o = {}) {
    const clientData = Buffer.from(JSON.stringify({ type: o.type || 'webauthn.get', challenge: o.challenge ?? publicKey.challenge, origin: o.origin || ORIGIN, crossOrigin: false }));
    this.count = o.count ?? this.count + 1;
    let authData = Buffer.concat([shaBuf(o.rpId || 'punchclock.ca'), Buffer.from([o.flags ?? 0x05]), u32(this.count)]);
    const sig = createSign(this.kind === 'rsa' ? 'RSA-SHA256' : 'SHA256').update(Buffer.concat([authData, shaBuf(clientData)])).sign(o.key || this.priv);
    if (o.tamper) { authData = Buffer.from(authData); authData[36] ^= 1; }
    return { id: o.id || this.id, rawId: o.id || this.id, type: 'public-key', response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig), userHandle: null } };
  }
}

// A stored authenticator secret made the way the function makes it (AES-256-GCM, bound to the admin), for planting
// rows a thief could not make: it lets a test take away every guard but the one it is about.
function storedSecret(adminId, secretB32) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', Buffer.from(TOTP_KEY, 'base64'), iv);
  c.setAAD(Buffer.from(adminId));
  return `v1.${b64u(iv)}.${b64u(Buffer.concat([c.update(b32decode(secretB32)), c.final(), c.getAuthTag()]))}`;
}

// ── flows used by several groups ─────────────────────────────────────────────────────────────
const keep = (list) => { (list || []).forEach((x) => secrets.add(x)); return list; };
async function stepupPassword(sess, key) { const r = await call('stepup', { session_token: sess, method: 'password', password: 'pw-' + key }); return r.body?.stepup; }
async function stepupTotp(sess, secret) { tick(31); const r = await call('stepup', { session_token: sess, method: 'totp', code: totp(secret) }); return r.body?.stepup; }
async function enrolTotp(key) {
  const sess = mkSession(key);
  const su = await stepupPassword(sess, key);
  const begin = await call('totp_setup_begin', { session_token: sess, stepup: su });
  const secret = begin.body?.secret;
  if (secret) secrets.add(secret);
  tick(31);
  const confirm = await call('totp_setup_confirm', { session_token: sess, stepup: su, code: secret ? totp(secret) : '000000' });
  return { sess, su, begin, secret, confirm, recovery: keep(confirm.body?.recovery_codes), stepup: confirm.body?.stepup };
}
async function enrolPasskey(key) {
  const sess = mkSession(key);
  const su = await stepupPassword(sess, key);
  const opt = await call('passkey_register_options', { session_token: sess, stepup: su });
  const dev = new Device();
  const reg = await call('passkey_register', { session_token: sess, stepup: su, ticket: opt.body?.ticket, credential: opt.body?.publicKey ? dev.create(opt.body.publicKey) : {}, label: 'Laptop' });
  return { sess, su, opt, dev, reg, recovery: keep(reg.body?.recovery_codes), stepup: reg.body?.stepup };
}
const sessionsOf = (key) => T.admin_sessions.filter((s) => s.admin_id === ids[key]).length;
const freshHour = () => tick(3700);
const freshDay = () => tick(90000);
const mailCode = (to) => { const m = mails.filter((x) => x.to === to).reverse().find((x) => /\b\d{8}\b/.test(x.html)); return m ? /\b(\d{8})\b/.exec(m.html)[1] : null; };

out('\nAdmin sign-in door: local code, in-memory database\n');

// ════════════════════════════════════════════════════════════════════════════════════════════
out('The door itself');
{
  let r = await call('ticket_info', {}, { method: 'GET' });
  check('GET is refused', r.status === 405);
  r = await call('', {}, { method: 'OPTIONS' });
  check('preflight from the site is answered', r.status === 204 && r.headers.get('access-control-allow-origin') === ORIGIN);
  r = await call('ticket_info', { ticket: 'a'.repeat(64) }, { origin: 'https://evil.example' });
  check('a page on another site is refused', r.status === 403);
  r = await call('ticket_info', { ticket: 'a'.repeat(64) }, { origin: null });
  check('no Origin (the phone app) is let through to the checks', r.status === 401);
  r = await call('x', {}, { raw: 'not json' });
  check('a body that is not JSON is refused', r.status === 400);
  r = await call('x', {}, { raw: '[1,2]' });
  check('a body that is not an object is refused', r.status === 400);
  r = await call('x', {}, { raw: 'null' });
  check('a null body is refused', r.status === 400);
  r = await call('ticket_info', { pad: 'x'.repeat(70000) });
  check('an oversized body is refused', r.status === 413);
  r = await call('drop_everything', {});
  check('an unknown action is refused', r.status === 400);
  r = await call(undefined, {});
  check('a missing action is refused', r.status === 400);
  r = await call('__proto__', {});
  check('an action named after an object internals key is refused', r.status === 400);
  r = await call('constructor', {});
  check('"constructor" is not an action', r.status === 400);
}

out('\nMissing, NULL and junk fields on every action');
{
  const ACTIONS = ['provider_signin', 'provider_signup', 'ticket_info', 'enroll_email_send', 'enroll_email_check', 'enroll_totp_begin', 'passkey_options',
    'second_step', 'security_status', 'stepup_passkey_options', 'stepup', 'totp_setup_begin', 'totp_setup_confirm', 'passkey_register_options',
    'passkey_register', 'totp_remove', 'passkey_remove', 'recovery_regenerate', 'set_require_2fa', 'reset_admin_second_step', 'identity_link', 'identity_unlink'];
  const junk = [
    {},
    { ticket: null, session_token: null, id_token: null, nonce: null, provider: null, method: null, code: null, credential: null, stepup: null, signup_token: null, admin_id: null, on: null, password: null },
    { ticket: 123, session_token: { a: 1 }, id_token: ['a'], nonce: 5, provider: 7, method: [], code: 123456, credential: 'x', stepup: {}, signup_token: 9, admin_id: 1, on: 'true', password: 1 },
    { ticket: '', session_token: '', id_token: '', nonce: '', provider: '', method: '', code: '', credential: {}, stepup: '', signup_token: '', admin_id: '', on: 1, password: '' },
    { ticket: "' or '1'='1", session_token: 'eq.*', id_token: 'a.b.c', nonce: 'n', provider: 'google', method: 'totp', code: "1' or", credential: { id: '../x', response: {} }, stepup: 'a.b', signup_token: 'a.b', admin_id: "x' or '1'='1", on: true, password: 'x' },
    { ticket: 'f'.repeat(64), session_token: 'f'.repeat(64), id_token: 'x'.repeat(5000), nonce: 'n'.repeat(500), provider: 'microsoft', method: 'sms', code: '9'.repeat(50), credential: { id: 'A'.repeat(3000), type: 'public-key', response: { clientDataJSON: 'A', attestationObject: 'A', authenticatorData: 'A', signature: 'A' } }, stepup: 'x'.repeat(3000), signup_token: 'x'.repeat(3000), admin_id: randomUUID(), on: false, password: 'p'.repeat(1000) },
  ];
  const before = JSON.stringify([T.admin_sessions.length, T.admin_totp.length, T.admin_passkeys.length, T.admin_identities.length, T.admins.length, T.admin_security_settings.length]);
  let bad = [];
  for (const a of ACTIONS) for (const [i, j] of junk.entries()) {
    const r = await call(a, j);
    if (!refused(r, [400, 401, 403])) bad.push(`${a}#${i}:${r.status}`);
  }
  check(`${ACTIONS.length} actions x ${junk.length} junk bodies: all refused with 400/401/403, never a crash`, bad.length === 0, bad.join(' '));
  check('junk changed nothing in the database', before === JSON.stringify([T.admin_sessions.length, T.admin_totp.length, T.admin_passkeys.length, T.admin_identities.length, T.admins.length, T.admin_security_settings.length]));
  check('junk issued no session', sessionsIssued === 0);
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nGoogle and Apple proofs');
{
  const S0 = sessionsIssued;
  let r = await signin(idToken('google', { sub: 'g-100', email: 'gina@gmail.com' }));
  check('a good Google proof of a linked account signs in', r.status === 200 && r.body.ok === true && typeof r.body.session_token === 'string' && r.body.admin_id === ids.glink, JSON.stringify(r.body));
  if (r.body?.session_token) secrets.add(r.body.session_token);
  const st = await call('security_status', { session_token: r.body?.session_token });
  check('the session it gave is a real one', st.status === 200 && st.body.ok === true);
  r = await signin(idToken('apple', { sub: 'a-100', email: 'abe@icloud.example' }));
  check('a good Apple proof of a linked account signs in', r.status === 200 && r.body.ok === true && r.body.admin_id === ids.alink, JSON.stringify(r.body));
  r = await signin(idToken('apple', { sub: 'a-100', aud: APPLE_APP }));
  check('the phone app\'s own Apple audience is accepted', r.status === 200 && r.body.ok === true);
  r = await signin(idToken('google', { sub: 'g-100', aud: GOOGLE_IOS }));
  check('the phone app\'s own Google audience is accepted', r.status === 200 && r.body.ok === true);
  const S1 = sessionsIssued;
  check('exactly one session per accepted proof', S1 - S0 === 4);

  const proofsBefore = T.auth_used_proofs.length;
  const hostile = [
    ['signed by another key with the same key id', idToken('google', { sub: 'g-100' }, { key: KEYS.rogue.privateKey })],
    ['not signed at all (alg none)', idToken('google', { sub: 'g-100' }, { sign: 'none', header: { alg: 'none' } })],
    ['alg RS256 with an empty signature', idToken('google', { sub: 'g-100' }, { sign: 'none' })],
    ['HMAC with the public key as the secret', idToken('google', { sub: 'g-100' }, { sign: 'hs256', header: { alg: 'HS256' } })],
    ['expired', idToken('google', { sub: 'g-100', iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 })],
    ['issued long ago but not yet expired', idToken('google', { sub: 'g-100', iat: Math.floor(Date.now() / 1000) - 1800 })],
    ['issued in the future', idToken('google', { sub: 'g-100', iat: Math.floor(Date.now() / 1000) + 3600, exp: Math.floor(Date.now() / 1000) + 7200 })],
    ['no expiry', idToken('google', { sub: 'g-100', exp: undefined })],
    ['expiry as text', idToken('google', { sub: 'g-100', exp: '99999999999' })],
    ['made for another app', idToken('google', { sub: 'g-100', aud: 'other-999.apps.googleusercontent.com' })],
    ['made for us and another app', idToken('google', { sub: 'g-100', aud: [GOOGLE_WEB, 'other-999.apps.googleusercontent.com'] })],
    ['requested by another app (azp)', idToken('google', { sub: 'g-100', azp: 'other-999.apps.googleusercontent.com' })],
    ['no audience', idToken('google', { sub: 'g-100', aud: undefined })],
    ['look-alike issuer', idToken('google', { sub: 'g-100', iss: 'https://accounts.google.com.evil.example' })],
    ['Apple issuer on a Google key', idToken('google', { sub: 'g-100', iss: 'https://appleid.apple.com' })],
    ['no nonce in the proof', idToken('google', { sub: 'g-100', nonce: undefined })],
    ['nonce in the proof is the raw value, not its hash', (() => { const raw = b64u(randomBytes(24)); return idToken('google', { sub: 'g-100', nonce: raw }, { rawNonce: raw }); })()],
    ['no subject', idToken('google', { sub: undefined, email: 'gina@gmail.com' })],
    ['empty subject', idToken('google', { sub: '', email: 'gina@gmail.com' })],
    ['subject carrying filter text', idToken('google', { sub: 'g-100&select=*' })],
    ['subject 300 characters long', idToken('google', { sub: 'g'.repeat(300) })],
    ['a made-up key id', idToken('google', { sub: 'g-100' }, { header: { kid: 'nobody-has-this' } })],
    ['key id pointing at a foreign key set (jku)', idToken('google', { sub: 'g-100' }, { key: KEYS.rogue.privateKey, header: { jku: 'https://evil.example/keys', jwk: KEYS.rogue.jwk } })],
  ];
  for (const [name, t] of hostile) {
    r = await signin(t);
    check('refused: ' + name, refused(r, [401]), `${r.status} ${JSON.stringify(r.body)}`);
  }
  // a Google proof presented as Apple, and the reverse
  let t = idToken('google', { sub: 'g-100' });
  r = await call('provider_signin', { provider: 'apple', id_token: t.id_token, nonce: t.nonce });
  check('refused: a Google proof presented as an Apple one', refused(r, [401]));
  t = idToken('apple', { sub: 'a-100', aud: GOOGLE_WEB });
  r = await signin(t);
  check('refused: an Apple proof made for another audience', refused(r, [401]));
  // wrong raw nonce for a good proof
  t = idToken('google', { sub: 'g-100' });
  r = await call('provider_signin', { provider: 'google', id_token: t.id_token, nonce: b64u(randomBytes(24)) });
  check('refused: a good proof with someone else\'s nonce', refused(r, [401]));
  // payload altered after signing
  t = idToken('google', { sub: 'g-susp' });
  const parts = t.id_token.split('.');
  const altered = [parts[0], b64u(JSON.stringify({ ...JSON.parse(Buffer.from(parts[1], 'base64url')), sub: 'g-100' })), parts[2]].join('.');
  r = await call('provider_signin', { provider: 'google', id_token: altered, nonce: t.nonce });
  check('refused: subject changed after signing', refused(r, [401]));
  check('none of the refused proofs opened a session', sessionsIssued === S1);
  check('refused proofs are not written to the used-proof list', T.auth_used_proofs.length === proofsBefore, `${T.auth_used_proofs.length} vs ${proofsBefore}`);

  // unknown key ids must not make the function hammer Google
  const f0 = jwksFetches.google;
  for (let i = 0; i < 6; i++) await signin(idToken('google', { sub: 'g-100' }, { header: { kid: 'spray-' + i } }));
  check('six unknown key ids cause at most one extra key download', jwksFetches.google - f0 <= 1, String(jwksFetches.google - f0));

  // replay
  t = idToken('google', { sub: 'g-100' });
  r = await signin(t);
  const first = r.body?.ok === true;
  r = await signin(t);
  check('a proof works once: the replay is refused', first && refused(r, [401]), `${r.status} ${JSON.stringify(r.body)}`);
  t = idToken('google', { sub: 'g-100' });
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const respell = (tok) => tok.slice(0, -1) + ALPHA[ALPHA.indexOf(tok.slice(-1)) ^ 1];   // same signature bytes, another last character
  check('(the re-spelled proof really carries the same signature)', Buffer.from(t.id_token.split('.')[2], 'base64url').equals(Buffer.from(respell(t.id_token).split('.')[2], 'base64url')) && respell(t.id_token) !== t.id_token);
  r = await call('provider_signin', { provider: 'google', id_token: respell(t.id_token), nonce: t.nonce });
  check('a proof whose signature is spelled another way is refused', refused(r, [401]));
  r = await signin(t);
  const usedOnce = r.body?.ok === true;
  r = await call('provider_signin', { provider: 'google', id_token: respell(t.id_token), nonce: t.nonce });
  check('and a used proof does not come back to life re-spelled', usedOnce && refused(r, [401]));
  t = idToken('google', { sub: 'g-100' });
  const S2 = sessionsIssued;
  const burst = await Promise.all([1, 2, 3, 4, 5].map(() => signin(t)));
  check('five copies of one proof at the same instant: one session', burst.filter((x) => x.body?.ok === true).length === 1 && sessionsIssued - S2 === 1, burst.map((x) => x.status).join(','));

  // account state
  r = await signin(idToken('google', { sub: 'g-susp' }));
  check('refused: the linked account is suspended', refused(r, [401]) && sessionsOf('susplink') === 0);
  r = await signin(idToken('google', { sub: 'g-exp' }));
  check('refused: the linked account has expired', refused(r, [401]) && sessionsOf('explink') === 0);
  // identity wins over address
  r = await signin(idToken('google', { sub: 'g-100', email: 'eve@gmail.com' }));
  check('the provider\'s own id decides, never the address in the proof', r.body?.admin_id === ids.glink && !T.admin_identities.some((i) => i.admin_id === ids.eve));

  // key service down
  tick(7 * 3600);
  jwksDown = true;
  r = await signin(idToken('google', { sub: 'g-100' }, { header: { kid: 'after-rotation' } }));
  check('Google\'s key service down: no sign-in, no crash', r.status !== 200 && r.body?.ok !== true && r.status !== 500, String(r.status));
  r = await signin(idToken('google', { sub: 'g-100' }));
  check('a short outage of the key service does not stop sign-in (keys from earlier today)', r.body?.ok === true, JSON.stringify(r.body));
  tick(25 * 3600);
  r = await signin(idToken('google', { sub: 'g-100' }));
  check('after a day without fresh keys, sign-in stops rather than trust old ones', r.status === 503 && r.body?.ok !== true, String(r.status));
  jwksDown = false;
  tick(120);
  r = await signin(idToken('google', { sub: 'g-100' }));
  check('and it recovers when the key service is back', r.body?.ok === true, JSON.stringify(r.body));
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nLinking by address (only when the provider vouches for it)');
{
  mails.length = 0;
  let r = await signin(idToken('google', { sub: 'g-eve', email: 'eve@gmail.com' }));
  check('Gmail address of an existing account: linked and signed in', r.body?.ok === true && r.body.admin_id === ids.eve && T.admin_identities.some((i) => i.admin_id === ids.eve && i.provider === 'google' && i.subject === 'g-eve'), JSON.stringify(r.body));
  check('the password still works afterwards', verifyAdminLogin('eve@gmail.com', 'pw-eve').length === 1);
  check('the account holder is told by mail', mails.some((m) => m.to === 'eve@gmail.com'));
  r = await signin(idToken('google', { sub: 'g-eve', email: 'someone-else@gmail.com' }));
  check('next time the link is found by the provider id', r.body?.admin_id === ids.eve);

  r = await signin(idToken('google', { sub: 'g-will', email: 'will@corp.example', hd: 'corp.example' }));
  check('Google Workspace address of its own domain: linked', r.body?.ok === true && r.body.admin_id === ids.will);
  const noLink = async (name, t, key, statuses = [403, 409]) => {
    const before = sessionsIssued;
    const x = await signin(t);
    check('not linked: ' + name, refused(x, statuses) && !x.body?.signup && sessionsIssued === before && !T.admin_identities.some((i) => i.admin_id === ids[key] && i.subject === JSON.parse(Buffer.from(t.id_token.split('.')[1], 'base64url')).sub), `${x.status} ${JSON.stringify(x.body)}`);
  };
  await noLink('address not verified by Google', idToken('google', { sub: 'g-x1', email: 'nora@outlook.example', email_verified: false }), 'nora');
  await noLink('verified, but neither Gmail nor Workspace', idToken('google', { sub: 'g-x2', email: 'nora@outlook.example' }), 'nora');
  await noLink('Workspace domain that is not the address\'s domain', idToken('google', { sub: 'g-x3', email: 'nora@outlook.example', hd: 'evil.example' }), 'nora');
  await noLink('unverified Gmail look-alike claim', idToken('google', { sub: 'g-x4', email: 'casey@gmail.com', email_verified: 'false' }), 'casey');
  await noLink('a pending invitation', idToken('google', { sub: 'g-x5', email: 'pat@gmail.com' }), 'pat');
  await noLink('a suspended account', idToken('google', { sub: 'g-x6', email: 'sue@gmail.com' }), 'sue');
  await noLink('the platform super admin', idToken('google', { sub: 'g-x7', email: 'root@gmail.com' }), 'root');
  await noLink('an account that already has another Google account linked', idToken('google', { sub: 'g-tia-new', email: 'tia@gmail.com' }), 'twice');
  await noLink('Apple address not verified', idToken('apple', { sub: 'a-x1', email: 'anna@me.example', email_verified: 'false' }), 'anna');
  A('ivy', 'Ivy Invited', 'ivy@gmail.com', { parent_admin_id: ids.other });   // invited, then switched to "active" by the inviter; the invitation was never accepted
  await noLink('an invited address whose invitation was never accepted (the inviter made it "active")', idToken('google', { sub: 'g-ivy', email: 'ivy@gmail.com' }), 'ivy');
  A('rootkid', 'Kid Platform', 'kid@gmail.com', { parent_admin_id: ids.root, invite_used_at: iso() });
  await noLink('an admin under the platform super admin', idToken('google', { sub: 'g-kid', email: 'kid@gmail.com' }), 'rootkid');
  A('kelly', 'Kelly Kelvin', 'kelly@gmail.com');
  await noLink('a look-alike letter that lower-cases into the address (Kelvin sign)', idToken('google', { sub: 'g-kelvin', email: '\u212Aelly@gmail.com' }), 'kelly', [403]);
  check('none of those accounts gained a link', ['nora', 'pat', 'sue', 'root'].every((k) => !T.admin_identities.some((i) => i.admin_id === ids[k])) && T.admin_identities.filter((i) => i.admin_id === ids.twice).length === 1);

  admin(ids.ivy).invite_used_at = iso();   // the invited person accepted the invitation mailed to them
  r = await signin(idToken('google', { sub: 'g-ivy', email: 'ivy@gmail.com' }));
  check('once the invitation was accepted, the invited admin is linked by address', r.body?.ok === true && r.body.admin_id === ids.ivy);
  r = await signin(idToken('apple', { sub: 'a-anna', email: 'anna@me.example' }));
  check('Apple, real verified address of an existing account: linked', r.body?.ok === true && r.body.admin_id === ids.anna);
  r = await signin(idToken('google', { sub: 'g-casey', email: 'Casey@Gmail.com' }));
  check('upper and lower case in the address do not matter', r.body?.ok === true && r.body.admin_id === ids.casey);
  r = await signin(idToken('google', { sub: 'g-under', email: 'victim_@gmail.com' }));
  check('an underscore in the address is not a wildcard', r.body?.ok !== true && !T.admin_identities.some((i) => i.admin_id === ids.under), JSON.stringify(r.body));
  r = await signin(idToken('google', { sub: 'g-pct', email: '%@gmail.com' }));
  check('a wildcard character as the address matches nobody', r.body?.ok !== true && r.body?.admin_id === undefined);
  r = await signin(idToken('google', { sub: 'g-star', email: '*@gmail.com' }));
  check('a star as the address matches nobody', r.body?.ok !== true && r.body?.admin_id === undefined);
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nNew account through Google or Apple');
{
  const adminsBefore = T.admins.length, S0 = sessionsIssued;
  let r = await signin(idToken('google', { sub: 'g-new1', email: 'nina.new@gmail.com', given_name: 'Nina', family_name: 'New' }));
  const offer = r.body?.signup;
  check('an unknown Google account is offered sign-up, nothing is created yet', r.status === 200 && r.body.ok === false && offer && offer.email === 'nina.new@gmail.com' && T.admins.length === adminsBefore && sessionsIssued === S0, JSON.stringify(r.body));
  if (offer?.token) secrets.add(offer.token);

  r = await signin(idToken('google', { sub: 'g-new2', email: 'ned@outlook.example' }));
  check('no offer when Google does not vouch for the address', refused(r, [403]) && !r.body.signup);
  r = await signin(idToken('google', { sub: 'g-new3' }));
  check('no offer without an address', refused(r, [403]) && !r.body.signup);
  r = await signin(idToken('apple', { sub: 'a-new1', email: 'x7k2@privaterelay.appleid.com', is_private_email: 'true' }));
  check('Apple "hide my email" may open a new account', r.status === 200 && r.body.signup?.email === 'x7k2@privaterelay.appleid.com');
  const appleOffer = r.body?.signup?.token;

  for (const [name, company] of [['empty', ''], ['only spaces', '   '], ['500 characters', 'x'.repeat(500)], ['a control character', 'Acme\u0000Fence'], ['not text', 42]]) {
    r = await call('provider_signup', { signup_token: offer?.token, company_name: company });
    check('company name refused: ' + name, refused(r, [400]) && T.admins.length === adminsBefore);
  }
  const [body, sig] = String(offer?.token).split('.');
  const forged = b64u(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), e: 'olivia@example.test' })) + '.' + sig;
  r = await call('provider_signup', { signup_token: forged, company_name: 'Acme' });
  check('an altered sign-up offer is refused', refused(r, [401]) && T.admins.length === adminsBefore);
  const selfSigned = body + '.' + b64u(createHmac('sha256', 'guess').update('signup.' + body).digest());
  r = await call('provider_signup', { signup_token: selfSigned, company_name: 'Acme' });
  check('an offer signed with another key is refused', refused(r, [401]) && T.admins.length === adminsBefore);
  // a step-up proof or any other sealed value is not a sign-up offer
  const stSess = mkSession('free');
  const su = await stepupPassword(stSess, 'free');
  r = await call('provider_signup', { signup_token: su, company_name: 'Acme' });
  check('a step-up proof is not accepted as a sign-up offer', refused(r, [401]) && T.admins.length === adminsBefore);

  barrier = { match: /^admins\?email=ilike\./, need: 2, waiting: [] };   // both pass the "is it taken?" check before either creates
  const two = await Promise.all([call('provider_signup', { signup_token: offer?.token, company_name: 'Nina <b>Fence</b>', first_name: 'Nina', last_name: 'New', lang: 'fr' }), call('provider_signup', { signup_token: offer?.token, company_name: 'Nina Fence 2' })]);
  barrier = null;
  const won = two.filter((x) => x.body?.ok === true);
  const made = T.admins.filter((a) => a.email === 'nina.new@gmail.com');
  check('pressing "create" twice at once makes one account', won.length === 1 && made.length === 1, two.map((x) => `${x.status}:${JSON.stringify(x.body).slice(0, 80)}`).join(' | '));
  const nina = made[0];
  if (won[0]?.body.session_token) secrets.add(won[0].body.session_token);
  check('the new account is an owner on Free, verified, with its company', nina && nina.role === 'admin' && nina.plan === 'free' && nina.verified === true && nina.status === 'active' && nina.parent_admin_id == null && T.companies.filter((c) => c.admin_id === nina.id).length === 1);
  check('it is linked to the Google account that made it', T.admin_identities.some((i) => i.admin_id === nina?.id && i.provider === 'google' && i.subject === 'g-new1'));
  check('its password cannot be guessed (random, bcrypt-shaped, never shown)', /^\$2a\$10\$[./A-Za-z0-9]{53}$/.test(nina?.password || '') && !JSON.stringify(won[0]?.body).includes(nina.password));
  check('the session it got is real', (await call('security_status', { session_token: won[0]?.body.session_token })).body?.ok === true);
  r = await call('provider_signup', { signup_token: offer?.token, company_name: 'Again' });
  check('the same offer cannot be used again, and gives no session', refused(r, [409]) && T.admins.filter((a) => a.email === 'nina.new@gmail.com').length === 1);
  r = await signin(idToken('google', { sub: 'g-new1', email: 'nina.new@gmail.com' }));
  check('the new owner signs in with Google afterwards', r.body?.ok === true && r.body.admin_id === nina?.id);

  r = await call('provider_signup', { signup_token: appleOffer, company_name: 'Relay Co', first_name: 'Rae', last_name: 'Relay' });
  check('the Apple offer creates its account too', r.body?.ok === true && T.admins.some((a) => a.email === 'x7k2@privaterelay.appleid.com'));
  if (r.body?.session_token) secrets.add(r.body.session_token);

  // an offer that outlived its ten minutes
  r = await signin(idToken('google', { sub: 'g-new9', email: 'late@gmail.com' }));
  const late = r.body?.signup?.token;
  tick(11 * 60);
  r = await call('provider_signup', { signup_token: late, company_name: 'Late Co' });
  check('an offer older than ten minutes is refused', refused(r, [401]) && !T.admins.some((a) => a.email === 'late@gmail.com'));
  // the address was taken in the meantime (somebody registered with a password)
  r = await signin(idToken('google', { sub: 'g-new10', email: 'race@gmail.com' }));
  A('racer', 'Race Winner', 'race@gmail.com');
  r = await call('provider_signup', { signup_token: r.body?.signup?.token, company_name: 'Race Co' });
  check('the address was registered meanwhile: refused, no second account', refused(r, [409]) && T.admins.filter((a) => a.email === 'race@gmail.com').length === 1);
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nSetting up an authenticator app (signed in)');
freshHour();
let tom, tina, carl;
{
  const older = mkSession('totpa');   // a session opened earlier, on another device or by somebody else
  const sess = mkSession('totpa');
  let r = await call('totp_setup_begin', { session_token: sess });
  check('set-up without a fresh proof is refused', refused(r, [401]) && T.admin_totp.length === 0);
  r = await call('stepup', { session_token: sess, method: 'password', password: 'wrong-password' });
  check('a wrong password gives no fresh proof', refused(r, [401]));
  r = await call('stepup', { session_token: sess, method: 'totp', code: '123456' });
  check('an account without a second step cannot "prove" one', refused(r, [401]));
  const su = await stepupPassword(sess, 'totpa');
  check('the right password gives a fresh proof', typeof su === 'string');
  r = await call('totp_setup_begin', { session_token: sess, stepup: su });
  const secret = r.body?.secret;
  if (secret) secrets.add(secret);
  check('set-up starts: a secret for the authenticator app', r.status === 200 && /^[A-Z2-7]{32}$/.test(secret || '') && String(r.body.otpauth_uri).startsWith('otpauth://totp/'), JSON.stringify(r.body).slice(0, 120));
  check('until confirmed, the account does not count as protected', mfaState(ids.totpa) === 'none');
  r = await call('totp_setup_confirm', { session_token: sess, stepup: su, code: String((Number(totp(secret)) + 1) % 1000000).padStart(6, '0') });
  check('a wrong confirmation code does not switch it on', refused(r, [401]) && mfaState(ids.totpa) === 'none');
  r = await call('totp_setup_confirm', { session_token: sess, stepup: su, code: totp(secret) });
  check('the right code switches it on and hands out ten recovery codes', r.body?.ok === true && mfaState(ids.totpa) === 'enrolled' && Array.isArray(r.body.recovery_codes) && r.body.recovery_codes.length === 10 && new Set(r.body.recovery_codes).size === 10, JSON.stringify(r.body).slice(0, 120));
  tom = { sess, secret, recovery: keep(r.body?.recovery_codes), stepup: r.body?.stepup };
  check('the first second step ends the other sessions of that admin; the one that did the set-up stays', (await call('security_status', { session_token: older })).status === 401 && (await call('security_status', { session_token: sess })).status === 200);
  check('recovery codes are long random codes', (tom.recovery || []).every((c) => /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/.test(c)));
  const row = T.admin_totp.find((t) => t.admin_id === ids.totpa);
  check('the secret is stored encrypted, never as given', row && /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(row.secret_enc) && !row.secret_enc.includes(secret) && row.pending_secret_enc == null);
  check('recovery codes are stored as hashes only', T.admin_recovery_codes.filter((c) => c.admin_id === ids.totpa).length === 10 && T.admin_recovery_codes.every((c) => HEX64.test(c.code_hash)));
  check('the account holder is told by mail', mails.some((m) => m.to === 'tom@example.test'));
  r = await call('stepup', { session_token: sess, method: 'password', password: 'pw-totpa' });
  check('once protected, the password alone no longer gives a fresh proof', refused(r, [401]));
  r = await call('totp_remove', { session_token: sess, stepup: su });
  check('a proof made with the password is worthless once the account is protected', refused(r, [401]) && mfaState(ids.totpa) === 'enrolled');
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nSecond step at sign-in: authenticator code');
freshHour();
{
  const S0 = sessionsOf('totpa');
  let d = passwordDoor('totpa');
  check('the password alone gives a ticket, not a session', d.ok === false && d.mfa_required === true && typeof d.ticket === 'string' && sessionsOf('totpa') === S0);
  let r = await call('ticket_info', { ticket: d.ticket });
  check('the ticket says which second steps exist', r.body?.ok === true && r.body.purpose === 'mfa' && r.body.methods?.totp === true && r.body.methods?.recovery === true && r.body.methods?.passkey === false && r.body.admin_id === undefined, JSON.stringify(r.body));
  r = await call('security_status', { session_token: d.ticket });
  check('a ticket is not a session', refused(r, [401]));
  r = await call('totp_setup_begin', { session_token: d.ticket, stepup: tom.stepup });
  check('a ticket cannot be used to change security settings', refused(r, [401]));

  for (const [name, code] of [['five digits', '12345'], ['seven digits', '1234567'], ['letters', 'abcdef'], ['empty', ''], ['null', null], ['a number', 123456], ['code with spaces', '123 456']]) {
    r = await call('second_step', { ticket: d.ticket, method: 'totp', code });
    check('malformed code refused: ' + name, refused(r, [400]));
  }
  check('malformed codes did not use up the ticket', T.auth_tickets.find((t) => t.token_hash === sha(d.ticket)).attempts === 0);

  tick(31);
  const wrong = () => String((Number(totp(tom.secret)) + 7) % 1000000).padStart(6, '0');
  let allRefused = true;
  for (let i = 0; i < 5; i++) { r = await call('second_step', { ticket: d.ticket, method: 'totp', code: wrong() }); allRefused &&= refused(r, [401]); }
  check('five wrong codes: all refused', allRefused);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret) });
  check('the sixth try is refused even with the right code (ticket spent)', refused(r, [401, 429]) && sessionsOf('totpa') === S0);
  check('wrong codes are logged', T.audit_log.some((l) => l.admin_id === ids.totpa && l.event === 'login_failed'));

  // sixth wrong guess inside 15 minutes, on a fresh ticket: the account is locked for codes
  mails.length = 0;
  d = passwordDoor('totpa');
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: wrong() });
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret) });
  check('after too many wrong codes the right code is refused too (locked)', r.status === 429 && r.body?.ok !== true && sessionsOf('totpa') === S0, `${r.status} ${JSON.stringify(r.body)}`);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret) });
  check('the lock is told by mail, once', mails.filter((m) => m.to === 'tom@example.test').length === 1, String(mails.length));
  r = await call('stepup', { session_token: tom.sess, method: 'totp', code: totp(tom.secret) });
  check('the lock also covers the "fresh proof" check for a signed-in thief', r.status === 429 && !r.body?.stepup);

  freshDay();
  d = passwordDoor('totpa');
  const code = totp(tom.secret);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code });
  check('the right code signs in', r.status === 200 && r.body.ok === true && r.body.admin_id === ids.totpa && typeof r.body.session_token === 'string' && sessionsOf('totpa') === S0 + 1, JSON.stringify(r.body));
  if (r.body?.session_token) secrets.add(r.body.session_token);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code });
  check('the same ticket cannot be used twice', refused(r, [401]));
  d = passwordDoor('totpa');
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code });
  check('the same code cannot be used twice, even on a new ticket', refused(r, [401]) && sessionsOf('totpa') === S0 + 1);
  tick(300);
  d = passwordDoor('totpa');
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret, -3) });
  check('a code from 90 seconds ago is refused', refused(r, [401]) && sessionsOf('totpa') === S0 + 1);
  d = passwordDoor('totpa');
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret, 3) });
  check('a code from 90 seconds ahead is refused', refused(r, [401]) && sessionsOf('totpa') === S0 + 1);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret, -1) });
  check('a code from the step just before is still accepted (slow typing)', r.body?.ok === true);
  if (r.body?.session_token) secrets.add(r.body.session_token);

  // two copies of one right code at the same instant on two tickets
  tick(31);
  const d1 = passwordDoor('totpa'), d2 = passwordDoor('totpa');
  const c2 = totp(tom.secret);
  const both = await Promise.all([call('second_step', { ticket: d1.ticket, method: 'totp', code: c2 }), call('second_step', { ticket: d2.ticket, method: 'totp', code: c2 })]);
  check('one code on two tickets at the same instant: one session', both.filter((x) => x.body?.ok === true).length === 1);
  both.forEach((x) => x.body?.session_token && secrets.add(x.body.session_token));

  // tickets that are not good any more, or not for this
  tick(31);
  d = passwordDoor('totpa');
  T.auth_tickets.find((t) => t.token_hash === sha(d.ticket)).expires_at = iso(Date.now() - 1000);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret) });
  check('an expired ticket is refused with the right code', refused(r, [401]));
  r = await call('second_step', { ticket: randomBytes(32).toString('hex'), method: 'totp', code: totp(tom.secret) });
  check('a made-up ticket is refused', refused(r, [401]));
}

out('\nSecond step at sign-in: recovery code');
freshHour();
{
  const S0 = sessionsOf('totpa');
  mails.length = 0;
  let d = passwordDoor('totpa');
  let r = await call('second_step', { ticket: d.ticket, method: 'recovery', code: 'AAAA-BBBB-CCCC-DDDD' });
  check('a wrong recovery code is refused', refused(r, [401]) && sessionsOf('totpa') === S0);
  r = await call('second_step', { ticket: d.ticket, method: 'recovery', code: tom.recovery[0].toLowerCase().replace(/-/g, ' ') });
  check('a recovery code signs in (typed in lower case with spaces)', r.body?.ok === true && sessionsOf('totpa') === S0 + 1, JSON.stringify(r.body));
  if (r.body?.session_token) secrets.add(r.body.session_token);
  check('its use is told by mail', mails.some((m) => m.to === 'tom@example.test'));
  d = passwordDoor('totpa');
  r = await call('second_step', { ticket: d.ticket, method: 'recovery', code: tom.recovery[0] });
  check('a recovery code works once', refused(r, [401]) && sessionsOf('totpa') === S0 + 1);
  // another account's recovery code
  tina = await enrolTotp('totpb');
  check('(second protected account set up)', tina.confirm.body?.ok === true && tina.recovery?.length === 10);
  d = passwordDoor('totpa');
  r = await call('second_step', { ticket: d.ticket, method: 'recovery', code: tina.recovery[0] });
  check('another account\'s recovery code is refused', refused(r, [401]));
  tick(31);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tina.secret) });
  check('another account\'s authenticator code is refused', refused(r, [401]) && sessionsOf('totpa') === S0 + 1);
  // the stored secret of one account moved onto another one does not work
  const rowA = T.admin_totp.find((t) => t.admin_id === ids.totpa), rowB = T.admin_totp.find((t) => t.admin_id === ids.totpb);
  const saved = rowA.secret_enc;
  rowA.secret_enc = rowB.secret_enc;
  freshHour();
  d = passwordDoor('totpa');
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tina.secret) });
  check('a stored secret copied from another account is useless (503: it cannot be opened)', r.status === 503 && r.body?.ok !== true && !r.body?.session_token, String(r.status));
  rowA.secret_enc = saved;
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nPasskeys');
freshDay();
let paula;
{
  paula = await enrolPasskey('pk');
  check('a signed-in admin adds a passkey after a fresh proof', paula.reg.body?.ok === true && T.admin_passkeys.filter((k) => k.admin_id === ids.pk).length === 1 && paula.recovery?.length === 10, JSON.stringify(paula.reg.body).slice(0, 200));
  check('only the public key is stored', (() => { const k = T.admin_passkeys.find((x) => x.admin_id === ids.pk); return k && k.credential_id === paula.dev.id && !k.public_key.includes('"d"'); })());
  let r = await call('passkey_register', { session_token: paula.sess, stepup: paula.stepup, ticket: paula.opt.body.ticket, credential: new Device().create(paula.opt.body.publicKey) });
  check('a set-up ticket works once', refused(r, [401]) && T.admin_passkeys.filter((k) => k.admin_id === ids.pk).length === 1);

  // registration attacks, each on a fresh set-up ticket
  const regAttack = async (name, make) => {
    const opt = await call('passkey_register_options', { session_token: paula.sess, stepup: paula.stepup });
    const n = T.admin_passkeys.length;
    const x = await call('passkey_register', { session_token: paula.sess, stepup: paula.stepup, ticket: opt.body?.ticket, credential: make(opt.body?.publicKey || {}) });
    check('passkey not added: ' + name, refused(x, [400, 401]) && T.admin_passkeys.length === n, `${x.status} ${JSON.stringify(x.body)}`);
  };
  await regAttack('answer to another challenge', (pk) => new Device().create(pk, { challenge: b64u(randomBytes(32)) }));
  await regAttack('made on another website', (pk) => new Device().create(pk, { origin: 'https://www.punchclock.ca.evil.example' }));
  await regAttack('made for another site id', (pk) => new Device().create(pk, { rpId: 'evil.example' }));
  await regAttack('a sign-in answer instead of a registration', (pk) => new Device().create(pk, { type: 'webauthn.get' }));
  await regAttack('no user verification (no PIN, face or fingerprint)', (pk) => new Device().create(pk, { flags: 0x41 }));
  await regAttack('a passkey that is already registered', (pk) => paula.dev.create(pk));
  {
    // another admin's set-up ticket
    const opt = await call('passkey_register_options', { session_token: paula.sess, stepup: paula.stepup });
    const tSess = mkSession('stepper'); const tSu = await stepupPassword(tSess, 'stepper');
    const x = await call('passkey_register', { session_token: tSess, stepup: tSu, ticket: opt.body.ticket, credential: new Device().create(opt.body.publicKey) });
    check('one admin\'s set-up ticket is refused for another admin', refused(x, [401]) && !T.admin_passkeys.some((k) => k.admin_id === ids.stepper));
    const d = passwordDoor('pk');
    const y = await call('passkey_register', { session_token: paula.sess, stepup: paula.stepup, ticket: d.ticket, credential: new Device().create({ challenge: b64u(randomBytes(32)) }) });
    check('a sign-in ticket is not a set-up ticket', refused(y, [401]) && T.admin_passkeys.filter((k) => k.admin_id === ids.pk).length === 1);
  }

  freshHour();
  const S0 = sessionsOf('pk');
  const start = async () => { const d = passwordDoor('pk'); const o = await call('passkey_options', { ticket: d.ticket }); return { d, o, pk: o.body?.publicKey || {} }; };
  let s = await start();
  check('sign-in: the ticket gets a passkey challenge', s.o.body?.ok === true && s.o.body.kind === 'get' && typeof s.pk.challenge === 'string' && s.pk.rpId === 'punchclock.ca' && s.pk.userVerification === 'required' && s.pk.allowCredentials?.[0]?.id === paula.dev.id, JSON.stringify(s.o.body).slice(0, 200));
  r = await call('second_step', { ticket: s.d.ticket, method: 'passkey', credential: paula.dev.get(s.pk) });
  check('the passkey signs in', r.body?.ok === true && r.body.admin_id === ids.pk && sessionsOf('pk') === S0 + 1, JSON.stringify(r.body));
  if (r.body?.session_token) secrets.add(r.body.session_token);
  const goodOld = { ticket: s.d.ticket, pk: s.pk };

  const getAttack = async (name, make) => {
    const a = await start();
    const x = await call('second_step', { ticket: a.d.ticket, method: 'passkey', credential: make(a.pk) });
    check('passkey refused: ' + name, refused(x, [400, 401]) && sessionsOf('pk') === S0 + 1, `${x.status} ${JSON.stringify(x.body)}`);
  };
  await getAttack('answer to an earlier challenge (replay)', () => paula.dev.get(goodOld.pk));
  await getAttack('signed on another website', (pk) => paula.dev.get(pk, { origin: 'https://evil.example' }));
  await getAttack('signed for another site id', (pk) => paula.dev.get(pk, { rpId: 'evil.example' }));
  await getAttack('a registration answer instead of a sign-in', (pk) => paula.dev.get(pk, { type: 'webauthn.create' }));
  await getAttack('no user verification', (pk) => paula.dev.get(pk, { flags: 0x01 }));
  await getAttack('signed by another device claiming this passkey', (pk) => new Device().get(pk, { id: paula.dev.id }));
  await getAttack('a passkey nobody registered', (pk) => new Device().get(pk));
  await getAttack('data altered after signing', (pk) => paula.dev.get(pk, { tamper: true }));
  await getAttack('counter going backwards (a copied device)', (pk) => paula.dev.get(pk, { count: 1 }));
  {
    // another admin's passkey on this admin's ticket
    const mine = await enrolPasskey('stepper');
    const a = await start();
    const x = await call('second_step', { ticket: a.d.ticket, method: 'passkey', credential: mine.dev.get(a.pk) });
    check('passkey refused: it belongs to another admin', refused(x, [401]) && sessionsOf('pk') === S0 + 1);
    // the challenge is judged once: a failed answer, then the right one on the same challenge
    const b = await start();
    await call('second_step', { ticket: b.d.ticket, method: 'passkey', credential: paula.dev.get(b.pk, { origin: 'https://evil.example' }) });
    const y = await call('second_step', { ticket: b.d.ticket, method: 'passkey', credential: paula.dev.get(b.pk, { count: 50 }) });
    check('each challenge is judged once', refused(y, [401]));
    const z = await call('second_step', { ticket: a.d.ticket, method: 'passkey', credential: paula.dev.get(a.pk) });
    check('without asking for a challenge first, nothing is accepted', refused(z, [401]));
  }
  r = await call('passkey_options', { ticket: passwordDoor('totpa').ticket });
  check('no passkey challenge for an account without passkeys', refused(r, [401]));
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nThe owner requires two-step sign-in: set-up at the next sign-in');
freshDay();
let olivia;
{
  olivia = await enrolTotp('owner');
  check('(owner has an authenticator)', olivia.confirm.body?.ok === true);
  const coSess = mkSession('co');
  // AI apps (Claude, ChatGPT) connected before the switch: each connection has tokens and a pending code of its own.
  const aiGrant = (key, o = {}) => {
    const g = withDefaults('mcp_grants', { admin_id: ids[key], ...o });
    T.mcp_grants.push(g); T.mcp_tokens.push({ grant_id: g.id, token_hash: sha('tok' + g.id), kind: 'access' }); T.mcp_auth_codes.push({ admin_id: ids[key], code_hash: sha('code' + g.id) });
    return g;
  };
  const gOwner = aiGrant('owner'), gCo = aiGrant('co'), gMgr = aiGrant('mgr'), gPat = aiGrant('pat'), gEnrolled = aiGrant('sub3'), gOther = aiGrant('othersub');
  const gOldRevoked = aiGrant('co', { client: 'chatgpt', revoked_at: iso(Date.now() - 86400e3), revoked_reason: 'user' });
  T.admin_totp.push(withDefaults('admin_totp', { admin_id: ids.sub3, secret_enc: 'v1.planted.planted0000000000000000', confirmed_at: iso() }));   // sub3 already has a second step
  let r = await call('set_require_2fa', { session_token: olivia.sess, stepup: olivia.stepup, on: true });
  check('the owner switches "require" on', r.body?.ok === true && T.admin_security_settings.some((s) => s.owner_id === ids.owner && s.require_2fa), JSON.stringify(r.body));
  const live = (g) => T.mcp_grants.find((x) => x.id === g.id).revoked_at == null;
  const tokensOf = (g) => T.mcp_tokens.filter((x) => x.grant_id === g.id).length;
  check('AI apps of admins who still have no second step are disconnected (co-admin, manager, pending invitee)', !live(gCo) && !live(gMgr) && !live(gPat));
  check('...with the reason "owner", their tokens and pending codes gone', [gCo, gMgr, gPat].every((g) => T.mcp_grants.find((x) => x.id === g.id).revoked_reason === 'owner' && tokensOf(g) === 0)
    && !T.mcp_auth_codes.some((c) => [ids.co, ids.mgr, ids.pat].includes(c.admin_id)));
  check('the owner\'s own connection, and that of an admin who already has a second step, stay', live(gOwner) && tokensOf(gOwner) === 1 && live(gEnrolled) && tokensOf(gEnrolled) === 1);
  check('another company\'s connections are never touched', live(gOther) && tokensOf(gOther) === 1 && T.mcp_auth_codes.some((c) => c.admin_id === ids.othersub));
  check('a connection revoked earlier keeps its original reason', T.mcp_grants.find((x) => x.id === gOldRevoked.id).revoked_reason === 'user');
  check('the answer says how many were disconnected, and it is logged', r.body.ai_disconnected === 3 && T.audit_log.some((l) => l.admin_id === ids.owner && l.event === 'ai_apps_revoked' && l.detail?.count === 3));
  T.admin_totp = T.admin_totp.filter((t) => t.admin_id !== ids.sub3);
  {
    // a connection that somehow appeared meanwhile is caught by pressing the switch again (the switch is idempotent)
    const late = aiGrant('mgr');
    const again = await call('set_require_2fa', { session_token: olivia.sess, stepup: olivia.stepup, on: true });
    check('pressing "require" again disconnects a connection that slipped in', again.body?.ok === true && !live(late) && again.body.ai_disconnected >= 1);
    const tmp = mkSession('co');
    const stolen = await call('set_require_2fa', { session_token: tmp, stepup: 'a.b', on: true });
    T.admin_sessions = T.admin_sessions.filter((s) => s.token !== sha(tmp));   // leave the sessions as the later tests expect them
    check('a co-admin pressing it disconnects nothing', refused(stolen, [401, 403]) && live(gOwner) && live(gOther));
  }
  check('sub-admins without a second step are signed out', (await call('security_status', { session_token: coSess })).status === 401);

  // ── the hostile case: a stolen password must not be enough to set up the thief's own second step ──
  const S0 = sessionsOf('co');
  const d = passwordDoor('co');
  check('the password alone gives a set-up ticket, not a session', d.ok === false && d.enroll === true && typeof d.ticket === 'string' && sessionsOf('co') === S0);
  r = await call('ticket_info', { ticket: d.ticket });
  check('the ticket says a mailbox code is needed first', r.body?.ok === true && r.body.purpose === 'enroll' && r.body.needs_email_code === true);
  r = await call('enroll_totp_begin', { ticket: d.ticket });
  check('without the mailbox code: no authenticator set-up', refused(r, [401]) && !r.body?.secret && !T.admin_totp.some((t) => t.admin_id === ids.co));
  r = await call('passkey_options', { ticket: d.ticket });
  check('without the mailbox code: no passkey challenge', refused(r, [401]) && !r.body?.publicKey);
  r = await call('second_step', { ticket: d.ticket, method: 'passkey', credential: new Device().create({ challenge: b64u(randomBytes(32)) }) });
  check('without the mailbox code: a home-made passkey is refused', refused(r, [401]) && !T.admin_passkeys.some((k) => k.admin_id === ids.co));
  // even with a planted half-finished set-up row, the code is refused
  T.admin_totp.push(withDefaults('admin_totp', { admin_id: ids.co, pending_secret_enc: storedSecret(ids.co, olivia.secret) }));
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(olivia.secret) });
  check('without the mailbox code: no code is accepted', refused(r, [401]) && mfaState(ids.co) === 'must_enroll' && sessionsOf('co') === S0);
  T.admin_totp = T.admin_totp.filter((t) => t.admin_id !== ids.co);
  r = await call('second_step', { ticket: d.ticket, method: 'recovery', code: olivia.recovery[0] });
  check('without the mailbox code: no recovery code is accepted', refused(r, [401]) && sessionsOf('co') === S0);
  r = await call('enroll_email_check', { ticket: d.ticket, code: '00000000' });
  check('a mailbox code cannot be checked before one was sent', refused(r, [401]));

  mails.length = 0;
  r = await call('enroll_email_send', { ticket: d.ticket, email: 'thief@evil.example', to: 'thief@evil.example' });
  check('the code goes to the account\'s own address, whatever the request says', r.body?.ok === true && mails.length === 1 && mails[0].to === 'carl@example.test' && !JSON.stringify(r.body).match(/\d{8}/), JSON.stringify(mails.map((m) => m.to)));
  check('the mail call carries the mail key, not the database key', mails[0]?.auth === 'Bearer re_test_key');
  r = await call('enroll_email_send', { ticket: d.ticket });
  check('one code per ticket: a second send is refused', refused(r, [401, 429]) && mails.length === 1);
  const good = mailCode('carl@example.test');
  const badCode = String((Number(good) + 1) % 100000000).padStart(8, '0');
  let all = true;
  for (let i = 0; i < 5; i++) { r = await call('enroll_email_check', { ticket: d.ticket, code: badCode }); all &&= refused(r, [401]); }
  r = await call('enroll_email_check', { ticket: d.ticket, code: good });
  check('five wrong mailbox codes, then the right one: refused', all && refused(r, [401]));
  r = await call('enroll_totp_begin', { ticket: d.ticket });
  check('and still no set-up on that ticket', refused(r, [401]));
  check('the thief ends with nothing: no second step, no session', mfaState(ids.co) === 'must_enroll' && sessionsOf('co') === S0);

  // ── the honest path ──
  const d2 = passwordDoor('co');
  await call('enroll_email_send', { ticket: d2.ticket });
  r = await call('enroll_email_check', { ticket: d2.ticket, code: mailCode('carl@example.test') });
  check('the right mailbox code is accepted', r.body?.ok === true);
  r = await call('ticket_info', { ticket: d2.ticket });
  check('the ticket now allows set-up', r.body?.needs_email_code === false && r.body.may_enroll === true);
  r = await call('enroll_totp_begin', { ticket: d2.ticket });
  const coSecret = r.body?.secret;
  if (coSecret) secrets.add(coSecret);
  check('set-up starts', r.body?.ok === true && /^[A-Z2-7]{32}$/.test(coSecret || ''));
  const gCoLate = aiGrant('co');   // a connection that exists when the first second step is set up
  tick(31);
  r = await call('second_step', { ticket: d2.ticket, method: 'totp', code: String((Number(totp(coSecret)) + 3) % 1000000).padStart(6, '0') });
  check('a wrong first code does not finish it', refused(r, [401]) && mfaState(ids.co) === 'must_enroll');
  check('...and disconnects nothing', live(gCoLate));
  tableDown = 'mcp_grants';
  r = await call('second_step', { ticket: d2.ticket, method: 'totp', code: totp(coSecret) });
  tableDown = null;
  check('if the AI connections cannot be cut, set-up at sign-in does not finish (503): still unprotected, no session, connection still there', refused(r, [503]) && mfaState(ids.co) === 'must_enroll' && sessionsOf('co') === S0 && live(gCoLate));
  let raceCo = null;   // a session and a connection that appear WHILE the authenticator is being switched on
  onWrite = (table) => { if (table === 'admin_totp' && !raceCo) raceCo = { s: mkSession('co'), g: aiGrant('co') }; };
  mails.length = 0;
  r = await call('second_step', { ticket: d2.ticket, method: 'totp', code: totp(coSecret) });
  check('the right code finishes set-up and signs in, with recovery codes', r.body?.ok === true && r.body.admin_id === ids.co && r.body.recovery_codes?.length === 10 && mfaState(ids.co) === 'enrolled' && sessionsOf('co') === S0 + 1, JSON.stringify(r.body).slice(0, 160));
  keep(r.body?.recovery_codes); if (r.body?.session_token) secrets.add(r.body.session_token);
  carl = { secret: coSecret };
  onWrite = null;
  check('the admin and the owner are told by mail', mails.some((m) => m.to === 'carl@example.test') && mails.some((m) => m.to === 'olivia@example.test'));
  check('...and what appeared while it was being switched on is cut too: that session is gone, that connection is cut', !!raceCo && !T.admin_sessions.some((s) => s.token === sha(raceCo.s)) && !live(raceCo.g));
  check('set-up at sign-in disconnects that admin\'s own AI apps, logs it, says so in the answer and in the mail',
    r.body.ai_disconnected === 2 && !live(gCoLate) && T.mcp_grants.find((g) => g.id === gCoLate.id).revoked_reason === 'owner' && !T.mcp_tokens.some((t) => t.grant_id === gCoLate.id)
    && live(gOwner)
    && T.audit_log.some((l) => l.admin_id === ids.co && l.event === 'ai_apps_revoked' && l.detail?.count === 1 && l.detail?.why === 'first_second_step')
    && mails.some((m) => m.to === 'carl@example.test' && /AI apps/.test(m.html)));

  // ── an old set-up ticket must never replace a second step that now exists ──
  const before = T.admin_totp.find((t) => t.admin_id === ids.sub2);
  const d3 = passwordDoor('sub2');
  await call('enroll_email_send', { ticket: d3.ticket });
  await call('enroll_email_check', { ticket: d3.ticket, code: mailCode('sam@example.test') });
  const mine = await call('enroll_totp_begin', { ticket: d3.ticket });
  if (mine.body?.secret) secrets.add(mine.body.secret);
  tick(31);
  const done = await call('second_step', { ticket: d3.ticket, method: 'totp', code: totp(mine.body.secret) });
  if (done.body?.session_token) secrets.add(done.body.session_token); keep(done.body?.recovery_codes);
  const d4 = passwordDoor('sub2');   // now an ordinary second-step ticket
  check('(second sub-admin set up; the next ticket is an ordinary one)', before === undefined && done.body?.ok === true && d4.enroll === false);
  // forge the situation: a mailbox-proven set-up ticket that is still alive for an account that is now protected
  const stale = issueTicket(ids.sub2, 'enroll', 'password');
  T.auth_tickets.find((t) => t.token_hash === sha(stale)).email_verified_at = iso();
  const confirmed = T.admin_totp.find((t) => t.admin_id === ids.sub2).secret_enc;
  r = await call('enroll_totp_begin', { ticket: stale });
  check('a left-over set-up ticket cannot start a new authenticator on a protected account', refused(r, [401]) && T.admin_totp.find((t) => t.admin_id === ids.sub2).pending_secret_enc == null);
  r = await call('passkey_options', { ticket: stale });
  check('nor a new passkey', refused(r, [401]));
  T.admin_totp.find((t) => t.admin_id === ids.sub2).pending_secret_enc = storedSecret(ids.sub2, olivia.secret);
  tick(31);
  r = await call('second_step', { ticket: stale, method: 'totp', code: totp(olivia.secret) });
  check('nor swap the confirmed authenticator for another one', refused(r, [401]) && T.admin_totp.find((t) => t.admin_id === ids.sub2).secret_enc === confirmed);
  T.admin_totp.find((t) => t.admin_id === ids.sub2).pending_secret_enc = null;

  // ── a Google-first set-up ticket needs no mailbox code (Google already proved the mailbox) ──
  link('sub3', 'google', 'g-tess', 'tess@gmail.com');
  r = await signin(idToken('google', { sub: 'g-tess', email: 'tess@gmail.com' }));
  check('Google sign-in on a must-set-up account gives a set-up ticket, not a session', r.status === 200 && r.body.ok === false && r.body.mfa_required === true && r.body.enroll === true && typeof r.body.ticket === 'string' && sessionsOf('sub3') === 0, JSON.stringify(r.body));
  const gTicket = r.body.ticket; secrets.add(gTicket);
  r = await call('enroll_email_send', { ticket: gTicket });
  check('no mailbox code is drawn for a Google-first ticket', refused(r, [401]));
  r = await call('passkey_options', { ticket: gTicket });
  check('it may set up a passkey straight away', r.body?.ok === true && r.body.kind === 'create' && r.body.publicKey?.rp?.id === 'punchclock.ca' && r.body.publicKey.authenticatorSelection?.userVerification === 'required');
  const gTess = aiGrant('sub3');
  r = await call('second_step', { ticket: gTicket, method: 'passkey', credential: new Device().create(r.body.publicKey, { challenge: b64u(randomBytes(32)) }) });
  check('a refused passkey at set-up disconnects nothing', refused(r, [401]) && live(gTess) && !T.admin_passkeys.some((k) => k.admin_id === ids.sub3));
  r = await call('passkey_options', { ticket: gTicket });
  tableDown = 'mcp_grants';
  r = await call('second_step', { ticket: gTicket, method: 'passkey', credential: new Device().create(r.body.publicKey) });
  tableDown = null;
  check('if the AI connections cannot be cut, the passkey is not saved at sign-in either (503): still unprotected, no session', refused(r, [503]) && !T.admin_passkeys.some((k) => k.admin_id === ids.sub3) && sessionsOf('sub3') === 0 && live(gTess));
  r = await call('passkey_options', { ticket: gTicket });
  const tessDev = new Device();
  r = await call('second_step', { ticket: gTicket, method: 'passkey', credential: tessDev.create(r.body.publicKey) });
  check('the new passkey finishes set-up and signs in', r.body?.ok === true && r.body.admin_id === ids.sub3 && r.body.recovery_codes?.length === 10 && sessionsOf('sub3') === 1, JSON.stringify(r.body).slice(0, 160));
  check('...and it disconnects that admin\'s own AI apps, not the owner\'s', r.body?.ai_disconnected >= 1 && !live(gTess) && T.mcp_grants.find((g) => g.id === gTess.id).revoked_reason === 'owner' && live(gOwner));
  keep(r.body?.recovery_codes); if (r.body?.session_token) secrets.add(r.body.session_token);
  r = await call('enroll_email_send', { ticket: passwordDoor('totpa').ticket });
  check('no mailbox code for an ordinary second-step ticket', refused(r, [401]));
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nSigned-in actions: who is asking comes from the session, and changes need a fresh proof');
freshDay();
{
  const sess = mkSession('stepper');
  const su = await stepupPassword(sess, 'stepper');   // stepper has a passkey from the passkey group: password is not enough
  check('a protected account gets no fresh proof from its password', su === undefined);
  // fresh proof by passkey
  const stepDev = T.admin_passkeys.find((k) => k.admin_id === ids.stepper);
  check('(stepper has a passkey)', !!stepDev);

  const expired = mkSession('free', { ms: -1000 });
  const SESSION_ACTIONS = ['security_status', 'stepup_passkey_options', 'totp_setup_begin', 'totp_setup_confirm', 'passkey_register_options', 'passkey_register',
    'totp_remove', 'passkey_remove', 'recovery_regenerate', 'set_require_2fa', 'reset_admin_second_step', 'identity_link', 'identity_unlink'];
  let bad = [];
  for (const a of SESSION_ACTIONS) {
    for (const [why, tok] of [['none', undefined], ['made up', randomBytes(32).toString('hex')], ['expired', expired], ['suspended', mkSession('sue')], ['pending invitation', mkSession('pat')], ['account expired', mkSession('explink')]]) {
      const r = await call(a, { session_token: tok, stepup: olivia.stepup, on: false, admin_id: ids.co, provider: 'google', code: '123456', passkey_id: randomUUID() });
      if (r.status !== 401 || r.body?.ok === true) bad.push(`${a}/${why}:${r.status}`);
    }
  }
  check('every signed-in action answers 401 to: no session, made up, expired, suspended, pending, account expired', bad.length === 0, bad.join(' '));

  // fresh-proof attacks against the owner's "switch off"
  const freeSess = mkSession('free');
  const freeSu = await stepupPassword(freeSess, 'free');
  const ownerSess2 = mkSession('owner');
  const live = await stepupTotp(olivia.sess, olivia.secret);   // a proof made this minute, on olivia.sess
  check('(the owner has a proof made this minute)', typeof live === 'string');
  const [pb, ps] = String(live).split('.');
  const tampered = b64u(JSON.stringify({ ...JSON.parse(Buffer.from(pb, 'base64url')), exp: Math.floor(Date.now() / 1000) + 99999 })) + '.' + ps;
  const offAttack = async (name, token, stepup) => {
    const r = await call('set_require_2fa', { session_token: token, stepup, on: false });
    check('"require" stays on: ' + name, refused(r, [401, 403]) && T.admin_security_settings.find((s) => s.owner_id === ids.owner).require_2fa === true, `${r.status} ${JSON.stringify(r.body)}`);
  };
  await offAttack('no fresh proof', olivia.sess, undefined);
  await offAttack('another admin\'s fresh proof', olivia.sess, freeSu);
  await offAttack('the owner\'s live proof presented with another of the owner\'s sessions', ownerSess2, live);
  await offAttack('a proof altered after signing', olivia.sess, tampered);
  await offAttack('a sign-up offer used as a proof', olivia.sess, b64u('{}') + '.' + b64u('x'));
  await offAttack('an old proof (older than ten minutes)', olivia.sess, olivia.stepup);   // a day has passed
  const coS = mkSession('co');
  const coSu = await stepupTotp(coS, carl.secret);
  const coTry = await call('set_require_2fa', { session_token: coS, stepup: coSu, on: false });
  check('"require" stays on: a co-admin, even with their own fresh proof (403)', typeof coSu === 'string' && coTry.status === 403 && T.admin_security_settings.find((s) => s.owner_id === ids.owner).require_2fa === true, `${coTry.status}`);
  const mgrS = mkSession('mgr');
  await offAttack('a manager', mgrS, 'x.y');

  // the owner, properly: needs the authenticator again, and a used code will not do
  let r = await call('stepup', { session_token: olivia.sess, method: 'totp', code: String((Number(totp(olivia.secret)) + 5) % 1000000).padStart(6, '0') });
  check('a wrong code gives no fresh proof', refused(r, [401]));
  const fresh = await stepupTotp(olivia.sess, olivia.secret);
  check('the right code gives a fresh proof', typeof fresh === 'string');
  r = await call('stepup', { session_token: olivia.sess, method: 'totp', code: totp(olivia.secret) });
  check('the same code does not give a second proof', refused(r, [401]));
  r = await call('stepup', { session_token: olivia.sess, method: 'recovery', code: olivia.recovery[1] });
  check('a recovery code gives a fresh proof, once', typeof r.body?.stepup === 'string' && refused(await call('stepup', { session_token: olivia.sess, method: 'recovery', code: olivia.recovery[1] }), [401]));

  // identity never comes from the request
  r = await call('set_require_2fa', { session_token: mkSession('other'), stepup: 'a.b', on: true, owner_id: ids.owner, admin_id: ids.owner, p_owner: ids.owner });
  check('naming another owner in the request changes nothing', refused(r, [401]) && !T.admin_security_settings.some((s) => s.owner_id === ids.other));
  r = await call('security_status', { session_token: olivia.sess, admin_id: ids.other });
  check('status describes the caller, not the id in the request', r.body?.ok === true && r.body.is_owner === true && r.body.require_2fa === true && r.body.totp === true && Array.isArray(r.body.team) && r.body.team.some((m) => m.id === ids.co && m.two_step === true) && r.body.team.every((m) => m.id !== ids.othersub), JSON.stringify(r.body).slice(0, 300));
  check('status never carries a secret', !/secret_enc|code_hash|public_key|password|token/.test(JSON.stringify(r.body)));
  r = await call('security_status', { session_token: mkSession('legacy') });
  check('an old account without a status value counts as active (as it does at the password door)', r.body?.ok === true);
  r = await call('security_status', { session_token: mkSession('co') });
  check('a co-admin sees their own status and no team list', r.body?.ok === true && r.body.is_owner === false && r.body.team === undefined);

  // plan and owner rules of the switch
  const fS = mkSession('free'); const fSu = await stepupPassword(fS, 'free');
  r = await call('totp_setup_begin', { session_token: fS, stepup: fSu });
  check('Free plan: adding an authenticator by choice is refused', refused(r, [403]) && r.body.error === 'plan' && !T.admin_totp.some((t) => t.admin_id === ids.free));
  r = await call('passkey_register_options', { session_token: fS, stepup: fSu });
  check('Free plan: adding a passkey by choice is refused', refused(r, [403]) && r.body.error === 'plan');
  admin(ids.totpb).plan = 'free';   // a protected Starter account drops to Free
  const tS = mkSession('totpb'); const tSu = await stepupTotp(tS, tina.secret);
  r = await call('set_require_2fa', { session_token: tS, stepup: tSu, on: true });
  check('Free plan: the "require" switch is refused', typeof tSu === 'string' && refused(r, [403]) && r.body.error === 'plan' && !T.admin_security_settings.some((s) => s.owner_id === ids.totpb));
  check('a downgrade does not remove a second step already in place', passwordDoor('totpb').mfa_required === true);
  r = await call('totp_setup_begin', { session_token: tS, stepup: tSu });
  if (r.body?.secret) secrets.add(r.body.secret);
  check('and a protected account on Free may still replace its authenticator (new phone)', r.body?.ok === true, JSON.stringify(r.body).slice(0, 80));
  T.admin_totp.find((t) => t.admin_id === ids.totpb).pending_secret_enc = null;
  const ritaS = mkSession('other'); const ritaSu = await stepupPassword(ritaS, 'other');
  r = await call('set_require_2fa', { session_token: ritaS, stepup: ritaSu, on: true });
  check('an owner without a second step cannot require one', refused(r, [409]) && r.body.error === 'owner_not_enrolled');
  r = await call('set_require_2fa', { session_token: olivia.sess, stepup: fresh, on: 'false' });
  check('"on" must be true or false', refused(r, [400]));

  // removing the last second step while it is required
  r = await call('totp_remove', { session_token: olivia.sess, stepup: fresh });
  check('the last second step cannot be removed while it is required', refused(r, [409]) && mfaState(ids.owner) === 'enrolled');
  // recovery codes: regenerate needs a fresh proof; old ones die
  r = await call('recovery_regenerate', { session_token: olivia.sess });
  check('new recovery codes need a fresh proof', refused(r, [401]));
  r = await call('recovery_regenerate', { session_token: olivia.sess, stepup: fresh });
  const newCodes = keep(r.body?.recovery_codes);
  check('new recovery codes replace the old ones', r.body?.ok === true && newCodes.length === 10 && T.admin_recovery_codes.filter((c) => c.admin_id === ids.owner).length === 10);
  freshHour();
  const d = passwordDoor('owner');
  r = await call('second_step', { ticket: d.ticket, method: 'recovery', code: olivia.recovery[2] });
  check('an old recovery code no longer works', refused(r, [401]));
  olivia.recovery = newCodes;
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nThe owner resets an admin\'s second step');
freshHour();
{
  const fresh = await stepupTotp(olivia.sess, olivia.secret);
  const ritaS = mkSession('other'); const ritaSu = await stepupPassword(ritaS, 'other');
  const snapshot = () => JSON.stringify([T.admin_totp.filter((t) => t.admin_id === ids.co), T.admin_recovery_codes.filter((c) => c.admin_id === ids.co).length, sessionsOf('co')]);
  const before = snapshot();
  let r = await call('reset_admin_second_step', { session_token: ritaS, stepup: ritaSu, admin_id: ids.co });
  check('another company\'s owner cannot reset this admin', refused(r, [403, 404]) && snapshot() === before, `${r.status}`);
  const coS = mkSession('co');
  const before2 = JSON.stringify([T.admin_totp.filter((t) => t.admin_id === ids.sub2), sessionsOf('sub2')]);
  r = await call('reset_admin_second_step', { session_token: coS, stepup: 'a.b', admin_id: ids.sub2 });
  check('a co-admin cannot reset a colleague', refused(r, [401, 403]) && before2 === JSON.stringify([T.admin_totp.filter((t) => t.admin_id === ids.sub2), sessionsOf('sub2')]));
  r = await call('reset_admin_second_step', { session_token: olivia.sess, admin_id: ids.co });
  check('the owner needs a fresh proof to reset', refused(r, [401]) && mfaState(ids.co) === 'enrolled');
  r = await call('reset_admin_second_step', { session_token: olivia.sess, stepup: fresh, admin_id: ids.othersub });
  check('the owner cannot reset an admin of another company', refused(r, [404]));
  r = await call('reset_admin_second_step', { session_token: olivia.sess, stepup: fresh, admin_id: ids.owner });
  check('the owner cannot "reset" themself this way', refused(r, [404]) && mfaState(ids.owner) === 'enrolled');
  for (const junk of ["x' or '1'='1", 'in.(' + ids.co + ')', ids.co + '&select=*', '*', '']) {
    r = await call('reset_admin_second_step', { session_token: olivia.sess, stepup: fresh, admin_id: junk });
    check('an id that is not a plain id is refused: ' + JSON.stringify(junk).slice(0, 24), refused(r, [400]) && mfaState(ids.co) === 'enrolled');
  }
  // AI apps connected under the old protection go too: a reset usually means a lost or stolen phone
  const rGrant = (key) => { const g = withDefaults('mcp_grants', { admin_id: ids[key] }); T.mcp_grants.push(g); T.mcp_tokens.push({ grant_id: g.id, token_hash: sha('rt' + g.id), kind: 'refresh' }); T.mcp_auth_codes.push({ admin_id: ids[key], code_hash: sha('rc' + g.id) }); return g; };
  const rgCo = rGrant('co'), rgSub2 = rGrant('sub2'), rgOwner = rGrant('owner');
  {
    // if the AI connections cannot be cleared: the admin is already signed out everywhere, and is still PROTECTED
    // (second step and recovery codes kept); pressing Reset again finishes the job
    tableDown = 'mcp_grants';
    const codesBefore = T.admin_recovery_codes.filter((c) => c.admin_id === ids.co).length;
    const x = await call('reset_admin_second_step', { session_token: olivia.sess, stepup: fresh, admin_id: ids.co });
    tableDown = null;
    check('a reset that cannot clear AI connections fails (503) with the admin signed out but still protected',
      refused(x, [503]) && sessionsOf('co') === 0 && mfaState(ids.co) === 'enrolled' && T.admin_recovery_codes.filter((c) => c.admin_id === ids.co).length === codesBefore);
    check('and nothing was reported as done (no "reset" log, no mail)', !T.audit_log.some((l) => l.event === 'second_step_reset' && l.detail?.target === ids.co) && !mails.some((m) => m.subject.includes('reset')));
  }
  mails.length = 0;
  r = await call('reset_admin_second_step', { session_token: olivia.sess, stepup: fresh, admin_id: ids.co });
  check('the reset disconnects that admin\'s AI apps (reason "owner", tokens and codes gone) and nobody else\'s',
    T.mcp_grants.find((g) => g.id === rgCo.id).revoked_reason === 'owner' && !T.mcp_tokens.some((t) => t.grant_id === rgCo.id) && !T.mcp_auth_codes.some((c) => c.admin_id === ids.co)
    && T.mcp_grants.find((g) => g.id === rgSub2.id).revoked_at == null && T.mcp_grants.find((g) => g.id === rgOwner.id).revoked_at == null);
  check('the owner resets their own co-admin: second step, recovery codes and sessions are gone', r.body?.ok === true && mfaState(ids.co) === 'must_enroll' && !T.admin_recovery_codes.some((c) => c.admin_id === ids.co) && sessionsOf('co') === 0 && (await call('security_status', { session_token: coS })).status === 401, JSON.stringify(r.body));
  check('the admin is told by mail', mails.some((m) => m.to === 'carl@example.test'));
  check('the reset is logged', T.audit_log.some((l) => l.event === 'second_step_reset'));
  check('after the reset the admin must prove the mailbox again', passwordDoor('co').enroll === true);
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nA first second step disconnects that admin\'s own AI apps (Claude, ChatGPT)');
freshDay();
{
  // The AI connector checks role, sites and plan on every call, not the second step: a connection made on a phished
  // password would outlive the protection that is added afterwards. So the FIRST second step cuts the person's own
  // connections (and nobody else's), before it is switched on, and says so.
  const plant = (key, o = {}) => {
    const g = withDefaults('mcp_grants', { admin_id: ids[key], ...o });
    T.mcp_grants.push(g); T.mcp_tokens.push({ grant_id: g.id, token_hash: sha('m1t' + g.id), kind: 'access' }); T.mcp_auth_codes.push({ admin_id: ids[key], code_hash: sha('m1c' + g.id) });
    return g;
  };
  const row = (g) => T.mcp_grants.find((x) => x.id === g.id);
  const live = (g) => row(g).revoked_at == null && T.mcp_tokens.some((t) => t.grant_id === g.id);
  const cut = (g) => row(g).revoked_at != null && row(g).revoked_reason === 'owner' && !T.mcp_tokens.some((t) => t.grant_id === g.id);
  const mailTo = (to) => mails.filter((m) => m.to === to);
  const logged = (key, n) => T.audit_log.some((l) => l.admin_id === ids[key] && l.event === 'ai_apps_revoked' && l.detail?.count === n && l.detail?.why === 'first_second_step');

  // ── authenticator app, set up in My Profile ──
  const sess = mkSession('m1a'); const su = await stepupPassword(sess, 'm1a');
  const gClaude = plant('m1a'), gGpt = plant('m1a', { client: 'chatgpt' });
  const gOld = plant('m1a', { revoked_at: iso(Date.now() - 86400e3), revoked_reason: 'user' });
  const gMate = plant('sub2'), gOwnerAi = plant('owner'), gOtherCo = plant('othersub');
  const begin = await call('totp_setup_begin', { session_token: sess, stepup: su });
  const secret = begin.body?.secret; if (secret) secrets.add(secret);
  tick(31);
  let r = await call('totp_setup_confirm', { session_token: sess, stepup: su, code: String((Number(totp(secret)) + 1) % 1000000).padStart(6, '0') });
  check('a wrong confirmation code disconnects nothing', refused(r, [401]) && live(gClaude) && live(gGpt) && mfaState(ids.m1a) === 'none');
  tableDown = 'mcp_grants';
  r = await call('totp_setup_confirm', { session_token: sess, stepup: su, code: totp(secret) });
  tableDown = null;
  check('if the AI connections cannot be cut, the authenticator is NOT switched on (503): nothing half done',
    refused(r, [503]) && mfaState(ids.m1a) === 'none' && live(gClaude) && live(gGpt) && !T.admin_recovery_codes.some((c) => c.admin_id === ids.m1a)
    && !mails.some((m) => m.to === 'max@example.test' && /set up/i.test(m.subject)));
  mails.length = 0;
  r = await call('totp_setup_confirm', { session_token: sess, stepup: su, code: totp(secret) });
  keep(r.body?.recovery_codes);
  check('the first authenticator is switched on', r.body?.ok === true && mfaState(ids.m1a) === 'enrolled', JSON.stringify(r.body).slice(0, 120));
  check('...and the answer says how many AI connections were disconnected', r.body?.ai_disconnected === 2, JSON.stringify(r.body).slice(0, 160));
  check('both of that admin\'s AI connections are cut (reason "owner", tokens and waiting codes gone)', cut(gClaude) && cut(gGpt) && !T.mcp_auth_codes.some((c) => c.admin_id === ids.m1a));
  check('a connection revoked earlier keeps its own reason', row(gOld).revoked_reason === 'user');
  check('nobody else\'s connection is touched: a colleague, the owner, another company', live(gMate) && live(gOwnerAi) && live(gOtherCo));
  check('it is logged', logged('m1a', 2));
  check('the person is told by mail, in both languages', mailTo('max@example.test').some((m) => /AI apps/.test(m.html) && /applications IA/.test(m.html)), JSON.stringify(mails.map((m) => m.subject)));
  // a connection made afterwards, under the protection, is left alone when another method is added
  const gLater = plant('m1a');
  const opt = await call('passkey_register_options', { session_token: sess, stepup: r.body?.stepup });
  const reg = await call('passkey_register', { session_token: sess, stepup: r.body?.stepup, ticket: opt.body?.ticket, credential: new Device().create(opt.body.publicKey) });
  keep(reg.body?.recovery_codes);
  check('adding a second method later disconnects nothing: the account is already protected', reg.body?.ok === true && reg.body.ai_disconnected === 0 && live(gLater));
  check('and it is not logged again', !T.audit_log.some((l) => l.admin_id === ids.m1a && l.event === 'ai_apps_revoked' && l.detail?.count !== 2));

  // ── passkey, set up in My Profile ──
  const sessB = mkSession('m1b'); const suB = await stepupPassword(sessB, 'm1b');
  const gB = plant('m1b');
  let o = await call('passkey_register_options', { session_token: sessB, stepup: suB });
  r = await call('passkey_register', { session_token: sessB, stepup: suB, ticket: o.body?.ticket, credential: new Device().create(o.body.publicKey, { challenge: b64u(randomBytes(32)) }) });
  check('a passkey that is refused disconnects nothing', refused(r, [400, 401]) && live(gB) && !T.admin_passkeys.some((k) => k.admin_id === ids.m1b));
  o = await call('passkey_register_options', { session_token: sessB, stepup: suB });
  tableDown = 'mcp_grants';
  r = await call('passkey_register', { session_token: sessB, stepup: suB, ticket: o.body?.ticket, credential: new Device().create(o.body.publicKey) });
  tableDown = null;
  check('if the AI connections cannot be cut, no passkey is saved (503) and the connection is still there', refused(r, [503]) && !T.admin_passkeys.some((k) => k.admin_id === ids.m1b) && live(gB));
  o = await call('passkey_register_options', { session_token: sessB, stepup: suB });
  mails.length = 0;
  r = await call('passkey_register', { session_token: sessB, stepup: suB, ticket: o.body?.ticket, credential: new Device().create(o.body.publicKey) });
  keep(r.body?.recovery_codes);
  check('the first passkey is saved and the admin\'s AI connection is cut', r.body?.ok === true && r.body.ai_disconnected === 1 && cut(gB) && logged('m1b', 1), JSON.stringify(r.body).slice(0, 160));
  check('the person is told by mail', mailTo('pia@example.test').some((m) => /AI apps/.test(m.html)));

  // ── nothing connected: nothing to say ──
  mails.length = 0;
  const none = await enrolTotp('m1c');
  check('with no AI connection nothing is disconnected, logged or mentioned', none.confirm.body?.ok === true && none.confirm.body.ai_disconnected === 0
    && !T.audit_log.some((l) => l.admin_id === ids.m1c && l.event === 'ai_apps_revoked') && mailTo('nan@example.test').length === 1 && !/AI apps|applications IA/.test(mailTo('nan@example.test')[0].html));

  // ── replacing the authenticator of an already protected admin cuts nothing (a connection made since stays) ──
  {
    const stepupNow = reg.body?.stepup;
    const b2 = await call('totp_setup_begin', { session_token: sess, stepup: stepupNow });
    const secret2 = b2.body?.secret; if (secret2) secrets.add(secret2);
    tick(31);
    const rep = await call('totp_setup_confirm', { session_token: sess, stepup: stepupNow, code: totp(secret2) });
    keep(rep.body?.recovery_codes);
    check('replacing the authenticator of a protected admin disconnects nothing', rep.body?.ok === true && rep.body.ai_disconnected === 0 && live(gLater));
  }

  // ── a sub-admin: only THEIR connections go, never the owner's ──
  const gRita = plant('other');
  const gDan = plant('m1d');
  const dan = await enrolTotp('m1d');
  keep(dan.confirm.body?.recovery_codes);
  check('a sub-admin\'s first authenticator cuts that sub-admin\'s connection and not the owner\'s', dan.confirm.body?.ok === true && dan.confirm.body.ai_disconnected === 1 && cut(gDan) && live(gRita));

  // ── something appears WHILE the second step is being switched on: a session and a connection made on the old password ──
  {
    const sessE = mkSession('m1e'); const suE = await stepupPassword(sessE, 'm1e');
    const beginE = await call('totp_setup_begin', { session_token: sessE, stepup: suE });
    const secE = beginE.body?.secret; if (secE) secrets.add(secE);
    tick(31);
    let raced = null;
    onWrite = (table) => { if (table === 'admin_totp' && !raced) raced = { s: mkSession('m1e'), g: plant('m1e') }; };
    const x = await call('totp_setup_confirm', { session_token: sessE, stepup: suE, code: totp(secE) });
    onWrite = null;
    keep(x.body?.recovery_codes);
    check('a session and a connection that appear while the authenticator is being switched on are cut as well (the set-up session stays)',
      x.body?.ok === true && !!raced && x.body.ai_disconnected === 1 && cut(raced.g) && !T.admin_sessions.some((s) => s.token === sha(raced.s))
      && (await call('security_status', { session_token: sessE })).status === 200 && live(gRita));
    const sessF = mkSession('m1f'); const suF = await stepupPassword(sessF, 'm1f');
    const optF = await call('passkey_register_options', { session_token: sessF, stepup: suF });
    let racedF = null;
    onWrite = (table) => { if (table === 'admin_passkeys' && !racedF) racedF = { s: mkSession('m1f'), g: plant('m1f') }; };
    const y = await call('passkey_register', { session_token: sessF, stepup: suF, ticket: optF.body?.ticket, credential: new Device().create(optF.body.publicKey) });
    onWrite = null;
    keep(y.body?.recovery_codes);
    check('the same while the first passkey is being saved, and the owner\'s connection is still untouched',
      y.body?.ok === true && !!racedF && y.body.ai_disconnected === 1 && cut(racedF.g) && !T.admin_sessions.some((s) => s.token === sha(racedF.s))
      && (await call('security_status', { session_token: sessF })).status === 200 && live(gRita));
  }

  // ── the REPEAT cut fails after the second step is already on: the set-up still finishes, and the gap is on record ──
  {
    const sessH = mkSession('m1h'); const suH = await stepupPassword(sessH, 'm1h');
    const gH = plant('m1h');
    const beginH = await call('totp_setup_begin', { session_token: sessH, stepup: suH });
    const secH = beginH.body?.secret; if (secH) secrets.add(secH);
    tick(31);
    mails.length = 0;
    onWrite = (table) => { if (table === 'admin_totp') tableDown = 'mcp_grants'; };   // from the moment it is switched on, the AI tables stop answering
    const w = await call('totp_setup_confirm', { session_token: sessH, stepup: suH, code: totp(secH) });
    onWrite = null; tableDown = null;
    keep(w.body?.recovery_codes);
    check('if the REPEAT cut fails once the second step is on, the set-up still finishes: ten recovery codes, the mail, the set-up session kept, the first cut already done, the gap on record',
      w.body?.ok === true && w.body.recovery_codes?.length === 10 && mfaState(ids.m1h) === 'enrolled' && cut(gH) && mailTo('hal@example.test').length >= 1
      && (await call('security_status', { session_token: sessH })).status === 200 && T.audit_log.some((l) => l.admin_id === ids.m1h && l.event === 'first_step_cut_incomplete'), JSON.stringify(w.body).slice(0, 120));
  }
  // ── the clean-up fails at different places: never "done", never half done ──
  {
    const sessG = mkSession('m1g'); const suG = await stepupPassword(sessG, 'm1g');
    const gG = plant('m1g'); const otherSess = mkSession('m1g');
    const beginG = await call('totp_setup_begin', { session_token: sessG, stepup: suG });
    const secG = beginG.body?.secret; if (secG) secrets.add(secG);
    tick(31);
    const confirmG = () => call('totp_setup_confirm', { session_token: sessG, stepup: suG, code: totp(secG) });
    tableDown = 'admin_sessions';
    let z = await confirmG();
    tableDown = null;
    check('other sessions that cannot be ended: 503, nothing switched on, the connection untouched', refused(z, [503]) && mfaState(ids.m1g) === 'none' && live(gG));
    tableDown = 'mcp_tokens';
    z = await confirmG();
    tableDown = null;
    check('a cut that fails halfway: 503, nothing switched on, the waiting sign-in codes already gone, and it is on record',
      refused(z, [503]) && mfaState(ids.m1g) === 'none' && row(gG).revoked_at != null && !T.mcp_auth_codes.some((c) => c.admin_id === ids.m1g) && logged('m1g', 1));
    z = await confirmG();
    keep(z.body?.recovery_codes);
    check('the retry finishes the set-up; nothing live is left, the other session is gone, the set-up session stays',
      z.body?.ok === true && mfaState(ids.m1g) === 'enrolled' && !live(gG) && !T.admin_sessions.some((s) => s.token === sha(otherSess)) && (await call('security_status', { session_token: sessG })).status === 200);
  }
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nConnected accounts (Settings)');
freshHour();
{
  const sess = mkSession('other');
  const su = await stepupPassword(sess, 'other');
  let t = idToken('google', { sub: 'g-rita', email: 'whatever@outlook.example', email_verified: false });
  let r = await call('identity_link', { session_token: sess, provider: 'google', id_token: t.id_token, nonce: t.nonce });
  check('linking needs a fresh proof', refused(r, [401]) && !T.admin_identities.some((i) => i.admin_id === ids.other));
  mails.length = 0;
  t = idToken('google', { sub: 'g-rita', email: 'whatever@outlook.example', email_verified: false });
  r = await call('identity_link', { session_token: sess, stepup: su, provider: 'google', id_token: t.id_token, nonce: t.nonce });
  check('a signed-in admin links any Google account of theirs, whatever its address', r.body?.ok === true && T.admin_identities.some((i) => i.admin_id === ids.other && i.subject === 'g-rita'));
  check('and is told by mail', mails.some((m) => m.to === 'rita@example.test'));
  r = await call('identity_link', { session_token: sess, stepup: su, provider: 'google', id_token: t.id_token, nonce: t.nonce });
  check('the same proof cannot be used twice here either', refused(r, [401]));
  t = idToken('google', { sub: 'g-100' });
  r = await call('identity_link', { session_token: sess, stepup: su, provider: 'google', id_token: t.id_token, nonce: t.nonce });
  check('a Google account that belongs to another admin cannot be linked', refused(r, [409]) && T.admin_identities.find((i) => i.subject === 'g-100').admin_id === ids.glink);
  t = idToken('google', { sub: 'g-100' }, { key: KEYS.rogue.privateKey });
  r = await call('identity_link', { session_token: sess, stepup: su, provider: 'apple', id_token: t.id_token, nonce: t.nonce });
  check('a forged proof links nothing', refused(r, [401]) && !T.admin_identities.some((i) => i.admin_id === ids.other && i.provider === 'apple'));
  r = await signin(idToken('google', { sub: 'g-rita' }));
  check('the linked Google account now signs in', r.body?.ok === true && r.body.admin_id === ids.other);
  t = idToken('google', { sub: 'g-rita' });
  r = await call('stepup', { session_token: sess, method: 'google', id_token: t.id_token, nonce: t.nonce });
  check('a fresh Google proof of the linked account counts as a fresh proof (no second step yet)', typeof r.body?.stepup === 'string');
  t = idToken('google', { sub: 'g-100' });
  r = await call('stepup', { session_token: sess, method: 'google', id_token: t.id_token, nonce: t.nonce });
  check('somebody else\'s Google account does not', refused(r, [401]));
  r = await call('identity_unlink', { session_token: sess, provider: 'google' });
  check('unlinking needs a fresh proof', refused(r, [401]));
  r = await call('identity_unlink', { session_token: sess, stepup: su, provider: 'google' });
  check('unlinking works, the password stays', r.body?.ok === true && !T.admin_identities.some((i) => i.admin_id === ids.other) && verifyAdminLogin('rita@example.test', 'pw-other').length === 1);
  r = await signin(idToken('google', { sub: 'g-rita' }));
  check('after unlinking, that Google account no longer opens the account', r.body?.ok !== true && r.body?.admin_id === undefined);
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nGuessing limits on the fresh-proof check');
freshDay();
{
  const sess = mkSession('eve');
  let codes = [];
  for (let i = 0; i < 12; i++) codes.push((await call('stepup', { session_token: sess, method: 'password', password: 'guess-' + i })).status);
  const r = await call('stepup', { session_token: sess, method: 'password', password: 'pw-eve' });
  check('password guesses through a stolen session are cut off', codes.slice(0, 10).every((c) => c === 401) && codes.slice(10).every((c) => c === 429) && r.status === 429 && !r.body?.stepup, codes.join(','));
  pwFails.clear();
  const tSess = mkSession('totpb');
  mails.length = 0;
  let st = [];
  for (let i = 0; i < 7; i++) st.push((await call('stepup', { session_token: tSess, method: 'totp', code: '000000' })).status);
  check('authenticator guesses through a stolen session are cut off after five', st.slice(0, 5).every((c) => c === 401) && st.slice(5).every((c) => c === 429), st.join(','));
  check('two locked guesses, one mail', mails.filter((m) => m.to === 'tina@example.test').length === 1, String(mails.length));
  let rc = [];
  freshDay();
  for (let i = 0; i < 7; i++) rc.push((await call('stepup', { session_token: tSess, method: 'recovery', code: 'AAAA-AAAA-AAAA-AAA' + 'BCDEFGH'[i] })).status);
  check('recovery-code guesses through a stolen session are cut off too', rc.slice(0, 5).every((c) => c === 401) && rc.slice(5).every((c) => c === 429), rc.join(','));
  check('an attack that goes on the next day is told again', mails.filter((m) => m.to === 'tina@example.test').length === 2, String(mails.length));
  // tickets: twenty an hour per admin
  freshDay();
  let got = 0, last = null;
  for (let i = 0; i < 22; i++) { last = await signin(idToken('google', { sub: 'g-tess' })); if (last.body?.ticket) { got++; secrets.add(last.body.ticket); } }
  check('at most twenty tickets an hour for one admin; then "too many", no session', got === 20 && last.status === 429 && last.body?.ok !== true && !last.body?.session_token, `${got} ${last.status}`);
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nWhen something is missing or down');
freshHour();
{
  dbDown = true;
  const S0 = sessionsIssued;
  let r = await signin(idToken('google', { sub: 'g-100' }));
  check('database down: Google sign-in answers 503, no session', r.status === 503 && r.body?.ok !== true && sessionsIssued === S0);
  r = await call('second_step', { ticket: 'a'.repeat(64), method: 'totp', code: '123456' });
  check('database down: second step answers 503', r.status === 503 && r.body?.ok !== true);
  r = await call('security_status', { session_token: olivia.sess });
  check('database down: signed-in actions answer 503, not "signed out"', r.status === 503);
  dbDown = false;
  tableDown = 'admin_identities';
  const idBefore = T.admin_identities.length;
  r = await signin(idToken('google', { sub: 'g-100', email: 'gina@gmail.com' }));
  check('linked-accounts table not answering: 503, and not mistaken for "no such account"', r.status === 503 && !r.body?.signup && T.admin_identities.length === idBefore, `${r.status} ${JSON.stringify(r.body)}`);
  tableDown = 'admins';
  r = await call('security_status', { session_token: olivia.sess });
  check('admins table not answering: 503, and not mistaken for "signed out"', r.status === 503, String(r.status));
  tableDown = null;

  const load = async (tag, change) => {
    const saved = { ...process.env };
    change(process.env);
    const m = await import(SRC + (SRC.includes('?') ? '&' : '?') + 'cfg=' + tag);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    return m.handler;
  };
  const noKey = await load('nokey', (e) => { delete e.TOTP_KEY_V1; });
  const sess = mkSession('casey'); const su = (await call('stepup', { session_token: sess, method: 'password', password: 'pw-casey' }, { handler: noKey })).body?.stepup;
  r = await call('totp_setup_begin', { session_token: sess, stepup: su }, { handler: noKey });
  check('no encryption key configured: authenticator set-up answers 503 and stores nothing', r.status === 503 && !T.admin_totp.some((t) => t.admin_id === ids.casey), `${r.status} ${JSON.stringify(r.body)}`);
  const shortKey = await load('shortkey', (e) => { e.TOTP_KEY_V1 = Buffer.from('too short').toString('base64'); });
  r = await call('totp_setup_begin', { session_token: sess, stepup: su }, { handler: shortKey });
  check('an encryption key of the wrong size is treated as missing', r.status === 503 && !T.admin_totp.some((t) => t.admin_id === ids.casey));
  freshHour();
  const d = passwordDoor('totpa');
  tick(31);
  r = await call('second_step', { ticket: d.ticket, method: 'totp', code: totp(tom.secret) }, { handler: noKey });
  check('no encryption key: an authenticator code is not accepted blindly', r.body?.ok !== true && !r.body?.session_token);
  const noIds = await load('noids', (e) => { delete e.GOOGLE_CLIENT_IDS; delete e.APPLE_CLIENT_IDS; });
  r = await call('provider_signin', idToken('google', { sub: 'g-100' }), { handler: noIds });
  check('no Google ids configured: Google sign-in is off (503)', r.status === 503 && r.body?.ok !== true);
  r = await call('provider_signin', idToken('apple', { sub: 'a-100' }), { handler: noIds });
  check('no Apple ids configured: Apple sign-in is off (503)', r.status === 503 && r.body?.ok !== true);
  r = await call('provider_signin', idToken('google', { sub: 'g-100', aud: '' }), { handler: noIds });
  check('and an empty audience does not slip through an empty list', r.body?.ok !== true);

  mailDown = true;
  freshHour();
  const dd = passwordDoor('co');
  r = await call('enroll_email_send', { ticket: dd.ticket });
  check('mail provider down: the mailbox code is reported as not sent', r.body?.ok !== true && r.status === 503);
  mailDown = false;
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nFresh proof by passkey, a Windows Hello passkey, and removing methods');
freshHour();
{
  const N = () => T.admin_passkeys.filter((k) => k.admin_id === ids.pk).length;
  let o = await call('stepup_passkey_options', { session_token: paula.sess });
  check('a signed-in admin with a passkey gets a challenge', o.body?.ok === true && typeof o.body.ticket === 'string' && o.body.publicKey?.allowCredentials?.length === 1, JSON.stringify(o.body).slice(0, 160));
  secrets.add(o.body?.ticket);
  let r = await call('stepup', { session_token: paula.sess, method: 'passkey', ticket: o.body?.ticket, credential: new Device().get(o.body?.publicKey || {}, { id: paula.dev.id }) });
  check('another device gives no fresh proof', refused(r, [401]));
  r = await call('stepup', { session_token: paula.sess, method: 'passkey', ticket: o.body?.ticket, credential: paula.dev.get(o.body?.publicKey || {}) });
  check('and that ticket is spent after one answer', refused(r, [401]));
  o = await call('stepup_passkey_options', { session_token: paula.sess });
  secrets.add(o.body?.ticket);
  r = await call('stepup', { session_token: mkSession('stepper'), method: 'passkey', ticket: o.body?.ticket, credential: paula.dev.get(o.body?.publicKey || {}) });
  check('a passkey challenge drawn by one admin is no use to another', refused(r, [401]));
  o = await call('stepup_passkey_options', { session_token: paula.sess });
  secrets.add(o.body?.ticket);
  r = await call('stepup', { session_token: paula.sess, method: 'passkey', ticket: o.body?.ticket, credential: paula.dev.get(o.body?.publicKey || {}) });
  const su = r.body?.stepup;
  check('the passkey gives a fresh proof', typeof su === 'string', JSON.stringify(r.body));

  const opt = await call('passkey_register_options', { session_token: paula.sess, stepup: su });
  check('the options name the passkeys already registered, so a device is not added twice', opt.body?.publicKey?.excludeCredentials?.[0]?.id === paula.dev.id);
  const hello = new Device('rsa');
  r = await call('passkey_register', { session_token: paula.sess, stepup: su, ticket: opt.body?.ticket, credential: hello.create(opt.body?.publicKey || {}), label: 'Windows Hello' });
  check('an RSA passkey (Windows Hello) can be added', r.body?.ok === true && N() === 2, JSON.stringify(r.body).slice(0, 160));
  const S0 = sessionsOf('pk');
  let d = passwordDoor('pk');
  let po = await call('passkey_options', { ticket: d.ticket });
  r = await call('second_step', { ticket: d.ticket, method: 'passkey', credential: new Device('rsa').get(po.body?.publicKey || {}, { id: hello.id }) });
  check('an RSA passkey answer signed by another key is refused', refused(r, [401]) && sessionsOf('pk') === S0);
  po = await call('passkey_options', { ticket: d.ticket });
  r = await call('second_step', { ticket: d.ticket, method: 'passkey', credential: hello.get(po.body?.publicKey || {}) });
  check('the RSA passkey signs in', r.body?.ok === true && sessionsOf('pk') === S0 + 1, JSON.stringify(r.body));
  if (r.body?.session_token) secrets.add(r.body.session_token);

  const foreign = T.admin_passkeys.find((k) => k.admin_id === ids.stepper);
  r = await call('passkey_remove', { session_token: paula.sess, stepup: su, passkey_id: foreign.id });
  check('another admin\'s passkey cannot be removed', refused(r, [404]) && T.admin_passkeys.includes(foreign));
  const mine = T.admin_passkeys.find((k) => k.admin_id === ids.pk && k.credential_id === paula.dev.id);
  r = await call('passkey_remove', { session_token: paula.sess, passkey_id: mine.id });
  check('removing a passkey needs a fresh proof', refused(r, [401]) && N() === 2);
  r = await call('passkey_remove', { session_token: paula.sess, stepup: su, passkey_id: mine.id });
  check('with one, the passkey is removed; the other one and the recovery codes stay', r.body?.ok === true && N() === 1 && T.admin_recovery_codes.some((c) => c.admin_id === ids.pk));
  // ten passkeys is the ceiling
  const before = T.admin_passkeys.length;
  for (let i = 0; i < 9; i++) T.admin_passkeys.push(withDefaults('admin_passkeys', { admin_id: ids.pk, credential_id: 'filler-' + i, public_key: '{}' }));
  r = await call('passkey_register_options', { session_token: paula.sess, stepup: su });
  check('an eleventh passkey is refused', refused(r, [409]));
  T.admin_passkeys = T.admin_passkeys.filter((k) => !String(k.credential_id).startsWith('filler-'));
  check('(fillers removed)', T.admin_passkeys.length === before);

  // Tom (not required by anyone) removes his authenticator: back to the password alone, recovery codes go too
  mails.length = 0;
  const tSu = await stepupTotp(tom.sess, tom.secret);
  r = await call('totp_remove', { session_token: tom.sess, stepup: tSu });
  check('an authenticator that nobody requires can be removed with a fresh proof', typeof tSu === 'string' && r.body?.ok === true && mfaState(ids.totpa) === 'none' && !T.admin_recovery_codes.some((c) => c.admin_id === ids.totpa), JSON.stringify(r.body));
  check('the removal is told by mail and logged', mails.some((m) => m.to === 'tom@example.test') && T.audit_log.some((l) => l.admin_id === ids.totpa && l.event === 'second_step_removed'));
  check('after that, the password alone signs in again', passwordDoor('totpa').ok === true);
}

// ════════════════════════════════════════════════════════════════════════════════════════════
out('\nThings that must never happen');
{
  check('the function never issues a session itself (no call to _issue_admin_session, no write to admin_sessions)',
    forbiddenRpc.length === 0 && !dbLog.some((l) => /_issue_admin_session/.test(l) || /^(POST|PATCH) admin_sessions/.test(l)), forbiddenRpc.join(','));
  check('it only ever draws "set-up" tickets itself; sign-in tickets come from the database door',
    dbLog.filter((l) => l.startsWith('RPC _issue_login_ticket')).every((l) => l === 'RPC _issue_login_ticket setup/session'));
  check('a set-up ticket never became a session', !T.auth_tickets.some((t) => t.purpose === 'setup' && T.audit_log.some((l) => l.event === 'login' && l.detail?.purpose === 'setup')));
  check('it called nothing outside the database, Google, Apple and the mail provider', unexpected.length === 0, unexpected.join(' '));
  const stored = JSON.stringify(T) + '\n' + logLines.join('\n') + '\n' + dbLog.filter((l) => !l.startsWith('RPC')).join('\n');
  const leaked = [...secrets].filter((s) => typeof s === 'string' && s.length >= 8 && stored.includes(s));
  check(`none of the ${secrets.size} tickets, sessions, codes, secrets and proofs handed out is stored, logged or put in a database address`, leaked.length === 0, `${leaked.length} leaked`);
  check('the database key and the encryption key are never logged or mailed', ![SERVICE_KEY, TOTP_KEY].some((k) => logLines.join('\n').includes(k) || JSON.stringify(mails).includes(k) || JSON.stringify(T).includes(k)));
  freshHour(); mails.length = 0;
  await call('enroll_email_send', { ticket: passwordDoor('mgr').ticket });
  check('a name with markup is escaped in mail', mails.length === 1 && mails[0].to === 'mia@example.test' && !mails[0].html.includes('<b>Manager</b>') && mails[0].html.includes('&lt;b&gt;Manager'));
  check('mail subjects are one line', mails.every((m) => !/[\r\n]/.test(m.subject)));
  check('every stored authenticator secret is encrypted', T.admin_totp.every((t) => [t.secret_enc, t.pending_secret_enc].every((v) => v == null || /^v\d+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v))));
  const v = mod._test;
  check('authenticator maths matches the published test values (RFC 6238)', v && (await v.totpAt(new TextEncoder().encode('12345678901234567890'), 59 / 30 | 0)) === '287082'
    && (await v.totpAt(new TextEncoder().encode('12345678901234567890'), 1111111109 / 30 | 0)) === '081804' && (await v.totpAt(new TextEncoder().encode('12345678901234567890'), 20000000000 / 30 | 0)) === '353130');
}

out(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
