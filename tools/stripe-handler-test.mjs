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
    { id: 'aaaaaaaa-0000-4000-8000-000000000005', email: 'unverified@acme.test', lang: 'en', verified: false, parent_admin_id: null, status: 'suspended', plan: 'starter', stripe_customer_id: 'cus_LATE' },
    { id: 'aaaaaaaa-0000-4000-8000-000000000006', email: 'Mixed.Case@Acme.test', lang: 'en', verified: true, parent_admin_id: null, status: 'suspended', plan: 'starter', stripe_customer_id: 'cus_NOINV' },
    { id: 'g1', email: 'growth@acme.test', parent_admin_id: null, status: 'active', plan: 'growth', stripe_customer_id: 'cus_G1', extra_seats: 0, scheduling_addon: false, stripe_subscription_id: 'sub_main' },
  ],
  auth_attempts: [],
  audit_log: [],
};
const updates = [];
let auditReadFails = false, lookupError = null, applyUpdates = false;   // applyUpdates: the fake database really changes (the customer stories)
let processedFails = false, updateFails = false, resendMode = 'ok';
const field = (x, k) => { const m = /^(\w+)->>(\w+)$/.exec(k); return m ? (x[m[1]] ?? {})[m[2]] : x[k]; };
const makeBuilder = (name) => {
  const conds = []; let op = 'select', patch = null, row = null;
  const preds = [];
  const b = {
    select() { return b; },
    eq(k, v) { conds.push([k, v]); preds.push(x => field(x, k) === v); return b; },
    is(k, v) { conds.push([k, v]); preds.push(x => (x[k] ?? null) === v); return b; },
    in(k, arr) { preds.push(x => arr.includes(x[k])); return b; },
    ilike(k, pat) { const lit = pat.replace(/\\(.)/g, '$1'); preds.push(x => typeof x[k] === 'string' && x[k].toLowerCase() === lit.toLowerCase()); return b; },
    gt(k, v) { preds.push(x => x[k] > v); return b; },
    lt(k, v) { preds.push(x => x[k] < v); return b; },
    limit() { return b; },
    update(p) { op = 'update'; patch = p; return b; }, upsert(r) { if (name === 'processed_webhook_events' && !processedFails) (tables[name] = tables[name] || []).push(r); return b; },
    insert(r) { op = 'insert'; row = r; return b; },
    async maybeSingle() { if (name === 'admins' && lookupError) return { data: null, error: lookupError }; const r = (tables[name] || []).filter(x => conds.every(([k, v]) => x[k] === v)); return { data: r[0] ?? null }; },
    then(res, rej) {
      if (op === 'update') { updates.push({ name, patch, conds }); if (applyUpdates && !updateFails) for (const x of (tables[name] || []).filter(x => preds.every(p => p(x)))) Object.assign(x, patch); return Promise.resolve({ data: null, error: updateFails ? { message: 'boom' } : null }).then(res, rej); }
      if (op === 'insert') { (tables[name] = tables[name] || []).push({ ...row, at: new Date().toISOString() }); return Promise.resolve({ data: null, error: null }).then(res, rej); }
      if (name === 'audit_log' && auditReadFails) return Promise.resolve({ data: null, count: null, error: { message: 'down' } }).then(res, rej);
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
const evening = { rows: [], mode: 'ok' };   // the queue for the owner's 8 pm email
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
let stripeListFails = false, stripeDelay = 0, invoiceStatus = 'open';
// Exact Stripe paths answered from this table (the late-invoice card tests); null = Stripe answers an error.
let stripeObjs = {};
// Same for POST (finalizing a draft invoice from the billing link).
let stripePosts = {};
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.stripe.com/')) {
    const body = decodeURIComponent(String(init.body || ''));
    stripeCalls.push({ path: u.replace('https://api.stripe.com/v1/', ''), body, method: init.method || 'GET', idem: (init.headers || {})['Idempotency-Key'] });
    if (stripeDelay) await new Promise(r => setTimeout(r, stripeDelay));
    const sp = u.replace('https://api.stripe.com/v1/', '');
    const canned = (init.method || 'GET') === 'GET' ? stripeObjs : stripePosts;
    if (sp in canned) {
      const o = canned[sp];
      return o === null ? new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (stripeListFails && u.includes('/v1/subscriptions?')) return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500, headers: { 'content-type': 'application/json' } });
    if (u.includes('/v1/subscriptions?customer=cus_LATE&')) return new Response(JSON.stringify({ data: [{ id: 'sub_late', status: 'past_due', latest_invoice: 'in_LATE1', items: { data: [] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/v1/subscriptions?customer=cus_NOINV&')) return new Response(JSON.stringify({ data: [{ id: 'sub_noinv', status: 'unpaid', latest_invoice: null, items: { data: [] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/v1/invoices/in_LATE1')) return new Response(JSON.stringify({ id: 'in_LATE1', status: invoiceStatus, customer: 'cus_LATE', hosted_invoice_url: 'https://invoice.stripe.com/i/acct_x/test_late' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/v1/subscriptions?customer=cus_HOLD&')) return new Response(JSON.stringify({ data: [{ id: 'sub_hold', status: 'active', items: { data: [] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/v1/subscriptions?')) {
      if (stripeListFails) return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify(subList), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ id: 'cus_new', url: 'https://stripe.test/session' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (u.includes('/rest/v1/owner_evening_notes')) {
    const m = init.method || 'GET';
    if (evening.mode === 'down') throw new Error('database down');
    if (m === 'GET') return new Response(JSON.stringify(evening.mode === 'stuck' ? [{ id: 'old' }] : []), { status: 200 });
    if (m === 'DELETE') { const id = u.split('id=eq.')[1]; evening.rows = evening.rows.filter(x => x.id !== id); return new Response(null, { status: 204 }); }
    if (evening.mode === 'refused') return new Response('{}', { status: 400 });
    const row = JSON.parse(init.body); if (!evening.rows.some(x => x.id === row.id)) evening.rows.push(row);
    if (evening.mode === 'lost') throw new Error('answer lost');
    return new Response(null, { status: 201 });
  }
  if (u.includes('resend.com')) {
    if (resendMode === 'throw') throw new Error('mail service down');
    if (resendMode === '500') return new Response('no', { status: 500 });
    mailCalls.push({ ...JSON.parse(String(init.body || '{}')), idem: (init.headers || {})['Idempotency-Key'] });
    return new Response('{}', { status: 200 });
  }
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
const ip = () => ({ 'cf-connecting-ip': `203.0.113.${++ipN}` });
const portalCalls = (x) => x.stripe.filter(c => c.path === 'billing_portal/sessions');
const linkOf = (m) => { const h = /href="https:\/\/www\.punchclock\.ca\/#billing=([A-Za-z0-9_.-]+)"/.exec(m?.html || ''); return h ? h[1] : null; };
const timed = async (...a) => { const t = Date.now(); const x = await call(...a); x.ms = Date.now() - t; return x; };
const sentTo = (id) => tables.audit_log.filter(x => x.event === 'billing_link_sent' && x.admin_id === id).length;
const LATE = 'aaaaaaaa-0000-4000-8000-000000000001';
r = await timed('billing_link', { email: 'not an email' }, ip());
ok('a malformed address is refused, nothing sent, same floor', r.status === 400 && r.mail.length === 0 && r.ms >= 1150);
for (const [who, email] of [['an unknown address', 'nobody@acme.test'], ['an active owner', 'owner@acme.test'], ['a co-admin of the account on hold', 'co-late@acme.test'],
  ['an owner on hold for another reason (subscription healthy)', 'hold@acme.test'], ['a removed co-admin', 'removed@acme.test'], ['an unverified owner on hold', 'unverified@acme.test'],
  ['an active owner who shares the late customer (status checked at request time)', 'paid@acme.test']]) {
  r = await timed('billing_link', { email }, ip());
  ok(`${who}: the same {ok:true}, nothing sent`, r.status === 200 && JSON.stringify(r.json) === '{"ok":true}' && r.mail.length === 0);
}
// Timing: with slow upstreams the eligible address still answers at the floor, like any other
stripeDelay = 1500;
const slowUnknown = await timed('billing_link', { email: 'slow-nobody@acme.test' }, ip());
const slowLate = await timed('billing_link', { email: 'late@acme.test' }, ip());
stripeDelay = 0;
ok('slow Stripe: eligible and unknown addresses answer within 150 ms of each other', Math.abs(slowLate.ms - slowUnknown.ms) < 150 && slowLate.ms < 1400, `${slowUnknown.ms} vs ${slowLate.ms} ms`);
await new Promise(res => setTimeout(res, 900));   // let the slow background send finish
ok('...and the slow mail is still sent afterwards', sentTo(LATE) === 1);
r = await timed('billing_link', { email: '  LATE@acme.test ', returnUrl: 'https://evil.example' }, ip());
const mail = r.mail[0];
ok('the owner on hold: {ok:true}, exactly one mail, at the floor', r.status === 200 && JSON.stringify(r.json) === '{"ok":true}' && r.mail.length === 1 && r.ms < 1400);
ok('...sent to the address on file, not the one typed', mail && JSON.stringify(mail.to) === '["late@acme.test"]');
ok('...in the owner\'s language (French)', mail && /paiement/.test(mail.subject));
ok('...the link is in the fragment (#), never in a server log or the offline cache', !!linkOf(mail));
ok('...no billing page is opened at this step', portalCalls(r).length === 0 && !r.stripe.some(c => c.path.startsWith('invoices/')));
ok('the mails are written to audit_log', sentTo(LATE) === 2);
r = await call('billing_link', { email: 'mixed.case@acme.test' }, ip());
ok('an address stored in mixed case is found from lower case', r.mail.length === 1 && JSON.stringify(r.mail[0].to) === '["Mixed.Case@Acme.test"]');
for (const wild of ['late%@acme.test', '*@acme.test', 'l*te@acme.test', '%@acme.test']) {
  r = await call('billing_link', { email: wild }, ip());
  ok(`a wildcard address (${wild}) is refused before any lookup, nothing sent`, r.status === 400 && r.mail.length === 0);
}
const tok = linkOf(mail);
r = await call('billing_link_open', { token: tok, returnUrl: 'https://evil.example' }, ip());
ok('opening the link: the hosted page of the unpaid invoice, nothing else', r.status === 200 && r.json?.url === 'https://invoice.stripe.com/i/acct_x/test_late' && portalCalls(r).length === 0);
ok('...and no session of any kind is created', !tables.admin_sessions.some(x => x.admin_id === LATE));
r = await call('billing_link_open', { token: tok }, ip());
ok('the same link a second time: refused, nothing opened', r.status === 410 && portalCalls(r).length === 0 && !r.stripe.length);
// tokens signed with the real derivation, to test expiry, eligibility and the portal fallback at open time
const keyRaw = new Uint8Array(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode('punchclock-billing-link-v1:svc-key')));
const hk = await webcrypto.subtle.importKey('raw', keyRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
let nN = 0;
const mint = async (a, e = Date.now() + 6e5) => { const bd = Buffer.from(JSON.stringify({ a, e, n: 'N' + String(++nN).padStart(21, '0') })).toString('base64url'); const sg = Buffer.from(await webcrypto.subtle.sign('HMAC', hk, new TextEncoder().encode('bl1.' + bd))).toString('base64url'); return `${bd}.${sg}`; };
invoiceStatus = 'paid';
r = await call('billing_link_open', { token: await mint(LATE) }, ip());
invoiceStatus = 'open';
let pc = portalCalls(r)[0];
ok('invoice no longer open: the portal, limited to updating the payment method', r.status === 200 && pc && pc.body.includes('customer=cus_LATE') && pc.body.includes('flow_data[type]=payment_method_update'));
ok('...returning to our own fixed page, whatever the request says', pc && pc.body.includes('return_url=https://www.punchclock.ca/?billing=done') && pc.body.includes('flow_data[after_completion][redirect][return_url]=https://www.punchclock.ca/?billing=done') && !pc.body.includes('evil'));
r = await call('billing_link_open', { token: await mint('aaaaaaaa-0000-4000-8000-000000000006') }, ip());
pc = portalCalls(r)[0];
ok('no invoice to show: the limited portal too', r.status === 200 && pc && pc.body.includes('customer=cus_NOINV') && pc.body.includes('payment_method_update'));

// Past the next renewal date: the newest invoice of an unpaid subscription is a draft Stripe never finalizes by itself
const NOINV = 'aaaaaaaa-0000-4000-8000-000000000006', DRAFT_URL = 'https://invoice.stripe.com/i/acct_x/test_draft';
const subsPath = 'subscriptions?customer=cus_NOINV&status=all&limit=100';
const lateSub = (status) => ({ data: [{ id: 'sub_noinv', status, latest_invoice: 'in_DRAFT1', items: { data: [] } }] });
const draft = { id: 'in_DRAFT1', status: 'draft', customer: 'cus_NOINV', hosted_invoice_url: null };
const blPosts = (x) => x.stripe.filter(c => c.method === 'POST');
const finalized = { 'invoices/in_DRAFT1/finalize': { ...draft, status: 'open', hosted_invoice_url: DRAFT_URL } };
stripeObjs = { [subsPath]: lateSub('unpaid'), 'invoices/in_DRAFT1': draft }; stripePosts = finalized;
r = await call('billing_link', { email: 'mixed.case@acme.test' }, ip());
ok('unpaid, newest invoice a draft: asking for the link finalizes nothing', r.mail.length === 1 && blPosts(r).length === 0);
r = await call('billing_link_open', { token: await mint(NOINV), invoice: 'in_EVIL1' }, ip());
ok('...opening it gives the page to pay that newest invoice', r.status === 200 && r.json?.url === DRAFT_URL && portalCalls(r).length === 0);
ok('...one single change at Stripe: that draft is finalized, automatic charging off, with an idempotency key',
  blPosts(r).length === 1 && blPosts(r)[0].path === 'invoices/in_DRAFT1/finalize' && blPosts(r)[0].body === 'auto_advance=false' && !!blPosts(r)[0].idem);
stripeObjs['invoices/in_DRAFT1'] = finalized['invoices/in_DRAFT1/finalize'];
r = await call('billing_link_open', { token: await mint(NOINV) }, ip());
ok('...a later link: already finalized, same page, nothing changed again', r.json?.url === DRAFT_URL && blPosts(r).length === 0);
stripeObjs['invoices/in_DRAFT1'] = draft; stripePosts = { 'invoices/in_DRAFT1/finalize': null };
const keepDraft = await mint(NOINV);
r = await call('billing_link_open', { token: keepDraft }, ip());
ok('finalizing fails: a plain 503, nothing opened', r.status === 503 && r.json?.error === 'unavailable' && portalCalls(r).length === 0);
stripePosts = finalized;
r = await call('billing_link_open', { token: keepDraft }, ip());
ok('...and the link was not used up', r.status === 200 && r.json?.url === DRAFT_URL);
r = await call('billing_link_open', { token: keepDraft }, ip());
ok('...but it still works only once', r.status === 410 && r.stripe.length === 0);
stripeObjs[subsPath] = lateSub('past_due');
r = await call('billing_link_open', { token: await mint(NOINV) }, ip());
ok('past due (Stripe still collecting): a draft is never finalized by us', r.status === 200 && !r.stripe.some(c => /finalize/.test(c.path)) && portalCalls(r).length === 1);
stripeObjs = { [subsPath]: lateSub('unpaid'), 'invoices/in_DRAFT1': { ...draft, customer: 'cus_OTHER' } };
r = await call('billing_link_open', { token: await mint(NOINV) }, ip());
ok('a draft of another customer is never finalized nor shown', !r.stripe.some(c => /finalize/.test(c.path)) && r.json?.url !== DRAFT_URL);
stripeObjs['invoices/in_DRAFT1'] = draft; stripePosts = { 'invoices/in_DRAFT1/finalize': { ...draft, status: 'open', hosted_invoice_url: 'https://evil.example/x' } };
r = await call('billing_link_open', { token: await mint(NOINV) }, ip());
ok('a page that is not on invoice.stripe.com is never returned', r.status === 200 && portalCalls(r).length === 1 && !/evil/.test(r.json?.url || ''));
stripePosts = { 'invoices/in_DRAFT1/finalize': { ...draft, status: 'paid', hosted_invoice_url: DRAFT_URL } };
r = await call('billing_link_open', { token: await mint(NOINV) }, ip());
ok('settled on the spot (credit or zero amount): the portal, no dead payment page', r.status === 200 && portalCalls(r).length === 1);
stripeObjs = {}; stripePosts = {};
const [body0, sig0] = tok.split('.');
const flip = (x) => x.slice(0, -2) + (x.slice(-2, -1) === 'A' ? 'B' : 'A') + x.slice(-1);
r = await call('billing_link_open', { token: `${body0}.${flip(sig0)}` }, ip());
ok('a tampered signature: refused', r.status === 410 && !r.stripe.length);
const forgedBody = Buffer.from(JSON.stringify({ a: 'aaaaaaaa-0000-4000-8000-000000000002', e: Date.now() + 6e5, n: 'AAAAAAAAAAAAAAAAAAAAAA' })).toString('base64url');
r = await call('billing_link_open', { token: `${forgedBody}.${sig0}` }, ip());
ok('another account\'s id with a borrowed signature: refused', r.status === 410 && !r.stripe.length);
for (const bad of ['', 'x', 'a.b.c', '.', 'a'.repeat(600), null, 42, { a: 1 }]) {
  r = await call('billing_link_open', { token: bad }, ip());
  ok(`junk token ${JSON.stringify(bad).slice(0, 20)}: refused`, r.status === 410 && !r.stripe.length);
}
r = await call('billing_link_open', { token: await mint(LATE, Date.now() - 1000) }, ip());
ok('an expired link: refused', r.status === 410 && !r.stripe.length);
r = await call('billing_link_open', { token: await mint(LATE, Date.now() + 864e5) }, ip());
ok('a link claiming a far-off expiry: refused', r.status === 410 && !r.stripe.length);
for (const [who, id] of [['an owner who is active again (paid meanwhile)', 'aaaaaaaa-0000-4000-8000-000000000004'], ['a co-admin', 'aaaaaaaa-0000-4000-8000-000000000003'],
  ['an owner whose hold is not a payment problem', 'aaaaaaaa-0000-4000-8000-000000000002'], ['an unverified owner', 'aaaaaaaa-0000-4000-8000-000000000005']]) {
  r = await call('billing_link_open', { token: await mint(id) }, ip());
  ok(`a valid link for ${who}: refused`, r.status === 410 && portalCalls(r).length === 0);
}
const keep = await mint(LATE);
stripeListFails = true;
r = await call('billing_link_open', { token: keep }, ip());
stripeListFails = false;
ok('Stripe failing at open: a plain 503, no Stripe text, nothing opened', r.status === 503 && r.json?.error === 'unavailable' && portalCalls(r).length === 0);
r = await call('billing_link_open', { token: keep }, ip());
ok('...and the link was not used up: it works once Stripe answers', r.status === 200 && /invoice\.stripe\.com/.test(r.json?.url || ''));
// limits: exact counts
tables.audit_log = tables.audit_log.filter(x => x.event !== 'billing_link_sent');
for (const e of ['quota@acme.test']) tables.admins.push({ id: 'aaaaaaaa-0000-4000-8000-000000000007', email: e, lang: 'en', verified: true, parent_admin_id: null, status: 'suspended', plan: 'starter', stripe_customer_id: 'cus_LATE' });
const sent = [];
for (let i = 0; i < 4; i++) sent.push(await call('billing_link', { email: 'quota@acme.test' }, ip()));
ok('requests 1 to 3 for one address within the hour each send a mail', sent.slice(0, 3).every(x => x.status === 200 && x.mail.length === 1));
ok('the 4th is refused, nothing sent', sent[3].status === 429 && sent[3].mail.length === 0);
const allCount = (k) => tables.auth_attempts.filter(x => x.key === k).length;
const allBefore = allCount('bl-all');
const oneIp = { 'cf-connecting-ip': '192.0.2.99' };
const fromIp = [];
for (let i = 0; i < 11; i++) fromIp.push(await call('billing_link', { email: `x${i}@nowhere.test` }, oneIp));
ok('10 requests from one IP within the hour are answered, the 11th is refused', fromIp.slice(0, 10).every(x => x.status === 200) && fromIp[10].status === 429);
ok('...and the refused one did not count against that address', !tables.auth_attempts.some(x => x.key === 'bl:x10@nowhere.test'));
ok('...nor toward the global cap (one client cannot shut the door for everybody)', allCount('bl-all') - allBefore === 10);
const filler = Array.from({ length: 300 }, () => ({ key: 'bl-all', at: new Date().toISOString() }));
tables.auth_attempts.push(...filler);
r = await call('billing_link', { email: 'late@acme.test' }, ip());
ok('300 requests an hour from many places: the door closes for the hour (fails closed)', r.status === 429 && r.mail.length === 0);
tables.auth_attempts = tables.auth_attempts.filter(x => !filler.includes(x));
const spoof = { 'cf-connecting-ip': '192.0.2.99', 'x-forwarded-for': '10.9.9.9' };
r = await call('billing_link', { email: 'y@nowhere.test' }, spoof);
ok('a forged x-forwarded-for does not escape the per-IP limit', r.status === 429);
// daily cap per owner, whatever the IP and the hour
tables.auth_attempts = tables.auth_attempts.filter(x => !x.key.startsWith('bl:'));
for (let i = 0; i < 2; i++) await call('billing_link', { email: 'quota@acme.test' }, ip());
tables.auth_attempts = tables.auth_attempts.filter(x => !x.key.startsWith('bl:'));
r = await call('billing_link', { email: 'quota@acme.test' }, ip());
ok('at most 5 mails a day to one owner (the 6th is counted, not sent)', sentTo('aaaaaaaa-0000-4000-8000-000000000007') === 6 && r.status === 200 && r.mail.length === 0);
const bloBefore = tables.auth_attempts.filter(x => x.key === 'blo-all').length;
const opens = [];
for (let i = 0; i < 21; i++) opens.push(await call('billing_link_open', { token: 'x' }, { 'cf-connecting-ip': '192.0.2.200' }));
ok('20 opens from one IP within the hour are judged, the 21st is refused', opens.slice(0, 20).every(x => x.status === 410) && opens[20].status === 429);
ok('...and only the 20 judged ones count toward the global open cap', tables.auth_attempts.filter(x => x.key === 'blo-all').length - bloBefore === 20);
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
async function webhook(type, obj, id = 'evt_' + (++evN) + '_' + Date.now(), prevAttrs) {
  const payload = JSON.stringify({ id, type, created: Math.floor(Date.now() / 1000), data: { object: obj, ...(prevAttrs ? { previous_attributes: prevAttrs } : {}) } });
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


console.log('\n── an invoice paid by hand with another card: that card pays the next renewals (2026-12-20) ──');
const lateInv = (over = {}) => ({ id: 'in_LATE9X1', customer: 'cus_CARD1X1', status: 'paid', amount_paid: 7949, attempt_count: 1, billing_reason: 'subscription_cycle',
  parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_CARD1X1' } }, lines: { data: [] }, ...over });
const subMain = (over = {}) => ({ id: 'sub_CARD1X1', customer: 'cus_CARD1X1', status: 'past_due', latest_invoice: 'in_LATE9X1', default_payment_method: 'pm_OLDCARD1', ...over });
const baseObjs = (over = {}) => ({
  'subscriptions/sub_CARD1X1': subMain(),
  'invoice_payments?invoice=in_LATE9X1&limit=10': { data: [{ status: 'paid', payment: { type: 'payment_intent', payment_intent: 'pi_PAID99' } }] },
  'payment_intents/pi_PAID99': { id: 'pi_PAID99', status: 'succeeded', customer: 'cus_CARD1X1', payment_method: 'pm_NEWCARD1' },
  'payment_methods/pm_NEWCARD1': { id: 'pm_NEWCARD1', customer: 'cus_CARD1X1' },
  'subscriptions?customer=cus_CARD1X1&status=all&limit=100': { data: [
    subMain(),
    { id: 'sub_ADDON1X1', customer: 'cus_CARD1X1', status: 'active', default_payment_method: 'pm_OLDCARD1' },
    { id: 'sub_SEAT1X1', customer: 'cus_CARD1X1', status: 'active', default_payment_method: 'pm_OTHERCARD' },
    { id: 'sub_GONE1X1', customer: 'cus_CARD1X1', status: 'canceled', default_payment_method: 'pm_OLDCARD1' } ] },
  ...over });
const posts = (w) => w.stripe.filter(c => c.method === 'POST' && /^subscriptions\//.test(c.path));
async function cardHook(inv, objs) { stripeObjs = objs; mailCalls.length = 0; const w = await webhook('invoice.payment_succeeded', inv); return { ...w, mail: [...mailCalls] }; }
const alerted = (w) => w.mail.some(m => /next renewal may use the old card/.test(m.subject || ''));
let cw = await cardHook(lateInv(), baseObjs());
ok('paid from the link before any retry (attempt_count 1) with a new saved card: it becomes the subscription card',
  cw.status === 200 && posts(cw).some(c => c.path === 'subscriptions/sub_CARD1X1' && c.body === 'default_payment_method=pm_NEWCARD1'));
ok('...with an idempotency key', posts(cw).find(c => c.path === 'subscriptions/sub_CARD1X1')?.idem === 'adopt-card-in_LATE9X1-pm_NEWCARD1');
ok('...the add-on that held the same old card moves too', posts(cw).some(c => c.path === 'subscriptions/sub_ADDON1X1' && c.body === 'default_payment_method=pm_NEWCARD1'));
ok('...a subscription on a different card and an ended one are not touched', !posts(cw).some(c => /sub_SEAT1X1|sub_GONE1X1/.test(c.path)) && posts(cw).length === 2);
ok('...no alert when it worked', !alerted(cw));
cw = await cardHook(lateInv(), baseObjs({ 'payment_intents/pi_PAID99': { id: 'pi_PAID99', status: 'succeeded', customer: 'cus_CARD1X1', payment_method: 'pm_OLDCARD1' } }));
ok('a normal renewal charged to the subscription card: no write, no alert', cw.status === 200 && posts(cw).length === 0 && !alerted(cw));
cw = await cardHook(lateInv(), baseObjs({ 'subscriptions/sub_CARD1X1': subMain({ default_payment_method: null }) }));
ok('a subscription without a card of its own is left alone', posts(cw).length === 0 && !cw.stripe.some(c => /payment_intents/.test(c.path)));
cw = await cardHook(lateInv(), baseObjs({ 'subscriptions/sub_CARD1X1': subMain({ latest_invoice: 'in_NEWER9X1' }) }));
ok('a replay of an older invoice never overwrites a card chosen since', posts(cw).length === 0);
cw = await cardHook(lateInv(), baseObjs({ 'payment_methods/pm_NEWCARD1': { id: 'pm_NEWCARD1', customer: null } }));
ok('a card not saved on the customer is never attached or set...', posts(cw).length === 0 && !cw.stripe.some(c => c.method === 'POST'));
ok('...and the owner gets one alert to follow up', alerted(cw) && cw.mail.length === 1 && cw.mail[0].to?.length === 1);
cw = await cardHook(lateInv(), baseObjs({ 'payment_methods/pm_NEWCARD1': { id: 'pm_NEWCARD1', customer: 'cus_OTHER1X' } }));
ok("another customer's card is never set", posts(cw).length === 0);
cw = await cardHook(lateInv(), baseObjs({ 'payment_intents/pi_PAID99': { id: 'pi_PAID99', status: 'succeeded', customer: 'cus_OTHER1X', payment_method: 'pm_NEWCARD1' } }));
ok('a payment from another customer is ignored', posts(cw).length === 0);
cw = await cardHook(lateInv(), baseObjs({ 'subscriptions/sub_CARD1X1': subMain({ customer: 'cus_OTHER1X' }) }));
ok("another customer's subscription is never changed", posts(cw).length === 0);
cw = await cardHook(lateInv(), baseObjs({ 'subscriptions/sub_CARD1X1': subMain({ status: 'canceled' }) }));
ok('an ended subscription is left alone', posts(cw).length === 0);
cw = await cardHook(lateInv(), baseObjs({ 'invoice_payments?invoice=in_LATE9X1&limit=10': null }));
ok('Stripe failing before the card is known: 200, nothing changed, no false alarm to the owner', cw.status === 200 && posts(cw).length === 0 && !alerted(cw));
cw = await cardHook(lateInv(), baseObjs({ 'payment_methods/pm_NEWCARD1': null }));
ok('Stripe failing after another card is known to have paid: the owner is alerted', cw.status === 200 && posts(cw).length === 0 && alerted(cw));
cw = await cardHook(lateInv({ status: 'open' }), baseObjs());
ok('an invoice that is not paid is ignored', posts(cw).length === 0 && !cw.stripe.some(c => /subscriptions\/sub_CARD1X1/.test(c.path)));
cw = await cardHook(lateInv({ amount_paid: 0 }), baseObjs());
ok('a zero invoice (nothing charged) is ignored', posts(cw).length === 0);
cw = await cardHook(lateInv({ parent: { subscription_details: { subscription: 'sub_CARD1X1&default_payment_method=pm_X' } } }), baseObjs());
ok('a malformed subscription id is refused before any call', !cw.stripe.some(c => /sub_CARD1X1|payment_intents|invoice_payments/.test(c.path)));
cw = await cardHook(lateInv({ id: 'in_LATE9X1/../../customers' }), baseObjs());
ok('a malformed invoice id is refused before any call', !cw.stripe.some(c => /invoice_payments|customers|subscriptions\/sub_CARD/.test(c.path)));
{ const o = baseObjs(); delete o['invoice_payments?invoice=in_LATE9X1&limit=10'];
  cw = await cardHook(lateInv({ parent: null, subscription: 'sub_CARD1X1', payment_intent: 'pi_PAID99' }), o); }
ok('older invoice format (subscription and payment_intent on the invoice) works too', posts(cw).some(c => c.path === 'subscriptions/sub_CARD1X1') && !cw.stripe.some(c => /invoice_payments/.test(c.path)));
stripeObjs = {};

console.log('\n── a payment that fails: the owner is told at once (2026-12-31) ──');
tables.companies = [{ admin_id: 'pf1', name: 'Test Bakery & <b>Co</b>\r\nBcc: x' }];
tables.admins.push({ id: 'pf1', name: 'Test Owner', email: 'test-owner@example.test', parent_admin_id: null, status: 'active', plan: 'starter', stripe_customer_id: 'cus_PF1' });
// The shape Stripe sends today (API 2026-02-25): the price sits under pricing.price_details, not line.price.
const failedInv = (over = {}) => ({ id: 'in_PF1', customer: 'cus_PF1', status: 'open', amount_due: 1949, amount_paid: 0, currency: 'cad', attempt_count: 1,
  billing_reason: 'subscription_cycle', next_payment_attempt: Date.UTC(2027, 0, 5, 15, 30) / 1000,
  lines: { data: [{ pricing: { price_details: { price: 'price_1TM5NRIhFqyQNAEWBIazJeAo' } } }] }, ...over });
async function failHook(inv, id) { mailCalls.length = 0; const w = await webhook('invoice.payment_failed', inv, id); return { ...w, mail: [...mailCalls] }; }
const suspends = (w) => w.updates.some(u => u.name === 'admins' && u.patch.status === 'suspended' && u.conds.some(([k, v]) => k === 'id' && v === 'pf1'));
const lastTry = (over = {}) => failedInv({ attempt_count: 9, next_payment_attempt: null, ...over });
let fw = await failHook(failedInv(), 'evt_pf_1');
let fm = fw.mail[0] || { html: '', subject: '' };
if (process.env.SAMPLE_OUT) {
  const keep = tables.companies; tables.companies = [{ admin_id: 'pf1', name: 'Test Bakery Inc.' }];
  fs.writeFileSync(process.env.SAMPLE_OUT, (await failHook(failedInv())).mail[0].html); tables.companies = keep;
}
ok('exactly one email, to the owner inbox, and the account is NOT suspended while Stripe will retry', fw.status === 200 && fw.mail.length === 1 && fm.to?.length === 1 && fw.updates.length === 0);
ok('...customer email, plan and amount', fm.html.includes('test-owner@example.test') && fm.html.includes('Starter ($19.49/mo)') && fm.html.includes('CAD 19.49') && /Payment failed — CAD 19\.49/.test(fm.subject));
ok('...what happened to the account, and the next retry in Montreal time', fm.html.includes('Still open') && !fm.html.includes('Suspended') && /January 5, 2027/.test(fm.html) && /10:30/.test(fm.html));
ok('...customer text is escaped, and no line break reaches the subject', fm.html.includes('Test Bakery &amp; &lt;b&gt;Co&lt;/b&gt;') && !fm.html.includes('<b>Co') && !/[\r\n]/.test(fm.subject));
ok('...never called a payment received', !/Payment received/.test(fm.html + fm.subject));
ok('...the event id is the send key', fm.idem === 'payment-failed-evt_pf_1');
fw = await failHook(failedInv(), 'evt_pf_1');
ok('the same Stripe event again: no second email, no second change', fw.status === 200 && fw.mail.length === 0 && fw.updates.length === 0);
processedFails = true;
await failHook(failedInv(), 'evt_pf_2'); fw = await failHook(failedInv(), 'evt_pf_2');
processedFails = false;
ok('if the event could not be recorded, the repeat carries the same send key (Resend drops it)', fw.mail.length === 1 && fw.mail.every(m => m.idem === 'payment-failed-evt_pf_2'));
fw = await failHook(lastTry());
ok('the last retry fails: the account is suspended and the email says so', suspends(fw) && fw.mail[0].html.includes('The account is suspended') && !fw.mail[0].html.includes('Still open'));
{ const o = tables.admins.find(x => x.id === 'pf1'); o.status = 'suspended'; const f2 = await failHook(failedInv()); o.status = 'active';
  ok('an account already suspended is never described as open', f2.updates.length === 0 && f2.mail[0].html.includes('Suspended') && !f2.mail[0].html.includes('Still open')); }
ok('no retry date from Stripe: says so, without claiming that no retry will come', fw.mail.length === 1 && fw.mail[0].html.includes('No date given by Stripe') && !/1970|Invalid/.test(fw.mail[0].html));
for (const mode of ['throw', '500']) {
  resendMode = mode; const id = 'evt_pf_mail_' + mode;
  fw = await failHook(lastTry(), id); resendMode = 'ok';
  ok(`mail service failing (${mode}): Stripe still gets 200, the account change is made and the event recorded`, fw.status === 200 && suspends(fw) && tables.processed_webhook_events.some(x => x.id === id));
}
updateFails = true; fw = await failHook(lastTry()); updateFails = false;
ok('suspension not saved: the email says so instead of claiming it', fw.status === 200 && fw.mail.length === 1 && fw.mail[0].html.includes('NOT changed') && !fw.mail[0].html.includes('The account is suspended'));
{ const o = tables.admins.find(x => x.id === 'pf1'); o.plan = 'free';
  fw = await failHook(lastTry()); o.plan = 'starter'; }
ok('Free account with a paid add-on: suspended like any other (and it now reopens after payment, see below)', suspends(fw) && fw.mail[0].html.includes('It reopens by itself'));
fw = await failHook(failedInv({ customer: 'cus_NOBODY', customer_email: 'x"<i>@example.test' }));
ok('unknown Stripe customer: nothing changed, still one (escaped) email', fw.status === 200 && fw.updates.length === 0 && fw.mail.length === 1 && fw.mail[0].html.includes('No account found') && !fw.mail[0].html.includes('<i>'));
fw = await failHook(failedInv({ lines: undefined, currency: undefined, amount_due: undefined, attempt_count: undefined, next_payment_attempt: undefined }));
ok('missing fields: still one email, no "undefined" or "NaN"', fw.status === 200 && fw.mail.length === 1 && !/undefined|NaN/.test(fw.mail[0].html + fw.mail[0].subject));
const subEv = (status) => webhook('customer.subscription.updated', { id: 'sub_PF1', customer: 'cus_PF1', status, metadata: { adminId: 'pf1' }, items: { data: [{ price: { id: 'price_1TM5NRIhFqyQNAEWBIazJeAo' } }] } });
const adminPatch = (w) => w.updates.find(u => u.name === 'admins')?.patch;
let sw = await subEv('past_due');
ok('subscription past due (Stripe retrying): nothing changes, so an unpaid upgrade is not granted either', sw.status === 200 && sw.updates.length === 0);
for (const [st, want] of [['active', 'active'], ['trialing', 'active'], ['unpaid', 'suspended'], ['canceled', 'suspended'], ['paused', 'suspended']]) {
  stripeObjs = { 'subscriptions?customer=cus_PF1&status=all&limit=100': { data: [{ id: 'sub_PF1', status: st, latest_invoice: 'in_PF1' }] } };
  sw = await subEv(st); stripeObjs = {}; ok(`subscription ${st}: account ${want}, as before`, adminPatch(sw)?.status === want);
}

// ── Suspend only for a subscription that is really overdue ──
const PF = tables.admins.find(x => x.id === 'pf1'); PF.stripe_subscription_id = 'sub_PF1';
const listPF = 'subscriptions?customer=cus_PF1&status=all&limit=100';
const S = (id, status, latest_invoice, price = 'price_1TM5NRIhFqyQNAEWBIazJeAo') => ({ id, status, latest_invoice, items: { data: [{ price: { id: price } }] } });
const ofSub = (id) => ({ parent: { subscription_details: { subscription: id } } });
const hold = async (fn, subs, extra = {}) => { PF.status = 'suspended'; stripeObjs = { [listPF]: subs && { data: subs }, ...extra }; mailCalls.length = 0; const w = await fn(); PF.status = 'active'; stripeObjs = {}; return { ...w, mail: [...mailCalls] }; };
for (const st of ['past_due', 'unpaid']) {
  stripeObjs = { 'subscriptions/sub_PF1': S('sub_PF1', st, 'in_PF1') };
  fw = await failHook(lastTry(ofSub('sub_PF1'))); ok(`last retry fails, subscription ${st}: suspended`, suspends(fw));
}
for (const st of ['active', 'trialing', 'canceled', 'incomplete', 'incomplete_expired']) {
  stripeObjs = { 'subscriptions/sub_PF1': S('sub_PF1', st, 'in_PF1') };
  fw = await failHook(lastTry(ofSub('sub_PF1')));
  ok(`a failure that arrives late or for something not owed (subscription ${st}): NOT suspended, and the email says so`, fw.status === 200 && fw.updates.length === 0 && fw.mail[0].html.includes('Not changed'));
}
stripeObjs = {};
fw = await failHook(lastTry({ ...ofSub('sub_SEAT'), billing_reason: 'subscription_create' }));
ok('a declined first payment of a new seat or add-on: a paying account is not suspended', fw.status === 200 && fw.updates.length === 0 && fw.mail.length === 1);
stripeObjs = { 'subscriptions/sub_PF1': null };
fw = await failHook(lastTry(ofSub('sub_PF1')), 'evt_pf_down');
ok('Stripe not answering: 500, nothing changed, no email, not recorded, so Stripe sends it again', fw.status === 500 && fw.updates.length === 0 && fw.mail.length === 0 && !tables.processed_webhook_events.some(x => x.id === 'evt_pf_down'));
stripeObjs = { 'subscriptions/sub_PF1': S('sub_PF1', 'unpaid', 'in_PF1') };
fw = await failHook(lastTry(ofSub('sub_PF1')), 'evt_pf_down');
ok('...and the second delivery does the work', fw.status === 200 && suspends(fw) && fw.mail.length === 1);
stripeObjs = {};
for (const st of ['incomplete', 'incomplete_expired']) { sw = await subEv(st); ok(`subscription ${st} (a purchase that never went through): nothing changes`, sw.status === 200 && sw.updates.length === 0); }

// ── Reopen only when nothing is left unpaid ──
const payEv = (id, evt) => () => webhook('invoice.payment_succeeded', failedInv({ status: 'paid', amount_paid: 1949, id }), evt);
const opened = (w) => adminPatch(w)?.status === 'active';
sw = await hold(payEv('in_OLD'), [S('sub_PF1', 'active', 'in_OLD')]);
ok('the overdue invoice is paid: the account reopens', sw.status === 200 && opened(sw));
sw = await hold(payEv('in_NEW'), [S('sub_PF1', 'unpaid', 'in_NEW')]);
ok('...also when Stripe still lists the subscription as unpaid but its newest invoice is the paid one', opened(sw));
sw = await hold(payEv('in_OLD'), [S('sub_PF1', 'unpaid', 'in_NEW')]);
ok('an OLDER invoice is paid, the plan stays unpaid: NOT reopened', sw.status === 200 && sw.updates.length === 0);
ok('...and the owner email says that it is still suspended', sw.mail.length === 1 && sw.mail[0].html.includes('still suspended') && sw.mail[0].html.includes('Payment received'));
sw = await hold(payEv('in_SEAT'), [S('sub_SEAT', 'active', 'in_SEAT', SEAT), S('sub_PF1', 'unpaid', 'in_NEW')]);
ok('a seat invoice is paid while the plan is unpaid: NOT reopened', sw.updates.length === 0);
sw = await hold(payEv('in_ZERO'), [S('sub_PF1', 'unpaid', { id: 'in_NEW' })]);
ok('...the same when Stripe expands the newest invoice', sw.updates.length === 0);
sw = await hold(payEv('in_OLD'), [S('sub_GONE', 'canceled', 'in_X'), S('sub_PF1', 'active', 'in_OLD')]);
ok('an old cancelled subscription does not keep a paid account closed', opened(sw));
PF.plan = 'free'; sw = await hold(payEv('in_AD'), [S('sub_AD', 'active', 'in_AD', ADDON)]); PF.plan = 'starter';
ok('Free account with a paid add-on: reopens once paid', opened(sw));
sw = await hold(payEv('in_OLD', 'evt_ps_down'), null);
ok('Stripe not answering: 500, not reopened, no email, not recorded', sw.status === 500 && sw.updates.length === 0 && sw.mail.length === 0 && !tables.processed_webhook_events.some(x => x.id === 'evt_ps_down'));
evening.rows = []; sw = await hold(payEv('in_OLD', 'evt_ps_down'), [S('sub_PF1', 'active', 'in_OLD')]);
ok('...and the second delivery reopens it, told once, at 8 pm', opened(sw) && sw.mail.length === 0 && evening.rows.length === 1);
updateFails = true; sw = await hold(payEv('in_OLD', 'evt_ps_db'), [S('sub_PF1', 'active', 'in_OLD')]); updateFails = false;
ok('reopening not saved: 500, so Stripe sends it again', sw.status === 500 && sw.mail.length === 0 && !tables.processed_webhook_events.some(x => x.id === 'evt_ps_db'));
sw = await payEv('in_OK')();
ok('an ordinary renewal of an open account: no account change, no extra subscription list', sw.status === 200 && !adminPatch(sw) && !sw.stripe.some(c => c.path.startsWith('subscriptions?')));
sw = await hold(() => subEv('active'), [S('sub_PF1', 'active', 'in_NEW')]);
ok('subscription active again: the account reopens', opened(sw));
sw = await hold(() => subEv('active'), [S('sub_PF1', 'active', 'in_NEW'), S('sub_SEAT', 'unpaid', 'in_SEAT', SEAT)]);
ok('plan active but a seat still unpaid: plan saved, account stays on hold', adminPatch(sw)?.status === 'suspended' && adminPatch(sw)?.plan);
sw = await hold(() => subEv('active'), null);
ok('...Stripe not answering: 500, nothing changed', sw.status === 500 && sw.updates.length === 0);
const seatEv = (type, status, was) => () => webhook(type, { id: 'sub_SEAT', customer: 'cus_PF1', status, metadata: { adminId: 'pf1', plan: 'extra_seat' }, items: { data: [{ price: { id: SEAT } }] } }, undefined, was && { status: was });
stripeObjs = { [listPF]: { data: [S('sub_SEAT', 'unpaid', 'in_SEAT', SEAT)] } };
sw = await seatEv('customer.subscription.updated', 'unpaid', 'past_due')(); stripeObjs = {};
ok('a seat becomes unpaid: the account is put on hold, its plan untouched', JSON.stringify(adminPatch(sw)) === '{"status":"suspended"}');
sw = await hold(seatEv('customer.subscription.updated', 'active', 'unpaid'), [S('sub_SEAT', 'active', 'in_SEAT', SEAT), S('sub_PF1', 'active', 'in_NEW')]);
ok('the seat is paid again and nothing else is unpaid: reopens', opened(sw));
sw = await hold(seatEv('customer.subscription.updated', 'active', 'unpaid'), [S('sub_SEAT', 'active', 'in_SEAT', SEAT), S('sub_PF1', 'unpaid', 'in_NEW')]);
ok('the seat is paid again but the plan is unpaid: stays on hold', sw.updates.length === 0);
sw = await hold(seatEv('customer.subscription.updated', 'active'), [S('sub_SEAT', 'active', 'in_SEAT', SEAT)]);
ok('a seat change that is not about payment never lifts a hold', sw.updates.length === 0 && sw.stripe.length === 0);
sw = await hold(seatEv('customer.subscription.deleted', 'canceled'), [S('sub_SEAT', 'canceled', 'in_SEAT', SEAT), S('sub_PF1', 'active', 'in_NEW')]);
ok('the unpaid seat is cancelled: reopens, one seat fewer', opened(sw) && sw.updates.filter(u => 'extra_seats' in u.patch).length === 1);
sw = await hold(seatEv('customer.subscription.deleted', 'canceled'), null);
ok('...Stripe not answering: 500, no seat taken away twice', sw.status === 500 && sw.updates.length === 0);

// ── Late deliveries, a failing database, a cancelled plan ──
stripeObjs = { [listPF]: { data: [S('sub_PF1', 'active', 'in_NEW')] } };
sw = await subEv('unpaid'); ok('an old "unpaid" event delivered after the payment: the account stays open', adminPatch(sw)?.status === 'active');
sw = await seatEv('customer.subscription.updated', 'unpaid', 'past_due')(); ok('...the same for a seat', sw.updates.length === 0);
stripeObjs = { [listPF]: null };
sw = await subEv('unpaid'); ok('...Stripe not answering: 500, nothing changed', sw.status === 500 && sw.updates.length === 0);
stripeObjs = {};
for (const [type, obj] of [['invoice.payment_succeeded', failedInv({ status: 'paid', amount_paid: 1949 })], ['invoice.payment_failed', lastTry()],
  ['customer.subscription.updated', { id: 'sub_PF1', customer: 'cus_PF1', status: 'active', metadata: { adminId: 'pf1' }, items: { data: [] } }], ['customer.subscription.deleted', { id: 'sub_PF1', customer: 'cus_PF1', status: 'canceled', items: { data: [] } }]]) {
  lookupError = { code: '08006', message: 'secret detail' }; mailCalls.length = 0; const evt = 'evt_db_' + type; sw = await webhook(type, obj, evt); lookupError = null;
  ok(`database down during ${type}: 500, no change, no email, not recorded`, sw.status === 500 && sw.updates.length === 0 && mailCalls.length === 0 && !tables.processed_webhook_events.some(x => x.id === evt));
}
for (const [code, what] of [['PGRST116', 'several accounts for one customer'], ['22P02', 'an account id that is not one']]) {
  lookupError = { code, message: 'x' }; sw = await payEv('in_OK')(); lookupError = null;
  ok(`${what}: answered 200 as before, not retried for days`, sw.status === 200 && !adminPatch(sw));
}
lookupError = { code: '08006', message: 'x' }; sw = await webhook('checkout.session.completed', { customer: 'cus_PF1', metadata: { adminId: 'pf1', plan: 'extra_seat' } }, 'evt_db_seat'); lookupError = null;
ok('database down while a new seat is granted: 500, no seat yet', sw.status === 500 && sw.updates.length === 0);
sw = await webhook('checkout.session.completed', { customer: 'cus_PF1', metadata: { adminId: 'pf1', plan: 'extra_seat' } }, 'evt_db_seat');
ok('...and the second delivery grants exactly one', sw.updates.length === 1 && sw.updates[0].patch.extra_seats === 1);
const planGone = () => webhook('customer.subscription.deleted', { id: 'sub_PF1', customer: 'cus_PF1', status: 'canceled', metadata: { adminId: 'pf1' }, items: { data: [{ price: { id: 'price_1TM5NRIhFqyQNAEWBIazJeAo' } }] } });
sw = await hold(planGone, [S('sub_PF1', 'canceled', 'in_NEW')]); ok('the unpaid plan is cancelled, nothing else owed: Free and open', adminPatch(sw)?.plan === 'free' && opened(sw));
sw = await hold(planGone, [S('sub_PF1', 'canceled', 'in_NEW'), S('sub_AD', 'unpaid', 'in_AD', ADDON)]); ok('the plan is cancelled but the add-on is unpaid: Free, still on hold', adminPatch(sw)?.plan === 'free' && adminPatch(sw)?.status === 'suspended');
updateFails = true; sw = await subEv('active'); updateFails = false; ok('plan change not saved: 500, so Stripe sends it again', sw.status === 500);

// ── Whole customer stories: the fake database really changes, Stripe's list follows ──
{
  applyUpdates = true;
  const seen = []; const step = async (type, obj, subs, prev) => { stripeObjs = { [listPF]: { data: subs }, ...Object.fromEntries(subs.map(x => ['subscriptions/' + x.id, x])) }; const w = await webhook(type, obj, undefined, prev); stripeObjs = {}; seen.push(PF.status === 'active' ? 'O' : 'H'); if (w.status !== 200) seen.push('!' + w.status); };
  const plan = (st, inv) => S('sub_PF1', st, inv), seat = (st, inv) => S('sub_SEAT', st, inv, SEAT);
  const upd = (s, was) => ['customer.subscription.updated', { ...s, customer: 'cus_PF1', metadata: { adminId: 'pf1', ...(s.id === 'sub_SEAT' ? { plan: 'extra_seat' } : {}) } }, was];
  const failP = (n, more) => failedInv({ id: 'in_1', attempt_count: n, ...ofSub('sub_PF1'), ...(more ? {} : { next_payment_attempt: null }) });
  const paidI = (id) => failedInv({ id, status: 'paid', amount_paid: 1949 });
  const story = async (name, want, steps) => { seen.length = 0; PF.status = 'active'; PF.plan = 'starter'; for (const [t, o, subs, was] of steps) await step(t, o, subs, was && { status: was }); ok(`${name}: ${want}`, seen.join('') === want, seen.join('') === want ? '' : 'got ' + seen.join('')); };
  const U = (s, was, subs) => { const [t, o, w] = upd(s, was); return [t, o, subs, w]; };
  const F = (n, more, subs) => ['invoice.payment_failed', failP(n, more), subs], P = (id, subs) => ['invoice.payment_succeeded', paidI(id), subs];
  const pd = [plan('past_due', 'in_1')], un = [plan('unpaid', 'in_1')], un2 = [plan('unpaid', 'in_2')], good = (i) => [plan('active', i)];
  await story('O=open H=on hold. Card fails, a retry works', 'OOOO', [F(1, true, pd), U(pd[0], 'active', pd), P('in_1', good('in_1')), U(good('in_1')[0], 'past_due', good('in_1'))]);
  await story('all retries fail, the customer pays', 'OHHOO', [F(1, true, pd), F(2, false, pd), U(un[0], 'past_due', un), P('in_1', good('in_1')), U(good('in_1')[0], 'unpaid', good('in_1'))]);
  await story('...the same with the last two events swapped', 'HHOO', [U(un[0], 'past_due', un), F(2, false, un), U(good('in_1')[0], 'unpaid', good('in_1')), P('in_1', good('in_1'))]);
  await story('pays the old invoice after a renewal date, then the newest', 'HHHOO', [F(2, false, pd), U(un[0], 'past_due', un), P('in_1', un2), P('in_2', good('in_2')), U(good('in_2')[0], 'unpaid', good('in_2'))]);
  await story('plan and seat unpaid: pays the seat, then the plan', 'HHHO', [U(un[0], 'past_due', [...un, seat('unpaid', 'in_S')]), P('in_S', [...un, seat('active', 'in_S')]), U(seat('active', 'in_S'), 'unpaid', [...un, seat('active', 'in_S')]), P('in_1', [...good('in_1'), seat('active', 'in_S')])]);
  await story('pays, then the old failure and the old "unpaid" arrive late', 'HOOO', [F(2, false, un), P('in_1', good('in_1')), F(2, false, good('in_1')), U(un[0], 'past_due', good('in_1'))]);
  await story('a good customer whose new seat is declined', 'OO', [['invoice.payment_failed', failedInv({ id: 'in_S', ...ofSub('sub_SEAT'), billing_reason: 'subscription_create', next_payment_attempt: null }), [...good('in_1'), seat('incomplete', 'in_S')]], U(seat('incomplete_expired', 'in_S'), 'incomplete', [...good('in_1'), seat('incomplete_expired', 'in_S')])]);
  applyUpdates = false; PF.status = 'active'; PF.plan = 'starter'; PF.stripe_subscription_id = 'sub_PF1';
}

// ── The newest renewal is paid: older unpaid invoices of that subscription are cancelled ──
{
  const listOpen = 'invoices?subscription=sub_PF1&status=open&limit=100';
  const old = (id, over = {}) => ({ id, customer: 'cus_PF1', status: 'open', billing_reason: 'subscription_cycle', collection_method: 'charge_automatically', created: 1000, amount_due: 1949, amount_paid: 0, next_payment_attempt: null, ...over });
  const voids = (w) => w.stripe.filter(c => c.method === 'POST' && c.path.endsWith('/void')).map(c => c.path.split('/')[1]).join();
  const pay = async (open, { over = {}, latest = 'in_NEW', fail = [] } = {}) => {
    stripeObjs = { [listOpen]: open && { data: open }, 'subscriptions/sub_PF1': S('sub_PF1', 'active', latest) };
    stripePosts = Object.fromEntries((open || []).map(i => ['invoices/' + i.id + '/void', fail.includes(i.id) ? null : { ...i, status: 'void' }]));
    mailCalls.length = 0; evening.rows = [];
    const w = await webhook('invoice.payment_succeeded', failedInv({ id: 'in_NEW', status: 'paid', amount_paid: 1949, created: 5000, ...ofSub('sub_PF1'), ...over }));
    stripeObjs = {}; stripePosts = {}; return { ...w, mail: [...mailCalls], kept: evening.rows.map(x => x.message) };
  };
  let v = await pay([old('in_O1'), old('in_O2', { created: 3000 })]);
  ok('newest renewal paid: both older unpaid invoices are cancelled', v.status === 200 && voids(v) === 'in_O1,in_O2');
  ok('...the 8 pm email will say how many and how much', v.mail.length === 0 && v.kept.length === 1 && v.kept[0].includes('2 cancelled (CAD 38.98)'));
  ok('...and the audit log keeps which', tables.audit_log.some(x => x.event === 'older_invoices_cancelled' && x.detail?.cancelled?.join() === 'in_O1,in_O2' && x.detail.paid === 'in_NEW'));
  for (const [what, i] of [['still being retried by Stripe', old('in_X', { next_payment_attempt: 9999 })], ['partly paid', old('in_X', { amount_paid: 500 })], ['newer than the paid one', old('in_X', { created: 6000 })],
    ['of another customer', old('in_X', { customer: 'cus_OTHER' })], ['the paid one itself', old('in_NEW')], ['with an odd id', old('in_X/../y')], ['not open', old('in_X', { status: 'draft' })], ['without a date', old('in_X', { created: undefined })],
    ['for a plan change', old('in_X', { billing_reason: 'subscription_update' })], ['made by hand', old('in_X', { billing_reason: 'manual' })], ['sent with payment terms', old('in_X', { collection_method: 'send_invoice' })]]) {
    v = await pay([i]); ok(`an invoice ${what} is never cancelled`, v.status === 200 && voids(v) === '' && v.kept.length === 1 && !v.kept[0].includes('Older unpaid'));
  }
  v = await pay([old('in_O1')], { latest: 'in_NEWER' }); ok('the paid invoice is not the newest one: nothing cancelled', voids(v) === '');
  for (const [what, over] of [['an upgrade in the middle of the month', { billing_reason: 'subscription_update' }], ['a first payment', { billing_reason: 'subscription_create' }], ['an invoice settled without money', { amount_paid: 0 }], ['an invoice not marked as paid', { status: 'open' }], ['an invoice without a subscription', { parent: undefined }]]) {
    v = await pay([old('in_O1')], { over }); ok(`${what} cancels nothing, and Stripe is not asked`, voids(v) === '' && !v.stripe.some(c => c.path.startsWith('invoices?')));
  }
  v = await pay([old('in_O1'), old('in_O2')], { fail: ['in_O1'] });
  ok('one cancellation fails: still 200, the other is done, the email says which part is left', v.status === 200 && v.mail[0].html.includes('1 cancelled (CAD 19.49)') && v.mail[0].html.includes('1 not confirmed as cancelled') && tables.audit_log.some(x => x.detail?.unconfirmed?.join() === 'in_O1' && x.detail.cancelled.join() === 'in_O2'));
  v = await pay(null); ok('the list cannot be read: still 200, one email that says to look in Stripe', v.status === 200 && v.mail.length === 1 && v.mail[0].html.includes('Could not be checked'));
  v = await pay([old('in_O1')], { latest: { id: 'in_NEW' } }); ok('newest invoice sent as an object by Stripe: still cancels the older one', voids(v) === 'in_O1');
  stripeObjs = { [listOpen]: { data: [old('in_O1')] }, 'subscriptions/sub_PF1': null }; mailCalls.length = 0;
  v = await webhook('invoice.payment_succeeded', failedInv({ id: 'in_NEW', status: 'paid', amount_paid: 1949, created: 5000, ...ofSub('sub_PF1') })); stripeObjs = {};
  ok('the subscription cannot be read: nothing cancelled, 200, the email says to look', v.status === 200 && voids(v) === '' && mailCalls.length === 1 && mailCalls[0].html.includes('Could not be checked'));
  const held = (subs) => { stripePosts = { 'invoices/in_O1/void': { status: 'void' } }; return hold(() => webhook('invoice.payment_succeeded', failedInv({ id: 'in_NEW', status: 'paid', amount_paid: 1949, created: 5000, ...ofSub('sub_PF1') })), subs, { [listOpen]: { data: [old('in_O1')] }, 'subscriptions/sub_PF1': S('sub_PF1', 'active', 'in_NEW') }); };
  evening.rows = []; v = await held([S('sub_PF1', 'active', 'in_NEW')]); ok('an account on hold pays the newest invoice: reopened, the older one cancelled, told at 8 pm', opened(v) && voids(v) === 'in_O1' && v.mail.length === 0 && evening.rows.length === 1 && evening.rows[0].message.includes('1 cancelled'));
  v = await held([S('sub_PF1', 'active', 'in_NEW'), S('sub_SEAT', 'unpaid', 'in_SEAT', SEAT)]); ok('...with a seat still unpaid: stays on hold, only the plan invoice is cancelled', !opened(v) && voids(v) === 'in_O1' && v.mail[0].html.includes('still suspended'));
  v = await held(null); ok('...Stripe not answering at the reopening step: 500 before anything is cancelled', v.status === 500 && voids(v) === '' && v.mail.length === 0);
  stripePosts = {};
  // At most once in 12 months per account.
  const past = async (days, admin = 'pf1', event = 'older_invoices_cancelled') => {
    const keep = tables.audit_log; tables.audit_log = [{ admin_id: admin, event, detail: {}, at: new Date(Date.now() - days * 86400000).toISOString() }];
    const w = await pay([old('in_O1')]); tables.audit_log = keep; return w;
  };
  for (const d of [8, 31, 200, 364]) { v = await past(d); ok(`already cancelled ${d} days ago: the older invoice stays open and the email says so`, v.status === 200 && voids(v) === '' && v.mail.length === 1 && v.mail[0].html.includes('1 still open (CAD 19.49)')); }
  v = await past(366); ok('...more than 12 months ago: cancelled again', voids(v) === 'in_O1');
  v = await past(3); ok('...a few days ago is the same hold (plan, then seat): cancelled', voids(v) === 'in_O1');
  v = await past(31, 'someone-else'); ok("...another account's does not count", voids(v) === 'in_O1');
  v = await past(31, 'pf1', 'billing_link_used'); ok('...nor another kind of record', voids(v) === 'in_O1');
  auditReadFails = true; v = await pay([old('in_O1')]); auditReadFails = false;
  ok('the limit cannot be read: nothing cancelled, 200, the email says to look', v.status === 200 && voids(v) === '' && v.mail[0].html.includes('Could not be checked'));
  v = await pay([]); ok('an ordinary renewal: nothing cancelled, no extra line', voids(v) === '' && v.kept.length === 1 && !v.kept[0].includes('Older unpaid'));
}

// ── The billing link shows the invoice that matters ──
{
  const id = 'aaaaaaaa-0000-4000-8000-000000000006', o = tables.admins.find(x => x.id === id); o.stripe_subscription_id = 'sub_plan';
  const inv = (n) => ({ id: 'in_' + n, status: 'open', customer: 'cus_NOINV', hosted_invoice_url: 'https://invoice.stripe.com/i/acct_x/' + n });
  const open = async (subs) => { stripeObjs = { [subsPath]: { data: subs }, ...Object.fromEntries(['PLAN', 'SEAT', 'INC'].map(n => ['invoices/in_' + n, inv(n)])) }; const x = await call('billing_link_open', { token: await mint(id) }, ip()); stripeObjs = {}; return x.json?.url?.split('/').pop(); };
  ok('plan and seat unpaid, the seat listed first: the plan invoice', await open([S('sub_seat', 'unpaid', 'in_SEAT'), S('sub_plan', 'unpaid', 'in_PLAN')]) === 'PLAN');
  ok('an unfinished purchase listed first: still the unpaid plan', await open([S('sub_inc', 'incomplete', 'in_INC'), S('sub_plan', 'unpaid', 'in_PLAN')]) === 'PLAN');
  ok('plan being retried, seat unpaid: the seat, which is what holds the account', await open([S('sub_plan', 'past_due', 'in_PLAN'), S('sub_seat', 'unpaid', 'in_SEAT')]) === 'SEAT');
  ok('only the seat is unpaid: the seat invoice', await open([S('sub_plan', 'active', 'in_PLAN'), S('sub_seat', 'unpaid', 'in_SEAT')]) === 'SEAT');
}
ok('a finalized draft leaves a trace in the audit log', tables.audit_log.some(x => x.event === 'billing_link_used' && x.detail?.finalized === 'in_DRAFT1'));
// ── Payments received wait for the 8 pm email ──
const paidHook = async (mode, evt, over = {}) => { evening.mode = mode; mailCalls.length = 0; const w = await webhook('invoice.payment_succeeded', failedInv({ status: 'paid', amount_paid: 1949, id: 'x', ...over }), evt); evening.mode = 'ok'; return { ...w, mail: [...mailCalls] }; };
evening.rows = [];
let pw = await paidHook('ok', 'evt_pay_1');
const kept1 = evening.rows[0] || {};
ok('a payment is kept for the evening, no email now', pw.status === 200 && pw.mail.length === 0 && evening.rows.length === 1 && kept1.kind === 'payment');
ok('...with amount, customer, plan, email and Stripe customer', /^CAD 19\.49 — /.test(kept1.subject) && ['Starter ($19.49/mo)', 'test-owner@example.test', 'cus_PF1'].every(x => kept1.message.includes(x)), JSON.stringify(kept1));
ok('...under a valid uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/.test(kept1.id));
tables.processed_webhook_events = []; await paidHook('ok', 'evt_pay_1');
ok('the same Stripe event again: still one row', evening.rows.length === 1);
await paidHook('ok', 'evt_pay_2'); ok('another payment: a second row', evening.rows.length === 2);
evening.rows = []; await paidHook('ok', 'evt_pay_0', { amount_paid: 0 }); ok('a 0 dollar invoice: nothing', evening.rows.length === 0 && mailCalls.length === 0);
for (const mode of ['down', 'stuck', 'refused', 'lost']) {
  evening.rows = []; pw = await paidHook(mode, 'evt_pay_' + mode);
  ok(`queue ${mode}: 200 to Stripe, mailed at once, exactly once`, pw.status === 200 && pw.mail.length === 1 && evening.rows.length === 0 && pw.mail[0].idem === 'payment-received-evt_pay_' + mode);
}
{ const keep = tables.companies; tables.companies = [{ admin_id: 'pf1', name: '😀'.repeat(400) }]; evening.rows = []; await paidHook('ok', 'evt_pay_long'); tables.companies = keep;
  ok('a very long company name fits the table, no broken character', [...evening.rows[0].subject].length === 300 && evening.rows[0].subject.isWellFormed()); }
{ const keep = tables.companies; tables.companies = [{ admin_id: 'pf1', name: 'Two\r\nLines' }]; pw = await paidHook('down', 'evt_pay_nl'); tables.companies = keep;
  ok('no line break reaches the subject of the immediate email', pw.mail.length === 1 && !/[\r\n]/.test(pw.mail[0].subject) && /Two/.test(pw.mail[0].subject)); }
await paidHook('down', 'evt_pay_mail');
ok('the "Payment received" email now names the plan too, and is otherwise as before', mailCalls.length === 1 && mailCalls[0].html.includes('Starter ($19.49/mo)') && mailCalls[0].html.includes('Payment received') && !/Next retry|Payment failed/.test(mailCalls[0].html));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
