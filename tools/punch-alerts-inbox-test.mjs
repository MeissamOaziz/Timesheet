// punch-alerts action=test mails its sample to the TEAM_INBOX server setting, not to an address written in
// this public repo. Unset or malformed setting: 503 and no mail. The function's source holds no personal
// address or owner name.
// Run: node tools/punch-alerts-inbox-test.mjs
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import os from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = mkdtempSync(join(os.tmpdir(), 'pa-inbox-'));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const pa = readFileSync(join(ROOT, 'supabase/functions/punch-alerts/index.ts'), 'utf8');

ok('no email address literal in the source', !/['"`][^'"`\s]+@[a-z0-9-]+\.[a-z.]+['"`]/i.test(pa));
ok('the inbox comes from the TEAM_INBOX setting', /Deno\.env\.get\('TEAM_INBOX'\)/.test(pa));

async function runTest(inbox, authorised = true) {
  const SERVICE = 'svc-key-0123456789';
  const mails = [];
  globalThis.fetch = async (u, init = {}) => {
    const url = String(u);
    if (/api\.resend\.com/.test(url)) { mails.push(JSON.parse(init.body)); return new Response('{"id":"m"}', { status: 200 }); }
    if (/internal_secrets/.test(url)) return new Response(JSON.stringify([{ value: 'c'.repeat(64) }]), { status: 200 });
    return new Response('[]', { status: 200 });
  };
  const env = { SUPABASE_URL: 'https://fake.supabase.co', SUPABASE_SERVICE_ROLE_KEY: SERVICE, RESEND_API_KEY: 're_test' };
  if (inbox !== undefined) env.TEAM_INBOX = inbox;
  const f = join(scratch, `pa-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(f, `globalThis.Deno={env:{get:(k)=>(${JSON.stringify(env)})[k]},serve:(h)=>{globalThis.__PA=h;}};\n` + pa.replace(/^import .*$/gm, ''));
  await import(pathToFileURL(f).href);
  const r = await globalThis.__PA(new Request('https://fn/x', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${authorised ? SERVICE : 'junk'}` }, body: '{"action":"test"}' }));
  await r.text();
  return { status: r.status, to: mails.flatMap((m) => [].concat(m.to || [])), html: mails.map((m) => m.html || '').join('') };
}

{
  const r = await runTest('team@example.test');
  ok('setting present: sample sent to it', r.status === 200 && r.to.length === 1 && r.to[0] === 'team@example.test', `${r.status} ${r.to}`);
  ok('... the greeting uses a neutral name', /Admin/.test(r.html));
}
{
  const r = await runTest(undefined);
  ok('setting missing: 503 and no mail', r.status === 503 && r.to.length === 0, `${r.status} ${r.to}`);
}
{
  const r = await runTest('not an address');
  ok('malformed setting: 503 and no mail', r.status === 503 && r.to.length === 0, `${r.status} ${r.to}`);
}
{
  const r = await runTest('team@example.test', false);
  ok('a caller without the key is refused and nothing is sent', r.status === 401 && r.to.length === 0, `${r.status}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
