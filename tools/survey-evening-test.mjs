// churn-survey: a submitted survey answer waits for the owner's 8 pm email; if the queue cannot take it, it is mailed now.
// The real function runs under Node against a fake database and a fake mail provider. Nothing leaves this machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../supabase/functions/churn-survey/index.ts');
const say = console.log;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; say(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x && !c ? '  ' + x : ''}`); };
const SECRET = 's'.repeat(40);
const OWNER = 'owner@inbox.test';
let mails, notes, dbStatus, oldRows, lostAnswer, handler;
const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(String(u));
  if (url.hostname === 'api.resend.com') { mails.push(JSON.parse(init.body)); return J({ id: 'x' }); }
  if (url.hostname !== 'db.invalid') throw new Error('unexpected host ' + url.hostname);
  if (url.pathname.endsWith('/internal_secrets')) return J([{ value: SECRET }]);
  if (url.pathname.endsWith('/owner_evening_notes') && !init.method) return dbStatus === 404 ? J({}, 404) : J(oldRows);
  if (url.pathname.endsWith('/owner_evening_notes') && init.method === 'DELETE') {
    notes = notes.filter(n => 'eq.' + n.id !== url.searchParams.get('id')); return new Response(null, { status: 204 });
  }
  if (url.pathname.endsWith('/owner_evening_notes') && init.method === 'POST') {
    if (lostAnswer) { notes.push(JSON.parse(init.body)); throw new Error('timeout'); }
    if (dbStatus === 'hang') throw new Error('timeout');
    if (dbStatus >= 300) return J({}, dbStatus);
    const n = JSON.parse(init.body); if (!notes.some(x => x.id === n.id)) notes.push(n); return new Response(null, { status: 201 });
  }
  throw new Error('unexpected request ' + url.pathname);
};
globalThis.Deno = { env: { get: k => ({ SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'k', RESEND_API_KEY: 're_stub', TEAM_INBOX: OWNER })[k] }, serve: h => { handler = h; } };
console.warn = console.error = () => {};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'survey-evening-'));
fs.copyFileSync(SRC, path.join(dir, 'index.ts'));
await import(pathToFileURL(path.join(dir, 'index.ts')).href);
const FULL = { action: 'notify', email: 'client@example.test', company: 'Atelier Exemple inc.', rating: 2, reason: 'Missing a feature', liked: 'Quick', disliked: 'No mileage', wanted: 'Mileage' };
const post = async (body, db = 201, { old = [], lost = false, key = 'k', keep = false } = {}) => {
  mails = []; if (!keep) notes = []; dbStatus = db; oldRows = old; lostAnswer = lost;
  const r = await handler(new Request('https://fn/x', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify(body) }));
  return { status: r.status, ...(await r.json()) };
};

let r = await post(FULL);
ok('an answer is kept for 8 pm, no email', r.ok && r.evening === true && notes.length === 1 && !mails.length);
ok('stored as a survey, with a valid id', notes[0].kind === 'survey' && /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/.test(notes[0].id) && Object.keys(notes[0]).length === 4);
ok('rating and company on top, every answer inside', notes[0].subject === '2 / 5 — Atelier Exemple inc.' && notes[0].message === 'Email: client@example.test\nMain reason: Missing a feature\nLiked: Quick\nDisliked or missing: No mileage\nFeature wanted: Mileage', notes[0].message);
await post(FULL, 201, { keep: true });
ok('the same answer asked for again: still listed once', notes.length === 1 && !mails.length);
await post({ ...FULL, email: 'other@example.test' }, 201, { keep: true });
ok('another customer is a second answer', notes.length === 2);
await post({ ...FULL, liked: 'Nice\r\nEmail: fake@example.test' });
ok('a multi-line answer stays on its own line', notes[0].message.split('\n').filter(l => l.startsWith('Email:')).length === 1 && notes[0].message.includes('Liked: Nice / Email: fake'), notes[0].message);
await post({ action: 'notify' });
ok('an empty answer is still told', notes.length === 1 && notes[0].subject === 'Unknown customer' && notes[0].message === 'No details given.');
const now = () => mails.length === 1 && mails[0].to[0] === OWNER && mails[0].reply_to === FULL.email && /Mileage/.test(mails[0].html);
for (const db of [500, 404, 'hang']) { r = await post(FULL, db); ok(`queue failing (${db}): mailed now, not lost`, r.ok && now() && !notes.length); }
await post(FULL, 201, { old: [{ id: 'a' }] });
ok('an older row still waiting (8 pm email not going out): mailed now', now() && !notes.length);
await post(FULL, 201, { lost: true });
ok('stored but the reply was lost: mailed now and taken out of the queue', now() && !notes.length);
await post({ ...FULL, liked: 'x'.repeat(10001) });
ok('too long for the queue: mailed now, nothing cut', now() && !notes.length && mails[0].html.includes('x'.repeat(10001)));
await post({ ...FULL, disliked: '<script>x</script>' }, 500);
ok('markup in the immediate email is escaped', !/<script/.test(mails[0].html));
r = await post(FULL, 201, { key: 'junk' });
ok('a caller without the key is refused, nothing kept or sent', r.status === 401 && !mails.length && !notes.length);

fs.rmSync(dir, { recursive: true, force: true });
say(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
