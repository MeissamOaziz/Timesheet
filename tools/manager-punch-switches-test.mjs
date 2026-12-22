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
fs.writeFileSync(out, "globalThis.Deno={env:{get:(k)=>({SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'svc-key'}[k])},serve:(h)=>{globalThis.__H=h;}};\n" + ts.replace(/^import .*$/gm, ''));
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

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
