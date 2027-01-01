// Stored-XSS regression test (security audit 2026-11-01, task 3). Text written by OTHER users (a join
// request, a kiosk punch name, a missed-punch request, a site / company / employee name set by a
// manager or co-admin) must never become markup or script in the viewer's browser, and the delete
// buttons must hand the hostile name to confirmDelete() as plain text instead of letting it break out
// of the inline handler. The network is stubbed; the real index.html renders the real tables.
//
// APP_ROOT=<dir> runs the same checks against another copy of the site (to prove the test fails on
// the code before the fix).
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize, resolve } from 'node:path';

const ROOT = process.env.APP_ROOT ? resolve(process.env.APP_ROOT) : join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.json':'application/json','.ico':'image/x-icon'};
const server=await new Promise(r=>{const s=createServer(async(q,res)=>{try{
  const rel=decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/,'')||'index.html';
  const f=normalize(join(ROOT,rel));
  if(!f.startsWith(normalize(ROOT))||!(await stat(f)).isFile()){res.writeHead(404).end();return;}
  res.writeHead(200,{'Content-Type':MIME[extname(f).toLowerCase()]||'application/octet-stream','Cache-Control':'no-store'});
  createReadStream(f).pipe(res);}catch{res.writeHead(404).end();}});s.listen(0,'127.0.0.1',()=>r(s));});
const BASE=`http://127.0.0.1:${server.address().port}`;

let pass=0,fail=0;
const ok=(n,c,x='')=>{c?pass++:fail++;console.log(`  ${c?'PASS':'FAIL'}  ${n}${x?'  '+x:''}`);};

// Payloads: tag injection, attribute breakout, JS string breakout, script close.
const P_TAG   = '<img src=x onerror="window.__xss=(window.__xss||0)+1">';
const P_ATTR  = '"><img src=x onerror="window.__xss=(window.__xss||0)+1">';
const P_JS    = "x');window.__xss=(window.__xss||0)+1;//";
const P_MIX   = "a\\'b\"c</script><svg onload=\"window.__xss=(window.__xss||0)+1\"> 'q' \\";
const NAMES = { tag:P_TAG, attr:P_ATTR, js:P_JS, mix:P_MIX };

const browser=await chromium.launch();
const ctx=await browser.newContext({viewport:{width:1280,height:900}});
await ctx.addInitScript(()=>{
  try{ localStorage.setItem('pc_sess',JSON.stringify({id:'00000000-0000-4000-8000-0000000000aa',name:'Owner',email:'owner@example.test',role:'admin',plan:'free',token:'tok-test'})); }catch(_){}
});
const page=await ctx.newPage();
const errs=[]; page.on('pageerror',e=>errs.push(e.message));
page.on('dialog',d=>d.dismiss().catch(()=>{}));
await page.route('**/*', route=>{
  const u=route.request().url();
  if(u.startsWith(BASE)) return route.continue();
  if(/\.js(\?|$)/.test(u)) return route.fulfill({status:200,contentType:'text/javascript',body:''});
  if(/\.css(\?|$)|fonts\./.test(u)) return route.fulfill({status:200,contentType:'text/css',body:''});
  return route.fulfill({status:200,contentType:'application/json',headers:{'access-control-allow-origin':'*'},body:'[]'});
});
await page.goto(BASE+'/index.html',{waitUntil:'load'});
await page.waitForTimeout(800);

// Common stubs, then a helper that runs one renderer and reports what landed in the DOM.
await page.evaluate(()=>{
  window.__xss=0;
  window.refreshCache=async()=>{};
  window.loadAllWorkLabels=async()=>{};
  window.loadActivityVisitors=()=>{};
  window.ensureManagerSiteIds=async()=>{};
  window.__cd=[];
  window.confirmDelete=function(){ window.__cd.push([...arguments]); };
});

