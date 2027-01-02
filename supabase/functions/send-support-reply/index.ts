// send-support-reply — Supabase Edge Function
// Sends a customer-support reply from "PunchClock Crew Support <support@punchclock.ca>" via
// Resend, on behalf of the overnight support-triage cloud routine. This bypasses Gmail
// entirely — the Gmail MCP tools this project uses (reply/create_draft/send_message) have no
// way to pick a "send as" alias, so anything sent through them goes out as Meissam's primary
// address instead of support@punchclock.ca, and skips that alias's signature. punchclock.ca is
// already a verified Resend sending domain (send-contact's ACK_FROM proves support@ works), so
// this just reuses that rather than fighting Gmail.
//
// JWT verification: OFF — gated instead by a shared secret looked up from internal_secrets
// (never the anon key alone). Unlike send-push/punch-alerts, which only ever push to
// already-registered device tokens or compute their own recipient list server-side, this
// endpoint accepts an arbitrary recipient and free-text body — without a real gate, anyone who
// found this URL could send spam or phishing from our verified domain to any address.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
// The only address the "evening" option may be used for: the owner's own, from the same server setting as
// send-weekly-digest. Not set: no address matches, and every summary is sent right away.
const OWNER = (Deno.env.get('TEAM_INBOX') ?? '').trim().toLowerCase();
if (!OWNER) console.error('TEAM_INBOX is not set: summaries for the owner are sent right away');
const FROM = '"PunchClock Crew Support" <support@punchclock.ca>';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

// Constant-time compare, same as send-verification / send-contact.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
}

// Same dark-theme wrapper send-contact/send-verification use, so a support reply looks like
// every other PunchClock email instead of a bare unbranded message.
function wrapper(bodyHtml: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#0f1117;font-family:Arial,sans-serif;">
<div style="max-width:540px;margin:0 auto;padding:40px 20px;">
  <div style="text-align:center;margin-bottom:32px;">
    <span style="font-size:22px;font-weight:700;color:#4f8ef7;"><img src="https://www.punchclock.ca/icon-192.png" width="26" height="26" alt="" style="vertical-align:middle;border-radius:6px;margin-right:8px">PunchClock Crew</span>
  </div>
  <div style="background:#1a1d27;border:1px solid #2e3347;border-radius:16px;padding:36px 32px;">
    ${bodyHtml}
  </div>
  <div style="text-align:center;margin-top:28px;">
    <p style="color:#555e7a;font-size:12px;">PunchClock Crew Support &mdash; support@punchclock.ca</p>
  </div>
</div></body></html>`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), { status: 405, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }

  try {
    const body = await req.json();
    const { secret, to, subject, message, evening } = body as { secret?: string; to?: string; subject?: string; message?: string; evening?: boolean };

    if (!secret || typeof secret !== 'string') {
      console.warn('send-support-reply: request without a secret');
      return new Response(JSON.stringify({ error: 'Missing secret' }), { status: 401, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
    const secretRes = await fetch(`${SUPABASE_URL}/rest/v1/internal_secrets?key=eq.support_reply_secret&select=value`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    });
    const secretRows = secretRes.ok ? await secretRes.json() : [];
    const expected = secretRows?.[0]?.value;
    if (!expected || !timingSafeEqual(secret, expected)) {
      console.warn('send-support-reply: wrong secret refused'); // never log the value itself
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }

    if (!to || !subject || !message) {
      return new Response(JSON.stringify({ error: 'Missing to/subject/message' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return new Response(JSON.stringify({ error: 'Invalid recipient' }), { status: 400, headers: { ...CORS, 'Content-Type': 'application/json' } });
    }

    // A routine summary for the owner: kept for the 8 pm email (send-weekly-digest/daily.ts) instead of sent on its own.
    // Never for anybody else: a customer's reply always goes out now. If it cannot be stored, is too long for the
    // queue, or an older one is still there (the 8 pm email is not going out), it is sent right away as before.
    if (evening === true && to.toLowerCase() === OWNER && typeof subject === 'string' && typeof message === 'string'
        && subject.length <= 300 && message.length <= 10000) {
      const queue = (query: string, init: RequestInit = {}) => fetch(`${SUPABASE_URL}/rest/v1/owner_evening_notes${query}`, {
        ...init,
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      const old = await queue(`?select=id&limit=1&created_at=lt.${new Date(Date.now() - 26 * 3600000).toISOString()}`);
      const stuck = old?.ok ? (await old.json().catch(() => [1])).length > 0 : true;
      if (!stuck) {
        const id = crypto.randomUUID();
        const q = await queue('', { method: 'POST', body: JSON.stringify({ id, subject, message }) });
        if (q?.ok) return new Response(JSON.stringify({ ok: true, evening: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
        await queue(`?id=eq.${id}`, { method: 'DELETE' }); // stored after all, but the answer was lost: not told twice
      }
      console.error(`send-support-reply: evening note not kept (${stuck ? 'queue stuck or unreadable' : 'not stored'}), sent now instead`);
    }

    const messageHtml = esc(message).replace(/\n/g, '<br>');
    const html = wrapper(`<div style="color:#e2e8f0;font-size:15px;line-height:1.7">${messageHtml}</div>`);

    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject, html }),
    });
    if (!resendRes.ok) {
      const err = await resendRes.text();
      throw new Error(`Resend ${resendRes.status}: ${err}`);
    }

    return new Response(JSON.stringify({ ok: true }), { headers: { ...CORS, 'Content-Type': 'application/json' } });
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500, headers: { ...CORS, 'Content-Type': 'application/json' } });
  }
});
