// The header and footer shared by the static pages (topic pages, /fr/ and the how-to guide), in the look of the
// home page: navy bar, the logo with the name, one amber button, navy footer with the same four columns.
// These pages carry no script: the phone menu is a <details> element.
// Used by tools/seo-pages/build.mjs, tools/build-guide.mjs and tools/build-404.mjs. After a change here, run all three.

const SITE = 'https://www.punchclock.ca';

// Every static page, by footer column, with the short name the home page's footer uses.
// tools/seo-pages/build.mjs refuses to build when a topic page is missing from this list.
export const FOOT_PAGES = {
  en: {
    industry: [['time-clock-for-restaurants', 'Restaurants and cafés'], ['time-clock-for-retail-stores', 'Retail stores'], ['time-clock-for-manufacturing', 'Factories and workshops'], ['time-clock-for-field-crews', 'Field crews']],
    topics: [['time-clock-app-quebec', 'Punch clock app for Québec'], ['gps-geofencing-time-clock', 'GPS and geofencing'], ['free-time-clock-app', 'Free time clock app'], ['employee-scheduling-app', 'Employee scheduling'], ['time-and-attendance-software-canada', 'Time and attendance software'], ['online-punch-clock', 'Online punch clock']],
    pricing: 'pricing',
  },
  fr: {
    industry: [['pointage-restaurant', 'Restaurants et cafés'], ['pointage-commerce-de-detail', 'Commerces de détail'], ['pointage-usine-manufacturier', 'Usines et ateliers'], ['punch-chantier-equipes-mobiles', 'Chantiers et équipes mobiles']],
    topics: [['application-pointage-quebec', 'Application de pointage au Québec'], ['pointage-gps-georeperage', 'Pointage GPS et géorepérage'], ['application-pointage-gratuite', 'Application de pointage gratuite'], ['logiciel-horaires-employes', 'Logiciel d’horaires'], ['logiciel-de-pointage', 'Logiciel de pointage'], ['pointeuse-en-ligne', 'Pointeuse en ligne']],
    pricing: 'tarifs',
  },
};

const T = {
  en: { pricing: 'Pricing', guide: 'How-to guide', guideLong: 'How-to guide (videos)', portal: 'Employee portal', login: 'Log in', start: 'Start for free', menu: 'Menu', home: 'Home', demo: 'Live demo',
    tagline: 'Time & attendance software for modern shift workforces.', product: 'Product', industry: 'By industry', topics: 'Topics', company: 'Company',
    contact: 'Contact', privacy: 'Privacy Policy', admin: 'Admin login', updated: 'Updated', langs: 'Language' },
  fr: { pricing: 'Tarifs', guide: 'Guide pratique', guideLong: 'Guide pratique (vidéos)', portal: 'Portail employé', login: 'Connexion', start: 'Commencer', menu: 'Menu', home: 'Accueil', demo: 'Démo en direct',
    tagline: 'Logiciel de pointage pour les équipes de travail modernes.', product: 'Produit', industry: 'Par secteur', topics: 'Sujets', company: 'Entreprise',
    contact: 'Contact', privacy: 'Politique de confidentialité', admin: 'Connexion admin', updated: 'Mis à jour le', langs: 'Langue' },
};

const urls = (lang) => {
  const q = lang === 'fr' ? '&amp;lang=fr' : '';
  return {
    home: lang === 'fr' ? `${SITE}/fr/` : `${SITE}/`,
    pricing: `${SITE}/${lang}/${FOOT_PAGES[lang].pricing}/`,
    guide: `${SITE}/${lang}/guide/`,
    portal: `${SITE}/employee.html`,
    login: `${SITE}/?login=1${q}`,
    signup: `${SITE}/?signup=1${q}`,
    demo: `${SITE}/?demo=1${q}`,
  };
};

// Added to the page's <head>: the two typefaces of the home page.
export const CHROME_HEAD = `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,400..800&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">`;

