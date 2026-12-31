// The QuickBooks screens: the "QuickBooks" page in index.html and the return page app/qbo/index.html.
// The network is stubbed: nothing real is contacted, nothing is written. What the server does with these requests is
// covered by tools/qbo-test.mjs.
//   node tools/qbo-ui-test.mjs            (QBO_SHOTS=1 also saves pictures as tools/_qbo-*.png)
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.QBO_SHOTS === '1';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.ico': 'image/x-icon' };
const served = [];
const server = await new Promise((r) => {
  const s = createServer(async (q, res) => {
    served.push(q.url);
    try {
      let rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
      if (rel.endsWith('/')) rel += 'index.html';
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
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${!c && x !== '' ? '  -> ' + String(x).slice(0, 300) : ''}`); };
const json = (route, data, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(data) });
const HOSTILE = SHOTS ? 'Chloé Tremblay' : 'Zed <img src=x onerror="window.__xss=1">';
const E1 = '11111111-1111-4111-8111-111111111111', E2 = '22222222-2222-4222-8222-222222222222', E3 = '33333333-3333-4333-8333-333333333333';
const browser = await chromium.launch();

// ── static ───────────────────────────────────────────────────────────────────────────────────────────────────
console.log('── static ──');
{
  const i = await readFile(join(ROOT, 'index.html'), 'utf8');
  const keys = i.split('\n').filter((l) => l.startsWith("'qbo.")).flatMap((l) => [...l.matchAll(/'(qbo\.[A-Za-z0-9_.]+)':'/g)].map((m) => m[1]));
  const half = keys.length / 2;
  ok('every qbo.* string exists in English and in French, same order', keys.length > 80 && Number.isInteger(half) && keys.slice(0, half).join() === keys.slice(half).join(), keys.length);
  const used = [...new Set([...i.matchAll(/t\('(qbo\.[A-Za-z0-9_.]+)'/g), ...i.matchAll(/data-i18n="(qbo\.[A-Za-z0-9_.]+)"/g)].map((m) => m[1]))];
  ok('every qbo.* string the page names is defined', used.every((k) => keys.includes(k)), used.filter((k) => !keys.includes(k)).join());
  const c = await readFile(join(ROOT, 'app/qbo/index.html'), 'utf8');
  ok('return page loads nothing from another site', !/<script[^>]+src=|<link[^>]+href="https?:|@import|url\(\s*["']?https?:/.test(c));
  ok('return page never writes text as HTML', !/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(c));
  ok('return page: strict CSP, no referrer, not indexed', /Content-Security-Policy" content="default-src 'none'/.test(c) && /no-referrer/.test(c) && /noindex/.test(c));
  ok('return page holds no key at all', !/eyJ|service_role|sk_live|QBO_/.test(c));
}

// ── the app page ─────────────────────────────────────────────────────────────────────────────────────────────
const NOT_CONNECTED = { ok: true, available: true, plan_ok: true, connected: false, needs_reconnect: false, environment: null, connected_at: null };
const CONNECTED = { ok: true, available: true, plan_ok: true, connected: true, needs_reconnect: false, environment: 'production', connected_at: '2026-12-19T15:00:00Z' };
const ROWS = [
  { emp_id: E1, name: 'Ana Lopez', date: '2026-12-07', minutes: 480, actual_minutes: 480, edited: false, sent_minutes: null, status: 'new' },
  { emp_id: E1, name: 'Ana Lopez', date: '2026-12-08', minutes: 510, actual_minutes: 510, edited: false, sent_minutes: 480, status: 'changed' },
  { emp_id: E2, name: 'Benoit Roy', date: '2026-12-07', minutes: 375, actual_minutes: 375, edited: false, sent_minutes: 375, status: 'same' },
  { emp_id: E2, name: 'Benoit Roy', date: '2026-12-08', minutes: 600, actual_minutes: 615, edited: true, sent_minutes: 600, status: 'same' },
  { emp_id: E2, name: 'Benoit Roy', date: '2026-12-09', minutes: 0, actual_minutes: 0, edited: false, sent_minutes: null, status: 'held' },
  { emp_id: E3, name: HOSTILE, date: '2026-12-07', minutes: 300, actual_minutes: 300, edited: false, sent_minutes: null, status: 'unmapped' },
];
async function openApp(sess, opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1280, height: SHOTS ? 1500 : 900 }, isMobile: !!opts.mobile, hasTouch: !!opts.mobile });
  const page = await ctx.newPage();
  const st = { calls: [], errs: [], status: opts.status || NOT_CONNECTED };
  page.on('pageerror', (e) => st.errs.push(e.message));
  await page.route('**/functions/v1/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/qbo')) {
      const b = JSON.parse(route.request().postData() || '{}'); st.calls.push(b);
      if (opts.slow && opts.slow[b.action]) await new Promise((r) => setTimeout(r, opts.slow[b.action]));
      if (opts.fail && opts.fail[b.action]) { const f = opts.fail[b.action]; if (f.times === undefined || f.times-- > 0) return json(route, { ok: false, error: f.error }, f.status || 400); }
      if (b.action === 'status') return json(route, st.status);
      if (b.action === 'connect_start') return json(route, { ok: true, url: opts.connectUrl || 'https://appcenter.intuit.com/connect/oauth2?state=abc' });
      if (b.action === 'employees') return json(route, opts.employees || { ok: true, qbo_employees: [{ id: '55', name: 'Ana Lopez' }, { id: '56', name: 'Benoît Roy' }, { id: '57', name: HOSTILE }],
        employees: [{ id: E1, name: 'Ana Lopez' }, { id: E2, name: 'Benoit Roy' }, { id: E3, name: HOSTILE }], mappings: opts.mappings || [{ emp_id: E1, qbo_employee_id: '55' }] });
      if (b.action === 'map_set') return json(route, { ok: true, saved: b.mappings.length });
      if (b.action === 'preview' && opts.previews) return json(route, opts.previews[Math.min(st.calls.filter((c) => c.action === 'preview').length - 1, opts.previews.length - 1)]);
      if (b.action === 'send' && opts.sendReplies) return json(route, opts.sendReplies[Math.min(st.calls.filter((c) => c.action === 'send').length - 1, opts.sendReplies.length - 1)]);
      if (b.action === 'preview') return json(route, { ok: true, fingerprint: 'f'.repeat(64), track_overtime: true, overtime_hours: 2.5, rows: opts.rows || ROWS, _for: b.start });
      if (b.action === 'hours_set') return json(route, { ok: true, saved: (b.edits || []).filter((x) => x.minutes !== null).length, undone: (b.edits || []).filter((x) => x.minutes === null).length });
      if (b.action === 'send') return json(route, opts.sendReply || { ok: true, created: 1, updated: 1, removed: 0, failed: 0, held: 1, unchanged: 1, unmapped: 1, more: false, stopped: null, failures: [] });
      if (b.action === 'disconnect') return json(route, { ok: true, revoked: true });
      return json(route, { ok: false, error: 'bad_action' }, 400);
    }
    if (url.endsWith('/secure-db')) { const b = JSON.parse(route.request().postData() || '{}'); return b.action ? json(route, { ok: true }) : json(route, []); }
    return json(route, {});
  });
  await page.route('**/rest/v1/rpc/**', (route) => json(route, {}));
  await page.route('https://appcenter.intuit.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>intuit</title>intuit' }));
  await page.goto(`${BASE}/index.html${opts.query || ''}`, { waitUntil: 'networkidle' });
  if (sess) await page.evaluate((s) => { Sess.set(s, false); C.companies = [{ id: 'c0c0c0c0-0000-4000-8000-000000000001', name: 'Acme', week_start: 'sunday', payroll_frequency: 'weekly', admin_id: s.parent_admin_id || s.id }]; hideLanding(); updateNav(); }, sess);
  return { page, st, ctx };
}
const OWNER = { id: 'a1', name: 'Olivia Owner', email: 'o@x.ca', role: 'admin', plan: 'growth', token: 'tok-owner' };
const COADMIN = { ...OWNER, id: 'a3', name: 'Cody', parent_admin_id: 'a1', token: 'tok-co' };
const MGR = { id: 'a2', name: 'Mia', email: 'm@x.ca', role: 'manager', plan: 'growth', parent_admin_id: 'a1', token: 'tok-mgr' };
const SUPER = { ...OWNER, role: 'super_admin', token: 'tok-super' };
// the two menu entries (side menu, phone menu): both must agree
const entries = (page) => page.evaluate(() => ['snQbo', 'mobileNavQbo'].map((id) => document.getElementById(id).style.display !== 'none'));
const onPage = (page) => page.evaluate(() => currentPage === 'quickbooks' && getComputedStyle(document.getElementById('page-quickbooks')).display !== 'none');
const body = (page) => page.evaluate(() => document.getElementById('qboBody').innerText);
const settle = async (page) => { await page.waitForFunction(() => { const b = document.getElementById('qboBody'); return b && b.children.length && !b.querySelector('.q-load'); }, null, { timeout: 8000 }); await page.waitForTimeout(150); };
const openQb = async (page) => { await page.evaluate(() => navigate('quickbooks')); await settle(page); };
const count = (st, a) => st.calls.filter((c) => c.action === a).length;
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(ROOT, 'tools', `_qbo-${name}.png`), fullPage: true }); };
const step = (page, name) => page.click(`#qboBody .q-steps button:has-text("${name}")`);

console.log('\n── who sees it ──');
{
  let r = await openApp(OWNER);
  ok('without the preview switch both menu entries are hidden', (await entries(r.page)).join() === 'false,false');
  await r.page.evaluate(() => navigate('quickbooks')); await r.page.waitForTimeout(300);
  ok('...and the page does not open by hand (no call made)', !(await onPage(r.page)) && !r.st.calls.length);
  await r.ctx.close();
  for (const [who, s] of [['co-admin', COADMIN], ['manager', MGR], ['super admin', SUPER]]) {
    r = await openApp(s, { query: '?qbo=1' });
    ok(`${who}: hidden even with the preview on`, (await entries(r.page)).join() === 'false,false');
    await r.page.evaluate(() => { openQbo(); navigate('quickbooks'); }); await r.page.waitForTimeout(300);
    ok(`${who}: cannot open the page by hand (no call made)`, !(await onPage(r.page)) && !r.st.calls.length && !(await r.page.evaluate(() => document.getElementById('qboBody').children.length)));
    await r.ctx.close();
  }
  r = await openApp(null, { query: '?qbo=1' });
  await r.page.evaluate(() => startDemo()); await r.page.waitForTimeout(500);
  await r.page.evaluate(() => { updateNav(); openQbo(); navigate('quickbooks'); }); await r.page.waitForTimeout(300);
  ok('the demo: no entry, no page, no call', (await entries(r.page)).join() === 'false,false' && !(await onPage(r.page)) && !r.st.calls.length);
  await r.ctx.close();
  r = await openApp(OWNER, { query: '?qbo=1' });
  ok('owner with ?qbo=1: both menu entries show', (await entries(r.page)).join() === 'true,true');
  ok('the switch is taken out of the address bar', await r.page.evaluate(() => !location.search.includes('qbo')));
  ok('the old window and its account-menu entry are gone', await r.page.evaluate(() => !document.getElementById('qboModal') && !document.getElementById('ddQboBtn')));
  await r.page.click('#snQbo'); await settle(r.page);
  ok('the entry sits right after Reports, opens the page and is marked as the current one', await onPage(r.page) && await r.page.evaluate(() => {
    const e = document.getElementById('snQbo'); return e.classList.contains('active') && e.previousElementSibling.dataset.nav === 'reports';
  }));
  await r.page.evaluate(() => navigate('reports')); await r.page.waitForTimeout(200);
  ok('leaving the page hides it', !(await onPage(r.page)));
  await r.ctx.close();
  r = await openApp(OWNER, { query: '?qbo=open' });
  await r.page.waitForFunction(() => currentPage === 'quickbooks', null, { timeout: 4000 }).catch(() => {});
  ok('?qbo=open (the return from Intuit) opens the page', await onPage(r.page));
  await r.ctx.close();
  r = await openApp(OWNER, { query: '?qbo=1', viewport: { width: 390, height: 844 }, mobile: true });
  await r.page.evaluate(() => mobileNav('quickbooks')); await settle(r.page);
  ok('phone menu entry opens the page too', await onPage(r.page));
  await r.ctx.close();
}

console.log('\n── not connected ──');
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1' });
  await openQb(page);
  const txt = await body(page);
  const call = st.calls.find((c) => c.action === 'status');
  ok('status is asked with the session and the company, and nothing else is asked', call && call.sessionToken === 'tok-owner' && call.companyId === 'c0c0c0c0-0000-4000-8000-000000000001' && st.calls.length === 1, JSON.stringify(st.calls));
  ok('explains what is needed', /Essentials or higher/.test(txt) && /Use time entries to pay this employee/.test(txt) && /account owner/.test(txt), txt);
  ok('says what happens with the data', /Your data/.test(txt) && /Intuit's own page/.test(txt) && /time entries we created/.test(txt) && /one entry per employee per day/.test(txt) && /Hours already sent stay in QuickBooks/.test(txt), txt);
  ok('three steps shown, the first is the current one, the others cannot be opened', await page.evaluate(() => {
    const s = [...document.querySelectorAll('#qboBody .q-steps .q-stp')];
    return s.length === 3 && s[0].getAttribute('aria-current') === 'step' && !document.querySelector('#qboBody .q-steps button');
  }));
  await page.evaluate(() => { qboGo(2); qboGo(3); }); await page.waitForTimeout(200);
  ok('...not by hand either (no employee or hours call)', st.calls.length === 1 && await page.evaluate(() => _qbo.step === 1));
  ok('no Disconnect link while not connected', !(await page.$('#qboBody >> text=Disconnect from QuickBooks')));
  await shot(page, 'en-1-connect');
  await page.click('#qboBody button:has-text("Connect QuickBooks")');
  await page.waitForURL(/appcenter\.intuit\.com/, { timeout: 5000 }).catch(() => {});
  ok('Connect goes to the Intuit address the server gave', page.url().startsWith('https://appcenter.intuit.com/'), page.url());
  ok('connect_start carries the session and the company only', (() => { const c = st.calls.find((x) => x.action === 'connect_start'); return c && Object.keys(c).sort().join() === 'action,companyId,sessionToken'; })(), JSON.stringify(st.calls.find((x) => x.action === 'connect_start')));
  await ctx.close();
}
{
  const { page, ctx } = await openApp(OWNER, { query: '?qbo=1', connectUrl: 'https://evil.example/oauth?x=1' });
  await openQb(page);
  await page.click('#qboBody button:has-text("Connect QuickBooks")'); await page.waitForTimeout(400);
  ok('an address that is not Intuit is not followed', page.url().startsWith(BASE), page.url());
  await ctx.close();
}
{
  const { page, st, ctx } = await openApp({ ...OWNER, plan: 'starter' }, { query: '?qbo=1', status: { ok: true, available: true, plan_ok: false, connected: false } });
  await openQb(page);
  ok('a plan without it: upgrade note only, no Connect button, no steps', /from the Growth plan/.test(await body(page)) && !!(await page.$('#qboBody button:has-text("Upgrade")')) && !(await page.$('#qboBody >> text=Connect QuickBooks')) && !(await page.$('#qboBody .q-steps')));
  await page.evaluate(() => { qboGo(2); qboGo(3); qboPreview(); }); await page.waitForTimeout(300);
  ok('...and no step can be opened by hand', await page.evaluate(() => _qbo.step === 1) && !(await page.$('#qboBody table')) && !st.calls.some((c) => c.action === 'employees'));
  await shot(page, 'en-0-plan');
  await ctx.close();
}
{
  const { page, ctx } = await openApp(OWNER, { query: '?qbo=1', status: { ok: true, available: false, plan_ok: true, connected: false } });
  await openQb(page);
  ok('not available for this account: says so, nothing else', /not available for this account yet/.test(await body(page)) && !(await page.$('#qboBody button')));
  await ctx.close();
}
{
  const { page, ctx } = await openApp(OWNER, { query: '?qbo=1', status: { ok: true, available: true, plan_ok: true, connected: false, needs_reconnect: true } });
  await openQb(page);
  ok('connection ended by QuickBooks: note, "Connect again" and a way to disconnect', /QuickBooks ended the connection/.test(await body(page)) && !!(await page.$('#qboBody button:has-text("Connect again")')) && !!(await page.$('#qboBody button:has-text("Disconnect from QuickBooks")')));
  await ctx.close();
}
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', fail: { status: { error: 'too_many', status: 429 } } });
  await openQb(page);
  ok('status refused: the reason is shown, no step, no button', /Too many|few minutes|later/i.test(await body(page)) && !(await page.$('#qboBody .q-steps')) && !(await page.$('#qboBody button')) && st.calls.length === 1, await body(page));
  await ctx.close();
}

console.log('\n── connected: match, review, send ──');
{
  // nobody matched yet: the page opens on step 2 and asks for no hours
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: { ...CONNECTED, environment: 'sandbox' }, mappings: [] });
  await openQb(page);
  ok('first time: opens on "Match employees", hours not asked yet', await page.evaluate(() => _qbo.step === 2) && count(st, 'employees') === 1 && count(st, 'preview') === 0);
  ok('connected: says since when, marks the test company', /Connected since Dec 19, 2026/.test(await body(page)) && /test company/.test(await body(page)), await body(page));
  ok('the Connect button has given way to "Disconnect from QuickBooks"', !(await page.$('#qboBody >> text=Connect QuickBooks')) && !!(await page.$('#qboBody button:has-text("Disconnect from QuickBooks")')));
  const sel = await page.$$eval('select.qbo-map', (els) => els.map((e) => e.value));
  ok('same name suggested (accents ignored)', sel[0] === '55' && sel[1] === '56', JSON.stringify(sel));
  const pills = await page.$$eval('#qboBody td.q-st', (els) => els.map((e) => e.innerText.trim()));
  ok('a suggestion is marked as not saved yet', /Suggested/.test(pills[0]) && /Suggested/.test(pills[1]) && /not saved yet/.test(await body(page)), pills.join(' | '));
  ok('a name with HTML in it is shown as text', !(await page.evaluate(() => window.__xss)) && !(await page.$('#qboBody img')));
  await shot(page, 'en-2-match');
  await page.selectOption(`select.qbo-map[data-emp="${E3}"]`, '56');
  await page.click('#qboBody button:has-text("Save matches")'); await page.waitForTimeout(300);
  ok('two people on one QuickBooks employee: stopped in the page, nothing sent', !st.calls.some((c) => c.action === 'map_set'));
  await page.click('#qboContBtn'); await page.waitForTimeout(300);
  ok('...Continue is stopped the same way', !st.calls.some((c) => c.action === 'map_set') && await page.evaluate(() => _qbo.step === 2));
  await page.selectOption(`select.qbo-map[data-emp="${E3}"]`, '');
  ok('an employee left without a match is marked "Hours are not sent"', /Not matched/.test(await page.innerText(`#qboBody tr:has(select[data-emp="${E3}"]) td.q-st`)) && /Hours are not sent/.test(await page.innerText(`#qboBody tr:has(select[data-emp="${E3}"]) td.q-st`)));
  ok('unsaved matches: the button reads "Save and continue"', /Save and continue/.test(await page.innerText('#qboContBtn')));
  await page.click('#qboContBtn'); await settle(page);
  const m = st.calls.find((c) => c.action === 'map_set');
  ok('save sends ids only, with the session', m && m.sessionToken === 'tok-owner' && Object.keys(m).sort().join() === 'action,companyId,mappings,sessionToken' && m.mappings.length === 3 && m.mappings.every((x) => Object.keys(x).sort().join() === 'emp_id,qbo_employee_id'), JSON.stringify(m));
  ok('then the hours of the period are read and step 3 opens', await page.evaluate(() => _qbo.step === 3) && count(st, 'preview') === 1 && !!(await page.$('#qboBody table.q-hours')));
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED });
  await openQb(page);
  ok('somebody matched: opens straight on "Review and send" with the hours loaded', await page.evaluate(() => _qbo.step === 3) && count(st, 'employees') === 1 && count(st, 'preview') === 1 && !!(await page.$('#qboBody table.q-hours')));
  ok('default period is the previous pay period (Sunday start, weekly)', await page.evaluate(() => {
    const s = new Date(_qbo.start + 'T12:00:00'), e = new Date(_qbo.end + 'T12:00:00');
    return s.getDay() === 0 && e.getDay() === 6 && (e - s) / 86400000 === 6 && e < new Date();
  }) && /Previous pay period/.test(await page.innerText('#qboBody .q-chip')), await page.evaluate(() => _qbo.start + ' ' + _qbo.end));
  const txt = await body(page);
  ok('one notice box: overtime, held days with a link to Activity, unmatched with a link to step 2', /2.5 h of overtime/.test(txt) && /missing punch are held back/.test(txt) && /not matched yet/.test(txt)
    && await page.evaluate(() => { const n = document.querySelectorAll('#qboBody .q-notes'); return n.length === 1 && n[0].querySelectorAll('.q-note').length === 3; })
    && !!(await page.$('#qboBody .q-notes button:has-text("Fix in Activity")')) && !!(await page.$('#qboBody .q-notes button:has-text("Match")')), txt);
  const boxes = await page.$$eval('#qboBody input.qbo-h', (els) => els.map((e) => e.value));
  ok('hours as h:mm in boxes, old value beside an update', boxes.includes('8:00') && boxes.includes('8:30') && boxes.includes('6:15') && /was 8:00/.test(txt), boxes.join() + ' | ' + txt);
  ok('a held or unmatched day has no box', boxes.length === 4, boxes.join());
  ok('hours are grouped by employee, each name once', await page.evaluate(() => { const g = [...document.querySelectorAll('#qboBody tr.q-grp')]; return g.length === 3 && g[0].innerText.includes('Ana Lopez') && g[1].innerText.includes('Benoit Roy'); }));
  ok('summary counts and the Send button sit in the bar at the bottom of the window', /1 to add, 1 to update, 0 to remove, 2 already sent/.test(await page.innerText('#qboBody .q-bar')) && await page.evaluate(() => {
    const r = document.getElementById('qboSendBtn').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight && getComputedStyle(document.querySelector('#qboBody .q-bar')).position === 'sticky';
  }), await page.innerText('#qboBody .q-bar'));
  ok('preview sends only the period (no hours, no names)', (() => { const p = st.calls.find((c) => c.action === 'preview'); return p && Object.keys(p).sort().join() === 'action,companyId,end,sessionToken,start'; })());
  ok('a name with HTML in it is shown as text', !(await page.evaluate(() => window.__xss)) && !(await page.$('#qboBody img')));
  await shot(page, 'en-3-review');

  // the period
  const first = await page.evaluate(() => _qbo.start);
  await page.click('#qboBody .q-per .q-pbtn >> nth=0'); await page.waitForTimeout(700); await settle(page);
  const p2 = st.calls.filter((c) => c.action === 'preview')[1];
  ok('the left arrow reads the pay period before', p2 && (new Date(first) - new Date(p2.start)) / 86400000 === 7 && (new Date(p2.end) - new Date(p2.start)) / 86400000 === 6, JSON.stringify(p2));
  await page.click('#qboBody .q-per .q-pbtn >> nth=2'); await page.click('#qboBody .q-per .q-pbtn >> nth=2'); await page.waitForTimeout(700); await settle(page);
  ok('two quick clicks ask the server once, for the last period chosen', count(st, 'preview') === 3 && await page.evaluate(() => _qbo.off === 0) && /Current pay period/.test(await page.innerText('#qboBody .q-chip')), String(count(st, 'preview')));
  ok('the current pay period ends today at the latest and has no later one', await page.isDisabled('#qboBody .q-per .q-pbtn >> nth=2') && await page.evaluate(() => { const d = new Date(); return _qbo.end <= d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }), await page.evaluate(() => _qbo.end));
  await page.click('#qboBody .q-chip');
  await page.fill('#qboStart', '2026-12-06'); await page.fill('#qboEnd', '2026-12-12');
  await page.click('#qboBody .q-custom button:has-text("Preview")'); await settle(page);
  const pc = st.calls.filter((c) => c.action === 'preview').pop();
  ok('custom dates are still possible', pc.start === '2026-12-06' && pc.end === '2026-12-12' && /Custom dates/.test(await page.innerText('#qboBody .q-chip')), JSON.stringify(pc));

  // back to step 2 and forth
  await page.click('#qboBody .q-notes button:has-text("Match")'); await page.waitForSelector('select.qbo-map');
  ok('the "Match" link opens step 2 with the saved match shown', await page.evaluate(() => _qbo.step === 2) && /Matched/.test((await page.$$eval('#qboBody td.q-st', (els) => els.map((e) => e.innerText)))[0]) && (await page.$$eval('select.qbo-map', (els) => els.map((e) => e.value)))[0] === '55');
  await page.selectOption(`select.qbo-map[data-emp="${E3}"]`, '');
  await page.click('#qboBody button:has-text("Save matches")'); await page.waitForTimeout(300);
  ok('"Save matches" saves and stays on the step', count(st, 'map_set') === 1 && await page.evaluate(() => _qbo.step === 2));
  await step(page, 'Review and send'); await settle(page);
  ok('step 3 opens again from the step bar, same dates', await page.evaluate(() => _qbo.step === 3 && _qbo.start === '2026-12-06'));

  // send
  await page.click('#qboSendBtn');
  await page.waitForSelector('#uiDialog >> text=Send these hours?');
  await page.click('#uiDlgOk');
  await page.waitForTimeout(600);
  const s = st.calls.find((c) => c.action === 'send');
  ok('Send asks to confirm, then sends the period and the preview fingerprint only', s && s.fingerprint === 'f'.repeat(64) && Object.keys(s).sort().join() === 'action,companyId,end,fingerprint,sessionToken,start', JSON.stringify(s));
  ok('result shown', /Done: 1 added, 1 updated, 0 removed, 0 failed/.test(await body(page)), await body(page));
  await shot(page, 'en-4-sent');

  // French: the language switch redraws the page in place
  await page.evaluate(() => setLang('fr')); await page.waitForTimeout(300);
  let fr = await body(page);
  for (const [k, re] of [['title', /QuickBooks en ligne/], ['connected', /Connecté depuis le 19 déc\. 2026/], ['steps', /Associer les employés[\s\S]*Vérifier et envoyer/], ['held', /Pointage manquant/], ['overtime', /2,5 h supplémentaires/], ['summary', /à ajouter/], ['period', /Dates personnalisées/], ['disconnect', /Déconnecter de QuickBooks/]]) ok('French: ' + k, re.test(fr), fr.slice(0, 400));
  ok('French: no English left on step 3', !/Send to|Preview|Missing punch|Not matched|Already sent|Punched|Hours to send|Review and|Connected since|Disconnect/.test(fr), (fr.match(/Send to|Preview|Missing punch|Not matched|Already sent|Punched|Hours to send|Review and|Connected since|Disconnect/) || [])[0]);
  await shot(page, 'fr-3-review');
  await step(page, 'Associer les employés'); await page.waitForSelector('select.qbo-map');
  await page.selectOption(`select.qbo-map[data-emp="${E3}"]`, '');
  fr = await body(page);
  ok('French: step 2', /Employé QuickBooks/.test(fr) && /Associés : 1 sur 3/.test(fr) && /Heures non envoyées/.test(fr) && !/Matched|Not matched|Save matches|Continue\b|Status/.test(fr), fr);
  await page.selectOption(`select.qbo-map[data-emp="${E3}"]`, '57');
  await step(page, 'Vérifier et envoyer'); await settle(page);
  await page.click('#qboBody .q-notes button:has-text("Corriger dans Activité")'); await page.waitForTimeout(300);
  ok('"Fix in Activity" goes to the Activity page', await page.evaluate(() => currentPage === 'activity'));
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  // what the old window showed when a list could not be read: the reason and a button to try again
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, fail: { employees: { error: 'qbo_unavailable', status: 502, times: 1 } } });
  await openQb(page);
  ok('employees not readable: reason shown with "Show employees" to try again', !!(await page.$('#qboBody .n-bad')) && !!(await page.$('#qboBody button:has-text("Show employees")')) && count(st, 'preview') === 0, await body(page));
  await page.click('#qboBody button:has-text("Show employees")'); await page.waitForSelector('select.qbo-map');
  ok('...and trying again works', count(st, 'employees') === 2);
  await ctx.close();
}
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, fail: { preview: { error: 'qbo_busy', status: 503, times: 1 } } });
  await openQb(page);
  ok('hours not readable: reason shown with "Preview" to try again, nothing to send', !!(await page.$('#qboBody .n-bad')) && !!(await page.$('#qboBody button:has-text("Preview")')) && !(await page.$('#qboSendBtn')), await body(page));
  await page.click('#qboBody button:has-text("Preview") >> nth=-1'); await settle(page);
  ok('...and trying again works', !!(await page.$('#qboBody table.q-hours')) && count(st, 'preview') === 2);
  await ctx.close();
}
{
  const { page, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, rows: [] });
  await openQb(page);
  ok('a period without hours: says so, no table, no Send', /No hours|Aucune heure|nothing/i.test(await body(page)) && !(await page.$('#qboBody table')) && !(await page.$('#qboSendBtn:not([disabled])')), await body(page));
  await ctx.close();
}

