// The Availability section of the employee portal (employee.html) shows only when the employer turned it on
// (companies.employee_availability_enabled). fetch is stubbed: this checks the page; the server's refusal lives in
// supabase/migrations/20261215_employee_availability_switch.sql.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = await readFile(join(ROOT, 'employee.html'));
const server = await new Promise(r => {
  const s = createServer((q, res) => q.url.startsWith('/employee.html')
    ? res.writeHead(200, { 'Content-Type': 'text/html' }).end(html) : res.writeHead(404).end());
  s.listen(0, '127.0.0.1', () => r(s));
});
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const browser = await chromium.launch();

// allowed: true | false | 'missing' (a server without the function); change st.allowed to flip it
async function open(allowed) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
  const page = await ctx.newPage();
  const st = { allowed, calls: [], errs: [] };
  page.on('pageerror', e => st.errs.push(e.message));
  await page.route('**/rest/v1/rpc/*', route => {
    const fn = route.request().url().split('/rpc/')[1];
    st.calls.push({ fn, body: JSON.parse(route.request().postData() || '{}') });
    if (fn === 'portal_availability_allowed' && st.allowed === 'missing') return route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"not found"}' });
    if (/^portal_(add|delete)_availability$/.test(fn) && st.allowed !== true) return route.fulfill({ status: 400, contentType: 'application/json', body: '{"message":"availability_disabled"}' });
    const out = fn === 'portal_availability_allowed' ? st.allowed : fn === 'portal_add_availability' ? [{ id: 'x' }] : [];
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out) });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/employee.html`, { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    _session = { token: 'tok', siteId: 's1', employeeId: 'e1', empName: 'Test Person' };
    _employee = { remote_punch_enabled: false };
    showPortal();
  });
  await page.waitForTimeout(300);
  return { ctx, page, st };
}
const tab = (page, id) => page.evaluate(i => getComputedStyle(document.getElementById(i)).display !== 'none', id);

for (const [name, allowed] of [['off', false], ['a server without the setting', 'missing']]) {
  console.log(`\n── ${name} ──`);
  const { ctx, page, st } = await open(allowed);
  ok('the Availability tab is hidden', !(await tab(page, 'tabAvail')));
  ok('Time Off is still there', await tab(page, 'tabTimeOff'));
  ok('the employee is identified by the session only', st.calls.filter(c => c.fn === 'portal_availability_allowed').every(c => Object.keys(c.body).join() === 'p_session'));
  ok('no page errors', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}

console.log('\n── on, then turned off while the page is open ──');
{
  const { ctx, page, st } = await open(true);
  ok('the Availability tab shows', await tab(page, 'tabAvail'));
  await page.click('#tabAvail'); await page.waitForTimeout(200);
  await page.click('#availWeekGrid .avail-day:nth-child(2)'); await page.waitForTimeout(200);
  ok('a day can be marked', st.calls.filter(c => c.fn === 'portal_add_availability').length === 1);
  ok('the section stays open', await tab(page, 'tabContentAvailability'));
  st.allowed = false;
  await page.click('#availWeekGrid .avail-day:nth-child(3)'); await page.waitForTimeout(300);
  ok('a refused change hides the tab', !(await tab(page, 'tabAvail')));
  ok('and goes back to the schedule', await tab(page, 'tabContentSchedule') && !(await tab(page, 'tabContentAvailability')));
  ok('no page errors', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}

console.log('\n── on, then signed out ──');
{
  const { ctx, page, st } = await open(true);
  await page.evaluate(() => doEmpLogout()); await page.waitForTimeout(200);
  ok('the tab does not carry over to the next person', await page.evaluate(() => document.getElementById('tabAvail').style.display === 'none'));
  ok('no page errors', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
