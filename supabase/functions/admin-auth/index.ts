// admin-auth — Supabase Edge Function. JWT verification: OFF (every action below checks its own proof).
//
// THE ADMIN SIGN-IN DOOR for owners, co-admins and managers:
//   - Google and Apple sign-in (first step),
//   - the second step: authenticator code, passkey or recovery code,
//   - set-up of a second step, connected accounts, and the owner's actions ("require for all admins", reset).
// Employees (portal, kiosk) never come here.
//
// Rules that hold everywhere below
//   1. This function never creates a session. A session comes out of exactly two database functions:
//      _first_factor_passed (when two-step does not apply) and _login_ticket_finish (after the second step).
//      It never calls _issue_admin_session and never adds or changes a row of admin_sessions; it only ENDS
//      sessions (an owner's reset, a first second step being added, a required account left without one).
//   2. Who is asking is read from a credential the server checks: a Google / Apple proof (signature, issuer,
//      audience, time, nonce, single use), a sign-in ticket, or a session token. An id in the request is never trusted.
//   3. Every guess is counted before it is judged (the database counts ticket guesses; this function counts the
//      "fresh proof" guesses of a signed-in caller in the same table, with the same limits).
//   4. A change to security settings needs a session AND a fresh proof made in the last ten minutes: the second step
//      when the account has one, otherwise the password or a linked Google / Apple account.
//   5. A set-up ticket never touches an account that already has a second step, and a password-only set-up ticket
//      can do nothing before the code mailed to the account's own address has been entered.
//   6. Secrets: authenticator secrets are stored encrypted (AES-256-GCM, key only in this function's settings, bound
//      to the admin), recovery codes and tickets as SHA-256 hashes, passkeys as public keys. Nothing secret is logged
//      or placed in a database address.
//
// Settings (function secrets): GOOGLE_CLIENT_IDS, APPLE_CLIENT_IDS (comma separated), TOTP_KEY_V1 (32 random bytes,
// base64; keep an offline copy), TOTP_KEY_CURRENT (default 1), RESEND_API_KEY, optional WEBAUTHN_RP_ID and
// WEBAUTHN_ORIGINS. A missing setting switches its feature off (503); nothing falls back to a weaker mode.

const g = globalThis as any;
const env = (k: string): string => (g.Deno ? g.Deno.env.get(k) : g.process?.env?.[k]) || '';
const list = (v: string): string[] => v.split(',').map((s) => s.trim()).filter((s) => s.length > 0);

const BASE = env('SUPABASE_URL').replace(/\/+$/, '');
const SERVICE_KEY = env('SUPABASE_SERVICE_ROLE_KEY');
const RESEND_API_KEY = env('RESEND_API_KEY');
const FROM_EMAIL = 'PunchClock Crew <noreply@punchclock.ca>';
const SITE = 'https://www.punchclock.ca';
const ALLOWED_ORIGINS = new Set([SITE, 'https://punchclock.ca']);

type Provider = 'google' | 'apple';
const PROVIDERS: Record<Provider, { label: string; issuers: string[]; jwks: string; audiences: string[] }> = {
  google: { label: 'Google', issuers: ['https://accounts.google.com', 'accounts.google.com'], jwks: 'https://www.googleapis.com/oauth2/v3/certs', audiences: list(env('GOOGLE_CLIENT_IDS')) },
  apple: { label: 'Apple', issuers: ['https://appleid.apple.com'], jwks: 'https://appleid.apple.com/auth/keys', audiences: list(env('APPLE_CLIENT_IDS')) },
};

const RP_ID = env('WEBAUTHN_RP_ID') || 'punchclock.ca';
const RP_NAME = 'PunchClock Crew';
const WEBAUTHN_ORIGINS = new Set(list(env('WEBAUTHN_ORIGINS') || `${SITE},https://punchclock.ca`));

const MAX_BODY = 65536;
const PROOF_MAX_AGE_S = 600;          // a Google / Apple proof must have been issued in the last ten minutes
const PROOF_FUTURE_S = 300;
const STEPUP_TTL_S = 600;
const SIGNUP_TTL_S = 600;
const TOTP_WINDOW = 1;                // one 30-second step either side
const SECOND_STEP_PER_15_MIN = 5;     // same limits as _login_ticket_attempt
const SECOND_STEP_PER_DAY = 20;
const MAX_PASSKEYS = 10;
const RECOVERY_CODES = 10;
const JWKS_FRESH_MS = 6 * 3600_000;
const JWKS_RETRY_MS = 60_000;
const JWKS_MAX_STALE_MS = 24 * 3600_000;

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const TICKET_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const SUBJECT_RE = /^[A-Za-z0-9._-]{1,255}$/;
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const EMAIL_RE = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
// Where mail may go: any ordinary address held in the admins table (wider than EMAIL_RE, which decides what may be
// matched against an account by address).
const MAIL_TO_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RECOVERY_RE = /^[A-HJ-NP-Z2-9]{16}$/;

// ── small helpers ────────────────────────────────────────────────────────────────────────────
type J = Record<string, any>;
const enc = new TextEncoder();
const now = (): number => Date.now();
const nowS = (): number => Math.floor(Date.now() / 1000);
const isoAt = (ms: number): string => new Date(ms).toISOString();

class Fail {
  status: number; error: string; extra: J;
  constructor(status: number, error: string, extra: J = {}) { this.status = status; this.error = error; this.extra = extra; }
}
const fail = (status: number, error: string, extra: J = {}): never => { throw new Fail(status, error, extra); };
const bad = (): never => fail(400, 'bad_request');
const refuse = (): never => fail(401, 'refused');
const down = (): never => fail(503, 'unavailable');

function b64u(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDec(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || s.length === 0 || !B64U_RE.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}
function jsonOf(bytes: Uint8Array | null): J | null {
  if (!bytes) return null;
  try {
    const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
function safeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as any));
}
async function sha256hex(s: string): Promise<string> {
  return Array.from(await sha256(enc.encode(s)), (b) => b.toString(16).padStart(2, '0')).join('');
}
const random = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
const esc = (v: unknown): string => String(v == null ? '' : v).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c]);
const str = (v: unknown, max: number, re?: RegExp): string | null =>
  (typeof v === 'string' && v.length > 0 && v.length <= max && (!re || re.test(v)) ? v : null);
// Text a person typed (a name, a company): trimmed, bounded, no control characters.
function plainText(v: unknown, max: number): string | null {
  if (typeof v !== 'string' || /[\u0000-\u001f\u007f]/.test(v)) return null;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : null;
}
const log = (msg: string): void => { try { console.warn('[admin-auth] ' + msg); } catch { /* never breaks a request */ } };

const corsHeaders = (origin: string | null): Record<string, string> => ({
  'Cache-Control': 'no-store', 'Pragma': 'no-cache',
  'Access-Control-Allow-Origin': origin && ALLOWED_ORIGINS.has(origin) ? origin : SITE,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Max-Age': '86400', 'Vary': 'Origin',
});
function reply(obj: J, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) } });
}

