// Writes en/guide/index.html and fr/guide/index.html (the public how-to guide).   node tools/build-guide.mjs
// Videos and posters: assets/videos/howto/<id>-<lang>.mp4|jpg, copied from tools/_videos/<id>-<lang>-wide.mp4. Every plan label from claims.md.
import fs from 'node:fs';
import path from 'node:path';
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const DATE = '2026-12-10';
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const L = {
  en: {
    path: '/en/guide/', other: '/fr/guide/', otherName: 'Français', lang: 'en-CA', html: 'en',
    title: 'How-to guide: PunchClock Crew in short videos',
    desc: 'Short videos with written steps: set up the clock-in tablet, add employees, clock in with a PIN, phone clock-in, fix a forgotten clock-out and get your payroll hours.',
    tag: 'Help and how-to', h1: 'How-to guide', lead: 'Short videos, under 40 seconds each, with the steps written out below them. They are filmed in the live demo, with a sample café and made-up names.',
    home: 'Home', pricing: 'Pricing', pricingHref: '/en/pricing/',
    demo: 'Try the live demo', start: 'Start free',
    stepsLabel: 'Steps', plan: (p) => p,
    groups: [
      { h: 'Getting started', items: ['set-up-the-tablet', 'add-an-employee', 'set-up-phone-clock-in'] },
      { h: 'Every day', items: ['clock-in-with-a-pin', 'fix-a-missed-clock-out', 'find-or-reset-a-pin', 'approve-time-off', 'work-labels-at-clock-in'] },
      { h: 'Payroll', items: ['export-payroll-hours'] },
    ],
    v: {
      'set-up-the-tablet': { t: 'Set up the clock-in tablet', plan: 'Every plan', note: 'Use a tablet or a spare phone you already own. Kiosk mode on your own tablet is included in every plan; PunchClock Crew does not supply tablets or other devices.',
        steps: ['Open <b>Sites</b>.', 'Press <b>Kiosk Shortcut</b> on your site.', 'On the tablet, scan the code, or type the address shown into its browser.', 'The tablet shows up on your site once it connects.'] },
      'add-an-employee': { t: 'Add an employee and give them a PIN', plan: 'Every plan (Free: up to 10 employees)', note: '',
        steps: ['Open <b>Employees</b>.', 'Press <b>Add Employee</b>.', 'Type their name and pick their site.', 'Press <b>Random</b> for a 4-digit PIN, then <b>Save</b>.', 'Print PIN cards to hand out.'] },
      'set-up-phone-clock-in': { t: 'Let your team clock in from their phone', plan: 'Starter plan and up', note: 'Each employee clocks in from their own phone, in the browser. Nothing to install.',
        steps: ['Open <b>Phone clock-in</b>.', 'Tick the people who may clock in from their phone.', 'Add an email where one is missing.', 'Choose where they can clock in, for each site.', 'Send their links. Each person gets an email and chooses a password.'] },
      'clock-in-with-a-pin': { t: 'Clock in with a PIN', plan: 'Every plan', note: '',
        steps: ['Open <b>Clock In/Out</b> and pick the site.', 'Choose your name.', 'Tap <b>IN</b> (or <b>OUT</b> at the end of the shift).', 'Enter your 4-digit PIN.', 'Done: the dashboard shows it right away.'] },
      'fix-a-missed-clock-out': { t: 'Fix a forgotten clock-out', plan: 'Starter plan and up', note: 'Every change is kept in the activity log. If a strict site refused an employee’s phone clock-out because they had already left, their phone offers to send their real time instead: you approve it under Missed Punch Requests in Activity, which shows how far they were.',
        steps: ['Open <b>Activity</b>.', 'Press <b>Add Punch</b>.', 'Choose the employee who forgot.', 'Type: <b>OUT</b>, then the time they left.', 'Press <b>Add Punch</b>. The hours are right again.'] },
      'find-or-reset-a-pin': { t: 'Forgot their PIN? See it or give a new one', plan: 'Every plan', note: 'Give a new PIN to the employee in person.',
        steps: ['Open <b>Employees</b>.', 'To see their PIN, press <b>Show</b> next to their name.', 'To give a new one, press <b>Edit</b>.', 'Press <b>Random</b> for a new 4-digit PIN, then <b>Save</b>. The old PIN stops working.'] },
      'approve-time-off': { t: 'Approve a time-off request', plan: 'Starter plan and up', note: 'Employees ask from the employee portal, on their phone or any browser. Nothing to install.',
        steps: ['Open <b>Time Off</b>.', 'Requests wait at the top, under <b>Pending requests</b>.', 'Check the dates, then press <b>Approve</b> (or <b>Deny</b>).', 'The employee gets an email with your answer.'] },
      'work-labels-at-clock-in': { t: 'Clock in on a job with work labels', plan: 'Included in Growth and Business; add-on on Starter ($14.95 a month, 14-day trial)', note: 'Your own labels: a job, a task or a client. On a phone, work labels also need phone clock-in (Starter plan and up). Excel and CSV: Starter plan and up.',
        steps: ['On the tablet, pick your name.', 'Tap <b>IN</b> and enter your PIN.', 'Choose what you are working on.', 'In <b>Reports</b>, press <b>Generate</b>: the hours are added up by label.'] },
      'export-payroll-hours': { t: 'Get your payroll hours', plan: 'PDF on every plan; Excel and CSV: Starter plan and up', note: '',
        steps: ['Open <b>Reports</b>.', 'Choose the pay period.', 'Press <b>Generate</b> to see the total hours for each person.', 'Download it as a PDF, or as Excel or CSV (Starter plan and up).'] },
    },
    more: 'More help', moreText: 'Once you are signed in, the Help centre inside the app has an article for every screen. Questions:',
    footer: 'Updated',
  },
  fr: {
    path: '/fr/guide/', other: '/en/guide/', otherName: 'English', lang: 'fr-CA', html: 'fr',
    title: 'Guide pratique : PunchClock Crew en courtes vidéos',
    desc: 'De courtes vidéos avec les étapes écrites : configurer la tablette de pointage, ajouter des employés, pointer avec un NIP, pointage par téléphone, corriger un oubli de sortie et obtenir les heures de paie.',
    tag: 'Aide et tutoriels', h1: 'Guide pratique', lead: 'De courtes vidéos, moins de 40 secondes chacune, avec les étapes écrites en dessous. Elles sont filmées dans la démo en direct, avec un café fictif et des noms inventés.',
    home: 'Accueil', pricing: 'Tarifs', pricingHref: '/fr/tarifs/',
    demo: 'Essayer la démo', start: 'Commencer gratuitement',
    stepsLabel: 'Étapes', plan: (p) => p,
    groups: [
      { h: 'Pour commencer', items: ['set-up-the-tablet', 'add-an-employee', 'set-up-phone-clock-in'] },
      { h: 'Au quotidien', items: ['clock-in-with-a-pin', 'fix-a-missed-clock-out', 'find-or-reset-a-pin', 'approve-time-off', 'work-labels-at-clock-in'] },
      { h: 'La paie', items: ['export-payroll-hours'] },
    ],
    v: {
      'set-up-the-tablet': { t: 'Configurer la tablette de pointage', plan: 'Tous les forfaits', note: 'Utilisez une tablette ou un vieux téléphone que vous avez déjà. Le mode kiosque sur votre propre tablette est inclus dans tous les forfaits; PunchClock Crew ne fournit ni tablette ni autre appareil.',
        steps: ['Ouvrez <b>Sites</b>.', 'Touchez <b>Raccourci kiosque</b> sur votre site.', 'Sur la tablette, scannez le code, ou tapez l’adresse affichée dans son navigateur.', 'La tablette apparaît sur votre site dès qu’elle se connecte.'] },
      'add-an-employee': { t: 'Ajouter un employé et lui donner un NIP', plan: 'Tous les forfaits (Gratuit : jusqu’à 10 employés)', note: '',
        steps: ['Ouvrez <b>Employés</b>.', 'Touchez <b>Ajouter un employé</b>.', 'Tapez son nom et choisissez son site.', 'Touchez <b>Aléatoire</b> pour un NIP à 4 chiffres, puis <b>Enregistrer</b>.', 'Imprimez des cartes NIP à distribuer.'] },
      'set-up-phone-clock-in': { t: 'Laissez votre équipe pointer avec son téléphone', plan: 'Forfait Débutant et plus', note: 'Chaque employé pointe avec son propre téléphone, dans le navigateur. Rien à installer.',
        steps: ['Ouvrez <b>Pointage par téléphone</b>.', 'Cochez les personnes qui peuvent pointer avec leur téléphone.', 'Ajoutez un courriel s’il en manque un.', 'Choisissez où elles peuvent pointer, pour chaque site.', 'Envoyez-leur leur lien. Chaque personne reçoit un courriel et choisit un mot de passe.'] },
      'clock-in-with-a-pin': { t: 'Pointer avec un NIP', plan: 'Tous les forfaits', note: '',
        steps: ['Ouvrez <b>Entrée/Sortie</b> et choisissez le site.', 'Choisissez votre nom.', 'Appuyez sur <b>ENTRÉE</b> (ou <b>SORTIE</b> à la fin du quart).', 'Entrez votre NIP à 4 chiffres.', 'C’est fait : le tableau de bord l’affiche tout de suite.'] },
      'fix-a-missed-clock-out': { t: 'Corriger un oubli de pointage de départ', plan: 'Forfait Débutant et plus', note: 'Chaque modification est consignée au journal d’activité. Si un site en mode strict a refusé la sortie d’un employé sur son téléphone parce qu’il était déjà parti, son téléphone lui propose d’envoyer son heure réelle : vous l’approuvez sous Demandes de pointage manqué, dans Activité, qui indique à quelle distance il se trouvait.',
        steps: ['Ouvrez <b>Activité</b>.', 'Touchez <b>Ajouter un pointage</b>.', 'Choisissez l’employé qui a oublié.', 'Type : <b>SORTIE</b>, puis l’heure de départ.', 'Touchez <b>Ajouter le pointage</b>. Les heures sont de nouveau justes.'] },
      'find-or-reset-a-pin': { t: 'NIP oublié? Voyez-le ou donnez-en un nouveau', plan: 'Tous les forfaits', note: 'Donnez le nouveau NIP à l’employé en personne.',
        steps: ['Ouvrez <b>Employés</b>.', 'Pour voir son NIP, touchez <b>Voir</b> à côté de son nom.', 'Pour en donner un nouveau, touchez <b>Modifier</b>.', 'Touchez <b>Aléatoire</b> pour un nouveau NIP à 4 chiffres, puis <b>Enregistrer</b>. L’ancien NIP ne fonctionne plus.'] },
      'approve-time-off': { t: 'Approuver une demande de congé', plan: 'Forfait Débutant et plus', note: 'Les employés font leur demande dans le portail employé, sur leur téléphone ou dans tout navigateur. Rien à installer.',
        steps: ['Ouvrez <b>Congés</b>.', 'Les demandes attendent en haut, sous <b>Demandes en attente</b>.', 'Vérifiez les dates, puis touchez <b>Approuver</b> (ou <b>Refuser</b>).', 'L’employé reçoit un courriel avec votre réponse.'] },
      'work-labels-at-clock-in': { t: 'Pointer sur un travail avec les étiquettes', plan: 'Incluses dans Croissance et Entreprise; option sur Débutant (14,95 $ par mois, essai de 14 jours)', note: 'Vos propres étiquettes : un travail, une tâche ou un client. Sur un téléphone, il faut aussi le pointage par téléphone (forfait Débutant et plus). Excel et CSV : forfait Débutant et plus.',
        steps: ['Sur la tablette, choisissez votre nom.', 'Touchez <b>ENTRÉE</b> et entrez votre NIP.', 'Choisissez sur quoi vous travaillez.', 'Dans <b>Rapports</b>, touchez <b>Générer</b> : les heures sont additionnées par étiquette.'] },
      'export-payroll-hours': { t: 'Obtenir les heures de paie', plan: 'PDF dans tous les forfaits; Excel et CSV : forfait Débutant et plus', note: '',
        steps: ['Ouvrez <b>Rapports</b>.', 'Choisissez la période de paie.', 'Touchez <b>Générer</b> pour voir les heures totales de chacun.', 'Téléchargez-le en PDF, ou en Excel ou CSV (forfait Débutant et plus).'] },
    },
    more: 'Plus d’aide', moreText: 'Une fois connecté, le centre d’aide de l’application a un article pour chaque écran. Des questions :',
    footer: 'Mis à jour',
  },
};

