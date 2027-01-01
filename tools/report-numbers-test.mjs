// Report numbers on the web (audit 2026-12-19, WP5). The places that add up hours must agree with each other and
// with the payroll email (send-period-summary, the reference). Checks:
//   B-4  employee and site totals: "Reg Hours" holds the regular part only (total minus overtime), and a
//        "Total Hours" column is added LAST when overtime is tracked: screen, phone cards, CSV, Excel, PDF.
//        A company without overtime gets exactly the report it had (compared with the base, byte for byte).
//   B-8  two employees with the same name at two sites: each site total counts its own person only.
//   B-5  the paid part of a break comes from the rounded punch times (Reports, Activity), like the payroll email,
//        the portal and the dashboard. With rounding off nothing changes (compared with the base).
//   C-2  a deactivated person who clocked in during the period is added to the report, ticked, marked
//        "(inactive)", with a notice; not when they have no punches, not when the user unticked them, never
//        outside a manager's sites.
//   B-2  the employee portal shows no overtime when the company does not track it (false, NULL or missing).
// Assertions that say "the base was wrong" only run while the base still has the old code, so this file keeps
// passing after the change lands on main.
// Nothing leaves this process: pages are served locally, every other request is aborted, export libraries are
// stubbed to capture what the page hands them.
// Usage: node tools/report-numbers-test.mjs            (base = origin/main; REPORT_NUMBERS_BASE=<ref> to change)
//        APP_ROOT=<dir> node tools/report-numbers-test.mjs   runs the checks against another copy of the site
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, extname, normalize, resolve } from 'node:path';
import os from 'node:os';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = process.env.APP_ROOT ? resolve(process.env.APP_ROOT) : REPO;
const scratch = mkdtempSync(join(os.tmpdir(), 'report-numbers-'));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { c ? pass++ : fail++; console.log(`  ${c ? 'PASS' : 'FAIL'}  ${n}${x ? '  ' + x : ''}`); };
const near = (a, b, tol = 0.005) => typeof a === 'number' && Math.abs(a - b) < tol;
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

const BASE = process.env.REPORT_NUMBERS_BASE || 'origin/main';
const gitShow = (rel) => {
  try { return execFileSync('git', ['show', `${BASE}:${rel}`], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20 }).replace(/\r\n/g, '\n'); }
  catch { return null; }
};
const OLD_INDEX = gitShow('index.html'), OLD_EMP = gitShow('employee.html');
const HAVE_BASE = !!OLD_INDEX && !!OLD_EMP;
if (!HAVE_BASE) console.log(`  (base ${BASE} not available: the comparisons with the previous code are skipped)`);
// Is the base still the code before this work? (each "the base was wrong" check is guarded by its own pattern)
const BASE_B4 = HAVE_BASE && OLD_INDEX.includes("if(r.isSubtotal)return[r.subtotalLabel,'','','','','',r.hours.toFixed(2)");
const BASE_B8 = HAVE_BASE && OLD_INDEX.includes('emps.some(e=>e.name===r.empName)');
const BASE_B5_REPORT = HAVE_BASE && OLD_INDEX.includes('const gapMs=(new Date(b.punched_at)-new Date(a.punched_at));') && !OLD_INDEX.includes('paidGapMs');
const BASE_B5_ACT = HAVE_BASE && OLD_INDEX.includes('cur.hours+=Math.min(gap,breakCapMs)');
const BASE_C2 = HAVE_BASE && !OLD_INDEX.includes('reportScopeEmps');
const BASE_B2 = HAVE_BASE && !OLD_EMP.includes('track_overtime');

// ── payroll email (the reference): its pure functions, pulled out of the edge function ──────────────────────────
function extractFn(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return null;
  let depth = 0, j = src.indexOf('{', src.indexOf(')', i));
  for (let k = j; k < src.length; k++) { if (src[k] === '{') depth++; else if (src[k] === '}') { depth--; if (!depth) { j = k; break; } } }
  return src.slice(i, j + 1);
}
const spsSrc = read('supabase/functions/send-period-summary/index.ts');
const fixedBlock = (() => { const a = spsSrc.indexOf('/* FIXED-PAID-RUNS:BEGIN'), b = spsSrc.indexOf('/* FIXED-PAID-RUNS:END */'); return a < 0 || b < 0 ? '' : spsSrc.slice(a, b); })();
const spsFile = join(scratch, 'sps.ts');
writeFileSync(spsFile, [fixedBlock, ...['suspectPair', 'dayAfter', 'totalsForPunches'].map((n) => extractFn(spsSrc, n) || '')].join('\n') + '\nexport { totalsForPunches };\n');
const sps = await import(pathToFileURL(spsFile).href);

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────────────────────
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA'); };
let pid = 0;
// Local-time punches, so the test reads the same in any time zone.
const P = (emp, type, date, time, extra = {}) => ({ id: 'p' + (++pid), emp_id: emp, type, punch_date: date, punch_time: time,
  punched_at: new Date(`${date}T${time}`).toISOString(), company_id: 'co1', site_id: 's1', is_break: false, is_switch: false, is_manual: false, label_id: null, ...extra });
