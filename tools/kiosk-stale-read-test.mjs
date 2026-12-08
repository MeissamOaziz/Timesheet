// Kiosk: a punch or visitor check-in must show on the punch screen at once.
// 1. A punch list read that left before the punch was saved can come back after it. It used to replace the list and
//    hide the new punch until the next background refresh (up to 2 minutes), so people thought it had failed.
// 2. A visitor check-in refreshed only the list inside the check-in window, not the punch screen's Visitors section.
// The network is stubbed; the server is simulated.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.ico': 'image/x-icon' };
const server = await new Promise(r => {
  const s = createServer(async (q, res) => {
    try {
      const rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
      const f = normalize(join(ROOT, rel));
      if (!f.startsWith(normalize(ROOT)) || !(await stat(f)).isFile()) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': MIME[extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      createReadStream(f).pipe(res);
    } catch { res.writeHead(404).end(); }
  });
  s.listen(0, '127.0.0.1', () => r(s));
});
const BASE = `http://127.0.0.1:${server.address().port}`;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

const SITE = '11111111-1111-4111-8111-111111111111';
const E_ANN = '00000000-0000-4000-8000-0000000000a1';
const PIN_OK = '1234', PROOF = 'proof-abc.sig';
const json = (route, data, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(data) });
const browser = await chromium.launch();
const EMP = { id: E_ANN, name: 'Ann Lee', emp_code: 'A1', site_id: SITE, company_id: 'co1', active: true, has_pin: true, has_email: false };

async function terminal({ visitors = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
  // srv.stale: punch reads answer with the list as it was before any punch was saved (a read that left earlier).
  const srv = { punches: [], visitors: [], stale: false, posts: 0 };
  await page.route('**/rest/v1/rpc/**', async route => {
    const fn = route.request().url().split('/rpc/')[1];
    if (fn === 'get_kiosk_bootstrap_v2') {
      return json(route, { ok: true, site: { id: SITE, name: 'Front desk', company_id: 'co1', lang: 'en', geo_strict: false },
        company: { id: 'co1', name: 'Acme', punch_label_mode: 'off', track_lunch_breaks: false, visitor_checkin_enabled: visitors },
        employees: [EMP] });
    }
    return json(route, {});
  });
  await page.route('**/functions/v1/secure-db', async route => {
    const b = JSON.parse(route.request().postData() || '{}');
    if (b.action === 'kiosk_verify_pin') return json(route, b.body && b.body.pin === PIN_OK ? { ok: true, proof: PROOF, ttl: 120000 } : { ok: false });
    if (b.table === 'punches' && b.method === 'POST') {
      srv.posts++;
      const row = { id: 'p' + srv.posts, emp_id: b.body.emp_id, type: b.body.type, is_break: false, punch_date: b.body.punch_date, punch_time: b.body.punch_time, punched_at: new Date().toISOString(), company_id: 'co1', site_id: SITE };
      srv.punches.push(row);
      return json(route, [row], 201);
    }
    if (b.table === 'punches' && b.method === 'GET') return json(route, srv.stale ? [] : srv.punches.slice().reverse());
    if (b.table === 'punches' && b.method === 'DELETE') { srv.punches = []; return json(route, []); }
    if (b.table === 'employees' && b.method === 'GET') return json(route, [EMP]);
    if (b.table === 'visitors' && b.method === 'POST') {
      const v = { id: 'v' + (srv.visitors.length + 1), site_id: SITE, company_id: 'co1', full_name: b.body.full_name, company_name: b.body.company_name, checked_in_at: new Date().toISOString(), checked_out_at: null };
      srv.visitors.push(v); return json(route, [v], 201);
    }
    if (b.table === 'visitors' && b.method === 'GET') return json(route, srv.visitors);
    return json(route, []);
  });
  await page.route('**/*.supabase.co/storage/**', r => r.fulfill({ status: 404, body: '' }));
  await page.goto(`${BASE}/index.html?kiosk=${SITE}`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => typeof C !== 'undefined' && C.employees && C.employees.length > 0, null, { timeout: 15000 });
  return { ctx, page, srv, errs };
}
async function punch(page, type) {
  await page.evaluate(i => { const s = document.getElementById('empSelect'); s.value = i; s.dispatchEvent(new Event('change')); }, E_ANN);
  await page.evaluate(t => requestPunch(t), type);
  for (const ch of PIN_OK) await page.evaluate(c => pinKey(c), ch);
  await page.waitForFunction(() => { const f = document.getElementById('punchFeedback'); return f && f.classList.contains('show') && f.innerText.trim().length > 0; }, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(300);
}
const annListed = page => page.evaluate(() => (document.getElementById('ciList') || {}).innerText || '').then(t => /Ann Lee/.test(t));

console.log('\n── a punch list read that is older than the punch ──');
{
  const { ctx, page, srv, errs } = await terminal();
  await punch(page, 'IN');
  ok('Ann shows as clocked in right after punching', await annListed(page));
  srv.stale = true;                                        // the background refresh brings back the list from before the punch
  await page.evaluate(async () => { const c = Ctx.get(); await refreshCache({ coId: c.co.id, siteId: c.site.id }); refreshClockedIn(); });
  ok('a background refresh that left earlier does not hide the punch', await annListed(page) && await page.evaluate(id => getEmpStatus(id).status === 'IN', E_ANN));
  await page.evaluate(() => { _kioskLastFreshPunches = 0; return kioskFreshenPunches(0); });
  ok('neither does the read a terminal makes when someone picks their name', await page.evaluate(id => getEmpStatus(id).status === 'IN', E_ANN));
  srv.stale = false;
  await page.evaluate(async () => { const c = Ctx.get(); await refreshCache({ coId: c.co.id, siteId: c.site.id }); });
  ok('a fresh read keeps exactly one copy of the punch', await page.evaluate(id => C.punches.filter(p => p.emp_id === id).length === 1, E_ANN));
  ok('no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}
{
  const { ctx, page, srv } = await terminal();
  await punch(page, 'IN');
  await page.evaluate(() => { C.punches = []; });             // deleted on this screen since
  srv.stale = true;
  await page.evaluate(async () => { const c = Ctx.get(); await refreshCache({ coId: c.co.id, siteId: c.site.id }); });
  ok('a punch removed on this screen is not brought back', await page.evaluate(() => C.punches.length === 0));
  await ctx.close();
}

console.log('\n── visitor check-in ─────────────────────────────');
{
  const { ctx, page, errs } = await terminal({ visitors: true });
  await page.evaluate(() => openVisitorModal());
  await page.fill('#visitorFullName', 'Vic Tor');
  await page.evaluate(() => submitVisitorCheckin());
  await page.waitForTimeout(300);
  const section = await page.evaluate(() => ({ shown: document.getElementById('ciVisitorSection').style.display !== 'none', text: document.getElementById('ciVisitorList').innerText, count: document.getElementById('ciVisitorCount').textContent }));
  ok('the visitor shows on the punch screen at once', section.shown && /Vic Tor/.test(section.text) && section.count === '1', JSON.stringify(section));
  ok('no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}
{
  const { ctx, page, errs } = await terminal({ visitors: false });
  await punch(page, 'IN');
  ok('with visitor check-in off: punching works and the Visitors section stays hidden', await annListed(page) && await page.evaluate(() => document.getElementById('ciVisitorSection').style.display === 'none'));
  ok('no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
