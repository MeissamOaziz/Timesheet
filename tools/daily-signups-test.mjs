// The evening email with new registrations and support summaries (send-weekly-digest, action daily_signups). The real index.ts and daily.ts run
// under Node against a fake database that applies the filters, and a fake mail provider. Nothing leaves this machine.
//   node daily-signups-test.mjs            node daily-signups-test.mjs --html out.html   (also writes the sample email)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'supabase/functions/send-weekly-digest');
const say = console.log;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; say(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x && !c ? '  ' + x : ''}`); };

const SERVICE = 'service-key-for-test', CRON = 'c'.repeat(40);
let W, clock;
const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(clock); } static now() { return RealDate.parse(clock); } };

function world() { W = { admins: [], companies: [], marks: [], notes: [], delFails: 0, mails: [], tries: 0, weekly: 0, keys: new Map(), resend: null, markFails: 0, readFails: false }; }
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(String(u));
  if (url.hostname === 'api.resend.com') {
    W.tries++;
    if (W.resend) return W.resend();
    const key = init.headers['Idempotency-Key'], body = init.body;
    if (W.keys.has(key)) return W.keys.get(key) === body ? J({ id: 'same' }) : J({ name: 'invalid_idempotent_request' }, 409);
    W.keys.set(key, body); W.mails.push(JSON.parse(body));
    return J({ id: 'new' });
  }
  if (url.hostname !== 'db.invalid') throw new Error('unexpected host ' + url.hostname);
  const t = url.pathname.split('/').pop(), q = url.searchParams;
  if (t === 'internal_secrets') return J([{ value: CRON }]);
  if (W.readFails) return J({ message: 'down' }, 503);
  if (t === 'owner_evening_notes' && init.method === 'DELETE') {
    if (W.delFails > 0) { W.delFails--; return J({}, 503); }
    const ids = q.get('id').slice(4, -1).split(',');
    W.notes = W.notes.filter(x => !ids.includes(x.id));
    return new Response(null, { status: 204 });
  }
  if (init.method === 'POST') {
    if (W.markFails > 0) { W.markFails--; return J({}, 503); }
    for (const m of JSON.parse(init.body)) if (!W.marks.some(x => x.alert_type === m.alert_type && x.ref_key === m.ref_key)) W.marks.push({ ...m, sent_at: clock });
    return new Response(null, { status: 201 });
  }
  const after = (c, v) => { const f = q.get(c); return !f || RealDate.parse(v) >= RealDate.parse(f.replace(/^gte\./, '')); };
  let rows;
  if (t === 'admins') {
    if (q.get('parent_admin_id') !== 'is.null' || q.get('or') !== '(role.is.null,role.neq.super_admin)') throw new Error('unexpected admins filter');
    rows = W.admins.filter(a => !a.parent_admin_id && a.role !== 'super_admin' && after('created_at', a.created_at))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  } else if (t === 'companies') {
    const ids = q.get('admin_id').slice(4, -1).split(',');
    rows = W.companies.filter(c => ids.includes(c.admin_id));
  } else if (t === 'sent_alerts') {
    rows = W.marks.filter(m => 'eq.' + m.alert_type === q.get('alert_type') && (!q.get('ref_key') || 'eq.' + m.ref_key === q.get('ref_key')) && after('sent_at', m.sent_at));
  } else if (t === 'owner_evening_notes') {
    rows = [...W.notes].sort((a, b) => a.created_at.localeCompare(b.created_at));
  } else throw new Error('unexpected table ' + t);
  if (!q.get('order') && q.get('limit') !== '1') throw new Error('unordered read of ' + t);
  const o = Number(q.get('offset') || 0);
  return J(rows.slice(o, o + Math.min(1000, Number(q.get('limit') || 1000))));
};

// index.ts, with only its supabase-js import replaced (used by the weekly digest alone)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-signups-'));
for (const f of ['daily.ts', 'sources.ts']) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
const src = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8');
fs.writeFileSync(path.join(dir, 'index.ts'), src.replace(/^import \{ createClient \}.*$/m, 'const createClient = (..._a: unknown[]): any => ({ from() { globalThis.__weekly(); throw new Error("weekly"); } });'));
let handler;
globalThis.__weekly = () => { W.weekly++; };
globalThis.Deno = { env: { get: k => ({ SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: SERVICE, RESEND_API_KEY: 're_stub' })[k] }, serve: h => { handler = h; } };
console.log = console.error = () => {};   // the function's own log lines
world(); clock = '2026-12-31T01:05:00Z';
await import(pathToFileURL(path.join(dir, 'index.ts')).href);
const run = async (at, body = { action: 'daily_signups' }, tok = CRON) => {
  clock = at;
  const r = await handler(new Request('https://fn/x', { method: 'POST', headers: tok ? { authorization: 'Bearer ' + tok } : {}, body: JSON.stringify(body) }));
  return { status: r.status, ...(await r.json()) };
};
let seq = 0;
const add = (created_at, over = {}, company = 'Sample Co') => {
  const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  W.admins.push({ id, name: 'Sample Person', email: `person${seq}@example.test`, lang: 'en', plan: 'free', role: 'admin', parent_admin_id: null, created_at, ...over });
  if (company) W.companies.push({ id: id.replace(/^0/, 'c'), name: company, admin_id: id });
  return id;
};
const told = id => W.marks.some(m => m.alert_type === 'signup_digest' && m.ref_key === id);

say('\n── who is listed ──');
world();
add('2026-12-30T15:52:00Z', { name: 'Marie Exemple', email: 'marie@example.test', lang: 'fr', signup_referrer_host: 'www.google.ca', signup_heard: 'friend' }, 'Atelier Exemple inc.');
add('2026-12-30T18:20:00Z', { name: 'John Sample', email: 'john@example.test', signup_utm_source: 'facebook', signup_utm_campaign: 'launch' }, 'Sample Garage Ltd.');
add('2026-12-31T00:01:00Z', { name: 'Alex Test', email: 'alex@example.test', role: null }, null);
add('2026-12-30T16:00:00Z', { name: 'Invited Manager', parent_admin_id: 'x', role: 'manager' });
add('2026-12-30T16:00:00Z', { name: 'Boss', role: 'super_admin' });
let r = await run('2026-12-31T01:05:00Z');
const m = W.mails[0];
ok('one email with the three new accounts', r.listed === 3 && W.mails.length === 1);
ok('subject counts them', /3 new registrations/.test(m.subject) && /December 30/.test(m.subject), m.subject);
ok('name, company, email, source are there', ['Marie Exemple', 'Atelier Exemple inc.', 'marie@example.test', 'google (search)', 'A friend or colleague', 'facebook · launch'].every(x => m.html.includes(x)));
ok('time is Montreal time', /10:52 a\.?m\.?/i.test(m.html) && /7:01 p\.?m\.?/i.test(m.html));
ok('language is there', /French/.test(m.html) && /English/.test(m.html));
ok('an account with no role and no company is still listed', /Alex Test/.test(m.html) && /\(no company\)/.test(m.html));
ok('invited managers and the super admin are not', !/Invited Manager|Boss/.test(m.html));
const at = process.argv.indexOf('--html'); if (at > 0) fs.writeFileSync(process.argv[at + 1], m.html);

say('\n── once, and only when due ──');
r = await run('2026-12-31T02:05:00Z');
ok('the 9 pm call does nothing', r.skipped === 'done_today' && W.mails.length === 1);
const late = add('2026-12-31T02:30:00Z');
await run('2026-12-31T03:05:00Z');
ok('a 9:30 pm registration waits for the next evening', W.mails.length === 1 && !told(late));
await run('2027-01-01T01:05:00Z');
ok('and is alone in that email', W.mails.length === 2 && /1 new registration /.test(W.mails[1].subject) && !/Marie/.test(W.mails[1].html));
r = await run('2027-01-02T01:05:00Z');
ok('no registration, no email', r.listed === 0 && W.mails.length === 2);
for (const [at, due, what] of [['2026-12-31T00:05:00Z', 0, 'winter 7:05 pm: not yet'], ['2026-12-31T01:05:00Z', 1, 'winter 8:05 pm: sent'], ['2026-07-02T00:05:00Z', 1, 'summer 8:05 pm: sent'], ['2026-07-02T04:05:00Z', 0, 'summer 12:05 am: not due'], ['2027-03-15T00:05:00Z', 1, 'evening of the change to summer time: sent'], ['2026-11-02T01:05:00Z', 1, 'evening of the change to winter time: sent']]) {
  world(); add(new RealDate(RealDate.parse(at) - 36e5).toISOString()); await run(at);
  ok(what, W.mails.length === due);
}

say('\n── failures lose nothing and repeat nothing ──');
world(); let a = add('2026-12-30T15:00:00Z');
W.resend = () => J({ name: 'internal_server_error' }, 500);
r = await run('2026-12-31T01:05:00Z');
ok('mail provider down: reported, nothing marked', r.status === 502 && !W.marks.length);
W.resend = null; await run('2026-12-31T02:05:00Z');
ok('sent an hour later', W.mails.length === 1 && told(a));
world(); a = add('2026-12-30T15:00:00Z'); W.markFails = 1;
r = await run('2026-12-31T01:05:00Z');
ok('email out, marks not written: reported', r.status === 500 && W.mails.length === 1 && !told(a));
await run('2026-12-31T02:05:00Z');
ok('the retry marks them without a second email', W.mails.length === 1 && W.tries === 2 && told(a));
world(); a = add('2026-12-30T15:00:00Z'); W.markFails = 1; await run('2026-12-31T01:05:00Z');
const between = add('2026-12-31T01:40:00Z'); await run('2026-12-31T02:05:00Z');
ok('same, when somebody registered in between: that one waits', W.mails.length === 1 && told(a) && !told(between));
await run('2027-01-01T01:05:00Z');
ok('and is listed the next evening, alone', W.mails.length === 2 && told(between) && /1 new registration /.test(W.mails[1].subject));
world(); a = add('2026-12-30T15:00:00Z'); W.markFails = 1; await run('2026-12-31T01:05:00Z');
W.companies[0].name = 'Renamed'; await run('2026-12-31T02:05:00Z');
ok('same, when a company was renamed in between', W.mails.length === 1 && told(a));
world(); a = add('2026-12-30T15:00:00Z'); W.resend = () => J({ name: 'concurrent_idempotent_requests' }, 409);
await run('2026-12-31T01:05:00Z');
ok('another run in progress: not marked by this one', !told(a));
world(); a = add('2026-12-30T15:00:00Z'); W.readFails = true; r = await run('2026-12-31T01:05:00Z');
ok('database down: no email, no mark', r.status === 500 && !W.mails.length && !W.marks.length);
W.readFails = false; const b = add('2027-01-02T15:00:00Z'); await run('2027-01-03T01:05:00Z');
ok('days later both are listed', W.mails.length === 1 && told(a) && told(b));
world(); a = add('2026-12-30T15:00:00Z'); await Promise.all([run('2026-12-31T01:05:00Z'), run('2026-12-31T01:05:00Z')]);
ok('two runs at the same moment: one email', W.mails.length === 1);
world(); for (let i = 0; i < 1105; i++) add(new RealDate(RealDate.parse('2026-12-30T10:00:00Z') + i * 1000).toISOString());
await run('2026-12-31T01:05:00Z');
ok('a flood: 100 listed, the rest announced', /1005 more/.test(W.mails[0].html) && W.marks.length === 101);
for (let d = 1; d <= 11; d++) await run(new RealDate(RealDate.parse('2026-12-31T01:05:00Z') + d * 864e5).toISOString());
ok('and all 1105 are listed in the end, once', W.admins.every(x => told(x.id)) && W.marks.filter(x => x.alert_type === 'signup_digest').length === 1105 && W.mails.length === 12);

say('\n── support summaries ──');
const note = (created_at, subject, message, kind = 'support') => { const id = `11111111-0000-4000-8000-${String(++seq).padStart(12, '0')}`; W.notes.push({ id, created_at, subject, message, kind }); return id; };
world();
add('2026-12-30T15:52:00Z', { name: 'Marie Exemple', email: 'marie@example.test', lang: 'fr', signup_referrer_host: 'www.google.ca' }, 'Atelier Exemple inc.');
note('2026-12-30T17:31:00Z', 'Support digest: 1 ticket (time zone question, answered)', '1. John Sample, Sample Garage Ltd. (john@example.test)\nAsked: why do punches show one hour late?\nLane: L1, answered.\n\nReply sent:\n"Hello John, your site was set to Eastern time. Change it under Sites, then Edit."\n\nWhat I need from you: nothing.');
note('2026-12-30T20:02:00Z', 'Support run: 1 ignored (sales pitch)', 'One message, an automated sales pitch. No reply sent.\n\nWhat I need from you: nothing.');
r = await run('2026-12-31T01:05:00Z');
ok('one email with both parts', W.mails.length === 1 && r.listed === 1 && r.notes === 2);
ok('the subject counts both', /1 new registration, 2 support summaries — /.test(W.mails[0].subject), W.mails[0].subject);
ok('the text is whole, with its line breaks and its time', /Lane: L1, answered\.<br><br>Reply sent:<br>/.test(W.mails[0].html) && /12:31 p\.?m/i.test(W.mails[0].html));
ok('the queue is emptied', W.notes.length === 0);
const at2 = process.argv.indexOf('--html2'); if (at2 > 0) fs.writeFileSync(process.argv[at2 + 1], W.mails[0].html);
world(); note('2026-12-30T17:00:00Z', 'Only me', 'x'); await run('2026-12-31T01:05:00Z');
ok('a day with summaries only is sent too, without an empty registrations part', W.mails.length === 1 && /1 support summary — /.test(W.mails[0].subject) && !/0 new|new registration/.test(W.mails[0].html));
note('2026-12-31T01:30:00Z', 'Late one', 'y'); await run('2026-12-31T02:05:00Z');
ok('one written after 8 pm waits', W.mails.length === 1 && W.notes.length === 1);
await run('2027-01-01T01:05:00Z');
ok('and is alone the next evening', W.mails.length === 2 && /Late one/.test(W.mails[1].html) && !/Only me/.test(W.mails[1].html));
world(); note('2026-12-30T17:00:00Z', 'A', 'x'); W.resend = () => J({}, 500); await run('2026-12-31T01:05:00Z');
ok('mail provider down: kept', W.notes.length === 1 && !W.marks.length);
W.resend = null; await run('2026-12-31T02:05:00Z');
ok('sent an hour later', W.mails.length === 1 && !W.notes.length);
world(); add('2026-12-30T15:00:00Z'); note('2026-12-30T17:00:00Z', 'A', 'x'); W.markFails = 1; await run('2026-12-31T01:05:00Z'); await run('2026-12-31T02:05:00Z');
ok('email out, marks not written: the retry sends nothing twice', W.mails.length === 1 && !W.notes.length && W.marks.length === 3);
world(); note('2026-12-30T17:00:00Z', 'A', 'x'); W.delFails = 1; r = await run('2026-12-31T01:05:00Z');
ok('not deleted: still a success', r.ok && W.notes.length === 1);
await run('2027-01-01T01:05:00Z');
ok('the next evening deletes it without sending it again', W.mails.length === 1 && !W.notes.length);
world(); for (let i = 0; i < 20; i++) note(new RealDate(RealDate.parse('2026-12-30T10:00:00Z') + i * 1000).toISOString(), `N${i}.`, 'z'.repeat(9000));
await run('2026-12-31T01:05:00Z');
ok('a flood: the email stays small enough, the rest is announced', /14 more/.test(W.mails[0].html) && W.mails[0].html.length < 100000 && W.notes.length === 14);
for (let d = 1; d <= 3; d++) await run(new RealDate(RealDate.parse('2026-12-31T01:05:00Z') + d * 864e5).toISOString());
ok('and all arrive, once each, oldest first', !W.notes.length && Array.from({ length: 20 }, (_, i) => W.mails.filter(x => x.html.includes(`>N${i}.<`)).length).every(c => c === 1));
world(); note('2026-12-30T17:00:00Z', '<img src=x onerror=alert(1)>', '</div><script>x</script><a href="https://evil.example">pay</a>'); await run('2026-12-31T01:05:00Z');
ok('markup in a summary is escaped, and stays out of the subject', !/<img src=x|<script|<a href/i.test(W.mails[0].html) && !/img/.test(W.mails[0].subject));
world(); note('2026-12-30T17:00:00Z', 'A', 'x'); r = await run('2026-12-30T18:00:00Z', { action: 'daily_signups', dry_run: true });
ok('dry run shows it, sends and deletes nothing', r.notes === 1 && !W.mails.length && W.notes.length === 1);

say('\n── payments received ──');
const pay = (at, amount, co) => note(at, `CAD ${amount} — ${co}`, 'Monthly renewal\nItem: Starter ($19.49/mo)\nEmail: owner@example.test\nStripe customer: cus_sample', 'payment');
world();
add('2026-12-30T15:52:00Z', { name: 'Marie Exemple', email: 'marie@example.test', lang: 'fr', signup_referrer_host: 'www.google.ca' }, 'Atelier Exemple inc.');
pay('2026-12-30T14:10:00Z', '19.49', 'Sample Garage Ltd.'); pay('2026-12-30T19:45:00Z', '38.98', 'Boulangerie Test');
note('2026-12-30T20:02:00Z', 'Support run: 1 ignored (sales pitch)', 'One automated sales pitch. No reply sent.');
r = await run('2026-12-31T01:05:00Z');
ok('one email with the three parts, each counted', W.mails.length === 1 && r.listed === 1 && r.payments === 2 && r.notes === 1 && /1 new registration, 2 payments received, 1 support summary — /.test(W.mails[0].subject), W.mails[0].subject);
const body = W.mails[0].html, iPay = body.indexOf('2 payments received</h1>'), iSup = body.indexOf('1 support summary</h1>');
ok('payments sit under their own heading, not under support', iPay > 0 && iPay < body.indexOf('CAD 19.49 — Sample Garage') && body.indexOf('CAD 38.98 — Boulangerie') < iSup && iSup < body.indexOf('Support run'));
ok('the queue is emptied', W.notes.length === 0 && W.marks.filter(x => x.alert_type === 'owner_note').length === 3);
const at3 = process.argv.indexOf('--html3'); if (at3 > 0) fs.writeFileSync(process.argv[at3 + 1], body);
world(); const p1 = pay('2026-12-30T14:10:00Z', '19.49', 'Solo'); await run('2026-12-31T01:05:00Z');
ok('a day with one payment only is sent, no empty part', W.mails.length === 1 && /^💰 1 payment received — /.test(W.mails[0].subject) && !/support summar|new registration/.test(W.mails[0].html));
W.notes.push({ id: p1, created_at: '2026-12-31T10:00:00Z', subject: 'CAD 19.49 — Solo', message: 'x', kind: 'payment' }); await run('2027-01-01T01:05:00Z');
ok('the same payment told again by Stripe the next day: dropped, no second email', W.mails.length === 1 && !W.notes.length);
world(); pay('2026-12-30T14:10:00Z', '19.49', '<img src=x onerror=alert(1)>'); await run('2026-12-31T01:05:00Z');
ok('markup in a company name is escaped, and stays out of the subject', !/<img src=x/.test(W.mails[0].html) && !/img/.test(W.mails[0].subject));

say('\n── referral credits ──');
const credit = (at, amount, co) => note(at, `CAD ${amount} — ${co}`, 'Added to the Stripe balance, part 1 of 2\nEmail: referrer@example.test\nReferral: sample', 'referral');
world();
pay('2026-12-30T14:10:00Z', '19.49', 'Sample Garage Ltd.'); credit('2026-12-30T14:11:00Z', '9.75', 'Marie Exemple'); note('2026-12-30T20:02:00Z', 'Support run: 1 ignored (sales pitch)', 'One automated sales pitch. No reply sent.');
r = await run('2026-12-31T01:05:00Z');
ok('payments, credits and summaries each counted', r.payments === 1 && r.referrals === 1 && r.notes === 1 && /^💰 1 payment received, 1 referral credit, 1 support summary — /.test(W.mails[0].subject), W.mails[0].subject);
const cb = W.mails[0].html, iC = cb.indexOf('1 referral credit</h1>');
ok('a credit has its own part, never counted as money received', iC > cb.indexOf('CAD 19.49') && cb.indexOf('CAD 9.75') > iC && cb.indexOf('1 support summary</h1>') > cb.indexOf('CAD 9.75'));
const at4 = process.argv.indexOf('--html4'); if (at4 > 0) fs.writeFileSync(process.argv[at4 + 1], cb);
world(); credit('2026-12-30T14:11:00Z', '9.75', 'A'); credit('2026-12-30T14:12:00Z', '9.75', 'B'); await run('2026-12-31T01:05:00Z');
ok('credits alone are sent too', /^💰 2 referral credits — /.test(W.mails[0].subject) && !W.notes.length);

say('\n── survey feedback ──');
const survey = (at, co, extra = '') => note(at, `4 / 5 — ${co}`, `Email: client@example.test\nMain reason: Missing a feature\nLiked: Quick to set up\nFeature wanted: Mileage tracking${extra}`, 'survey');
world(); pay('2026-12-30T14:10:00Z', '19.49', 'Sample Garage Ltd.'); survey('2026-12-30T16:20:00Z', 'Atelier Exemple inc.'); note('2026-12-30T20:02:00Z', 'Support run: 1 ignored (sales pitch)', 'One automated sales pitch. No reply sent.');
r = await run('2026-12-31T01:05:00Z');
ok('payments, survey answers and summaries each counted', r.payments === 1 && r.surveys === 1 && r.notes === 1 && /^💰 1 payment received, 1 survey answer, 1 support summary — /.test(W.mails[0].subject), W.mails[0].subject);
const sb = W.mails[0].html, iS = sb.indexOf('1 survey answer</h1>');
ok('an answer has its own part, customer address included', iS > 0 && sb.indexOf('4 / 5 — Atelier') > iS && sb.indexOf('client@example.test') > iS && sb.indexOf('1 support summary</h1>') > sb.indexOf('Mileage tracking'));
const at5 = process.argv.indexOf('--html5'); if (at5 > 0) fs.writeFileSync(process.argv[at5 + 1], sb);
world(); survey('2026-12-30T16:20:00Z', '<img src=x onerror=alert(1)>', '\n<script>x</script>'); await run('2026-12-31T01:05:00Z');
ok('an answer alone is sent; its markup is escaped and stays out of the subject', /^📨 1 survey answer — /.test(W.mails[0].subject) && !/<img src=x|<script/.test(W.mails[0].html) && !/img/.test(W.mails[0].subject) && !W.notes.length);
world(); note('2026-12-30T14:11:00Z', 'Odd', 'x', 'something-new'); await run('2026-12-31T01:05:00Z');
ok('an unknown kind is shown, not lost', /Odd/.test(W.mails[0].html) && !W.notes.length);

say('\n── attacks ──');
world(); add('2026-12-30T15:00:00Z');
for (const [t, n] of [[null, 'no key'], ['public-anon-key', 'the public key'], ['x'.repeat(40), 'a wrong key of the right length']]) {
  r = await run('2026-12-31T01:05:00Z', { action: 'daily_signups', dry_run: true }, t);
  ok(`${n} is refused`, r.status === 401 && !r.html && !W.mails.length);
}
world(); add('2026-12-30T15:00:00Z', { name: '<img src=x onerror=alert(1)>', email: '"><script>@example.test', signup_utm_source: '<b>x' }, 'Co</div><a href="https://evil.example">click</a>');
await run('2026-12-31T01:05:00Z');
ok('markup in a name, company, email or source is escaped', !/<img src=x|<script|<a href|<b>/i.test(W.mails[0].html) && /&lt;img/.test(W.mails[0].html));
ok('nothing a customer typed is in the subject', !/img|Co</.test(W.mails[0].subject));
world(); add('2026-12-30T15:00:00Z');
r = await run('2026-12-30T17:00:00Z', { action: 'daily_signups', dry_run: true, to: 'attacker@example.test' });
ok('dry run shows the email, sends and marks nothing', r.dry_run && r.listed === 1 && /Sample Co/.test(r.html) && !W.mails.length && !W.marks.length);
await run('2026-12-31T01:05:00Z', { action: 'daily_signups', to: 'attacker@example.test' });
ok('the recipient cannot be chosen', W.mails.length === 1 && W.mails[0].to.length === 1 && !/attacker/.test(JSON.stringify(W.mails[0])));
r = await run('2026-12-31T01:05:00Z', { action: 'daily_signup' });
ok('a mistyped action is refused, not sent as a weekly digest', r.status === 400 && W.weekly === 0);
r = await run('2026-12-31T01:05:00Z', {});
ok('the Monday call still reaches the weekly digest', W.weekly === 1);

fs.rmSync(dir, { recursive: true, force: true });
say(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
