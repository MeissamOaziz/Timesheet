// Writes /404.html: the page the site shows for an address that does not exist.
// Same header, footer and style as the topic pages (tools/seo-pages/chrome.mjs). One file serves every wrong
// address, so it says it in English and in French, carries no script, and every link in it is a full address.
// Run: node tools/build-404.mjs   (after a change to the header or footer in chrome.mjs, run it again)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHROME_HEAD, chromeHeader, chromeFooter } from './seo-pages/chrome.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://www.punchclock.ca';
const DATE = '2027-01-02';

const css = fs.readFileSync(path.join(ROOT, 'en/time-clock-for-restaurants/index.html'), 'utf8').match(/<style>[\s\S]*?<\/style>/)[0]
  .replace('</style>', '.nf-links{padding-left:20px;margin:10px 0 0}.nf-links li{margin:4px 0}\n.nf-fr{margin-top:44px;padding-top:28px;border-top:1px solid var(--line)}\n</style>');

const L = {
  en: { h: 'We can’t find that page', lead: 'The address may be mistyped, or the page may have moved. Most people are looking for one of these:',
    links: [[`${SITE}/`, 'Home'], [`${SITE}/en/pricing/`, 'Pricing'], [`${SITE}/en/guide/`, 'How-to guide (videos)'], [`${SITE}/?login=1`, 'Log in'], [`${SITE}/employee.html`, 'Employee portal']],
    home: 'Go to the home page', demo: 'Try the live demo', demoUrl: `${SITE}/?demo=1`, help: 'Still stuck? Write to' },
  fr: { h: 'Cette page est introuvable', lead: 'L’adresse contient peut-être une erreur, ou la page a été déplacée. La plupart des gens cherchent l’une de celles-ci :',
    links: [[`${SITE}/fr/`, 'Accueil'], [`${SITE}/fr/tarifs/`, 'Tarifs'], [`${SITE}/fr/guide/`, 'Guide pratique (vidéos)'], [`${SITE}/?login=1&amp;lang=fr`, 'Connexion'], [`${SITE}/employee.html`, 'Portail employé']],
    home: 'Aller à l’accueil', demo: 'Essayer la démo', demoUrl: `${SITE}/?demo=1&amp;lang=fr`, help: 'Toujours bloqué? Écrivez à' },
};

// The French pricing page has its own address: read it from the site instead of guessing.
const frPricing = fs.readdirSync(path.join(ROOT, 'fr')).find((d) => /tarif/.test(d));
if (!frPricing) throw new Error('French pricing page not found under /fr/');
L.fr.links[1][0] = `${SITE}/fr/${frPricing}/`;
for (const t of Object.values(L)) for (const [href] of t.links) {
  const rel = href.replace(SITE, '').replace(/\?.*$/, '');
  const file = rel.endsWith('/') ? path.join(ROOT, rel, 'index.html') : path.join(ROOT, rel);
  if (!fs.existsSync(file)) throw new Error('404 page links to a page that does not exist: ' + href);
}

const block = (lc, tag) => {
  const t = L[lc];
  return `  <${tag}>${t.h}</${tag}>
  <p class="lead">${t.lead}</p>
  <ul class="nf-links">${t.links.map(([href, label]) => `<li><a href="${href}">${label}</a></li>`).join('')}</ul>
  <div class="cta"><a class="btn primary" href="${t.links[0][0]}">${t.home}</a><a class="btn ghost" href="${t.demoUrl}">${t.demo}</a></div>
  <p>${t.help} <a href="mailto:support@punchclock.ca">support@punchclock.ca</a></p>`;
};

const html = `<!DOCTYPE html>
<html lang="en-CA">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found | PunchClock Crew</title>
<meta name="robots" content="noindex">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="icon" href="/favicon.ico" sizes="any">
${CHROME_HEAD}
${css}
</head>
<body>
${chromeHeader('en', `${SITE}/fr/`)}
<main>
${block('en', 'h1')}
  <div class="nf-fr" lang="fr-CA">
${block('fr', 'h2')}
  </div>
</main>
${chromeFooter('en', `${SITE}/fr/`, '', DATE)}
</body>
</html>
`;
fs.writeFileSync(path.join(ROOT, '404.html'), html);
console.log('wrote 404.html', html.length);
