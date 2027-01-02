// churn-survey — (1) daily: email a feedback survey to churned trial users; (2) action=notify:
// keep a submitted survey response for the owner's 8 pm email, or email it now if that is not possible. verify_jwt off.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
const APP_URL = 'https://www.punchclock.ca';
// Where owner notices go: a server setting, so no personal address sits in this public file. Missing or malformed: the
// support address, so that no notice is lost.
const INBOX_SETTING = (Deno.env.get('TEAM_INBOX') ?? '').trim();
const INBOX_IS_SET = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(INBOX_SETTING);
if (!INBOX_IS_SET) console.error('TEAM_INBOX is not set: owner notices go to the support address');
const TEAM_INBOX = INBOX_IS_SET ? INBOX_SETTING : 'support@punchclock.ca';
// Customer-facing reply-to — TEAM_INBOX can be a personal address and must never be the
// reply-to on anything a trial user actually receives (they hit "reply" and see it).
const SUPPORT_REPLY_TO = 'support@punchclock.ca';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// ---- Caller authorisation (server-to-server only) --------------------------------------------
// verify_jwt is OFF on this function, so the gate is here: the Authorization bearer must equal the
// service-role key or the `cron_secret` row of internal_secrets (what pg_cron sends). Compared in
// constant time; the secret is loaded once per isolate. Anything else gets 401 before any work.
// Browsers never call this function: they ask secure-db, which checks who is asking and calls here.
const _enc = new TextEncoder();
function safeEq(a: string, b: string): boolean {
  const x = _enc.encode(a), y = _enc.encode(b);
  let r = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) r |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return r === 0;
}
let _cronSecret = '';
async function loadCronSecret(): Promise<string> {
  if (_cronSecret) return _cronSecret;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/internal_secrets?key=eq.cron_secret&select=value`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    if (r.ok) {
      const rows = await r.json();
      const v = rows?.[0]?.value;
      if (typeof v === 'string' && v.length >= 32) _cronSecret = v;
    }
  } catch (_e) { /* fail closed */ }
  return _cronSecret;
}
async function isAuthorised(req: Request): Promise<boolean> {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('authorization') || '');
  if (!m) return false;
  const tok = m[1];
  if (SERVICE_KEY && safeEq(tok, SERVICE_KEY)) return true;
  const cs = await loadCronSecret();
  return cs !== '' && safeEq(tok, cs);
}
function unauthorizedResponse(cors: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...cors, 'Content-Type': 'application/json' } });
}
// ----------------------------------------------------------------------------------------------

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
}

function rest(path: string, init?: RequestInit) {
  return fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
}

async function sendEmail(opts: { to: string; subject: string; html: string; replyTo?: string }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'PunchClock Crew <noreply@punchclock.ca>',
      to: [opts.to], subject: opts.subject, html: opts.html,
      ...(opts.replyTo ? { reply_to: opts.replyTo } : {}),
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
}

function token(): string {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
}

function surveyEmailHtml(name: string, url: string): string {
  const hiFr = name ? `Bonjour ${esc(name)},` : 'Bonjour,';
  const hiEn = name ? `Hi ${esc(name)},` : 'Hi there,';
  const cta = (label: string) => `<table cellpadding="0" cellspacing="0" style="margin:0 auto"><tr><td style="border-radius:10px;background:#1B2A5C">
      <a href="${esc(url)}" style="display:inline-block;padding:13px 30px;font-size:15px;font-weight:600;color:#fff;text-decoration:none">${label}</a></td></tr></table>`;
  return `<!DOCTYPE html><html><body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 16px"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08)">
  <tr><td style="background:#ffffff;border-bottom:1px solid #e2e8f0;padding:22px 32px">
    <div style="font-size:20px;font-weight:700;color:#1B2A5C"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</div></td></tr>
  <tr><td style="padding:28px 32px">
    <!-- Français -->
    <h1 style="margin:0 0 12px;font-size:21px;color:#1e293b">${hiFr}</h1>
    <p style="margin:0 0 14px;font-size:15px;color:#475569;line-height:1.6">Vous avez récemment essayé PunchClock Crew — puis le silence. Nous aimerions vraiment savoir <strong>ce qui a fonctionné et ce qui n'a pas fonctionné</strong>. Ça prend une minute, et vos réponses vont directement à notre équipe et façonnent ce que nous construisons ensuite.</p>
    <p style="margin:0 0 22px;font-size:15px;color:#475569;line-height:1.6">Que ce soit le design, une fonctionnalité manquante ou quelque chose qui ne convenait pas — dites-le-nous. <strong>Si nous développons ce que vous demandez, nous vous écrirons pour l'essayer, gratuitement.</strong></p>
    ${cta('Partager mes commentaires →')}
    <p style="margin:22px 0 0;font-size:13px;color:#94a3b8;line-height:1.6;text-align:center">Vous préférez répondre directement? Répondez simplement à ce courriel — ça nous parvient directement.</p>
    <div style="border-top:1px solid #e2e8f0;margin:26px 0"></div>
    <!-- English -->
    <h1 style="margin:0 0 12px;font-size:21px;color:#1e293b">${hiEn}</h1>
    <p style="margin:0 0 14px;font-size:15px;color:#475569;line-height:1.6">You recently gave PunchClock Crew a try — and then things went quiet. We'd genuinely love to know <strong>what worked and what didn't</strong>. It takes about a minute, and your answers go straight to our team and shape what we build next.</p>
    <p style="margin:0 0 22px;font-size:15px;color:#475569;line-height:1.6">Whether it was the design, a missing feature, or something that just didn't fit — tell us. <strong>If we build what you ask for, we'll email you to come try it, free.</strong></p>
    ${cta('Share your feedback →')}
    <p style="margin:22px 0 0;font-size:13px;color:#94a3b8;line-height:1.6;text-align:center">Prefer to just reply? Hit reply to this email and tell us anything — it comes straight to us.</p>
  </td></tr>
  <tr><td style="padding:18px 32px 28px;border-top:1px solid #e2e8f0">
    <p style="margin:0;font-size:12px;color:#94a3b8;line-height:1.6;text-align:center">Nous sommes une petite équipe qui veut bien servir ses clients. Merci.<br>We're a small team that genuinely wants to serve our customers well. Thank you. — L'équipe PunchClock Crew</p>
  </td></tr>
</table></td></tr></table></body></html>`;
}

function feedbackEmailHtml(d: Record<string, unknown>): string {
  const row = (label: string, val: unknown) => val
    ? `<tr><td style="padding:8px 0;font-size:13px;color:#64748b;width:150px;vertical-align:top">${label}</td><td style="padding:8px 0;font-size:14px;color:#1e293b">${esc(val)}</td></tr>` : '';
  return `<!DOCTYPE html><html><body style="margin:0;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 16px"><tr><td align="center">
<table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08)">
  <tr><td style="background:#ffffff;border-bottom:1px solid #e2e8f0;padding:18px 28px"><div style="font-size:16px;font-weight:700;color:#1B2A5C">📨 Nouveau commentaire / New survey feedback</div></td></tr>
  <tr><td style="padding:22px 28px">
    <table width="100%" cellpadding="0" cellspacing="0">
      ${row('De / From', d.email)}
      ${row('Entreprise / Company', d.company)}
      ${row('Note / Rating', d.rating ? `${d.rating} / 5` : '')}
      ${row('Raison principale / Main reason', d.reason)}
      ${row('Aimé / Liked', d.liked)}
      ${row('Pas aimé / Disliked / missing', d.disliked)}
      ${row('Fonction souhaitée / Feature wanted', d.wanted)}
    </table>
    <p style="margin:18px 0 0;font-size:12px;color:#94a3b8">Répondez à ce courriel pour contacter le client directement. Aussi visible dans Super Admin → Survey Feedback.<br>Reply to this email to respond directly to the customer. Also visible in the Super Admin → Survey Feedback panel.</p>
  </td></tr>
