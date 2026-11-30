// Two-step sign-in on the website: the second-step window at sign-in, "Two-step sign-in" in My Profile, the owner's
// card on the Admins page, and the "confirm it is you" step of Connected accounts. connect.html (the AI connector page)
// is at the end. Nothing real is contacted: the page is served from disk AT https://www.punchclock.ca, and the sign-in
// function (admin-auth), secure-db, Google and Apple are played by this file. A passkey device is played by a mock of
// navigator.credentials. What is checked is the page's side of the bargain: what it sends, what it does with each
// answer, and what it never does (keep a ticket or a recovery code anywhere, keep a session the server did not give,
// let a late answer land on somebody else, show server text as markup). The server's side is tools/admin-auth-test.mjs.
import { chromium } from 'playwright';
import jsQR from 'jsqr';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://www.punchclock.ca';
const FN = 'https://uziwymrwaeojhqaagqcm.supabase.co/functions/v1/admin-auth';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon' };

const GOOGLE_MOCK = `window.__g={inits:0,cfg:null,opts:null,slot:null};
window.google={accounts:{id:{
  initialize(c){ __g.inits++; __g.cfg=c; },
  renderButton(el,o){ __g.opts=o; __g.slot=el.id; el.innerHTML='<div class="mock-google">Google</div>'; },
  disableAutoSelect(){}
}}};`;
const APPLE_MOCK = `window.__a={cfg:null,next:null,calls:0};
window.AppleID={auth:{ init(c){ __a.cfg=c; }, signIn(){ __a.calls++; return __a.next ? __a.next(__a.cfg) : Promise.reject({error:'popup_closed_by_user'}); } }};`;
// A passkey device: remembers what the page asked, answers with fixed bytes, or fails like a browser does.
const PASSKEY_MOCK = `(function(){
  window.__wa={creates:[],gets:[],fail:null};
  const buf=(n,f)=>new Uint8Array(n).fill(f).buffer;
  if(!window.PublicKeyCredential) window.PublicKeyCredential=function(){};
  const err=()=>Object.assign(new Error('passkey'),{name:__wa.fail});
  navigator.credentials.create=async function(o){
    __wa.creates.push({challenge:new Uint8Array(o.publicKey.challenge).length,userId:new Uint8Array(o.publicKey.user.id).length,rp:o.publicKey.rp.id,exclude:(o.publicKey.excludeCredentials||[]).length,uv:o.publicKey.authenticatorSelection&&o.publicKey.authenticatorSelection.userVerification});
    if(__wa.fail) throw err();
    return {id:'Y3JlZC1pZC0x',type:'public-key',response:{clientDataJSON:buf(8,1),attestationObject:buf(12,2),getTransports(){return ['internal'];}}};
  };
  navigator.credentials.get=async function(o){
    __wa.gets.push({challenge:new Uint8Array(o.publicKey.challenge).length,allow:(o.publicKey.allowCredentials||[]).map(c=>new Uint8Array(c.id).length),rp:o.publicKey.rpId});
    if(__wa.fail) throw err();
    return {id:'Y3JlZC1pZC0x',type:'public-key',response:{clientDataJSON:buf(8,3),authenticatorData:buf(37,4),signature:buf(70,5)}};
  };
})();`;

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const browser = await chromium.launch();

