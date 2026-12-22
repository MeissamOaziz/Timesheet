// Employee names are typed by owners, co-admins and managers, and showMsg / showPunchMsg write their message
// as HTML. A name put into one of those messages must go through esc(), or a manager could plant markup that
// runs in the owner's session (found 2026-12-22 in the time-off overlap error and the kiosk switch error).
// Usage: node tools/name-sink-test.mjs [path to index.html]
import { readFileSync } from 'node:fs';

const file = process.argv[2] || new URL('../index.html', import.meta.url);
const src = readFileSync(file, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { ok ? pass++ : fail++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !extra ? '' : ' -> ' + extra}`); };

// Every call of an HTML-writing message helper, up to the end of its statement.
const SINKS = ['showMsg(', 'showPunchMsg('];
const calls = [];
for (const sink of SINKS) {
  for (let i = src.indexOf(sink); i !== -1; i = src.indexOf(sink, i + 1)) {
    if (/[\w.]/.test(src[i - 1] || '') || /function\s+$/.test(src.slice(Math.max(0, i - 12), i))) continue;
    const end = src.indexOf(';', src.indexOf(')', i));
    calls.push({ at: src.slice(0, i).split('\n').length, text: src.slice(i, end === -1 ? i + 800 : Math.min(end, i + 1200)) });
  }
}
check('found the message helper calls', calls.length > 50, String(calls.length));

// A {name} placeholder filled with anything but esc(...).
// A message passed whole through esc(...) is safe as it is.
const wholeEscaped = (c) => /^show(Punch)?Msg\(\s*(['"`])[^'"`]*\2\s*,\s*esc\(/.test(c.text);
const bad = calls.filter((c) => !wholeEscaped(c) && /\.replace\(\s*(['"`])\{name\}\1\s*,\s*(?!esc\()/.test(c.text));
check('no name reaches showMsg / showPunchMsg unescaped', bad.length === 0, bad.map((c) => 'line ' + c.at).join(', '));

// A raw employee name interpolated straight into the message.
const raw = calls.filter((c) => /\$\{\s*(emp|e|r|p|req|sh)\.(name|emp_name|employee_name)\b/.test(c.text));
check('no raw ${x.name} inside showMsg / showPunchMsg', raw.length === 0, raw.map((c) => 'line ' + c.at).join(', '));

// The two places fixed on 2026-12-22 stay fixed.
check('time-off overlap error escapes the name', src.includes(".replace('{name}',esc(emp.name)).replace('{a}',clash.start_date)"));
check('kiosk switch error escapes the name and the error text', src.includes("Please clock IN again.').replace('{name}',esc(emp.name))") && src.includes("t('msg.errorSaving')+': '+esc(e.message),'error');"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
