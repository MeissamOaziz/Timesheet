// send-period-summary delivery reliability, offline (audit 2026-12-19, WP4). The real function, a stubbed database
// and a stubbed Resend (sps-harness.mjs); a settable clock. Each case starts from an empty database.
//   A1  a failed email is retried by a later hourly run and sent once; the company marker moves only then
//   A2  a report missed at its hour (outage) is still sent within 72 h; not after 72 h; nothing due before the release
//       time or at/before the marker; report hour 2 on the spring-forward day is still sent
//   A4  two overlapping runs send each email once
//   A5  any failure answers success: false
//   A6  429 then 200 = one email; 422 = no retry, given up at once; 4 failed runs = given up; a payroll report given up
//       is reported to the team inbox (no address, no name in it)
//   D2  "Send a test": the last closed period in the company's zone for weekly, monthly and biweekly; one recipient
//       only; [TEST] in the subject and a banner; nothing recorded, marker untouched; another company's recipient refused
// Usage: node tools/report-delivery-test.mjs   (SPS_FILE=<path> runs it against another copy of the function)
import { loadSps, id } from './sps-harness.mjs';

let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const origLog = console.log;
const H_MS = 3600000;
const TEAM = 'team-inbox@example.test';

// One company, one payroll recipient, one employee with a 8 h shift in the period, at a fixed clock.
async function setup({ now, co = {}, env = {}, recips = 1 } = {}) {
  const h = await loadSps({ env: { REPORT_CATCHUP_NOT_BEFORE: '2026-01-01T00:00:00Z', TEAM_INBOX: TEAM, ...env } });
  h.ctl.now = now;
  const C = { id: id(1), name: 'Co One', digest_timezone: 'America/Toronto', payroll_frequency: 'weekly', week_start: 'monday', payroll_anchor_date: null,
    payroll_report_hour: 8, payroll_report_delay_days: 0, payroll_report_last_sent_end: null, punch_rounding: 0, ot_daily_hours: 8, ot_weekly_hours: 40,
    track_overtime: false, track_lunch_breaks: false, lunch_break_paid_minutes: 0, forgot_out_hours: 14, ...co };
  h.db.companies.push(C);
  h.db.sites.push({ id: id(100), name: 'Main', company_id: C.id });
  h.db.employees.push({ id: id(11), company_id: C.id, site_id: id(100), name: 'Al', emp_code: '', active: true, send_report: true, email: 'al@example.test', fixed_paid_minutes: null, fixed_paid_from: null });
  for (let i = 0; i < recips; i++) h.db.report_recipients.push({ id: id(500 + i), company_id: C.id, email: `payroll${i}@example.test`, site_id: null, label: null, active: true });
  h.C = C;
  h.toPayroll = (i = 0) => h.mails.filter((m) => m.to[0] === `payroll${i}@example.test`);
  h.toEmp = () => h.mails.filter((m) => m.to[0] === 'al@example.test');
  h.rows = (kind) => h.db.report_deliveries.filter((r) => !kind || r.kind === kind);
  return h;
}
const T = (iso) => Date.parse(iso);
// Mon 2026-12-28 08:00 Toronto = 13:00 UTC. Weekly, Monday start: the week 12-21..12-27 is due then.
const DUE = T('2026-12-28T13:00:00Z');

