// Fixed paid time per shift: the employee window. Growth owners set it; Starter sees it locked but can switch an
// existing rule off; managers see it read-only and their saves never carry it. The server refuses the same cases
// (secure-db diff-test group fixed-pay); this checks the page does not even send them.
//   cd tools && node fixed-hours-ui-test.mjs
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.json':'application/json','.ico':'image/x-icon'};
const server=await new Promise(r=>{const s=createServer(async(q,res)=>{try{
  const rel=decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/,'')||'index.html';
  const f=normalize(join(ROOT,rel));
  if(!f.startsWith(normalize(ROOT))||!(await stat(f)).isFile()){res.writeHead(404).end();return;}
  res.writeHead(200,{'Content-Type':MIME[extname(f).toLowerCase()]||'application/octet-stream','Cache-Control':'no-store'});
  createReadStream(f).pipe(res);}catch{res.writeHead(404).end();}});s.listen(0,'127.0.0.1',()=>r(s));});

let pass=0,fail=0;
const ok=(n,c,x='')=>{c?pass++:fail++;console.log(`  ${c?'PASS':'FAIL'}  ${n}${x?'  '+x:''}`);};

const browser=await chromium.launch();
const page=await browser.newPage({viewport:{width:1280,height:900}});
const errs=[]; page.on('pageerror',e=>errs.push(e.message));
// No request may leave the machine: the page must work from the stubs below.
await page.route(u=>!u.hostname.startsWith('127.0.0.1'),r=>r.abort());
await page.goto(`http://127.0.0.1:${server.address().port}/index.html`,{waitUntil:'domcontentloaded'});
await page.waitForFunction(()=>typeof saveEmployee==='function'&&typeof Sess==='object');

// Put the page in the state of `role` on `plan`, with one employee carrying `rule` (or none).
async function setup({plan,role='admin',rule=null}){
  await page.evaluate(a=>{
    window._demoMode=false;
    Sess.set({id:'a1',email:'o@t.ca',status:'active',role:a.role,plan:a.plan,token:'t'},false);
    C.companies=[{id:'co1',name:'Acme',admin_id:'a1'}];
    C.sites=[{id:'s1',name:'S',company_id:'co1'}];
    C.employees=[{id:'e1',name:'Driver',company_id:'co1',site_id:'s1',pin:'1234',active:true,
      fixed_paid_minutes:a.rule?a.rule.minutes:null,fixed_paid_from:a.rule?a.rule.from:null}];
    C.punches=[];
    Ctx.set({co:{id:'co1',name:'Acme'},site:{id:'s1',name:'S'}});
    window.__writes=[]; window.__confirms=0;
    DB.update=async(tbl,f,body)=>{window.__writes.push({op:'update',tbl,body});return [body];};
    DB.insert=async(tbl,body)=>{window.__writes.push({op:'insert',tbl,body});return [{id:'e2',...body}];};
    window.uiConfirm=async()=>{window.__confirms++;return true;};
    window.renderEmployees=()=>{}; window.renderSitesAdmin=()=>{};
    window.uploadImage=async()=>null;
  },{plan,role,rule});
}
const st=()=>page.evaluate(()=>{
  const g=id=>document.getElementById(id);
  const vis=el=>!!el&&el.style.display!=='none';
  return { row:vis(g('empFixedRow')), on:g('empFixedThumb').style.left==='20px', fields:vis(g('empFixedFields')),
    lock:vis(g('empFixedLock')), mgr:vis(g('empFixedMgr')), disabled:g('empFixedMinutes').disabled,
    minutes:g('empFixedMinutes').value, from:g('empFixedFrom').value, msg:g('empModalMsg').textContent };
});
const save=()=>page.evaluate(async()=>{await saveEmployee();return {writes:window.__writes,confirms:window.__confirms};});
const hasKeys=b=>b&&('fixed_paid_minutes' in b||'fixed_paid_from' in b);
const today=await page.evaluate(()=>new Date().toLocaleDateString('en-CA'));

