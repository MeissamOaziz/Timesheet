// The sign-in pages (sign-in, registration, forgotten password, set password, invitation) share one frame:
// a navy half with the logo beside the form on a computer, a navy band above it on a phone. The frame is
// look only. These checks guard what must not change with it: every field and button is still there and
// still does what it did, a password manager still finds the fields, the grey top bar comes back on every
// other page, and nothing scrolls sideways at any size.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.json':'application/json','.ico':'image/x-icon'};
const server = await new Promise(r=>{const s=createServer(async(q,res)=>{try{
  const rel=decodeURIComponent(q.url.split('?')[0]).replace(/^\/+/,'')||'index.html';
  const f=normalize(join(ROOT,rel));
  if(!f.startsWith(normalize(ROOT))||!(await stat(f)).isFile()){res.writeHead(404).end();return;}
  res.writeHead(200,{'Content-Type':MIME[extname(f).toLowerCase()]||'application/octet-stream','Cache-Control':'no-store'});
  createReadStream(f).pipe(res);}catch{res.writeHead(404).end();}});s.listen(0,'127.0.0.1',()=>r(s));});
const URL0=`http://127.0.0.1:${server.address().port}/index.html`;

let pass=0,fail=0;
const ok=(n,c,x='')=>{c?pass++:fail++;console.log(`  ${c?'PASS':'FAIL'}  ${n}${x?'  '+x:''}`);};

const PAGES=['login','register','forgot','setpassword','accept-invite'];
// Opens one of the five pages the way the app does (the invitation page is opened by its own function, not by navigate).
const OPEN=p=>{ if(p==='accept-invite'){ document.querySelectorAll('.page').forEach(x=>x.classList.remove('active')); document.getElementById('page-accept-invite').classList.add('active'); } else navigate(p); };
const SHOWN=sel=>{ const e=document.querySelector(sel); if(!e||!e.getClientRects().length) return false; const s=getComputedStyle(e); return s.display!=='none'&&s.visibility!=='hidden'; };

const browser=await chromium.launch();
async function open(w,h,lang,theme='light'){
  const ctx=await browser.newContext({viewport:{width:w,height:h}});
  await ctx.route('**/functions/v1/**',r=>r.fulfill({status:200,contentType:'application/json',body:'{}'}));
  const page=await ctx.newPage(); const errs=[]; page.on('pageerror',e=>errs.push(e.message));
  await page.addInitScript(t=>{try{localStorage.setItem('pc_theme',t);}catch(_){}},theme);
  await page.goto(URL0,{waitUntil:'networkidle'});
  await page.evaluate(l=>{setLang(l);hideLanding();},lang);
  return {ctx,page,errs};
}

