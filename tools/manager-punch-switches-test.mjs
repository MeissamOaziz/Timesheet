// What managers may do with punches (Settings > Managers and alerts, 2026-12-16): Clock In/Out, add punches,
// edit or delete punches. Checks the server rule in secure-db (offline, functions loaded from the source) and the
// website's mgrCan helper. Usage: node tools/manager-punch-switches-test.mjs
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const tsFile = path.join(here, '../supabase/functions/secure-db/index.ts');
const ts = fs.readFileSync(tsFile, 'utf8');
const html = fs.readFileSync(path.join(here, '../index.html'), 'utf8');
let passed = 0, failed = 0;
const check = (name, ok, got) => { if (ok) passed++; else { failed++; console.log(`FAIL  ${name}${got !== undefined ? `  (got ${JSON.stringify(got)})` : ''}`); } };

// ── secure-db: the rule itself ───────────────────────────────────────────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mgr-switch-')), out = path.join(dir, 'h.ts');
globalThis.fetch = async () => new Response('[]', { status: 200 });
fs.writeFileSync(out, "globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'svc-key'}[k])},serve:(h)=>{globalThis.__H=h;}};\n" + ts.replace(/^import .*$/gm, '') + '\nexport { roleViolation as __roleViolation, hasWriteOption as __hasWriteOption };\n');
const m = await import(pathToFileURL(out).href);
const { isLivePunchRow, punchSwitchRefusal } = m;
check('secure-db exports the rule', typeof isLivePunchRow === 'function' && typeof punchSwitchRefusal === 'function');

const now = Date.parse('2026-12-16T18:00:00Z');
const CO = '00000000-0000-4000-8000-00000000000c';
const live = { emp_id: 'e', company_id: CO, type: 'IN', punch_date: '2026-12-16', punch_time: '11:00:00' };
const added = { ...live, punched_at: '2026-12-15T15:00:00Z', is_manual: true, source: 'admin' };
check('a Clock In/Out punch is live', isLivePunchRow(live, now) === true);
check('the day before (a browser west of UTC) is still live', isLivePunchRow({ ...live, punch_date: '2026-12-15' }, now) === true);
check('a punch dated three days ago is not live', isLivePunchRow({ ...live, punch_date: '2026-12-13' }, now) === false);
check('a punch with its own instant is not live', isLivePunchRow({ ...live, punched_at: '2026-12-16T18:00:00Z' }, now) === false);
check('a punch marked manual is not live', isLivePunchRow({ ...live, is_manual: true }, now) === false);
check("a punch with source 'admin' is not live", isLivePunchRow({ ...live, source: 'admin' }, now) === false);
check('a punch with no date is not live', isLivePunchRow({ ...live, punch_date: undefined }, now) === false);

const co = (over = {}) => [{ id: CO, managers_can_clock: true, managers_can_add_punches: true, managers_can_edit_punches: true, ...over }];
check('all on: a live punch passes', punchSwitchRefusal('POST', [live], co(), [CO], now) === null);
check('all on: an added punch passes', punchSwitchRefusal('POST', [added], co(), [CO], now) === null);
check('all on: edit and delete pass', punchSwitchRefusal('PATCH', [{ punch_time: '10:00:00' }], co(), [CO], now) === null && punchSwitchRefusal('DELETE', [], co(), [CO], now) === null);
check('columns missing (null) count as on', punchSwitchRefusal('POST', [live, added], [{ id: CO }], [CO], now) === null);

const clockOff = co({ managers_can_clock: false });
check('Clock In/Out off: a live punch is refused', /Clock In\/Out/.test(punchSwitchRefusal('POST', [live], clockOff, [CO], now) || ''));
check('Clock In/Out off: an added punch still passes', punchSwitchRefusal('POST', [added], clockOff, [CO], now) === null);

