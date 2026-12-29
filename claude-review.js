// BidPilot: "Ask Claude" on every RFQ. Gathers what BidPilot knows about the RFQ and sends it to the administrator's
// Claude project, where it starts its own thread. Nothing is sent until you click Send in the window.
// Before the token is set up (see README), the same text is copied and the project opens, ready to paste.
(function(){
'use strict';
const MAX=58000;
let CONF=null,BUSY=false;
const usd=v=>'$'+(+v).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const txt=h=>String(h??'').replace(/<[^>]*>/g,'').replace(/\s+/g,' ').trim();
const rowOf=k=>D.rows.find(r=>key(r)===k)||(pipe[k]||{}).row||(CRM.picks[k]||{}).row||null;
const sentOf=r=>((CRM.picks||{})[key(r)]||{}).ai||null;

function btn(r){return `<button class="btn aiBtn" data-k="${esc(key(r))}" title="Send this RFQ to your Claude project for a review, or to ask a question about it">🤖 Ask Claude</button>`}
function tag(r){const a=sentOf(r);if(!a)return '';const l=`🤖 Sent to Claude ${esc(new Date(a.at).toLocaleDateString(undefined,{month:'short',day:'numeric'}))}`;
  return /^https:\/\/claude\.ai\//.test(a.url||'')?`<a class="tag t-acc aiTag" target="_blank" rel="noopener" href="${esc(a.url)}" title="Open the review">${l} ↗</a>`:`<span class="tag t-acc aiTag">${l}</span>`}

// Everything BidPilot knows about one RFQ, as plain text. Parts that can't load are named, so a gap isn't read as "none".
async function build(r){
  const k=key(r),p=pipe[k]||{},o=[],gaps=[],add=(h,L)=>{L=L.filter(Boolean);if(L.length)o.push('',h.toUpperCase(),...L)};
  const get=async(n,f)=>{try{return await f()}catch{gaps.push(n);return null}};
  const [v,W,shard]=await Promise.all([get('DLA catalog',()=>pkVet(r)),get('past DLA buys',()=>pkWins(r)),p.req?null:get('RFQ PDF text',()=>reqShard(r[0])),get('contacts',loadContacts)]);
  const it=v&&v.it,mm=it&&flisMain(it),rc=reqOf(r),sec=rc?secOf(r):[];
  o.push(`RFQ ${r[0]}: ${r[4]}`,`NSN ${fmtNsn(r[1])} | FSC ${r[3]} ${FSC[r[3]]||''} | PR ${r[2]||'?'}`,
    `Quantity ${r[5]??'?'} ${r[6]||''} | Return by ${r[8]||'?'}${r[17]?` (PAST DUE, DIBBS showed it Open on ${r[17]})`:''} | Issued ${r[7]||'?'}`,
    `Set-aside: ${txt(SA[r[9]]||r[9]||'?')} | RFQ type: ${txt(TYPE[r[11]]||'?')}`,
    `AMSC: ${r[10]?`${r[10]}, ${txt(AMSC[r[10]]||'')}`:'not listed'} | BidPilot's read: ${txt(ELIG[resell(r)][1])}`,
    `Item type: ${txt(r[18]&&IDI[r[18]]?IDI[r[18]][0]:'not in the batch data')}`,
    `FOB ${({O:'Origin',D:'Destination'})[r[12]]||'?'} | Inspection ${({O:'Origin',D:'Destination'})[r[16]]||'?'} | Delivery days ${r[13]??'?'}`,
    `Security / export codes: ${rc?(sec.length?sec.map(c=>`${c} ${txt(SEC[c][0])}`).join('; '):'none'):'PDF not read yet'}`,
    `RFQ PDF: ${pdf(r)}`,`Solicitation page: ${DIBBS}/rfq/rfqrec.aspx?sn=${r[0]}`);
  add('Approved sources on the RFQ',(r[15]||[]).length?r[15].map(([c,pn])=>{const s=((v&&v.list)||[]).find(x=>x.cage===c),co=s&&s.co,w=W&&W[String(c).toUpperCase()],ct=CT[c];
    return `- CAGE ${c}${co?` ${co.name}, ${[co.city,co.state].filter(Boolean).join(', ')}`:''}: P/N ${pn}${w&&w.n?` | won this NSN itself ${w.n}x, last ${w.d}${w.u?' at '+usd(w.u):''}`:''}${ct&&(ct.e||ct.p)?` | contact found online: ${[ct.e,ct.p].filter(Boolean).join(', ')}`:''}`}):['None listed.']);
  if(it)add('DLA catalog',[`${it.n||''}${mm?` | catalog price ${mm[4]?usd(mm[4]):'?'} ${mm[3]||''} | AAC ${mm[1]||'?'}`:''}`,it.x?`Replaced by NSN ${fmtNsn(it.f+it.x)}`:'',
    ...(it.p||[]).slice(0,15).map(x=>`- P/N ${x[0]}, CAGE ${x[1]} ${x[6]||''}`)]);
  if(W){const L=(W._list||[]).slice(0,25);add('Past DLA buys of this NSN, newest first',L.length?L.map(x=>`- ${x.d||'?'}: CAGE ${x.c}, qty ${x.q??'?'}, ${x.u?usd(x.u)+' each':'price not read'}`):['None on record in BidPilot.']);
    const t=pkTarget(r,it);if(t)o.push(`BidPilot's target price: ${usd(t.v)} each (${txt(t.how)})`)}
  const res=p.req||(shard&&shard[r[0]]&&!shard[r[0]].e?RfqReader.unpack(shard[r[0]]):null);
  const rel=D.rows.filter(x=>x[1]===r[1]&&key(x)!==k).slice(0,10);
  add('Other open RFQs for this NSN',rel.map(x=>`- ${x[0]}: qty ${x[5]??'?'} ${x[6]||''}, return by ${x[8]||'?'}`));
  const q=Object.entries(p.quotes||{}).map(([id,x])=>{const s=CRM.suppliers[id]||{};return `- ${s.name||id}: ${x.price!=null?`${usd(x.price)} each${x.lead!=null?`, ${x.lead} days`:''}${x.origin?`, origin ${x.origin}`:''}`:x.requested?`asked ${x.requested}, no price saved`:'no price saved'}${x.notes?` | ${x.notes}`:''}`});
  add('My supplier quotes',q);
  const n=(l,x,f=usd)=>x!=null&&x!==''?`${l}: ${f(x)}`:'',same=x=>x;
  add('My numbers and notes',[n('Pipeline status',p.status,same),n('Supplier',p.vendor,same),n('Supplier price each',p.cost),n('Inbound shipping',p.ship),n('Packaging',p.pack),n('Labor',p.labor),n('Outbound freight',p.freight),n('Other fees',p.other),n('My bid each',p.bid),n('Next step',p.next,same),n('Notes',p.notes,same)]);
  if(res)add('Requirements read from the RFQ PDF',[RfqReader.toText(res)]);else gaps.push('RFQ PDF text (not read yet)');
  if(gaps.length)o.push('',`NOT INCLUDED, could not be loaded: ${[...new Set(gaps)].join(', ')}`);
  const s=o.join('\n');return s.length>MAX?s.slice(0,MAX)+'\n[cut here: too long]':s}

const compose=(body,q)=>`Review this RFQ from BidPilot.\n\nMY QUESTION\n${q.trim()||'None. Should I bid on this, and at what price?'}\n\n${body}`;
function mark(r,url){const k=key(r);CRM.picks[k]={...(CRM.picks[k]||{}),ai:{at:nowIso(),...(url?{url}:{})},saved:nowIso()};delete CRM.deleted['k:'+k];crmSave();
  document.querySelectorAll('.aiSlot').forEach(e=>{if(e.dataset.k===k)e.innerHTML=tag(r)})}

async function open(r){
  if(BUSY)return;const a=sentOf(r);
  modal(`<div class="bar" style="display:flex;justify-content:space-between;align-items:center"><strong>🤖 Ask Claude about ${esc(r[0])}</strong><button class="btn" id="aiX">Close ✕</button></div>
    <div class="small" style="margin:4px 0 8px">${esc(r[4])} · Qty ${esc(r[5]??'')} ${esc(r[6]||'')}</div>
    ${a?`<div class="small" style="margin-bottom:8px">${tag(r)} Sending again starts another review.</div>`:''}
    <label for="aiQ">Your question (optional)</label><textarea id="aiQ" rows="3" maxlength="1500" placeholder="Blank = should I bid on this, and at what price?"></textarea>
    <details style="margin:10px 0"><summary class="small" style="cursor:pointer">See what will be sent</summary><pre id="aiPre" style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;max-height:300px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:8px;margin:6px 0 0">Loading…</pre></details>
    <button class="btn p" id="aiGo" disabled>Gathering the RFQ…</button><div class="small" id="aiMsg" role="status" style="margin-top:8px"></div>`);
  const go=$('#aiGo'),msg=$('#aiMsg'),q=$('#aiQ');$('#aiX').onclick=closeModal;q.focus();
  const [body,c]=await Promise.all([build(r).catch(()=>null),CONF&&CONF.ready?CONF:api('GET','review').then(x=>x.ok?x.json:{ready:false,project:''}).catch(()=>({ready:false,project:''}))]);
  CONF=c;if(!go.isConnected)return;
  if(!body){go.textContent='Could not gather this RFQ';msg.textContent='Reload BidPilot and try again.';return}
  $('#aiPre').textContent=body;go.disabled=false;
  const paste=()=>{go.textContent='Copy and open Claude';msg.textContent='The RFQ is copied and your Claude project opens in a new tab. Paste it there (Ctrl+V) and press Enter.';
    go.onclick=()=>{copyText(compose(body,q.value));window.open(c.project||'https://claude.ai/code','_blank','noopener');mark(r);closeModal();toast('<b>RFQ copied.</b> Paste it into your Claude project with <b>Ctrl+V</b>, then press Enter.')}};
  if(!c.ready)return paste();
  go.textContent='Send to Claude';
  go.onclick=async()=>{if(BUSY)return;BUSY=true;go.disabled=true;go.textContent='Sending…';msg.textContent='';let x;
    try{x=await api('POST','review',{sol:r[0],text:compose(body,q.value)})}catch{x={ok:false,json:{message:'No answer from BidPilot. Check the project for a new thread before you send it again.'}}}
    BUSY=false;
    if(x.ok){mark(r,x.json.url);if(go.isConnected)closeModal();
      return toast(`<b>Sent to Claude.</b> The review is starting in its own thread.${x.json.url?` <a href="${esc(x.json.url)}" target="_blank" rel="noopener" style="color:#fff;text-decoration:underline">Open it</a>`:''}`)}
    if(!go.isConnected)return toast('Not sent to Claude: '+esc(x.json.message||'try again.'));
    go.disabled=false;go.textContent='Try again';msg.innerHTML=`<b>${esc(x.json.message||'Could not send.')}</b> <a href="#" id="aiCp">Copy and paste it instead</a>`;
    $('#aiCp').onclick=e=>{e.preventDefault();paste()}}}

document.addEventListener('click',e=>{const b=e.target.closest('.aiBtn');if(!b)return;e.preventDefault();const r=rowOf(b.dataset.k);if(r)open(r)});
// Reviews run on the administrator's Claude account, so only the administrator sees the button.
function install(){if(SERVER&&SERVER.admin)document.body.classList.add('ai')}
window.BP_AI={btn,slot:r=>`<span class="aiSlot" data-k="${esc(key(r))}">${tag(r)}</span>`,install,build};
})();
