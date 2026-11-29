// The watch approves missed punches on the server, so secure-db carries a copy of the admin app's punch rules
// (sequenceVerdict, findTwin and what they need, from punchclock-admin src/lib/punchRules.ts). This test proves the copy
// behaves the same:
//   1. It extracts the block between "punchRules port (BEGIN)" and "(END)" from supabase/functions/secure-db/index.ts and
//      runs the admin app's own test cases for those functions on it (copied below unchanged, minus type annotations).
//   2. When the admin app is on this machine (ADMIN_APP_DIR, default ~/punchclock-admin), it loads the app's
//      punchRules.ts too and compares both on 20 000 random situations. Without it, part 2 is skipped (and says so).
//   3. The time-zone helper (the server has no phone time zone, it uses the company's): known instants, DST, refusals.
// Usage: node --test tools/secure-db-regression/watch-punch-rules-test.mjs      (Node 22.6+; runs TypeScript directly)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = fs.readFileSync(new URL('../../supabase/functions/secure-db/index.ts', import.meta.url), 'utf8');
const begin = src.indexOf('// ── punchRules port (BEGIN)');
const end = src.indexOf('// ── punchRules port (END)');
assert.ok(begin > 0 && end > begin, 'the punchRules port block is missing from secure-db');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-punch-rules-'));
const portFile = path.join(dir, 'port.ts');
fs.writeFileSync(portFile, src.slice(begin, end) +
  '\nexport { neighbours, isNearDuplicate, sequenceVerdict, findTwin, zonedTimeToUtcIso, DUP_PUNCH_WINDOW_MS, TWIN_WINDOW_MS, NEIGHBOUR_WINDOW_MS };\n');
const { neighbours, isNearDuplicate, sequenceVerdict, findTwin, zonedTimeToUtcIso, DUP_PUNCH_WINDOW_MS, TWIN_WINDOW_MS, NEIGHBOUR_WINDOW_MS } =
  await import(pathToFileURL(portFile).href);

// ---- 1. the admin app's cases (src/lib/punchRules.test.ts, 2026-11-28) for the functions the server uses ----
const pr = (id, type, iso) => ({ id, type, punched_at: iso, punch_date: iso.slice(0, 10), punch_time: iso.slice(11, 19) });
const IN9 = pr('a', 'IN', '2026-11-05T09:00:00Z');
const OUT17 = pr('b', 'OUT', '2026-11-05T17:00:00Z');

test('neighbours: the punch just before and just after, ignoring the one being edited', () => {
  const rows = [OUT17, IN9, pr('c', 'IN', '2026-11-06T09:00:00Z')];
  const n = neighbours(rows, '2026-11-05T12:00:00Z');
  assert.equal(n.prev?.id, 'a');
  assert.equal(n.next?.id, 'b');
  const ig = neighbours(rows, '2026-11-05T12:00:00Z', 'b');
  assert.equal(ig.next?.id, 'c');
  assert.equal(neighbours([], '2026-11-05T12:00:00Z').prev, null);
});

test('a second IN for someone already in is refused', () => {
  const v = sequenceVerdict('IN', IN9, null, '2026-11-05T10:00:00Z');
  assert.deepEqual([v?.kind, v?.code], ['error', 'alreadyIn']);
});

test('an OUT with no IN before it is refused, an OUT after an OUT too', () => {
  assert.equal(sequenceVerdict('OUT', null, null, '2026-11-05T10:00:00Z')?.code, 'notIn');
  assert.equal(sequenceVerdict('OUT', OUT17, null, '2026-11-05T18:00:00Z')?.code, 'notIn');
});

test('a normal OUT after an IN is fine', () => {
  assert.equal(sequenceVerdict('OUT', IN9, null, '2026-11-05T17:00:00Z'), null);
  assert.equal(sequenceVerdict('IN', OUT17, null, '2026-11-06T09:00:00Z'), null);
});

test('same-type punch within 10 minutes after is a hard stop, further away is only a warning', () => {
  const nextIn = pr('n', 'IN', '2026-11-05T12:05:00Z');
  assert.equal(sequenceVerdict('IN', null, nextIn, '2026-11-05T12:00:00Z')?.code, 'duplicate');
  const farIn = pr('n', 'IN', '2026-11-05T14:00:00Z');
  const w = sequenceVerdict('IN', null, farIn, '2026-11-05T12:00:00Z');
  assert.deepEqual([w?.kind, w?.code], ['warn', 'nextIn']);
  const nextOut = pr('o', 'OUT', '2026-11-05T12:08:00Z');
  assert.equal(sequenceVerdict('OUT', IN9, nextOut, '2026-11-05T12:00:00Z')?.code, 'duplicate');
});

test('isNearDuplicate is symmetric around the window', () => {
  const p = pr('x', 'IN', '2026-11-05T12:00:00Z');
  assert.equal(isNearDuplicate(p, '2026-11-05T11:51:00Z'), true);
  assert.equal(isNearDuplicate(p, '2026-11-05T11:49:00Z'), false);
  assert.equal(isNearDuplicate(null, '2026-11-05T11:51:00Z'), false);
});

test('findTwin: an OUT request after a manual OUT on the same shift offers the choice', () => {
  const inAt = pr('in', 'IN', '2026-11-22T09:27:00Z');
  const manualOut = pr('m', 'OUT', '2026-11-22T19:00:00Z');
  const nextIn = pr('n', 'IN', '2026-11-23T09:42:00Z');
  const r = findTwin('OUT', [inAt, manualOut, nextIn], '2026-11-22T19:08:00Z');
  assert.equal(r?.twin.id, 'm');
  assert.equal(r?.after, null);
});