for(const lang of ['en','fr']){
  console.log(`\n── the frame on a computer, ${lang.toUpperCase()} ──`);
  const {ctx,page,errs}=await open(1440,900,lang);
  await page.evaluate(()=>navigate('login')); await page.waitForTimeout(200);

  const f=await page.evaluate(SH=>{ const shown=new Function('sel','return ('+SH+')(sel)');
    const br=document.getElementById('authBrand').getBoundingClientRect(), card=document.querySelector('#page-login .form-card').getBoundingClientRect();
    return { nav:shown('#mainNav'), brand:shown('#authBrand'), brandLeft:br.left, brandW:br.width, brandH:br.height, cardLeft:card.left, cardW:card.width,
      title:document.querySelector('.ab-copy h2').textContent.trim(), points:[...document.querySelectorAll('.ab-copy li span')].map(e=>e.textContent.trim()),
      h2:document.querySelector('#page-login h2').textContent.trim(), sub:document.querySelector('#page-login h2+p').textContent.trim(), n:document.querySelectorAll('.page.auth').length,
      ids:[...document.querySelectorAll('.page.auth')].map(e=>e.id).join(' '), clock:shown('.ab-clock') }; },SHOWN.toString());
  ok('five pages use the frame, and only those',f.n===5&&f.ids==='page-login page-setpassword page-forgot page-accept-invite page-register',f.ids);
  ok('the grey top bar is gone and the navy half fills the left half, top to bottom',!f.nav&&f.brand&&f.brandLeft===0&&Math.abs(f.brandW-720)<=1&&f.brandH>=899,`${f.brandW}x${f.brandH}`);
  ok('the form sits in the right half, not under the navy half',f.cardLeft>=720&&f.cardLeft+f.cardW<=1440,`${Math.round(f.cardLeft)}+${Math.round(f.cardW)}`);
  ok('the navy half has its headline and three points in this language',f.points.length===3&&f.points.every(Boolean)&&(lang==='fr'?/paie/.test(f.title)&&/français/.test(f.points[2]):/payroll/.test(f.title)&&/English/.test(f.points[2])),f.title);
  ok('title and line under it',lang==='fr'?f.h2==='Connexion'&&/gestionnaires/.test(f.sub):f.h2==='Log in'&&/owners, admins and managers/.test(f.sub),`${f.h2} | ${f.sub}`);
  ok('"Clock In/Out" is not shown on a computer (the grey bar never had it there)',!f.clock);

  // ── sign-in page: nothing lost ──
  const L=await page.evaluate(()=>{ const g=id=>document.getElementById(id), a=(e,n)=>e&&e.getAttribute(n), vis=e=>!!e&&e.offsetParent!==null;
    const btn=document.querySelector('#page-login .btn-primary'), pg=g('page-login');
    return { email:[a(g('loginEmail'),'type'),a(g('loginEmail'),'name'),a(g('loginEmail'),'autocomplete'),vis(g('loginEmail'))].join(','),
      pass:[a(g('loginPass'),'type'),a(g('loginPass'),'name'),a(g('loginPass'),'autocomplete'),vis(g('loginPass'))].join(','),
      remember:vis(g('rememberMe'))&&g('rememberMe').type==='checkbox'&&!g('rememberMe').checked, rememberLabel:!!pg.querySelector('label[for="rememberMe"]'),
      btn:a(btn,'onclick'), msg:!!g('loginMsg')&&(g('loginMsg').compareDocumentPosition(g('loginEmail'))&Node.DOCUMENT_POSITION_FOLLOWING)>0,
      portal:a(pg.querySelector('.emp-hint a'),'href'), hold:a(pg.querySelector('[data-i18n="login.billingHold"]'),'onclick'),
      provHidden:getComputedStyle(g('provBox-login')).display==='none', provFirst:(g('provBox-login').compareDocumentPosition(g('loginEmail'))&Node.DOCUMENT_POSITION_FOLLOWING)>0,
      provParts:!!g('provGoogle-login')&&a(pg.querySelector('.prov-apple'),'onclick'), toggle:a(pg.querySelector('.pw-toggle'),'onclick') }; });
  ok('email field: type, name and autocomplete unchanged (password managers)',L.email==='email,email,username,true',L.email);
  ok('password field: type, name and autocomplete unchanged',L.pass==='password,password,current-password,true',L.pass);
  ok('"Stay logged in" is there, off, with its label',L.remember&&L.rememberLabel);
  ok('the button still signs in through doLogin',L.btn==='withBusy(this,doLogin)',L.btn);
  ok('messages appear above the email field',L.msg);
  ok('employee portal link, payment-hold link, show-password button',L.portal==='employee.html'&&L.hold==="showBillingLinkForm('loginMsg')"&&L.toggle==="togglePw('loginPass',this)",`${L.portal} | ${L.hold}`);
  ok('Google and Apple box: same parts, above the email field, hidden away from the live site',L.provHidden&&L.provFirst&&L.provParts==="providerApple('login')",String(L.provParts));

  // Enter in the password field and a click on the button both reach doLogin, once each.
  await page.evaluate(()=>{ window.__n=0; window.doLogin=async()=>{window.__n++;}; });
  await page.fill('#loginEmail','you@company.com'); await page.fill('#loginPass','not-a-real-password'); await page.press('#loginPass','Enter');
  await page.click('#page-login .btn-primary'); await page.waitForTimeout(150);
  ok('Enter and the button each sign in once',await page.evaluate(()=>window.__n)===2,String(await page.evaluate(()=>window.__n)));
  await page.evaluate(()=>showMsg('loginMsg',t('msg.invalidLogin'),'error'));
  ok('a wrong password shows its message inside the form',await page.evaluate(()=>{const m=document.querySelector('#loginMsg .msg'),c=document.querySelector('#page-login .form-card').getBoundingClientRect();if(!m)return false;const r=m.getBoundingClientRect();return r.width>100&&r.left>=c.left-1&&r.right<=c.right+1;}));

  // ── the links between the pages ──
  await page.click('#page-login .auth-alt .link-btn'); await page.waitForTimeout(150);
  ok('"Start for free" opens registration',await page.evaluate(()=>currentPage)==='register');
  const R=await page.evaluate(()=>{ const v=e=>!!e&&e.offsetParent!==null; return { fields:[...document.querySelectorAll('#regStep1 input, #regStep1 select')].filter(v).map(e=>e.id).join(','),
    btn:document.querySelector('#regStep1 .btn-primary').getAttribute('onclick'), code:document.getElementById('codeInput').getAttribute('maxlength'), verify:document.querySelector('#regStep2 .btn-primary').getAttribute('onclick'),
    prov:getComputedStyle(document.getElementById('provBox-register')).display, alt:document.querySelector('#page-register .auth-alt .link-btn').getAttribute('onclick') }; });
  ok('registration keeps its fields and buttons',/^regFirstName,regLastName,regEmail,regPass,regCompany,regTimezone,regHeard(,regReferral)?$/.test(R.fields)&&R.btn==='withBusy(this,doRegister)'&&R.code==='6'&&R.verify==='withBusy(this,doVerify)',R.fields);
  ok('registration: Google and Apple box hidden away from the live site',R.prov==='none');
  await page.click('#page-register .auth-alt .link-btn'); await page.waitForTimeout(150);
  ok('"Already registered?" goes back to sign-in',await page.evaluate(()=>currentPage)==='login');
  await page.click('#page-login .auth-pwrow .link-btn'); await page.waitForTimeout(150);
  const F=await page.evaluate(()=>({pg:currentPage,send:document.querySelector('#forgotStep1 .btn-primary').getAttribute('onclick'),verify:document.querySelector('#forgotStep2 .btn-primary').getAttribute('onclick'),set:document.querySelector('#forgotStep3 .btn-primary').getAttribute('onclick'),
    portal:document.querySelector('#page-forgot .emp-hint a').getAttribute('href'),code:document.getElementById('forgotCode').getAttribute('maxlength')}));
  ok('"Forgot password?" opens the reset page, with its three buttons',F.pg==='forgot'&&F.send==='sendResetCode()'&&F.verify==='verifyResetCode()'&&F.set==='doPasswordReset()'&&F.portal==='employee.html'&&F.code==='6',JSON.stringify(F));
  await page.click('#forgotStep1 [data-i18n="forgot.backToLogin"]'); await page.waitForTimeout(150);
  ok('"Back to login" goes back to sign-in',await page.evaluate(()=>currentPage)==='login');
  const O=await page.evaluate(()=>({set:document.querySelector('#page-setpassword .btn-primary').getAttribute('onclick'),inv:document.querySelector('#page-accept-invite .btn-primary').getAttribute('onclick'),
    f:['setpassNew','setpassConfirm','acceptFirstName','acceptLastName','acceptPass','acceptPassConfirm'].filter(i=>!document.getElementById(i)).join(',')}));
  ok('set password and invitation keep their fields and buttons',O.set==='doSetInvitePassword()'&&O.inv==='doAcceptInvite()'&&O.f==='',JSON.stringify(O));

  // ── language and light or dark, from the frame itself ──
  const other=lang==='fr'?'en':'fr';
  await page.click(`#page-login .auth-tools .lang-btn[data-lang="${other}"]`); await page.waitForTimeout(150);
  ok('the language switch in the frame changes the page',await page.evaluate(()=>document.querySelector('#page-login h2').textContent.trim())===(other==='fr'?'Connexion':'Log in'));
  ok('and marks the chosen language on every page of the frame',await page.evaluate(o=>[...document.querySelectorAll('.page.auth .lang-btn.active')].every(b=>b.dataset.lang===o)&&document.querySelectorAll('.page.auth .lang-btn.active').length===5,other));
  const before=await page.evaluate(()=>document.documentElement.getAttribute('data-theme')||'dark');
  await page.click('#page-login .auth-tools [data-theme-toggle]'); await page.waitForTimeout(100);
  const after=await page.evaluate(()=>document.documentElement.getAttribute('data-theme')||'dark');
  ok('the light or dark switch in the frame works',before!==after,`${before} -> ${after}`);
  ok('the navy half is navy in both',await page.evaluate(()=>getComputedStyle(document.getElementById('authBrand')).backgroundColor)==='rgb(15, 26, 64)');

  // ── everywhere else the grey top bar is back and the navy half is gone ──
  await page.evaluate(()=>{document.querySelectorAll('.page').forEach(x=>x.classList.remove('active'));document.getElementById('page-punch').classList.add('active');}); await page.waitForTimeout(150);
  ok('the clock-in screen: top bar back, no navy half',await page.evaluate(SH=>{const s=new Function('sel','return ('+SH+')(sel)');return s('#mainNav')&&!s('#authBrand');},SHOWN.toString()));
  await page.evaluate(()=>{navigate('login');showLanding();}); await page.waitForTimeout(150);
  ok('the home page over a sign-in page: no navy half',await page.evaluate(()=>getComputedStyle(document.getElementById('authBrand')).display)==='none');
  await page.evaluate(()=>{hideLanding();startDemo();}); await page.waitForTimeout(600);
  ok('the demo: top bar there, no navy half',await page.evaluate(SH=>{const s=new Function('sel','return ('+SH+')(sel)');return s('#mainNav')&&!s('#authBrand');},SHOWN.toString()));
  ok('no page errors',errs.length===0,errs.join(' | '));
  await ctx.close();
}

