// The QuickBooks screens: the "QuickBooks" window in index.html and the return page app/qbo/index.html.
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

// ── the app window ───────────────────────────────────────────────────────────────────────────────────────────
async function openApp(sess, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: SHOTS ? 1500 : 900 } });
  const page = await ctx.newPage();
  const st = { calls: [], errs: [], status: opts.status || { ok: true, available: true, plan_ok: true, connected: false, needs_reconnect: false, environment: null, connected_at: null } };
  page.on('pageerror', (e) => st.errs.push(e.message));
  await page.route('**/functions/v1/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/qbo')) {
      const b = JSON.parse(route.request().postData() || '{}'); st.calls.push(b);
      if (b.action === 'status') return json(route, st.status);
      if (b.action === 'connect_start') return json(route, { ok: true, url: opts.connectUrl || 'https://appcenter.intuit.com/connect/oauth2?state=abc' });
      if (b.action === 'employees') return json(route, { ok: true, qbo_employees: [{ id: '55', name: 'Ana Lopez' }, { id: '56', name: 'Benoît Roy' }, { id: '57', name: HOSTILE }],
        employees: [{ id: E1, name: 'Ana Lopez' }, { id: E2, name: 'Benoit Roy' }, { id: E3, name: HOSTILE }], mappings: [{ emp_id: E1, qbo_employee_id: '55' }] });
      if (b.action === 'map_set') return json(route, { ok: true, saved: b.mappings.length });
      if (b.action === 'preview' && opts.previews) return json(route, opts.previews[Math.min(st.calls.filter((c) => c.action === 'preview').length - 1, opts.previews.length - 1)]);
      if (b.action === 'send' && opts.sendReplies) return json(route, opts.sendReplies[Math.min(st.calls.filter((c) => c.action === 'send').length - 1, opts.sendReplies.length - 1)]);
      if (b.action === 'preview') return json(route, { ok: true, fingerprint: 'f'.repeat(64), track_overtime: true, overtime_hours: 2.5, rows: [
        { emp_id: E1, name: 'Ana Lopez', date: '2026-12-07', minutes: 480, actual_minutes: 480, edited: false, sent_minutes: null, status: 'new' },
        { emp_id: E1, name: 'Ana Lopez', date: '2026-12-08', minutes: 510, actual_minutes: 510, edited: false, sent_minutes: 480, status: 'changed' },
        { emp_id: E2, name: 'Benoit Roy', date: '2026-12-07', minutes: 375, actual_minutes: 375, edited: false, sent_minutes: 375, status: 'same' },
        { emp_id: E2, name: 'Benoit Roy', date: '2026-12-08', minutes: 600, actual_minutes: 615, edited: true, sent_minutes: 600, status: 'same' },
        { emp_id: E2, name: 'Benoit Roy', date: '2026-12-09', minutes: 0, actual_minutes: 0, edited: false, sent_minutes: null, status: 'held' },
        { emp_id: E3, name: HOSTILE, date: '2026-12-07', minutes: 300, actual_minutes: 300, edited: false, sent_minutes: null, status: 'unmapped' },
      ] });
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
  await page.evaluate((s) => { Sess.set(s, false); C.companies = [{ id: 'c0c0c0c0-0000-4000-8000-000000000001', name: 'Acme', week_start: 'sunday', payroll_frequency: 'weekly', admin_id: s.parent_admin_id || s.id }]; hideLanding(); updateNav(); }, sess);
  return { page, st, ctx };
}
const OWNER = { id: 'a1', name: 'Olivia Owner', email: 'o@x.ca', role: 'admin', plan: 'growth', token: 'tok-owner' };
const COADMIN = { ...OWNER, id: 'a3', name: 'Cody', parent_admin_id: 'a1', token: 'tok-co' };
const MGR = { id: 'a2', name: 'Mia', email: 'm@x.ca', role: 'manager', plan: 'growth', parent_admin_id: 'a1', token: 'tok-mgr' };
const SUPER = { ...OWNER, role: 'super_admin', token: 'tok-super' };
const menuShown = (page) => page.evaluate(() => document.getElementById('ddQboBtn').style.display !== 'none');
const body = (page) => page.evaluate(() => document.getElementById('qboBody').innerText);
const shot = async (page, name) => { if (SHOTS) await page.locator('#qboModal .modal').screenshot({ path: join(ROOT, 'tools', `_qbo-${name}.png`) }); };

