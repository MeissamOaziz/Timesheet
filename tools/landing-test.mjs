// The landing page's cost comparison. Every figure in it must match PLANS — a marketing page
// that quotes a price the product does not charge is the worst kind of bug.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, readFileSync } from 'node:fs';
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
const warns=[]; page.on('console',m=>{ if(/missing translation key/.test(m.text())) warns.push(m.text()); });
await page.goto(`http://127.0.0.1:${server.address().port}/index.html`,{waitUntil:'networkidle'});

console.log('\n── the numbers must match PLANS ───────────────');
// Read the table, then check each row against what the app would actually charge.
const rows = await page.evaluate(()=>{
  const out=[];
  document.querySelectorAll('#landingCompare tbody tr').forEach(tr=>{
    const td=tr.querySelectorAll('td');
    out.push({size:parseInt(td[0].textContent,10), them:td[1].textContent.trim(), us:td[2].textContent.trim()});
  });
  return out;
});
ok('the comparison table renders', rows.length===4, rows.length+' rows');

const planFor = await page.evaluate((sizes)=>{
  // Cheapest plan that actually fits that headcount, straight from PLANS.
  const order=['free','starter','growth','business'];
  return sizes.map(n=>{
    const key=order.find(k=>PLANS[k].maxEmployees>=n);
    return {n, plan:key, price:PLANS[key].price};
  });
}, rows.map(r=>r.size));

for(let i=0;i<rows.length;i++){
  const r=rows[i], p=planFor[i];
  const claimed = /free|gratuit/i.test(r.us) ? 0 : parseFloat(r.us.replace(/[^0-9.]/g,''));
  ok(`${r.size} employees quoted as the real ${p.plan} price`, Math.abs(claimed-p.price)<0.005,
     `page says ${r.us}, PLANS says ${p.price===0?'Free':'$'+p.price}`);
}

// The per-employee column must be consistent with the rate the note discloses.
const rate = await page.evaluate(()=>{
  const note=document.querySelector('#landingCompare .cmp-note').textContent;
  const m=note.match(/([\d.,]+)\s*(?:\$|per)/);
  return m ? parseFloat(m[1].replace(',','.')) : null;
});
ok('the note discloses the assumed per-employee rate', rate===5.5, String(rate));
for(const r of rows){
  const them=parseFloat(r.them.replace(/[^0-9.]/g,''));
  ok(`${r.size} × $${rate} is stated as $${them}`, Math.abs(them-r.size*rate)<1,
     `${r.size}×${rate}=${(r.size*rate).toFixed(2)} vs ${them}`);
}

console.log('\n── no competitor is named ─────────────────────');
const named = await page.evaluate(()=>{
  const txt=document.getElementById('landingCompare').innerText.toLowerCase();
  return ['agendrix','connecteam','jibble','homebase','evolia','deputy','7shifts']
    .filter(n=>txt.includes(n));
});
ok('the comparison names no competitor', named.length===0, named.join(', ')||'none named');

console.log('\n── hero and CTAs ──────────────────────────────');
const heroBtns = await page.evaluate(()=>
  [...document.querySelectorAll('.land-hero .land-cta-group button')]
    .filter(b=>getComputedStyle(b).display!=='none').map(b=>b.textContent.trim()));
ok('the hero is down to two calls to action', heroBtns.length===2, heroBtns.join(' | '));

