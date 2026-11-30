// Google and Apple sign-in on the website (sign-in page, sign-up page, My Profile > Connected accounts).
// Nothing real is contacted: the page is served from disk AT https://www.punchclock.ca (the buttons exist only
// there), and Google's script, Apple's script, the admin-auth function and secure-db are all played by this file.
// What is checked is the page's side of the bargain: what it sends, what it does with each answer, what it never
// does (keep a session the server did not give, send the session anywhere else, show server text as markup).
// The server's side is tools/admin-auth-test.mjs.
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://www.punchclock.ca';
const FN = 'https://uziwymrwaeojhqaagqcm.supabase.co/functions/v1/admin-auth';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };
const sha256hex = s => createHash('sha256').update(s).digest('hex');

const GOOGLE_MOCK = `window.__g={inits:0,cfg:null,opts:null,slot:null};
window.google={accounts:{id:{
  initialize(c){ __g.inits++; __g.cfg=c; },
  renderButton(el,o){ __g.opts=o; __g.slot=el.id; el.innerHTML='<div class="mock-google">Google</div>'; },
  disableAutoSelect(){}
}}};`;
const APPLE_MOCK = `window.__a={cfg:null,next:null,calls:0};
window.AppleID={auth:{
  init(c){ __a.cfg=c; },
  signIn(){ __a.calls++; return __a.next ? __a.next(__a.cfg) : Promise.reject({error:'popup_closed_by_user'}); }
}};`;

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

const browser = await chromium.launch();

