// The owner's evening email: new registrations (2026-12-30), the support agent's routine summaries (2027-01-01) and
// payments received, referral credits and survey feedback (2027-01-02), instead of one email each. All but the registrations wait in
// owner_evening_notes, filled by send-support-reply ("evening": true) and by stripe-handler (kinds "payment", "referral") and churn-survey ("survey").
// Called by pg_cron through index.ts, action "daily_signups", after the caller check there.
//
// Who is listed: every primary account (no parent, not a super admin), read from the admins table. The old email was
// requested by the visitor's browser, so a tab closed too early meant no email; this cannot miss one that way.
//
// Nothing lost, nothing repeated:
//   * an account is "told" once sent_alerts holds (signup_digest, <admin id>). That row is written only AFTER the mail
//     provider accepted the email, so a failed run leaves its accounts for the next one, whenever that is.
//   * the evening's list stops at 8 pm, so every retry that evening holds the same accounts and carries the same
//     Idempotency-Key: if the email went out but the rows could not be written, the provider does not deliver it twice.
//   * a summary, payment, credit or survey answer is "told" the same way, (owner_note, <note id>), in the same single write, and is then deleted from the
//     queue. If only the deletion fails, the mark keeps it out of the next email, which deletes it.
//   * (signup_digest_day, <Montreal date>) closes the evening, so the later cron calls are retries and nothing else.
// Time: the cron fires hourly over the evening in UTC; localHour() decides, so summer time needs no change.
import { esc, sourceDetail, type SourceRow } from "./sources.ts";

const TZ = "America/Toronto";       // Montreal
export const SEND_HOUR = 20;        // 8 pm; retried at 9, 10 and 11 pm
const LOOKBACK_DAYS = 30;           // how long a missed account can still be caught up
const MAX_LISTED = 100;             // per email; the rest follows the next evening
const MAX_NOTE_CHARS = 60000;       // per email, so that Gmail does not cut it; the rest follows the next evening
const PAGE = 1000;                  // PostgREST's silent cap

export type Signup = SourceRow & { id: string; name: string | null; email: string; lang: string | null };
export type Listed = Signup & { company: string; companyId: string | null };
export type Note = { id: string; created_at: string; subject: string; message: string; kind: string };
type Env = { url: string; key: string; resendKey: string; from: string; to: string };

const fmt = (d: Date, o: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, ...o }).format(d).replace(/[\u202f\u00a0]/g, " ");
export const localDate = (d: Date) => fmt(d, { year: "numeric", month: "2-digit", day: "2-digit" });
export const localHour = (d: Date) => Number(fmt(d, { hour: "2-digit", hourCycle: "h23" }));

const stamp = (iso: string) => fmt(new Date(iso), { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true });