console.log('\n── home page layout (2026-11-28, middle rebuilt 2026-12-31) ──');
{
  // Order of the blocks inside #landingPage: first screen, two ways, product, flat price, plans, apps, then the older sections.
  const order = await page.evaluate(()=>{
    const lp=document.getElementById('landingPage');
    const pick=['.land-hero','#landingWays','#landingProduct','#landingCompare','#landingPricing','#landingApps','#landingHowItWorks',
                '#landingFeatures','#landingGeofencing','#landingMore','#landingFAQ','#landingContact'];
    const els=pick.map(s=>lp.querySelector(s));
    const ok=els.every(Boolean) && els.every((e,i)=>i===0||(els[i-1].compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING));
    return {ok, missing:pick.filter((s,i)=>!els[i])};
  });
  ok('sections are in the new order (first screen, two ways, product, flat price, plans, apps, how, features, geofencing, compare and add-on, FAQ, contact)', order.ok, JSON.stringify(order));
  ok('the "fixed terminal beats GPS" section is gone', await page.evaluate(()=>!document.getElementById('landingTabletAdvantage')));
  ok('hero keeps its SEO title, loses the badge and the pills', await page.evaluate(()=>{
    const h=document.querySelector('.land-hero h1'); const hero=document.querySelector('.land-hero');
    return /actually works/.test(h.textContent) && !/automated payroll period reports/i.test(hero.textContent) && !hero.querySelector('[data-i18n^="land.pill"]');
  }));
  const noAttack = await page.evaluate(()=>{
    const txt=['.land-hero','#landingWays','#landingProduct','#landingApps','#landingFeatures','#landingHowItWorks'].map(s=>document.querySelector(s).textContent).join(' ');
    return ['spoof','couch','from home','beats GPS','No GPS'].filter(w=>txt.toLowerCase().includes(w.toLowerCase()));
  });
  ok('no sentence argues against GPS or phones in the hero, features or how it works', noAttack.length===0, noAttack.join(', ')||'none');

  // Two ways to clock in: both shown at once, side by side, no tabs. The two screens are drawings that must say
  // what the real screens say: the tablet's buttons carry the clock-in screen's own words.
  const ways = await page.evaluate(()=>{
    const a=document.getElementById('landWayTablet'), b=document.getElementById('landWayPhone'), ra=a.getBoundingClientRect(), rb=b.getBoundingClientRect();
    return { both:a.offsetParent!==null && b.offsetParent!==null && !a.hidden && !b.hidden, side:Math.abs(ra.top-rb.top)<2 && ra.right<=rb.left,
      tabs:!!document.querySelector('#landingWays button, #landingWays [aria-pressed], #landWayBtnTablet, #landWayBtnPhone'), fn:typeof setLandWay,
      btns:[...a.querySelectorAll('.lwt-btns span')].map(e=>e.textContent), real:[t('punch.in'), t('punch.out')],
      phone:b.querySelector('.lw-art').innerText, pill:(b.querySelector('h3 .lm-plan')||{}).textContent||'', tabletPill:!!a.querySelector('.lm-plan'),
      hidden:[...document.querySelectorAll('#landingWays .lw-art')].every(e=>e.getAttribute('aria-hidden')==='true'), imgs:document.querySelectorAll('#landingWays img').length,
      text:document.getElementById('landingWays').innerText };
  });
  ok('two ways: tablet and phone are both shown, side by side', ways.both && ways.side, JSON.stringify({both:ways.both, side:ways.side}));
  ok('two ways: no tabs left, and the tab script is gone', !ways.tabs && ways.fn==='undefined', ways.fn);
  ok('two ways: the tablet drawing uses the clock-in screen\'s own button words', ways.btns.join('|')===ways.real.join('|') && ways.btns.length===2, ways.btns.join('|'));
  ok('two ways: the phone drawing says what the employee page says (Clocked out, Clock In, Site)', /Clocked out/.test(ways.phone) && /Clock In/.test(ways.phone) && /Site/.test(ways.phone), ways.phone);
  ok('two ways: the phone side names its plan, the tablet side does not', ways.pill==='Starter and up' && !ways.tabletPill, ways.pill);
  ok('two ways: the drawings are hidden from screen readers and no screenshot is left', ways.hidden && ways.imgs===0);
  ok('two ways: the four sentences are still there, with "your own tablet"', /Your own tablet or computer at the door\. Each person has a PIN\./.test(ways.text) && /No phones needed, and harder to punch for a friend\./.test(ways.text)
     && /Each person clocks in from their own phone, in the browser\. Nothing to install\./.test(ways.text) && /Each punch saves the time and a map pin\. You can require them to be at the site\./.test(ways.text), ways.text);

  // Product block: a real picture of the app that opens the live demo, three points that each name their plan.
  const prod = await page.evaluate(async()=>{
    const e=document.getElementById('landingProduct'), imgs=[...e.querySelectorAll('img.land-shot')];
    for(const i of imgs){ i.loading='eager'; if(!i.complete) await new Promise(r=>{i.onload=i.onerror=r;}); }
    const shown=imgs.filter(i=>getComputedStyle(i).display!=='none');
    return { title:e.querySelector('h2').textContent, loaded:imgs.length===2 && imgs.every(i=>i.naturalWidth>0), shown:shown.map(i=>i.getAttribute('src')),
      click:e.querySelector('.land-shot-frame').getAttribute('onclick'), demo:typeof startDemo,
      points:[...e.querySelectorAll('.lp-points > div')].map(d=>({h:d.querySelector('h3').textContent, p:d.querySelector('p').textContent, plan:(d.querySelector('.lm-plan')||{}).textContent})),
      oldPreview:!!document.querySelector('.land-preview'), text:e.innerText };
  });
  ok('product: title and both pictures (light and dark) load', prod.title==='See who is in, and fix what is not right' && prod.loaded, prod.title);
  ok('product: one picture is shown, the real Activity screen in English', prod.shown.length===1 && /^assets\/screenshots\/home-activity(-dark)?-en\.webp$/.test(prod.shown[0]), prod.shown.join(' '));
  ok('product: a click on the picture opens the live demo', prod.click==='startDemo()' && prod.demo==='function', prod.click);
  ok('product: three points, each marked "Starter and up"', prod.points.length===3 && prod.points.every(x=>x.plan==='Starter and up' && x.h && x.p), JSON.stringify(prod.points.map(x=>x.plan)));
  ok('product: the points claim only what the feature list says (corrections, Excel/CSV/PDF and payroll summary, overtime)', /Every change is logged\./.test(prod.points[0].p) && /Export to Excel, CSV or PDF\./.test(prod.points[1].p) && /bookkeeper/.test(prod.points[1].p) && /thresholds you choose/.test(prod.points[2].p));
  ok('product: the old dashboard picture block is gone, and nothing implies hardware', !prod.oldPreview && !/terminal|hardware included|tablet included/i.test(prod.text));
  await page.click('#landingProduct .lp-more'); await page.waitForTimeout(1200);
  ok('product: "See all features" jumps to the full feature list', await page.evaluate(()=>{ const r=document.getElementById('landingFeatures').getBoundingClientRect(); return r.top<innerHeight*0.5 && r.bottom>0; }));
  const featLinks = await page.evaluate(()=>[...document.querySelectorAll('#landingPage [data-i18n="land.navFeatures"], #landingPage [data-i18n="land.features"]')].map(e=>e.getAttribute('onclick')));
  ok('"Features" in the menu, the phone menu and the footer opens the product block', featLinks.length===3 && featLinks.every(o=>/landingProduct/.test(o)), featLinks.join(' | '));
  await page.evaluate(()=>{ document.getElementById('landingPage').scrollTop=0; });

  // Flat price: headline on the left, the same table, footnote and button on the right.
  const cost = await page.evaluate(()=>{ const e=document.getElementById('landingCompare'), h=e.querySelector('h2').getBoundingClientRect(), tb=e.querySelector('.cmp-table').getBoundingClientRect(), b=e.querySelector('.cmp-cta button');
    return { beside:h.right<=tb.left && h.top<tb.bottom && h.bottom>tb.top, btn:b.getAttribute('onclick'), label:b.textContent.trim(), note:e.querySelector('.cmp-note').textContent }; });
  ok('flat price: the headline sits beside the table', cost.beside);
  ok('flat price: same button and same footnote', cost.btn==="hideLanding();navigate('register')" && /^Start for free/.test(cost.label) && /\$5\.50 per employee per month/.test(cost.note) && /Canadian dollars/.test(cost.note), cost.label);

  // The blocks that moved lower are still whole: trust cards, "How we compare" and the scheduling add-on.
  const moved = await page.evaluate(()=>{ const more=document.getElementById('landingMore'), pr=document.getElementById('landingPricing');
    return { cmp:!!more.querySelector('[data-i18n="land.cmpTitle"]') && more.querySelectorAll('tbody tr').length===5 && !!more.querySelector('[data-i18n="land.cmpNote"]'),
      addon:(more.querySelector('[data-i18n="land.addonSchedBtn"]')||{getAttribute(){}}).getAttribute('onclick'), price:/\$14\.95/.test(more.innerText),
      notInPlans:!pr.querySelector('[data-i18n="land.cmpTitle"]') && !pr.querySelector('[data-i18n="land.addonSchedBtn"]'), cards:pr.querySelectorAll('.price-card').length,
      trust:['land.trust1t','land.trust2t','land.trust3t','land.trust4t'].every(k=>!!document.querySelector('#landingPage [data-i18n="'+k+'"]')) }; });
  ok('"How we compare" and the scheduling add-on moved lower, whole', moved.cmp && moved.price && moved.addon==="isLoggedIn()?startSchedulingAddonCheckout():(hideLanding(),navigate('register'))", JSON.stringify(moved));
  ok('the plans block keeps its four cards and no longer holds those two boxes', moved.notInPlans && moved.cards===4, JSON.stringify(moved));
  ok('the four trust cards are still on the page', moved.trust);

  // Apps section: both apps, both stores, the plan rule (owner, 2026-12-15: paid plans only), and no date.
  const apps = await page.evaluate(()=>{ const e=document.getElementById('landingApps'); return {t:e.innerText, links:[...e.querySelectorAll('a')].map(x=>x.href)}; });
  ok('apps section names both apps and the plan rule', /PunchClock Crew Admin/.test(apps.t) && /included with every paid plan, from Starter/.test(apps.t) && /not with Free/.test(apps.t), apps.t);
  const appsMore = await page.evaluate(()=>{ const e=document.getElementById('landingApps'); return { qr:[...e.querySelectorAll('[data-app-qr]')].map(q=>q.dataset.appQr+':'+q.querySelectorAll('canvas').length).join(','),
    phones:e.querySelectorAll('.la-phones img').length, watch:e.querySelectorAll('.la-watch img').length, intro:!!e.querySelector('.la-grid > .la-intro h2#landAppsTitle') }; });
  ok('apps section: compact, with both QR codes, four phone screens and the Apple Watch line', appsMore.qr==='crew:1,admin:1' && appsMore.phones===4 && appsMore.watch===2 && appsMore.intro && /On Apple Watch too/.test(apps.t), JSON.stringify(appsMore));
  ok('apps section: four store links, no date, no arrival reminders', apps.links.length===4 && apps.links.filter(h=>h.startsWith('https://apps.apple.com/ca/app/id')).length===2 && apps.links.filter(h=>h.startsWith('https://play.google.com/store/apps/details?id=ca.punchclock.crew')).length===2 && !/20\d\d|coming soon|reminder/i.test(apps.t), JSON.stringify(apps.links));

  // Features: six first, the rest behind one button, in the DOM all along.
  const feats = () => page.evaluate(()=>({vis:[...document.querySelectorAll('#landingFeatures .feature-card')].filter(e=>e.offsetParent!==null).length,
    all:document.querySelectorAll('#landingFeatures .feature-card').length, exp:document.getElementById('landFeatMore').getAttribute('aria-expanded'),
    label:document.getElementById('landFeatMore').textContent.trim()}));
  let f = await feats();
  ok('features: six cards shown first, the rest still in the page', f.vis===6 && f.all===16 && f.exp==='false' && f.label==='Show all features', JSON.stringify(f));
  await page.click('#landFeatMore'); f = await feats();
  ok('features: "Show all features" reveals all of them', f.vis===16 && f.exp==='true' && f.label==='Hide', JSON.stringify(f));
  await page.click('#landFeatMore'); f = await feats();
  ok('features: "Hide" goes back to six', f.vis===6 && f.exp==='false', JSON.stringify(f));

  // FAQ: the mobile-app question is there.
  ok('FAQ: "Is there a mobile app?" is listed', await page.evaluate(()=>{ renderFAQ(); const e=document.getElementById('faqItem32'); return !!e && /Is there a mobile app\?/.test(e.innerText); }));

  // French.
  await page.evaluate(()=>setLang('fr')); await page.waitForTimeout(200);
  const fr = await page.evaluate(()=>({apps:document.getElementById('landingApps').innerText, ways:document.getElementById('landingWays').innerText,
    btn:document.getElementById('landFeatMore').textContent.trim(), shot:[...document.querySelectorAll('#landingProduct img.land-shot')].map(i=>i.getAttribute('src')).join(' '),
    prod:document.getElementById('landingProduct').innerText, tab:[...document.querySelectorAll('#landWayTablet .lwt-btns span')].map(e=>e.textContent).join('|'), real:t('punch.in')+'|'+t('punch.out'),
    faq:(renderFAQ(), (document.getElementById('faqItem32')||{}).innerText||'')}));
  ok('apps band (FR) is in French', /Les deux applications sont incluses avec tous les forfaits payants/.test(fr.apps), fr.apps);
  ok('two ways (FR) is in French, drawings included', /Tablette à l’entrée/.test(fr.ways) && /Leur propre téléphone/.test(fr.ways) && /Débutant et plus/.test(fr.ways) && /Votre propre tablette/.test(fr.ways) && /Sorti/.test(fr.ways) && /Entrée/.test(fr.ways) && fr.tab===fr.real && /ENTRÉE/.test(fr.tab), fr.tab);
  ok('product (FR) is in French, with the French pictures', /Voyez qui est là, et corrigez ce qui ne va pas/.test(fr.prod) && /Des heures prêtes pour la paie/.test(fr.prod) && (fr.prod.match(/Débutant et plus/g)||[]).length===3 && /Voir toutes les fonctions/.test(fr.prod)
     && /home-activity-dark-fr\.webp/.test(fr.shot) && /home-activity-fr\.webp/.test(fr.shot) && !/-en\.webp/.test(fr.shot), fr.shot);
  ok('features button (FR) is in French', fr.btn==='Voir toutes les fonctions', fr.btn);
  ok('FAQ (FR): « Y a-t-il une application mobile? »', /Y a-t-il une application mobile\?/.test(fr.faq));
  await page.evaluate(()=>setLang('en')); await page.waitForTimeout(150);

  // No sideways scroll inside #landingPage, in both languages, with all features shown. On a phone the two ways and the
  // flat price stack; nothing in the four rebuilt blocks is cut off at its right edge.
  for (const lang of ['en','fr']) {
    await page.evaluate(l=>setLang(l), lang); await page.waitForTimeout(150);
    for (const W of [320, 390, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({width:W,height:800}); await page.waitForTimeout(150);
      const res = await page.evaluate(()=>{ const g=document.getElementById('landFeatGrid'); if(!g.classList.contains('show-all')) toggleLandFeatures();
        const lp=document.getElementById('landingPage'), R=s=>document.querySelector(s).getBoundingClientRect();
        const cut=[...document.querySelectorAll('#landingWays .lw-card, #landingProduct .land-shot-frame, #landingProduct .lp-points > div, #landingCompare .cmp-wrap, #landingCompare h2, #landingApps .la-card, #landingApps .la-intro, #landingApps .store-btn')]
          .filter(e=>{ const r=e.getBoundingClientRect(); return r.right>innerWidth+0.5 || r.left<-0.5 || r.width<40; }).map(e=>e.className||e.tagName);
        const out={ fits:lp.scrollWidth<=innerWidth+1 && document.documentElement.scrollWidth<=innerWidth+1, cut,
          stacked:R('#landWayPhone').top>=R('#landWayTablet').bottom-1, costStacked:R('#landingCompare .cmp-table').top>=R('#landingCompare h2').bottom-1 };
        toggleLandFeatures(); return out; });
      ok(`${lang}, ${W} px: no horizontal overflow in #landingPage (all features), nothing cut off in the rebuilt blocks`, res.fits && res.cut.length===0, JSON.stringify(res));
      if (W<=760) ok(`${lang}, ${W} px: the two ways and the flat price stack one under the other`, res.stacked && res.costStacked, JSON.stringify(res));
      else if (W>=1024) ok(`${lang}, ${W} px: the two ways and the flat price sit side by side`, !res.stacked && !res.costStacked, JSON.stringify(res));
    }
  }
  await page.evaluate(()=>setLang('en')); await page.waitForTimeout(150);
  await page.setViewportSize({width:1280,height:900});
  const landWarns = warns.filter(m=>/key:\s*(land\.|faq\.q32|faq\.a32)/.test(m));
  ok('no missing-translation warnings for land.* (EN and FR)', landWarns.length===0, landWarns.join(' / ')||'none');
}

console.log('\n── phone ──────────────────────────────────────');
await page.setViewportSize({width:390,height:844});
await page.waitForTimeout(250);
const mob = await page.evaluate(()=>{
  const vis=s=>{const e=document.querySelector(s);return !!e&&getComputedStyle(e).display!=='none';};
  const nav=document.querySelector('.land-nav-actions .lnb-cta');
  return {sticky:vis('.land-sticky-cta'), sectionCta:vis('#landingCompare .cmp-cta'),
          navCta:!!nav&&getComputedStyle(nav).display!=='none',
          bodyPad:getComputedStyle(document.body).paddingBottom};
});
ok('sticky CTA appears on a phone', mob.sticky);
ok('the section stops repeating the same button', !mob.sectionCta);
ok('the clipped nav CTA is hidden', !mob.navCta);

// The table must not push the page sideways.
const overflow = await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1);
ok('no horizontal scroll on a phone', overflow);

