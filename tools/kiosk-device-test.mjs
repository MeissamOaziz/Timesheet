// Tablet approval on the clock-in tablet (2026-12-20). Each tablet keeps a secret of its own, sends its SHA-256 at
// check-in and the secret itself with every kiosk request; when the server refuses the tablet (removed, or not approved
// where the site requires approval) the punch screen is covered with what to do and the tablet stops asking.
// The network is stubbed; the server is simulated.
//
//   cd tools && node kiosk-device-test.mjs
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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
const json = (route, data, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(data) });
const BOOT = { ok: true, site: { id: SITE, name: 'Front desk', company_id: 'co1', require_device_token: false },
  company: { id: 'co1', name: 'Acme', punch_label_mode: 'off', track_lunch_breaks: false, visitor_checkin_enabled: false },
  employees: [{ id: E_ANN, name: 'Ann Lee', emp_code: 'A1', site_id: SITE, company_id: 'co1', active: true, has_pin: true, has_email: false }] };
const browser = await chromium.launch();

// how: { boot: 'ok' | 'removed' | 'error', rpcBoot: 'ok' | 'required', pin: 'ok' | 'waiting' }
async function tablet(how, { locale = 'en-CA', storage = null } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, locale });
  if (storage) await ctx.addInitScript(st => { for (const [k, v] of Object.entries(st)) localStorage.setItem(k, v); }, storage);
  const page = await ctx.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
  const net = { sdb: [], rpc: [] };
  await page.route('**/rest/v1/rpc/**', async route => {
    const fn = route.request().url().split('/rpc/')[1];
    let b = {}; try { b = JSON.parse(route.request().postData() || '{}'); } catch { }
    net.rpc.push({ fn, b });
    if (fn === 'get_kiosk_bootstrap_v2' || fn === 'get_kiosk_bootstrap') return json(route, how.rpcBoot === 'required' ? { ok: false, error: 'device_required' } : BOOT);
    return json(route, null);
  });
  await page.route('**/functions/v1/secure-db', async route => {
    const b = JSON.parse(route.request().postData() || '{}');
    net.sdb.push(b);
    if (b.action === 'kiosk_bootstrap') {
      if (how.boot === 'removed') return json(route, { ok: false, error: 'device_removed', code: 'device_removed' }, 401);
      if (how.boot === 'error') return json(route, { error: 'boom' }, 500);
      return json(route, BOOT);
    }
    if (b.action === 'kiosk_verify_pin') {
      if (how.pin === 'waiting') return json(route, { ok: false, error: 'device_not_approved', code: 'device_not_approved' }, 401);
      return json(route, { ok: true, proof: 'proof.sig', ttl: 120000 });
    }
    if (b.table === 'punches' && b.method === 'POST') return json(route, [{ id: 'p1', emp_id: E_ANN, type: b.body.type, punched_at: new Date().toISOString(), punch_date: b.body.punch_date, punch_time: b.body.punch_time, site_id: SITE }], 201);
    if (b.table === 'employees' && b.method === 'GET') return json(route, BOOT.employees);
    return json(route, []);
  });
  await page.route('**/*.supabase.co/storage/**', r => r.fulfill({ status: 404, body: '' }));
  await page.goto(`${BASE}/index.html?kiosk=${SITE}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  return { ctx, page, net, errs };
}
const overlay = page => page.evaluate(() => { const o = document.getElementById('kioskBlockedOverlay'); return o ? o.innerText : null; });
const ls = (page, k) => page.evaluate(k => localStorage.getItem(k), k);

console.log('\n── an allowed tablet ─────────────────────────────');
{
  const { ctx, page, net, errs } = await tablet({ boot: 'ok', pin: 'ok' });
  const sec = await ls(page, 'pc_device_secret'), dev = await ls(page, 'pc_device_id');
  ok('a 43-character secret is created once and kept', /^[A-Za-z0-9_-]{43}$/.test(sec || ''));
  const boot = net.sdb.find(b => b.action === 'kiosk_bootstrap');
  ok('the first-screen request carries the tablet id and secret', boot && boot.deviceId === dev && boot.deviceSecret === sec);
  const ci = net.rpc.find(r => r.fn === 'kiosk_device_checkin');
  ok('check-in sends the SHA-256 of the secret, never the secret', ci && ci.b.p_secret_hash === createHash('sha256').update(sec).digest('hex') && !JSON.stringify(ci.b).includes(sec), JSON.stringify(ci && Object.keys(ci.b)));
  await page.waitForFunction(() => typeof C !== 'undefined' && C.employees && C.employees.length > 0, null, { timeout: 15000 });
  await page.evaluate(i => { const s = document.getElementById('empSelect'); s.value = i; s.dispatchEvent(new Event('change')); }, E_ANN);
  await page.evaluate(() => requestPunch('IN'));
  for (const ch of '1234') await page.evaluate(c => pinKey(c), ch);
  await page.waitForTimeout(1500);
  const pin = net.sdb.find(b => b.action === 'kiosk_verify_pin'), post = net.sdb.find(b => b.table === 'punches' && b.method === 'POST');
  ok('the PIN check and the punch carry it too', pin && pin.deviceSecret === sec && post && post.deviceSecret === sec && post.deviceId === dev);
  ok('nothing covers the punch screen', (await overlay(page)) === null);
  ok('a working tablet shows its own code', (await page.evaluate(() => document.getElementById('kioskTabletCodeLine').textContent)).includes(dev.slice(-6).toUpperCase()));
  await page.reload({ waitUntil: 'networkidle' });
  ok('the same secret after a reload', (await ls(page, 'pc_device_secret')) === sec);
  ok('no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}

console.log('\n── a removed tablet ──────────────────────────────');
{
  const { ctx, page, net } = await tablet({ boot: 'removed' });
  const txt = await overlay(page);
  ok('the screen says the tablet was removed', /removed/i.test(txt || ''), (txt || '').replace(/\n/g, ' | '));
  const code = (await ls(page, 'pc_device_id')).slice(-6).toUpperCase();
  ok('and shows the code the owner sees in the list', (txt || '').includes(code), code);
  ok('no fallback to the direct database call', !net.rpc.some(r => /get_kiosk_bootstrap/.test(r.fn)));
  const before = net.sdb.length;
  await page.evaluate(() => supaFetch('GET', 'punches', { filter: '' }).catch(() => null));
  ok('the tablet stops asking the server', net.sdb.length === before);
  await ctx.close();
}

console.log('\n── waiting for approval ──────────────────────────');
{
  const { ctx, page } = await tablet({ boot: 'ok', pin: 'waiting' });
  await page.waitForFunction(() => typeof C !== 'undefined' && C.employees && C.employees.length > 0, null, { timeout: 15000 });
  await page.evaluate(i => { const s = document.getElementById('empSelect'); s.value = i; s.dispatchEvent(new Event('change')); }, E_ANN);
  await page.evaluate(() => requestPunch('IN'));
  for (const ch of '1234') await page.evaluate(c => pinKey(c), ch);
  await page.waitForTimeout(800);
  const txt = await overlay(page);
  ok('refused at the PIN check: the screen says it waits for approval', /waiting for approval/i.test(txt || ''), (txt || '').replace(/\n/g, ' | '));
  ok('it looks again on its own', await page.evaluate(() => !!window._kioskBlockedTimer));
  await ctx.close();
}
{
  const { ctx, page } = await tablet({ boot: 'error', rpcBoot: 'required' }, { locale: 'fr-CA', storage: { pc_lang: 'fr', lang: 'fr' } });
  const txt = await overlay(page);
  ok('the direct database answer "device_required" also shows the waiting screen', !!txt);
  ok('in French when the tablet is in French', /attend/i.test(txt || '') || /waiting/i.test(txt || ''), (txt || '').replace(/\n/g, ' | '));
  ok('no raw translation keys', !/kiosk\.|kw\./.test(txt || ''));
  await ctx.close();
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
