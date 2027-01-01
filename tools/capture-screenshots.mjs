// Regenerates every product screenshot used by the help centre and the landing page.
//
//   cd tools && npm install          (once)
//   node capture-screenshots.mjs     (writes ../assets/screenshots)
//
// Shots are declarative so the whole set can be regenerated after a UI change instead of
// being re-taken by hand. Everything runs against demo mode, which seeds a realistic
// Québec café — so the images show a busy shop rather than empty tables, and no real
// customer data can ever leak into a marketing asset.

import { chromium } from 'playwright';
import sharp from 'sharp';
import { ANNOTATE_SRC } from './annotate.mjs';
import { mkdirSync, existsSync, createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const OUT  = join(ROOT, 'assets', 'screenshots');
const LANGS = ['en', 'fr'];

// The demo café fills only the six days before "now", so what a shot shows depends on the day
// it is taken: on a bad day the payroll report covers one or two worked days, and on a public
// holiday the home page shows a café working on New Year's Day. Every shot is therefore taken
// at the same moment: an ordinary Tuesday afternoon, two days after a pay period closed, in
// the café's own time zone. Override with SHOT_NOW=2027-03-09T14:55:00-05:00 if ever needed.
const SHOT_NOW = new Date(process.env.SHOT_NOW || '2027-01-12T14:55:00-05:00');
const SHOT_ZONE = 'America/Toronto';

// The tool serves the site itself rather than depending on a separate terminal running
// http-server — one command, no port juggling, no half-finished runs when that process dies.
const MIME = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.png':'image/png',
               '.svg':'image/svg+xml', '.json':'application/json', '.ico':'image/x-icon' };

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
      const file = normalize(join(ROOT, rel));
      if (!file.startsWith(normalize(ROOT))) { res.writeHead(403).end(); return; }
      const info = await stat(file);
      if (!info.isFile()) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
                           'Cache-Control': 'no-store' });
      createReadStream(file).pipe(res);
    } catch { res.writeHead(404).end('not found'); }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const T = (en, fr) => ({ en, fr });

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Shot list ────────────────────────────────────────────────────────────────
// kind: 'help'    → annotated, viewport-sized, for the help centre
//       'landing' → clean, no callouts, for the sales page
const SHOTS = [
  // ---------- Help: the first-run path, in the order a new owner walks it ----------
  {
    id: '01-add-site', kind: 'help', page: 'sites',
    title: T('Step 1 — Create your first location', 'Étape 1 — Créez votre premier emplacement'),
    annotate: [
      { fn:'ring',  sel:'#page-sites button' },
      { fn:'arrow', sel:'#page-sites button', side:'auto',
        text: T('Click + Add Site to create\nyour first location', 'Cliquez sur + Ajouter un site pour\ncréer votre premier emplacement') },
    ],
  },
  {
    id: '02-site-form', kind: 'help', page: 'sites',
    before: async p => { await p.evaluate(() => openAddSiteModal()); await sleep(500); },
    title: T('Step 1 — Name it and save', 'Étape 1 — Nommez-le et enregistrez'),
    annotate: [
      { fn:'badge', sel:'#siteName', n:'1', corner:'left' },
      { fn:'ring',  sel:'#siteName' },
      { fn:'arrow', sel:'#siteName', side:'auto',
        text: T('Give it a name your team\nwill recognise', 'Donnez-lui un nom que votre\néquipe reconnaîtra') },
      { fn:'badge', sel:'#addSiteModal .modal-footer button:last-child', n:'2', corner:'tr' },
      { fn:'ring',  sel:'#addSiteModal .modal-footer button:last-child' },
    ],
  },
  {
    id: '03-add-employee', kind: 'help', page: 'admin',
    title: T('Step 2 — Add your people', 'Étape 2 — Ajoutez votre équipe'),
    annotate: [
      { fn:'ring',  sel:'#adminHeaderBtn' },
      { fn:'arrow', sel:'#adminHeaderBtn', side:'auto',
        text: T('Add each employee here', 'Ajoutez chaque employé ici') },
    ],
  },
  {
    id: '04-employee-form', kind: 'help', page: 'admin',
    before: async p => { await p.evaluate(() => openAddEmpModal()); await sleep(500); },
    title: T('Step 2 — Every employee needs a 4-digit PIN', 'Étape 2 — Chaque employé a besoin d\'un NIP à 4 chiffres'),
    annotate: [
      { fn:'badge', sel:'#empName', n:'1', corner:'left' },
      { fn:'ring',  sel:'#empName' },
      { fn:'badge', sel:'#empPin', n:'2', corner:'left' },
      { fn:'ring',  sel:'#empPin' },
      { fn:'arrow', sel:'#empPin', side:'auto',
        text: T('This is what they type\nto clock in — write it down', 'C\'est ce qu\'ils taperont pour\npointer — notez-le') },
    ],
  },
  {
    id: '05-find-pin', kind: 'help', page: 'admin',
    title: T('Forgot a PIN? Reveal it here', 'NIP oublié? Affichez-le ici'),
    annotate: [
      { fn:'ring',  sel:'[data-pincell] button' },
      { fn:'arrow', sel:'[data-pincell] button', side:'bottom',
        text: T('Click the eye to see an\nemployee\'s PIN', 'Cliquez sur l\'œil pour voir\nle NIP d\'un employé') },
    ],
  },
  {
    id: '06-kiosk-shortcut', kind: 'help', page: 'sites',
    title: T('Step 3 — Turn a tablet into your time clock', 'Étape 3 — Transformez une tablette en horodateur'),
    annotate: [
      { fn:'ring',  sel:'#page-sites button[onclick^="openKioskShortcut"]' },
      { fn:'arrow', sel:'#page-sites button[onclick^="openKioskShortcut"]', side:'auto',
        text: T('Open Kiosk Shortcut to set up\nthe tablet your staff will use', 'Ouvrez Raccourci kiosque pour\nconfigurer la tablette du personnel') },
    ],
  },
  {
    id: '07-kiosk-modal', kind: 'help', page: 'sites',
    before: async p => {
      await p.evaluate(() => { const s = C.sites[0]; openKioskShortcut(s.id); });
      await sleep(650);
    },
    title: T('Step 3 — Open this link on the tablet', 'Étape 3 — Ouvrez ce lien sur la tablette'),
    annotate: [
      { fn:'ring',  sel:'#kioskUrlDisplay' },
      { fn:'arrow', sel:'#kioskUrlDisplay', side:'right',
        text: T('Copy this link, or scan the QR\ncode with the tablet', 'Copiez ce lien, ou scannez le\ncode QR avec la tablette') },
    ],
  },
  {
    id: '08-punch-clock-in', kind: 'help', page: 'punch',
    context: ['.punch-card'],   // keep the clock + company header so the screen is recognisable
    title: T('Step 4 — How your staff clock in', 'Étape 4 — Comment votre personnel pointe'),
    annotate: [
      { fn:'badge', sel:'#empSelect', n:'1', corner:'left' },
      { fn:'ring',  sel:'#empSelect' },
      { fn:'badge', sel:'.punch-btn.btn-in', n:'2', corner:'left' },
      { fn:'ring',  sel:'.punch-btn.btn-in' },
    ],
  },
  {
    id: '09-pin-pad', kind: 'help', page: 'punch',
    before: async p => {
      await p.evaluate(() => {
        // Must pick someone who is currently clocked OUT, otherwise requestPunch() shows the
        // "already clocked in" warning instead of the PIN pad we're trying to photograph.
        const sel = document.getElementById('empSelect');
        const ids = Array.from(sel.options).map(o => o.value).filter(Boolean);
        const free = ids.find(id => getEmpStatus(id).status !== 'IN') || ids[0];
        sel.value = free;
        requestPunch('IN');
      });
      await sleep(550);
    },
    title: T('Step 4 — Enter the 4-digit PIN', 'Étape 4 — Entrez le NIP à 4 chiffres'),
    annotate: [
      { fn:'ring', sel:'.pin-pad', pad:10 },
      { fn:'arrow', sel:'.pin-pad', side:'auto',
        text: T('The PIN you set for this\nemployee — that\'s it, they\'re in', 'Le NIP défini pour cet employé —\nc\'est tout, le pointage est fait') },
    ],
  },
  {
    id: '10-reports', kind: 'help', page: 'reports',
    before: async p => { await p.evaluate(() => { try { generateReport(); } catch(e){} }); await sleep(900); },
    title: T('Payroll day — get your hours out', 'Jour de paie — sortez vos heures'),
    annotate: [
      { fn:'badge', sel:'#page-reports .filter-bar', n:'1', corner:'tl' },
      { fn:'arrow', sel:'#page-reports .filter-bar', side:'bottom',
        text: T('Pick the period, then Generate', 'Choisissez la période, puis Générer') },
      { fn:'badge', sel:'.export-btns', n:'2', corner:'tr' },
      { fn:'ring',  sel:'.export-btns' },
    ],
  },
  {
    id: '11-fix-a-punch', kind: 'help', page: 'activity',
    // Activity opens on "By shift". The Edit and Delete buttons the article names are in
    // "Every punch", so the picture shows that view and marks the switch as the first click.
    before: async p => { await p.evaluate(() => setActView('punch')); await sleep(500); },
    title: T('Someone forgot to clock out? Fix it here', 'Quelqu\'un a oublié de pointer? Corrigez-le ici'),
    annotate: [
      { fn:'badge', sel:'#actViewPunch', n:'1', corner:'tr' },
      { fn:'ring',  sel:'#actViewPunch' },
      { fn:'badge', sel:'#activityBody tr:first-child button', n:'2', corner:'tl' },
      { fn:'ring',  sel:'#activityBody tr:first-child button' },
      { fn:'arrow', sel:'#activityBody tr:first-child button', side:'auto',
        text: T('Edit any punch — every change\nis logged', 'Modifiez tout pointage — chaque\nchangement est journalisé') },
    ],
  },

  {
    id: '12-geofence', kind: 'help', page: 'sites',
    before: async p => {
      await p.evaluate(() => editSite(C.sites[0].id));
      await sleep(600);
      // The geofence block is collapsed by default; expand it so the radius control shows.
      await p.evaluate(() => {
        const sec = document.getElementById('geoExpandedSection');
        if (sec && getComputedStyle(sec).display === 'none') toggleGeoSection();
      });
      await sleep(500);
    },
    title: T("Optional — only accept punches near the site", "Optionnel — n'accepter les pointages qu'à proximité du site"),
    annotate: [
      { fn:'ring',  sel:'#geoRadiusSlider' },
      { fn:'arrow', sel:'#geoRadiusSlider', side:'auto',
        text: T("Set how close someone must be\nbefore a punch is accepted", "Choisissez la distance maximale\npour qu'un pointage soit accepté") },
    ],
  },
  {
    id: '13-export-report', kind: 'help', page: 'reports',
    before: async p => { await p.evaluate(() => { try { generateReport(); } catch (e) {} }); await sleep(900); },
    title: T("Export it for payroll", "Exportez-le pour la paie"),
    annotate: [
      { fn:'ring',  sel:'.btn-export' },
      { fn:'arrow', sel:'.btn-export', side:'auto',
        text: T("Excel, CSV or PDF — the same\nhours you see on screen", "Excel, CSV ou PDF — les mêmes\nheures qu'à l'écran") },
    ],
  },
  {
    id: '14-reset-device', kind: 'help', page: 'punch', viewport: { width:1440, height:1250 },
    before: async p => {
      // This escape only appears on a device bound as a kiosk — which is exactly the person
      // who needs the picture.
      await p.evaluate(() => {
        const f = document.getElementById('kioskResetFooter');
        if (f) f.style.display = '';
        // The live "currently clocked in" panel pushes the footer off the frame. It is demo
        // detail, not part of what this picture is explaining.
        const ci = document.querySelector('.ci-panel, .ci-header') &&
                   (document.querySelector('.ci-panel') || document.querySelector('.ci-header').parentElement);
        if (ci) ci.style.display = 'none';
      });
      await sleep(350);
    },
    title: T("This device isn't meant to be a kiosk?", "Cet appareil ne devrait pas être un kiosque?"),
    // Without context the crop collapses onto the footer itself and produces an unrecognisable
    // strip — the reader needs to see it is the bottom of the punch card.
    context: ['.punch-card'],
    annotate: [
      { fn:'ring',  sel:'#kioskResetFooter' },
      { fn:'arrow', sel:'#kioskResetFooter', side:'auto',
        text: T("Sign in as admin, or reset the\ndevice back to a normal browser", "Connectez-vous comme admin, ou\nremettez l'appareil à la normale") },
    ],
  },
  {
    id: '15-time-off', kind: 'help', page: 'timeoff',
    before: async p => { await p.evaluate(() => openTimeOffModal()); await sleep(600); },
    title: T("Record vacation, sick days and unpaid leave", "Enregistrez vacances, congés maladie et congés sans solde"),
    annotate: [
      { fn:'ring',  sel:'#toKind' },
      { fn:'arrow', sel:'#toKind', side:'auto',
        text: T("Paid leave feeds the hours on\nyour payroll report", "Les congés payés alimentent les\nheures de votre rapport de paie") },
    ],
  },
  {
    id: '16-phone-clock-in', kind: 'help', page: 'admin',
    before: async p => { await p.evaluate(() => openPhoneSetup()); await sleep(900); await p.evaluate(() => { document.getElementById('ph-cb-demo-e2').click(); }); await sleep(200); },
    title: T('Let your team clock in from their phone', 'Laissez votre équipe pointer avec son téléphone'),
    annotate: [
      { fn:'ring',  sel:'#phSendBtn' },
      { fn:'arrow', sel:'#phSendBtn', side:'right',
        text: T('Tick the people, then press here\nto send their phone links', 'Cochez les personnes, puis touchez ici\npour envoyer les liens') },
    ],
  },
  // ---------- Landing: clean product shots ----------
  { id:'hero-dashboard', kind:'landing', page:'dashboard' },
  { id:'product-punch',  kind:'landing', page:'punch' },
  {
    id:'product-reports', kind:'landing', page:'reports',
    before: async p => { await p.evaluate(() => { try { generateReport(); } catch(e){} }); await sleep(900); },
  },
  { id:'product-schedule', kind:'landing', page:'schedule' },
  // Shown on a topic page under "every punch, with Edit and Delete for a manager": that is the
  // "Every punch" view. (The home page's picture, further down, is the "By shift" view.)
  {
    id:'product-activity', kind:'landing', page:'activity',
    before: async p => { await p.evaluate(() => setActView('punch')); await sleep(500); },
  },
  { id:'product-punch-mobile', kind:'landing', page:'punch', viewport:{ width:414, height:860 } },
  { id:'product-dashboard-dark', kind:'landing', page:'dashboard', theme:'dark' },
  // The home page's "See who is in" block: the Activity screen as it is today (by shift), light and dark.
  { id:'home-activity', kind:'landing', page:'activity', viewport:{ width:1440, height:960 } },
  { id:'home-activity-dark', kind:'landing', page:'activity', theme:'dark', viewport:{ width:1440, height:960 } },
];

