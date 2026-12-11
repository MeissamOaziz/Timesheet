// Employee portal: "Outside the perimeter? Send your real time" (2026-12-11). When portal_punch answers too_far, the
// portal offers to send the real time with a reason through portal_report_refused_punch, then tells the approvers.
// The server is simulated (fetch to /rest/v1/rpc and /functions/v1/secure-db is stubbed).
//   cd tools && node portal-refused-punch-test.mjs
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

const browser = await chromium.launch();
const SITE = '33333333-3333-3333-3333-333333333333';
const REQ = 'b1e16a56-c098-4f5f-9c70-92aa2b7293cd';

// punchAnswer: what portal_punch says. reportAnswer: what portal_report_refused_punch says.
async function run({ punchAnswer, reportAnswer = [{ id: REQ, err: null }], lastType = 'IN', lang = 'en' }) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 800 } });
  const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
  const srv = { calls: [], bodies: {}, notify: [] };
  await page.route('**/functions/v1/secure-db', async route => {
    srv.notify.push(JSON.parse(route.request().postData() || '{}'));
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
  });
  await page.route('**/rest/v1/rpc/*', async route => {
    const fn = route.request().url().split('/rpc/')[1];
    const body = JSON.parse(route.request().postData() || '{}'); srv.calls.push(fn); srv.bodies[fn] = body;
    let out = [];
    if (fn === 'portal_punch') out = punchAnswer;
    else if (fn === 'portal_report_refused_punch') out = reportAnswer;
    else if (fn === 'portal_get_company_payroll') out = [{ remote_punch_enabled: true }];
    else if (fn === 'portal_get_punches') out = lastType ? [{ type: lastType, punched_at: new Date(Date.now() - 3 * 3600e3).toISOString() }] : [];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out) });
  });
  await page.goto(BASE + '/employee.html', { waitUntil: 'networkidle' });
  await page.evaluate(([site, lg]) => { _session = { token: 'tok', siteId: site, employeeId: 'e1' }; _employee = { remote_punch_enabled: true }; _empLang = lg; document.getElementById('screenApp').style.display = 'block'; }, [SITE, lang]);
  await page.evaluate(() => initPunchBar()); await page.waitForTimeout(400);
  return { ctx, page, srv, errs };
}
const tap = async page => { await page.evaluate(() => { doPunch(); }); await page.waitForFunction(() => !_punching, null, { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(200); };
const panel = page => page.evaluate(() => {
  const b = document.getElementById('refusedPanel');
  return { shown: !!b && b.style.display !== 'none' && b.innerHTML.length > 0, text: b ? b.innerText : '', time: document.getElementById('rfTime')?.value || '' };
});
const TOO_FAR = [{ ok: false, error_code: 'too_far', distance_m: 37812.4 }];

console.log('\n── refused for distance: the offer ─────────────');
{
  const { ctx, page, srv, errs } = await run({ punchAnswer: TOO_FAR });
  await tap(page);
  const p = await panel(page);
  ok('too_far shows the offer with the distance in km', p.shown && /outside the perimeter \(37\.8 km from the site\)/.test(p.text) && /Forgot to clock out/.test(p.text), p.text);
  ok('the real time is prefilled with now (HH:MM)', /^\d{2}:\d{2}$/.test(p.time), p.time);
  // No reason: refused on the page, nothing sent.
  await page.evaluate(() => submitRefused()); await page.waitForTimeout(200);
  ok('an empty reason is refused before anything is sent', !srv.calls.includes('portal_report_refused_punch'));
  await page.fill('#rfReason', 'Forgot to clock out before leaving');
  await page.fill('#rfTime', '00:00');
  await page.evaluate(() => submitRefused()); await page.waitForTimeout(400);
  const b = srv.bodies.portal_report_refused_punch || {};
  ok('it sends session, date, time and reason only (no type, no distance, no employee id)',
    Object.keys(b).sort().join(',') === 'p_date,p_reason,p_session,p_time' && b.p_session === 'tok' && b.p_time === '00:00' && /^\d{4}-\d{2}-\d{2}$/.test(b.p_date), JSON.stringify(b));
  ok('the approvers are told through secure-db notify_request with the portal token',
    srv.notify.length === 1 && srv.notify[0].action === 'notify_request' && srv.notify[0].body.kind === 'missed_punch' && srv.notify[0].body.request_id === REQ && srv.notify[0].body.portal_token === 'tok', JSON.stringify(srv.notify));
  ok('after sending, the panel closes', !(await panel(page)).shown);
  ok('no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}
{
  const { ctx, page } = await run({ punchAnswer: [{ ok: false, error_code: 'too_far', distance_m: 212 }], lastType: 'OUT' });
  await tap(page);
  const p = await panel(page);
  ok('a refused clock-in offers to send the arrival time, distance in metres', p.shown && /\(212 m from the site\)/.test(p.text) && /arrival time/.test(p.text), p.text);
  await ctx.close();
}
{
  const { ctx, page } = await run({ punchAnswer: TOO_FAR, lang: 'fr' });
  await tap(page);
  const p = await panel(page);
  ok('French portal: French offer', p.shown && /hors du périmètre \(à 37\.8 km du site\)/.test(p.text), p.text);
  await ctx.close();
}

console.log('\n── not offered ───────────────────────────────────');
for (const code of ['location_required', 'not_in', 'employee_not_authorized']) {
  const { ctx, page } = await run({ punchAnswer: [{ ok: false, error_code: code }] });
  await tap(page);
  ok(`${code}: no offer`, !(await panel(page)).shown);
  await ctx.close();
}
{
  const { ctx, page } = await run({ punchAnswer: [{ ok: true, error_code: null, punch_id: REQ }] });
  await tap(page);
  ok('a successful punch: no offer', !(await panel(page)).shown);
  await ctx.close();
}

console.log('\n── the server says no ────────────────────────────');
for (const [err, re] of [['no_refusal', /within 15 minutes/], ['too_old', /too far back/], ['already_requested', /already sent one for this shift/], ['too_many_pending', /5 reports waiting/]]) {
  const { ctx, page, srv } = await run({ punchAnswer: TOO_FAR, reportAnswer: [{ id: null, err }] });
  await tap(page);
  await page.fill('#rfReason', 'Forgot to clock out');
  await page.evaluate(() => submitRefused()); await page.waitForTimeout(400);
  const toast = await page.evaluate(() => document.getElementById('empToast')?.innerText || '');
  ok(`${err}: explained in words, nobody notified, panel stays open`, re.test(toast) && srv.notify.length === 0 && (await panel(page)).shown, toast);
  await ctx.close();
}

console.log('\n── other people\'s text ───────────────────────────');
{
  // The reason is the employee's own text and is never put into the page as HTML (sent as data only); the panel's
  // own strings are escaped. A hostile distance value cannot inject markup either.
  const { ctx, page, errs } = await run({ punchAnswer: [{ ok: false, error_code: 'too_far', distance_m: '<img src=x onerror=alert(1)>' }] });
  await tap(page);
  const html = await page.evaluate(() => document.getElementById('refusedPanel').innerHTML);
  ok('a non-number distance is shown as ?, no markup injected', !/<img/i.test(html) && /\(\? from the site\)/.test(await page.evaluate(() => document.getElementById('refusedPanel').innerText)), html.slice(0, 120));
  ok('no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
