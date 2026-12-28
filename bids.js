// BidPilot: turn picks into bids faster.
//   1. Quote tracker: log supplier quotes anywhere, see who hasn't answered, and draft follow-ups
//      (3+ days with no reply). Nothing is ever sent from here: every email opens as a draft.
//   2. Bid calculator extras: lowest quote fills the calculator, price-to-win falls back to the DLA
//      catalog price, "max supplier price to win", quick bid math on each pick, too-high warnings.
//   3. Bid results: stamps when you bid, finds won/lost from the awards BidPilot collects, shows
//      who beat you and by how much, and feeds your history back into the pick score.
//   4. Bulk actions: select picks to skip / add / favorite; set status or remove pipeline lines.
// Loaded before the main script; BP_BIDS.install() runs at the end of it and wraps a few functions.
(function(){
'use strict';
const FU_DAYS=3;                                   // follow up when a supplier hasn't answered in this many days
const DONE=['Bid','Won','Lost','Pass'];
const G=window;
const dd=(a,b)=>Math.round((new Date(b+'T12:00')-new Date(a+'T12:00'))/864e5);
const mon=d=>d?new Date(d.slice(0,10)+'T12:00').toLocaleDateString(undefined,{month:'short',day:'numeric'}):'';
const usd=v=>'$'+(+v||0).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
const lastTouch=q=>[q.requested,...(q.fu||[])].filter(Boolean).sort().pop()||'';
// The supplier wrote back after your last email (logged under Emails), so it isn't a no-answer.
const answered=(k,s,q)=>{const d=G.BP_EMAIL?G.BP_EMAIL.repliedAt(k,s):'';return d&&d>=lastTouch(q)?d:''};
const isOpen=r=>{const dl=daysLeft(r[8]);return dl==null||dl>=0||!!r[17]};
const supName=s=>s?(s.name||s.cage||'Supplier'):'Supplier';

// Price to win: last award in today's dollars (PPI, else +3%/yr), else the DLA catalog price (when already looked up).
function ptwOf(r,catalog){
  const la=lastAw(r);
  if(la&&la.unit>0){const A=G.ppiAdj(la.unit,la.date,r[3]);return{v:A.v,how:`last award ${usd(la.unit)} (${mon(la.date)} ${String(la.date).slice(0,4)})${Math.abs(A.pct)>=0.5?` ${A.src==='ppi'?'+ PPI':'+3%/yr'} ${A.pct>=0?'+':''}${A.pct.toFixed(1)}%`:''}`}}
  if(catalog>0)return{v:+catalog,how:'DLA catalog price (no award on record)'};
  return null}
async function catPrice(r){try{if(!/^\d{13}$/.test(r[1]))return null;const v=await pkVet(r),mm=v.it&&flisMain(v.it);return mm&&+mm[4]>0?+mm[4]:null}catch{return null}}

// ---------- 1. Quote tracker ----------
function quotesOf(k){const p=pipe[k];return p?Object.entries(p.quotes||{}).map(([sid,q])=>({sid,q,s:CRM.suppliers[sid]})).filter(x=>x.s):[]}
function bestQuote(k){let b=null;for(const x of quotesOf(k))if(x.q.price!=null&&!x.q.noQuote&&(!b||x.q.price<b.q.price))b=x;return b}
// Every quote you asked for and haven't got: {k,p,r,sid,s,q,waited,due}
function waiting(){
  const out=[];
  for(const[k,p]of Object.entries(pipe)){if(!p||!p.row||DONE.includes(p.status)||!isOpen(p.row))continue;
    for(const[sid,q]of Object.entries(p.quotes||{})){if(!q||!q.requested||q.price!=null||q.noQuote)continue;const s=CRM.suppliers[sid];if(!s||answered(k,s,q))continue;
      const lt=lastTouch(q),w=dd(lt,today);out.push({k,p,r:p.row,sid,s,q,waited:w,since:dd(q.requested,today),due:w>=FU_DAYS})}}
  return out.sort((a,b)=>b.waited-a.waited)}
function fuSubject(rows){const r=rows[0];return rows.length===1?`Following up: quote request ${r[4]}, NSN ${fmtNsn(r[1])}`:`Following up: quote request for ${rows.length} items`}
function fuBody(s,rows,asked){
  const due=rows.map(r=>r[8]).filter(d=>d&&d>=today).sort()[0];
  return `Hi${firstName(s.contact)},\n\nFollowing up on my request for a quote from ${asked}. Could you send your price and lead time for the item${rows.length>1?'s':''} below?${due?` Our bid to DLA is due ${new Date(due+'T12:00').toLocaleDateString(undefined,{month:'long',day:'numeric'})}.`:''}\n\n${rows.map(r=>itemBlock(s,r)).join('\n\n')}\n\nIf you can't quote ${rows.length>1?'some of these':'this one'}, a quick "no quote" reply helps too.\n\nThank you,\n${sig()}`}
function fuMailto(s,list){const rows=list.map(x=>x.r),asked=mon(list.map(x=>x.q.requested).sort()[0]);
  return `mailto:${encodeURIComponent(s.email)}?subject=${encodeURIComponent(fuSubject(rows))}&body=${encodeURIComponent(fuBody(s,rows,asked))}`}
function markFu(list){for(const x of list){const q=((pipe[x.k]||{}).quotes||{})[x.sid];if(!q)continue;q.fu=[...(q.fu||[]).filter(d=>d!==today),today];pipe[x.k].saved=nowIso()}crmSave()}
function setNoQuote(k,sid,on){const q=((pipe[k]||{}).quotes||{})[sid];if(!q)return;if(on)q.noQuote=today;else delete q.noQuote;q.date=nowIso();pipe[k].saved=nowIso();crmSave()}
function saveQuote(r,sid,v){const k=key(r),p=pipe[k]||{status:'Sourcing',row:r,saved:nowIso()};p.row=r;p.quotes=p.quotes||{};
  const q={...(p.quotes[sid]||{}),...v,date:nowIso()};if(q.price!=null)delete q.noQuote;p.quotes[sid]=q;
  if(!p.status||p.status==='Watching'||(p.status==='Quote requests sent'&&q.price!=null))p.status=q.price!=null?'Sourcing':p.status||'Sourcing';
  if(q.price!=null&&p.cost==null){p.cost=q.price;p.vendor=supName(CRM.suppliers[sid])}  // first price fills the bid calculator
  p.saved=nowIso();pipe[k]=p;autoSuppliers(r);crmSave();pipeCount()}

// Log a quote for one RFQ line (from a pick card, the tracker or the pipeline).
function quoteModal(r,sid,after){
  const k=key(r),cands=candSups(r),all=sups(),q0=sid?(((pipe[k]||{}).quotes||{})[sid]||{}):{};
  const opts=[...cands,...all.filter(s=>!cands.includes(s))].map(s=>`<option value="${esc(s.id)}"${s.id===sid?' selected':''}>${esc(supName(s))}${s.cage&&s.name?' · '+esc(s.cage):''}${cands.includes(s)?'':' (other)'}</option>`).join('');
  modal(`<div class="bar"><strong>💲 Log a supplier quote</strong><button class="btn" id="mX">✕</button></div>
  <div class="small">${esc(r[4])} · NSN ${fmtNsn(r[1])} · Qty ${r[5]??''} ${esc(r[6]||'')} · return by ${esc(r[8]||'')}</div>
  <label>Supplier</label><select id="bqS">${opts||'<option value="">Add a supplier first</option>'}</select>
  <div class="row3"><div><label>Price $/ea</label><input id="bqP" type="number" step="0.01" min="0" value="${q0.price??''}"></div><div><label>Lead time (days)</label><input id="bqL" type="number" step="1" min="0" value="${q0.lead??''}"></div><div><label>Origin</label><input id="bqO" placeholder="e.g. USA" value="${esc(q0.origin||'')}"></div></div>
  <label>Notes</label><input id="bqN" placeholder="Min order, freight, quote #, valid until…" value="${esc(q0.notes||'')}">
  <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:12px"><button class="btn p" id="bqSave">Save quote</button><button class="btn" id="bqNo" title="Supplier declined or can't supply">No quote from them</button><button class="btn" id="bqC">Cancel</button></div>`);
  const back=()=>{closeModal();if(after)after()};
  $('#mX').onclick=back;$('#bqC').onclick=back;
  $('#bqSave').onclick=()=>{const s=$('#bqS').value;if(!s)return toast('Pick a supplier.');const v=x=>$(x).value.trim();
    if(v('#bqP')===''&&!confirm('No price entered. Save the lead time and notes only?'))return;
    saveQuote(r,s,{price:v('#bqP')===''?null:+v('#bqP'),lead:v('#bqL')===''?null:+v('#bqL'),origin:v('#bqO'),notes:v('#bqN')});toast('Quote saved.');refreshAll();back()};
  $('#bqNo').onclick=()=>{const s=$('#bqS').value;if(!s)return;const p=pipe[k]||{status:'Sourcing',row:r,saved:nowIso()};p.row=r;p.quotes=p.quotes||{};p.quotes[s]={...(p.quotes[s]||{}),date:nowIso()};pipe[k]=p;setNoQuote(k,s,true);toast('Marked as no quote.');refreshAll();back()};
}

// The tracker: follow-ups due, still waiting, and quotes in.
function trackerModal(){
  const W=waiting(),due=W.filter(x=>x.due),wait=W.filter(x=>!x.due);
  const by={};for(const x of due)(by[x.sid]=by[x.sid]||{s:x.s,list:[]}).list.push(x);
  const got=Object.entries(pipe).filter(([k,p])=>p&&p.row&&!DONE.includes(p.status)&&isOpen(p.row)&&bestQuote(k)).sort((a,b)=>(a[1].row[8]||'').localeCompare(b[1].row[8]||''));
  const line=x=>`<div class="bbLine"><div class="nm"><a href="#" class="bbOpen" data-k="${esc(x.k)}">${esc(x.r[4])}</a><span class="small">NSN ${fmtNsn(x.r[1])} · Qty ${x.r[5]??''} · due ${esc(x.r[8]||'')} · asked ${mon(x.q.requested)}${(x.q.fu||[]).length?` · followed up ${x.q.fu.map(mon).join(', ')}`:''} · <b>${x.waited}d</b> since last contact</span></div>
    <div class="act"><button class="btn bbLog" data-k="${esc(x.k)}" data-sid="${esc(x.sid)}">💲 Log quote</button><button class="btn bbNo" data-k="${esc(x.k)}" data-sid="${esc(x.sid)}">No quote</button></div></div>`;
  modal(`<div class="bar"><strong>📬 Quote tracker</strong><button class="btn" id="mX">✕</button></div>
  <div class="small">Suppliers you asked for a quote on open RFQs. After ${FU_DAYS} days with no answer, a follow-up email is ready below. Each button opens a draft for you to review and send from purchasing@. Nothing is sent automatically.</div>
  <h3 class="bbH">Follow up now (${due.length})</h3>
  ${Object.values(by).map(g=>`<div class="qrow"><div class="top"><div><b>${esc(supName(g.s))}</b> <span class="small">${esc(g.s.email||'no email')} · ${g.list.length} item${g.list.length>1?'s':''} waiting</span></div>
    ${g.s.email?`<a class="btn p bbFu" data-ks="${esc(g.list.map(x=>x.k).join(' '))}" data-sid="${esc(g.s.id)}" href="${fuMailto(g.s,g.list)}">✉ Draft follow-up</a>`:`<button class="btn bbEd" data-sid="${esc(g.s.id)}">Add email</button>`}</div>${g.list.map(line).join('')}</div>`).join('')||'<div class="small">Nothing to follow up on. 👍</div>'}
  <h3 class="bbH">Waiting, under ${FU_DAYS} days (${wait.length})</h3>
  ${wait.length?`<div class="qrow">${wait.map(x=>line(x).replace('<div class="nm">',`<div class="nm"><b>${esc(supName(x.s))}</b> `)).join('')}</div>`:'<div class="small">None.</div>'}
  <h3 class="bbH">Quotes in, ready to price (${got.length})</h3>
  ${got.length?`<table class="aw bbT"><tbody><tr><td><b>Item</b></td><td><b>Best quote</b></td><td><b>Bid at ${CFG.mtarget}%</b></td><td><b>Price to win</b></td></tr>${got.map(([k,p])=>{const b=bestQuote(k),r=p.row,bid=b.q.price/(1-(p.mtarget??CFG.mtarget)/100),t=ptwOf(r),n=quotesOf(k).filter(x=>x.q.price!=null).length;
    return `<tr><td><a href="#" class="bbOpen" data-k="${esc(k)}">${esc(r[4])}</a><br><span class="small">due ${esc(r[8]||'')} · ${n} quote${n>1?'s':''}</span></td><td>${usd(b.q.price)} <span class="small">${esc(supName(b.s))}${b.q.lead!=null?' · '+b.q.lead+'d':''}</span></td><td>${usd(bid)}</td><td>${t?usd(t.v)+(bid>t.v?' <span class="tag t-warn">too high</span>':' <span class="tag t-ok">under</span>'):'<span class="small">no price on record</span>'}</td></tr>`}).join('')}</tbody></table>`:'<div class="small">No quotes logged yet.</div>'}`);
  $('#modalBox').classList.add('wide');$('#mX').onclick=closeModal;
  const box=$('#modalBox');
  box.querySelectorAll('.bbFu').forEach(a=>a.addEventListener('click',()=>{const g=by[a.dataset.sid];setTimeout(()=>{markFu(g.list);a.textContent='Opened ✓ (logged)';refreshAll()},300)}));
  box.querySelectorAll('.bbEd').forEach(b=>b.onclick=()=>supForm(CRM.suppliers[b.dataset.sid],trackerModal));
  box.querySelectorAll('.bbLog').forEach(b=>b.onclick=()=>quoteModal(pipe[b.dataset.k].row,b.dataset.sid,trackerModal));
  box.querySelectorAll('.bbNo').forEach(b=>b.onclick=()=>{setNoQuote(b.dataset.k,b.dataset.sid,true);refreshAll();trackerModal()});
  box.querySelectorAll('.bbOpen').forEach(a=>a.onclick=e=>{e.preventDefault();closeModal();openDrawer(pipe[a.dataset.k].row)});
}
// Banner at the top of Picks and the pipeline.
function fuBar(){
  const W=waiting(),due=W.filter(x=>x.due),nSup=new Set(due.map(x=>x.sid)).size;
  const got=Object.entries(pipe).filter(([k,p])=>p&&p.row&&!DONE.includes(p.status)&&isOpen(p.row)&&bestQuote(k)).length;
  const html=due.length?`<div class="bbBar due"><span>📬 <b>${nSup} supplier${nSup>1?'s':''} haven't answered in ${FU_DAYS}+ days</b> (${due.length} item${due.length>1?'s':''}). Follow-up emails are ready to review.</span><button class="btn p bbTrk">Open quote tracker</button></div>`
    :`<div class="bbBar"><span>📬 Quote tracker: ${W.length} waiting on suppliers · ${got} with quotes in</span><button class="btn bbTrk">Open</button></div>`;
  for(const id of ['bbFuP','bbFuM']){const el=document.getElementById(id);if(el){el.innerHTML=html;el.querySelector('.bbTrk').onclick=trackerModal}}
}

// ---------- 2. Bid calculator extras ----------
// Quick bid math on a pick card: quotes in, bid at target margin, price-to-win check.
async function cardQuotes(el,r){
  if(!el||!el.isConnected)return;const k=key(r),box=el.querySelector('.pkTgt');if(!box)return;
  el.querySelectorAll('.bbQ').forEach(x=>x.remove());
  // "Log quote" next to every supplier you've already emailed
  el.querySelectorAll('.pkMail[data-sid]').forEach(a=>{if(a.nextElementSibling&&a.nextElementSibling.classList.contains('bbLogC'))return;
    const q=(((pipe[k]||{}).quotes||{})[a.dataset.sid])||{};if(!q.requested)return;
    a.insertAdjacentHTML('afterend',`<button class="btn bbLogC" data-sid="${esc(a.dataset.sid)}">💲 ${q.price!=null?'Edit quote':'Log quote'}</button>`)});
  const Q=quotesOf(k),priced=Q.filter(x=>x.q.price!=null&&!x.q.noQuote).sort((a,b)=>a.q.price-b.q.price),wait=Q.filter(x=>x.q.requested&&x.q.price==null&&!x.q.noQuote&&!answered(k,x.s,x.q));
  const t=ptwOf(r,await catPrice(r));if(!el.isConnected)return;
  const tg=((pipe[k]||{}).mtarget??CFG.mtarget)||20;
  let h=`<div class="bbQ"><div class="lbl" style="margin-top:10px">Supplier quotes</div>`;
  if(priced.length){const b=priced[0],bid=b.q.price/(1-tg/100);
    h+=priced.slice(0,4).map((x,i)=>`<div class="small">${i===0?'<b>★ ':''}${usd(x.q.price)}/ea ${esc(supName(x.s))}${x.q.lead!=null?' · '+x.q.lead+'d':''}${i===0?'</b>':''}</div>`).join('');
    h+=`<div class="bbCalc">Bid at ${tg}% margin: <b>${usd(bid)}/ea</b> <span class="small">(before freight &amp; packaging)</span>`;
    if(t){const over=(bid-t.v)/t.v*100,maxC=t.v*(1-tg/100);
      h+=over>0?`<div class="verdict v-no">⚠ ${over.toFixed(0)}% over price to win (${usd(t.v)}). Too high to win at ${tg}%. Supplier needs to be ≤ ${usd(maxC)}/ea.</div>`
        :`<div class="verdict v-go">✓ ${Math.abs(over).toFixed(0)}% under price to win (${usd(t.v)}).</div>`}
    h+='</div>'}
  else if(!wait.length)h+='<div class="small">None yet.</div>';
  if(wait.length){const w=Math.max(...wait.map(x=>dd(lastTouch(x.q),today)));h+=`<div class="small" style="margin-top:4px">Waiting on ${wait.length} supplier${wait.length>1?'s':''} (${w}d since last contact)${w>=FU_DAYS?' · <a href="#" class="bbTrkC">follow up</a>':''}</div>`}
  h+=`<button class="btn bbLogC" style="margin-top:6px;font-size:12px;padding:4px 9px">💲 Log a quote</button></div>`;
  box.insertAdjacentHTML('beforeend',h);
}
// Drawer: waiting / follow-up / no-quote on each supplier row; lowest quote marked.
function drawerQuotes(r){
  const el=$('#qList');if(!el)return;const k=key(r),b=bestQuote(k);
  el.querySelectorAll('.qrow[data-sid]').forEach(row=>{const sid=row.dataset.sid,q=(((pipe[k]||{}).quotes||{})[sid])||{},s=CRM.suppliers[sid];if(!s)return;
    let h='';
    if(q.noQuote)h=`<span class="tag t-warn">No quote (${mon(q.noQuote)})</span> <button class="btn bbUnNo" style="font-size:12px;padding:2px 8px">Undo</button>`;
    else if(q.requested&&q.price==null){const w=dd(lastTouch(q),today),x={k,r,sid,s,q};
      h=`<span class="small">Asked ${mon(q.requested)}${(q.fu||[]).length?', followed up '+q.fu.map(mon).join(', '):''} · ${answered(k,s,q)?`replied ${mon(answered(k,s,q))}, no price logged yet`:`${w}d with no answer`}</span> `+
        (s.email?`<a class="btn ${w>=FU_DAYS&&!answered(k,s,q)?'p':''} bbFuD" data-ks="${esc(k)}" href="${fuMailto(s,[x])}" style="font-size:12px;padding:2px 8px">✉ Follow up</a> `:'')+
        `<button class="btn bbNoD" style="font-size:12px;padding:2px 8px">No quote</button>`}
    else if(b&&b.sid===sid&&quotesOf(k).filter(x=>x.q.price!=null).length>1)h='<span class="tag t-ok">★ Lowest quote</span>';
    if(!h)return;row.insertAdjacentHTML('beforeend',`<div class="bbDq" style="margin-top:6px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">${h}</div>`);
    const f=row.querySelector('.bbFuD');if(f)f.addEventListener('click',()=>setTimeout(()=>{markFu([{k,sid}]);G.renderQuotes(r)},300));
    const n=row.querySelector('.bbNoD');if(n)n.onclick=()=>{setNoQuote(k,sid,true);G.renderQuotes(r)};
    const u=row.querySelector('.bbUnNo');if(u)u.onclick=()=>{setNoQuote(k,sid,false);G.renderQuotes(r)};
  });
}
// After the drawer opens: fill the calculator from the lowest quote; catalog price as price-to-win.
let DR_SRC='',DR_ROW=null;
function drawerCalc(r){
  const k=key(r),b=bestQuote(k),pc=$('#pc');if(!pc)return;
  if(pc.value===''&&b){pc.value=b.q.price;if(!$('#pv').value)$('#pv').value=supName(b.s);if(b.q.lead!=null&&$('#bqDays')&&!(pipe[k]||{}).bqDays)$('#bqDays').value=b.q.lead;
    $('#pc').insertAdjacentHTML('afterend',`<div class="small bbFill">From the lowest quote. Save to keep.</div>`);G.mcalc()}
  DR_SRC='';
}
async function drawerPtw(r){
  if(DR_PTW!=null||key(r)!==CUR_KEY)return;const c=await catPrice(r);if(!c||key(r)!==CUR_KEY||DR_PTW!=null)return;
  DR_PTW=c;DR_SRC='catalog';DR_PTW_HOW='DLA catalog price';const btn=$('#lastAw');if(btn){btn.disabled=false;btn.textContent='Catalog price';btn.onclick=()=>{$('#pb2').value=c.toFixed(2);G.mcalc()}}
  const n=$('#lastAwNote');if(n)n.textContent=`No priced award on record. Using the DLA catalog price ${usd(c)}/ea as the price to win.`;G.mcalc()}
function calcExtra(){
  const sum=$('#bidSum');if(!sum||!sum.innerHTML)return;
  const n=v=>$(v)&&$(v).value!==''?+$(v).value:0,q=(DR_ROW&&DR_ROW[5])||1;
  const tg=($('#pm')&&$('#pm').value!==''?+$('#pm').value:CFG.mtarget)/100,extras=n('#ps')+n('#pk')+n('#pl')+n('#pf')+n('#po');
  if(DR_PTW){const maxC=(DR_PTW*q*(1-tg)-extras)/q;sum.insertAdjacentHTML('beforeend',`<div>Max supplier price</div><div>${maxC>0?usd(maxC)+'/ea':'<span style="color:var(--acc)">none</span>'} <span class="small">to make ${Math.round(tg*100)}% at the price to win</span></div>`)}
  if($('#pc')&&$('#pc').value!==''){const atM=(n('#pc')*q+extras)/q/(1-tg);sum.insertAdjacentHTML('beforeend',`<div>Bid at ${Math.round(tg*100)}%</div><div>${usd(atM)}/ea${DR_PTW&&atM>DR_PTW?` <span class="tag t-warn">${((atM-DR_PTW)/DR_PTW*100).toFixed(0)}% over price to win</span>`:''}</div>`)}
}

// ---------- 3. Bid results ----------
// Stamp the day you bid and the price, so results compare against what you actually quoted.
function stamp(){let ch=false;for(const p of Object.values(pipe)){if(!p)continue;
  if(['Bid','Won','Lost'].includes(p.status)&&!p.bidAt){p.bidAt=(p.saved||nowIso()).slice(0,10);ch=true}
  if(p.status==='Bid'&&p.bid!=null&&p.bidUnit!==p.bid){p.bidUnit=p.bid;ch=true}}return ch}
// After auto won/lost: work out how far off you were.
function afterOutcomes(){let ch=stamp();
  for(const p of Object.values(pipe)){if(!p||!p.lostTo)continue;const mine=p.bidUnit??p.bid;
    if(mine!=null&&p.lostTo.unit>0){const g=(mine-p.lostTo.unit)/p.lostTo.unit*100;if(p.lostTo.gap!==g){p.lostTo.gap=g;ch=true}}}
  if(ch)crmSave();HIST=null;const rp=$('#bbResPane');if(rp&&!rp.classList.contains('hidden'))renderResults()}
// Your track record by NSN and FSC, used by the pick score.
let HIST=null;
function buildHist(){HIST={n:{},f:{}};const add=(nsn,fsc,won,gap)=>{const a=HIST.n[nsn]||(HIST.n[nsn]={w:0,l:0,gap:null}),b=HIST.f[fsc]||(HIST.f[fsc]={w:0,l:0});
  if(won){a.w++;b.w++}else{a.l++;b.l++;if(gap!=null)a.gap=a.gap==null?gap:Math.min(a.gap,gap)}};
  const wonNsn=new Set();
  for(const a of (MY.rows||[]))if(/^\d{13}$/.test(a[8]||'')&&!wonNsn.has(a[0]+a[1])){wonNsn.add(a[0]+a[1]);add(a[8],a[8].slice(0,4),true)}
  for(const p of Object.values(pipe)){if(!p||!p.row)continue;const r=p.row;
    if(p.status==='Won'&&!(MY.rows||[]).some(a=>a[10]===r[2]))add(r[1],r[3],true);
    else if(p.status==='Lost')add(r[1],r[3],false,p.lostTo&&p.lostTo.gap!=null?p.lostTo.gap:null)}
  return HIST}
function myHist(r){if(!HIST)buildHist();const a=HIST.n[r[1]],b=HIST.f[r[3]];if(!a&&!b)return null;return{nw:a?a.w:0,nl:a?a.l:0,gap:a?a.gap:null,fw:b?b.w:0,fl:b?b.l:0}}
function renderResults(){
  const el=$('#bbResPane');if(!el)return;stamp();
  const L=Object.entries(pipe).filter(([,p])=>p&&p.row&&['Bid','Won','Lost'].includes(p.status));
  const won=L.filter(([,p])=>p.status==='Won'),lost=L.filter(([,p])=>p.status==='Lost'),pend=L.filter(([,p])=>p.status==='Bid');
  const val=p=>(p.bidUnit??p.bid??0)*(p.row[5]||0),rate=won.length+lost.length?Math.round(won.length/(won.length+lost.length)*100):null;
  const gaps=lost.map(([,p])=>p.lostTo&&p.lostTo.gap).filter(g=>g!=null).sort((a,b)=>a-b),med=gaps.length?gaps[Math.floor(gaps.length/2)]:null;
  const comp={};for(const[,p]of lost){const c=p.lostTo&&p.lostTo.cage;if(!c)continue;const x=comp[c]||(comp[c]={n:0,g:[]});x.n++;if(p.lostTo.gap!=null)x.g.push(p.lostTo.gap)}
  const ask=Object.entries(pipe).filter(([,p])=>p&&p.row&&!DONE.includes(p.status)&&p.bid!=null&&daysLeft(p.row[8])<0&&!p.row[17]);
  const open=([k])=>`<a href="#" class="bbOpenR" data-k="${esc(k)}">`;
  el.innerHTML=`<div class="bar"><strong>Bid results</strong><span><button class="btn" id="bbChk">Check awards now</button></span></div>
  <div class="small" style="margin-bottom:8px">Every line you mark <b>Bid</b> is checked against the DIBBS awards BidPilot collects each day: your CAGE winning makes it <b>Won</b>, anyone else makes it <b>Lost</b> with who won and their price. Your record also tunes the pick score: +10 for an NSN you've won, +4 for an FSC you've won in, −8 for an NSN you lost by more than 15%.</div>
  <div class="bbKpi"><div><b>${L.length}</b><span>Bids</span></div><div><b>${won.length}</b><span>Won</span></div><div><b>${lost.length}</b><span>Lost</span></div><div><b>${pend.length}</b><span>Waiting on award</span></div><div><b>${rate==null?'–':rate+'%'}</b><span>Win rate</span></div><div><b>${usd(won.reduce((s,[,p])=>s+val(p),0)).replace(/\.\d\d$/,'')}</b><span>Won value</span></div><div><b>${med==null?'–':(med>0?'+':'')+med.toFixed(0)+'%'}</b><span>Typical gap when lost</span></div></div>
  ${ask.length?`<h3 class="bbH">Did you bid these? (${ask.length})</h3><div class="small">Closed lines with a bid price that aren't marked Bid yet. Mark them so BidPilot can check who won.</div>
  <div class="tw"><table><tbody>${ask.map(([k,p])=>`<tr><td>${open([k])}${esc(p.row[4])}</a><br><span class="small">${esc(p.row[0])} · closed ${esc(p.row[8])} · your bid ${usd(p.bid)}/ea</span></td><td style="white-space:nowrap"><button class="btn p bbDid" data-k="${esc(k)}">Yes, I bid</button> <button class="btn bbDidnt" data-k="${esc(k)}">Didn't bid</button></td></tr>`).join('')}</tbody></table></div>`:''}
  <h3 class="bbH">Lost (${lost.length})</h3>
  ${lost.length?`<div class="tw"><table><thead><tr><th>Item</th><th>Award date</th><th>Your $/ea</th><th>Winner</th><th>Their $/ea</th><th>Gap</th></tr></thead><tbody>${lost.sort((a,b)=>(b[1].lostTo.date||'').localeCompare(a[1].lostTo.date||'')).map(([k,p])=>{const g=p.lostTo.gap;return `<tr><td class="nom">${open([k])}${esc(p.row[4])}</a><br><span class="small">${esc(p.row[0])} · NSN ${fmtNsn(p.row[1])}</span></td><td>${esc(p.lostTo.date||'')}</td><td>${p.bidUnit??p.bid?usd(p.bidUnit??p.bid):'–'}</td><td>${cageA(p.lostTo.cage)}</td><td>${p.lostTo.unit?usd(p.lostTo.unit):'–'}</td><td>${g==null?'–':`<span class="tag ${g>15?'t-acc':g>5?'t-warn':'t-ok'}">${g>0?'+':''}${g.toFixed(1)}%</span>`}</td></tr>`}).join('')}</tbody></table></div>`:'<div class="small">None yet.</div>'}
  ${Object.keys(comp).length?`<h3 class="bbH">Who beats you</h3><div class="tw"><table><thead><tr><th>CAGE</th><th>Times</th><th>You were over by (median)</th></tr></thead><tbody>${Object.entries(comp).sort((a,b)=>b[1].n-a[1].n).slice(0,10).map(([c,x])=>{const g=x.g.sort((a,b)=>a-b)[Math.floor(x.g.length/2)];return `<tr><td>${cageA(c)}</td><td>${x.n}</td><td>${g==null?'–':g.toFixed(1)+'%'}</td></tr>`}).join('')}</tbody></table></div>`:''}
  <h3 class="bbH">Waiting on award (${pend.length})</h3>
  ${pend.length?`<div class="tw"><table><thead><tr><th>Item</th><th>Closed</th><th>Your $/ea</th><th>Line value</th></tr></thead><tbody>${pend.sort((a,b)=>(a[1].row[8]||'').localeCompare(b[1].row[8]||'')).map(([k,p])=>{const dl=daysLeft(p.row[8]);return `<tr><td class="nom">${open([k])}${esc(p.row[4])}</a><br><span class="small">${esc(p.row[0])}</span></td><td>${esc(p.row[8]||'')}${dl<-60?' <span class="tag t-warn" title="No award seen after 60 days. DLA may have cancelled it or awarded outside DIBBS.">60d+</span>':''}</td><td>${p.bidUnit??p.bid?usd(p.bidUnit??p.bid):'<span class="small">add your bid price</span>'}</td><td>${usd(val(p))}</td></tr>`}).join('')}</tbody></table></div>`:'<div class="small">None.</div>'}
  <h3 class="bbH">Won (${won.length})</h3>
  ${won.length?`<div class="tw"><table><thead><tr><th>Item</th><th>Award</th><th>Your $/ea</th><th>Value</th></tr></thead><tbody>${won.map(([k,p])=>`<tr><td class="nom">${open([k])}${esc(p.row[4])}</a></td><td>${esc((p.won&&(p.won.order||p.won.contract))||'')} ${esc((p.won&&p.won.date)||'')}</td><td>${p.bidUnit??p.bid?usd(p.bidUnit??p.bid):'–'}</td><td>${usd(val(p))}</td></tr>`).join('')}</tbody></table></div>`:'<div class="small">None yet. Wins also show in Orders.</div>'}`;
  el.querySelectorAll('.bbOpenR').forEach(a=>a.onclick=e=>{e.preventDefault();openDrawer(pipe[a.dataset.k].row)});
  el.querySelectorAll('.bbDid').forEach(b=>b.onclick=()=>{const p=pipe[b.dataset.k];p.status='Bid';p.bidAt=p.row[8];p.bidUnit=p.bid;p.saved=nowIso();crmSave();renderResults();G.autoOutcomes()});
  el.querySelectorAll('.bbDidnt').forEach(b=>b.onclick=()=>{const p=pipe[b.dataset.k];p.status='Pass';p.saved=nowIso();crmSave();renderResults()});
  $('#bbChk').onclick=async()=>{$('#bbChk').textContent='Checking…';await G.autoOutcomes();renderResults();toast('Checked the collected awards.')};
}

// ---------- 4. Bulk actions ----------
const PKSEL=new Map();   // key -> row
function pkBulkBar(){
  let b=$('#bbPkBar');if(!b){$('#pkMore').parentElement.insertAdjacentHTML('afterend','<div id="bbPkBar" class="bbBulk hidden"></div>');b=$('#bbPkBar')}
  const n=PKSEL.size;b.classList.toggle('hidden',!n);if(!n)return;
  b.innerHTML=`<b>${n} selected</b><button class="btn" data-a="skip">Skip</button><button class="btn" data-a="pipe">Add to pipeline</button><button class="btn" data-a="fav">⭐ Favorite</button><button class="btn" data-a="clear">Clear</button>`;
  b.querySelectorAll('[data-a]').forEach(x=>x.onclick=()=>pkBulk(x.dataset.a));
}
function pkBulk(a){
  const rows=[...PKSEL.values()],n=rows.length;
  if(a==='skip'){for(const r of rows){const k=key(r);CRM.picks[k]={...(CRM.picks[k]||{}),st:'skip',saved:nowIso()}}toast(`Skipped ${n}. Tick "Show skipped" to bring them back.`)}
  if(a==='pipe'){let add=0;for(const r of rows){if(!pipe[key(r)])add++;addToPipe(r)}pipeCount();toast(`${add} added to your pipeline as Watching.`)}
  if(a==='fav'){for(const r of rows){const k=key(r);CRM.picks[k]={...(CRM.picks[k]||{}),fav:true,row:r,saved:nowIso()}}toast(`${n} added to favorites.`)}
  PKSEL.clear();if(a!=='clear')crmSave();G.renderPicks();
}
function pkChecks(){
  const vis=PK_VIS||[];
  document.querySelectorAll('#pkList .pick').forEach(el=>{const p=vis[+el.dataset.i];if(!p||el.querySelector('.bbPk'))return;const k=key(p.r);
    const h=el.querySelector('h3');if(h)h.insertAdjacentHTML('afterbegin',`<input type="checkbox" class="bbPk" title="Select for bulk Skip / Add / Favorite"${PKSEL.has(k)?' checked':''}>`)});
  for(const k of [...PKSEL.keys()])if(!vis.some(p=>key(p.r)===k))PKSEL.delete(k);
  const all=$('#bbPkAll');if(all)all.checked=vis.length>0&&vis.every(p=>PKSEL.has(key(p.r)));
  pkBulkBar();
}
function pipeBulk(){
  const bar=$('#bulkMail');if(!bar||$('#bbPst'))return;
  bar.parentElement.insertAdjacentHTML('afterbegin',`<select id="bbPst" style="width:auto;display:inline-block"><option value="">Set status for selected…</option>${STAT.map(s=>`<option>${s}</option>`).join('')}</select> `);
  $('#bbPst').onchange=e=>{const v=e.target.value;e.target.value='';if(!v)return;const ks=[...SEL].filter(k=>pipe[k]);if(!ks.length)return toast('Tick some lines first (boxes on the left).');
    for(const k of ks){pipe[k].status=v;if(v==='Bid'){pipe[k].bidAt=today;if(pipe[k].bid!=null)pipe[k].bidUnit=pipe[k].bid}pipe[k].saved=nowIso()}crmSave();G.renderPipe();toast(`${ks.length} set to ${esc(v)}.`)};
  // "Remove selected" lives in index.html (#pipeDel): confirm list, Undo, visible-rows-only select all.
}
// Pipeline table: too-high and follow-up flags.
function pipeFlags(){
  const W=waiting(),fu=new Set(W.filter(x=>x.due).map(x=>x.k));
  document.querySelectorAll('#pb tr[data-k]').forEach(tr=>{const p=pipe[tr.dataset.k];if(!p)return;const td=tr.children;
    if(fu.has(tr.dataset.k)&&td[7])td[7].insertAdjacentHTML('beforeend',' <span class="tag t-warn" title="A supplier hasn\'t answered in 3+ days">📬 follow up</span>');
    const t=p.bid!=null&&!['Won','Lost','Pass'].includes(p.status)&&ptwOf(p.row);if(t&&p.bid>t.v&&td[10])td[10].insertAdjacentHTML('beforeend',`<br><span class="tag t-warn" title="Your bid is over the price to win: ${esc(t.how)} = ${usd(t.v)}/ea">⚠ ${((p.bid-t.v)/t.v*100).toFixed(0)}% high</span>`);
    if(p.status==='Lost'&&p.lostTo&&p.lostTo.gap!=null&&td[1])td[1].insertAdjacentHTML('beforeend',` <span class="small">by ${p.lostTo.gap.toFixed(0)}%</span>`)});
}

// ---------- wiring ----------
function refreshAll(){HIST=null;fuBar();try{if(!$('#picksView').classList.contains('hidden'))G.renderPicks()}catch{}try{if(!$('#pipePane').classList.contains('hidden')&&!$('#pipeView').classList.contains('hidden'))G.renderPipe()}catch{}if(CUR_KEY&&pipe[CUR_KEY])try{G.renderQuotes(pipe[CUR_KEY].row)}catch{}}
const wrap=(name,after)=>{const o=G[name];if(typeof o!=='function')return;G[name]=function(...a){const v=o.apply(this,a);if(v&&typeof v.then==='function')return v.then(x=>{try{after(...a)}catch(e){console.error('bids',name,e)}return x});try{after(...a)}catch(e){console.error('bids',name,e)}return v}};
function install(){
  const css=document.createElement('style');css.textContent=`
.bbBar{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid var(--line);border-radius:10px;padding:8px 10px;margin:0 0 10px;font-size:13px}
.bbBar.due{background:var(--warnb);border-color:transparent;color:var(--warn)}.bbBar .btn{font-size:12px;padding:4px 10px}
.bbLine{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:6px 0;border-top:1px solid var(--line);font-size:13px}.bbLine:first-of-type{border-top:0}
.bbLine .nm{min-width:0}.bbLine .nm a{font-weight:700;display:block}.bbLine .act{display:flex;gap:4px;flex:none}.bbLine .act .btn{font-size:12px;padding:3px 8px}
.bbH{font-size:14px;margin:14px 0 4px}.bbT td{vertical-align:top}
.bbCalc{margin-top:6px;font-size:13px}.bbCalc .verdict{margin-top:4px;padding:5px 8px;font-size:12px}
.bbPk{width:auto!important;margin:0 6px 0 0;vertical-align:-2px;transform:scale(1.15)}
.bbBulk{position:sticky;bottom:8px;z-index:20;display:flex;gap:6px;align-items:center;flex-wrap:wrap;background:var(--card);border:1px solid var(--acc);border-radius:10px;padding:8px 10px;margin-top:10px;box-shadow:0 8px 24px rgba(16,24,40,.18)}
.bbBulk .btn{font-size:12px;padding:5px 10px}
.bbKpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;margin:8px 0}.bbKpi div{border:1px solid var(--line);border-radius:10px;padding:8px 10px}.bbKpi b{display:block;font-size:20px}.bbKpi span{font-size:12px;color:var(--mute)}
.bbBulk.hidden{display:none}
@media (max-width:760px){.bbLine{flex-wrap:wrap}.bbLine .act{width:100%}.bbLine .act .btn{flex:1;padding:7px}.bbBulk{bottom:4px}}`;
  document.head.appendChild(css);
  // banners
  const pl=$('#pkList');if(pl&&!$('#bbFuP'))pl.insertAdjacentHTML('beforebegin','<div id="bbFuP"></div>');
  const pp=$('#pipePane');if(pp&&!$('#bbFuM'))pp.insertAdjacentHTML('afterbegin','<div id="bbFuM"></div>');
  // Results sub-tab
  const sw=$('#stWatch');if(sw&&!$('#stRes')){sw.insertAdjacentHTML('afterend',' <button class="btn" id="stRes">📊 Results</button>');$('#watchPane').insertAdjacentHTML('afterend','<div id="bbResPane" class="hidden"></div>')}
  const o=G.subtab;G.subtab=function(w){if(w==='stRes'){for(const id of ['pipePane','supPane','ordPane','trkPane','watchPane']){const e=document.getElementById(id);if(e)e.classList.add('hidden')}
      document.querySelectorAll('#pipeView .subtabs .btn').forEach(b=>b.classList.toggle('on',b.id==='stRes'));$('#bbResPane').classList.remove('hidden');return renderResults()}
    $('#bbResPane').classList.add('hidden');$('#stRes').classList.remove('on');return o(w)};
  $('#stRes').onclick=()=>G.subtab('stRes');
  // Select all shown on Picks
  const sd=$('#pkShowDone');if(sd&&!$('#bbPkAll'))sd.closest('label').insertAdjacentHTML('beforebegin','<label class="pkChk" style="margin-right:10px"><input type="checkbox" id="bbPkAll"> Select all shown</label>');
  $('#bbPkAll').onchange=e=>{for(const p of PK_VIS||[]){const k=key(p.r);if(e.target.checked)PKSEL.set(k,p.r);else PKSEL.delete(k)}document.querySelectorAll('#pkList .bbPk').forEach(c=>c.checked=e.target.checked);pkBulkBar()};
  $('#pkList').addEventListener('change',e=>{if(!e.target.classList.contains('bbPk'))return;const el=e.target.closest('.pick'),p=(PK_VIS||[])[+el.dataset.i];if(!p)return;
    if(e.target.checked)PKSEL.set(key(p.r),p.r);else PKSEL.delete(key(p.r));const all=$('#bbPkAll');if(all)all.checked=(PK_VIS||[]).every(x=>PKSEL.has(key(x.r)));pkBulkBar()});
  $('#pkList').addEventListener('click',e=>{const el=e.target.closest('.pick');if(!el)return;const p=(PK_VIS||[])[+el.dataset.i];if(!p)return;
    const lg=e.target.closest('.bbLogC');if(lg){e.preventDefault();quoteModal(p.r,lg.dataset.sid||'',()=>G.pkFill(el,p.r));return}
    if(e.target.closest('.bbTrkC')){e.preventDefault();trackerModal()}});
  // wraps
  wrap('renderPicks',()=>{pkChecks();fuBar()});
  wrap('pkFill',(el,r)=>cardQuotes(el,r));
  wrap('renderPipe',()=>{pipeBulk();pipeFlags();fuBar()});
  wrap('renderQuotes',r=>drawerQuotes(r));
  wrap('openDrawer',r=>{DR_ROW=r;const m=G.mcalc;if(m&&!m.bb){G.mcalc=function(){m();try{calcExtra()}catch(e){console.error(e)}};G.mcalc.bb=1;document.querySelectorAll('#drawer .cin').forEach(i=>i.oninput=G.mcalc)}drawerCalc(r);G.mcalc()});
  wrap('nsnAwards',r=>drawerPtw(r));
  wrap('autoOutcomes',()=>afterOutcomes());
  const cs=G.crmSave;G.crmSave=function(){HIST=null;return cs.apply(this,arguments)};
  fuBar();
}
G.BP_BIDS={install,saveQuote,myHist,waiting,trackerModal,quoteModal,ptwOf,renderResults,FU_DAYS};
})();
