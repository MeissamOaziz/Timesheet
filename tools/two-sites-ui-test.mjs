// One employee at two sites ("Also works at"), the page side: the employee window, the list, the second site of the
// 14-day preview, the tablet list, a shift that starts at one shop and ends at the other, deleting a site, and the site
// choice in the employee portal. The server is stubbed here; tools/two-sites-e2e.mjs plays the real one.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.ico': 'image/x-icon' };
const server = await new Promise(r => { const s = createServer(async (q, res) => { try {
  const rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const f = normalize(join(ROOT, rel));
  if (!f.startsWith(normalize(ROOT)) || !(await stat(f)).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(f).pipe(res); } catch { res.writeHead(404).end(); } }); s.listen(0, '127.0.0.1', () => r(s)); });
const BASE = `http://127.0.0.1:${server.address().port}`;
let pass = 0, fail = 0;
const ok = (n, c, x) => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${c || x === undefined ? '' : '  ' + JSON.stringify(x).slice(0, 400)}`); };
const browser = await chromium.launch();
const A = 'aaaaaaaa-0000-4000-8000-00000000000a', B = 'bbbbbbbb-0000-4000-8000-00000000000b';

// The admin page with a made-up company, two shops, and every server call recorded in window.__calls.
async function admin(lang, { role = 'admin', plan = 'free', ageDays = 2, given = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.route('**/functions/v1/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.route('**/rest/v1/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto(BASE + '/index.html', { waitUntil: 'networkidle' });
  await page.evaluate(({ lang, role, plan, ageDays, given, A, B }) => {
    setLang(lang); hideLanding(); document.getElementById('loadingOverlay').classList.add('hidden');
    Sess.set({ id: 'a1', email: 'o@t.ca', status: 'active', role, plan, token: 't', parent_admin_id: role === 'manager' ? 'a0' : null }, false);
    if (role === 'manager') C.primaryAdmin = { id: 'a0', plan: 'growth' };
    const co = { id: 'co1', name: 'Two Shops', remote_punch_enabled: true, multi_site_included: given };
    C.companies = [co]; C.sites = [{ id: A, name: 'North Shop', company_id: 'co1' }, { id: B, name: 'South <b>Shop</b>', company_id: 'co1' }];
    C.employees = [{ id: 'e1', name: 'Tina Two', site_id: A, company_id: 'co1', active: true, pin: '4821', email: 't@t.ca', send_report: true, remote_punch_enabled: true, main_site_phone_ok: true },
      { id: 'e2', name: 'Nora North', site_id: A, company_id: 'co1', active: true, pin: '1357', remote_punch_enabled: false, main_site_phone_ok: true }];
    C.punches = []; C.empSites = {}; C.acctCreatedAt = new Date(Date.now() - ageDays * 864e5).toISOString();
    managerSiteIds = role === 'manager' ? [B] : null;
    Ctx.set({ co, site: null }); document.body.classList.add('role-resolved', 'role-' + role);
    window.__calls = [];
    window.supaFetch = async (method, table, o = {}) => { window.__calls.push({ method, table, action: o.action || null, filter: o.filter || '', body: o.body || null }); return window.__answer ? window.__answer({ method, table, ...o }) : []; };
    window.refreshCache = async () => {}; window.uiConfirm = async () => true; window.renderSitesAdmin = () => {};
  }, { lang, role, plan, ageDays, given, A, B });
  return { page, errs };
}
const boxes = (page, id) => page.evaluate(i => [...document.querySelectorAll(`#${i} label`)].map(l => [l.querySelector('span').textContent, l.querySelector('input').checked]), id);
const shown = (page, id) => page.evaluate(i => document.getElementById(i).style.display !== 'none', id);

for (const lang of ['en', 'fr']) {
  console.log(`\n── ${lang}: the employee window ──`);
  const { page, errs } = await admin(lang);
  await page.evaluate(() => editEmployee('e1'));
  ok('the other shop is offered, unticked, its name as text', JSON.stringify(await boxes(page, 'empExtraSites')) === '[["South <b>Shop</b>",false]]', await boxes(page, 'empExtraSites'));
  ok('no phone list with one site', !await shown(page, 'empPhoneSitesRow'));
  await page.evaluate(B => { const i = document.querySelector('#empExtraSites input'); i.checked = true; toggleEmpSite(B, true); }, B);
  ok('phone list: both shops, both on', await shown(page, 'empPhoneSitesRow') && JSON.stringify(await boxes(page, 'empPhoneSites')) === '[["North Shop",true],["South <b>Shop</b>",true]]', await boxes(page, 'empPhoneSites'));
  const label = await page.evaluate(() => document.getElementById('empExtraSitesRow').textContent + document.getElementById('empPhoneSitesRow').textContent);
  ok('labels are in the right language', lang === 'fr' ? /Travaille aussi à/.test(label) && /Pointage par téléphone permis à/.test(label) : /Also works at/.test(label) && /Phone clock-in allowed at/.test(label), label);
  const sent = await page.evaluate(async A => { toggleEmpPhoneSite(A, false); await saveEmployee(); return window.__calls.find(c => c.action === 'employee_sites_set')?.body; }, A);
  ok('saved: second shop, phone only there', JSON.stringify(sent) === JSON.stringify({ employee_id: 'e1', sites: [{ site_id: B, phone_ok: true }], main_phone_ok: false }), sent);
  const again = await page.evaluate(async () => { window.__calls = []; editEmployee('e1'); await saveEmployee(); return window.__calls.some(c => c.action === 'employee_sites_set'); });
  ok('saving with nothing changed sends nothing', again === false);
  const nowhere = await page.evaluate(async B => { window.__calls = []; editEmployee('e1'); toggleEmpPhoneSite(B, false); await saveEmployee(); return [window.__calls.filter(c => c.method !== 'GET').length, document.getElementById('empModalMsg').textContent]; }, B);
  ok('phone on but no site ticked: asks, saves nothing', nowhere[0] === 0 && nowhere[1].length > 10, nowhere);
  const moved = await page.evaluate(B => { editEmployee('e1'); const s = document.getElementById('empSiteSelect'); s.value = B; s.dispatchEvent(new Event('change')); return [[..._empSites.keys()].length, _empMainPhone]; }, B);
  ok('making the second shop the main one carries its phone choice', JSON.stringify(moved) === '[0,true]', moved);
  await page.evaluate(() => { closeModal('addEmpModal'); renderEmployees(); });
  const list = await page.evaluate(() => document.querySelector('.emp-also')?.innerHTML || '');
  ok('the list names the second shop, escaped', /South &lt;b&gt;Shop/.test(list), list);
  ok('no script errors', errs.length === 0, errs);
  await page.close();
}

console.log('\n── plan ──');
for (const [name, opt, second, third, has, hint] of [
  ['preview', {}, true, false, true, true], ['Free after the preview', { ageDays: 40 }, false, false, false, false],
  ['Starter', { plan: 'starter', ageDays: 40 }, true, false, false, false], ['Starter bought in the first 14 days', { plan: 'starter' }, true, false, true, true],
  ['Starter with an exception', { plan: 'starter', ageDays: 40, given: true }, true, false, true, false], ['Preview, with an exception', { given: true }, true, false, true, true], ['Free after the preview, with an exception', { ageDays: 40, given: true }, false, false, false, false],
  ['Growth', { plan: 'growth', ageDays: 40 }, true, true, true, false]]) {
  const { page, errs } = await admin('en', opt);
  const r = await page.evaluate(() => {
    const all = C.sites; C.sites = all.slice(0, 1); const two = canAddSite(C.companies[0]).ok; C.sites = all; const three = canAddSite(C.companies[0]).ok; editEmployee('e1');
    const seen = id => { const el = document.getElementById(id); return !!el && el.offsetParent !== null; };
    return { two, three, row: seen('empExtraSitesRow'), list: seen('empExtraSites'), lock: seen('empSitesLock'), hint: seen('empSitesPreview'), hintText: document.getElementById(seen('empSitesLock') ? 'empSitesLock' : 'empSitesPreview').textContent.trim(), form: (toggleEmpSite(C.sites[1].id, true), _empSitesForm()) };
  });
  ok(`${name}: second site ${second}, third ${third}`, r.two === second && r.three === third, r);
  ok(`${name}: "Also works at" ${has ? 'can be ticked' : 'is locked, with the plan it needs'}`, r.row && r.list === has && r.lock === !has && !!r.form === has, r);
  ok(`${name}: ${hint ? 'says until when it is included' : 'no end date shown'}`, r.hint === hint && (!hint || /included until \w+ \d+, \d{4} /.test(r.hintText)), r);
  if (hint || !has) ok(`${name}: names the plan it needs`, (opt.given ? /from the Starter plan/ : /Growth plan and above/).test(r.hintText) && !(opt.given && /Growth/.test(r.hintText)), r.hintText);
  const over = await page.evaluate(B => { C.empSites = { e1: [{ site_id: B, phone_ok: true }] }; return worksAtSite(C.employees[0], B); }, B);
  ok(`${name}: the second site counts: ${has}`, over === has);
  ok(`${name}: no script errors`, errs.length === 0, errs);
  await page.close();
}

console.log('\n── the manager of the second shop, and a shift across both ──');
{
  const { page, errs } = await admin('en', { role: 'manager' });
  const r = await page.evaluate(({ A, B }) => {
    C.empSites = { e1: [{ site_id: B, phone_ok: true }] }; C.sites = C.sites.filter(s => s.id === B); renderEmployees();
    const rows = [...document.querySelectorAll('#empBody tr, #employeesBody tr, .emp-cb')].length;
    const cb = document.querySelector('.emp-cb');
    const t = h => new Date(Date.now() - h * 36e5), p = (id, type, h, site, name) => ({ id, emp_id: 'e1', emp_name: 'Tina Two', company_id: 'co1', type, site_id: site, site_name: name, punched_at: t(h).toISOString(), punch_date: t(h).toLocaleDateString('en-CA'), punch_time: t(h).toLocaleTimeString('en-US', { hour12: false }) });
    renderActShifts([p('p1', 'IN', 6, B, 'South Shop'), p('p2', 'OUT', 2, A, 'North Shop'), p('p3', 'IN', 30, A, 'North Shop'), p('p4', 'OUT', 28, A, 'North Shop')], 'all', 'all');
    return { rows, listed: C.employees.filter(empAtMySites).map(e => e.name), edit: canEditEmp(C.employees[0]), cbOff: cb?.disabled, shifts: document.getElementById('actShiftBody').innerText || document.getElementById('actShiftBody').textContent };
  }, { A, B });
  ok('sees Tina, not Nora, and cannot edit or select her row', r.listed.join() === 'Tina Two' && r.edit === false && r.cbOff === true, r);
  ok('the shift that ended at the other shop is complete, both shops named', /4 h 00/.test(r.shifts) && /→ North Shop/.test(r.shifts) && !/No clock-out|Add clock/.test(r.shifts), r.shifts);
  ok('a shift entirely at the other shop is not listed', (r.shifts.match(/Tina Two/g) || []).length === 1, r.shifts);
  ok('no script errors', errs.length === 0, errs);
  await page.close();
}

console.log('\n── deleting a shop ──');
{
  const { page } = await admin('en');
  const r = await page.evaluate(async ({ A, B }) => {
    C.empSites = { e1: [{ site_id: B, phone_ok: true }] };
    window.__answer = q => q.table === 'employees' && q.method === 'GET' ? [{ id: 'e2', site_id: A }] : [];   // the server moved Tina
    await confirmDelete('site', A, 'North Shop'); const msg = document.getElementById('deleteMsg').textContent;
    await document.getElementById('confirmDeleteBtn').onclick();
    return { msg, calls: window.__calls.map(c => `${c.method} ${c.table} ${c.action || c.filter}`) };
  }, { A, B });
  ok('says one person is kept', /1 employee\(s\) who also work/.test(r.msg), r.msg);
  ok('the server moves shared people before anything is deleted', r.calls[0] === 'POST sites site_rehome_shared' && r.calls.findIndex(c => c.startsWith('DELETE')) > 0, r.calls);
  ok('Tina\'s punches are not deleted by name', !r.calls.some(c => c.startsWith('DELETE punches emp_id=eq.e1')) && r.calls.includes('DELETE punches emp_id=eq.e2'), r.calls);
  const f = await page.evaluate(async A => { window.__calls = []; C.sites = [{ id: A, name: 'N', company_id: 'co1' }]; window.__answer = q => { if (q.action === 'site_rehome_shared') throw new Error('offline'); return []; }; await confirmDelete('site', A, 'N'); await document.getElementById('confirmDeleteBtn').onclick(); return window.__calls.filter(c => c.method === 'DELETE').length; }, A);
  ok('if that step fails, nothing is deleted', f === 0, f);
  await page.close();
}

console.log('\n── employee portal ──');
async function portal(sites, { lang = 'en', lastSite = 'North Shop' } = {}) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errs = []; page.on('pageerror', e => errs.push(e.message)); const sent = [];
  await page.route('**/rest/v1/rpc/*', r => {
    const fn = r.request().url().split('/rpc/')[1], body = JSON.parse(r.request().postData() || '{}'); let out = [];
    if (fn === 'portal_get_company_payroll') out = [{ remote_punch_enabled: true }];
    if (fn === 'portal_get_work_sites') out = sites;
    if (fn === 'portal_get_punches') out = [{ type: 'OUT', punched_at: new Date(Date.now() - 36e5).toISOString(), site_name: lastSite }];
    if (fn === 'portal_punch') { sent.push(body); out = [{ ok: true }]; }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out) });
  });
  await page.goto(BASE + '/employee.html', { waitUntil: 'networkidle' });
  await page.evaluate(async ({ A, lang }) => { _empLang = lang; _session = { token: 'tok', siteId: A, employeeId: 'e1' }; _employee = { remote_punch_enabled: true }; document.getElementById('screenApp').style.display = 'block'; await initPunchBar(); }, { A, lang });
  return { page, errs, sent };
}
const two = (a, b) => [{ id: A, name: 'North Shop', is_main: true, phone_ok: a }, { id: B, name: 'South <i>Shop</i>', is_main: false, phone_ok: b }];
{
  const { page, sent } = await portal([]);
  ok('one-site employee: no site row, punches at their own site as before', !await shown(page, 'punchSiteRow'));
  await page.evaluate(() => doPunch()); ok('...', sent.length === 1 && sent[0].p_site_id === A, sent); await page.close();
}
{
  const { page, sent, errs } = await portal(two(true, true));
  ok('two shops: a choice, the last one used first', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('#punchSiteSel option')].map(o => [o.textContent, o.selected]))) === '[["North Shop",true],["South <i>Shop</i>",false]]');
  await page.selectOption('#punchSiteSel', B); await page.evaluate(() => doPunch());
  ok('the chosen shop is sent', sent.length === 1 && sent[0].p_site_id === B, sent); ok('no script errors', errs.length === 0, errs); await page.close();
}
{
  const { page, sent } = await portal(two(false, true));
  ok('phone allowed at the second shop only: shown as text, no choice', await page.evaluate(() => !document.getElementById('punchSiteSel') && /South <i>Shop/.test(document.getElementById('punchSiteRow').textContent)));
  await page.evaluate(() => doPunch()); ok('...and that shop is sent', sent[0]?.p_site_id === B, sent); await page.close();
}
{
  const { page, sent } = await portal(two(false, false), { lang: 'fr' });
  const r = await page.evaluate(async () => { await doPunch(); return [document.getElementById('punchBtn').disabled, document.getElementById('punchMsg').textContent]; });
  ok('phone allowed nowhere: button off, points to the tablet', r[0] === true && /tablette/.test(r[1]) && sent.length === 0, r); await page.close();
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