// ── database (service key; every failure is "unavailable", never "allowed") ──────────────────
interface DbRes { ok: boolean; status: number; data: any }
async function db(method: string, path: string, body?: unknown, prefer?: string): Promise<DbRes> {
  if (!BASE || !SERVICE_KEY) return { ok: false, status: 0, data: null };
  try {
    const headers: Record<string, string> = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' };
    if (prefer) headers.Prefer = prefer;
    const r = await fetch(`${BASE}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data: any = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    return { ok: r.ok, status: r.status, data };
  } catch { return { ok: false, status: 0, data: null }; }
}
const q = encodeURIComponent;
// Read rows, or stop with 503.
async function rows(path: string): Promise<J[]> {
  const r = await db('GET', path);
  if (!r.ok || !Array.isArray(r.data)) down();
  return r.data as J[];
}
// Call a database function that answers with one JSON value, or stop with 503.
async function rpc(name: string, args: J): Promise<any> {
  const r = await db('POST', `rpc/${name}`, args);
  if (!r.ok) down();
  return r.data;
}
// Write and return the rows written; `null` when the database refused (a conflict, a rule), 503 when it is down.
async function write(method: string, path: string, body?: unknown, extraPrefer = ''): Promise<J[] | null> {
  const r = await db(method, path, body, 'return=representation' + (extraPrefer ? ',' + extraPrefer : ''));
  if (r.ok) return Array.isArray(r.data) ? r.data : [];
  if (r.status === 0 || r.status >= 500) down();
  return null;
}
async function audit(adminId: string | null, event: string, detail?: J): Promise<void> {
  await db('POST', 'audit_log', { admin_id: adminId, event, detail: detail ?? null }, 'return=minimal');
}
const mfaState = async (adminId: string): Promise<string> => {
  const s = await rpc('_admin_mfa_state', { p_admin: adminId });
  if (s !== 'enrolled' && s !== 'must_enroll' && s !== 'none') down();
  return s;
};

// ── sealed values: the "fresh proof" of a signed-in caller and the sign-up offer ──────────────
// "<payload>.<signature>", HMAC-SHA-256 with a key derived from the service key (which only the server holds).
// The kind is part of what is signed, so one can never stand in for the other.
let _sealKey: Promise<CryptoKey> | null = null;
function sealKey(): Promise<CryptoKey> {
  if (!_sealKey) _sealKey = crypto.subtle.importKey('raw', enc.encode('admin-auth-v1:' + SERVICE_KEY) as any, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return _sealKey;
}
async function seal(kind: 'stepup' | 'signup', payload: J, ttlS: number): Promise<string> {
  const body = b64u(enc.encode(JSON.stringify({ ...payload, exp: nowS() + ttlS })));
  const sig = b64u(new Uint8Array(await crypto.subtle.sign('HMAC', await sealKey(), enc.encode(`${kind}.${body}`) as any)));
  return `${body}.${sig}`;
}
async function unseal(kind: 'stepup' | 'signup', value: unknown): Promise<J | null> {
  if (!SERVICE_KEY || typeof value !== 'string' || value.length > 2000) return null;
  const dot = value.indexOf('.');
  if (dot < 1 || dot !== value.lastIndexOf('.')) return null;
  const body = value.slice(0, dot), sig = value.slice(dot + 1);
  const want = b64u(new Uint8Array(await crypto.subtle.sign('HMAC', await sealKey(), enc.encode(`${kind}.${body}`) as any)));
  if (!safeEq(sig, want)) return null;
  const payload = jsonOf(b64uDec(body));
  if (!payload || typeof payload.exp !== 'number' || payload.exp <= nowS()) return null;
  return payload;
}

// ── mail (to the account's own address, read from the database; text people typed is escaped) ──
async function sendMail(to: string, subject: string, html: string): Promise<boolean> {
  if (!RESEND_API_KEY || typeof to !== 'string' || to.length > 320 || !MAIL_TO_RE.test(to)) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM_EMAIL, to: [to], subject: subject.replace(/[\r\n\t]+/g, ' ').slice(0, 200), html }),
    });
    return r.ok;
  } catch { return false; }
}
function mailWrap(body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f1f5f9" style="background:#f1f5f9;">
<tr><td align="center" style="padding:40px 20px;">
<table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;width:100%;">
<tr><td align="center" style="padding-bottom:32px;font-family:Arial,sans-serif;">
<span style="font-size:22px;font-weight:700;color:#4f8ef7;"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</span>
</td></tr>
<tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:36px 32px;">
${body}
</td></tr>
<tr><td align="center" style="padding-top:28px;font-family:Arial,sans-serif;">
<p style="color:#94a3b8;font-size:12px;margin:0;">PunchClock Crew &mdash; Time &amp; Attendance Software<br>This is an automated message, please do not reply.</p>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}
const H1 = 'font-size:20px;font-weight:700;color:#1e293b;margin:0 0 8px;';
const P = 'color:#475569;font-size:15px;line-height:1.6;margin:0 0 20px;';
const SMALL = 'color:#94a3b8;font-size:13px;line-height:1.6;margin:0;';
const HR = '<hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0;">';
function codeMail(name: string, code: string): { subject: string; html: string } {
  const box = `<div style="background:#f1f5f9;border:2px solid #4f8ef7;border-radius:12px;padding:24px;text-align:center;margin-bottom:24px;">
<div style="font-family:monospace;font-size:34px;font-weight:700;color:#4f8ef7;letter-spacing:6px;">${esc(code)}</div></div>`;
  return {
    subject: 'Your PunchClock Crew confirmation code | Votre code de confirmation',
    html: mailWrap(`<h1 style="${H1}">Confirm it is you</h1>
<p style="${P}">Hi ${esc(name)}, someone signed in to your PunchClock Crew account with your password and is about to set up two-step sign-in. Enter this code on the sign-in page to continue. It expires in <strong>10 minutes</strong>.</p>
${box}
<p style="${SMALL}">If this was not you, do not share the code and change your password now: someone knows it.</p>
${HR}
<h1 style="${H1}">Confirmez que c'est bien vous</h1>
<p style="${P}">Bonjour ${esc(name)}, quelqu'un s'est connect&eacute; &agrave; votre compte PunchClock Crew avec votre mot de passe et s'appr&ecirc;te &agrave; configurer la connexion en deux &eacute;tapes. Entrez le code ci-dessus sur la page de connexion pour continuer. Il expire dans <strong>10 minutes</strong>.</p>
<p style="${SMALL}">Si ce n'&eacute;tait pas vous, ne partagez pas ce code et changez votre mot de passe maintenant&nbsp;: quelqu'un le conna&icirc;t.</p>`),
  };
}
type NoticeKind = 'enrolled' | 'removed' | 'locked' | 'linked' | 'reset' | 'recovery_used';
const NOTICES: Record<NoticeKind, { subject: string; en: [string, string]; fr: [string, string] }> = {
  enrolled: {
    subject: 'Two-step sign-in was set up | Connexion en deux étapes configurée',
    en: ['Two-step sign-in was set up', 'A second step ({what}) was added to the PunchClock Crew account of {who}. From now on, signing in asks for it after the password, Google or Apple.'],
    fr: ['Connexion en deux &eacute;tapes configur&eacute;e', 'Une deuxi&egrave;me &eacute;tape ({what}) a &eacute;t&eacute; ajout&eacute;e au compte PunchClock Crew de {who}. D&eacute;sormais, la connexion la demande apr&egrave;s le mot de passe, Google ou Apple.'],
  },
  removed: {
    subject: 'A two-step sign-in method was removed | Méthode de connexion en deux étapes retirée',
    en: ['A two-step method was removed', 'A second step ({what}) was removed from the PunchClock Crew account of {who}.'],
    fr: ['Une m&eacute;thode a &eacute;t&eacute; retir&eacute;e', 'Une deuxi&egrave;me &eacute;tape ({what}) a &eacute;t&eacute; retir&eacute;e du compte PunchClock Crew de {who}.'],
  },
  locked: {
    subject: 'Too many wrong sign-in codes | Trop de codes de connexion erronés',
    en: ['Too many wrong codes', 'Several wrong two-step codes were entered for the PunchClock Crew account of {who}, after a correct first step. Codes are paused for a while. If this was not you, change the password now.'],
    fr: ['Trop de codes erron&eacute;s', 'Plusieurs codes erron&eacute;s ont &eacute;t&eacute; entr&eacute;s pour le compte PunchClock Crew de {who}, apr&egrave;s une premi&egrave;re &eacute;tape r&eacute;ussie. Les codes sont suspendus un moment. Si ce n\'&eacute;tait pas vous, changez le mot de passe maintenant.'],
  },
  linked: {
    subject: 'A sign-in method was connected | Méthode de connexion ajoutée',
    en: ['{what} sign-in was connected', '{what} sign-in was connected to the PunchClock Crew account of {who}. Your password still works.'],
    fr: ['Connexion {what} ajout&eacute;e', 'La connexion avec {what} a &eacute;t&eacute; ajout&eacute;e au compte PunchClock Crew de {who}. Votre mot de passe fonctionne toujours.'],
  },
  reset: {
    subject: 'Your two-step sign-in was reset | Votre connexion en deux étapes a été réinitialisée',
    en: ['Your two-step sign-in was reset', 'The owner of your PunchClock Crew account reset the two-step sign-in of {who}. You were signed out everywhere; sign in again to continue.'],
    fr: ['Votre connexion en deux &eacute;tapes a &eacute;t&eacute; r&eacute;initialis&eacute;e', 'Le propri&eacute;taire de votre compte PunchClock Crew a r&eacute;initialis&eacute; la connexion en deux &eacute;tapes de {who}. Vous avez &eacute;t&eacute; d&eacute;connect&eacute; partout; reconnectez-vous pour continuer.'],
  },
  recovery_used: {
    subject: 'A recovery code was used | Un code de récupération a été utilisé',
    en: ['A recovery code was used', 'A recovery code was used to sign in to the PunchClock Crew account of {who}. Codes left: {what}.'],
    fr: ['Un code de r&eacute;cup&eacute;ration a &eacute;t&eacute; utilis&eacute;', 'Un code de r&eacute;cup&eacute;ration a servi &agrave; ouvrir le compte PunchClock Crew de {who}. Codes restants&nbsp;: {what}.'],
  },
};
// Added to the "enrolled" notice when the first second step cut that admin's AI connections.
const AI_NOTE = {
  en: 'The AI apps (Claude, ChatGPT) connected by {who} were disconnected for safety: a connection made before this protection existed could otherwise outlive it. They can connect them again from AI apps in the menu.',
  fr: 'Les applications IA (Claude, ChatGPT) connect&eacute;es par {who} ont &eacute;t&eacute; d&eacute;connect&eacute;es par s&eacute;curit&eacute;&nbsp;: une connexion faite avant cette protection pourrait lui survivre. Les connexions peuvent &ecirc;tre refaites depuis Applications IA dans le menu.',
};
const WHAT: Record<string, [string, string]> = { totp: ['authenticator app', 'application d\'authentification'], passkey: ['passkey', 'cl&eacute; d\'acc&egrave;s'] };
// Tell the admin (and, for some events, the account owner). Never blocks or fails the action it follows.
async function notify(adminId: string, kind: NoticeKind, what = '', alsoOwner = false, aiDropped = 0): Promise<void> {
  try {
    const a = (await db('GET', `admins?id=eq.${q(adminId)}&select=id,name,email,parent_admin_id&limit=1`)).data?.[0];
    if (!a) return;
    const n = NOTICES[kind];
    const whatEn = WHAT[what] ? WHAT[what][0] : esc(what), whatFr = WHAT[what] ? WHAT[what][1] : esc(what);
    const who = `<strong>${esc(a.name || a.email)}</strong>`;
    const fill = (t: string, w: string) => t.replace(/\{who\}/g, () => who).replace(/\{what\}/g, () => w);
    const aiEn = aiDropped > 0 ? `<p style="${P}">${fill(AI_NOTE.en, '')}</p>` : '', aiFr = aiDropped > 0 ? `<p style="${P}">${fill(AI_NOTE.fr, '')}</p>` : '';
    const html = mailWrap(`<h1 style="${H1}">${fill(n.en[0], whatEn)}</h1><p style="${P}">${fill(n.en[1], whatEn)}</p>${aiEn}
<p style="${SMALL}">If this was not expected, sign in at www.punchclock.ca, change the password and check Settings, Security.</p>
${HR}<h1 style="${H1}">${fill(n.fr[0], whatFr)}</h1><p style="${P}">${fill(n.fr[1], whatFr)}</p>${aiFr}
<p style="${SMALL}">Si ce n'&eacute;tait pas pr&eacute;vu, connectez-vous sur www.punchclock.ca, changez le mot de passe et v&eacute;rifiez R&eacute;glages, S&eacute;curit&eacute;.</p>`);
    await sendMail(a.email, n.subject, html);
    if (alsoOwner && a.parent_admin_id) {
      const o = (await db('GET', `admins?id=eq.${q(a.parent_admin_id)}&select=email&limit=1`)).data?.[0];
      if (o?.email) await sendMail(o.email, n.subject, html);
    }
  } catch { /* a notice is best effort */ }
}
// The lock notice goes out once a day per admin, however many locked guesses follow.
async function lockNotice(adminId: string): Promise<void> {
  try {
    const marks = `audit_log?admin_id=eq.${q(adminId)}&event=eq.second_step_lock_notice&at=gte.${q(isoAt(now() - 86400_000))}&select=id&order=id.asc&limit=1`;
    const seen = await db('GET', marks);
    if (!seen.ok || !Array.isArray(seen.data) || seen.data.length > 0) return;      // already told today
    // A marker is written only when a notice is due, so a long attack is told again every day. When several
    // locked guesses arrive together, each writes a marker and only the first one written sends.
    const mine = await db('POST', 'audit_log', { admin_id: adminId, event: 'second_step_lock_notice' }, 'return=representation');
    const first = await db('GET', marks);
    if (mine.ok && Array.isArray(mine.data) && Array.isArray(first.data) && first.data[0] && first.data[0].id === mine.data[0]?.id) await notify(adminId, 'locked', '', true);
  } catch { /* best effort */ }
}

// ── Google and Apple proofs (OpenID Connect ID tokens) ───────────────────────────────────────
const jwksCache: Record<Provider, { keys: Map<string, CryptoKey>; fetchedAt: number; triedAt: number }> = {
  google: { keys: new Map(), fetchedAt: 0, triedAt: 0 }, apple: { keys: new Map(), fetchedAt: 0, triedAt: 0 },
};
// The provider's signing key for this key id. Keys are downloaded from the provider's fixed address only (a "jku"
// or "jwk" inside the proof is ignored), kept six hours, and re-downloaded at most once a minute whatever is asked.
async function providerKey(p: Provider, kid: string): Promise<CryptoKey | 'unknown' | 'down'> {
  const c = jwksCache[p];
  // Keys that could not be refreshed for a day are dropped: better "unavailable" than trusting a key the provider
  // may have withdrawn.
  if (c.keys.size > 0 && now() - c.fetchedAt > JWKS_MAX_STALE_MS) c.keys = new Map();
  const fresh = now() - c.fetchedAt < JWKS_FRESH_MS;
  if (fresh && c.keys.has(kid)) return c.keys.get(kid)!;
  if (now() - c.triedAt < JWKS_RETRY_MS) return c.keys.get(kid) ?? 'unknown';
  c.triedAt = now();
  let ok = false;
  try {
    const r = await fetch(PROVIDERS[p].jwks, { signal: AbortSignal.timeout(5000) });
    const j = r.ok ? await r.json() : null;
    if (j && Array.isArray(j.keys)) {
      const next = new Map<string, CryptoKey>();
      for (const k of j.keys.slice(0, 20)) {
        if (!k || k.kty !== 'RSA' || typeof k.kid !== 'string' || typeof k.n !== 'string' || typeof k.e !== 'string') continue;
        if ((k.use && k.use !== 'sig') || (k.alg && k.alg !== 'RS256')) continue;
        try {
          next.set(k.kid, await crypto.subtle.importKey('jwk', { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
        } catch { /* skip a key that does not import */ }
      }
      if (next.size > 0) { c.keys = next; c.fetchedAt = now(); ok = true; }
    }
  } catch { /* handled below */ }
  if (c.keys.has(kid)) return c.keys.get(kid)!;
  return ok ? 'unknown' : 'down';
}
interface Proof { provider: Provider; sub: string; claims: J; exp: number }
// Every check must pass: shape, RS256 only, the provider's own key, issuer, audience (ours), time, nonce, subject.
// The nonce in the proof must be the SHA-256 (hex) of the raw nonce the caller sends: a proof that leaked on its
// own (a log, a redirect address) is useless without the raw value only the starting device knows.
async function verifyProof(p: Provider, token: string, rawNonce: string): Promise<Proof | 'down' | null> {
  const cfg = PROVIDERS[p];
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every((x) => B64U_RE.test(x))) return null;
  const header = jsonOf(b64uDec(parts[0]));
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 200) return null;
  if (header.typ !== undefined && header.typ !== 'JWT') return null;
  const key = await providerKey(p, header.kid);
  if (key === 'down') return 'down';
  if (key === 'unknown') return null;
  const sig = b64uDec(parts[2]);
  // One spelling per signature: base64url lets the last character vary without changing the bytes, which would
  // let one proof be presented as several "different" ones.
  if (!sig || b64u(sig) !== parts[2]) return null;
  const good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig as any, enc.encode(`${parts[0]}.${parts[1]}`) as any);
  if (!good) return null;
  const c = jsonOf(b64uDec(parts[1]));
  if (!c) return null;
  const why = ((): string | null => {
    if (typeof c.iss !== 'string' || !cfg.issuers.includes(c.iss)) return 'issuer';
    if (typeof c.aud !== 'string' || c.aud.length === 0 || !cfg.audiences.includes(c.aud)) return 'audience';
    if (c.azp !== undefined && (typeof c.azp !== 'string' || !cfg.audiences.includes(c.azp))) return 'audience';
    const t = nowS();
    if (typeof c.exp !== 'number' || !Number.isFinite(c.exp) || c.exp <= t) return 'expired';
    if (typeof c.iat !== 'number' || !Number.isFinite(c.iat) || c.iat > t + PROOF_FUTURE_S || c.iat < t - PROOF_MAX_AGE_S) return 'time';
    if (c.nbf !== undefined && (typeof c.nbf !== 'number' || c.nbf > t + PROOF_FUTURE_S)) return 'time';
    if (typeof c.sub !== 'string' || !SUBJECT_RE.test(c.sub)) return 'subject';
    return null;
  })();
  if (why === null && (typeof c.nonce !== 'string' || !safeEq(c.nonce, await sha256hex(rawNonce)))) {
    log(`${p} proof with a valid signature refused: nonce`);
    return null;
  }
  if (why !== null) { log(`${p} proof with a valid signature refused: ${why}`); return null; }
  return { provider: p, sub: c.sub, claims: c, exp: c.exp };
}
// Read, verify and use up a proof from the request. A proof works once: its hash is written first, and a second
// writer of the same hash is refused by the table's key.
async function takeProof(b: J, forced?: Provider): Promise<Proof> {
  const p = forced ?? (b.provider === 'google' || b.provider === 'apple' ? b.provider as Provider : bad());
  const token = str(b.id_token, 4096) ?? bad();
  const rawNonce = str(b.nonce, 128, NONCE_RE) ?? bad();
  if (PROVIDERS[p].audiences.length === 0) fail(503, 'not_configured');
  const proof = await verifyProof(p, token, rawNonce);
  if (proof === 'down') down();
  if (proof === null) return refuse();
  // What is remembered is the signed part (header and claims), not the spelling of the signature after it.
  const used = await db('POST', 'auth_used_proofs', { proof_hash: await sha256hex(token.slice(0, token.lastIndexOf('.'))), expires_at: isoAt(Math.max(proof.exp * 1000, now() + PROOF_MAX_AGE_S * 1000)) }, 'return=minimal');
  if (!used.ok) {
    if (used.status === 409) { log(`${p} proof replayed`); await audit(null, 'login_failed', { kind: 'provider_replay', provider: p }); refuse(); }
    down();
  }
  return proof;
}
// What the provider says about the address. "link": it vouches that this person controls the mailbox today
// (Gmail, a Google Workspace address of its own domain, or Apple's real verified address), so an existing account
// with that address may be opened. "create": good enough to open a NEW account under that address.
function addressTrust(proof: Proof): { email: string | null; link: boolean; create: boolean } {
  const c = proof.claims;
  // Plain ASCII only, checked BEFORE lower-casing: some non-ASCII letters lower-case into ASCII ones.
  const raw = typeof c.email === 'string' && c.email.length <= 254 && /^[\x21-\x7e]+$/.test(c.email) ? c.email : '';
  const email = raw.toLowerCase();
  if (!EMAIL_RE.test(email)) return { email: null, link: false, create: false };
  const verified = c.email_verified === true || c.email_verified === 'true';
  const domain = email.slice(email.indexOf('@') + 1);
  if (proof.provider === 'google') {
    const vouched = verified && (domain === 'gmail.com' || (typeof c.hd === 'string' && c.hd.toLowerCase() === domain));
    return { email, link: vouched, create: vouched };
  }
  const relay = c.is_private_email === true || c.is_private_email === 'true';
  return { email, link: verified && !relay, create: verified };
}
const findIdentity = async (p: Provider, sub: string): Promise<J | null> =>
  (await rows(`admin_identities?provider=eq.${p}&subject=eq.${q(sub)}&select=id,admin_id&limit=1`))[0] ?? null;
// Admins with exactly this address, whatever the letter case. "_" is escaped so it is not a wildcard, and the
// result is compared again here.
async function adminsByEmail(email: string): Promise<J[]> {
  const found = await rows(`admins?email=ilike.${q(email.replace(/_/g, '\\_'))}&select=id,email,verified,status,role,expires_at,parent_admin_id,invite_used_at&limit=20`);
  return found.filter((a) => typeof a.email === 'string' && a.email.toLowerCase() === email);
}
// The one door after a first step. Relays what the database decided; never decides itself.
async function afterFirstStep(adminId: string, first: Provider): Promise<J> {
  const r = await rpc('_first_factor_passed', { p_admin: adminId, p_first: first });
  if (r && r.ok === true && typeof r.session_token === 'string') return { ok: true, session_token: r.session_token, admin_id: r.admin_id };
  if (r && r.mfa_required === true && r.too_many === true) fail(429, 'too_many', { mfa_required: true, too_many: true });
  if (r && r.mfa_required === true && typeof r.ticket === 'string') return { ok: false, mfa_required: true, enroll: r.enroll === true, ticket: r.ticket };
  return refuse();
}

async function aProviderSignin(b: J): Promise<J> {
  const proof = await takeProof(b);
  const known = await findIdentity(proof.provider, proof.sub);
  if (known) {
    const out = await afterFirstStep(known.admin_id, proof.provider);
    await db('PATCH', `admin_identities?id=eq.${q(known.id)}`, { last_used_at: isoAt(now()) }, 'return=minimal');
    return out;
  }
  const trust = addressTrust(proof);
  if (!trust.email) fail(403, 'provider_email_unverified');
  const email = trust.email as string;
  const existing = await adminsByEmail(email);
  if (existing.length > 0) {
    // An account with this address exists. It is opened only when the provider vouches for the address, the match
    // is unique, and the account is an ordinary active one. Otherwise: password once, then link from Settings.
    if (!trust.link || existing.length !== 1 || existing[0].role === 'super_admin') fail(409, 'link_from_settings');
    const a = existing[0];
    if (a.parent_admin_id) {
      // A co-admin or manager row is created by whoever invited that address, and the inviter can switch it to
      // "active". It is opened by address only once the invited person has accepted the invitation mailed to them
      // (only the server sets invite_used_at); and never when it sits under the platform's super admin.
      if (!a.invite_used_at) fail(409, 'link_from_settings');
      const parent = (await rows(`admins?id=eq.${q(a.parent_admin_id)}&select=role&limit=1`))[0];
      if (!parent || parent.role === 'super_admin') fail(409, 'link_from_settings');
    }
    const active = a.verified === true && (a.status ?? 'active') === 'active' && (a.expires_at == null || Date.parse(a.expires_at) > now());
    if (!active) fail(403, 'account_not_ready');
    const linked = await write('POST', 'admin_identities', { admin_id: a.id, provider: proof.provider, subject: proof.sub, email });
    if (!linked) fail(409, 'link_from_settings');
    await audit(a.id, 'identity_linked', { provider: proof.provider, by: 'address' });
    await notify(a.id, 'linked', PROVIDERS[proof.provider].label);
    return await afterFirstStep(a.id, proof.provider);
  }
  if (!trust.create) fail(403, 'provider_email_unverified');
  // Nobody has this Google / Apple account or this address: offer sign-up. Nothing is created on a sign-in click;
  // the offer is a signed note of what was just proven, good for ten minutes.
  const c = proof.claims;
  const first = plainText(c.given_name, 60) ?? '', last = plainText(c.family_name, 60) ?? '';
  const token = await seal('signup', { p: proof.provider, s: proof.sub, e: email, fn: first, ln: last }, SIGNUP_TTL_S);
  return { ok: false, signup: { token, email, first_name: first, last_name: last } };
}

// A password nobody can know or guess for an account born from Google / Apple: shaped like a bcrypt hash (so the
// password door treats it like any other and takes the same time) but made of random characters, so no password
// hashes to it. The owner can set a real one later through "forgot password".
function unusablePassword(): string {
  const A = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const r = random(53);
  let s = '';
  for (let i = 0; i < 53; i++) s += i === 21 ? '.Oeu'[r[i] & 3] : A[r[i] & 63];
  return '$2a$10$' + s;
}
const sourceToken = (v: unknown, max: number, re: RegExp): string | null => {
  const t = typeof v === 'string' ? v.toLowerCase().replace(re, '').slice(0, max) : '';
  return t || null;
};
async function aProviderSignup(b: J): Promise<J> {
  const offer = await unseal('signup', b.signup_token);
  if (!offer || (offer.p !== 'google' && offer.p !== 'apple') || typeof offer.s !== 'string' || !SUBJECT_RE.test(offer.s)
      || typeof offer.e !== 'string' || !EMAIL_RE.test(offer.e)) return refuse();
  const provider = offer.p as Provider;
  const company = plainText(b.company_name, 120) ?? bad();
  const first = b.first_name === undefined ? (plainText(offer.fn, 60) ?? '') : (plainText(b.first_name, 60) ?? bad());
  const last = b.last_name === undefined ? (plainText(offer.ln, 60) ?? '') : (plainText(b.last_name, 60) ?? bad());
  const lang = b.lang === 'fr' ? 'fr' : 'en';
  const name = `${first} ${last}`.trim() || offer.e.slice(0, offer.e.indexOf('@'));
  if (await findIdentity(provider, offer.s)) fail(409, 'already_exists');
  if ((await adminsByEmail(offer.e)).length > 0) fail(409, 'already_exists');
  const src = b.signup_source && typeof b.signup_source === 'object' ? b.signup_source as J : {};
  const heard = typeof src.heard === 'string' && ['facebook', 'instagram', 'linkedin', 'google', 'friend', 'accountant', 'other'].includes(src.heard.toLowerCase()) ? src.heard.toLowerCase() : null;
  const made = await write('POST', 'admins', {
    name, first_name: first || name, last_name: last, email: offer.e, password: unusablePassword(), verified: true,
    role: 'admin', plan: 'free', status: 'active', lang,
    signup_utm_source: sourceToken(src.utm_source, 60, /[^a-z0-9._-]/g), signup_utm_medium: sourceToken(src.utm_medium, 60, /[^a-z0-9._-]/g),
    signup_utm_campaign: sourceToken(src.utm_campaign, 60, /[^a-z0-9._-]/g), signup_utm_content: sourceToken(src.utm_content, 60, /[^a-z0-9._-]/g),
    signup_referrer_host: sourceToken(src.referrer_host, 100, /[^a-z0-9.-]/g), signup_heard: heard,
  });
  const adminId = made?.[0]?.id;
  if (!adminId) fail(409, 'already_exists');
  // The link is what makes this single use: only one account can ever hold this Google / Apple id. Whoever loses
  // the race takes their own half-made account back out.
  const linked = await write('POST', 'admin_identities', { admin_id: adminId, provider, subject: offer.s, email: offer.e });
  if (!linked) {
    await db('DELETE', `admins?id=eq.${q(adminId)}`, undefined, 'return=minimal');
    fail(409, 'already_exists');
  }
  const co = await write('POST', 'companies', { name: company, admin_id: adminId, week_start: 'monday', payroll_frequency: 'weekly', track_overtime: false });
  await audit(adminId, 'account_created', { first: provider });
  const out = await afterFirstStep(adminId, provider);
  return { ...out, created: true, company_id: co?.[0]?.id ?? null };
}

// ── authenticator codes (RFC 6238: SHA-1, 6 digits, 30 seconds) and their encryption ─────────
async function totpAt(secret: Uint8Array, step: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', secret as any, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new Uint8Array(8);
  let n = step;
  for (let i = 7; i >= 0; i--) { msg[i] = n % 256; n = Math.floor(n / 256); }
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg as any));
  const o = h[19] & 15;
  const bin = (h[o] & 127) * 16777216 + (h[o + 1] << 16) + (h[o + 2] << 8) + h[o + 3];
  return String(bin % 1000000).padStart(6, '0');
}
// The 30-second step a code belongs to, or null. All steps of the window are computed every time.
async function matchTotp(secret: Uint8Array, code: string): Promise<number | null> {
  const cur = Math.floor(now() / 30000);
  let hit: number | null = null;
  for (let d = -TOTP_WINDOW; d <= TOTP_WINDOW; d++) {
    if (safeEq(await totpAt(secret, cur + d), code) && hit === null) hit = cur + d;
  }
  return hit;
}
// Encryption keys are read once, when the function starts: TOTP_KEY_V1..V9, each exactly 32 bytes (base64).
const TOTP_KEYS = new Map<number, Uint8Array>();
for (let v = 1; v <= 9; v++) {
  const raw = env('TOTP_KEY_V' + v).trim();
  if (!raw) continue;
  const bytes = b64uDec(raw.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  if (bytes && bytes.length === 32) TOTP_KEYS.set(v, bytes);
}
const TOTP_CURRENT = /^[1-9]$/.test(env('TOTP_KEY_CURRENT')) ? Number(env('TOTP_KEY_CURRENT')) : 1;
const totpReady = (): boolean => TOTP_KEYS.has(TOTP_CURRENT);
const aesKey = (v: number, use: 'encrypt' | 'decrypt'): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', TOTP_KEYS.get(v) as any, { name: 'AES-GCM' }, false, [use]);
// "v<key version>.<iv>.<ciphertext>". The admin's id is authenticated with it, so a ciphertext copied onto another
// admin's row does not decrypt.
async function encryptSecret(adminId: string, secret: Uint8Array): Promise<string> {
  const iv = random(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as any, additionalData: enc.encode(adminId) as any }, await aesKey(TOTP_CURRENT, 'encrypt'), secret as any);
  return `v${TOTP_CURRENT}.${b64u(iv)}.${b64u(new Uint8Array(ct))}`;
}
async function decryptSecret(adminId: string, stored: unknown): Promise<Uint8Array | null> {
  const m = typeof stored === 'string' ? /^v([1-9])\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{20,200})$/.exec(stored) : null;
  if (!m || !TOTP_KEYS.has(Number(m[1]))) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDec(m[2]) as any, additionalData: enc.encode(adminId) as any }, await aesKey(Number(m[1]), 'decrypt'), b64uDec(m[3]) as any);
    return new Uint8Array(pt);
  } catch { return null; }
}
// A stored secret that cannot be opened (its key is missing from the settings, or the row was tampered with) is
// "cannot check right now" (503), never "wrong code": the person typed nothing wrong.
const openSecret = async (adminId: string, stored: unknown): Promise<Uint8Array> =>
  (await decryptSecret(adminId, stored)) ?? fail(503, 'not_configured');