// Added to the page's <style>.
export const CHROME_CSS = `.tp-bar{position:sticky;top:0;z-index:5;background:#0F1A40;border-bottom:1px solid rgba(255,255,255,.06)}
.tp-in{max-width:1208px;margin:0 auto;padding:0 24px;height:72px;display:flex;align-items:center;gap:28px}
.brand{display:flex;align-items:center;gap:11px;text-decoration:none;color:#fff;font:700 20px/1 Archivo,Inter,system-ui,sans-serif;font-stretch:106%;letter-spacing:-.01em;white-space:nowrap}
.brand img{width:36px;height:36px;border-radius:9px}
.tp-links{display:flex;align-items:center;gap:2px;flex:1}.tp-act{display:flex;align-items:center;gap:4px;margin-left:auto}
.tp-links a,.tp-act a{color:#C6CFE6;text-decoration:none;font-size:15px;font-weight:500;padding:7px 10px;border-radius:8px;white-space:nowrap}
.tp-links a:hover,.tp-act a:hover{color:#fff;background:rgba(255,255,255,.07)}
.tp-lang{display:flex;gap:2px;font-size:13px;font-weight:700}.tp-lang a,.tp-lang span{padding:6px 9px;border-radius:7px;color:#8D99BA;text-decoration:none}
.tp-lang span{background:rgba(255,255,255,.1);color:#fff}.tp-lang a:hover{color:#fff}
.tp-act a.tp-cta,.tp-panel a.tp-cta{background:#FFB020;color:#1A1404;font-weight:700;border-radius:10px;display:inline-flex;align-items:center;justify-content:center}
.tp-act a.tp-cta{height:44px;padding:0 18px;margin-left:8px}.tp-act a.tp-cta:hover,.tp-panel a.tp-cta:hover{background:#FFBE45;color:#1A1404}
.tp-menu{display:none}.tp-menu summary{list-style:none;width:44px;height:44px;border:1px solid rgba(255,255,255,.22);border-radius:10px;display:flex;align-items:center;justify-content:center;color:#fff;cursor:pointer}
.tp-menu summary::-webkit-details-marker{display:none}
.tp-panel{position:absolute;left:0;right:0;top:100%;background:#0F1A40;border-bottom:1px solid rgba(255,255,255,.1);padding:8px 14px 16px;display:flex;flex-direction:column;box-shadow:0 18px 30px rgba(4,8,24,.35)}
.tp-panel a{color:#E6EAF5;text-decoration:none;font-size:17px;font-weight:500;padding:12px 10px;border-radius:8px}.tp-panel a.tp-cta{height:50px;margin-top:8px;display:flex}
.tp-bar a:focus-visible,.tp-menu summary:focus-visible,.tp-foot a:focus-visible{outline:2px solid #FFB020;outline-offset:2px}
.tp-foot{background:#0F1A40;color:#B7C1DC;font-size:14.5px}.tp-fin{max-width:1208px;margin:0 auto;padding:56px 24px 28px}
.tp-cols{display:grid;grid-template-columns:1.35fr repeat(4,minmax(0,1fr));gap:36px 32px}
.tp-fb p{margin:14px 0 0;max-width:250px;line-height:1.55;color:#9FABC9}
.tp-h{margin:0 0 12px;color:#fff;font-weight:700;font-size:14px}
.tp-foot ul{list-style:none;margin:0;padding:0}.tp-foot li{margin:0 0 9px}
.tp-foot a{color:#B7C1DC;text-decoration:none}.tp-foot a:hover{color:#fff;text-decoration:underline}.tp-foot a[aria-current],.tp-foot a.brand{color:#fff}.tp-foot a.brand:hover{text-decoration:none}
.tp-legal{display:flex;align-items:center;justify-content:space-between;gap:16px 24px;flex-wrap:wrap;margin-top:44px;padding-top:22px;border-top:1px solid rgba(255,255,255,.1);font-size:13px;color:#8D99BA}
.tp-legal p{margin:0}.tp-legal p a{color:#B7C1DC}
@media (max-width:1000px){.tp-cols{grid-template-columns:repeat(4,minmax(0,1fr))}.tp-fb{grid-column:1/-1}}
@media (max-width:900px){.tp-links,.tp-act a.tp-x{display:none}.tp-menu{display:block}.tp-in{gap:12px}.tp-act{gap:10px}}
@media (max-width:760px){.tp-in{height:60px;padding:0 16px}.brand{font-size:18px}.brand img{width:32px;height:32px}.tp-cols{grid-template-columns:repeat(2,minmax(0,1fr))}.tp-fin{padding:44px 20px 24px}}
@media (max-width:380px){.tp-in{padding:0 12px;gap:8px}.tp-act{gap:8px}.brand{font-size:16px;gap:8px}.brand img{width:28px;height:28px}.tp-lang a,.tp-lang span{padding:5px 6px}.tp-menu summary{width:40px;height:40px}}`;

