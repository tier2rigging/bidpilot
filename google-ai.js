// BidPilot: "Google AI" on every RFQ. A plain link that opens Google's AI Mode (google.com/search?udm=50) in a new tab
// with a market research question already filled in: maker, price benchmarks, suppliers and risks for this RFQ.
// Free: it runs on your own Google sign-in, with no API key and no BidPilot server. Only public RFQ facts go in the
// question. Your costs, bids, supplier quotes, notes and company details are never included.
(function(){
'use strict';
const MAX=3600; // longest link in characters; very long links are refused by some browsers and by Google
const usd=v=>'$'+(+v).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const one=s=>String(s??'').replace(/\s+/g,' ').trim();
const link=q=>'https://www.google.com/search?udm=50&q='+encodeURIComponent(q);
// Fill in up to `max` parts, then drop the last ones until the link fits. Never cuts a part number in half.
function fit(make,parts,max){let n=Math.min(parts.length,max);while(n>0&&link(make(parts.slice(0,n))).length>MAX)n--;return link(make(parts.slice(0,n)))}

// x = {it, list, W} once the DLA catalog and past buys have loaded; without it the question uses what the RFQ row has.
function url(r,x){
  const nsn=/^\d{13}$/.test(r[1])?fmtNsn(r[1]):'',it=x&&x.it,co=c=>{const s=((x&&x.list)||[]).find(y=>y.cage===c);return s&&s.co?one(s.co.name):''};
  const rfq=(r[15]||[]).filter(p=>p[1]),cat=rfq.length?[]:((x&&x.list)||[]).filter(s=>s.pn).map(s=>[s.cage,s.pn]);
  const parts=(rfq.length?rfq:cat).map(([c,pn])=>`P/N ${one(pn)} by ${co(c)?`${co(c)} (CAGE ${c})`:`CAGE ${c}`}`);
  const L=((x&&x.W&&x.W._list)||[]).filter(a=>a.u>0).slice(0,3).map(a=>`${usd(a.u)} each${a.q?` for ${a.q}`:''}${a.d?` in ${a.d.slice(0,7)}`:''}`),la=lastAw(r);
  if(!L.length&&la&&la.unit>0)L.push(`${usd(la.unit)} each${la.date?` in ${la.date.slice(0,7)}`:''}`);
  const name=one((it&&it.n)||r[4]),qty=r[5]?`${r[5]} ${one(r[6])}`.trim():'';
  const make=ps=>[`Do market research for DLA RFQ ${r[0]}: ${name}${nsn?`, NSN ${nsn}`:''}${qty?`, quantity ${qty}`:''}.`,
    ps.length?`${rfq.length?'Approved':'DLA catalog'} part${ps.length>1?'s':''}: ${ps.join('; ')}.`:'No part number is listed, so identify the item and its specification from the NSN.',
    L.length?`DLA paid before: ${L.join('; ')}.`:'',
    `I am a small business reseller and need the lowest real cost for new, genuine${ps.length?' parts with the exact part number':' items that meet the specification'}.`,
    'Give me:',
    `1. The maker and its authorized distributors, with sales email and phone.`,
    `2. A table of current prices with links: seller, price each, pack size, stock, lead time, and price ${qty?`for ${qty}`:'for my quantity'}.`,
    `3. ${L.length?'Whether there is profit room under the last DLA price after shipping and packaging.':'A likely winning price range, and how you got it.'}`,
    '4. Risks: discontinued or replaced part, country of origin, pack size against the RFQ unit, look-alike parts to avoid.',
    'Mark each price as seen on a page or estimated. Say so if you cannot find it.'].filter(Boolean).join('\n');
  return fit(make,parts,5)}

const TIP='Opens Google AI Mode in a new tab with the market research question filled in. Only public RFQ facts are sent, never your costs or quotes. To have it read the whole RFQ, attach the RFQ PDF there.';
const a=(href,k)=>`<a class="btn gaiBtn" target="_blank" rel="noopener noreferrer" href="${esc(href)}"${k?` data-k="${esc(k)}"`:''} title="${esc(TIP)}" style="text-decoration:none;display:inline-block">✨ Google AI</a>`;
const btn=r=>a(url(r),key(r));
// Better question once the maker names and past buys are loaded. The link works before this too.
async function fill(r){
  const k=key(r),[v,W]=await Promise.all([pkVet(r).catch(()=>null),pkWins(r).catch(()=>null)]),h=url(r,{...(v||{}),W});
  document.querySelectorAll('.gaiBtn[data-k]').forEach(e=>{if(e.dataset.k===k)e.href=h})}

// SAM.gov notices have no NSN or approved parts, so they get their own question.
function samUrl(r){
  return link([`Do market research for this SAM.gov ${r.dla?'DLA ':''}opportunity: ${one(r.t).slice(0,300)}${r.sol?`, solicitation ${one(r.sol)}`:''}.`,
    [r.sub||r.dep?`Agency: ${one(r.sub||r.dep)}.`:'',r.psc?`PSC ${one(r.psc)}.`:'',r.naics?`NAICS ${one(r.naics)}.`:'',r.city||r.state?`Place: ${[r.city,r.state].filter(Boolean).map(one).join(', ')}.`:''].filter(Boolean).join(' '),
    'I am a small business reseller deciding whether to bid. Give me:',
    '1. What they are buying, and who makes or supplies it, with sales contacts.','2. A table of current prices with links: seller, price, stock, lead time.',
    '3. Past awards for the same thing: winner and price.','4. Risks and requirements that could rule out a reseller.',
    'Mark each price as seen on a page or estimated. Say so if you cannot find it.'].filter(Boolean).join('\n'))}
window.BP_GAI={btn,fill,url,samBtn:r=>a(samUrl(r))};
})();
