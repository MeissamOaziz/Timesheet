// Who the page treats as super admin, run in jsdom (no browser needed).
// The page used to name one address in its source and treat that address as super admin whatever the role said.
// Now only the role of the signed-in session counts (the server sets it at sign-in and checks it on every request),
// and no page names anybody's address. This file holds no real address on purpose: the repo is public.
import { JSDOM, VirtualConsole } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

console.log('\n── the source');
for (const f of ['index.html', 'employee.html', 'sw.js']) {
  ok(`${f} has no super admin address constant`, !/SUPER_ADMIN_EMAIL/.test(readFileSync(join(ROOT, f), 'utf8')));
}

const errors = [];
const vc = new VirtualConsole(); vc.on('jsdomError', e => errors.push(String(e.message || e).slice(0, 200)));
const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'https://www.punchclock.ca/', virtualConsole: vc, pretendToBeVisual: true,
  beforeParse(w) {
    w.fetch = async () => ({ ok: true, status: 200, text: async () => '[]', json: async () => [] });
    w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
    w.scrollTo = () => {};
    w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    // jsdom has no canvas: a stand-in that accepts every call, so the page's own drawing does not stop the run
    const fake = new Proxy(function () {}, { get: (t, k) => k === 'canvas' ? {} : (k === 'measureText' ? () => ({ width: 0 }) : fake), apply: () => fake, set: () => true });
    w.HTMLCanvasElement.prototype.getContext = () => fake; w.HTMLCanvasElement.prototype.toDataURL = () => '';
  } });
const w = dom.window; const E = s => w.eval(s);
await new Promise(r => setTimeout(r, 1500));
const tick = () => new Promise(r => setTimeout(r, 60));
const sess = (role, extra = {}) => E(`localStorage.setItem('pc_sess',JSON.stringify(${JSON.stringify({ id: 'a1', name: 'Pat', email: 'pat@example.test', token: 'tok_aaaaaaaaaaaaaaaa', ...(role ? { role } : {}), ...extra })})); window._demoMode=false;`);
const isSuper = () => !!E('isSuperAdmin()');

console.log('\n── the role decides, nothing else');
ok('isSuperAdmin does not read the email', !/email/i.test(E('isSuperAdmin.toString()')));
sess('super_admin'); ok('role super_admin is super admin', isSuper() === true);
sess('super_admin', { email: 'someone.else@example.test' }); ok('...whatever the address', isSuper() === true);
sess('admin'); ok('an owner is not super admin', isSuper() === false);
sess('admin', { parent_admin_id: 'p1' }); ok('a co-admin is not super admin', isSuper() === false);
sess('manager'); ok('a manager is not super admin', isSuper() === false);
sess(null); ok('a session with no role is not super admin', isSuper() === false);
for (const role of ['Super_Admin', 'superadmin', 'super_admin ', true, 1]) {
  sess(role); ok(`a role of ${JSON.stringify(role)} is not super admin`, isSuper() === false);
}
E(`localStorage.removeItem('pc_sess'); sessionStorage.removeItem('pc_sess');`);
ok('signed out is not super admin', isSuper() === false);

console.log('\n── an account that is not super admin');
sess('admin');
const planIs = () => E(`(function(){try{return getCompanyPlan(null)===PLANS.unlimited}catch(e){return 'err '+e.message}})()`);
sess('admin', { plan: 'free' });
ok('a Free account is not handed the unlimited plan', planIs() === false, String(planIs()));
sess('super_admin', { plan: 'free' });
ok('(a super admin is)', planIs() === true, String(planIs()));
sess('admin', { plan: 'free' });
E(`currentPage='dashboard'`);
try { await E(`navigate('platform')`); } catch (_) {}
await tick();
ok('opening the Platform page lands on the dashboard', E('currentPage') !== 'platform', E('currentPage'));
try { await E(`navigate('accounts')`); } catch (_) {}
await tick();
ok('opening the Accounts page lands on the dashboard', E('currentPage') !== 'accounts', E('currentPage'));

console.log('\n── the Edit Admin form');
const openRow = async row => {
  E(`DB.all=async()=>[${JSON.stringify(row)}]; document.getElementById('editAdminRole').disabled=false;`);
  E(`openEditAdminModal(${JSON.stringify(row.id)})`); await tick();
  return E(`document.getElementById('editAdminRole').disabled`);
};
sess('super_admin');
ok('role is locked on a super admin row', await openRow({ id: 'r1', name: 'Root', email: 'root@example.test', role: 'super_admin', plan: 'unlimited', status: 'active' }) === true);
ok('role is free on an admin row', await openRow({ id: 'r2', name: 'Owner', email: 'owner@example.test', role: 'admin', plan: 'free', status: 'active' }) === false);
ok('role is free on a row with no role', await openRow({ id: 'r3', name: 'Old', email: 'old@example.test', plan: 'free', status: 'active' }) === false);
ok('an address alone never locks a row', await openRow({ id: 'r4', name: 'Same', email: 'pat@example.test', role: 'admin', plan: 'free', status: 'active' }) === false);
ok('the other fields stay editable on a super admin row', (await openRow({ id: 'r1', name: 'Root', email: 'root@example.test', role: 'super_admin', plan: 'unlimited', status: 'active' })) === true
  && E(`document.getElementById('editAdminStatus').disabled`) === false && E(`document.getElementById('editAdminName').disabled`) === false);

const real = errors.filter(e => !/Could not load (script|link)|Not implemented|getContext|leaflet|L is not defined|XLSX/i.test(e));
console.log('\npage errors:', real.slice(0, 8));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
