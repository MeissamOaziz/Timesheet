# Apple Watch release copy (DRAFT, not published)

Publish only when both phone apps with the watch features are public.
Written as it will read at launch. No dates, no store names, no download links.
Software only: the customer uses their own iPhone and Apple Watch. We supply no hardware.

Facts used (and nothing else):
- Employee app: a "Clock in?" / "Clock out?" reminder on the watch (iPhone locked) opens the watch app on "Clock in at <Site>?"; a second tap records the punch. Reminders are Growth and up.
- Admin Apple Watch app: part of the admin iPhone app, Starter and up (not Free). Punch notifications are Growth and up.

Plan names: EN Free / Starter / Growth / Business. FR as on the pricing page: Gratuit / Débutant / Croissance / Entreprise.
(Help and FAQ FR text today also says "Starter"; use one name per page and match that page.)

---

## 1. Help section, employee side

Target: index.html, help centre, new entry next to `remotepunch` (keys `help.watchEmpTitle` / `help.watchEmpDesc`), EN and FR blocks. If the arrival-reminders branch adds a help entry, append this to it instead.

### EN
**Title:** Clock in from your Apple Watch

**Body:**
If you use the PunchClock Crew app on your own iPhone, the arrival and departure reminder can reach your own Apple Watch too.

- When you arrive at or leave a site, the reminder "Clock in?" or "Clock out?" appears on your watch, even when your iPhone is locked.
- Tap its button. The watch app opens on "Clock in at <Site>?". Nothing is recorded yet.
- Tap again to record the punch.

The usual rules still apply: your location, the site and the work label. The reminders are included from the Growth plan. They work only when the company's switch, your switch and your phone's switch are all on (see the arrival and departure reminders section).

### FR
**Titre :** Pointer depuis votre Apple Watch

**Texte :**
Si vous utilisez l’application PunchClock Crew sur votre propre iPhone, le rappel d’arrivée et de départ peut aussi s’afficher sur votre propre Apple Watch.

- Quand vous arrivez sur un site ou le quittez, le rappel « Pointer l’entrée? » ou « Pointer la sortie? » s’affiche sur votre montre, même si votre iPhone est verrouillé.
- Touchez son bouton. L’application de la montre s’ouvre sur « Pointer l’entrée à <Site>? ». Rien n’est encore enregistré.
- Touchez une deuxième fois pour enregistrer le pointage.

Les règles habituelles s’appliquent toujours : votre position, le site et l’étiquette de travail. Les rappels sont inclus à partir du plan Croissance. Ils ne fonctionnent que si l’interrupteur de la compagnie, le vôtre et celui de votre téléphone sont tous activés (voir la section sur les rappels d’arrivée et de départ).

(Check the exact French button wording against the watch app strings before publishing.)

---

## 2. Help section, admin side

Target: index.html, help centre, new entry (keys `help.watchAdminTitle` / `help.watchAdminDesc`), category "team", EN and FR blocks.

### EN
**Title:** Apple Watch app for owners, co-admins and managers

**Body:**
The PunchClock Crew Admin app on your own iPhone comes with an Apple Watch app. It is available on Starter and above, not on Free.

<strong>What you can do on the watch</strong>
- See who is in now, by site.
- Approve or deny missed-punch requests and time-off requests. Each one asks you to confirm first.
- Some missed punches need to be checked against the day's other punches. The watch then tells you to open the request on your iPhone.

<strong>Punch notifications (Growth and above)</strong>
- In the admin app on your iPhone, go to Team, open an employee and turn on <em>Notify me when they punch</em>.
- It is off by default. You can pick up to 25 employees.
- The notification shows the employee's name, in or out, the site and the time. It appears on your lock screen and on your watch.
- Managers can choose only employees at their own sites.

<strong>Connect or sign out the watch</strong>
- In the admin app on your iPhone, go to Account, then Apple Watch, and connect your watch.
- Sign the watch out from the same place.
- If you sign out of the iPhone app, the watch is signed out too.

<strong>Your password stays safe.</strong> The watch never holds your password or your phone's sign-in. It has its own limited access.

### FR
**Titre :** Application Apple Watch pour propriétaires, coadministrateurs et gestionnaires

