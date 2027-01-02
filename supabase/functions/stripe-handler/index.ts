// stripe-handler — Supabase Edge Function
// Uses raw fetch for Stripe API calls (avoids Deno SDK compatibility issues)
// JWT verification: OFF
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { crypto } from "https://deno.land/std@0.168.0/crypto/mod.ts";
// ── Environment ───────────────────────────────────────────────────────────────
const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
// Referral program: the id of the Stripe coupon (10% off, once) given to a referred account's first checkout.
// Not set = no referral discount is ever added; everything else behaves as before.
const REFERRAL_COUPON_ID = Deno.env.get("REFERRAL_COUPON_ID");
// Same inbox as the weekly digest, churn survey and punch alerts: the one place these land.
// Where owner notices go: a server setting, so no personal address sits in this public file. Missing or malformed: the
// support address, so that no notice is lost.
const INBOX_SETTING = (Deno.env.get("TEAM_INBOX") ?? "").trim();
const INBOX_IS_SET = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(INBOX_SETTING);
if (!INBOX_IS_SET) console.error("TEAM_INBOX is not set: owner notices go to the support address");
const OWNER_INBOX = INBOX_IS_SET ? INBOX_SETTING : "support@punchclock.ca";
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
const corsHeaders = {
  "Access-Control-Allow-Origin": "https://www.punchclock.ca",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, stripe-signature",
  "Access-Control-Max-Age": "86400"
};
// ── Stripe Price IDs (Sandbox) ────────────────────────────────────────────────
const PRICE_IDS: Record<string, string> = {
  starter: "price_1TM5NRIhFqyQNAEWBIazJeAo",
  growth: "price_1TM5NPIhFqyQNAEW2itq6QuX",
  business: "price_1TM5NPIhFqyQNAEWLuYZjimL",
  extra_seat: "price_1TM5NMIhFqyQNAEWRPqJ23ZY",
  scheduling_addon: "price_1TM5NMIhFqyQNAEWo4s8iSpb"
};
const KNOWN_PRICE_TO_PLAN: Record<string, string> = {
  "price_1TM5NRIhFqyQNAEWBIazJeAo": "starter",
  "price_1TM5NPIhFqyQNAEW2itq6QuX": "growth",
  "price_1TM5NPIhFqyQNAEWLuYZjimL": "business",
  "price_1TM5NMIhFqyQNAEWRPqJ23ZY": "extra_seat",
  "price_1TM5NMIhFqyQNAEWo4s8iSpb": "scheduling_addon"
};
const MAIN_PLAN_PRICES = new Set([
  PRICE_IDS.starter,
  PRICE_IDS.growth,
  PRICE_IDS.business,
]);
// Growth and Business (and comped Unlimited) include Scheduling since 2026-11-26; on Starter it stays a paid add-on.
// Same rule as secure-db's schedulingActive, the database's admin_scheduling_active and the website.
const SCHEDULING_INCLUDED_PLANS = new Set(["growth", "business", "unlimited"]);
const PLAN_LABELS: Record<string, string> = {
  starter: "Starter ($19.49/mo)",
  growth: "Growth ($39.49/mo)",
  business: "Business ($79.49/mo)",
  extra_seat: "Extra Seat add-on ($19.49/mo)",
  scheduling_addon: "Scheduling add-on ($14.95/mo)",
};
const BILLING_REASON_LABELS: Record<string, string> = {
  subscription_create: "New subscription",
  subscription_cycle: "Renewal payment",
  subscription_update: "Plan change",
  subscription_threshold: "Usage threshold reached",
  manual: "Manual invoice",
};
// ── Raw Stripe API helpers ────────────────────────────────────────────────────
function flattenParams(obj, prefix = "") {
  const parts = [];
  for (const [k, v] of Object.entries(obj)){
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v !== null && v !== undefined && typeof v === "object" && !Array.isArray(v)) {
      parts.push(...flattenParams(v, key));
    } else if (v !== null && v !== undefined) {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts;
}
async function stripePost(path, params, idempotencyKey?: string) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {})
    },
    body: flattenParams(params).join("&")
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Stripe error ${res.status}`);
  return data;
}
async function stripeGet(path: string) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { "Authorization": `Bearer ${STRIPE_SECRET_KEY}` }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Stripe error ${res.status}`);
  return data;
}
// An owner who moves to a plan that includes Scheduling must not keep paying for the separate add-on. Each running
// add-on subscription of that customer is set to end with the period already paid: no refund (Terms), no further
// charge. Its own customer.subscription.deleted event then clears scheduling_addon, and the plan keeps Scheduling on.
// Only a subscription made of nothing but the add-on price is touched, never the main plan's subscription.
async function endSchedulingAddon(customerId: unknown): Promise<number> {
  if (typeof customerId !== "string" || !/^cus_[A-Za-z0-9]+$/.test(customerId)) return 0;
  const list = await stripeGet(`subscriptions?customer=${customerId}&status=all&limit=100`);
  let ended = 0;
  for (const sub of list?.data || []) {
    if (!["active", "trialing", "past_due"].includes(sub.status) || sub.cancel_at_period_end) continue;
    const items = sub.items?.data || [];
    if (!items.length || !items.every((it) => it.price?.id === PRICE_IDS.scheduling_addon)) continue;
    await stripePost(`subscriptions/${sub.id}`, { cancel_at_period_end: "true" }, `end-scheduling-addon-${sub.id}`);
    ended++;
  }
  return ended;
}
async function endSchedulingAddonSafely(customerId: unknown, why: string): Promise<void> {
  // Never allowed to fail the webhook: Stripe would retry and replay the plan change.
  try {
    const n = await endSchedulingAddon(customerId);
    if (n) console.log(`scheduling add-on set to end at period end (${why}): ${n}`);
  } catch (e) { console.error("endSchedulingAddon failed:", (e as Error).message); }
}
// ── Response helpers ──────────────────────────────────────────────────────────
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
}
function ok() {
  return new Response("OK", {
    status: 200,
    headers: corsHeaders
  });
}
// ── DB helpers ────────────────────────────────────────────────────────────────
// A lookup that FAILED is not "no account": it throws, and the webhook answers 500 so Stripe sends the event again.
// PGRST116 (several rows) and 22P02 (an id that is not one) stay "not found", as before: retrying would never help.
function lookupResult(data: any, error: any) {
  if (error && error.code !== "PGRST116" && error.code !== "22P02") throw new Error(`account lookup failed (${error.code ?? "no code"})`);
  return data;
}
async function getAdminByCustomerId(customerId) {
  const { data, error } = await supabase.from("admins").select("id, plan, status, extra_seats, scheduling_addon, stripe_subscription_id").eq("stripe_customer_id", customerId).is("parent_admin_id", null).maybeSingle();
  return lookupResult(data, error);
}
async function getAdminById(adminId) {
  const { data, error } = await supabase.from("admins").select("id, plan, status, extra_seats, scheduling_addon, stripe_customer_id, stripe_subscription_id").eq("id", adminId).maybeSingle();
  return lookupResult(data, error);
}
// ── Who is calling? (checkout and portal) ─────────────────────────────────────────────────────
// These two actions used to trust an `adminId` (and a `priceId`) sent by the browser, so anyone who
// knew an account's id could open that customer's billing portal, and any price could be attached to
// any plan label. The caller is now identified by their admin session token, only the account OWNER
// may manage the subscription, and prices come from this file's own list.
const TOKEN_RE = /^[A-Za-z0-9_-]{1,200}$/;
// allowSuspended: the billing portal only. An OWNER suspended for non-payment must still be able to fix the card
// (audit E-09); a suspended co-admin or manager (that is how they are removed) never gets in.
async function resolveBillingOwner(sessionToken: unknown, allowSuspended = false): Promise<{ id: string; email: string } | { error: string; status: number }> {
  if (typeof sessionToken !== "string" || !TOKEN_RE.test(sessionToken)) return { error: "Please sign in again", status: 401 };
  // Tokens are stored hashed (2026-11-20): the database function does the comparison.
  const { data: rows } = await supabase.rpc("_admin_session_lookup", { p_token: sessionToken });
  const s = Array.isArray(rows) ? rows[0] : null;
  if (!s || new Date(s.expires_at as string).getTime() <= Date.now()) return { error: "Please sign in again", status: 401 };
  const { data: a } = await supabase.from("admins").select("id, email, parent_admin_id, status").eq("id", s.admin_id).maybeSingle();
  const suspendedOwner = allowSuspended && !!a && a.status === "suspended" && !a.parent_admin_id;
  if (!a || !(a.status === "active" || a.status === "pending_invite" || suspendedOwner)) return { error: "Please sign in again", status: 401 };
  if (a.parent_admin_id) return { error: "Only the account owner can manage the subscription", status: 403 };
  return { id: a.id as string, email: a.email as string };
}
// Redirect targets must stay on our own site.
function safeReturnUrl(candidate: unknown, fallback: string): string {
  return typeof candidate === "string" && /^https:\/\/www\.punchclock\.ca(\/|\?|#|$)/.test(candidate) ? candidate : fallback;
}
// A constant-time comparison for the one action reserved for server-to-server use.
function bearerIsServiceKey(req: Request): boolean {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") || "");
  if (!m || !SUPABASE_SERVICE_KEY) return false;
  const a = new TextEncoder().encode(m[1]), b = new TextEncoder().encode(SUPABASE_SERVICE_KEY);
  let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return r === 0;
}
// The nightly pg_cron job (migration 20261201_referral_reconcile_cron.sql) sends the shared cron_secret of
// internal_secrets, like the other scheduled jobs; the service key is accepted too. Loaded once per isolate,
// compared in constant time, fails closed. Used by referral_reconcile only.
let _cronSecret = "";
async function bearerIsServerCaller(req: Request): Promise<boolean> {
  if (bearerIsServiceKey(req)) return true;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") || "");
  if (!m) return false;
  if (!_cronSecret) {
    try {
      const { data } = await supabase.from("internal_secrets").select("value").eq("key", "cron_secret").maybeSingle();
      if (typeof data?.value === "string" && data.value.length >= 32) _cronSecret = data.value;
    } catch (_e) { /* fail closed */ }
  }
  if (!_cronSecret) return false;
  const a = new TextEncoder().encode(m[1]), b = new TextEncoder().encode(_cronSecret);
  let r = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) r |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return r === 0;
}
async function getAdminContact(adminId: string): Promise<{ name: string; email: string } | null> {
  const { data } = await supabase.from("admins").select("name, email").eq("id", adminId).maybeSingle();
  return data;
}
async function getCompanyNames(adminId: string): Promise<string[]> {
  const { data } = await supabase.from("companies").select("name").eq("admin_id", adminId);
  return ((data ?? []) as Array<{ name: string }>).map((c) => c.name);
}
// ── Payment notifications ─────────────────────────────────────────────────────
// Every time money actually moves the owner is told: in the 8 pm email (send-weekly-digest/daily.ts) since 2027-01-02,
// at once when it needs him (account still on hold, older invoice to check) or the evening queue cannot be used. Fires from invoice.payment_succeeded rather than
// checkout.session.completed: that is the one event Stripe sends for every successful charge,
// first payment and renewal alike, so one hook covers "just subscribed and paid" and every
// month after without double-sending for the same charge.
function escHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));
}
function resolveInvoicePlan(invoice: any): string | undefined {
  for (const line of invoice.lines?.data ?? []) {
    const priceId = line.price?.id ?? line.pricing?.price_details?.price ?? line.plan?.id;
    if (priceId && KNOWN_PRICE_TO_PLAN[priceId]) return KNOWN_PRICE_TO_PLAN[priceId];
  }
  return undefined;
}
function paymentEmailHtml(opts: {
  amount: string; currency: string; reason: string; customerLabel: string;
  email: string; planLabel: string; stripeCustomerId: string;
  failed?: { rows: Array<[string, string]>; note: string };   // set = the "Payment failed" version of the same card
  heldNote?: string;   // a payment came in, but the account stays on hold
  rows?: Array<[string, string]>;   // extra lines of a "Payment received" email
}): string {
  const title = opts.failed
    ? `<div style="font-size:18px;font-weight:700;color:#dc2626">&#9888;&#65039; Payment failed</div>`
    : `<div style="font-size:18px;font-weight:700;color:#22c55e">&#128176; Payment received</div>`;
  const extraRows = (opts.failed?.rows ?? opts.rows ?? []).map(([k, v]) =>
    `
      <tr><td style="padding:6px 0;border-top:1px solid #e2e8f0;color:#64748b">${escHtml(k)}</td><td style="padding:6px 0;border-top:1px solid #e2e8f0;text-align:right">${escHtml(v)}</td></tr>`).join("");
  const noteText = opts.failed?.note ?? opts.heldNote;
  const note = noteText
    ? `
    <div style="margin-top:18px;padding:12px 14px;background:#fef2f2;border-radius:8px;font-size:13px;line-height:1.5;color:#1e293b">${escHtml(noteText)}</div>`
    : "";
  return `<!DOCTYPE html><html><body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 16px"><tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08)">
  <tr><td style="background:#ffffff;border-bottom:1px solid #e2e8f0;padding:20px 28px">${title}</td></tr>
  <tr><td style="padding:22px 28px">
    <div style="font-size:28px;font-weight:700;color:#1e293b;margin-bottom:4px">${escHtml(opts.currency)} ${escHtml(opts.amount)}</div>
    <div style="font-size:13px;color:#64748b;margin-bottom:18px">${escHtml(opts.reason)}</div>
    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#1e293b">
      <tr><td style="padding:6px 0;border-top:1px solid #e2e8f0;color:#64748b">Customer</td><td style="padding:6px 0;border-top:1px solid #e2e8f0;text-align:right;font-weight:600">${escHtml(opts.customerLabel)}</td></tr>
      <tr><td style="padding:6px 0;border-top:1px solid #e2e8f0;color:#64748b">Email</td><td style="padding:6px 0;border-top:1px solid #e2e8f0;text-align:right">${escHtml(opts.email || "—")}</td></tr>
      <tr><td style="padding:6px 0;border-top:1px solid #e2e8f0;color:#64748b">Item</td><td style="padding:6px 0;border-top:1px solid #e2e8f0;text-align:right">${escHtml(opts.planLabel)}</td></tr>${extraRows}
      <tr><td style="padding:6px 0;border-top:1px solid #e2e8f0;color:#64748b">Stripe customer</td><td style="padding:6px 0;border-top:1px solid #e2e8f0;text-align:right;font-family:monospace;font-size:11px">${escHtml(opts.stripeCustomerId)}</td></tr>
    </table>${note}
  </td></tr>
</table></td></tr></table></body></html>`;
}
// idempotencyKey: Resend sends only once for the same key (kept 24 h).
async function sendMail(to: string, subject: string, html: string, idempotencyKey?: string): Promise<boolean> {
  if (!RESEND_API_KEY) { console.error("RESEND_API_KEY not set — email not sent"); return false; }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify({ from: "PunchClock Crew <noreply@punchclock.ca>", to: [to], subject, html }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) { console.error(`Resend error: ${await res.text()}`); return false; }
    return true;
  } catch (e) {
    console.error("sendMail failed:", (e as Error).message);
    return false;
  }
}
async function sendOwnerEmail(subject: string, html: string, idempotencyKey?: string): Promise<void> {
  await sendMail(OWNER_INBOX, subject, html, idempotencyKey);
}
// Keeps a payment or referral credit for the 8 pm email; false = not kept, the caller mails it now. The id comes from
// `key` (the Stripe event, the reward row), so a repeat finds the same row, or the (owner_note, id) mark once the evening email went out: never listed twice.
async function keepForEvening(kind: "payment" | "referral", key: string, subject: string, message: string): Promise<boolean> {
  const queue = (query: string, init: RequestInit = {}) => fetch(`${SUPABASE_URL}/rest/v1/owner_evening_notes${query}`, {
    ...init,
    headers: { apikey: SUPABASE_SERVICE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=minimal" },
    signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  // An older row still there means that the 8 pm email is not going out.
  const old = await queue(`?select=id&limit=1&created_at=lt.${new Date(Date.now() - 26 * 3600000).toISOString()}`);
  const rows = old?.ok ? await old.json().catch(() => null) : null;
  if (!Array.isArray(rows) || rows.length) { console.error(`evening ${kind}: queue stuck or unreadable, mailed now instead`); return false; }
  const h = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${kind}:${key}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const cut = (s: string, n: number) => [...s].slice(0, n).join("");   // whole characters, the table's own limits
  const q = await queue("?on_conflict=id", { method: "POST", body: JSON.stringify({ id, kind, subject: cut(subject, 300), message: cut(message, 10000) }) });
  if (q?.ok) return true;
  await queue(`?id=eq.${id}`, { method: "DELETE" });   // stored after all, but the answer was lost: not told twice
  console.error(`evening ${kind}: not stored, mailed now instead`);
  return false;
}
async function notifyPayment(invoice: any, adminId: string, eventId: string, stillHeld = false, rows: Array<[string, string]> = []): Promise<void> {
  // A $0 invoice (100%-off coupon, a credit-balance top-up) is not a payment — nothing moved.
  if (!invoice.amount_paid || invoice.amount_paid <= 0) return;
  const [contact, companies] = await Promise.all([getAdminContact(adminId), getCompanyNames(adminId)]);
  const plan = resolveInvoicePlan(invoice);
  const planLabel = plan ? (PLAN_LABELS[plan] ?? plan) : "Unknown item";
  const reason = BILLING_REASON_LABELS[invoice.billing_reason as string] ?? (invoice.billing_reason || "Payment");
  const amount = (invoice.amount_paid / 100).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const currency = String(invoice.currency ?? "cad").toUpperCase();
  const customerLabel = companies.length ? companies.join(", ") : (contact?.name || contact?.email || "Unknown customer");
  // At once: the account is still on hold, or a line asks him to look in Stripe. Only "N cancelled" asks for nothing.
  const nothingToDo = !stillHeld && rows.every(([, v]) => /^\d+ cancelled \(/.test(v));
  if (nothingToDo && await keepForEvening("payment", eventId, `${currency} ${amount} — ${customerLabel}`, [
    reason, `Item: ${planLabel}`, `Email: ${contact?.email || "—"}`, ...rows.map(([k, v]) => `${k}: ${v}`), `Stripe customer: ${invoice.customer ?? ""}`,
  ].join("\n"))) return;
  const html = paymentEmailHtml({
    amount, currency, reason, customerLabel,
    email: contact?.email ?? "", planLabel, stripeCustomerId: String(invoice.customer ?? ""), rows,
    ...(stillHeld ? { heldNote: "The account is still suspended: another subscription invoice of this customer is unpaid. It reopens by itself once the newest invoice of each unpaid subscription is paid." } : {}),
  });
  await sendOwnerEmail(`💰 Payment received — ${currency} ${amount} (${customerLabel.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").slice(0, 120)})`, html, `payment-received-${eventId}`);
}
// A charge that did not go through: the owner hears at once, for every attempt (Stripe sends one event per try).
// account: what the webhook really did, so the email never claims a suspension that was not saved.
// The event id is the send key: a redelivery that slips past processed_webhook_events still mails only once.
type FailedAccount = "open" | "suspended" | "left" | "update_failed" | "not_found";
const FAILED_ACCOUNT_TEXT: Record<FailedAccount, { state: string; note: string }> = {
  open: { state: "Still open",
    note: "Nothing changed for the customer: the account stays open while Stripe retries. It is suspended only if the last retry fails." },
  suspended: { state: "Suspended",
    note: "The account is suspended: the owner cannot sign in, and co-admins and managers are blocked. Tablets and employee apps keep recording hours. It reopens by itself once the newest invoice of each unpaid subscription is paid." },
  left: { state: "Not changed",
    note: "Nothing changed for the customer: this was the first payment of a new purchase, or the subscription is not overdue (already paid or cancelled)." },
  update_failed: { state: "NOT changed (error)",
    note: "The account should have been suspended, but saving that failed. Check it in the admin." },
  not_found: { state: "No account found",
    note: "No PunchClock Crew account was found for this Stripe customer, so nothing was changed. Check the customer in Stripe." },
};
async function notifyPaymentFailed(invoice: any, adminId: string | null, account: FailedAccount, eventId: string): Promise<void> {
  const [contact, companies] = adminId
    ? await Promise.all([getAdminContact(adminId), getCompanyNames(adminId)])
    : [null, [] as string[]];
  const plan = resolveInvoicePlan(invoice);
  const planLabel = plan ? (PLAN_LABELS[plan] ?? plan) : "Unknown item";
  const amount = ((Number(invoice.amount_due) || 0) / 100).toLocaleString("en-CA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const currency = String(invoice.currency ?? "cad").toUpperCase();
  const email = String(contact?.email || invoice.customer_email || "");
  const customerLabel = companies.length ? companies.join(", ") : String(contact?.name || invoice.customer_name || email || "Unknown customer");
  const nextTry = Number(invoice.next_payment_attempt);
  const retry = nextTry > 0
    ? new Date(nextTry * 1000).toLocaleString("en-CA", { timeZone: "America/Toronto", dateStyle: "long", timeStyle: "short" })
    : "No date given by Stripe";
  const html = paymentEmailHtml({
    amount, currency, customerLabel, email, planLabel,
    reason: BILLING_REASON_LABELS[invoice.billing_reason as string] ?? (invoice.billing_reason || "Payment"),
    stripeCustomerId: String(invoice.customer ?? ""),
    failed: {
      rows: [["Attempt", String(Number(invoice.attempt_count) || 1)], ["Next retry", retry], ["Account", FAILED_ACCOUNT_TEXT[account].state]],
      note: FAILED_ACCOUNT_TEXT[account].note,
    },
  });
  // A line break in a subject makes the mail service refuse the whole email.
  const subjectLabel = customerLabel.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").slice(0, 120);
  await sendOwnerEmail(`⚠️ Payment failed — ${currency} ${amount} (${subjectLabel})`, html, `payment-failed-${eventId}`);
}
// ── On hold or not? ──────────────────────────────────────────────────────────
// One rule for every event: an account on hold reopens only when none of the customer's subscriptions is "unpaid",
// and a failed payment puts it on hold only when that subscription is really overdue. Read from Stripe at that moment,
// because events can arrive late or in another order. Both throw when Stripe does not answer: the webhook then
// returns 500 before changing or sending anything, and Stripe delivers the event again.
const invoiceIdOf = (s: any) => typeof s?.latest_invoice === "string" ? s.latest_invoice : s?.latest_invoice?.id;
// paidInvoiceId: a subscription whose NEWEST invoice was just paid is settled, even if Stripe still lists it as unpaid.
async function nothingUnpaid(customer: unknown, paidInvoiceId?: unknown): Promise<boolean> {
  if (typeof customer !== "string" || !/^cus_[A-Za-z0-9]+$/.test(customer)) throw new Error("no customer id");
  const subs = await stripeGetQuick(`subscriptions?customer=${customer}&status=all&limit=100`);
  if (!Array.isArray(subs?.data)) throw new Error("no subscription list");
  return !subs.data.some((s: any) => s?.status === "unpaid" && !(paidInvoiceId && invoiceIdOf(s) === paidInvoiceId));
}
async function failedInvoiceIsOverdue(invoice: any): Promise<boolean> {
  if (invoice?.billing_reason === "subscription_create") return false;   // a new purchase that was declined, nothing is owed
  const subId = invoice?.parent?.subscription_details?.subscription ?? invoice?.subscription;
  if (typeof subId !== "string" || !/^sub_[A-Za-z0-9]+$/.test(subId)) return true;   // an invoice without a subscription: as before
  const sub = await stripeGetQuick(`subscriptions/${subId}`);
  return sub?.status === "past_due" || sub?.status === "unpaid";
}
async function setAccountStatus(adminId: string, status: "active" | "suspended"): Promise<void> {
  const { error } = await supabase.from("admins").update({ status }).eq("id", adminId);
  if (error) throw new Error(`account status not saved: ${error.message}`);
}
// The newest renewal is paid: older unpaid invoices of the SAME subscription are cancelled (Meissam's decision,
// 2026-12-31). Voiding cannot be undone, so everything else is left alone: a payment that is not a renewal or moved
// no money, a paid invoice that is not the newest, an invoice Stripe still retries, one that is partly paid, a plan
// change, an invoice made by hand, drafts.
// At most once in 12 months per account (his decision too). What was
// cancelled in the last 7 days is the same hold (a plan and its seats fail together), so it does not count.
// Never throws; what could not be cancelled is said in the owner's email. Returns the lines for that email.
async function cancelOlderInvoices(invoice: any, adminId: string): Promise<Array<[string, string]>> {
  try {
    const subId = invoice?.parent?.subscription_details?.subscription ?? invoice?.subscription;
    const paidAt = Number(invoice?.created);
    if (invoice?.status !== "paid" || invoice.billing_reason !== "subscription_cycle" || !(Number(invoice.amount_paid) > 0) || !(paidAt > 0)
        || typeof subId !== "string" || !/^sub_[A-Za-z0-9]+$/.test(subId)) return [];
    const open = await stripeGetQuick(`invoices?subscription=${subId}&status=open&limit=100`);
    const older = (Array.isArray(open?.data) ? open.data : []).filter((i: any) =>
      i?.status === "open" && i.billing_reason === "subscription_cycle" && i.collection_method === "charge_automatically" && i.id !== invoice.id && /^in_[A-Za-z0-9]+$/.test(String(i.id)) && i.customer === invoice.customer
      && Number(i.created) > 0 && Number(i.created) < paidAt && !i.next_payment_attempt && Number(i.amount_paid) === 0);
    if (!older.length) return [];
    if (invoiceIdOf(await stripeGetQuick(`subscriptions/${subId}`)) !== invoice.id) return [];
    const sum = (list: any[]) => `${String(invoice.currency ?? "cad").toUpperCase()} ${(list.reduce((t: number, i: any) => t + (Number(i.amount_due) || 0), 0) / 100).toFixed(2)}`;
    const daysAgo = (d: number) => new Date(Date.now() - d * 24 * HOUR).toISOString();
    const { count, error } = await supabase.from("audit_log").select("id", { count: "exact", head: true })
      .eq("admin_id", adminId).eq("event", "older_invoices_cancelled").gt("at", daysAgo(365)).lt("at", daysAgo(7));
    if (error || typeof count !== "number") throw new Error("yearly limit not readable");
    if (count > 0) return [["Older unpaid invoices", `${older.length} still open (${sum(older)}): already cancelled once in the last 12 months, your call in Stripe`]];
    const done = await Promise.allSettled(older.map((i: any) => stripePostQuick(`invoices/${i.id}/void`, {}, `void-older-${i.id}-${Math.floor(Date.now() / 60_000)}`)));
    const ok = older.filter((_: any, n: number) => done[n].status === "fulfilled" && (done[n] as any).value?.status === "void");
    const left = older.length - ok.length;
    // unconfirmed = Stripe did not answer in time or refused: it may be cancelled or still open.
    const saved = await auditBilling(adminId, "older_invoices_cancelled", { paid: invoice.id, cancelled: ok.map((i: any) => i.id),
      ...(left ? { unconfirmed: older.filter((i: any) => !ok.includes(i)).map((i: any) => i.id) } : {}) });
    if (!saved) console.error("older invoices: record for the yearly limit not saved");
    if (left) console.error(`older invoices: ${left} not cancelled for ${subId}`);
    return [
      ...(ok.length ? [["Older unpaid invoices", `${ok.length} cancelled (${sum(ok)})`] as [string, string]] : []),
      ...(left ? [["Older unpaid invoices", `${left} not confirmed as cancelled, check in Stripe`] as [string, string]] : []),
    ];
  } catch (e) {
    console.error("older invoices not cancelled:", (e as Error).message);
    return [["Older unpaid invoices", "Could not be checked, look in Stripe"]];
  }
}
// ── Idempotency helper ───────────────────────────────────────────────────────
async function isAlreadyProcessed(eventId: string): Promise<boolean> {
  const { data } = await supabase
    .from("processed_webhook_events")
    .select("id")
    .eq("id", eventId)
    .maybeSingle();
  return !!data;
}
async function markProcessed(eventId: string): Promise<void> {
  await supabase
    .from("processed_webhook_events")
    .upsert({ id: eventId, processed_at: new Date().toISOString() });
}
// ── Referral program ──────────────────────────────────────────────────────────
// Design and rules: docs/referral-program.md. Tables: migration 20261201_referral_program.sql.
//
// A referred account (a row in `referrals`, written by secure-db when the code is entered) gets a 10% coupon on
// its first plan checkout. The referrer earns the reward in two halves, each a credit on their Stripe customer
// balance: half 1 when the referred account pays its first month, half 2 when it pays its second month.
//
// Why a payment can never pay twice:
//   * a referral only moves pending -> first_paid -> completed, with an update that names the status it expects;
//   * each half is one row of referral_rewards, unique on (referral_id, half);
//   * the Stripe credit carries that row's id in its metadata and as its idempotency key, and is looked up
//     before it is created.
const DAY_MS = 86_400_000;
// A credit that waits for its referrer to move to a paid plan expires 12 months after it was earned (owner,
// 2026-11-20). A credit already on the Stripe balance does not expire.
const WAITING_CREDIT_MONTHS = 12;
function waitingCreditExpiry(earnedAt: string): Date {
  const d = new Date(earnedAt);
  d.setUTCMonth(d.getUTCMonth() + WAITING_CREDIT_MONTHS);
  return d;
}
const REFERRAL_VOID_BLOCKS_REWARD = new Set(["same_card", "manual", "prior_payment"]);

function invoicePaidAtMs(invoice: any, fallbackSeconds?: number): number {
  const s = Number(invoice?.status_transitions?.paid_at) || Number(fallbackSeconds) || Number(invoice?.created) || 0;
  return s > 0 ? s * 1000 : Date.now();
}
// A plan invoice (Starter, Growth or Business), not an add-on charged alone.
function invoiceHasMainPlan(invoice: any): boolean {
  for (const line of invoice?.lines?.data ?? []) {
    const priceId = line.price?.id ?? line.pricing?.price_details?.price ?? line.plan?.id;
    if (priceId && MAIN_PLAN_PRICES.has(priceId)) return true;
  }
  return false;
}
// The whole rule in one place, with no I/O: what does this paid invoice mean for this referral?
function referralDecision(
  ref: { status: string; created_at: string; first_invoice_id?: string | null; first_paid_at?: string | null },
  promo: { first_payment_days: number; second_payment_min_days: number; second_payment_max_days: number },
  inv: { id: string; paidAtMs: number; total: number; hasMainPlan: boolean; billingReason?: string },
): { action: "none" | "first" | "second" | "void"; reason?: string } {
  // "Pays" = a plan invoice with something to pay after discounts. A $0 invoice is not a payment.
  if (!inv.id || !inv.hasMainPlan || !(inv.total > 0)) return { action: "none" };
  if (ref.status === "pending") {
    if (inv.paidAtMs > Date.parse(ref.created_at) + promo.first_payment_days * DAY_MS) return { action: "void", reason: "first_payment_late" };
    return { action: "first" };
  }
  if (ref.status === "first_paid") {
    if (inv.id === ref.first_invoice_id) return { action: "none" };
    // A plan change in the middle of a month bills a difference: that is not a second month.
    if (inv.billingReason === "subscription_update") return { action: "none" };
    const first = Date.parse(ref.first_paid_at || "");
    if (!Number.isFinite(first)) return { action: "none" };
    if (inv.paidAtMs < first + promo.second_payment_min_days * DAY_MS) return { action: "none" };
    if (inv.paidAtMs > first + promo.second_payment_max_days * DAY_MS) return { action: "void", reason: "second_payment_late" };
    return { action: "second" };
  }
  return { action: "none" };
}
// 1949 cents -> 975 then 974: the two halves always add up to the reward.
function referralHalfCents(rewardCents: number, half: number): number {
  const first = Math.ceil(rewardCents / 2);
  return half === 1 ? first : rewardCents - first;
}
// Stripe's fingerprint is the same for the same card number on any customer of this Stripe account.
async function cardFingerprints(customerId: string): Promise<string[]> {
  const list = await stripeGet(`customers/${encodeURIComponent(customerId)}/payment_methods?type=card&limit=20`);
  const out = new Set<string>();
  for (const pm of list?.data ?? []) if (typeof pm?.card?.fingerprint === "string") out.add(pm.card.fingerprint);
  return [...out];
}
const sharesCard = (a: string[], b: string[]) => a.some((x) => b.includes(x));

async function getPromotion(id: string) {
  const { data } = await supabase.from("referral_promotions").select("*").eq("id", id).maybeSingle();
  return data;
}
async function voidReferral(ref: any, reason: string): Promise<void> {
  await supabase.from("referrals").update({ status: "void", void_reason: reason }).eq("id", ref.id).eq("status", ref.status);
  console.log(`referral ${ref.id} void: ${reason}`);
}

// Checkout: should this account's plan checkout carry the referral coupon? Returns the referral id, or null.
async function referralForCheckout(adminId: string, customerId: string, hadCustomer: boolean): Promise<string | null> {
  if (!REFERRAL_COUPON_ID) return null;
  const { data: ref } = await supabase.from("referrals").select("*").eq("referred_admin_id", adminId).eq("status", "pending").maybeSingle();
  if (!ref || ref.discount_used_at) return null;
  const promo = await getPromotion(ref.promotion_id);
  if (!promo || !promo.enabled) return null;
  // "A code cannot be added after the first payment": an account that already paid us anything is not new.
  if (hadCustomer) {
    const paid = await stripeGet(`invoices?customer=${encodeURIComponent(customerId)}&status=paid&limit=10`);
    if ((paid?.data ?? []).some((i: any) => Number(i.amount_paid) > 0)) {
      await voidReferral(ref, "prior_payment");
      return null;
    }
  }
  return ref.id as string;
}
async function markReferralDiscountUsed(referralId: string, adminId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(referralId)) return;
  await supabase.from("referrals").update({ discount_used_at: new Date().toISOString() })
    .eq("id", referralId).eq("referred_admin_id", adminId).is("discount_used_at", null);
}

// A paid invoice of `adminId`: if that account was referred, move its referral forward and grant what is earned.
async function processReferralPayment(invoice: any, adminId: string, paidAtMs: number): Promise<void> {
  if (!invoice || invoice.status && invoice.status !== "paid") return;
  const { data: ref } = await supabase.from("referrals").select("*").eq("referred_admin_id", adminId).in("status", ["pending", "first_paid"]).maybeSingle();
  if (!ref) return;
  const promo = await getPromotion(ref.promotion_id);
  if (!promo) return;
  const d = referralDecision(ref, promo, {
    id: String(invoice.id || ""), paidAtMs, total: Number(invoice.total ?? invoice.amount_paid ?? 0),
    hasMainPlan: invoiceHasMainPlan(invoice), billingReason: invoice.billing_reason,
  });
  if (d.action === "none") return;
  if (d.action === "void") { await voidReferral(ref, d.reason as string); return; }
  const paidAt = new Date(paidAtMs).toISOString();
  if (d.action === "first") {
    // Same card as the referrer = the same person behind both accounts: it does not count.
    const referredCards = invoice.customer ? await cardFingerprints(String(invoice.customer)) : [];
    const referrer = await getAdminById(ref.referrer_admin_id);
    if (!referrer) { await voidReferral(ref, "referrer_gone"); return; }
    const referrerCards = referrer.stripe_customer_id ? await cardFingerprints(referrer.stripe_customer_id) : [];
    if (sharesCard(referredCards, referrerCards)) { await voidReferral(ref, "same_card"); return; }
    // The cap counts referred accounts that earned their referrer something (a first half that was not voided).
    // Over the cap the new account keeps its 10% (it was given at checkout); only the referrer earns nothing more.
    if (promo.max_rewards_per_referrer) {
      const { data: got } = await supabase.from("referral_rewards").select("id").eq("referrer_admin_id", ref.referrer_admin_id).eq("half", 1).in("status", ["waiting", "delivered"]);
      if ((got ?? []).length >= promo.max_rewards_per_referrer) { await voidReferral(ref, "referrer_cap"); return; }
    }
    const { data: moved } = await supabase.from("referrals")
      .update({ status: "first_paid", first_invoice_id: invoice.id, first_paid_at: paidAt, referred_cards: referredCards })
      .eq("id", ref.id).eq("status", "pending").select("id");
    if (!moved || !moved.length) return;   // another delivery of the same payment got there first
    await grantReferralHalf({ ...ref, referred_cards: referredCards }, promo, 1);
  } else {
    const { data: moved } = await supabase.from("referrals")
      .update({ status: "completed", second_invoice_id: invoice.id, second_paid_at: paidAt })
      .eq("id", ref.id).eq("status", "first_paid").select("id");
    if (!moved || !moved.length) return;
    await grantReferralHalf(ref, promo, 2);
  }
}

// Record one half as earned (once), then try to deliver it.
async function grantReferralHalf(ref: any, promo: any, half: 1 | 2): Promise<void> {
  const ins = await supabase.from("referral_rewards").insert({
    referral_id: ref.id, referrer_admin_id: ref.referrer_admin_id, half,
    amount_cents: referralHalfCents(Number(promo.reward_cents), half), currency: promo.currency || "cad",
  }).select("*").maybeSingle();
  let row = ins.data;
  const fresh = !ins.error && !!row;
  if (ins.error) {
    if (ins.error.code !== "23505") throw new Error(`referral_rewards insert: ${ins.error.message}`);
    // Already recorded by an earlier attempt: carry on from that row.
    ({ data: row } = await supabase.from("referral_rewards").select("*").eq("referral_id", ref.id).eq("half", half).maybeSingle());
  }
  if (!row) return;
  const status = await deliverReferralReward(row, ref);
  // A referrer on Free is told once, when the half is earned, that it waits for them (and until when).
  if (fresh && status === "waiting") await notifyReferrer(row, "waiting");
}

// Put one earned half on the referrer's Stripe balance. A referrer who is not on a paid plan has no invoice to
// reduce, so the row stays "waiting" until they are (see deliverWaitingRewards).
async function deliverReferralReward(row: any, refIn?: any): Promise<string> {
  if (row.status !== "waiting") return row.status;
  if (Date.now() >= waitingCreditExpiry(row.earned_at).getTime()) {
    await supabase.from("referral_rewards").update({ status: "void", void_reason: "expired" }).eq("id", row.id).eq("status", "waiting");
    return "void";
  }
  const referrer = await getAdminById(row.referrer_admin_id);
  if (!referrer || !referrer.stripe_customer_id || !referrer.plan || referrer.plan === "free") return "waiting";
  let ref = refIn;
  if (!ref) ({ data: ref } = await supabase.from("referrals").select("*").eq("id", row.referral_id).maybeSingle());
  const voidRow = async (reason: string) => {
    await supabase.from("referral_rewards").update({ status: "void", void_reason: reason }).eq("id", row.id).eq("status", "waiting");
    return "void";
  };
  if (!ref) return "waiting";
  if (ref.status === "void" && REFERRAL_VOID_BLOCKS_REWARD.has(ref.void_reason)) return await voidRow(ref.void_reason);
  // The referrer may have had no card when half 1 was earned (Free plan). Compare again now that they have one.
  const referredCards: string[] = Array.isArray(ref.referred_cards) ? ref.referred_cards : [];
  if (referredCards.length && sharesCard(referredCards, await cardFingerprints(referrer.stripe_customer_id))) {
    if (ref.status !== "void") await voidReferral(ref, "same_card");
    return await voidRow("same_card");
  }
  const cus = encodeURIComponent(referrer.stripe_customer_id);
  // Was this exact credit already created (an earlier attempt that could not write back)?
  const existing = await stripeGet(`customers/${cus}/balance_transactions?limit=100`);
  let txn = (existing?.data ?? []).find((x: any) => x?.metadata?.referral_reward_id === row.id);
  if (!txn) {
    txn = await stripePost(`customers/${cus}/balance_transactions`, {
      amount: -Math.abs(Number(row.amount_cents)),          // negative = a credit in the customer's favour
      currency: row.currency || "cad",
      // Booked as a marketing expense, not a discount: the invoice it pays keeps its full price and its full tax.
      // metadata[type] lets the books pull every referral credit out of the customer balance history.
      description: `PunchClock Crew referral credit (marketing), part ${row.half} of 2`,
      "metadata[type]": "referral_credit",
      "metadata[referral_reward_id]": row.id,
      "metadata[referral_id]": row.referral_id,
    }, `referral-reward-${row.id}`);
  }
  const { data: moved } = await supabase.from("referral_rewards").update({ status: "delivered", stripe_txn_id: txn.id, delivered_at: new Date().toISOString() })
    .eq("id", row.id).eq("status", "waiting").select("id");
  if (!moved || !moved.length) return "delivered";   // a parallel attempt recorded it (and sent the emails)
  await notifyReferrer(row, "delivered");
  const amount = (Number(row.amount_cents) / 100).toFixed(2);
  const contact = await getAdminContact(row.referrer_admin_id);
  const money = `${String(row.currency || "cad").toUpperCase()} ${amount}`;
  // Nothing to do for the owner: told in the 8 pm email. The referrer's own email went out just above.
  if (await keepForEvening("referral", String(row.id), `${money} — ${contact?.name || contact?.email || "Unknown customer"}`,
    `Added to the Stripe balance, part ${row.half} of 2\nEmail: ${contact?.email || "—"}\nReferral: ${row.referral_id}`)) return "delivered";
  await sendOwnerEmail(`Referral credit ${money} (part ${row.half} of 2)`,
    `<p>A referral credit of <strong>${escHtml(amount)}</strong> was added to the Stripe balance of ${escHtml(contact?.name || "")} (${escHtml(contact?.email || "")}).</p><p>Part ${escHtml(row.half)} of 2. Referral ${escHtml(row.referral_id)}.</p>`, `referral-credit-${row.id}`);
  return "delivered";
}
// The referrer's own email, English then French (no language is stored for an account). It never names the
// referred business. A failure is logged and never undoes the credit.
async function notifyReferrer(row: any, kind: "delivered" | "waiting"): Promise<void> {
  try {
    const contact = await getAdminContact(row.referrer_admin_id);
    if (!contact?.email) return;
    const cents = Number(row.amount_cents) || 0;
    const en = `$${(cents / 100).toFixed(2)}`, fr = `${(cents / 100).toFixed(2).replace(".", ",")} $`;
    const exp = waitingCreditExpiry(row.earned_at);
    const expEn = exp.toLocaleDateString("en-CA", { year: "numeric", month: "long", day: "numeric", timeZone: "America/Toronto" });
    const expFr = exp.toLocaleDateString("fr-CA", { year: "numeric", month: "long", day: "numeric", timeZone: "America/Toronto" });
    const first = Number(row.half) === 1;
    const whatEn = first ? "A business you referred has paid for its first month of PunchClock Crew."
      : "A business you referred has paid for its second month of PunchClock Crew. This completes your reward for that referral.";
    const whatFr = first ? "Une entreprise que vous avez recommandée a payé son premier mois de PunchClock Crew."
      : "Une entreprise que vous avez recommandée a payé son deuxième mois de PunchClock Crew. Votre récompense pour cette recommandation est complète.";
    const nextEn = kind === "delivered"
      ? `A credit of <strong>${en}</strong> has been added to your account. It will come off your next PunchClock Crew invoice automatically.`
      : `You earned a credit of <strong>${en}</strong>. Your account is on the Free plan, so the credit is kept for you and applied when you move to a paid plan, until ${escHtml(expEn)}.`;
    const nextFr = kind === "delivered"
      ? `Un crédit de <strong>${fr}</strong> a été ajouté à votre compte. Il se déduira automatiquement de votre prochaine facture PunchClock Crew.`
      : `Vous avez gagné un crédit de <strong>${fr}</strong>. Votre compte est au forfait Gratuit : le crédit est conservé et appliqué lorsque vous passerez à un forfait payant, jusqu'au ${escHtml(expFr)}.`;
    const p = (s: string) => `<p style="margin:0 0 12px;font-size:14px;line-height:1.55;color:#1e293b">${s}</p>`;
    const html = `<!DOCTYPE html><html><body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 16px"><tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#fff;border-radius:14px;padding:24px 28px"><tr><td>
${p(`Hello ${escHtml(contact.name || "")},`)}${p(whatEn)}${p(nextEn)}${p("Thank you for recommending us. Your code and your credits are in the app: profile menu, Refer a business.")}
<hr style="border:none;border-top:1px solid #e2e8f0;margin:18px 0">
${p(`Bonjour ${escHtml(contact.name || "")},`)}${p(whatFr)}${p(nextFr)}${p("Merci de nous avoir recommandés. Votre code et vos crédits sont dans l'application : menu du profil, Recommander une entreprise.")}
</td></tr></table></td></tr></table></body></html>`;
    await sendMail(contact.email, `Referral credit: ${en} | Crédit de parrainage : ${fr}`, html);
  } catch (e) { console.error("notifyReferrer failed:", (e as Error).message); }
}
async function deliverWaitingRewards(adminId: string): Promise<void> {
  const { data: rows } = await supabase.from("referral_rewards").select("*").eq("referrer_admin_id", adminId).eq("status", "waiting");
  for (const row of rows ?? []) {
    try { await deliverReferralReward(row); }
    catch (e) { console.error(`referral reward ${row.id} not delivered:`, (e as Error).message); }
  }
}

// The safety net (service key only): replay Stripe's paid invoices through the same steps, make sure every
// earned half has its row, and deliver what is waiting. Changes nothing when everything is already in order.
async function referralReconcile(): Promise<{ referrals: number; waiting: number; errors: number }> {
  let errors = 0;
  const { data: open } = await supabase.from("referrals").select("*").in("status", ["pending", "first_paid", "completed"]);
  for (const ref0 of open ?? []) {
    try {
      if (ref0.status !== "completed") {
        const referred = await getAdminById(ref0.referred_admin_id);
        if (referred?.stripe_customer_id) {
          const list = await stripeGet(`invoices?customer=${encodeURIComponent(referred.stripe_customer_id)}&status=paid&limit=24`);
          const invoices = [...(list?.data ?? [])].sort((a: any, b: any) => invoicePaidAtMs(a) - invoicePaidAtMs(b));
          for (const inv of invoices) await processReferralPayment(inv, ref0.referred_admin_id, invoicePaidAtMs(inv));
        }
      }
      const { data: ref } = await supabase.from("referrals").select("*").eq("id", ref0.id).maybeSingle();
      const promo = ref ? await getPromotion(ref.promotion_id) : null;
      if (ref && promo && (ref.status === "first_paid" || ref.status === "completed")) {
        await grantReferralHalf(ref, promo, 1);
        if (ref.status === "completed") await grantReferralHalf(ref, promo, 2);
      }
    } catch (e) { errors++; console.error(`referral ${ref0.id} reconcile:`, (e as Error).message); }
  }
  const { data: waiting } = await supabase.from("referral_rewards").select("*").eq("status", "waiting");
  let still = 0;
  for (const row of waiting ?? []) {
    try { if ((await deliverReferralReward(row)) === "waiting") still++; }
    catch (e) { errors++; console.error(`referral reward ${row.id} reconcile:`, (e as Error).message); }
  }
  return { referrals: (open ?? []).length, waiting: still, errors };
}
// ── Checkout ──────────────────────────────────────────────────────────────────
async function handleCheckout(body) {
  const { plan, successUrl, cancelUrl } = body;
  const who = await resolveBillingOwner(body.sessionToken);
  if ("error" in who) return json({ error: who.error }, who.status);
  const adminId = who.id, adminEmail = who.email;
  if (!plan || typeof plan !== "string") {
    return json({
      error: "Missing required field: plan"
    }, 400);
  }
  // Only this file's own price list: a client can no longer attach another price to a plan label.
  const priceId = Object.prototype.hasOwnProperty.call(PRICE_IDS, plan) ? PRICE_IDS[plan] : undefined;
  if (!priceId) return json({
    error: `No price configured for plan: ${plan}`
  }, 400);
  const admin = await getAdminById(adminId);
  if (!admin) return json({
    error: "Admin not found"
  }, 404);
  if (plan === "scheduling_addon" && SCHEDULING_INCLUDED_PLANS.has(String(admin.plan ?? ""))) {
    return json({ error: "Scheduling is already included in your plan" }, 400);
  }
  let customerId = admin.stripe_customer_id;
  const hadCustomer = !!customerId;
  if (!customerId) {
    const customer = await stripePost("customers", {
      email: adminEmail,
      "metadata[adminId]": adminId
    });
    customerId = customer.id;
    await supabase.from("admins").update({
      stripe_customer_id: customerId
    }).eq("id", adminId);
  }
  const isAddon = plan === "extra_seat" || plan === "scheduling_addon";
  const params = {
    customer: customerId,
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    success_url: safeReturnUrl(successUrl, `https://www.punchclock.ca?checkout=success&plan=${plan}`),
    cancel_url: safeReturnUrl(cancelUrl, "https://www.punchclock.ca?checkout=cancelled"),
    "metadata[adminId]": adminId,
    "metadata[plan]": plan,
    "subscription_data[metadata][adminId]": adminId,
    "subscription_data[metadata][plan]": plan,
    "billing_address_collection": "required"
  };
  // Referral program: a referred account's first plan checkout carries the 10% coupon. Stripe does not allow a
  // preset discount and the promotion-code box on the same session, so it is one or the other. Any failure in
  // the lookup means "no referral": the checkout itself is never blocked.
  let referralId: string | null = null;
  if (!isAddon) {
    try { referralId = await referralForCheckout(adminId, customerId, hadCustomer); }
    catch (e) { console.error("referralForCheckout failed:", (e as Error).message); }
  }
  if (referralId) {
    params["discounts[0][coupon]"] = REFERRAL_COUPON_ID;
    params["metadata[referralId]"] = referralId;
    params["subscription_data[metadata][referralId]"] = referralId;
  } else if (!isAddon) params["allow_promotion_codes"] = "true";
  const session = await stripePost("checkout/sessions", params);
  return json({
    url: session.url
  });
}
// ── Portal ────────────────────────────────────────────────────────────────────
async function handlePortal(body) {
  const { returnUrl } = body;
  const who = await resolveBillingOwner(body.sessionToken, true);
  if ("error" in who) return json({ error: who.error }, who.status);
  const admin = await getAdminById(who.id);
  if (!admin?.stripe_customer_id) {
    return json({
      error: "No Stripe customer found for this account"
    }, 404);
  }
  const session = await stripePost("billing_portal/sessions", {
    customer: admin.stripe_customer_id,
    return_url: safeReturnUrl(returnUrl, "https://www.punchclock.ca")
  });
  return json({
    url: session.url
  });
}
// ── Billing link for an owner suspended for non-payment (audit E-09) ─────────────────────────────────────
// A suspended account cannot sign in (mint_admin_session and verify_admin_login refuse it), and that stays so:
// this door never issues a session and never touches the password, two-step or login throttle. Instead the owner
// asks for a link by email; the link opens ONE narrow Stripe page, once, within 30 minutes:
//   - the hosted page of the unpaid invoice (pay it with another card: the account reopens on payment), or, when
//     Stripe has no open invoice to show, the billing portal limited to "update payment method".
// Never the full portal (no plan change, no cancellation, no address or invoice history): the mailbox proves
// enough to fix a payment, not to manage the account, which still needs a full sign-in (with two-step).
//  * billing_link       {email}  always answers {ok:true} at the same moment (1.2 s), whether or not the address
//                                 belongs to an eligible owner; the lookup and the mail run after the answer.
//  * billing_link_open  {token}  a signed, expiring, single-use token -> {url}. The page asks for a click first,
//                                 so a mail scanner that opens links does not use it up.
// Eligible = an owner (no parent_admin_id), verified, status 'suspended', whose Stripe customer has a subscription
// Stripe reports as past_due / unpaid / incomplete (a payment problem, not any other hold).
// Limits (auth_attempts, counted before judging, fail closed), judged in this order: per IP 10 an hour, then all
// requests 300 an hour, then per address 3 an hour; at most 5 mails a day per owner (audit_log); opens 20 an hour
// per IP and 300 in all. Each mail and each use is written to audit_log.
const BILLING_LINK_TTL_MS = 30 * 60 * 1000;
const BILLING_RETURN_URL = "https://www.punchclock.ca/?billing=done";
const BILLING_MIN_MS = 1200;
const EMAIL_RE = /^[^\s@<>"'`\\*%]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;   // no * or %: wildcards in ilike
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAYMENT_PROBLEM = new Set(["past_due", "unpaid", "incomplete"]);
const HOUR = 60 * 60 * 1000;
function b64uEnc(bytes: Uint8Array): string {
  let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64uDec(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch (_e) { return null; }
}
// The signing key is derived from the service key, which only this server holds; a separate label keeps it from
// ever equalling a key used for anything else.
let _billingKey: CryptoKey | null = null;
async function billingKey(): Promise<CryptoKey> {
  if (_billingKey) return _billingKey;
  if (!SUPABASE_SERVICE_KEY) throw new Error("not configured");
  const raw = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("punchclock-billing-link-v1:" + SUPABASE_SERVICE_KEY)));
  _billingKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return _billingKey;
}
async function signBillingToken(adminId: string): Promise<string> {
  const nonce = b64uEnc(crypto.getRandomValues(new Uint8Array(16)));
  const body = b64uEnc(new TextEncoder().encode(JSON.stringify({ a: adminId, e: Date.now() + BILLING_LINK_TTL_MS, n: nonce })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await billingKey(), new TextEncoder().encode("bl1." + body)));
  return `${body}.${b64uEnc(sig)}`;
}
async function readBillingToken(token: unknown): Promise<{ a: string; n: string } | null> {
  if (typeof token !== "string" || token.length > 500) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const body = b64uDec(parts[0]), sig = b64uDec(parts[1]);
  if (!body || !sig) return null;
  // crypto.subtle.verify compares in constant time
  const good = await crypto.subtle.verify("HMAC", await billingKey(), sig, new TextEncoder().encode("bl1." + parts[0]));
  if (!good) return null;
  let p: any = null;
  try { p = JSON.parse(new TextDecoder().decode(body)); } catch (_e) { return null; }
  if (!p || typeof p.a !== "string" || !UUID_RE.test(p.a) || typeof p.n !== "string" || !/^[A-Za-z0-9_-]{16,40}$/.test(p.n)) return null;
  if (typeof p.e !== "number" || !(p.e > Date.now()) || p.e > Date.now() + BILLING_LINK_TTL_MS + 60_000) return null;
  return { a: p.a, n: p.n };
}
// The address the platform's edge saw. cf-connecting-ip is set by the edge itself; the first x-forwarded-for hop
// is only a fallback (a client can prepend to it), which is why every limit below also has a cap that needs no IP.
let _ipHeadersLogged = false;
function clientIp(req: Request): string {
  if (!_ipHeadersLogged) {
    _ipHeadersLogged = true;
    console.log(`billing ip headers: ${["cf-connecting-ip", "x-real-ip", "x-forwarded-for"].filter((h) => req.headers.has(h)).join(",") || "none"}`);
  }
  const v = (req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0]).trim();
  return /^[0-9A-Fa-f:.]{2,64}$/.test(v) ? v : "unknown";
}
// Counts the request first, then judges it, so parallel bursts cannot slip past. Fails closed.
async function overLimit(key: string, max: number, windowMs: number): Promise<boolean> {
  try {
    const k = key.slice(0, 200);
    const ins = await supabase.from("auth_attempts").insert({ key: k });
    if (ins?.error) return true;
    const { count, error } = await supabase.from("auth_attempts").select("key", { count: "exact", head: true })
      .eq("key", k).gt("at", new Date(Date.now() - windowMs).toISOString());
    if (error || typeof count !== "number") return true;
    return count > max;
  } catch (_e) { return true; }
}
async function auditBilling(adminId: string | null, event: string, detail: Record<string, unknown>): Promise<boolean> {
  try { const r = await supabase.from("audit_log").insert({ admin_id: adminId, event, detail }); return !r?.error; }
  catch (_e) { return false; }
}
// Stripe calls on this door never hang the request (a slow answer would show which addresses are eligible).
async function stripeGetQuick(path: string) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { "Authorization": `Bearer ${STRIPE_SECRET_KEY}` }, signal: AbortSignal.timeout(8000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Stripe error ${res.status}`);
  return data;
}
type BillingOwner = { id: string; email: string; lang: string; customer: string; invoice: string | null; unpaid: boolean };
async function eligibleOwner(by: { email?: string; id?: string }): Promise<BillingOwner | null> {
  let q = supabase.from("admins").select("id, email, lang, verified, status, parent_admin_id, stripe_customer_id, stripe_subscription_id");
  // Addresses are unique regardless of case (as password reset compares them); % _ \ are matched literally.
  q = by.id ? q.eq("id", by.id) : q.ilike("email", (by.email as string).replace(/[\\%_]/g, (c) => "\\" + c));
  const { data, error } = await q.is("parent_admin_id", null).eq("status", "suspended").eq("verified", true).limit(2);
  if (error || !Array.isArray(data) || data.length !== 1) return null;
  const a = data[0];
  if (typeof a.stripe_customer_id !== "string" || !/^cus_[A-Za-z0-9]+$/.test(a.stripe_customer_id)) return null;
  const subs = await stripeGetQuick(`subscriptions?customer=${a.stripe_customer_id}&status=all&limit=100`);
  const late = (subs?.data || []).filter((s: any) => PAYMENT_PROBLEM.has(String(s?.status)));
  if (!late.length) return null;
  // Unpaid first (that is what keeps the account on hold), and the plan before a seat or an add-on.
  const rank = (s: any) => (s.status === "unpaid" ? 0 : s.status === "past_due" ? 2 : 4) + (s.id === a.stripe_subscription_id ? 0 : 1);
  const pick = [...late].sort((x: any, y: any) => rank(x) - rank(y)).map((s: any) => ({ inv: invoiceIdOf(s), unpaid: s.status === "unpaid" }))
    .find((x: any) => typeof x.inv === "string" && /^in_[A-Za-z0-9]+$/.test(x.inv));
  return { id: String(a.id), email: String(a.email), lang: a.lang === "fr" ? "fr" : "en", customer: a.stripe_customer_id, invoice: pick?.inv ?? null, unpaid: pick?.unpaid === true };
}
function billingLinkMail(lang: string, link: string): { subject: string; html: string } {
  const fr = lang === "fr";
  const t = fr
    ? { subject: "Mettre à jour votre paiement PunchClock Crew", title: "Votre compte est en pause",
        p1: "Le dernier paiement de votre abonnement PunchClock Crew n’a pas été accepté, alors le compte est en pause. Vos tablettes et les applications des employés continuent d’enregistrer les heures.",
        btn: "Régler le paiement",
        p2: "Ce lien fonctionne une seule fois, pendant 30 minutes. Une fois le paiement accepté, le compte rouvre de lui-même en quelques minutes. La carte utilisée servira aussi aux prochains renouvellements.",
        p3: "Vous n’avez rien demandé ? Ignorez ce courriel, rien ne change." }
    : { subject: "Update your PunchClock Crew payment", title: "Your account is on hold",
        p1: "The last payment for your PunchClock Crew subscription did not go through, so the account is on hold. Your tablets and employee apps keep recording hours.",
        btn: "Fix the payment",
        p2: "This link works once, for 30 minutes. Once the payment goes through, the account reopens by itself within a few minutes. The card you pay with is also used for the next renewals.",
        p3: "Didn’t ask for this? Ignore this email; nothing changes." };
  const href = escHtml(link).replace(/"/g, "&quot;");
  const html = `<!DOCTYPE html><html><body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:28px 16px"><tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#fff;border-radius:14px;overflow:hidden">
  <tr><td style="padding:22px 28px;border-bottom:1px solid #e2e8f0"><img src="https://www.punchclock.ca/icon-192.png" width="28" height="28" alt="" style="vertical-align:middle"> <span style="font-size:16px;font-weight:700;color:#1e293b;vertical-align:middle">PunchClock Crew</span></td></tr>
  <tr><td style="padding:22px 28px;font-size:14px;line-height:1.55;color:#1e293b">
    <div style="font-size:18px;font-weight:700;margin-bottom:10px">${escHtml(t.title)}</div>
    <p style="margin:0 0 18px">${escHtml(t.p1)}</p>
    <p style="margin:0 0 18px"><a href="${href}" style="display:inline-block;background:#22c55e;color:#fff;text-decoration:none;font-weight:600;padding:11px 20px;border-radius:8px">${escHtml(t.btn)}</a></p>
    <p style="margin:0 0 10px;color:#475569;font-size:13px">${escHtml(t.p2)}</p>
    <p style="margin:0;color:#64748b;font-size:12px">${escHtml(t.p3)}</p>
  </td></tr>
</table></td></tr></table></body></html>`;
  return { subject: t.subject, html };
}
async function sendBillingLink(raw: string): Promise<void> {
  try {
    const owner = await eligibleOwner({ email: raw });
    if (!owner) return;
    // At most 5 a day per owner: the row is written first, then counted (parallel requests cannot all pass, and a
    // failed write sends nothing).
    if (!(await auditBilling(owner.id, "billing_link_sent", {}))) return;
    const { count, error } = await supabase.from("audit_log").select("id", { count: "exact", head: true })
      .eq("admin_id", owner.id).eq("event", "billing_link_sent").gt("at", new Date(Date.now() - 24 * HOUR).toISOString());
    if (error || typeof count !== "number" || count > 5) return;
    const token = await signBillingToken(owner.id);
    // The fragment (#) never reaches a server or a log.
    const m = billingLinkMail(owner.lang, `https://www.punchclock.ca/#billing=${token}`);
    if (!(await sendMail(owner.email, m.subject, m.html))) console.error("billing_link: mail not accepted");   // address on file, never the one typed
  } catch (e) { console.error("billing_link:", (e as Error).message); }
}
// Order of the limits: the IP first; only a request within its IP limit counts toward the global cap and then
// toward the address. So one client can neither shut the door for everybody nor keep a real owner locked out.
async function billingLimited(req: Request, prefix: string, ipMax: number, allMax: number, addr?: string): Promise<boolean> {
  if (await overLimit(`${prefix}-ip:${clientIp(req)}`, ipMax, HOUR)) return true;
  if (await overLimit(`${prefix}-all`, allMax, HOUR)) { console.warn(`${prefix}: global hourly cap reached`); return true; }
  return addr ? await overLimit(`${prefix}:${addr}`, 3, HOUR) : false;
}
async function handleBillingLink(req: Request, body: any): Promise<Response> {
  const started = Date.now();
  const pad = async () => { const left = BILLING_MIN_MS - (Date.now() - started); if (left > 0) await new Promise((r) => setTimeout(r, left)); };
  const raw = typeof body?.email === "string" ? body.email.trim() : "";
  if (!raw || raw.length > 254 || !EMAIL_RE.test(raw)) { await pad(); return json({ error: "bad_request" }, 400); }
  if (await billingLimited(req, "bl", 10, 300, raw.toLowerCase())) { await pad(); return json({ error: "too_many" }, 429); }
  // The lookup and the mail run after the answer, so every address is answered at the same moment.
  const work = sendBillingLink(raw);
  const rt = (globalThis as any).EdgeRuntime;
  if (rt && typeof rt.waitUntil === "function") rt.waitUntil(work);
  await pad();
  return json({ ok: true });
}
async function handleBillingLinkOpen(req: Request, body: any): Promise<Response> {
  if (await billingLimited(req, "blo", 20, 300)) return json({ error: "too_many" }, 429);
  const tok = await readBillingToken(body?.token);
  if (!tok) return json({ error: "expired" }, 410);
  // Single use. Check-then-write: two opens of the same link within one round trip could both pass; both would
  // be the link's holder, so this is accepted (a unique index would close it and needs a migration).
  const { data: used, error: usedErr } = await supabase.from("audit_log").select("id")
    .eq("event", "billing_link_used").eq("detail->>n", tok.n).limit(1);
  if (usedErr || (Array.isArray(used) && used.length)) return json({ error: "expired" }, 410);
  try {
    // Read first, use up the link only once there is a page to give (a Stripe hiccup here leaves the link alive).
    const owner = await eligibleOwner({ id: tok.a });
    if (!owner) return json({ error: "expired" }, 410);   // paid meanwhile, no longer suspended, or not a payment hold
    let url: string | null = null, finalized = false;
    if (owner.invoice) {
      let inv = await stripeGetQuick(`invoices/${owner.invoice}`);
      // Past the next renewal date: while a subscription is "unpaid" Stripe leaves each new invoice as a draft, which
      // cannot be paid, and only paying the newest one reactivates the subscription. So that draft is finalized here,
      // when the owner opens the link. auto_advance=false: Stripe charges nothing by itself, the owner pays on the page.
      // A failure throws (503) before the link is used up. Never for past_due: Stripe finalizes and charges those itself.
      if (inv?.status === "draft" && owner.unpaid && inv?.customer === owner.customer) {
        inv = await stripePostQuick(`invoices/${owner.invoice}/finalize`, { auto_advance: false },
          `billing-link-finalize-${tok.n}-${Math.floor(Date.now() / 60_000)}`);   // per minute: Stripe replays a stored failure for the same key
        finalized = true;
        console.log(`billing_link_open: draft ${owner.invoice} finalized`);
      }
      if (inv?.status === "open" && inv?.customer === owner.customer && typeof inv?.hosted_invoice_url === "string"
          && /^https:\/\/invoice\.stripe\.com\//.test(inv.hosted_invoice_url)) url = inv.hosted_invoice_url;
    }
    if (!(await auditBilling(tok.a, "billing_link_used", { n: tok.n, ...(finalized ? { finalized: owner.invoice } : {}) }))) return json({ error: "unavailable" }, 503);
    if (!url) {
      // No open invoice to show: the portal, opened on its "update payment method" flow only.
      const session = await stripePost("billing_portal/sessions", {
        customer: owner.customer,
        return_url: BILLING_RETURN_URL,
        "flow_data[type]": "payment_method_update",
        "flow_data[after_completion][type]": "redirect",
        "flow_data[after_completion][redirect][return_url]": BILLING_RETURN_URL,
      });
      url = session.url;
    }
    return json({ url });
  } catch (e) {
    console.error("billing_link_open:", (e as Error).message);
    return json({ error: "unavailable" }, 503);
  }
}
// ── An invoice paid by hand with another card: that card pays the next renewals too ──────────────────────────────
// Each subscription keeps its own card (subscription.default_payment_method, set by Checkout), and Stripe charges it
// before the customer's general card. When an owner on hold pays the overdue invoice with a new card (billing link,
// hosted invoice page), Stripe leaves the old, declined card on the subscription, so next month fails again and the
// account goes back on hold. Same rule as Stripe's own save_default_payment_method=on_subscription: when a
// subscription's latest invoice was paid with a card other than the subscription's card, that card becomes the
// subscription's card, and the customer's other running subscriptions (extra seats, the Scheduling add-on) that still
// hold the replaced card move with it. Only a card already saved on the same customer is used; nothing is attached
// or created. A subscription with no card of its own (it uses the customer's card) is left alone. Every Stripe call
// has a timeout and the work runs after the webhook has answered. Never throws.
const STRIPE_ID = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9]{6,64}$`);
const CARD_SUB_LIVE = new Set(["active", "past_due", "unpaid", "trialing"]);
async function stripePostQuick(path: string, params: Record<string, unknown>, idempotencyKey: string) {
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": idempotencyKey },
    body: flattenParams(params).join("&"), signal: AbortSignal.timeout(8000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `Stripe error ${res.status}`);
  return data;
}
async function adoptPayingCard(invoice: any): Promise<string> {
  let differs = false;   // set once we know the invoice was paid with another card than the subscription's
  try {
    const invId = invoice?.id, cus = invoice?.customer;
    const subId = invoice?.parent?.subscription_details?.subscription ?? invoice?.subscription;
    if (typeof invId !== "string" || !STRIPE_ID("in").test(invId)) return "skip: no invoice id";
    if (typeof cus !== "string" || !STRIPE_ID("cus").test(cus)) return "skip: no customer";
    if (typeof subId !== "string" || !STRIPE_ID("sub").test(subId)) return "skip: not a subscription invoice";
    if (invoice.status !== "paid" || !(Number(invoice.amount_paid) > 0)) return "skip: nothing paid";
    const sub = await stripeGetQuick(`subscriptions/${subId}`);
    if (sub?.customer !== cus) return "skip: subscription of another customer";
    if (!CARD_SUB_LIVE.has(String(sub?.status))) return "skip: subscription " + sub?.status;
    const latest = typeof sub?.latest_invoice === "string" ? sub.latest_invoice : sub?.latest_invoice?.id;
    if (latest !== invId) return "skip: not the subscription's latest invoice";
    const oldPm = sub?.default_payment_method;
    if (typeof oldPm !== "string" || !STRIPE_ID("pm").test(oldPm)) return "skip: subscription uses the customer's card";
    // Which payment settled this invoice (newer API: invoice payments; older: invoice.payment_intent)
    let piId: unknown = typeof invoice.payment_intent === "string" ? invoice.payment_intent : undefined;
    if (!piId) {
      const pays = await stripeGetQuick(`invoice_payments?invoice=${invId}&limit=10`);
      const paid = (pays?.data || []).find((p: any) => p?.status === "paid" && p?.payment?.type === "payment_intent");
      piId = paid?.payment?.payment_intent;
    }
    if (typeof piId !== "string" || !STRIPE_ID("pi").test(piId)) return "skip: no card payment found";
    const pi = await stripeGetQuick(`payment_intents/${piId}`);
    if (pi?.status !== "succeeded" || pi?.customer !== cus) return "skip: payment not from this customer";
    const pmId = pi?.payment_method;
    if (typeof pmId !== "string" || !STRIPE_ID("pm").test(pmId)) return "skip: no payment method";
    if (pmId === oldPm) return "skip: paid with the subscription's own card";
    differs = true;
    const pm = await stripeGetQuick(`payment_methods/${pmId}`);
    if (pm?.customer !== cus) return "kept: the paying card is not saved on the customer";
    await stripePostQuick(`subscriptions/${subId}`, { default_payment_method: pmId }, `adopt-card-${invId}-${pmId}`);
    // The customer's other running subscriptions that still hold the replaced card move with it.
    let moved = 0;
    const all = await stripeGetQuick(`subscriptions?customer=${cus}&status=all&limit=100`);
    for (const other of all?.data || []) {
      if (other?.id === subId || other?.customer !== cus || !CARD_SUB_LIVE.has(String(other?.status))) continue;
      if (other?.default_payment_method !== oldPm || typeof other?.id !== "string" || !STRIPE_ID("sub").test(other.id)) continue;
      await stripePostQuick(`subscriptions/${other.id}`, { default_payment_method: pmId }, `adopt-card-${invId}-${pmId}-${other.id}`);
      moved++;
    }
    return `card adopted (+${moved} other)`;
  } catch (e) {
    // Before the card is known to differ, a Stripe failure says nothing about the customer: log only, no alert.
    return (differs ? "error: " : "unchecked: ") + (e as Error).message;
  }
}
// The outcome is logged; when a card could not be moved the owner gets one short email, so a customer who will fail
// again next month can be helped before it happens.
async function adoptPayingCardAndReport(invoice: any): Promise<void> {
  const r = await adoptPayingCard(invoice);
  if (r.startsWith("skip:")) return;
  if (r.startsWith("unchecked:")) { console.error(`invoice card: ${r}`); return; }
  console.log(`invoice card: ${r}`);
  if (r.startsWith("kept:") || r.startsWith("error:")) {
    await sendOwnerEmail("Billing: next renewal may use the old card",
      `<p>An invoice was paid by hand with another card, but that card could not be made the subscription's card (${escHtml(r)}).</p>` +
      `<p>Customer ${escHtml(String(invoice?.customer ?? ""))}, invoice ${escHtml(String(invoice?.id ?? ""))}. Check the subscription's payment method in Stripe before the next renewal.</p>`);
  }
}
// ── Webhook signature verification (pure Web Crypto, no SDK) ─────────────────
async function verifyWebhookSignature(payload: Uint8Array, sigHeader: string, secret: string): Promise<{valid: boolean; reason: string}> {
  try {
    const parts = sigHeader.split(",");
    const t = parts.find((p)=>p.startsWith("t="))?.slice(2);
    const v1 = parts.find((p)=>p.startsWith("v1="))?.slice(3);
    if (!t || !v1) return { valid: false, reason: "malformed_header" };
    const enc = new TextEncoder();
    const signed = enc.encode(`${t}.${new TextDecoder().decode(payload)}`);
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), {
      name: "HMAC",
      hash: "SHA-256"
    }, false, ["sign"]);
    const sigBytes = await crypto.subtle.sign("HMAC", key, signed);
    const computed = Array.from(new Uint8Array(sigBytes)).map((b)=>b.toString(16).padStart(2, "0")).join("");
    if (computed.length !== v1.length) return { valid: false, reason: "hmac_mismatch" };
    let diff = 0;
    for(let i = 0; i < computed.length; i++) diff |= computed.charCodeAt(i) ^ v1.charCodeAt(i);
    if (diff !== 0) return { valid: false, reason: "hmac_mismatch" };
    const ageSeconds = Math.floor(Date.now() / 1000) - Number(t);
    if (ageSeconds > 300) return { valid: false, reason: `too_old_${ageSeconds}s` };
    return { valid: true, reason: "ok" };
  } catch(e) {
    return { valid: false, reason: `exception: ${e.message}` };
  }
}
// ── Webhook ───────────────────────────────────────────────────────────────────
async function handleWebhook(req: Request) {
  if (!STRIPE_WEBHOOK_SECRET) {
    console.error("FATAL: STRIPE_WEBHOOK_SECRET env var is not set");
    return new Response("Webhook secret not configured", { status: 500, headers: corsHeaders });
  }
  const sig = req.headers.get("stripe-signature");
  if (!sig) {
    console.error("Webhook rejected: missing stripe-signature header");
    return new Response("Missing signature", { status: 400, headers: corsHeaders });
  }
  const rawBody = new Uint8Array(await req.arrayBuffer());
  const { valid, reason } = await verifyWebhookSignature(rawBody, sig, STRIPE_WEBHOOK_SECRET);
  if (!valid) {
    console.error(`Webhook signature invalid: ${reason}`);
    return new Response("Invalid signature", { status: 400, headers: corsHeaders });
  }
  const event = JSON.parse(new TextDecoder().decode(rawBody));
  console.log("Webhook:", event.type);

  // Idempotency: skip if this event was already processed
  if (await isAlreadyProcessed(event.id)) {
    console.log(`Skipping already-processed event: ${event.id}`);
    return ok();
  }
  // Used where the account's state could not be read or saved: not recorded as processed, so Stripe sends it again.
  const tryLater = (e: unknown) => {
    console.error(`${event.type}: to be retried by Stripe:`, (e as Error).message);
    return new Response("Try again later", { status: 500, headers: corsHeaders });
  };

  if (event.type === "checkout.session.completed") {
    const s = event.data.object;
    const adminId = s.metadata?.adminId;
    const plan = s.metadata?.plan;
    if (!adminId || !plan) return ok();
    if (plan === "extra_seat") {
      const admin = await getAdminById(adminId);
      if (admin) {
        await supabase.from("admins").update({
          extra_seats: (Number(admin.extra_seats) || 0) + 1,
          stripe_customer_id: s.customer
        }).eq("id", adminId);
      }
    } else if (plan === "scheduling_addon") {
      await supabase.from("admins").update({
        scheduling_addon: true,
        stripe_customer_id: s.customer
      }).eq("id", adminId);
    } else {
      const updateFields: Record<string, unknown> = {
        plan,
        status: "active",
        stripe_customer_id: s.customer,
        stripe_subscription_id: s.subscription || null,
      };
      // Only reset extra_seats when upgrading to business (unlimited employees)
      if (plan === "business") {
        updateFields.extra_seats = 0;
      }
      await supabase.from("admins").update(updateFields).eq("id", adminId);
      if (SCHEDULING_INCLUDED_PLANS.has(plan)) await endSchedulingAddonSafely(s.customer, `checkout ${plan}`);
      // Referral program. Two things happen when an account starts paying for a plan: the 10% coupon it used
      // (if any) is marked as spent, and referral credits it earned while on Free are put on its Stripe balance.
      // Never allowed to fail the webhook (see the note on notifyPayment below).
      try {
        if (typeof s.metadata?.referralId === "string") await markReferralDiscountUsed(s.metadata.referralId, adminId);
        await deliverWaitingRewards(adminId);
      } catch (e) { console.error("referral (checkout) failed:", (e as Error).message); }
    }
    console.log(`checkout.session.completed: plan=${plan} admin=${adminId}`);
  } else if (event.type === "customer.subscription.updated") {
    const sub = event.data.object;
    // Find the main plan price by scanning all subscription items
    let resolvedPlan: string | undefined;
    for (const item of sub.items?.data || []) {
      const pid = item.price?.id;
      if (pid && MAIN_PLAN_PRICES.has(pid)) {
        resolvedPlan = KNOWN_PRICE_TO_PLAN[pid];
        break;
      }
    }
    // Fall back to metadata if no main plan price found in items
    if (!resolvedPlan) resolvedPlan = sub.metadata?.plan;
    const admin = sub.metadata?.adminId ? await getAdminById(sub.metadata.adminId) : await getAdminByCustomerId(sub.customer);
    // past_due = Stripe is still retrying the card: the account keeps its status AND its plan (an upgrade that was not
    // paid is not granted; Stripe sends this event again as "active" once it is). The last failed retry suspends the
    // account, in invoice.payment_failed below. incomplete / incomplete_expired = a new purchase whose first payment
    // never went through: nothing was bought, so nothing changes either.
    const running = sub.status === "active" || sub.status === "trialing";
    if (admin && (resolvedPlan === "extra_seat" || resolvedPlan === "scheduling_addon")) {
      // A seat or an add-on has its own subscription: unpaid holds the account, settled again may reopen it.
      const was = event.data.previous_attributes?.status;
      try {
        if (sub.status === "unpaid" && admin.status !== "suspended") {
          // Asked again: a late delivery of an old event must not close an account that has paid since.
          if (!(await nothingUnpaid(sub.customer))) await setAccountStatus(admin.id, "suspended");
        }
        else if (running && (was === "unpaid" || was === "past_due") && admin.status === "suspended" && await nothingUnpaid(sub.customer)) await setAccountStatus(admin.id, "active");
      } catch (e) { return tryLater(e); }
    } else if (admin && !["past_due", "incomplete", "incomplete_expired"].includes(sub.status) && resolvedPlan) {
      let status = running ? "active" : "suspended";
      if (running && admin.status === "suspended") {
        try { if (!(await nothingUnpaid(sub.customer))) status = "suspended"; }
        catch (e) { return tryLater(e); }
      } else if (sub.status === "unpaid" && admin.status !== "suspended") {
        // Same check as above, against a late delivery.
        try { if (await nothingUnpaid(sub.customer)) status = admin.status ?? "active"; }
        catch (e) { return tryLater(e); }
      }
      const updateFields: Record<string, unknown> = {
        plan: resolvedPlan,
        status,
        stripe_subscription_id: sub.id
      };
      // Reset extra_seats only when changing to business (unlimited)
      if (resolvedPlan === "business") {
        updateFields.extra_seats = 0;
      }
      const { error } = await supabase.from("admins").update(updateFields).eq("id", admin.id);
      if (error) return tryLater(error);
      if (status === "active" && SCHEDULING_INCLUDED_PLANS.has(resolvedPlan)) {
        await endSchedulingAddonSafely(sub.customer, `plan change ${resolvedPlan}`);
      }
    }
  } else if (event.type === "customer.subscription.deleted") {
    const sub = event.data.object;
    const priceId = sub.items?.data?.[0]?.price?.id;
    const resolvedPlan = (priceId ? KNOWN_PRICE_TO_PLAN[priceId] : undefined) ?? sub.metadata?.plan;
    const admin = sub.metadata?.adminId ? await getAdminById(sub.metadata.adminId) : await getAdminByCustomerId(sub.customer);
    if (!admin) return ok();
    // An unpaid seat or add-on that is cancelled no longer holds the account. First, because a retry must not take
    // a second seat away.
    if ((resolvedPlan === "scheduling_addon" || resolvedPlan === "extra_seat") && admin.status === "suspended") {
      try { if (await nothingUnpaid(sub.customer)) await setAccountStatus(admin.id, "active"); }
      catch (e) { return tryLater(e); }
    }
    if (resolvedPlan === "scheduling_addon") {
      await supabase.from("admins").update({
        scheduling_addon: false
      }).eq("id", admin.id);
    } else if (resolvedPlan === "extra_seat") {
      await supabase.from("admins").update({
        extra_seats: Math.max(0, (Number(admin.extra_seats) || 0) - 1)
      }).eq("id", admin.id);
    } else {
      // Free reopens the account, unless a seat or an add-on of it is still unpaid.
      let status = "active";
      if (admin.status === "suspended") {
        try { if (!(await nothingUnpaid(sub.customer))) status = "suspended"; }
        catch (e) { return tryLater(e); }
      }
      const { error } = await supabase.from("admins").update({
        plan: "free",
        status,
        stripe_subscription_id: null
      }).eq("id", admin.id);
      if (error) return tryLater(error);
    }
  } else if (event.type === "invoice.payment_failed") {
    const invoice = event.data.object;
    const admin = await getAdminByCustomerId(invoice.customer);
    let account: FailedAccount = "not_found";
    // Suspended only when Stripe has no further retry scheduled (Meissam's decision, 2026-12-31).
    const willRetry = Number(invoice.next_payment_attempt) > 0;
    if (admin && willRetry) {
      account = admin.status !== "suspended" ? "open" : "suspended";
    } else if (admin) {
      let overdue: boolean;
      try { overdue = await failedInvoiceIsOverdue(invoice); }
      catch (e) { return tryLater(e); }
      if (!overdue) account = admin.status === "suspended" ? "suspended" : "left";
      else {
        const { error } = await supabase.from("admins").update({ status: "suspended" }).eq("id", admin.id);
        if (error) console.error("payment_failed: suspension not saved:", error.message);
        account = error ? "update_failed" : "suspended";
      }
    }
    // Never allowed to fail the webhook (see the note on notifyPayment below).
    try { await notifyPaymentFailed(invoice, admin?.id ?? null, account, event.id); }
    catch (e) { console.error("notifyPaymentFailed failed:", (e as Error).message); }
  } else if (event.type === "invoice.payment_succeeded") {
    const invoice = event.data.object;
    const admin = await getAdminByCustomerId(invoice.customer);
    // Paying ONE invoice is not enough: an older one, or a seat's, leaves an unpaid plan unpaid, and Stripe never
    // charges an unpaid subscription again by itself.
    let stillHeld = false;
    if (admin && admin.status === "suspended") {
      try {
        if (await nothingUnpaid(invoice.customer, invoice.id)) await setAccountStatus(admin.id, "active");
        else stillHeld = true;
      } catch (e) { return tryLater(e); }
    }
    // Every successful charge on any subscription for this customer — main plan or add-on,
    // first payment or renewal — is told to the owner (8 pm email). Failures here must never fail the
    // webhook: Stripe retries a non-2xx response, and re-processing state changes on a retry
    // would be a correctness bug, not just a missed email.
    if (admin) {
      const olderRows = await cancelOlderInvoices(invoice, admin.id);
      try { await notifyPayment(invoice, admin.id, event.id, stillHeld, olderRows); }
      catch (e) { console.error("notifyPayment failed:", (e as Error).message); }
      // Referral program: this payment may be month one or month two of a referred account (a half of the
      // referrer's reward is earned), and the payer may hold referral credits that were waiting for them to be
      // on a paid plan. Same rule as above: a failure is logged, never returned to Stripe. What a failure leaves
      // undone is picked up by the referral_reconcile action.
      try {
        await processReferralPayment(invoice, admin.id, invoicePaidAtMs(invoice, event.created));
        if (admin.plan && admin.plan !== "free") await deliverWaitingRewards(admin.id);
      } catch (e) { console.error("referral (payment) failed:", (e as Error).message); }
    }
    // Runs after the answer when the runtime allows it (it reads Stripe a few times); awaited otherwise.
    const cardWork = adoptPayingCardAndReport(invoice);
    const rtw = (globalThis as any).EdgeRuntime;
    if (rtw && typeof rtw.waitUntil === "function") rtw.waitUntil(cardWork); else await cardWork;
  }

  // Mark event as processed for idempotency
  await markProcessed(event.id);
  return ok();
}
// ── Router ────────────────────────────────────────────────────────────────────
serve(async (req)=>{
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders
    });
  }
  const url = new URL(req.url);
  const pathParts = url.pathname.split("/").filter(Boolean);
  const lastSegment = pathParts[pathParts.length - 1];
  const knownActions = [
    "checkout",
    "portal",
    "webhook",
    "test_payment_email",
    "referral_reconcile",
    "billing_link",
    "billing_link_open"
  ];
  const action = knownActions.includes(lastSegment) ? lastSegment : url.searchParams.get("action") ?? null;
  if (action === "webhook") {
    try { return await handleWebhook(req); }
    catch (e) {   // not recorded as processed: Stripe sends the event again
      console.error("webhook failed, to be retried by Stripe:", (e as Error).message);
      return new Response("Try again later", { status: 500, headers: corsHeaders });
    }
  }
  try {
    const body = await req.json().catch(() => ({}));
    if (action === "checkout") return handleCheckout(body);
    if (action === "portal") return handlePortal(body);
    if (action === "billing_link") return handleBillingLink(req, body);
    if (action === "billing_link_open") return handleBillingLinkOpen(req, body);
    if (action === "test_payment_email") {
      // Server-to-server only: anyone else could otherwise make us mail the owner on demand.
      if (!bearerIsServiceKey(req)) return json({ error: "Unauthorized" }, 401);
      // Sends a sample straight to OWNER_INBOX so the notification can be checked without
      // waiting for — or faking — a real Stripe charge.
      await sendOwnerEmail(
        "💰 Payment received — CAD 19.49 (Test Co) [TEST]",
        paymentEmailHtml({
          amount: "19.49", currency: "CAD", reason: "New subscription (test)",
          customerLabel: "Test Co", email: "test@example.com",
          planLabel: PLAN_LABELS.starter, stripeCustomerId: "cus_test000000000000",
        })
      );
      return json({ ok: true });
    }
    if (action === "referral_reconcile") {
      // Server-to-server only (the nightly cron job, or the service key by hand). Re-reads Stripe for open
      // referrals, delivers anything a failed webhook left undone and closes expired waiting credits. Every step is
      // idempotent, so it can be run as often as wanted.
      if (!(await bearerIsServerCaller(req))) return json({ error: "Unauthorized" }, 401);
      const result = await referralReconcile();
      console.log(`referral_reconcile: ${JSON.stringify(result)}`);
      return json({ ok: true, ...result });
    }
    return json({
      error: `Unknown action: ${action}`
    }, 400);
  } catch (err) {
    console.error("Handler error:", err);
    return json({
      error: err.message
    }, 500);
  }
});