console.log('\n── editing hours ──');
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED });
  await openQb(page);
  let txt = await body(page);
  ok('an edited day shows the punched hours, "Edited" and an Undo link', /Edited/.test(txt) && /10:15/.test(await page.innerText(`#qboBody tr:has(input[data-emp="${E2}"][data-date="2026-12-08"]) td.pn`)) && !!(await page.$('#qboBody button:has-text("Undo")')), txt);
  const totals = async () => page.$$eval('#qboBody td.qbo-total', (els) => els.map((e) => e.textContent));
  ok('a total per employee, also in decimals like QuickBooks (a held day is not counted)', (await totals()).join() === '16:30 (16.50 h),16:15 (16.25 h),5:00 (5.00 h)', (await totals()).join());
  ok('Send is on with nothing edited', !(await page.isDisabled('#qboSendBtn')));
  const box = (e, d) => `#qboBody input.qbo-h[data-emp="${e}"][data-date="${d}"]`;
  await page.fill(box(E1, '2026-12-07'), 'abc');
  ok('a value that is not hours is marked, and Send is blocked while hours are unsaved', await page.isDisabled('#qboSendBtn') && await page.isVisible('#qboDirtyBar'));
  ok('...and so are the period arrows and the dates', (await page.$$eval('#qboBody .q-pbtn', (els) => els.every((e) => e.disabled))));
  await page.evaluate(() => { qboGo(2); qboPeriodStep(-1); }); await page.waitForTimeout(600);
  ok('...and the step cannot be left by the step bar (the changes stay on screen)', await page.evaluate(() => _qbo.step === 3) && (await page.inputValue(box(E1, '2026-12-07'))) === 'abc' && count(st, 'preview') === 1 && /Save your hour changes/.test(await page.innerText('#pcToast')));
  await page.click('#qboBody button:has-text("Save hours")'); await page.waitForTimeout(200);
  ok('...and cannot be saved', !st.calls.some((c) => c.action === 'hours_set'));
  await page.fill(box(E1, '2026-12-07'), '25:00');
  await page.click('#qboBody button:has-text("Save hours")'); await page.waitForTimeout(200);
  ok('more than 24 hours cannot be saved', !st.calls.some((c) => c.action === 'hours_set'));
  await page.fill('#qboSetAll', '10:00');
  await page.click('#qboBody button:has-text("Apply")');
  const vals = await page.$$eval('#qboBody input.qbo-h', (els) => els.map((e) => e.value));
  ok('Apply sets every day that has punches to 10:00', vals.every((v) => v === '10:00'), vals.join());
  ok('totals follow the boxes', (await totals()).slice(0, 2).join() === '20:00 (20.00 h),20:00 (20.00 h)', (await totals()).join());
  await page.fill(box(E1, '2026-12-08'), '9,5');
  await page.click('#qboBody button:has-text("Save hours")'); await page.waitForTimeout(300); await settle(page);
  const hs = st.calls.find((c) => c.action === 'hours_set');
  ok('Save sends the period, employee ids, days and whole minutes only (no names)', hs && Object.keys(hs).sort().join() === 'action,companyId,edits,end,sessionToken,start'
    && hs.edits.length === 3 && hs.edits.every((x) => Object.keys(x).sort().join() === 'date,emp_id,minutes' && Number.isInteger(x.minutes))
    && hs.edits.find((x) => x.emp_id === E1 && x.date === '2026-12-08').minutes === 570 && !JSON.stringify(hs).includes('Ana'), JSON.stringify(hs));
  ok('after saving: the preview is read again and Send is back on', count(st, 'preview') === 2 && !(await page.isDisabled('#qboSendBtn')) && !(await page.isVisible('#qboDirtyBar')));
  await page.click('#qboBody button:has-text("Undo")'); await page.waitForTimeout(300); await settle(page);
  const un = st.calls.filter((c) => c.action === 'hours_set')[1];
  ok('Undo asks to drop that one day\'s edit', un && un.edits.length === 1 && un.edits[0].emp_id === E2 && un.edits[0].date === '2026-12-08' && un.edits[0].minutes === null, JSON.stringify(un));
  await page.fill(box(E1, '2026-12-07'), '7:00');
  await page.click('#qboBody button:has-text("Cancel changes")');
  ok('Cancel changes puts the boxes back', (await page.inputValue(box(E1, '2026-12-07'))) === '8:00' && !(await page.isDisabled('#qboSendBtn')));
  await page.evaluate(() => { _appLang = 'fr'; applyAllTranslations(); renderQbo(); });
  txt = await body(page);
  ok('French: decimal totals use a comma', /\(\d+,\d\d h\)/.test((await totals())[0]), (await totals()).join());
  ok('35:25 is 35.42 h, as QuickBooks shows it', (await page.evaluate(() => { _appLang = 'en'; const x = qboTotalText(2125); _appLang = 'fr'; return x; })) === '35:25 (35.42 h)');
  ok('French: editing texts', /Modifié/.test(txt) && /Mettre chaque jour travaillé à/.test(txt) && /Annuler/.test(txt), txt);
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  // a day waiting for review is saved again with the same number; a later round never sends hours the owner did not see
  const row = (o) => ({ emp_id: E1, name: 'Ana Lopez', edited: false, sent_minutes: null, ...o });
  const p1 = { ok: true, fingerprint: 'a'.repeat(64), track_overtime: false, overtime_hours: 0, rows: [row({ date: '2026-12-07', minutes: 600, actual_minutes: 660, edited: true, status: 'review' }), row({ date: '2026-12-08', minutes: 480, actual_minutes: 480, status: 'new' }), row({ date: '2026-12-09', minutes: 480, actual_minutes: 480, status: 'new' })] };
  const p2 = { ...p1, fingerprint: 'b'.repeat(64), rows: [p1.rows[0], { ...p1.rows[1], status: 'same' }, { ...p1.rows[2], minutes: 540, actual_minutes: 540 }] };
  const more = { ok: true, created: 1, updated: 0, removed: 0, failed: 0, held: 1, unchanged: 0, unmapped: 0, more: true, stopped: null, failures: [] };
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, previews: [p1, p1, p2], sendReplies: [more] });
  await openQb(page);
  ok('a day waiting for review is shown as such', /Check: punches changed/.test(await body(page)));
  await page.fill('#qboBody input.qbo-h[data-date="2026-12-07"]', '10:00');
  ok('retyping the same hours on a review day counts as a change to save', await page.isVisible('#qboDirtyBar'));
  await page.click('#qboBody button:has-text("Save hours")'); await page.waitForTimeout(300); await settle(page);
  const hs = st.calls.find((c) => c.action === 'hours_set');
  ok('...and is sent to be saved', hs && hs.edits.length === 1 && hs.edits[0].minutes === 600, JSON.stringify(hs));
  await page.click('#qboSendBtn'); await page.waitForSelector('#uiDialog >> text=Send these hours?'); await page.click('#uiDlgOk');
  await page.waitForTimeout(800);
  ok('hours changed between rounds: the page stops instead of sending them', count(st, 'send') === 1, String(count(st, 'send')));
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: { ...CONNECTED, environment: 'sandbox' } });
  await openQb(page);
  await page.click('#qboBody button:has-text("Disconnect from QuickBooks")');
  await page.waitForSelector('#uiDialog >> text=Disconnect QuickBooks?');
  st.status = NOT_CONNECTED;
  await page.click('#uiDlgOk');
  await page.waitForTimeout(500); await settle(page);
  ok('Disconnect asks first, then calls disconnect with the session and the company only', (() => { const d = st.calls.find((c) => c.action === 'disconnect'); return d && d.sessionToken === 'tok-owner' && Object.keys(d).sort().join() === 'action,companyId,sessionToken'; })());
  ok('...and the page is back on step 1 with the Connect button', count(st, 'status') === 2 && !!(await page.$('#qboBody button:has-text("Connect QuickBooks")')) && !(await page.$('#qboBody table')));
  await ctx.close();
}

