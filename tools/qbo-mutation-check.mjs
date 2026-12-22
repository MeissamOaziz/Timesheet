// Do the QuickBooks tests really bite? This breaks one rule at a time in a COPY of supabase/functions/qbo/index.ts
// (the real file is never touched) and runs tools/qbo-test.mjs against the broken copy. Every broken rule must make
// the suite fail. "pattern not found" = the rule's code changed and its entry needs updating; "MISSED" = a rule
// has no test that notices when it is gone.
//   node tools/qbo-mutation-check.mjs
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const real = path.join(repo, 'supabase/functions/qbo/index.ts');
const M = [
  ['owner only', "if (a.parent_admin_id || a.role !== 'admin') return 'not_owner';", "if (false) return 'not_owner';"],
  ['pending invitations refused', "if (a.status !== 'active' ||", "if (false ||"],
  ['company must be the owner\'s', "&admin_id=eq.${ownerId}&select=id,name", "&select=id,name"],
  ['state bound to the owner', "&admin_id=eq.${owner.id}&used_at=is.null", "&used_at=is.null"],
  ['state single use', "&used_at=is.null&expires_at", "&expires_at"],
  ['state expiry', "&expires_at=gt.${encodeURIComponent(now)}&select=company_id", "&select=company_id"],
  ['encryption bound to company and field', "te.encode(companyId + '|' + field)", "te.encode('x')", true],
  ['one refresh at a time', "&or=(refresh_lock_until.is.null,refresh_lock_until.lt.${encodeURIComponent(now)})", ""],
  ['refused refresh wipes the keys', "{ status: 'reconnect', refresh_enc: null, access_enc: null,", "{ status: 'active', "],
  ['one send at a time', "&or=(send_lock_until.is.null,send_lock_until.lt.${encodeURIComponent(now)})", ""],
  ['stale preview refused', "if (p.fingerprint !== body.fingerprint) return no('changed', 409);", ""],
  ['preview needed before send', "return no('preview_first', 400);", "body.fingerprint = '0';"],
  ['pilot list (closed by default)', "return env('QBO_PILOT_ADMINS').split(',').map((x) => x.trim()).filter(Boolean).includes(ownerId);", "return true;"],
  ['plan gate', "return typeof rank === 'number' && rank >= QBO_MIN_RANK;", "return true;"],
  ['days with a missing punch are held', "else if (open.has(date)) status = 'held';", ""],
  ['unmatched employees are not sent', "if (!qid) status = 'unmapped';\n      else ", ""],
  ['only this company\'s employees count', "if (!nameOf.has(e.emp_id)) continue;", ""],
  ['mapping: employee must be this company\'s', "if (pairs.some((p) => !mine.has(p.emp_id))) return no('forbidden', 403);", ""],
  ['mapping: QuickBooks id must be in this QuickBooks company', "if (pairs.some((p) => p.qbo_employee_id && !live.has(p.qbo_employee_id))) return no('bad_mappings', 400);", ""],
  ['mapping: no duplicate QuickBooks id', "|| seenQ.has(q)))", "))"],
  ['mapping: one match per QuickBooks employee', "if (others.some((x: any) => seenQ.has(x.qbo_employee_id))) return no('already_matched', 409);", ""],
  ['retry reuses the request id', "timeactivity?requestid=${row.request_id}", "timeactivity?requestid=${await sha256hex(crypto.randomUUID())}"],
  ['update keeps the same entry', "{ Id: row.qbo_time_activity_id, SyncToken: cur.SyncToken, sparse: true, ...createBody(r.date, r.qbo_employee_id!, target) }", "createBody(r.date, r.qbo_employee_id!, target)"],
  ['update is sparse', "sparse: true, ...createBody(r.date", "...createBody(r.date"],
  ['removed days are deleted in QuickBooks', "if (cur && target === 0) {", "if (false) {"],
  ['disconnect revokes at Intuit', "if (refresh) revoked = await revokeToken(refresh);", ""],
  ['reconnect to another company revokes the previous grant', "if (old && old !== t.refresh) await revokeToken(old);", ""],
  ['same-company reconnect does not revoke', "if (previous?.refresh_enc && previous.realm_hash !== rh) {", "if (previous?.refresh_enc) {"],
  ['no reconnect while a send runs', "if (previous?.send_lock_until && new Date(previous.send_lock_until).getTime() > Date.now()) return no('busy', 409);", ""],
  ['calls refuse a switched QuickBooks company', "if (expectRh && conn.realm_hash !== expectRh) throw new QboError('reconnect', 409);", ""],
  ['unreadable entry is an outage, not a deletion', "if (!t || typeof t.SyncToken !== 'string') throw new QboError('qbo_unavailable');\n  return { SyncToken: t.SyncToken };", "return t && typeof t.SyncToken === 'string' ? { SyncToken: t.SyncToken } : null;"],
  ['realm hash uses its own key', "te.encode('pc-qbo-realm-v1:' + realmSecret())", "te.encode('pc-qbo-realm-v1:' + tokenSecret())"],
  ['second sign-in step required', "if (mfa !== 'enrolled' && mfa !== 'none') return 'denied';", ""],
  ['realm verified with the new key', "if (!realmOk) {", "if (false) {"],
  ['a lost answer is settled first', "if (row && isOutstanding(row)) {", "if (false) {"],
  ['a lost answer on a day with no hours is removed', "else if (isOutstanding(s)) status = minutes > 0 ? 'new' : 'remove';\n      ", ""],
  ['request id fits Intuit (50 max)', "(await sha256hex(s)).slice(0, 48)", "(await sha256hex(s))"],
  ['reads are paged', "if (rows.length < PAGE) break;", "break;"],
  ['send lock released only if ours', "&send_lock_until=eq.${encodeURIComponent(myLock)}", ""],
  ['unreadable refresh key marks reconnect', "if (!refresh) await markReconnect(companyId, claimed.admin_id);", "if (!refresh) throw new QboError('reconnect', 409);"],
  ['unreadable realm marks reconnect', "if (!realm || !QBO_ID_RE.test(realm)) await markReconnect(companyId, conn.admin_id);", "if (!realm || !QBO_ID_RE.test(realm)) throw new QboError('reconnect', 409);"],
  ['inactive employees listed', "dbAll(`employees?company_id=eq.${company.id}&select=id,name,active&order", "dbAll(`employees?company_id=eq.${company.id}&active=eq.true&select=id,name,active&order"],
  ['reads capped', "if (await overLimit(owner.id, 'qbo_read', READS_PER_OWNER_HOUR)) return no('too_many', 429);", ""],
  ['match saves capped', "if (action === 'map_set' && await overLimit(", "if (false && await overLimit("],
  ['send attempts capped', "if (action === 'send' && await overLimit(", "if (false && await overLimit("],
  ['disconnect deletes the keys', "must(await db('DELETE', `qbo_connections?company_id=eq.${company.id}`, undefined, 'return=minimal'));", ""],
  ['Intuit messages never reach the page', "throw new QboError('qbo_rejected' + (", "throw new QboError('qbo_rejected:' + JSON.stringify(j) + ("],
  ['sign-in starts capped', "if (await overLimit(owner.id, 'qbo_connect_try', STATES_PER_OWNER_HOUR)) return no('too_many', 429);", ""],
  ['sends capped', "if (n >= SENDS_PER_COMPANY_HOUR) return no('too_many', 429);", ""],
  ['no period in the future', "if (end > todayMontreal()) return 'period_in_future';", ""],
  ['period length capped', "if (days > MAX_PERIOD_DAYS) return 'period_too_long';", ""],
  ['preview hides internal ids', "return rows.map((r) => ({ emp_id: r.emp_id, name: r.name, date: r.date, minutes: r.minutes, actual_minutes: r.actual_minutes, edited: r.edited, sent_minutes: r.sent_minutes, status: r.status }));", "return rows;"],
  ['hour edits: employee must be this company\'s', "if (edits.some((x) => !mine.has(x.emp_id))) return no('forbidden', 403);", ""],
  ['hour edits: minutes capped at 24 h', "!(Number.isInteger(m) && m >= 0 && m <= 1440)", "!(Number.isInteger(m))"],
  ['hour edits: only days with punches', "if (actual === 0) return no('no_hours', 409);", ""],
  ['hour edits: punches changed means review', "else if (ed && ed.actual_minutes !== actual) status = 'review';", ""],
  ['hour edits: punched minutes from the server', "actual_minutes: actual, admin_id: owner.id", "actual_minutes: x.minutes, admin_id: owner.id"],
  ['hour edits: not during a send', "const sendRunning = (c: Conn) => !!c.send_lock_until && new Date(c.send_lock_until).getTime() > Date.now();", "const sendRunning = (c: Conn) => false;"],
  ['parallel send: a stop halts every worker', "if (stopped || Date.now() - startedAt > SEND_BUDGET_MS) return;", "if (Date.now() - startedAt > SEND_BUDGET_MS) return;"],
  ['state stored hashed', "state_hash: await sha256hex(state),", "state_hash: state,"],
  ['missing encryption key is not configured', "const key = await aesKey();   // outside the try", "const key = await aesKey().catch(() => null as any);   // outside the try"],
  ['body size capped', "if (text.length > 200000) return no('too_large', 413);", ""],
  ['QuickBooks ids validated', "if (q !== null && (typeof q !== 'string' || !QBO_ID_RE.test(q)", "if (q !== null && (typeof q !== 'string'"],
];
const src = fs.readFileSync(real, 'utf8').replace(/\r\n/g, '\n');
const dir = path.join(repo, 'supabase/functions/qbo');
const tmp = path.join(dir, '_mutant.ts');
let missed = 0, notFound = 0, caught = 0;
try {
  for (const [name, from, to, all] of M) {
    if (!src.includes(from)) { console.log(`  pattern not found: ${name}`); notFound++; continue; }
    fs.writeFileSync(tmp, all ? src.split(from).join(to) : src.replace(from, to));
    const test = fs.readFileSync(path.join(repo, 'tools/qbo-test.mjs'), 'utf8').replace("'../supabase/functions/qbo/index.ts'", "'../supabase/functions/qbo/_mutant.ts'");
    const tfile = path.join(repo, 'tools/_qbo-mutant-test.mjs');
    fs.writeFileSync(tfile, test);
    const r = spawnSync(process.execPath, [tfile], { encoding: 'utf8', timeout: 120000 });
    const failed = r.status !== 0;
    console.log(`  ${failed ? 'caught' : 'MISSED'}  ${name}`);
    failed ? caught++ : missed++;
  }
} finally {
  try { fs.unlinkSync(tmp); } catch {}
  try { fs.unlinkSync(path.join(repo, 'tools/_qbo-mutant-test.mjs')); } catch {}
}
console.log(`\n${caught} caught, ${missed} missed, ${notFound} pattern not found`);
process.exit(missed || notFound ? 1 : 0);
