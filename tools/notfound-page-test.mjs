// The "page not found" page (/404.html) is served for every wrong address, at any depth. So: every address in it
// must be a full one (a relative link would break under /fr/x/y), every page it sends people to must exist,
// it must stay out of search results, carry no script (like the other static pages), and speak both languages.
// It is generated: the file in the repository must be what tools/build-404.mjs writes today.
// Run: node tools/notfound-page-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const SITE = 'https://www.punchclock.ca';
let pass = 0, fail = 0;
const ok = (c, name, extra = '') => { if (c) pass++; else { fail++; console.log('  FAIL', name, extra); } };

const file = path.join(ROOT, '404.html');
ok(fs.existsSync(file), '404.html exists at the root of the site');
const html = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';

ok(/<meta name="robots" content="noindex">/.test(html), 'kept out of search results');
ok(!/<link rel="canonical"/.test(html), 'no canonical address (it has none)');
ok(!/<script/i.test(html), 'no script');
ok(/<h1>[^<]*find that page<\/h1>/.test(html), 'says it in English');
ok(/<h2>Cette page est introuvable<\/h2>/.test(html) && /lang="fr-CA"/.test(html), 'says it in French, marked as French');
ok(/class="tp-bar"/.test(html) && /class="tp-foot|tp-legal/.test(html), 'has the site header and footer');

const refs = [...html.matchAll(/\s(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
ok(refs.length > 20, 'links found', String(refs.length));
const relative = refs.filter((r) => !/^(https:\/\/|\/[^/]|mailto:)/.test(r));
ok(relative.length === 0, 'no relative address (the page is served at any depth)', relative.join(' '));

const own = refs.filter((r) => r.startsWith(SITE) || r.startsWith('/'));
const missing = own.filter((r) => {
  const rel = decodeURI(r.replace(SITE, '').replace(/[?#].*$/, '')) || '/';
  const f = rel.endsWith('/') ? path.join(ROOT, rel, 'index.html') : path.join(ROOT, rel);
  return !fs.existsSync(f);
});
ok(missing.length === 0, 'every page and file it points to exists', missing.join(' '));
const outside = refs.filter((r) => /^https:\/\//.test(r) && !r.startsWith(SITE) && !/^https:\/\/fonts\.(googleapis|gstatic)\.com/.test(r));
ok(outside.length === 0, 'no address outside the site except the fonts', outside.join(' '));
ok(refs.filter((r) => r.startsWith('mailto:')).every((r) => r === 'mailto:support@punchclock.ca'), 'the only mail address is support');

// Generated file in step with its generator (build into a scratch copy of the tree's relevant part is overkill:
// the generator is pure, so run it and compare, then put the original back whatever happens).
if (html) {
  const before = fs.readFileSync(file);
  try {
    const r = spawnSync(process.execPath, [path.join(HERE, 'build-404.mjs')], { encoding: 'utf8' });
    ok(r.status === 0, 'the generator runs', (r.stderr || '').split('\n')[0]);
    ok(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') === html, '404.html is what the generator writes (run node tools/build-404.mjs)');
  } finally { fs.writeFileSync(file, before); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
