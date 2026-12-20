// stripe-handler: who may open a billing portal or start a checkout (security audit 2026-11-01).
// Runs the real function file with its web imports stubbed, a fake database and a fake Stripe.
// Usage: node tools/stripe-handler-test.mjs [path-to-index.ts]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { webcrypto } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] || join(HERE, '..', 'supabase', 'functions', 'stripe-handler', 'index.ts');
const FUTURE = new Date(Date.now() + 36e5).toISOString(), PAST = new Date(Date.now() - 36e5).toISOString();

const tables = {
  admin_sessions: [
    { token: 'tokOwner', admin_id: 'a1', expires_at: FUTURE },
    { token: 'tokCo', admin_id: 'a2', expires_at: FUTURE },
    { token: 'tokOther', admin_id: 'b1', expires_at: FUTURE },
    { token: 'tokExpired', admin_id: 'a1', expires_at: PAST },
    { token: 'tokGone', admin_id: 'a3', expires_at: FUTURE },
    { token: 'tokGrowth', admin_id: 'g1', expires_at: FUTURE },
    { token: 'tokUnpaid', admin_id: 'u1', expires_at: FUTURE },
    { token: 'tokRemovedCo', admin_id: 'u2', expires_at: FUTURE },
  ],
  admins: [
    { id: 'a1', email: 'owner@acme.test', parent_admin_id: null, status: 'active', plan: 'free', stripe_customer_id: 'cus_A1', extra_seats: 0, scheduling_addon: false, stripe_subscription_id: null },
    { id: 'a2', email: 'co@acme.test', parent_admin_id: 'a1', status: 'active', plan: 'free', stripe_customer_id: null },
    { id: 'b1', email: 'owner@other.test', parent_admin_id: null, status: 'active', plan: 'free', stripe_customer_id: 'cus_B1' },
    { id: 'a3', email: 'gone@acme.test', parent_admin_id: null, status: 'suspended', plan: 'free', stripe_customer_id: null },
    { id: 'u1', email: 'unpaid@acme.test', parent_admin_id: null, status: 'suspended', plan: 'starter', stripe_customer_id: 'cus_U1' },
    { id: 'u2', email: 'removed@acme.test', parent_admin_id: 'u1', status: 'suspended', plan: 'starter', stripe_customer_id: null },
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', email: 'late@acme.test', lang: 'fr', verified: true, parent_admin_id: null, status: 'suspended', plan: 'starter', stripe_customer_id: 'cus_LATE' },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', email: 'hold@acme.test', lang: 'en', verified: true, parent_admin_id: null, status: 'suspended', plan: 'starter', stripe_customer_id: 'cus_HOLD' },
    { id: 'aaaaaaaa-0000-4000-8000-000000000003', email: 'co-late@acme.test', lang: 'en', verified: true, parent_admin_id: 'aaaaaaaa-0000-4000-8000-000000000001', status: 'suspended', plan: 'starter', stripe_customer_id: 'cus_LATE' },
    { id: 'aaaaaaaa-0000-4000-8000-000000000004', email: 'paid@acme.test', lang: 'en', verified: true, parent_admin_id: null, status: 'active', plan: 'starter', stripe_customer_id: 'cus_LATE' },
    { id: 'g1', email: 'growth@acme.test', parent_admin_id: null, status: 'active', plan: 'growth', stripe_customer_id: 'cus_G1', extra_seats: 0, scheduling_addon: false, stripe_subscription_id: 'sub_main' },
  ],
  auth_attempts: [],
  audit_log: [],
};
const updates = [];
const field = (x, k) => { const m = /^(\w+)->>(\w+)$/.exec(k); return m ? (x[m[1]] ?? {})[m[2]] : x[k]; };
const makeBuilder = (name) => {
  const conds = []; let op = 'select', patch = null, row = null;
  const preds = [];
  const b = {
    select() { return b; },
    eq(k, v) { conds.push([k, v]); preds.push(x => field(x, k) === v); return b; },
    is(k, v) { conds.push([k, v]); preds.push(x => (x[k] ?? null) === v); return b; },
    in(k, arr) { preds.push(x => arr.includes(x[k])); return b; },
    gt(k, v) { preds.push(x => x[k] > v); return b; },
    limit() { return b; },
    update(p) { op = 'update'; patch = p; return b; }, upsert() { return b; },
    insert(r) { op = 'insert'; row = r; return b; },
    async maybeSingle() { const r = (tables[name] || []).filter(x => conds.every(([k, v]) => x[k] === v)); return { data: r[0] ?? null }; },
    then(res, rej) {
      if (op === 'update') { updates.push({ name, patch, conds }); return Promise.resolve({ data: null }).then(res, rej); }
      if (op === 'insert') { (tables[name] = tables[name] || []).push({ ...row, at: new Date().toISOString() }); return Promise.resolve({ data: null, error: null }).then(res, rej); }
      const rows = (tables[name] || []).filter(x => preds.every(p => p(x)));
      return Promise.resolve({ data: rows, count: rows.length, error: null }).then(res, rej);
    },
  };
  return b;
};

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stripe-test-'));
const src = fs.readFileSync(file, 'utf8')
  .replace(/^import \{ serve \}.*$/m, 'const serve = (h) => { globalThis.__H = h; };')
  .replace(/^import \{ createClient \}.*$/m, 'const createClient = () => globalThis.__FAKE_SB;')
  .replace(/^import \{ crypto \}.*$/m, 'const crypto = globalThis.__WC;');