// ── every size: nothing scrolls sideways, the form never sits under the navy half or the band ──
console.log('\n── sizes ──');
for(const [w,h] of [[1440,900],[1024,768],[768,1024],[390,844],[320,568]]){
  const {ctx,page,errs}=await open(w,h,'fr',w===390?'dark':'light');
  const bad=[];
  for(const p of PAGES){
    await page.evaluate(OPEN,p); await page.waitForTimeout(120);
    const m=await page.evaluate(()=>{ const pg=document.querySelector('.page.active'), c=pg.querySelector('.form-card').getBoundingClientRect(), b=document.getElementById('authBrand').getBoundingClientRect(), top=pg.querySelector('.auth-top').getBoundingClientRect();
      const wide=b.width>innerWidth*0.9;
      const out=[...pg.querySelectorAll('input,select,button,a,h2,label'),...document.querySelectorAll('#authBrand .ab-logo,#authBrand .ab-clock')].filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden').filter(e=>{const r=e.getBoundingClientRect();return r.width>2&&(r.right>innerWidth+1||r.left<-1);}).length;
      return { side:document.documentElement.scrollWidth>innerWidth+1, under:wide?c.top<b.bottom-1:c.left<b.right-1, band:wide?Math.round(b.height):0, out, topClash:top.bottom>c.top+1&&top.top<c.top, nav:document.getElementById('mainNav').getClientRects().length>0 }; });
    if(m.side||m.under||m.out||m.topClash||m.nav||(w<1024&&m.band!==64)||(w>=1024&&m.band!==0)) bad.push(p+' '+JSON.stringify(m));
  }
  ok(`${w} px wide: the five pages fit${w<1024?', under a 64 px band':', beside the navy half'}`,bad.length===0,bad.join(' ; '));
  if(w<1024){
    // "Clock In/Out" was in the phone menu of the grey bar. For a visitor it only led back to sign-in, so the band
    // shows it on a clock-in tablet or phone only, where it opens the clock-in screen.
    await page.evaluate(()=>navigate('login')); await page.waitForTimeout(100);
    ok(`${w} px wide: no "Clock In/Out" for an ordinary visitor`,!(await page.evaluate(SH=>new Function('sel','return ('+SH+')(sel)')('.ab-clock'),SHOWN.toString())));
    await page.evaluate(()=>{window._kioskUrlMode=true;navigate('login');}); await page.waitForTimeout(100);
    const k=await page.evaluate(()=>{const e=document.querySelector('.ab-clock'),r=e.getBoundingClientRect(),s=e.querySelector('span');return{shown:e.getClientRects().length>0,fits:r.right<=innerWidth-8&&r.left>document.querySelector('.ab-logo').getBoundingClientRect().right,side:document.documentElement.scrollWidth>innerWidth+1,name:s.textContent.trim().length>3&&getComputedStyle(s).display!=='none'};});
    ok(`${w} px wide: on a clock-in device the band shows it, it fits beside the logo and keeps its name`,k.shown&&k.fits&&!k.side&&k.name,JSON.stringify(k));
    await page.evaluate(()=>{window.__went='';window.__nav=navigate;window.navigate=p=>{window.__went=p;};}); await page.click('.ab-clock');
    ok(`${w} px wide: and it asks for the clock-in screen, as the phone menu did`,await page.evaluate(()=>window.__went)==='punch');
    await page.evaluate(()=>{window.navigate=window.__nav;window._kioskUrlMode=false;});
  }
  ok(`${w} px wide: no page errors`,errs.length===0,errs.join(' | '));
  await ctx.close();
}

