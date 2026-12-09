// BidPilot pick rules: shared by the Picks tab (index.html) and the morning picks job (ingest/picks.mjs),
// so the website and the email always agree on what counts as a pick.
(function(root){
const PK_DEF={fsc:'',skip:'5305, 5306, 5307, 5310, 5315, 5320, 5325, 65, 15, 16, 17, 2840, 2915, 2925, 2935, 2945, 2995',keep:'1670, 5340',
  src:'zpn',sa:['N','Y'],yrs:'1',pd:true,minDays:0,type:'',noDwg:true,noSec:true,noCsi:true,qmin:'',qmax:'',words:'AIRCRAFT, HELICOPTER, AIRFRAME',minScore:45};
const codesOf=t=>String(t||'').split(/[^0-9]+/).filter(c=>c.length===2||c.length===4);
function pkCompile(R){return{...R,fscL:codesOf(R.fsc),skipL:codesOf(R.skip),keepL:codesOf(R.keep),wordsL:String(R.words||'').split(',').map(w=>w.trim().toUpperCase()).filter(Boolean),qmin:R.qmin===''?null:+R.qmin,qmax:R.qmax===''?null:+R.qmax}}
const inCodes=(L,f)=>L.some(c=>c===f||(c.length===2&&f.startsWith(c)));
// ctx gives the data helpers: lastAw, histRead, daysLeft, openAmsc, secOf, asWonLast
function makePickOf(ctx){const{lastAw,histRead,daysLeft,openAmsc,secOf,asWonLast}=ctx;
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
  if(R.qmin!=null&&(r[5]||0)<R.qmin)return null;
  if(R.qmax!=null&&(r[5]||0)>R.qmax)return null;
  const la=lastAw(r),age=la?-daysLeft(la.date)/365:null;
  if(!la&&!histRead(r))return null;
  if(R.yrs==='never'&&la)return null;
  if(la&&R.yrs!=='0'&&age<(+R.yrs||1))return null;
  let sc=0;const why=[];
  if(z){sc+=30;why.push('COTS')}else{sc+=12;why.push('Open sourcing')}
  if(!la){sc+=25;why.push('Never procured')}
  else if(age>=2){sc+=22+Math.min(8,Math.floor(age)-2);why.push(`Last bought ${Math.floor(age)}y ago`)}
  else if(age>=1){sc+=14;why.push('Last bought 1y+ ago')}
  if(la&&la.same)sc-=15;else if(la){sc+=6;why.push('No repeat winner')}
  if(la&&asWonLast(r))sc-=5;
  if(as.length){sc+=8;why.push(`${as.length} approved P/N`)}
  if(r[9]==='Y'){sc+=10;why.push('Small bus. set-aside')}
  if(r[11]==='F'){sc+=5;why.push('Fast auto-eval')}else if(r[11]==='P'){sc+=3;why.push('Auto-eval')}
  if(r[12]==='O'){sc+=4;why.push('FOB origin')}
  if(r[16]==='D'){sc+=4;why.push('Dest. inspection')}
  if(r[7]&&-daysLeft(r[7])<=1){sc+=5;why.push('New')}
  if(pd){sc+=6;why.unshift('Past due · still Open')}
  return sc>=(+R.minScore||0)?{sc,why}:null;
}
}
const api={PK_DEF,codesOf,pkCompile,inCodes,makePickOf};
if(typeof module!=='undefined'&&module.exports)module.exports=api;else root.BP_PICKS=api;
})(typeof window!=='undefined'?window:globalThis);
