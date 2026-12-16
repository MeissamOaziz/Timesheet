// The consent the customer sees must be the consent the server records. The page shows REVIEW_CONSENT (index.html); the
// database stores _review_consent_text() (supabase/migrations/20261219_reviews_testimonials.sql) with every consent given.
// This fails when the two drift apart, when a translation key exists in one language only, or when the public list could
// carry more than the first name, company, rating, comment and language. No browser needed.
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = await readFile(join(ROOT, 'index.html'), 'utf8');
const migDir = join(ROOT, 'supabase', 'migrations');
const migName = (await readdir(migDir)).find(f => /_reviews_testimonials\.sql$/.test(f));
const sql = migName ? await readFile(join(migDir, migName), 'utf8') : '';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

ok('migration found', !!migName);

// Page wording
const page = {};
for (const lang of ['en', 'fr']) {
  const m = html.match(new RegExp(`const REVIEW_CONSENT=\\{[\\s\\S]*?\\n  ${lang}:'([^']+)'`));
  page[lang] = m && m[1];
  ok(`page has the ${lang} consent wording`, !!page[lang]);
}
const ver = (html.match(/const REVIEW_CONSENT_VERSION='([^']+)'/) || [])[1];
ok('page sends consent version v1', ver === 'v1', ver || '(none)');

// Server wording
for (const lang of ['en', 'fr']) {
  const m = sql.match(new RegExp(`when p_version = '${ver}' and p_lang = '${lang}' then\\s*'((?:[^']|'')+)'`));
  const server = m && m[1].replace(/''/g, "'");
  ok(`server has the ${lang} wording for ${ver}`, !!server);
  ok(`${lang}: page and server words are identical`, !!server && server === page[lang]);
}

// Consent content promises
ok('EN wording names first name and company, excludes last name', /first name/.test(page.en || '') && /never my last name/.test(page.en || ''));
ok('EN wording covers website, marketing and social videos', /punchclock\.ca/.test(page.en || '') && /marketing/.test(page.en || '') && /videos/.test(page.en || ''));
ok('EN wording says it can be withdrawn', /withdraw this consent at any time/.test(page.en || ''));
ok('FR wording says it can be withdrawn', /retirer ce consentement en tout temps/.test(page.fr || ''));
ok('the box is never ticked for them', !/id="rvConsent"[^>]*\schecked(?!\?)/.test(html) && /id="rvConsent" \$\{consent\?'checked':''\}/.test(html));

// Translations exist in both dictionaries
const keys = [...new Set([...html.matchAll(/t\('((?:rv|land\.tm)[.A-Za-z0-9]+)'\)/g)].map(m => m[1]))];
const tStart = html.indexOf('var TRANSLATIONS={');
const enStart = html.indexOf('\nen:{', tStart), frStart = html.indexOf('\nfr:{', tStart);
const frEnd = html.indexOf('\n};', frStart);
const keysIn = (a, b) => new Set([...html.slice(a, b).matchAll(/["']((?:rv|land\.tm|faq\.[qa]38|help\.review)[.A-Za-z0-9]*)["']\s*:/g)].map(m => m[1]));
const DICT = { en: keysIn(enStart, frStart), fr: keysIn(frStart, frEnd > 0 ? frEnd : html.length) };
const dictKeys = lang => DICT[lang];
for (const lang of ['en', 'fr']) {
  const have = dictKeys(lang);
  const missing = keys.filter(k => !have.has(k));
  ok(`every review string has a ${lang} translation`, missing.length === 0, missing.join(', '));
}
for (const k of ['land.tmTitle', 'land.tmSub', 'rv.menu', 'rv.title', 'faq.q38', 'faq.a38', 'help.reviewTitle', 'help.reviewDesc']) {
  ok(`data-i18n key ${k} in both languages`, dictKeys('en').has(k) && dictKeys('fr').has(k));
}

// Public list: exactly five fields, published and consented only
const pub = sql.slice(sql.indexOf('function public.public_testimonials'));
const fields = [...(pub.match(/jsonb_build_object\(([^)]*)\)/) || ['', ''])[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort();
ok('public list returns only first name, company, rating, comment, language', JSON.stringify(fields) === JSON.stringify(['comment', 'company', 'first_name', 'lang', 'rating']), fields.join(','));
ok('public list requires published and consent', /r\.status = 'published' and r\.publish_consent/.test(pub));
ok('table refuses published without consent', /check \(status <> 'published' or publish_consent\)/.test(sql));

// Allow-list carries the browser-callable functions
const allow = await readFile(join(ROOT, 'tools', 'secure-db-regression', 'anon-function-allowlist.txt'), 'utf8');
const listed = new Set(allow.split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')));
const granted = [...sql.matchAll(/grant execute on function public\.([a-z_]+)\([^)]*\) to anon/g)].map(m => m[1]);
ok('every anon grant is on the allow-list', granted.length === 8 && granted.every(f => listed.has(f)), granted.filter(f => !listed.has(f)).join(','));
const called = [...new Set([...html.matchAll(/DB\.rpc\('((?:review_|admin_[a-z_]*review|public_testimonials)[a-z_]*)'/g)].map(m => m[1]))];
ok('the page calls only granted review functions', called.length > 0 && called.every(f => granted.includes(f)), called.join(','));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