console.log('\n── answers that arrive late, and the end of a session ──');
{
  // the hours are still being read when the owner goes to step 2 and changes a match: the late answer must not undo it
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, slow: { preview: 900 } });
  await page.evaluate(() => navigate('quickbooks'));
  await page.waitForSelector('#qboBody .q-steps button:has-text("Match employees")');
  await step(page, 'Match employees'); await page.waitForSelector('select.qbo-map');
  await page.selectOption(`select.qbo-map[data-emp="${E2}"]`, '');
  await page.selectOption(`select.qbo-map[data-emp="${E1}"]`, '56');
  await page.waitForTimeout(1400);
  const v = await page.$$eval('select.qbo-map', (els) => els.map((e) => e.value));
  ok('a late answer with the hours does not redraw step 2 or undo a match not saved yet', count(st, 'preview') === 1 && await page.evaluate(() => _qbo.step === 2) && v[0] === '56' && v[1] === '', JSON.stringify(v));
  await page.evaluate(() => setLang('fr')); await page.waitForTimeout(200);
  const v2 = await page.$$eval('select.qbo-map', (els) => els.map((e) => e.value));
  ok('...nor does a change of language', v2[0] === '56' && v2[1] === '' && /Associer les employés/.test(await body(page)), JSON.stringify(v2));
  await page.click('#qboContBtn'); await page.waitForTimeout(300);
  const m = st.calls.find((c) => c.action === 'map_set');
  ok('...so what is saved is what the owner chose', m && m.mappings.find((x) => x.emp_id === E1).qbo_employee_id === '56' && m.mappings.find((x) => x.emp_id === E2).qbo_employee_id === null, JSON.stringify(m));
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  // an undo still on its way when the owner moves to another period: its answer must not land under the new dates
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, slow: { hours_set: 700 } });
  await openQb(page);
  await page.click('#qboBody button:has-text("Undo")');
  await page.click('#qboBody .q-per .q-pbtn >> nth=0');
  await page.waitForTimeout(1800); await settle(page);
  ok('hours shown always belong to the dates shown', await page.evaluate(() => !!_qbo.prev && _qbo.prev._for === _qbo.start) && count(st, 'hours_set') === 1, await page.evaluate(() => JSON.stringify([_qbo.prev && _qbo.prev._for, _qbo.start])));
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, slow: { send: 800 } });
  await openQb(page);
  await page.click('#qboSendBtn'); await page.waitForSelector('#uiDialog >> text=Send these hours?'); await page.click('#uiDlgOk');
  await page.waitForTimeout(200);
  const before = count(st, 'preview');
  await page.evaluate(() => { qboPeriodStep(-1); qboPreview(); qboGo(2); qboCustomToggle(); });
  ok('while hours are being sent the period, the dates and the step cannot change', (await page.$$eval('#qboBody .q-pbtn', (els) => els.length > 0 && els.every((e) => e.disabled))) && count(st, 'preview') === before && await page.evaluate(() => _qbo.step === 3 && _qbo.busy));
  await page.waitForTimeout(1500);
  const s = st.calls.find((c) => c.action === 'send');
  ok('...and the send went out once, for the dates that were on screen', count(st, 'send') === 1 && s.start === (await page.evaluate(() => _qbo.start)) && /Done:/.test(await body(page)));
  await ctx.close();
}
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED });
  await openQb(page);
  // the app stayed open across a pay period: the dates are worked out again at each visit
  await page.evaluate(() => { _qbo.start = '2020-01-05'; _qbo.end = '2020-01-11'; return loadQboPage(); }); await settle(page);
  ok('each visit works the pay period out again', await page.evaluate(() => _qbo.start > '2026-01-01' && new Date(_qbo.start + 'T12:00:00').getDay() === 0) && st.calls.filter((c) => c.action === 'preview').pop().start !== '2020-01-05', await page.evaluate(() => _qbo.start));
  await page.click('#qboBody .q-chip'); await page.fill('#qboStart', '2026-12-06'); await page.fill('#qboEnd', '2026-12-12');
  await page.click('#qboBody .q-custom button:has-text("Preview")'); await settle(page);
  await page.evaluate(() => loadQboPage()); await settle(page);
  ok('...but dates typed by hand are kept (back from "Fix in Activity")', await page.evaluate(() => _qbo.start === '2026-12-06' && _qbo.custom) && /Custom dates/.test(await page.innerText('#qboBody .q-chip')));
  // signing out: nothing of the owner's QuickBooks data stays in the page for the next person on this browser
  await page.evaluate(() => logout()); await page.waitForTimeout(300);
  ok('signing out empties the page and its data', await page.evaluate(() => !document.getElementById('qboBody').children.length && !_qbo.st && !_qbo.emps && !_qbo.prev && !_qbo.start));
  await page.evaluate((m) => { Sess.set(m, false); updateNav(); navigate('quickbooks'); }, MGR); await page.waitForTimeout(300);
  ok('...and a manager signing in next sees no entry, no page, and makes no call', (await entries(page)).join() === 'false,false' && !(await onPage(page)) && !(await page.evaluate(() => document.getElementById('qboBody').children.length)) && !st.calls.some((c) => c.sessionToken === 'tok-mgr'));
  await ctx.close();
}
{
  // an answer for the owner arriving after sign-out is dropped
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, slow: { employees: 600 } });
  await page.evaluate(() => navigate('quickbooks')); await page.waitForTimeout(150);
  await page.evaluate(() => logout()); await page.waitForTimeout(1200);
  ok('an answer that arrives after sign-out is not kept or drawn', count(st, 'employees') === 1 && await page.evaluate(() => !document.getElementById('qboBody').children.length && !_qbo.st && !_qbo.emps));
  await ctx.close();
}