// lang: 'en' | 'fr'. otherUrl: this page in the other language.
export function chromeHeader(lang, otherUrl) {
  const t = T[lang], u = urls(lang), other = lang === 'en' ? 'fr' : 'en';
  const langs = lang === 'en'
    ? `<span aria-current="true">EN</span><a href="${otherUrl}" hreflang="fr" lang="fr" aria-label="Français">FR</a>`
    : `<a href="${otherUrl}" hreflang="en" lang="en" aria-label="English">EN</a><span aria-current="true">FR</span>`;
  return `<header class="tp-bar"><div class="tp-in">
  <a class="brand" href="${u.home}"><img src="/icon-192.png" alt="" width="36" height="36">PunchClock Crew</a>
  <nav class="tp-links" aria-label="${t.menu}"><a href="${u.pricing}">${t.pricing}</a><a href="${u.guide}">${t.guide}</a></nav>
  <div class="tp-act">
    <div class="tp-lang" role="group" aria-label="${t.langs}">${langs}</div>
    <a class="tp-x" href="${u.portal}">${t.portal}</a><a class="tp-x" href="${u.login}">${t.login}</a><a class="tp-x tp-cta" href="${u.signup}">${t.start}</a>
    <details class="tp-menu"><summary aria-label="${t.menu}"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg></summary>
      <div class="tp-panel"><a href="${u.home}">${t.home}</a><a href="${u.pricing}">${t.pricing}</a><a href="${u.guide}">${t.guide}</a><a href="${u.portal}">${t.portal}</a><a href="${u.login}">${t.login}</a><a class="tp-cta" href="${u.signup}">${t.start}</a></div>
    </details>
  </div>
</div></header>`;
}

// current: the address of the page being built (its own footer link is marked). updated: the date line.
export function chromeFooter(lang, otherUrl, current, updated) {
  const t = T[lang], u = urls(lang), f = FOOT_PAGES[lang];
  const li = (href, label) => `<li><a href="${href}"${href === current ? ' aria-current="page"' : ''}>${label}</a></li>`;
  const page = ([slug, label]) => li(`${SITE}/${lang}/${slug}/`, label);
  const langs = lang === 'en'
    ? `<span aria-current="true">English</span><a href="${otherUrl}" hreflang="fr" lang="fr">Français</a>`
    : `<a href="${otherUrl}" hreflang="en" lang="en">English</a><span aria-current="true">Français</span>`;
  return `<footer class="tp-foot"><div class="tp-fin">
  <div class="tp-cols">
    <div class="tp-fb"><a class="brand" href="${u.home}"><img src="/icon-192.png" alt="" width="36" height="36" loading="lazy">PunchClock Crew</a><p>${t.tagline.replace('&', '&amp;')}</p></div>
    <div><p class="tp-h">${t.product}</p><ul>${li(u.home, t.home)}${li(u.pricing, t.pricing)}${li(u.guide, t.guideLong)}${li(u.demo, t.demo)}</ul></div>
    <div><p class="tp-h">${t.industry}</p><ul>${f.industry.map(page).join('')}</ul></div>
    <div><p class="tp-h">${t.topics}</p><ul>${f.topics.map(page).join('')}</ul></div>
    <div><p class="tp-h">${t.company}</p><ul><li><a href="mailto:support@punchclock.ca">${t.contact}</a></li>${li(`${SITE}/privacy.html`, t.privacy)}${li(u.login, t.admin)}${li(u.portal, t.portal)}</ul></div>
  </div>
  <div class="tp-legal"><p>PunchClock Crew · 9317-3516 Québec Inc. · <a href="mailto:support@punchclock.ca">support@punchclock.ca</a> · ${t.updated} ${updated}</p><div class="tp-lang" role="group" aria-label="${t.langs}">${langs}</div></div>
</div></footer>`;
}