console.log('\n── who sees it ──');
{
  let r = await openApp(OWNER);
  ok('without the preview switch the menu entry is hidden', !(await menuShown(r.page)));
  await r.ctx.close();
  for (const [who, s] of [['co-admin', COADMIN], ['manager', MGR], ['super admin', SUPER]]) {
    r = await openApp(s, { query: '?qbo=1' });
    ok(`${who}: hidden even with the preview on`, !(await menuShown(r.page)));
    await r.page.evaluate(() => openQbo()); await r.page.waitForTimeout(200);
    ok(`${who}: cannot open it by hand (no call made)`, !r.st.calls.length && !(await r.page.evaluate(() => document.getElementById('qboModal').classList.contains('open'))));
    await r.ctx.close();
  }
  r = await openApp(OWNER, { query: '?qbo=1' });
  ok('owner with ?qbo=1: menu entry shows', await menuShown(r.page));
  ok('the switch is taken out of the address bar', await r.page.evaluate(() => !location.search.includes('qbo')));
  await r.ctx.close();
}

console.log('\n── not connected ──');
{
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1' });
  await page.evaluate(() => openQbo()); await page.waitForSelector('#qboBody button');
  const txt = await body(page);
  const call = st.calls.find((c) => c.action === 'status');
  ok('status is asked with the session and the company', call && call.sessionToken === 'tok-owner' && call.companyId === 'c0c0c0c0-0000-4000-8000-000000000001');
  ok('explains what is needed', /Essentials or higher/.test(txt) && /Use time entries to pay this employee/.test(txt) && /account owner/.test(txt), txt);
  await shot(page, 'en-1-connect');
  await page.click('#qboBody button:has-text("Connect QuickBooks")');
  await page.waitForURL(/appcenter\.intuit\.com/, { timeout: 5000 }).catch(() => {});
  ok('Connect goes to the Intuit address the server gave', page.url().startsWith('https://appcenter.intuit.com/'), page.url());
  await ctx.close();
}
{
  const { page, ctx } = await openApp(OWNER, { query: '?qbo=1', connectUrl: 'https://evil.example/oauth?x=1' });
  await page.evaluate(() => openQbo()); await page.waitForSelector('#qboBody button');
  await page.click('#qboBody button:has-text("Connect QuickBooks")'); await page.waitForTimeout(400);
  ok('an address that is not Intuit is not followed', page.url().startsWith(BASE), page.url());
  await ctx.close();
}
{
  const { page, ctx } = await openApp(OWNER, { query: '?qbo=1', status: { ok: true, available: true, plan_ok: false, connected: false } });
  await page.evaluate(() => openQbo()); await page.waitForTimeout(300);
  ok('a plan without it: upgrade note, no Connect button', /from the Growth plan/.test(await body(page)) && !(await page.$('text=Connect QuickBooks')));
  await shot(page, 'en-0-plan');
  await ctx.close();
}