</table></td></tr></table></body></html>`;
}

// Keeps the answers for the 8 pm email (send-weekly-digest); false = not kept, the caller mails them now. Same rules as
// keepForEvening in stripe-handler. The id comes from the answers and the day, so a repeated request is not listed twice.
async function keepForEvening(d: Record<string, unknown>): Promise<boolean> {
  const queue = (query: string, init: RequestInit = {}) => rest(`owner_evening_notes${query}`, {
    ...init, headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  // An older row still there means that the 8 pm email is not going out.
  const old = await queue(`?select=id&limit=1&created_at=lt.${new Date(Date.now() - 26 * 3600000).toISOString()}`);
  const rows = old?.ok ? await old.json().catch(() => null) : null;
  if (!Array.isArray(rows) || rows.length) { console.error('evening survey: queue stuck or unreadable, mailed now instead'); return false; }
  const subject = `${d.rating ? `${d.rating} / 5 — ` : ''}${d.company || d.email || 'Unknown customer'}`;
  const message = [['Email', d.email], ['Main reason', d.reason], ['Liked', d.liked], ['Disliked or missing', d.disliked], ['Feature wanted', d.wanted]]
    .filter(([, v]) => v).map(([k, v]) => `${k}: ${String(v).trim().replace(/\s*[\r\n]+\s*/g, ' / ')}`)   // one line each: an answer cannot imitate another label
   .join('\n') || 'No details given.';
  // Longer than the table's limits: mailed now, so that no answer is cut.
  if ([...subject].length > 300 || [...message].length > 10000) return false;
  const day = new Date().toISOString().slice(0, 10);
  const h = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`survey:${day}:${subject}\n${message}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const q = await queue('?on_conflict=id', { method: 'POST', body: JSON.stringify({ id, kind: 'survey', subject, message }) });
  if (q?.ok) return true;
  await queue(`?id=eq.${id}`, { method: 'DELETE' });   // stored after all, but the answer was lost: not told twice
  console.error('evening survey: not stored, mailed now instead');
  return false;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (!(await isAuthorised(req))) return unauthorizedResponse(CORS);
  const body = await req.json().catch(() => ({} as Record<string, unknown>));
  if (body.action === 'auth_probe') return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });

  // ── action=notify: a submitted response, for the 8 pm email or the team inbox ──
  if (body.action === 'notify') {
    try {
      if (await keepForEvening(body)) return new Response(JSON.stringify({ ok: true, evening: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
      await sendEmail({
        to: TEAM_INBOX,
        subject: `Nouveau commentaire / New feedback${body.email ? ` — ${String(body.email).replace(/[\r\n]+/g, ' ').slice(0, 120)}` : ''}`,
        html: feedbackEmailHtml(body),
        replyTo: typeof body.email === 'string' && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(body.email) ? body.email : undefined,
      });
    } catch (_e) { /* swallow — the response is already saved in the DB */ }
    return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  // ── action=test: send ONE survey email to the team inbox only (safe — ignores any other
  // address, so it can't be used to spam). Lets you verify the whole flow before going live. ──
  if (body.action === 'test') {
    if (!INBOX_IS_SET) {
      return new Response(JSON.stringify({ ok: false, error: 'TEAM_INBOX is not set' }),
        { status: 503, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
    try {
      const tok = token();
      await rest('survey_invites', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ email: TEAM_INBOX, company_name: '(test)', token: tok }),
      });
      await sendEmail({
        to: TEAM_INBOX,
        subject: 'Votre avis sur PunchClock Crew? / Your feedback on PunchClock Crew? (1 min)',
        html: surveyEmailHtml('', `${APP_URL}/?survey=${tok}`),
        replyTo: SUPPORT_REPLY_TO,
      });
      return new Response(JSON.stringify({ ok: true, url: `${APP_URL}/?survey=${tok}` }),
        { headers: { ...CORS, 'Content-Type': 'application/json' } });
    } catch (e) {
      console.error('churn-survey test failed', (e as Error).message);
      return new Response(JSON.stringify({ ok: false, error: 'Failed' }),
        { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
  }

  // ── default: daily send to churned trial users ──
  try {
    const cutoff = new Date(Date.now() - 7 * 864e5).toISOString();
    const q = `admins?select=id,email,name,companies(name)` +
      `&verified=eq.true&status=eq.active&plan=eq.free&parent_admin_id=is.null` +
      `&created_at=lte.${cutoff}&last_login=lte.${cutoff}&limit=200`;
    const candRes = await rest(q);
    const candidates = candRes.ok ? await candRes.json() : [];

    // Exclude anyone already surveyed.
    const candIds = (candidates as Array<Record<string, unknown>>).map((a) => String(a.id)).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
    const invRes = candIds.length ? await rest(`survey_invites?select=admin_id&admin_id=in.(${candIds.join(',')})`) : null;
    const already = new Set((invRes && invRes.ok ? await invRes.json() : []).map((r: { admin_id: string }) => r.admin_id));

    const targets = (candidates as Array<Record<string, unknown>>)
      .filter((a) => a.email && !already.has(a.id as string))
      .slice(0, 100);

    let sent = 0;
    const errors: string[] = [];
    for (const a of targets) {
      const tok = token();
      const company = Array.isArray(a.companies) && a.companies[0] ? (a.companies[0] as { name: string }).name : null;
      const ins = await rest('survey_invites', {
        method: 'POST', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ admin_id: a.id, email: a.email, company_name: company, token: tok }),
      });
      if (!ins.ok) { errors.push(`invite ${ins.status}`); continue; }
      try {
        await sendEmail({
          to: a.email as string,
          subject: 'Votre avis sur PunchClock Crew? / Your feedback on PunchClock Crew? (1 min)',
          html: surveyEmailHtml((a.name as string) || '', `${APP_URL}/?survey=${tok}`),
          replyTo: SUPPORT_REPLY_TO,
        });
        sent++;
      } catch (e) { errors.push('email failed'); console.error('churn-survey email failed', (e as Error).message.slice(0, 120)); }
    }
    return new Response(JSON.stringify({ ok: true, candidates: targets.length, sent, errors: errors.length }),
      { headers: { ...CORS, 'Content-Type': 'application/json' } });
  } catch (e) {
    console.error('churn-survey failed', (e as Error).message);
    return new Response(JSON.stringify({ ok: false, error: 'Failed' }), {
      status: 500, headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }
});