export function buildDailySignups(rows: Listed[], now: Date, waiting = 0, notes: Note[] = [], held: Note[] = []): { subject: string; html: string } {
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const day = fmt(now, { month: "long", day: "numeric" });
  const title = count(rows.length, "new registration", "new registrations");
  // One part per kind, in this order; anything unknown is shown with the support summaries, never dropped.
  const kindOf = (x: Note) => x.kind === "payment" || x.kind === "referral" || x.kind === "survey" ? x.kind : "support";
  const parts = ([["payment", "payment received", "payments received"], ["referral", "referral credit", "referral credits"],
    ["survey", "survey answer", "survey answers"],
    ["support", "support summary", "support summaries"]] as const).map(([kind, one, many]) => {
    const list = notes.filter((x) => kindOf(x) === kind);
    return { kind, list, title: count(list.length, one, many), later: held.filter((x) => kindOf(x) === kind).length };
  }).filter((p) => p.list.length);
  const line = (label: string, value: string) =>
    `<tr><td style="padding:2px 12px 2px 0;color:#64748b;white-space:nowrap;vertical-align:top">${label}</td><td style="padding:2px 0;color:#1e293b;word-break:break-word">${esc(value)}</td></tr>`;
  const cards = rows.map((a) => `
  <div style="border-top:1px solid #e2e8f0;padding:14px 0">
    <div style="font-size:15px;font-weight:700;color:#1e293b">${esc(a.company || "(no company)")}</div>
    <table style="border-collapse:collapse;font-size:13px;line-height:1.5;margin-top:4px">
      ${line("Name", a.name || "(no name)")}
      ${line("Email", a.email)}
      ${line("Registered", stamp(a.created_at))}
      ${line("Language", a.lang === "fr" ? "French" : "English (or not chosen)")}
      ${line("Came from", sourceDetail(a) || "unknown")}${a.plan && a.plan !== "free" ? line("Plan", a.plan) : ""}
    </table>
  </div>`).join("");
  const noteCards = (list: Note[]) => list.map((x) => `
  <div style="border-top:1px solid #e2e8f0;padding:14px 0">
    <div style="font-size:15px;font-weight:700;color:#1e293b;word-break:break-word">${esc(x.subject)}</div>
    <div style="font-size:12px;color:#64748b;margin:2px 0 8px">${stamp(x.created_at)}</div>
    <div style="font-size:13px;line-height:1.55;color:#1e293b;word-break:break-word">${esc(x.message).replace(/\r?\n/g, "<br>")}</div>
  </div>`).join("");
  const moreLine = (n: number) => n > 0 ? `<p style="font-size:13px;color:#475569;margin:12px 0 0">${n} more will be in tomorrow's email.</p>` : "";
  const box = (heading: string, inner: string) => `
  <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:20px 22px;margin-bottom:16px">
    <h1 style="margin:0 0 14px;font-size:18px;color:#1e293b">${heading}</h1>${inner}
  </div>`;
  return {
    subject: `${rows.length ? "🆕" : parts.some((p) => p.kind === "payment" || p.kind === "referral") ? "💰" : parts.some((p) => p.kind === "survey") ? "📨" : "🎧"} ${[rows.length && title, ...parts.map((p) => p.title)].filter(Boolean).join(", ")} — PunchClock Crew, ${day}`,
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif;">
<div style="max-width:560px;margin:0 auto;padding:28px 16px;">
  <div style="text-align:center;margin-bottom:20px;font-size:20px;font-weight:700;color:#4f8ef7"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</div>${rows.length ? box(title, cards + moreLine(waiting)) : ""}${parts.map((p) => box(p.title, noteCards(p.list) + moreLine(p.later))).join("")}
  <p style="text-align:center;color:#94a3b8;font-size:11px;line-height:1.6;margin-top:18px">Times are Montreal time. Sent once in the evening, only on days with something to report. Failed payments, call requests and urgent support messages still come right away.</p>
</div></body></html>`,
  };
}

async function rest(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(`${env.url}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: env.key, Authorization: `Bearer ${env.key}`, "Content-Type": "application/json", ...(init.headers || {}) },
    signal: AbortSignal.timeout(10000),
  });
  if (!r.ok) throw new Error(`${path.split("?")[0]} ${init.method || "GET"} ${r.status}`);   // no row content in the log
  return r;
}
async function readAll<T>(env: Env, path: string): Promise<T[]> {
  const out: T[] = [];
  for (;;) {
    const page = await (await rest(env, `${path}&limit=${PAGE}&offset=${out.length}`)).json() as T[];
    out.push(...page);
    if (!page.length) return out;       // not "shorter than PAGE": the server's own cap may be lower
  }
}
type Mark = { alert_type: string; ref_key: string; company_id: string | null };
const mark = (env: Env, rows: Mark[]) => rest(env, "sent_alerts?on_conflict=alert_type,ref_key", {
  method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify(rows),
});