test('findTwin: the request earlier than the existing OUT also finds it', () => {
  const r = findTwin('OUT', [IN9, OUT17], '2026-11-05T16:30:00Z');
  assert.equal(r?.twin.id, 'b');
});

test('findTwin: an IN request when an IN already starts that shift', () => {
  const r = findTwin('IN', [IN9, OUT17], '2026-11-05T08:30:00Z');
  assert.equal(r?.twin.id, 'a');
});

test('findTwin: nothing to choose when the sequence is clean', () => {
  assert.equal(findTwin('OUT', [IN9], '2026-11-05T17:00:00Z'), null);
});

test('findTwin: a same-type punch from another shift (over 16 h away) is not a twin', () => {
  const oldOut = pr('o', 'OUT', '2026-11-04T17:00:00Z');
  assert.equal(findTwin('OUT', [oldOut], '2026-11-05T17:00:00Z'), null);
});

test('findTwin: no choice when removing the twin still leaves a hard error', () => {
  // OUT requested with no IN before it at all: removing the other OUT leaves "not clocked in".
  const lonely = pr('x', 'OUT', '2026-11-05T17:00:00Z');
  assert.equal(findTwin('OUT', [lonely], '2026-11-05T17:05:00Z'), null);
});

test('the windows are the app\'s', () => {
  assert.equal(DUP_PUNCH_WINDOW_MS, 10 * 60 * 1000);
  assert.equal(TWIN_WINDOW_MS, 16 * 3600 * 1000);
  assert.equal(NEIGHBOUR_WINDOW_MS, 4 * 86400000);
});

// ---- 2. parity with the admin app's own file ----
const appDir = process.env.ADMIN_APP_DIR || path.join(os.homedir(), 'punchclock-admin');
const appFile = path.join(appDir, 'src', 'lib', 'punchRules.ts');
test('same answers as the admin app on 20 000 random situations', { skip: fs.existsSync(appFile) ? false : `admin app not found at ${appFile}` }, async () => {
  const app = await import(pathToFileURL(appFile).href);
  let seed = 20261128;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const base = Date.parse('2026-11-20T12:00:00Z');
  const steps = [0, 60e3, 5 * 60e3, 10 * 60e3, 10 * 60e3 + 1, 11 * 60e3, 3600e3, 8 * 3600e3, 16 * 3600e3, 16 * 3600e3 + 1, 20 * 3600e3, 86400e3];
  const offset = () => (rnd() < 0.5 ? -1 : 1) * steps[Math.floor(rnd() * steps.length)] + (rnd() < 0.2 ? Math.floor(rnd() * 3 * 86400e3) : 0);
  const strip = (v) => JSON.stringify(v ?? null);
  for (let i = 0; i < 20000; i++) {
    const n = Math.floor(rnd() * 6);
    const rows = Array.from({ length: n }, (_, k) => pr('p' + k, rnd() < 0.5 ? 'IN' : 'OUT', new Date(base + offset()).toISOString()));
    const at = new Date(base + (rnd() < 0.3 ? 0 : offset())).toISOString();
    const type = rnd() < 0.5 ? 'IN' : 'OUT';
    const a = neighbours(rows, at), b = app.neighbours(rows, at);
    assert.equal(strip(a), strip(b), `neighbours #${i}`);
    assert.equal(strip(sequenceVerdict(type, a.prev, a.next, at)), strip(app.sequenceVerdict(type, b.prev, b.next, at)), `sequenceVerdict #${i}`);
    assert.equal(strip(findTwin(type, rows, at)), strip(app.findTwin(type, rows, at)), `findTwin #${i}`);
    assert.equal(isNearDuplicate(rows[0], at), app.isNearDuplicate(rows[0], at), `isNearDuplicate #${i}`);
  }
});

// ---- 3. the company time zone (what the phone's toIso does with the phone's own zone) ----
test('local date and time in the company time zone become the right instant', () => {
  assert.equal(zonedTimeToUtcIso('2026-11-20', '09:00:00', 'America/Toronto'), '2026-11-20T14:00:00.000Z'); // EST
  assert.equal(zonedTimeToUtcIso('2026-07-01', '09:00', 'America/Toronto'), '2026-07-01T13:00:00.000Z');     // EDT
  assert.equal(zonedTimeToUtcIso('2026-11-20', '23:30:15', 'America/Vancouver'), '2026-11-21T07:30:15.000Z');
  assert.equal(zonedTimeToUtcIso('2026-11-20', '00:00:00', 'Europe/Paris'), '2026-11-19T23:00:00.000Z');
  assert.equal(zonedTimeToUtcIso('2026-11-01', '01:59:59', 'America/Toronto') !== null, true);           // ambiguous hour: an answer, SQL double-checks
  assert.equal(zonedTimeToUtcIso('2026-03-08', '12:00:00', 'America/Toronto'), '2026-03-08T16:00:00.000Z'); // DST day, after the change
});

test('anything that is not a date, a time or a zone gives no instant', () => {
  assert.equal(zonedTimeToUtcIso('2026-11-20', '09:00', 'Not/AZone'), null);
  assert.equal(zonedTimeToUtcIso('2026-11-20', '24:00', 'America/Toronto'), null);
  assert.equal(zonedTimeToUtcIso('20-11-2026', '09:00', 'America/Toronto'), null);
  assert.equal(zonedTimeToUtcIso('2026-11-20', '9:00', 'America/Toronto'), null);
  assert.equal(zonedTimeToUtcIso('', '', ''), null);
});