console.log('\n── phone and long lists ──');
{
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`, name: i === 3 ? 'Marie-Élisabeth Beauchemin-Lévesque de la Durantaye-Wolfeschlegelsteinhausen' : `Employee Number ${i + 1}` }));
  const employees = { ok: true, qbo_employees: many.map((e, i) => ({ id: String(100 + i), name: e.name })), employees: many, mappings: many.slice(0, 30).map((e, i) => ({ emp_id: e.id, qbo_employee_id: String(100 + i) })) };
  const rows = many.flatMap((e, i) => ['2026-12-07', '2026-12-08', '2026-12-09'].map((d) => ({ emp_id: e.id, name: e.name, date: d, minutes: 480, actual_minutes: 480, edited: false, sent_minutes: null, status: i < 30 ? 'new' : 'unmapped' })));
  for (const [what, viewport, mobile] of [['phone 390', { width: 390, height: 844 }, true], ['small phone 320', { width: 320, height: 640 }, true], ['tablet 768', { width: 768, height: 1024 }, false], ['computer 1280', { width: 1280, height: 900 }, false]]) {
    const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED, employees, rows, viewport, mobile });
    await openQb(page); await page.evaluate(() => setLang('fr')); await page.waitForTimeout(200);
    const s3 = await sideways(page);
    const send = await page.evaluate(() => { const r = document.getElementById('qboSendBtn').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth; });
    const groups = await page.$$eval('#qboBody tr.q-grp', (els) => els.length);
    await shot(page, `fr-long-3-${viewport.width}`);
    await page.evaluate(() => qboGo(2)); await page.waitForSelector('select.qbo-map');
    const s2 = await sideways(page);
    const wide = await page.$$eval('#qboBody select.qbo-map, #qboBody .q-who', (els) => els.every((e) => e.getBoundingClientRect().right <= window.innerWidth + 1));
    ok(`${what}, 40 employees, French: nothing wider than the screen on steps 2 and 3`, s3 <= 0 && s2 <= 0 && wide, `${s3}px ${s2}px ${wide}`);
    ok(`${what}: all 40 employees listed, Send stays on screen`, groups === 40 && send && (await page.$$eval('select.qbo-map', (els) => els.length)) === 40, `${groups} ${send}`);
    ok(`${what}: no page error`, st.errs.length === 0, st.errs.join(' | '));
    await shot(page, `fr-long-2-${viewport.width}`);
    await ctx.close();
  }
  for (const theme of ['dark', 'light']) {
    const { page, ctx } = await openApp(OWNER, { query: '?qbo=1', status: CONNECTED });
    await page.evaluate((th) => document.documentElement.setAttribute('data-theme', th), theme);
    await openQb(page);
    // text and its own background must differ clearly: the amber button carries navy text in dark mode, white on navy in light mode
    const c = await page.evaluate(() => { const b = getComputedStyle(document.getElementById('qboSendBtn')), h = getComputedStyle(document.querySelector('#qboBody h1')), pg = getComputedStyle(document.body);
      const lum = (s) => { const m = s.match(/[\d.]+/g).map(Number).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]; };
      const ratio = (a, b2) => { const x = lum(a), y = lum(b2); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      return { btn: ratio(b.color, b.backgroundColor), head: ratio(h.color, pg.backgroundColor) }; });
    ok(`${theme} mode: the Send button and the title are readable (contrast 4.5 or more)`, c.btn >= 4.5 && c.head >= 4.5, JSON.stringify(c));
    await ctx.close();
  }
}

// ── the return page ──────────────────────────────────────────────────────────────────────────────────────────
console.log('\n── return page ──');
async function openReturn(query, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 700, height: 700 }, locale: opts.locale || 'en-CA' });
  const page = await ctx.newPage();
  const st = { calls: [], other: [], errs: [] };
  page.on('pageerror', (e) => st.errs.push(e.message));
  page.on('request', (rq) => { const u = rq.url(); if (!u.startsWith(BASE) && !/supabase\.co/.test(u)) st.other.push(u); });
  await page.route('**/functions/v1/qbo', (route) => { const b = JSON.parse(route.request().postData() || '{}'); st.calls.push({ b, ref: route.request().headers().referer || '' }); return json(route, opts.reply || { ok: true }); });
  if (opts.session !== false) await page.addInitScript(() => { try { localStorage.setItem('pc_sess', JSON.stringify({ id: 'a1', token: 'tok-owner' })); } catch (_) {} });
  if (opts.lang) await page.addInitScript((l) => { try { localStorage.setItem('pc_admin_lang', l); } catch (_) {} }, opts.lang);
  await page.goto(`${BASE}/app/qbo/${query}`, { waitUntil: 'networkidle' });
  return { page, st, ctx };
}
{
  const q = '?code=AB12cd34EF56gh78&state=' + 'S'.repeat(43) + '&realmId=9130350000000001';
  let r = await openReturn(q);
  await r.page.waitForTimeout(300);
  const c = r.st.calls[0];
  ok('the code, state and company number go to the qbo function with the session', c && c.b.action === 'connect_finish' && c.b.code === 'AB12cd34EF56gh78' && c.b.state === 'S'.repeat(43) && c.b.realmId === '9130350000000001' && c.b.sessionToken === 'tok-owner', JSON.stringify(c));
  ok('...without a referrer', c && c.ref === '');
  ok('the code is gone from the address bar at once', !(await r.page.evaluate(() => location.search)), await r.page.evaluate(() => location.href));
  ok('says it is connected', /QuickBooks is connected/.test(await r.page.innerText('main')));
  ok('no request to any other site, no page error', !r.st.other.length && !r.st.errs.length, r.st.other.concat(r.st.errs).join(' | '));
  await r.page.waitForURL(/\?qbo=open/, { timeout: 4000 }).catch(() => {});
  ok('then goes back to the app, which opens the QuickBooks page', /\/\?qbo=open$/.test(r.page.url()), r.page.url());
  await r.ctx.close();
  r = await openReturn('?error=access_denied&state=x');
  ok('cancelled at Intuit: says so, calls nothing', /Connection cancelled/.test(await r.page.innerText('main')) && !r.st.calls.length);
  await r.ctx.close();
  r = await openReturn(q, { session: false });
  ok('no session in this browser: asks to sign in, calls nothing', /Sign in first/.test(await r.page.innerText('main')) && !r.st.calls.length);
  await r.ctx.close();
  r = await openReturn(q, { reply: { ok: false, error: 'bad_state' } });
  await r.page.waitForTimeout(300);
  ok('refused by the server: says it did not go through', /did not go through/.test(await r.page.innerText('main')));
  await r.ctx.close();
  r = await openReturn(q, { lang: 'fr' });
  await r.page.waitForTimeout(300);
  ok('French', /QuickBooks est connecté/.test(await r.page.innerText('main')));
  await r.ctx.close();
  ok('the static host never saw the code in a referrer or later request', served.filter((u) => u.includes('AB12cd34')).every((u) => u.startsWith('/app/qbo/?code=')));
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
