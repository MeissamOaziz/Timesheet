// Review form, dashboard prompt, landing testimonials and the super admin list, run in jsdom (no browser needed).
// Who may write, when the prompt appears (21 days in, 120 days after "Not now", never once a review exists, never on
// top of another prompt), that the consent box starts unticked and carries the server wording, that names are only
// sent with consent, and that every customer-typed text is escaped.
import { JSDOM, VirtualConsole } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)),'..','index.html'),'utf8');
const errors=[];
const vc=new VirtualConsole(); vc.on('jsdomError',e=>errors.push(String(e.message||e).slice(0,200))); vc.on('error',e=>errors.push('console.error '+String(e).slice(0,150)));
const dom = new JSDOM(html, { runScripts:'dangerously', url:'https://www.punchclock.ca/', virtualConsole:vc, pretendToBeVisual:true,
  beforeParse(w){ w.fetch=async()=>({ok:true,status:200,text:async()=>'[]',json:async()=>[]}); w.matchMedia=w.matchMedia||(()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}})); w.scrollTo=()=>{}; w.IntersectionObserver=class{observe(){}unobserve(){}disconnect(){}}; const fake=new Proxy(function(){},{get:(t,k)=>k==='canvas'?{}:(k==='measureText'?()=>({width:0}):fake),apply:()=>fake,set:()=>true}); w.HTMLCanvasElement.prototype.getContext=()=>fake; w.HTMLCanvasElement.prototype.toDataURL=()=>''; } });
const w=dom.window; const E=s=>w.eval(s);
await new Promise(r=>setTimeout(r,1500));
let pass=0,fail=0; const ok=(n,c,x='')=>{c?pass++:fail++;console.log(`  ${c?'PASS':'FAIL'}  ${n}${x?'  '+x:''}`);};
const tick=()=>new Promise(r=>setTimeout(r,60));
const DAY=86400000;
E(`window.__rpc=[]; window.__answers={}; DB.rpc=async(fn,args)=>{window.__rpc.push({fn,args}); const a=window.__answers[fn]; return typeof a==='function'?a(args):(a===undefined?{ok:true}:a);};`);
const sess=(role='admin',extra={})=>E(`localStorage.setItem('pc_sess',JSON.stringify(${JSON.stringify({id:'a1',email:'o@t.ca',role,token:'tok_owner_aaaaaaaaaaaa',...extra})})); window._demoMode=false;`);
const promptShown=()=>E(`(function(){const el=document.getElementById('reviewPrompt');return el&&el.style.display!=='none'&&el.innerHTML.trim()?el.textContent.replace(/\\s+/g,' ').trim():null})()`);