console.log('\n── A1: a failed send is retried next hour, sent once, marker only then');
{
  const h = await setup({ now: DUE + 5 * 60000 });
  h.ctl.resend = (to) => (to === 'payroll0@example.test' ? 500 : 200);
  const r1 = await h.run();
  ok('run 1: the employee gets theirs, the payroll recipient does not (500 x3)', h.toEmp().length === 1 && h.toPayroll().length === 0 && h.attempts.filter((a) => a.to === 'payroll0@example.test').length === 3,
    JSON.stringify(h.attempts.map((a) => a.status)));
  ok('run 1: waited 1 s then 3 s between tries', JSON.stringify(h.waits) === '[1000,3000]', JSON.stringify(h.waits));
  ok('run 1: answers success: false (A5)', r1.status === 200 && r1.body.success === false, JSON.stringify(r1.body).slice(0, 200));
  const pr = h.rows('payroll')[0] || {};
  ok('run 1: the payroll row is failed, attempt 1, code only', pr.status === 'failed' && pr.attempts === 1 && pr.last_error === 'resend_500', JSON.stringify(pr));
  ok('run 1: marker not moved (someone is still waiting)', h.C.payroll_report_last_sent_end === null);
  h.ctl.resend = null; h.ctl.now = DUE + 65 * 60000;
  const r2 = await h.run();
  ok('run 2 (an hour later): the payroll email goes, once; the employee is not mailed again', h.toPayroll().length === 1 && h.toEmp().length === 1, `${h.toPayroll().length} ${h.toEmp().length}`);
  ok('run 2: row sent, attempt 2, Resend id kept', h.rows('payroll')[0]?.status === 'sent' && h.rows('payroll')[0]?.attempts === 2 && /^msg_/.test(h.rows('payroll')[0]?.provider_id || ''));
  ok('run 2: marker = period end, success: true', h.C.payroll_report_last_sent_end === '2026-12-27' && r2.body.success === true, h.C.payroll_report_last_sent_end);
  ok('the same idempotency key on both tries, one per person and period', new Set(h.attempts.filter((a) => a.to === 'payroll0@example.test').map((a) => a.key)).size === 1
    && /^pps\/.+\/payroll\/.+\/2026-12-27$/.test(h.attempts.find((a) => a.to === 'payroll0@example.test')?.key || ''));
  ok('run 3: nothing more', (await h.run(), h.mails.length === 2));
}

console.log('\n── A4: two overlapping runs send each email once');
{
  const h = await setup({ now: DUE + 60000, recips: 2 });
  await Promise.all([h.run(), h.run()]);
  ok('one email per person', h.toPayroll(0).length === 1 && h.toPayroll(1).length === 1 && h.toEmp().length === 1, `${h.toPayroll(0).length} ${h.toPayroll(1).length} ${h.toEmp().length}`);
  ok('one delivery row per person, all sent', h.rows().length === 3 && h.rows().every((r) => r.status === 'sent'), JSON.stringify(h.rows().map((r) => r.status)));
}

console.log('\n── A2: catch-up window');
{
  const h = await setup({ now: DUE + 5 * H_MS });
  await h.run();
  ok('down at 08:00, first run at 13:00: the report still goes', h.toPayroll().length === 1 && h.toEmp().length === 1);
}
{
  const h = await setup({ now: DUE + 71 * H_MS });
  await h.run();
  ok('71 h late: still sent', h.toPayroll().length === 1);
}
{
  const h = await setup({ now: DUE + 73 * H_MS });
  await h.run();
  ok('73 h late: nothing (out of the window)', h.mails.length === 0 && h.C.payroll_report_last_sent_end === null);
}
{
  const h = await setup({ now: DUE - 30 * 60000 });
  await h.run();
  ok('30 min before the send time: nothing yet', h.mails.length === 0);
}
{
  const h = await setup({ now: DUE + 2 * H_MS, env: { REPORT_CATCHUP_NOT_BEFORE: '2026-12-28T14:00:00Z' } });
  await h.run();
  ok('send time before the release time: never sent (no old report goes out)', h.mails.length === 0);
}
{
  const h = await setup({ now: DUE + 2 * H_MS, co: { payroll_report_last_sent_end: '2026-12-27' } });
  await h.run();
  ok('period already at the marker: nothing', h.mails.length === 0);
}
{
  // Sun 2027-03-14, clocks jump 02:00 -> 03:00 in Toronto. Weekly, Sunday start, report hour 2: the week 03-07..03-13.
  const h = await setup({ now: T('2027-03-14T07:10:00Z'), co: { week_start: 'sunday', payroll_report_hour: 2 } });
  await h.run();
  const m = h.toPayroll()[0];
  ok('report hour 2 on the spring-forward day: sent, for 2027-03-07 to 2027-03-13', !!m && /2027-03-07 to 2027-03-13/.test(m.subject), m?.subject || 'none');
}
{
  // Delay 3 days: the week 12-21..12-27 is due Thu 12-31 08:00 Toronto.
  const h = await setup({ now: T('2026-12-31T15:00:00Z'), co: { payroll_report_delay_days: 3 } });
  await h.run();
  ok('with a 3-day delay: sent on the delayed day, after its hour', h.toPayroll().length === 1 && /2026-12-21 to 2026-12-27/.test(h.toPayroll()[0].subject));
}

