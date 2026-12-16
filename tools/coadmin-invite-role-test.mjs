// The invite window's Co-Admin choice must reach the server as role 'admin'.
// 2026-12-16: the radio's value 'co_admin' was inserted as is, secure-db refuses any role but 'admin' or
// 'manager' ("Forbidden: invalid role", 403), and the page showed its generic "no permission" message.
// Every co-admin invitation from the website failed from 2026-11-01 (secure-db role rules) to the fix.
// Runs saveInvite from index.html with stubs, no browser needed.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
const ts = readFileSync(join(here, '..', 'supabase', 'functions', 'secure-db', 'index.ts'), 'utf8');

let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; } else { failed++; console.log('FAIL ' + name); } };

const start = html.indexOf('async function saveInvite(){');
const end = html.indexOf('\nasync function loadCoAdmins', start);
ok(start > 0 && end > start, 'saveInvite found in index.html');
const src = html.slice(start, end);

async function run(radioValue, checkedSites = []) {
  const inserted = [];
  const msgs = [];
  const fake = {
    Sess: { get: () => ({ id: 'owner-1', email: 'owner@example.com', parent_admin_id: null }) },
    C: { companies: [{ id: 'co-1', admin_id: 'owner-1' }] },
    document: {
      getElementById: id => ({ value: id === 'inviteEmail' ? 'New.Person@Example.com ' : '' }),
      querySelector: () => ({ value: radioValue }),
      querySelectorAll: () => checkedSites.map(v => ({ value: v })),
    },
    DB: {
      all: async () => [],
      insert: async (table, row) => { inserted.push({ table, row }); return [row]; },
    },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    sendAppEmail: async () => {},
    showMsg: (_id, text, kind) => msgs.push({ text, kind }),
    closeModal: () => {},
    setTimeout: () => {},
    t: k => k,
  };
  const fn = new Function(...Object.keys(fake), `${src}\nreturn saveInvite;`)(...Object.values(fake));
  await fn();
  return { inserted, msgs };
}

{
  const { inserted, msgs } = await run('co_admin');
  ok(inserted.length === 1 && inserted[0].table === 'invitations', 'co-admin: one invitation inserted');
  ok(inserted[0]?.row.role === 'admin', `co-admin: role sent is 'admin' (got ${inserted[0]?.row.role})`);
  ok(inserted[0]?.row.email === 'new.person@example.com', 'co-admin: email trimmed and lower-cased');
  ok(msgs.some(m => m.kind === 'success'), 'co-admin: success message shown');
}
{
  const { inserted } = await run('manager', ['site-1']);
  ok(inserted[0]?.row.role === 'manager', `manager: role sent is 'manager' (got ${inserted[0]?.row.role})`);
  ok(JSON.stringify(inserted[0]?.row.site_ids) === '["site-1"]', 'manager: its sites are sent');
}

// The server takes only these two roles, and maps an old page's 'co_admin' to 'admin' before checking.
const invAt = ts.indexOf("case 'invitations': {");
const inv = ts.slice(invAt, ts.indexOf("case 'kiosk_devices':", invAt));
ok(/\['admin', 'manager'\]\.includes\(String\(r\.role\)\)/.test(inv), "secure-db allows only 'admin' and 'manager'");
ok(inv.indexOf("r.role === 'co_admin'") > 0 && inv.indexOf("r.role === 'co_admin'") < inv.indexOf("['admin', 'manager']"),
  "secure-db maps 'co_admin' to 'admin' before the role check");

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