// ── a browser without :has() (an old iPad) keeps the plain page: top bar, boxed form, no navy half ──
console.log('\n── without the frame ──');
{
  const {ctx,page,errs}=await open(1100,800,'en');
  await page.evaluate(()=>{ for(const sh of document.styleSheets){ let rules; try{rules=sh.cssRules;}catch(_){continue;} for(let i=rules.length-1;i>=0;i--){ if(rules[i] instanceof CSSSupportsRule&&/:has\(/.test(rules[i].conditionText)) sh.deleteRule(i); } } navigate('login'); });
  await page.waitForTimeout(150);
  const m=await page.evaluate(()=>{ const c=document.querySelector('#page-login .form-card'), s=getComputedStyle(c), alt=document.querySelector('#page-login .auth-alt .link-btn');
    return { nav:document.getElementById('mainNav').getClientRects().length>0, brand:getComputedStyle(document.getElementById('authBrand')).display, boxed:parseFloat(s.borderTopWidth)>0&&parseFloat(s.paddingLeft)>=20, w:Math.round(c.getBoundingClientRect().width),
      tools:getComputedStyle(document.querySelector('#page-login .auth-tools')).display, alt:!!alt&&alt.offsetParent!==null, side:document.documentElement.scrollWidth>innerWidth+1 }; });
  ok('top bar shown, navy half hidden, form in its box at its old width',m.nav&&m.brand==='none'&&m.boxed&&m.w===480,JSON.stringify(m));
  ok('the second language switch is hidden, "Start for free" is still reachable, nothing scrolls sideways',m.tools==='none'&&m.alt&&!m.side);
  await page.evaluate(()=>navigate('register')); await page.waitForTimeout(100);
  ok('registration keeps its wider box',await page.evaluate(()=>Math.round(document.querySelector('#page-register .form-card').getBoundingClientRect().width))===520);
  ok('no page errors',errs.length===0,errs.join(' | '));
  await ctx.close();
}

await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