const shift = (emp, date, from, to, extra = {}) => [P(emp, 'IN', date, from, extra), P(emp, 'OUT', date, to, extra)];
const MON = '2026-12-07';                       // a Monday
const WEEK = [0, 1, 2, 3, 4].map((k) => addDays(MON, k));
const CO = { id: 'co1', name: 'Test Co', admin_id: 'a1', punch_rounding: 0, track_overtime: true, ot_daily_hours: 8, ot_weekly_hours: 40,
  week_start: 'monday', track_lunch_breaks: false, lunch_break_paid_minutes: 0, forgot_out_hours: 14, payroll_frequency: 'weekly' };
const SITES = [{ id: 's1', name: 'Plateau', company_id: 'co1' }, { id: 's2', name: 'Vieux-Port', company_id: 'co1' }];
const EMP = (id, name, site = 's1', extra = {}) => ({ id, name, site_id: site, company_id: 'co1', active: true, ...extra });
const ANN = EMP('e1', 'Ann Lee');
const FIVE_BY_9 = WEEK.flatMap((d) => shift('e1', d, '08:00:00', '17:00:00'));
// S6: 08:00 in, break 12:07-12:35, 16:00 out, rounding 15, 30 paid break minutes: 4 + 3.5 worked + 0.5 paid = 8.00
// (the raw gap is 28 minutes: 7.97). S7: break 10:01-10:07, 15 paid minutes: the rounded gap is 0, so 8.00 (raw: 8.10).
const S6 = [P('e1', 'IN', MON, '08:00:00'), P('e1', 'OUT', MON, '12:07:00', { is_break: true }), P('e1', 'IN', MON, '12:35:00', { is_break: true }), P('e1', 'OUT', MON, '16:00:00')];
const S7 = [P('e1', 'IN', MON, '08:00:00'), P('e1', 'OUT', MON, '10:01:00', { is_break: true }), P('e1', 'IN', MON, '10:07:00', { is_break: true }), P('e1', 'OUT', MON, '16:00:00')];
const CO_S6 = { ...CO, punch_rounding: 15, track_lunch_breaks: true, lunch_break_paid_minutes: 30 };
const CO_S7 = { ...CO, punch_rounding: 15, track_lunch_breaks: true, lunch_break_paid_minutes: 15 };

