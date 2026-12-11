// BidPilot pick rules: shared by the Picks tab (index.html) and the morning picks job (ingest/picks.mjs),
// so the website and the email always agree on what counts as a pick.
(function(root){
const PK_DEF={fsc:'',skip:'53, 65, 15, 16, 17, 2840, 2915, 2925, 2935, 2945, 2995',keep:'1670, 5330, 5331, 5340',v:3,noDirect:'any',
  src:'zpn',sa:['N','Y'],yrs:'1',pd:true,minDays:0,type:'',noDwg:true,noSec:true,noCsi:true,qmin:'',qmax:'',words:'AIRCRAFT, HELICOPTER, AIRFRAME',minScore:45};
// Rules saved before v2 skipped only the fastener FSCs. v2 skips all of group 53 (nuts, bolts, hardware)
// but still keeps gaskets (5330), O-rings (5331) and straps (5340). Upgrade old saved rules once.
// v3 adds "hide RFQs where an approved maker sells to DLA direct" (on by default, Tier 2026-12-11).
function pkUpgrade(S){if(!S||S.v>=3)return S;const o={...S,v:3};o.noDirect='any';if((S.v||0)>=2)return o;const sk=codesOf(o.skip),kp=codesOf(o.keep);
  if(o.skip!=null&&!sk.includes('53'))o.skip=(o.skip?o.skip+', ':'')+'53';
  if(o.keep!=null)for(const c of ['5330','5331'])if(!kp.includes(c))o.keep=(o.keep?o.keep+', ':'')+c;
  return o}
const codesOf=t=>String(t||'').split(/[^0-9]+/).filter(c=>c.length===2||c.length===4);
function pkCompile(R){return{...R,fscL:codesOf(R.fsc),skipL:codesOf(R.skip),keepL:codesOf(R.keep),wordsL:String(R.words||'').split(',').map(w=>w.trim().toUpperCase()).filter(Boolean),qmin:R.qmin===''?null:+R.qmin,qmax:R.qmax===''?null:+R.qmax}}
const inCodes=(L,f)=>L.some(c=>c===f||(c.length===2&&f.startsWith(c)));
// ctx gives the data helpers: lastAw, histRead, daysLeft, openAmsc, secOf, asWonLast; optional myHist (your won/lost record)
// and directLast (date an approved-source maker on the RFQ last won this NSN from DLA itself, so it sells direct; null if never)
function makePickOf(ctx){const{lastAw,histRead,daysLeft,openAmsc,secOf,asWonLast}=ctx,myHist=ctx.myHist||(()=>null),directLast=ctx.directLast||(()=>null);
return function pickOf(r,R){
  const f=r[3]||'',keep=inCodes(R.keepL,f);
  if(R.fscL.length&&!keep&&!inCodes(R.fscL,f))return null;
  if(!keep&&inCodes(R.skipL,f))return null;
  const nm=String(r[4]||'').toUpperCase();if(R.wordsL.some(w=>nm.includes(w)))return null;
  const pd=!!r[17];
  if(pd){if(!R.pd||-daysLeft(r[8])>183||-daysLeft(r[17])>7)return null}
  else{const dl=daysLeft(r[8]);if(dl!==null&&dl<R.minDays)return null}
  if(!R.sa.includes(r[9]||'N'))return null;
  const as=r[15]||[],z=r[10]==='Z';
  if(!openAmsc(r[10]))return null;
  if(R.src==='z'&&!z)return null;
  if(!z&&!as.length)return null;
  if(R.type==='fast'&&!['F','P'].includes(r[11]))return null;
  if(R.noDwg&&r[18]==='D')return null;
  if(R.noSec&&secOf(r).some(c=>c==='RD004'||c==='RQ032'))return null;
  // noDirect: '' = show them, 'any' = hide if the maker ever won this NSN, '5' = hide if it won it in the last 5 years
  if(R.noDirect){const dl=directLast(r);if(dl!=null&&(R.noDirect==='any'||(dl&&-daysLeft(dl)/365<+R.noDirect)))return null}
  if(R.qmin!=null&&(r[5]||0)<R.qmin)return null;
  if(R.qmax!=null&&(r[5]||0)>R.qmax)return null;
  const la=lastAw(r),age=la?-daysLeft(la.date)/365:null;
  if(!la&&!histRead(r))return null;
  if(R.yrs==='never'&&la)return null;
  if(la&&R.yrs!=='0'&&age<(+R.yrs||1))return null;
  let sc=0;const why=[];
  const pts=[],P=(l,n,show=true)=>{sc+=n;pts.push([l,n]);if(show)why.push(l)};
  if(z)P('COTS',30);else P('Open sourcing',12);
  if(!la)P('Never procured',25);
  else if(age>=2)P(`Last bought ${Math.floor(age)}y ago`,22+Math.min(8,Math.floor(age)-2));
  else if(age>=1)P('Last bought 1y+ ago',14);
  if(la&&la.same)P('Same winner on the last 3 buys',-15,false);else if(la)P('No repeat winner',6);
  if(la&&asWonLast(r))P('An approved source won the last buy',-5,false);
  if(as.length)P(`${as.length} approved P/N`,8);
  if(r[9]==='Y')P('Small bus. set-aside',10);
  if(r[11]==='F')P('Fast auto-eval',5);else if(r[11]==='P')P('Auto-eval',3);
  if(r[12]==='O')P('FOB origin',4);
  if(r[16]==='D')P('Dest. inspection',4);
  if(r[7]&&-daysLeft(r[7])<=1)P('New',5);
  if(pd){P('Past due · still Open',6,false);why.unshift('Past due · still Open')}
  const h=myHist(r);
  if(h){if(h.nw)P('You won this NSN before',10);else if(h.nl&&h.gap!=null&&h.gap>15)P(`You lost this NSN by ${Math.round(h.gap)}%`,-8,false);
    if(!h.nw&&h.fw)P(`You've won in FSC ${f}`,4);else if(!h.fw&&h.fl>=3)P(`Lost ${h.fl} in FSC ${f}, no wins yet`,-4,false)}
  return sc>=(+R.minScore||0)?{sc,why,pts}:null;
}
}
const api={PK_DEF,codesOf,pkCompile,inCodes,makePickOf,pkUpgrade};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.BP_PICKS=api;
})(typeof window!=='undefined'?window:globalThis);