function base32(bytes: Uint8Array): string {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += A[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += A[(value << (5 - bits)) & 31];
  return out;
}
const totpRow = async (adminId: string): Promise<J | null> =>
  (await rows(`admin_totp?admin_id=eq.${q(adminId)}&select=admin_id,secret_enc,pending_secret_enc,confirmed_at,last_step&limit=1`))[0] ?? null;
// Start (or restart) a set-up: a new secret waits in pending_secret_enc. A confirmed secret is not touched.
async function beginTotp(adminId: string, email: string): Promise<J> {
  if (!totpReady()) fail(503, 'not_configured');
  const secret = random(20);
  const stored = await encryptSecret(adminId, secret);
  const saved = await write('POST', 'admin_totp?on_conflict=admin_id', { admin_id: adminId, pending_secret_enc: stored }, 'resolution=merge-duplicates');
  if (!saved || saved.length !== 1) down();
  const b32 = base32(secret);
  return { ok: true, secret: b32, otpauth_uri: `otpauth://totp/${q(RP_NAME)}:${q(email)}?secret=${b32}&issuer=${q(RP_NAME)}&algorithm=SHA1&digits=6&period=30` };
}

// ── recovery codes: 80 random bits each, shown once, stored as SHA-256 ───────────────────────
function newRecoveryCode(): string {
  const r = random(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += RECOVERY_ALPHABET[r[i] & 31] + (i % 4 === 3 && i < 15 ? '-' : '');
  return s;
}
const recoveryNormal = (v: unknown): string | null => {
  if (typeof v !== 'string' || v.length > 40) return null;
  const t = v.toUpperCase().replace(/[\s-]/g, '');
  return RECOVERY_RE.test(t) ? t : null;
};
async function replaceRecoveryCodes(adminId: string): Promise<string[] | null> {
  const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
  const hashed = await Promise.all(codes.map(async (c) => ({ admin_id: adminId, code_hash: await sha256hex(c.replace(/-/g, '')) })));
  const gone = await db('DELETE', `admin_recovery_codes?admin_id=eq.${q(adminId)}`, undefined, 'return=minimal');
  if (!gone.ok) return null;
  const put = await db('POST', 'admin_recovery_codes', hashed, 'return=minimal');
  if (!put.ok) return null;
  await audit(adminId, 'recovery_codes_generated');
  return codes;
}
const recoveryLeft = async (adminId: string): Promise<number> =>
  (await rows(`admin_recovery_codes?admin_id=eq.${q(adminId)}&used_at=is.null&select=id&limit=50`)).length;
// Codes for someone who has just set up a first second step and has none yet.
const firstRecoveryCodes = async (adminId: string): Promise<string[] | null> =>
  ((await recoveryLeft(adminId)) === 0 ? await replaceRecoveryCodes(adminId) : null);

// ── passkeys (WebAuthn): only what is needed, no library ─────────────────────────────────────
// A small CBOR reader: integers, byte and text strings, arrays, maps, true / false / null. Definite lengths only.
function cborRead(b: Uint8Array, at: number, depth = 0): [any, number] {
  if (depth > 6 || at >= b.length) throw new Error('cbor');
  const major = b[at] >> 5, info = b[at] & 31;
  let pos = at + 1, n: number;
  if (info < 24) n = info;
  else if (info === 24) { n = b[pos]; pos += 1; }
  else if (info === 25) { n = (b[pos] << 8) | b[pos + 1]; pos += 2; }
  else if (info === 26) { n = b[pos] * 16777216 + (b[pos + 1] << 16) + (b[pos + 2] << 8) + b[pos + 3]; pos += 4; }
  else throw new Error('cbor');
  if (pos > b.length || !Number.isFinite(n)) throw new Error('cbor');
  switch (major) {
    case 0: return [n, pos];
    case 1: return [-1 - n, pos];
    case 2: case 3: {
      if (pos + n > b.length) throw new Error('cbor');
      const part = b.slice(pos, pos + n);
      return [major === 2 ? part : new TextDecoder('utf-8', { fatal: true }).decode(part), pos + n];
    }
    case 4: {
      if (n > 64) throw new Error('cbor');
      const arr: any[] = [];
      for (let i = 0; i < n; i++) { const [v, p] = cborRead(b, pos, depth + 1); arr.push(v); pos = p; }
      return [arr, pos];
    }
    case 5: {
      if (n > 64) throw new Error('cbor');
      const map = new Map<any, any>();
      for (let i = 0; i < n; i++) {
        const [k, p1] = cborRead(b, pos, depth + 1);
        const [v, p2] = cborRead(b, p1, depth + 1);
        if (typeof k !== 'number' && typeof k !== 'string') throw new Error('cbor');
        map.set(k, v); pos = p2;
      }
      return [map, pos];
    }
    case 7: if (info === 20) return [false, pos]; if (info === 21) return [true, pos]; if (info === 22) return [null, pos]; throw new Error('cbor');
    default: throw new Error('cbor');
  }
}
const FLAG_UP = 0x01, FLAG_UV = 0x04, FLAG_BE = 0x08, FLAG_BS = 0x10, FLAG_AT = 0x40;
interface AuthData { rpIdHash: Uint8Array; flags: number; count: number; credId?: Uint8Array; cose?: Map<any, any> }
function parseAuthData(b: Uint8Array): AuthData | null {
  if (b.length < 37) return null;
  const out: AuthData = { rpIdHash: b.slice(0, 32), flags: b[32], count: b[33] * 16777216 + (b[34] << 16) + (b[35] << 8) + b[36] };
  if (out.flags & FLAG_AT) {
    if (b.length < 55) return null;
    const len = (b[53] << 8) | b[54];
    if (len < 1 || len > 1023 || b.length < 55 + len + 1) return null;
    out.credId = b.slice(55, 55 + len);
    try { const [cose] = cborRead(b, 55 + len); if (!(cose instanceof Map)) return null; out.cose = cose; } catch { return null; }
  }
  return out;
}
// What the browser says it signed: the right kind of ceremony, OUR challenge, and one of OUR origins.
function clientDataOk(bytes: Uint8Array | null, type: 'webauthn.create' | 'webauthn.get', challenge: string): boolean {
  const c = jsonOf(bytes);
  return !!c && c.type === type && typeof c.challenge === 'string' && safeEq(c.challenge, challenge)
    && typeof c.origin === 'string' && WEBAUTHN_ORIGINS.has(c.origin) && c.crossOrigin !== true;
}
let _rpHash: Promise<Uint8Array> | null = null;
const rpIdHash = (): Promise<Uint8Array> => (_rpHash ??= sha256(enc.encode(RP_ID)));
interface StoredKey { alg: number; jwk: J }
function importPasskey(k: StoredKey): Promise<CryptoKey> {
  return k.alg === -7
    ? crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: k.jwk.x, y: k.jwk.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    : crypto.subtle.importKey('jwk', { kty: 'RSA', n: k.jwk.n, e: k.jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}
interface Credential { id: string; response: J }
// The credential object a browser or the phone app sends (PublicKeyCredential.toJSON()).
function credentialOf(v: unknown): Credential | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const c = v as J;
  if (!str(c.id, 1400, B64U_RE) || (c.type !== undefined && c.type !== 'public-key')) return null;
  const r = c.response;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  for (const k of ['clientDataJSON', 'attestationObject', 'authenticatorData', 'signature']) {
    if (r[k] !== undefined && !str(r[k], 16000, B64U_RE)) return null;
  }
  if (!r.clientDataJSON) return null;
  return { id: c.id, response: r };
}
interface NewPasskey { credential_id: string; public_key: string; sign_count: number; backup_eligible: boolean; backup_state: boolean; transports: string[] }
// A registration answer. Attestation is not asked for ("none"): what matters is that the key was made for OUR site,
// on OUR challenge, with the user present and verified (PIN, face or fingerprint).
async function verifyRegistration(cred: Credential, challenge: string): Promise<NewPasskey | null> {
  try {
    if (!clientDataOk(b64uDec(cred.response.clientDataJSON), 'webauthn.create', challenge)) return null;
    const attBytes = b64uDec(cred.response.attestationObject);
    if (!attBytes) return null;
    const [att] = cborRead(attBytes, 0);
    if (!(att instanceof Map) || !(att.get('authData') instanceof Uint8Array)) return null;
    const ad = parseAuthData(att.get('authData'));
    if (!ad || !ad.credId || !ad.cose) return null;
    if (!sameBytes(ad.rpIdHash, await rpIdHash())) return null;
    if (!(ad.flags & FLAG_UP) || !(ad.flags & FLAG_UV)) return null;          // present, and verified by PIN, face or fingerprint
    if ((ad.flags & FLAG_BS) && !(ad.flags & FLAG_BE)) return null;
    const credentialId = b64u(ad.credId);
    if (!safeEq(credentialId, cred.id)) return null;
    const kty = ad.cose.get(1), alg = ad.cose.get(3);
    let key: StoredKey;
    if (kty === 2 && alg === -7 && ad.cose.get(-1) === 1) {
      const x = ad.cose.get(-2), y = ad.cose.get(-3);
      if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) return null;
      key = { alg: -7, jwk: { x: b64u(x), y: b64u(y) } };
    } else if (kty === 3 && alg === -257) {
      const n = ad.cose.get(-1), e = ad.cose.get(-2);
      if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length < 256 || n.length > 1024 || e.length < 1 || e.length > 8) return null;
      key = { alg: -257, jwk: { n: b64u(n), e: b64u(e) } };
    } else return null;
    await importPasskey(key);   // refuses a point that is not on the curve, or a malformed key
    const known = ['usb', 'nfc', 'ble', 'internal', 'hybrid', 'smart-card'];
    const transports = Array.isArray(cred.response.transports) ? cred.response.transports.filter((t: unknown) => typeof t === 'string' && known.includes(t)).slice(0, 6) : [];
    return { credential_id: credentialId, public_key: JSON.stringify(key), sign_count: ad.count, backup_eligible: !!(ad.flags & FLAG_BE), backup_state: !!(ad.flags & FLAG_BS), transports };
  } catch { return null; }
}
// An ECDSA signature arrives as ASN.1 DER; WebCrypto wants r and s as two 32-byte numbers.
function derToRaw(d: Uint8Array): Uint8Array | null {
  if (d.length < 8 || d[0] !== 0x30) return null;
  let p = 2;
  if (d[1] & 0x80) { if (d[1] !== 0x81) return null; p = 3; }
  const out = new Uint8Array(64);
  for (let i = 0; i < 2; i++) {
    if (d[p] !== 0x02) return null;
    const len = d[p + 1];
    let part = d.slice(p + 2, p + 2 + len);
    if (part.length !== len || len === 0) return null;
    p += 2 + len;
    while (part.length > 32 && part[0] === 0) part = part.slice(1);
    if (part.length > 32) return null;
    out.set(part, i * 32 + (32 - part.length));
  }
  return p === d.length ? out : null;
}
// A sign-in answer for one stored passkey. Returns the device's new counter, or null.
async function verifyAssertion(cred: Credential, challenge: string, row: J): Promise<number | null> {
  try {
    if (!safeEq(cred.id, String(row.credential_id))) return null;
    const cdBytes = b64uDec(cred.response.clientDataJSON);
    if (!clientDataOk(cdBytes, 'webauthn.get', challenge)) return null;
    const adBytes = b64uDec(cred.response.authenticatorData), sig = b64uDec(cred.response.signature);
    if (!adBytes || !sig || !cdBytes) return null;
    const ad = parseAuthData(adBytes);
    if (!ad || !sameBytes(ad.rpIdHash, await rpIdHash())) return null;
    if (!(ad.flags & FLAG_UP) || !(ad.flags & FLAG_UV)) return null;          // and again at every sign-in
    const stored = JSON.parse(String(row.public_key)) as StoredKey;
    if (!stored || (stored.alg !== -7 && stored.alg !== -257) || !stored.jwk) return null;
    const key = await importPasskey(stored);
    const cdHash = await sha256(cdBytes);
    const signed = new Uint8Array(adBytes.length + 32);
    signed.set(adBytes, 0); signed.set(cdHash, adBytes.length);
    let good = false;
    if (stored.alg === -7) {
      const raw = derToRaw(sig);
      good = !!raw && await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw as any, signed as any);
    } else good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig as any, signed as any);
    if (!good) return null;
    // A device that counts must count upwards (a copy of the key would fall behind). Synced passkeys stay at 0.
    const before = Number(row.sign_count) || 0;
    if ((ad.count > 0 || before > 0) && ad.count <= before) { log('passkey counter did not advance'); return null; }
    return ad.count;
  } catch { return null; }
}
// Move the stored counter forward, only from the value just checked (two answers cannot both win).
async function bumpCounter(row: J, count: number): Promise<boolean> {
  const before = Number(row.sign_count) || 0;
  if (count === before) return true;
  const moved = await write('PATCH', `admin_passkeys?id=eq.${q(row.id)}&sign_count=eq.${before}`, { sign_count: count });
  return !!moved && moved.length === 1;
}
const passkeysOf = (adminId: string): Promise<J[]> =>
  rows(`admin_passkeys?admin_id=eq.${q(adminId)}&select=id,credential_id,public_key,sign_count,transports,label,created_at,last_used_at&order=created_at.asc&limit=${MAX_PASSKEYS + 5}`);
