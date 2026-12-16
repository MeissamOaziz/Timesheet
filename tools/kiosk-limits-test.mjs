// The two limits a clock-in tablet runs into, against a small database that remembers: wrong PINs and visitor
// check-ins, sent one by one and all at once. Offline. Usage: node tools/kiosk-limits-test.mjs [secure-db.ts]
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { pathToFileURL, fileURLToPath } from 'node:url';
const file = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '../supabase/functions/secure-db/index.ts');
const SITE = '00000000-0000-4000-8000-00000000000a', EMP = '00000000-0000-4000-8000-0000000000e1', CO = '00000000-0000-4000-8000-00000000000c';
let log = [], visitors = [], judged = 0, now = Date.now(), seq = 0;
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (u, init = {}) => {
  const url = new URL(u), t = url.pathname.split('/rest/v1/')[1], q = url.searchParams, m = init.method || 'GET', b = init.body ? JSON.parse(init.body) : null;
  await new Promise(r => setTimeout(r, Math.random() * 4)); // requests overlap, as they do for real
  const eq = k => (q.get(k) || '').replace(/^eq\./, '');
  if (t === 'audit_log') {
    if (m === 'POST') { const row = { id: ++seq, at: now, ...b }; log.push(row); return json([{ id: row.id }], 201); }
    const hit = r => ['id', 'event', 'filter', 'table_name'].every(k => !q.has(k) || String(r[k]) === eq(k)) && (!q.has('at') || r.at >= now - (Date.now() - Date.parse(q.get('at').slice(4))));
    if (m === 'DELETE') { log = log.filter(r => !hit(r)); return new Response(null, { status: 204 }); }
    if (m === 'PATCH') { log.filter(hit).forEach(r => Object.assign(r, b)); return new Response(null, { status: 204 }); }
    return json(log.filter(hit).slice(0, Number(q.get('limit') || 1000)).map(r => ({ id: r.id })));
  }
  if (t === 'sites') return json([{ id: SITE, company_id: CO }]);
  if (t === 'companies') return json([{ visitor_checkin_enabled: true }]);
  if (t === 'employees') { judged++; return json([{ id: EMP, site_id: SITE, pin: '1234' }]); }
  if (t === 'visitors' && m === 'POST') { visitors.push(b); return json([{ id: 'v', ...b }], 201); }
  return json([]);
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiosk-limits-')), out = path.join(dir, 'h.ts');
fs.writeFileSync(out, "globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'svc-key'}[k])},serve:(h)=>{globalThis.__H=h;}};\n" + fs.readFileSync(file, 'utf8').replace(/^import .*$/gm, ''));
await import(pathToFileURL(out).href);
const send = async p => (await globalThis.__H(new Request('https://fn/', { method: 'POST', body: JSON.stringify({ kioskV: 2, kioskSiteId: SITE, ...p }) }))).status;
const pin = p => send({ action: 'kiosk_verify_pin', body: { employee_id: EMP, pin: p } });
const visit = () => send({ table: 'visitors', method: 'POST', body: { site_id: SITE, full_name: 'V' } });
const reset = () => { log = []; visitors = []; judged = 0; };
let bad = 0; const check = (n, ok, got) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${ok ? '' : `  (got ${got})`}`); if (!ok) bad++; };

for (let i = 0; i < 5; i++) await pin('0000');
check('five wrong PINs are judged', judged === 5, judged);
now += 8 * 60e3; let last; for (let i = 0; i < 20; i++) last = await pin('1234');
check('then the employee is locked, even with the right PIN', last === 429 && judged === 5, `${last}, ${judged}`);
now += 3 * 60e3;
check('taps while locked did not extend the lock: open again after ten minutes', (await pin('1234')) === 200, 'still locked');
check('the tries made while locked stay on record', log.filter(r => r.event === 'kiosk_pin_locked').length === 20, log.length);
reset(); await Promise.all(Array.from({ length: 100 }, () => pin('0000')));
check('100 wrong PINs at once: at most five are judged', judged <= 5, judged);
reset(); const all = await Promise.all(Array.from({ length: 500 }, visit));
check('500 visitors at once: at most 200 are written', visitors.length <= 200, visitors.length);
check('the others are told to wait', all.every(s => s === 201 || s === 429), [...new Set(all)].join());
reset(); for (let i = 0; i < 200; i++) await visit();
check('200 visitors in an hour all get in, the next one waits', visitors.length === 200 && (await visit()) === 429, visitors.length);
now += 61 * 60e3;
check('an hour later check-in works again', (await visit()) === 201, 'refused');
fs.rmSync(dir, { recursive: true, force: true });
console.log(bad ? `${bad} failed` : 'all passed'); process.exit(bad ? 1 : 0);
