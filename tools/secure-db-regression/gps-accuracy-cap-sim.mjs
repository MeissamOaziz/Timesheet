// Rolled-back simulation of migration 20261214_portal_punch_cap_gps_accuracy.sql against the live database:
// BEGIN, [an earlier migration], [the migration], gps-accuracy-cap-sim.sql (fixtures + checks), the results, ROLLBACK.
// Nothing persists.
//   node tools/secure-db-regression/gps-accuracy-cap-sim.mjs            patched: every check must pass
//   node tools/secure-db-regression/gps-accuracy-cap-sim.mjs --base     live code: exactly the ATTACK checks must fail
//   node tools/secure-db-regression/gps-accuracy-cap-sim.mjs --after <file.sql>
//        patched on top of another unapplied migration (e.g. 20261213_refused_punch_request.sql)
// Needs tools/sb.ps1's token file; the CLI asks for consent (the run is rolled back: the sim ends in an exception).
// The same SQL (written to the temp file printed with --print) can be pasted into the Supabase SQL editor or MCP.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const args = process.argv.slice(2);
const base = args.includes('--base');
const afterIdx = args.indexOf('--after');
const before = afterIdx >= 0 ? readFileSync(args[afterIdx + 1], 'utf8') : '';
const mig = base ? '' : readFileSync(join(root, 'supabase/migrations/20261214_portal_punch_cap_gps_accuracy.sql'), 'utf8');
const sim = readFileSync(join(here, 'gps-accuracy-cap-sim.sql'), 'utf8');
const sql = `begin;\n${before}\n${mig}\n${sim}\nrollback;\n`;
const dir = mkdtempSync(join(tmpdir(), 'gpscap-sim-'));
const file = join(dir, 'sim.sql');
writeFileSync(file, sql.replace(/\r/g, ''));
if (args.includes('--print')) { console.log(file); process.exit(0); }

const r = spawnSync('powershell', ['-NoProfile', '-File', join(root, 'tools/sb.ps1'), 'db', 'query',
  '--remote=uziwymrwaeojhqaagqcm', '-f', file, '--output-format', 'json'], { encoding: 'utf8', maxBuffer: 1 << 24 });
const out = (r.stdout || '') + (r.stderr || '');
let rows = null;
const sr = out.match(/SIMRESULT (\[[\s\S]*?\])(?=\s*["\n(]|\s*$)/);
if (sr) { try { rows = JSON.parse(sr[1].replace(/\\"/g, '"')); } catch { /* fall through */ } }
if (!rows) for (const m of out.matchAll(/\[\s*\{[\s\S]*?\}\s*\]/g)) {
  try { const j = JSON.parse(m[0]); if (Array.isArray(j) && j.length && 'ok' in j[0]) rows = j; } catch { /* not the results */ }
}
if (!rows) {
  try { const j = JSON.parse(out.slice(out.indexOf('{'))); rows = (j.rows || j.result || []).filter((x) => 'ok' in x); } catch { /* fall through */ }
}
if (!rows || !rows.length) { console.log(out.slice(0, 4000)); console.log('NO RESULTS'); process.exit(1); }
let bad = 0;
for (const x of rows) {
  const ok = x.ok === true || x.ok === 't' || x.ok === 'true';
  const expectOk = !(base && x.name.startsWith('ATTACK:'));
  if (ok !== expectOk) bad++;
  console.log(`${ok === expectOk ? 'AS EXPECTED' : 'UNEXPECTED '}  ${ok ? 'pass' : 'FAIL'}  ${x.name}${x.detail ? '  [' + x.detail + ']' : ''}`);
}
console.log(`\n${base ? 'BASE (live code, no fix)' : before ? 'PATCHED after ' + args[afterIdx + 1] : 'PATCHED'}: ${rows.length - bad} as expected, ${bad} unexpected`);
process.exit(bad ? 1 : 0);
