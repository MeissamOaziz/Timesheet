// Do the admin sign-in tests really bite? This breaks one rule at a time in a COPY of the function (the real file is
// never touched) and runs tools/admin-auth-test.mjs against the broken copy. Every broken rule must make the suite
// fail. Run it after changing supabase/functions/admin-auth: "pattern not found" means a rule's code changed and its
// entry below needs updating; "MISSED" means a rule has no test that notices when it is gone.
//   node tools/admin-auth-mutation-check.mjs            (ONLY=<part of a name> runs a subset)
// Rules the DATABASE enforces (ticket limits, single use of a code, the mailbox gate, who is an owner) are replayed
// by the fake database of the test and were proven on the real one by the rolled-back run described in
// supabase/migrations/20261129_admin_identities_two_step.sql; they are not mutated here. Two guards are left out on
// purpose because another rule already stops the same request (the suite cannot see them go): "no recovery code on a
// set-up ticket" (the database refuses to finish an account that has no second step) and the ceremony tag on a
// stored passkey challenge (the signed answer names its ceremony, which is checked and mutated below).
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const repo = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-auth-mutation-'));
const file = path.join(repo, 'supabase/functions/admin-auth/index.ts');
const M = [
  // the door
  ['a page on another site is refused', "if (origin && !ALLOWED_ORIGINS.has(origin)) return reply(", "if (false) return reply("],
  ['an oversized body is refused', "if (raw.length > MAX_BODY) return reply({ ok: false, error: 'too_large' }, 413, origin);", ""],
  // Google / Apple proofs
  ['the proof must be signed by the provider', "  if (!good) return null;\n  const c = jsonOf(b64uDec(parts[1]));", "  const c = jsonOf(b64uDec(parts[1]));"],
  ['the proof must be made for us (audience)', "if (typeof c.aud !== 'string' || c.aud.length === 0 || !cfg.audiences.includes(c.aud)) return 'audience';", ""],
  ['the proof must be requested by us (azp)', "if (c.azp !== undefined && (typeof c.azp !== 'string' || !cfg.audiences.includes(c.azp))) return 'audience';", ""],
  ['the proof must come from the provider (issuer)', "if (typeof c.iss !== 'string' || !cfg.issuers.includes(c.iss)) return 'issuer';", ""],
  ['the proof must carry an expiry in the future', "if (typeof c.exp !== 'number' || !Number.isFinite(c.exp) || c.exp <= t) return 'expired';", ""],
  ['the proof must be fresh', " || c.iat < t - PROOF_MAX_AGE_S", ""],
  ['the proof must not come from the future', "c.iat > t + PROOF_FUTURE_S || ", ""],
  ['the nonce must match', "if (why === null && (typeof c.nonce !== 'string' || !safeEq(c.nonce, await sha256hex(rawNonce)))) {", "if (false) {"],
  ['the subject must be a plain id', "if (typeof c.sub !== 'string' || !SUBJECT_RE.test(c.sub)) return 'subject';", ""],
  ['a proof works once', "  if (!used.ok) {\n    if (used.status === 409)", "  if (false) {\n    if (used.status === 409)"],
  // two guards each stop a used proof from coming back with its signature spelled differently; both go together
  ['a proof works once, however its signature is spelled', [
    ["if (!sig || b64u(sig) !== parts[2]) return null;", "if (!sig) return null;"],
    ["proof_hash: await sha256hex(token.slice(0, token.lastIndexOf('.')))", "proof_hash: await sha256hex(token)"]]],
  ['provider keys that could not be refreshed for a day are dropped', "if (c.keys.size > 0 && now() - c.fetchedAt > JWKS_MAX_STALE_MS) c.keys = new Map();", ""],
  ['unknown key ids do not hammer the provider', "if (now() - c.triedAt < JWKS_RETRY_MS) return c.keys.get(kid) ?? 'unknown';", ""],
  ['no ids configured: the provider is off', "if (PROVIDERS[p].audiences.length === 0) fail(503, 'not_configured');", ""],
  // linking and sign-up
  ['link only when Google vouches (Gmail or own Workspace domain)', "const vouched = verified && (domain === 'gmail.com' || (typeof c.hd === 'string' && c.hd.toLowerCase() === domain));", "const vouched = verified;"],
  ['link only a verified address (Google)', "const vouched = verified && (domain === 'gmail.com'", "const vouched = (domain === 'gmail.com'"],
  ['link only a verified address (Apple)', "return { email, link: verified && !relay, create: verified };", "return { email, link: !relay, create: true };"],
  ['an existing account is opened only when the provider vouches', "if (!trust.link || existing.length !== 1 || existing[0].role === 'super_admin') fail(409, 'link_from_settings');", "if (existing.length !== 1 || existing[0].role === 'super_admin') fail(409, 'link_from_settings');"],
  ['the super admin is never linked by address', " || existing[0].role === 'super_admin') fail(409, 'link_from_settings');", ") fail(409, 'link_from_settings');"],
  ['an invited address is linked only after the invitation was accepted', "if (!a.invite_used_at) fail(409, 'link_from_settings');", ""],
  ['an admin under the super admin is never linked by address', "if (!parent || parent.role === 'super_admin') fail(409, 'link_from_settings');", ""],
  ['the address is checked as plain ASCII before lower-casing', " && /^[\\x21-\\x7e]+$/.test(c.email) ? c.email : '';", " ? c.email : '';"],
  ['a pending or suspended account is not linked', "if (!active) fail(403, 'account_not_ready');", ""],
  ['no sign-up offer without a vouched address', "if (!trust.create) fail(403, 'provider_email_unverified');", ""],
  ['an address is matched exactly ("_" is not a wildcard)', [
    ["q(email.replace(/_/g, '\\\\_'))", "q(email)"],
    ["return found.filter((a) => typeof a.email === 'string' && a.email.toLowerCase() === email);", "return found;"]]],
  ['a sign-up offer must be ours and unaltered', "  if (!safeEq(sig, want)) return null;", ""],
  ['a sign-up offer expires', "|| typeof payload.exp !== 'number' || payload.exp <= nowS()) return null;", ") return null;"],
  ['one offer, one account', [
    ["if (await findIdentity(provider, offer.s)) fail(409, 'already_exists');", ""],
    ["  if (!linked) {\n    await db('DELETE', `admins?id=eq.${q(adminId)}`", "  if (false) {\n    await db('DELETE', `admins?id=eq.${q(adminId)}`"]]],
  ['a taken address is not registered twice', "if ((await adminsByEmail(offer.e)).length > 0) fail(409, 'already_exists');", ""],
  ['the company name is checked', "const company = plainText(b.company_name, 120) ?? bad();", "const company = String(b.company_name);"],
  // second step at sign-in
  ['a malformed code is not a guess', "const code = method === 'totp' ? (str(b.code, 6, /^[0-9]{6}$/) ?? bad())", "const code = method === 'totp' ? String(b.code)"],
  ['a locked account is refused', "if (att.locked === true) { await lockNotice(adminId); fail(429, 'locked'); }", ""],
  // two guards each keep the lock mail to one a day (the early return, and "only the first marker sends"); both go together
  ['the lock mail goes out once a day', [
    ["if (!seen.ok || !Array.isArray(seen.data) || seen.data.length > 0) return;      // already told today", ""],
    ["first.data[0] && first.data[0].id === mine.data[0]?.id) await notify(adminId, 'locked', '', true);", "first.data[0]) await notify(adminId, 'locked', '', true);"]]],
  ['codes are accepted one step either side only', "const TOTP_WINDOW = 1;", "const TOTP_WINDOW = 3;"],
  ['a stored secret is bound to its admin', [
    ["additionalData: enc.encode(adminId) as any }, await aesKey(TOTP_CURRENT, 'encrypt')", "additionalData: enc.encode('x') as any }, await aesKey(TOTP_CURRENT, 'encrypt')"],
    ["additionalData: enc.encode(adminId) as any }, await aesKey(Number(m[1]), 'decrypt')", "additionalData: enc.encode('x') as any }, await aesKey(Number(m[1]), 'decrypt')"]]],
  ['no encryption key: no set-up', "  if (!totpReady()) fail(503, 'not_configured');\n  const secret = random(20);", "  const secret = random(20);"],
  ['an encryption key must be 32 bytes', "if (bytes && bytes.length === 32) TOTP_KEYS.set(v, bytes);", "if (bytes) TOTP_KEYS.set(v, bytes);"],
  // set-up tickets
  ['a set-up ticket needs the mailbox code first', "if (t.purpose !== 'enroll' || t.may_enroll !== true) return refuse();", "if (t.purpose !== 'enroll') return refuse();"],
  ['a set-up ticket cannot start set-up on a protected account', "  if (t.purpose !== 'enroll' || t.may_enroll !== true) return refuse();\n  if ((await mfaState(t.admin_id)) === 'enrolled') return refuse();", "  if (t.purpose !== 'enroll' || t.may_enroll !== true) return refuse();"],
  // three guards each stop a set-up ticket from replacing a confirmed authenticator; any one is enough, so all go together
  ['a set-up ticket cannot replace a confirmed authenticator', [
    ["      if ((await mfaState(adminId)) === 'enrolled') return refuse();\n      if (!row || !row.pending_secret_enc || row.confirmed_at) return refuse();", "      if (!row || !row.pending_secret_enc) return refuse();"],
    ["admin_totp?admin_id=eq.${q(adminId)}&confirmed_at=is.null&pending_secret_enc=eq.", "admin_totp?admin_id=eq.${q(adminId)}&pending_secret_enc=eq."]]],
  // passkeys
  ['passkey: our challenge', " && typeof c.challenge === 'string' && safeEq(c.challenge, challenge)", ""],
  ['passkey: our website', "&& typeof c.origin === 'string' && WEBAUTHN_ORIGINS.has(c.origin)", ""],
  ['passkey: the right ceremony', "return !!c && c.type === type && ", "return !!c && "],
  ['passkey registration: our site id', "    if (!sameBytes(ad.rpIdHash, await rpIdHash())) return null;", ""],
  ['passkey registration: user verified', "    if (!(ad.flags & FLAG_UP) || !(ad.flags & FLAG_UV)) return null;          // present, and verified by PIN, face or fingerprint", ""],
  ['passkey sign-in: our site id', "if (!ad || !sameBytes(ad.rpIdHash, await rpIdHash())) return null;", "if (!ad) return null;"],
  ['passkey sign-in: user verified', "    if (!(ad.flags & FLAG_UP) || !(ad.flags & FLAG_UV)) return null;          // and again at every sign-in", ""],
  ['passkey sign-in: the signature', "good = !!raw && await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw as any, signed as any);", "good = true;"],
  ['passkey sign-in: the counter moves forward', "if ((ad.count > 0 || before > 0) && ad.count <= before) {", "if (false) {"],
  ['each passkey challenge is judged once', "    await db('PATCH', `auth_tickets?token_hash=eq.${await sha256hex(ticket)}`, { challenge: null }, 'return=minimal');", ""],
  // signed-in callers
  ['an expired session is refused', " || !(Date.parse(s.expires_at) > now())) fail(401, 'no_session');", ") fail(401, 'no_session');"],
  ['a suspended, pending or expired admin is refused', "if (!a || a.verified !== true || (a.status ?? 'active') !== 'active' || (a.expires_at != null && !(Date.parse(a.expires_at) > now()))) fail(401, 'no_session');", "if (!a) fail(401, 'no_session');"],
  ['a fresh proof is needed', "|| typeof p.m !== 'string') fail(401, 'stepup_required');", "|| typeof p.m !== 'string') { /* let through */ }"],
  ['a fresh proof belongs to one session', " || typeof p.s !== 'string' || !safeEq(p.s, (await sha256hex(c.token)).slice(0, 32))", ""],
  ['with a second step on the account, only it is a fresh proof', "if (state === 'enrolled' && !SECOND_STEPS.includes(p!.m)) fail(401, 'stepup_required');", ""],
  ['fresh-proof guesses are limited', "if (recent > SECOND_STEP_PER_15_MIN || day.length > SECOND_STEP_PER_DAY) {", "if (false) {"],
  ['an authenticator code gives one fresh proof', "    if (!used || used.length !== 1) return await wrong();          // this code was already used", ""],
  ['a recovery code gives one fresh proof', "    const used = await write('PATCH', `admin_recovery_codes?admin_id=eq.${q(c.id)}&code_hash=eq.${await sha256hex(code)}&used_at=is.null`, { used_at: isoAt(now()) });\n    if (!used || used.length !== 1) return await wrong();",
    "    const used = await write('PATCH', `admin_recovery_codes?admin_id=eq.${q(c.id)}&code_hash=eq.${await sha256hex(code)}`, { used_at: isoAt(now()) });\n    if (!used || used.length !== 1) return await wrong();"],
  ['a wrong password gives no fresh proof', "if (!Array.isArray(r.data) || r.data.length !== 1 || r.data[0]?.id !== c.id) return await wrong();", ""],
  ['a locked password door is reported as locked', "if (r.status === 400 && /too_many_attempts/.test(JSON.stringify(r.data ?? ''))) fail(429, 'locked');", ""],
  ['somebody else\'s Google account is not a fresh proof', "if (!mine || mine.admin_id !== c.id) return await wrong();", "if (!mine) return await wrong();"],
  ['a set-up ticket belongs to one admin', "&admin_id=eq.${q(c.id)}&purpose=eq.setup&used_at=is.null", "&purpose=eq.setup&used_at=is.null"],
  ['a set-up ticket works once', "&purpose=eq.setup&used_at=is.null&expires_at=gt.", "&purpose=eq.setup&expires_at=gt."],
  ['a second step by choice needs Starter', "if (typeof rank !== 'number' || rank < 1) fail(403, 'plan');", ""],
  ['a protected account keeps the right to add or replace after a downgrade', "  if (state === 'none') {\n    const rank = await rpc('admin_plan_rank'", "  if (true) {\n    const rank = await rpc('admin_plan_rank'"],
  ['the session that did the set-up is kept', "const keep = keepToken ? `&token=neq.${await sha256hex(keepToken)}` : '';", "const keep = '';"],
  ['a secret that cannot be opened is "unavailable", not a session', "(await decryptSecret(adminId, stored)) ?? fail(503, 'not_configured');", "(await decryptSecret(adminId, stored)) ?? new Uint8Array(20);"],
  ['a wrong confirmation code does not switch it on', "if (step === null) fail(401, 'wrong_code');", ""],
  ['the last second step stays while required', "if (row.confirmed_at && (await requiredFor(c)) && (await passkeysOf(c.id)).length === 0) fail(409, 'required');", ""],
  ['"on" must be true or false', "if (typeof b.on !== 'boolean') bad();", ""],
  ['the owner resets only their own admins', "admins?id=eq.${q(target)}&parent_admin_id=eq.${q(c.id)}&select=id&limit=1", "admins?id=eq.${q(target)}&select=id&limit=1"],
  // AI apps: dropped when "require" goes on and when an admin is reset
  ['"require" on disconnects the AI apps of admins without a second step', "      dropped = await revokeAiGrants(without);", "      dropped = 0;"],
  ['"require" never disconnects an admin who already has a second step', "(await mfaState(m.id)) !== 'enrolled') without.push(m.id);", "true) without.push(m.id);"],
  ['"require" disconnects only this owner\'s admins', "admins?parent_admin_id=eq.${q(c.id)}&select=id&limit=200`);\n      const without", "admins?select=id&limit=200`);\n      const without"],
  ['a reset disconnects that admin\'s AI apps first', "  const aiDropped = await revokeAiGrants([t.id]);", "  const aiDropped = 0;"],
  ['AI connections already revoked keep their reason', "mcp_grants?admin_id=in.(${list.join(',')})&revoked_at=is.null`", "mcp_grants?admin_id=in.(${list.join(',')})`"],
  ['an AI connection is cut together with its tokens', "if (grantIds.length > 0 && !(await db('DELETE', `mcp_tokens?grant_id=in.(${grantIds.join(',')})`, undefined, 'return=minimal')).ok) down();", ""],
  ['a waiting AI sign-in code is deleted too', "if (!(await db('DELETE', `mcp_auth_codes?admin_id=in.(${list.join(',')})`, undefined, 'return=minimal')).ok) down();", ""],
  // AI apps and sessions: a FIRST second step cuts that admin's other sessions and own connections (never a later one), once before it is switched on (a failure is 503 and nothing is half done) and once after (what appeared meanwhile)
  ['a first second step ends the other sessions', "  await endOtherSessions(adminId, keepToken);\n  return await dropOwnAiApps(adminId);", "  return await dropOwnAiApps(adminId);"],
  ['a session that could not be ended is an error, never "ended"', "  if (!gone.ok) down();                       // a session that could not be ended must never be reported as ended\n", ""],
  ['a first authenticator (My Profile): the cut comes BEFORE it is switched on', "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;\n  const on = await write('PATCH', `admin_totp", "let aiDropped = 0;\n  const on = await write('PATCH', `admin_totp"],
  ['a first passkey (My Profile): the cut comes BEFORE it is saved', "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;     // first second step: see aTotpSetupConfirm", "let aiDropped = 0;"],
  ['the repeat cut never blocks the set-up (tried twice, then logged)', "    try { return await cutForFirstStep(adminId, keepToken); } catch { /* once more */ }", "    return await cutForFirstStep(adminId, keepToken);"],
  ['a first authenticator (My Profile): the cut is repeated AFTER it is switched on', "  if (before !== 'enrolled') aiDropped += await repeatCut(c.id, c.token);\n  await audit(c.id, 'second_step_added', { method: 'totp', by: 'settings' });", "  await audit(c.id, 'second_step_added', { method: 'totp', by: 'settings' });"],
  ['a first passkey (My Profile): the cut is repeated AFTER it is saved', "  if (before !== 'enrolled') aiDropped += await repeatCut(c.id, c.token);\n  await audit(c.id, 'second_step_added', { method: 'passkey', by: 'settings' });", "  await audit(c.id, 'second_step_added', { method: 'passkey', by: 'settings' });"],
  ['a first authenticator at sign-in: the cut comes BEFORE it is switched on', "      ai = await cutForFirstStep(adminId, null);      // before the switch-on: if this fails (503) nothing is half done\n", ""],
  ['a first passkey at sign-in: the cut comes BEFORE it is saved', "      ai = await cutForFirstStep(adminId, null);      // before the passkey is saved, as above\n", ""],
  ['a set-up at sign-in: the cut is repeated AFTER the second step is on', "  if (enrol) ai += await repeatCut(adminId, null);", ""],
  ['a first authenticator (My Profile) cuts the admin\'s own connections, not the owner\'s', "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;\n  const on = await write('PATCH', `admin_totp", "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.ownerId, c.token) : 0;\n  const on = await write('PATCH', `admin_totp"],
  ['a first passkey (My Profile) cuts the admin\'s own connections, not the owner\'s', "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;     // first second step: see aTotpSetupConfirm", "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.ownerId, c.token) : 0;     // first second step: see aTotpSetupConfirm"],
  ['replacing the authenticator of a protected admin never cuts', "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;\n  const on = await write('PATCH', `admin_totp", "let aiDropped = await cutForFirstStep(c.id, c.token);\n  const on = await write('PATCH', `admin_totp"],
  ['adding a passkey later never cuts', "let aiDropped = before !== 'enrolled' ? await cutForFirstStep(c.id, c.token) : 0;     // first second step: see aTotpSetupConfirm", "let aiDropped = await cutForFirstStep(c.id, c.token);     // first second step: see aTotpSetupConfirm"],
  // (not mutated: "if (!done) down();" in revokeAiGrants only matters for a 4xx answer from the table; a 5xx or a dead connection already ends in 503 inside write(), which the outage tests prove)
  ['the cut is on record BEFORE the deletes (a half-failed cut is not lost)', [
    ["  if (grantIds.length > 0 && onCut) await onCut(grantIds.length);      // on record before the deletes, so a half-failed cut is not lost\n", ""],
    ["  return grantIds.length;\n}\n// A FIRST second step cuts", "  if (grantIds.length > 0 && onCut) await onCut(grantIds.length);\n  return grantIds.length;\n}\n// A FIRST second step cuts"]]],
  ['waiting sign-in codes go BEFORE the tokens (a code left behind could be traded for a new connection)', [
    ["  if (!(await db('DELETE', `mcp_auth_codes?admin_id=in.(${list.join(',')})`, undefined, 'return=minimal')).ok) down();\n", ""],
    ["  if (grantIds.length > 0 && !(await db('DELETE', `mcp_tokens?grant_id=in.(${grantIds.join(',')})`, undefined, 'return=minimal')).ok) down();\n", "  if (grantIds.length > 0 && !(await db('DELETE', `mcp_tokens?grant_id=in.(${grantIds.join(',')})`, undefined, 'return=minimal')).ok) down();\n  if (!(await db('DELETE', `mcp_auth_codes?admin_id=in.(${list.join(',')})`, undefined, 'return=minimal')).ok) down();\n"]]],
  ['a first second step is logged as AI apps disconnected', "  return await revokeAiGrants([adminId], (n) => audit(adminId, 'ai_apps_revoked', { count: n, why: 'first_second_step' }));", "  return await revokeAiGrants([adminId]);"],
  ['the answer of a first authenticator says how many AI apps were cut', "stepup: await freshProof(c, 'totp'), ai_disconnected: aiDropped };", "stepup: await freshProof(c, 'totp') };"],
  ['the answer of a first passkey says how many AI apps were cut', "stepup: await freshProof(c, 'passkey'), ai_disconnected: aiDropped };", "stepup: await freshProof(c, 'passkey') };"],
  ['the answer of a set-up at sign-in says how many AI apps were cut', "    out.ai_disconnected = ai;\n", ""],
  ['the "set up" notice says the AI apps were disconnected', "${fill(n.en[1], whatEn)}</p>${aiEn}\n", "${fill(n.en[1], whatEn)}</p>\n"],
  ['the French notice says it too', "${fill(n.fr[1], whatFr)}</p>${aiFr}\n", "${fill(n.fr[1], whatFr)}</p>\n"],
  ['a reset target must be a plain id',"const target = str(b.admin_id, 36, UUID_RE) ?? bad();", "const target = String(b.admin_id);"],
  ['a reset ends the admin\'s sessions', "for (const table of ['admin_sessions', 'auth_tickets']) {", "for (const table of ['auth_tickets']) {"],
  ['linking needs a fresh proof', "  const c = await callerOf(b);\n  await needFresh(c, b);\n  const proof = await takeProof(b);", "  const c = await callerOf(b);\n  const proof = await takeProof(b);"],
  ['unlinking needs a fresh proof', "  await needFresh(c, b);\n  const gone = await write('DELETE', `admin_identities", "  const gone = await write('DELETE', `admin_identities"],
  ['new recovery codes need a fresh proof', "  const state = await needFresh(c, b);\n  if (state !== 'enrolled') fail(409, 'not_enrolled');", "  const state = await mfaState(c.id);\n  if (state !== 'enrolled') fail(409, 'not_enrolled');"],
  // mail and secrets
  ['a name is escaped in mail', "<p style=\"${P}\">Hi ${esc(name)}, someone signed in", "<p style=\"${P}\">Hi ${name}, someone signed in"],
  ['a failed mail is reported', "if (!(await sendMail(r.email, m.subject, m.html))) fail(503, 'mail_failed');", "await sendMail(r.email, m.subject, m.html);"],
  ['recovery codes are stored as hashes', "code_hash: await sha256hex(c.replace(/-/g, '')) })));", "code_hash: (c.replace(/-/g, '') + '0'.repeat(64)).slice(0, 64) })));"],
  ['a database failure is "unavailable", never "signed out" or "allowed"', "async function rows(path: string): Promise<J[]> {\n  const r = await db('GET', path);\n  if (!r.ok || !Array.isArray(r.data)) down();", "async function rows(path: string): Promise<J[]> {\n  const r = await db('GET', path);\n  if (!r.ok || !Array.isArray(r.data)) return [];"],
];
let caught = 0, ran = 0; const missed = [];
for (const [name, from, to] of M) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) continue;
  ran++;
  let src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const pairs = Array.isArray(from) ? from : [[from, to]];
  if (!pairs.every(([f]) => src.includes(f))) { console.log('  ??      pattern not found: ' + name); missed.push(name + ' (pattern not found)'); continue; }
  for (const [f, t] of pairs) src = src.replace(f, () => t);
  const out = path.join(dir, 'admin-auth.ts');
  fs.writeFileSync(out, src);
  const r = spawnSync(process.execPath, [path.join(repo, 'tools/admin-auth-test.mjs')], { env: { ...process.env, ADMIN_AUTH_SRC: out, QUIET: '1' }, encoding: 'utf8', timeout: 120000 });
  const fails = (r.stdout.match(/^  FAIL .*$/gm) || []);
  if (r.status !== 0) { caught++; console.log(`  caught  ${name}  (${fails.length || 'crash'}: ${(fails[0] || (r.stderr || '').split('\n').find((l) => l.trim()) || '').trim().slice(0, 90)})`); }
  else { missed.push(name); console.log('  MISSED  ' + name); }
}
console.log(`\n${caught} of ${ran} broken rules were caught` + (missed.length ? `\nNOT caught: ${missed.join('; ')}` : ''));
process.exit(missed.length ? 1 : 0);