const newChallenge = (): string => b64u(random(32));
// The challenge lives on the ticket, tagged with the ceremony it is for.
async function storeChallenge(ticket: string, kind: 'create' | 'get', challenge: string): Promise<void> {
  const saved = await write('PATCH', `auth_tickets?token_hash=eq.${await sha256hex(ticket)}&used_at=is.null`, { challenge: `${kind}.${challenge}` });
  if (!saved || saved.length !== 1) refuse();
}
const challengeFor = (stored: unknown, kind: 'create' | 'get'): string | null =>
  (typeof stored === 'string' && stored.startsWith(kind + '.') && stored.length > kind.length + 20 ? stored.slice(kind.length + 1) : null);
function creationOptions(challenge: string, a: J, existing: J[]): J {
  return {
    challenge, rp: { id: RP_ID, name: RP_NAME },
    user: { id: b64u(enc.encode(String(a.id))), name: String(a.email), displayName: String(a.name || a.email) },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    attestation: 'none', timeout: 120000,
    excludeCredentials: existing.map((k) => ({ type: 'public-key', id: k.credential_id })),
  };
}
const requestOptions = (challenge: string, keys: J[]): J => ({
  challenge, rpId: RP_ID, userVerification: 'required', timeout: 120000,
  allowCredentials: keys.map((k) => ({ type: 'public-key', id: k.credential_id, ...(Array.isArray(k.transports) && k.transports.length ? { transports: k.transports } : {}) })),
});
const adminCard = async (adminId: string): Promise<J> =>
  (await rows(`admins?id=eq.${q(adminId)}&select=id,name,email&limit=1`))[0] ?? down();