console.log('\n── connected: match, preview, send ──');
{
  const status = { ok: true, available: true, plan_ok: true, connected: true, needs_reconnect: false, environment: 'sandbox', connected_at: '2026-12-19T15:00:00Z' };
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status });
  await page.evaluate(() => openQbo()); await page.waitForSelector('text=Show employees');
  ok('connected: says so, marks the test company', /Connected to QuickBooks/.test(await body(page)) && /test company/.test(await body(page)));
  ok('default period is the last full week (Sunday start, weekly)', await page.evaluate(() => {
    const s = new Date(_qbo.start + 'T12:00:00'), e = new Date(_qbo.end + 'T12:00:00');
    return s.getDay() === 0 && e.getDay() === 6 && (e - s) / 86400000 === 6 && e < new Date();
  }), await page.evaluate(() => _qbo.start + ' ' + _qbo.end));
  await page.click('#qboBody button:has-text("Show employees")'); await page.waitForSelector('select.qbo-map');
  const sel = await page.$$eval('select.qbo-map', (els) => els.map((e) => e.value));
  ok('saved match shown, same name suggested (accents ignored), hostile name not auto-matched to itself unsafely', sel[0] === '55' && sel[1] === '56', JSON.stringify(sel));
  ok('a name with HTML in it is shown as text', !(await page.evaluate(() => window.__xss)) && !(await page.$('#qboBody img')));
  await shot(page, 'en-2-match');
  await page.selectOption(`select.qbo-map[data-emp="${E3}"]`, '56');
  await page.click('#qboBody button:has-text("Save matches")'); await page.waitForTimeout(300);
  ok('two people on one QuickBooks employee: stopped in the page, nothing sent', !st.calls.some((c) => c.action === 'map_set'));
  await page.selectOption(`select.qbo-map[data-emp="${E3}"]`, '');
  await page.click('#qboBody button:has-text("Save matches")'); await page.waitForTimeout(300);
  const m = st.calls.find((c) => c.action === 'map_set');
  ok('save sends ids only, with the session', m && m.sessionToken === 'tok-owner' && m.mappings.length === 3 && m.mappings.every((x) => Object.keys(x).sort().join() === 'emp_id,qbo_employee_id'), JSON.stringify(m));
  await page.click('#qboBody button:has-text("Preview")'); await page.waitForSelector('#qboBody table');
  const txt = await body(page);
  ok('preview: overtime warning, held note, unmatched note', /2.5 h of overtime/.test(txt) && /missing punch are held back/.test(txt) && /not matched yet/.test(txt), txt);
  const boxes = await page.$$eval('#qboBody input.qbo-h', (els) => els.map((e) => e.value));
  ok('preview: hours as h:mm in boxes, old value beside an update', boxes.includes('8:00') && boxes.includes('8:30') && boxes.includes('6:15') && /was 8:00/.test(txt), boxes.join() + ' | ' + txt);
  ok('a held or unmatched day has no box', boxes.length === 4, boxes.join());
  ok('preview: summary counts', /1 to add, 1 to update, 0 to remove, 2 already sent/.test(txt), txt);
  ok('preview sends only the period (no hours, no names)', (() => { const p = st.calls.find((c) => c.action === 'preview'); return p && Object.keys(p).sort().join() === 'action,companyId,end,sessionToken,start'; })());
  await shot(page, 'en-3-preview');
  await page.click('#qboBody button:has-text("Send to QuickBooks")');
  await page.waitForSelector('#uiDialog >> text=Send these hours?');
  await page.click('#uiDlgOk');
  await page.waitForTimeout(500);
  const s = st.calls.find((c) => c.action === 'send');
  ok('Send asks to confirm, then sends the period and the preview fingerprint only', s && s.fingerprint === 'f'.repeat(64) && Object.keys(s).sort().join() === 'action,companyId,end,fingerprint,sessionToken,start', JSON.stringify(s));
  ok('result shown', /Done: 1 added, 1 updated, 0 removed, 0 failed/.test(await body(page)), await body(page));
  await shot(page, 'en-4-sent');
  // French
  await page.evaluate(() => { _appLang = 'fr'; applyAllTranslations(); }); await page.evaluate(() => openQbo());
  await page.waitForSelector('text=Afficher les employés');
  await page.click('#qboBody button:has-text("Afficher les employés")'); await page.waitForSelector('select.qbo-map');
  await page.click('#qboBody button:has-text("Aperçu")'); await page.waitForSelector('#qboBody table');
  const fr = await body(page);
  for (const [k, re] of [['connected', /Connecté à QuickBooks/], ['step 1', /Associez vos employés/i], ['held', /Pointage manquant/], ['overtime', /2,5 h supplémentaires/], ['summary', /à ajouter/]]) ok('French: ' + k, re.test(fr));
  ok('French: no English left', !/Send hours|Preview|Missing punch|Not matched|Already sent/.test(fr), (fr.match(/Send hours|Preview|Missing punch|Not matched|Already sent/) || [])[0]);
  await shot(page, 'fr-3-preview');
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
console.log('\n── editing hours ──');
{
  const status = { ok: true, available: true, plan_ok: true, connected: true, environment: 'production', connected_at: '2026-12-19T15:00:00Z' };
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status });
  await page.evaluate(() => openQbo()); await page.waitForSelector('#qboBody button:has-text("Preview")');
  await page.click('#qboBody button:has-text("Preview")'); await page.waitForSelector('#qboBody table');
  let txt = await body(page);
  ok('an edited day shows the punched hours and an Undo button', /edited · punched 10:15/.test(txt) && !!(await page.$('#qboBody button:has-text("Undo")')), txt);
  const totals = async () => page.$$eval('#qboBody td.qbo-total', (els) => els.map((e) => e.textContent));
  ok('a total per employee, also in decimals like QuickBooks (a held day is not counted)', (await totals()).join() === '16:30 (16.50 h),16:15 (16.25 h),5:00 (5.00 h)', (await totals()).join());
  ok('Send is on with nothing edited', !(await page.isDisabled('#qboSendBtn')));
  const box = (e, d) => `#qboBody input.qbo-h[data-emp="${e}"][data-date="${d}"]`;
  await page.fill(box(E1, '2026-12-07'), 'abc');
  ok('a value that is not hours is marked, and Send is blocked while hours are unsaved', await page.isDisabled('#qboSendBtn') && await page.isVisible('#qboDirtyBar'));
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
  await page.click('#qboBody button:has-text("Save hours")'); await page.waitForTimeout(300);
  const hs = st.calls.find((c) => c.action === 'hours_set');
  ok('Save sends the period, employee ids, days and whole minutes only (no names)', hs && Object.keys(hs).sort().join() === 'action,companyId,edits,end,sessionToken,start'
    && hs.edits.length === 3 && hs.edits.every((x) => Object.keys(x).sort().join() === 'date,emp_id,minutes' && Number.isInteger(x.minutes))
    && hs.edits.find((x) => x.emp_id === E1 && x.date === '2026-12-08').minutes === 570 && !JSON.stringify(hs).includes('Ana'), JSON.stringify(hs));
  ok('after saving: the preview is read again and Send is back on', st.calls.filter((c) => c.action === 'preview').length === 2 && !(await page.isDisabled('#qboSendBtn')) && !(await page.isVisible('#qboDirtyBar')));
  await page.click('#qboBody button:has-text("Undo")'); await page.waitForTimeout(300);
  const un = st.calls.filter((c) => c.action === 'hours_set')[1];
  ok('Undo asks to drop that one day\'s edit', un && un.edits.length === 1 && un.edits[0].emp_id === E2 && un.edits[0].date === '2026-12-08' && un.edits[0].minutes === null, JSON.stringify(un));
  await page.fill(box(E1, '2026-12-07'), '7:00');
  await page.click('#qboBody button:has-text("Cancel changes")');
  ok('Cancel changes puts the boxes back', (await page.inputValue(box(E1, '2026-12-07'))) === '8:00' && !(await page.isDisabled('#qboSendBtn')));
  await page.evaluate(() => { _appLang = 'fr'; applyAllTranslations(); renderQbo(); });
  txt = await body(page);
  ok('French: decimal totals use a comma', /\(\d+,\d\d h\)/.test((await totals())[0]), (await totals()).join());
  ok('35:25 is 35.42 h, as QuickBooks shows it', (await page.evaluate(() => { _appLang = 'en'; const x = qboTotalText(2125); _appLang = 'fr'; return x; })) === '35:25 (35.42 h)');
  ok('French: editing texts', /modifié · pointé 10:15/.test(txt) && /Mettre chaque jour travaillé à/.test(txt) && /Annuler/.test(txt), txt);
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  // a day waiting for review is saved again with the same number; a later round never sends hours the owner did not see
  const status = { ok: true, available: true, plan_ok: true, connected: true, environment: 'production', connected_at: '2026-12-19T15:00:00Z' };
  const row = (o) => ({ emp_id: E1, name: 'Ana Lopez', edited: false, sent_minutes: null, ...o });
  const p1 = { ok: true, fingerprint: 'a'.repeat(64), track_overtime: false, overtime_hours: 0, rows: [row({ date: '2026-12-07', minutes: 600, actual_minutes: 660, edited: true, status: 'review' }), row({ date: '2026-12-08', minutes: 480, actual_minutes: 480, status: 'new' }), row({ date: '2026-12-09', minutes: 480, actual_minutes: 480, status: 'new' })] };
  const p2 = { ...p1, fingerprint: 'b'.repeat(64), rows: [p1.rows[0], { ...p1.rows[1], status: 'same' }, { ...p1.rows[2], minutes: 540, actual_minutes: 540 }] };
  const more = { ok: true, created: 1, updated: 0, removed: 0, failed: 0, held: 1, unchanged: 0, unmapped: 0, more: true, stopped: null, failures: [] };
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status, previews: [p1, p1, p2], sendReplies: [more] });
  await page.evaluate(() => openQbo()); await page.waitForSelector('#qboBody button:has-text("Preview")');
  await page.click('#qboBody button:has-text("Preview")'); await page.waitForSelector('#qboBody table');
  ok('a day waiting for review is shown as such', /Check: punches changed/.test(await body(page)));
  await page.fill('#qboBody input.qbo-h[data-date="2026-12-07"]', '10:00');
  ok('retyping the same hours on a review day counts as a change to save', await page.isVisible('#qboDirtyBar'));
  await page.click('#qboBody button:has-text("Save hours")'); await page.waitForTimeout(300);
  const hs = st.calls.find((c) => c.action === 'hours_set');
  ok('...and is sent to be saved', hs && hs.edits.length === 1 && hs.edits[0].minutes === 600, JSON.stringify(hs));
  await page.click('#qboBody button:has-text("Send to QuickBooks")'); await page.waitForSelector('#uiDialog >> text=Send these hours?'); await page.click('#uiDlgOk');
  await page.waitForTimeout(800);
  ok('hours changed between rounds: the page stops instead of sending them', st.calls.filter((c) => c.action === 'send').length === 1, String(st.calls.filter((c) => c.action === 'send').length));
  ok('no page error', st.errs.length === 0, st.errs.join(' | '));
  await ctx.close();
}
{
  const status = { ok: true, available: true, plan_ok: true, connected: true, environment: 'sandbox', connected_at: '2026-12-19T15:00:00Z' };
  const { page, st, ctx } = await openApp(OWNER, { query: '?qbo=1', status });
  await page.evaluate(() => openQbo()); await page.waitForSelector('#qboBody button:has-text("Disconnect")');
  await page.click('#qboBody button:has-text("Disconnect")');
  await page.waitForSelector('#uiDialog >> text=Disconnect QuickBooks?');
  await page.click('#uiDlgOk');
  await page.waitForTimeout(400);
  ok('Disconnect asks first, then calls disconnect with the session', st.calls.some((c) => c.action === 'disconnect' && c.sessionToken === 'tok-owner'));
  await ctx.close();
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
  ok('then goes back to the app, which opens the QuickBooks window', /\/\?qbo=open$/.test(r.page.url()), r.page.url());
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