// One page with every outside address played locally. `world` is what the pretend server knows and has seen.
async function open(lang, { origin = SITE, before, path = '/index.html' } = {}) {
  const world = { authCalls: [], authAnswer: () => ({ status: 401, body: { ok: false, error: 'refused' } }), mint: () => ({ ok: false }), verify: () => [],
    dbCalls: [], ownRow: null, requests: [], rpcNames: [] };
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
    if (url === 'https://accounts.google.com/gsi/client') return route.fulfill({ status: 200, contentType: 'text/javascript', body: GOOGLE_MOCK });
    if (url.startsWith('https://appleid.cdn-apple.com/')) return route.fulfill({ status: 200, contentType: 'text/javascript', body: APPLE_MOCK });
    const cors = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (url === FN) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors, body: '' });
      const body = JSON.parse(req.postData() || '{}');
      world.authCalls.push(body);
      const a = world.authAnswer(body);
      if (a.delay) await new Promise(r => setTimeout(r, a.delay));
      return route.fulfill({ status: a.status, headers: cors, contentType: 'application/json', body: JSON.stringify(a.body) });
    }
    if (url.startsWith('https://uziwymrwaeojhqaagqcm.supabase.co/')) {
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors, body: '' });
      let body = {}; try { body = JSON.parse(req.postData() || '{}'); } catch { /* not JSON */ }
      world.dbCalls.push({ url, body });
      let out = [];
      if (url.includes('/rest/v1/rpc/')) { world.rpcNames.push(url.split('/rpc/')[1]); }
      if (url.includes('/rest/v1/rpc/verify_admin_login')) out = world.verify(body);
      else if (url.includes('/rest/v1/rpc/mint_admin_session')) out = world.mint(body);
      else if (url.includes('/rest/v1/rpc/')) out = { ok: true };
      else if (body.action) out = world.secure ? world.secure(body) : { ok: true, valid: true };
      else if (body.table === 'admins' && body.method === 'GET' && /^id=eq\./.test(body.filter || '')) out = world.ownRow && body.sessionToken === world.ownRow._token ? [world.ownRow.row] : [];
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(out) });
    }
    return route.abort();
  });
  const page = await context.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.addInitScript(PASSKEY_MOCK);
  if (before) await page.addInitScript(before);
  await page.goto(`${origin}${path}`, { waitUntil: 'load' });
  if (path === '/index.html') await page.evaluate(l => setLang(l), lang);
  return { page, world, errs, close: () => context.close() };
}
const text = (page, id) => page.evaluate(i => (document.getElementById(i) || { innerText: '' }).innerText.trim(), id);
const visible = (page, id) => page.evaluate(i => { const e = document.getElementById(i); return !!e && e.offsetParent !== null; }, id);
const sess = page => page.evaluate(() => ({ local: localStorage.getItem('pc_sess'), session: sessionStorage.getItem('pc_sess') }));
const winOpen = page => page.evaluate(() => document.getElementById('ssModal').classList.contains('open'));
// open (and past the "just a moment" stage), or closed
const waitWin = (page, want = true) => page.waitForFunction(w => document.getElementById('ssModal').classList.contains('open') === w && (!w || (ssS().f && ssS().f.stage !== 'wait')), want, { timeout: 8000 });
const waitText = (page, id, re) => page.waitForFunction(([i, s]) => new RegExp(s).test((document.getElementById(i) || { innerText: '' }).innerText), [id, re.source], { timeout: 8000 });
const waitSel = (page, sel) => page.waitForSelector(sel, { timeout: 8000, state: 'attached' });
const setVal = (page, id, v) => page.evaluate(([i, x]) => { document.getElementById(i).value = x; }, [id, v]);
const callsOf = (t, a) => t.world.authCalls.filter(c => c.action === a);
const settle = (page, ms = 250) => page.waitForTimeout(ms);
const everywhere = async (page) => JSON.stringify(await page.evaluate(() => ({ l: { ...localStorage }, s: { ...sessionStorage }, h: location.href, c: document.cookie })));
const b64u = n => Buffer.alloc(n, 7).toString('base64url');
const T64 = 'ab'.repeat(32);                                   // a ticket (64 hex)
const ROW = { id: '11111111-1111-4111-8111-111111111111', name: 'Gina Test', email: 'gina@example.test', role: 'admin', plan: 'starter', status: 'active', parent_admin_id: null, extra_seats: 0 };
const baseStatus0 = () => ({ ok: true, state: 'none', is_owner: false, require_2fa: false, plan_allows: true, totp: false, totp_ready: true, passkeys: [], recovery_codes_left: 0, identities: [], providers: { google: true, apple: true } });
const noKey = s => !/\b(ss|auth|msg|profile|common)\.[a-zA-Z][a-zA-Z.]*\b/.test(s);
const CODES = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-JKL${i}-MNPQ`.replace('0', 'X'));
const sessionJs = (token, extra = {}) => `try{ sessionStorage.setItem('pc_sess', JSON.stringify(${JSON.stringify({ id: ROW.id, name: ROW.name, email: ROW.email, role: 'admin', plan: 'starter', token, ...extra })})); }catch(e){}`;
const stubs = page => page.evaluate(() => { window.refreshCache = async () => {}; window.renderDashboard = () => {}; });
const infoMfa = (methods = { totp: true, passkey: false, recovery: true }) => ({ status: 200, body: { ok: true, purpose: 'mfa', may_enroll: false, needs_email_code: false, methods } });
const infoEnroll = (may) => ({ status: 200, body: { ok: true, purpose: 'enroll', may_enroll: may, needs_email_code: !may, methods: { totp: true, passkey: true, recovery: false } } });

for (const lang of ['en', 'fr']) {
  console.log(`\n── ${lang.toUpperCase()} ──────────────────────────────`);

  // ═══ 1. password sign-in on an account with a second step ═══
  {
    const t = await open(lang);
    const TOK = 'sessTok_' + 'A'.repeat(32);
    t.world.ownRow = { _token: TOK, row: ROW };
    t.world.mint = b => b.p_pass === 'right-password' ? { ok: false, mfa_required: true, enroll: false, ticket: T64 } : { ok: false };
    t.world.verify = () => { throw new Error('verify_admin_login must not be called'); };
    t.world.authAnswer = b => b.action === 'ticket_info' ? infoMfa() : b.action === 'second_step' ? { status: 401, body: { ok: false, error: 'refused' } } : { status: 401, body: { ok: false, error: 'refused' } };
    await stubs(t.page);
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; document.getElementById('rememberMe').checked = true; doLogin(); });
    await waitWin(t.page); await waitSel(t.page, '#ssCode');
    ok('a right password on a two-step account opens the second-step window, nobody signed in', await winOpen(t.page) && !(await sess(t.page)).local && !(await sess(t.page)).session);
    ok('the window asked the server about THIS ticket, and nothing else', callsOf(t, 'ticket_info').length === 1 && callsOf(t, 'ticket_info')[0].ticket === T64 && Object.keys(callsOf(t, 'ticket_info')[0]).sort().join() === 'action,ticket');
    ok('the password was cleared from the sign-in form', (await t.page.evaluate(() => document.getElementById('loginPass').value)) === '');
    ok('verify_admin_login was never called (it must not tell a stranger anything about a two-step account)', !t.world.rpcNames.includes('verify_admin_login'));
    ok('the window is worded, with no raw translation key', noKey(await text(t.page, 'ssBody')) && (lang === 'fr' ? /6 chiffres/ : /6-digit/).test(await text(t.page, 'ssBody')), (await text(t.page, 'ssBody')).slice(0, 80));
    ok('the ticket is nowhere in storage, cookies or the address', !(await everywhere(t.page)).includes(T64));
    // malformed codes are not sent
    for (const bad of ['12345', '1234567', 'abcdef', '12 34 5x', '']) {
      await setVal(t.page, 'ssCode', bad); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 80);
    }
    ok('codes that are not 6 digits are never sent', callsOf(t, 'second_step').length === 0);
    // a wrong code
    await setVal(t.page, 'ssCode', '123 456'); await t.page.evaluate(() => ssSubmit());
    await t.page.waitForFunction(() => /\bssErr|msg error/.test(document.getElementById('ssBody').innerHTML), null, { timeout: 8000 });
    const c1 = callsOf(t, 'second_step')[0] || {};
    ok('the code goes with the ticket and the method, spaces removed, nothing else', c1.ticket === T64 && c1.method === 'totp' && c1.code === '123456' && Object.keys(c1).sort().join() === 'action,code,method,ticket', JSON.stringify(c1));
    ok('a wrong code is explained, the window stays, nobody is signed in', await winOpen(t.page) && /refused|n’a pas fonctionné|did not work/.test(await text(t.page, 'ssBody')) && !(await sess(t.page)).local && !(await sess(t.page)).session);
    // recovery code
    await t.page.evaluate(() => ssSetMethod('recovery')); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '  abcd-efgh-jklm-npqr '); await t.page.evaluate(() => ssSubmit()); await settle(t.page);
    const c2 = callsOf(t, 'second_step')[1] || {};
    ok('a recovery code is sent as typed (trimmed), with its own method', c2.method === 'recovery' && c2.code === 'abcd-efgh-jklm-npqr' && c2.ticket === T64);
    // locked
    t.world.authAnswer = b => b.action === 'second_step' ? { status: 429, body: { ok: false, error: 'locked' } } : infoMfa();
    await setVal(t.page, 'ssCode', 'ABCD-EFGH-JKLM-NPQR'); await t.page.evaluate(() => ssSubmit()); await settle(t.page);
    ok('"locked" is explained in our words and the window stays', await winOpen(t.page) && (lang === 'fr' ? /Trop d’essais/ : /Too many tries/).test(await text(t.page, 'ssBody')));
    // the right code (stay logged in was ticked)
    t.world.authAnswer = b => b.action === 'second_step' ? { status: 200, body: { ok: true, session_token: TOK, admin_id: ROW.id } } : infoMfa();
    await t.page.evaluate(() => ssSetMethod('totp')); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '654321'); await t.page.evaluate(() => ssSubmit());
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    const s = await sess(t.page), kept = JSON.parse(s.local || 'null');
    ok('the right code signs in, where "Stay logged in" says', !!kept && kept.token === TOK && kept.id === ROW.id && !s.session);
    ok('the window is closed and empty', !(await winOpen(t.page)) && (await t.page.evaluate(() => document.getElementById('ssBody').innerHTML)) === '');
    ok('ticket, code and session token went only to our own server', t.world.requests.filter(r => (r.url + r.body).includes(T64) || (r.url + r.body).includes(TOK)).every(r => r.url.startsWith('https://uziwymrwaeojhqaagqcm.supabase.co/')));
    ok('the ticket is still nowhere in storage or the address', !(await everywhere(t.page)).includes(T64));
    ok('no page errors (password + second step)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  // a wrong password: counted once, never opens the window
  {
    const t = await open(lang);
    t.world.mint = () => ({ ok: false });
    t.world.verify = () => [];
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'wrong'; doLogin(); });
    await settle(t.page, 500);
    ok('a wrong password asks the session door once, never the other login function, and opens no window', t.world.rpcNames.filter(n => n === 'mint_admin_session').length === 1 && !t.world.rpcNames.includes('verify_admin_login') && !(await winOpen(t.page)));
    ok('and says so, with the hint about too many tries', (lang === 'fr' ? /ratés|suspendent/ : /wrong tries|pause/).test(await text(t.page, 'loginMsg')) && noKey(await text(t.page, 'loginMsg')));
    await t.close();
  }
  // an ordinary account (no second step) signs in as before, and a session is never left behind for a pending invitation
  {
    const t = await open(lang);
    const TOK = 'sessTok_' + 'B'.repeat(32);
    t.world.ownRow = { _token: TOK, row: ROW };
    t.world.mint = b => b.p_pass === 'right-password' ? { ok: true, session_token: TOK, admin_id: ROW.id } : { ok: false };
    t.world.verify = b => b.p_pass === 'right-password' ? [{ ...ROW, status: 'active', last_login: null }] : [];
    await stubs(t.page);
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; doLogin(); });
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    ok('an account without a second step signs in as before, with no window', !(await winOpen(t.page)) && JSON.parse((await sess(t.page)).session || 'null')?.token === TOK && callsOf(t, 'ticket_info').length === 0);
    await t.close();
    const p = await open(lang);
    p.world.mint = () => ({ ok: true, session_token: TOK, admin_id: ROW.id });
    p.world.verify = () => [{ ...ROW, status: 'pending_invite' }];
    await p.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'x'; doLogin(); });
    await p.page.waitForFunction(() => currentPage === 'setpassword', null, { timeout: 8000 });
    await settle(p.page, 200);
    ok('a pending invitation goes to "set your password"; the session the door gave is ended, none is kept', p.world.rpcNames.includes('admin_logout') && !(await sess(p.page)).session && !(await sess(p.page)).local);
    await p.close();
  }

  // ═══ 2. passkey as the second step ═══
  {
    const t = await open(lang);
    const TOK = 'sessTok_' + 'C'.repeat(32);
    t.world.ownRow = { _token: TOK, row: ROW };
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = b => {
      if (b.action === 'ticket_info') return infoMfa({ totp: false, passkey: true, recovery: true });
      if (b.action === 'passkey_options') return { status: 200, body: { ok: true, kind: 'get', publicKey: { challenge: b64u(32), rpId: 'punchclock.ca', userVerification: 'required', allowCredentials: [{ type: 'public-key', id: b64u(16) }] } } };
      if (b.action === 'second_step') return { status: 200, body: { ok: true, session_token: TOK, admin_id: ROW.id } };
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    await stubs(t.page);
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; doLogin(); });
    await waitWin(t.page);
    await t.page.waitForFunction(() => { const b = document.querySelector('#ssBody .btn-primary'); return b && !b.disabled; }, null, { timeout: 8000 });
    ok('with only a passkey available, the passkey is offered first and the challenge is fetched ahead', callsOf(t, 'passkey_options').length === 1 && callsOf(t, 'passkey_options')[0].ticket === T64);
    ok('nothing was asked of the device before the click', (await t.page.evaluate(() => __wa.gets.length)) === 0);
    // a cancelled passkey window
    await t.page.evaluate(() => { __wa.fail = 'NotAllowedError'; });
    await t.page.evaluate(() => ssPkClick());
    await waitText(t.page, 'ssBody', lang === 'fr' ? /n’a pas été utilisée/ : /was not used/);
    await t.page.waitForFunction(() => { const b = document.querySelector('#ssBody .btn-primary'); return b && !b.disabled; }, null, { timeout: 8000 });
    ok('a cancelled passkey is explained and a new challenge is fetched (each is used once)', callsOf(t, 'passkey_options').length === 2 && callsOf(t, 'second_step').length === 0 && !(await sess(t.page)).session);
    await t.page.evaluate(() => { __wa.fail = null; });
    await t.page.evaluate(() => ssPkClick());
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    const g = await t.page.evaluate(() => __wa.gets.at(-1)), c = callsOf(t, 'second_step')[0] || {};
    ok('the device is asked with our challenge and only the passkeys the server named', g.challenge === 32 && g.rp === 'punchclock.ca' && g.allow.length === 1 && g.allow[0] === 16, JSON.stringify(g));
    ok('the answer goes to the server in the shape it reads, without any code', c.method === 'passkey' && c.ticket === T64 && c.credential?.id === 'Y3JlZC1pZC0x' && c.credential.response.clientDataJSON === Buffer.alloc(8, 3).toString('base64url')
      && c.credential.response.authenticatorData === Buffer.alloc(37, 4).toString('base64url') && c.credential.response.signature === Buffer.alloc(70, 5).toString('base64url') && !('code' in c), JSON.stringify(c).slice(0, 200));
    ok('signed in', JSON.parse((await sess(t.page)).session || 'null')?.token === TOK);
    await t.close();
  }

  // ═══ 3. an admin who must set it up (owner requires it), by password: mailbox code first ═══
  {
    const t = await open(lang, { before: "try{ localStorage.setItem('pc_kiosk_ever','1'); }catch(e){}" });
    const TOK = 'sessTok_' + 'D'.repeat(32);
    const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    let stage = 0;
    t.world.ownRow = { _token: TOK, row: ROW };
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: true, ticket: T64 });
    t.world.authAnswer = b => {
      if (b.action === 'ticket_info') return infoEnroll(stage >= 2);
      if (b.action === 'enroll_email_send') { stage = Math.max(stage, 1); return { status: 200, body: { ok: true } }; }
      if (b.action === 'enroll_email_check') { if (b.code === '12345678') { stage = 2; return { status: 200, body: { ok: true } }; } return { status: 401, body: { ok: false, error: 'refused' } }; }
      if (b.action === 'enroll_totp_begin') return { status: 200, body: { ok: true, secret: SECRET, otpauth_uri: 'otpauth://not-used-by-the-page' } };
      if (b.action === 'second_step') return { status: 200, body: { ok: true, session_token: TOK, admin_id: ROW.id, recovery_codes: CODES } };
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    await stubs(t.page);
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; doLogin(); });
    await waitWin(t.page); await waitSel(t.page, '#ssBody .btn-primary');
    ok('a required set-up starts with the mailbox: one button, no method yet, no authenticator key asked for', callsOf(t, 'enroll_email_send').length === 0 && callsOf(t, 'enroll_totp_begin').length === 0 && (lang === 'fr' ? /courriel/ : /Email me/).test(await text(t.page, 'ssBody')));
    await t.page.evaluate(() => ssMailSend()); await waitSel(t.page, '#ssCode');
    ok('the mail is requested for this ticket only', callsOf(t, 'enroll_email_send').length === 1 && callsOf(t, 'enroll_email_send')[0].ticket === T64 && Object.keys(callsOf(t, 'enroll_email_send')[0]).sort().join() === 'action,ticket');
    ok('the mailbox code field is there, and there is no "resend" (one code per ticket)', !(await t.page.evaluate(() => /resend|renvoy/i.test(document.getElementById('ssBody').innerText))));
    await setVal(t.page, 'ssCode', '1234567'); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 100);
    ok('a mailbox code that is not 8 digits is not sent', callsOf(t, 'enroll_email_check').length === 0);
    await setVal(t.page, 'ssCode', '00000000'); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 300);
    ok('a wrong mailbox code is refused, no method is offered', callsOf(t, 'enroll_email_check').length === 1 && !(await t.page.evaluate(() => /ssChoose/.test(document.getElementById('ssBody').innerHTML))));
    await setVal(t.page, 'ssCode', '12345678'); await t.page.evaluate(() => ssSubmit());
    await t.page.waitForFunction(() => /ssChoose/.test(document.getElementById('ssBody').innerHTML), null, { timeout: 8000 });
    ok('the right mailbox code leads to the choice of method', callsOf(t, 'enroll_email_check')[1].code === '12345678' && callsOf(t, 'ticket_info').length === 2);
    await t.page.evaluate(() => ssChoose('totp')); await waitSel(t.page, '#ssQr canvas');
    // the QR code must be what an authenticator app reads: scan it
    const img = await t.page.evaluate(() => { const c = document.querySelector('#ssQr canvas'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height); return { w: c.width, h: c.height, data: Array.from(d.data) }; });
    const scanned = jsQR(Uint8ClampedArray.from(img.data), img.w, img.h);
    ok('the QR code decodes to an otpauth address with the key and the sign-in address', scanned?.data === `otpauth://totp/PunchClock%20Crew:gina%40example.test?secret=${SECRET}&issuer=PunchClock%20Crew`, scanned?.data);
    ok('the key is also shown as text, in groups, for people who cannot scan', (await text(t.page, 'ssKey')) === 'JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP');
    ok('the QR canvas has a label that is not about the kiosk', !/kiosk/i.test(await t.page.evaluate(() => document.querySelector('#ssQr canvas').getAttribute('aria-label') || '')));
    await setVal(t.page, 'ssCode', '654321'); await t.page.evaluate(() => ssSubmit());
    await waitSel(t.page, '#ssCodes');
    const c = callsOf(t, 'second_step')[0] || {};
    ok('the first code finishes the set-up on the same ticket', c.method === 'totp' && c.code === '654321' && c.ticket === T64);
    ok('the ten recovery codes are shown, and nobody is signed in until they are acknowledged', (await t.page.evaluate(() => document.querySelectorAll('#ssCodes span').length)) === 10 && !(await sess(t.page)).local && !(await sess(t.page)).session);
    ok('the recovery codes are in the window only, not in storage or the address', !(await everywhere(t.page)).includes('ABCD-EFGH'));
    ok('there is no way to dismiss the codes without acknowledging them (no Cancel, backdrop ignored)', (await t.page.evaluate(() => document.querySelectorAll('#ssBody button[onclick="ssCancel()"]').length)) === 0 && await (async () => { await t.page.mouse.click(5, 5); return winOpen(t.page); })());
    ok('"Continue" is off until "I saved these codes" is ticked', await t.page.evaluate(() => document.getElementById('ssCodesGo').disabled === true));
    await t.page.evaluate(() => ssCodesDone()); await settle(t.page, 250);
    ok('calling "continue" without the tick changes nothing: still in the window, nobody signed in', await winOpen(t.page) && !(await sess(t.page)).session && !(await sess(t.page)).local && (await t.page.evaluate(() => currentPage)) === 'login');
    await t.page.evaluate(() => { const c = document.getElementById('ssSaved'); c.checked = true; c.dispatchEvent(new Event('change')); });
    ok('ticked: "Continue" is on', await t.page.evaluate(() => document.getElementById('ssCodesGo').disabled === false));
    await t.page.evaluate(() => document.getElementById('ssCodesGo').click());
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    ok('then, and only then, the session is kept', JSON.parse((await sess(t.page)).session || 'null')?.token === TOK);
    ok('the window is gone and nothing of the codes or the key stays in the page', !(await winOpen(t.page)) && !(await t.page.evaluate(() => document.documentElement.innerHTML.includes('ABCD-EFGH') || document.documentElement.innerHTML.includes('JBSWY3DP'))));
    ok('a password sign-in lifts the "was a clock-in tablet" mark (the Google and Apple buttons may come back)', (await t.page.evaluate(() => localStorage.getItem('pc_kiosk_ever'))) === null);
    ok('no page errors (set-up at sign-in)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  // the same, with a passkey (Google as the first step: no mailbox code needed)
  {
    const t = await open(lang);
    const TOK = 'sessTok_' + 'E'.repeat(32);
    t.world.ownRow = { _token: TOK, row: ROW };
    t.world.authAnswer = b => {
      if (b.action === 'provider_signin') return { status: 200, body: { ok: false, mfa_required: true, enroll: true, ticket: T64 } };
      if (b.action === 'ticket_info') return infoEnroll(true);
      if (b.action === 'passkey_options') return { status: 200, body: { ok: true, kind: 'create', publicKey: { challenge: b64u(32), rp: { id: 'punchclock.ca', name: 'PunchClock Crew' }, user: { id: b64u(16), name: 'gina@example.test', displayName: 'Gina' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { userVerification: 'required' }, attestation: 'none', excludeCredentials: [] } } };
      if (b.action === 'second_step') return { status: 200, body: { ok: true, session_token: TOK, admin_id: ROW.id, recovery_codes: CODES } };
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    await stubs(t.page);
    await t.page.evaluate(() => navigate('login'));
    await t.page.waitForFunction(() => window.__g && __g.cfg, null, { timeout: 8000 });
    await t.page.evaluate(() => { __g.cfg.callback({ credential: 'eyJhbGciOiJSUzI1NiJ9.' + btoa('{"sub":"x"}') + '.c2ln' }); });
    await waitWin(t.page); await waitSel(t.page, '#ssBody .btn-primary');
    ok('Google first, set-up needed: straight to the choice of method (no mailbox code)', callsOf(t, 'enroll_email_send').length === 0 && /ssChoose/.test(await t.page.evaluate(() => document.getElementById('ssBody').innerHTML)));
    await t.page.evaluate(() => ssChoose('passkey'));
    await t.page.waitForFunction(() => { const b = document.querySelector('#ssBody .btn-primary'); return b && !b.disabled && /ssPkClick/.test(b.outerHTML); }, null, { timeout: 8000 });
    await t.page.evaluate(() => ssPkClick());
    await waitSel(t.page, '#ssCodes');
    const made = await t.page.evaluate(() => __wa.creates.at(-1)), c = callsOf(t, 'second_step')[0] || {};
    ok('the device is asked to create a key for our site with our challenge and the user from the server', made.challenge === 32 && made.rp === 'punchclock.ca' && made.userId === 16 && made.uv === 'required', JSON.stringify(made));
    ok('the new key goes to the server with its transports', c.method === 'passkey' && c.credential?.response?.attestationObject === Buffer.alloc(12, 2).toString('base64url') && c.credential.response.transports?.[0] === 'internal');
    await t.page.evaluate(() => { document.getElementById('ssSaved').click(); document.getElementById('ssCodesGo').click(); });
    await t.page.waitForFunction(() => currentPage === 'dashboard', null, { timeout: 8000 });
    ok('signed in after the codes were acknowledged', JSON.parse((await sess(t.page)).session || 'null')?.token === TOK);
    await t.close();
  }
  // a window that is closed must not let a late answer sign anybody in
  {
    const t = await open(lang);
    const TOK = 'sessTok_' + 'F'.repeat(32);
    t.world.ownRow = { _token: TOK, row: ROW };
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = b => b.action === 'ticket_info' ? infoMfa() : { status: 200, delay: 700, body: { ok: true, session_token: TOK, admin_id: ROW.id } };
    await stubs(t.page);
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; doLogin(); });
    await waitWin(t.page); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '111111'); await t.page.evaluate(() => { ssSubmit(); });   // not awaited: the answer is on its way
    await settle(t.page, 150);
    ok('(the code is on its way)', callsOf(t, 'second_step').length === 1 && await winOpen(t.page));
    await t.page.evaluate(() => ssCancel());
    await settle(t.page, 1200);
    ok('cancel, then the late answer arrives: nobody is signed in and the window stays closed', !(await sess(t.page)).session && !(await sess(t.page)).local && !(await winOpen(t.page)) && (await t.page.evaluate(() => currentPage)) === 'login');
    ok('no page errors (late answer)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  // the ticket is dead (expired, used): said clearly, in the sign-in page
  {
    const t = await open(lang);
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = () => ({ status: 401, body: { ok: false, error: 'refused' } });
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; doLogin(); });
    await waitText(t.page, 'loginMsg', lang === 'fr' ? /trop de temps/ : /too long/);
    ok('a ticket the server does not know: the window closes and the page says to sign in again', !(await winOpen(t.page)) && !(await sess(t.page)).session);
    await t.close();
  }
  // markup in what the server says is never shown as markup; the server sends no wording of its own to the window
  {
    const t = await open(lang);
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = b => b.action === 'ticket_info' ? infoMfa() : { status: 400, body: { ok: false, error: '<img src=x onerror=window.__x=1>', message: '<b>boo</b>' } };
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; doLogin(); });
    await waitWin(t.page); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '222222'); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 400);
    ok('server text is never drawn: no element from it, no script run', (await t.page.evaluate(() => window.__x)) === undefined && !(await t.page.evaluate(() => /<img|boo/.test(document.getElementById('ssBody').innerHTML))));
    await t.close();
  }

  // ═══ 3b. things the security review asked for ═══
  {
    // a right answer that arrives after Cancel: nobody is signed in AND the session the server gave is ended
    const t = await open(lang);
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = b => b.action === 'ticket_info' ? infoMfa() : { status: 200, delay: 600, body: { ok: true, session_token: 'sessTok_' + 'Z'.repeat(32), admin_id: ROW.id } };
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'right-password'; doLogin(); });
    await waitWin(t.page); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '111111'); await t.page.evaluate(() => { ssSubmit(); });
    await settle(t.page, 150); await t.page.evaluate(() => ssCancel()); await settle(t.page, 1000);
    ok('a session the server gave to a closed window is ended at once, not left alive for 30 days', t.world.rpcNames.includes('admin_logout') && t.world.dbCalls.some(c => c.url.includes('admin_logout') && c.body.p_token === 'sessTok_' + 'Z'.repeat(32)));
    await t.close();
  }
  {
    // a session minted by the password door, then an error before the page kept it: ended
    const t = await open(lang);
    const TOK = 'sessTok_' + 'Y'.repeat(32);
    t.world.mint = () => ({ ok: true, session_token: TOK, admin_id: ROW.id });
    await t.page.evaluate(() => { const o = DB.rpc; DB.rpc = function (n, a) { if (n === 'verify_admin_login') throw new Error('boom'); return o.call(DB, n, a); }; });
    await t.page.evaluate(() => { navigate('login'); document.getElementById('loginEmail').value = 'gina@example.test'; document.getElementById('loginPass').value = 'x'; doLogin(); });
    await settle(t.page, 600);
    ok('an error after the session was minted ends that session and keeps nothing', t.world.dbCalls.some(c => c.url.includes('admin_logout') && c.body.p_token === TOK) && !(await sess(t.page)).session && !(await sess(t.page)).local);
    await t.close();
  }
  {
    // the invitation road with no answer from the session door: back to the login page, never a half signed-in page
    const t = await open(lang);
    t.world.mint = () => ({ ok: false });
    await t.page.evaluate(() => { pendingInviteAdmin = { id: '11111111-1111-4111-8111-111111111111', email: 'gina@example.test', name: 'G', _tmp: 'x' }; navigate('setpassword'); document.getElementById('setpassNew').value = 'longenough1'; document.getElementById('setpassConfirm').value = 'longenough1'; doSetInvitePassword(); });
    await t.page.waitForFunction(() => currentPage === 'login', null, { timeout: 8000 });
    ok('no session token from the door: the person is sent to the login page and nothing is stored', !(await sess(t.page)).session && !(await sess(t.page)).local);
    await t.close();
  }
  {
    // a FIRST second step cuts that person's own AI apps (server side); the window says so, and only when it happened
    const t = await open(lang);
    const note = await t.page.evaluate(() => t('ss.r.ai'));
    ok('the AI-apps note exists in this language and names Claude and ChatGPT', note.includes('Claude') && note.includes('ChatGPT') && note !== 'ss.r.ai', note);
    await t.page.evaluate(() => { ssAcctAnswer(ssNew('acct', { stage: 'totp-setup' }), { data: { ok: true, recovery_codes: ['ABCD-EFGH-JKLM-NPQR'], ai_disconnected: 2 } }, 'ss.done.totp'); ssOpen(); });
    ok('after a first authenticator in My Profile the codes window says the AI apps were disconnected', (await text(t.page, 'ssBody')).includes(note));
    await t.page.evaluate(() => { ssSigninAnswer(ssNew('signin', { stage: 'totp-setup', kind: 'signin' }), { data: { ok: true, session_token: 'a'.repeat(64), admin_id: '11111111-1111-4111-8111-111111111111', recovery_codes: ['ABCD-EFGH-JKLM-NPQR'], ai_disconnected: 1 } }); ssOpen(); });
    ok('the same after a set-up at sign-in', (await text(t.page, 'ssBody')).includes(note));
    await t.page.evaluate(() => { ssAcctAnswer(ssNew('acct', { stage: 'totp-setup' }), { data: { ok: true, recovery_codes: ['ABCD-EFGH-JKLM-NPQR'], ai_disconnected: 0 } }, 'ss.done.totp'); ssOpen(); });
    ok('with nothing disconnected the window says nothing about AI apps', !(await text(t.page, 'ssBody')).includes(note));
    await t.page.evaluate(() => { ssAcctAnswer(ssNew('acct', { stage: 'totp-setup' }), { data: { ok: true, recovery_codes: ['ABCD-EFGH-JKLM-NPQR'], ai_disconnected: '<b>x</b>' } }, 'ss.done.totp'); ssOpen(); });
    ok('a junk count from the server is ignored, never shown', !(await text(t.page, 'ssBody')).includes(note) && !(await t.page.evaluate(() => document.getElementById('ssBody').innerHTML.includes('<b>x</b>'))));
    await t.close();
  }
  {
    // sign-out forgets the two-step state; the print tab closes itself; the card is blank while it loads
    const st = { ...baseStatus0(), is_owner: true, state: 'enrolled', totp: true, team: [{ id: '44444444-4444-4444-8444-444444444444', name: 'Mia Manager', email: 'mia@example.test', role: 'manager', status: 'active', two_step: true }] };
    const t = await open(lang, { before: sessionJs('sessTok_' + 'W'.repeat(32)) });
    t.world.authAnswer = b => b.action === 'security_status' ? { status: 200, body: st } : { status: 401, body: { ok: false, error: 'refused' } };
    await t.page.evaluate(() => { ssOwnerLoad(); });
    await t.page.waitForFunction(() => document.getElementById('teamSecurity').innerHTML.length > 50, null, { timeout: 8000 });
    await t.page.evaluate(() => { ssNew('acct', { stage: 'codes', codes: ['ABCD-EFGH-JKLM-NPQR'] }); ssOpen(); ssRender(); });
    ok('(the owner card and a window with recovery codes are on screen)', (await text(t.page, 'teamSecurity')).includes('Mia Manager') && /ABCD-EFGH/.test(await text(t.page, 'ssBody')));
    await t.page.evaluate(() => { logout(); });
    await settle(t.page, 300);
    ok('sign-out empties the owner card, the profile section and the window (codes included)', (await t.page.evaluate(() => document.getElementById('teamSecurity').innerHTML)) === '' && (await t.page.evaluate(() => document.getElementById('ssBody').innerHTML)) === '' && !(await winOpen(t.page)) && !(await t.page.evaluate(() => document.documentElement.innerHTML.includes('Mia Manager') || document.documentElement.innerHTML.includes('ABCD-EFGH'))));
    await t.page.evaluate(() => { window.open = () => { const w = { document: { write() {}, close() {} }, focus() {}, print() { if (w.onafterprint) w.onafterprint(); }, close() { w.closedByPage = true; } }; window.__w = w; return w; }; ssNew('acct', { stage: 'codes', codes: ['ABCD-EFGH-JKLM-NPQR'] }); ssPrintCodes(); });
    ok('the tab opened to print the codes closes itself after printing', await t.page.evaluate(() => window.__w && window.__w.closedByPage === true));
    await t.close();
  }
  {
    // the owner switch answered with a server error: the owner is told the truth and the card is reloaded
    const st = { ...baseStatus0(), is_owner: true, state: 'enrolled', totp: true, team: [] };
    const t = await open(lang, { before: sessionJs('sessTok_' + 'V'.repeat(32)) });
    t.world.authAnswer = b => b.action === 'security_status' ? { status: 200, body: st } : b.action === 'stepup' ? { status: 200, body: { ok: true, stepup: 'st.o' } } : b.action === 'set_require_2fa' ? { status: 503, body: { ok: false, error: 'unavailable' } } : { status: 401, body: { ok: false, error: 'refused' } };
    await t.page.evaluate(() => { ssOwnerLoad(); });
    await t.page.waitForFunction(() => document.getElementById('teamSecurity').innerHTML.length > 50, null, { timeout: 8000 });
    const n0 = callsOf(t, 'security_status').length;
    await t.page.evaluate(() => ssOwnerRequire(true)); await waitWin(t.page); await t.page.evaluate(() => ssConfirmGo()); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '123456'); await t.page.evaluate(() => ssSubmit()); await waitWin(t.page, false);
    await t.page.waitForFunction(() => document.getElementById('ssOwnMsg') && document.getElementById('ssOwnMsg').innerText.length > 0, null, { timeout: 8000 });
    ok('a server error on "require": the card is reloaded from the server and the message says to check the switch and turn it off and on', callsOf(t, 'security_status').length > n0 && (lang === 'fr' ? /désactivez-le puis réactivez-le/ : /turn it off and on again/).test(await text(t.page, 'ssOwnMsg')));
    await t.close();
  }

  // ═══ 4. My Profile, "Two-step sign-in" ═══
  const TOKEN = 'sessTok_' + 'P'.repeat(32), SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const baseStatus = (o = {}) => ({ ok: true, state: 'none', is_owner: false, require_2fa: false, plan_allows: true, totp: false, totp_ready: true, passkeys: [], recovery_codes_left: 0, identities: [], providers: { google: true, apple: true }, ...o });
  const openProfile = async (t) => { await t.page.evaluate(() => { window.refreshCache = async () => {}; openProfile(); }); await t.page.waitForFunction(() => document.getElementById('ssProf').style.display !== 'none' && document.querySelectorAll('#ssProfBody .prov-row').length > 0, null, { timeout: 8000 }); };
  {
    // set up an authenticator from My Profile (an account with a password and no second step yet)
    const st = baseStatus();
    const t = await open(lang, { before: sessionJs(TOKEN) });
    t.world.authAnswer = b => {
      if (b.action === 'security_status') return { status: 200, body: st };
      if (b.action === 'stepup') return b.method === 'password' && b.password === 'right-password' ? { status: 200, body: { ok: true, stepup: 'st.1' } } : { status: 401, body: { ok: false, error: 'refused' } };
      if (b.action === 'totp_setup_begin') return b.stepup === 'st.1' ? { status: 200, body: { ok: true, secret: SECRET } } : { status: 401, body: { ok: false, error: 'stepup_required' } };
      if (b.action === 'totp_setup_confirm') {
        if (b.code !== '654321') return { status: 401, body: { ok: false, error: 'wrong_code' } };
        Object.assign(st, { state: 'enrolled', totp: true, recovery_codes_left: 10 });
        return { status: 200, body: { ok: true, recovery_codes: CODES, stepup: 'st.2' } };
      }
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    await openProfile(t);
    ok('the section lists the authenticator, passkeys and recovery codes, worded', noKey(await text(t.page, 'ssProf')) && (lang === 'fr' ? /Application d’authentification/ : /Authenticator app/).test(await text(t.page, 'ssProfBody')) && (await t.page.evaluate(() => document.querySelectorAll('#ssProfBody .prov-row').length)) === 3);
    ok('nothing but the status was asked for so far (once for this section, once for Connected accounts)', t.world.authCalls.length === 2 && t.world.authCalls.every(c => c.action === 'security_status' && c.session_token === TOKEN && Object.keys(c).sort().join() === 'action,session_token'));
    await t.page.evaluate(() => ssProfTotp()); await waitSel(t.page, '#ssPw');
    ok('setting up starts with "confirm it is you" (password, since there is no second step yet)', noKey(await text(t.page, 'ssBody')) && callsOf(t, 'totp_setup_begin').length === 0);
    await setVal(t.page, 'ssPw', 'wrong'); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 300);
    ok('a wrong password is refused, nothing is set up', callsOf(t, 'stepup').length === 1 && callsOf(t, 'totp_setup_begin').length === 0 && await winOpen(t.page));
    await setVal(t.page, 'ssPw', 'right-password'); await t.page.evaluate(() => ssSubmit()); await waitSel(t.page, '#ssQr canvas');
    const su = callsOf(t, 'stepup')[1] || {}, be = callsOf(t, 'totp_setup_begin')[0] || {};
    ok('the confirmation names the method and carries the session, nothing else', su.method === 'password' && su.password === 'right-password' && su.session_token === TOKEN && Object.keys(su).sort().join() === 'action,method,password,session_token', JSON.stringify(Object.keys(su)));
    ok('the set-up asks with the session and the fresh proof it was given', be.session_token === TOKEN && be.stepup === 'st.1' && Object.keys(be).sort().join() === 'action,session_token,stepup');
    ok('the password field is gone from the page once used', !(await t.page.evaluate(() => !!document.getElementById('ssPw'))));
    await setVal(t.page, 'ssCode', '000000'); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 300);
    ok('a wrong first code is explained, the key stays on screen', await visible(t.page, 'ssQr') && /refused|n’a pas fonctionné|did not work/.test(await text(t.page, 'ssBody')));
    await setVal(t.page, 'ssCode', '654321'); await t.page.evaluate(() => ssSubmit()); await waitSel(t.page, '#ssCodes');
    const co = callsOf(t, 'totp_setup_confirm').at(-1) || {};
    ok('the first code is confirmed with the session and the fresh proof', co.code === '654321' && co.stepup === 'st.1' && co.session_token === TOKEN);
    ok('the codes are shown once, and not kept in storage', (await t.page.evaluate(() => document.querySelectorAll('#ssCodes span').length)) === 10 && !(await everywhere(t.page)).includes('ABCD-EFGH'));
    await t.page.evaluate(() => { document.getElementById('ssSaved').click(); document.getElementById('ssCodesGo').click(); });
    await waitWin(t.page, false);
    await t.page.waitForFunction(() => /ssProfTotpRemove/.test(document.getElementById('ssProfBody').innerHTML), null, { timeout: 8000 });
    ok('done: the window is gone and empty, the section shows the authenticator as on, with a success line', (await t.page.evaluate(() => document.getElementById('ssBody').innerHTML)) === '' && /set up|configurée/i.test(await text(t.page, 'ssProfMsg')));
    ok('nothing of the codes or the key stays in the page', !(await t.page.evaluate(() => document.documentElement.innerHTML.includes('ABCD-EFGH') || document.documentElement.innerHTML.includes('JBSWY3DP'))));
    ok('no page errors (profile set-up)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  {
    // below Starter: locked in the page (the server refuses it as well)
    const t = await open(lang, { before: sessionJs(TOKEN, { plan: 'free' }) });
    t.world.authAnswer = b => b.action === 'security_status' ? { status: 200, body: baseStatus({ plan_allows: false }) } : { status: 401, body: { ok: false, error: 'refused' } };
    await openProfile(t);
    ok('Free plan: a locked card with "See plans", no way to start a set-up', !/ssProfTotp\(|ssProfPasskeyAdd/.test(await t.page.evaluate(() => document.getElementById('ssProfBody').innerHTML)) && /showUpgradePlans/.test(await t.page.evaluate(() => document.getElementById('ssProfBody').innerHTML)) && (lang === 'fr' ? /Débutant/ : /Starter/).test(await text(t.page, 'ssProfBody')));
    await t.page.evaluate(() => ssProfTotp()); await settle(t.page, 200);
    ok('even if the set-up is called anyway, only the status is asked (the server would refuse the rest)', callsOf(t, 'totp_setup_begin').length === 0);
    await t.close();
  }
  {
    // an account that already has a second step: it is the second step that confirms a change
    const st = baseStatus({ state: 'enrolled', totp: true, recovery_codes_left: 7, passkeys: [{ id: '33333333-3333-4333-8333-333333333333', label: null, created_at: '2026-11-20T12:00:00Z', last_used_at: null }] });
    const t = await open(lang, { before: sessionJs(TOKEN) });
    let removeAnswer = { status: 409, body: { ok: false, error: 'required' } };
    t.world.authAnswer = b => {
      if (b.action === 'security_status') return { status: 200, body: st };
      if (b.action === 'stepup') return b.method === 'totp' && b.code === '123456' ? { status: 200, body: { ok: true, stepup: 'st.t' } } : b.method === 'recovery' && b.code === 'ABCD-EFGH-JKLM-NPQR' ? { status: 200, body: { ok: true, stepup: 'st.r' } } : { status: 401, body: { ok: false, error: 'refused' } };
      if (b.action === 'totp_remove') return removeAnswer;
      if (b.action === 'recovery_regenerate') return { status: 200, body: { ok: true, recovery_codes: CODES } };
      if (b.action === 'passkey_register_options') return { status: 200, body: { ok: true, kind: 'create', ticket: T64, publicKey: { challenge: b64u(32), rp: { id: 'punchclock.ca', name: 'PunchClock Crew' }, user: { id: b64u(16), name: 'gina@example.test', displayName: 'Gina' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { userVerification: 'required' }, excludeCredentials: [{ type: 'public-key', id: b64u(16) }] } } };
      if (b.action === 'passkey_register') return { status: 200, body: { ok: true, passkey_id: 'x', stepup: 'st.t2' } };
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    await openProfile(t);
    ok('an enrolled account shows what it has: authenticator on, one passkey, the codes left', (lang === 'fr' ? /7 codes inutilisés/ : /7 unused codes/).test(await text(t.page, 'ssProfBody')) && (await t.page.evaluate(() => document.querySelectorAll('#ssProfBody button').length)) >= 4);
    // remove: confirm, then the second step (not the password)
    await t.page.evaluate(() => ssProfTotpRemove()); await waitWin(t.page);
    ok('removing asks to confirm first, and changes nothing yet', (lang === 'fr' ? /Retirer l’application/ : /Remove the authenticator/).test(await text(t.page, 'ssBody')) && callsOf(t, 'stepup').length === 0 && callsOf(t, 'totp_remove').length === 0);
    await t.page.evaluate(() => ssConfirmGo()); await waitSel(t.page, '#ssCode');
    ok('then it asks for the SECOND STEP, not the password', !(await t.page.evaluate(() => !!document.getElementById('ssPw'))) && (lang === 'fr' ? /6 chiffres|code de récupération/ : /authenticator app or a recovery code/).test(await text(t.page, 'ssBody')));
    await setVal(t.page, 'ssCode', '123456'); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 400);
    const r1 = callsOf(t, 'totp_remove')[0] || {};
    ok('the removal carries the fresh proof the second step gave', callsOf(t, 'stepup')[0].method === 'totp' && callsOf(t, 'stepup')[0].code === '123456' && r1.stepup === 'st.t' && r1.session_token === TOKEN);
    ok('"required" (the owner requires it): explained, and the authenticator is still listed', (lang === 'fr' ? /exige/ : /requires/).test(await text(t.page, 'ssBody')) && (await winOpen(t.page)));
    // the fresh proof ran out meanwhile: asked again, no scary message
    removeAnswer = { status: 401, body: { ok: false, error: 'stepup_required' } };
    await t.page.evaluate(() => ssCancel());
    await t.page.evaluate(() => ssProfTotpRemove()); await waitWin(t.page); await t.page.evaluate(() => ssConfirmGo()); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '123456'); await t.page.evaluate(() => ssSubmit()); await settle(t.page, 400);
    ok('a fresh proof that ran out sends the person back to confirm again', await winOpen(t.page) && await visible(t.page, 'ssCode') && (await t.page.evaluate(() => ssS().f.stage)) === 'fresh');
    await t.page.evaluate(() => ssCancel());
    // a recovery code confirms too
    await t.page.evaluate(() => ssProfCodes()); await waitWin(t.page); await t.page.evaluate(() => ssConfirmGo()); await waitSel(t.page, '#ssCode');
    await t.page.evaluate(() => ssSetMethod('recovery')); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', 'ABCD-EFGH-JKLM-NPQR'); await t.page.evaluate(() => ssSubmit()); await waitSel(t.page, '#ssCodes');
    ok('new recovery codes: confirm, recovery code as the proof, ten new codes shown once', callsOf(t, 'recovery_regenerate').at(-1)?.stepup === 'st.r' && (await t.page.evaluate(() => document.querySelectorAll('#ssCodes span').length)) === 10);
    await t.page.evaluate(() => ssCancel());
    // a stray click outside the window does not close it
    await t.page.evaluate(() => ssProfCodes()); await waitWin(t.page);
    await t.page.mouse.click(5, 5);
    ok('a click outside the window does not close it', await winOpen(t.page));
    await t.page.evaluate(() => ssCancel());
    // add a passkey
    await t.page.evaluate(() => ssProfPasskeyAdd()); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '123456'); await t.page.evaluate(() => ssSubmit());
    await t.page.waitForFunction(() => { const b = document.querySelector('#ssBody .btn-primary'); return b && !b.disabled && /ssPkClick/.test(b.outerHTML); }, null, { timeout: 8000 });
    const o = callsOf(t, 'passkey_register_options').at(-1) || {};
    ok('the passkey challenge is asked for only after the fresh proof, with it', o.stepup === 'st.t' && o.session_token === TOKEN);
    await t.page.evaluate(() => ssPkClick()); await waitWin(t.page, false);
    const made = await t.page.evaluate(() => __wa.creates.at(-1)), reg = callsOf(t, 'passkey_register').at(-1) || {};
    ok('the device is told which passkeys already exist (so it makes a new one)', made.exclude === 1 && made.rp === 'punchclock.ca');
    ok('the new passkey is registered with the ticket, the proof and the session', reg.ticket === T64 && reg.stepup === 'st.t' && reg.session_token === TOKEN && reg.credential?.id === 'Y3JlZC1pZC0x');
    ok('no page errors (profile changes)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  {
    // an account whose only second step is a passkey: the passkey is the confirmation
    const st = baseStatus({ state: 'enrolled', totp: false, recovery_codes_left: 5, passkeys: [{ id: '33333333-3333-4333-8333-333333333333', label: null, created_at: '2026-11-20T12:00:00Z', last_used_at: null }] });
    const t = await open(lang, { before: sessionJs(TOKEN) });
    t.world.authAnswer = b => {
      if (b.action === 'security_status') return { status: 200, body: st };
      if (b.action === 'stepup_passkey_options') return { status: 200, body: { ok: true, ticket: T64, publicKey: { challenge: b64u(32), rpId: 'punchclock.ca', userVerification: 'required', allowCredentials: [{ type: 'public-key', id: b64u(16) }] } } };
      if (b.action === 'stepup') return b.method === 'passkey' && b.ticket === T64 && b.credential?.id === 'Y3JlZC1pZC0x' ? { status: 200, body: { ok: true, stepup: 'st.k' } } : { status: 401, body: { ok: false, error: 'refused' } };
      if (b.action === 'recovery_regenerate') return { status: 200, body: { ok: true, recovery_codes: CODES } };
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    await openProfile(t);
    await t.page.evaluate(() => ssProfCodes()); await waitWin(t.page); await t.page.evaluate(() => ssConfirmGo());
    await t.page.waitForFunction(() => { const b = document.querySelector('#ssBody .btn-primary'); return b && !b.disabled && /ssPkClick/.test(b.outerHTML); }, null, { timeout: 8000 });
    ok('only a passkey: it is offered as the confirmation (no code field, no password), its challenge fetched ahead with the session', callsOf(t, 'stepup_passkey_options').length === 1 && callsOf(t, 'stepup_passkey_options')[0].session_token === TOKEN && !(await t.page.evaluate(() => !!document.getElementById('ssCode') || !!document.getElementById('ssPw'))));
    await t.page.evaluate(() => ssPkClick()); await waitSel(t.page, '#ssCodes');
    const sp = callsOf(t, 'stepup')[0] || {}, g = await t.page.evaluate(() => __wa.gets.at(-1));
    ok('the device is asked with the challenge and the passkeys the server named', g.challenge === 32 && g.allow.length === 1 && g.rp === 'punchclock.ca');
    ok('the passkey answer goes with the set-up ticket and the session, and no code', sp.method === 'passkey' && sp.ticket === T64 && sp.session_token === TOKEN && sp.credential?.response?.signature === Buffer.alloc(70, 5).toString('base64url') && !('code' in sp));
    ok('then the change itself carries the proof the passkey gave', callsOf(t, 'recovery_regenerate')[0]?.stepup === 'st.k');
    await t.close();
  }
  {
    // Google or Apple as the fresh proof for an account without a second step
    const st = baseStatus({ identities: [{ provider: 'google', email: 'gina@example.test' }] });
    const t = await open(lang, { before: sessionJs(TOKEN) });
    t.world.authAnswer = b => b.action === 'security_status' ? { status: 200, body: st } : b.action === 'stepup' && b.method === 'google' ? { status: 200, body: { ok: true, stepup: 'st.g' } } : b.action === 'totp_setup_begin' ? { status: 200, body: { ok: true, secret: SECRET } } : { status: 401, body: { ok: false, error: 'refused' } };
    await openProfile(t);
    await t.page.evaluate(() => ssProfTotp()); await waitSel(t.page, '#ssPw');
    await t.page.waitForFunction(() => window.__g && __g.slot === 'provGoogle-ss', null, { timeout: 8000 });
    ok('the connected Google account is offered as the proof; Apple (not connected) is not', await visible(t.page, 'provGoogle-ss') && !(await t.page.evaluate(() => /providerApple\('ss'\)/.test(document.getElementById('ssBody').innerHTML))));
    await t.page.evaluate(() => { __g.cfg.callback({ credential: 'eyJhbGciOiJSUzI1NiJ9.' + btoa('{"sub":"x"}') + '.c2ln' }); });
    await waitSel(t.page, '#ssQr canvas');
    const g = callsOf(t, 'stepup')[0] || {};
    ok('the Google proof is sent with the raw value, as the confirmation', g.method === 'google' && g.session_token === TOKEN && /^eyJ/.test(g.id_token) && /^[A-Za-z0-9_-]{16,128}$/.test(g.nonce || ''));
    ok('and the set-up goes on with the proof the server gave', callsOf(t, 'totp_setup_begin')[0].stepup === 'st.g');
    await t.close();
  }
  {
    // nothing happens in the demo, on another site, or when the server does not answer
    const t = await open(lang, { before: sessionJs(TOKEN) });
    t.world.authAnswer = () => ({ status: 503, body: { ok: false, error: 'unavailable' } });
    await t.page.evaluate(() => { window.refreshCache = async () => {}; openProfile(); }); await settle(t.page, 500);
    ok('server not answering: the section stays out of the way and the profile opens', !(await visible(t.page, 'ssProf')) && await visible(t.page, 'profileName') && t.errs.length === 0, t.errs.join(' / '));
    await t.close();
    const d = await open(lang, { before: sessionJs(TOKEN) });
    await d.page.evaluate(() => { window._demoMode = true; window.refreshCache = async () => {}; openProfile(); }); await settle(d.page, 300);
    ok('demo mode: no section, no call', !(await visible(d.page, 'ssProf')) && d.world.authCalls.length === 0);
    await d.close();
  }

  // ═══ 5. the owner's card on the Admins page ═══
  const U1 = '44444444-4444-4444-8444-444444444444', U2 = '55555555-5555-4555-8555-555555555555';
  const ownerStatus = (o = {}) => baseStatus({ state: 'enrolled', is_owner: true, totp: true, recovery_codes_left: 9, team: [
    { id: U1, name: 'Mia <img src=x onerror=window.__x=1>', email: 'mia@example.test', role: 'manager', status: 'active', two_step: true },
    { id: U2, name: 'Carl Coadmin', email: 'carl@example.test', role: 'admin', status: 'active', two_step: false }], ...o });
  const loadOwner = async (t) => { await t.page.evaluate(() => { ssOwnerLoad(); }); await t.page.waitForFunction(() => document.getElementById('teamSecurity').style.display !== 'none' && document.getElementById('teamSecurity').innerHTML.length > 50, null, { timeout: 8000 }); };
  {
    const st = ownerStatus();
    const t = await open(lang, { before: sessionJs(TOKEN) });
    t.world.authAnswer = b => {
      if (b.action === 'security_status') return { status: 200, body: st };
      if (b.action === 'stepup') return b.method === 'totp' && b.code === '123456' ? { status: 200, body: { ok: true, stepup: 'st.o' } } : { status: 401, body: { ok: false, error: 'refused' } };
      if (b.action === 'set_require_2fa') { st.require_2fa = b.on === true; return { status: 200, body: { ok: true, require_2fa: b.on === true, sessions_ended: 2, ai_disconnected: 1 } }; }
      if (b.action === 'reset_admin_second_step') { const m = st.team.find(x => x.id === b.admin_id); if (m) m.two_step = false; return { status: 200, body: { ok: true } }; }
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    await loadOwner(t);
    ok('the owner sees the switch, and who has a second step', noKey(await text(t.page, 'teamSecurity')) && (lang === 'fr' ? /Exiger la connexion en deux étapes/ : /Require two-step sign-in for all admins/).test(await text(t.page, 'teamSecurity')) && (await t.page.evaluate(() => document.querySelectorAll('#teamSecurity .prov-row').length)) === 3);
    ok('names from the server are shown as text: no element, no script', (await t.page.evaluate(() => window.__x)) === undefined && (await t.page.evaluate(() => document.querySelectorAll('#teamSecurity img').length)) === 0 && (await text(t.page, 'teamSecurity')).includes('<img src=x onerror=window.__x=1>'));
    ok('"Reset" only for the admin who has a second step', (await t.page.evaluate(() => document.querySelectorAll('#teamSecurity button[onclick^="ssOwnerReset"]').length)) === 1 && (await t.page.evaluate(() => document.querySelector('#teamSecurity button[onclick^="ssOwnerReset"]').getAttribute('onclick'))).includes(U1));
    // switch on
    await t.page.evaluate(() => ssOwnerRequire(true)); await waitWin(t.page);
    ok('switching on explains what happens (sign-outs, AI apps, the phone app) before anything is asked', (lang === 'fr' ? /application mobile/ : /phone app/).test(await text(t.page, 'ssBody')) && (lang === 'fr' ? /IA/ : /AI app/).test(await text(t.page, 'ssBody')) && callsOf(t, 'stepup').length === 0);
    await t.page.evaluate(() => ssConfirmGo()); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '123456'); await t.page.evaluate(() => ssSubmit()); await waitWin(t.page, false);
    const sr = callsOf(t, 'set_require_2fa')[0] || {};
    ok('the switch is sent as a real boolean, with the session and the fresh proof, and no id of an owner', sr.on === true && sr.stepup === 'st.o' && sr.session_token === TOKEN && Object.keys(sr).sort().join() === 'action,on,session_token,stepup', JSON.stringify(Object.keys(sr)));
    await t.page.waitForFunction(() => /ssOwnMsg/.test(document.getElementById('teamSecurity').innerHTML) && document.getElementById('ssOwnMsg').innerText.length > 0, null, { timeout: 8000 });
    ok('the owner is told how many were signed out and how many AI connections were cut', /2/.test(await text(t.page, 'ssOwnMsg')) && /1/.test(await text(t.page, 'ssOwnMsg')) && (lang === 'fr' ? /Exigée/ : /Required/).test(await text(t.page, 'ssOwnMsg')));
    // reset
    await t.page.evaluate(id => ssOwnerReset(id), U1); await waitWin(t.page);
    ok('a reset names the person (as text) and says what it does', (await text(t.page, 'ssBody')).includes('Mia <img src=x onerror=window.__x=1>') && (await t.page.evaluate(() => document.querySelectorAll('#ssBody img').length)) === 0);
    await t.page.evaluate(() => ssConfirmGo()); await waitSel(t.page, '#ssCode');
    await setVal(t.page, 'ssCode', '123456'); await t.page.evaluate(() => ssSubmit()); await waitWin(t.page, false);
    const rs = callsOf(t, 'reset_admin_second_step')[0] || {};
    ok('the reset names the admin from the list and carries the proof', rs.admin_id === U1 && rs.stepup === 'st.o' && rs.session_token === TOKEN && Object.keys(rs).sort().join() === 'action,admin_id,session_token,stepup');
    await t.page.waitForFunction(() => document.querySelectorAll('#teamSecurity button[onclick^="ssOwnerReset"]').length === 0, null, { timeout: 8000 });
    ok('the list is refreshed from the server afterwards', callsOf(t, 'security_status').length >= 3);
    // ids that are not in the list, or not ids, start nothing
    const before = callsOf(t, 'security_status').length;
    for (const junk of ['66666666-6666-4666-8666-666666666666', "x' onclick='alert(1)", U1 + '&x']) { await t.page.evaluate(id => ssOwnerReset(id), junk); }
    await settle(t.page, 200);
    ok('a reset for somebody who is not in the list, or for a non-id, opens nothing and sends nothing', !(await winOpen(t.page)) && callsOf(t, 'reset_admin_second_step').length === 1 && callsOf(t, 'security_status').length === before);
    ok('no page errors (owner card)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  {
    // an owner without a second step cannot switch it on; a Free owner sees it locked; nobody else sees the card
    for (const [name, o, check] of [
      ['an owner without a second step: "Turn on" is off, and they are told to set it up for themselves first', ownerStatus({ state: 'none', totp: false }), async t => (await t.page.evaluate(() => document.querySelector('#teamSecurity button[onclick^="ssOwnerRequire"]').disabled)) && (lang === 'fr' ? /pour vous-même/ : /for yourself first/).test(await text(t.page, 'teamSecurity'))],
      ['a Free owner: a "See plans" button instead of the switch, and no way to start it', ownerStatus({ state: 'none', totp: false, plan_allows: false }), async t => !/ssOwnerRequire/.test(await t.page.evaluate(() => document.getElementById('teamSecurity').innerHTML)) && /showUpgradePlans/.test(await t.page.evaluate(() => document.getElementById('teamSecurity').innerHTML))],
    ]) {
      const t = await open(lang, { before: sessionJs(TOKEN) });
      t.world.authAnswer = b => b.action === 'security_status' ? { status: 200, body: o } : { status: 401, body: { ok: false, error: 'refused' } };
      await loadOwner(t);
      ok(name, await check(t));
      await t.close();
    }
    const t = await open(lang, { before: sessionJs(TOKEN, { parent_admin_id: '77777777-7777-4777-8777-777777777777', role: 'manager' }) });
    t.world.authAnswer = () => ({ status: 200, body: baseStatus({ is_owner: false }) });
    await t.page.evaluate(() => { ssOwnerLoad(); }); await settle(t.page, 300);
    ok('a co-admin or manager never sees the owner\'s card (and the page does not even ask)', !(await visible(t.page, 'teamSecurity')) && t.world.authCalls.length === 0);
    await t.close();
    const x = await open(lang, { before: sessionJs(TOKEN) });
    x.world.authAnswer = () => ({ status: 200, body: baseStatus({ is_owner: false }) });
    await x.page.evaluate(() => { ssOwnerLoad(); }); await settle(x.page, 300);
    ok('if the server says "not the owner", the card stays hidden', !(await visible(x.page, 'teamSecurity')));
    await x.close();
  }

  // ═══ 6. Connected accounts on a two-step account: the second step is the confirmation ═══
  {
    const st = baseStatus({ state: 'enrolled', totp: true, recovery_codes_left: 8 });
    const t = await open(lang, { before: sessionJs(TOKEN) });
    t.world.authAnswer = b => b.action === 'security_status' ? { status: 200, body: st } : b.action === 'stepup' && b.method === 'totp' && b.code === '123456' ? { status: 200, body: { ok: true, stepup: 'st.c' } } : b.action === 'identity_link' ? { status: 200, body: { ok: true } } : { status: 401, body: { ok: false, error: 'refused' } };
    await t.page.evaluate(() => { window.refreshCache = async () => {}; openProfile(); });
    await t.page.waitForFunction(() => document.querySelectorAll('#provAcctList button').length === 2, null, { timeout: 8000 });
    await t.page.evaluate(() => providerAccountAsk('link', 'google')); await waitWin(t.page); await waitSel(t.page, '#ssCode');
    ok('Connect on a two-step account asks for the second step in the window, not for the password', !(await t.page.evaluate(() => !!document.getElementById('ssPw'))) && !(await t.page.evaluate(() => !!document.getElementById('provStepPw'))));
    await setVal(t.page, 'ssCode', '123456'); await t.page.evaluate(() => ssSubmit()); await waitWin(t.page, false);
    await t.page.waitForFunction(() => window.__g && __g.slot === 'provGoogle-profile', null, { timeout: 8000 });
    await t.page.evaluate(() => { __g.cfg.callback({ credential: 'eyJhbGciOiJSUzI1NiJ9.' + btoa('{"sub":"x"}') + '.c2ln' }); });
    await t.page.waitForFunction(() => true); await settle(t.page, 400);
    const l = callsOf(t, 'identity_link')[0] || {};
    ok('after the second step, the Google account is linked with the proof it gave', l.stepup === 'st.c' && l.provider === 'google' && l.session_token === TOKEN);
    // cancel leaves nothing waiting
    await t.page.evaluate(() => providerAccountAsk('link', 'apple')); await waitWin(t.page); await t.page.evaluate(() => ssCancel());
    ok('cancelling the window drops the waiting change', await t.page.evaluate(() => provS().acct.pending === null) && !(await winOpen(t.page)));
    ok('no page errors (connected accounts)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }

  // ═══ 7. connect.html (the AI connector page) ═══
  const REQ = 'eyJjIjoiY2xhdWRlIn0.' + 'x'.repeat(40);
  const connect = () => open(lang, { path: '/connect.html#r=' + REQ, before: `try{ localStorage.setItem('pc_admin_lang','${lang}'); }catch(e){}` });
  const consentInfo = b => b.action === 'mcp_consent_info' ? { ok: true, app: 'claude', person: 'Gina <b>Test</b>', role: 'owner', companies: ['Café'], sites: null, plan_included: true } : { ok: true };
  const typeAndGo = async (t, email, pw) => { await t.page.fill('#cEmail', email); await t.page.fill('#cPass', pw); await t.page.click('form button.primary'); };
  const cText = t => t.page.evaluate(() => document.getElementById('card').innerText);
  {
    const t = await connect();
    const TOK = 'sessTok_' + 'K'.repeat(32);
    t.world.mint = b => b.p_pass === 'right-password' ? { ok: false, mfa_required: true, enroll: false, ticket: T64 } : { ok: false };
    t.world.authAnswer = b => b.action === 'ticket_info' ? infoMfa() : b.action === 'second_step' ? (b.code === '123456' ? { status: 200, body: { ok: true, session_token: TOK, admin_id: ROW.id } } : { status: 401, body: { ok: false, error: 'refused' } }) : { status: 401, body: { ok: false, error: 'refused' } };
    t.world.secure = consentInfo;
    await t.page.waitForSelector('#cEmail');
    await typeAndGo(t, 'gina@example.test', 'right-password');
    await t.page.waitForSelector('#cCode');
    ok('a two-step account is asked for the second step here, not told "wrong email or password"', (lang === 'fr' ? /Deuxième étape/ : /Second step/).test(await cText(t)) && !(lang === 'fr' ? /incorrect/ : /Wrong email/).test(await cText(t)));
    ok('the ticket was checked, and nothing asked of the connector yet', callsOf(t, 'ticket_info').length === 1 && callsOf(t, 'ticket_info')[0].ticket === T64 && !t.world.dbCalls.some(c => c.body && c.body.action === 'mcp_consent_info'));
    ok('no session token exists yet', !(await everywhere(t.page)).includes('sessTok_') && !(await sess(t.page)).local && !(await sess(t.page)).session);
    await t.page.fill('#cCode', '12345'); await t.page.click('form button.primary'); await settle(t.page, 150);
    ok('five digits are not sent', callsOf(t, 'second_step').length === 0);
    await t.page.fill('#cCode', '000000'); await t.page.click('form button.primary');
    await t.page.waitForFunction(() => /Check it|Vérifiez/.test(document.getElementById('card').innerText), null, { timeout: 8000 });
    ok('a wrong code is explained and nothing is connected', !t.world.dbCalls.some(c => c.body && c.body.action === 'mcp_consent_info') && (await t.page.evaluate(() => !!document.getElementById('cCode'))));
    await t.page.click('button.alt');
    await t.page.waitForSelector('#cCode'); await t.page.fill('#cCode', 'abcd-efgh-jklm-npqr'); await t.page.click('form button.primary'); await settle(t.page, 300);
    ok('a recovery code is sent as the recovery method', callsOf(t, 'second_step').at(-1)?.method === 'recovery' && callsOf(t, 'second_step').at(-1)?.code === 'abcd-efgh-jklm-npqr');
    await t.page.click('button.alt'); await t.page.waitForSelector('#cCode');
    await t.page.fill('#cCode', '123456'); await t.page.click('form button.primary');
    await t.page.waitForFunction(() => /Allow|Autoriser/.test(document.getElementById('card').innerText), null, { timeout: 8000 });
    const ci = t.world.dbCalls.find(c => c.body && c.body.action === 'mcp_consent_info');
    ok('after the second step, the consent page is asked for with the session the server gave', ci?.body?.sessionToken === TOK);
    ok('the session lives in the page only: not in storage, not in the address', !(await everywhere(t.page)).includes(TOK) && !(await everywhere(t.page)).includes(T64));
    ok('the name from the server is shown as text', (await cText(t)).includes('Gina <b>Test</b>') && (await t.page.evaluate(() => document.querySelectorAll('#card b').length)) === 0);
    ok('the ticket and the session went only to our own server', t.world.requests.filter(r => (r.url + r.body).includes(T64) || (r.url + r.body).includes(TOK)).every(r => r.url.startsWith('https://uziwymrwaeojhqaagqcm.supabase.co/')));
    ok('no page errors (connector, second step)', t.errs.length === 0, t.errs.join(' / '));
    await t.close();
  }
  {
    // set-up still owed: the page cannot do it, and says where to go
    const t = await connect();
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: true, ticket: T64 });
    await t.page.waitForSelector('#cEmail');
    await typeAndGo(t, 'gina@example.test', 'right-password');
    await t.page.waitForFunction(() => /punchclock|PunchClock/.test(document.querySelector('#card a') ? document.querySelector('#card a').href + document.querySelector('#card a').innerText : ''), null, { timeout: 8000 });
    ok('an admin who must set up a second step is sent to PunchClock Crew first, nothing is signed in', (await t.page.evaluate(() => document.querySelector('#card a').href)) === 'https://www.punchclock.ca/' && t.world.authCalls.length === 0 && !(await everywhere(t.page)).includes('sessTok_'));
    await t.close();
  }
  {
    const t = await connect();
    const TOK = 'sessTok_' + 'L'.repeat(32);
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = b => {
      if (b.action === 'ticket_info') return infoMfa({ totp: false, passkey: true, recovery: true });
      if (b.action === 'passkey_options') return { status: 200, body: { ok: true, kind: 'get', publicKey: { challenge: b64u(32), rpId: 'punchclock.ca', allowCredentials: [{ type: 'public-key', id: b64u(16) }] } } };
      if (b.action === 'second_step') return { status: 200, body: { ok: true, session_token: TOK, admin_id: ROW.id } };
      return { status: 401, body: { ok: false, error: 'refused' } };
    };
    t.world.secure = consentInfo;
    await t.page.waitForSelector('#cEmail');
    await typeAndGo(t, 'gina@example.test', 'right-password');
    await t.page.waitForFunction(() => { const b = document.querySelector('#card form, #card .actions'); const p = document.querySelector('#card button.primary'); return p && !p.disabled; }, null, { timeout: 8000 });
    ok('with only a passkey: the challenge is fetched ahead and nothing is asked of the device before the click', callsOf(t, 'passkey_options').length === 1 && (await t.page.evaluate(() => __wa.gets.length)) === 0);
    await t.page.evaluate(() => { __wa.fail = 'NotAllowedError'; });
    await t.page.click('#card button.primary');
    await t.page.waitForFunction(() => /not used|pas été utilisée/.test(document.getElementById('card').innerText), null, { timeout: 8000 });
    await t.page.waitForFunction(() => { const p = document.querySelector('#card button.primary'); return p && !p.disabled; }, null, { timeout: 8000 });
    ok('a cancelled passkey is explained and a new challenge is fetched', callsOf(t, 'passkey_options').length === 2 && callsOf(t, 'second_step').length === 0);
    await t.page.evaluate(() => { __wa.fail = null; });
    await t.page.click('#card button.primary');
    await t.page.waitForFunction(() => /Allow|Autoriser/.test(document.getElementById('card').innerText), null, { timeout: 8000 });
    const c = callsOf(t, 'second_step')[0] || {};
    ok('the passkey answer goes to the server in the shape it reads', c.method === 'passkey' && c.credential?.id === 'Y3JlZC1pZC0x' && c.credential.response.signature === Buffer.alloc(70, 5).toString('base64url') && !('code' in c));
    await t.close();
  }
  {
    // a dead ticket, and an ordinary account
    const t = await connect();
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = () => ({ status: 401, body: { ok: false, error: 'refused' } });
    await t.page.waitForSelector('#cEmail');
    await typeAndGo(t, 'gina@example.test', 'right-password');
    await t.page.waitForFunction(() => /too long|trop de temps/.test(document.getElementById('card').innerText), null, { timeout: 8000 });
    ok('a ticket the server does not know: said clearly, nothing signed in', !(await t.page.evaluate(() => !!document.getElementById('cCode'))));
    await t.close();
    const p = await connect();
    const TOK = 'sessTok_' + 'M'.repeat(32);
    p.world.mint = b => b.p_pass === 'right-password' ? { ok: true, session_token: TOK, admin_id: ROW.id } : { ok: false };
    p.world.secure = consentInfo;
    await p.page.waitForSelector('#cEmail');
    await typeAndGo(p, 'gina@example.test', 'right-password');
    await p.page.waitForFunction(() => /Allow|Autoriser/.test(document.getElementById('card').innerText), null, { timeout: 8000 });
    ok('an account without a second step connects as before, with no call to the sign-in function', p.world.authCalls.length === 0);
    await p.close();
  }
  {
    // Cancel, then a right answer arrives late: it must not sign the page in, and its session is ended
    const t = await connect();
    const LATE = 'sessTok_' + 'N'.repeat(32);
    t.world.mint = () => ({ ok: false, mfa_required: true, enroll: false, ticket: T64 });
    t.world.authAnswer = b => b.action === 'ticket_info' ? infoMfa() : { status: 200, delay: 600, body: { ok: true, session_token: LATE, admin_id: ROW.id } };
    t.world.secure = consentInfo;
    await t.page.waitForSelector('#cEmail');
    await typeAndGo(t, 'gina@example.test', 'right-password');
    await t.page.waitForSelector('#cCode');
    await t.page.fill('#cCode', '123456'); await t.page.click('form button.primary');
    await settle(t.page, 150);
    await t.page.click('#card button.secondary'); await settle(t.page, 1000);
    ok('Cancel, then a late right answer: no consent page, no session kept, and the session is ended', !t.world.dbCalls.some(c => c.body && c.body.action === 'mcp_consent_info' && c.body.sessionToken === LATE) && t.world.dbCalls.some(c => c.url.includes('admin_logout') && c.body.p_token === LATE));
    await t.close();
  }
}

await browser.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
