// "Also works at": one made-up company with two shops, played end to end. The REAL secure-db code (loaded from the
// source) talks to a REAL local Postgres holding the real functions of the migration, through a small stand-in for the
// REST layer. Owner, co-admin, managers of each shop, another account and both tablets each take their turn.
// Needs a disposable Postgres, like two-sites-sql-test.sh, so it is not part of check.mjs:
//   PGHOST=/tmp/pg PGPORT=54329 PGUSER=postgres node tools/two-sites-e2e.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const DB = `two_sites_e2e_${process.pid}`;
const sh = (cmd, args, env = {}) => execFileSync(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64e6, stdio: ['pipe', 'pipe', 'pipe'] });
const psql = (q, role) => sh('psql', ['-qAtX', '-v', 'ON_ERROR_STOP=1', '-d', DB, '-c', (role ? `set role ${role}; ` : '') + q]).trim();
sh('bash', [path.join(here, 'two-sites-sql-test.sh')], { KEEP_DB: DB });
let passed = 0, failed = 0;
const check = (n, ok, got) => { if (ok) passed++; else { failed++; console.log(`FAIL  ${n}${got !== undefined ? `  (got ${JSON.stringify(got).slice(0, 300)})` : ''}`); } };
try {
const id = (s) => `00000000-0000-0000-0000-0000000000${s}`;
const [CO, CO2, A, B, C, F] = [id('c1'), id('c2'), id('5a'), id('5b'), id('5c'), id('5f')];
const [SAM, ANN, BOB, ZED] = [id('e1'), id('e2'), id('e3'), id('e9')];
psql(`
alter table admins add column role text default 'admin', add column status text default 'active', add column name text;
alter table sites add column description text;
create table admin_sessions(token text primary key, admin_id uuid, expires_at timestamptz);
create function _admin_session_lookup(p_token text) returns table(admin_id uuid, expires_at timestamptz) language sql as $f$ select admin_id, expires_at from admin_sessions where token=p_token $f$;
create table manager_sites(id uuid primary key default gen_random_uuid(), manager_id uuid, site_id uuid);
create table kiosk_devices(id uuid primary key default gen_random_uuid(), company_id uuid, site_id uuid, device_id text, secret_hash text, revoked boolean default false, approved_at timestamptz);
create table shifts(id uuid primary key default gen_random_uuid(), admin_id uuid, company_id uuid, site_id uuid, employee_id uuid, shift_date date, start_time text, end_time text, note text, label_id uuid);
create table internal_secrets(key text primary key, value text);
alter table companies add column managers_see_all_sites boolean default false, add column managers_can_clock boolean default true, add column managers_can_add_punches boolean default true, add column managers_can_edit_punches boolean default true;
alter table audit_log add column table_name text, add column method text, add column filter text, add column company_id uuid;
insert into admins(id,plan,parent_admin_id,role) values ('${id('a1')}','free','${id('a0')}','admin'),('${id('a2')}','free','${id('a0')}','manager'),('${id('a3')}','free','${id('a0')}','manager'),('${id('d0')}','free',null,'admin'),('${id('d9')}','free',null,'admin');
insert into companies(id,admin_id,name) values ('${id('c3')}','${id('d0')}','Trial Co'),('${id('c9')}','${id('d9')}','Old Free Co');
update admins set created_at=now()-interval '40 days' where id='${id('d9')}';
insert into manager_sites(manager_id,site_id) values ('${id('a2')}','${A}'),('${id('a3')}','${B}');
insert into admin_sessions select t, a::uuid, now()+interval '1 day' from (values ('owner','${id('a0')}'),('coadmin','${id('a1')}'),('mgrA','${id('a2')}'),('mgrB','${id('a3')}'),('other','${id('b0')}'),('trial','${id('d0')}'),('oldfree','${id('d9')}')) v(t,a);
delete from punches;
grant select, insert, update, delete on all tables in schema public to service_role; revoke insert, update, delete on employee_sites from service_role; grant usage on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;`);

// ── the REST stand-in: PostgREST's filters turned into SQL, run as service_role ──
const q = (v) => `'${String(v).replace(/'/g, "''")}'`, ident = (c) => { if (!/^[a-z_][a-z0-9_]*$/.test(c)) throw new Error('bad column ' + c); return `"${c}"`; };
const splitTop = (s) => { const out = []; let d = 0, cur = ''; for (const ch of s) { if (ch === '(') d++; if (ch === ')') d--; if (ch === ',' && !d) { out.push(cur); cur = ''; } else cur += ch; } if (cur) out.push(cur); return out; };
function cond(col, opv) {
  let neg = false; if (opv.startsWith('not.')) { neg = true; opv = opv.slice(4); }
  const i = opv.indexOf('.'), op = opv.slice(0, i), v = opv.slice(i + 1); let e;
  if (op === 'in') { const xs = v.slice(1, -1).split(',').filter(Boolean); e = xs.length ? `${ident(col)}::text in (${xs.map((x) => q(x.replace(/^"|"$/g, ''))).join(',')})` : 'false'; }
  else if (op === 'is') e = `${ident(col)} is ${({ null: 'null', true: 'true', false: 'false' })[v]}`;
  else if (op === 'eq' || op === 'neq') e = `${ident(col)}::text ${op === 'eq' ? '=' : '<>'} ${v === 'true' || v === 'false' ? q(v) : q(v)}`;
  else e = `${ident(col)} ${({ gt: '>', gte: '>=', lt: '<', lte: '<=' })[op]} ${q(v)}`;
  return neg ? `not (${e})` : `(${e})`;
}
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url), method = init.method || 'GET', body = init.body ? JSON.parse(init.body) : null;
  const J = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: h });
  calls.push(`${method} ${u.pathname}${u.search}`);
  if (!u.pathname.startsWith('/rest/v1/')) return J({}, 404);
  const table = u.pathname.slice(9);
  try {
    if (table.startsWith('rpc/')) {
      const fn = table.slice(4); ident(fn);
      const args = Object.entries(body || {}).map(([k, v]) => `${ident(k)} => ${v === null ? 'null' : Array.isArray(v) && v.every((x) => typeof x === 'string') && k !== 'p_sites' || fn === '_sites_multi_people' ? `array[${v.map(q)}]::uuid[]` : typeof v === 'object' ? q(JSON.stringify(v)) + '::jsonb' : q(v)}`).join(', ');
      const meta = psql(`select p.proretset, t.typtype from pg_proc p join pg_type t on t.oid=p.prorettype where p.proname=${q(fn)} limit 1`).split('|');
      if (!meta[0]) return J({ message: 'no such function ' + fn }, 404);
      const out = psql(meta[0] === 't' ? (meta[1] === 'b' ? `select coalesce(json_agg(x),'[]') from ${fn}(${args}) x` : `select coalesce(json_agg(row_to_json(x)),'[]') from ${fn}(${args}) x`) : `select to_json(${fn}(${args}))`, 'service_role');
      return J(out ? JSON.parse(out) : null);
    }
    ident(table);
    const where = []; let order = '', limit = '', offset = '', sel = '*';
    for (const part of decodeURIComponent(u.search.slice(1)).split('&').filter(Boolean)) {
      const i = part.indexOf('='), k = part.slice(0, i), v = part.slice(i + 1);
      if (k === 'select') { if (v !== '*') sel = v.split(',').map(ident).join(','); } else if (k === 'limit') limit = ` limit ${+v}`; else if (k === 'offset') offset = ` offset ${+v}`;
      else if (k === 'order') order = ' order by ' + v.split(',').map((o) => { const [c, d] = o.split('.'); return ident(c) + (d === 'desc' ? ' desc' : ' asc'); }).join(',');
      else if (k === 'or') where.push(`(${splitTop(v.slice(1, -1)).map((x) => { const j = x.indexOf('.'); return cond(x.slice(0, j), x.slice(j + 1)); }).join(' or ')})`);
      else where.push(cond(k, v));
    }
    const w = where.length ? ' where ' + where.join(' and ') : '';
    const ret = (sql) => { const o = psql(sql, 'service_role'); return o ? JSON.parse(o) : []; };
    if (method === 'GET') {
      const n = psql(`select count(*) from ${ident(table)}${w}`, 'service_role');
      return J(ret(`select coalesce(json_agg(row_to_json(x)),'[]') from (select ${sel} from ${ident(table)}${w}${order}${limit}${offset}) x`), 200, { 'content-range': `0-0/${n}` });
    }
    if (method === 'DELETE') return J(ret(`with x as (delete from ${ident(table)}${w} returning *) select coalesce(json_agg(row_to_json(x)),'[]') from x`));
    const rows = Array.isArray(body) ? body : [body], cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    if (method === 'POST') return J(ret(`with x as (insert into ${ident(table)} (${cols.map(ident)}) select ${cols.map(ident)} from jsonb_populate_recordset(null::${ident(table)}, ${q(JSON.stringify(rows))}::jsonb) returning *) select coalesce(json_agg(row_to_json(x)),'[]') from x`.replace(/select (.*?) from jsonb_populate/, (m) => m)), 201);
    if (method === 'PATCH') return J(ret(`with b as (select * from jsonb_populate_record(null::${ident(table)}, ${q(JSON.stringify(body))}::jsonb)), x as (update ${ident(table)} t set ${cols.map((c) => `${ident(c)}=(select ${ident(c)} from b)`)}${w} returning *) select coalesce(json_agg(row_to_json(x)),'[]') from x`));
  } catch (e) { const m = String(e.stderr || e.message); if (process.env.DEBUG) console.log(method, table, m.slice(0, 400)); return J({ message: m.slice(0, 300) }, /permission denied/.test(m) ? 403 : 400); }
  return J({}, 405);
};