// ── sign-in tickets: what a caller who passed the first step may do ──────────────────────────
const ticketOf = (v: unknown): string => str(v, 64, TICKET_RE) ?? bad();
// Read a ticket without counting a guess. Refuses a ticket that is unknown, spent, expired, or not a sign-in ticket.
async function peek(ticket: string): Promise<J> {
  const t = await rpc('_login_ticket_attempt', { p_token: ticket, p_method: 'peek' });
  if (!t || t.ok !== true || typeof t.admin_id !== 'string' || (t.purpose !== 'mfa' && t.purpose !== 'enroll')) return refuse();
  return t;
}
// A set-up ticket may add a FIRST second step only: it must be allowed to enrol (rule 9 of the migration: mailbox
// proven for a password-only ticket) and the account must not have a second step by now.
async function peekForEnrol(ticket: string): Promise<J> {
  const t = await peek(ticket);
  if (t.purpose !== 'enroll' || t.may_enroll !== true) return refuse();
  if ((await mfaState(t.admin_id)) === 'enrolled') return refuse();
  return t;
}

async function aTicketInfo(b: J): Promise<J> {
  const t = await peek(ticketOf(b.ticket));
  if (t.purpose === 'enroll') {
    return { ok: true, purpose: 'enroll', may_enroll: t.may_enroll === true, needs_email_code: t.may_enroll !== true, methods: { totp: totpReady(), passkey: true, recovery: false } };
  }
  const row = await totpRow(t.admin_id);
  const keys = await rows(`admin_passkeys?admin_id=eq.${q(t.admin_id)}&select=id&limit=1`);
  return { ok: true, purpose: 'mfa', may_enroll: false, needs_email_code: false,
    methods: { totp: !!(row && row.confirmed_at && row.secret_enc), passkey: keys.length > 0, recovery: (await recoveryLeft(t.admin_id)) > 0 } };
}
// The mailbox code of a password-only set-up ticket. The database draws it (one per ticket) and names the address.
async function aEnrollEmailSend(b: J): Promise<J> {
  const r = await rpc('_login_ticket_email_code', { p_token: ticketOf(b.ticket) });
  if (!r || r.ok !== true || typeof r.code !== 'string' || typeof r.email !== 'string') return refuse();
  const m = codeMail(String(r.name || ''), r.code);
  if (!(await sendMail(r.email, m.subject, m.html))) fail(503, 'mail_failed');
  return { ok: true };
}
async function aEnrollEmailCheck(b: J): Promise<J> {
  const ticket = ticketOf(b.ticket);
  const code = str(b.code, 8, /^[0-9]{8}$/) ?? bad();
  const r = await rpc('_login_ticket_email_check', { p_token: ticket, p_code: code });
  if (!r || r.ok !== true) return refuse();
  return { ok: true };
}
async function aEnrollTotpBegin(b: J): Promise<J> {
  const ticket = ticketOf(b.ticket);
  const t = await peekForEnrol(ticket);
  return await beginTotp(t.admin_id, String((await adminCard(t.admin_id)).email));
}
async function aPasskeyOptions(b: J): Promise<J> {
  const ticket = ticketOf(b.ticket);
  const t = await peek(ticket);
  const challenge = newChallenge();
  if (t.purpose === 'mfa') {
    const keys = await passkeysOf(t.admin_id);
    if (keys.length === 0) return refuse();
    await storeChallenge(ticket, 'get', challenge);
    return { ok: true, kind: 'get', publicKey: requestOptions(challenge, keys) };
  }
  await peekForEnrol(ticket);
  await storeChallenge(ticket, 'create', challenge);
  return { ok: true, kind: 'create', publicKey: creationOptions(challenge, await adminCard(t.admin_id), []) };
}
async function aSecondStep(b: J): Promise<J> {
  const ticket = ticketOf(b.ticket);
  const method = b.method === 'totp' || b.method === 'passkey' || b.method === 'recovery' ? b.method as string : bad();
  // Shape first (a malformed value is not a guess), then the database counts the guess, then it is judged.
  const code = method === 'totp' ? (str(b.code, 6, /^[0-9]{6}$/) ?? bad()) : method === 'recovery' ? (recoveryNormal(b.code) ?? bad()) : '';
  const cred = method === 'passkey' ? (credentialOf(b.credential) ?? bad()) : null;
  const att = await rpc('_login_ticket_attempt', { p_token: ticket, p_method: method });
  if (!att || att.ok !== true || typeof att.admin_id !== 'string') return refuse();
  const adminId = att.admin_id as string;
  if (att.locked === true) { await lockNotice(adminId); fail(429, 'locked'); }
  const enrol = att.purpose === 'enroll';
  if (!enrol && att.purpose !== 'mfa') return refuse();
  if (enrol && att.may_enroll !== true) return refuse();
  const wrong = async (): Promise<never> => { await audit(adminId, 'login_failed', { kind: 'second_step_wrong', method }); return refuse(); };
  let proof = '';
  let ai = 0;                                 // AI connections cut by a first second step
  if (method === 'recovery') {
    if (enrol) return refuse();
    proof = await sha256hex(code);
    // _login_ticket_finish judges the code and uses it up, and it spends the ticket whatever the outcome. A typing
    // mistake should cost one counted guess, not the whole sign-in, so a code that is not there stops here.
    const there = await rows(`admin_recovery_codes?admin_id=eq.${q(adminId)}&code_hash=eq.${proof}&used_at=is.null&select=id&limit=1`);
    if (there.length !== 1) return await wrong();
  } else if (method === 'totp') {
    const row = await totpRow(adminId);
    if (enrol) {
      if ((await mfaState(adminId)) === 'enrolled') return refuse();
      if (!row || !row.pending_secret_enc || row.confirmed_at) return refuse();
      if (!totpReady()) fail(503, 'not_configured');
      const step = await matchTotp(await openSecret(adminId, row.pending_secret_enc), code);
      if (step === null) return await wrong();
      ai = await cutForFirstStep(adminId, null);      // before the switch-on: if this fails (503) nothing is half done
      // Switch on exactly the secret that was just checked, and only while nothing is confirmed.
      const on = await write('PATCH', `admin_totp?admin_id=eq.${q(adminId)}&confirmed_at=is.null&pending_secret_enc=eq.${q(row.pending_secret_enc)}`,
        { secret_enc: row.pending_secret_enc, pending_secret_enc: null, confirmed_at: isoAt(now()), last_step: null, key_version: TOTP_CURRENT });
      if (!on || on.length !== 1) return refuse();
      proof = String(step);
    } else {
      if (!row || !row.secret_enc || !row.confirmed_at) return await wrong();
      if (TOTP_KEYS.size === 0) fail(503, 'not_configured');
      const step = await matchTotp(await openSecret(adminId, row.secret_enc), code);
      if (step === null) return await wrong();
      proof = String(step);                       // _login_ticket_finish refuses a step that was already used
    }
  } else {
    const challenge = challengeFor(att.challenge, enrol ? 'create' : 'get');
    // Each challenge is judged once: it leaves the ticket before the answer is looked at.
    await db('PATCH', `auth_tickets?token_hash=eq.${await sha256hex(ticket)}`, { challenge: null }, 'return=minimal');
    if (!challenge) return refuse();
    if (enrol) {
      if ((await mfaState(adminId)) === 'enrolled') return refuse();
      const made = await verifyRegistration(cred as Credential, challenge);
      if (!made) return await wrong();
      ai = await cutForFirstStep(adminId, null);      // before the passkey is saved, as above
      const saved = await write('POST', 'admin_passkeys', { admin_id: adminId, ...made, label: null });
      if (!saved || saved.length !== 1) return refuse();
      proof = made.credential_id;
    } else {
      const row = (await rows(`admin_passkeys?admin_id=eq.${q(adminId)}&credential_id=eq.${q((cred as Credential).id)}&select=id,credential_id,public_key,sign_count&limit=1`))[0];
      const count = row ? await verifyAssertion(cred as Credential, challenge, row) : null;
      if (count === null || !(await bumpCounter(row, count))) return await wrong();
      proof = String(row.credential_id);
    }
  }
  // Set-up at sign-in: every session opened before this first second step ends before the database issues the new one,
  // and whatever appeared while it was being switched on is cut once more.
  if (enrol) ai += await repeatCut(adminId, null);
  const fin = await rpc('_login_ticket_finish', { p_token: ticket, p_method: method, p_proof: proof });
  if (!fin || fin.ok !== true || typeof fin.session_token !== 'string') return await wrong();
  const out: J = { ok: true, session_token: fin.session_token, admin_id: fin.admin_id };
  if (enrol) {
    out.recovery_codes = await firstRecoveryCodes(adminId);
    out.ai_disconnected = ai;
    await audit(adminId, 'second_step_added', { method, by: 'sign_in' });
    await notify(adminId, 'enrolled', method, true, ai);
  } else if (method === 'recovery') {
    await notify(adminId, 'recovery_used', String(await recoveryLeft(adminId)));
  }
  return out;
}

