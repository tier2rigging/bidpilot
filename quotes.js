// BidPilot: finds a supplier's price, lead time and origin in an email logged on an RFQ, and offers it for one-click saving.
// Rules only, run in the browser: no email text goes to another service. Nothing counts as a quote until you click Save.
// readQuote() and readDate() are plain functions, so they can be tested in Node.
(function(){
'use strict';
const G=typeof window==='undefined'?globalThis:window;
const MON=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const num=s=>+String(s).replace(/,/g,'');
const two=n=>String(n).padStart(2,'0');
const cents=n=>Math.round(n*100)/100;
const near=(a,b)=>Math.abs(a-b)<=Math.max(.02,b*.0005);
const usd=n=>'$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:4});
const DATE='(?:\\d{4}-\\d{1,2}-\\d{1,2}|\\d{1,2}[/.-]\\d{1,2}(?:[/.-]\\d{2,4})?|(?:jan|feb|mar|apr|may|june?|july?|aug|sept?|oct|nov|dec)[a-z]*\\.? \\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?)';
// A US date as YYYY-MM-DD. Without a year, the next one after the email.
function readDate(s,from){
  let m,y,mo,d;s=String(s).toLowerCase();
  if(m=/^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))[,y,mo,d]=m;
  else if(m=/^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?/.exec(s))[,mo,d,y]=m;
  else if(m=/^([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?/.exec(s)){mo=MON.indexOf(m[1])+1;d=m[2];y=m[3]}
  if(!(+mo>=1&&+mo<=12&&+d>=1&&+d<=31))return '';
  const iso=Y=>`${Y}-${two(+mo)}-${two(+d)}`;
  if(y)return iso(+y<100?2000+ +y:+y);const Y=+from.slice(0,4);return iso(Y)>=from?iso(Y):iso(Y+1)}
const plus=(from,n)=>{const d=new Date(from+'T12:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10)};
const UNITS='foot|feet|ft|box|bx|pack|package|pkg|pk|pair|pr|dozen|dz|case|cs|roll|ro|hundred|100|thousand|1000|lb|pound|kit|set|se|meter|yard|yd|gallon|gl|reel|bag|carton';
const UI={foot:'FT',feet:'FT',ft:'FT',box:'BX',bx:'BX',pack:'PG',package:'PG',pkg:'PG',pk:'PG',pair:'PR',pr:'PR',dozen:'DZ',dz:'DZ',roll:'RO',ro:'RO',hundred:'HD',100:'HD',lb:'LB',pound:'LB',kit:'KT',set:'SE',se:'SE',yard:'YD',yd:'YD',gallon:'GL',gl:'GL',reel:'RL',bag:'BG',case:'CS',cs:'CS',meter:'MR',thousand:'MX',1000:'MX',carton:'CT'};
const COUNTRY=[['USA','u\\.?s\\.?a\\.?|united states(?: of america)?|america|u\\.s\\.'],['China','china|prc'],...['Taiwan','Mexico','Canada','India','Japan','Germany','Italy','France','Spain','Poland','Turkey','Vietnam','Thailand','Malaysia','Indonesia','Philippines','Brazil','Israel','Sweden','Switzerland','Netherlands','Denmark','Finland','Norway','Austria','Belgium','Australia','Pakistan','Singapore','Ireland','Portugal','Romania','Hungary'].map(c=>[c,c.toLowerCase()]),['South Korea','(?:south )?korea'],['United Kingdom','u\\.?k\\.?|united kingdom|england|great britain'],['Czech Republic','czech(?: republic|ia)?']];
const countryOf=s=>{for(const[n,re]of COUNTRY)if(new RegExp('^(?:the )?(?:'+re+')(?![a-z])','i').test(s))return n;return ''};

// text: what the sender wrote, without earlier emails. o: {qty, ui, date (of the email)}
// -> null, or {options:[{unit,total,why,warn}], qty, lead, origin, notes:[], warn:[]}. unit is null when it can't tell "each" from "total".
function readQuote(text,o){
  const T=String(text||'').replace(/\r/g,'').replace(/[\u00a0\t]/g,' ').replace(/[–—]/g,'-').replace(/ {2,}/g,' '),need=+o.qty||0,day=o.date||new Date().toISOString().slice(0,10);
  const out={options:[],qty:0,lead:null,origin:'',notes:[],warn:[]};let m;

  // ---- money, each with the words around it on the same line
  const M=[],re=o.pdf?/(?:US ?)?\$ ?(\d[\d,]*(?:\.\d+)?|\.\d+)(k\b)?|(?<![\w.,$/-])(\d[\d,]*\.\d{2,4})(?![\w%/-]|\.\d)/gi:/(?:US ?)?\$ ?(\d[\d,]*(?:\.\d+)?|\.\d+)(k\b)?|(?<![\d.,$/-])(\d[\d,]*\.\d{2,4})(?= ?(?:usd\b|dollars\b|\/|each\b|ea\b|per\b))/gi;
  while(m=re.exec(T)){
    const v=num(m[1]||m[3])*(m[2]?1000:1);if(!(v>0))continue;
    const s=m.index,e=re.lastIndex,ls=T.lastIndexOf('\n',s-1)+1,le=T.indexOf('\n',e)<0?T.length:T.indexOf('\n',e);
    // only up to the neighbouring price
    const b=T.slice(Math.max(ls,s-60),s).replace(o.pdf?/^[\s\S]*(?:\$ ?[\d,.]+|\d\.\d{2,4}(?!\d))/:/^[\s\S]*\$ ?[\d,.]+/,'').toLowerCase(),a=T.slice(e,Math.min(le,e+50)).replace(/\$[\s\S]*$/,'').toLowerCase();
    // a heading alone on the line before, as in a pasted table
    const above=!b.trim()&&!a.trim()?T.slice(0,ls).trimEnd().split('\n').pop().toLowerCase().slice(0,40):'',B=/\d/.test(above)?b:above+' '+b;
    let kind='plain',per='';
    const pm=new RegExp('^ ?(?:usd|dollars)? ?(?:\\/|per |a |for a )? ?('+UNITS+')\\b').exec(a),pw=/^ ?(?:usd|dollars)? ?(?:\/|per |a |for a )/.test(a);
    if(/(?:was|instead of|previous(?:ly)?|originally|down from|list(?: price)?|msrp|retail|reg(?:ular)?\.?|budget|target)[^.;]{0,14}$/.test(B))kind='skip';
    else if(/^ ?(?:usd|dollars)? ?(?:\/|per |a )? ?(?:each|ea|piece|pcs?|unit|item)\b|^ ?(?:usd|dollars)? ?apiece/.test(a))kind='each';
    else if(pm&&pw){kind='each';per=pm[1]}
    else if(/^ ?(?:usd|dollars)? ?(?:is |for |of |in |- ?)?(?:the )?(?:ground |inbound |estimated |est\.? )?(?:freight|shipping|delivery|handling|s&h|tax|surcharge|deposit|minimum|credit|discount|fee\b|off\b)/.test(a)||/(?:freight|shipping|s&h|handling|tax|surcharge|fees?|deposit|minimum(?: order)?|min\.? order|discount|credit|orders? over|save|setup|tooling|hazmat)\b(?! included)[^.;,]{0,22}$/.test(B))kind='ship';
    else if(/(?:sub-?total|total|extended|ext\.?|amount|sum|lot price|for the lot|all \d+)\b[^.;]{0,25}$/.test(B)||/^ ?(?:usd|dollars)? ?(?:in )?(?:total|altogether|for (?:the )?(?:lot|all|total|order|full)|for (?:qty\.? ?|quantity (?:of )?)?\d+\b(?! ?(?:-|day|week|month|hour|year)))/.test(a))kind='total';
    else if(/(?:unit (?:price|cost)|price per (?:unit|each|piece)|price each|each|per unit|\bea\.?)[^.;\d]{0,14}$/.test(B))kind='each';
    M.push({v,kind,per,s,e,a,b:B})}

  // ---- how many they quoted
  const plain=T.replace(re,x=>' '.repeat(x.length)),Q=[];
  for(const r of [/\b(?:qty|quantity|qnty)\b\.?(?: of| is|:|-|=)* ?(\d[\d,]*)\b/gi,/\b(\d[\d,]*) ?(?:ea|each|pcs?|pieces?|units?)\b(?! ?(?:price|per))/gi,/\b(?:for|all|total for)(?: the| all)? (\d[\d,]*)\b(?! ?(?:-|\/|%|days?|weeks?|months?|hours?|years?|business|working|calendar|am\b|pm\b))/gi])
    while(m=r.exec(plain)){const n=num(m[1]);if(n>0&&n<1e6)Q.push(n)}
  const qs=[...new Set(Q)];out.qty=qs.includes(need)?need:qs.length===1?qs[0]:0;

  // ---- unit prices and totals that belong together
  const each=M.filter(x=>x.kind==='each'),tot=M.filter(x=>x.kind==='total'),pl=M.filter(x=>x.kind==='plain'),opt=[],used=new Set();
  const add=x=>{const d=opt.find(y=>y.unit===x.unit&&(x.unit!=null||y.total===x.total));if(d){d.total=d.total||x.total;return d}opt.push(x);return x};
  // A price and what it comes to for a whole number of pieces, as in a table row.
  const pairs=(U,V)=>{for(const u of U)for(const t of V){if(u===t||used.has(t)||used.has(u)&&u.kind!=='each'||u.per)continue;const k=Math.round(t.v/u.v);
    if(k>1&&near(u.v*k,t.v)&&(k===need||o.pdf&&M.some(x=>x.v===k)||qs.includes(k)||new RegExp('(^|[^\\d.,$])'+k+'(?![\\d.,]*\\d)').test(plain))){add({unit:u.v,total:t.v,qty:k,s:u.s});used.add(t);used.add(u)}}};
  pairs(each,[...tot,...pl]);pairs(pl,[...tot,...pl]);
  for(const u of each)if(!used.has(u)){const x=add({unit:u.v,total:null,qty:out.qty,s:u.s});if(u.per){const w=u.per,same=UI[w]&&UI[w]===String(o.ui||'').toUpperCase();if(!same){x.per=w;x.warn=`This price is per ${w}, and the RFQ is in ${o.ui||'EA'}.`}}}
  for(const t of tot)if(!used.has(t)){
    const am=/^ ?(?:usd|dollars)? ?(?:in )?(?:total )?for (?:all |the |qty\.? ?|quantity (?:of )?)*(\d[\d,]*)\b/.exec(t.a),n=(am&&num(am[1]))||out.qty||(each.length?0:need);
    if(opt.some(x=>x.unit!=null))continue;   // with a unit price in hand, a total that doesn't divide evenly includes freight or tax
    if(n>0)add({unit:Math.round(t.v/n*1e4)/1e4,total:t.v,qty:n,why:`${usd(t.v)} total ÷ ${n}`,...(am||out.qty?{}:{warn:`They gave a total, not a price each. This assumes it covers all ${n}.`})});
    else add({unit:null,total:null,plain:t.v})}
  if(!opt.length)for(const p of pl){
    // One lone amount: a price only if the words around it say so.
    if(need===1||/(?:price|quote|cost|offer|sell|run you|do (?:it|them|these|those)|come to|at|for|be|is)\b[^.;\d]{0,30}$/.test(p.b)||/lead|deliver|ship|stock|day|week/.test(p.a)){
      if(need===1)add({unit:p.v,total:null,qty:out.qty});else add({unit:null,total:null,plain:p.v})}}
  if(!opt.length)return null;
  // Several items in one quote: keep the one on the line (or next to it) that has this RFQ's part number or NSN.
  if(opt.length>1&&(o.parts||[]).length){
    const flat=x=>String(x||'').toUpperCase().replace(/[^A-Z0-9]/g,''),P=o.parts.map(flat).filter(x=>x.length>3),line=(s,n)=>{let a=T.lastIndexOf('\n',s-1)+1,b=T.indexOf('\n',s);if(b<0)b=T.length;for(let i=0;i<n;i++){a=a>0?T.lastIndexOf('\n',a-2)+1:0;b=b<T.length?T.indexOf('\n',b+1):b;if(b<0)b=T.length}return flat(T.slice(a,b))};
    for(const n of [0,1]){const hit=opt.filter(x=>x.s!=null&&P.some(p=>line(x.s,n).includes(p)));if(hit.length===1){opt.splice(0,opt.length,hit[0]);break}if(hit.length)break}}
  out.options=opt.slice(0,4);
  const got=opt.map(x=>x.qty).filter(Boolean),q=got.length&&got.every(x=>x===got[0])?got[0]:0;if(q)out.qty=q;
  for(const x of opt)delete x.s;
  if(opt.length>1&&opt.some(x=>x.unit!=null))out.warn.push('This email has more than one price. Pick the one for this RFQ.');
  else if(need&&out.qty&&out.qty!==need)out.warn.push(`They quoted ${out.qty}, and the RFQ is for ${need}.`);

  // ---- lead time
  const L=[],dr=/(\d+)(?: ?(?:-|to|or) ?(\d+))?[ -]?(?:\(\d+\) ?)?(business |working |calendar |bus\.? )?(hours?|hrs?|days?|weeks?|wks?|months?)\b/gi;
  while(m=dr.exec(plain)){
    const ls=plain.lastIndexOf('\n',m.index-1)+1,le=plain.indexOf('\n',dr.lastIndex)<0?plain.length:plain.indexOf('\n',dr.lastIndex),b=plain.slice(Math.max(ls,m.index-45),m.index).toLowerCase().split(/[.;](?= |$)/).pop(),a=plain.slice(dr.lastIndex,Math.min(le,dr.lastIndex+35)).toLowerCase().split(/[.;](?= |$)/)[0];
    if(/(?:valid|good|firm|expires?|warranty|guaranteed?|net|terms|within|return|hold|past|last|held)\b[^,]{0,18}$/.test(b)&&!/(?:ship|deliver|lead|ready)/.test(b)||/^ ?(?:warranty|terms|return|ago|old|from invoice|validity)/.test(a))continue;
    const top=+(m[2]||m[1]),u=m[4].toLowerCase(),n=/^h/.test(u)?Math.ceil(top/24):/^w/.test(u)?top*7:/^m/.test(u)?top*30:m[3]&&/bus|work/i.test(m[3])?Math.ceil(top*7/5):top;
    const score=/(?:lead|deliver|ship|ready|turn|availab|production|eta|leaves?|in about)/.test(b)||/^[ ,]*(?:lead|aro|ado|deliver|ship|to ship|out\b|turn|after|from (?:receipt|order))/.test(a)?2:M.length&&n>0?1:0;
    if(score&&n>0&&n<1000)L.push({n,score})}
  const top=Math.max(0,...L.map(x=>x.score)),LL=L.filter(x=>x.score===top);if(LL.length)out.lead=Math.max(...LL.map(x=>x.n));
  if(out.lead==null&&(m=new RegExp('(?:ship|deliver|ready|available)[a-z]*[^.\\n]{0,15}? ('+DATE+')','i').exec(T))){const d=readDate(m[1],day),n=d?Math.round((new Date(d)-new Date(day))/864e5):0;if(n>0&&n<400)out.lead=n}
  if(out.lead==null&&/ships? (?:the )?(?:same|next)[- ](?:business )?day|same[- ]day ship/i.test(T))out.lead=1;
  if(/(?:not|isn't|out of|no longer|none) (?:currently )?(?:in )?stock|back[- ]?order/i.test(T))out.notes.push('not in stock');else if(/\bin[- ]stock\b|\bfrom stock\b/i.test(T))out.notes.push('in stock');

  // ---- origin
  for(const r of [/(not )?(?:made|manufactured|produced|assembled|fabricated) in (?:the )?([a-z. ]{2,30})/gi,/()(?:country of origin|\bcoo|(?<!fob |f\.o\.b\. )\borigin)(?: is|:|-| )+(?:the )?([a-z. ]{2,30})/gi])
    while(!out.origin&&(m=r.exec(T)))if(!m[1])out.origin=countryOf(m[2]);
  if(!out.origin&&/(?<!not |non-)\b(?:usa|u\.s\.a?\.?|us|american|domestic(?:ally)?)[- ](?:made|manufactured|origin|product)/i.test(T))out.origin='USA';

  // ---- shipping, valid until, quote number
  const free=/free (?:ground )?(?:shipping|freight|delivery)|(?:shipping|freight|delivery) (?:is |cost )?(?:free|included|prepaid|paid|allowed|no charge)|(?:includ(?:es|ing)|with) (?:free )?(?:shipping|freight|delivery)|no charge for (?:shipping|freight)|delivered price|price(?:s)? (?:is |are )?delivered/i.test(T)&&!/(?:not|n't) includ|excluding (?:shipping|freight)/i.test(T);
  const fr=M.find(x=>x.kind==='ship'&&/freight|shipping|delivery|s&h/.test(x.a.slice(0,30)+x.b.slice(-30)));
  if(free)out.notes.push('shipping included');else if(fr)out.notes.push(`shipping ${usd(fr.v)} extra`);else if(/(?:plus|\+|not include|n't include|excluding|exclude) ?(?:any |the )?(?:shipping|freight|delivery)|(?:shipping|freight) (?:is )?(?:extra|not included|additional|to be (?:added|quoted))/i.test(T))out.notes.push('shipping extra');
  if(m=/\bf\.?o\.?b\.?[ :-]+(origin|destination)/i.exec(T))out.notes.push('FOB '+m[1].toLowerCase());
  if(m=new RegExp('(?:valid|good|firm|expir(?:es?|ation|y)|honou?r(?:ed)?)[^.\\n]{0,25}?('+DATE+')','i').exec(T)){const d=readDate(m[1],day);if(d)out.valid=d}
  else if(m=/(?:valid|good|firm|expires?|hold)[^.\n]{0,20}? (\d+) ?(?:calendar |business )?(day|week|month)/i.exec(T))out.valid=plus(day,+m[1]*{day:1,week:7,month:30}[m[2].toLowerCase()]);
  if(out.valid)out.notes.push('valid until '+out.valid);
  if(m=/\b(?:quote|quotation|estimate|proposal|reference|ref)\b\.? ?(?:number|no\.?|num|#|id)[ :#]*([a-z0-9][a-z0-9-]{2,24})/i.exec(T))if(/\d/.test(m[1]))out.notes.push('quote # '+m[1]);
  if(m=/(?:min(?:imum)?\.?) ?(?:order|qty|quantity|buy)[ :a-z]{0,12}(\$? ?\d[\d,.]*)/i.exec(T))out.notes.push('minimum '+m[1].replace(/[.,]$/,''));
  if(/\b(?:alternat(?:e|ive)|equivalent|substitut(?:e|ion)|or equal|in lieu|superseded|replaced by|instead of (?:the )?(?:part|p\/?n))\b/i.test(T))out.warn.push('It may be for a substitute part. Check the part number.');
  return out}

if(typeof module!=='undefined'&&module.exports){module.exports={readQuote,readDate};return}

// ---------- on the RFQ ----------
const low=s=>String(s||'').toLowerCase().trim(),CLOSED=['Won','Lost','Pass'];
const FREE=/^(gmail|outlook|hotmail|yahoo|aol|icloud|live|msn|comcast|verizon|optonline)\./;
const FULL=new Map();   // whole text of long emails, read from Zoho when their RFQ is opened; not stored
const TOO=790;          // the log keeps 800 characters
const at=e=>e.ts||Date.parse(e.saved)||Date.parse(e.date+'T12:00');
const dom=a=>low(a).split('@')[1]||'';
// The supplier an email address belongs to: same address, else someone at the same company already on this RFQ.
function supOf(r,addr){const a=low(addr);return sups().find(s=>low(s.email)===a)||(FREE.test(dom(a))?null:candSups(r).find(s=>dom(s.email)&&dom(s.email)===dom(a)))||null}
const opts=(r,e)=>({qty:r[5],ui:r[6],date:e.date,parts:[r[1],...(r[15]||[]).map(a=>a[1])]});
// The newest quote from each sender that you haven't saved or dismissed: [{k,e,q,s}]
function found(k){
  const p=pipe[k];if(!p||!p.row||CLOSED.includes(p.status))return [];const seen=new Set(),out=[],r=p.row;
  for(const e of Object.values(p.emails||{}).filter(e=>e&&!e.del&&e.dir==='in'&&e.addr&&!/\.(mil|gov)$/i.test(e.addr)).sort((a,b)=>at(b)-at(a))){
    const who=low(e.addr);if(seen.has(who))continue;
    let q=readQuote(FULL.get(e.id)||e.note,opts(r,e)),f='';
    if(e.pq&&e.pq.q){const b=q;q={...e.pq.q,notes:[...e.pq.q.notes]};f=e.pq.f;if(b){if(q.lead==null)q.lead=b.lead;q.origin=q.origin||b.origin;for(const n of b.notes)if(!q.notes.includes(n))q.notes.push(n)}}   // the attached quote counts before the email around it
    if(!q)continue;seen.add(who);
    if(e.qd)continue;const s=supOf(r,e.addr),old=s&&(p.quotes||{})[s.id];
    if(old&&old.price!=null&&Date.parse(old.date)>=at(e))continue;   // you logged a price after this email came
    out.push({k,e,q,s,f,old:old&&old.price!=null?old.price:null})}
  return out}
const all=()=>Object.keys(pipe).flatMap(k=>{try{return found(k)}catch(x){console.error('quote',x);return []}});
function done(k,id){const e=((pipe[k]||{}).emails||{})[id];if(!e)return;e.qd=today;e.saved=nowIso();pipe[k].saved=nowIso()}
const day=d=>new Date(d+'T12:00').toLocaleDateString(undefined,{month:'short',day:'numeric'});
const nice=a=>{const d=dom(a);if(!d||FREE.test(d))return '';const n=d.split('.').slice(-2)[0];return n[0].toUpperCase()+n.slice(1)};

function card(x){
  const {k,e,q,s,f,old}=x,r=pipe[k].row,one=q.options.length===1&&q.options[0].unit!=null?q.options[0]:null,need=+r[5]||0,C=candSups(r);
  const what=o=>o.unit!=null?`${usd(o.unit)}${o.per?' per '+o.per:' each'}`:'',also=Object.values(pipe).filter(p=>p&&p.emails&&p.emails[e.id]&&!p.emails[e.id].del).length;
  const btn=(p,t)=>`<button class="btn fqP" data-p="${p}">${esc(t)}</button>`;
  const pick=one?'':`<div class="fqPick">${q.options.map(o=>o.unit!=null?btn(o.unit,what(o)+(o.qty?` for ${o.qty}`:'')):need>1?btn(o.plain,usd(o.plain)+' is each')+btn(Math.round(o.plain/need*1e4)/1e4,`${usd(o.plain)} is for all ${need}`):btn(o.plain,usd(o.plain))).join('')}</div>`;
  const W=[...q.warn,...q.options.map(o=>o.warn).filter(Boolean),...(also>1?[`This email is on ${also} RFQs. Check that the price is for this item.`]:[]),...(q.valid&&q.valid<today?['This quote has expired.']:[])];
  const opts=`${s?`<option value="${esc(s.id)}">${esc(s.name||s.cage||s.email)}</option>`:'<option value="">New supplier</option>'}${C.filter(c=>c!==s).map(c=>`<option value="${esc(c.id)}">${esc(c.name||c.cage)}</option>`).join('')}`;
  return `<div class="fq" data-k="${esc(k)}" data-id="${esc(e.id)}">
  <div><b>💲 ${old!=null?'New price':'Quote'} in an email from ${esc((s&&s.name)||e.who||e.addr)}</b> <span class="small">${day(e.date)}${old!=null?` · you have ${usd(old)} saved`:''}${f?` · 📎 ${esc(f)}`:''}</span></div>
  ${one?`<div class="small">${what(one)}${one.why?` (${esc(one.why)})`:one.total?` · ${usd(one.total)} for ${one.qty}`:''}</div>`:`<div class="small">${q.options.some(o=>o.unit!=null)?'Which price?':'Is this the price each, or for the whole order?'}</div>${pick}`}
  ${W.map(w=>`<div class="tag t-warn fqW">${esc(w)}</div>`).join('')}
  <div class="qgrid"><input class="fqU" type="number" step="0.0001" min="0" placeholder="$/ea" aria-label="Price each" value="${one&&!one.per?one.unit:''}"><input class="fqL" type="number" min="0" placeholder="Lead days" aria-label="Lead days" value="${q.lead??''}"><input class="fqO" placeholder="Origin (e.g. USA)" aria-label="Origin" value="${esc(q.origin)}"></div>
  <input class="fqN" placeholder="Quote notes" aria-label="Quote notes" value="${esc(q.notes.join(', '))}">
  <div class="qgrid fqWho"><select class="fqS" aria-label="Supplier">${opts}</select><input class="fqName${s?' hidden':''}" placeholder="Supplier name" aria-label="Supplier name" value="${esc(nice(e.addr)||e.who||'')}"></div>
  <div class="fqAct"><button class="btn p fqSave">Save quote</button><button class="btn fqNo">Not a quote</button></div></div>`}
function wire(el,again){el.querySelectorAll('.fq').forEach(b=>{
  const k=b.dataset.k,id=b.dataset.id,e=pipe[k].emails[id],r=pipe[k].row,v=c=>b.querySelector(c).value.trim();
  b.querySelectorAll('.fqP').forEach(x=>x.onclick=()=>{b.querySelector('.fqU').value=x.dataset.p;b.querySelectorAll('.fqP').forEach(y=>y.classList.toggle('p',y===x))});
  b.querySelector('.fqS').onchange=()=>b.querySelector('.fqName').classList.toggle('hidden',!!v('.fqS'));
  b.querySelector('.fqNo').onclick=()=>{done(k,id);crmSave();again()};
  b.querySelector('.fqSave').onclick=()=>{
    const price=+v('.fqU');if(!(price>0)){b.querySelector('.fqU').focus();return toast('Enter the price each first.')}
    let sid=v('.fqS'),s=CRM.suppliers[sid];
    if(!s){const name=v('.fqName');if(!name)return toast('Enter the supplier\'s name.');sid='s'+Date.now().toString(36);s=CRM.suppliers[sid]={id:sid,name,cage:'',contact:e.who&&low(e.who)!==low(name)?e.who:'',email:e.addr,phone:'',website:'',fscs:'',quoting:'Yes',auto:false,notes:'',saved:nowIso()}}
    else if(!s.email){s.email=e.addr;if(!s.contact&&e.who)s.contact=e.who;if(!s.name)s.name=nice(e.addr)||e.who||'';s.auto=false;s.saved=nowIso()}
    done(k,id);BP_BIDS.saveQuote(r,sid,{price,lead:v('.fqL')===''?null:+v('.fqL'),origin:v('.fqO'),notes:v('.fqN')});
    toast('Quote saved.');again(sid)}})}

// In the RFQ drawer, above the suppliers.
function drawer(r){
  const list=document.getElementById('qList');if(!list)return;const k=key(r);let el=document.getElementById('fqBox');
  if(!el){el=document.createElement('div');el.id='fqBox';list.before(el)}
  const L=found(k);el.innerHTML=L.map(x=>card(x)).join('');wire(el,sid=>{BP_EMAIL.refresh(r);
    const c=document.getElementById('pc'),use=sid&&list.querySelector(`.qrow[data-sid="${CSS.escape(sid)}"] .qUse`);if(c&&!c.value&&use)use.click()});   // first price goes in the bid calculator
  readLong(r)}
// Emails longer than what the log keeps: read the rest, once, from Zoho.
async function readLong(r){
  const k=key(r),Z=BP_EMAIL.zoho();if(!Z||!Z.owner||!pipe[k]||CLOSED.includes(pipe[k].status))return;let got=0;
  for(const e of Object.values(pipe[k].emails||{}).filter(e=>e&&!e.del&&!e.qd&&e.dir==='in'&&(e.note||'').length>=TOO&&!/\.(mil|gov)$/i.test(e.addr||'')&&!FULL.has(e.id)).sort((a,b)=>at(b)-at(a)).slice(0,5)){
    const id=e.z||(/^z\d+$/.test(e.id)?e.id.slice(1):'');if(!id)continue;FULL.set(e.id,'');
    try{const m=await BP_MAILER.original(id);FULL.set(e.id,BP_EMAIL.newest(m.text||''));got++}catch{/* the saved part is used */}}
  if(got&&CUR_KEY===k&&document.getElementById('fqBox')&&!document.getElementById('fqBox').contains(document.activeElement))drawer(r)}
// Prices in attached PDFs. Read here in the browser with the same PDF reader as the RFQs; only the numbers found are kept.
let reading=false;
async function readFiles(){
  const Z=BP_EMAIL.zoho();if(reading||!Z||!Z.owner||typeof RfqReader==='undefined')return;reading=true;let n=0;const hit=new Set();
  try{
    const L=Object.entries(pipe).filter(([,p])=>p&&p.row&&p.emails&&!CLOSED.includes(p.status)).flatMap(([k,p])=>Object.values(p.emails).filter(e=>e&&!e.del&&!e.qd&&!e.pr&&e.dir==='in'&&!/\.(mil|gov)$/i.test(e.addr||'')&&(e.z||/^z\d+$/.test(e.id))&&(e.att!=null?e.att:/attach|quot|pdf|enclos/i.test(e.subject+' '+e.note))).map(e=>({k,e}))).sort((a,b)=>at(b.e)-at(a.e));
    for(const {k,e} of L){if(n++>=4)break;let m;
      try{m=await BP_MAILER.original(e.z||e.id.slice(1))}catch(x){if(!/find this email/.test(x.message))break}
      let best=null;const pdf=((m&&m.files)||[]).filter(f=>f.type==='application/pdf'||/\.pdf$/i.test(f.name)).slice(0,3),r=pipe[k]&&pipe[k].row;
      for(const f of pdf)try{const b=f.bytes();if(b.length>10e6)continue;const lines=await RfqReader.pdfToLines(await loadPdfJs(),b),q=readQuote(lines.join('\n').slice(0,60000),{...opts(r,e),pdf:true});if(q&&(!best||q.options[0].unit!=null&&best.q.options[0].unit==null))best={f:f.name,q}}catch(x){console.error('quote pdf',x)}
      const now=((pipe[k]||{}).emails||{})[e.id];if(!now||now.del)continue;now.pr=1;now.att=m&&m.files.length?1:0;if(best){now.pq=best;hit.add(k)}now.saved=nowIso()}
    if(n)crmSave();
    if(hit.size){if(CUR_KEY&&hit.has(CUR_KEY)){const b=document.getElementById('fqBox');if(!(b&&b.contains(document.activeElement)))drawer(pipe[CUR_KEY].row)}if(!document.getElementById('pipeView').classList.contains('hidden'))G.renderPipe()}
  }finally{reading=false}}
// In Manage > Emails: one line per quote; the RFQ is where it's checked and saved.
function section(){const L=all();return L.length?`<h3 class="bbH">Quotes to check (${L.length})</h3>${L.map(({k,e,q,s})=>`<div class="fqLine"><div><div class="emHead">${esc(pipe[k].row[0])} · ${esc(pipe[k].row[4])}</div>💲 <b>${esc((s&&s.name)||e.who||e.addr)}</b> <span class="small">${day(e.date)} · ${q.options.map(o=>o.unit!=null?usd(o.unit)+(o.per?' per '+o.per:' each'):usd(o.plain)).join(', ')}</span></div><button class="btn p" data-k="${esc(k)}">Check</button></div>`).join('')}`:''}
function wireSection(el){el.querySelectorAll('.fqLine .btn').forEach(b=>b.onclick=()=>{closeModal();openDrawer(pipe[b.dataset.k].row);setTimeout(()=>{const x=document.getElementById('fqBox');if(x)x.scrollIntoView({block:'end'})},200)})}
function install(){
  const css=document.createElement('style');css.textContent=`
.fq{border:1px solid var(--line);border-left:4px solid var(--acc);border-radius:10px;padding:10px;margin-top:8px;font-size:13px}.fq .qgrid{margin-top:6px}.fqN{margin-top:6px}
.fqLine{border-top:1px solid var(--line);padding:8px 0;font-size:13px;display:flex;justify-content:space-between;align-items:center;gap:8px}
.fqPick,.fqAct{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}.fqPick .btn{font-size:12px;padding:4px 9px}.fqW{display:block;white-space:normal;border-radius:8px;margin-top:4px}.fq .fqWho{grid-template-columns:1fr 1fr}
@media (max-width:760px){.fqAct .btn,.fqPick .btn{flex:1;padding:9px}}`;document.head.appendChild(css);
  const old=G.renderQuotes;G.renderQuotes=function(r){const x=old.apply(this,arguments);try{drawer(r)}catch(e){console.error('quotes from email',e)}return x}}
G.BP_QUOTES={install,drawer,found,section,readFiles,wireSection,readQuote};
})();