const src = process.env.SECURE_DB || path.join(here, '../supabase/functions/secure-db/index.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'two-sites-')), out = path.join(dir, 'h.ts');
fs.writeFileSync(out, "globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'svc-key'}[k])},serve:(h)=>{globalThis.__H=h;}};\nglobalThis.EdgeRuntime={waitUntil:()=>{}};\n" + fs.readFileSync(src, 'utf8').replace(/^import .*$/gm, ''));
await import(pathToFileURL(out).href);
const send = async (o) => { const r = await globalThis.__H(new Request('https://x/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) })); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* empty */ } return { s: r.status, j }; };
const as = (sessionToken) => ({
  get: (table, filter = '') => send({ sessionToken, table, method: 'GET', filter }), post: (table, body) => send({ sessionToken, table, method: 'POST', body }),
  patch: (table, filter, body) => send({ sessionToken, table, method: 'PATCH', filter, body }), del: (table, filter) => send({ sessionToken, table, method: 'DELETE', filter }),
  sites: (employee_id, sites, main_phone_ok = true) => send({ sessionToken, action: 'employee_sites_set', body: { employee_id, main_phone_ok, sites } }),
});
const tablet = (site) => ({
  boot: () => send({ kioskSiteId: site, kioskV: 2, action: 'kiosk_bootstrap' }), emps: () => send({ kioskSiteId: site, kioskV: 2, table: 'employees', method: 'GET', filter: 'order=name.asc' }),
  punches: () => send({ kioskSiteId: site, kioskV: 2, table: 'punches', method: 'GET', filter: 'order=punched_at.desc' }),
  pin: (employee_id, pin) => send({ kioskSiteId: site, kioskV: 2, action: 'kiosk_verify_pin', body: { employee_id, pin } }),
  punch: (emp_id, type, pinToken, over = {}) => send({ kioskSiteId: site, kioskV: 2, pinToken, table: 'punches', method: 'POST', body: { emp_id, type, site_id: site, company_id: CO, ...over } }),
  missed: (emp_id, pinToken) => send({ kioskSiteId: site, kioskV: 2, pinToken, table: 'missed_punch_requests', method: 'POST', body: { emp_id, type: 'OUT', site_id: site, requested_date: '2026-12-21', requested_time: '17:00', reason: 'forgot' } }),
});
const owner = as('owner'), co = as('coadmin'), mgrA = as('mgrA'), mgrB = as('mgrB'), other = as('other'), tA = tablet(A), tB = tablet(B), tC = tablet(C);
const names = (r) => (Array.isArray(r.j) ? r.j : r.j?.employees || []).map((e) => e.name).sort().join(',');
const S = (site_id, phone_ok = true) => ({ site_id, phone_ok });

// ── before: Sam is at Shop A only ──
check('before: tablet B does not list Sam', names(await tB.boot()) === 'Bob OnlyB');
check('before: Sam\'s right PIN at tablet B is refused', (await tB.pin(SAM, '1111')).j.ok === false);
check('before: manager B does not see Sam', names(await mgrB.get('employees')) === 'Bob OnlyB', (await mgrB.get('employees')).j);

// ── who may set it ──
check('manager A cannot add a second site', (await mgrA.sites(SAM, [S(B)])).s === 403);
check('another account cannot', (await other.sites(SAM, [S(B)])).s === 403);
check('nobody without a session', (await send({ action: 'employee_sites_set', body: { employee_id: SAM, main_phone_ok: true, sites: [S(B)] } })).s === 401);
check('a tablet cannot', (await send({ kioskSiteId: B, action: 'employee_sites_set', body: { employee_id: SAM, main_phone_ok: true, sites: [S(B)] } })).s === 401);
check('the owner cannot point at another account\'s site', (await owner.sites(SAM, [S(F)])).s === 400);
check('malformed bodies refused', (await owner.sites(SAM, [{ site_id: B }])).s === 400 && (await owner.sites('x', [])).s === 400 && (await owner.sites(SAM, 'B')).s === 400);
check('writing the table directly is refused (add, change, delete)', (await owner.post('employee_sites', { employee_id: SAM, site_id: B, company_id: CO })).s === 403 && (await owner.patch('employee_sites', `employee_id=eq.${SAM}`, { phone_ok: true })).s === 403 && (await owner.del('employee_sites', `employee_id=eq.${SAM}`)).s === 403);
check('nothing was written', psql('select count(*) from employee_sites') === '0');
check('the owner adds Shop B', (await owner.sites(SAM, [S(B)])).j?.ok === true);
check('a co-admin can too', (await co.sites(SAM, [S(B)])).j?.ok === true);
{ const r = await owner.get('employee_sites', `company_id=in.(${CO})`); check('the owner reads it back', r.j?.length === 1 && r.j[0].employee_id === SAM && r.j[0].site_id === B && r.j[0].phone_ok === true, r.j); }
check('another account reads nothing', (await other.get('employee_sites')).j?.length === 0);
check('no session reads nothing', (await send({ table: 'employee_sites', method: 'GET' })).s === 401 && (await send({ kioskSiteId: B, table: 'employee_sites', method: 'GET' })).s === 401);

// ── the two tablets ──
check('tablet A: Ann and Sam', names(await tA.boot()) === 'Ann OnlyA,Sam Shared');
check('tablet B: Bob and Sam', names(await tB.boot()) === 'Bob OnlyB,Sam Shared');
{ const r = await tB.emps(); check('tablet B, five-minute staff refresh: Bob and Sam, both at Shop B, no PIN or email', names(r) === 'Bob OnlyB,Sam Shared' && r.j.every((e) => e.site_id === B && e.has_pin && !('pin' in e) && !('email' in e)), r.j); }
check('tablet C: nobody', names(await tC.boot()) === '' && names(await tC.emps()) === '');
{ const up = tablet(B.toUpperCase()); const n = +psql(`select count(*) from audit_log where event='kiosk_pin_attempt'`); await up.pin(SAM.toUpperCase(), '0000'); check('another casing of the ids is counted under the same site and person', psql(`select count(distinct table_name||filter) from audit_log where event='kiosk_pin_attempt' and lower(table_name)='site:${B}' and lower(filter)='emp:${SAM}'`) === '1' && +psql(`select count(*) from audit_log where event='kiosk_pin_attempt'`) > n - 1); }
check('Ann is still refused at tablet B', (await tB.pin(ANN, '2222')).j.ok === false);
check('Zed of the other account is refused everywhere', (await tA.pin(ZED, '9999')).j.ok === false && (await tB.pin(ZED, '9999')).j.ok === false);
check('a wrong PIN is refused', (await tB.pin(SAM, '0000')).j.ok === false);
const pA = (await tA.pin(SAM, '1111')).j.proof; check('Sam\'s PIN works at tablet A', !!pA);
{ const r = await tA.punch(SAM, 'IN', pA); check('Sam clocks in at Shop A', r.s === 201 && r.j[0].site_id === A && r.j[0].site_name === 'Shop A', r); }
{ const r = await tB.punches(); const last = r.j.find((p) => p.emp_id === SAM); check('tablet B knows he is in, at Shop A', last?.type === 'IN' && last.site_name === 'Shop A', r.j); check('...without ever being told the id of Shop A', !JSON.stringify(r.j).includes(A)); }
psql(`update punches set punched_at=punched_at-interval '2 hours'`);
const pB = (await tB.pin(SAM, '1111')).j.proof; check('Sam\'s PIN works at tablet B', !!pB);
check('the proof of tablet A does not open tablet B', (await tB.punch(SAM, 'OUT', pA)).s === 401);
{ const r = await tB.punch(SAM, 'OUT', pB); check('Sam clocks out at Shop B', r.s === 201 && r.j[0].site_id === B && r.j[0].site_name === 'Shop B' && r.j[0].company_id === CO, r); }
{ const r = await tA.punches(); const last = r.j.find((p) => p.emp_id === SAM); check('tablet A knows he is out', last?.type === 'OUT' && last.site_name === 'Shop B', r.j); }
check('Ann cannot be punched at Shop B even with a proof', (await tB.punch(ANN, 'IN', pB)).s === 403);
check('a missed punch can be reported at Shop B', (await tB.missed(SAM, pB)).s === 201 && psql(`select site_id from missed_punch_requests where emp_id='${SAM}'`) === B);
check('payroll sees one shift of 2 hours', psql(`select round(extract(epoch from max(punched_at)-min(punched_at))/3600) || '|' || count(*) from punches where emp_id='${SAM}'`) === '2|2');

// ── managers ──
check('manager B now sees Sam', names(await mgrB.get('employees')) === 'Bob OnlyB,Sam Shared');
check('manager A sees Ann and Sam, not Bob', names(await mgrA.get('employees')) === 'Ann OnlyA,Sam Shared');
check('manager B sees both of Sam\'s punches, so the clock state is right', (await mgrB.get('punches', 'order=punched_at.desc')).j.filter((p) => p.emp_id === SAM).length === 2);
check('manager A too, although the clock-out was at Shop B', (await mgrA.get('punches')).j.filter((p) => p.emp_id === SAM).length === 2);
check('manager B does not see Ann\'s', !(await mgrB.get('punches')).j.some((p) => p.emp_id === ANN));
check('manager B reads who shares his site', (await mgrB.get('employee_sites')).j.length === 1 && (await mgrA.get('employee_sites')).j.length === 1);
check('manager B cannot edit Sam (his main site is Shop A)', (await mgrB.patch('employees', `id=eq.${SAM}`, { name: 'X' })).s === 403);
check('manager A cannot flip the phone switch of the main site', (await mgrA.patch('employees', `id=eq.${SAM}`, { main_site_phone_ok: false })).s === 403);
const add = (site_id, site_name) => ({ emp_id: SAM, emp_name: 'Sam Shared', company_id: CO, type: 'IN', punch_date: '2026-12-20', punch_time: '08:00:00', punched_at: '2026-12-20T15:00:00Z', is_manual: true, source: 'admin', site_id, site_name });
check('manager B can add a punch for Sam at Shop B', (await mgrB.post('punches', add(B, 'Shop B'))).s === 201);
check('manager B cannot add one at Shop A', (await mgrB.post('punches', add(A, 'Shop A'))).s === 403);
{ const pid = psql(`select id from punches where emp_id='${SAM}' and site_id='${A}' limit 1`); check('manager B cannot change or delete Sam\'s Shop A punch', (await mgrB.patch('punches', `id=eq.${pid}`, { punch_time: '09:00:00' })).s === 403 && (await mgrB.del('punches', `id=eq.${pid}`)).s === 403); }
psql(`update admins set scheduling_addon=true where id='${id('a0')}'`);
const shift = (employee_id, site_id) => ({ admin_id: id('a0'), company_id: CO, site_id, employee_id, shift_date: '2026-12-24', start_time: '08:00', end_time: '12:00' });
check('manager B can schedule Sam at Shop B', (await mgrB.post('shifts', shift(SAM, B))).s === 201);
await owner.post('shifts', shift(SAM, A)); check('manager B sees Sam\'s shift at Shop A too, not Ann\'s', (await mgrB.get('shifts')).j.length === 2);
check('manager B cannot schedule Sam at Shop A, nor Ann at Shop B', (await mgrB.post('shifts', shift(SAM, A))).s === 403 && (await mgrB.post('shifts', shift(ANN, B))).s === 403);

// ── taking it away ──
check('the owner removes Shop B', (await owner.sites(SAM, [])).j?.ok === true);
check('tablet B: Sam is gone at once, and his PIN is refused', names(await tB.boot()) === 'Bob OnlyB' && (await tB.pin(SAM, '1111')).j.ok === false);
check('...and a proof from before no longer punches', (await tB.punch(SAM, 'IN', pB)).s === 403);
check('his Shop B punches are kept', psql(`select count(*) from punches where emp_id='${SAM}' and site_id='${B}'`) === '2');

// ── the trial: a new Free account may have two sites for 14 days ──
const trial = as('trial'), old = as('oldfree'), CT = id('c3'), CF = id('c9');
{ const a = await trial.post('sites', { company_id: CT, name: 'One' }), b = await trial.post('sites', { company_id: CT, name: 'Two' }), c = await trial.post('sites', { company_id: CT, name: 'Three' });
  check('trial: two sites, not three', a.s === 201 && b.s === 201 && c.s === 403 && /2 sites/.test(c.j.error), [a.s, b.s, c]);
  const e = await trial.post('employees', { company_id: CT, site_id: a.j[0].id, name: 'Tia Trial', pin: '4444', active: true });
  check('trial: an employee on both', e.s === 201 && (await trial.sites(e.j[0].id, [S(b.j[0].id)])).j?.ok === true, e);
  check('trial: the second tablet lists them', names(await tablet(b.j[0].id).boot()) === 'Tia Trial');
  for (let i = 0; i < 9; i++) await trial.post('employees', { company_id: CT, site_id: a.j[0].id, name: 'P' + i, pin: '1000', active: true });
  const over = await trial.post('employees', { company_id: CT, site_id: a.j[0].id, name: 'Eleventh', pin: '1000', active: true });
  check('trial: the 11th employee is refused (limit of 10, unchanged)', over.s === 403 && /10 active/.test(over.j.error), over);
  psql(`update admins set created_at=now()-interval '15 days' where id='${id('d0')}'`);
  check('trial over: the second tablet no longer lists them, the first does', names(await tablet(b.j[0].id).boot()) === '' && names(await tablet(a.j[0].id).boot()).includes('Tia Trial'));
  check('trial over: both sites are still there', psql(`select count(*) from sites where company_id='${CT}'`) === '2'); }
{ const a = await old.post('sites', { company_id: CF, name: 'One' }), b = await old.post('sites', { company_id: CF, name: 'Two' }); check('Free after the trial: one site only, as before', a.s === 201 && b.s === 403, [a.s, b]); }

// ── plan over at Acme, then deleting a shop ──
psql(`update admins set plan='free', created_at=now()-interval '60 days' where id='${id('a0')}'`);
check('plan over: manager B no longer sees Sam, nor any punch of his at Shop A', !names(await mgrB.get('employees')).includes('Sam') && !(await mgrB.get('punches')).j.some((p) => p.emp_id === SAM && p.site_id === A));
psql(`update admins set plan='growth' where id='${id('a0')}'`);
// ── Starter: not included, and nobody can give it to themselves through the API ──
psql(`update admins set plan='starter', email='boss@acme.test' where id='${id('a0')}'`);
{ const r = await owner.sites(SAM, [S(B)]); check('Starter: adding a second site is refused with the reason', r.s === 403 && /not included in your plan/.test(r.j.error), r); }
await send({ sessionToken: 'owner', table: 'companies', method: 'PATCH', filter: `id=eq.${CO}`, body: { multi_site_included: true } });
await send({ sessionToken: 'owner', table: 'plan_exceptions', method: 'POST', body: { feature: 'multi_site', owner_email: 'boss@acme.test' } });
check('Starter: writing the switch or the exceptions table from a session changes nothing', psql(`select multi_site_included from companies where id='${CO}'`) === 'f' && psql('select count(*) from plan_exceptions') === '0' && (await owner.sites(SAM, [S(B)])).s === 403);
{ const r = await send({ sessionToken: 'owner', table: 'plan_exceptions', method: 'GET', filter: 'select=*' }); check('the exceptions cannot be read from a session', r.s >= 400, r); }
psql(`select grant_multi_site('boss@acme.test')`);
check('Starter with an exception: works, and the website is told', (await owner.sites(SAM, [S(B)])).s === 200 && (await owner.get('companies')).j.find((c) => c.id === CO).multi_site_included === true);
psql(`update admins set plan='growth' where id='${id('a0')}'`);
await owner.sites(SAM, [S(B)]);
const rehome = (sessionToken, site_id) => send({ sessionToken, action: 'site_rehome_shared', body: { site_id } });
check('only an owner or co-admin of the account can prepare a site for deletion', (await rehome('mgrA', A)).s === 403 && (await rehome('other', A)).s === 403 && (await rehome(null, A)).s === 401 && (await rehome('owner', F)).s === 403);
{ const r = await rehome('owner', A); check('Sam moves to Shop B before Shop A goes', r.s === 200 && r.j.moved === 1 && psql(`select site_id from employees where id='${SAM}'`) === B, r); }

console.log(`${passed} passed, ${failed} failed`);
} finally { try { sh('psql', ['-q', '-d', 'postgres', '-c', `drop database if exists ${DB} with (force)`]); } catch { /* left behind on a disposable server */ } }
process.exit(failed ? 1 : 0);