// ── Runner ───────────────────────────────────────────────────────────────────
async function newPage(browser, { width, height, theme, lang, url }) {
  const page = await browser.newPage({ viewport:{ width, height }, deviceScaleFactor:2, timezoneId: SHOT_ZONE });
  // The clock starts at SHOT_NOW and then runs normally. A clock that stands still would leave
  // the map blank: its tiles fade in by comparing two readings of the time.
  await page.clock.install({ time: SHOT_NOW });
  page.on('pageerror', e => console.warn('   page error:', e.message));
  await page.goto(url, { waitUntil:'domcontentloaded' });
  await page.evaluate(t => {
    try { localStorage.setItem('pc_theme', t); } catch(e) {}
    try { localStorage.setItem('pc_nav', 'top'); } catch(e) {}
    try { localStorage.setItem('pc_tour_v1', '1'); } catch(e) {}   // don't let the tour cover shots
  }, theme);
  await page.reload({ waitUntil:'networkidle' });
  await page.evaluate(l => { try { setLang(l); } catch(e) {} }, lang);
  await page.evaluate(() => startDemo());
  await page.waitForTimeout(900);
  await page.evaluate(() => {
    // The demo banner, its toast and the guided coach are all true in the app but noise in a
    // product shot — and the coach in particular would put "STEP 1 OF 4" over the marketing
    // hero, advertising the demo walkthrough rather than the product.
    const b = document.getElementById('demoBanner'); if (b) b.remove();
    // The page reserves room for the banner above its top bar and sidebar: release it.
    if (typeof _syncDemoBannerH === 'function') _syncDemoBannerH();
    const dc = document.getElementById('demoCoach'); if (dc) dc.remove();
    try { sessionStorage.setItem('pc_demo_coach', 'off'); } catch (e) {}
    const style = document.createElement('style');
    style.textContent = '#pcToast{display:none !important}';
    document.head.appendChild(style);
  });
  await page.addScriptTag({ content: ANNOTATE_SRC });
  return page;
}

