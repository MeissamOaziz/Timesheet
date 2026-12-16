// The phone apps (in the stores since 2026-12-15): home page strip and section, dashboard card, "Get the apps" window,
// pricing cards. The plan rule is a promise to customers and is pinned here in both languages (owner, 2026-12-15):
// every PAID plan, from Starter; never Free, not even during the 14-day preview.
// The network is stubbed: nothing real is contacted.
//   node tools/appsbanner-test.mjs [folder-for-screenshots]
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.argv[2] || null;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json', '.ico': 'image/x-icon' };
const server = await new Promise((r) => {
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
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${!c && x !== '' ? '  -> ' + String(x).slice(0, 400) : ''}`); };
const json = (route, data, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(data) });
const browser = await chromium.launch();

// One page with every server call stubbed. `st.reply(action, body)` decides what secure-db answers.
async function open(query = '', { viewport = { width: 1280, height: 900 } } = {}) {
  const ctx = await browser.newContext({ viewport });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => { });
  const page = await ctx.newPage();
  const st = { calls: [], errs: [], reply: () => null };
  page.on('pageerror', (e) => st.errs.push(e.message));
  await page.route('**/functions/v1/**', async (route) => {
    if (!route.request().url().endsWith('/secure-db')) return json(route, {});
    const b = JSON.parse(route.request().postData() || '{}'); st.calls.push(b);
    const r = b.action ? st.reply(b.action, b.body || {}) : null;
    if (r && r.__status) return json(route, r.body, r.__status);
    return json(route, r ?? (b.action ? { ok: true } : []));
  });
  await page.route('**/rest/v1/**', (route) => json(route, {}));
  await page.route('**/*.supabase.co/storage/**', (r) => r.fulfill({ status: 404, body: '' }));
  await page.goto(`${BASE}/index.html${query}`, { waitUntil: 'networkidle' });
  return { page, st, ctx };
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, name + '.png') }); };
const OWNER = { id: 'a1', name: 'Olivia Owner', email: 'o@x.ca', role: 'admin', plan: 'free', token: 'tok-admin' };
const MGR = { id: 'a2', name: 'Mia', email: 'm@x.ca', role: 'manager', plan: 'free', parent_admin_id: 'a1', token: 'tok-mgr' };
const signIn = (page, sess) => page.evaluate((s) => { Sess.set(s, false); C.companies = [{ id: 'c1', name: 'Acme', admin_id: 'a1' }]; hideLanding(); updateNav(); navigate('dashboard'); renderReferralBanners(); }, sess);
const visible = (page, id) => page.evaluate((id) => { const e = document.getElementById(id); return !!e && e.style.display !== 'none' && e.offsetParent !== null; }, id);
const text = (page, id) => page.evaluate((id) => document.getElementById(id).innerText.replace(/\s+/g, ' ').trim(), id);
for (const lang of ['en', 'fr']) {
  console.log(`\n── home page, ${lang} ──`);
  const { page, st, ctx } = await open('', { viewport: { width: 375, height: 800 } });
  await page.evaluate((l) => { setLang(l); showLanding(); }, lang);
  const txt = await text(page, 'landingApps');
  ok(`${lang}: the section says which plans include the apps`, lang === 'fr' ? /incluses avec tous les forfaits payants, à partir de Débutant/.test(txt) && /pas avec le forfait Gratuit/.test(txt) : /included with every paid plan, from Starter/.test(txt) && /not with Free/.test(txt), txt);
  ok(`${lang}: no price and no "coming soon" in it`, !/\$|coming soon|à venir|bientôt/i.test(txt), txt);
  ok(`${lang}: the strip is there, and its cross hides it`, await page.evaluate(() => { const e = document.getElementById('appsStrip'); const a = !e.hidden; e.querySelector('button').click(); return a && e.hidden; }));
  ok(`${lang}: every picture loads`, await page.evaluate(async () => { const im = [...document.querySelectorAll('#landingApps img')]; for (const i of im) { i.loading = 'eager'; if (!i.complete) await new Promise((r) => { i.onload = i.onerror = r; }); } return im.length === 8 && im.every((i) => i.naturalWidth > 0); }));
  ok(`${lang}: no sideways scroll on a phone`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  ok(`${lang}: no page errors`, st.errs.length === 0, st.errs.join(' / '));
  await ctx.close();
}

console.log('\n── dashboard and "Get the apps" ──');
const recent = new Date(Date.now() - 3 * 864e5).toISOString();
for (const [who, sess, downloads, plansBtn] of [
  ['an owner on Free', OWNER, false, true], ['an owner on Free inside the 14-day preview', { ...OWNER, preview: true }, false, true],
  ['a site manager on Free', MGR, false, false], ['an owner on Starter', { ...OWNER, plan: 'starter' }, true, false], ['an owner on Growth', { ...OWNER, plan: 'growth' }, true, false],
]) {
  const { page, st, ctx } = await open();
  await signIn(page, sess);
  if (sess.preview) await page.evaluate((d) => { C.acctCreatedAt = d; }, recent);
  ok(`${who} sees the card`, await visible(page, 'appsDashBanner'));
  ok(`${who}: the card ${downloads ? 'talks about sharing' : 'says it needs a paid plan'}`, (downloads ? /share the employee app/ : /Included with every paid plan/).test(await text(page, 'appsDashBanner')), await text(page, 'appsDashBanner'));
  await page.evaluate(() => openGetApps());
  ok(`${who} ${downloads ? 'gets' : 'does not get'} the QR codes and links`, (await visible(page, 'gaGrid')) === downloads && (await visible(page, 'gaFree')) === !downloads);
  ok(`${who}: "See the plans" ${plansBtn ? 'shown' : 'not shown'}`, (await visible(page, 'gaPlansBtn')) === plansBtn);
  await page.evaluate(() => { closeModal('getAppsModal'); appsBannerHide('dash'); });
  ok(`${who} can hide the card`, !(await visible(page, 'appsDashBanner')));
  ok('no page errors', st.errs.length === 0, st.errs.join(' / '));
  await ctx.close();
}
{
  const { page, st, ctx } = await open();
  await page.evaluate(() => startDemo());
  await page.waitForTimeout(400);
  await page.evaluate(() => { navigate('dashboard'); renderReferralBanners(); });
  ok('demo mode does not show it', !(await visible(page, 'appsDashBanner')));
  ok('no page errors', st.errs.length === 0, st.errs.join(' / '));
  await ctx.close();
}

console.log('\n── pricing cards ──');
for (const lang of ['en', 'fr']) {
  const { page, st, ctx } = await open();
  await page.evaluate((l) => { setLang(l); showLanding(); }, lang);
  const cards = await page.evaluate(() => [...document.querySelectorAll('.price-card')].map((c) => ({
    name: c.querySelector('.price-name').getAttribute('data-i18n'), lines: [...c.querySelectorAll('.price-features li')].map((li) => li.innerText.trim()) })));
  const line = lang === 'fr' ? 'Applications iPhone et Android, pour vous et votre équipe' : 'iPhone and Android apps, for you and your team';
  const has = (n) => { const c = cards.find((c) => c.name === n); return !!c && c.lines.includes(line); };
  const mentions = (n) => { const c = cards.find((c) => c.name === n); return !c || c.lines.some((l) => /iPhone|Android|\bapps?\b|application/i.test(l)); };
  ok(`${lang}: the four plan cards are there`, ['plan.free', 'plan.starter', 'plan.growth', 'plan.business'].every((n) => cards.some((c) => c.name === n)), cards.map((c) => c.name).join(' '));
  ok(`${lang}: Starter lists the apps (Growth and Business include all of Starter)`, has('plan.starter'));
  ok(`${lang}: Free does not mention them`, !mentions('plan.free'));
  ok(`${lang}: no page errors`, st.errs.length === 0, st.errs.join(' / '));
  await ctx.close();
}

console.log('\n── no date anywhere ──');
{
  const { page, ctx } = await open();
  const dated = await page.evaluate(() => ['en', 'fr'].flatMap((l) => Object.entries(TRANSLATIONS[l])
    .filter(([k, v]) => /^(apps\.|land\.apps|land\.f\.apps|faq\.[qa]32)/.test(k) && /20\d\d|January|janvier|winter|hiver/i.test(v)).map(([k]) => l + ':' + k)));
  ok('no string about the apps carries a year, a month or a season', dated.length === 0, dated.join(', '));
  await ctx.close();
}

console.log('\n── translations ──');
{
  const { page, ctx } = await open();
  const r = await page.evaluate(() => ({ en: TRANSLATIONS.en['apps.banner'], fr: TRANSLATIONS.fr['apps.banner'], de: TRANSLATIONS.en['apps.dismiss'], df: TRANSLATIONS.fr['apps.dismiss'] }));
  ok('both languages have both strings, and French is not a copy of English', !!r.en && !!r.fr && !!r.de && !!r.df && r.en !== r.fr);
  await ctx.close();
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