console.log('\n── homepage header and menu, 320 px and up ─────');
// The section links hide below 1240 px and on a phone so do Employee Portal, Admin Login and Get Started Free: a menu
// button must hold them all, reachable in one or two taps, with nothing cut off and no sideways scroll (the landing
// scrolls inside #landingPage, so that is the element to measure).
{
  const BASE = `http://127.0.0.1:${server.address().port}/index.html`;
  const MENU = ['Features', 'Geofencing', 'Pricing', 'How It Works', 'FAQ', 'Contact', 'Employee Portal', 'Admin Login', 'Get Started Free'];
  for (const lang of ['en', 'fr']) {
    for (const W of [320, 375, 430, 768, 1024, 1240, 1280]) {
      const ctx = await browser.newContext({ viewport: { width: W, height: 800 } });
      await ctx.route(u => !u.href.startsWith(BASE.replace('/index.html', '')) && !/fonts\./.test(u.href), r => r.abort());
      const pg = await ctx.newPage(); const e2 = []; pg.on('pageerror', e => e2.push(e.message));
      await pg.goto(BASE, { waitUntil: 'load' }); await pg.waitForTimeout(400);
      await pg.evaluate(l => setLang(l), lang);
      const h = await pg.evaluate(() => {
        const nav = document.querySelector('.land-nav');
        const kids = [...nav.querySelectorAll('.land-logo, .land-nav-actions > *, .land-nav-sections')].filter(e => e.offsetParent !== null);
        const cut = kids.filter(e => { const r = e.getBoundingClientRect(); return r.right > innerWidth + 0.5 || r.left < -0.5; }).map(e => e.className || e.tagName);
        const btn = document.getElementById('landMenuBtn');
        return { sideways: document.getElementById('landingPage').scrollWidth > innerWidth + 1, cut, btnShown: btn.offsetParent !== null, sections: document.querySelector('.land-nav-sections').offsetParent !== null };
      });
      const tag = `${lang}, ${W} px`;
      ok(`${tag}: nothing in the header is cut off, and the page does not scroll sideways`, !h.sideways && h.cut.length === 0, JSON.stringify(h));
      if (W <= 1240) {
        ok(`${tag}: a menu button is there (the section links are hidden)`, h.btnShown && !h.sections);
        await pg.click('#landMenuBtn'); await pg.waitForTimeout(200);
        const m = await pg.evaluate(() => {
          const items = [...document.querySelectorAll('#landMenu .lm-item')].filter(e => e.offsetParent !== null);
          return { open: document.getElementById('landMenu').classList.contains('open'), n: items.length, bad: items.filter(e => { const r = e.getBoundingClientRect(); return r.right > innerWidth + 0.5 || r.left < -0.5; }).length,
                   adminTop: Math.round((items.find(e => /onclick|Admin|Connexion/.test(e.outerHTML) && /navigate\('login'\)/.test(e.getAttribute('onclick') || '')) || { getBoundingClientRect: () => ({ top: 9999 }) }).getBoundingClientRect().top),
                   expanded: document.getElementById('landMenuBtn').getAttribute('aria-expanded'), sticky: getComputedStyle(document.querySelector('.land-sticky-cta')).display };
        });
        ok(`${tag}: the menu opens with all eleven entries fully on screen`, m.open && m.n === 11 && m.bad === 0 && m.expanded === 'true', JSON.stringify(m));
        ok(`${tag}: Admin Login is in the menu, within the first screen`, m.adminTop < 700, String(m.adminTop));
        // Banners above the header (holiday offer, greetings) must not push the menu off a small phone.
        await pg.click('#landMenuBtn');
        await pg.setViewportSize({ width: W, height: 568 });
        const shown = await pg.evaluate(() => { const b = document.getElementById('holidayLandBanner'); b.innerHTML = '<div style="height:160px">x</div>'; b.style.display = ''; return b.offsetHeight; });
        await pg.click('#landMenuBtn');
        const t = await pg.evaluate(() => { const m = document.getElementById('landMenu'), r = m.getBoundingClientRect(), a = [...m.querySelectorAll('.lm-item')].find(e => /navigate\('login'\)/.test(e.getAttribute('onclick') || '')).getBoundingClientRect(); return { adminBottom: Math.round(a.bottom), menuBottom: Math.round(r.bottom), h: innerHeight }; });
        ok(`${tag}: on a 568 px tall phone with a banner, Admin Login is visible and the menu ends on screen`, shown >= 160 && t.adminBottom <= t.h && t.menuBottom <= t.h, JSON.stringify({ shown, ...t }));
        await pg.click('#landMenuBtn');
        ok(`${tag}: the banner is back once the menu closes`, await pg.evaluate(() => document.getElementById('holidayLandBanner').offsetHeight >= 160));
        ok(`${tag}: the bottom Start button steps aside while the menu is open`, m.sticky === 'none');
        await pg.keyboard.press('Escape'); await pg.waitForTimeout(150);
        ok(`${tag}: Escape closes it`, await pg.evaluate(() => !document.getElementById('landMenu').classList.contains('open')));
        if (W === 320 || W === 1024) {
          await pg.click('#landMenuBtn'); await pg.waitForTimeout(150);
          await pg.click('#landMenu [onclick="landMenuGo(\'landingPricing\')"]'); await pg.waitForTimeout(600);
          ok(`${tag}: choosing a section closes the menu and scrolls there`, await pg.evaluate(() => !document.getElementById('landMenu').classList.contains('open') && document.getElementById('landingPage').scrollTop > 300));
          await pg.evaluate(() => { document.getElementById('landingPage').scrollTop = 0; });
          await pg.click('#landMenuBtn'); await pg.waitForTimeout(150);
          await pg.click('#landMenu [onclick*="navigate(\'login\')"]'); await pg.waitForTimeout(500);
          ok(`${tag}: Admin Login from the menu opens the sign-in page`, await pg.evaluate(() => !document.getElementById('landingPage').classList.contains('show') && document.getElementById('page-login').classList.contains('active')));
        }
      } else {
        ok(`${tag}: wide screens keep the full links and no menu button`, !h.btnShown && h.sections);
      }
      if (lang === 'fr' && W === 320) {
        const labels = await pg.evaluate(() => [...document.querySelectorAll('#landMenu .lm-item')].map(e => e.innerText.trim()));
        ok('fr: the menu is in French', labels.includes('Tarifs') && labels.includes('Portail employé') && labels.includes('Connexion Admin'), labels.join(' | '));
      }
      ok(`${tag}: no page errors`, e2.length === 0, e2.join(' / '));
      await ctx.close();
    }
  }
}