**Texte :**
L’application PunchClock Crew Admin sur votre propre iPhone vient avec une application Apple Watch. Elle est offerte à partir du plan Débutant, pas avec le plan Gratuit.

<strong>Ce que vous pouvez faire sur la montre</strong>
- Voir qui est présent en ce moment, par site.
- Approuver ou refuser les demandes de pointage oublié et les demandes de congé. Chacune demande d’abord une confirmation.
- Certains pointages oubliés doivent être vérifiés avec les autres pointages de la journée. La montre vous demande alors d’ouvrir la demande sur votre iPhone.

<strong>Notifications de pointage (plan Croissance et plus)</strong>
- Dans l’application Admin sur votre iPhone, allez dans Équipe, ouvrez un employé et activez <em>Me prévenir quand il pointe</em>.
- C’est désactivé par défaut. Vous pouvez choisir jusqu’à 25 employés.
- La notification indique le nom de l’employé, l’entrée ou la sortie, le site et l’heure. Elle s’affiche sur votre écran verrouillé et sur votre montre.
- Les gestionnaires ne peuvent choisir que des employés de leurs propres sites.

<strong>Connecter ou déconnecter la montre</strong>
- Dans l’application Admin sur votre iPhone, allez dans Compte, puis Apple Watch, et connectez votre montre.
- Déconnectez la montre au même endroit.
- Si vous vous déconnectez de l’application sur l’iPhone, la montre est déconnectée aussi.

<strong>Votre mot de passe reste protégé.</strong> La montre ne garde jamais votre mot de passe ni la connexion de votre téléphone. Elle a son propre accès limité.

(Check the exact French menu labels, "Équipe", "Compte", "Me prévenir quand il pointe", against the admin app strings before publishing.)

---

## 3. FAQ question (new entry; add its number to FAQ_SALES after the apps question)

Target: index.html FAQ (`faq.qNN` / `faq.aNN`), EN and FR blocks. Also the FAQ topic pages if the SEO build lists them.

### EN
**Q:** Is there an Apple Watch app?

**A:** Yes, in two ways. Employees on the Growth plan and up who get arrival and departure reminders can tap the reminder on their own Apple Watch, then tap again to record the punch. Nothing is recorded on the first tap. Owners, co-admins and managers on Starter and up also get an Apple Watch app with the Admin iPhone app. It shows who is in now, lets you approve or deny missed-punch and time-off requests, and, on Growth and up, can notify you when chosen employees punch. You use your own iPhone and Apple Watch; we do not supply any device.

### FR
**Q :** Y a-t-il une application Apple Watch?

**R :** Oui, de deux façons. Les employés du plan Croissance et plus qui reçoivent les rappels d’arrivée et de départ peuvent toucher le rappel sur leur propre Apple Watch, puis toucher une deuxième fois pour enregistrer le pointage. Rien n’est enregistré au premier toucher. Les propriétaires, coadministrateurs et gestionnaires du plan Débutant et plus ont aussi une application Apple Watch avec l’application Admin pour iPhone. Elle montre qui est présent en ce moment, permet d’approuver ou de refuser les demandes de pointage oublié et de congé et, à partir du plan Croissance, peut vous prévenir quand des employés choisis pointent. Vous utilisez votre propre iPhone et votre propre Apple Watch; nous ne fournissons aucun appareil.

---

## 4. FAQ answer to update: "Is there a mobile app?" (faq.q32 / faq.a32 on main)

Target: index.html `faq.a32`, plus `land.appsText`, `apps.banner`, `land.f.apps`. Replace the "coming soon" wording at launch. Add one sentence about the watch.

### EN (add at the end of the launch answer)
The Admin app also has an Apple Watch app, and the employee app works with a reminder on the watch. You use your own iPhone and Apple Watch.

### FR (à ajouter à la fin de la réponse de lancement)
L’application Admin a aussi une application Apple Watch, et l’application des employés fonctionne avec un rappel sur la montre. Vous utilisez votre propre iPhone et votre propre Apple Watch.

---

## 5. Pricing card bullets

Targets: index.html landing cards (`land.f.*` keys, EN and FR), en/pricing/index.html, fr/tarifs/index.html, and the strings that build them in tools/seo-pages/build.mjs. Do not edit llms.txt by hand; it is generated.

