// Deleting an employee: the window offers "No longer works here" (inactive, hours kept), and a refusal by the
// database says in plain words what is in the way. Usage: node tools/employee-left-test.mjs [folder for pictures]
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..'), SHOTS = process.argv[2];
const html = await readFile(join(ROOT, 'index.html'));
const server = await new Promise(r => { const s = createServer((q, res) => { if (/^\/(index\.html)?(\?|$)/.test(q.url)) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); } else res.writeHead(404).end(); }); s.listen(0, '127.0.0.1', () => r(s)); });
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; if (!c) console.log(`  FAIL  ${n}  ${x}`); };
const browser = await chromium.launch();
const L = { en: { left: 'No longer works here', fail: 'Could not delete.', held: 'missed punch requests' }, fr: { left: 'Ne travaille plus ici', fail: 'Suppression impossible.', held: 'des demandes de pointage manqué' } };
for (const lang of ['en', 'fr']) for (const width of [1200, 375]) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
  await page.evaluate(l => {
    setLang(l);
    C.employees = [{ id: 'e1', name: 'Sam Tremblay', active: true, email: 'sam@example.com' }, { id: 'e2', name: 'Alex Roy', active: false }, { id: 'e3', name: 'Kim <b>Côté</b>', active: true }];
    C.punches = [{ id: 'p1', emp_id: 'e1' }, { id: 'p2', emp_id: 'e1' }]; C.coAdmins = [{ id: 'm1', role: 'manager', email: 'sam@example.com', status: 'active' }];
    window.__calls = []; window.__fail = null; window.__demoted = 0;
    DB.del = async (tb, f) => { __calls.push(['del', tb, f]); if (__fail) throw new Error(friendlyError(__fail, 409)); };
    DB.update = async (tb, f, b) => { __calls.push(['update', tb, f, b]); if (__fail) throw new Error(friendlyError(__fail, 409)); };
    window.demoteManager = async () => { __demoted++; return { ok: true }; }; window.loadCoAdmins = async () => {}; window.renderEmployees = () => {};
    window.uiAlert = m => { window.__alert = m; }; window.isManager = () => false; window.mgrCan = () => true;
  }, lang);
  const shown = () => page.evaluate(() => ({ left: getComputedStyle(document.getElementById('deleteLeftBtn')).display !== 'none', txt: document.getElementById('deleteLeftBtn').textContent, msg: document.getElementById('deleteMsg').textContent, open: document.getElementById('deleteModal').classList.contains('open') || getComputedStyle(document.getElementById('deleteModal')).display !== 'none' }));
  await page.evaluate(() => confirmDelete('emp', 'e1', 'Sam Tremblay'));
  let s = await shown();
  ok(`${lang} ${width}: active employee gets the button`, s.left && s.txt === L[lang].left, JSON.stringify(s));
  ok(`${lang} ${width}: the message names the button`, s.msg.includes(L[lang].left), s.msg);
  const fits = await page.evaluate(() => { const m = document.querySelector('#deleteModal .modal').getBoundingClientRect(); return [...document.querySelectorAll('#deleteModal .modal-footer button')].every(b => { const r = b.getBoundingClientRect(); return r.left >= m.left && r.right <= m.right; }); });
  ok(`${lang} ${width}: buttons fit in the window`, fits);
  if (SHOTS) { await page.evaluate(() => { document.getElementById('deleteMgrWarnRow').style.display = 'none'; }); await page.waitForTimeout(400); await page.locator('#deleteModal .modal').screenshot({ path: join(SHOTS, `left-${lang}-${width}.png`) }); }
  // a refusal keeps the window open and the person active
  await page.evaluate(async () => { __fail = JSON.stringify({ code: '23503', details: 'Key (id)=(x) is still referenced from table "missed_punch_requests".' }); await document.getElementById('confirmDeleteBtn').onclick(); });
  let a = await page.evaluate(() => __alert);
  ok(`${lang} ${width}: the refusal says what is in the way`, a.startsWith(L[lang].fail) && a.includes(L[lang].held), a);
  await page.evaluate(async () => { __fail = JSON.stringify({ code: '23503', details: 'Key (id)=(x) is still referenced from table "something_new".' }); await document.getElementById('confirmDeleteBtn').onclick(); });
  a = await page.evaluate(() => __alert);
  ok(`${lang} ${width}: an unknown table name is not shown`, !a.includes('something_new') && a.length > 30, a);
  await page.evaluate(async () => { document.getElementById('deleteMgrWarnChk').checked = true; await document.getElementById('deleteLeftBtn').onclick(); });
  ok(`${lang} ${width}: a failed save leaves them active and their manager access alone`, await page.evaluate(() => C.employees[0].active === true && __demoted === 0 && !document.getElementById('deleteLeftBtn').disabled));
  // the real thing
  const r = await page.evaluate(async () => { __fail = null; __calls = []; await document.getElementById('deleteLeftBtn').onclick(); return { c: __calls, act: C.employees[0].active, n: C.employees.length, p: C.punches.length, d: __demoted }; });
  ok(`${lang} ${width}: marks inactive only, deletes nothing`, JSON.stringify(r.c) === JSON.stringify([['update', 'employees', 'id=eq.e1', { active: false }]]) && r.act === false && r.n === 3 && r.p === 2, JSON.stringify(r));
  ok(`${lang} ${width}: the ticked manager access is removed too`, r.d === 1);
  await page.evaluate(() => confirmDelete('emp', 'e2', 'Alex Roy')); s = await shown();
  ok(`${lang} ${width}: already inactive: no button`, !s.left && !s.msg.includes(L[lang].left), s.msg);
  await page.evaluate(() => confirmDelete('emp', 'e1', 'x')); await page.evaluate(() => confirmDelete('emp', 'e3', 'Kim <b>Côté</b>'));
  ok(`${lang} ${width}: a name is shown as text`, await page.evaluate(() => !document.querySelector('#deleteMsg b')));
  await page.evaluate(() => confirmDeletePunch('p1')); s = await shown();
  ok(`${lang} ${width}: deleting a punch never shows it`, !s.left);
  await page.evaluate(() => confirmDelete('emp', 'e3', 'Kim')); await page.evaluate(() => confirmDelete('site', 's1', 'Main')); s = await shown();
  ok(`${lang} ${width}: deleting a site never shows it`, !s.left);
  const d = await page.evaluate(async () => { __calls = []; await confirmDelete('emp', 'e2', 'Alex Roy'); await document.getElementById('confirmDeleteBtn').onclick(); return { c: __calls.map(x => x[0] + x[1]), n: C.employees.length }; });
  ok(`${lang} ${width}: delete still deletes`, d.c.join() === 'delpunches,delemployees' && d.n === 2, JSON.stringify(d));
  ok(`${lang} ${width}: no page errors`, !errs.length, errs[0]);
  await page.close();
}
await browser.close(); server.close();
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
