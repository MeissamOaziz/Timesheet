// Admin page: a missed-punch request sent after a refused punch shows the server's evidence (time, distance, radius,
// GPS accuracy) under the reason, and the punch an approval created shows the AFTER REFUSAL badge in Activity.
//   cd tools && node admin-refused-request-test.mjs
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
const page = await browser.newPage(); const errs = []; page.on('pageerror', e => errs.push(e.message));
await page.route('**/rest/v1/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
await page.route('**/functions/v1/**', r => r.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => typeof refusedEvidence === 'function' && typeof reviewBadges === 'function', null, { timeout: 15000 });

const req = { origin: 'geofence_refused', type: 'OUT', refused_at: '2026-12-11T22:42:00Z', refused_distance_m: 37812.4, refused_radius_m: 150, refused_accuracy_m: 25 };
const ev = await page.evaluate(r => { _appLang = 'en'; return refusedEvidence(r); }, req);
ok('evidence line: refused clock-out, km, radius, accuracy', /Sent after a refused clock-out at \d{2}:\d{2}: 37\.8 km from the site \(radius 150 m, GPS ±25 m\)/.test(ev), ev);
const evFr = await page.evaluate(r => { _appLang = 'fr'; const s = refusedEvidence(r); _appLang = 'en'; return s; }, { ...req, type: 'IN' });
ok('French evidence line for a clock-in', /Envoyée après une arrivée refusée à \d{2}:\d{2} : à 37\.8 km du site/.test(evFr), evFr);
ok('a plain request shows nothing extra', (await page.evaluate(() => refusedEvidence({ origin: null, type: 'OUT' }))) === '');
const hostile = await page.evaluate(() => refusedEvidence({ origin: 'geofence_refused', type: 'OUT', refused_at: '<b>x</b>', refused_distance_m: '<img src=x onerror=alert(1)>', refused_radius_m: '"><script>', refused_accuracy_m: null }));
ok('hostile values cannot inject markup', !/<img|<script|<b>/i.test(hostile) && /\? from the site \(radius \?, GPS ±\?\)/.test(hostile), hostile);

const badge = await page.evaluate(() => reviewBadges({ review_flags: ['from_refused_punch:37812'] }));
ok('approved punch: AFTER REFUSAL badge with the distance in its tip', /AFTER REFUSAL/.test(badge) && /Distance at the refused attempt: 37\.8 km\./.test(badge), badge);
const badgeOdd = await page.evaluate(() => reviewBadges({ review_flags: ['from_refused_punch:<img src=x>'] }));
ok('a malformed flag still escapes and shows no distance', /AFTER REFUSAL/.test(badgeOdd) && !/<img/i.test(badgeOdd), badgeOdd);
ok('other flags unchanged', /OUTSIDE SITE/.test(await page.evaluate(() => reviewBadges({ review_flags: ['outside_geofence'] }))));
ok('no page errors', errs.length === 0, errs.join(' | '));

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