async function settle(){ await page.waitForTimeout(350); }
async function xssCount(){ return page.evaluate(()=>window.__xss||0); }
async function injected(sel){
  // any element that only a payload could have produced inside `sel`
  return page.evaluate(s=>{
    const root=document.querySelector(s); if(!root) return -1;
    return root.querySelectorAll('img[src="x"], svg[onload], img[onerror], [onerror], [onload]').length;
  },sel);
}

for(const [k,pl] of Object.entries(NAMES)){
  console.log(`\n== payload: ${k}`);

  // 1. Super admin: join requests table (requester_name, requester_email, target_admin_email)
  await page.evaluate(pl=>{
    window.__xss=0;
    DB.all=async(t)=> t==='join_requests'
      ? [{id:'11111111-1111-4111-8111-111111111111',requester_id:'22222222-2222-4222-8222-222222222222',requester_name:pl,requester_email:pl,target_admin_email:pl,created_at:new Date().toISOString(),status:'pending'}]
      : [];
    document.getElementById('joinRequestsSection').style.display='none';
  },pl);
  await page.evaluate(()=>renderJoinRequests());
  await settle();
  ok(`join requests: no markup injected (${k})`, (await injected('#joinRequestsBody'))===0 && (await injected('#joinReqCardsContainer'))<=0);
  ok(`join requests: payload shown as text (${k})`, await page.evaluate(p=>document.querySelector('#joinRequestsBody td')?.textContent===p,pl));
  ok(`join requests: approve button id is inert (${k})`, await page.evaluate(()=>{const b=document.querySelector('#joinRequestsBody .btn-primary');return !!b && /^approveJoinRequest\('[0-9a-f-]+','[0-9a-f-]+'\)$/.test(b.getAttribute('onclick'));}));

  // 2. Activity table: punches.emp_name (written through the kiosk), plus company and site names
  await page.evaluate(pl=>{
    window.__xss=0;
    const co={id:'c0000000-0000-4000-8000-000000000001',name:pl,admin_id:'a',week_start:'monday',payroll_frequency:'biweekly'};
    const site={id:'50000000-0000-4000-8000-000000000001',company_id:co.id,name:pl,description:pl};
    const emp={id:'e0000000-0000-4000-8000-000000000001',company_id:co.id,site_id:site.id,name:pl,emp_code:pl,dept:pl,email:pl,active:true,pin:'1234'};
    const today=new Date().toLocaleDateString('en-CA');
    C={companies:[co],sites:[site],employees:[emp],punches:[{id:'b0000000-0000-4000-8000-000000000001',company_id:co.id,site_id:site.id,emp_id:emp.id,emp_name:pl,type:'IN',punch_date:today,punch_time:'09:00:00',punched_at:new Date().toISOString(),is_manual:false,source:'kiosk'}],coAdmins:[]};
    Ctx.set({co:{id:co.id,name:co.name},site:null});
    DB.all=async()=>[];
  },pl);
  await page.evaluate(()=>{ const s=document.getElementById('actPeriod'); if(s) s.value='custom'; const a=document.getElementById('actStart'); if(a) a.value=new Date(Date.now()-864e5*2).toLocaleDateString('en-CA'); const b=document.getElementById('actEnd'); if(b) b.value=new Date(Date.now()+864e5).toLocaleDateString('en-CA'); });
  await page.evaluate(()=>loadActivityPage());
  await settle();
  ok(`activity table: no markup injected (${k})`, (await injected('#activityBody'))===0);
  ok(`activity table: emp_name shown as text (${k})`, await page.evaluate(p=>[...document.querySelectorAll('#activityBody tr')].some(tr=>tr.textContent.includes(p)),pl));
  ok(`activity filters: no markup injected (${k})`, (await injected('#actEmpFilter'))===0 && (await injected('#actCoFilter'))===0);

  // 3. Missed-punch table (kiosk-written emp_name, reason)
  await page.evaluate(pl=>{
    window.__xss=0;
    DB.all=async(t)=> t==='missed_punch_requests'
      ? [{id:'d0000000-0000-4000-8000-000000000001',company_id:C.companies[0].id,site_id:C.sites[0].id,emp_id:C.employees[0].id,emp_name:pl,type:'IN',requested_date:'2026-10-01',requested_time:'09:00:00',reason:pl,status:'pending',created_at:new Date().toISOString()}]
      : [];
  },pl);
  await page.evaluate(()=>renderMissedPunchRequests());
  await settle();
  const mp=await page.evaluate(()=>{ let n=0; document.querySelectorAll('.missedPunchSection').forEach(s=>{ n+=s.querySelectorAll('img[src="x"], svg[onload], [onerror], [onload]').length; }); return n; });
  ok(`missed punch table: no markup injected (${k})`, mp===0);
  ok(`missed punch table: emp_name shown as text (${k})`, await page.evaluate(p=>[...document.querySelectorAll('.missedPunchSection')].some(s=>s.textContent.includes(p)),pl));

  // 4. Delete buttons: site, employee, company (inline handler string breakout)
  await page.evaluate(()=>{ window.__cd=[]; });
  await page.evaluate(()=>loadSitesPage());
  await settle();
  await page.evaluate(()=>{ const b=[...document.querySelectorAll('#sitesGrid button')].find(x=>/confirmDelete\(/.test(x.getAttribute('onclick')||'')); if(b) b.click(); });
  await page.evaluate(()=>renderSitesAdmin());
  await settle();
  await page.evaluate(()=>{ const b=[...document.querySelectorAll('#siteListAdmin button')].find(x=>/confirmDelete\(/.test(x.getAttribute('onclick')||'')); if(b) b.click(); });
  await page.evaluate(()=>renderEmployees());
  await settle();
  // Employees: Delete sits behind the three dots (table rows and phone rows); the menu is built from the id and
  // hands the name over as a value, so open each menu and press its Delete. No handler may carry the name itself.
  const empMenus=await page.evaluate(()=>{ let n=0; document.querySelectorAll('#empTableBody .emp-more, #empCardsContainer .emp-pmore').forEach(b=>{ b.click(); const d=document.querySelector('.pop-menu button.danger'); if(d){ n++; d.click(); } }); return { n, left:document.querySelectorAll('.pop-menu').length, inline:[...document.querySelectorAll('#empTableBody [onclick], #empCardsContainer [onclick]')].filter(x=>/confirmDelete\(/.test(x.getAttribute('onclick'))).length }; });
  ok(`employees: Delete is reached through the row menu, and no inline handler carries a name (${k})`, empMenus.n>=2 && empMenus.left===0 && empMenus.inline===0, JSON.stringify(empMenus));
  await page.evaluate(()=>loadCompaniesPage());
  await settle();
  await page.evaluate(()=>{ const b=[...document.querySelectorAll('#companyGrid button')].find(x=>/confirmDelete\(/.test(x.getAttribute('onclick')||'')); if(b) b.click(); });
  const cd=await page.evaluate(()=>window.__cd);
  const byType=t=>cd.filter(c=>c[0]===t);
  ok(`delete site: handler receives the exact name (${k})`, byType('site').length>=1 && byType('site').every(c=>c[2]===pl), `calls=${byType('site').length}`);
  ok(`delete employee: handler receives the exact name (${k})`, byType('emp').length>=1 && byType('emp').every(c=>c[2]===pl), `calls=${byType('emp').length}`);
  ok(`delete company: handler receives the exact name (${k})`, byType('company').length>=1 && byType('company').every(c=>c[2]===pl), `calls=${byType('company').length}`);
  ok(`site, employee and company lists: nothing injected (${k})`,
    (await page.evaluate(()=>document.querySelectorAll('#sitesGrid [onerror], #sitesGrid img[src="x"], #siteListAdmin [onerror], #siteListAdmin img[src="x"], #empTableBody [onerror], #empTableBody img[src="x"], #empCardsContainer [onerror], #companyGrid [onerror], #companyGrid img[src="x"]').length))===0);

  await page.waitForTimeout(250);
  ok(`no payload script ran (${k})`, (await xssCount())===0, `window.__xss=${await xssCount()}`);
}

// Co-admin list (invitee name and email, with the resend / cancel / delete handlers)
console.log('\n== co-admin list');
{
  const hostile=P_JS;
  await page.evaluate(h=>{
    window.__xss=0;
    window.deleteCoAdmin=function(){ window.__cd.push(['coadmin',...arguments]); };
    window.cancelInvitation=function(){ window.__cd.push(['cancelinv',...arguments]); };
    window.resendCoAdminInvite=function(){ window.__cd.push(['resend',...arguments]); };
    window.__cd=[];
    const me={id:'00000000-0000-4000-8000-0000000000aa',name:'Owner',email:'owner@example.test',role:'admin',status:'active'};
    DB.all=async(t)=> t==='admins' ? [me,{id:'33333333-3333-4333-8333-333333333333',name:h,email:h,role:'admin',status:'active',parent_admin_id:me.id,created_at:new Date().toISOString()}]
      : t==='invitations' ? [{id:'44444444-4444-4444-8444-444444444444',email:h,role:'admin',status:'pending',token:'55555555-5555-4555-8555-555555555555',expires_at:new Date(Date.now()+864e5).toISOString(),created_at:new Date().toISOString()}] : [];
  },hostile);
  const fn=await page.evaluate(()=>typeof loadCoAdmins);
  if(fn==='function'){
    await page.evaluate(()=>loadCoAdmins()); await settle();
    await page.evaluate(()=>{ document.querySelectorAll('#coAdminsTableBody button, #coAdminCardsContainer button').forEach(b=>{ if(/deleteCoAdmin|cancelInvitation|resendCoAdminInvite/.test(b.getAttribute('onclick')||'')) b.click(); }); });
    const cds=await page.evaluate(()=>window.__cd);
    ok('co-admin list: handlers receive exact strings, nothing executed', cds.length>0 && cds.every(c=>c.slice(1).every((v,i)=> i===0 || v===''||v===P_JS)) && (await xssCount())===0, `calls=${cds.length}`);
  } else { ok('co-admin list renderer present', false); }
}

// Punch date and time (security review 2026-12-21, F1): punches.punch_date / punch_time are text columns that an
// owner, co-admin or manager could fill with markup before secure-db checked their shape. Every page that shows
// them must still treat them as text: dashboard, Activity (both views), Reports (table and cards), the add-punch
// messages and the employee portal.
console.log('\n== punch date and time');
for(const [k,pl] of Object.entries(NAMES)){
  const day0=new Date(Date.now()-864e5).toLocaleDateString('en-CA');
  const rows=(dateIn,timeIn,timeOut)=>{
    const at=new Date(Date.now()-864e5); at.setHours(9,0,0,0); const at2=new Date(at.getTime()+8*36e5);
    return [{id:'f0000000-0000-4000-8000-000000000001',company_id:'co1',site_id:'s1',site_name:'Plateau',emp_id:'e1',emp_name:'Ann',type:'IN',punch_date:dateIn,punch_time:timeIn,punched_at:at.toISOString(),is_manual:true,source:'admin'},
            {id:'f0000000-0000-4000-8000-000000000002',company_id:'co1',site_id:'s1',site_name:'Plateau',emp_id:'e1',emp_name:'Ann',type:'OUT',punch_date:day0,punch_time:timeOut,punched_at:at2.toISOString(),is_manual:true,source:'admin'}];
  };
  // 1. Dashboard "clocked in" list: an open IN from an earlier day shows its date and time.
  await page.evaluate(([pl,day0])=>{
    window.__xss=0;
    C={companies:[{id:'co1',name:'Test Co',admin_id:'a',week_start:'monday',payroll_frequency:'biweekly'}],sites:[{id:'s1',company_id:'co1',name:'Plateau'}],
       employees:[{id:'e1',company_id:'co1',site_id:'s1',name:'Ann',active:true,pin:'1234'}],
       punches:[{id:'f0000000-0000-4000-8000-000000000003',company_id:'co1',site_id:'s1',emp_id:'e1',emp_name:'Ann',type:'IN',punch_date:pl,punch_time:pl,punched_at:new Date(Date.now()-30*36e5).toISOString(),source:'admin'}],coAdmins:[]};
    Ctx.set({co:{id:'co1',name:'Test Co'},site:null});
  },[pl,day0]);
  await page.evaluate(()=>refreshClockedIn()); await settle();
  ok(`dashboard clocked-in list: no markup, time shown as text (${k})`, (await injected('#ciList'))===0 && await page.evaluate(p=>document.getElementById('ciList').textContent.includes(p),pl));

  // 2. Activity, "By punch" and "By shift" views, rows and cards.
  for(const view of ['punch','shift']){
    await page.evaluate(([pl,view,r])=>{
      window.__xss=0;
      localStorage.setItem('pc_act_view',view);
      C.punches=r; DB.all=async()=>[];
    },[pl,view,rows(view==='punch'?pl:day0,pl,pl)]);
    await page.evaluate(()=>loadActivityPage()); await settle();
    const sel=view==='punch'?['#activityBody','#activityCardsContainer']:['#actShiftBody','#actShiftCards'];
    ok(`activity (${view} view): no markup injected (${k})`, (await injected(sel[0]))===0 && (await injected(sel[1]))<=0);
  }
  // punches.type goes into a class name: a hostile type must not break out of it.
  await page.evaluate(([pl,r])=>{ window.__xss=0; localStorage.setItem('pc_act_view','punch'); C.punches=r.map(p=>({...p,type:pl})); },[pl,rows(day0,'09:00:00','17:00:00')]);
  await page.evaluate(()=>loadActivityPage()); await settle();
  ok(`activity (punch view): a hostile type stays inside the class name (${k})`, (await injected('#activityBody'))===0 && (await injected('#activityCardsContainer'))<=0);
  // By shift with an open IN dated with the payload: the "Add clock-out" button must not carry it into onclick.
  await page.evaluate(([pl])=>{ window.__xss=0; localStorage.setItem('pc_act_view','shift');
    const at=new Date(Date.now()-3*864e5); at.setHours(9,0,0,0);
    C.punches=[{id:'f0000000-0000-4000-8000-000000000004',company_id:'co1',site_id:'s1',emp_id:'e1',emp_name:'Ann',type:'IN',punch_date:pl,punch_time:'09:00:00',punched_at:at.toISOString(),source:'admin'},
               {id:'f0000000-0000-4000-8000-000000000005',company_id:'co1',site_id:'s1',emp_id:'e1',emp_name:'Ann',type:'IN',punch_date:new Date(at.getTime()+864e5).toLocaleDateString('en-CA'),punch_time:'09:00:00',punched_at:new Date(at.getTime()+864e5).toISOString(),source:'admin'}];
  },[pl]);
  await page.evaluate(()=>loadActivityPage()); await settle();
  ok(`activity fix buttons: onclick only ever carries a plain date (${k})`, await page.evaluate(()=>[...document.querySelectorAll('#actShiftBody button, #actShiftCards button')]
    .map(b=>b.getAttribute('onclick')||'').filter(s=>/actAddMissing/.test(s)).every(s=>/^actAddMissing\('[^']*','\d{4}-\d{2}-\d{2}','(IN|OUT)'\)$/.test(s))));
  await page.evaluate(()=>{ document.querySelectorAll('#actShiftBody button, #actShiftCards button').forEach(b=>{ if(/actAddMissing/.test(b.getAttribute('onclick')||'')) b.click(); }); });

  // 3. Reports table and cards (the real generateReport, the network stubbed as report-numbers-test does it).
  const rep=await page.evaluate(async([pl,day0,r])=>{
    window.__xss=0;
    C.punches=r;
    window.fetchPunchRange=async()=>r.slice(); window.generateVisitorReport=()=>{};
    document.getElementById('reportStart').value=day0; document.getElementById('reportEnd').value=day0;
    const sel=document.getElementById('reportCompany'); sel.innerHTML='<option value="co1">Test Co</option>'; sel.value='co1';
    const ss=document.getElementById('reportSite'); ss.innerHTML='<option value="all">All</option>'; ss.value='all';
    loadReportEmps();
    [...document.querySelectorAll('.emp-check')].forEach(b=>{ b.checked=true; });
    try{ await generateReport(); }catch(e){ return 'threw '+e.message; }
    return document.getElementById('reportTableBody').textContent.includes(pl) ? 'shown' : 'missing';
  },[pl,day0,rows(day0,pl,pl)]);
  ok(`reports table and cards: no markup, times shown as text (${k})`, rep==='shown' && (await injected('#reportTableBody'))===0 && (await injected('#reportCardsContainer'))<=0, rep);

  // 4. Add-punch messages that quote a neighbouring punch (showMsg writes HTML).
  await page.evaluate(([pl])=>{
    window.__xss=0;
    const prev={type:'IN',punch_date:pl,punch_time:pl,punched_at:new Date().toISOString()};
    showMsg('addPunchMsg',_punchSequenceError('IN',prev,null,new Date().toISOString()).error,'error');
    showMsg('editPunchMsg',_duplicatePunchMessage(prev),'error');
  },[pl]);
  ok(`add/edit punch messages: no markup injected (${k})`, (await injected('#addPunchMsg'))===0 && (await injected('#editPunchMsg'))===0);

  await page.waitForTimeout(250);
  ok(`no payload script ran from punch date/time (${k})`, (await xssCount())===0, `window.__xss=${await xssCount()}`);
}

// 5. Employee portal: the period table and cards show punch times written by the employer.
{
  const ep=await ctx.newPage();
  const eerrs=[]; ep.on('pageerror',e=>eerrs.push(e.message));
  await ep.goto(BASE+'/employee.html',{waitUntil:'load'});
  await ep.waitForTimeout(600);
  for(const [k,pl] of Object.entries(NAMES)){
    const res=await ep.evaluate(async([pl])=>{
      window.__xss=0;
      const day=new Date(Date.now()-864e5).toLocaleDateString('en-CA');
      const at=new Date(Date.now()-864e5); at.setHours(9,0,0,0); const at2=new Date(at.getTime()+8*36e5);
      _session={token:'t',employeeId:'e1',companyId:'co1'};
      window._empCoPayroll={};
      window.rpc=async(fn)=> fn==='portal_get_punches'
        ? [{id:'p1',type:'IN',punch_date:day,punch_time:pl,punched_at:at.toISOString()},{id:'p2',type:'OUT',punch_date:day,punch_time:pl,punched_at:at2.toISOString()}] : [];
      try{ await loadPeriodData({start:day,end:day}); }catch(e){ return {err:e.message}; }
      await new Promise(r=>setTimeout(r,300));
      const roots=['#punchBody','#punchCards'].map(s=>document.querySelector(s)).filter(Boolean);
      return { injected: roots.reduce((n,r)=>n+r.querySelectorAll('img[src="x"], svg[onload], [onerror], [onload]').length,0),
               shown: roots.some(r=>r.textContent.includes(pl)), xss: window.__xss||0 };
    },[pl]);
    ok(`employee portal punches: no markup, time shown as text (${k})`, res.injected===0 && res.shown && res.xss===0, JSON.stringify(res));
  }
  await ep.close();
}

ok('no page errors from the renderers', errs.filter(e=>!/Failed to fetch|NetworkError|Load failed|Unexpected end of input/.test(e)).length===0, errs.slice(0,2).join(' | '));
console.log(`\n${pass} passed, ${fail} failed`);
await browser.close(); server.close();
process.exit(fail?1:0);