console.log('\n── A6: retries, refused address, giving up, team alert');
{
  const h = await setup({ now: DUE + 60000 });
  h.ctl.resend = (to, p, key, n) => (to === 'payroll0@example.test' && n === 0 ? 429 : 200);
  const r = await h.run();
  ok('429 then 200: one email, sent in the same run, success: true', h.toPayroll().length === 1 && h.rows('payroll')[0]?.status === 'sent' && r.body.success === true);
}
{
  const h = await setup({ now: DUE + 60000 });
  h.ctl.resend = (to) => (to === 'payroll0@example.test' ? 422 : 200);
  const r = await h.run();
  const pr = h.rows('payroll')[0] || {};
  ok('422: exactly one try, no wait', h.attempts.filter((a) => a.to === 'payroll0@example.test').length === 1 && h.waits.length === 0);
  ok('422: given up at once, code resend_422', pr.status === 'gave_up' && pr.last_error === 'resend_422', JSON.stringify(pr));
  ok('422: the period is settled (marker moves), success: false', h.C.payroll_report_last_sent_end === '2026-12-27' && r.body.success === false);
  const alert = h.mails.filter((m) => m.to[0] === TEAM);
  ok('422: one note to the team inbox', alert.length === 1, String(alert.length));
  ok('team note: company id and period, no address and no company name', alert[0] && alert[0].html.includes(h.C.id) && alert[0].html.includes('2026-12-21')
    && !/payroll0@|al@|Co One/.test(alert[0].html + alert[0].subject), alert[0]?.html.slice(0, 200));
  await h.run();
  ok('next run: nothing more, no second team note', h.mails.filter((m) => m.to[0] === TEAM).length === 1 && h.attempts.filter((a) => a.to === 'payroll0@example.test').length === 1);
}
{
  const h = await setup({ now: DUE + 60000 });
  h.ctl.resend = (to) => (to === 'payroll0@example.test' ? 503 : 200);
  // Hourly runs for 3 days: tries at +0, +1 h, then 3 h, 8 h, 12 h and 20 h after each failure (about 44 h in all).
  const tried = [];
  for (let i = 0; i <= 72; i++) {
    h.ctl.now = DUE + 60000 + i * H_MS;
    const before = h.attempts.length;
    await h.run();
    if (h.attempts.slice(before).some((a) => a.to === 'payroll0@example.test')) tried.push(i);
  }
  const pr = h.rows('payroll')[0] || {};
  ok('503 every time: 6 tries spread over about 44 h (3 calls each), then given up', pr.status === 'gave_up' && pr.attempts === 6
    && JSON.stringify(tried) === '[0,1,4,12,24,44]' && h.attempts.filter((a) => a.to === 'payroll0@example.test').length === 18, `${JSON.stringify(tried)} ${JSON.stringify(pr)}`);
  ok('given up: one team note, marker moved', h.mails.filter((m) => m.to[0] === TEAM).length === 1 && h.C.payroll_report_last_sent_end === '2026-12-27');
}
{
  const h = await setup({ now: DUE + 60000 });
  h.ctl.resend = (to) => (to === 'al@example.test' ? 422 : 200);
  await h.run();
  ok('an employee address refused: given up, but no team note (payroll only)', h.rows('employee')[0]?.status === 'gave_up' && !h.mails.some((m) => m.to[0] === TEAM));
}
{
  const h = await setup({ now: DUE + 60000 });
  h.ctl.resend = () => 'throw';
  await h.run();
  ok('network down: failed, code network, retried later', h.rows().every((r) => r.status === 'failed' && r.last_error === 'network'), JSON.stringify(h.rows().map((r) => r.last_error)));
}
{
  const h = await setup({ now: DUE + 60000 });
  // A run that died 20 min ago after claiming; and one claimed 1 min ago by a run still going.
  h.db.report_deliveries.push({ id: 'r-stale', company_id: h.C.id, kind: 'payroll', target_id: id(500), period_start: '2026-12-21', period_end: '2026-12-27', status: 'claimed', attempts: 1, claimed_at: new Date(DUE + 60000 - 20 * 60000).toISOString() });
  h.db.report_deliveries.push({ id: 'r-busy', company_id: h.C.id, kind: 'employee', target_id: id(11), period_start: '2026-12-21', period_end: '2026-12-27', status: 'claimed', attempts: 1, claimed_at: new Date(DUE).toISOString() });
  await h.run();
  ok('a claim left by a dead run is taken back and sent (attempt 2)', h.toPayroll().length === 1 && h.db.report_deliveries.find((r) => r.id === 'r-stale')?.attempts === 2);
  ok('a claim held by a live run is left alone; marker waits', h.toEmp().length === 0 && h.C.payroll_report_last_sent_end === null);
}
{
  const h = await setup({ now: DUE + 60000 });
  h.ctl.resend = (to) => (to === 'payroll0@example.test' ? 500 : 200);
  await h.run();
  ok('no e-mail address in any log line or stored error', !h.logged.some((l) => /@/.test(l)) && !h.rows().some((r) => /@/.test(String(r.last_error))), h.logged.join(' | ').slice(0, 300));
}