// The footer is where the topic and guide pages are linked from. A page missing there is linked from nowhere.
{
  console.log('\n── footer and static pages ───────────────');
  const { readdirSync, existsSync } = await import('node:fs');
  const SITE = 'https://www.punchclock.ca';
  const staticPages = lang => readdirSync(join(ROOT, lang), { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(ROOT, lang, d.name, 'index.html'))).map(d => `/${lang}/${d.name}/`);
  const pg = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const e3 = []; pg.on('pageerror', e => e3.push(e.message));
  await pg.goto(`http://127.0.0.1:${server.address().port}/index.html`, { waitUntil: 'networkidle' });
  for (const lang of ['en', 'fr']) {
    await pg.evaluate(l => setLang(l), lang); await pg.waitForTimeout(150);
    const shown = await pg.evaluate(() => [...document.querySelectorAll('#landingPage .land-foot a[href]')].filter(a => a.offsetParent !== null).map(a => a.getAttribute('href')));
    const missing = staticPages(lang).filter(h => !shown.includes(h));
    ok(`${lang}: the home page footer links to every topic and guide page`, staticPages(lang).length >= 12 && missing.length === 0, missing.join(' ') || shown.length + ' links');
  }
  await pg.evaluate(() => setLang('en')); await pg.waitForTimeout(100);
  await pg.click('#landingPage .lf-lang a[hreflang="fr"]'); await pg.waitForTimeout(200);
  ok('the footer language switch turns the page to French without leaving it',
    await pg.evaluate(() => document.documentElement.lang.startsWith('fr') && /index\.html$/.test(location.pathname)));
  ok('footer: no page errors', e3.length === 0, e3.join(' / '));
  await pg.close();

  for (const lang of ['en', 'fr']) {
    const all = staticPages(lang);
    const bad = all.filter(h => { const s = readFileSync(join(ROOT, h, 'index.html'), 'utf8');
      return !s.includes('class="tp-bar"') || !s.includes('class="tp-foot"') || all.some(o => !s.includes(`href="${SITE}${o}"`)); });
    ok(`${lang}: every static page has the shared header and footer, and links to all the others`, bad.length === 0, bad.join(' '));
  }
  const ph = await browser.newPage({ viewport: { width: 390, height: 800 } });
  await ph.goto(`http://127.0.0.1:${server.address().port}/en/pricing/index.html`, { waitUntil: 'domcontentloaded' });
  const closed = await ph.evaluate(() => ({ btn: document.querySelector('.tp-menu summary').getBoundingClientRect().right <= innerWidth, side: document.documentElement.scrollWidth > innerWidth + 1 }));
  ok('static page on a phone: the menu button is on screen, no sideways scroll', closed.btn && !closed.side, JSON.stringify(closed));
  await ph.click('.tp-menu summary'); await ph.waitForTimeout(150);
  const opened = await ph.evaluate(() => ({ open: document.querySelector('.tp-menu').open,
    links: [...document.querySelectorAll('.tp-panel a')].filter(a => { const r = a.getBoundingClientRect(); return r.height > 0 && r.left >= 0 && r.right <= innerWidth + 1; }).length }));
  ok('static page on a phone: the menu opens with its six links', opened.open && opened.links === 6, JSON.stringify(opened));
  await ph.close();
}