Keep every plan claim equal in all of these places (pricing page = app = server).

### Starter card (one bullet)
- EN: Apple Watch app for admins (who is in, approvals)
- FR : Application Apple Watch pour admins (qui est présent, approbations)

### Growth card (one bullet)
- EN: Watch notifications when chosen employees punch
- FR : Notifications sur la montre quand des employés choisis pointent

### Growth card, existing reminders bullet (extend)
- EN: Arrival and departure reminders in the phone app, also on Apple Watch
- FR : Rappels d’arrivée et de départ dans l’application, aussi sur Apple Watch

### Free card (greyed line, same style as the existing "(Growth+)" lines)
- EN: Apple Watch app for admins (Starter+)
- FR : Application Apple Watch pour admins (Débutant+)

### en/pricing and fr/tarifs plan paragraphs
- Starter, EN: add "the Apple Watch app for admins" to the "Adds ..." list.
- Starter, FR: ajouter « l’application Apple Watch pour admins » à la liste « Ajoute ... ».
- Growth, EN: "Everything in Starter, plus lunch-break tracking, visitor check-in, arrival and departure reminders in the phone app and watch notifications when chosen employees punch."
- Growth, FR : « Tout le plan Débutant, plus le suivi des pauses repas, le pointage visiteur, les rappels d’arrivée et de départ dans l’application et les notifications sur la montre quand des employés choisis pointent. »

---

## 6. Support playbook entry

Target: docs/support-playbook.md, new section "Apple Watch (phone apps)" after "Arrival and departure reminders (phone app, Growth and up)" (that section is on branch arrival-release-copy). Also add to the plan table: Starter and up = admin watch app; Growth and up = punch notifications.

Text (the playbook is English):

## Apple Watch (phone apps)

- Software only: the customer uses their own iPhone and Apple Watch. Never say we supply a watch.
- Employee side (Growth and up): when the iPhone is locked and the "Clock in?" / "Clock out?" reminder shows on the watch, tapping its button opens the watch app on "Clock in at <Site>?". A second tap records the punch. Nothing is recorded on the first tap. The usual rules still apply (location, site, work label). It needs the company, employee and phone switches of the arrival reminders all on. "No reminder on the watch": run the arrival-reminder checks first.
- Admin Apple Watch app (owners, co-admins, managers; Starter and up, not Free): who is in now by site; approve or deny missed-punch and time-off requests, each with a confirmation. Some missed punches need checking against the day's other punches; the watch then says to open it on the iPhone. That is expected, not a fault.
- Punch notifications (Growth and up): iPhone admin app, Team, the employee, "Notify me when they punch". Off by default. At most 25 employees per admin. Managers can pick only employees at their own sites. The notification shows name, in or out, site and time, on the lock screen and the watch.
- "No punch notification": check, in order, the plan is Growth or higher, the switch is on for that employee, the admin is under the 25 limit, a manager's employee works at a site the manager manages, notifications are allowed on the iPhone.
- Connect or sign out the watch: iPhone admin app, Account, Apple Watch. Signing out of the iPhone app signs the watch out.
- Security answer: the watch never holds the admin's password or the phone's session. It has its own limited access.
- A Free account asks for the watch app: it starts on Starter. Promise nothing else.
- Never send a download link, a store name, or a date.

---

## Open points for the owner (not decided by this draft)

1. The current site text says the apps "will be included with the Growth and Business plans". The brief says the admin watch app is Starter and up. These disagree. Decide which plan rule applies to the Admin app before publishing, then fix `apps.banner`, `land.appsText`, `land.f.apps`, `faq.a32` (EN and FR) and the playbook to match.
2. The "coming soon" band and the FAQ say "iPhone and Android". The watch is Apple only; the copy above says "Apple Watch" explicitly.
3. FAQ numbering: `faq.q32` on main is "Is there a mobile app?", while branch arrival-release-copy also defines `faq.q32` for the reminder question. One must take a new number; the watch FAQ above needs the next free one.
4. The "no punch notification" checklist in the playbook is derived from the stated rules (plan, per-employee switch, 25 limit, manager sites, phone notifications). Confirm the order against the real behaviour.
5. Exact on-watch and in-app wording (button labels, menu names) comes from the brief; check it against the app strings.
