// "Turn features on or off": the list in Help, its "Show me" buttons and the "How it works" link beside each switch.
// Demo mode (sample data), everything outside the local server is blocked.
//   node switches-test.mjs [--shots <folder>]   also writes pictures of what a customer sees
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.svg': 'image/svg+xml', '.json': 'application/json' };
const server = await new Promise(r => {
  const s = createServer(async (req, res) => {
    try {
      const f = normalize(join(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html'));
      if (!f.startsWith(normalize(ROOT)) || !(await stat(f)).isFile()) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': MIME[extname(f)] || 'application/octet-stream' }); createReadStream(f).pipe(res);
    } catch { res.writeHead(404).end(); }
  });
  s.listen(0, '127.0.0.1', () => r(s));
});
const BASE = `http://127.0.0.1:${server.address().port}/`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const browser = await chromium.launch();
async function demo(width, height, lang) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.route(u => !u.href.startsWith(BASE) && !/fonts\.(googleapis|gstatic)\.com/.test(u.href) && !u.href.startsWith('data:'), r => r.abort());
  const p = await ctx.newPage(); p.errs = []; p.on('pageerror', e => { if (!/ServiceWorker/.test(e.message)) p.errs.push(e.message); });
  await p.goto(BASE + 'index.html', { waitUntil: 'load' });
  await p.evaluate(l => { localStorage.setItem('pc_tour_v1', '1'); sessionStorage.setItem('pc_demo_coach', 'off'); setLang(l); startDemo(); }, lang);
  await sleep(600);
  await p.evaluate(() => { document.getElementById('demoBanner')?.remove(); _syncDemoBannerH(); document.getElementById('demoCoach')?.remove(); window.__upd = []; DB.update = async (t, f, b) => { window.__upd.push(t); return []; }; });
  return p;
}
const shot = async (p, n) => { if (SHOTS) { await sleep(700); await p.screenshot({ path: join(SHOTS, n + '.png') }); } };

for (const [w, h, lang] of [[1280, 800, 'en'], [390, 844, 'fr']]) {
  const tag = `${lang} ${w}px`;
  console.log(`\n── ${tag} ─────────────`);
  const p = await demo(w, h, lang);
  await p.evaluate(() => navigate('settings')); await sleep(400);
  await p.click('#setSwitchesLink'); await sleep(300);
  const list = await p.evaluate(() => ({
    open: document.getElementById('helpModal').classList.contains('open') && document.getElementById('helpArt-switches').classList.contains('open'),
    rows: document.querySelectorAll('#helpArt-switches .sw-row').length, defs: FEATURE_SWITCHES.length,
    raw: [...document.querySelectorAll('#helpArt-switches .sw-row')].filter(r => /\b(help|modal|land)\.\w/.test(r.innerText) || /\{n\}/.test(r.innerText)).map(r => r.dataset.switch),
    avail: document.querySelector('[data-switch="availability"] .sw-state').classList.contains('on'),
    wide: document.getElementById('helpBody').scrollWidth - document.getElementById('helpBody').clientWidth,
  }));
  ok(`${tag}: the link on Settings opens the list`, list.open);
  ok(`${tag}: every switch is listed, with real words`, list.rows === list.defs && !list.raw.length, list.rows + ' rows ' + list.raw.join());
  ok(`${tag}: employee availability shows as off`, list.avail === false);
  ok(`${tag}: nothing is cut off sideways`, list.wide <= 1, String(list.wide));
  await p.evaluate(() => document.getElementById('helpArt-switches').scrollIntoView()); await shot(p, `list-${lang}`);

  for (const id of await p.evaluate(() => FEATURE_SWITCHES.map(x => x.id))) {
    await p.evaluate(() => openHelpArticle('switches'));
    await p.click(`#helpArt-switches [data-show-me="${id}"]`); await sleep(900);
    const r = await p.evaluate(id => {
      const e = document.querySelector('.show-me'), tip = document.querySelector('.show-me-tip'), x = FEATURE_SWITCHES.find(f => f.id === id);
      if (!e || !tip) return { none: true };
      const b = e.getBoundingClientRect();
      return { page: currentPage === (x.sec ? 'settings' : x.page), seen: b.width > 0 && b.top >= 0 && b.bottom <= innerHeight + 2, one: document.querySelectorAll('.show-me').length === 1,
        right: !!(document.querySelector(x.el) === e || e.contains(document.querySelector(x.el)) || e.matches(x.el) || (x.alt && e.matches(x.alt))), tipH: Math.round(tip.getBoundingClientRect().height), edit: !!x.sec || /^edit(Site|Employee)\(/.test(e.getAttribute('onclick')) && (e.title || e.textContent).trim() === t('common.edit'), closed: !document.getElementById('helpModal').classList.contains('open'), tip: tip.textContent };
    }, id);
    ok(`${tag}: "Show me" ${id} rings the right control, in view`, r.page && r.seen && r.one && r.right && r.closed && r.edit && r.tipH < 80, JSON.stringify(r));
    if (['availability', 'geofence', 'fixedpay', 'arrivals'].includes(id)) await shot(p, `show-${id}-${lang}`);
  }
  ok(`${tag}: showing changed nothing`, (await p.evaluate(() => window.__upd.length)) === 0 && !(await p.evaluate(() => document.getElementById('empAvailToggle').checked)));
  await p.keyboard.press('Escape');
  ok(`${tag}: Escape clears the ring`, (await p.evaluate(() => document.querySelectorAll('.show-me,.show-me-tip').length)) === 0);

  // "How it works" sits inside a row that flips its switch when pressed: it must open the article and flip nothing.
  for (const id of await p.evaluate(() => FEATURE_SWITCHES.filter(x => x.sec && x.art && x.id !== 'arrivals').map(x => x.id))) {
    const r = await p.evaluate(async id => {
      const x = FEATURE_SWITCHES.find(f => f.id === id); closeModal('helpModal');
      const fs = JSON.stringify([...document.querySelectorAll('#companyFormBody input,#companyFormBody select')].map(i => i.type === 'checkbox' ? i.checked : i.value));
      settingsGoSec(x.sec);
      const el = document.querySelector(x.el), b = [...document.querySelectorAll('#companyFormBody .how-link')].find(l => el.contains(l) || l.nextElementSibling?.contains(el));
      if (!b) return { none: true };
      b.click(); await new Promise(r => setTimeout(r, 60));
      return { open: document.getElementById('helpArt-' + x.art).classList.contains('open'), same: fs === JSON.stringify([...document.querySelectorAll('#companyFormBody input,#companyFormBody select')].map(i => i.type === 'checkbox' ? i.checked : i.value)) };
    }, id);
    ok(`${tag}: "How it works" beside ${id} opens its article and flips nothing`, r.open && r.same, JSON.stringify(r));
  }
  await p.evaluate(() => { closeModal('helpModal'); settingsGoSec('mgr'); }); await shot(p, `settings-${lang}`);

  const fr = lang === 'fr';
  for (const [q, want] of fr ? [['disponibilités', 'availability'], ['désactiver une fonction', 'switches']] : [['availability', 'availability'], ['turn off', 'switches'], ['disable', 'switches']]) {
    const ids = await p.evaluate(q => { showHelpModal('settings'); const i = document.getElementById('helpSearch'); i.value = q; i.dispatchEvent(new Event('input', { bubbles: true })); return [...document.querySelectorAll('#helpBody [data-help-art]')].slice(0, 3).map(b => b.dataset.helpArt); }, q);
    ok(`${tag}: searching "${q}" finds it in the first three`, ids.includes(want), ids.join());
  }
  // A manager may read the list but has no button; nobody else can be pointed at owner settings either.
  const m = await p.evaluate(() => { const o = isManager; window.isManager = () => true; const h = _switchList(); const b = _showMeBtn('availability'); window.isManager = o; return { btn: /data-show-me/.test(h) || !!b, note: h.includes(t('help.sw.mgrNote')) }; });
  ok(`${tag}: a manager sees no "Show me" button, and why`, !m.btn && m.note);
  ok(`${tag}: no page errors`, !p.errs.length, p.errs.join(' | '));
  await p.context().close();
}
{
  const p = await demo(1280, 800, 'en');
  const miss = (await p.evaluate(() => HELP_ARTICLES.filter(a => a.vid).map(a => a.vid))).flatMap(v => ['en', 'fr'].flatMap(l => ['mp4', 'jpg'].map(x => `assets/videos/howto/${v}-${l}.${x}`))).filter(f => !existsSync(join(ROOT, f)));
  ok('every video named in Help exists in both languages', !miss.length, miss.join(', '));
  await p.evaluate(() => openHelpArticle('availability')); await sleep(500);
  ok('opening an article adds its video without downloading the film', await p.evaluate(() => { const v = document.querySelector('#helpArt-availability video'); return !!v && v.preload === 'none' && document.querySelectorAll('#helpBody video').length === 1; }));
  await shot(p, 'article-en');
  await p.context().close();
}
{
  // Saving a site from the Sites page must refresh its card (it kept "No geofence" until you left the page, found 2026-12-15).
  const p = await demo(1280, 800, 'en');
  await p.evaluate(() => navigate('sites')); await sleep(900);
  const r = await p.evaluate(async () => {
    const id = C.sites[0].id, orig = window._demoFetch; let saved = {};
    DB.update = async (t, f, b) => { if (t === 'sites') saved = b; return [b]; };
    window._demoFetch = async (m, t, o) => { const x = await orig(m, t, o); return t === 'sites' && Array.isArray(x) ? x.map(y => y.id === id ? { ...y, ...saved } : y) : x; };
    editSite(id); document.getElementById('siteName').value = 'Renamed site';
    document.getElementById('siteGeoLat').value = '45.5'; document.getElementById('siteGeoLng').value = '-73.5'; document.getElementById('geoRadiusSlider').value = '150';
    await saveSite(); await new Promise(r => setTimeout(r, 600));
    return document.getElementById('sitesGrid').textContent.replace(/\s+/g, ' ').trim();
  });
  ok('saving a site refreshes its card on the Sites page', r.includes('Renamed site') && /Renamed site 150 ?m/.test(r), r.slice(0, 120));
  await p.context().close();
}
await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