// Plan cards and comparison table hold the same facts in two places (index.html and tools/seo-pages/build.mjs).
// Every number must equal PLANS, and every line of a card must be a row of the table on the pricing page.
{
  console.log('\n── plan cards and comparison table ───────────────');
  const base = `http://127.0.0.1:${server.address().port}`;
  const pg = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const e4 = []; pg.on('pageerror', e => e4.push(e.message));
  await pg.goto(`${base}/index.html`, { waitUntil: 'networkidle' });
  const fin = n => (Number.isFinite(n) ? n : null);
  const plans = (await pg.evaluate(() => ['free', 'starter', 'growth', 'business'].map(k => ({ k, price: PLANS[k].price, co: PLANS[k].maxCompanies,
    sites: Number.isFinite(PLANS[k].maxSites) ? PLANS[k].maxSites : -1, emp: Number.isFinite(PLANS[k].maxEmployees) ? PLANS[k].maxEmployees : -1, adm: PLANS[k].maxCoAdmins }))))
    .map(p => ({ ...p, sites: p.sites < 0 ? null : fin(p.sites), emp: p.emp < 0 ? null : fin(p.emp) }));
  const norm = s => s.replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
  const tableOf = async path => {
    const t = await browser.newPage(); await t.goto(base + path, { waitUntil: 'domcontentloaded' });
    const r = await t.evaluate(() => ({ anchor: !!document.querySelector('h2#compare'),
      head: [...document.querySelectorAll('.ct thead th')].slice(1).map(th => ({ name: th.childNodes[0].textContent.trim(), price: th.querySelector('small').textContent.trim() })),
      rows: [...document.querySelectorAll('.ct tbody tr:not(.g)')].map(tr => ({ label: tr.querySelector('th').textContent.trim(),
        cells: [...tr.querySelectorAll('td')].map(td => (td.querySelector('svg') ? 'yes' : td.querySelector('.no') ? 'no' : td.textContent.trim())) })) }));
    await t.close(); return r;
  };
  const LANG = {
    en: { path: '/en/pricing/index.html', link: '/en/pricing/#compare', unlimited: /unlimited/i, included: /^Included$/, export: 'Report export', sched: 'Employee scheduling', seat: 'Extra employee or admin', seatAmt: '4.90', addonAmt: '14.95' },
    fr: { path: '/fr/tarifs/index.html', link: '/fr/tarifs/#compare', unlimited: /illimités/i, included: /^Incluse$/, export: 'Export des rapports', sched: 'Planification des horaires', seat: 'Employé ou admin supplémentaire', seatAmt: '4,90', addonAmt: '14,95' },
  };
  const shape = {};
  for (const lang of ['en', 'fr']) {
    const L = LANG[lang];
    await pg.evaluate(l => setLang(l), lang); await pg.waitForTimeout(150);
    const cards = await pg.evaluate(() => [...document.querySelectorAll('#landingPricing .price-card')].map(c => ({
      plan: c.querySelector('.price-name').getAttribute('data-i18n').replace('plan.', ''),
      amount: c.querySelector('.price-amount').firstChild.textContent.trim(),
      limits: c.querySelector('.price-sub').innerText.trim(),
      lines: [...c.querySelectorAll('.price-features li')].map(li => li.innerText.trim()),
      dim: c.querySelectorAll('.price-features li.dim').length })));
    ok(`${lang}: four cards, in plan order`, cards.map(c => c.plan).join() === plans.map(p => p.k).join(), cards.map(c => c.plan).join());
    const badAmount = cards.filter((c, i) => c.amount !== '$' + plans[i].price).map(c => c.plan + ' ' + c.amount);
    ok(`${lang}: each card shows the price the app charges`, badAmount.length === 0, badAmount.join(' | '));
    const badLimits = cards.filter((c, i) => { const p = plans[i];
      const want = [p.co, p.sites, p.emp, ...(p.k === 'free' ? [] : [p.adm])].filter(n => n !== null);
      return (c.limits.match(/\d+/g) || []).map(Number).join() !== want.join() || ((p.sites === null) !== L.unlimited.test(c.limits)); }).map(c => c.plan + ': ' + c.limits);
    ok(`${lang}: each card's limits line equals the app's plan limits`, badLimits.length === 0, badLimits.join(' | '));
    ok(`${lang}: a card lists only what the plan has (no greyed lines)`, cards.every(c => c.dim === 0 && c.lines.length >= 2));
    const note = await pg.evaluate(() => (document.querySelector('#landingPricing .plan-note') || {}).innerText || '');
    ok(`${lang}: the note under the cards gives the extra seat and the scheduling add-on prices`, note.includes(L.seatAmt) && note.includes(L.addonAmt), note.replace(/\s+/g, ' ').slice(-150));
    const link = await pg.evaluate(() => [...document.querySelectorAll('#landingPricing .plan-compare')].filter(a => a.offsetParent !== null).map(a => a.getAttribute('href')));
    ok(`${lang}: one "compare the plans" link, to this language's pricing page`, link.length === 1 && link[0] === L.link, link.join(' '));

    const tb = await tableOf(L.path);
    ok(`${lang}: the pricing page has the comparison table, with its anchor and four plan columns`, tb.anchor && tb.head.length === 4 && tb.rows.length >= 20, tb.rows.length + ' rows');
    const num = s => parseFloat(s.replace(',', '.').replace(/[^\d.]/g, ''));
    ok(`${lang}: the table's prices equal the app's`, tb.head.every((h, i) => num(h.price) === plans[i].price), tb.head.map(h => h.price).join(' | '));
    const lim = (row, key) => tb.rows[row].cells.every((c, i) => (plans[i][key] === null ? L.unlimited.test(c) : c === String(plans[i][key])));
    ok(`${lang}: the table's companies, sites, employees and admins equal the app's`, lim(0, 'co') && lim(1, 'sites') && lim(2, 'emp') && lim(3, 'adm'), tb.rows.slice(0, 4).map(r => r.cells.join('/')).join(' | '));
    const seat = tb.rows.find(r => r.label === L.seat), sched = tb.rows.find(r => r.label === L.sched), exp = tb.rows.find(r => r.label === L.export);
    ok(`${lang}: extra seat and scheduling rows carry the prices`, !!seat && seat.cells[0] === 'no' && seat.cells.slice(1).every(c => c.includes(L.seatAmt))
      && !!sched && sched.cells[0] === 'no' && sched.cells[1].includes(L.addonAmt) && L.included.test(sched.cells[2]) && L.included.test(sched.cells[3]), JSON.stringify([seat, sched]));
    ok(`${lang}: once a plan has a feature, every larger plan has it`, tb.rows.every(r => r.cells.every((c, i) => c !== 'no' || r.cells.slice(0, i).every(x => x === 'no'))));
    // Every card line is a table row, and the table gives it to that plan first.
    const lost = [];
    cards.forEach((c, i) => c.lines.forEach(line => {
      if (/PDF/.test(line)) { if (!exp || !/PDF/.test(exp.cells[i]) || (i > 0) !== /Excel/.test(exp.cells[i])) lost.push(line); return; }
      if (norm(line).startsWith(L.sched)) { if (!sched || !L.included.test(sched.cells[i])) lost.push(line); return; }
      const row = tb.rows.find(r => norm(r.label) === norm(line));
      if (!row || row.cells.findIndex(x => x !== 'no') !== i) lost.push(line);
    }));
    ok(`${lang}: every line of the cards is a row of the table, starting at the same plan`, lost.length === 0, lost.join(' | '));
    shape[lang] = tb.rows.map(r => r.cells.map(c => (c === 'yes' || c === 'no' ? c : 'text')).join());
  }
  ok('the English and French tables have the same rows and the same answers', shape.en.length === shape.fr.length && shape.en.every((r, i) => r === shape.fr[i]));
  await pg.evaluate(() => setLang('en'));

  // The cards line up: same top for the four buttons on a wide screen, one column on a phone, table scrolls inside its box.
  await pg.setViewportSize({ width: 1440, height: 900 }); await pg.waitForTimeout(200);
  const tops = await pg.evaluate(() => [...document.querySelectorAll('#landingPricing .price-cta')].map(b => Math.round(b.getBoundingClientRect().top)));
  ok('wide screen: the four plan buttons sit on one line', tops.length === 4 && tops.every(y => Math.abs(y - tops[0]) <= 1), tops.join(' '));
  ok('plan cards: no page errors', e4.length === 0, e4.join(' / '));
  await pg.close();
  const ph = await browser.newPage({ viewport: { width: 390, height: 800 } });
  await ph.goto(`${base}/fr/tarifs/index.html`, { waitUntil: 'domcontentloaded' });
  const sc = await ph.evaluate(() => { const w = document.querySelector('.ct-wrap'); const before = document.querySelector('.ct tbody th[scope=row]').getBoundingClientRect().left; w.scrollLeft = 200;
    return { page: document.documentElement.scrollWidth <= innerWidth + 1, scrolls: w.scrollWidth > w.clientWidth + 1 && w.scrollLeft > 0, stuck: Math.abs(document.querySelector('.ct tbody th[scope=row]').getBoundingClientRect().left - before) <= 1 }; });
  ok('phone: the table scrolls inside its box, the feature names stay in place, the page does not scroll sideways', sc.page && sc.scrolls && sc.stuck, JSON.stringify(sc));
  await ph.close();
}

ok('no page errors', errs.length===0, errs.join(' / '));
await page.close();
await browser.close(); server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