export async function runDailySignups(env: Env, now: Date, dryRun = false): Promise<{ status: number; body: Record<string, unknown> }> {
  const today = localDate(now);
  if (!dryRun) {
    if (localHour(now) < SEND_HOUR) return { status: 200, body: { ok: true, skipped: "not_due" } };
    const closed = await (await rest(env, `sent_alerts?alert_type=eq.signup_digest_day&ref_key=eq.${today}&select=id&limit=1`)).json();
    if (closed.length) return { status: 200, body: { ok: true, skipped: "done_today" } };
  }
  const since = new Date(now.getTime() - LOOKBACK_DAYS * 86400000).toISOString();
  const accounts = await readAll<Signup>(env, "admins?select=id,name,email,lang,plan,created_at,signup_utm_source,signup_utm_medium,signup_utm_campaign,signup_utm_content,signup_referrer_host,signup_heard" +
    `&parent_admin_id=is.null&or=(role.is.null,role.neq.super_admin)&created_at=gte.${since}&order=created_at.asc,id.asc`);
  // A mark is never older than its account, so the same date limit is enough here.
  const told = new Set((await readAll<{ ref_key: string }>(env,
    `sent_alerts?select=ref_key&alert_type=eq.signup_digest&sent_at=gte.${since}&order=id.asc`)).map((r) => r.ref_key));
  // Montreal's clock never changes between 8 pm and midnight, so whole hours can be subtracted.
  const cutoff = dryRun ? now.getTime() : Math.floor(now.getTime() / 3600000) * 3600000 - (localHour(now) - SEND_HOUR) * 3600000;
  const pending = accounts.filter((a) => !told.has(a.id) && Date.parse(a.created_at) <= cutoff);
  const batch = pending.slice(0, MAX_LISTED);
  // The support agent's routine summaries, the payments received, the referral credits and the survey answers, same 8 pm limit. Marked ones were already sent: only their deletion is missing.
  const queued = (await readAll<Note>(env, "owner_evening_notes?select=id,created_at,subject,message,kind&order=created_at.asc,id.asc"))
    .filter((x) => Date.parse(x.created_at) <= cutoff);
  const sentNotes = new Set(queued.length ? (await readAll<{ ref_key: string }>(env,
    "sent_alerts?select=ref_key&alert_type=eq.owner_note&order=id.asc")).map((r) => r.ref_key) : []);
  const fresh = queued.filter((x) => !sentNotes.has(x.id));
  let chars = 0;
  const notes = fresh.filter((x, i) => (chars += x.message.length) <= MAX_NOTE_CHARS || i === 0);
  const dropSent = async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += 100) {
      try { await rest(env, `owner_evening_notes?id=in.(${ids.slice(i, i + 100).join(",")})`, { method: "DELETE", headers: { Prefer: "return=minimal" } }); }
      catch (e) { console.error(`evening notes: not deleted, tried again tomorrow (${(e as Error).message})`); }
    }
  };
  const day: Mark = { alert_type: "signup_digest_day", ref_key: today, company_id: null };

  if (!batch.length && !notes.length) {
    if (!dryRun) { await mark(env, [day]); await dropSent([...sentNotes].filter((id) => queued.some((x) => x.id === id))); }
    return { status: 200, body: { ok: true, listed: 0, dry_run: dryRun } };
  }

  const cos = !batch.length ? [] : await readAll<{ id: string; name: string; admin_id: string }>(env,
    `companies?select=id,name,admin_id&admin_id=in.(${batch.map((a) => a.id).join(",")})&order=created_at.asc,id.asc`);
  const rows: Listed[] = batch.map((a) => {
    const own = cos.filter((c) => c.admin_id === a.id);
    return { ...a, company: own.map((c) => c.name).join(", "), companyId: own[0]?.id ?? null };
  });
  const { subject, html } = buildDailySignups(rows, now, pending.length - batch.length, notes, fresh.filter((x) => !notes.includes(x)));
  const paid = notes.filter((x) => x.kind === "payment").length, credits = notes.filter((x) => x.kind === "referral").length;
  const surveys = notes.filter((x) => x.kind === "survey").length;
  const summaries = notes.length - paid - credits - surveys;
  if (dryRun) return { status: 200, body: { ok: true, dry_run: true, listed: rows.length, notes: summaries, payments: paid, referrals: credits, surveys, subject, html } };

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode([...rows, ...notes].map((r) => r.id).sort().join(",")));
  const key = `signup-digest-${today}-` + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.resendKey}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ from: env.from, to: [env.to], subject, html }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    // Same list already accepted earlier, with slightly different wording (a renamed company): it went
    // out, so only the marks are missing. Every other refusal leaves the accounts for the next try.
    const name = await res.json().then((j) => String(j?.name || ""), () => "");
    if (!(res.status === 409 && name === "invalid_idempotent_request")) {
      console.error(`daily signups: mail refused ${res.status}`);
      return { status: 502, body: { ok: false, error: "Send failed" } };
    }
  }
  await mark(env, [day, ...rows.map((r) => ({ alert_type: "signup_digest", ref_key: r.id, company_id: r.companyId })),
    ...notes.map((x) => ({ alert_type: "owner_note", ref_key: x.id, company_id: null }))]);
  await dropSent(queued.filter((x) => sentNotes.has(x.id) || notes.includes(x)).map((x) => x.id));
  console.log(`evening email: ${rows.length} registrations, ${paid} payments, ${credits} referral credits, ${surveys} survey answers, ${summaries} support summaries`);
  return { status: 200, body: { ok: true, listed: rows.length, notes: summaries, payments: paid, referrals: credits, surveys } };
}
