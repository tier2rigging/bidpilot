// BidPilot — 🏛 SAM.gov tab: contract opportunities from SAM.gov (non-DIBBS work), filled daily by ingest/sam.mjs.
// Kept in its own file so it stays out of the way of index.html. Uses index.html's helpers ($, esc, store, CRM, crmSave, nowIso, toast).
// Stars/skips are saved in CRM.picks under "sam:<key>" so they sync like everything else.
(function(){
const TY={o:'Solicitation',k:'Combined synopsis/solicitation',p:'Presolicitation',r:'Sources sought'};
const SB=new Set(['','SBA','SBP','NONE']); // unrestricted or small-business set-asides (no 8(a)/HUBZone/SDVOSB/WOSB-only)
const SF_DEF={q:'',scope:'mine',ty:'okpr',sa:'',dla:'hide',min:'0',star:'',done:''};
let SF={...SF_DEF,...store.get('bp_samf',{})},N=25,rows=[];

// ---- tab + view (added without touching the other tabs' code) ----
const nav=document.querySelector('header nav');
nav.insertAdjacentHTML('beforeend','<button id="tabSam" title="Contract opportunities from SAM.gov: rigging, slings, tie-downs and other non-DIBBS buys">🏛 SAM.gov <span id="samCount"></span></button>');
document.getElementById('drawer').insertAdjacentHTML('beforebegin',`<main id="samView" class="hidden">
  <aside class="card" id="samSide"><details id="samFD"${matchMedia('(max-width:760px)').matches?'':' open'}><summary><b>🔎 Filter</b> <span class="small" id="samFOn"></span></summary><div id="samFilt"></div></details></aside>
  <section class="card">
    <div class="bar"><div><strong id="samHead">SAM.gov opportunities</strong><div class="small" id="samSub"></div></div></div>
    <div id="samList"></div>
    <div style="text-align:center;margin-top:10px"><button class="btn" id="samMore">Show 25 more</button></div>
  </section></main>`);
document.head.insertAdjacentHTML('beforeend',`<style>
#samView{grid-template-columns:280px minmax(0,1fr);align-items:start}
#samSide summary{cursor:pointer;list-style:none}#samSide summary::-webkit-details-marker{display:none}
#samSide{position:sticky;top:calc(var(--hdrH,58px) + 12px);max-height:calc(100vh - var(--hdrH,58px) - 24px);overflow:auto}
.sam{border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:10px;display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);gap:14px}
.sam.done{opacity:.6}.sam h3{margin:0 0 4px;font-size:15px}.sam h3 a{color:inherit;text-decoration:none}.sam h3 a:hover{text-decoration:underline}
.sam .why{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}.sam .lbl{font-size:11px;font-weight:700;text-transform:uppercase;color:var(--mute);margin-bottom:2px}
.sam .due{font-size:18px;font-weight:800}.sam .acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}.sam .acts .btn{font-size:12px;padding:4px 9px;text-decoration:none}
.samHelp{border:1px dashed var(--line);border-radius:10px;padding:14px;font-size:14px;line-height:1.55}.samHelp ol{margin:6px 0 6px 18px;padding:0}
@media (max-width:760px){#samView{grid-template-columns:minmax(0,1fr)!important;padding:10px;gap:10px}#samSide{position:static;max-height:none}
  .sam{grid-template-columns:minmax(0,1fr);gap:8px;padding:10px}.sam .acts .btn{flex:1;text-align:center;padding:8px}}
</style>`);
const tab=$('#tabSam'),view=$('#samView');
tab.onclick=()=>{document.querySelectorAll('body>main').forEach(m=>m.classList.toggle('hidden',m!==view));nav.querySelectorAll('button').forEach(b=>b.classList.toggle('on',b===tab));if(location.hash!=='#sam')history.replaceState(null,'','#sam');render();window.scrollTo(0,0)};
// Any other tab hides this view (their own handlers don't know about it).
nav.addEventListener('click',e=>{const b=e.target.closest('button');if(!b||b===tab)return;view.classList.add('hidden');tab.classList.remove('on');if(location.hash==='#sam')history.replaceState(null,'',location.pathname+location.search)});

// ---- data ----
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'America/New_York'});
const daysLeft=d=>d?Math.round((new Date(d+'T12:00:00')-new Date(today()+'T12:00:00'))/864e5):null;
const mk=r=>CRM.picks['sam:'+r.k]||{};
function load(){const s=document.createElement('script');s.src='data/sam.js?v='+Date.now();s.onload=()=>{rows=((window.SAM_DATA||{}).rows)||[];count();if(!view.classList.contains('hidden'))render()};s.onerror=()=>{rows=[];if(!view.classList.contains('hidden'))render()};document.body.appendChild(s)}
function pass(r,ign){
  if(r.dl&&daysLeft(r.dl)<0)return false;
  if(!ign&&SF.done!=='1'&&mk(r).st==='skip')return false;
  if(SF.star==='1'&&!mk(r).star)return false;
  if(SF.scope==='mine'&&!r.m)return false;
  if(!SF.ty.includes(r.ty))return false;
  if(SF.sa==='sb'&&!SB.has(String(r.sa||'').toUpperCase()))return false;
  if(SF.dla==='hide'&&r.dla)return false;
  if(SF.dla==='only'&&!r.dla)return false;
  if(+SF.min>0&&r.dl&&daysLeft(r.dl)<+SF.min)return false;
  if(SF.q){const h=[r.t,r.sol,r.psc,r.naics,r.dep,r.sub,r.off,r.state,r.city].join(' ').toUpperCase();if(!SF.q.toUpperCase().split(/\s+/).every(w=>h.includes(w)))return false}
  return true;
}
function count(){const n=rows.filter(r=>r.m&&!r.dla&&mk(r).st!=='skip'&&!(r.dl&&daysLeft(r.dl)<0)).length;$('#samCount').textContent=n?`(${n})`:''}
const fscName=c=>(window.FSC_NAMES||{})[c]||'';
const dShort=d=>d?new Date(d+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'}):'';

// ---- filter panel ----
function filt(){
  const o=(k,v,t)=>`<option value="${v}"${SF[k]===v?' selected':''}>${t}</option>`;
  $('#samFilt').innerHTML=`<label>Search</label><input data-k="q" value="${esc(SF.q)}" placeholder="Title, agency, PSC, state…">
  <label>Show</label><select data-k="scope">${o('scope','mine','My line (rigging, slings, tie-downs…)')}${o('scope','all','My line + all other product buys')}</select>
  <label>Notice type</label><select data-k="ty">${o('ty','okpr','All open notices')}${o('ty','ok','Solicitations (can bid now)')}${o('ty','pr','Presolicitations & sources sought')}</select>
  <label>Set-aside</label><select data-k="sa">${o('sa','','Any')}${o('sa','sb','Open to me: unrestricted or small business')}</select>
  <label>DLA notices</label><select data-k="dla">${o('dla','hide','Hide DLA (already in DIBBS)')}${o('dla','','Show DLA too')}${o('dla','only','DLA only')}</select>
  <label>Due in at least</label><select data-k="min">${o('min','0','Any time')}${o('min','3','3 days')}${o('min','7','7 days')}${o('min','14','14 days')}</select>
  <label class="pkChk" style="margin-top:10px!important"><input type="checkbox" data-k="star"${SF.star==='1'?' checked':''}> ⭐ Starred only</label>
  <label class="pkChk" style="margin-top:6px!important"><input type="checkbox" data-k="done"${SF.done==='1'?' checked':''}> Show skipped</label>
  <div style="margin-top:10px"><button class="btn" id="samReset">Reset</button></div>
  <p class="small" style="margin-top:12px">"My line" is FSC/PSC 1670, 3940, 3990, 4010, 4020, 5340, 8305, 8315, 2540, 3950, rope/webbing NAICS, or titles with sling, strap, tie-down, webbing, rigging, parachute, rope, hoist, shackle and similar. Bolts, medical and aircraft parts are left out.</p>`;
  let t;$('#samFilt').querySelectorAll('[data-k]').forEach(el=>{const go=()=>{SF[el.dataset.k]=el.type==='checkbox'?(el.checked?'1':''):el.value.trim();store.set('bp_samf',SF);N=25;render(false)};el.onchange=go;if(el.tagName==='INPUT'&&el.type!=='checkbox')el.oninput=()=>{clearTimeout(t);t=setTimeout(go,250)}});
  $('#samReset').onclick=()=>{SF={...SF_DEF};store.set('bp_samf',SF);N=25;render()};
  const on=Object.keys(SF_DEF).filter(k=>SF[k]!==SF_DEF[k]).length;$('#samFOn').textContent=on?`(${on} changed)`:'';
}

// ---- list ----
function card(r,i){
  const m=mk(r),dl=daysLeft(r.dl),skip=m.st==='skip';
  const ag=[r.sub&&r.sub!==r.dep?r.sub:r.dep,r.off].filter(Boolean).join(' · ');
  const tyT=r.ty==='o'||r.ty==='k'?'t-ok':'t-warn';
  const sa=r.sad?`<span class="tag ${SB.has(String(r.sa||'').toUpperCase())?'t-ok':'t-warn'}" title="${esc(r.sa)}">${esc(r.sad.replace(/\s*\(FAR[^)]*\)/,''))}</span>`:'<span class="tag" title="No set-aside">Unrestricted</span>';
  const mail=r.poc&&r.poc.e?`mailto:${encodeURIComponent(r.poc.e)}?subject=${encodeURIComponent((r.sol?r.sol+' ':'')+r.t)}&body=${encodeURIComponent(`Hello${r.poc.n?' '+r.poc.n.split(' ')[0]:''},\n\nRegarding ${r.sol||'this notice'} (${r.t}) on SAM.gov:\n\n\n\n`+(window.CFG&&CFG.sig?CFG.sig:''))}`:'';
  return `<div class="sam${skip?' done':''}" data-i="${i}">
   <div><h3><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.t)}</a></h3>
    <div class="small">${esc(ag)}${r.sol?` · <b>${esc(r.sol)}</b>`:''}</div>
    <div class="small">PSC <b>${esc(r.psc)}</b>${fscName(r.psc)?' '+esc(fscName(r.psc)):''}${r.naics?` · NAICS ${esc(r.naics)}`:''}${r.city||r.state?` · ${esc([r.city,r.state].filter(Boolean).join(', '))}`:''}</div>
    <div class="why"><span class="tag ${tyT}">${esc(TY[r.ty]||r.ty)}</span>${sa}${r.dla?'<span class="tag" title="Also posted on DIBBS">DLA</span>':''}${r.fs===today()?'<span class="tag t-ok">🆕 New today</span>':''}${(r.why||[]).map(w=>`<span class="tag t-acc">${esc(w)}</span>`).join('')}${skip?'<span class="tag t-warn">Skipped</span>':''}</div>
    <div class="acts"><button class="btn samStar">${m.star?'⭐ Starred':'☆ Star'}</button><a class="btn p" target="_blank" rel="noopener" href="${esc(r.url)}">Open on SAM.gov</a>${BP_GAI.samBtn(r)}${mail?`<a class="btn" href="${esc(mail)}" title="Email the contracting officer">✉ Email buyer</a>`:''}${skip?'<button class="btn samUnskip">Unskip</button>':'<button class="btn samSkip">Skip</button>'}</div></div>
   <div><div class="lbl">Response due</div><div class="due">${r.dl?esc(dShort(r.dl)):'Not set'}${r.dlt?` <span class="small">${esc(r.dlt)} ET</span>`:''}</div>
    <div class="small">${dl==null?'':dl===0?'<b style="color:var(--acc)">Due today</b>':dl<=3?`<b style="color:var(--acc)">${dl} day${dl>1?'s':''} left</b>`:`${dl} days left`} · Posted ${esc(dShort(r.pd))}</div>
    ${r.poc?`<div class="lbl" style="margin-top:10px">Buyer</div><div class="small">${esc(r.poc.n||'')}${r.poc.e?`<br><a href="mailto:${esc(r.poc.e)}">${esc(r.poc.e)}</a>`:''}${r.poc.p?`<br>${esc(r.poc.p)}`:''}</div>`:''}</div></div>`;
}
let LIST=[];
function render(full=true){
  if(full)filt();else{const on=Object.keys(SF_DEF).filter(k=>SF[k]!==SF_DEF[k]).length;$('#samFOn').textContent=on?`(${on} changed)`:''}
  const S=window.SAM_DATA;
  if(!S||!S.key||!rows.length&&!S.doneThrough){$('#samHead').textContent='SAM.gov opportunities';$('#samSub').textContent='';$('#samMore').style.display='none';
    $('#samList').innerHTML=S&&S.error?`<div class="samHelp"><b>SAM.gov didn't answer the last run.</b><br>${esc(S.error)}<br><br>If it says the key was refused, check the SAM_API_KEY secret. If it says the daily limit was reached, it picks up again tomorrow.</div>`:help();return}
  LIST=rows.filter(r=>pass(r)).sort((a,b)=>(b.m-a.m)||((b.pd||'').localeCompare(a.pd||''))||((a.dl||'9').localeCompare(b.dl||'9')));
  const mine=rows.filter(r=>r.m&&pass(r,true)).length;
  $('#samHead').textContent=`${LIST.length.toLocaleString()} SAM.gov opportunit${LIST.length===1?'y':'ies'}`;
  $('#samSub').innerHTML=`Updated ${esc(new Date(S.updated).toLocaleString('en-US',{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}))} · notices posted through ${esc(dShort(S.doneThrough))}${SF.scope==='mine'?'':` · ${mine} in my line`}${S.error?` · <span style="color:var(--warn)">last run: ${esc(S.error.slice(0,80))}</span>`:''}`;
  $('#samList').innerHTML=LIST.length?LIST.slice(0,N).map(card).join(''):`<div class="small" style="padding:20px;text-align:center">Nothing matches these filters right now.${SF.scope==='mine'?' Try "My line + all other product buys".':''}</div>`;
  $('#samMore').style.display=LIST.length>N?'':'none';$('#samMore').textContent=`Show ${Math.min(25,LIST.length-N)} more`;
  count();
}
function help(){return `<div class="samHelp"><b>Turn on SAM.gov (one time, about 5 minutes)</b>
  <ol><li>Sign in at <a href="https://sam.gov" target="_blank" rel="noopener">sam.gov</a> (your Login.gov account), then open <a href="https://sam.gov/workspace/profile/account-details" target="_blank" rel="noopener">Account Details</a>.</li>
  <li>Next to <b>Public API Key</b>, click the 👁 eye icon, enter the one-time code SAM.gov emails you, and copy the key.</li>
  <li>On GitHub open <a href="https://github.com/tier2rigging/bidpilot/settings/secrets/actions/new" target="_blank" rel="noopener">New repository secret</a>. Name it <b>SAM_API_KEY</b>, paste the key, and click <b>Add secret</b>.</li></ol>
  The next daily update fills this tab. SAM.gov keys expire after about 90 days: when this tab says the key was refused, get a new one the same way and paste it into the same secret.</div>`}
$('#samList').addEventListener('click',e=>{
  const c=e.target.closest('.sam');if(!c)return;const r=LIST[+c.dataset.i];if(!r)return;const id='sam:'+r.k,cur=CRM.picks[id]||{};
  const put=v=>{if(!v.star&&!v.st){delete CRM.picks[id];CRM.deleted['k:'+id]=nowIso()}else{CRM.picks[id]={...v,saved:nowIso()};delete CRM.deleted['k:'+id]}crmSave();render(false)};
  if(e.target.closest('.samStar'))return put({...cur,star:!cur.star,t:r.t});
  if(e.target.closest('.samSkip')){put({...cur,st:'skip'});toast('Skipped. Tick "Show skipped" to bring it back.');return}
  if(e.target.closest('.samUnskip'))return put({...cur,st:''});
});
$('#samMore').onclick=()=>{N+=25;render(false)};
load();
if(location.hash==='#sam')setTimeout(()=>tab.click(),0);
})();