// ── signed-in callers ────────────────────────────────────────────────────────────────────────
interface Caller { id: string; ownerId: string; isOwner: boolean; role: string; email: string; name: string; token: string }
// Who is asking: only the session token says. The admin must be verified, active and not expired.
async function callerOf(b: J): Promise<Caller> {
  const token = str(b.session_token, 128, TOKEN_RE) ?? fail(401, 'no_session');
  const found = await rpc('_admin_session_lookup', { p_token: token });
  const s = Array.isArray(found) ? found[0] : null;
  if (!s || typeof s.admin_id !== 'string' || !(Date.parse(s.expires_at) > now())) fail(401, 'no_session');
  const a = (await rows(`admins?id=eq.${q(s.admin_id)}&select=id,parent_admin_id,role,status,verified,expires_at,email,name&limit=1`))[0];
  if (!a || a.verified !== true || (a.status ?? 'active') !== 'active' || (a.expires_at != null && !(Date.parse(a.expires_at) > now()))) fail(401, 'no_session');
  return { id: a.id, ownerId: a.parent_admin_id || a.id, isOwner: !a.parent_admin_id && (a.role === 'admin' || a.role === 'super_admin'),
    role: String(a.role), email: String(a.email), name: String(a.name || a.email), token };
}
const SECOND_STEPS = ['totp', 'passkey', 'recovery'];
const freshProof = async (c: Caller, method: string): Promise<string> =>
  seal('stepup', { a: c.id, s: (await sha256hex(c.token)).slice(0, 32), m: method }, STEPUP_TTL_S);
// A change to security settings needs a fresh proof: made for this admin, on this very session, less than ten
// minutes ago, and by the second step whenever the account has one NOW.
async function needFresh(c: Caller, b: J): Promise<string> {
  const p = await unseal('stepup', b.stepup);
  if (!p || p.a !== c.id || typeof p.s !== 'string' || !safeEq(p.s, (await sha256hex(c.token)).slice(0, 32)) || typeof p.m !== 'string') fail(401, 'stepup_required');
  const state = await mfaState(c.id);
  if (state === 'enrolled' && !SECOND_STEPS.includes(p!.m)) fail(401, 'stepup_required');
  return state;
}
// Count one "fresh proof" guess of a signed-in caller, before judging it. Same table and limits as the sign-in
// codes, so a thief holding a session gets no extra guesses. Returns the row to take back after a right answer.
async function countGuess(adminId: string): Promise<string> {
  const row = await write('POST', 'auth_second_step_attempts', { admin_id: adminId });
  if (!row || row.length !== 1) down();
  const day = await rows(`auth_second_step_attempts?admin_id=eq.${q(adminId)}&at=gte.${q(isoAt(now() - 86400_000))}&select=id,at&limit=200`);
  const recent = day.filter((x) => Date.parse(x.at) > now() - 900_000).length;
  if (recent > SECOND_STEP_PER_15_MIN || day.length > SECOND_STEP_PER_DAY) {
    await audit(adminId, 'login_failed', { kind: 'second_step_locked', by: 'session' });
    await lockNotice(adminId);
    fail(429, 'locked');
  }
  return String(row![0].id);
}
const uncount = (id: string): Promise<DbRes> => db('DELETE', `auth_second_step_attempts?id=eq.${q(id)}`, undefined, 'return=minimal');
// Use up a set-up ticket of this caller and return the challenge it carried. One ticket, one answer.
async function burnSetupTicket(c: Caller, ticket: string, kind: 'create' | 'get'): Promise<string> {
  const burnt = await write('PATCH', `auth_tickets?token_hash=eq.${await sha256hex(ticket)}&admin_id=eq.${q(c.id)}&purpose=eq.setup&used_at=is.null&expires_at=gt.${q(isoAt(now()))}`, { used_at: isoAt(now()) });
  const challenge = burnt && burnt.length === 1 ? challengeFor(burnt[0].challenge, kind) : null;
  return challenge ?? refuse();
}
async function setupTicket(c: Caller, kind: 'create' | 'get', challenge: string): Promise<string> {
  // The only ticket this function ever draws itself: purpose "setup", which the database never turns into a session.
  const ticket = await rpc('_issue_login_ticket', { p_admin: c.id, p_purpose: 'setup', p_first: 'session' });
  if (ticket === null) fail(429, 'too_many');
  if (typeof ticket !== 'string' || !TICKET_RE.test(ticket)) down();
  await storeChallenge(ticket, kind, challenge);
  return ticket;
}