const addOff = co({ managers_can_add_punches: false });
check('Add off: + Add Punch is refused', /adding punches/.test(punchSwitchRefusal('POST', [added], addOff, [CO], now) || ''));
check('Add off: a whole shift (two rows) is refused', /adding punches/.test(punchSwitchRefusal('POST', [live, added], addOff, [CO], now) || ''));
check('Add off: an old date sent without punched_at counts as added', /adding punches/.test(punchSwitchRefusal('POST', [{ ...live, punch_date: '2026-11-01' }], addOff, [CO], now) || ''));
check('Add off: a live punch still passes', punchSwitchRefusal('POST', [live], addOff, [CO], now) === null);

const editOff = co({ managers_can_edit_punches: false });
check('Edit off: changing a punch is refused', /editing punches/.test(punchSwitchRefusal('PATCH', [{ punch_time: '10:00:00' }], editOff, [CO], now) || ''));
check('Edit off: deleting a punch is refused', /editing punches/.test(punchSwitchRefusal('DELETE', [], editOff, [CO], now) || ''));
check('Edit off: adding still passes', punchSwitchRefusal('POST', [added, live], editOff, [CO], now) === null);
check('a company of another account is left to the scope check', punchSwitchRefusal('POST', [{ ...added, company_id: 'other' }], addOff, [CO], now) === null);

// The rule runs for managers only, before the site scope check.
const pcAt = ts.lastIndexOf("    case 'punches': {");   // the write rule: an earlier case of that name is the read scope
const punchCase = ts.slice(pcAt, ts.indexOf("    case 'time_off':", pcAt));
check('secure-db: punches case checks the switches for managers, then the site scope',
  /if \(!isMgr\) return null;/.test(punchCase) && punchCase.indexOf('managerPunchSwitchViolation') > 0
  && punchCase.indexOf('managerPunchSwitchViolation') < punchCase.indexOf('managerScopeViolation'));
check('secure-db: the company is read from the caller\'s own account', /companies\?id=in\.\(\$\{uniq\.join\(','\)\}\)&admin_id=eq\.\$\{caller\.primaryAdminId\}/.test(ts));

// ── migration ────────────────────────────────────────────────────────────────────────────────────
const mig = fs.readFileSync(path.join(here, '../supabase/migrations/20261218_manager_punch_switches.sql'), 'utf8');
for (const c of ['managers_can_clock', 'managers_can_add_punches', 'managers_can_edit_punches'])
  check(`migration adds ${c}, on by default`, new RegExp(`add column if not exists ${c} boolean not null default true`).test(mig));

// ── website: mgrCan ──────────────────────────────────────────────────────────────────────────────
const a = html.indexOf('const MGR_PERM_COL='), b = html.indexOf('\n}', html.indexOf('function mgrCan(')) + 2;
check('website: mgrCan found', a > 0 && b > a);
const src = html.slice(a, b);
const mk = (role, coRow) => new Function('isManager', 'C', 'Ctx', 'document', `${src}\nreturn {mgrCan, mgrPermChanges};`)(
  () => role === 'manager', { companies: coRow ? [coRow] : [] }, { get: () => null }, { getElementById: () => null });
check('owner can always clock', mk('admin', { id: CO, managers_can_clock: false }).mgrCan('clock') === true);
check('manager can by default', ['clock', 'add', 'edit'].every(w => mk('manager', { id: CO }).mgrCan(w)));
check('manager: clock off', mk('manager', { id: CO, managers_can_clock: false }).mgrCan('clock') === false);
check('manager: add off leaves clock and edit', (() => { const f = mk('manager', { id: CO, managers_can_add_punches: false }).mgrCan; return !f('add') && f('clock') && f('edit'); })());
check('manager: edit off', mk('manager', { id: CO, managers_can_edit_punches: false }).mgrCan('edit') === false);
for (const k of ['modal.mgrClock', 'modal.mgrAdd', 'modal.mgrEdit', 'mgr.clockOff', 'mgr.addOff', 'mgr.editOff'])
  check(`website: ${k} in English and French`, (html.match(new RegExp(`'${k.replace('.', '\\.')}':'`, 'g')) || []).length === 2);
