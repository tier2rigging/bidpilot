// Best bids: RFQs the daily run found a source for and that pass Tier's money rules after every cost.
// The repo is public, so the results sit encrypted (AES-GCM) in best.json on the best-data branch. The code that opens them
// is typed in once and kept with your personal settings (CFG.bestKey), never in the repo.
(function(){
const B={map:{},at:'',state:'',get:r=>B.map[key(r)]||null,count:()=>B.rows().length};
const b64=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0));
const mine=()=>!SERVER||(SERVER.admin&&isHomeWs());
const url=()=>(CFG.bestBase||'https://raw.githubusercontent.com/tier2rigging/bidpilot/best-data/')+'best.json';
async function open(code){const f=await fetch(url(),{cache:'no-cache'});if(!f.ok)throw new Error('none');const j=await f.json();
  let k;try{k=await crypto.subtle.importKey('raw',b64(code),'AES-GCM',false,['decrypt']);const t=await crypto.subtle.decrypt({name:'AES-GCM',iv:b64(j.iv)},k,b64(j.ct));return JSON.parse(new TextDecoder().decode(t))}catch{throw new Error('code')}}
const redraw=()=>{if(!$('#picksView').classList.contains('hidden'))renderPicks()};
B.load=async()=>{if(!mine()){B.map={};B.state='';return}
  if(!CFG.bestKey){B.map={};B.state='locked';return redraw()}
  try{const d=await open(CFG.bestKey);B.map=d.best||{};B.at=d.at||'';B.state='ok'}catch(e){B.state=e.message==='code'?'locked':'off'}redraw()};
// Rows with a result: still to do (not skipped or sent) and still in the data, even if a picks rule would hide them.
B.rows=()=>Object.keys(B.map).length?D.rows.filter(r=>B.map[key(r)]&&!pkState(r)):[];
const net=r=>{const e=B.get(r);return e?(e.net>0?1e6+e.net:e.bid*e.qty-e.maxCost*e.qty):-1};
B.cmp=(a,b)=>net(b.r)-net(a.r);
const m=v=>pkMoney(v),est=(e,k)=>(e.est||[]).includes(k)?' (estimate)':'';
const link=u=>/^https:\/\//.test(u||'')?u:'';
B.tag=r=>{const e=B.get(r);return e?`<span class="tag bestT">💰 ${e.net>0?`Best bid: ${m(e.net)} net`:'Worth a quote'}</span>`:''};
B.card=r=>{const e=B.get(r);if(!e)return '';
  const costs=[['shipping','ship'],['packaging','pack'],['duty','duty'],['other','other']].filter(([,k])=>e[k]>0).map(([l,k])=>`${l} ${m(e[k])}${est(e,k)}`).join(' + ');
  const who=link(e.url)?`<a target="_blank" rel="noopener" href="${esc(link(e.url))}">${esc(e.seller||'seller')} ↗</a>`:`<b>${esc(e.seller||'')}</b>`;
  const top=e.net>0?`<div><div class="lbl">Buy at</div><b>${m(e.cost)}</b>/ea<br>${who}</div><div><div class="lbl">Bid</div><b>${m(e.bid)}</b>/ea<br><span class="small">last paid ${e.last?m(e.last):'unknown'}</span></div><div><div class="lbl">In your pocket</div><b class="bestN">${m(e.net)}</b><br><span class="small">${esc(e.pct)}% after costs</span></div>`
    :`<div><div class="lbl">Ask</div>${who}${e.to?`<br><a href="${mailto({name:e.seller,email:e.to,cage:((r[15]||[])[0]||[])[0]},[r])}">✉ ${esc(e.to)}</a>`:''}${e.phone?`<br><a href="tel:${esc(e.phone)}">📞 ${esc(e.phone)}</a>`:''}</div><div><div class="lbl">Pay up to</div><b class="bestN">${m(e.maxCost)}</b>/ea</div><div><div class="lbl">If you bid</div><b>${m(e.bid)}</b>/ea<br><span class="small">last paid ${e.last?m(e.last):'unknown'}</span></div>`;
  return `<div class="bestB"><div class="bestG">${top}</div><div class="small">Counted for all ${esc(e.qty)}: ${costs||'no extra costs'}. ${e.net>0?`Still passes if the part costs up to ${m(e.maxCost)}.`:'At that price you keep at least $500 and 15%.'}</div>${e.warn||e.note?`<div class="small">${e.warn?`<b>${esc(e.warn)}.</b> `:''}${esc(e.note||'')}</div>`:''}<div class="small">Checked ${esc(pkDay(e.d))}${r[17]?'. Past due: check that DIBBS still shows it Open':''}.</div></div>`};
B.bar=()=>{let el=$('#bestBar');if(!el){$('#pkQuick').insertAdjacentHTML('afterend','<div id="bestBar"></div>');el=$('#bestBar');
    el.onclick=async e=>{if(!e.target.closest('#bestGo'))return;const v=$('#bestCode').value.trim();if(!v)return;const g=$('#bestGo');g.disabled=true;
      try{const d=await open(v);B.map=d.best||{};B.at=d.at||'';B.state='ok';CFG.bestKey=v;store.set('bp_cfg',CFG);if(SERVER)await saveServerSettings();toast('Best bids are on. Your other devices get them too.');renderPicks()}
      catch(x){g.disabled=false;$('#bestMsg').textContent=x.message==='code'?'That code did not work. Copy the whole code and try again.':'Could not load the best bids. Try again in a minute.'}}}
  const h=B.state==='locked'&&!PF.fav&&mine()?'<label for="bestCode">💰 Turn on best bids: paste your code (once)</label><div class="bestIn"><input id="bestCode" type="password" autocomplete="off"><button class="btn p" id="bestGo">Turn on</button></div><div class="small" id="bestMsg"></div>':'';
  if(el.dataset.h!==(h?'1':'')){el.innerHTML=h;el.dataset.h=h?'1':'';el.className=h?'bestLock':''}};
const css=document.createElement('style');css.textContent=`.bestT{background:var(--okb);color:var(--ok);font-weight:700}
.bestB{grid-column:1/-1;border:1px solid var(--ok);border-radius:10px;padding:10px 12px;background:var(--okb)}.bestG{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-bottom:6px;overflow-wrap:anywhere}.bestN{color:var(--ok);font-size:18px}
.bestLock{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:10px}.bestLock label{margin:0 0 6px}.bestIn{display:flex;gap:6px}.bestIn input{flex:1;min-width:0}
@media (max-width:760px){.pick>.bestB{order:1}.pick>.pkTgt,.pick>.srcs{order:2}.bestG{gap:8px;font-size:13px}.bestN{font-size:16px}}`;document.head.appendChild(css);
window.BP_BEST=B;
})();