async function aStepupPasskeyOptions(b: J): Promise<J> {
  const c = await callerOf(b);
  const keys = await passkeysOf(c.id);
  if (keys.length === 0) return refuse();
  const challenge = newChallenge();
  return { ok: true, ticket: await setupTicket(c, 'get', challenge), publicKey: requestOptions(challenge, keys) };
}
async function aStepup(b: J): Promise<J> {
  const c = await callerOf(b);
  const method = typeof b.method === 'string' ? b.method : '';
  if (!['password', 'google', 'apple', ...SECOND_STEPS].includes(method)) bad();
  const state = await mfaState(c.id);
  // With a second step on the account, only the second step is a fresh proof. Without one, the password or a
  // linked Google / Apple account is.
  if ((state === 'enrolled') !== SECOND_STEPS.includes(method)) return refuse();
  const wrong = async (): Promise<never> => { await audit(c.id, 'login_failed', { kind: 'stepup_wrong', method }); return refuse(); };
  if (method === 'password') {
    const password = str(b.password, 200) ?? bad();
    // The password door of the database: throttled per address and logged there. It answers with the admin's row
    // only for a right password on an account without two-step.
    const r = await db('POST', 'rpc/verify_admin_login', { p_email: c.email, p_pass: password });
    if (!r.ok) { if (r.status === 400 && /too_many_attempts/.test(JSON.stringify(r.data ?? ''))) fail(429, 'locked'); down(); }
    if (!Array.isArray(r.data) || r.data.length !== 1 || r.data[0]?.id !== c.id) return await wrong();
  } else if (method === 'google' || method === 'apple') {
    const proof = await takeProof(b, method);
    const mine = await findIdentity(proof.provider, proof.sub);
    if (!mine || mine.admin_id !== c.id) return await wrong();
  } else if (method === 'totp') {
    const code = str(b.code, 6, /^[0-9]{6}$/) ?? bad();
    const guess = await countGuess(c.id);
    const row = await totpRow(c.id);
    const step = row && row.confirmed_at ? await matchTotp(await openSecret(c.id, row.secret_enc), code) : null;
    if (step === null) return await wrong();
    const used = await write('PATCH', `admin_totp?admin_id=eq.${q(c.id)}&or=(last_step.is.null,last_step.lt.${step})`, { last_step: step });
    if (!used || used.length !== 1) return await wrong();          // this code was already used
    await uncount(guess);
  } else if (method === 'recovery') {
    const code = recoveryNormal(b.code) ?? bad();
    const guess = await countGuess(c.id);
    const used = await write('PATCH', `admin_recovery_codes?admin_id=eq.${q(c.id)}&code_hash=eq.${await sha256hex(code)}&used_at=is.null`, { used_at: isoAt(now()) });
    if (!used || used.length !== 1) return await wrong();
    await uncount(guess);
    await notify(c.id, 'recovery_used', String(await recoveryLeft(c.id)));
  } else {
    const ticket = ticketOf(b.ticket);
    const cred = credentialOf(b.credential) ?? bad();
    const challenge = await burnSetupTicket(c, ticket, 'get');
    const row = (await rows(`admin_passkeys?admin_id=eq.${q(c.id)}&credential_id=eq.${q(cred.id)}&select=id,credential_id,public_key,sign_count&limit=1`))[0];
    const count = row ? await verifyAssertion(cred, challenge, row) : null;
    if (count === null || !(await bumpCounter(row, count))) return await wrong();
  }
  return { ok: true, stepup: await freshProof(c, method) };
}

async function aSecurityStatus(b: J): Promise<J> {
  const c = await callerOf(b);
  const row = await totpRow(c.id);
  const keys = await passkeysOf(c.id);
  const idents = await rows(`admin_identities?admin_id=eq.${q(c.id)}&select=provider,email,created_at,last_used_at&limit=5`);
  const setting = (await rows(`admin_security_settings?owner_id=eq.${q(c.ownerId)}&select=require_2fa&limit=1`))[0];
  const rank = await rpc('admin_plan_rank', { p_admin: c.id });
  const out: J = {
    ok: true, state: await mfaState(c.id), is_owner: c.isOwner, require_2fa: setting?.require_2fa === true, plan_allows: typeof rank === 'number' && rank >= 1,
    totp: !!(row && row.confirmed_at && row.secret_enc), totp_ready: totpReady(),
    passkeys: keys.map((k) => ({ id: k.id, label: k.label, created_at: k.created_at, last_used_at: k.last_used_at })),
    recovery_codes_left: await recoveryLeft(c.id),
    identities: idents.map((i) => ({ provider: i.provider, email: i.email, created_at: i.created_at, last_used_at: i.last_used_at })),
    providers: { google: PROVIDERS.google.audiences.length > 0, apple: PROVIDERS.apple.audiences.length > 0 },
  };
  if (c.isOwner) {
    // The owner's list of who has a second step: their own admins only, flags only.
    const team = await rows(`admins?parent_admin_id=eq.${q(c.id)}&select=id,name,email,role,status&order=created_at.asc&limit=200`);
    const idsIn = team.map((m) => m.id).filter((x) => UUID_RE.test(String(x)));
    const on = new Set<string>();
    if (idsIn.length) {
      for (const t of await rows(`admin_totp?admin_id=in.(${idsIn.join(',')})&confirmed_at=not.is.null&select=admin_id`)) on.add(t.admin_id);
      for (const k of await rows(`admin_passkeys?admin_id=in.(${idsIn.join(',')})&select=admin_id`)) on.add(k.admin_id);
    }
    out.team = team.map((m) => ({ id: m.id, name: m.name, email: m.email, role: m.role, status: m.status, two_step: on.has(m.id) }));
  }
  return out;
}
// A change that ADDS a second step: a fresh proof, and Starter or higher when the account has none and nobody
// requires one. The plan is checked when a protection is switched ON, never afterwards: an account that is already
// protected (or must be) can still replace its authenticator or add a passkey after a downgrade.
async function needFreshToAdd(c: Caller, b: J): Promise<string> {
  const state = await needFresh(c, b);
  if (state === 'none') {
    const rank = await rpc('admin_plan_rank', { p_admin: c.id });
    if (typeof rank !== 'number' || rank < 1) fail(403, 'plan');
  }
  return state;
}
// A FIRST second step ends the admin's other sessions: one opened earlier, perhaps by somebody else, must not
// live on for a month beside the new protection. The session that did the set-up stays.
async function endOtherSessions(adminId: string, keepToken: string | null): Promise<void> {
  const keep = keepToken ? `&token=neq.${await sha256hex(keepToken)}` : '';
  const gone = await db('DELETE', `admin_sessions?admin_id=eq.${q(adminId)}${keep}`, undefined, 'return=minimal');
  if (!gone.ok) down();                       // a session that could not be ended must never be reported as ended
}
async function aTotpSetupBegin(b: J): Promise<J> {
  const c = await callerOf(b);
  await needFreshToAdd(c, b);
  return await beginTotp(c.id, c.email);
}
async function aTotpSetupConfirm(b: J): Promise<J> {
  const c = await callerOf(b);
  const code = str(b.code, 6, /^[0-9]{6}$/) ?? bad();
  const before = await needFreshToAdd(c, b);
  if (!totpReady()) fail(503, 'not_configured');
  const row = await totpRow(c.id);
  if (!row || !row.pending_secret_enc) return refuse();
  const step = await matchTotp(await openSecret(c.id, row.pending_secret_enc), code);
  if (step === null) fail(401, 'wrong_code');
  // A FIRST second step also cuts this admin's other sessions and own AI connections, BEFORE it is switched on (if that
  // fails, 503, nothing is half done and the same code can be sent again) and once more after.
  let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;
  const on = await write('PATCH', `admin_totp?admin_id=eq.${q(c.id)}&pending_secret_enc=eq.${q(row.pending_secret_enc)}`,
    { secret_enc: row.pending_secret_enc, pending_secret_enc: null, confirmed_at: isoAt(now()), last_step: step, key_version: TOTP_CURRENT });
  if (!on || on.length !== 1) return refuse();
  if (before !== 'enrolled') aiDropped += await repeatCut(c.id, c.token);
  await audit(c.id, 'second_step_added', { method: 'totp', by: 'settings' });
  await notify(c.id, 'enrolled', 'totp', true, aiDropped);
  // They have just shown the new authenticator: that is a fresh proof for what follows (a passkey, new codes).
  return { ok: true, recovery_codes: await firstRecoveryCodes(c.id), stepup: await freshProof(c, 'totp'), ai_disconnected: aiDropped };
}
async function aPasskeyRegisterOptions(b: J): Promise<J> {
  const c = await callerOf(b);
  await needFreshToAdd(c, b);
  const keys = await passkeysOf(c.id);
  if (keys.length >= MAX_PASSKEYS) fail(409, 'too_many_passkeys');
  const challenge = newChallenge();
  return { ok: true, ticket: await setupTicket(c, 'create', challenge), publicKey: creationOptions(challenge, { id: c.id, email: c.email, name: c.name }, keys) };
}
async function aPasskeyRegister(b: J): Promise<J> {
  const c = await callerOf(b);
  const ticket = ticketOf(b.ticket);
  const cred = credentialOf(b.credential) ?? bad();
  const label = b.label === undefined || b.label === null ? null : (plainText(b.label, 80) ?? bad());
  const before = await needFreshToAdd(c, b);
  const challenge = await burnSetupTicket(c, ticket, 'create');
  const made = await verifyRegistration(cred, challenge);
  if (!made) return refuse();
  if ((await passkeysOf(c.id)).length >= MAX_PASSKEYS) fail(409, 'too_many_passkeys');
  let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;     // first second step: see aTotpSetupConfirm
  const saved = await write('POST', 'admin_passkeys', { admin_id: c.id, ...made, label });
  if (!saved || saved.length !== 1) return refuse();
  if (before !== 'enrolled') aiDropped += await repeatCut(c.id, c.token);
  await audit(c.id, 'second_step_added', { method: 'passkey', by: 'settings' });
  await notify(c.id, 'enrolled', 'passkey', true, aiDropped);
  return { ok: true, passkey_id: saved[0].id, recovery_codes: await firstRecoveryCodes(c.id), stepup: await freshProof(c, 'passkey'), ai_disconnected: aiDropped };
}
const requiredFor = async (c: Caller): Promise<boolean> =>
  (await rows(`admin_security_settings?owner_id=eq.${q(c.ownerId)}&select=require_2fa&limit=1`))[0]?.require_2fa === true;