for(const lang of ['en','fr']){
  console.log(`\n── ${lang.toUpperCase()} ────────────────────────────────`);
  await page.evaluate(l=>setLang(l),lang);

  // Growth owner turns it on for an existing employee.
  await setup({plan:'growth'});
  await page.evaluate(()=>editEmployee('e1'));
  let s=await st();
  ok('Growth owner: the row shows, off, fields hidden', s.row&&!s.on&&!s.fields&&!s.mgr);
  await page.evaluate(()=>toggleEmpFixedOpt());
  s=await st();
  ok('...switching it on shows 60 minutes from today', s.on&&s.fields&&s.minutes==='60'&&s.from===today, `${s.minutes} ${s.from}`);
  await page.evaluate(()=>{document.getElementById('empFixedFrom').value='2026-12-01';});
  let r=await save();
  ok('...save sends the rule', r.writes.length===1&&r.writes[0].body.fixed_paid_minutes===60&&r.writes[0].body.fixed_paid_from==='2026-12-01', JSON.stringify(r.writes[0]?.body));
  ok('...after the recalculation warning', r.confirms===1);

  // Growth owner edits the name only: the rule is not sent and nothing is asked.
  await setup({plan:'growth',rule:{minutes:60,from:'2026-12-01'}});
  await page.evaluate(()=>{editEmployee('e1');document.getElementById('empName').value='Driver B';});
  s=await st();
  ok('Growth owner, employee with a rule: shown on, 60 from 2026-12-01', s.on&&s.minutes==='60'&&s.from==='2026-12-01');
  r=await save();
  ok('...a save of another field does not carry the rule', r.writes.length===1&&!hasKeys(r.writes[0].body)&&r.confirms===0);

  // Growth owner changes the minutes.
  await setup({plan:'growth',rule:{minutes:60,from:'2026-12-01'}});
  await page.evaluate(()=>{editEmployee('e1');document.getElementById('empFixedMinutes').value='90';});
  r=await save();
  ok('...changing the minutes sends both fields', r.writes[0]?.body.fixed_paid_minutes===90&&r.writes[0]?.body.fixed_paid_from==='2026-12-01'&&r.confirms===1);

  // Out-of-range values are refused before anything is written.
  for(const bad of ['4','721','59.5','']){
    await setup({plan:'growth'});
    await page.evaluate(v=>{editEmployee('e1');toggleEmpFixedOpt();document.getElementById('empFixedMinutes').value=v;},bad);
    r=await save(); s=await st();
    ok(`...minutes "${bad}" refused with a message`, r.writes.length===0&&s.msg.length>0, s.msg.slice(0,60));
  }
  await setup({plan:'growth'});
  await page.evaluate(()=>{editEmployee('e1');toggleEmpFixedOpt();document.getElementById('empFixedFrom').value='';});
  r=await save();
  ok('...a missing start date refused', r.writes.length===0);

  // A new employee with the rule: written with the insert, no recalculation warning (nothing to recalculate).
  await setup({plan:'growth'});
  await page.evaluate(()=>{openAddEmpModal();document.getElementById('empName').value='New';document.getElementById('empPin').value='4321';toggleEmpFixedOpt();});
  r=await save();
  ok('Growth owner, new employee: the insert carries the rule, no warning', r.writes[0]?.op==='insert'&&r.writes[0].body.fixed_paid_minutes===60&&r.confirms===0, JSON.stringify(r.writes[0]?.body?.fixed_paid_from));

  // Starter: locked.
  await setup({plan:'starter'});
  await page.evaluate(()=>{editEmployee('e1');toggleEmpFixedOpt();});
  s=await st();
  ok('Starter owner: switching it on shows the lock and stays off', s.lock&&!s.on&&!s.fields);
  r=await save();
  ok('...and the save carries no rule', r.writes.length===1&&!hasKeys(r.writes[0].body));
  await setup({plan:'free'});
  await page.evaluate(()=>{editEmployee('e1');toggleEmpFixedOpt();});
  s=await st();
  ok('Free owner: locked the same way', s.lock&&!s.on);

  // Starter with a rule kept from Growth: an ordinary save leaves it alone; switching it off is allowed.
  await setup({plan:'starter',rule:{minutes:60,from:'2026-12-01'}});
  await page.evaluate(()=>{editEmployee('e1');document.getElementById('empName').value='Driver C';});
  r=await save();
  ok('Starter, kept rule: an ordinary save does not send it (the server would refuse)', r.writes.length===1&&!hasKeys(r.writes[0].body));
  await setup({plan:'starter',rule:{minutes:60,from:'2026-12-01'}});
  await page.evaluate(()=>{editEmployee('e1');toggleEmpFixedOpt();});
  r=await save();
  ok('...switching it off sends nulls', r.writes[0]?.body.fixed_paid_minutes===null&&r.writes[0]?.body.fixed_paid_from===null&&r.confirms===1);

  // Manager: read-only.
  await setup({plan:'growth',role:'manager',rule:{minutes:60,from:'2026-12-01'}});
  await page.evaluate(()=>editEmployee('e1'));
  s=await st();
  ok('Manager, employee with a rule: shown read-only with the note', s.row&&s.on&&s.mgr&&s.disabled);
  await page.evaluate(()=>{toggleEmpFixedOpt();document.getElementById('empName').value='Driver D';});
  s=await st();
  ok('...the switch does nothing', s.on);
  r=await save();
  ok('...a save never carries the rule', r.writes.length===1&&!hasKeys(r.writes[0].body)&&r.confirms===0);
  await setup({plan:'growth',role:'manager'});
  await page.evaluate(()=>{editEmployee('e1');document.getElementById('empFixedThumb').style.left='20px';document.getElementById('empFixedMinutes').value='60';document.getElementById('empFixedFrom').value='2026-12-01';});
  r=await save();
  ok('Manager who forces the switch on in the page: still not sent (and the server refuses it)', r.writes.length===1&&!hasKeys(r.writes[0].body));
  await setup({plan:'growth',role:'manager'});
  await page.evaluate(()=>editEmployee('e1'));
  s=await st();
  ok('Manager, employee without a rule: the row is hidden', !s.row);
}

// Really on screen, not only display!='none' on the row itself: the row once sat inside the email section, so an
// employee with "Enable email" off (no address) never showed it (a delivery customer, 2026-12-21).
{
  const shown=()=>page.evaluate(()=>{const el=document.getElementById('empFixedRow');
    return !!el&&el.checkVisibility()&&el.getBoundingClientRect().height>0;});
  await setup({plan:'growth'});
  await page.evaluate(()=>editEmployee('e1'));
  ok('Employee without email: the row is really visible', await shown());
  await page.evaluate(()=>{setEmailToggle(true);setEmailToggle(false);});
  ok('...and stays visible after the email switch goes on and off', await shown());
  await page.evaluate(()=>{C.employees[0].email='d@t.ca';C.employees[0].send_report=true;editEmployee('e1');});
  ok('Employee with email on: still visible', await shown());
}

ok('no page errors', errs.length===0, errs.slice(0,3).join(' | '));
await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