const css = fs.readFileSync(path.join(ROOT, 'en/time-clock-for-restaurants/index.html'), 'utf8').match(/<style>[\s\S]*?<\/style>/)[0]
  .replace('</style>', '.vid{margin:18px 0 8px}.vid video{display:block;width:100%;height:auto;aspect-ratio:16/9;border:1px solid var(--line);border-radius:12px;background:#0f1430}\n.planlbl{display:inline-block;font-size:13px;font-weight:700;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:2px 10px;margin:0 0 4px}\n.toc{columns:2;column-gap:28px;padding-left:20px}@media (max-width:560px){.toc{columns:1}}\nol.steps{padding-left:22px}ol.steps li{margin:3px 0}.note{color:var(--muted);margin:6px 0}section.how{border-top:1px solid var(--line);margin-top:28px;padding-top:4px}\n</style>');

for (const [lc, t] of Object.entries(L)) {
  const ids = t.groups.flatMap((g) => g.items);
  const ld = [{ '@context': 'https://schema.org', '@type': 'WebPage', name: t.title, description: t.desc, url: `https://www.punchclock.ca${t.path}`, inLanguage: t.lang, dateModified: DATE,
    isPartOf: { '@type': 'WebSite', name: 'PunchClock Crew', url: 'https://www.punchclock.ca' } }]
    .concat(ids.map((id) => ({ '@context': 'https://schema.org', '@type': 'VideoObject', name: t.v[id].t, description: t.v[id].steps.map((s) => s.replace(/<[^>]+>/g, '')).join(' '),
      thumbnailUrl: `https://www.punchclock.ca/assets/videos/howto/${id}-${lc}.jpg`, contentUrl: `https://www.punchclock.ca/assets/videos/howto/${id}-${lc}.mp4`, uploadDate: DATE, inLanguage: t.lang })));
  const body = t.groups.map((g) => `<h2>${esc(g.h)}</h2>\n` + g.items.map((id) => {
    const v = t.v[id];
    return `<section class="how" id="${id}">
  <h3>${esc(v.t)}</h3>
  <p class="planlbl">${esc(v.plan)}</p>
  <div class="vid"><video controls preload="none" playsinline poster="/assets/videos/howto/${id}-${lc}.jpg" width="1280" height="720"><source src="/assets/videos/howto/${id}-${lc}.mp4" type="video/mp4"></video></div>
  ${v.note ? `<p class="note">${esc(v.note)}</p>\n  ` : ''}<p><strong>${t.stepsLabel}</strong></p>
  <ol class="steps">${v.steps.map((s) => `<li>${s}</li>`).join('')}</ol>
</section>`;
  }).join('\n')).join('\n');
  const html = `<!DOCTYPE html>
<html lang="${t.html}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t.title)} | PunchClock Crew</title>
<meta name="description" content="${esc(t.desc)}">
<link rel="canonical" href="https://www.punchclock.ca${t.path}">
<link rel="alternate" hreflang="en-CA" href="https://www.punchclock.ca/en/guide/">
<link rel="alternate" hreflang="fr-CA" href="https://www.punchclock.ca/fr/guide/">
<link rel="alternate" hreflang="x-default" href="https://www.punchclock.ca/en/guide/">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="icon" href="/favicon.ico" sizes="any">
<script type="application/ld+json">${JSON.stringify(ld)}</script>
${css}
</head>
<body>
<header>
  <a class="brand" href="https://www.punchclock.ca/"><img src="/icon-192.png" alt="" width="34" height="34">PunchClock Crew</a>
  <nav><a href="https://www.punchclock.ca/${lc === 'fr' ? 'fr/' : ''}">${t.home}</a><a href="https://www.punchclock.ca${t.pricingHref}">${t.pricing}</a><a href="https://www.punchclock.ca${t.other}" hreflang="${lc === 'fr' ? 'en' : 'fr'}">${t.otherName}</a></nav>
</header>
<main>
  <p class="tag">${esc(t.tag)}</p>
  <h1>${esc(t.h1)}</h1>
  <p class="lead">${esc(t.lead)}</p>
  <ul class="toc">${ids.map((id) => `<li><a href="#${id}">${esc(t.v[id].t)}</a></li>`).join('')}</ul>
  <div class="cta"><a class="btn primary" href="https://www.punchclock.ca/?demo=1&amp;lang=${lc}">${t.demo}</a><a class="btn ghost" href="https://www.punchclock.ca/?signup=1&amp;lang=${lc}">${t.start}</a></div>
${body}
  <h2>${esc(t.more)}</h2>
  <p>${esc(t.moreText)} <a href="mailto:support@punchclock.ca">support@punchclock.ca</a></p>
  <div class="cta"><a class="btn primary" href="https://www.punchclock.ca/?demo=1&amp;lang=${lc}">${t.demo}</a></div>
</main>
<footer>
  <p>PunchClock Crew · 9317-3516 Québec Inc. · <a href="mailto:support@punchclock.ca">support@punchclock.ca</a> · ${t.footer} ${DATE}</p>
</footer>
</body>
</html>
`;
  const out = path.join(ROOT, lc, 'guide', 'index.html');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  console.log('wrote', out, html.length);
}