// One page with every outside address played locally. `world` is what the pretend server knows and has seen.
async function open(lang, { origin = SITE, before, companies = [], path = '/index.html' } = {}) {
  const world = { authHeaders: [], loginRow: null, loginToken: null, authCalls: [], authAnswer: () => ({ status: 401, body: { ok: false, error: 'refused' } }), dbCalls: [], ownRow: null, requests: [], scripts: [] };
  const context = await browser.newContext({ viewport: { width: 1100, height: 950 }, serviceWorkers: 'block' });
  await context.route('**/*', async route => {
    const req = route.request(), url = req.url();
    world.requests.push({ url, body: req.postData() || '' });
    if (url.startsWith(origin + '/')) {
      const rel = decodeURIComponent(new URL(url).pathname).replace(/^\/+/, '') || 'index.html';
      const f = normalize(join(ROOT, rel));
      if (!f.startsWith(normalize(ROOT))) return route.fulfill({ status: 404, body: '' });
      try { return route.fulfill({ status: 200, contentType: MIME[extname(f).toLowerCase()] || 'application/octet-stream', body: await readFile(f) }); }
      catch { return route.fulfill({ status: 404, body: '' }); }
    }
    if (url === 'https://accounts.google.com/gsi/client') { world.scripts.push('google'); return route.fulfill({ status: 200, contentType: 'text/javascript', body: GOOGLE_MOCK }); }
    if (url.startsWith('https://appleid.cdn-apple.com/')) { world.scripts.push('apple'); return route.fulfill({ status: 200, contentType: 'text/javascript', body: APPLE_MOCK }); }
    const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (url === FN) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors, body: '' });
      const body = JSON.parse(req.postData() || '{}');
      world.authCalls.push(body); world.authHeaders.push(req.headers());
      const a = world.authAnswer(body);
      return route.fulfill({ status: a.status, headers: cors, contentType: 'application/json', body: JSON.stringify(a.body) });
    }
    if (url.startsWith('https://uziwymrwaeojhqaagqcm.supabase.co/')) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors, body: '' });
      let body = {}; try { body = JSON.parse(req.postData() || '{}'); } catch { /* not JSON */ }
      world.dbCalls.push({ url, body });
      let out = [];
      if (url.includes('/rest/v1/rpc/verify_admin_login')) out = world.loginRow && body.p_pass === 'right-password' ? [world.loginRow] : [];
      else if (url.includes('/rest/v1/rpc/mint_admin_session')) out = world.loginRow && body.p_pass === 'right-password' ? { ok: true, session_token: world.loginToken } : { ok: false };
      else if (url.includes('/rest/v1/rpc/')) out = { ok: true };
      else if (body.action) out = { ok: true, valid: true };
      else if (body.table === 'companies' && body.method === 'GET') out = companies;
      else if (body.table === 'admins' && body.method === 'GET' && /^id=eq\./.test(body.filter || '')) out = world.ownRow && body.sessionToken === world.ownRow._token ? [world.ownRow.row] : [];
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(out) });
    }
    return route.abort();
  });
  const page = await context.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.addInitScript(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', e => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI)); });
  if (before) await page.addInitScript(before);
  await page.goto(`${origin}${path}`, { waitUntil: 'load' });
  await page.evaluate(l => setLang(l), lang);
  return { page, world, errs, close: () => context.close() };
}
const proof = tag => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: tag })).toString('base64url')}.c2ln`;
const text = (page, id) => page.evaluate(i => (document.getElementById(i) || { innerText: '' }).innerText.trim(), id);
const visible = (page, id) => page.evaluate(i => { const e = document.getElementById(i); return !!e && e.offsetParent !== null; }, id);
const sess = page => page.evaluate(() => ({ local: localStorage.getItem('pc_sess'), session: sessionStorage.getItem('pc_sess') }));
const googleSays = (page, credential) => page.evaluate(c => { __g.cfg.callback({ credential: c }); }, credential);
const settle = page => page.waitForFunction(() => !provS().busy, null, { timeout: 8000 }).then(() => page.waitForTimeout(150));
const ROW = { id: '11111111-1111-4111-8111-111111111111', name: 'Gina Test', email: 'gina@example.test', role: 'admin', plan: 'free', status: 'active', parent_admin_id: null, extra_seats: 0 };

for (const lang of ['en', 'fr']) {
  console.log(`\n── ${lang.toUpperCase()} ──────────────────────────────`);

  // ── 1. where the buttons exist ──
  {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForFunction(() => window.__g && __g.cfg, null, { timeout: 8000 });
    const g = await t.page.evaluate(() => ({ client: __g.cfg.client_id, nonce: __g.cfg.nonce, auto: __g.cfg.auto_select, slot: __g.slot, locale: __g.opts.locale }));
    ok('sign-in page: Google button drawn for our web client', g.client === '907746368-vebslbvokc7jheihvvpoi09rctl8o7rf.apps.googleusercontent.com' && g.slot === 'provGoogle-login', g.slot);
    ok('Google is given a SHA-256 (64 hex), never the raw value', /^[0-9a-f]{64}$/.test(g.nonce));
    ok('no automatic sign-in', g.auto === false);
    ok('Google button in the page language', g.locale === lang, g.locale);
    ok('Apple button shown, labelled in the page language', await visible(t.page, 'provBox-login') && (await t.page.evaluate(() => document.querySelector('#provBox-login .prov-apple').innerText.trim())) === (lang === 'fr' ? 'Continuer avec Apple' : 'Continue with Apple'));
    ok('no raw translation key on the sign-in page', !/\bauth\.[a-zA-Z.]+/.test(await text(t.page, 'page-login')));
    await t.page.evaluate(() => navigate('register'));
    await t.page.waitForFunction(() => __g.slot === 'provGoogle-register', null, { timeout: 8000 });
    ok('sign-up page: both buttons, and the email form still there', await visible(t.page, 'provBox-register') && await visible(t.page, 'regEmail') && await visible(t.page, 'regPass') && !(await visible(t.page, 'provSignupNote')));
    ok('no raw translation key on the sign-up page', !/\bauth\.[a-zA-Z.]+/.test(await text(t.page, 'page-register')));
    ok('the page\'s own policy lets both scripts in and blocks nothing', (await t.page.evaluate(() => window.__csp)).length === 0 && t.world.scripts.includes('google') && t.world.scripts.includes('apple'), (await t.page.evaluate(() => window.__csp)).join(' | '));
    ok('no page errors (buttons)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  {
    const t = await open(lang, { before: () => { try { localStorage.setItem('pc_kiosk_device', 's1'); } catch { /* opaque origin */ } } });
    await t.page.evaluate(() => { document.querySelectorAll('.page').forEach(p => p.classList.remove('active')); document.getElementById('page-login').classList.add('active'); providerMount('login'); });
    await t.page.waitForTimeout(300);
    ok('a device set up as a clock-in tablet gets no Google or Apple button', !(await visible(t.page, 'provBox-login')) && t.world.scripts.length === 0, t.world.scripts.join(','));
    await t.page.evaluate(() => providerApple('login'));
    ok('and the Apple click does nothing there', t.world.scripts.length === 0 && t.world.authCalls.length === 0);
    await t.close();
  }
  {
    const t = await open(lang, { origin: 'https://preview.example.test' });
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForTimeout(300);
    ok('another address (a copy of the site) gets no button and loads neither script', !(await visible(t.page, 'provBox-login')) && t.world.scripts.length === 0);
    await t.close();
  }
  {
    const t = await open(lang);
    await t.page.evaluate(() => { window._demoMode = true; document.getElementById('page-login').classList.add('active'); providerMount('login'); });
    await t.page.waitForTimeout(300);
    ok('demo mode: no button, no script, no call', !(await visible(t.page, 'provBox-login')) && t.world.scripts.length === 0 && (await t.page.evaluate(async () => (await authCall('security_status', {})).status)) === 0 && t.world.authCalls.length === 0);
    await t.close();
  }

  // ── 1b. a clock-in tablet taken out of kiosk mode by whoever stands at it (no password is asked for that) ──
  for (const how of ['the reset link (?nokiosk=1)', 'the on-screen reset']) {
    const bind = () => { try { if (!sessionStorage.getItem('__once')) { sessionStorage.setItem('__once', '1'); localStorage.setItem('pc_kiosk_device', '44444444-4444-4444-8444-444444444444'); } } catch { /* opaque origin */ } };
    const t = await open(lang, { before: bind, path: how.startsWith('the reset link') ? '/index.html?nokiosk=1' : '/index.html' });
    if (!how.startsWith('the reset link')) {
      await t.page.evaluate(() => clearKioskDevice());
      await t.page.goto(SITE + '/index.html', { waitUntil: 'load' });
      await t.page.evaluate(l => setLang(l), lang);
    }
    await t.page.evaluate(() => { hideLanding(); navigate('login'); });
    await t.page.waitForTimeout(300);
    ok(`a tablet freed with ${how}: still no Google or Apple button, neither script loaded`,
      (await t.page.evaluate(() => localStorage.getItem('pc_kiosk_device'))) === null && (await t.page.evaluate(() => localStorage.getItem('pc_kiosk_ever'))) === '1'
      && (await t.page.evaluate(() => currentPage)) === 'login' && !(await visible(t.page, 'provBox-login')) && t.world.scripts.length === 0, t.world.scripts.join(','));
    await t.page.evaluate(() => providerApple('login'));
    ok('and a forced Apple or Google call does nothing there', t.world.authCalls.length === 0 && t.world.scripts.length === 0);
    // An admin proves a password on that device: from then on it is an ordinary computer again.
    t.world.loginRow = { ...ROW }; t.world.loginToken = 'sessTok_' + 'K'.repeat(32); t.world.ownRow = { _token: t.world.loginToken, row: ROW };
    await t.page.evaluate(async () => {
      window.refreshCache = async () => {}; window.renderDashboard = () => {};
      document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'wrong-password';
      await doLogin();
    });
    ok('a wrong password does not lift the mark', (await t.page.evaluate(() => localStorage.getItem('pc_kiosk_ever'))) === '1' && !(await sess(t.page)).session);
    await t.page.evaluate(async () => { document.getElementById('loginPass').value = 'right-password'; await doLogin(); });
    ok('a password sign-in lifts it', (await t.page.evaluate(() => localStorage.getItem('pc_kiosk_ever'))) === null && !!(await sess(t.page)).session);
    await t.page.evaluate(() => { logout(); hideLanding(); navigate('login'); });
    await t.page.waitForFunction(() => window.__g && __g.cfg, null, { timeout: 8000 });
    ok('after that the buttons are offered on that device', await visible(t.page, 'provBox-login'));
    await t.close();
  }

  // ── 1c. late and stray answers ──
  {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForFunction(() => window.__g && __g.cfg, null, { timeout: 8000 });
    await t.page.evaluate(() => { window.__old = __g.cfg.callback; navigate('register'); });
    await t.page.waitForFunction(() => __g.slot === 'provGoogle-register', null, { timeout: 8000 });
    t.world.ownRow = { _token: 'sessTok_' + 'L'.repeat(32), row: ROW };
    t.world.authAnswer = () => ({ status: 200, body: { ok: true, session_token: t.world.ownRow._token, admin_id: ROW.id } });
    await t.page.evaluate(c => { __old({ credential: c }); }, proof('stale'));
    await t.page.waitForTimeout(300);
    ok('an answer to a button that is no longer on screen is ignored', t.world.authCalls.length === 0 && !(await sess(t.page)).session);
    await t.page.evaluate(() => { sessionStorage.setItem('pc_sess', JSON.stringify({ id: 'someone-else', token: 'tok', email: 'other@example.test', role: 'admin' })); });
    await googleSays(t.page, proof('late'));
    await t.page.waitForTimeout(300);
    ok('an answer that arrives while somebody is signed in is ignored (their session is untouched)', t.world.authCalls.length === 0 && JSON.parse((await sess(t.page)).session).id === 'someone-else');
    await t.page.evaluate(() => { sessionStorage.removeItem('pc_sess'); });
    t.world.authAnswer = () => ({ status: 200, body: { ok: false, session_token: t.world.ownRow._token, admin_id: ROW.id } });
    await googleSays(t.page, proof('notok')); await settle(t.page);
    ok('"ok: false" never signs anyone in, even with a token beside it', t.world.authCalls.length === 1 && !(await sess(t.page)).session && !(await sess(t.page)).local);
    ok('calls to the sign-in function carry the public key, like every other call to our server', t.world.authHeaders.length === 1 && !!t.world.authHeaders[0].apikey && /^Bearer ./.test(t.world.authHeaders[0].authorization || ''));
    ok('no page errors (late answers)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }

  // ── 2. Google: an account the server knows ──
  for (const remember of [false, true]) {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForFunction(() => window.__g && __g.cfg, null, { timeout: 8000 });
    const hashed = await t.page.evaluate(() => __g.cfg.nonce);
    t.world.ownRow = { _token: 'sessTok_' + 'A'.repeat(32), row: ROW };
    t.world.authAnswer = () => ({ status: 200, body: { ok: true, session_token: t.world.ownRow._token, admin_id: ROW.id } });
    await t.page.evaluate(r => { document.getElementById('rememberMe').checked = r; window.refreshCache = async () => {}; window.renderDashboard = () => {}; }, remember);
    await googleSays(t.page, proof('known'));
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    const call = t.world.authCalls[0] || {};
    ok(`Google sign-in sends the proof and the raw value (stay logged in: ${remember})`, call.action === 'provider_signin' && call.provider === 'google' && call.id_token === proof('known') && /^[A-Za-z0-9_-]{16,128}$/.test(call.nonce || ''));
    ok('the raw value sent to the server hashes to what Google was given', sha256hex(call.nonce || '') === hashed);
    ok('the request names no account and carries no id of its own', !('admin_id' in call) && !('email' in call) && !('sessionId' in call));
    const s = await sess(t.page), kept = JSON.parse((remember ? s.local : s.session) || 'null');
    ok('session kept where "Stay logged in" says', !!kept && kept.token === t.world.ownRow._token && kept.id === ROW.id && !(remember ? s.session : s.local));
    ok('the session carries the role and plan the server returned for this account', !!kept && kept.role === 'admin' && kept.plan === 'free' && kept.email === ROW.email);
    ok('lands on the dashboard, address unchanged', (await t.page.evaluate(() => location.href)) === `${SITE}/index.html`);
    ok('the session token went only to our own server', t.world.requests.filter(r => (r.url + r.body).includes(t.world.ownRow._token)).every(r => r.url.startsWith('https://uziwymrwaeojhqaagqcm.supabase.co/')));
    ok('no page errors (Google sign-in)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }

  // ── 3. answers that must NOT sign anyone in ──
  {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForFunction(() => window.__g && __g.cfg, null, { timeout: 8000 });
    const cases = [
      ['link_from_settings', 409, { ok: false, error: 'link_from_settings' }, lang === 'fr' ? /Mon profil/ : /My Profile/],
      ['account_not_ready', 403, { ok: false, error: 'account_not_ready' }, lang === 'fr' ? /invitation/ : /invitation/],
      ['provider_email_unverified', 403, { ok: false, error: 'provider_email_unverified' }, /Google/],
      ['too_many', 429, { ok: false, error: 'too_many' }, lang === 'fr' ? /Trop de tentatives/ : /Too many attempts/],
      ['refused', 401, { ok: false, error: 'refused' }, /Google/],
      ['a server error', 500, { ok: false, error: 'server_error' }, lang === 'fr' ? /pas disponible/ : /not available/],
      ['an answer that is not JSON', 502, '<html>bad gateway</html>', lang === 'fr' ? /pas disponible/ : /not available/],
      ['two-step needed but too many tickets drawn', 429, { ok: false, error: 'too_many', mfa_required: true, too_many: true }, lang === 'fr' ? /Trop de tentatives/ : /Too many attempts/],
      ['"ok" without a session token', 200, { ok: true, admin_id: ROW.id }, lang === 'fr' ? /pas disponible/ : /not available/],
      ['markup in the error name', 400, { ok: false, error: '<img src=x onerror=window.__x=1>' }, lang === 'fr' ? /pas disponible/ : /not available/],
    ];
    let prev = await t.page.evaluate(() => __g.cfg.nonce), rotated = true;
    for (const [name, status, body, want] of cases) {
      t.world.authAnswer = () => ({ status, body });
      await googleSays(t.page, proof(name));
      await settle(t.page);
      const msg = await text(t.page, 'loginMsg'), s = await sess(t.page);
      ok(`${name}: explained, nobody signed in`, want.test(msg) && !s.local && !s.session && (await t.page.evaluate(() => currentPage)) === 'login', msg.slice(0, 70));
      await t.page.waitForFunction(p => __g.cfg.nonce !== p, prev, { timeout: 8000 }).catch(() => { rotated = false; });
      prev = await t.page.evaluate(() => __g.cfg.nonce);
    }
    ok('every attempt gets a new random value', rotated);
    ok('server text never runs as markup', (await t.page.evaluate(() => window.__x)) === undefined && !/\bauth\.[a-zA-Z.]+/.test(await text(t.page, 'loginMsg')));
    // The server gave a session, but the account row cannot be read with it, or says "suspended".
    t.world.authAnswer = () => ({ status: 200, body: { ok: true, session_token: 'sessTok_' + 'B'.repeat(32), admin_id: ROW.id } });
    t.world.ownRow = null;
    await googleSays(t.page, proof('norow')); await settle(t.page);
    let s = await sess(t.page);
    ok('a session whose account cannot be read is dropped (and ended on the server)', !s.local && !s.session && t.world.dbCalls.some(c => c.url.endsWith('/rpc/admin_logout') && c.body.p_token === 'sessTok_' + 'B'.repeat(32)));
    t.world.ownRow = { _token: 'sessTok_' + 'C'.repeat(32), row: { ...ROW, status: 'suspended' } };
    t.world.authAnswer = () => ({ status: 200, body: { ok: true, session_token: t.world.ownRow._token, admin_id: ROW.id } });
    await googleSays(t.page, proof('suspended')); await settle(t.page);
    s = await sess(t.page);
    ok('a suspended account is not opened', !s.local && !s.session && (await t.page.evaluate(() => currentPage)) === 'login');
    t.world.ownRow = { _token: 'sessTok_' + 'D'.repeat(32), row: { ...ROW, id: '22222222-2222-4222-8222-222222222222' } };
    t.world.authAnswer = () => ({ status: 200, body: { ok: true, session_token: t.world.ownRow._token, admin_id: ROW.id } });
    await googleSays(t.page, proof('otherrow')); await settle(t.page);
    s = await sess(t.page);
    ok('a row that is not the account the server named is not opened', !s.local && !s.session);
    const n = t.world.authCalls.length;
    await t.page.evaluate(() => { __g.cfg.callback({}); __g.cfg.callback({ credential: 42 }); });
    await t.page.waitForTimeout(200);
    ok('an empty answer from Google is not sent anywhere', t.world.authCalls.length === n);
    ok('no page errors (refusals)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }

  // ── 4. a Google account nobody has yet: sign-up without a password ──
  {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForFunction(() => window.__g && __g.cfg, null, { timeout: 8000 });
    t.world.authAnswer = b => b.action === 'provider_signin'
      ? { status: 200, body: { ok: false, signup: { token: 'offer.' + 'x'.repeat(40), email: 'nina.new@example.test', first_name: 'Nina', last_name: '' } } }
      : { status: 401, body: { ok: false, error: 'refused' } };
    await googleSays(t.page, proof('new')); await settle(t.page);
    ok('unknown account: moved to the sign-up form, nothing signed in', (await t.page.evaluate(() => currentPage)) === 'register' && !(await sess(t.page)).session);
    ok('the form shows who is signing up and hides email and password', await visible(t.page, 'provSignupNote') && (await text(t.page, 'provSignupWho')) === 'nina.new@example.test' && !(await visible(t.page, 'regEmail')) && !(await visible(t.page, 'regPass')) && !(await visible(t.page, 'provBox-register')));
    ok('the name Google gave is filled in', (await t.page.evaluate(() => document.getElementById('regFirstName').value)) === 'Nina');
    ok('no raw translation key in sign-up mode', !/\bauth\.[a-zA-Z.]+/.test(await text(t.page, 'page-register')));
    await t.page.evaluate(() => doRegister()); await t.page.waitForTimeout(200);
    ok('missing last name or company: nothing is sent', t.world.authCalls.length === 1 && (await text(t.page, 'registerMsg')).length > 0);
    // The offer is over (ten minutes): back to the ordinary form, with an explanation.
    await t.page.evaluate(() => { document.getElementById('regLastName').value = 'New'; document.getElementById('regCompany').value = 'Café Nina'; });
    await t.page.evaluate(() => doRegister()); await t.page.waitForTimeout(300);
    ok('an expired offer is explained and the ordinary form returns', t.world.authCalls.length === 2 && await visible(t.page, 'regEmail') && !(await visible(t.page, 'provSignupNote')) && /Google/.test(await text(t.page, 'registerMsg')));
    ok('email sign-up still works after that (no leftover Google state)', await t.page.evaluate(async () => {
      document.getElementById('regEmail').value = 'jane@example.test'; document.getElementById('regPass').value = 'secret123';
      DB.requestRegistrationCode = async () => ({ ok: true });
      await doRegister();
      return document.getElementById('regStep2').style.display !== 'none' && !!pendingVerify && pendingVerify.email === 'jane@example.test';
    }));
    await t.close();
  }
  {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('register'));
    await t.page.waitForFunction(() => window.__g && __g.slot === 'provGoogle-register', null, { timeout: 8000 });
    const TOKEN = 'sessTok_' + 'N'.repeat(32), NEW = { ...ROW, id: '33333333-3333-4333-8333-333333333333', name: 'Nina New', email: 'nina.new@example.test' };
    t.world.authAnswer = b => {
      if (b.action === 'provider_signin') return { status: 200, body: { ok: false, signup: { token: 'offer.' + 'y'.repeat(40), email: NEW.email, first_name: 'Nina', last_name: 'New' } } };
      if (b.action === 'provider_signup') { t.world.ownRow = { _token: TOKEN, row: NEW }; return { status: 200, body: { ok: true, session_token: TOKEN, admin_id: NEW.id, created: true, company_id: 'co-1' } }; }
      return { status: 400, body: { ok: false, error: 'bad_request' } };
    };
    await googleSays(t.page, proof('new2')); await settle(t.page);
    await t.page.evaluate(() => {
      document.getElementById('regCompany').value = 'Café Nina'; document.getElementById('regHeard').value = 'friend';
      localStorage.setItem('pc_signup_src', JSON.stringify({ s: 'facebook', m: 'social', c: 'nov', t: '', r: 'facebook.com', at: Date.now() }));
      window.refreshCache = async () => { C.companies = [{ id: 'co-1', name: 'Café Nina', admin_id: '33333333-3333-4333-8333-333333333333' }]; };
      window.renderDashboard = () => {};
    });
    await t.page.evaluate(() => doRegister());
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    const up = t.world.authCalls.find(c => c.action === 'provider_signup') || {};
    ok('sign-up sends the offer, the names, the company and the language', up.signup_token === 'offer.' + 'y'.repeat(40) && up.company_name === 'Café Nina' && up.first_name === 'Nina' && up.last_name === 'New' && up.lang === lang);
    ok('and how the visitor found us', !!up.signup_source && up.signup_source.utm_source === 'facebook' && up.signup_source.referrer_host === 'facebook.com' && up.signup_source.heard === 'friend');
    ok('no password, no email and no plan is sent by the page', !('password' in up) && !('email' in up) && !('plan' in up) && !('role' in up));
    const kept = JSON.parse((await sess(t.page)).session || 'null');
    ok('the new owner is signed in with the server\'s session', !!kept && kept.token === TOKEN && kept.id === NEW.id && kept.plan === 'free');
    ok('the new company is selected', await t.page.evaluate(() => (Ctx.get() || {}).co && Ctx.get().co.id === 'co-1'));
    ok('the "new account" notice is requested with that session', t.world.dbCalls.some(c => c.body.action === 'send_email' && c.body.body && c.body.body.type === 'new_account_notification' && c.body.sessionToken === TOKEN));
    ok('the saved campaign source is cleared', (await t.page.evaluate(() => localStorage.getItem('pc_signup_src'))) === null);
    ok('no page errors (sign-up)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('register'));
    await t.page.waitForFunction(() => window.__g && __g.slot === 'provGoogle-register', null, { timeout: 8000 });
    t.world.authAnswer = b => b.action === 'provider_signin'
      ? { status: 200, body: { ok: false, signup: { token: 'offer.' + 'z'.repeat(40), email: 'kid@example.test', first_name: 'Kid', last_name: 'Late' } } }
      : { status: 409, body: { ok: false, error: 'already_exists' } };
    await googleSays(t.page, proof('race')); await settle(t.page);
    await t.page.evaluate(() => { document.getElementById('regCompany').value = 'Late Inc'; return doRegister(); });
    await t.page.waitForTimeout(300);
    ok('"already exists" is explained with a way to sign in, and nobody is signed in', /Google/.test(await text(t.page, 'registerMsg')) && !(await sess(t.page)).session && await visible(t.page, 'regEmail'));
    await googleSays(t.page, proof('race2')); await settle(t.page);
    await t.page.evaluate(() => providerSignupCancel());
    ok('"Use a different account" brings the ordinary form and the buttons back', await visible(t.page, 'regEmail') && await visible(t.page, 'provBox-register') && !(await visible(t.page, 'provSignupNote')));
    await t.close();
  }

  {
    // Whatever the server sends back for a new account is shown as text; and an offer that ran out says so.
    const t = await open(lang);
    await t.page.evaluate(() => navigate('register'));
    await t.page.waitForFunction(() => window.__g && __g.slot === 'provGoogle-register', null, { timeout: 8000 });
    t.world.authAnswer = () => ({ status: 200, body: { ok: false, signup: { token: 'offer.' + 'm'.repeat(40), email: '<img src=x onerror=window.__x=1>@example.test', first_name: '<b>Nina</b>', last_name: '"><script>window.__x=2</script>' } } });
    await googleSays(t.page, proof('markup')); await settle(t.page);
    ok('a new account\'s address and names are shown as text, never as markup', (await t.page.evaluate(() => window.__x)) === undefined
      && (await t.page.evaluate(() => document.querySelectorAll('#page-register img, #page-register b, #page-register script').length)) === 0
      && (await text(t.page, 'provSignupWho')).startsWith('<img') && (await t.page.evaluate(() => document.getElementById('regFirstName').value)) === '<b>Nina</b>');
    const before = t.world.authCalls.length;
    await t.page.evaluate(() => { provS().signup.at = Date.now() - 10 * 60000; document.getElementById('regCompany').value = 'Late Inc'; return doRegister(); });
    await t.page.waitForTimeout(200);
    ok('an offer older than ten minutes is not sent; the page says to click the button again', t.world.authCalls.length === before && /Google/.test(await text(t.page, 'registerMsg')) && await visible(t.page, 'regEmail') && await visible(t.page, 'provBox-register'));
    await t.close();
  }

  // ── 5. Apple ──
  {
    const t = await open(lang);
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForFunction(() => window.AppleID && provS().apple, null, { timeout: 8000 });
    t.world.ownRow = { _token: 'sessTok_' + 'E'.repeat(32), row: ROW };
    t.world.authAnswer = () => ({ status: 200, body: { ok: true, session_token: t.world.ownRow._token, admin_id: ROW.id } });
    // Closed window, blocked window, a state that is not ours: nothing reaches the server.
    await t.page.evaluate(() => { __a.next = () => Promise.reject({ error: 'popup_closed_by_user' }); return providerApple('login'); });
    ok('Apple window closed: no message, no call', (await text(t.page, 'loginMsg')) === '' && t.world.authCalls.length === 0);
    await t.page.evaluate(() => { __a.next = () => Promise.reject({ error: 'popup_blocked_by_browser' }); return providerApple('login'); });
    ok('Apple window blocked: the page says to allow pop-ups', /pop-ups|fenêtres contextuelles/.test(await text(t.page, 'loginMsg')) && t.world.authCalls.length === 0);
    await t.page.evaluate(() => { __a.next = c => Promise.resolve({ authorization: { id_token: 'x.y.z', state: 'not-' + c.state } }); return providerApple('login'); });
    ok('an Apple answer with a state that is not ours is thrown away', t.world.authCalls.length === 0 && !(await sess(t.page)).session);
    await t.page.evaluate(() => { window.refreshCache = async () => {}; window.renderDashboard = () => {}; });
    const cfg = await t.page.evaluate(async p => {
      __a.next = c => Promise.resolve({ authorization: { id_token: p, state: c.state, code: 'c' }, user: { name: { firstName: 'Abe', lastName: 'Apple' } } });
      await providerApple('login');
      return __a.cfg;
    }, proof('apple'));
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    const call = t.world.authCalls[0] || {};
    ok('Apple is asked for our Services ID, our return address and a window (no redirect)', cfg.clientId === 'ca.punchclock.crew.web' && cfg.redirectURI === 'https://www.punchclock.ca/' && cfg.usePopup === true && cfg.scope === 'name email');
    ok('Apple sign-in sends the proof and the raw value behind Apple\'s hash', call.action === 'provider_signin' && call.provider === 'apple' && call.id_token === proof('apple') && sha256hex(call.nonce || '') === cfg.nonce);
    ok('Apple sign-in opens the account', JSON.parse((await sess(t.page)).session || 'null')?.token === t.world.ownRow._token);
    const n0 = await t.page.evaluate(() => __a.calls);
    await t.page.evaluate(() => { __a.next = () => new Promise(() => {}); providerApple('login'); providerApple('login'); providerApple('register'); });
    await t.page.waitForTimeout(200);
    ok('while Apple\'s window is open, more clicks open no second one', (await t.page.evaluate(() => __a.calls)) === n0 + 1);
    ok('no page errors (Apple)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }

  // ── 6. My Profile > Connected accounts ──
  {
    const TOKEN = 'sessTok_' + 'P'.repeat(32);
    const t = await open(lang, { before: `try{ sessionStorage.setItem('pc_sess', JSON.stringify({id:'${ROW.id}',name:'Gina Test',email:'gina@example.test',role:'admin',plan:'free',token:'${TOKEN}'})); }catch(e){}`, companies: [{ id: 'co-1', name: 'Acme', admin_id: ROW.id }] });
    let ids = [{ provider: 'google', email: '<img src=x onerror=window.__x=1>@example.test' }];
    const calls = t.world.authCalls;
    t.world.authAnswer = b => {
      if (b.session_token !== TOKEN) return { status: 401, body: { ok: false, error: 'no_session' } };
      if (b.action === 'security_status') return { status: 200, body: { ok: true, state: 'none', identities: ids, providers: { google: true, apple: true } } };
      if (b.action === 'stepup') return b.method === 'password' && b.password === 'right-password' ? { status: 200, body: { ok: true, stepup: 'fresh.proof' } } : { status: 401, body: { ok: false, error: 'refused' } };
      if (b.action === 'identity_link') { if (b.stepup !== 'fresh.proof') return { status: 401, body: { ok: false, error: 'stepup_required' } }; ids = [...ids, { provider: b.provider, email: 'abe@example.test' }]; return { status: 200, body: { ok: true } }; }
      if (b.action === 'identity_unlink') { if (b.stepup !== 'fresh.proof') return { status: 401, body: { ok: false, error: 'stepup_required' } }; ids = ids.filter(i => i.provider !== b.provider); return { status: 200, body: { ok: true } }; }
      return { status: 400, body: { ok: false, error: 'bad_request' } };
    };
    await t.page.evaluate(() => { window.refreshCache = async () => {}; openProfile(); });
    await t.page.waitForFunction(() => document.querySelectorAll('#provAcctList .prov-row').length === 2, null, { timeout: 8000 });
    const rows = await t.page.evaluate(() => [...document.querySelectorAll('#provAcctList .prov-row')].map(r => r.innerText.replace(/\s+/g, ' ').trim()));
    ok('both providers listed, Google connected and Apple not', /Google/.test(rows[0]) && /example\.test/.test(rows[0]) && /Apple/.test(rows[1]) && (lang === 'fr' ? /Non associé/ : /Not connected/).test(rows[1]), rows.join(' | '));
    ok('an address from the server is shown as text, never as markup', (await t.page.evaluate(() => window.__x)) === undefined && (await t.page.evaluate(() => document.querySelectorAll('#provAcctList img').length)) === 0);
    ok('no raw translation key in Connected accounts', !/\bauth\.[a-zA-Z.]+/.test(await text(t.page, 'provAcct')));
    // Connect Apple: the page must first get a fresh proof.
    await t.page.evaluate(() => providerAccountAsk('link', 'apple'));
    ok('connecting first asks to confirm it is you', await visible(t.page, 'provStepPw') && !calls.some(c => c.action === 'identity_link'));
    await t.page.evaluate(() => { document.getElementById('provStepPw').value = 'wrong'; return providerStepupPassword(); });
    ok('a wrong password is refused, and the field is emptied', (await text(t.page, 'provAcctMsg')).length > 0 && (await t.page.evaluate(() => document.getElementById('provStepPw').value)) === '' && !calls.some(c => c.action === 'identity_link'));
    await t.page.evaluate(() => { document.getElementById('provStepPw').value = 'right-password'; return providerStepupPassword(); });
    ok('after the right password the page asks for the Apple account', !(await visible(t.page, 'provStepPw')) && (await t.page.evaluate(() => !!document.querySelector('#provAcctStep .prov-apple'))));
    await t.page.waitForFunction(() => window.AppleID && provS().apple, null, { timeout: 8000 });
    await t.page.evaluate(async p => { __a.next = c => Promise.resolve({ authorization: { id_token: p, state: c.state } }); await providerApple('profile'); }, proof('link-apple'));
    await t.page.waitForFunction(() => document.querySelectorAll('#provAcctList .prov-row').length === 2 && !document.querySelector('#provAcctStep .prov-step'), null, { timeout: 8000 });
    const link = calls.find(c => c.action === 'identity_link') || {};
    ok('the link carries the session, the fresh proof and Apple\'s proof', link.session_token === TOKEN && link.stepup === 'fresh.proof' && link.provider === 'apple' && link.id_token === proof('link-apple') && typeof link.nonce === 'string');
    ok('Apple now shows as connected', /abe@example\.test/.test(await text(t.page, 'provAcctList')) && (await text(t.page, 'provAcctMsg')).length > 0);
    ok('the password typed for the fresh proof went only to the sign-in function', t.world.requests.filter(r => r.body.includes('right-password')).every(r => r.url === FN));
    // Disconnect Google: asks first; "Cancel" changes nothing.
    await t.page.evaluate(() => { providerAccountAsk('unlink', 'google'); });
    ok('disconnecting asks once more first, inside the section (in front of the profile window)', await visible(t.page, 'provSureBtn') && !calls.some(c => c.action === 'identity_unlink')
      && await t.page.evaluate(() => { document.getElementById('provSureBtn').scrollIntoView({ block: 'center' }); const b = document.getElementById('provSureBtn').getBoundingClientRect(); const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!top && !!top.closest('#profileModal'); }));
    await t.page.evaluate(() => providerAccountCancel());
    ok('"Cancel" on the question disconnects nothing', !calls.some(c => c.action === 'identity_unlink') && !(await visible(t.page, 'provSureBtn')));
    await t.page.evaluate(() => { providerAccountAsk('unlink', 'google'); providerAccountSure(); });
    ok('one confirmation serves one change: the next change asks to confirm again', await visible(t.page, 'provStepPw') && !calls.some(c => c.action === 'identity_unlink') && (await t.page.evaluate(() => provS().acct.stepup)) === null);
    await t.page.evaluate(() => { document.getElementById('provStepPw').value = 'right-password'; return providerStepupPassword(); });
    await t.page.waitForFunction(() => /Not connected|Non associé/.test((document.querySelector('#provAcctList .prov-row') || { innerText: '' }).innerText), null, { timeout: 8000 });
    const un = calls.find(c => c.action === 'identity_unlink') || {};
    ok('disconnecting carries the session and the fresh proof', un.session_token === TOKEN && un.stepup === 'fresh.proof' && un.provider === 'google');
    // The server no longer accepts the fresh proof (older than ten minutes): the page asks again instead of failing.
    await t.page.evaluate(() => { provS().acct.stepup = 'stale.proof'; provS().acct.stepupAt = Date.now(); return providerAccountAsk('link', 'google'); });
    await t.page.waitForFunction(() => window.__g && __g.slot === 'provGoogle-profile', null, { timeout: 8000 });
    await googleSays(t.page, proof('link-google')); await settle(t.page);
    ok('a fresh proof the server no longer accepts: the page asks to confirm again', await visible(t.page, 'provStepPw') && (await t.page.evaluate(() => provS().acct.stepup)) === null);
    // Signing out leaves nothing of it behind.
    await t.page.evaluate(() => { closeModal('profileModal'); logout(); });
    ok('signing out forgets the fresh proof', await t.page.evaluate(() => provS().acct === null && provS().signup === null));
    ok('no page errors (connected accounts)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  {
    // An account with two-step sign-in: Connect and Disconnect are there like for any account (the confirmation they
    // ask for is the second step, see tools/two-step-test.mjs).
    const TOKEN = 'sessTok_' + 'Q'.repeat(32);
    const t = await open(lang, { before: `try{ sessionStorage.setItem('pc_sess', JSON.stringify({id:'${ROW.id}',name:'Gina Test',email:'gina@example.test',role:'admin',plan:'starter',token:'${TOKEN}'})); }catch(e){}` });
    t.world.authAnswer = b => b.action === 'security_status' ? { status: 200, body: { ok: true, state: 'enrolled', identities: [{ provider: 'google', email: 'gina@example.test' }], providers: { google: true, apple: true } } } : { status: 401, body: { ok: false, error: 'refused' } };
    await t.page.evaluate(() => { window.refreshCache = async () => {}; openProfile(); });
    await t.page.waitForFunction(() => document.querySelectorAll('#provAcctList .prov-row').length === 2, null, { timeout: 8000 });
    ok('two-step account: listed with a Connect button for each, and no "cannot be changed" note', (await t.page.evaluate(() => document.querySelectorAll('#provAcctList button').length)) === 2 && !(lang === 'fr' ? /deux étapes/ : /two-step/).test(await text(t.page, 'provAcctList')));
    await t.close();
  }
  {
    // The sign-in function does not answer: the section stays out of the way and the profile still works.
    const TOKEN = 'sessTok_' + 'R'.repeat(32);
    const t = await open(lang, { before: `try{ sessionStorage.setItem('pc_sess', JSON.stringify({id:'${ROW.id}',name:'Gina Test',email:'gina@example.test',role:'admin',plan:'free',token:'${TOKEN}'})); }catch(e){}` });
    t.world.authAnswer = () => ({ status: 503, body: { ok: false, error: 'unavailable' } });
    await t.page.evaluate(() => { window.refreshCache = async () => {}; openProfile(); });
    await t.page.waitForTimeout(400);
    ok('server not answering: Connected accounts stays hidden, the profile opens', !(await visible(t.page, 'provAcct')) && await visible(t.page, 'profileName') && t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
}

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