async function run() {
  if (!existsSync(OUT)) mkdirSync(OUT, { recursive:true });

  const server = await startServer();
  const URL = `http://127.0.0.1:${server.address().port}/index.html`;
  const browser = await chromium.launch();
  let n = 0;

  // `node capture-screenshots.mjs 09 kiosk` re-shoots only the ids matching those substrings.
  const only = process.argv.slice(2);
  const todo = only.length ? SHOTS.filter(s => only.some(o => s.id.includes(o))) : SHOTS;

  for (const shot of todo) {
    for (const lang of LANGS) {
      const vp = shot.viewport || { width:1440, height:900 };
      const page = await newPage(browser, { ...vp, theme: shot.theme || 'light', lang, url: URL });
      try {
        await page.evaluate(p => navigate(p), shot.page);
        await page.waitForTimeout(700);
        // The clock-in page asks for a work site first when the company has more than one (the demo café has
        // two). Pick the first, or every clock-in shot is a photo of the site picker.
        if (shot.page === 'punch') {
          await page.evaluate(() => {
            const ps = document.getElementById('pickerSite');
            if (ps && !ps.classList.contains('hidden')) { const s = C.sites[0]; onSitePicked(s.company_id, s.id); }
          });
          await page.waitForTimeout(700);
        }
        if (shot.before) await shot.before(page);

        if (shot.kind === 'help') {
          // The step title is deliberately NOT burned into the image — it lives in the help
          // article markup, where it stays editable and translatable without re-capturing,
          // and where it can't collide with the UI underneath.
          await page.evaluate(({ steps }) => {
            window.__ann.clear();
            for (const s of steps) {
              if (s.fn === 'ring')  window.__ann.ring(s.sel, s.pad);
              if (s.fn === 'badge') window.__ann.badge(s.sel, s.n, s.corner);
              if (s.fn === 'arrow') window.__ann.arrow(s.sel, { side:s.side, text:s.text, len:s.len });
            }
          }, {
            steps: (shot.annotate || []).map(a => ({ ...a, text: a.text ? a.text[lang] : undefined })),
          });
          await page.waitForTimeout(220);
        }

        // Crop help shots to the region that actually carries the instruction, keeping full
        // width so the set stays visually consistent. Landing shots stay full-frame.
        let clip;
        if (shot.kind === 'help') {
          // `context` widens the crop to include surrounding chrome the reader needs in order
          // to recognise which screen they're on — without it, a tightly-annotated control can
          // end up cropped down to an unrecognisable strip.
          const targets = [...(shot.annotate || []).map(a => a.sel), ...(shot.context || [])];
          const b = await page.evaluate(t => window.__ann.bounds(t), targets);
          if (b) {
            const padTop = 26, padBottom = 42, minH = 420;
            const y = Math.max(0, Math.floor(b.top - padTop));
            let h = Math.ceil(b.bottom - y + padBottom);
            h = Math.max(h, minH);
            const pageH = await page.evaluate(() => Math.max(document.body.scrollHeight, window.innerHeight));
            clip = { x:0, y, width:vp.width, height:Math.min(h, pageH - y) };
          }
        }

        // Captured at 2x for crisp text, then published as WebP — these are flat-colour UI
        // shots, so WebP holds up losslessly-looking at a fraction of the PNG weight, which
        // matters because several of them land on the landing page.
        // The admin screens are set in Inter and Archivo, which the browser only fetches once a
        // screen asks for them. Wait for them, or a shot can be taken in the fallback font.
        await page.evaluate(async () => {
          try {
            await Promise.all(['400 14px Inter', '600 14px Inter', '700 14px Inter', '700 24px Archivo']
              .map(f => document.fonts.load(f)));
            await document.fonts.ready;
          } catch (e) {}
        });
        const raw = await page.screenshot({ ...(clip ? { clip } : {}) });
        const file = join(OUT, `${shot.id}-${lang}.webp`);
        await sharp(raw).webp({ quality: 82 }).toFile(file);
        console.log(`  ✓ ${shot.id}-${lang}.webp`);
        n++;
      } catch (e) {
        console.error(`  ✗ ${shot.id}-${lang}: ${e.message}`);
      } finally {
        await page.close();
      }
    }
  }

  await browser.close();
  server.close();
  console.log(`\n${n} screenshots → assets/screenshots/`);
}

run();