// Recovery codes only mean something while a second step exists. And two removals sent together can each see the
// other method still in place: if that left an account that MUST have a second step without one, it is signed out,
// so the next sign-in goes through set-up, exactly as when the owner switches "require" on.
async function afterRemoval(c: Caller, what: string): Promise<void> {
  const state = await mfaState(c.id);
  if (state !== 'enrolled') await db('DELETE', `admin_recovery_codes?admin_id=eq.${q(c.id)}`, undefined, 'return=minimal');
  await audit(c.id, 'second_step_removed', { method: what });
  await notify(c.id, 'removed', what, true);
  if (state === 'must_enroll') await endOtherSessions(c.id, null);       // after the record: a failure here must not hide the removal
}
async function aTotpRemove(b: J): Promise<J> {
  const c = await callerOf(b);
  await needFresh(c, b);
  const row = await totpRow(c.id);
  if (!row) return { ok: true };
  if (row.confirmed_at && (await requiredFor(c)) && (await passkeysOf(c.id)).length === 0) fail(409, 'required');
  const gone = await db('DELETE', `admin_totp?admin_id=eq.${q(c.id)}`, undefined, 'return=minimal');
  if (!gone.ok) down();
  await afterRemoval(c, 'totp');
  return { ok: true };
}
async function aPasskeyRemove(b: J): Promise<J> {
  const c = await callerOf(b);
  const id = str(b.passkey_id, 36, UUID_RE) ?? bad();
  await needFresh(c, b);
  const keys = await passkeysOf(c.id);
  if (!keys.some((k) => k.id === id)) fail(404, 'not_found');
  const row = await totpRow(c.id);
  if (keys.length === 1 && !(row && row.confirmed_at) && (await requiredFor(c))) fail(409, 'required');
  const gone = await write('DELETE', `admin_passkeys?id=eq.${q(id)}&admin_id=eq.${q(c.id)}`);
  if (!gone || gone.length !== 1) fail(404, 'not_found');
  await afterRemoval(c, 'passkey');
  return { ok: true };
}
async function aRecoveryRegenerate(b: J): Promise<J> {
  const c = await callerOf(b);
  const state = await needFresh(c, b);
  if (state !== 'enrolled') fail(409, 'not_enrolled');
  const codes = await replaceRecoveryCodes(c.id);
  if (!codes) down();
  return { ok: true, recovery_codes: codes };
}
// AI apps (Claude, ChatGPT) connected by these admins stop working: the connection is marked revoked (reason
// "owner", one of the table's allowed reasons), its tokens and any code waiting to be exchanged are deleted. The AI
// connector checks role, sites and plan on every call but not the second step, so a connection made before the
// protection existed would otherwise outlive it. Any failure is 503, before the caller is told anything went well.
// Returns how many connections were switched off.
async function revokeAiGrants(adminIds: string[], onCut?: (n: number) => Promise<void>): Promise<number> {
  const list = adminIds.filter((x) => UUID_RE.test(String(x))).slice(0, 200);
  if (list.length === 0) return 0;
  const done = await write('PATCH', `mcp_grants?admin_id=in.(${list.join(',')})&revoked_at=is.null`, { revoked_at: isoAt(now()), revoked_reason: 'owner' });
  if (!done) down();
  const grantIds = done!.map((g) => g.id).filter((x) => UUID_RE.test(String(x)));
  if (grantIds.length > 0 && onCut) await onCut(grantIds.length);      // on record before the deletes, so a half-failed cut is not lost
  // Waiting sign-in codes first: a code left behind could still be traded for a new connection; a token of a revoked
  // connection is only a leftover row.
  if (!(await db('DELETE', `mcp_auth_codes?admin_id=in.(${list.join(',')})`, undefined, 'return=minimal')).ok) down();
  if (grantIds.length > 0 && !(await db('DELETE', `mcp_tokens?grant_id=in.(${grantIds.join(',')})`, undefined, 'return=minimal')).ok) down();
  return grantIds.length;
}
// A FIRST second step cuts the person's OWN AI connections. The connector checks role, sites and plan on every call but
// not the second step, so a connection made on a phished password must not outlive the protection added afterwards.
// Only this admin's connections; any failure is 503 (the caller has not been told anything went well). Returns how many.
async function dropOwnAiApps(adminId: string): Promise<number> {
  return await revokeAiGrants([adminId], (n) => audit(adminId, 'ai_apps_revoked', { count: n, why: 'first_second_step' }));
}
// Everything a FIRST second step cuts: the admin's other sessions first (so nobody can use a live session to make a new
// connection while this runs), then their own AI connections. Any failure is 503. It runs twice, before and after the
// second step is switched on: whatever appeared while it was being switched on goes too. Returns the connections cut.
async function cutForFirstStep(adminId: string, keepToken: string | null): Promise<number> {
  await endOtherSessions(adminId, keepToken);
  return await dropOwnAiApps(adminId);
}
// The repeat, once the second step is ON. It must not block the set-up: if it failed with 503 the person would hold a
// second step they were told did not work, with no recovery codes and no way to finish. So it is tried twice, and if it
// still fails the set-up goes on and the gap is written to the log (the first cut already ran, so what is left is a
// narrow race).
async function repeatCut(adminId: string, keepToken: string | null): Promise<number> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await cutForFirstStep(adminId, keepToken); } catch { /* once more */ }
  }
  await audit(adminId, 'first_step_cut_incomplete', { why: 'first_second_step' });
  return 0;
}
// The owner's switch. The owner is the caller; the database checks it again (owner, plan, own second step).
async function aSetRequire(b: J): Promise<J> {
  const c = await callerOf(b);
  if (typeof b.on !== 'boolean') bad();
  await needFresh(c, b);
  if (!c.isOwner) fail(403, 'not_owner');
  const r = await rpc('_set_require_2fa', { p_owner: c.id, p_on: b.on });
  if (r && r.ok === true) {
    let dropped = 0;
    if (r.require_2fa === true) {
      // The database has just signed out the sub-admins who have no second step; their AI connections go with them.
      // Pressing the switch again repeats this, so a failure here (503) is safe to retry.
      const team = await rows(`admins?parent_admin_id=eq.${q(c.id)}&select=id&limit=200`);
      const without: string[] = [];
      for (const m of team) if (typeof m.id === 'string' && (await mfaState(m.id)) !== 'enrolled') without.push(m.id);
      dropped = await revokeAiGrants(without);
      if (dropped > 0) await audit(c.id, 'ai_apps_revoked', { count: dropped, why: 'require_2fa' });
    }
    return { ok: true, require_2fa: r.require_2fa === true, sessions_ended: Number(r.sessions_ended) || 0, ai_disconnected: dropped };
  }
  const e = r && typeof r.error === 'string' ? r.error : '';
  if (e === 'plan') fail(403, 'plan');
  if (e === 'not_owner') fail(403, 'not_owner');
  if (e === 'owner_not_enrolled') fail(409, 'owner_not_enrolled');
  return bad();
}
// The owner helps an admin who lost their phone: that admin's second step, recovery codes, tickets and sessions go.
// Only an admin directly under the caller; the same "not found" for anyone else, whoever they are.
async function aResetAdmin(b: J): Promise<J> {
  const c = await callerOf(b);
  const target = str(b.admin_id, 36, UUID_RE) ?? bad();
  await needFresh(c, b);
  if (!c.isOwner) fail(403, 'not_owner');
  const t = (await rows(`admins?id=eq.${q(target)}&parent_admin_id=eq.${q(c.id)}&select=id&limit=1`))[0];
  if (!t || t.id === c.id) fail(404, 'not_found');
  // Sessions and tickets go first, so nobody can use a live session to make a new AI connection while the clean-up
  // runs; then the AI connections (a reset usually means a lost or stolen phone, and a connection made under the old
  // protection must not outlive it); the second-step rows go last. If anything fails midway, the admin is signed out
  // and still protected, never unprotected and still signed in (503, and the owner can simply press Reset again).
  for (const table of ['admin_sessions', 'auth_tickets']) {
    const gone = await db('DELETE', `${table}?admin_id=eq.${q(t.id)}`, undefined, 'return=minimal');
    if (!gone.ok) down();
  }
  const aiDropped = await revokeAiGrants([t.id]);
  for (const table of ['admin_totp', 'admin_passkeys', 'admin_recovery_codes']) {
    const gone = await db('DELETE', `${table}?admin_id=eq.${q(t.id)}`, undefined, 'return=minimal');
    if (!gone.ok) down();
  }
  await audit(c.id, 'second_step_reset', { target: t.id, ai_apps: aiDropped });
  await audit(t.id, 'second_step_reset', { by: c.id });
  await notify(t.id, 'reset');
  return { ok: true };
}
// Settings, "Connected accounts". The caller proves the Google / Apple account now; its address does not matter
// here, because the caller is already signed in and has a fresh proof.
async function aIdentityLink(b: J): Promise<J> {
  const c = await callerOf(b);
  await needFresh(c, b);
  const proof = await takeProof(b);
  const known = await findIdentity(proof.provider, proof.sub);
  if (known) { if (known.admin_id === c.id) return { ok: true }; fail(409, 'identity_in_use'); }
  const email = addressTrust(proof).email;
  const linked = await write('POST', 'admin_identities', { admin_id: c.id, provider: proof.provider, subject: proof.sub, email });
  if (!linked) fail(409, 'other_identity_linked');
  await audit(c.id, 'identity_linked', { provider: proof.provider, by: 'settings' });
  await notify(c.id, 'linked', PROVIDERS[proof.provider].label);
  return { ok: true };
}
async function aIdentityUnlink(b: J): Promise<J> {
  const c = await callerOf(b);
  const p = b.provider === 'google' || b.provider === 'apple' ? b.provider as Provider : bad();
  await needFresh(c, b);
  const gone = await write('DELETE', `admin_identities?admin_id=eq.${q(c.id)}&provider=eq.${p}`);
  if (!gone) down();
  if (gone!.length) await audit(c.id, 'identity_unlinked', { provider: p });
  return { ok: true };
}

// ── the door ─────────────────────────────────────────────────────────────────────────────────
const ACTIONS = new Map<string, (b: J) => Promise<J>>([
  ['provider_signin', aProviderSignin], ['provider_signup', aProviderSignup],
  ['ticket_info', aTicketInfo], ['enroll_email_send', aEnrollEmailSend], ['enroll_email_check', aEnrollEmailCheck],
  ['enroll_totp_begin', aEnrollTotpBegin], ['passkey_options', aPasskeyOptions], ['second_step', aSecondStep],
  ['security_status', aSecurityStatus], ['stepup_passkey_options', aStepupPasskeyOptions], ['stepup', aStepup],
  ['totp_setup_begin', aTotpSetupBegin], ['totp_setup_confirm', aTotpSetupConfirm],
  ['passkey_register_options', aPasskeyRegisterOptions], ['passkey_register', aPasskeyRegister],
  ['totp_remove', aTotpRemove], ['passkey_remove', aPasskeyRemove], ['recovery_regenerate', aRecoveryRegenerate],
  ['set_require_2fa', aSetRequire], ['reset_admin_second_step', aResetAdmin],
  ['identity_link', aIdentityLink], ['identity_unlink', aIdentityUnlink],
]);

export async function handler(req: Request): Promise<Response> {
  const origin = req.headers.get('origin');
  // The website calls from its own origin; the phone app sends none. A page on any other site is turned away.
  if (origin && !ALLOWED_ORIGINS.has(origin)) return reply({ ok: false, error: 'forbidden' }, 403, null);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== 'POST') return reply({ ok: false, error: 'method_not_allowed' }, 405, origin);
  let action = '';
  try {
    if (Number(req.headers.get('content-length') || '0') > MAX_BODY) return reply({ ok: false, error: 'too_large' }, 413, origin);
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.length > MAX_BODY) return reply({ ok: false, error: 'too_large' }, 413, origin);
    const body = jsonOf(raw);
    if (!body || typeof body.action !== 'string') return reply({ ok: false, error: 'bad_request' }, 400, origin);
    const run = ACTIONS.get(body.action);
    if (!run) return reply({ ok: false, error: 'bad_request' }, 400, origin);
    action = body.action;
    return reply(await run(body), 200, origin);
  } catch (e) {
    if (e instanceof Fail) return reply({ ok: false, error: e.error, ...e.extra }, e.status, origin);
    log(`${action || 'request'} failed: ${e instanceof Error ? e.name : 'error'}`);
    return reply({ ok: false, error: 'server_error' }, 500, origin);
  }
}

// For the test suite only (pure functions, no secrets).
export const _test = { totpAt, base32, derToRaw, cborRead };

if (g.Deno) g.Deno.serve(handler);
