// Time zones: British Columbia (UTC-7) and Alberta (UTC-6) stopped changing their clocks on 2026-11-01, but the zone
// table on a device (and in the browser this test runs in) may still move them back in winter. A time typed by hand,
// the tablet clock and the zone chosen at sign-up must be right either way, and a company that has not chosen a zone must
// see no change. Nothing real is contacted.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };
const server = await new Promise(r => { const s = createServer(async (q, res) => { try {
  const rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const f = normalize(join(ROOT, rel));
  if (!f.startsWith(normalize(ROOT)) || !(await stat(f)).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(f).pipe(res); } catch { res.writeHead(404).end(); } }); s.listen(0, '127.0.0.1', () => r(s)); });
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${c ? '' : '  got ' + JSON.stringify(x)}`); };
const browser = await chromium.launch();
const NOW = '2026-12-23T18:30:00.000Z';

async function open(tz, lang = 'en') {
  const ctx = await browser.newContext({ timezoneId: tz, viewport: { width: 1100, height: 900 } });
  await ctx.route(u => u.origin !== ORIGIN, r => r.abort());
  await ctx.clock.setFixedTime(new Date(NOW));
  const page = await ctx.newPage(); page.errs = []; page.on('pageerror', e => page.errs.push(e.message));
  await page.goto(ORIGIN + '/index.html', { waitUntil: 'load' });
  await page.evaluate(l => setLang(l), lang);
  return { ctx, page };
}

const setCo = (page, z, role = 'admin') => page.evaluate(([z, role]) => { const co = { id: 'co1', name: '<b>Acme $& Co</b>', admin_id: 'a1', digest_timezone: z };
  Sess.set({ id: 'a1', name: 'Jane', email: 'j@example.test', role, plan: 'free', token: 'x' }); C.companies = [co]; Ctx.set({ co, site: null }); }, [z, role]);
const BC = 'America/Dawson_Creek', AB = 'America/Swift_Current', ET = 'America/Toronto';

// The company's zone decides what a typed 17:00 on 10 December means, on any computer. Without a chosen zone (Eastern,
// the default) the computer decides, exactly as before.
const T = { [BC]: '2026-12-11T00:00:00.000Z', [AB]: '2026-12-10T23:00:00.000Z', 'America/New_York': '2026-12-10T22:00:00.000Z', 'America/Los_Angeles': '2026-12-11T01:00:00.000Z' };
const DEV = ['America/Vancouver', 'America/Edmonton', 'America/Los_Angeles', 'America/Denver', 'America/Toronto', 'Europe/Paris'];
await Promise.all(DEV.map(async dev => {
  const { ctx, page } = await open(dev);
  for (const [z, iso] of Object.entries(T)) {
    await setCo(page, z);
    ok(`${dev} computer, ${z} company: a typed 17:00 is the right moment`, await page.evaluate(() => wallToIso('2026-12-10', '17:00:00', 'co1')) === iso);
  }
  await setCo(page, BC);
  const old = await page.evaluate(() => [wallToIso('2026-01-10', '17:00:00'), wallToIso('2026-07-10', '17:00:00'), wallToIso('2026-10-31', '23:30:00'), wallToIso('2026-11-01', '00:30:00')]);
  ok(`${dev}: BC before and after the change`, JSON.stringify(old) === JSON.stringify(['2026-01-11T01:00:00.000Z', '2026-07-11T00:00:00.000Z', '2026-11-01T06:30:00.000Z', '2026-11-01T07:30:00.000Z']), old);
  await setCo(page, ET);
  ok(`${dev}: a company with no zone chosen works as before`, await page.evaluate(() => wallToIso('2026-12-10', '17:00:00', 'co1') === new Date('2026-12-10T17:00:00').toISOString()));
  ok(`${dev}: no page error`, page.errs.length === 0, page.errs);
  await ctx.close();
}));

// The clock on the tablet at 18:30 UTC: corrected in the company's own province only.
await Promise.all([
  ['America/Vancouver', BC, '11:30'], ['America/Los_Angeles', BC, '11:30'], ['America/Edmonton', AB, '12:30'],
  ['America/Edmonton', BC, '11:30', '12:30'],   // a BC tablet set to "Calgary" by hand: right already, left alone
  ['America/Vancouver', ET, '10:30', '11:30'],  // no zone chosen yet: as before
  ['America/Toronto', AB, '13:30'],    // a tablet in another province
].map(async ([dev, z, before, after]) => {
  const { ctx, page } = await open(dev); await setCo(page, z);
  // Fourth value: a browser that already knows BC and Alberta stopped changing clocks (GitHub's does) is an hour ahead of an older one.
  const knows = after && await page.evaluate(h => new Date('2026-12-23T18:30:00Z').getHours() === h, +after.slice(0, 2));
  const clock = knows ? after : before;
  const r = await page.evaluate(() => { updateClock(); return [document.getElementById('liveTime').textContent.slice(0, 5), wallOf().date + ' ' + wallOf().time.slice(0, 5)]; });
  ok(`${dev} tablet, ${z} company: the clock reads ${clock}`, r[0] === clock && r[1] === '2026-12-23 ' + clock, r);
  await ctx.close();
}));

// The notice: only while the company is on the default, and never with a zone already chosen (the owner may be travelling).
await Promise.all([
  ['America/Edmonton', ET, ''], ['America/Vancouver', ET, ''], ['America/Los_Angeles', ET, ''], ['America/Denver', ET, ''],
  ['America/Los_Angeles', BC, null], ['America/Toronto', BC, null], ['America/Toronto', ET, null], ['Europe/Paris', ET, null],
].map(async ([dev, z, pick]) => {
  const { ctx, page } = await open(dev); await setCo(page, z);
  const r = await page.evaluate(() => { renderTzNotice(); return document.getElementById('tzDashBanner').style.display === 'none' ? null : document.getElementById('tzNoticePick').value; });
  ok(`notice, ${dev} device, ${z} company: ${pick === null ? 'none' : 'asks, with nothing chosen'}`, r === pick, r);
  await ctx.close();
}));

await Promise.all([['en', 'America/Edmonton'], ['fr', 'America/Edmonton'], ['en', 'America/Los_Angeles'], ['en', 'Europe/Paris']].map(async ([lang, dev]) => {
  const { ctx, page } = await open(dev, lang); const L = `${lang} ${dev}`;
  const want = { 'America/Edmonton': AB, 'America/Los_Angeles': '', 'Europe/Paris': 'other' }[dev];
  const reg = await page.evaluate(async () => { navigate('register'); const s = document.getElementById('regTimezone'), v = s.value;
    const set = (i, x) => { document.getElementById(i).value = x; }; set('regFirstName', 'A'); set('regLastName', 'B'); set('regEmail', 'a@example.test'); set('regPass', 'secret123'); set('regCompany', 'Acme');
    s.value = ''; await doRegister(); return { v, n: s.options.length, raw: /tz\./.test(document.getElementById('regStep1').innerText), msg: document.getElementById('registerMsg').textContent === t('tz.pick') }; });
  ok(`${L}: sign-up starts on "${want || 'Choose'}"`, reg.v === want && reg.n === 17 && !reg.raw, reg);
  ok(`${L}: sign-up asks for a zone when none is chosen`, reg.msg, reg);
  const saved = await page.evaluate(async () => { const out = []; const u = DB.update; DB.update = async (...a) => { out.push(a); return []; };
    for (const z of ['America/Swift_Current', 'America/Toronto', '', 'other', "x'y"]) await saveSignupZone('co1', z); DB.update = u; return out; });
  ok(`${L}: only a real, non-default choice is saved`, saved.length === 1 && saved[0][2].digest_timezone === AB, saved);
  await ctx.close();
}));

for (const lang of ['en', 'fr']) {
  const { ctx, page } = await open('America/Edmonton', lang); await setCo(page, ET);
  const n = await page.evaluate(async () => {
    const co = C.companies[0], box = document.getElementById('tzDashBanner'), out = {}, sent = [];
    renderTzNotice(); out.text = box.innerText; out.markup = !!box.querySelector('b');
    DB.update = async (...a) => { sent.push(a); return []; };
    await tzNoticeUse(); out.empty = sent.length; document.getElementById('tzNoticePick').value = 'America/Swift_Current';
    await tzNoticeUse(); out.after = box.style.display; out.zone = co.digest_timezone;
    co.digest_timezone = 'America/Toronto'; renderTzNotice(); tzNoticeKeep(); out.kept = box.style.display; localStorage.clear();
    Sess.set({ ...Sess.get(), id: 'm', role: 'manager', token: 'x' }); renderTzNotice(); out.manager = box.style.display; out.sent = sent; return out; });
  ok(`${lang}: the company name is plain text and every word is translated`, n.text.includes('$& Co') && !n.markup && !/tz\./.test(n.text), n);
  ok(`${lang}: saving Alberta works, saving nothing does not, and the notice goes away`, n.empty === 0 && n.sent.length === 1 && n.sent[0][2].digest_timezone === AB && n.after === 'none' && n.zone === AB, n);
  ok(`${lang}: "Eastern is right" hides it, and a manager never sees it`, n.kept === 'none' && n.manager === 'none', n);
  ok(`${lang}: no page error`, page.errs.length === 0, page.errs);
  await ctx.close();
}

{
  const { ctx, page } = await open('America/Edmonton'); await setCo(page, AB);
  const skew = await page.evaluate(() => { _tzSkewMs = -3600000; const w = wallOf(); _tzSkewMs = 0; return w.time.slice(0, 5); });
  ok('a tablet whose clock was moved an hour by hand is corrected from the server clock', skew === '11:30', skew);
  // Payroll email card: the zone travels alone, and only when it was changed there.
  const card = await page.evaluate(async () => { const out = []; DB.update = async (...a) => { out.push(a[2]); return []; }; window._recipCompanyId = () => 'co1';
    const h = document.getElementById('recipHour'); if (!h.options.length) h.innerHTML = '<option value="7">7</option>'; h.value = '7';
    fillTzSelect('recipTimezone', 'America/Swift_Current'); await savePayrollScheduleSettings(); const a = out.splice(0);
    document.getElementById('recipTimezone').value = 'America/Toronto'; await savePayrollScheduleSettings(); return [a, out]; });
  ok('changing the email hour never sends the zone', card[0].length === 1 && !('digest_timezone' in card[0][0]), card);
  ok('changing the zone there sends it on its own', card[1].length === 2 && JSON.stringify(card[1][1]) === '{"digest_timezone":"America/Toronto"}', card);
  // Editing a punch without touching its time keeps the exact moment.
  await setCo(page, AB);
  const edit = await page.evaluate(async () => { const out = []; DB.update = async (...a) => { out.push(a[2].punched_at); return []; }; window.loadActivityPage = () => {}; C.employees = []; C.sites = [];
    const set = (i, x) => { document.getElementById(i).value = x; };
    const go = async (p, time) => { C.punches = [{ id: 'p1', company_id: 'co1', type: 'IN', punch_date: '2026-12-10', punch_time: '18:00:00', source: 'mobile', ...p }];
      set('editPunchId', 'p1'); set('editPunchType', 'IN'); set('editPunchDate', '2026-12-10'); set('editPunchTime', time); await savePunchEdit(); };
    await go({ punched_at: '2026-12-10T23:00:07.000Z' }, '18:00'); await go({ punched_at: '2026-12-10T23:00:07.000Z' }, '17:30');
    await go({ punched_at: '2026-12-13T09:00:00.000Z' }, '18:00'); await go({ punched_at: '2026-12-10T23:00:00.000Z', is_manual: true }, '18:00'); await go({ punched_at: '2026-12-10T23:00:07.000Z', is_manual: true }, '18:00'); return out; });
  ok('edit, time untouched: the recorded moment stays (the time shown was an hour ahead)', edit[0] === '2026-12-10T23:00:07.000Z', edit);
  ok('edit, new time: it is read in the company zone', edit[1] === '2026-12-10T23:30:00.000Z', edit);
  ok('edit, late sync: saving again still repairs it', edit[2] === '2026-12-11T00:00:00.000Z', edit);
  ok('edit, a second edit without touching the time does not move the hours either', edit[3] === '2026-12-10T23:00:00.000Z' && edit[4] === '2026-12-10T23:00:07.000Z', edit);
  const src = await page.evaluate(() => [...document.scripts].map(s => s.textContent).join(''));
  ok('the zone name is sent by terminals only', /if\(!Sess\.get\(\)&&Object\.values\(TZ_FIXED\)/.test(src));
  ok('no manual punch is timed by the device alone any more', !/punched_at(_out)?=new Date\(`/.test(src));
  await ctx.close();
}
await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