// ── server: the site under test, and the base under /__old/ ─────────────────────────────────────────────────────
const oldRoot = join(scratch, 'old'); mkdirSync(oldRoot);
if (OLD_INDEX) writeFileSync(join(oldRoot, 'index.html'), OLD_INDEX);
if (OLD_EMP) writeFileSync(join(oldRoot, 'employee.html'), OLD_EMP);
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon', '.webp': 'image/webp' };
const server = await new Promise((r) => { const s = createServer(async (q, res) => { try {
  let rel = decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  let base = ROOT;
  if (rel.startsWith('__old/')) { rel = rel.slice(6); if (['index.html', 'employee.html'].includes(rel)) base = oldRoot; }
  const f = normalize(join(base, rel));
  if (!f.startsWith(normalize(base)) || !(await stat(f)).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  createReadStream(f).pipe(res);
} catch { res.writeHead(404).end(); } }); s.listen(0, '127.0.0.1', () => r(s)); });
const URL0 = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();

// Runs the real generateReport() and the real exportReport() of a page, and returns what a person would see.
async function report(prefix, sc) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.goto(URL0 + prefix + 'index.html', { waitUntil: 'load' });
  const out = await page.evaluate(async (sc) => {
    window._demoMode = false;
    if (sc.lang) setLang(sc.lang);
    Sess.set({ id: 'a1', email: 'o@t.ca', status: 'active', role: sc.manager ? 'manager' : 'admin', token: 't' }, false);
    C.companies = [sc.co]; C.sites = sc.sites; C.employees = sc.emps; C.punches = sc.punches;
    Ctx.set({ co: { id: 'co1', name: 'Test Co' }, site: { id: 's1', name: 'Plateau' } });
    window.isPaidCompany = () => true; window.isCurrentCompanyPaid = () => true;
    // The company-wide read, as the live page does it (every employee of the company, the site filter is the page's).
    window.fetchPunchRange = async () => sc.punches.slice();
    window.generateVisitorReport = () => {};
    window.getEmpStatus = () => ({ last: null });
    DB.all = async () => [];
    managerSiteIds = sc.manager || null;
    // Exports: capture what the page hands to the CSV blob, SheetJS and jsPDF.
    window.__csvP = null; window.__aoa = null; window.__pdf = [];
    URL.createObjectURL = (blob) => { window.__csvP = blob.text(); return 'blob:stub'; };
    HTMLAnchorElement.prototype.click = function () {};
    window.XLSX = { utils: { book_new: () => ({}), aoa_to_sheet: (aoa) => { window.__aoa = JSON.parse(JSON.stringify(aoa)); return {}; }, book_append_sheet() {} }, writeFile() {} };
    window.jspdf = { jsPDF: function () { return { setFontSize() {}, setFont() {}, text() {}, setTextColor() {}, save() {},
      autoTable(o) { window.__pdf.push(JSON.parse(JSON.stringify(o))); this.lastAutoTable = { finalY: 100 }; } }; } };
    document.getElementById('reportStart').value = sc.start; document.getElementById('reportEnd').value = sc.end;
    const sel = document.getElementById('reportCompany'); sel.innerHTML = '<option value="co1">Test Co</option>'; sel.value = 'co1';
    const ss = document.getElementById('reportSite');
    ss.innerHTML = '<option value="all">All</option>' + sc.sites.map((s) => `<option value="${s.id}">${s.name}</option>`).join(''); ss.value = sc.siteId || 'all';
    const inc = document.getElementById('reportInclInactive'); if (inc) inc.checked = !!sc.inclInactive;
    loadReportEmps();
    // What the user does with the boxes: a real change event, as a click makes.
    const tick = (id, v) => { const b = [...document.querySelectorAll('.emp-check')].find((c) => c.value === id); if (b) { b.checked = v; b.dispatchEvent(new Event('change', { bubbles: true })); } };
    for (const id of sc.tickThenUntick || []) { tick(id, true); tick(id, false); }
    await generateReport();
    for (const id of sc.untickAfter || []) tick(id, false);
    if (sc.untickAfter || sc.regenerate) await generateReport();
    const txt = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
    const head = [...document.querySelectorAll('#reportHeadRow th')].map(txt);
    const body = [...document.querySelectorAll('#reportTableBody tr')].map((tr) => ({
      cells: [...tr.children].map(txt), span: [...tr.children].reduce((n, td) => n + (Number(td.getAttribute('colspan')) || 1), 0) }));
    const stats = [...document.querySelectorAll('#reportStats .stat-card')].map((c) => ({ lbl: txt(c.querySelector('.lbl')), val: txt(c.querySelector('.val')) }));
    const cards = [...document.querySelectorAll('#reportCardsContainer .mobile-card-row')].map((c) => ({
      title: txt(c.querySelector('.mc-name')), rows: [...c.querySelectorAll('.mc-row')].map((r) => [...r.children].map(txt)) }));
    const note = document.getElementById('reportInactiveNote');
    const checks = [...document.querySelectorAll('#empCheckList .emp-check')].map((c) => ({ id: c.value, on: c.checked }));
    const subs = reportData.filter((r) => r.isSubtotal).map((r) => ({ empId: r.empId, name: r.empName, label: r.subtotalLabel, hours: r.hours, ot: r.otHours }));
    const siteTotals = reportData.filter((r) => r.isSiteTotal).map((r) => ({ site: r.siteName, hours: r.hours, ot: r.otHours }));
    const html = { head: document.getElementById('reportHeadRow').innerHTML, body: document.getElementById('reportTableBody').innerHTML,
      cards: document.getElementById('reportCardsContainer').innerHTML, stats: document.getElementById('reportStats').innerHTML };
    exportReport('csv'); const csv = window.__csvP ? await window.__csvP : null;
    exportReport('excel'); const aoa = window.__aoa;
    exportReport('pdf'); const pdf = window.__pdf;
    const act = buildActShifts(sc.punches, new Date('2026-12-20T12:00:00').getTime()).filter((s) => s.state === 'done').reduce((a, s) => a + s.hours, 0);
    const missing = typeof __missingI18n === 'function' ? __missingI18n().filter((k) => /^reports\./.test(k)) : [];
    return { head, body, stats, cards, note: note ? { shown: note.style.display !== 'none', html: note.innerHTML, text: txt(note) } : null,
      checks, subs, siteTotals, html, csv, aoa, pdf, act, missing };
  }, sc);
  await page.close();
  return { ...out, errs };
}
function parseCsv(t) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < (t || '').length; i++) {
    const c = t[i];
    if (q) { if (c === '"') { if (t[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const scBase = (extra) => ({ co: CO, sites: SITES, emps: [ANN], punches: [], start: '2026-12-07', end: '2026-12-13', ...extra });
const OLD_HEADERS = ['Employee', 'Employee ID', 'Site', 'Date', 'Punch In', 'Punch Out', 'Reg Hours', 'OT Hours'];
const pdfMain = (r) => (r.pdf || [])[0] || { head: [[]], body: [] };
const pdfCell = (c) => (c && typeof c === 'object' ? c.content : c);

// ── B-4: overtime on, 5 x 9 h at 8/40: Reg 40, OT 5, Total 45 ────────────────────────────────────────────────────
console.log('\n── B-4: employee and site totals with overtime (5 x 9 h, 8/40)');
{
  const r = await report('', scBase({ punches: FIVE_BY_9 }));
  ok('no page error', !r.errs.length, r.errs.join(' | '));
  ok('screen: "Total Hours" is the last column, the others keep their places', r.head.at(-1) === 'Total Hours' && r.head[5] === 'Reg Hours' && r.head[6] === 'OT Hours' && r.head.length === 8, r.head.join('|'));
  const sub = r.body.find((x) => /Ann Lee — Total/.test(x.cells[0]));
  ok('screen: employee total reads Reg 40.00 / OT 5.00 / Total 45.00 (Total last)', sub && sub.cells[2] === '40.00' && sub.cells[3] === '5.00' && sub.cells.at(-1) === '45.00', JSON.stringify(sub && sub.cells));
  const site = r.body.find((x) => /Site Total/.test(x.cells[0]));
  ok('screen: site total reads Reg 40.00 / OT 5.00 / Total 45.00', site && site.cells[2] === '40.00' && site.cells[3] === '5.00' && site.cells.at(-1) === '45.00', JSON.stringify(site && site.cells));
  const rowRegs = r.body.filter((x) => /^\d{4}-/.test(x.cells[2] || '')).map((x) => x.cells);
  ok('screen: each day reads Reg 8.00 / OT 1.00 / Total 9.00', rowRegs.length === 5 && rowRegs.every((c) => c[5] === '8.00' && c[6] === '1.00' && c.at(-1) === '9.00'), JSON.stringify(rowRegs[0]));
  ok('screen: every row spans the full width (site heading included)', r.body.every((x) => x.span === r.head.length), JSON.stringify(r.body.map((x) => x.span)));
  ok('screen: headline hours 45.00, overtime 5.00', r.stats[1]?.val === '45.00' && r.stats.find((s) => /^Overtime/.test(s.lbl))?.val === '5.00', JSON.stringify(r.stats));
  const cSub = r.cards.find((c) => /Ann Lee — Total/.test(c.title));
  const cr = Object.fromEntries((cSub?.rows || []).map(([k, v]) => [k, v]));
  ok('phone card: employee total shows Regular 40.00 / Overtime 5.00 / Total 45.00', cr.Regular === '40.00' && cr.Overtime === '5.00' && cr.Total === '45.00', JSON.stringify(cSub));
  const cSite = r.cards.find((c) => /Site total|Site Total/.test(c.title));
  const cs = Object.fromEntries((cSite?.rows || []).map(([k, v]) => [k, v]));
  ok('phone card: site total shows Regular 40.00 / Overtime 5.00 / Total 45.00', cs.Regular === '40.00' && cs.Overtime === '5.00' && cs.Total === '45.00', JSON.stringify(cSite));
  const csv = parseCsv(r.csv);
  ok('CSV: the first eight headers are unchanged, "Total Hours" is last', JSON.stringify(csv[0].slice(0, 8)) === JSON.stringify(OLD_HEADERS) && csv[0].at(-1) === 'Total Hours' && csv[0].length === 9, csv[0].join('|'));
  const cSubRow = csv.find((x) => /Ann Lee — Total/.test(x[0]));
  ok('CSV: employee total Reg 40.00 / OT 5.00 / Total 45.00', cSubRow && cSubRow[6] === '40.00' && cSubRow[7] === '5.00' && cSubRow.at(-1) === '45.00', JSON.stringify(cSubRow));
  const cSiteRow = csv.find((x) => /SITE TOTAL/.test(x[0]));
  ok('CSV: site total Reg 40.00 / OT 5.00 / Total 45.00', cSiteRow && cSiteRow[6] === '40.00' && cSiteRow[7] === '5.00' && cSiteRow.at(-1) === '45.00', JSON.stringify(cSiteRow));
  ok('CSV: a worked day has Total 9.00, the site heading row has an empty Total', csv.some((x) => x[3] === WEEK[0] && x[6] === '8.00' && x.at(-1) === '9.00') && csv.find((x) => /=== SITE/.test(x[0]))?.at(-1) === '');
  ok('CSV: every row has as many cells as the header', csv.every((x) => x.length === csv[0].length));
  const xa = r.aoa || [];
  ok('Excel: same headers and the same employee total (40.00 / 5.00 / 45.00)', JSON.stringify(xa[0]) === JSON.stringify(csv[0]) && JSON.stringify(xa.find((x) => /Ann Lee — Total/.test(x[0]))) === JSON.stringify(cSubRow), JSON.stringify(xa[0]));
  const pm = pdfMain(r);
  ok('PDF: "Total Hrs" is the last column, the others keep their places', pm.head[0].at(-1) === 'Total Hrs' && pm.head[0][5] === 'Reg Hrs' && pm.head[0][6] === 'OT Hrs' && pm.head[0].length === 8, JSON.stringify(pm.head[0]));
  const pSub = pm.body.find((x) => /Ann Lee — Total/.test(pdfCell(x[0])));
  ok('PDF: employee total Reg 40.00 / OT 5.00 / Total 45.00', pSub && pdfCell(pSub[1]) === '40.00' && pdfCell(pSub[2]) === '5.00' && pdfCell(pSub.at(-1)) === '45.00', JSON.stringify(pSub && pSub.map(pdfCell)));
  const pSite = pm.body.find((x) => /Site Total/.test(pdfCell(x[0])));
  ok('PDF: site total Reg 40.00 / OT 5.00 / Total 45.00', pSite && pdfCell(pSite[1]) === '40.00' && pdfCell(pSite.at(-1)) === '45.00');
  ok('PDF: the site heading spans all 8 columns, the Total column is right-aligned', pm.body.find((x) => /SITE:/.test(pdfCell(x[0])))?.[0]?.colSpan === 8 && pm.columnStyles?.['7']?.halign === 'right', JSON.stringify(pm.columnStyles));
  ok('PDF: every row adds up to the 8 columns', pm.body.every((x) => x.reduce((n, c) => n + ((c && c.colSpan) || 1), 0) === 8));
  ok('no translation missing', !r.missing.length, r.missing.join(','));
  if (BASE_B4) {
    const o = await report('__old/', scBase({ punches: FIVE_BY_9 }));
    const oc = parseCsv(o.csv).find((x) => /Ann Lee — Total/.test(x[0]));
    ok('base: the employee total printed 45.00 under "Reg Hours" (the bug), with no Total column', oc && oc[6] === '45.00' && oc.length === 8, JSON.stringify(oc));
  }
}
// Evening hours and labels on as well: the Total column still comes last, every existing column stays where it was.
{
  const co = { ...CO, evening_start: '18:00', evening_end: '23:00', evening_days: [1, 2, 3, 4, 5] };
  const punches = WEEK.flatMap((d) => shift('e1', d, '12:00:00', '21:00:00', { label_id: 'L1' }));
  const r = await report('', scBase({ co, punches }));
  ok('with evening hours and labels: no page error', !r.errs.length, r.errs.join(' | '));
  ok('with evening hours and labels: screen columns end with Evening, then Total', r.head.at(-2) === 'Evening Hrs' && r.head.at(-1) === 'Total Hours' && r.body.every((x) => x.span === r.head.length), r.head.join('|'));
  const csv = parseCsv(r.csv);
  ok('with evening hours and labels: CSV ends with Evening Hrs, Total Hours', csv[0].at(-2) === 'Evening Hrs' && csv[0].at(-1) === 'Total Hours' && csv[0][3] === 'Label', csv[0].join('|'));
  const pm = pdfMain(r);
  ok('with evening hours and labels: PDF ends with Evening Hrs, Total Hrs, every row spans 10', pm.head[0].at(-2) === 'Evening Hrs' && pm.head[0].at(-1) === 'Total Hrs' && pm.head[0].length === 10 && pm.body.every((x) => x.reduce((n, c) => n + ((c && c.colSpan) || 1), 0) === 10) && pm.columnStyles?.['9']?.halign === 'right', JSON.stringify(pm.head[0]));
}

// ── overtime off: the report, the cards and every export are what the base produces ─────────────────────────────
console.log('\n── overtime off, rounding off, no paid break: identical to the base');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// The look refresh (app colours and sizes) rewrote inline style values so that they follow the colour set of the admin
// screens, and put three badges in sentence case. None of that is a number. Both sides are brought to one spelling
// before the comparison, so a change in a figure, a row, a column, a class or any other style still fails.
const look = (h) => String(h)
  .replace(/var\(--f-num,('DM Mono',monospace)\)/g, '$1')
  .replace(/text-transform:var\(--caps,uppercase\)/g, 'text-transform:uppercase')
  .replace(/letter-spacing:calc\(var\(--caps-on,1\) \* ([^)]+)\)/g, 'letter-spacing:$1')
  .replace(/rgba\(var\(--accent-rgb,79,142,247\),/g, 'rgba(79,142,247,')
  .replace(/(<span class="(?:manual|break)-badge"[^>]*>)([^<]*)(<\/span>)/g, (m, a, t, z) => a + t.toLowerCase() + z);
const firstDiff = (a, b) => { a = look(a); b = look(b); let i = 0; while (i < a.length && a[i] === b[i]) i++; return i >= a.length && a.length === b.length ? '' : `new …${a.slice(Math.max(0, i - 60), i + 90)}… | base …${b.slice(Math.max(0, i - 60), i + 90)}…`; };
async function controlSame(name, sc) {
  const n = await report('', sc);
  ok(`${name}: no page error`, !n.errs.length, n.errs.join(' | '));
  ok(`${name}: no Total column`, !n.head.includes('Total Hours') && !(parseCsv(n.csv)[0] || []).includes('Total Hours'));
  if (!HAVE_BASE) return n;
  const o = await report('__old/', sc);
  ok(`${name}: screen table identical to the base (same markup)`, look(n.html.head) === look(o.html.head) && look(n.html.body) === look(o.html.body), firstDiff(n.html.head, o.html.head) || firstDiff(n.html.body, o.html.body));
  ok(`${name}: phone cards and headline identical to the base`, look(n.html.cards) === look(o.html.cards) && look(n.html.stats) === look(o.html.stats), firstDiff(n.html.cards, o.html.cards) || firstDiff(n.html.stats, o.html.stats));
  ok(`${name}: CSV identical to the base`, n.csv === o.csv);
  ok(`${name}: Excel rows identical to the base`, same(n.aoa, o.aoa));
  ok(`${name}: PDF table identical to the base`, same(n.pdf, o.pdf));
  return n;
}
{
  const n = await controlSame('5 x 9 h, overtime off', scBase({ co: { ...CO, track_overtime: false }, punches: FIVE_BY_9 }));
  ok('5 x 9 h, overtime off: the employee total is 45.00 regular', parseCsv(n.csv).find((x) => /Ann Lee — Total/.test(x[0]))?.[6] === '45.00');
  // track_overtime NULL is off too
  await controlSame('5 x 9 h, overtime NULL', scBase({ co: { ...CO, track_overtime: null }, punches: FIVE_BY_9 }));
}

// ── B-8: two "Alex Roy" at two sites ─────────────────────────────────────────────────────────────────────────────
console.log('\n── B-8: same name at two sites');
{
  const emps = [EMP('a1x', 'Alex Roy', 's1'), EMP('a2x', 'Alex Roy', 's2')];
  const punches = [...shift('a1x', MON, '08:00:00', '18:00:00'), ...shift('a2x', MON, '08:00:00', '14:00:00', { site_id: 's2' })];
  const sc = scBase({ co: { ...CO, track_overtime: false }, emps, punches });
  const r = await report('', sc);
  ok('no page error', !r.errs.length, r.errs.join(' | '));
  const st = Object.fromEntries(r.siteTotals.map((s) => [s.site, s.hours]));
  ok('site totals: Plateau 10, Vieux-Port 6', near(st.Plateau, 10) && near(st['Vieux-Port'], 6), JSON.stringify(st));
  ok('headline hours 16.00', r.stats[1]?.val === '16.00', JSON.stringify(r.stats[1]));
  ok('each subtotal carries its own employee id', same(r.subs.map((s) => s.empId), ['a1x', 'a2x']), JSON.stringify(r.subs));
  const csvSites = parseCsv(r.csv).filter((x) => /SITE TOTAL/.test(x[0])).map((x) => x[6]);
  ok('CSV: site totals 10.00 and 6.00', same(csvSites, ['10.00', '6.00']), JSON.stringify(csvSites));
  if (BASE_B8) {
    const o = await report('__old/', sc);
    ok('base: the second site counted both people (10 + 16, headline 26: the bug)', o.stats[1]?.val === '26.00', JSON.stringify(o.stats[1]));
  }
}

// ── B-5: the paid part of a break from rounded punch times ──────────────────────────────────────────────────────
console.log('\n── B-5: paid break, rounding on: Reports = Activity = portal = payroll email');
async function portal(prefix, punches, co) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.goto(URL0 + prefix + 'employee.html', { waitUntil: 'load' });
  const out = await page.evaluate(async ({ punches, co }) => {
    _session = { token: 't' };
    rpc = async (name) => name === 'portal_get_punches'
      ? punches.map((p) => ({ id: p.id, type: p.type, punch_date: p.punch_date, punch_time: p.punch_time, punched_at: p.punched_at, site_name: 'Plateau',
        label_id: null, label_name: null, label_color: null, is_break: p.is_break, is_switch: p.is_switch }))
      : [];
    window._empCoPayroll = co;
    await loadPeriodData({ start: '2026-12-07', end: '2026-12-13' });
    const cards = [...document.querySelectorAll('#statsRow .stat-card')];
    const val = (k) => { const c = cards.find((x) => x.getAttribute('data-stat') === k); return c ? c.querySelector('.stat-val').textContent.trim() : null; };
    return { vals: cards.map((c) => c.querySelector('.stat-val').textContent.trim()), labels: cards.map((c) => (c.querySelector('.stat-label') || {}).textContent),
      total: val('total'), regular: val('regular'), overtime: val('overtime'), hasOtCard: !!cards.find((x) => x.getAttribute('data-stat') === 'overtime') };
  }, { punches, co });
  await page.close();
  return { ...out, errs };
}
// The portal reads the company through portal_get_company_payroll: paid minutes are already 0 when breaks are not tracked.
const portalCo = (co) => ({ payroll_frequency: co.payroll_frequency, week_start: co.week_start, track_overtime: co.track_overtime, ot_daily_hours: co.ot_daily_hours,
  ot_weekly_hours: co.ot_weekly_hours, punch_rounding: co.punch_rounding, lunch_break_paid_minutes: co.track_lunch_breaks ? co.lunch_break_paid_minutes : 0, forgot_out_hours: co.forgot_out_hours });
const num = (s) => parseFloat(String(s).replace(',', '.').replace(/[^\d.\-]/g, ''));
for (const [name, punches, co, breakH] of [['S6 (break 12:07-12:35, round 15, 30 paid)', S6, CO_S6, '0.47h'], ['S7 (break 10:01-10:07, round 15, 15 paid)', S7, CO_S7, '0.10h']]) {
  const r = await report('', scBase({ co, punches }));
  ok(`${name}: no page error`, !r.errs.length, r.errs.join(' | '));
  ok(`${name}: report total 8.00`, near(r.subs[0]?.hours, 8), String(r.subs[0]?.hours));
  ok(`${name}: the break shown is the time taken (${breakH})`, r.subs[0]?.label.includes(`Break Time: ${breakH}`), r.subs[0]?.label);
  ok(`${name}: Activity total 8.00`, near(r.act, 8), String(r.act));
  const po = await portal('', punches, portalCo(co));
  ok(`${name}: portal total 8.0`, !po.errs.length && near(num(po.total), 8, 0.051), `${po.total} ${po.errs.join(' | ')}`);
  const t = sps.totalsForPunches(punches, { roundMin: co.punch_rounding, dailyCap: 8, weeklyCap: 40, weekStartsSunday: false, breakCapMinutes: co.lunch_break_paid_minutes, fixedRule: null, trackOvertime: true, periodEnd: '2026-12-13' });
  ok(`${name}: payroll email total 8.00`, near(t.total, 8), String(t.total));
  if (BASE_B5_REPORT) {
    const o = await report('__old/', scBase({ co, punches }));
    ok(`${name}: base report differed from the payroll email (the bug)`, !near(o.subs[0]?.hours, 8), String(o.subs[0]?.hours));
  }
  if (BASE_B5_ACT) {
    const o = await report('__old/', scBase({ co, punches }));
    ok(`${name}: base Activity differed from the payroll email (the bug)`, !near(o.act, 8), String(o.act));
  }
}
{
  // Rounding off: the rounded gap is the raw gap, nothing changes (28 paid minutes, exactly as before).
  const co = { ...CO_S6, punch_rounding: 0, track_overtime: false };
  const n = await controlSame('S6 with rounding off and a paid break', scBase({ co, punches: S6 }));
  const want = 4 + 7 / 60 + 3 + 25 / 60 + 28 / 60;
  ok('S6 with rounding off: report, Activity and payroll email agree on the raw minutes', near(n.subs[0]?.hours, want) && near(n.act, want)
    && near(sps.totalsForPunches(S6, { roundMin: 0, dailyCap: 8, weeklyCap: 40, weekStartsSunday: false, breakCapMinutes: 30, fixedRule: null, trackOvertime: false, periodEnd: '2026-12-13' }).total, want), `${n.subs[0]?.hours} / ${n.act}`);
}

// ── C-2: deactivated people with hours ──────────────────────────────────────────────────────────────────────────
console.log('\n── C-2: inactive employees with punches in the period');
{
  const emps = [ANN,
    EMP('e2', 'Gil <b>Gone</b>', 's1', { active: false }),     // inactive, worked: added (name escaped everywhere)
    EMP('e3', 'Old Otto', 's1', { active: false }),            // inactive, worked only before the period: not added
    EMP('e4', 'Una Untick', 's1', { active: false }),          // inactive, worked, but the user unticked the box
    EMP('e5', 'Mia Elsewhere', 's2', { active: false }),       // inactive, worked at a site a manager does not have
  ];
  const punches = [...shift('e1', MON, '08:00:00', '16:00:00'), ...shift('e2', addDays(MON, 1), '08:00:00', '12:00:00'),
    ...shift('e3', addDays(MON, -10), '08:00:00', '12:00:00'), ...shift('e4', addDays(MON, 2), '08:00:00', '11:00:00'),
    ...shift('e5', addDays(MON, 3), '08:00:00', '10:00:00', { site_id: 's2' })];
  const sc = scBase({ co: { ...CO, track_overtime: false }, emps, punches });
  const ids = (r) => r.subs.map((s) => s.empId);
  {
    const r = await report('', sc);
    ok('no page error', !r.errs.length, r.errs.join(' | '));
    ok('the inactive person who worked is in the report (owner company, all sites)', ids(r).includes('e2'), JSON.stringify(ids(r)));
    ok('their box is in the list and ticked', r.checks.some((c) => c.id === 'e2' && c.on), JSON.stringify(r.checks));
    ok('their total says "(inactive)"', /Gil <b>Gone<\/b> \(inactive\) — Total/.test(r.subs.find((s) => s.empId === 'e2')?.label || ''), r.subs.find((s) => s.empId === 'e2')?.label);
    ok('an inactive person with no punch in the period is not added', !ids(r).includes('e3') && !r.checks.some((c) => c.id === 'e3'));
    ok('the notice names who was added, as text', r.note?.shown && /Gil <b>Gone<\/b>/.test(r.note.text) && r.note.html.includes('Gil &lt;b&gt;Gone&lt;/b&gt;') && !/<b>/.test(r.note.html) && /Una Untick/.test(r.note.text) && /Mia Elsewhere/.test(r.note.text), r.note && r.note.html);
    ok('the name is escaped on screen and in the cards', !/<b>Gone/.test(r.html.body) && !/<b>Gone/.test(r.html.cards) && r.html.body.includes('Gil &lt;b&gt;Gone&lt;/b&gt;'));
    ok('the headline counts them (8 + 4 + 3 + 2 = 17)', r.stats[1]?.val === '17.00', JSON.stringify(r.stats[1]));
    ok('active people are not marked', !/Ann Lee \(inactive\)/.test(r.subs.map((s) => s.label).join(' ')));
  }
  {
    // The list shows inactive people (unticked by default); the user ticks and unticks Una: she stays out.
    const r = await report('', { ...sc, inclInactive: true, tickThenUntick: ['e4'] });
    ok('a box the user unticked stays out', !ids(r).includes('e4') && r.checks.some((c) => c.id === 'e4' && !c.on), JSON.stringify(r.checks));
    ok('…while the other one who worked is still added', ids(r).includes('e2') && !/Una Untick/.test(r.note?.text || ''), r.note && r.note.text);
  }
  {
    // Added once, then the user unticks the box and generates again: out, and no notice about them.
    const r = await report('', { ...sc, untickAfter: ['e2'] });
    ok('unticking an added person and generating again leaves them out', !ids(r).includes('e2') && !/Gil/.test(r.note?.text || ''), JSON.stringify(ids(r)));
  }
  {
    // Generating twice in a row does not add them twice.
    const r = await report('', { ...sc, regenerate: true });
    ok('generating again keeps one box and one total per person', r.checks.filter((c) => c.id === 'e2').length === 1 && r.subs.filter((s) => s.empId === 'e2').length === 1);
  }
  {
    // A manager of Plateau only: Mia (Vieux-Port) is never added, even though the company-wide read returns her punches.
    const r = await report('', { ...sc, manager: ['s1'] });
    ok('manager: no page error', !r.errs.length, r.errs.join(' | '));
    ok('manager: never adds someone outside their sites', !ids(r).includes('e5') && !r.checks.some((c) => c.id === 'e5') && !/Mia/.test(r.note?.text || '') && !/Mia/.test(r.csv || ''), JSON.stringify(ids(r)));
    ok('manager: still adds the inactive person at their own site', ids(r).includes('e2'));
  }
  {
    // Site filter: only that site's people.
    const r = await report('', { ...sc, siteId: 's1' });
    ok('site filter Plateau: adds Gil and Una, not Mia from Vieux-Port', same(ids(r), ['e1', 'e2', 'e4']), JSON.stringify(ids(r)));
  }
  if (BASE_C2) {
    const o = await report('__old/', sc);
    ok('base: the inactive person who worked was left out of the report (the bug)', !o.subs.some((s) => s.empId === 'e2' || /Gil/.test(s.label)), JSON.stringify(o.subs.map((s) => s.label)));
  }
  {
    // No inactive person with hours: no notice.
    const r = await report('', scBase({ punches: shift('e1', MON, '08:00:00', '16:00:00') }));
    ok('no inactive person with hours: no notice', r.note && !r.note.shown && r.note.html === '');
  }
}

// ── B-2: the portal with overtime tracking off ──────────────────────────────────────────────────────────────────
console.log('\n── B-2: employee portal, 5 x 12 h');
{
  const FIVE_BY_12 = WEEK.flatMap((d) => shift('e1', d, '07:00:00', '19:00:00'));
  const pc = portalCo(CO);
  for (const [name, co] of [['track_overtime false', { ...pc, track_overtime: false }], ['track_overtime NULL', { ...pc, track_overtime: null }],
    ['track_overtime missing', (({ track_overtime, ...rest }) => rest)(pc)]]) {
    const r = await portal('', FIVE_BY_12, co);
    ok(`${name}: no page error`, !r.errs.length, r.errs.join(' | '));
    ok(`${name}: no overtime card`, !r.hasOtCard && r.vals.length === 3, JSON.stringify(r.vals));
    ok(`${name}: Regular = Total = 60`, near(num(r.total), 60, 0.051) && near(num(r.regular), 60, 0.051), `${r.total} / ${r.regular}`);
  }
  {
    const r = await portal('', FIVE_BY_12, { ...pc, track_overtime: true });
    ok('track_overtime true: overtime card 20, regular 40, total 60', r.hasOtCard && near(num(r.overtime), 20, 0.051) && near(num(r.regular), 40, 0.051) && near(num(r.total), 60, 0.051), JSON.stringify(r.vals));
    const t = sps.totalsForPunches(FIVE_BY_12, { roundMin: 0, dailyCap: 8, weeklyCap: 40, weekStartsSunday: false, breakCapMinutes: 0, fixedRule: null, trackOvertime: true, periodEnd: '2026-12-13' });
    ok('track_overtime true: same as the payroll email (60 / 40 / 20)', near(t.total, 60) && near(t.regular, 40) && near(t.overtime, 20), `${t.total}/${t.regular}/${t.overtime}`);
  }
  {
    const t = sps.totalsForPunches(FIVE_BY_12, { roundMin: 0, dailyCap: 8, weeklyCap: 40, weekStartsSunday: false, breakCapMinutes: 0, fixedRule: null, trackOvertime: false, periodEnd: '2026-12-13' });
    ok('track_overtime off: the payroll email also says 60 regular, 0 overtime', near(t.regular, 60) && t.overtime === 0, `${t.regular}/${t.overtime}`);
  }
  if (BASE_B2) {
    const o = await portal('__old/', FIVE_BY_12, { ...pc, track_overtime: false });
    ok('base: the portal showed 20 h overtime for a company that does not track it (the bug)', o.vals.length === 4 && near(num(o.vals[2]), 20, 0.051), JSON.stringify(o.vals));
  }
}

// ── French ──────────────────────────────────────────────────────────────────────────────────────────────────────
console.log('\n── French labels');
{
  const r = await report('', scBase({ punches: FIVE_BY_9, lang: 'fr' }));
  ok('FR: no page error', !r.errs.length, r.errs.join(' | '));
  ok('FR: the last column is "Heures totales"', r.head.at(-1) === 'Heures totales', r.head.join('|'));
  const cSub = r.cards.find((c) => /Ann Lee — Total/.test(c.title));
  ok('FR: the phone card reads Régulières / Heures supp. / Total', !!cSub && cSub.rows.map((x) => x[0]).join('|').startsWith('Régulières|Heures supp.|Total'), JSON.stringify(cSub && cSub.rows));
  ok('FR: exports keep their English headers', parseCsv(r.csv)[0].at(-1) === 'Total Hours' && pdfMain(r).head[0].at(-1) === 'Total Hrs');
  ok('FR: no translation missing', !r.missing.length, r.missing.join(','));
  const emps = [ANN, EMP('e2', 'Gil Gone', 's1', { active: false })];
  const r2 = await report('', scBase({ co: { ...CO, track_overtime: false }, emps, punches: [...shift('e1', MON, '08:00:00', '16:00:00'), ...shift('e2', MON, '08:00:00', '12:00:00')], lang: 'fr' }));
  ok('FR: the inactive person is marked "(inactif)"', /Gil Gone \(inactif\) — Total/.test(r2.subs.find((s) => s.empId === 'e2')?.label || ''), r2.subs.map((s) => s.label).join(' | '));
  ok('FR: the notice is in French', /^Employés inactifs/.test(r2.note?.text || '') && /Gil Gone/.test(r2.note.text), r2.note && r2.note.text);
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