{
  // The first try went through but its answer was lost; the retry is refused as "key already used with another email".
  const h = await setup({ now: DUE + 60000 });
  h.ctl.resend = (to, p, key, n) => (to === 'payroll0@example.test' ? (n === 0 ? 500 : { status: 409, name: 'invalid_idempotent_request' }) : 200);
  await h.run();
  const pr = h.rows('payroll')[0] || {};
  ok('409 "key already used": counted as sent, no team note', pr.status === 'sent' && !h.mails.some((m) => m.to[0] === TEAM), JSON.stringify(pr));
}

console.log('\n── D2: Send a test');
async function testSend(co, nowIso, extra = {}) {
  const h = await setup({ now: T(nowIso), co, recips: 2 });
  const r = await h.run({ test_recipients: true, company_id: h.C.id, ...extra });
  return { h, r };
}
{
  // Wed 2026-12-23 15:00 UTC (10:00 Toronto). Weekly Monday: last closed week 12-14..12-20.
  const { h, r } = await testSend({}, '2026-12-23T15:00:00Z', { recipient_id: id(501) });
  ok('weekly: the last real week (Mon-Sun)', r.body.period?.start === '2026-12-14' && r.body.period?.end === '2026-12-20', JSON.stringify(r.body.period));
  ok('only the clicked recipient gets it', h.toPayroll(1).length === 1 && h.toPayroll(0).length === 0 && h.toEmp().length === 0);
  const m = h.toPayroll(1)[0];
  ok('[TEST] in the subject and a test banner', m && m.subject.startsWith('[TEST] ') && /TEST — sent from/.test(m.html), m?.subject);
  ok('nothing recorded, marker untouched', h.rows().length === 0 && h.C.payroll_report_last_sent_end === null);
}
{
  const { r } = await testSend({ payroll_frequency: 'monthly' }, '2026-12-23T15:00:00Z', { recipient_id: id(500) });
  ok('monthly: last calendar month', r.body.period?.start === '2026-11-01' && r.body.period?.end === '2026-11-30', JSON.stringify(r.body.period));
}
{
  // Anchor 2026-12-07 (Monday): periods 12-07..12-20, 12-21..01-03. On 12-23 the last closed is 12-07..12-20.
  const { r } = await testSend({ payroll_frequency: 'biweekly', payroll_anchor_date: '2026-12-07' }, '2026-12-23T15:00:00Z', { recipient_id: id(500) });
  ok('biweekly with anchor: the real last period', r.body.period?.start === '2026-12-07' && r.body.period?.end === '2026-12-20', JSON.stringify(r.body.period));
}
{
  // Mon 2026-12-21 03:30 UTC is still Sunday 12-20 22:30 in Toronto: the week 12-14..12-20 is not closed there yet.
  const { r } = await testSend({}, '2026-12-21T03:30:00Z', { recipient_id: id(500) });
  ok('the company\'s own date, not the server\'s UTC date', r.body.period?.start === '2026-12-07' && r.body.period?.end === '2026-12-13', JSON.stringify(r.body.period));
}
{
  const { h, r } = await testSend({}, '2026-12-23T15:00:00Z');
  ok('a page that sends no id (old cached copy): every recipient, still marked [TEST]', h.toPayroll(0).length === 1 && h.toPayroll(1).length === 1
    && h.mails.every((m) => m.subject.startsWith('[TEST] ')) && r.body.success === true);
}
{
  const { h, r } = await testSend({}, '2026-12-23T15:00:00Z', { recipient_id: id(999) });
  ok('a recipient that is not this company\'s: refused, nothing sent', r.body.success === false && h.mails.length === 0, JSON.stringify(r.body));
}
{
  const { h, r } = await testSend({}, '2026-12-23T15:00:00Z', { recipient_id: 'not-a-uuid' });
  ok('a malformed recipient id: refused, nothing sent', r.body.success === false && h.mails.length === 0);
}

console.log = origLog;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