for(const lang of ['en','fr']){
  console.log(`\n── ${lang.toUpperCase()}`);
  E(`setLang('${lang}')`);
  // who may write
  sess('manager'); ok('manager cannot write a review', E('canWriteReview()')===false);
  sess('super_admin'); ok('super admin cannot write a review', E('canWriteReview()')===false);
  sess('admin'); E('window._demoMode=true'); ok('demo cannot write a review', E('canWriteReview()')===false);
  sess('admin'); ok('owner can write a review', E('canWriteReview()')===true);
  sess('admin',{parent_admin_id:'p1'}); ok('co-admin can write a review', E('canWriteReview()')===true);
  sess('admin');

  // prompt timing
  E(`currentPage='dashboard'; ['pc_review_done','pc_review_asked_at','pc_review_first_seen'].forEach(k=>localStorage.removeItem(k));
     ['setupChecklist','payrollPrompt','feedbackPrompt'].forEach(id=>{const e=document.getElementById(id); if(e){e.style.display='none'; if(id==='feedbackPrompt') e.innerHTML='';}});
     window.__answers.review_get_mine={ok:true,review:null,suggest:{first_name:'Marie',company:'Boulangerie Soleil'}}; __rpc.length=0;`);
  await E('renderReviewPrompt()'); await tick();
  ok('first visit only records the start date', promptShown()===null && !!E(`localStorage.getItem('pc_review_first_seen')`));
  E(`localStorage.setItem('pc_review_first_seen',String(Date.now()-10*${DAY}))`); await E('renderReviewPrompt()'); await tick();
  ok('not asked before 21 days', promptShown()===null);
  ok('no server call while it is too early', E('__rpc.length')===0);
  E(`localStorage.setItem('pc_review_first_seen',String(Date.now()-30*${DAY}))`);
  E(`document.getElementById('setupChecklist').style.display=''`); await E('renderReviewPrompt()'); await tick();
  ok('never stacks on the setup checklist', promptShown()===null);
  E(`document.getElementById('setupChecklist').style.display='none'`);
  E(`(function(){const f=document.getElementById('feedbackPrompt'); f.style.display=''; f.innerHTML='<div>q</div>';})()`); await E('renderReviewPrompt()'); await tick();
  ok('never stacks on the welcome-back question', promptShown()===null);
  E(`(function(){const f=document.getElementById('feedbackPrompt'); f.style.display='none'; f.innerHTML='';})()`);
  await E('renderReviewPrompt()'); await tick();
  const txt=promptShown();
  ok('asked after 30 days', !!txt, (txt||'').slice(0,60));
  ok('prompt text has no raw key', !!txt && !/\brv\.[a-zA-Z]/.test(txt));
  E('reviewPromptLater()'); await E('renderReviewPrompt()'); await tick();
  ok('"Not now" waits 120 days', promptShown()===null);
  E(`localStorage.setItem('pc_review_asked_at',String(Date.now()-121*${DAY}))`); await E('renderReviewPrompt()'); await tick();
  ok('asked again after 120 days', !!promptShown());
  E(`window.__answers.review_get_mine={ok:true,review:{rating:5,comment:'x'},suggest:{}}`); E(`localStorage.removeItem('pc_review_asked_at')`);
  await E('renderReviewPrompt()'); await tick();
  ok('never asked once a review exists', promptShown()===null && E(`localStorage.getItem('pc_review_done')`)==='1');
  await E('renderReviewPrompt()'); await tick();
  ok('and no further server call after that', E(`__rpc.filter(c=>c.fn==='review_get_mine').length`)<=4);

  // modal: new review
  E(`window.__answers.review_get_mine={ok:true,review:null,suggest:{first_name:'Marie',company:'Boulangerie <b>Soleil</b>'}}; __rpc.length=0`);
  await E('openReviewModal()'); await tick();
  ok('modal opens', E(`document.getElementById('reviewModal').classList.contains('open')`));
  ok('consent box starts unticked', E(`document.getElementById('rvConsent').checked`)===false);
  ok('names hidden until consent is ticked', E(`document.getElementById('rvConsentFields').style.display`)==='none');
  ok('consent text is the full wording in the page language', E(`document.getElementById('rvConsentText').textContent===REVIEW_CONSENT['${lang}']`));
  ok('suggested company is escaped, not HTML', E(`document.getElementById('rvCompany').value`)==='Boulangerie <b>Soleil</b>' && !E(`document.querySelector('#reviewModalBody b')`));
  ok('suggested first name filled', E(`document.getElementById('rvFirst').value`)==='Marie');
  const body=E(`document.getElementById('reviewModalBody').textContent`);
  ok('modal has no raw key', !/\brv\.[a-zA-Z]/.test(body), (body.match(/\brv\.[a-zA-Z]+/g)||[]).join(','));
  await E('submitReview()'); await tick();
  ok('no rating, no send', E(`__rpc.filter(c=>c.fn==='review_submit').length`)===0 && /\S/.test(E(`document.getElementById('rvMsg').textContent`)));
  E('setReviewRating(4)'); E(`document.getElementById('rvComment').value='Simple and fast'`);
  await E('submitReview()'); await tick();
  let call=E(`JSON.stringify(__rpc.find(c=>c.fn==='review_submit'))`); call=call&&JSON.parse(call);
  ok('private review sent without consent or names', call && call.args.p_consent===false && call.args.p_first_name===null && call.args.p_consent_version===null && call.args.p_rating===4);
  ok('identified by the session token only', call && call.args.p_session==='tok_owner_aaaaaaaaaaaa' && !('p_admin_id' in call.args));
  ok('language sent', call && call.args.p_lang===lang);
  ok('modal closes after saving', !E(`document.getElementById('reviewModal').classList.contains('open')`));

  // modal: consent path and validation
  E('__rpc.length=0'); await E('openReviewModal()'); await tick();
  E('setReviewRating(5)'); E(`document.getElementById('rvComment').value='Great'`);
  E(`document.getElementById('rvConsent').checked=true; toggleReviewConsent()`);
  ok('ticking shows the name fields', E(`document.getElementById('rvConsentFields').style.display`)==='');
  await E('submitReview()'); await tick();
  ok('consent with a one-word comment is stopped', E(`__rpc.filter(c=>c.fn==='review_submit').length`)===0);
  E(`document.getElementById('rvComment').value='Our crew loves it'; document.getElementById('rvFirst').value='Marie Claire Tremblay'`);
  await E('submitReview()'); await tick();
  ok('a full name is stopped', E(`__rpc.filter(c=>c.fn==='review_submit').length`)===0);
  E(`document.getElementById('rvFirst').value='Marie'; document.getElementById('rvCompany').value=''`);
  await E('submitReview()'); await tick();
  ok('consent without a company is stopped', E(`__rpc.filter(c=>c.fn==='review_submit').length`)===0);
  E(`document.getElementById('rvCompany').value='Boulangerie Soleil'`);
  await E('submitReview()'); await tick();
  call=JSON.parse(E(`JSON.stringify(__rpc.find(c=>c.fn==='review_submit')||null)`));
  ok('consent sent with version and names', call && call.args.p_consent===true && call.args.p_consent_version==='v1' && call.args.p_first_name==='Marie' && call.args.p_company==='Boulangerie Soleil');
  E(`window.__answers.review_submit={ok:false,error:'rate_limited'}; __rpc.length=0`);
  await E('openReviewModal()'); await tick(); E('setReviewRating(3)'); await E('submitReview()'); await tick();
  ok('server refusal shown in words', /\S/.test(E(`document.getElementById('rvMsg').textContent`)) && !/rate_limited/.test(E(`document.getElementById('rvMsg').textContent`)));
  E(`window.__answers.review_submit={ok:true}; closeModal('reviewModal')`);

  // existing review with consent: withdraw and delete are offered
  E(`window.__answers.review_get_mine={ok:true,review:{rating:5,comment:'Love it, truly',display_first_name:'Marie',display_company:'Soleil',publish_consent:true,published:true},suggest:{}}`);
  await E('openReviewModal()'); await tick();
  ok('existing consent shows ticked', E(`document.getElementById('rvConsent').checked`)===true);
  ok('withdraw is offered', !!E(`[...document.querySelectorAll('#reviewModalBody button')].find(b=>b.textContent===t('rv.withdraw'))`));
  ok('delete is offered', !!E(`[...document.querySelectorAll('#reviewModalBody button')].find(b=>b.textContent===t('rv.delete'))`));
  ok('published status shown', E(`document.querySelector('#reviewModalBody .rv-status').textContent===t('rv.stPublished')`));
  E(`window.uiConfirm=async()=>true; __rpc.length=0`);
  await E('withdrawReviewConsent()'); await tick();
  ok('withdraw calls the server with the token', E(`__rpc.some(c=>c.fn==='review_withdraw_consent'&&c.args.p_session==='tok_owner_aaaaaaaaaaaa')`));
  await E('deleteMyReview()'); await tick();
  ok('delete calls the server', E(`__rpc.some(c=>c.fn==='review_delete_mine')`));
  E(`closeModal('reviewModal')`);

  // landing
  E(`_tmLoaded=false; window.__answers.public_testimonials=[]`); await E('loadLandingTestimonials()'); await tick();
  ok('landing section hidden with no testimonials', E(`document.getElementById('landingTestimonials').style.display`)==='none');
  E(`_tmLoaded=false; window.__answers.public_testimonials=[{first_name:'Marie',company:'<img src=x onerror=alert(1)>',rating:5,comment:'Fast <script>x</script>',lang:'${lang}'}]`);
  await E('loadLandingTestimonials()'); await tick();
  ok('landing section shows a published testimonial', E(`document.getElementById('landingTestimonials').style.display`)==='' && /Marie/.test(E(`document.getElementById('landingTestimonialsGrid').textContent`)));
  ok('testimonial text is escaped', !E(`document.querySelector('#landingTestimonialsGrid img, #landingTestimonialsGrid script')`));
  const callsBefore=E(`__rpc.filter(c=>c.fn==='public_testimonials').length`); await E('loadLandingTestimonials()');
  ok('read once per page load', E(`__rpc.filter(c=>c.fn==='public_testimonials').length`)===callsBefore);

  // super admin list
  sess('super_admin');
  E(`window.__answers.admin_list_reviews={ok:true,reviews:[
    {id:'r1',rating:5,comment:'<b>x</b>',source:'web',lang:'en',publish_consent:false,status:'new',consent_log:[],account_email:'a@b.c'},
    {id:'r2',rating:4,comment:'ok',source:'web',lang:'fr',publish_consent:true,display_first_name:'Luc',display_company:'Acme',consent_at:'2026-12-16T00:00:00Z',consent_version:'v1',status:'new',consent_log:[{action:'granted',at:'2026-12-16T00:00:00Z',version:'v1',lang:'fr',text:'J’accepte',source:'web'}]}]}`);
  await E('loadReviewsAdmin()'); await tick();
  const cards=E(`document.querySelectorAll('#reviewsAdminList .rv-admin-card').length`);
  ok('admin list shows both reviews', cards===2);
  ok('publish disabled without consent', E(`[...document.querySelectorAll('#reviewsAdminList .rv-admin-card')][0].querySelector('button.btn-primary').disabled`)===true);
  ok('publish enabled with consent', E(`[...document.querySelectorAll('#reviewsAdminList .rv-admin-card')][1].querySelector('button.btn-primary').disabled`)===false);
  ok('admin list escapes comments', !E(`document.querySelector('#reviewsAdminList b')`));
}
console.log('\npage errors:', errors.filter(e=>!/Could not load (script|link)|Not implemented|getContext|leaflet|L is not defined|XLSX/i.test(e)).slice(0,8));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
