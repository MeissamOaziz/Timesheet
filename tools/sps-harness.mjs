// Offline harness for supabase/functions/send-period-summary: loads the REAL function with a stubbed database
// (an in-memory table set behind the small part of the supabase-js query API the function uses), a stubbed Resend and
// no real waiting. Nothing leaves the process. Used by period-summary-cron-test.mjs and report-delivery-test.mjs.
//   const h = await loadSps({ env: {...} });   h.db, h.mails, h.resend (per-call answers), h.logged, h.waits, h.run(body)
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

process.env.TZ = 'UTC';   // the edge runtime runs in UTC; the function formats dates in the process zone
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SERVICE = 'test-service-key-not-a-real-one-000000000000';
export const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export async function loadSps({ env = {}, file = process.env.SPS_FILE || join(ROOT, 'supabase/functions/send-period-summary/index.ts') } = {}) {
  const db = { companies: [], employees: [], sites: [], punches: [], report_recipients: [], report_deliveries: [], __updates: [], __fail: {} };
  // __fail: { [table+':'+op]: (q) => error|undefined } lets a test make one read or write fail.
  class Q {
    constructor(t) { this.t = t; this.f = []; this.op = 'select'; this.rng = null; this.one = false; this.maybe = false; this.ord = []; this.ret = false; }
    select() { if (this.op !== 'select') this.ret = true; return this; }
    eq(c, v) { if (c === 'company_id') this.co = v; if (c === 'send_report') this.sr = true; this.f.push((r) => r[c] === v); return this; }
    in(c, vs) { this.f.push((r) => vs.includes(r[c])); return this; }
    gte(c, v) { this.f.push((r) => r[c] >= v); return this; }
    lte(c, v) { this.f.push((r) => r[c] <= v); return this; }
    lt(c, v) { this.f.push((r) => r[c] < v); return this; }
    not(c, op, v) { if (op === 'is' && v === null) this.f.push((r) => r[c] != null); return this; }
    // Only the "col.is.null,col.lt.X" shape the function uses.
    or(expr) {
      const parts = expr.split(',').map((p) => p.split('.'));
      this.f.push((r) => parts.some(([c, op, ...v]) => (op === 'is' && v[0] === 'null') ? r[c] == null : op === 'lt' ? (r[c] != null && r[c] < v.join('.')) : false));
      return this;
    }
    order(c, o) { this.ord.push([c, !o || o.ascending !== false]); return this; }
    range(a, b) { this.rng = [a, b]; return this; }
    single() { this.one = true; return this; }
    maybeSingle() { this.maybe = true; return this; }
    update(patch) { this.op = 'update'; this.patch = patch; return this; }
    upsert(row, opts = {}) { this.op = 'upsert'; this.row = row; this.opts = opts; return this; }
    then(res, rej) { try { res(this.run()); } catch (e) { rej(e); } }
    run() {
      if (db.__throwCo && this.t === 'employees' && this.co === db.__throwCo) throw new Error('simulated failure: owner text Not/A_Zone');
      if (db.__errorCo && this.t === 'employees' && this.sr && this.co === db.__errorCo) return { data: null, error: { message: 'read failed near someone@example.test' } };
      const hook = db.__fail[`${this.t}:${this.op}`];
      const forced = hook && hook(this);
      if (forced) return { data: null, error: forced };
      const table = db[this.t] || (db[this.t] = []);
      if (this.op === 'upsert') {
        const keys = String(this.opts.onConflict || 'id').split(',');
        const clash = table.find((r) => keys.every((k) => r[k] === this.row[k]));
        if (clash) return { data: this.opts.ignoreDuplicates ? [] : null, error: this.opts.ignoreDuplicates ? null : { message: 'duplicate' } };
        const row = { id: randomUUID(), status: 'claimed', attempts: 1, created_at: new Date().toISOString(), ...this.row };
        table.push(row);
        return { data: this.ret ? [{ ...row }] : null, error: null };
      }
      let rows = table.filter((r) => this.f.every((f) => f(r)));
      if (this.op === 'update') {
        rows.forEach((r) => Object.assign(r, this.patch));
        db.__updates.push({ t: this.t, patch: this.patch, n: rows.length });
        return { data: this.ret ? rows.map((r) => ({ ...r })) : null, error: null };
      }
      for (const [c, asc] of [...this.ord].reverse()) rows = [...rows].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (asc ? 1 : -1));
      if (this.rng) rows = rows.slice(this.rng[0], this.rng[1] + 1);
      rows = rows.map((r) => ({ ...r }));
      if (this.one) return rows.length ? { data: rows[0], error: null } : { data: null, error: { message: 'not found' } };
      if (this.maybe) return { data: rows[0] || null, error: null };
      return { data: rows, error: null };
    }
  }
  globalThis.__stubSupabase = { createClient: () => ({ from: (t) => new Q(t), rpc: async () => ({ data: true, error: null }) }) };

  const ENV = { SUPABASE_URL: 'http://db.invalid', SUPABASE_SERVICE_ROLE_KEY: SERVICE, RESEND_API_KEY: 're_test_stub', ...env };
  let handler = null;
  globalThis.Deno = { env: { get: (k) => ENV[k] }, serve: (h) => { handler = h; } };
  const mails = [];          // delivered messages (payload + idempotency key)
  const attempts = [];       // every call to Resend: { to, status, key }
  // resend(to, payload, key, n) -> status for this call (default 200). n = attempts so far for this key/to.
  const ctl = { resend: null };
  const seenKeys = new Map();
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === 'https://api.resend.com/emails') {
      const payload = JSON.parse(init.body);
      const key = init.headers?.['Idempotency-Key'] || '';
      const to = payload.to[0];
      const n = attempts.filter((a) => a.to === to && a.key === key).length;
      let status = ctl.resend ? ctl.resend(to, payload, key, n) : 200;
      let errName = '';
      if (status && typeof status === 'object') { errName = status.name || ''; status = status.status; }   // e.g. { status: 409, name: 'invalid_idempotent_request' }
      if (status === 'throw') { attempts.push({ to, status: 'network', key }); throw new TypeError('network down'); }
      attempts.push({ to, status, key });
      if (status === 200) {
        // Like Resend: one message per idempotency key; a repeat returns the first id without sending.
        if (key && seenKeys.has(key)) return new Response(JSON.stringify({ id: seenKeys.get(key) }), { status: 200 });
        const mid = 'msg_' + (mails.length + 1);
        if (key) seenKeys.set(key, mid);
        mails.push({ ...payload, key });
        return new Response(JSON.stringify({ id: mid }), { status: 200 });
      }
      return new Response(JSON.stringify({ name: errName || 'error', message: `refused for ${to}` }), { status, headers: status === 429 ? { 'retry-after': '1' } : {} });
    }
    return new Response('[]', { status: 200 });   // internal_secrets and anything else: nothing
  };
  // A settable clock: ctl.now (ms) when set, else the real time. Only Date.now() and new Date() with no argument move.
  const RealDate = globalThis.__RealDate || (globalThis.__RealDate = Date);
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length) super(...a); else super(ctl.now ?? RealDate.now()); }
    static now() { return ctl.now ?? RealDate.now(); }
  };
  // No real waiting: record the wait and run the callback at once.
  const waits = [];
  globalThis.setTimeout = (fn, ms) => { waits.push(ms); fn(); return 0; };
  const logged = [];
  console.error = (...a) => { logged.push(a.map(String).join(' ')); };

  const src = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const IMPORT = "import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';";
  if (!src.includes(IMPORT)) throw new Error('the function no longer imports supabase-js the expected way');
  const tmp = join(mkdtempSync(join(os.tmpdir(), 'sps-')), 'sps.ts');
  writeFileSync(tmp, src.replace(IMPORT, 'const { createClient } = globalThis.__stubSupabase;'));
  await import(pathToFileURL(tmp).href);
  if (typeof handler !== 'function') throw new Error('the function registered no handler');
  const run = async (body = {}, auth = true) => {
    const res = await handler(new Request('http://x/send-period-summary', { method: 'POST', headers: auth ? { Authorization: `Bearer ${SERVICE}` } : {}, body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  return { db, mails, attempts, ctl, waits, logged, run, handler: () => handler };
}

// Company-local calendar helpers for fixtures.
export function localNow(tz, ms = Date.now()) {
  const lp = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', weekday: 'short' })
    .formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return { date: `${lp.year}-${lp.month}-${lp.day}`, hour: Number(lp.hour), dow: { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[lp.weekday] };
}
export const day = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
