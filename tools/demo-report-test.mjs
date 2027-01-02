// The live demo's Reports page must show hours on the dates it opens with (the last pay period), whatever the day.
// It was empty every Saturday and Sunday: the sample punches only went back 6 days.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

const html = readFileSync(process.env.DEMO_HTML || new URL('../index.html', import.meta.url));
const server = createServer((q, res) => q.url.split('?')[0] === '/' ? res.writeHead(200, { 'Content-Type': 'text/html' }).end(html) : res.writeHead(404).end());
await new Promise(r => server.listen(0, '127.0.0.1', r));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };

// Monday to Sunday, then the two clock changes and a leap day.
const DAYS = ['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08', '2027-01-09', '2027-01-10', '2027-03-20', '2026-11-08', '2028-02-29'];
const browser = await chromium.launch();
async function one(day) {
  const ctx = await browser.newContext({ timezoneId: 'America/Toronto', serviceWorkers: 'block' });
  await ctx.clock.setFixedTime(new Date(day + 'T17:00:00Z'));
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  await page.route(u => u.hostname !== '127.0.0.1', r => r.abort());
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load' });
  const r = await page.evaluate(async () => {
    const wait = ms => new Promise(f => setTimeout(f, ms));
    startDemo(); await wait(300); navigate('reports'); await wait(400); await generateReport(); await wait(300);
    const from = document.getElementById('reportStart').value, to = document.getElementById('reportEnd').value;
    const text = document.getElementById('reportTableWrap').innerText;
    const inside = C.punches.filter(p => p.punch_date >= from && p.punch_date <= to);
    return { from, to, missing: C.employees.filter(e => !text.includes(e.name)).map(e => e.name),
      days: new Set(inside.map(p => p.punch_date)).size, future: C.punches.some(p => p.punch_date > new Date().toLocaleDateString('en-CA')) };
  });
  await ctx.close();
  return { ...r, errs };
}
for (let i = 0; i < DAYS.length; i += 3) {
  const part = DAYS.slice(i, i + 3);
  (await Promise.all(part.map(one))).forEach((r, k) => {
    const wd = new Date(part[k] + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
    ok(`${part[k]} (${wd}): every sample employee is in the report`, !r.missing.length, `${r.from} to ${r.to}${r.missing.length ? ', missing ' + r.missing.join(', ') : ''}`);
    ok(`${part[k]}: all 12 working days of the period have hours, none in the future, no page errors`, r.days === 12 && !r.future && !r.errs.length, `${r.days} days ${r.errs.join(' / ')}`);
  });
}
await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
