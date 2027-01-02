// Owner notices go to the TEAM_INBOX server setting, never to an address written in this public repo.
// Setting missing or malformed: the support address, so that no notice is lost (send-support-reply: sent right away).
// The real functions run under Node against a fake database and a fake mail provider. Nothing leaves this machine.
// Run: node tools/owner-inbox-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { webcrypto, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FNS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../supabase/functions');
const say = console.log;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; say(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x && !c ? '  ' + x : ''}`); };

say('\n── no personal address in any edge function ──');
const files = fs.readdirSync(FNS, { recursive: true }).map(String).filter((f) => /\.(ts|js|json)$/.test(f));
ok('the functions were found', files.length >= 17, String(files.length));
for (const f of files) {
  const bad = fs.readFileSync(path.join(FNS, f), 'utf8').split('\n').flatMap((line, i) => {
    if (/^\/\/ The same mailbox written two ways \(/.test(line)) return [];   // secure-db's made-up example of Gmail dots
    return [...line.matchAll(/[\w.%+-]+@((?:[\w-]+\.)+[a-z]{2,})/gi)]
      .filter((m) => !/(^|\.)(punchclock\.ca|example\.(com|org|net)|test|invalid)$/i.test(m[1])).map(() => i + 1);
  });
  if (bad.length) ok(`${f}: an address outside punchclock.ca`, false, `line ${bad.join(', ')}`);   // the line, never the address
}
ok('only punchclock.ca and example addresses', !fail);

const INBOX = 'owner@inbox.test', SUPPORT = 'support@punchclock.ca', SERVICE = 'svc-key-0123456789', SECRET = 's'.repeat(40);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-inbox-'));
let mails, invites, notes, logged, noQueue = false;
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(String(u)), t = url.pathname.split('/').pop();
  if (url.hostname === 'api.resend.com') { mails.push(JSON.parse(init.body)); return J({ id: 'm' }); }
  if (url.hostname !== 'db.invalid') throw new Error('unexpected host ' + url.hostname);
  if (t === 'internal_secrets') return J([{ value: SECRET }]);
  if (t === 'survey_invites' && init.method === 'POST') { invites.push(JSON.parse(init.body)); return new Response(null, { status: 201 }); }
  if (t === 'owner_evening_notes' && noQueue) return J({}, 500);   // the 8 pm queue is down: notices are mailed now
  if (t === 'owner_evening_notes' && init.method === 'POST') { notes.push(JSON.parse(init.body)); return new Response(null, { status: 201 }); }
  return J([]);
};
// Any chain of query calls answers "no rows".
const noRows = () => new Proxy(() => {}, { get: (_t, k) => k === 'then' ? (done) => done({ data: [], error: null, count: 0 }) : noRows(), apply: () => noRows() });
globalThis.__SB = { from: noRows, rpc: noRows };
globalThis.__WC = webcrypto;

async function load(name, inbox) {
  const env = { SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: SERVICE, RESEND_API_KEY: 're_stub', STRIPE_WEBHOOK_SECRET: 'whsec_x' };   // no Stripe key
  if (inbox !== undefined) env.TEAM_INBOX = inbox;
  const dir = path.join(scratch, randomUUID());
  fs.cpSync(path.join(FNS, name), dir, { recursive: true });
  const f = path.join(dir, 'index.ts');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8')
    .replace(/^import \{ serve \}.*$/m, 'const serve = (h) => { globalThis.__H = h; };')
    .replace(/^import \{ createClient \}.*$/m, 'const createClient = (..._a) => globalThis.__SB;')
    .replace(/^import \{ crypto \}.*$/m, 'const crypto = globalThis.__WC;'));
  globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { globalThis.__H = h; } };
  mails = []; invites = []; notes = []; logged = '';
  const keep = [console.log, console.warn, console.error];
  const mute = () => { console.log = console.warn = console.error = (...a) => { logged += a.join(' ') + '\n'; }; };
  const unmute = () => { [console.log, console.warn, console.error] = keep; };
  mute();
  try { await import(pathToFileURL(f).href); } finally { unmute(); }
  const handler = globalThis.__H;
  return async (body, { sub = '', key = SERVICE } = {}) => {
    mute();
    try {
      const r = await handler(new Request(`https://fn/${name}${sub}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) }));
      return { status: r.status, body: await r.json().catch(() => null) };
    } finally { unmute(); }
  };
}
const onlyTo = (a) => mails.length === 1 && JSON.stringify(mails[0].to) === JSON.stringify([a]);

const SETTINGS = [
  ['set', INBOX, INBOX], ['set with spaces around it', `  ${INBOX}\n`, INBOX],
  ['missing', undefined, SUPPORT], ['empty', '', SUPPORT], ['not an address', 'nobody', SUPPORT], ['two addresses', `${INBOX},x@evil.test`, SUPPORT],
];
const SENDERS = [
  ['churn-survey', { action: 'notify', rating: 4, reason: 'price' }, {}],
  ['send-weekly-digest', {}, {}],
  ['stripe-handler', {}, { sub: '/test_payment_email' }],
];
noQueue = true;
for (const [name, body, opts] of SENDERS) {
  say(`\n── ${name} ──`);
  for (const [label, value, to] of SETTINGS) {
    const call = await load(name, value);
    const r = await call(body, opts);
    ok(`setting ${label}: the notice goes to ${to === INBOX ? 'it' : 'support'}`, r.status === 200 && onlyTo(to), `${r.status} ${JSON.stringify(r.body)} ${mails.length} mails`);
    ok(`... ${to === INBOX ? 'nothing to report' : 'the missing setting is logged'}, no address in the log`, /TEAM_INBOX is not set/.test(logged) === (to !== INBOX) && !/@/.test(logged), logged);
  }
  const call = await load(name, INBOX);
  const r = await call(body, { ...opts, key: 'junk' });
  ok('a caller without the key is refused, nothing is sent', r.status === 401 && !mails.length, String(r.status));
}

noQueue = false;
say('\n── churn-survey, sample survey ──');
{
  let call = await load('churn-survey', INBOX), r = await call({ action: 'test', email: 'x@evil.test' });
  ok('setting present: one sample, to it only', r.status === 200 && onlyTo(INBOX) && invites.length === 1 && invites[0].email === INBOX);
  call = await load('churn-survey', undefined); r = await call({ action: 'test' });
  ok('setting missing: refused, nothing stored or sent', r.status === 503 && !mails.length && !invites.length, String(r.status));
}

say('\n── send-support-reply, summary kept for 8 pm ──');
for (const [label, value, to, kept] of [
  ['set', INBOX, INBOX, true], ['set, other letter case', 'Owner@Inbox.TEST', INBOX, true], ['set, a customer writes', INBOX, 'customer@example.test', false],
  ['missing', undefined, INBOX, false], ['empty', '', INBOX, false],
]) {
  const call = await load('send-support-reply', value);
  const r = await call({ secret: SECRET, to, subject: 'Summary', message: 'One ticket.', evening: true });
  ok(`setting ${label}: ${kept ? 'kept' : 'sent right away'}`, r.status === 200 && (kept ? notes.length === 1 && !mails.length : !notes.length && onlyTo(to)), `${r.status} ${notes.length} kept ${mails.length} sent`);
}

fs.rmSync(scratch, { recursive: true, force: true });
say(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
