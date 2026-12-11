// Runs the rolled-back simulation of migration 20261213_refused_punch_request.sql against the live database:
// BEGIN, the migration, refused-punch-sim.sql (fixtures + checks), the results, ROLLBACK. Nothing persists.
// Usage: node tools/secure-db-regression/refused-punch-sim.mjs   (needs tools/sb.ps1's token file)
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const mig = readFileSync(join(root, 'supabase/migrations/20261213_refused_punch_request.sql'), 'utf8');
const sim = readFileSync(join(here, 'refused-punch-sim.sql'), 'utf8');
const sql = `begin;\n${mig}\n${sim}\nrollback;\n`;
const dir = mkdtempSync(join(tmpdir(), 'refused-sim-'));
const file = join(dir, 'sim.sql');
writeFileSync(file, sql.replace(/\r/g, ''));

const r = spawnSync('powershell', ['-NoProfile', '-File', join(root, 'tools/sb.ps1'), 'db', 'query',
  '--remote=uziwymrwaeojhqaagqcm', '-f', file, '--output-format', 'json'], { encoding: 'utf8', maxBuffer: 1 << 24 });
const out = (r.stdout || '') + (r.stderr || '');
let rows = null;
for (const m of out.matchAll(/\[\s*\{[\s\S]*?\}\s*\]/g)) {
  try { const j = JSON.parse(m[0]); if (Array.isArray(j) && j.length && 'ok' in j[0]) rows = j; } catch { /* not the results */ }
}
if (!rows) {
  try { const j = JSON.parse(out.slice(out.indexOf('{'))); rows = (j.rows || j.result || []).filter((x) => 'ok' in x); } catch { /* fall through */ }
}
if (!rows || !rows.length) { console.log(out.slice(0, 4000)); console.log('NO RESULTS'); process.exit(1); }
let fail = 0;
for (const x of rows) {
  const ok = x.ok === true || x.ok === 't' || x.ok === 'true';
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${x.name}${x.detail ? '  [' + x.detail + ']' : ''}`);
}
console.log(`\n${rows.length - fail} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