check('website: Clock In/Out hidden from a manager whose owner turned it off', /body\.mgr-no-clock \[data-nav="punch"\]\{display:none !important;\}/.test(html)
  && /classList\.toggle\('mgr-no-clock'/.test(html) && /if\(page==='punch'&&isLoggedIn\(\)&&!mgrCan\('clock'\)\)/.test(html));

// ── "Managers can add or deactivate employees" (managers_can_manage_staff, 2026-12-23) ────────────
// The real request handler, against a fake database: every request is what a hand-made call could send.
{
  const U = n => `00000000-0000-4000-8000-0000000000${n}`;
  const OWN = U('01'), MGR = U('02'), C1 = U('0c'), C2 = U('0d'), S1 = U('51'), S2 = U('52'), E1 = U('e1'), E2 = U('e2'), EX = U('e9');
  let switchOff = true, broken = false, writes = [];
  const emps = [{ id: E1, company_id: C1, site_id: S1, active: true }, { id: E2, company_id: C1, site_id: S1, active: false }, { id: EX, company_id: C2, site_id: S2, active: true }];
  const inList = (q, k) => { const v = q.getAll(k).map(x => x.startsWith('eq.') ? [x.slice(3)] : x.startsWith('in.(') ? x.slice(4, -1).split(',') : null).filter(Boolean); return row => v.every(l => l.includes(String(row[k]))); };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url)), method = (init.method || 'GET').toUpperCase(), q = u.searchParams, tbl = u.pathname.split('/').pop();
    const J = (x, s = 200) => new Response(JSON.stringify(x), { status: s, headers: { 'Content-Type': 'application/json' } });
    if (tbl === 'employees' && method !== 'GET') { writes.push([method, init.body && JSON.parse(init.body)]); return J([{ id: E1 }]); }
    if (tbl === 'employees') return J(emps.filter(inList(q, 'id')).filter(inList(q, 'company_id')));
    if (tbl === 'companies' && q.get('managers_can_manage_staff') === 'eq.false') return broken ? J({}, 500) : J(switchOff ? [{ id: C1 }] : []);
    if (tbl === 'companies') return J([{ id: C1, admin_id: OWN }, { id: C2, admin_id: OWN }].filter(inList(q, 'id')));
    if (tbl === 'sites') return J([{ id: S1, company_id: C1 }, { id: S2, company_id: C2 }].filter(inList(q, 'id')).filter(inList(q, 'company_id')));
    if (tbl === 'manager_sites') return J([{ site_id: S1 }, { site_id: S2 }]);
    return J([]);
  };
  const run = m.__roleViolation, who = role => ({ adminId: role === 'manager' ? MGR : OWN, primaryAdminId: OWN, role });
  check('secure-db: roleViolation reachable from the test', typeof run === 'function');
  if (run) {
    const mgr = (method, body, filter = '') => run('employees', method, body, filter, who('manager'));
    const NEW = { name: 'N', company_id: C1, site_id: S1, active: true };
    const isOff = r => /adding and deactivating/.test(r || '');
    check('staff off: a manager cannot add an employee', isOff(await mgr('POST', NEW)));
    check('staff off: nor an inactive one', isOff(await mgr('POST', { ...NEW, active: false })));
    check('staff off: nor inside a list of rows', isOff(await mgr('POST', [{ ...NEW, company_id: C2, site_id: S2 }, NEW])));
    check('staff off: nor with no company named', /another company/.test(await mgr('POST', { name: 'N', site_id: S1 })));
    check('staff off: nor by naming the other company with this site', /another company/.test(await mgr('POST', { ...NEW, company_id: C2 })));
    check('staff off: nor deactivate one', isOff(await mgr('PATCH', { active: false }, `id=eq.${E1}`)));
    check('staff off: nor reactivate one', isOff(await mgr('PATCH', { active: true }, `id=eq.${E2}`)));
    check('staff off: nor hide it in an ordinary edit', isOff(await mgr('PATCH', { name: 'X', active: null }, `id=eq.${E1}`)));
    check('staff off: nor several at once', isOff(await mgr('PATCH', { active: false }, `id=in.(${E1},${E2})`)));
    check('staff off: an ordinary edit still passes', await mgr('PATCH', { name: 'X' }, `id=eq.${E1}`) === null);
    check('staff off: an edit that repeats the same active value passes', await mgr('PATCH', { name: 'X', active: true }, `id=eq.${E1}`) === null);
    check('staff off in one company: the other company is not affected', await mgr('POST', { ...NEW, company_id: C2, site_id: S2 }) === null && await mgr('PATCH', { active: false }, `id=eq.${EX}`) === null);
    check('staff off: owner and co-admin are not affected', await run('employees', 'POST', NEW, '', who('admin')) === null && await run('employees', 'PATCH', { active: false }, `id=eq.${E1}`, who('admin')) === null);
    check('a manager can never delete an employee', /cannot delete/.test(await mgr('DELETE', null, `id=eq.${E1}`) || ''));
    check('a manager cannot flip the switch', /Forbidden/.test(await run('companies', 'PATCH', { managers_can_manage_staff: true }, `id=eq.${C1}`, who('manager')) || ''));
    // Ways round it found by the security review
    const moved = r => /another company/.test(r || '');
    check('a manager cannot detach an employee from the company', moved(await mgr('PATCH', { company_id: null }, `id=eq.${E1}`)));
    check('nor move one to another company, where the switch is on', moved(await mgr('PATCH', { company_id: C2 }, `id=eq.${E1}`)));
    check("nor add one in a company with another company's site", moved(await mgr('POST', { ...NEW, company_id: C2, site_id: S1 })));
    check("nor move one to another company's site", moved(await mgr('PATCH', { site_id: S1 }, `id=eq.${EX}`)));
    check('an edit that repeats the same site passes', await mgr('PATCH', { name: 'X', site_id: S1 }, `id=eq.${E1}`) === null);
    const opt = m.__hasWriteOption;
    check('write options are recognised, encoded too', ['id=eq.1&columns=active', 'id=eq.1&%63olumns=active', 'columns=site_id&id=eq.1', 'on_conflict=id', '%6Fn_conflict=id'].every(opt));
    check('ordinary filters are not', ['', 'id=eq.1', 'name=eq.columns', 'id=eq.1&select=id,name&order=name.asc'].every(f => !opt(f)));
    broken = true;
    check('switch cannot be read: refused, not allowed', /could not check/.test(await mgr('POST', NEW) || '') && /could not check/.test(await mgr('PATCH', { active: false }, `id=eq.${E1}`) || ''));
    broken = false; switchOff = false;
    check('staff on: adding, deactivating and reactivating pass', await mgr('POST', NEW) === null && await mgr('PATCH', { active: false }, `id=eq.${E1}`) === null && await mgr('PATCH', { active: true }, `id=eq.${E2}`) === null);
    check('staff on: another site is still refused', /site/.test(await mgr('POST', { ...NEW, site_id: U('99') }) || ''));
  }
  const mig2 = fs.readFileSync(path.join(here, '../supabase/migrations/20261226_manager_staff_switch.sql'), 'utf8');
  check('migration adds managers_can_manage_staff, on by default', /add column if not exists managers_can_manage_staff boolean not null default true/.test(mig2));
  check('website: staff off for a manager only', mk('manager', { id: CO, managers_can_manage_staff: false }).mgrCan('staff') === false
    && mk('manager', { id: CO }).mgrCan('staff') === true && mk('admin', { id: CO, managers_can_manage_staff: false }).mgrCan('staff') === true);
  for (const k of ['modal.mgrStaff', 'modal.mgrStaffDesc', 'mgr.staffOff'])
    check(`website: ${k} in English and French`, (html.match(new RegExp(`'${k.replace('.', '\\.')}':'`, 'g')) || []).length === 2);
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
