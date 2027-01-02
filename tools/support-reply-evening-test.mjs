// send-support-reply: a routine summary for the owner can wait for the 8 pm email ("evening": true); nothing else can.
// The real function runs under Node against a fake database and a fake mail provider. Nothing leaves this machine.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../supabase/functions/send-support-reply/index.ts');
const say = console.log;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; say(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x && !c ? '  ' + x : ''}`); };
const SECRET = 's'.repeat(40);
const OWNER = /const OWNER = '([^']+)'/.exec(fs.readFileSync(SRC, 'utf8'))[1];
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
    notes.push(JSON.parse(init.body)); return new Response(null, { status: 201 });
  }
  throw new Error('unexpected request ' + url.pathname);
};
globalThis.Deno = { env: { get: k => ({ SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'k', RESEND_API_KEY: 're_stub' })[k] }, serve: h => { handler = h; } };
console.warn = console.error = () => {};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-reply-'));
fs.copyFileSync(SRC, path.join(dir, 'index.ts'));
await import(pathToFileURL(path.join(dir, 'index.ts')).href);
const post = async (over, db = 201, { old = [], lost = false } = {}) => {
  mails = []; notes = []; dbStatus = db; oldRows = old; lostAnswer = lost;
  const r = await handler(new Request('https://fn/x', { method: 'POST', body: JSON.stringify({ secret: SECRET, to: OWNER, subject: 'Support digest', message: 'One ticket.', ...over }) }));
  return { status: r.status, ...(await r.json()) };
};

let r = await post({ evening: true });
ok('a summary for the owner is kept, no email', r.ok && r.evening === true && notes.length === 1 && !mails.length);
ok('only an id, subject and text are stored', JSON.stringify(Object.keys(notes[0]).sort()) === '["id","message","subject"]');
r = await post({});
ok('without the option it is sent now', r.ok && !r.evening && mails.length === 1 && !notes.length);
r = await post({ evening: true, to: 'customer@example.test' });
ok('a customer reply is always sent now', r.ok && mails.length === 1 && mails[0].to[0] === 'customer@example.test' && !notes.length);
for (const v of ['true', 1, {}]) { await post({ evening: v }); ok(`evening: ${JSON.stringify(v)} is not true`, mails.length === 1 && !notes.length); }
for (const db of [500, 404, 'hang']) { r = await post({ evening: true }, db); ok(`queue failing (${db}): sent now, not lost`, r.ok && mails.length === 1); }
r = await post({ evening: true }, 201, { old: [{ id: 'a' }] });
ok('an older summary still waiting (8 pm email not going out): sent now', r.ok && !r.evening && mails.length === 1 && !notes.length);
r = await post({ evening: true }, 201, { lost: true });
ok('stored but the answer was lost: sent now and taken out of the queue', mails.length === 1 && !notes.length);
await post({ evening: true, message: 'x'.repeat(10001) });
ok('too long for the queue: sent now', mails.length === 1 && !notes.length);
for (const [o, n] of [[{ secret: undefined }, 'no secret'], [{ secret: 'x'.repeat(40) }, 'a wrong secret']]) {
  r = await post({ evening: true, ...o }); ok(`${n} is refused, nothing kept or sent`, r.status === 401 && !mails.length && !notes.length);
}
r = await post({ evening: true, message: '' });
ok('an empty summary is refused', r.status === 400 && !notes.length);

fs.rmSync(dir, { recursive: true, force: true });
say(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