const out = path.join(scratch, 'h.ts');
fs.writeFileSync(out, "globalThis.Deno={env:{get:(k)=>({STRIPE_SECRET_KEY:'sk_test_x',STRIPE_WEBHOOK_SECRET:'whsec_x',SUPABASE_URL:'https://fake.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'svc-key',RESEND_API_KEY:'re_x'}[k])}};\n" + src);
globalThis.__FAKE_SB = { from: makeBuilder,
  // session lookup through the database function (tokens are stored hashed since 2026-11-20)
  async rpc(fn, args) { if (fn !== '_admin_session_lookup') return { data: null }; return { data: tables.admin_sessions.filter(x => x.token === args.p_token).map(x => ({ admin_id: x.admin_id, expires_at: x.expires_at })) }; } };
globalThis.__WC = webcrypto;
const stripeCalls = []; const mailCalls = [];
// The customer's subscriptions as Stripe lists them: the main plan, a running Scheduling add-on, one already set to end,
// a cancelled one, and a mixed subscription that holds the add-on next to another price (never touched).
const ADDON = 'price_1TM5NMIhFqyQNAEWo4s8iSpb', GROWTH = 'price_1TM5NPIhFqyQNAEW2itq6QuX', SEAT = 'price_1TM5NMIhFqyQNAEWRPqJ23ZY';
const subList = { data: [
  { id: 'sub_main', status: 'active', cancel_at_period_end: false, items: { data: [{ price: { id: GROWTH } }] } },
  { id: 'sub_addon', status: 'active', cancel_at_period_end: false, items: { data: [{ price: { id: ADDON } }] } },
  { id: 'sub_addon_ending', status: 'active', cancel_at_period_end: true, items: { data: [{ price: { id: ADDON } }] } },
  { id: 'sub_addon_gone', status: 'canceled', cancel_at_period_end: false, items: { data: [{ price: { id: ADDON } }] } },
  { id: 'sub_mixed', status: 'active', cancel_at_period_end: false, items: { data: [{ price: { id: ADDON } }, { price: { id: SEAT } }] } },
] };
let stripeListFails = false;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.stripe.com/')) {
    const body = decodeURIComponent(String(init.body || ''));
    stripeCalls.push({ path: u.replace('https://api.stripe.com/v1/', ''), body, method: init.method || 'GET', idem: (init.headers || {})['Idempotency-Key'] });
    if (u.includes('/v1/subscriptions?customer=cus_LATE&')) return new Response(JSON.stringify({ data: [{ id: 'sub_late', status: 'past_due', items: { data: [] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/v1/subscriptions?customer=cus_HOLD&')) return new Response(JSON.stringify({ data: [{ id: 'sub_hold', status: 'active', items: { data: [] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/v1/subscriptions?')) {
      if (stripeListFails) return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify(subList), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ id: 'cus_new', url: 'https://stripe.test/session' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (u.includes('resend.com')) { mailCalls.push(JSON.parse(String(init.body || '{}'))); return new Response('{}', { status: 200 }); }
  return new Response('{}', { status: 200 });
};
await import(pathToFileURL(out).href + '?v=' + Date.now());
const handler = globalThis.__H;

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
async function call(action, body, headers = {}) {
  stripeCalls.length = 0; mailCalls.length = 0; updates.length = 0;
  const res = await handler(new Request(`https://fn/stripe-handler/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }));
  let j = null; try { j = await res.json(); } catch { /* not json */ }
  return { status: res.status, json: j, stripe: [...stripeCalls], mail: [...mailCalls], updates: [...updates] };
}

console.log('\n── checkout ──');
let r = await call('checkout', { plan: 'starter', adminId: 'a1', adminEmail: 'a@b.c' });
ok('no session: refused, Stripe never called', r.status === 401 && r.stripe.length === 0);
r = await call('checkout', { plan: 'starter', sessionToken: 'tokExpired' });
ok('expired session: refused', r.status === 401 && r.stripe.length === 0);
r = await call('checkout', { plan: 'starter', sessionToken: 'tokGone' });
ok('suspended account: refused', r.status === 401 && r.stripe.length === 0);
r = await call('checkout', { plan: 'starter', sessionToken: 'x&admin_id=neq.0' });
ok('malformed token: refused', r.status === 401 && r.stripe.length === 0);
r = await call('checkout', { plan: 'starter', sessionToken: 'tokCo' });
ok('a co-admin cannot change the subscription', r.status === 403 && r.stripe.length === 0);
r = await call('checkout', { plan: 'starter', sessionToken: 'tokOwner' });
const sess = r.stripe.find(s => s.path === 'checkout/sessions');
ok('owner: a checkout session is created', r.status === 200 && r.json.url === 'https://stripe.test/session' && !!sess);
ok('it charges the starter price', sess && sess.body.includes('line_items[0][price]=price_1TM5NRIhFqyQNAEWBIazJeAo'));
ok('for the signed-in owner\'s own Stripe customer', sess && sess.body.includes('customer=cus_A1') && sess.body.includes('metadata[adminId]=a1'));
r = await call('checkout', { plan: 'starter', sessionToken: 'tokOwner', adminId: 'b1', adminEmail: 'evil@x.test' });
const s2 = r.stripe.find(s => s.path === 'checkout/sessions');
ok('a different adminId in the request is ignored', s2 && s2.body.includes('customer=cus_A1') && !s2.body.includes('cus_B1') && !s2.body.includes('metadata[adminId]=b1'));
r = await call('checkout', { plan: 'business', priceId: 'price_1TM5NMIhFqyQNAEWo4s8iSpb', sessionToken: 'tokOwner' });
const s3 = r.stripe.find(s => s.path === 'checkout/sessions');
ok('a cheaper price cannot be attached to the business plan', s3 && s3.body.includes('line_items[0][price]=price_1TM5NPIhFqyQNAEWLuYZjimL') && !s3.body.includes('o4s8iSpb') && s3.body.includes('metadata[plan]=business'));
r = await call('checkout', { plan: 'enterprise-free', sessionToken: 'tokOwner' });
ok('an unknown plan is refused', r.status === 400 && r.stripe.length === 0);
for (const bad of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
  r = await call('checkout', { plan: bad, sessionToken: 'tokOwner' });
  ok(`plan name "${bad}" is refused`, r.status === 400 && r.stripe.length === 0);
}
r = await call('checkout', { plan: 'growth', sessionToken: 'tokOwner', successUrl: 'https://evil.example/steal', cancelUrl: 'https://www.punchclock.ca.evil.example/' });
const s4 = r.stripe.find(s => s.path === 'checkout/sessions');
ok('redirect URLs off our domain are replaced', s4 && s4.body.includes('success_url=https://www.punchclock.ca?checkout=success') && s4.body.includes('cancel_url=https://www.punchclock.ca?checkout=cancelled') && !s4.body.includes('evil'));
r = await call('checkout', { plan: 'growth', sessionToken: 'tokOwner', successUrl: 'https://www.punchclock.ca?checkout=success&plan=growth' });
ok('our own redirect URL is kept', r.stripe.find(s => s.path === 'checkout/sessions').body.includes('success_url=https://www.punchclock.ca?checkout=success&plan=growth'));
r = await call('checkout', { plan: 'extra_seat', sessionToken: 'tokOwner' });
ok('add-ons still work (extra seat)', r.status === 200 && r.stripe.find(s => s.path === 'checkout/sessions').body.includes('price_1TM5NMIhFqyQNAEWRPqJ23ZY'));
r = await call('checkout', { plan: 'scheduling_addon', sessionToken: 'tokOwner' });
ok('add-ons still work (scheduling)', r.status === 200 && r.stripe.find(s => s.path === 'checkout/sessions').body.includes('price_1TM5NMIhFqyQNAEWo4s8iSpb'));
r = await call('checkout', { plan: 'scheduling_addon', sessionToken: 'tokGrowth' });
ok('growth includes Scheduling: the add-on checkout is refused, Stripe never called', r.status === 400 && /included/.test(r.json?.error || '') && r.stripe.length === 0);
r = await call('checkout', { plan: 'extra_seat', sessionToken: 'tokGrowth' });
ok('growth can still buy an extra seat', r.status === 200 && !!r.stripe.find(s => s.path === 'checkout/sessions'));

console.log('\n── billing portal ──');
r = await call('portal', { adminId: 'b1' });
ok('no session: another customer\'s portal cannot be opened by id', r.status === 401 && r.stripe.length === 0);
r = await call('portal', { sessionToken: 'tokOwner' });
ok('owner: their own portal', r.status === 200 && r.json.url === 'https://stripe.test/session' && r.stripe[0].body.includes('customer=cus_A1'));
r = await call('portal', { sessionToken: 'tokOwner', adminId: 'b1' });
ok('adminId of another customer is ignored', r.stripe[0].body.includes('customer=cus_A1') && !r.stripe[0].body.includes('cus_B1'));
r = await call('portal', { sessionToken: 'tokCo' });
ok('a co-admin cannot open the owner\'s portal', r.status === 403 && r.stripe.length === 0);
r = await call('portal', { sessionToken: 'tokOwner', returnUrl: 'https://evil.example' });
ok('return URL off our domain is replaced', r.stripe[0].body.includes('return_url=https://www.punchclock.ca') && !r.stripe[0].body.includes('evil'));
r = await call('portal', { sessionToken: 'tokGone' });
ok('suspended owner without a Stripe customer: no portal, Stripe never called', r.status !== 200 && r.stripe.length === 0);
r = await call('portal', { sessionToken: 'tokUnpaid' });
ok('owner suspended for non-payment: can open their own portal to fix the card (E-09)', r.status === 200 && r.stripe[0].body.includes('customer=cus_U1'));
r = await call('checkout', { plan: 'growth', sessionToken: 'tokUnpaid' });
ok('...but cannot start a checkout while suspended', r.status === 401 && r.stripe.length === 0);
r = await call('portal', { sessionToken: 'tokRemovedCo' });
ok('a removed (suspended) co-admin gets no portal', r.status === 401 && r.stripe.length === 0);

console.log('\n── billing link for an owner on hold after a failed payment (E-09) ──');
let ipN = 0;
const ip = () => ({ 'x-forwarded-for': `203.0.113.${++ipN}` });
const portalCalls = (x) => x.stripe.filter(c => c.path === 'billing_portal/sessions');
const linkOf = (m) => { const h = /href="https:\/\/www\.punchclock\.ca\/\?billing=([A-Za-z0-9_.-]+)"/.exec(m?.html || ''); return h ? h[1] : null; };
r = await call('billing_link', { email: 'not an email' }, ip());
ok('a malformed address is refused, nothing sent', r.status === 400 && r.mail.length === 0);
const t0 = Date.now();
r = await call('billing_link', { email: 'nobody@acme.test' }, ip());
const unknownMs = Date.now() - t0;
ok('an unknown address: the same {ok:true}, nothing sent', r.status === 200 && JSON.stringify(r.json) === '{"ok":true}' && r.mail.length === 0);
ok('...after the same minimum time (1.2 s)', unknownMs >= 1150);
r = await call('billing_link', { email: 'owner@acme.test' }, ip());
ok('an active owner: {ok:true}, nothing sent', r.status === 200 && r.json?.ok === true && r.mail.length === 0);
r = await call('billing_link', { email: 'co-late@acme.test' }, ip());
ok('a co-admin of the account on hold: nothing sent (only the owner fixes billing)', r.status === 200 && r.mail.length === 0);
r = await call('billing_link', { email: 'hold@acme.test' }, ip());
ok('an owner suspended for another reason (subscription healthy): nothing sent', r.status === 200 && r.mail.length === 0);
r = await call('billing_link', { email: 'removed@acme.test' }, ip());
ok('a removed co-admin: nothing sent', r.status === 200 && r.mail.length === 0);
r = await call('billing_link', { email: '  LATE@acme.test ', returnUrl: 'https://evil.example' }, ip());
const mail = r.mail[0];
ok('the owner on hold: {ok:true}, exactly one mail', r.status === 200 && JSON.stringify(r.json) === '{"ok":true}' && r.mail.length === 1);
ok('...sent to the address on file, not the one typed', mail && JSON.stringify(mail.to) === '["late@acme.test"]');
ok('...in the owner\'s language (French)', mail && /paiement/.test(mail.subject));
ok('...with a link on www.punchclock.ca', !!linkOf(mail));
ok('...and no portal is opened at this step', portalCalls(r).length === 0);
ok('the mail is written to audit_log', tables.audit_log.some(x => x.event === 'billing_link_sent' && x.admin_id === 'aaaaaaaa-0000-4000-8000-000000000001'));
const tok = linkOf(mail);
r = await call('billing_link_open', { token: tok, returnUrl: 'https://evil.example' }, ip());
const pc = portalCalls(r)[0];
ok('opening the link: the billing page of that customer', r.status === 200 && r.json?.url === 'https://stripe.test/session' && pc && pc.body.includes('customer=cus_LATE'));
ok('...returning to our own fixed page, whatever the request says', pc && pc.body.includes('return_url=https://www.punchclock.ca/?billing=done') && !pc.body.includes('evil'));
ok('...and no session of any kind is created', !tables.admin_sessions.some(x => x.admin_id === 'aaaaaaaa-0000-4000-8000-000000000001'));
r = await call('billing_link_open', { token: tok }, ip());
ok('the same link a second time: refused, no portal', r.status === 410 && portalCalls(r).length === 0);
const [body0, sig0] = tok.split('.');
const flip = (s) => s.slice(0, -2) + (s.slice(-2, -1) === 'A' ? 'B' : 'A') + s.slice(-1);
r = await call('billing_link_open', { token: `${body0}.${flip(sig0)}` }, ip());
ok('a tampered signature: refused', r.status === 410 && portalCalls(r).length === 0);
const forgedBody = Buffer.from(JSON.stringify({ a: 'aaaaaaaa-0000-4000-8000-000000000002', e: Date.now() + 6e5, n: 'AAAAAAAAAAAAAAAAAAAAAA' })).toString('base64url');
r = await call('billing_link_open', { token: `${forgedBody}.${sig0}` }, ip());
ok('another account\'s id with a borrowed signature: refused', r.status === 410 && portalCalls(r).length === 0);
for (const bad of ['', 'x', 'a.b.c', '.', 'a'.repeat(600), null, 42, { a: 1 }]) {
  r = await call('billing_link_open', { token: bad }, ip());
  ok(`junk token ${JSON.stringify(bad).slice(0, 20)}: refused`, r.status === 410 && portalCalls(r).length === 0);
}
// tokens signed with the real derivation, to test expiry and eligibility at open time
const keyRaw = new Uint8Array(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode('punchclock-billing-link-v1:svc-key')));
const hk = await webcrypto.subtle.importKey('raw', keyRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const mint = async (p) => { const bd = Buffer.from(JSON.stringify(p)).toString('base64url'); const sg = Buffer.from(await webcrypto.subtle.sign('HMAC', hk, new TextEncoder().encode('bl1.' + bd))).toString('base64url'); return `${bd}.${sg}`; };
r = await call('billing_link_open', { token: await mint({ a: 'aaaaaaaa-0000-4000-8000-000000000001', e: Date.now() - 1000, n: 'BBBBBBBBBBBBBBBBBBBBBB' }) }, ip());
ok('an expired link: refused', r.status === 410 && portalCalls(r).length === 0);
r = await call('billing_link_open', { token: await mint({ a: 'aaaaaaaa-0000-4000-8000-000000000001', e: Date.now() + 864e5, n: 'CCCCCCCCCCCCCCCCCCCCCC' }) }, ip());
ok('a link claiming a far-off expiry: refused', r.status === 410 && portalCalls(r).length === 0);
r = await call('billing_link_open', { token: await mint({ a: 'aaaaaaaa-0000-4000-8000-000000000004', e: Date.now() + 6e5, n: 'DDDDDDDDDDDDDDDDDDDDDD' }) }, ip());
ok('a valid link for an owner who is active again (paid meanwhile): refused', r.status === 410 && portalCalls(r).length === 0);
r = await call('billing_link_open', { token: await mint({ a: 'aaaaaaaa-0000-4000-8000-000000000003', e: Date.now() + 6e5, n: 'EEEEEEEEEEEEEEEEEEEEEE' }) }, ip());
ok('a valid link for a co-admin: refused', r.status === 410 && portalCalls(r).length === 0);
r = await call('billing_link_open', { token: await mint({ a: 'aaaaaaaa-0000-4000-8000-000000000002', e: Date.now() + 6e5, n: 'FFFFFFFFFFFFFFFFFFFFFF' }) }, ip());
ok('a valid link for an owner whose hold is not a payment problem: refused', r.status === 410 && portalCalls(r).length === 0);
const late2 = { 'x-forwarded-for': '198.51.100.7' };
for (let i = 0; i < 2; i++) await call('billing_link', { email: 'late@acme.test' }, { 'x-forwarded-for': `198.51.100.${10 + i}` });
r = await call('billing_link', { email: 'Late@Acme.test' }, late2);
ok('a 4th request for the same address within the hour: refused, nothing sent', r.status === 429 && r.mail.length === 0);
const oneIp = { 'x-forwarded-for': '192.0.2.99' };
let last = null;
for (let i = 0; i < 11; i++) last = await call('billing_link', { email: `x${i}@nowhere.test` }, oneIp);
ok('an 11th request from one address within the hour: refused', last.status === 429);
let lastOpen = null;
for (let i = 0; i < 21; i++) lastOpen = await call('billing_link_open', { token: 'x' }, { 'x-forwarded-for': '192.0.2.200' });
ok('a 21st open from one address within the hour: refused', lastOpen.status === 429);

console.log('\n── test email ──');
r = await call('test_payment_email', {});
ok('anonymous caller cannot make us mail the owner', r.status === 401 && r.mail.length === 0);
r = await call('test_payment_email', {}, { authorization: 'Bearer wrong' });
ok('wrong bearer is refused', r.status === 401 && r.mail.length === 0);
r = await call('test_payment_email', {}, { authorization: 'Bearer svc-key' });
ok('the service key may', r.status === 200 && r.mail.length === 1);

console.log('\n── unrelated paths are unchanged ──');
r = await call('whatever', {});
ok('unknown action still a 400', r.status === 400);
const w = await handler(new Request('https://fn/stripe-handler/webhook', { method: 'POST', body: '{}' }));
ok('webhook without a signature is still refused (not by the session gate)', w.status >= 400 && w.status < 500);

console.log('\n── moving to Growth or Business ends a paid Scheduling add-on (2026-11-26) ──');
let evN = 0;
async function webhook(type, obj) {
  const payload = JSON.stringify({ id: 'evt_' + (++evN) + '_' + Date.now(), type, created: Math.floor(Date.now() / 1000), data: { object: obj } });
  const t = Math.floor(Date.now() / 1000);
  const key = await webcrypto.subtle.importKey('raw', new TextEncoder().encode('whsec_x'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await webcrypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`))).toString('hex');
  stripeCalls.length = 0; updates.length = 0;
  const res = await handler(new Request('https://fn/stripe-handler/webhook', { method: 'POST', headers: { 'stripe-signature': `t=${t},v1=${sig}` }, body: payload }));
  return { status: res.status, stripe: [...stripeCalls], updates: [...updates] };
}
const ended = (w) => w.stripe.filter(c => c.method === 'POST' && /^subscriptions\/sub_/.test(c.path));
let wh = await webhook('checkout.session.completed', { customer: 'cus_A1', subscription: 'sub_main', metadata: { adminId: 'a1', plan: 'growth' } });
ok('checkout to Growth: answered 200', wh.status === 200);
ok('checkout to Growth: the plan is saved', wh.updates.some(u => u.name === 'admins' && u.patch.plan === 'growth'));
ok('checkout to Growth: only the running add-on is set to end at period end', ended(wh).length === 1 && ended(wh)[0].path === 'subscriptions/sub_addon' && ended(wh)[0].body === 'cancel_at_period_end=true' && ended(wh)[0].idem === 'end-scheduling-addon-sub_addon');
ok('checkout to Growth: it lists only this customer’s subscriptions', wh.stripe.some(c => c.path.startsWith('subscriptions?customer=cus_A1&')));
ok('checkout to Growth: nothing cancelled at once, the add-on flag is left to its own end event', !wh.stripe.some(c => c.method === 'DELETE') && !wh.updates.some(u => 'scheduling_addon' in u.patch));
wh = await webhook('checkout.session.completed', { customer: 'cus_A1', subscription: 'sub_main', metadata: { adminId: 'a1', plan: 'business' } });
ok('checkout to Business: the add-on is set to end too', ended(wh).length === 1 && ended(wh)[0].path === 'subscriptions/sub_addon');
wh = await webhook('checkout.session.completed', { customer: 'cus_A1', subscription: 'sub_main', metadata: { adminId: 'a1', plan: 'starter' } });
ok('checkout to Starter: the add-on is kept, Stripe not asked', wh.status === 200 && wh.stripe.length === 0);
wh = await webhook('checkout.session.completed', { customer: 'cus_A1', subscription: 'sub_x', metadata: { adminId: 'a1', plan: 'scheduling_addon' } });
ok('buying the add-on itself never ends it', wh.status === 200 && ended(wh).length === 0 && wh.updates.some(u => u.patch.scheduling_addon === true));
wh = await webhook('customer.subscription.updated', { id: 'sub_main', customer: 'cus_A1', status: 'active', metadata: { adminId: 'a1' }, items: { data: [{ price: { id: GROWTH } }] } });
ok('plan change to Growth in the billing portal: the add-on is set to end', wh.status === 200 && ended(wh).length === 1 && ended(wh)[0].path === 'subscriptions/sub_addon');
wh = await webhook('customer.subscription.updated', { id: 'sub_main', customer: 'cus_A1', status: 'active', metadata: { adminId: 'a1' }, items: { data: [{ price: { id: 'price_1TM5NRIhFqyQNAEWBIazJeAo' } }] } });
ok('plan change to Starter: the add-on is kept', wh.status === 200 && wh.stripe.length === 0);
wh = await webhook('customer.subscription.updated', { id: 'sub_main', customer: 'cus_A1', status: 'past_due', metadata: { adminId: 'a1' }, items: { data: [{ price: { id: GROWTH } }] } });
ok('Growth subscription not paid (past due): the add-on is left alone', wh.status === 200 && wh.stripe.length === 0);
wh = await webhook('customer.subscription.updated', { id: 'sub_addon', customer: 'cus_A1', status: 'active', cancel_at_period_end: true, metadata: { adminId: 'a1', plan: 'scheduling_addon' }, items: { data: [{ price: { id: ADDON } }] } });
ok('the add-on’s own "will end" event changes nothing', wh.status === 200 && wh.stripe.length === 0 && wh.updates.length === 0);
stripeListFails = true;
wh = await webhook('checkout.session.completed', { customer: 'cus_A1', subscription: 'sub_main', metadata: { adminId: 'a1', plan: 'growth' } });
stripeListFails = false;
ok('Stripe failing while ending the add-on never fails the webhook (no retry replays the plan change)', wh.status === 200 && wh.updates.some(u => u.patch.plan === 'growth'));
wh = await webhook('checkout.session.completed', { customer: 'cus_A1&status=all', subscription: 'sub_main', metadata: { adminId: 'a1', plan: 'growth' } });
ok('a malformed customer id is never put in a Stripe URL', wh.status === 200 && !wh.stripe.some(c => c.path.startsWith('subscriptions')));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
